// 实时转写（参考 audio-recorder live/ 的 liveAudio、whisperServer、inferenceClient 与
// LiveTranscribeController）：麦克风 16 kHz 采集 → 停顿分段（预卷/静音切句/最长段）→
// 本地 whisper-server /inference 逐段识别 → 稳定预览 + 已提交行。
// 幻听防线：能量门 + 常见幽灵句/重复单字过滤；请求 FIFO 保证字幕按说话顺序出现。

import {encodeMonoPcm16Wav} from "./audio-pcm";
import {httpRequest} from "../api/http";
import {uploadAsset} from "../api/file";
import {getNativeRequire} from "./native-require";
import {normalizeLocalWhisperTimeoutMinutes, loadLocalWhisperNode} from "./audio-local-whisper";
import {captureWindowByName, liveScreenshotFileName} from "./live-window-capture";

/** The session's coarse state, mirrored by the panel's status line. */
export type LiveSessionState = "idle" | "starting" | "listening" | "stopping";

export interface LiveTranscribeSink {
    onLog(message: string): void;
    onLine(line: string, index: number): void;
    onPreview(stable: string, unstable: string): void;
    onState(state: LiveSessionState): void;
}

/** Tunables of the pause segmenter, all in frames or milliseconds. */
export interface PauseSegmenterConfig {
    sampleRate: number;
    speechRms: number;
    silenceRms: number;
    silenceMs: number;
    minSpeechMs: number;
    maxSegmentMs: number;
    preRollMs: number;
}

export const DEFAULT_PAUSE_SEGMENTER_CONFIG: PauseSegmenterConfig = {
    sampleRate: 16_000,
    speechRms: 0.006,
    silenceRms: 0.0035,
    silenceMs: 700,
    minSpeechMs: 800,
    maxSegmentMs: 15_000,
    preRollMs: 300,
};

export function rmsOf(samples: Float32Array): number {
    if (samples.length === 0) return 0;
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
}

/** 约 30ms 窗口中达到语音电平的比例，用来拒绝纯静音/呼吸/背景音乐段。 */
export function voicedRatioOf(
    samples: Float32Array,
    sampleRate: number,
    speechRms: number,
    windowMs = 30,
): number {
    const window = Math.max(1, Math.round((windowMs / 1000) * sampleRate));
    let total = 0;
    let voiced = 0;
    for (let offset = 0; offset + window <= samples.length; offset += window) {
        total++;
        if (rmsOf(samples.subarray(offset, offset + window)) >= speechRms) voiced++;
    }
    return total === 0 ? 0 : voiced / total;
}

const GHOST_SUBSTRINGS = [
    "明镜与点点栏目",
    "字幕志愿者",
    "字幕由",
    "谢谢观看",
    "谢谢收看",
    "订阅转发",
    "打赏支持",
    "欢迎收看",
    "amaraorg",
    "subtitlesby",
    "pleasesubscribe",
] as const;

const GHOST_REPEAT_ALLOWED = new Set([
    "哈", "呵", "嘿", "嘻", "嗯", "呃", "啊", "哦", "喔", "噢", "唉", "哎",
    "呜", "呼", "啦", "呀", "咦", "哒", "嘛", "么",
]);

/** 判断识别结果是否像 whisper 在静音/呼吸/背景音乐上的幻听。 */
export function isLikelyHallucination(text: string): boolean {
    const probe = text
        .toLowerCase()
        .replace(/\s+/g, "")
        .replace(/[\p{P}\p{S}]/gu, "");
    if (probe === "") return false;
    for (const ghost of GHOST_SUBSTRINGS) {
        if (probe.includes(ghost)) return true;
    }
    const hammered = /^(.)\1{4,}$/u.exec(probe);
    return hammered !== null && !GHOST_REPEAT_ALLOWED.has(hammered[1] ?? "");
}

export interface LiveSegment {
    samples: Float32Array;
    startFrame: number;
}

export class PauseSegmenter {
    private readonly cfg: PauseSegmenterConfig;
    private readonly preRoll: Float32Array[] = [];
    private preRollFrames = 0;
    private segment: Float32Array[] = [];
    private segmentFrames = 0;
    private segmentStartFrame = 0;
    private totalFrames = 0;
    private silenceFrames = 0;
    private speaking = false;

