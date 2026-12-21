// 音频文件工具（参考 audio-recorder 的格式转换 / 切分 / 清理能力，按功能并入现有媒体工具）
// 浏览器内使用 WebAudio 解码；WAV 直接写 PCM，压缩格式走 Mediabunny + WebCodecs（参考 audio-recorder AudioEncoder / formatRegistry）。
import {mkdir, readBinaryFile, writeBinaryFile} from "../api/file";
import {basename, dirname, extname} from "./path";

export const ChannelMode = {
    Source: "source",
    MonoMix: "mono-mix",
    MonoLeft: "mono-left",
    MonoRight: "mono-right",
} as const;

export type ChannelMode = (typeof ChannelMode)[keyof typeof ChannelMode];

export function isChannelMode(value: unknown): value is ChannelMode {
    return Object.values(ChannelMode).some(mode => mode === value);
}

export function normalizeChannelMode(value: unknown): ChannelMode {
    return isChannelMode(value) ? value : ChannelMode.Source;
}

export function isMonoChannelMode(mode: ChannelMode): boolean {
    return mode !== ChannelMode.Source;
}

/** 某声道模式对应的输出声道数(参考 audio-recorder channelCountFor)。 */
export function channelCountFor(mode: ChannelMode): number {
    return isMonoChannelMode(mode) ? 1 : 2;
}

/** 仅左/仅右模式选中的输入声道下标;单声道输入自动退化到 0。 */
export function monoPickIndex(mode: ChannelMode, availableChannels: number): number | null {
    if (mode !== ChannelMode.MonoLeft && mode !== ChannelMode.MonoRight) return null;
    const wanted = mode === ChannelMode.MonoRight ? 1 : 0;
    return Math.max(0, Math.min(wanted, Math.max(0, availableChannels - 1)));
}

/** 把平面声道数据降混为单声道:混合模式取所有声道平均,左/右模式复制对应声道。 */
export function downmixChannelData(channels: Float32Array[], mode: ChannelMode): Float32Array {
    const first = channels[0];
    if (!isMonoChannelMode(mode) || !first) {
        throw new Error("downmixChannelData requires a mono mode and data");
    }
    const pick = monoPickIndex(mode, channels.length);
    if (pick !== null) return Float32Array.from(channels[pick] ?? first);
    const length = first.length;
    const mixed = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        let sum = 0;
        for (let c = 0; c < channels.length; c++) sum += channels[c]?.[i] ?? 0;
        mixed[i] = sum / channels.length;
    }
    return mixed;
}

/** 对解码后的 AudioBuffer 做声道降混;source 或本来就是单声道时原样返回。 */
export function downmixAudioBuffer(buffer: AudioBuffer, mode: ChannelMode): AudioBuffer {
    if (!isMonoChannelMode(mode) || buffer.numberOfChannels <= 1) return buffer;
    const channels: Float32Array[] = [];
    for (let i = 0; i < buffer.numberOfChannels; i++) channels.push(buffer.getChannelData(i));
    const mono = new AudioBuffer({
        length: buffer.length,
        numberOfChannels: 1,
        sampleRate: buffer.sampleRate,
    });
    mono.getChannelData(0).set(downmixChannelData(channels, mode));
    return mono;
}

function downmixChannels(channels: Float32Array[], mode: ChannelMode | string | undefined): Float32Array[] {
    const normalized = normalizeChannelMode(mode);
    if (!isMonoChannelMode(normalized) || channels.length <= 1) return channels;
    return [downmixChannelData(channels, normalized)];
}

// ===== 离线格式转换（参考 audio-recorder formatRegistry / AudioEncoder） =====

export const AudioEncodeFormat = {
    Wav: "wav",
    WebM: "webm",
    Ogg: "ogg",
    Mp3: "mp3",
    M4a: "m4a",
    Mp4: "mp4",
    Flac: "flac",
    Aac: "aac",
} as const;

export type AudioEncodeFormat = (typeof AudioEncodeFormat)[keyof typeof AudioEncodeFormat];

export interface AudioEncodingFormatDescriptor {
    id: AudioEncodeFormat;
    label: string;
    extension: string;
    mime: string;
    codec: string;
    /** 无损或 PCM：不提供码率选项 */
    lossless: boolean;
    isPcm: boolean;
    /** 依赖内核 WebCodecs AudioEncoder（AAC/Opus） */
    requiresWebCodecs: boolean;
    /** 只能通过离线编码产出（MP3/FLAC/AAC） */
    offlineOnly: boolean;
    encoderLabel: string;
}

export const AUDIO_ENCODING_FORMATS: readonly AudioEncodingFormatDescriptor[] = [
    {id: AudioEncodeFormat.Mp3, label: "MP3（MPEG 音频）", extension: "mp3", mime: "audio/mpeg", codec: "mp3", lossless: false, isPcm: false, requiresWebCodecs: false, offlineOnly: true, encoderLabel: "Mediabunny MP3 编码器（LAME）"},
    {id: AudioEncodeFormat.Flac, label: "FLAC（无损压缩）", extension: "flac", mime: "audio/flac", codec: "flac", lossless: true, isPcm: false, requiresWebCodecs: false, offlineOnly: true, encoderLabel: "Mediabunny FLAC 编码器"},
    {id: AudioEncodeFormat.WebM, label: "WebM（Opus）", extension: "webm", mime: "audio/webm", codec: "opus", lossless: false, isPcm: false, requiresWebCodecs: true, offlineOnly: false, encoderLabel: "WebCodecs AudioEncoder（Opus）+ Mediabunny"},
    {id: AudioEncodeFormat.Ogg, label: "OGG（Opus）", extension: "ogg", mime: "audio/ogg", codec: "opus", lossless: false, isPcm: false, requiresWebCodecs: true, offlineOnly: false, encoderLabel: "WebCodecs AudioEncoder（Opus）+ Mediabunny"},
    {id: AudioEncodeFormat.M4a, label: "M4A（AAC / MP4）", extension: "m4a", mime: "audio/mp4", codec: "aac", lossless: false, isPcm: false, requiresWebCodecs: true, offlineOnly: false, encoderLabel: "WebCodecs AudioEncoder（AAC）+ Mediabunny"},
    {id: AudioEncodeFormat.Mp4, label: "MP4（AAC / MP4）", extension: "mp4", mime: "audio/mp4", codec: "aac", lossless: false, isPcm: false, requiresWebCodecs: true, offlineOnly: false, encoderLabel: "WebCodecs AudioEncoder（AAC）+ Mediabunny"},
    {id: AudioEncodeFormat.Aac, label: "AAC（ADTS 裸流）", extension: "aac", mime: "audio/aac", codec: "aac", lossless: false, isPcm: false, requiresWebCodecs: true, offlineOnly: true, encoderLabel: "WebCodecs AudioEncoder（AAC）+ Mediabunny"},
    {id: AudioEncodeFormat.Wav, label: "WAV（PCM 无损）", extension: "wav", mime: "audio/wav", codec: "pcm-s16", lossless: true, isPcm: true, requiresWebCodecs: false, offlineOnly: false, encoderLabel: "PCM（内置 WAV 封装）"},
];

