// 音频文件信息（参考 audio-recorder AudioFileAnalyzer / AudioFileInfoModal）。
// 优先读取 WAV 容器头（不整文件解码），其他容器用浏览器解码兜底补齐时长/采样率/声道。
import {readBinaryFile} from "../api/file";
import {decodeAudioToBuffer} from "./audio-pcm";
import {basename, extname} from "./path";

export interface AudioFileInfo {
    path: string;
    fileName: string;
    fileSizeBytes: number;
    container: string;
    codec: string;
    durationSeconds?: number;
    sampleRate?: number;
    channels?: number;
    bitDepth?: number;
    bitrateKbps?: number;
    decodedFallback: boolean;
    decodeError?: string;
}

export interface WavHeaderInfo {
    container: string;
    codec: string;
    durationSeconds?: number;
    sampleRate?: number;
    channels?: number;
    bitDepth?: number;
    bitrateKbps?: number;
    dataBytes?: number;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
    let out = "";
    for (let i = 0; i < length && offset + i < bytes.length; i++) out += String.fromCharCode(bytes[offset + i]);
    return out;
}

function wavCodecName(tag: number): string {
    switch (tag) {
        case 1: return "PCM";
        case 3: return "IEEE Float";
        case 6: return "A-law";
        case 7: return "mu-law";
        case 0x11: return "IMA ADPCM";
        case 0x55: return "MPEG Audio";
        default: return `WAV 格式 0x${tag.toString(16).padStart(4, "0")}`;
    }
}

/** 解析 RIFF/WAVE 的 fmt/data 头；非 WAV 或损坏返回 null。 */
export function parseWavHeaderInfo(bytes: Uint8Array): WavHeaderInfo | null {
    if (!bytes || bytes.byteLength < 12) return null;
    if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let formatTag = 0;
    let channels = 0;
    let sampleRate = 0;
    let byteRate = 0;
    let blockAlign = 0;
    let bitsPerSample = 0;
    let dataBytes = 0;
    let factSamples = 0;
    let sawFmt = false;
    while (offset + 8 <= bytes.byteLength) {
        const id = ascii(bytes, offset, 4);
        const size = view.getUint32(offset + 4, true);
        const body = offset + 8;
        if (id === "fmt " && size >= 16 && body + 16 <= bytes.byteLength) {
            formatTag = view.getUint16(body, true);
            channels = view.getUint16(body + 2, true);
            sampleRate = view.getUint32(body + 4, true);
            byteRate = view.getUint32(body + 8, true);
            blockAlign = view.getUint16(body + 12, true);
            bitsPerSample = view.getUint16(body + 14, true);
            if (formatTag === 0xFFFE && size >= 40 && body + 26 <= bytes.byteLength) {
                const sub = view.getUint16(body + 24, true);
                if (sub) formatTag = sub;
            }
            sawFmt = true;
        } else if (id === "data") {
            dataBytes = Math.min(size, Math.max(0, bytes.byteLength - body));
        } else if (id === "fact" && size >= 4 && body + 4 <= bytes.byteLength) {
            factSamples = view.getUint32(body, true);
        }
        const advance = 8 + size + (size % 2);
        if (advance <= 0) break;
        offset += advance;
    }
    if (!sawFmt || !channels || !sampleRate) return null;
    const effectiveBytes = dataBytes || Math.max(0, bytes.byteLength - 44);
    const durationFromBytes = byteRate > 0 && effectiveBytes > 0 ? effectiveBytes / byteRate : undefined;
    const durationFromFact = factSamples > 0 && sampleRate > 0 ? factSamples / sampleRate : undefined;
    const durationSeconds = durationFromBytes ?? durationFromFact;
    const bitrateKbps = byteRate > 0
        ? (byteRate * 8) / 1000
        : durationSeconds && durationSeconds > 0 ? (bytes.byteLength * 8 / durationSeconds) / 1000 : undefined;
    return {
        container: "WAVE (RIFF)",
        codec: wavCodecName(formatTag),
        durationSeconds,
        sampleRate,
        channels,
        bitDepth: bitsPerSample || undefined,
        bitrateKbps,
        dataBytes: dataBytes || undefined,
        ...(blockAlign ? {} : {}),
    };
}

