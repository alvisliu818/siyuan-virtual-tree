// 录音增强工具（参考 audio-recorder 的 AudioSplitter 自动分片与实时输入电平显示）：
// - 自动分片：录制保存到资源前按固定时长（分钟）拆成多个 WAV part，文件名 base-part1.wav；
// - 输入电平：把时域采样换算为 dB 与 0–100% 条形宽度，并格式化已录字节数；
// - 纯函数与 Web Audio 解码切分集中在 utils，对话框与测试钩子共用。
import {decodeAudioBuffer, splitAudioChannels} from "./audio-tools";

export const DEFAULT_SPLIT_CHUNK_MINUTES = 15;
export const MIN_SPLIT_CHUNK_MINUTES = 1;
export const MAX_SPLIT_CHUNK_MINUTES = 180;
export const DEFAULT_SPLIT_PART_SUFFIX = "part";
export const SPLIT_PART_SUFFIX_PATTERN = /^[A-Za-z0-9_-]+$/;
export const INPUT_LEVEL_FLOOR_DB = -60;

export interface AutoSplitConfig {
    enabled: boolean;
    chunkMinutes: number;
    suffix: string;
}

/** 把自动分片时长（分钟）夹紧到 [1, 180] 的整数；非有限数回退 15 分钟。 */
export function clampSplitMinutes(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_SPLIT_CHUNK_MINUTES;
    return Math.max(MIN_SPLIT_CHUNK_MINUTES, Math.min(MAX_SPLIT_CHUNK_MINUTES, Math.round(n)));
}

/** 分片后缀只允许字母/数字/下划线/连字符，非法或空回退 part。 */
export function sanitizeSplitPartSuffix(value: unknown): string {
    const s = String(value ?? "").trim();
    return s && SPLIT_PART_SUFFIX_PATTERN.test(s) ? s : DEFAULT_SPLIT_PART_SUFFIX;
}

export function resolveAutoSplitConfig(raw: any): AutoSplitConfig {
    return {
        enabled: raw?.autoSplitEnabled === true,
        chunkMinutes: clampSplitMinutes(raw?.splitChunkMinutes),
        suffix: sanitizeSplitPartSuffix(raw?.splitPartSuffix),
    };
}

/** 分片文件名：base-suffixN.ext（参考 AudioSplitter.buildPartFileName）。 */
export function buildPartFileName(baseName: string, suffix: string, partNumber: number, extension: string): string {
    const base = String(baseName || "audio").replace(/\.[^.]+$/, "");
    const ext = String(extension || "wav").replace(/^\./, "");
    return `${base}-${sanitizeSplitPartSuffix(suffix)}${Math.max(1, Math.floor(Number(partNumber) || 1))}.${ext}`;
}

/** 时域采样 RMS（0..1）。 */
export function rmsOfSamples(samples: Float32Array | ArrayLike<number>): number {
    const n = samples?.length || 0;
    if (!n) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const v = Number(samples[i]) || 0;
        sum += v * v;
    }
    return Math.sqrt(sum / n);
}

/** RMS 转 dBFS；0 或无效值返回 -Infinity。 */
export function rmsToDb(rms: number): number {
    const r = Number(rms);
    if (!Number.isFinite(r) || r <= 0) return -Infinity;
    return 20 * Math.log10(Math.max(1e-7, Math.min(1, r)));
}

/** 输入电平 dB 文本：低于底噪或静音显示 -∞ dB，其余保留 1 位小数。 */
export function formatInputLevelDb(rms: number, floorDb = INPUT_LEVEL_FLOOR_DB): string {
    const db = rmsToDb(rms);
    if (!Number.isFinite(db) || db <= floorDb) return "-∞ dB";
    return `${db.toFixed(1)} dB`;
}

/** 输入电平映射到 0..100 的条形宽度（floorDb..0 dB 线性）。 */
export function inputLevelPercent(rms: number, floorDb = INPUT_LEVEL_FLOOR_DB): number {
    const db = rmsToDb(rms);
    if (!Number.isFinite(db) || db <= floorDb) return 0;
    if (db >= 0) return 100;
    return Math.max(0, Math.min(100, Math.round(((db - floorDb) / (0 - floorDb)) * 100)));
}

/** 已录字节数格式化（B / KB / MB）。 */
export function formatRecordedBytes(bytes: number): string {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export interface AutoSplitPart {
    index: number;
    name: string;
    start: number;
    end: number;
    blob: Blob;
}

export interface AutoSplitPlan {
    durationSeconds: number;
    chunkSeconds: number;
    parts: AutoSplitPart[];
}

/**
 * 把录制 Blob 解码并按 chunkSeconds 切分为 WAV 分片（16-bit PCM，保留原声道与采样率）。
 * 仅返回完整计划；若总时长不足两片，调用方应保存原文件。
 */
export async function planRecordedAudioAutoSplit(
    blob: Blob,
    chunkSeconds: number,
    baseName: string,
    suffix = DEFAULT_SPLIT_PART_SUFFIX,
): Promise<AutoSplitPlan> {
    const seconds = Number(chunkSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("分片时长必须大于 0 秒");
    if (!blob || !(blob.size > 0)) throw new Error("没有可切分的录音内容");
    const decoded: any = await decodeAudioBuffer(await blob.arrayBuffer());
    const duration = Number(decoded?.duration) || 0;
    if (!(duration > 0)) throw new Error("无法读取录音时长");
    const slices = splitAudioChannels(decoded, seconds);
    const parts: AutoSplitPart[] = slices.map(part => ({
        index: part.index,
        name: buildPartFileName(baseName, suffix, part.index, "wav"),
        start: part.start,
        end: part.end,
        blob: new Blob([part.bytes as unknown as BlobPart], {type: "audio/wav"}),
    }));
    return {durationSeconds: duration, chunkSeconds: seconds, parts};
}

/** 把原始时间点映射到对应分片与片内秒数；用于分片后重定位书签标记。 */
export function locateMarkerInParts(t: number, chunkSeconds: number, partCount: number): {partIndex: number; localT: number} | null {
    const time = Math.max(0, Number(t) || 0);
    const chunk = Math.max(0.001, Number(chunkSeconds) || 0.001);
    const count = Math.max(0, Math.floor(Number(partCount) || 0));
    if (!count) return null;
    const idx = Math.min(count - 1, Math.floor(time / chunk));
    return {partIndex: idx, localT: Math.max(0, Math.round((time - idx * chunk) * 100) / 100)};
}