/** 常见可选码率（kbps，参考 audio-recorder 码率档位，含 24 kbps 低码率档）。 */
export const AUDIO_ENCODE_BITRATES_KBPS: readonly number[] = [24, 32, 48, 64, 96, 128, 160, 192, 256, 320];

/** 各编码格式可接受的最低码率（kbps，参考 audio-recorder 2.3.0 的 codec floor）。 */
export function getAudioEncodeBitrateFloorKbps(format: unknown): number {
    const desc = getAudioEncodingDescriptor(format);
    if (!desc || desc.lossless) return 0;
    if (desc.id === AudioEncodeFormat.Mp3) return 32;
    if (desc.id === AudioEncodeFormat.Aac || desc.id === AudioEncodeFormat.M4a || desc.id === AudioEncodeFormat.Mp4) return 24;
    if (desc.id === AudioEncodeFormat.WebM || desc.id === AudioEncodeFormat.Ogg) return 16;
    return 24;
}

export function listAudioEncodingFormats(): AudioEncodingFormatDescriptor[] {
    return AUDIO_ENCODING_FORMATS.map(item => ({...item}));
}

export function normalizeAudioEncodeFormat(value: unknown): AudioEncodeFormat | null {
    const raw = String(value || "").trim().toLowerCase().replace(/^\./, "");
    if (raw === "mpeg" || raw === "mpga") return AudioEncodeFormat.Mp3;
    return AUDIO_ENCODING_FORMATS.some(item => item.id === raw) ? raw as AudioEncodeFormat : null;
}

export function getAudioEncodingDescriptor(format: unknown): AudioEncodingFormatDescriptor | undefined {
    const normalized = normalizeAudioEncodeFormat(format);
    return normalized ? AUDIO_ENCODING_FORMATS.find(item => item.id === normalized) : undefined;
}

/** 有损格式才接受码率；无损/PCM 固定忽略码率选项。 */
export function takesAudioEncodeBitrate(format: unknown): boolean {
    const desc = getAudioEncodingDescriptor(format);
    return !!desc && !desc.lossless;
}

/** 规范化码率（输入单位为 bit/s），按 1000 取整并限制在各编码格式下限–512 kbps；非法值回退 128 kbps；无损/PCM 返回 0。 */
export function normalizeAudioEncodeBitrate(value: unknown, format?: unknown): number {
    const desc = getAudioEncodingDescriptor(format);
    if (desc?.lossless) return 0;
    const bps = Number(value);
    const safe = Number.isFinite(bps) && bps > 0 ? bps : 128000;
    const floorKbps = desc ? getAudioEncodeBitrateFloorKbps(desc.id) : 8;
    const roundedKbps = Math.round(Math.max(floorKbps * 1000, Math.min(512000, safe)) / 1000);
    return Math.min(512, Math.max(floorKbps, roundedKbps)) * 1000;
}

/** 同步能力预估（参考 isOfflineEncodingSupported）：仅看全局 AudioEncoder 是否存在，最终以 probe 为准。 */
export function isAudioEncodeFormatPlausible(format: unknown): boolean {
    const desc = getAudioEncodingDescriptor(format);
    if (!desc) return false;
    if (desc.requiresWebCodecs) return typeof (globalThis as any).AudioEncoder !== "undefined";
    return true;
}

async function loadMediaBunny(): Promise<any> {
    return await import(/* webpackChunkName: "syfe-mediabunny" */ "mediabunny");
}

async function ensureAudioEncoderRegistered(mb: any, format: AudioEncodeFormat): Promise<void> {
    if (format === AudioEncodeFormat.Flac && !(await mb.canEncodeAudio("flac"))) {
        const mod: any = await import(/* webpackChunkName: "syfe-flac-encoder" */ "@mediabunny/flac-encoder");
        mod.registerFlacEncoder?.();
    }
    if (format === AudioEncodeFormat.Mp3 && !(await mb.canEncodeAudio("mp3"))) {
        const mod: any = await import(/* webpackChunkName: "syfe-mp3-encoder" */ "@mediabunny/mp3-encoder");
        mod.registerMp3Encoder?.();
    }
}

const AAC_LC_CODEC_STRING = "mp4a.40.2";

async function audioEncodingConfigFor(
    mb: any,
    desc: AudioEncodingFormatDescriptor,
    bitrate: number,
    layout: {numberOfChannels: number; sampleRate: number},
): Promise<any> {
    if (desc.isPcm) return {codec: desc.codec};
    const quality = new mb.Quality({bitrate: Math.max(1000, bitrate || 128000)});
    const base: any = {codec: desc.codec, quality};
    if (desc.codec === "aac") {
        const aacLc = {...base, fullCodecString: AAC_LC_CODEC_STRING};
        const ok = await mb.canEncodeAudio("aac", {...layout, quality, fullCodecString: AAC_LC_CODEC_STRING});
        return ok ? aacLc : base;
    }
    return base;
}

function createAudioOutputFormat(mb: any, format: AudioEncodeFormat): any {
    switch (format) {
        case AudioEncodeFormat.Wav:
            return new mb.WavOutputFormat();
        case AudioEncodeFormat.WebM:
            return new mb.WebMOutputFormat();
        case AudioEncodeFormat.Ogg:
            return new mb.OggOutputFormat();
        case AudioEncodeFormat.Mp3:
            return new mb.Mp3OutputFormat();
        case AudioEncodeFormat.Flac:
            return new mb.FlacOutputFormat();
        case AudioEncodeFormat.M4a:
        case AudioEncodeFormat.Mp4:
            return new mb.Mp4OutputFormat();
        case AudioEncodeFormat.Aac:
            return new mb.AdtsOutputFormat();
        default:
            throw new Error(`不支持的音频输出格式：${String(format)}`);
    }
}

export interface AudioEncodeSupport {
    format: AudioEncodeFormat;
    supported: boolean;
    codec: string;
    mime: string;
    encoder: string;
    reason?: string;
}

/**
 * 真实能力探测（参考 AudioCapabilityDetector / probeOfflineEncodingSupport）：
 * 注册 MP3/FLAC 扩展编码器后向 Mediabunny canEncodeAudio 询问当前布局与码率是否可编码。
 */