export function inferContainerAndCodec(path: string): {container: string; codec: string} {
    const ext = extname(String(path || "")).toLowerCase().replace(/^\./, "");
    switch (ext) {
        case "wav": return {container: "WAVE (RIFF)", codec: "PCM / Float"};
        case "mp3": return {container: "MP3", codec: "MPEG Audio"};
        case "m4a":
        case "mp4": return {container: "MP4 / M4A", codec: "AAC / ALAC"};
        case "aac": return {container: "ADTS AAC", codec: "AAC"};
        case "flac": return {container: "FLAC", codec: "FLAC"};
        case "ogg": return {container: "Ogg", codec: "Vorbis / Opus"};
        case "opus": return {container: "Ogg Opus", codec: "Opus"};
        case "webm": return {container: "WebM", codec: "Opus / Vorbis"};
        case "mov": return {container: "QuickTime", codec: "AAC / PCM"};
        case "mkv": return {container: "Matroska", codec: "AAC / Opus"};
        default: return {container: ext ? ext.toUpperCase() : "未知", codec: "未知"};
    }
}

export function formatByteSize(bytes: number): string {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatInfoDuration(seconds: number | undefined): string {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < 0) return "未知";
    const total = Math.floor(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    const base = h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
    return s % 1 ? `${base}.${String(Math.round((s % 1) * 1000)).padStart(3, "0").replace(/0+$/, "")}` : base;
}

export async function inspectAudioFile(plugin: any, audioPath: string): Promise<AudioFileInfo> {
    const path = String(audioPath || "").trim();
    if (!path) throw new Error("未指定音频文件");
    let bytes: Uint8Array;
    try {
        const raw = await readBinaryFile(path);
        bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
    } catch (e: any) {
        throw new Error(`读取音频失败：${e?.message || e}`);
    }
    const inferred = inferContainerAndCodec(path);
    const info: AudioFileInfo = {
        path,
        fileName: basename(path),
        fileSizeBytes: bytes.byteLength,
        container: inferred.container,
        codec: inferred.codec,
        decodedFallback: false,
    };
    const wav = parseWavHeaderInfo(bytes);
    if (wav) {
        info.container = wav.container;
        info.codec = wav.codec;
        info.durationSeconds = wav.durationSeconds;
        info.sampleRate = wav.sampleRate;
        info.channels = wav.channels;
        info.bitDepth = wav.bitDepth;
        info.bitrateKbps = wav.bitrateKbps;
        return info;
    }
    try {
        const buffer = await decodeAudioToBuffer(bytes);
        info.sampleRate = Number(buffer?.sampleRate) || undefined;
        info.channels = Number(buffer?.numberOfChannels) || undefined;
        const dur = Number(buffer?.duration);
        info.durationSeconds = Number.isFinite(dur) && dur > 0 ? dur : undefined;
        info.decodedFallback = true;
        if (!info.bitrateKbps && info.durationSeconds && info.durationSeconds > 0) {
            info.bitrateKbps = (info.fileSizeBytes * 8 / info.durationSeconds) / 1000;
        }
    } catch (e: any) {
        info.decodeError = String(e?.message || e || "解码失败");
    }
    return info;
}

export function formatAudioFileInfo(info: AudioFileInfo): string {
    const lines = [
        `- 文件名：${info.fileName || basename(info.path)}`,
        `- 路径：\`${info.path}\``,
        `- 文件大小：${formatByteSize(info.fileSizeBytes)}（${info.fileSizeBytes} 字节）`,
        `- 时长：${formatInfoDuration(info.durationSeconds)}`,
        `- 容器格式：${info.container || "未知"}`,
        `- 音频编码：${info.codec || "未知"}`,
        `- 采样率：${info.sampleRate ? `${info.sampleRate} Hz` : "未知"}`,
        `- 声道数：${info.channels ? `${info.channels}` : "未知"}`,
    ];
    if (info.bitDepth) lines.push(`- 位深：${info.bitDepth} bit`);
    if (info.bitrateKbps && Number.isFinite(info.bitrateKbps)) {
        lines.push(`- 码率：${Math.round(info.bitrateKbps)} kbps`);
    }
    if (info.decodeError) lines.push(`- 解码补充信息失败：${info.decodeError}`);
    return lines.join("\n");
}