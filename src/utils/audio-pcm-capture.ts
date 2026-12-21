// 录音原始 PCM 直录（参考 audio-recorder recording/PcmStreamRecorder 与 audio/pcm）：
// 通过 AudioWorklet 在音频线程把 MediaStream 的 float32 样本直接编码为 16/24 位整数或 32 位浮点交错 PCM，
// 录制结束按 WAV 头拼接，避免长录音结束后再整段解码压缩格式；同时模拟 MediaRecorder 事件接口，
// 可直接接入媒体录制对话框现有的分块、恢复与保存流程。

import {
    ChannelMode,
    WavSampleFormat,
    createWavHeader,
    getWavSampleFormatDescriptor,
    isMonoChannelMode,
    normalizeChannelMode,
    normalizeWavSampleFormat,
} from "./audio-tools";

export const PCM_WORKLET_PROCESSOR_NAME = "syfe-pcm-capture-processor";
/** AudioWorklet 侧每攒够多少帧交错样本回传一次（4096 帧 @44.1k ≈ 93ms）。 */
export const PCM_WORKLET_BUFFER_FRAMES = 4096;
const PCM_FLUSH_TIMEOUT_MS = 3000;

/** 内联 AudioWorklet 处理器源码；导出供纯逻辑测试在桩 AudioWorkletProcessor 上执行。 */
export const PCM_WORKLET_PROCESSOR_SOURCE = `
const BUFFER_FRAMES = ${String(PCM_WORKLET_BUFFER_FRAMES)};
const SAMPLE_WIDTH = {
    'int16': 2,
    'int24': 3,
    'float32': 4,
};

class SyfePcmCaptureProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this._paused = false;
        this._bytes = null;
        this._view = null;
        this._writeIndex = 0;
        this._outChannels = 0;
        const opts = (options && options.processorOptions) || {};
        this._mode = opts.channelMode || 'source';
        this._format = SAMPLE_WIDTH[opts.sampleFormat] ? opts.sampleFormat : 'int16';
        this._width = SAMPLE_WIDTH[this._format];
        this.port.onmessage = (e) => {
            const type = e && e.data && e.data.type;
            if (type === 'pause') this._paused = true;
            if (type === 'resume') this._paused = false;
            if (type === 'flush') this._flush();
        };
    }

    _allocate(outChannels) {
        this._outChannels = outChannels;
        this._bytes = new Uint8Array(BUFFER_FRAMES * outChannels * this._width);
        this._view = new DataView(this._bytes.buffer);
        this._writeIndex = 0;
    }

    _flush() {
        if (this._bytes && this._writeIndex > 0) {
            const chunk = this._bytes.slice(0, this._writeIndex);
            this.port.postMessage(chunk.buffer, [chunk.buffer]);
            this._writeIndex = 0;
        }
        this.port.postMessage({type: 'flushed'});
    }

    _postFull() {
        this.port.postMessage(this._bytes.buffer, [this._bytes.buffer]);
        this._allocate(this._outChannels);
    }

    _write(sample) {
        if (this._writeIndex + this._width > this._bytes.length) this._postFull();
        const at = this._writeIndex;
        this._writeIndex = at + this._width;
        if (this._format === 'float32') {
            this._view.setFloat32(at, sample, true);
            return;
        }
        const clamped = Math.max(-1, Math.min(1, sample));
        if (this._format === 'int24') {
            const value = (clamped < 0 ? clamped * 0x800000 : clamped * 0x7fffff) | 0;
            this._view.setUint8(at, value & 0xff);
            this._view.setUint8(at + 1, (value >> 8) & 0xff);
            this._view.setUint8(at + 2, (value >> 16) & 0xff);
            return;
        }
        this._view.setInt16(at, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    }

    process(inputs) {
        if (this._paused) return true;
        const input = inputs[0];
        if (!input || input.length === 0 || !input[0]) return true;
        const numChannels = input.length;
        const numSamples = input[0].length;
        const outChannels = this._mode === 'source' ? numChannels : 1;
        if (!this._bytes || this._outChannels !== outChannels) this._allocate(outChannels);
        if (this._mode === 'source') {
            for (let i = 0; i < numSamples; i++) {
                for (let ch = 0; ch < numChannels; ch++) this._write(input[ch][i]);
            }
        } else if (this._mode === 'mono-mix') {
            for (let i = 0; i < numSamples; i++) {
                let sum = 0;
                for (let ch = 0; ch < numChannels; ch++) sum += input[ch][i];
                this._write(sum / numChannels);
            }
        } else {
            const pick = Math.min(this._mode === 'mono-right' ? 1 : 0, numChannels - 1);
            const channel = input[pick];
            for (let i = 0; i < numSamples; i++) this._write(channel[i]);
        }
        if (this._writeIndex >= this._bytes.length) this._postFull();
        return true;
    }
}

registerProcessor('${PCM_WORKLET_PROCESSOR_NAME}', SyfePcmCaptureProcessor);
`;