export async function probeAudioEncodingSupport(
    format: unknown,
    options: {numberOfChannels?: number; sampleRate?: number; bitrate?: number} = {},
): Promise<AudioEncodeSupport> {
    const desc = getAudioEncodingDescriptor(format);
    if (!desc) {
        return {format: String(format || "") as AudioEncodeFormat, supported: false, codec: "", mime: "", encoder: "", reason: "未知的音频格式"};
    }
    const base: AudioEncodeSupport = {format: desc.id, supported: false, codec: desc.codec, mime: desc.mime, encoder: desc.encoderLabel};
    if (desc.requiresWebCodecs && typeof (globalThis as any).AudioEncoder === "undefined") {
        return {...base, reason: "当前内核不支持 WebCodecs AudioEncoder"};
    }
    try {
        const mb = await loadMediaBunny();
        await ensureAudioEncoderRegistered(mb, desc.id);
        const numberOfChannels = Math.max(1, Math.min(8, Number(options.numberOfChannels) || 2));
        const sampleRate = Math.max(8000, Math.min(96000, Number(options.sampleRate) || 44100));
        const question: any = {numberOfChannels, sampleRate};
        if (!desc.isPcm) question.quality = new mb.Quality({bitrate: Math.max(1000, Number(options.bitrate) || 128000)});
        let ok = false;
        if (desc.codec === "aac") {
            ok = await mb.canEncodeAudio("aac", {...question, fullCodecString: AAC_LC_CODEC_STRING});
        }
        if (!ok) ok = await mb.canEncodeAudio(desc.codec, question);
        return ok ? {...base, supported: true} : {...base, reason: `当前内核缺少 ${desc.codec} 音频编码器`};
    } catch (e: any) {
        return {...base, reason: `能力探测失败：${e?.message || e}`};
    }
}

export interface AudioEncodeOptions {
    bitrate?: number;
    channelMode?: ChannelMode | string;
    onProgress?: (percent: number) => void;
}

/** 把已解码的 AudioBuffer 离线编码成目标格式（参考 AudioEncoder.encodeWithMediabunny）。 */
export async function encodeAudioBufferToFormat(
    buffer: AudioBuffer,
    format: unknown,
    options: AudioEncodeOptions = {},
): Promise<{bytes: Uint8Array; format: AudioEncodeFormat; mime: string; bitrate: number}> {
    const desc = getAudioEncodingDescriptor(format);
    if (!desc) throw new Error(`不支持的音频输出格式：${String(format)}`);
    const bitrate = normalizeAudioEncodeBitrate(options.bitrate, desc.id);
    if (desc.requiresWebCodecs && typeof (globalThis as any).AudioEncoder === "undefined") {
        throw new Error(`当前内核不支持 WebCodecs AudioEncoder，无法输出 ${desc.id.toUpperCase()}`);
    }
    const mb = await loadMediaBunny();
    await ensureAudioEncoderRegistered(mb, desc.id);
    const outputFormat = createAudioOutputFormat(mb, desc.id);
    const target = new mb.BufferTarget();
    const output = new mb.Output({format: outputFormat, target});
    const config = await audioEncodingConfigFor(mb, desc, bitrate, {
        numberOfChannels: buffer.numberOfChannels,
        sampleRate: buffer.sampleRate,
    });
    const audioSource = new mb.AudioBufferSource(config);
    output.addAudioTrack(audioSource);
    await output.start();
    options.onProgress?.(10);
    try {
        await audioSource.add(buffer);
        options.onProgress?.(80);
        await output.finalize();
    } catch (e: any) {
        try {
            await output.cancel?.();
        } catch {
            // ignore
        }
        throw new Error(`音频编码为 ${desc.id.toUpperCase()} 失败：${e?.message || e}`);
    }
    options.onProgress?.(100);
    const encoded = target.buffer;
    if (!encoded) throw new Error(`音频编码为 ${desc.id.toUpperCase()} 没有产出数据`);
    const bytes = encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded);
    return {bytes, format: desc.id, mime: desc.mime, bitrate};
}

/** 读取音频文件，按声道模式降混后离线转码为目标格式并写入输出目录。 */
export async function convertAudioFileToFormat(
    audioPath: string,
    format: unknown,
    outDir?: string,
    options: AudioEncodeOptions = {},
): Promise<{path: string; bytes: Uint8Array; format: AudioEncodeFormat; mime: string; bitrate: number}> {
    const desc = getAudioEncodingDescriptor(format);
    if (!desc) throw new Error(`不支持的音频输出格式：${String(format)}`);
    const data = await readBinaryFile(audioPath);
    const decoded = await decodeAudioBuffer(data);
    const mode = normalizeChannelMode(options.channelMode);
    const buffer = downmixAudioBuffer(decoded, mode);
    const encoded = await encodeAudioBufferToFormat(buffer, desc.id, options);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const target = `${resolveOutputDir(audioPath, outDir)}/${base}-${desc.id}.${desc.extension}`;
    const path = await writeAudioBytes(target, encoded.bytes);
    return {path, ...encoded};
}

export interface AudioCleanupOptions {
    /** 高通滤波截止频率（Hz），<=0 关闭 */
    highPassHz: number;
    /** 噪声门阈值（dBFS），>=0 关闭 */
    noiseGateDb: number;
    /** 响度归一化目标（dBFS），<= -100 关闭 */
    normalizeDb: number;
    /** 声道处理:保留源声道/混为单声道/仅左声道/仅右声道 */
    channelMode: ChannelMode;
    /** WAV 输出位深（默认 16 位整数） */
    wavFormat?: WavSampleFormat | string;
}

export const DEFAULT_AUDIO_CLEANUP: AudioCleanupOptions = {
    highPassHz: 80,
    noiseGateDb: -45,
    normalizeDb: -16,
    channelMode: ChannelMode.Source,
};

export interface AudioChannelData {
    sampleRate: number;
    channels: Float32Array[];
}

export interface AudioSplitPart {
    index: number;
    start: number;
    end: number;
    channels: Float32Array[];
    sampleRate: number;
    bytes: Uint8Array;
}

function isAudioBuffer(buffer: AudioBuffer | AudioChannelData): buffer is AudioBuffer {
    return typeof (buffer as AudioBuffer).getChannelData === "function";
}

function copyChannels(buffer: AudioBuffer | AudioChannelData): Float32Array[] {
    const out: Float32Array[] = [];
    if (isAudioBuffer(buffer)) {
        const count = buffer.numberOfChannels;
        for (let c = 0; c < count; c++) out.push(Float32Array.from(buffer.getChannelData(c)));
    } else {
        for (const ch of buffer.channels) out.push(Float32Array.from(ch));
    }
    return out;
}

function sampleRateOf(buffer: AudioBuffer | AudioChannelData): number {
    return buffer.sampleRate || 44100;
}

export async function decodeAudioBuffer(data: ArrayBuffer): Promise<AudioBuffer> {
    const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) throw new Error("当前环境不支持 WebAudio，无法解码音频");
    const ctx = new Ctx();
    try {
        return await ctx.decodeAudioData(data.slice(0));
    } catch (e: any) {
        throw new Error(`音频解码失败：${e?.message || e}`);
    } finally {
        try {
            void ctx.close?.();
        } catch {
            // ignore
        }
    }
}

