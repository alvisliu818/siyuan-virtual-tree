// 失败片段重试：只重新转写上次失败的录音片段，再按时间范围拼回原转写 JSON（参考 audio-recorder retryFailedParts）
//
// 参考实现依赖多段上传规划；思源版本按同样的 sidecar.failedParts 结构工作：
// - 有 startSeconds/endSeconds 的失败片段用 Web Audio 截取对应区间（16 kHz 单声道 WAV）重新请求引擎；
// - 用请求区间判断归属，替换 JSON 转写里落在这些区间内的旧分段，再按开始时间排序；
// - 重新读取同名 .transcript.json 回写（只有 JSON 保留分段边界/说话人，字幕与纯文本不猜补）；
// - 把仍然失败（含缺少结束时间无法单独重试）的片段写回 sidecar.failedParts，全部恢复时移除该段。

import {readBinaryFile, readTextFile, writeFile} from "../api/file";
import {
    loadAudioTranscribeSettings,
    resolveTranscriptOutputPath,
    transcribeAudioBlob,
    type AudioTranscribeSettings,
} from "./audio-transcribe";
import {
    parseTranscriptDocument,
    serializeTranscriptDocument,
    type TranscriptEditSegment,
} from "./audio-transcript-edit";
import {writeSidecarFailedParts, readSidecarSections} from "./media-sidecar";
import {basename, dirname} from "./path";

export interface FailedPartRange {
    startSeconds: number;
    endSeconds: number;
}

export interface FailedPartRecord {
    label?: string;
    message?: string;
    startSeconds?: number;
    endSeconds?: number;
    [key: string]: unknown;
}

export interface RetryableFailedPart {
    range: FailedPartRange;
    raw: FailedPartRecord;
}

export interface RetryFailedPartFailure extends FailedPartRange {
    message: string;
}

export interface RetryFailedPartsOutcome {
    /** 拼回时间线的恢复分段数 */
    recovered: number;
    /** 重试后仍缺的片段（缺边界无法发送的 + 再次失败的） */
    stillMissing: FailedPartRecord[];
    /** 重写转写文件数（0 或 1） */
    rewritten: number;
    /** 被重写/找到的 JSON 转写路径 */
    transcriptPath: string | null;
    /** 本次请求覆盖的音频秒数（按重试区间求和） */
    sentSeconds: number;
    /** 本次再次失败的片段及原因 */
    failedRanges: RetryFailedPartFailure[];
    /** 未尝试任何片段时的原因 */
    blocked?: string;
}

/** 将 sidecar 里的失败片段分为可单独重试（有有效起止秒）与无法发送（缺少/非法结束时间）两组。 */
export function partitionFailedParts(parts: unknown): {
    retryable: RetryableFailedPart[];
    unsent: FailedPartRecord[];
    ranges: FailedPartRange[];
} {
    const retryable: RetryableFailedPart[] = [];
    const unsent: FailedPartRecord[] = [];
    if (!Array.isArray(parts)) return {retryable, unsent, ranges: []};
    for (const raw of parts) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const record = raw as FailedPartRecord;
        const start = Number(record.startSeconds);
        const end = Number(record.endSeconds);
        if (
            record.endSeconds !== undefined &&
            Number.isFinite(start) &&
            Number.isFinite(end) &&
            start >= 0 &&
            end > start
        ) {
            retryable.push({
                range: {startSeconds: start, endSeconds: end},
                raw: record,
            });
        } else {
            unsent.push(record);
        }
    }
    return {retryable, unsent, ranges: retryable.map(item => ({...item.range}))};
}

/** 按请求区间替换旧分段：与任一区间重叠的旧分段移除，替换成重试返回的分段并按开始时间排序。 */
export function spliceTranscriptSegments(
    existing: readonly TranscriptEditSegment[],
    recovered: readonly TranscriptEditSegment[],
    ranges: readonly FailedPartRange[],
): {segments: TranscriptEditSegment[]; spliced: number} {
    const inside = (segment: TranscriptEditSegment): boolean =>
        ranges.some(
            range =>
                Number(segment.start) < range.endSeconds &&
                Number(segment.end) > range.startSeconds,
        );
    const taken = recovered
        .filter(inside)
        .map(segment => ({...segment, text: String(segment.text ?? "").trim()}));
    const merged = [
        ...existing.filter(segment => !inside(segment)),
        ...taken,
    ];
    merged.sort((a, b) => Number(a.start) - Number(b.start));
    return {segments: merged, spliced: taken.length};
}

/** 编码单声道 16-bit PCM WAV（16 kHz 转写上传用）。 */
export function encodeMonoPcm16Wav(samples: Float32Array, sampleRate = 16000): ArrayBuffer {
    const dataSize = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeAscii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, dataSize, true);
    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
        const clamped = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += 2;
    }
    return buffer;
}