export interface PcmWavMeta {
    sampleRate: number;
    channels: number;
    format: WavSampleFormat;
}

export interface PcmCaptureOptions {
    sampleFormat?: WavSampleFormat | string;
    channelMode?: ChannelMode | string;
    sampleRate?: number;
}

export function normalizePcmCaptureMeta(meta: Partial<PcmWavMeta> | null | undefined): PcmWavMeta {
    const sampleRate = Number(meta?.sampleRate);
    const channels = Number(meta?.channels);
    return {
        sampleRate: Number.isFinite(sampleRate) && sampleRate >= 8000 ? Math.round(sampleRate) : 44_100,
        channels: Number.isFinite(channels) && channels >= 1 ? Math.min(8, Math.round(channels)) : 1,
        format: normalizeWavSampleFormat(meta?.format),
    };
}

/** 按 PCM 数据字节数生成对应位深的 WAV 头（float32 为 58 字节扩展头，其余 44 字节）。 */
export function pcmWavHeaderFor(meta: Partial<PcmWavMeta>, dataBytes: number): ArrayBuffer {
    const normalized = normalizePcmCaptureMeta(meta);
    const header = createWavHeader(
        normalized.channels,
        normalized.sampleRate,
        Math.max(0, Math.floor(Number(dataBytes) || 0)),
        normalized.format,
    );
    return header.buffer.slice(header.byteOffset, header.byteOffset + header.byteLength) as ArrayBuffer;
}

/** 把原始 PCM 分块与 WAV 头拼成可播放 WAV Blob（正常保存与崩溃恢复共用）。 */
export function buildPcmWavBlob(chunks: BlobPart[], meta: Partial<PcmWavMeta>, type = "audio/wav"): Blob {
    const normalized = normalizePcmCaptureMeta(meta);
    const dataBytes = chunks.reduce<number>((sum, part) => {
        if (part instanceof Blob) return sum + part.size;
        if (part instanceof ArrayBuffer) return sum + part.byteLength;
        if (ArrayBuffer.isView(part)) return sum + part.byteLength;
        return sum + new TextEncoder().encode(String(part)).byteLength;
    }, 0);
    if (dataBytes <= 0) return new Blob([], {type});
    return new Blob([pcmWavHeaderFor(normalized, dataBytes), ...chunks], {type});
}

interface PcmRecorderListener {
    (event: any): void;
}

/**
 * 原始 PCM 录音器：兼容 MediaRecorder 的最小接口（state/mimeType/addEventListener/start/stop/pause/resume），
 * 每次积攒的分块以 raw PCM Blob 通过 dataavailable 发出；停止时最后 flush 并触发 stop。
 */
export class PcmCaptureRecorder {
    readonly mimeType = "audio/wav";
    state: RecordingState = "inactive";
    wavMeta: PcmWavMeta | null = null;

    private readonly format: WavSampleFormat;
    private readonly channelMode: ChannelMode;
    private readonly listeners = new Map<string, Set<PcmRecorderListener>>();
    private audioContext: AudioContext | null = null;
    private sourceNode: MediaStreamAudioSourceNode | null = null;
    private workletNode: AudioWorkletNode | null = null;
    private gainNode: GainNode | null = null;
    private workletBlobUrl: string | null = null;
    private pending: Uint8Array[] = [];
    private pendingBytes = 0;
    private lastEmitAt = 0;
    private timesliceMs = 500;
    private stopped = false;
    private starting: Promise<void> | null = null;