export const WavSampleFormat = {
    Int16: "int16",
    Int24: "int24",
    Float32: "float32",
} as const;

export type WavSampleFormat = (typeof WavSampleFormat)[keyof typeof WavSampleFormat];

export interface WavSampleFormatDescriptor {
    id: WavSampleFormat;
    label: string;
    shortLabel: string;
    bits: number;
    bytes: number;
    /** WAVE fmt 格式标签：1 = PCM 整数，3 = IEEE float。 */
    formatTag: 1 | 3;
    floating: boolean;
}

export const WAV_SAMPLE_FORMATS: readonly WavSampleFormatDescriptor[] = [
    {id: WavSampleFormat.Int16, label: "16 位整数 PCM（默认）", shortLabel: "16-bit", bits: 16, bytes: 2, formatTag: 1, floating: false},
    {id: WavSampleFormat.Int24, label: "24 位整数 PCM", shortLabel: "24-bit", bits: 24, bytes: 3, formatTag: 1, floating: false},
    {id: WavSampleFormat.Float32, label: "32 位浮点（IEEE float）", shortLabel: "32-bit float", bits: 32, bytes: 4, formatTag: 3, floating: true},
];

export function normalizeWavSampleFormat(value: unknown): WavSampleFormat {
    const raw = String(value || "").trim().toLowerCase().replace(/[_\s-]/g, "");
    if (raw === "24" || raw === "int24" || raw === "24bit" || raw === "pcm24") return WavSampleFormat.Int24;
    if (raw === "32" || raw === "32f" || raw === "float" || raw === "float32" || raw === "32float" || raw === "f32") return WavSampleFormat.Float32;
    return WavSampleFormat.Int16;
}

export function getWavSampleFormatDescriptor(value: unknown): WavSampleFormatDescriptor {
    const id = normalizeWavSampleFormat(value);
    return WAV_SAMPLE_FORMATS.find(item => item.id === id) || WAV_SAMPLE_FORMATS[0];
}

export function listWavSampleFormats(): WavSampleFormatDescriptor[] {
    return WAV_SAMPLE_FORMATS.map(item => ({...item}));
}

/** 32 位浮点 WAV 头为 58 字节（含 fmt 扩展与 fact 块），其余为 44 字节。 */
export function wavHeaderSize(format: unknown = "int16"): number {
    return normalizeWavSampleFormat(format) === WavSampleFormat.Float32 ? 58 : 44;
}

export function createWavHeader(
    numChannels: number,
    sampleRate: number,
    dataBytes: number,
    format: unknown = "int16",
): Uint8Array {
    const desc = getWavSampleFormatDescriptor(format);
    const channels = Math.max(1, Math.floor(Number(numChannels) || 1));
    const rate = Math.max(1, Math.floor(Number(sampleRate) || 44100));
    const bytes = Math.max(0, Math.floor(Number(dataBytes) || 0));
    const blockAlign = channels * desc.bytes;
    const header = wavHeaderSize(desc.id);
    const pad = bytes % 2;
    const out = new ArrayBuffer(header);
    const view = new DataView(out);
    const writeStr = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, header - 8 + bytes + pad, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, desc.floating ? 18 : 16, true);
    view.setUint16(20, desc.formatTag, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, desc.bits, true);
    let offset = 36;
    if (desc.floating) {
        view.setUint16(36, 0, true); // cbSize
        offset = 38;
        writeStr(offset, "fact");
        view.setUint32(offset + 4, 4, true);
        view.setUint32(offset + 8, Math.floor(bytes / blockAlign), true);
        offset += 12;
    }
    writeStr(offset, "data");
    view.setUint32(offset + 4, bytes, true);
    return new Uint8Array(out);
}

/** 按指定位深把声道帧写入交错 PCM/float 数据区（audio-cleanup 分段直写复用）。 */
export function writePcmFrames(
    view: DataView,
    pcmOffset: number,
    channels: Float32Array[],
    fromFrame: number,
    frameCount: number,
    targetFrame: number,
    format: unknown = "int16",
): void {
    const desc = getWavSampleFormatDescriptor(format);
    const numChannels = Math.max(1, channels.length);
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    let offset = pcmOffset + targetFrame * numChannels * desc.bytes;
    for (let i = 0; i < frameCount; i++) {
        for (let c = 0; c < numChannels; c++) {
            const raw = channels[c]?.[fromFrame + i] ?? 0;
            if (desc.id === WavSampleFormat.Float32) {
                view.setFloat32(offset, raw, true);
                offset += 4;
                continue;
            }
            const sample = clamp(raw);
            if (desc.id === WavSampleFormat.Int24) {
                const value = sample < 0 ? Math.round(sample * 0x800000) : Math.round(sample * 0x7fffff);
                view.setUint8(offset, value & 0xff);
                view.setUint8(offset + 1, (value >> 8) & 0xff);
                view.setUint8(offset + 2, (value >> 16) & 0xff);
                offset += 3;
                continue;
            }
            view.setInt16(offset, sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff), true);
            offset += 2;
        }
    }
}

export function encodeWav(channels: Float32Array[], sampleRate: number, format: unknown = "int16"): Uint8Array {
    const desc = getWavSampleFormatDescriptor(format);
    const channelCount = Math.max(1, channels.length);
    const frames = channels[0]?.length || 0;
    const dataBytes = frames * channelCount * desc.bytes;
    const header = createWavHeader(channelCount, sampleRate, dataBytes, desc.id);
    const pad = dataBytes % 2;
    const out = new Uint8Array(header.length + dataBytes + pad);
    out.set(header, 0);
    const view = new DataView(out.buffer);
    writePcmFrames(view, header.length, channels, 0, frames, 0, desc.id);
    return out;
}

export function splitAudioChannels(
    buffer: AudioBuffer | AudioChannelData,
    partSeconds: number,
    wavFormat: WavSampleFormat | string = WavSampleFormat.Int16,
): AudioSplitPart[] {
    if (!isFinite(partSeconds) || partSeconds <= 0) throw new Error("切分时长必须大于 0 秒");
    const sampleRate = sampleRateOf(buffer);
    const source = copyChannels(buffer);
    const totalFrames = source[0]?.length || 0;
    if (!totalFrames) throw new Error("音频没有可切分的内容");
    const partFrames = Math.max(1, Math.round(partSeconds * sampleRate));
    const parts: AudioSplitPart[] = [];
    let index = 1;
    for (let startFrame = 0; startFrame < totalFrames; startFrame += partFrames) {
        const endFrame = Math.min(totalFrames, startFrame + partFrames);
        const channels = source.map(ch => ch.subarray(startFrame, endFrame));
        const bytes = encodeWav(channels, sampleRate, wavFormat);
        parts.push({
            index,
            start: startFrame / sampleRate,
            end: endFrame / sampleRate,
            channels,
            sampleRate,
            bytes,
        });
        index += 1;
    }
    return parts;
}

