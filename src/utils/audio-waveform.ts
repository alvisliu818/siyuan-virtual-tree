// 音频波形峰值提取与缓存（按功能并入自 audio-recorder 增强播放器）。
// 只读解码音频数据，按固定分辨率计算 0..1 归一化峰值；首次命中后按内容键缓存，
// 播放器切换文件或多次打开同一音频时不重复解码。
import {decodeAudioBuffer} from "./audio-tools";

export interface WaveformExtractionOptions {
    onProgress?: (peaks: number[]) => void;
    shouldAbort?: () => boolean;
    chunkBuckets?: number;
    yieldControl?: () => Promise<void>;
}

export interface WaveformExtractionResult {
    peaks: number[];
    duration: number;
    sampleRate: number;
    channels: number;
}

export const WAVEFORM_BUCKETS = 1024;
/** 波形只取幅度包络，用低采样率离线上下文解码可避免长录音产生数百 MB 原生 PCM。 */
export const WAVEFORM_DECODE_SAMPLE_RATE = 8000;
const MAX_WAVEFORM_BYTES = 1024 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;

let waveformDecodeContext: OfflineAudioContext | null = null;

async function decodeForWaveform(data: ArrayBuffer): Promise<AudioBuffer> {
    const Offline = (window as any).OfflineAudioContext || (window as any).webkitOfflineAudioContext;
    if (Offline) {
        const ctx = waveformDecodeContext || (waveformDecodeContext = new Offline(1, 1, WAVEFORM_DECODE_SAMPLE_RATE));
        try {
            return await ctx.decodeAudioData(data.slice(0));
        } catch (e: any) {
            throw new Error(`音频解码失败：${e?.message || e}`);
        }
    }
    // 平台缺少 OfflineAudioContext 时回退到实时上下文解码（正确性不依赖采样率）
    return await decodeAudioBuffer(data);
}

function defaultYield(): Promise<void> {
    return new Promise(resolve => window.setTimeout(resolve, 0));
}

function bucketPeak(channels: Float32Array[], start: number, end: number): number {
    const channelCount = Math.max(1, channels.length);
    let maxAmplitude = 0;
    for (let frame = start; frame < end; frame++) {
        let mixed = 0;
        for (let c = 0; c < channelCount; c++) {
            mixed += channels[c]?.[frame] ?? 0;
        }
        const amplitude = Math.abs(mixed / channelCount);
        if (amplitude > maxAmplitude) maxAmplitude = amplitude;
    }
    return maxAmplitude;
}

function normalizePeaks(peaks: number[], max: number): number[] {
    if (max > 0) {
        for (let i = 0; i < peaks.length; i++) peaks[i] = (peaks[i] ?? 0) / max;
    }
    return peaks;
}

/** 分块异步计算峰值，避免长录音在主线程上一次卡顿；每块后回调进度。 */
export async function computeWaveformPeaksProgressive(
    channels: Float32Array[],
    bucketCount: number,
    options: WaveformExtractionOptions = {},
): Promise<number[]> {
    const buckets = Number.isFinite(bucketCount) ? Math.floor(bucketCount) : 0;
    const first = channels[0];
    if (buckets <= 0 || !first) return [];
    const frameCount = first.length;
    if (frameCount === 0) return new Array<number>(buckets).fill(0);

    const chunkBuckets = Math.max(1, Math.floor(options.chunkBuckets ?? 64));
    const yieldControl = options.yieldControl ?? defaultYield;
    const raw = new Array<number>(buckets).fill(0);
    const framesPerBucket = frameCount / buckets;
    let runningMax = 0;

    for (let chunkStart = 0; chunkStart < buckets; chunkStart += chunkBuckets) {
        if (options.shouldAbort?.()) return raw;
        const chunkEnd = Math.min(buckets, chunkStart + chunkBuckets);
        for (let bucket = chunkStart; bucket < chunkEnd; bucket++) {
            const start = Math.floor(bucket * framesPerBucket);
            const end = bucket === buckets - 1 ? frameCount : Math.floor((bucket + 1) * framesPerBucket);
            const peak = bucketPeak(channels, start, end);
            raw[bucket] = peak;
            if (peak > runningMax) runningMax = peak;
        }
        options.onProgress?.(normalizePeaks(raw.slice(), runningMax));
        if (chunkEnd < buckets) await yieldControl();
    }
    return normalizePeaks(raw, runningMax);
}

/** 把固定高分辨率峰值降采样到画布所需柱数，取每组最大值。 */
export function downsamplePeaks(peaks: number[], target: number): number[] {
    if (target <= 0) return [];
    if (peaks.length <= target) return peaks;
    const out = new Array<number>(target).fill(0);
    const per = peaks.length / target;
    for (let i = 0; i < target; i++) {
        const start = Math.floor(i * per);
        const end = i === target - 1 ? peaks.length : Math.floor((i + 1) * per);
        let max = 0;
        for (let j = start; j < end; j++) {
            const v = peaks[j] ?? 0;
            if (v > max) max = v;
        }
        out[i] = max;
    }
    return out;
}

/** 结合路径/大小/头尾抽样字节生成内容键：同名文件被替换后不会复用旧波形。 */
export function waveformContentKey(path: string, bytes: Uint8Array): string {
    let hash = 2166136261;
    const mix = (b: number) => {
        hash ^= b;
        hash = Math.imul(hash, 16777619);
    };
    const len = bytes.length;
    const points = [0, Math.max(0, Math.floor(len / 2) - 64), Math.max(0, len - 128)];
    for (const start of points) {
        const end = Math.min(len, start + 128);
        for (let i = start; i < end; i++) mix(bytes[i]);
    }
    return `${path}:${len}:${(hash >>> 0).toString(36)}`;
}

/** 最多解码并计算固定 1024 桶峰值；超大文件直接拒绝，调用方回退到普通播放条。 */
export async function extractWaveformPeaks(
    data: ArrayBuffer,
    bucketCount = WAVEFORM_BUCKETS,
    options: WaveformExtractionOptions = {},
): Promise<WaveformExtractionResult> {
    if (!data || data.byteLength <= 0) throw new Error("音频为空");
    if (data.byteLength > MAX_WAVEFORM_BYTES) throw new Error("音频文件过大，已跳过波形生成");
    const buffer = await decodeForWaveform(data);
    const channels: Float32Array[] = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    const peaks = await computeWaveformPeaksProgressive(channels, bucketCount, options);
    return {
        peaks,
        duration: buffer.duration,
        sampleRate: buffer.sampleRate,
        channels: buffer.numberOfChannels,
    };
}

/** 有界 LRU 峰值缓存。 */
export class WaveformPeakCache {
    private entries = new Map<string, number[]>();

    constructor(private readonly maxEntries = MAX_CACHE_ENTRIES) {}

    get(key: string): number[] | undefined {
        const hit = this.entries.get(key);
        if (hit === undefined) return undefined;
        this.entries.delete(key);
        this.entries.set(key, hit);
        return hit;
    }

    set(key: string, peaks: number[]): void {
        if (this.entries.has(key)) this.entries.delete(key);
        this.entries.set(key, peaks);
        while (this.entries.size > this.maxEntries) {
            const first = this.entries.keys().next().value as string | undefined;
            if (first === undefined) break;
            this.entries.delete(first);
        }
    }

    clear(): void {
        this.entries.clear();
    }
}

export const sharedWaveformCache = new WaveformPeakCache(MAX_CACHE_ENTRIES);