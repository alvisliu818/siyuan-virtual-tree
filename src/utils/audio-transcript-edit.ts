// 音频转写编辑模型（参考 audio-recorder 的 speakers / transcription 编辑能力，按功能并入现有工具）
// 提供：已有转写加载与解析（JSON / SRT / VTT / Markdown / TXT）、逐段编辑辅助、
// 按选区拆分、连续段落合并、说话人重命名与合并校验、试听范围、逐格式序列化与回写。
// 不新增独立模块目录，也不依赖第三方库。
import {mkdir, readDir, readTextFile, writeFile} from "../api/file";
import {basename, dirname, extname} from "./path";
import {
    DEFAULT_AUDIO_TRANSCRIBE_SETTINGS,
    formatTranscript,
    loadAudioTranscribeSettings,
    resolveTranscriptOutputPath,
    type AudioTranscribeSettings,
    type AudioTranscriptFormat,
    type AudioTranscriptMeta,
    type AudioTranscriptResult,
    type AudioTranscriptSegment,
    type TranscribeFileResult,
} from "./audio-transcribe";

export const TRANSCRIPT_EDIT_FORMATS: readonly AudioTranscriptFormat[] = ["json", "md", "txt", "srt", "vtt"];
export const SPEAKER_PREVIEW_MIN_SECONDS = 4;
export const SPEAKER_PREVIEW_MAX_SECONDS = 15;

export interface TranscriptEditSegment {
    start: number;
    end: number;
    text: string;
    speaker?: string;
    /** 从原 JSON 段落带出的附加字段（如 words），未被编辑时原样写回 */
    sourceRaw?: Record<string, any>;
}

export interface AudioTranscriptDocumentMeta {
    engine?: string;
    model?: string;
    language?: string;
    duration?: number;
    summary?: string;
    summaryError?: string;
    created?: string;
    raw?: any;
}

export interface AudioTranscriptDocument {
    audioPath: string;
    /** 当前编辑的转写文件；无同名转写时为 null */
    path: string | null;
    format: AudioTranscriptFormat;
    segments: TranscriptEditSegment[];
    meta: AudioTranscriptDocumentMeta;
}

export interface LoadedTranscriptDocument {
    document: AudioTranscriptDocument;
    found: boolean;
    candidates: string[];
    settings: AudioTranscribeSettings;
}

export interface TranscriptSaveOptions {
    format?: AudioTranscriptFormat;
    /** 导出副本到新的唯一路径，不替换当前编辑文件 */
    asNew?: boolean;
}

export interface TranscriptSaveOutcome {
    document: AudioTranscriptDocument;
    path: string;
    format: AudioTranscriptFormat;
    updatedPaths: string[];
    failed: Array<{path: string; error: string}>;
    companionPath?: string;
}

function pad2(n: number): string {
    return String(Math.max(0, Math.floor(n))).padStart(2, "0");
}

/** 解析编辑框时间：支持纯秒数、m:ss、h:mm:ss，最后一段可带小数（也接受逗号毫秒） */
export function parseEditableTime(raw: unknown): number | null {
    if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
    const text = String(raw ?? "").trim().replace(/[\[\]]/g, "").replace(/,/g, ".");
    if (!text) return null;
    const parts = text.split(":");
    if (parts.length > 3) return null;
    let seconds = 0;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const last = i === parts.length - 1;
        const pattern = last ? /^\d+(?:\.\d+)?$/ : /^\d+$/;
        if (!pattern.test(part)) return null;
        seconds = seconds * 60 + Number(part);
    }
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** 时间显示为可往返编辑的紧凑时间码（保留毫秒，去掉小数末尾零） */
export function formatEditableTime(seconds: number): string {
    const sec = Number(seconds);
    if (!Number.isFinite(sec) || sec < 0) return "";
    const ms = Math.round(sec * 1000);
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    const milli = ms % 1000;
    const secText = `${pad2(s)}${milli ? `.${String(milli).padStart(3, "0").replace(/0+$/, "")}` : ""}`;
    return h > 0 ? `${h}:${pad2(m)}:${secText}` : `${pad2(m)}:${secText}`;
}

function isoLocalNow(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function deepClone<T>(value: T): T {
    if (value === null || value === undefined) return value;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
}

export function normalizeTranscriptSpeaker(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const text = String(raw).trim();
    if (!text) return undefined;
    if (/^\d+$/.test(text)) return `说话人 ${Number(text) + 1}`;
    return text;
}

export function cloneTranscriptSegments(segments: readonly TranscriptEditSegment[]): TranscriptEditSegment[] {
    return (segments || []).map(seg => ({
        start: Number(seg.start) || 0,
        end: Math.max(Number(seg.start) || 0, Number(seg.end) || 0),
        text: String(seg.text ?? ""),
        ...(seg.speaker ? {speaker: seg.speaker} : {}),
        ...(seg.sourceRaw ? {sourceRaw: {...seg.sourceRaw}} : {}),
    }));
}

function hasCjkAtEdge(char: string): boolean {
    return /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(char);
}

/** 合并相邻文本：英文之间补空格，中文相邻不加空格 */
export function joinTranscriptTexts(texts: readonly string[]): string {
    const parts = texts.map(t => String(t ?? "").trim()).filter(Boolean);
    if (!parts.length) return "";
    let out = parts[0];
    for (let i = 1; i < parts.length; i++) {
        const next = parts[i];
        const prevLast = out.slice(-1);
        const nextFirst = next.slice(0, 1);
        const sep = hasCjkAtEdge(prevLast) && hasCjkAtEdge(nextFirst) ? "" : " ";
        out += sep + next;
    }
    return out;
}

/** 转写全文（分段换行，便于纯文本与 JSON 预览） */
export function transcriptPlainText(segments: readonly TranscriptEditSegment[]): string {
    return segments
        .map(seg => String(seg.text ?? "").trim())
        .filter(Boolean)
        .join("\n")
        .trim();
}

function estimateSegmentDuration(text: string): number {
    const compact = String(text || "").replace(/\s+/g, "");
    return Math.max(1, Math.min(20, Math.round(compact.length * 0.25 * 10) / 10 || 1));
}

/** 为缺少结束时间（end <= start）的段落推导结束时间：顺序下一段起点 / 录音时长 / 按字数估算 */
export function normalizeSegmentEnds(
    segments: readonly TranscriptEditSegment[],
    duration?: number,
): TranscriptEditSegment[] {
    const out = cloneTranscriptSegments(segments);
    const knownDuration = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : undefined;
    for (let i = 0; i < out.length; i++) {
        const seg = out[i];
        if (!Number.isFinite(seg.start) || seg.start < 0) seg.start = 0;
        const endRaw = Number(seg.end);
        if (Number.isFinite(endRaw) && endRaw > seg.start) continue;
        const next = out[i + 1];
        if (next && Number.isFinite(next.start) && next.start > seg.start) {
            seg.end = next.start;
        } else if (i === out.length - 1 && knownDuration && knownDuration > seg.start) {
            seg.end = knownDuration;
        } else {
            const estimated = seg.start + estimateSegmentDuration(seg.text);
            seg.end = knownDuration && seg.start < knownDuration
                ? Math.min(estimated, knownDuration)
                : estimated;
            if (seg.end < seg.start) seg.end = seg.start;
        }
    }
    return out;
}

/** 校验待保存段落；返回错误文案或 null */
export function validateTranscriptSegments(segments: readonly TranscriptEditSegment[]): string | null {
    if (!Array.isArray(segments) || segments.length === 0) return "转写中至少需要保留一个段落";
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!String(seg?.text ?? "").trim()) return `第 ${i + 1} 段文本为空`;
        if (!Number.isFinite(Number(seg.start)) || Number(seg.start) < 0) return `第 ${i + 1} 段开始时间无效`;
        if (!Number.isFinite(Number(seg.end)) || Number(seg.end) < 0) return `第 ${i + 1} 段结束时间无效`;
        if (Number(seg.end) + 1e-6 < Number(seg.start)) return `第 ${i + 1} 段结束时间早于开始时间`;
    }
    return null;
}