    constructor(
        private readonly stream: MediaStream,
        options: PcmCaptureOptions = {},
    ) {
        this.format = normalizeWavSampleFormat(options.sampleFormat);
        this.channelMode = normalizeChannelMode(options.channelMode);
        const desiredRate = Number(options.sampleRate);
        this.desiredSampleRate = Number.isFinite(desiredRate) && desiredRate >= 8000 ? Math.round(desiredRate) : 0;
    }

    private readonly desiredSampleRate: number;

    get bytesPerSecond(): number {
        const desc = getWavSampleFormatDescriptor(this.format);
        const channels = this.wavMeta?.channels || 1;
        return (this.wavMeta?.sampleRate || 44_100) * channels * desc.bytes;
    }

    addEventListener(type: string, listener: PcmRecorderListener): void {
        if (!listener) return;
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
    }

    removeEventListener(type: string, listener: PcmRecorderListener): void {
        this.listeners.get(type)?.delete(listener);
    }

    private emit(type: string, event?: any): void {
        const set = this.listeners.get(type);
        if (!set) return;
        for (const listener of Array.from(set)) {
            try {
                listener(event);
            } catch {
                // 监听器异常不影响采集
            }
        }
    }

    start(timeslice = 500): Promise<void> {
        if (this.state !== "inactive") return Promise.resolve();
        this.timesliceMs = Math.max(100, Math.min(5000, Number(timeslice) || 500));
        this.stopped = false;
        this.pending = [];
        this.pendingBytes = 0;
        this.lastEmitAt = Date.now();
        this.starting = this.openGraph().then(() => {
            if (this.stopped) {
                this.releaseGraph();
                this.state = "inactive";
                // stop() 正在等待 starting，由 stop() 统一 flush 并发出一次 stop 事件
                return;
            }
            this.state = "recording";
        }).catch(error => {
            this.state = "inactive";
            throw error;
        }).finally(() => {
            this.starting = null;
        });
        return this.starting;
    }

    private async openGraph(): Promise<void> {
        const scope = window as any;
        const AudioCtx = scope.AudioContext || scope.webkitAudioContext;
        if (!AudioCtx) throw new Error("当前环境不支持 Web Audio，无法直录 WAV");
        let context: AudioContext;
        if (this.desiredSampleRate) {
            try {
                context = new AudioCtx({sampleRate: this.desiredSampleRate}) as AudioContext;
            } catch {
                context = new AudioCtx() as AudioContext;
            }
        } else {
            context = new AudioCtx() as AudioContext;
        }
        this.audioContext = context;
        try {
            if (!context.audioWorklet?.addModule) {
                throw new Error("当前环境不支持 AudioWorklet，无法直录 WAV");
            }
            const blob = new Blob([PCM_WORKLET_PROCESSOR_SOURCE], {type: "application/javascript"});
            this.workletBlobUrl = URL.createObjectURL(blob);
            await context.audioWorklet.addModule(this.workletBlobUrl);
            this.sourceNode = context.createMediaStreamSource(this.stream);
            let trackChannels = 0;
            try {
                const settings = this.stream.getAudioTracks()[0]?.getSettings?.();
                trackChannels = Number(settings?.channelCount) || 0;
            } catch {
                trackChannels = 0;
            }
            const sourceChannels = trackChannels > 0
                ? Math.max(1, Math.min(8, Math.round(trackChannels)))
                : Math.max(1, Math.min(8, Number(this.sourceNode.channelCount) || 2));
            const outChannels = isMonoChannelMode(this.channelMode) ? 1 : sourceChannels;
            const WorkletNodeCtor = scope.AudioWorkletNode;
            if (!WorkletNodeCtor) throw new Error("当前环境不支持 AudioWorkletNode，无法直录 WAV");
            const node = new WorkletNodeCtor(context, PCM_WORKLET_PROCESSOR_NAME, {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                channelCount: sourceChannels,
                channelCountMode: "explicit",
                channelInterpretation: "speakers",
                processorOptions: {
                    channelMode: this.channelMode,
                    sampleFormat: this.format,
                },
            }) as AudioWorkletNode;
            this.workletNode = node;
            node.port.onmessage = (event: MessageEvent) => {
                if (event.data instanceof ArrayBuffer) {
                    this.handleChunk(new Uint8Array(event.data));
                    return;
                }
                const type = event.data && typeof event.data === "object" ? (event.data as any).type : "";
                if (type === "flushed") this.resolveFlush?.();
            };
            this.gainNode = context.createGain();
            this.gainNode.gain.value = 0;
            this.sourceNode.connect(node);
            node.connect(this.gainNode);
            this.gainNode.connect(context.destination);
            this.wavMeta = {
                sampleRate: Number(context.sampleRate) || this.desiredSampleRate || 44_100,
                channels: outChannels,
                format: this.format,
            };
            await context.resume?.().catch(() => undefined);
        } catch (error) {
            this.releaseGraph();
            throw error;
        }
    }

