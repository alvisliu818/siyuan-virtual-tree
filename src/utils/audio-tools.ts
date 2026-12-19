// 音频文件工具（参考 audio-recorder 的格式转换 / 切分 / 清理能力，按功能并入现有媒体工具）
// 浏览器内使用 WebAudio 解码，再以 WAV 输出；不依赖 ffmpeg 或第三方库。
import {mkdir, readBinaryFile, writeBinaryFile} from "../api/file";
import {basename, dirname, extname} from "./path";

export interface AudioCleanupOptions {
    /** 高通滤波截止频率（Hz），<=0 关闭 */
    highPassHz: number;
    /** 噪声门阈值（dBFS），>=0 关闭 */
    noiseGateDb: number;
    /** 响度归一化目标（dBFS），<= -100 关闭 */
    normalizeDb: number;
}

export const DEFAULT_AUDIO_CLEANUP: AudioCleanupOptions = {
    highPassHz: 80,
    noiseGateDb: -45,
    normalizeDb: -16,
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

export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array {
    const channelCount = Math.max(1, channels.length);
    const frames = channels[0]?.length || 0;
    const dataBytes = frames * channelCount * 2;
    const out = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(out);
    const writeStr = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * channelCount * 2, true);
    view.setUint16(32, channelCount * 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataBytes, true);
    let offset = 44;
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channelCount; c++) {
            const sample = clamp(channels[c]?.[i] ?? 0);
            view.setInt16(offset, sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff), true);
            offset += 2;
        }
    }
    return new Uint8Array(out);
}

export function splitAudioChannels(
    buffer: AudioBuffer | AudioChannelData,
    partSeconds: number,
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
        const bytes = encodeWav(channels, sampleRate);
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
    const channels = copyChannels(buffer);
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
    if (raw.startsWith("data/")) return `/${raw}`.replace(/\/+$/, "");
    return `/data/${raw}`.replace(/\/+$/, "");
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

export async function convertAudioFileToWav(audioPath: string, outDir?: string): Promise<{path: string; bytes: Uint8Array}> {
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const channels = copyChannels(buffer);
    const bytes = encodeWav(channels, buffer.sampleRate);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const target = `${resolveOutputDir(audioPath, outDir)}/${base}-wav.wav`;
    const path = await writeAudioBytes(target, bytes);
    return {path, bytes};
}

export async function cleanupAudioFile(
    audioPath: string,
    opts: Partial<AudioCleanupOptions> = {},
    outDir?: string,
): Promise<{path: string; bytes: Uint8Array; options: AudioCleanupOptions}> {
    const options = {...DEFAULT_AUDIO_CLEANUP, ...opts};
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const cleaned = cleanupAudioChannels(buffer, options);
    const bytes = encodeWav(cleaned.channels, cleaned.sampleRate);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const target = `${resolveOutputDir(audioPath, outDir)}/${base}-clean.wav`;
    const path = await writeAudioBytes(target, bytes);
    return {path, bytes, options};
}

export async function splitAudioFile(
    audioPath: string,
    partSeconds: number,
    outDir?: string,
): Promise<string[]> {
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const parts = splitAudioChannels(buffer, partSeconds);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const dir = resolveOutputDir(audioPath, outDir);
    const paths: string[] = [];
    for (const part of parts) {
        const target = `${dir}/${base}-part${part.index}.wav`;
        paths.push(await writeAudioBytes(target, part.bytes));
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