    constructor(config?: Partial<PauseSegmenterConfig>) {
        this.cfg = {...DEFAULT_PAUSE_SEGMENTER_CONFIG, ...config};
    }

    get heldFrames(): number {
        return this.segmentFrames;
    }

    feed(block: Float32Array): LiveSegment | null {
        this.totalFrames += block.length;
        const level = rmsOf(block);
        if (!this.speaking) {
            if (level < this.cfg.speechRms) {
                this.pushPreRoll(block);
                return null;
            }
            this.speaking = true;
            this.silenceFrames = 0;
            this.segmentStartFrame = this.totalFrames - block.length;
            this.segmentFrames = 0;
            this.segment = [];
            for (const pre of this.preRoll) {
                this.segment.push(pre);
                this.segmentFrames += pre.length;
            }
        }
        this.segment.push(block);
        this.segmentFrames += block.length;
        if (level < this.cfg.silenceRms) this.silenceFrames += block.length;
        else this.silenceFrames = 0;
        if (this.segmentFrames >= (this.cfg.maxSegmentMs / 1000) * this.cfg.sampleRate) {
            return this.emit(this.segmentFrames);
        }
        if (this.silenceFrames >= (this.cfg.silenceMs / 1000) * this.cfg.sampleRate) {
            const speechFrames = this.segmentFrames - this.silenceFrames;
            if (speechFrames < (this.cfg.minSpeechMs / 1000) * this.cfg.sampleRate) {
                this.reset();
                return null;
            }
            return this.emit(this.segmentFrames - this.silenceFrames + 0.2 * this.cfg.sampleRate);
        }
        return null;
    }

    flush(): LiveSegment | null {
        const speechFrames = this.segmentFrames - this.silenceFrames;
        if (!this.speaking || speechFrames < 0.25 * this.cfg.sampleRate) {
            this.reset();
            return null;
        }
        return this.emit(this.segmentFrames);
    }

    reset(): void {
        this.segment = [];
        this.segmentFrames = 0;
        this.silenceFrames = 0;
        this.speaking = false;
        this.preRoll.length = 0;
        this.preRollFrames = 0;
    }

    private emit(keepFrames: number): LiveSegment | null {
        const kept = Math.max(0, Math.min(this.segmentFrames, Math.floor(keepFrames)));
        const out = new Float32Array(kept);
        let offset = 0;
        let remaining = kept;
        for (const block of this.segment) {
            if (remaining <= 0) break;
            const taking = Math.min(block.length, remaining);
            out.set(block.subarray(0, taking), offset);
            offset += taking;
            remaining -= taking;
        }
        const startFrame = this.segmentStartFrame;
        this.reset();
        return {samples: out, startFrame};
    }

    private pushPreRoll(block: Float32Array): void {
        this.preRoll.push(block);
        this.preRollFrames += block.length;
        const cap = (this.cfg.preRollMs / 1000) * this.cfg.sampleRate;
        while (this.preRollFrames > cap && this.preRoll.length > 1) {
            this.preRollFrames -= this.preRoll[0]?.length ?? 0;
            this.preRoll.shift();
        }
    }
}

export function formatLiveLine(elapsedSeconds: number, text: string): string {
    const total = Math.max(0, Math.floor(elapsedSeconds));
    const mm = String(Math.floor(total / 60)).padStart(2, "0");
    const ss = String(total % 60).padStart(2, "0");
    return `[${mm}:${ss}] ${text.replace(/\s*\n\s*/g, " ").trim()}`;
}

export function formatMarkerTag(kind: string, now: Date): string {
    const hh = String(now.getHours()).padStart(2, "0");
    const mi = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `【${kind} · ${hh}:${mi}:${ss}】`;
}

export function longestCommonPrefix(a: string, b: string): string {
    const max = Math.min(a.length, b.length);
    let i = 0;
    while (i < max && a[i] === b[i]) i++;
    return a.slice(0, i);
}

// ---- whisper-server 生命周期 ----

export interface WhisperServerOptions {
    serverPath: string;
    modelPath: string;
    port: number;
    threads?: number;
}

export interface WhisperServerHandle {
    port: number;
    stop(): void;
}

export const LIVE_DEFAULT_PORT = 18742;
const START_TIMEOUT_MS = 60_000;
const PROBE_INTERVAL_MS = 500;