function applyHighPass(samples: Float32Array, sampleRate: number, hz: number): void {
    if (!(hz > 0)) return;
    const dt = 1 / sampleRate;
    const rc = 1 / (2 * Math.PI * hz);
    const alpha = rc / (rc + dt);
    let prevX = samples[0] || 0;
    let prevY = 0;
    for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        const y = alpha * (prevY + x - prevX);
        prevX = x;
        prevY = y;
        samples[i] = y;
    }
}

function applyNoiseGate(samples: Float32Array, sampleRate: number, db: number): void {
    // 参考 audio-recorder：阈值低于 0 dB 才启用；平滑增益避免门限切换产生爆音
    if (!(db < 0)) return;
    const threshold = Math.pow(10, db / 20);
    const release = Math.exp(-1 / Math.max(1, sampleRate * 0.04));
    let env = 0;
    let gain = 1;
    const smooth = Math.exp(-1 / Math.max(1, sampleRate * 0.004));
    for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        const abs = Math.abs(x);
        env = abs > env ? abs : env * release;
        const target = env < threshold ? 0 : 1;
        gain = target + (gain - target) * smooth;
        samples[i] = x * gain;
    }
}

function applyNormalize(channels: Float32Array[], targetDb: number): void {
    if (targetDb <= -100) return;
    let sumSq = 0;
    let count = 0;
    let peak = 0;
    for (const ch of channels) {
        for (let i = 0; i < ch.length; i++) {
            const v = ch[i];
            sumSq += v * v;
            count += 1;
            if (Math.abs(v) > peak) peak = Math.abs(v);
        }
    }
    if (!count) return;
    const rms = Math.sqrt(sumSq / count);
    if (!(rms > 1e-8)) return;
    const target = Math.pow(10, targetDb / 20);
    let gain = target / rms;
    gain = Math.max(0.05, Math.min(gain, 16));
    if (peak * gain > 0.985) gain = 0.985 / peak;
    for (const ch of channels) {
        for (let i = 0; i < ch.length; i++) ch[i] = ch[i] * gain;
    }
}

export function cleanupAudioChannels(
    buffer: AudioBuffer | AudioChannelData,
    opts: Partial<AudioCleanupOptions> = {},
): AudioChannelData {
    const cfg = {...DEFAULT_AUDIO_CLEANUP, ...opts};
    const sampleRate = sampleRateOf(buffer);
    let channels = copyChannels(buffer);
    channels = downmixChannels(channels, cfg.channelMode);
    if (cfg.highPassHz > 0) {
        for (const ch of channels) applyHighPass(ch, sampleRate, cfg.highPassHz);
    }
    if (cfg.noiseGateDb < 0) {
        for (const ch of channels) applyNoiseGate(ch, sampleRate, cfg.noiseGateDb);
    }
    if (cfg.normalizeDb > -100) {
        applyNormalize(channels, cfg.normalizeDb);
    }
    return {sampleRate, channels};
}

export function resolveOutputDir(audioPath: string, outDir?: string): string {
    const raw = String(outDir || "").trim();
    if (!raw) return dirname(audioPath);
    if (raw.startsWith("/")) return raw.replace(/\/+$/, "");
    // Windows 盘符/UNC 绝对路径直接原样使用（交给原生 fs），不能补成 /data/E:/...
    if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("\\\\") || /^[A-Za-z]:$/.test(raw)) return raw.replace(/[\\/]+$/, "");
    if (raw.startsWith("data/") || raw.startsWith("data\\")) return `/${raw.replace(/\\/g, "/")}`.replace(/\/+$/, "");
    return `/data/${raw.replace(/\\/g, "/")}`.replace(/\/+$/, "");
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await readBinaryFile(path);
        return true;
    } catch {
        return false;
    }
}

export async function uniqueAudioOutputPath(path: string): Promise<string> {
    if (!(await pathExists(path))) return path;
    const ext = extname(path);
    const stem = path.slice(0, path.length - ext.length);
    for (let i = 2; i < 1000; i++) {
        const next = `${stem}-${i}${ext}`;
        if (!(await pathExists(next))) return next;
    }
    return `${stem}-${Date.now()}${ext}`;
}

async function writeAudioBytes(path: string, bytes: Uint8Array): Promise<string> {
    const target = await uniqueAudioOutputPath(path);
    const dir = dirname(target);
    if (dir) {
        try {
            await mkdir(dir);
        } catch {
            // 目录已存在
        }
    }
    await writeBinaryFile(target, bytes);
    return target;
}

export async function convertAudioFileToWav(
    audioPath: string,
    outDir?: string,
    channelMode: ChannelMode | string = ChannelMode.Source,
    wavFormat: WavSampleFormat | string = WavSampleFormat.Int16,
): Promise<{path: string; bytes: Uint8Array}> {
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const channels = downmixChannels(copyChannels(buffer), channelMode);
    const bytes = encodeWav(channels, buffer.sampleRate, wavFormat);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const target = `${resolveOutputDir(audioPath, outDir)}/${base}-wav.wav`;
    const path = await writeAudioBytes(target, bytes);
    return {path, bytes};
}

function resampleChannel(src: Float32Array, srcRate: number, dstRate: number, dstFrames: number): Float32Array {
    if (srcRate === dstRate && src.length === dstFrames) return Float32Array.from(src);
    const out = new Float32Array(dstFrames);
    if (!src.length || !dstFrames) return out;
    const ratio = srcRate / dstRate;
    for (let i = 0; i < dstFrames; i++) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = src[idx] ?? 0;
        const b = src[idx + 1] ?? a;
        out[i] = a + (b - a) * frac;
    }
    return out;
}

export const MIN_TRACK_PAN = -1;
export const MAX_TRACK_PAN = 1;