export function sortTranscriptSegments(segments: readonly TranscriptEditSegment[]): TranscriptEditSegment[] {
    return cloneTranscriptSegments(segments)
        .map((seg, i) => ({seg, i}))
        .sort((a, b) => (a.seg.start - b.seg.start) || (a.i - b.i))
        .map(item => item.seg);
}

/** 在指定插入位置前插入新段落（index=segments.length 表示追加到末尾） */
export function insertTranscriptSegment(
    segments: readonly TranscriptEditSegment[],
    index: number,
    partial: Partial<TranscriptEditSegment> = {},
): TranscriptEditSegment[] {
    const list = cloneTranscriptSegments(segments);
    const at = Math.max(0, Math.min(list.length, Math.floor(Number(index)) || 0));
    const prev = at > 0 ? list[at - 1] : null;
    const next = at < list.length ? list[at] : null;
    const speaker = partial.speaker !== undefined ? normalizeTranscriptSpeaker(partial.speaker) : (prev?.speaker || next?.speaker);
    const start = Number.isFinite(Number(partial.start))
        ? Number(partial.start)
        : (prev ? (Number.isFinite(prev.end) ? prev.end : prev.start) : (next ? Math.max(0, next.start - 2) : 0));
    let end = Number.isFinite(Number(partial.end)) ? Number(partial.end) : start + 2;
    if (!Number.isFinite(Number(partial.end)) && next && next.start > start) end = Math.min(end, next.start);
    const text = partial.text !== undefined ? String(partial.text) : "";
    list.splice(at, 0, {
        start: Math.max(0, start),
        end: Math.max(start, end),
        text,
        ...(speaker ? {speaker} : {}),
    });
    return list;
}

export function removeTranscriptSegments(
    segments: readonly TranscriptEditSegment[],
    indexes: readonly number[],
): TranscriptEditSegment[] {
    const drop = new Set((indexes || []).map(n => Math.floor(Number(n))).filter(n => Number.isFinite(n) && n >= 0));
    return cloneTranscriptSegments(segments).filter((_seg, i) => !drop.has(i));
}

export interface MergeTranscriptResult {
    ok: boolean;
    error?: string;
    segments?: TranscriptEditSegment[];
    merged?: TranscriptEditSegment;
    index?: number;
}

/** 合并选中连续段落：要求至少两段且索引连续，文本按中英文规则拼接，时间取首段起点到尾段终点 */
export function mergeTranscriptSegments(
    segments: readonly TranscriptEditSegment[],
    indexes: readonly number[],
    speakerOverride?: string,
): MergeTranscriptResult {
    const list = cloneTranscriptSegments(segments);
    const unique = Array.from(new Set((indexes || []).map(n => Math.floor(Number(n)))))
        .filter(n => Number.isFinite(n) && n >= 0 && n < list.length)
        .sort((a, b) => a - b);
    if (unique.length < 2) return {ok: false, error: "请至少选择两个连续段落再合并"};
    for (let i = 1; i < unique.length; i++) {
        if (unique[i] !== unique[i - 1] + 1) return {ok: false, error: "只能合并连续段落，请取消不连续的选择"};
    }
    const picked = unique.map(i => list[i]);
    const text = joinTranscriptTexts(picked.map(seg => seg.text));
    if (!text) return {ok: false, error: "所选段落没有可合并的文本"};
    const start = Number(picked[0].start);
    const end = Math.max(...picked.map(seg => Number.isFinite(Number(seg.end)) ? Number(seg.end) : Number(seg.start)), start);
    const speaker = speakerOverride !== undefined
        ? normalizeTranscriptSpeaker(speakerOverride)
        : picked.map(seg => seg.speaker).find(Boolean);
    const merged: TranscriptEditSegment = {
        start,
        end,
        text,
        ...(speaker ? {speaker} : {}),
    };
    const next = [
        ...list.slice(0, unique[0]),
        merged,
        ...list.slice(unique[unique.length - 1] + 1),
    ];
    return {ok: true, segments: next, merged, index: unique[0]};
}

export interface TranscriptSplitTexts {
    before: string;
    selected: string;
    after: string;
}

export interface TranscriptSplitTimes {
    /** 选中部分（或两段拆分的分界点）开始时间 */
    start: number;
    /** 选中部分结束时间；无选中文本的两段拆分时与 start 相同 */
    end: number;
}

export interface TranscriptSplitSpeakers {
    before?: string;
    selected?: string;
    after?: string;
}