/** 与 whisper-cli 同目录推导 whisper-server 可执行文件名（Windows 保留 .exe）。 */
export function resolveWhisperServerPath(binaryPath: string): string | null {
    const node = loadLocalWhisperNode();
    if (!node) return null;
    const base = node.path.basename(binaryPath);
    const serverBase = /\.exe$/i.test(base) ? "whisper-server.exe" : "whisper-server";
    return node.path.join(node.path.dirname(binaryPath), serverBase);
}

export async function pickFreePort(preferred: number): Promise<number> {
    const node = loadLocalWhisperNode();
    if (!node) return preferred;
    const net = getNativeRequire()?.("net");
    if (!net || typeof net.createServer !== "function") return preferred;
    for (let candidate = preferred; candidate < preferred + 20; candidate++) {
        const free = await new Promise<boolean>((resolve) => {
            const server = net.createServer();
            let settled = false;
            const done = (value: boolean) => {
                if (!settled) {
                    settled = true;
                    resolve(value);
                }
            };
            server.on("error", () => done(false));
            server.listen(candidate, "127.0.0.1", () => {
                server.close(() => done(true));
            });
        });
        if (free) return candidate;
    }
    return preferred;
}

export async function startWhisperServer(
    options: WhisperServerOptions,
    onLog?: (message: string) => void,
): Promise<WhisperServerHandle> {
    const node = loadLocalWhisperNode();
    if (!node) throw new Error("实时转写仅支持桌面端（需要 Node 子进程）。");
    if (!node.fs.existsSync(options.serverPath)) {
        throw new Error(`未找到 whisper-server：${options.serverPath}（应与 whisper-cli 同目录）`);
    }
    if (!node.fs.existsSync(options.modelPath)) {
        throw new Error(`未找到模型文件：${options.modelPath}`);
    }
    const args = [
        "-m", options.modelPath,
        "--host", "127.0.0.1",
        "--port", String(options.port),
        "-t", String(options.threads ?? 6),
    ];
    onLog?.("正在启动 whisper-server（首次加载模型约 10 秒）…");
    const stderrLines: string[] = [];
    const child = node.cp.spawn(options.serverPath, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
    });
    child?.stderr?.on?.("data", (chunk: unknown) => {
        const text = typeof chunk === "string" ? chunk : String(chunk);
        for (const line of text.split(/\r?\n/)) {
            if (line.trim() !== "") {
                stderrLines.push(line.trim());
                if (stderrLines.length > 30) stderrLines.shift();
            }
        }
    });
    let exited = false;
    let exitCode: number | null = null;
    child?.on?.("exit", (code: number | null) => {
        exited = true;
        exitCode = code;
    });
    const base = `http://127.0.0.1:${options.port}`;
    const startedAt = Date.now();
    while (Date.now() - startedAt < START_TIMEOUT_MS) {
        if (exited) {
            throw new Error(`whisper-server 启动失败（退出码 ${exitCode}）：${stderrLines.slice(-6).join(" | ") || "无输出"}`);
        }
        try {
            await httpRequest(base, {method: "GET", timeoutMs: 1500});
            onLog?.("whisper-server 已就绪。");
            return {
                port: options.port,
                stop: () => {
                    if (!exited) {
                        try {
                            child.kill();
                        } catch {
                            // 进程已退出
                        }
                    }
                },
            };
        } catch {
            if (exited) {
                throw new Error(`whisper-server 启动失败：${stderrLines.slice(-6).join(" | ") || "进程已退出"}`);
            }
            await new Promise(resolve => setTimeout(resolve, PROBE_INTERVAL_MS));
        }
    }
    try {
        child.kill();
    } catch {
        // 忽略
    }
    throw new Error("whisper-server 启动超时（60 秒内未响应）。");
}

// ---- 本地推理 HTTP 客户端 ----

export interface LiveChunkResult {
    text: string;
    empty: boolean;
}

export interface LiveMultipartField {
    name: string;
    value: string;
}

export interface LiveMultipartFile {
    name: string;
    filename: string;
    mime: string;
    data: ArrayBuffer;
}

const CRLF = "\r\n";