    private handleChunk(chunk: Uint8Array): void {
        if (!chunk.byteLength || this.state !== "recording") return;
        this.pending.push(chunk);
        this.pendingBytes += chunk.byteLength;
        const now = Date.now();
        if (now - this.lastEmitAt >= this.timesliceMs) {
            this.flushPending();
            this.lastEmitAt = now;
        }
    }

    private flushPending(): void {
        if (!this.pending.length || this.pendingBytes <= 0) return;
        const blob = new Blob(this.pending as BlobPart[], {type: "application/octet-stream"});
        this.pending = [];
        this.pendingBytes = 0;
        this.emit("dataavailable", {data: blob});
    }

    private resolveFlush: (() => void) | null = null;

    private waitFlush(timeoutMs = PCM_FLUSH_TIMEOUT_MS): Promise<void> {
        const node = this.workletNode;
        if (!node) return Promise.resolve();
        return new Promise<void>(resolve => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                window.clearTimeout(watchdog);
                this.resolveFlush = null;
                resolve();
            };
            const watchdog = window.setTimeout(finish, timeoutMs);
            this.resolveFlush = finish;
            try {
                node.port.postMessage({type: "flush"});
            } catch {
                finish();
            }
        });
    }

    pause(): void {
        if (this.state !== "recording") return;
        this.state = "paused";
        try {
            this.workletNode?.port.postMessage({type: "pause"});
        } catch {
            // 忽略
        }
    }

    resume(): void {
        if (this.state !== "paused") return;
        this.state = "recording";
        try {
            this.workletNode?.port.postMessage({type: "resume"});
        } catch {
            // 忽略
        }
    }

    async stop(): Promise<void> {
        if (this.state === "inactive" && !this.starting) return;
        this.stopped = true;
        if (this.starting) {
            try {
                await this.starting;
            } catch {
                return;
            }
        }
        if (this.workletNode) {
            await this.waitFlush();
        }
        this.flushPending();
        this.releaseGraph();
        this.state = "inactive";
        this.emit("stop");
    }

    private releaseGraph(): void {
        this.resolveFlush?.();
        if (this.workletNode) {
            try { this.workletNode.port.onmessage = null; } catch { /* ignore */ }
            try { this.workletNode.disconnect(); } catch { /* ignore */ }
            this.workletNode = null;
        }
        if (this.sourceNode) {
            try { this.sourceNode.disconnect(); } catch { /* ignore */ }
            this.sourceNode = null;
        }
        if (this.gainNode) {
            try { this.gainNode.disconnect(); } catch { /* ignore */ }
            this.gainNode = null;
        }
        if (this.audioContext) {
            try { void this.audioContext.close?.().catch?.(() => undefined); } catch { /* ignore */ }
            this.audioContext = null;
        }
        if (this.workletBlobUrl) {
            try { URL.revokeObjectURL(this.workletBlobUrl); } catch { /* ignore */ }
            this.workletBlobUrl = null;
        }
    }
}

/** 解析任意输入位深为 WavSampleFormat（供录制 UI 与测试共用）。 */
export function normalizeRecorderWavFormat(raw: unknown): WavSampleFormat {
    return normalizeWavSampleFormat(raw);
}