/** 按选区/光标位置切出前后中三段文本；未选中时 selected 为空表示两段拆分 */
export function cutTranscriptText(text: string, selectionStart: number, selectionEnd: number): TranscriptSplitTexts {
    const source = String(text ?? "");
    const a = Math.max(0, Math.min(source.length, Math.floor(Number(selectionStart) || 0)));
    const b = Math.max(0, Math.min(source.length, Math.floor(Number(selectionEnd) || 0)));
    const from = Math.min(a, b);
    const to = Math.max(a, b);
    return {
        before: source.slice(0, from).trim(),
        selected: source.slice(from, to).trim(),
        after: source.slice(to).trim(),
    };
}

/** 按文字长度比例估算拆分时间点，作为拆分表单的默认值 */
export function estimateSegmentSplitTimes(
    segment: TranscriptEditSegment,
    texts: TranscriptSplitTexts,
): TranscriptSplitTimes {
    const start = Math.max(0, Number(segment.start) || 0);
    const end = Math.max(start, Number(segment.end) || start);
    const before = String(texts.before || "").trim();
    const selected = String(texts.selected || "").trim();
    const after = String(texts.after || "").trim();
    const total = before.length + selected.length + after.length;
    if (total <= 0) return {start, end: start};
    const duration = end - start;
    if (!selected) {
        const boundary = start + (duration * before.length) / total;
        return {start: boundary, end: boundary};
    }
    const t1 = before ? start + (duration * before.length) / total : start;
    const t2 = after ? start + (duration * (before.length + selected.length)) / total : end;
    return {start: t1, end: Math.max(t1, t2)};
}

function timeEps(a: number, b: number): boolean {
    return Math.abs(a - b) < 1e-6;
}

/** 校验拆分时间与文本；无选中文本时为两段拆分（需要前后两段都有文本且共用同一个分界时间） */
export function splitSegmentProblem(
    segment: TranscriptEditSegment,
    texts: TranscriptSplitTexts,
    times: TranscriptSplitTimes,
): string | null {
    const before = String(texts.before || "").trim();
    const selected = String(texts.selected || "").trim();
    const after = String(texts.after || "").trim();
    if (!selected) {
        if (!before || !after) return "未选中文本时，请在光标前后各保留一段文本，或先选中要拆分出去的文本";
    } else if (!before && !after) {
        return "选区覆盖了整段文本，请调整选区或直接修改说话人";
    }
    if (!before && !selected && !after) return "拆分后的段落文本都是空的";
    const segStart = Number(segment.start);
    const segEnd = Number(segment.end);
    if (!Number.isFinite(segStart) || !Number.isFinite(segEnd) || !Number.isFinite(times.start) || !Number.isFinite(times.end)) {
        return "拆分时间无效";
    }
    if (segEnd <= segStart) return "原段落缺少有效的结束时间，请先补全时间再拆分";
    if (times.start < segStart - 1e-6 || times.end > segEnd + 1e-6) {
        return "拆分时间必须位于原段落的开始与结束时间之间";
    }
    if (!selected) {
        if (!timeEps(times.start, times.end)) return "两段拆分请使用同一个分界时间";
        if (before && times.start <= segStart + 1e-6) {
            return `前段需要占用一点时间，分界时间必须晚于原段落开始（${formatEditableTime(segStart)}）`;
        }
        if (after && times.start >= segEnd - 1e-6) {
            return `后段需要占用一点时间，分界时间必须早于原段落结束（${formatEditableTime(segEnd)}）`;
        }
        return null;
    }
    if (times.end <= times.start + 1e-6) return "选中部分的结束时间必须晚于开始时间";
    if (before && times.start <= segStart + 1e-6) {
        return `前段需要占用一点时间，选中开始必须晚于原段落开始（${formatEditableTime(segStart)}）`;
    }
    if (after && times.end >= segEnd - 1e-6) {
        return `后段需要占用一点时间，选中结束必须早于原段落结束（${formatEditableTime(segEnd)}）`;
    }
    return null;
}

function splitSpeaker(value: string | undefined, fallback: string | undefined): string | undefined {
    if (value === undefined) return fallback || undefined;
    const trimmed = String(value).trim();
    return trimmed || undefined;
}

/** 按校验后的文本/时间/说话人生成拆分后的 1–3 个段落 */
export function buildSegmentSplitPieces(
    segment: TranscriptEditSegment,
    texts: TranscriptSplitTexts,
    times: TranscriptSplitTimes,
    speakers: TranscriptSplitSpeakers = {},
): TranscriptEditSegment[] {
    const start = Math.max(0, Number(segment.start) || 0);
    const end = Math.max(start, Number(segment.end) || start);
    const before = String(texts.before || "").trim();
    const selected = String(texts.selected || "").trim();
    const after = String(texts.after || "").trim();
    const pieces: TranscriptEditSegment[] = [];
    const baseSpeaker = segment.speaker;
    if (before) {
        pieces.push({
            start,
            end: selected ? times.start : times.start,
            text: before,
            ...(splitSpeaker(speakers.before, baseSpeaker) ? {speaker: splitSpeaker(speakers.before, baseSpeaker)} : {}),
        });
    }
    if (selected) {
        const selStart = before ? times.start : start;
        const selEnd = after ? times.end : end;
        pieces.push({
            start: selStart,
            end: Math.max(selStart, selEnd),
            text: selected,
            ...(splitSpeaker(speakers.selected, baseSpeaker) ? {speaker: splitSpeaker(speakers.selected, baseSpeaker)} : {}),
        });
    }
    if (after) {
        const afterStart = selected ? times.end : times.start;
        pieces.push({
            start: afterStart,
            end,
            text: after,
            ...(splitSpeaker(speakers.after, baseSpeaker) ? {speaker: splitSpeaker(speakers.after, baseSpeaker)} : {}),
        });
    }
    return pieces;
}

export interface SpeakerSummary {
    label: string;
    count: number;
    firstStart: number;
    firstEnd: number;
    firstIndex: number;
}

