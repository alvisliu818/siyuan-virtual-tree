// 音频分片转写规划与拼接（参考 audio-recorder audioChunks / audioPrep / runTranscription）
//
// 超过分片大小阈值的音频先用 Web Audio 解码为 16 kHz 单声道，再按等长分片计划切成 WAV：
// - 每片单独请求引擎并把分段时间偏移回整条录音时间线；
// - 单篇失败不丢弃已付费成功的片段，失败项以 sidecar.failedParts 结构返回（供 retryFailedAudioParts 只重试失败区间）；
// - 分片大小由 audio-transcribe.json 的 chunkMb 控制（1–24 MB，默认 24 MB）。

import type {
    AudioTranscribeSettings,
    AudioTranscriptResult,
    AudioTranscriptSegment,
} from "./audio-transcribe";
import {
    encodeDecodedRangeToWav,
    TRANSCRIBE_BYTES_PER_SEC,
    WAV_HEADER_SIZE,
    type DecodedAudioLike,
} from "./audio-pcm";
import {basename} from "./path";

export const DEFAULT_TRANSCRIBE_CHUNK_MB = 24;
export const MIN_TRANSCRIBE_CHUNK_MB = 1;
export const MAX_TRANSCRIBE_CHUNK_MB = 24;

export interface TranscribeChunkPlan {
    index: number;
    startSeconds: number;
    endSeconds: number;
}

export interface TranscribePartFailure {
    label: string;
    message: string;
    startSeconds: number;
    endSeconds?: number;
}

export interface TranscribePartsOutcome {
    result: AudioTranscriptResult;
    missingParts: TranscribePartFailure[];
    partCount: number;
}

export function normalizeTranscribeChunkMb(raw: unknown): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_TRANSCRIBE_CHUNK_MB;
    return Math.min(MAX_TRANSCRIBE_CHUNK_MB, Math.max(MIN_TRANSCRIBE_CHUNK_MB, Math.round(n)));
}

/** 分片大小（MB）下，16 kHz 单声道 WAV 单请求最长秒数（扣除 WAV 头 44 字节）。 */
export function secondsWithinChunkBytes(chunkMb: unknown): number {
    const bytes = normalizeTranscribeChunkMb(chunkMb) * 1024 * 1024;
    return Math.max(1, Math.floor((bytes - WAV_HEADER_SIZE) / TRANSCRIBE_BYTES_PER_SEC));
}

/** 把总时长按最长分片秒数等分为若干连续区间（最后一片精确落在总时长）。 */
export function planTranscriptionChunks(totalSeconds: number, maxChunkSeconds: number): TranscribeChunkPlan[] {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return [];
    const limit = Number.isFinite(maxChunkSeconds) && maxChunkSeconds > 0
        ? maxChunkSeconds
        : totalSeconds;
    const count = Math.max(1, Math.ceil(totalSeconds / limit));
    const chunkSeconds = totalSeconds / count;
    const plans: TranscribeChunkPlan[] = [];
    for (let index = 0; index < count; index++) {
        plans.push({
            index,
            startSeconds: index * chunkSeconds,
            endSeconds: index === count - 1 ? totalSeconds : (index + 1) * chunkSeconds,
        });
    }
    return plans;
}

export function formatTranscribeRangeLabel(range: {startSeconds: number; endSeconds: number}): string {
    const fmt = (value: number): string => {
        const total = Math.max(0, Math.floor(value));
        const m = Math.floor(total / 60);
        const s = total % 60;
        return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    };
    return `${fmt(range.startSeconds)}–${fmt(range.endSeconds)}`;
}

export interface TranscribeDecodedInPartsOptions {
    decoded: DecodedAudioLike | any;
    audioName: string;
    settings: AudioTranscribeSettings;
    transcribeBlob: (
        blob: Blob,
        filename: string,
        onProgress?: (message: string) => void,
    ) => Promise<AudioTranscriptResult>;
    onProgress?: (message: string) => void;
}

/** 将已解码音频切成 WAV 分片逐片转写，保留成功片段并返回失败分片列表。 */
export async function transcribeDecodedAudioInParts(
    options: TranscribeDecodedInPartsOptions,
): Promise<TranscribePartsOutcome> {
    const totalSeconds = Number(options.decoded?.duration) || 0;
    const maxChunkSeconds = secondsWithinChunkBytes(options.settings.chunkMb);
    const plans = planTranscriptionChunks(totalSeconds, maxChunkSeconds);
    const stem = basename(options.audioName).replace(/\.[^.]+$/, "") || "audio";
    const segments: AudioTranscriptSegment[] = [];
    const fallbackTexts: string[] = [];
    const missingParts: TranscribePartFailure[] = [];
    let engine = options.settings.engine;
    let model = "";
    let language = "";
    for (const plan of plans) {
        const label = formatTranscribeRangeLabel(plan);
        options.onProgress?.(`正在转写分片 ${plan.index + 1}/${plans.length}（${label}）…`);
        try {
            const {wav, duration} = await encodeDecodedRangeToWav(
                options.decoded,
                plan.startSeconds,
                plan.endSeconds,
            );
            const blob = new Blob([wav], {type: "audio/wav"});
            const filename = `${stem}-part${plan.index + 1}.wav`;
            const result = await options.transcribeBlob(blob, filename, options.onProgress);
            if (result.engine) engine = result.engine;
            if (result.model) model = result.model;
            if (result.language) language = result.language;
            const offset = plan.startSeconds;
            const list = Array.isArray(result.segments) && result.segments.length > 0
                ? result.segments
                : (String(result.text || "").trim()
                    ? [{start: 0, end: duration, text: result.text}]
                    : []);
            let added = 0;
            for (const seg of list) {
                const text = String(seg.text ?? "").trim();
                if (!text) continue;
                const start = Math.max(0, Math.min(duration, Number(seg.start) || 0));
                const end = Math.max(start, Math.min(duration, Number(seg.end) || duration));
                segments.push({
                    start: offset + start,
                    end: offset + end,
                    text,
                    ...(seg.speaker ? {speaker: String(seg.speaker)} : {}),
                });
                added++;
            }
            if (added === 0 && String(result.text || "").trim()) {
                fallbackTexts.push(String(result.text).trim());
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            missingParts.push({
                label,
                message,
                startSeconds: plan.startSeconds,
                endSeconds: plan.endSeconds,
            });
            options.onProgress?.(`分片 ${plan.index + 1}/${plans.length} 转写失败，已保留其余片段：${message}`);
        }
    }
    segments.sort((a, b) => a.start - b.start);
    const text = segments.map(seg => seg.text).join(" ").trim() || fallbackTexts.join(" ").trim();
    return {
        result: {
            engine,
            model: model || options.settings.model,
            language: language || options.settings.language,
            text,
            segments,
            duration: totalSeconds || undefined,
            raw: {
                multipart: plans.length,
                failedParts: missingParts.length,
            },
        },
        missingParts,
        partCount: plans.length,
    };
}