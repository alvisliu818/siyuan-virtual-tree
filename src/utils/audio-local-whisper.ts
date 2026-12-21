// 本地 whisper.cpp 转写引擎（参考 audio-recorder LocalWhisperProvider）。
// 桌面端经 Node child_process 调用 whisper-cli 生成 JSON，再映射为统一的分段结果；
// 不联网、无 API Key，移动端或无 Node 环境返回明确错误。

import {getNativeRequire} from "./native-require";
import {decodeAudioToBuffer, encodeDecodedRangeToWav, TRANSCRIBE_SAMPLE_RATE} from "./audio-pcm";

export const LOCAL_WHISPER_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const DEFAULT_LOCAL_WHISPER_TIMEOUT_MINUTES = 120;
export const MIN_LOCAL_WHISPER_TIMEOUT_MINUTES = 1;
export const MAX_LOCAL_WHISPER_TIMEOUT_MINUTES = 720;

export interface LocalWhisperSegment {
    start: number;
    end: number;
    text: string;
}

export interface LocalWhisperMappedResult {
    language?: string;
    segments: LocalWhisperSegment[];
}

export interface LocalWhisperNodeModules {
    cp: any;
    fs: any;
    os: any;
    path: any;
}

export function loadLocalWhisperNode(): LocalWhisperNodeModules | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        const cp = req("child_process");
        const fs = req("fs");
        const os = req("os");
        const path = req("path");
        if (!cp || typeof cp.execFile !== "function" || !fs || !os || !path) return null;
        return {cp, fs, os, path};
    } catch {
        return null;
    }
}

/** 归一化本地引擎超时（分钟，1–720，非法回退 120）。 */
export function normalizeLocalWhisperTimeoutMinutes(raw: unknown): number {
    const text = typeof raw === "string" ? raw.trim() : raw;
    if (text === "" || text === null || text === undefined) return DEFAULT_LOCAL_WHISPER_TIMEOUT_MINUTES;
    const n = Number(text);
    if (!Number.isFinite(n)) return DEFAULT_LOCAL_WHISPER_TIMEOUT_MINUTES;
    return Math.min(
        MAX_LOCAL_WHISPER_TIMEOUT_MINUTES,
        Math.max(MIN_LOCAL_WHISPER_TIMEOUT_MINUTES, Math.floor(n)),
    );
}

export function localWhisperTimeoutMs(minutes: unknown): number {
    return normalizeLocalWhisperTimeoutMinutes(minutes) * 60_000;
}

/** 把额外参数按空格拆分为 argv，支持单/双引号包裹与反斜杠转义。 */
export function parseLocalWhisperExtraArgs(raw: unknown): string[] {
    const text = typeof raw === "string" ? raw : "";
    const args: string[] = [];
    let current = "";
    let quote: '"' | "'" | "" = "";
    let escaping = false;
    for (const ch of text) {
        if (escaping) {
            current += ch;
            escaping = false;
            continue;
        }
        if (ch === "\\" && quote !== "'") {
            escaping = true;
            continue;
        }
        if (quote) {
            if (ch === quote) {
                quote = "";
            } else {
                current += ch;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch as '"' | "'";
            continue;
        }
        if (/\s/.test(ch)) {
            if (current) {
                args.push(current);
                current = "";
            }
            continue;
        }
        current += ch;
    }
    if (escaping) current += "\\";
    if (current) args.push(current);
    return args;
}

/** 构造 whisper-cli 参数（与上游保持相同顺序：--prompt 位于额外参数之前，便于用户覆盖）。 */
export function buildLocalWhisperArgs(options: {
    modelPath: string;
    wavPath: string;
    outputBase: string;
    language?: string;
    prompt?: string;
    extraArgs?: readonly string[];
}): string[] {
    return [
        "-m",
        options.modelPath,
        "-f",
        options.wavPath,
        "-oj",
        "-of",
        options.outputBase,
        ...(options.language ? ["-l", options.language] : []),
        ...(options.prompt ? ["--prompt", options.prompt] : []),
        ...(options.extraArgs || []),
    ];
}

function isRecord(value: unknown): value is Record<string, any> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown, fallback = 0): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/** 把 whisper-cli `-oj` JSON（毫秒 offsets）映射为分段；丢弃空文本。 */
export function mapWhisperCppJson(body: unknown): LocalWhisperMappedResult {
    if (!isRecord(body)) return {segments: []};
    const language = typeof body.language === "string" ? body.language : undefined;
    const items = body.transcription;
    if (!Array.isArray(items)) return {language, segments: []};
    const segments: LocalWhisperSegment[] = [];
    for (const entry of items) {
        if (!isRecord(entry)) continue;
        const text = typeof entry.text === "string" ? entry.text.trim() : "";
        if (!text) continue;
        const offsets = isRecord(entry.offsets) ? entry.offsets : undefined;
        const fromMs = offsets ? num(offsets.from) : 0;
        const toMs = offsets ? num(offsets.to, fromMs) : fromMs;
        segments.push({
            start: Math.max(0, fromMs) / 1000,
            end: Math.max(0, toMs) / 1000,
            text,
        });
    }
    return {language, segments};
}

export interface LocalWhisperRunSettings {
    localWhisperBinaryPath: string;
    localWhisperModelPath: string;
    localWhisperExtraArgs: string;
    localWhisperTimeoutMinutes: number;
    language: string;
    model: string;
}

export interface LocalWhisperRunResult {
    engine: "local";
    model: string;
    language: string;
    text: string;
    segments: LocalWhisperSegment[];
    duration?: number;
    raw?: any;
}