/** 统计说话人（按首次出现顺序），firstStart/firstEnd 取首次连续发言区间用于试听 */
export function collectSpeakerSummaries(segments: readonly TranscriptEditSegment[]): SpeakerSummary[] {
    const order: string[] = [];
    const info = new Map<string, {count: number; firstIndex: number; firstStart: number; firstEnd: number; lastIndex: number; firstOpen: boolean}>();
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const label = String(seg.speaker ?? "").trim();
        if (!label) continue;
        const start = Number.isFinite(Number(seg.start)) ? Number(seg.start) : 0;
        const end = Number.isFinite(Number(seg.end)) ? Number(seg.end) : start;
        let entry = info.get(label);
        if (!entry) {
            entry = {count: 0, firstIndex: i, firstStart: start, firstEnd: end, lastIndex: i, firstOpen: true};
            info.set(label, entry);
            order.push(label);
        }
        entry.count += 1;
        if (entry.firstOpen) {
            if (i === entry.lastIndex + 1) {
                entry.firstEnd = Math.max(entry.firstEnd, end);
            } else if (i !== entry.firstIndex) {
                entry.firstOpen = false;
            }
        }
        entry.lastIndex = i;
    }
    return order.map(label => {
        const e = info.get(label)!;
        return {label, count: e.count, firstStart: e.firstStart, firstEnd: Math.max(e.firstEnd, e.firstStart), firstIndex: e.firstIndex};
    });
}

/** 说话人/段落试听区间：最短 4 秒，最长 15 秒（参考 audio-recorder speakerPreview） */
export function speakerPreviewRange(firstStart: number | undefined, firstEnd?: number): {start: number; end: number} | null {
    if (firstStart === undefined || firstStart === null) return null;
    const startRaw = Number(firstStart);
    if (!Number.isFinite(startRaw)) return null;
    const start = Math.max(0, startRaw);
    const endRaw = firstEnd === undefined || firstEnd === null ? start : Number(firstEnd);
    const turnSeconds = Number.isFinite(endRaw) ? Math.max(0, endRaw - start) : 0;
    const seconds = Math.min(SPEAKER_PREVIEW_MAX_SECONDS, Math.max(SPEAKER_PREVIEW_MIN_SECONDS, turnSeconds));
    return {start, end: start + seconds};
}

export interface SpeakerNameEntry {
    label: string;
    name: string;
}

export interface SpeakerMergeGroup {
    name: string;
    labels: string[];
}

export interface SpeakerRenameValidation {
    ok: boolean;
    error?: string;
    collisions: string[];
    merges: SpeakerMergeGroup[];
}

function effectiveSpeakerName(entry: SpeakerNameEntry): string {
    return String(entry.name ?? "").trim() || String(entry.label ?? "").trim();
}

/** 校验说话人重命名：禁止改成另一位说话人的原始标签；允许多位合并成同一名字（返回 merges） */
export function validateSpeakerRename(entries: readonly SpeakerNameEntry[]): SpeakerRenameValidation {
    const list = (entries || [])
        .map(entry => ({label: String(entry.label ?? "").trim(), name: String(entry.name ?? "")}))
        .filter(entry => !!entry.label);
    const labels = new Set(list.map(entry => entry.label));
    const collisions: string[] = [];
    for (const entry of list) {
        const name = effectiveSpeakerName(entry).trim();
        if (name !== entry.label && labels.has(name) && !collisions.includes(name)) collisions.push(name);
    }
    if (collisions.length) {
        return {
            ok: false,
            error: `新名称「${collisions[0]}」与另一位说话人的原始标签重名，请换一个名字避免替换歧义`,
            collisions,
            merges: [],
        };
    }
    const byName = new Map<string, string[]>();
    for (const entry of list) {
        const name = effectiveSpeakerName(entry);
        const labelsForName = byName.get(name) || [];
        labelsForName.push(entry.label);
        byName.set(name, labelsForName);
    }
    const merges: SpeakerMergeGroup[] = [];
    byName.forEach((labelsForName, name) => {
        if (labelsForName.length > 1) merges.push({name, labels: labelsForName});
    });
    return {ok: true, collisions: [], merges};
}

/** 同时应用所有说话人改名（空名称保留原标签；多个标签可合并到同一名字） */
export function renameSpeakersInSegments(
    segments: readonly TranscriptEditSegment[],
    entries: readonly SpeakerNameEntry[],
): TranscriptEditSegment[] {
    const mapping = new Map<string, string>();
    for (const entry of entries || []) {
        const label = String(entry.label ?? "").trim();
        if (!label) continue;
        const target = effectiveSpeakerName(entry).trim();
        mapping.set(label, target || label);
    }
    return cloneTranscriptSegments(segments).map(seg => {
        const label = String(seg.speaker ?? "").trim();
        if (!label) return seg;
        const target = mapping.get(label);
        if (!target || target === label) return seg;
        return {...seg, speaker: target};
    });
}

export function transcriptFormatFromPath(path: string | null | undefined): AudioTranscriptFormat | null {
    const ext = extname(String(path || "")).toLowerCase().replace(/^\./, "");
    if (ext === "json" || ext === "md" || ext === "txt" || ext === "srt" || ext === "vtt") return ext;
    return null;
}