function toArrayBuffer(data: ArrayBuffer | ArrayBufferView): ArrayBuffer {
    if (data instanceof ArrayBuffer) return data.slice(0);
    if (ArrayBuffer.isView(data)) {
        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    }
    return new Uint8Array(data as ArrayLike<number>).buffer;
}

/** 用 Web Audio 解码音频并截取 [startSeconds, endSeconds] 区间，转为 16 kHz 单声道 WAV。 */
export async function decodeAudioRangeToWav(
    data: ArrayBuffer | ArrayBufferView,
    startSeconds: number,
    endSeconds: number,
): Promise<{wav: ArrayBuffer; duration: number}> {
    const scope = window as any;
    const AudioCtx = scope.AudioContext || scope.webkitAudioContext;
    const Offline = scope.OfflineAudioContext || scope.webkitOfflineAudioContext;
    if (!AudioCtx || !Offline) {
        throw new Error("当前环境不支持 Web Audio，无法截取失败片段");
    }
    const ctx = new AudioCtx();
    let decoded: any;
    try {
        decoded = await ctx.decodeAudioData(toArrayBuffer(data));
    } finally {
        try {
            await ctx.close?.();
        } catch {
            // 忽略关闭失败
        }
    }
    if (!decoded || !decoded.length || !(Number(decoded.duration) > 0)) {
        throw new Error("无法解码音频文件");
    }
    const total = Number(decoded.duration);
    const start = Math.max(0, Math.min(Number(startSeconds) || 0, total));
    const end = Math.min(Number(endSeconds) || 0, total);
    if (!(end > start)) {
        throw new Error("失败片段超出音频时长");
    }
    const sampleRate = 16000;
    const frames = Math.max(1, Math.ceil((end - start) * sampleRate));
    const offline = new Offline(1, frames, sampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0, start, end - start);
    const rendered = await offline.startRendering();
    const samples = rendered.getChannelData(0) as Float32Array;
    return {
        wav: encodeMonoPcm16Wav(samples, sampleRate),
        duration: end - start,
    };
}

/** 找到该录音可用来拼接的 JSON 转写（需为包含 segments 数组的合法 JSON）。 */
export async function findRetryTranscriptJson(
    audioPath: string,
    settings: AudioTranscribeSettings,
): Promise<{path: string; content: string; parsed: Record<string, any>} | null> {
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const candidates: string[] = [];
    if (settings.outputFormat === "json") {
        candidates.push(resolveTranscriptOutputPath(audioPath, settings));
    }
    candidates.push(`${dirname(audioPath)}/${base}.transcript.json`);
    if (settings.outputDir && settings.outputDir.trim()) {
        candidates.push(resolveTranscriptOutputPath(audioPath, {...settings, outputFormat: "json"}));
    }
    const seen = new Set<string>();
    for (const candidate of candidates) {
        if (!candidate || seen.has(candidate)) continue;
        seen.add(candidate);
        let content: string;
        try {
            content = await readTextFile(candidate);
        } catch {
            continue;
        }
        if (!content || !content.trim()) continue;
        try {
            const parsed = JSON.parse(content);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            if (!Array.isArray((parsed as Record<string, unknown>).segments)) continue;
            return {path: candidate, content, parsed: parsed as Record<string, any>};
        } catch {
            continue;
        }
    }
    return null;
}

/** 截取失败片段区间重新请求转写，并把返回分段时间平移到整条录音时间线。 */
export async function transcribeAudioRangeForRetry(
    audioPath: string,
    range: FailedPartRange,
    settings: AudioTranscribeSettings,
    onProgress?: (message: string) => void,
): Promise<TranscriptEditSegment[]> {
    onProgress?.(`读取失败片段 ${formatRangeLabel(range)}…`);
    const data = await readBinaryFile(audioPath);
    const {wav, duration} = await decodeAudioRangeToWav(data, range.startSeconds, range.endSeconds);
    const stem = basename(audioPath).replace(/\.[^.]+$/, "");
    const result = await transcribeAudioBlob(
        new Blob([wav], {type: "audio/wav"}),
        `${stem}-retry.wav`,
        settings,
        onProgress,
    );
    const offset = Math.max(0, range.startSeconds);
    const rawSegments = Array.isArray(result.segments) && result.segments.length > 0
        ? result.segments
        : (String(result.text || "").trim()
            ? [{start: 0, end: duration, text: result.text}]
            : []);
    const segments: TranscriptEditSegment[] = [];
    for (const seg of rawSegments) {
        const text = String(seg.text ?? "").trim();
        if (!text) continue;
        const startRel = Math.max(0, Math.min(duration, Number(seg.start) || 0));
        const endRel = Math.max(startRel, Math.min(duration, Number(seg.end) || duration));
        const start = offset + startRel;
        const end = offset + endRel;
        if (!(end > start)) continue;
        segments.push({
            start,
            end,
            text,
            ...(seg.speaker ? {speaker: String(seg.speaker)} : {}),
        });
    }
    return segments;
}