/** 构造 multipart/form-data 请求体（Node http 路径不做 FormData 转换）。 */
export function buildLiveMultipartBody(
    fields: readonly LiveMultipartField[],
    file: LiveMultipartFile,
): {body: Uint8Array; contentType: string} {
    const boundary = `----syfe-live-${Math.random().toString(16).slice(2)}`;
    const parts: Uint8Array[] = [];
    let bytes = 0;
    const encoder = new TextEncoder();
    const push = (part: Uint8Array) => {
        parts.push(part);
        bytes += part.byteLength;
    };
    const pushText = (text: string) => push(encoder.encode(text));
    for (const field of fields) {
        pushText(`--${boundary}${CRLF}`);
        pushText(`Content-Disposition: form-data; name="${field.name}"${CRLF}${CRLF}`);
        pushText(`${field.value}${CRLF}`);
    }
    pushText(`--${boundary}${CRLF}`);
    pushText(`Content-Disposition: form-data; name="${file.name}"; filename="${file.filename}"${CRLF}`);
    pushText(`Content-Type: ${file.mime}${CRLF}${CRLF}`);
    push(new Uint8Array(file.data));
    pushText(`${CRLF}--${boundary}--${CRLF}`);
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const part of parts) {
        body.set(part, offset);
        offset += part.byteLength;
    }
    return {body, contentType: `multipart/form-data; boundary=${boundary}`};
}

export async function transcribeLiveChunk(
    baseUrl: string,
    wav: ArrayBuffer,
    language: string,
    opts?: {temperature?: string},
): Promise<LiveChunkResult> {
    const fields: LiveMultipartField[] = [
        {name: "response_format", value: "verbose_json"},
        {name: "language", value: language || "auto"},
    ];
    if (opts?.temperature !== undefined) {
        fields.push({name: "temperature", value: opts.temperature});
    }
    const {body, contentType} = buildLiveMultipartBody(fields, {
        name: "file",
        filename: "chunk.wav",
        mime: "audio/wav",
        data: wav,
    });
    const response = await httpRequest(`${baseUrl}/inference`, {
        method: "POST",
        headers: {"Content-Type": contentType},
        body,
        timeoutMs: 120_000,
    });
    const textBody = new TextDecoder().decode(response.bytes);
    if (response.status >= 400) {
        throw new Error(`推理请求失败（HTTP ${response.status}）：${textBody.slice(0, 200)}`);
    }
    let parsed: any = null;
    try {
        parsed = JSON.parse(textBody);
    } catch {
        parsed = null;
    }
    const text = typeof parsed?.text === "string"
        ? parsed.text.replace(/\s*\n\s*/g, " ").trim()
        : "";
    return {text, empty: text === ""};
}

// ---- 控制器 ----

const CAPTURE_RATE = 16_000;
const SERVER_THREADS = 6;
const PREVIEW_INTERVAL_MS = 800;
const PREVIEW_GUARD_FRAMES = Math.round(0.3 * CAPTURE_RATE);
const PREVIEW_MIN_SPAN_FRAMES = Math.round(0.4 * CAPTURE_RATE);
const PREVIEW_MIN_NEW_FRAMES = Math.round(0.35 * CAPTURE_RATE);
const PREVIEW_MAX_WINDOW_FRAMES = Math.round(12 * CAPTURE_RATE);
const PREVIEW_SILENCE_RMS = 0.0035;
const SEGMENT_MIN_RMS = 0.0045;
const SEGMENT_MIN_VOICED = 0.2;
const SPEECH_RMS = DEFAULT_PAUSE_SEGMENTER_CONFIG.speechRms;

export interface LiveTranscribeSettings {
    localWhisperBinaryPath: string;
    localWhisperModelPath: string;
    localWhisperTimeoutMinutes: number;
    language: string;
    /** 是否允许在实时转写面板截取所选窗口（参考 liveMarkerScreenshotEnabled） */
    liveMarkerScreenshotEnabled?: boolean;
    /** 截图目标窗口标题（参考 liveMarkerWindowName） */
    liveMarkerWindowName?: string;
}

export interface LiveScreenshotRuntime {
    captureWindow?: (name: string, width: number, height: number) => Promise<ArrayBuffer | null>;
    savePng?: (png: ArrayBuffer, kind: string) => Promise<string | null>;
}