function parseFrontmatter(content: string): {meta: Partial<AudioTranscriptDocumentMeta>; body: string} {
    const meta: Partial<AudioTranscriptDocumentMeta> = {};
    const match = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(content);
    if (!match) return {meta, body: content};
    for (const raw of match[1].split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const idx = line.indexOf(":");
        if (idx <= 0) continue;
        const key = line.slice(0, idx).trim();
        let value = line.slice(idx + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        value = value.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
        if (!value) continue;
        if (key === "engine") meta.engine = value;
        else if (key === "model") meta.model = value;
        else if (key === "language") meta.language = value;
        else if (key === "created") meta.created = value;
    }
    return {meta, body: content.slice(match[0].length)};
}

function parseJsonTranscript(raw: string): {segments: TranscriptEditSegment[]; meta: AudioTranscriptDocumentMeta} | null {
    let parsed: any;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const object = Array.isArray(parsed) ? {} : parsed;
    const rawItems: any[] = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed.segments) ? parsed.segments : (Array.isArray(parsed.lines) ? parsed.lines : []));
    const segments: TranscriptEditSegment[] = [];
    for (const item of rawItems) {
        if (!item || typeof item !== "object") continue;
        const text = String(item.text ?? item.transcript ?? item.content ?? "").trim();
        if (!text) continue;
        const startRaw = Number(item.start ?? item.startTime ?? item.time ?? item.t);
        const start = Number.isFinite(startRaw) && startRaw >= 0 ? startRaw : 0;
        const endRaw = Number(item.end ?? item.endTime ?? item.stop);
        const end = Number.isFinite(endRaw) && endRaw > start ? endRaw : start;
        const speaker = normalizeTranscriptSpeaker(item.speaker ?? item.speakerLabel ?? item.speaker_label);
        segments.push({
            start,
            end,
            text,
            ...(speaker ? {speaker} : {}),
            sourceRaw: deepClone(item),
        });
    }
    const textRaw = typeof object.text === "string" ? object.text.trim() : "";
    if (!segments.length && textRaw) {
        const durRaw = Number(object.duration);
        const end = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : estimateSegmentDuration(textRaw);
        segments.push({start: 0, end, text: textRaw});
    }
    const language = typeof object.language === "string" && object.language.trim() ? object.language.trim() : undefined;
    const engine = typeof object.engine === "string" && object.engine.trim() ? object.engine.trim() : undefined;
    const model = typeof object.model === "string" && object.model.trim() ? object.model.trim() : undefined;
    const durationRaw = Number(object.duration);
    const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : undefined;
    const summary = typeof object.summary === "string" && object.summary.trim() ? object.summary.trim() : undefined;
    const summaryError = typeof object.summaryError === "string" && object.summaryError.trim() ? object.summaryError.trim() : undefined;
    const created = typeof object.created === "string" && object.created.trim() ? object.created.trim() : undefined;
    return {
        segments: normalizeSegmentEnds(segments, duration),
        meta: {
            ...(engine ? {engine} : {}),
            ...(model ? {model} : {}),
            ...(language ? {language} : {}),
            ...(duration !== undefined ? {duration} : {}),
            ...(summary ? {summary} : {}),
            ...(summaryError ? {summaryError} : {}),
            ...(created ? {created} : {}),
            raw: deepClone(parsed),
        },
    };
}

function stripMarkup(text: string): string {
    return text
        .replace(/<[^>]+>/g, "")
        .replace(/\{\\[^}]*\}/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function parseSubtitleTranscript(raw: string): TranscriptEditSegment[] {
    const lines = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    const timeRe = /^(?:\[)?(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/;
    const segments: TranscriptEditSegment[] = [];
    let current: {start: number; end: number; parts: string[]; speaker?: string} | null = null;
    const flush = () => {
        if (!current) return;
        const joined = current.parts.join(" ").trim();
        let speaker = current.speaker;
        let body = joined;
        const voice = /<v(?:\.[^\s>]+)?\s+([^>]+)>/i.exec(body);
        if (voice && !speaker) speaker = voice[1].trim();
        body = stripMarkup(body);
        const bracket = /^\[([^\]\r\n]{1,80})\]\s*(.+)$/.exec(body);
        if (bracket) {
            if (!speaker) speaker = bracket[1].trim();
            body = bracket[2].trim();
        }
        if (body) {
            const start = current.start;
            const end = Math.max(start, current.end);
            segments.push({
                start,
                end,
                text: body,
                ...(speaker ? {speaker: normalizeTranscriptSpeaker(speaker)} : {}),
            });
        }
        current = null;
    };
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            flush();
            continue;
        }
        const m = timeRe.exec(line);
        if (m) {
            flush();
            const start = parseEditableTime(m[1]);
            const end = parseEditableTime(m[2]);
            if (start !== null && end !== null) current = {start, end, parts: []};
            continue;
        }
        if (!current) continue;
        if (/^\d+$/.test(line)) continue;
        current.parts.push(line);
    }
    flush();
    return normalizeSegmentEnds(segments);
}

function extractMarkdownSummary(body: string): string | undefined {
    const m = /^##\s*摘要\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(body);
    if (!m) return undefined;
    const text = m[1].trim();
    return text || undefined;
}

function parseMarkdownTranscript(raw: string): {segments: TranscriptEditSegment[]; meta: AudioTranscriptDocumentMeta} {
    const {meta: fm, body} = parseFrontmatter(raw.replace(/^\uFEFF/, ""));
    const segments: TranscriptEditSegment[] = [];
    const re = /^[-*]\s+\*\*(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d+)?)\*\*\s*(?:\*\*([^*]+)\*\*\s*)?[：:]\s*(.*)$/;
    for (const rawLine of body.replace(/\r\n?/g, "\n").split("\n")) {
        const m = re.exec(rawLine.trim());
        if (!m) continue;
        const start = parseEditableTime(m[1]);
        if (start === null) continue;
        const text = String(m[3] || "").trim();
        if (!text) continue;
        const speaker = normalizeTranscriptSpeaker(m[2]);
        segments.push({start, end: start, text, ...(speaker ? {speaker} : {})});
    }
    if (!segments.length) {
        const full = /^##\s*转写全文\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(body);
        const text = full ? full[1].trim() : "";
        if (text) segments.push({start: 0, end: 0, text});
    }
    const summary = extractMarkdownSummary(body);
    return {
        segments: normalizeSegmentEnds(segments),
        meta: {
            ...fm,
            ...(summary ? {summary} : {}),
        },
    };
}

function extractPlainSummary(body: string): {text: string; summary?: string} {
    const m = /(?:^|\n\n)摘要\s*\n([\s\S]+)\s*$/.exec(body);
    if (!m) return {text: body};
    return {text: body.slice(0, m.index).trim(), summary: m[1].trim() || undefined};
}

function parsePlainTextTranscript(raw: string): {segments: TranscriptEditSegment[]; meta: AudioTranscriptDocumentMeta} {
    const content = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const {text: body, summary} = extractPlainSummary(content);
    const segments: TranscriptEditSegment[] = [];
    const timedRe = /^\[?(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d+)?)\]?\s+(.*)$/;
    const bracketSpeakerRe = /^\[([^\]\r\n]{1,80})\]\s*(.+)$/;
    for (const rawLine of body.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = timedRe.exec(line);
        if (!m) continue;
        const start = parseEditableTime(m[1]);
        if (start === null) continue;
        let rest = m[2].trim();
        let speaker: string | undefined;
        const bs = bracketSpeakerRe.exec(rest);
        if (bs) {
            speaker = normalizeTranscriptSpeaker(bs[1]);
            rest = bs[2].trim();
        }
        if (!rest) continue;
        segments.push({start, end: start, text: rest, ...(speaker ? {speaker} : {})});
    }
    if (!segments.length && body.trim()) {
        segments.push({start: 0, end: 0, text: body.trim()});
    }
    return {
        segments: normalizeSegmentEnds(segments),
        meta: {...(summary ? {summary} : {})},
    };
}