/** 读取 sidecar 的失败片段并只重试这些区间，更新 JSON 转写与 sidecar 记录。 */
export async function retryFailedAudioParts(
    plugin: any,
    audioPath: string,
    onProgress?: (message: string) => void,
): Promise<RetryFailedPartsOutcome> {
    const blocked = (reason: string): RetryFailedPartsOutcome => ({
        recovered: 0,
        stillMissing: [],
        rewritten: 0,
        transcriptPath: null,
        sentSeconds: 0,
        failedRanges: [],
        blocked: reason,
    });
    const sidecar = await readSidecarSections(audioPath);
    if (sidecar.corrupt) {
        return blocked(`无法解析该录音的侧车数据，${sidecar.path || "侧车文件"} 未被修改；请先修复后再重试失败片段。`);
    }
    const rawParts = sidecar.failedParts && Array.isArray(sidecar.failedParts.parts)
        ? sidecar.failedParts.parts
        : [];
    if (rawParts.length === 0) {
        return blocked("这条录音没有需要重试的失败片段。");
    }
    const {retryable, unsent, ranges} = partitionFailedParts(rawParts);
    if (ranges.length === 0) {
        return blocked("记录的失败片段缺少起止时间，无法单独重试；请重新完整转写这条录音。");
    }
    const settings = await loadAudioTranscribeSettings(plugin);
    const source = await findRetryTranscriptJson(audioPath, settings);
    if (!source) {
        return blocked("重试失败片段需要可读取的同名 JSON 转写文件（保留分段与时间戳）。请把转写输出格式设为 json 并重新转写后再试。");
    }
    const doc = parseTranscriptDocument(source.content, source.path, audioPath);
    doc.format = "json";
    // 保留原 JSON 里的 audio 字段（通常是工作空间相对路径），不要把绝对路径写回用户转写
    if (typeof source.parsed.audio === "string" && source.parsed.audio.trim()) {
        doc.audioPath = source.parsed.audio;
    }
    const recovered: TranscriptEditSegment[] = [];
    const failedAgain: FailedPartRecord[] = [];
    const failedRanges: RetryFailedPartFailure[] = [];
    for (const entry of retryable) {
        try {
            onProgress?.(`重试失败片段 ${formatRangeLabel(entry.range)}…`);
            const segments = await transcribeAudioRangeForRetry(audioPath, entry.range, settings, onProgress);
            recovered.push(...segments);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failedRanges.push({...entry.range, message});
            failedAgain.push({
                ...entry.raw,
                label: typeof entry.raw.label === "string" && entry.raw.label.trim()
                    ? entry.raw.label
                    : formatRangeLabel(entry.range),
                message,
                startSeconds: entry.range.startSeconds,
                endSeconds: entry.range.endSeconds,
            });
        }
    }
    const spliced = spliceTranscriptSegments(doc.segments, recovered, ranges);
    doc.segments = spliced.segments;
    const serialized = serializeTranscriptDocument(doc, "json");
    await writeFile(source.path, serialized.endsWith("\n") ? serialized : `${serialized}\n`);
    const stillMissing = [...unsent, ...failedAgain];
    await writeSidecarFailedParts(audioPath, stillMissing as Record<string, unknown>[]);
    return {
        recovered: spliced.spliced,
        stillMissing,
        rewritten: 1,
        transcriptPath: source.path,
        sentSeconds: ranges.reduce((sum, range) => sum + (range.endSeconds - range.startSeconds), 0),
        failedRanges,
    };
}

export function formatRangeLabel(range: FailedPartRange): string {
    const fmt = (value: number): string => {
        const total = Math.max(0, Math.floor(value));
        const m = Math.floor(total / 60);
        const s = total % 60;
        const tenth = Math.floor((value - Math.floor(value)) * 10);
        return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${Math.max(0, Math.min(9, tenth))}`;
    };
    return `${fmt(range.startSeconds)}–${fmt(range.endSeconds)}`;
}

/** 生成给用户看的结果文案（命令 / 录音面板 / 文件树共用）。 */
export function formatRetryFailedPartsMessage(outcome: RetryFailedPartsOutcome): string {
    if (outcome.blocked) return outcome.blocked;
    if (outcome.recovered === 0 && outcome.failedRanges.length > 0) {
        return `失败片段重试未恢复任何分段：${outcome.failedRanges[0].message}`;
    }
    const suffix = outcome.rewritten > 0 ? "，已重写 JSON 转写" : "";
    if (outcome.stillMissing.length > 0) {
        return `已恢复 ${outcome.recovered} 个分段，仍有 ${outcome.stillMissing.length} 个失败片段未补全${suffix}`;
    }
    return `已恢复 ${outcome.recovered} 个分段，转写已补全${suffix}`;
}