/** 把声像夹紧到 [-1, 1]（-1 最左，0 居中，+1 最右）；非数字回退 0，按 0.01 取整便于 UI 持久化。 */
export function clampTrackPan(raw: unknown): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0;
    const clamped = Math.max(MIN_TRACK_PAN, Math.min(MAX_TRACK_PAN, n));
    const rounded = Math.round(clamped * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

/**
 * 声像平衡法（参考 audio-recorder mixMath.ts panGains）：
 * 居中时左右均为 1（不衰减原混音），-1 只留左声道，+1 只留右声道；
 * 与 constant-power 声像不同，语音混音不需要居中 -3 dB 的补偿。
 */
export function panGains(raw: unknown): {left: number; right: number} {
    const n = Number(raw);
    const pan = Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
    return {
        left: Math.min(1, 1 - pan),
        right: Math.min(1, 1 + pan),
    };
}

/**
 * 多轨合成:所有轨道从 0 秒对齐叠加(参考 audio-recorder mergeAudioTracks),
 * 不同采样率线性重采样到最高采样率,声道数取最大(单声道轨复制到各声道)。
 * 提供 pans/gainsDb（按输入轨下标）时按参考实现放置：先乘逐轨线性增益，
 * 输出立体声时再按平衡法 panGains 分配到左右声道；输出单声道时 pan 不改变音量。
 * 立体声输出下：单声道轨按左右增益复制到双声道，立体声轨左右声道分别乘左右增益。
 * normalize=true 时仅在峰值超过 0.98 时整体缩放防削波。
 */
export function mergeAudioChannels(
    buffers: Array<AudioBuffer | AudioChannelData>,
    opts: {
        normalize?: boolean;
        channelMode?: ChannelMode | string;
        pans?: number[];
        gainsDb?: number[];
        stereo?: boolean;
    } = {},
): AudioChannelData {
    if (!buffers.length) throw new Error("合并音频需要至少一个音频文件");
    const sampleRate = Math.max(...buffers.map(sampleRateOf)) || 44100;
    let targetChannels = Math.max(...buffers.map(b => isAudioBuffer(b) ? b.numberOfChannels : b.channels.length));
    const mode = normalizeChannelMode(opts.channelMode);
    if (isMonoChannelMode(mode)) targetChannels = 1;
    const hasPan = Array.isArray(opts.pans) && opts.pans.some(p => clampTrackPan(p) !== 0);
    if (!isMonoChannelMode(mode) && targetChannels === 1 && (opts.stereo === true || hasPan)) targetChannels = 2;
    let frames = 0;
    for (const b of buffers) {
        const sr = sampleRateOf(b);
        const count = isAudioBuffer(b) ? b.length : (b.channels[0]?.length || 0);
        frames = Math.max(frames, Math.round(count / sr * sampleRate));
    }
    if (!(frames > 0)) throw new Error("合并音频没有可用的音频内容");
    const mixed: Float32Array[] = [];
    for (let c = 0; c < targetChannels; c++) mixed.push(new Float32Array(frames));
    for (let trackIndex = 0; trackIndex < buffers.length; trackIndex++) {
        const b = buffers[trackIndex];
        const sr = sampleRateOf(b);
        const srcChannels = isAudioBuffer(b)
            ? Array.from({length: b.numberOfChannels}, (_, i) => b.getChannelData(i))
            : b.channels;
        if (!srcChannels.length) continue;
        const gain = trackGainFactor(opts.gainsDb?.[trackIndex] ?? 0);
        const pan = targetChannels === 2 ? panGains(opts.pans?.[trackIndex] ?? 0) : {left: 1, right: 1};
        const leftGain = gain * pan.left;
        const rightGain = gain * pan.right;
        if (targetChannels === 2 && srcChannels.length >= 2) {
            const left = resampleChannel(srcChannels[0], sr, sampleRate, frames);
            const right = resampleChannel(srcChannels[1], sr, sampleRate, frames);
            const dstL = mixed[0];
            const dstR = mixed[1];
            for (let i = 0; i < frames; i++) {
                dstL[i] += left[i] * leftGain;
                dstR[i] += right[i] * rightGain;
            }
            continue;
        }
        if (targetChannels === 2) {
            // 单声道轨进立体声：同一样本按左右声像比例分别进入左右声道
            const mono = resampleChannel(srcChannels[0], sr, sampleRate, frames);
            const dstL = mixed[0];
            const dstR = mixed[1];
            for (let i = 0; i < frames; i++) {
                const sample = mono[i];
                dstL[i] += sample * leftGain;
                dstR[i] += sample * rightGain;
            }
            continue;
        }
        for (let c = 0; c < targetChannels; c++) {
            const src = srcChannels[Math.min(c, srcChannels.length - 1)];
            const resampled = resampleChannel(src, sr, sampleRate, frames);
            const dst = mixed[c];
            for (let i = 0; i < frames; i++) dst[i] += resampled[i] * gain;
        }
    }
    let channels = downmixChannels(mixed, mode);
    if (opts.normalize !== false) {
        let peak = 0;
        for (const ch of channels) {
            for (let i = 0; i < ch.length; i++) {
                const abs = Math.abs(ch[i]);
                if (abs > peak) peak = abs;
            }
        }
        if (peak > 0.98) {
            const gain = 0.98 / peak;
            for (const ch of channels) {
                for (let i = 0; i < ch.length; i++) ch[i] *= gain;
            }
        }
    }
    return {sampleRate, channels};
}

export async function mergeAudioFiles(
    audioPaths: string[],
    outDir?: string,
    opts: {
        normalize?: boolean;
        channelMode?: ChannelMode | string;
        outputName?: string;
        pans?: number[];
        gainsDb?: number[];
        stereo?: boolean;
        wavFormat?: WavSampleFormat | string;
    } = {},
): Promise<{path: string; bytes: Uint8Array; tracks: number; sampleRate: number; channels: number}> {
    const paths = audioPaths.map(p => String(p || "").trim()).filter(Boolean);
    if (!paths.length) throw new Error("合并音频需要至少一个音频路径");
    const buffers: AudioBuffer[] = [];
    for (const p of paths) {
        const data = await readBinaryFile(p);
        buffers.push(await decodeAudioBuffer(data));
    }
    const merged = mergeAudioChannels(buffers, opts);
    const bytes = encodeWav(merged.channels, merged.sampleRate, opts.wavFormat);
    const first = paths[0];
    const base = basename(first).replace(/\.[^.]+$/, "") || "merged";
    const target = `${resolveOutputDir(first, outDir)}/${opts.outputName || `${base}-merged.wav`}`;
    const outPath = await writeAudioBytes(target, bytes);
    return {path: outPath, bytes, tracks: paths.length, sampleRate: merged.sampleRate, channels: merged.channels.length};
}

export async function cleanupAudioFile(
    audioPath: string,
    opts: Partial<AudioCleanupOptions> = {},
    outDir?: string,
): Promise<{path: string; bytes: Uint8Array; options: AudioCleanupOptions}> {
    const options = {...DEFAULT_AUDIO_CLEANUP, ...opts, channelMode: normalizeChannelMode(opts.channelMode ?? DEFAULT_AUDIO_CLEANUP.channelMode)};
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const cleaned = cleanupAudioChannels(buffer, options);
    const bytes = encodeWav(cleaned.channels, cleaned.sampleRate, options.wavFormat);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const target = `${resolveOutputDir(audioPath, outDir)}/${base}-clean.wav`;
    const path = await writeAudioBytes(target, bytes);
    return {path, bytes, options};
}

export async function splitAudioFile(
    audioPath: string,
    partSeconds: number,
    outDir?: string,
    wavFormat: WavSampleFormat | string = WavSampleFormat.Int16,
): Promise<string[]> {
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const parts = splitAudioChannels(buffer, partSeconds, wavFormat);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const dir = resolveOutputDir(audioPath, outDir);
    const paths: string[] = [];
    for (const part of parts) {
        const target = `${dir}/${base}-part${part.index}.wav`;
        paths.push(await writeAudioBytes(target, part.bytes));
    }
    return paths;
}

/** 按章节切分的一段：从 startSeconds 开始，产物文件名使用章节标题。 */
export interface AudioSplitCut {
    startSeconds: number;
    title: string;
}

export interface AudioCutRange {
    startFrame: number;
    endFrame: number;
    cut: AudioSplitCut | null;
}

/** 从媒体标记中取章节切点（忽略书签；按时间升序）。参考 SplitService.chapterCutsOf。 */
export function chapterCutsFromMarks(
    marks: ReadonlyArray<{t?: number; time?: number; kind?: string; label?: string; title?: string}>,
): AudioSplitCut[] {
    return (marks || [])
        .filter(mark => String((mark as any)?.kind || "") === "chapter")
        .map(mark => ({
            startSeconds: Number((mark as any)?.t ?? (mark as any)?.time),
            title: String((mark as any)?.label ?? (mark as any)?.title ?? "").trim(),
        }))
        .filter(cut => Number.isFinite(cut.startSeconds) && cut.startSeconds >= 0)
        .sort((a, b) => a.startSeconds - b.startSeconds);
}

/** 把章节切点换算成帧区间：0 到首个章节也会成为独立片段；重复/越界切点忽略，0 秒章节可命名第一段。 */
export function computeAudioCutRanges(
    cuts: readonly AudioSplitCut[],
    sampleRate: number,
    totalFrames: number,
): AudioCutRange[] {
    const sr = Math.max(1, Math.floor(Number(sampleRate) || 1));
    const total = Math.max(0, Math.floor(Number(totalFrames) || 0));
    const byStart = new Map<number, AudioSplitCut | null>([[0, null]]);
    for (const cut of cuts || []) {
        const seconds = Number(cut?.startSeconds);
        if (!Number.isFinite(seconds) || seconds < 0) continue;
        const start = Math.floor(seconds * sr);
        if (start < 0 || start >= total) continue;
        const existing = byStart.get(start);
        if (existing === undefined || (start === 0 && existing === null)) {
            byStart.set(start, {startSeconds: Math.max(0, Number(cut.startSeconds) || 0), title: String(cut.title || "")});
        }
    }
    const entries = [...byStart.entries()].sort(([a], [b]) => a - b);
    return entries.map(([startFrame, cut], index) => ({
        startFrame,
        endFrame: entries[index + 1]?.[0] ?? total,
        cut,
    }));
}

/** 参考 audio-recorder utils/fileNames.toFileNameSegment：清洗章节标题为安全文件名片段。 */
export function toAudioFileNameSegment(text: string, fallback: string): string {
    const cleaned = String(text ?? "")
        .replace(/[\\/:*?"<>|]/g, "-")
        .replace(/\./g, "-")
        .replace(/-+/g, "-")
        .replace(/^[\s-]+|[\s-]+$/g, "")
        .trim();
    return cleaned || fallback;
}

function uniqueAudioFileNameSegment(name: string, taken: Set<string>): string {
    let candidate = name;
    let counter = 2;
    while (taken.has(candidate)) {
        candidate = `${name}-${counter}`;
        counter++;
    }
    taken.add(candidate);
    return candidate;
}

/** 按章节切点把已解码音频切成多段（WAV），每段带对应章节标题；没有有效切点时抛错。 */
export function splitAudioChannelsByCuts(
    buffer: AudioBuffer | AudioChannelData,
    cuts: readonly AudioSplitCut[],
    wavFormat: WavSampleFormat | string = WavSampleFormat.Int16,
): AudioSplitPart[] {
    if (!cuts || !cuts.length) throw new Error("当前音频没有可用于切分的章节");
    const sampleRate = sampleRateOf(buffer);
    const source = copyChannels(buffer);
    const totalFrames = source[0]?.length || 0;
    if (!totalFrames) throw new Error("音频没有可切分的内容");
    const ranges = computeAudioCutRanges(cuts, sampleRate, totalFrames);
    const validCuts = ranges.filter(range => range.startFrame < totalFrames && range.cut !== null);
    if (!validCuts.length) {
        throw new Error("章节切点都不在音频时长内");
    }
    const parts: AudioSplitPart[] = [];
    let index = 1;
    for (const range of ranges) {
        if (range.startFrame >= totalFrames) continue;
        const endFrame = Math.min(totalFrames, range.endFrame);
        if (endFrame <= range.startFrame) continue;
        const channels = source.map(ch => ch.subarray(range.startFrame, endFrame));
        const bytes = encodeWav(channels, sampleRate, wavFormat);
        parts.push({
            index,
            start: range.startFrame / sampleRate,
            end: endFrame / sampleRate,
            channels,
            sampleRate,
            bytes,
        });
        index += 1;
    }
    return parts;
}

/** 按章节切点切分音频文件：文件名用章节标题（非法字符替换/重名追加 -2），无标题回退 base-序号。 */
export async function splitAudioFileByCuts(
    audioPath: string,
    cuts: readonly AudioSplitCut[],
    outDir?: string,
    wavFormat: WavSampleFormat | string = WavSampleFormat.Int16,
): Promise<string[]> {
    if (!cuts || !cuts.length) throw new Error("当前音频没有可用于切分的章节");
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const parts = splitAudioChannelsByCuts(buffer, cuts, wavFormat);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const dir = resolveOutputDir(audioPath, outDir);
    const ranges = computeAudioCutRanges(cuts, buffer.sampleRate, buffer.length);
    const taken = new Set<string>();
    const paths: string[] = [];
    for (let i = 0; i < parts.length; i++) {
        const cut = ranges[i]?.cut || null;
        const fallback = `${base}-${i + 1}`;
        const segment = toAudioFileNameSegment(cut?.title || "", fallback);
        const uniqueSegment = uniqueAudioFileNameSegment(segment, taken);
        const target = `${dir}/${uniqueSegment}.wav`;
        paths.push(await writeAudioBytes(target, parts[i].bytes));
    }
    return paths;
}

export function audioDurationOf(buffer: AudioBuffer | AudioChannelData): number {
    const sr = sampleRateOf(buffer);
    const frames = isAudioBuffer(buffer)
        ? buffer.length
        : (buffer.channels[0]?.length || 0);
    return frames / sr;
}

// ===== 录音逐轨增益（参考 audio-recorder recording/mixMath.ts）=====

export const MIN_TRACK_GAIN_DB = -24;
export const MAX_TRACK_GAIN_DB = 24;

/** 把增益（dB）夹紧到参考实现范围 [-24, +24]；非数字/空值回退 0 dB。 */
export function clampTrackGainDb(raw: unknown): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0;
    const clamped = Math.max(MIN_TRACK_GAIN_DB, Math.min(MAX_TRACK_GAIN_DB, n));
    return Math.round(clamped * 10) / 10;
}

/** dB → 线性增益因子：gainFactor(db) = 10^(db/20)，0 dB 为 1。 */
export function trackGainFactor(db: unknown): number {
    const d = clampTrackGainDb(db);
    return d === 0 ? 1 : Math.pow(10, d / 20);
}

// ===== 输入处理配置（参考 audio-recorder TrackProcessingMode / AudioStreamHandler）=====

/** 每轨采集时的浏览器音频处理档位：跟随全局开关 / 语音（全部开启）/ 原始（全部关闭）。 */
export const TrackProcessingMode = {
    Global: "global",
    Voice: "voice",
    Raw: "raw",
} as const;

export type TrackProcessingMode = (typeof TrackProcessingMode)[keyof typeof TrackProcessingMode];

export function normalizeTrackProcessingMode(value: unknown): TrackProcessingMode {
    return Object.values(TrackProcessingMode).find(mode => mode === value) ?? TrackProcessingMode.Global;
}

export interface AudioProcessingConstraints {
    noiseSuppression: boolean;
    echoCancellation: boolean;
    autoGainControl: boolean;
}

/** 语音档位：三项浏览器滤镜全开（适合房间里的麦克风）。 */
export const VOICE_PROCESSING: Readonly<AudioProcessingConstraints> = Object.freeze({
    noiseSuppression: true,
    echoCancellation: true,
    autoGainControl: true,
});

/** 原始档位：三项全关（适合系统回环、线路输入或已处理耳机）。 */
export const RAW_PROCESSING: Readonly<AudioProcessingConstraints> = Object.freeze({
    noiseSuppression: false,
    echoCancellation: false,
    autoGainControl: false,
});

/** 根据音轨自身档位返回 getUserMedia 约束：global 沿用全局三项，voice/raw 用固定档位。 */
export function trackProcessingConstraints(
    mode: unknown,
    sessionWide: AudioProcessingConstraints,
): Readonly<AudioProcessingConstraints> {
    const normalized = normalizeTrackProcessingMode(mode);
    if (normalized === TrackProcessingMode.Voice) return VOICE_PROCESSING;
    if (normalized === TrackProcessingMode.Raw) return RAW_PROCESSING;
    return sessionWide;
}

// ===== 静音声道检测（参考 audio-recorder recording/silentChannelDetector）=====

export const SILENT_CHANNEL_FLOOR_DB = -60;
export const SILENT_CHANNEL_MIN_GAP_DB = 40;
export const SILENT_CHANNEL_MIN_AUDIO_DB = -45;
export const SILENT_CHANNEL_ANALYSIS_WINDOW_SECONDS = 0.25;
export const SILENT_CHANNEL_MAX_DECODE_SECONDS = 20 * 60;

export interface SilentChannelResult {
    /** 静音声道下标（0=左，1=右）。 */
    silentChannel: 0 | 1;
    /** 有声音的声道下标。 */
    audioChannel: 0 | 1;
    /** 保留有声声道时对应的单声道模式。 */
    keepMode: ChannelMode;
}

export interface ChannelBalanceOptions {
    floorDb?: number;
    minGapDb?: number;
    minAudioDb?: number;
    windowFrames?: number;
}

function rmsToDb(rms: number): number {
    return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

/** 固定窗口内最高 RMS（保留短促真实声音，不被整段时长稀释）；包含末尾不足一窗的部分。 */
function peakWindowRmsDb(samples: Float32Array, windowFrames: number): number {
    if (samples.length === 0) return -Infinity;
    const size = Math.max(1, Math.floor(windowFrames));
    let peakRms = 0;
    for (let start = 0; start < samples.length; start += size) {
        const end = Math.min(samples.length, start + size);
        let sumSquares = 0;
        for (let i = start; i < end; i++) {
            const sample = samples[i] ?? 0;
            sumSquares += sample * sample;
        }
        peakRms = Math.max(peakRms, Math.sqrt(sumSquares / (end - start)));
    }
    return rmsToDb(peakRms);
}

/** 双声道中恰好一路长期静音而另一路有明显声音（单麦经双输入接口的典型现象）时返回建议保留的声道。 */
export function analyzeChannelBalance(
    channels: Float32Array[],
    options: ChannelBalanceOptions = {},
): SilentChannelResult | null {
    if (channels.length !== 2) return null;
    const left = channels[0];
    const right = channels[1];
    if (!left || !right) return null;
    const floorDb = options.floorDb ?? SILENT_CHANNEL_FLOOR_DB;
    const minGapDb = options.minGapDb ?? SILENT_CHANNEL_MIN_GAP_DB;
    const minAudioDb = options.minAudioDb ?? SILENT_CHANNEL_MIN_AUDIO_DB;
    const windowFrames = options.windowFrames ?? Math.max(left.length, 1);
    const leftDb = peakWindowRmsDb(left, windowFrames);
    const rightDb = peakWindowRmsDb(right, windowFrames);
    const leftSilent = leftDb <= floorDb;
    const rightSilent = rightDb <= floorDb;
    if (leftSilent === rightSilent) return null;
    if (rightSilent && leftDb >= minAudioDb && leftDb - rightDb >= minGapDb) {
        return {silentChannel: 1, audioChannel: 0, keepMode: ChannelMode.MonoLeft};
    }
    if (leftSilent && rightDb >= minAudioDb && rightDb - leftDb >= minGapDb) {
        return {silentChannel: 0, audioChannel: 1, keepMode: ChannelMode.MonoRight};
    }
    return null;
}

/** 对已解码的 AudioBuffer 做静音声道分析：非双声道或超过 20 分钟直接跳过；失败/不适用返回 null。 */
export function analyzeSilentChannelBuffer(
    buffer: AudioBuffer,
    options: ChannelBalanceOptions = {},
): SilentChannelResult | null {
    try {
        if (buffer.numberOfChannels !== 2 || buffer.duration > SILENT_CHANNEL_MAX_DECODE_SECONDS) return null;
        return analyzeChannelBalance([buffer.getChannelData(0), buffer.getChannelData(1)], {
            ...options,
            windowFrames: options.windowFrames ?? Math.max(
                1,
                Math.round(buffer.sampleRate * SILENT_CHANNEL_ANALYSIS_WINDOW_SECONDS),
            ),
        });
    } catch {
        return null;
    }
}

/** 解码刚保存的录音 Blob 并检测静音声道；任何解码/格式失败都吞掉返回 null，不影响保存流程。 */
export async function detectSilentChannelInBlob(
    blob: Blob,
    options: ChannelBalanceOptions = {},
): Promise<SilentChannelResult | null> {
    try {
        const data = await blob.arrayBuffer();
        const buffer = await decodeAudioBuffer(data);
        return analyzeSilentChannelBuffer(buffer, options);
    } catch {
        return null;
    }
}