/** 解析任意转写文件内容为可编辑文档 */
export function parseTranscriptDocument(
    content: string,
    path: string | null,
    audioPath: string,
): AudioTranscriptDocument {
    const raw = String(content ?? "").replace(/^\uFEFF/, "");
    const fromExt = transcriptFormatFromPath(path);
    let format: AudioTranscriptFormat;
    if (fromExt) {
        format = fromExt;
    } else if (/^\s*[{[]/.test(raw)) {
        format = "json";
    } else if (/-->/.test(raw) && /\d{1,3}:\d{2}/.test(raw)) {
        format = /^WEBVTT\b/i.test(raw.trim()) ? "vtt" : "srt";
    } else if (/^[-*]\s+\*\*\d{1,3}:\d{2}/m.test(raw)) {
        format = "md";
    } else {
        format = "txt";
    }
    if (format === "json") {
        const json = parseJsonTranscript(raw);
        if (json) return {audioPath, path, format, segments: json.segments, meta: json.meta};
        // JSON 解析失败时退回普通文本，避免直接丢失内容
        const plain = parsePlainTextTranscript(raw);
        return {audioPath, path, format, segments: plain.segments, meta: plain.meta};
    }
    if (format === "srt" || format === "vtt") {
        const segments = parseSubtitleTranscript(raw);
        return {audioPath, path, format, segments, meta: {}};
    }
    if (format === "md") {
        const md = parseMarkdownTranscript(raw);
        return {audioPath, path, format, segments: md.segments, meta: md.meta};
    }
    const plain = parsePlainTextTranscript(raw);
    return {audioPath, path, format: "txt", segments: plain.segments, meta: plain.meta};
}

function serializeSegmentForJson(seg: TranscriptEditSegment): Record<string, any> {
    const text = String(seg.text ?? "").trim();
    const speaker = normalizeTranscriptSpeaker(seg.speaker);
    const raw = seg.sourceRaw && typeof seg.sourceRaw === "object" ? seg.sourceRaw : null;
    const rawText = raw ? String(raw.text ?? raw.transcript ?? raw.content ?? "").trim() : "";
    // 文本未改动的段落保留原 JSON 附加字段（words/confidence 等），结构字段统一按编辑后的值输出
    const base = raw && rawText === text ? {...raw} : {};
    for (const key of [
        "start", "end", "time", "startTime", "stop", "endTime",
        "speaker", "speakerLabel", "speaker_label",
        "text", "transcript", "content",
    ]) {
        delete base[key];
    }
    return {
        ...base,
        start: Number(seg.start),
        end: Number(seg.end),
        text,
        ...(speaker ? {speaker} : {}),
    };
}

/** 把编辑后的文档序列化为指定格式（JSON 保留原有元数据与未改动段落的附加字段） */
export function serializeTranscriptDocument(
    doc: AudioTranscriptDocument,
    format: AudioTranscriptFormat = doc.format,
): string {
    const segments = cloneTranscriptSegments(doc.segments).map(seg => ({
        ...seg,
        text: String(seg.text ?? "").trim(),
        speaker: normalizeTranscriptSpeaker(seg.speaker),
    }));
    const maxEnd = segments.reduce((max, seg) => Math.max(max, Number(seg.end) || 0), 0);
    const duration = doc.meta.duration !== undefined && Number.isFinite(Number(doc.meta.duration)) && Number(doc.meta.duration) > 0
        ? Number(doc.meta.duration)
        : (maxEnd > 0 ? maxEnd : undefined);
    if (format === "json") {
        const rawObject = doc.meta.raw && typeof doc.meta.raw === "object" && !Array.isArray(doc.meta.raw)
            ? {...doc.meta.raw}
            : {};
        const out: Record<string, any> = {...rawObject};
        out.audio = doc.audioPath;
        if (doc.meta.engine) out.engine = doc.meta.engine;
        if (doc.meta.model !== undefined) out.model = doc.meta.model;
        if (doc.meta.language !== undefined) out.language = doc.meta.language;
        out.duration = duration !== undefined ? duration : null;
        out.text = transcriptPlainText(segments);
        out.segments = segments.map(serializeSegmentForJson);
        if (doc.meta.summary) out.summary = doc.meta.summary;
        else if (doc.meta.summary === undefined && typeof rawObject.summary !== "string") delete out.summary;
        if (doc.meta.summaryError) out.summaryError = doc.meta.summaryError;
        else if (doc.meta.summaryError === undefined && typeof rawObject.summaryError !== "string") delete out.summaryError;
        if (doc.meta.created) out.created = doc.meta.created;
        return JSON.stringify(out, null, 2);
    }
    const result: AudioTranscriptResult = {
        engine: (doc.meta.engine as AudioTranscriptResult["engine"]) || "openai",
        model: doc.meta.model || "",
        language: doc.meta.language || "",
        text: transcriptPlainText(segments),
        segments: segments.map(seg => ({
            start: Number(seg.start),
            end: Number(seg.end),
            text: seg.text,
            ...(seg.speaker ? {speaker: seg.speaker} : {}),
        })) as AudioTranscriptSegment[],
        ...(duration !== undefined ? {duration} : {}),
    };
    const settings: AudioTranscribeSettings = {
        ...DEFAULT_AUDIO_TRANSCRIBE_SETTINGS,
        outputFormat: format,
        diarize: segments.some(seg => !!seg.speaker),
    };
    const meta: AudioTranscriptMeta = {
        audioPath: doc.audioPath,
        ...(doc.meta.summary ? {summary: doc.meta.summary} : {}),
        ...(doc.meta.summaryError ? {summaryError: doc.meta.summaryError} : {}),
        ...(doc.meta.created ? {created: doc.meta.created} : {}),
    };
    return formatTranscript(result, settings, meta);
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function transcriptPrefixOf(path: string): string | null {
    const dir = dirname(path);
    const name = basename(path);
    const m = /^(.*?\.transcript(?:-\d+)?)\.(json|md|txt|srt|vtt)$/i.exec(name);
    if (!m) return null;
    return dir === "/" ? `/${m[1]}` : `${dir}/${m[1]}`;
}

function pathForPrefix(prefix: string, format: AudioTranscriptFormat): string {
    return `${prefix}.${format}`;
}

function formatOrderPreference(settingsFormat: AudioTranscriptFormat): AudioTranscriptFormat[] {
    const order: AudioTranscriptFormat[] = ["json", settingsFormat];
    for (const fmt of TRANSCRIPT_EDIT_FORMATS) {
        if (!order.includes(fmt)) order.push(fmt);
    }
    return order;
}

async function readTextOrNull(path: string): Promise<string | null> {
    try {
        const content = await readTextFile(path);
        return typeof content === "string" ? content : null;
    } catch {
        return null;
    }
}

interface TranscriptGroup {
    dir: string;
    prefix: string;
    suffix: number;
    files: Map<AudioTranscriptFormat, string>;
    updated: number;
}

/** 列出同名转写候选路径：优先 JSON（无损），同一批输出优先较新/编号更大的文件 */
export async function listTranscriptCandidates(
    audioPath: string,
    settings?: Pick<AudioTranscribeSettings, "outputDir" | "outputFormat"> | null,
): Promise<string[]> {
    if (!audioPath) return [];
    const fmtSettings = settings?.outputFormat || "md";
    const dirs: string[] = [];
    const audioDir = dirname(audioPath);
    if (settings?.outputDir) {
        try {
            const resolved = resolveTranscriptOutputPath(audioPath, {
                ...DEFAULT_AUDIO_TRANSCRIBE_SETTINGS,
                outputDir: settings.outputDir,
                outputFormat: fmtSettings,
            });
            const customDir = dirname(resolved);
            if (customDir) dirs.push(customDir);
        } catch {
            // ignore
        }
    }
    if (audioDir && !dirs.includes(audioDir)) dirs.push(audioDir);
    const stem = basename(audioPath).replace(/\.[^.]+$/, "");
    if (!stem) return [];
    const nameRe = new RegExp(`^${escapeRegExp(stem)}\\.transcript(-\\d+)?\\.(json|md|txt|srt|vtt)$`, "i");
    const groups: TranscriptGroup[] = [];
    const order = formatOrderPreference(fmtSettings);

    for (let di = 0; di < dirs.length; di++) {
        const dir = dirs[di];
        let entries: Array<{name: string; updated?: string}> = [];
        try {
            entries = await readDir(dir);
        } catch {
            entries = [];
        }
        const byPrefix = new Map<string, TranscriptGroup>();
        for (const entry of entries || []) {
            if (!entry || (entry as any).isDir) continue;
            const name = String(entry.name || "");
            const m = nameRe.exec(name);
            if (!m) continue;
            const suffix = m[1] ? Number(m[1].slice(1)) || 2 : 0;
            const prefixName = `${stem}.transcript${m[1] || ""}`;
            const groupKey = dir === "/" ? `/${prefixName}` : `${dir}/${prefixName}`;
            let group = byPrefix.get(groupKey);
            if (!group) {
                group = {dir, prefix: prefixName, suffix, files: new Map(), updated: 0};
                byPrefix.set(groupKey, group);
            }
            const fmt = m[2].toLowerCase() as AudioTranscriptFormat;
            group.files.set(fmt, pathForPrefix(groupKey, fmt));
            const ts = entry.updated ? Date.parse(entry.updated) : NaN;
            if (Number.isFinite(ts)) group.updated = Math.max(group.updated, ts);
        }
        groups.push(...byPrefix.values());
    }

    groups.sort((a, b) => {
        if (b.updated !== a.updated) return b.updated - a.updated;
        if (b.suffix !== a.suffix) return b.suffix - a.suffix;
        return dirs.indexOf(a.dir) - dirs.indexOf(b.dir);
    });
    const out: string[] = [];
    const seen = new Set<string>();
    for (const group of groups) {
        for (const fmt of order) {
            const file = group.files.get(fmt);
            if (!file || seen.has(file)) continue;
            const content = await readTextOrNull(file);
            if (content === null) continue;
            seen.add(file);
            out.push(file);
        }
    }
    if (out.length) return out;

    // readDir 不可用或素材索引尚未刷新时，按候选路径探测
    for (const dir of dirs) {
        for (const suffix of ["", "-2", "-3", "-4", "-5", "-6", "-7", "-8", "-9"]) {
            const prefix = dir === "/" ? `/${stem}.transcript${suffix}` : `${dir}/${stem}.transcript${suffix}`;
            for (const fmt of order) {
                const file = pathForPrefix(prefix, fmt);
                if (seen.has(file)) continue;
                const content = await readTextOrNull(file);
                if (content === null) continue;
                seen.add(file);
                out.push(file);
            }
        }
    }
    return out;
}

export function emptyTranscriptDocument(audioPath: string, settings?: AudioTranscribeSettings): AudioTranscriptDocument {
    return {
        audioPath,
        path: null,
        format: settings?.outputFormat || "md",
        segments: [],
        meta: {},
    };
}

/** 读取当前音频关联的已有转写（优先无损 JSON），没有时返回空文档 */
export async function loadTranscriptDocument(plugin: any, audioPath: string): Promise<LoadedTranscriptDocument> {
    const settings = await loadAudioTranscribeSettings(plugin);
    const candidates = await listTranscriptCandidates(audioPath, settings);
    for (const path of candidates) {
        const content = await readTextOrNull(path);
        if (content === null || !content.trim()) continue;
        const document = parseTranscriptDocument(content, path, audioPath);
        return {document, found: true, candidates, settings};
    }
    return {document: emptyTranscriptDocument(audioPath, settings), found: false, candidates, settings};
}

async function uniqueFilePath(path: string): Promise<string> {
    if ((await readTextOrNull(path)) === null) return path;
    const ext = extname(path);
    const stem = path.slice(0, path.length - ext.length);
    for (let i = 2; i < 1000; i++) {
        const next = `${stem}-${i}${ext}`;
        if ((await readTextOrNull(next)) === null) return next;
    }
    return `${stem}-${Date.now()}${ext}`;
}

async function ensureDir(path: string): Promise<void> {
    const dir = dirname(path);
    if (!dir) return;
    try {
        await mkdir(dir);
    } catch {
        // 目录已存在或无需创建
    }
}

/** 保存编辑后的转写：JSON 作为无损源，并同步同一批已存在的其他格式文件 */
export async function saveTranscriptDocument(
    plugin: any,
    doc: AudioTranscriptDocument,
    options: TranscriptSaveOptions = {},
): Promise<TranscriptSaveOutcome> {
    const error = validateTranscriptSegments(doc.segments);
    if (error) throw new Error(error);
    const normalizedSegments = sortTranscriptSegments(doc.segments).map(seg => ({
        ...seg,
        text: String(seg.text ?? "").trim(),
        speaker: normalizeTranscriptSpeaker(seg.speaker),
    }));
    const updatedDoc: AudioTranscriptDocument = {
        ...doc,
        segments: normalizedSegments,
        meta: {...doc.meta},
    };
    const settings = await loadAudioTranscribeSettings(plugin);
    const failed: Array<{path: string; error: string}> = [];
    const updatedPaths: string[] = [];

    const writeOne = async (path: string, format: AudioTranscriptFormat, primary = false): Promise<boolean> => {
        try {
            await ensureDir(path);
            const content = serializeTranscriptDocument(updatedDoc, format);
            await writeFile(path, content);
            if (!updatedPaths.includes(path)) updatedPaths.push(path);
            return true;
        } catch (e: any) {
            const message = String(e?.message || e);
            if (primary) throw new Error(`保存转写失败：${message}`);
            failed.push({path, error: message});
            return false;
        }
    };

    if (options.asNew) {
        const exportFormat = options.format || doc.format || settings.outputFormat;
        const resolved = resolveTranscriptOutputPath(doc.audioPath, {...settings, outputFormat: exportFormat});
        const target = await uniqueFilePath(resolved);
        await writeOne(target, exportFormat, true);
        return {document: updatedDoc, path: target, format: exportFormat, updatedPaths, failed};
    }

    if (!doc.path) {
        const freshFormat = options.format || doc.format || settings.outputFormat;
        const resolved = resolveTranscriptOutputPath(doc.audioPath, {...settings, outputFormat: freshFormat});
        const target = await uniqueFilePath(resolved);
        const prefix = transcriptPrefixOf(target);
        let companionPath: string | undefined;
        if (prefix && freshFormat !== "json") {
            companionPath = pathForPrefix(prefix, "json");
            await writeOne(companionPath, "json", false);
            await writeOne(target, freshFormat, true);
        } else {
            await writeOne(target, freshFormat, true);
        }
        updatedDoc.path = target;
        updatedDoc.format = freshFormat;
        return {
            document: updatedDoc,
            path: target,
            format: freshFormat,
            updatedPaths,
            failed,
            ...(companionPath ? {companionPath} : {}),
        };
    }

    const primaryPath = doc.path;
    const primaryFormat = transcriptFormatFromPath(primaryPath) || doc.format || settings.outputFormat;
    const prefix = transcriptPrefixOf(primaryPath);
    if (!prefix) {
        await writeOne(primaryPath, primaryFormat, true);
        return {document: updatedDoc, path: primaryPath, format: primaryFormat, updatedPaths, failed};
    }
    const jsonPath = pathForPrefix(prefix, "json");
    const jsonExisted = (await readTextOrNull(jsonPath)) !== null;
    let companionPath: string | undefined;
    // 先写无损 JSON（已有或补建）
    if (primaryFormat === "json") {
        await writeOne(jsonPath, "json", true);
        updatedDoc.path = primaryPath;
        updatedDoc.format = "json";
        for (const fmt of TRANSCRIPT_EDIT_FORMATS) {
            if (fmt === "json") continue;
            const sibling = pathForPrefix(prefix, fmt);
            if ((await readTextOrNull(sibling)) !== null) await writeOne(sibling, fmt, false);
        }
        return {document: updatedDoc, path: primaryPath, format: "json", updatedPaths, failed};
    }
    await writeOne(jsonPath, "json", false);
    if (!jsonExisted && updatedPaths.includes(jsonPath)) companionPath = jsonPath;
    for (const fmt of TRANSCRIPT_EDIT_FORMATS) {
        if (fmt === "json" || fmt === primaryFormat) continue;
        const sibling = pathForPrefix(prefix, fmt);
        if ((await readTextOrNull(sibling)) !== null) await writeOne(sibling, fmt, false);
    }
    await writeOne(primaryPath, primaryFormat, true);
    updatedDoc.path = primaryPath;
    updatedDoc.format = primaryFormat;
    return {
        document: updatedDoc,
        path: primaryPath,
        format: primaryFormat,
        updatedPaths,
        failed,
        ...(companionPath ? {companionPath} : {}),
    };
}

/** 新转写结果 → 可编辑文档（供对话框在转写完成后直接进入编辑/回写） */
export function transcriptDocumentFromResult(audioPath: string, res: TranscribeFileResult): AudioTranscriptDocument {
    const duration = Number(res.result.duration);
    let segments = cloneTranscriptSegments(res.result.segments || []);
    const text = String(res.result.text || "").trim();
    if (!segments.length && text) {
        segments = [{start: 0, end: Number.isFinite(duration) && duration > 0 ? duration : estimateSegmentDuration(text), text}];
    }
    segments = normalizeSegmentEnds(segments, Number.isFinite(duration) && duration > 0 ? duration : undefined);
    return {
        audioPath,
        path: res.outputPath,
        format: res.settings.outputFormat,
        segments,
        meta: {
            engine: res.result.engine,
            model: res.result.model,
            language: res.result.language,
            ...(Number.isFinite(duration) && duration > 0 ? {duration} : {}),
            ...(res.summary ? {summary: res.summary} : {}),
            ...(res.summaryError ? {summaryError: res.summaryError} : {}),
            created: isoLocalNow(),
            raw: res.result.raw != null ? deepClone(res.result.raw) : undefined,
        },
    };
}