export function errorMessageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class LiveTranscribeController {
    private sink: LiveTranscribeSink | null = null;
    private server: WhisperServerHandle | null = null;
    private serverBaseUrl: string | null = null;
    private stream: MediaStream | null = null;
    private audioContext: AudioContext | null = null;
    private segmenter: PauseSegmenter | null = null;
    private state: LiveSessionState = "idle";
    private disposed = false;
    private inFlight = false;
    private pending: Array<{samples: Float32Array; startFrame: number}> = [];
    private lines: string[] = [];
    private previewBlocks: Float32Array[] = [];
    private previewStartFrame = 0;
    private captureFrames = 0;
    private previewEpoch = 0;
    private previewInFlight = false;
    private lastPreviewText = "";
    private lastPreviewEndFrame = 0;
    private previewTimer: ReturnType<typeof setInterval> | null = null;

    constructor(private readonly getSettings: () => LiveTranscribeSettings) {}

    setSink(sink: LiveTranscribeSink | null): void {
        this.sink = sink;
        if (sink) sink.onState(this.state);
    }

    getTranscript(): string[] {
        return [...this.lines];
    }

    getState(): LiveSessionState {
        return this.state;
    }

    private setState(state: LiveSessionState): void {
        this.state = state;
        this.sink?.onState(state);
    }

    private log(message: string): void {
        this.sink?.onLog(message);
    }

    async start(): Promise<void> {
        if (this.state !== "idle" && this.state !== "stopping") return;
        if (this.disposed) return;
        const settings = this.getSettings();
        if (!settings.localWhisperBinaryPath.trim() || !settings.localWhisperModelPath.trim()) {
            throw new Error("请先在「音频转写」设置或下方本地配置中填写 whisper-cli 与模型路径。");
        }
        if (!loadLocalWhisperNode()) {
            throw new Error("实时转写仅支持桌面端。");
        }
        this.lines = [];
        this.pending = [];
        this.inFlight = false;
        this.segmenter = new PauseSegmenter({sampleRate: CAPTURE_RATE});
        this.previewBlocks = [];
        this.previewStartFrame = 0;
        this.captureFrames = 0;
        this.previewEpoch++;
        this.previewInFlight = false;
        this.lastPreviewText = "";
        this.lastPreviewEndFrame = 0;
        this.setState("starting");
        try {
            const serverPath = resolveWhisperServerPath(settings.localWhisperBinaryPath.trim());
            if (!serverPath) throw new Error("实时转写仅支持桌面端。");
            const port = await pickFreePort(LIVE_DEFAULT_PORT);
            this.server = await startWhisperServer({
                serverPath,
                modelPath: settings.localWhisperModelPath.trim(),
                port,
                threads: SERVER_THREADS,
            }, message => this.log(message));
            this.serverBaseUrl = `http://127.0.0.1:${this.server.port}`;
            await this.openCapture();
            this.previewTimer = setInterval(() => {
                void this.previewTick();
            }, PREVIEW_INTERVAL_MS);
            this.setState("listening");
            this.log("正在聆听——按停顿分句，说完一句稍停即出字。");
        } catch (error) {
            this.setState("idle");
            this.log(errorMessageOf(error));
            await this.teardown();
            throw error;
        }
    }

    private async openCapture(): Promise<void> {
        if (!navigator?.mediaDevices?.getUserMedia) {
            throw new Error("当前环境不支持麦克风采集。");
        }
        this.stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
            },
        });
        const scope = window as any;
        const AudioCtx = scope.AudioContext || scope.webkitAudioContext;
        if (!AudioCtx) throw new Error("当前环境不支持 Web Audio。");
        let context: AudioContext;
        try {
            context = new AudioCtx({sampleRate: CAPTURE_RATE});
        } catch {
            context = new AudioCtx();
        }
        this.audioContext = context;
        const source = context.createMediaStreamSource(this.stream);
        const processor = context.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = (event: AudioProcessingEvent) => {
            if (this.state !== "listening") return;
            const input = event.inputBuffer.getChannelData(0);
            const segmenter = this.segmenter;
            if (!segmenter) return;
            this.captureFrames += input.length;
            this.pushPreviewBlock(new Float32Array(input));
            const segment = segmenter.feed(new Float32Array(input));
            if (segment) {
                this.pending.push(segment);
                this.previewEpoch++;
                this.lastPreviewText = "";
                this.lastPreviewEndFrame = this.captureFrames;
                this.sink?.onPreview("", "");
                void this.pump();
            }
        };
        const mute = context.createGain();
        mute.gain.value = 0;
        source.connect(processor);
        processor.connect(mute);
        mute.connect(context.destination);
    }

    private async pump(): Promise<void> {
        const base = this.serverBaseUrl;
        if (!base || this.inFlight || this.disposed) return;
        const next = this.pending.shift();
        if (!next) return;
        this.inFlight = true;
        try {
            if (
                rmsOf(next.samples) < SEGMENT_MIN_RMS ||
                voicedRatioOf(next.samples, CAPTURE_RATE, SPEECH_RMS) < SEGMENT_MIN_VOICED
            ) {
                return;
            }
            const wav = encodeMonoPcm16Wav(next.samples, CAPTURE_RATE);
            const language = this.getSettings().language || "";
            const result = await transcribeLiveChunk(base, wav, language, {temperature: "0"});
            if ((this.state !== "listening" && this.state !== "stopping") || result.empty) return;
            if (isLikelyHallucination(result.text)) {
                this.log(`已过滤一段疑似幻听：「${result.text.slice(0, 24)}」`);
                return;
            }
            const line = formatLiveLine(next.startFrame / CAPTURE_RATE, result.text);
            this.lines.push(line);
            this.sink?.onLine(line, this.lines.length - 1);
        } catch (error) {
            this.log(`转写失败：${errorMessageOf(error)}`);
        } finally {
            this.inFlight = false;
            if (this.pending.length > 0 && !this.disposed) void this.pump();
        }
    }

    private pushPreviewBlock(block: Float32Array): void {
        this.previewBlocks.push(block);
        while (
            this.captureFrames - this.previewStartFrame > PREVIEW_MAX_WINDOW_FRAMES &&
            this.previewBlocks.length > 1
        ) {
            this.previewStartFrame += this.previewBlocks[0]?.length ?? 0;
            this.previewBlocks.shift();
        }
    }

    private async previewTick(): Promise<void> {
        if (
            this.state !== "listening" ||
            this.disposed ||
            this.previewInFlight ||
            this.pending.length > 0 ||
            !this.serverBaseUrl
        ) return;
        if (this.captureFrames - this.lastPreviewEndFrame < PREVIEW_MIN_NEW_FRAMES) return;
        const spanStart = Math.max(this.previewStartFrame, this.lastPreviewEndFrame);
        const spanEnd = this.captureFrames - PREVIEW_GUARD_FRAMES;
        if (spanEnd - spanStart < PREVIEW_MIN_SPAN_FRAMES) return;
        if (spanEnd - this.previewStartFrame > PREVIEW_MAX_WINDOW_FRAMES) {
            this.previewStartFrame = spanEnd - PREVIEW_MAX_WINDOW_FRAMES;
        }
        const samples = this.slicePreview(spanStart, spanEnd);
        if (!samples || rmsOf(samples) < PREVIEW_SILENCE_RMS) {
            if (this.lastPreviewText !== "") {
                this.lastPreviewText = "";
                this.lastPreviewEndFrame = spanEnd;
                this.sink?.onPreview("", "");
            }
            return;
        }
        const epoch = this.previewEpoch;
        this.previewInFlight = true;
        try {
            const wav = encodeMonoPcm16Wav(samples, CAPTURE_RATE);
            const result = await transcribeLiveChunk(
                this.serverBaseUrl,
                wav,
                this.getSettings().language || "",
                {temperature: "0"},
            );
            if (epoch !== this.previewEpoch || this.disposed) return;
            this.lastPreviewEndFrame = spanEnd;
            if (result.empty || isLikelyHallucination(result.text)) {
                this.lastPreviewText = "";
                this.sink?.onPreview("", "");
                return;
            }
            const stable = longestCommonPrefix(this.lastPreviewText, result.text);
            this.lastPreviewText = result.text;
            this.sink?.onPreview(stable, result.text.slice(stable.length));
        } catch (error) {
            this.log(`预览跳过：${errorMessageOf(error)}`);
        } finally {
            this.previewInFlight = false;
        }
    }

    private slicePreview(startFrame: number, endFrame: number): Float32Array | null {
        const start = Math.max(startFrame, this.previewStartFrame);
        const end = Math.min(endFrame, this.captureFrames);
        if (end <= start) return null;
        const out = new Float32Array(end - start);
        let offset = 0;
        let cursor = this.previewStartFrame;
        for (const block of this.previewBlocks) {
            const blockEnd = cursor + block.length;
            if (blockEnd > start && cursor < end) {
                const from = Math.max(0, start - cursor);
                const to = Math.min(block.length, end - cursor);
                out.set(block.subarray(from, to), offset);
                offset += to - from;
            }
            cursor = blockEnd;
        }
        return offset === out.length ? out : out.subarray(0, offset);
    }

    addMarker(kind: string, lineIndex: number): string | null {
        if (lineIndex < 0 || lineIndex >= this.lines.length) return null;
        const tag = formatMarkerTag(kind, new Date());
        this.lines[lineIndex] = (this.lines[lineIndex] ?? "") + tag;
        this.sink?.onLine(this.lines[lineIndex] ?? "", lineIndex);
        return this.lines[lineIndex] ?? "";
    }

    /**
     * 独立截取已选窗口并作为一条带时间戳的截图行加入转写（参考 LiveTranscribeController.captureScreenshot）。
     * 截图开关与窗口名来自实时转写设置，运行时可注入 capturer/保存函数便于测试。
     */
    async captureScreenshot(runtime: LiveScreenshotRuntime = {}): Promise<string | null> {
        if (this.state !== "listening") {
            this.log("请先开始实时转写再截屏");
            return null;
        }
        const settings = this.getSettings();
        if (!settings.liveMarkerScreenshotEnabled) {
            this.log("请先勾选「允许截屏窗口」");
            return null;
        }
        const windowName = String(settings.liveMarkerWindowName || "").trim();
        if (!windowName) {
            this.log("请先选择截图窗口");
            return null;
        }
        try {
            const capture = runtime.captureWindow || captureWindowByName;
            const png = await capture(windowName, 1920, 1080);
            if (!png || png.byteLength === 0) {
                this.log("截屏失败：找不到所选窗口或截取被拒。");
                return null;
            }
            let saved: string | null = null;
            if (runtime.savePng) {
                saved = await runtime.savePng(png, "截屏");
            } else {
                try {
                    saved = await uploadAsset(
                        liveScreenshotFileName("截屏", new Date()),
                        new Blob([png], {type: "image/png"}),
                    );
                } catch {
                    saved = null;
                }
            }
            if (!saved) {
                this.log("截屏失败：无法写入资源目录。");
                return null;
            }
            const line = formatLiveLine(
                this.captureFrames / CAPTURE_RATE,
                `![实时转写截图](${saved})`,
            );
            this.lines.push(line);
            this.sink?.onLine(line, this.lines.length - 1);
            this.log("已截屏并加入转写");
            return line;
        } catch (error) {
            this.log(`截屏失败：${errorMessageOf(error)}`);
            return null;
        }
    }

    async stop(): Promise<void> {
        if (this.state !== "listening" && this.state !== "starting") return;
        this.setState("stopping");
        const tail = this.segmenter?.flush() ?? null;
        if (tail) this.pending.push(tail);
        const drainStartedAt = Date.now();
        while ((this.pending.length > 0 || this.inFlight) && !this.disposed) {
            if (this.pending.length > 0 && !this.inFlight) void this.pump();
            if (Date.now() - drainStartedAt > 60_000) {
                this.log("等待队列排空超时，剩余分段被丢弃。");
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        this.pending = [];
        await this.teardown();
        this.setState("idle");
        this.log("已停止。");
    }

    private async teardown(): Promise<void> {
        if (this.previewTimer) {
            clearInterval(this.previewTimer);
            this.previewTimer = null;
        }
        this.previewEpoch++;
        this.previewBlocks = [];
        this.lastPreviewText = "";
        this.stream?.getTracks().forEach(track => track.stop());
        this.stream = null;
        if (this.audioContext) {
            try {
                await this.audioContext.close();
            } catch {
                // 已关闭的上下文忽略
            }
            this.audioContext = null;
        }
        this.segmenter?.reset();
        this.server?.stop();
        this.server = null;
        this.serverBaseUrl = null;
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        this.sink = null;
        await this.teardown();
        this.setState("idle");
    }
}

/** 归一化本地 whisper 超时供弹窗展示与测试共用。 */
export function liveTimeoutPreview(minutes: unknown): number {
    return normalizeLocalWhisperTimeoutMinutes(minutes);
}