function localWhisperFailure(error: any, signal: AbortSignal | undefined, stderr: string): Error {
    if (signal?.aborted) return new Error("本地 whisper.cpp 转写已取消。");
    const code = error?.code;
    const killed = error?.killed === true;
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return new Error("本地 whisper.cpp 输出超过插件可读取上限，请拆分音频后分批转写。");
    }
    if (killed) {
        return new Error("本地 whisper.cpp 超过运行超时被终止，请调高「本地运行超时」或换用更小的模型。");
    }
    if (code === "ENOENT") {
        return new Error("未找到本地 whisper-cli 可执行文件，请检查设置中的二进制路径。");
    }
    const detail = String(stderr || "").trim().split(/\r?\n/).filter(Boolean).pop();
    return new Error(detail ? `本地 whisper.cpp 运行失败：${detail}` : `本地 whisper.cpp 运行失败：${error?.message || error}`);
}

/** 若音频不是 16 kHz 单声道 WAV，则用 Web Audio 解码并转成转写用 WAV。 */
async function prepareLocalWavBytes(blob: Blob, rawBytes: Uint8Array): Promise<Uint8Array> {
    const isRiff = rawBytes.length >= 12
        && rawBytes[0] === 0x52 && rawBytes[1] === 0x49 && rawBytes[2] === 0x46 && rawBytes[3] === 0x46
        && rawBytes[8] === 0x57 && rawBytes[9] === 0x41 && rawBytes[10] === 0x56 && rawBytes[11] === 0x45;
    if (blob.type === "audio/wav" && isRiff) return rawBytes;
    try {
        const decoded = await decodeAudioToBuffer(rawBytes);
        const encoded = await encodeDecodedRangeToWav(decoded, 0, decoded.duration);
        return new Uint8Array(encoded.wav);
    } catch (error) {
        if (isRiff) return rawBytes;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`本地 whisper.cpp 需要 WAV 或可解码音频：${reason}`);
    }
}

/**
 * 使用本地 whisper-cli 转写一段音频。返回结构对齐 AudioTranscriptResult，engine 固定为 local。
 */
export async function transcribeLocalWhisperBlob(
    blob: Blob,
    settings: LocalWhisperRunSettings,
    options: {prompt?: string; signal?: AbortSignal} = {},
): Promise<LocalWhisperRunResult> {
    const node = loadLocalWhisperNode();
    if (!node) {
        throw new Error("本地 whisper.cpp 仅支持桌面端（需要 Node 子进程）。");
    }
    const binaryPath = String(settings.localWhisperBinaryPath || "").trim();
    const modelPath = String(settings.localWhisperModelPath || "").trim();
    if (!binaryPath) throw new Error("请先在转写设置中填写 whisper-cli 可执行文件路径");
    if (!modelPath) throw new Error("请先在转写设置中填写 whisper.cpp 模型文件路径");
    try {
        if (!node.fs.existsSync(binaryPath)) throw new Error(`未找到 whisper-cli：${binaryPath}`);
        if (!node.fs.existsSync(modelPath)) throw new Error(`未找到模型文件：${modelPath}`);
    } catch (error) {
        throw error instanceof Error ? error : new Error(String(error));
    }
    const raw = new Uint8Array(await blob.arrayBuffer());
    if (!raw.byteLength) throw new Error("本地 whisper.cpp 收到空音频");
    const wavBytes = await prepareLocalWavBytes(blob, raw);
    const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const base = node.path.join(node.os.tmpdir(), `syfe-whisper-${token}`);
    const wavPath = `${base}.wav`;
    const jsonPath = `${base}.json`;
    node.fs.writeFileSync(wavPath, wavBytes);
    const args = buildLocalWhisperArgs({
        modelPath,
        wavPath,
        outputBase: base,
        language: String(settings.language || "").trim(),
        prompt: String(options.prompt || "").trim(),
        extraArgs: parseLocalWhisperExtraArgs(settings.localWhisperExtraArgs),
    });
    try {
        await new Promise<void>((resolve, reject) => {
            node.cp.execFile(
                binaryPath,
                args,
                {
                    maxBuffer: LOCAL_WHISPER_MAX_BUFFER_BYTES,
                    timeout: localWhisperTimeoutMs(settings.localWhisperTimeoutMinutes),
                    windowsHide: true,
                    ...(options.signal ? {signal: options.signal} : {}),
                },
                (error: any, _stdout: string, stderr: string) => {
                    if (error) reject(localWhisperFailure(error, options.signal, stderr));
                    else resolve();
                },
            );
        });
        let rawJson: string;
        try {
            rawJson = node.fs.readFileSync(jsonPath, "utf8");
        } catch {
            throw new Error("本地 whisper.cpp 未生成输出文件，请检查 whisper-cli 与模型路径是否正确。");
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawJson);
        } catch {
            throw new Error("本地 whisper.cpp 生成了无效的 JSON 输出。");
        }
        const mapped = mapWhisperCppJson(parsed);
        const text = mapped.segments.map(segment => segment.text).join(" ").trim();
        const last = mapped.segments[mapped.segments.length - 1];
        return {
            engine: "local",
            model: String(settings.model || "local"),
            language: mapped.language || String(settings.language || ""),
            text,
            segments: mapped.segments,
            ...(last ? {duration: last.end} : {}),
            raw: parsed,
        };
    } finally {
        for (const path of [wavPath, jsonPath]) {
            try {
                node.fs.rmSync(path, {force: true});
            } catch {
                // 子进程仍持有文件句柄时 Windows 会拒绝删除；不能覆盖真正的失败原因。
            }
        }
    }
}

export const LOCAL_WHISPER_SAMPLE_RATE = TRANSCRIBE_SAMPLE_RATE;