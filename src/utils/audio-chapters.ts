// 音频转写 → AI 章节生成（参考 obsidian-my-obsidian audio-recorder/chapters）
//
// 流程：
// 1. 读取同名转写文件（.transcript.json / .srt / .vtt / .md / .txt），解析出带时间戳的转写行；
// 2. 组装「严格返回 JSON 数组」的章节提示词，调用默认对话模型；
// 3. 容错解析模型输出（时间码 / 数字 / 代码围栏 / 前后说明），把时间吸附到真实转写行并去重；
// 4. 通过 applyGeneratedChapters 合并进媒体标记：替换旧的 AI 章节，保留书签与手工章节。
//
// 存储仍复用 media-marks.json，不新增独立索引。

import {readTextFile} from "../api/file";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {basename, dirname} from "./path";
import {
    AudioTranscriptFormat,
    loadAudioTranscribeSettings,
    resolveTranscriptOutputPath,
} from "./audio-transcribe";

export interface TimedLine {
    /** 秒 */
    time: number;
    text: string;
    speaker?: string;
}

export interface GeneratedChapter {
    /** 秒（整秒或转写行原始小数） */
    time: number;
    title: string;
}

export interface ChapterPromptOptions {
    language?: string;
    guidance?: string;
    durationSeconds?: number;
}

export interface ChapterPrompt {
    system: string;
    user: string;
}

export interface LoadedTranscript {
    /** 命中的转写文件路径（虚拟路径或绝对路径） */
    path: string;
    /** 解析到的格式 */
    format: "json" | "srt" | "vtt" | "md" | "txt" | "text";
    lines: TimedLine[];
    language?: string;
}

const TRANSCRIPT_FORMATS: AudioTranscriptFormat[] = ["json", "srt", "vtt", "md", "txt"];
const MAX_AUTO_SUFFIX = 9;
const TITLE_MAX_LENGTH = 120;
const CHAPTER_MERGE_TOLERANCE_SECONDS = 1;

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

/** 把时间码字符串（h:mm:ss / m:ss / 纯秒数）解析为秒；最后一段可带小数 */
export function parseTimecode(value: string): number | null {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return null;
    const parts = trimmed.split(":");
    if (parts.length > 3) return null;
    let seconds = 0;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const isLast = i === parts.length - 1;
        const pattern = isLast ? /^\d+(?:\.\d+)?$/ : /^\d+$/;
        if (!pattern.test(part)) return null;
        seconds = seconds * 60 + Number(part);
    }
    return Number.isFinite(seconds) ? seconds : null;
}

/** 提示词/转写展示用时间码：按最长行时间决定是否带小时，分秒补零（如 0:05 / 1:02:03） */
export function formatLineTime(seconds: number, referenceSeconds: number = seconds): string {
    const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const total = Math.floor(s);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const showHours = Number.isFinite(referenceSeconds) && referenceSeconds >= 3600;
    if (showHours) return `${hours}:${pad2(minutes)}:${pad2(secs)}`;
    return `${hours * 60 + minutes}:${pad2(secs)}`;
}

function formatDurationText(seconds: number): string {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(sec)}` : `${pad2(m)}:${pad2(sec)}`;
}

/** 把解析出的转写行整理为可编辑文本（[m:ss] 说话人: 文本） */
export function formatTimedLinesText(lines: readonly TimedLine[]): string {
    const valid = (lines || []).filter(l => l && Number.isFinite(Number(l.time)));
    if (!valid.length) return "";
    const sorted = valid.slice().sort((a, b) => a.time - b.time);
    const ref = Math.max(...sorted.map(l => l.time), 0);
    return sorted.map(line => {
        const prefix = line.speaker ? `${line.speaker}: ` : "";
        return `[${formatLineTime(line.time, ref)}] ${prefix}${String(line.text || "").trim()}`;
    }).join("\n");
}

function stripSubtitleTags(text: string): string {
    return text
        .replace(/<v\s+([^>]+)>/gi, "")
        .replace(/<\/?[^>]+>/g, "")
        .replace(/\{\\[^}]*\}/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function parseSubtitleLines(content: string): TimedLine[] {
    const lines = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    const cues: TimedLine[] = [];
    const timeRe = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->/;
    let current: {time: number; parts: string[]} | null = null;
    const flush = () => {
        if (!current) return;
        const text = stripSubtitleTags(current.parts.join(" "));
        if (text) cues.push({time: current.time, text});
        current = null;
    };
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) {
            flush();
            continue;
        }
        const m = timeRe.exec(line);
        if (m) {
            flush();
            const h = m[1] ? Number(m[1]) : 0;
            const min = Number(m[2]);
            const sec = Number(m[3]);
            const ms = Number(m[4].padEnd(3, "0").slice(0, 3));
            current = {time: h * 3600 + min * 60 + sec + ms / 1000, parts: []};
            continue;
        }
        if (current) {
            if (/^\d+$/.test(line)) continue; // 下标行缺空行时的序号
            current.parts.push(line);
        }
    }
    flush();
    return cues;
}

function parseMarkdownLines(content: string): TimedLine[] {
    const out: TimedLine[] = [];
    const re = /^[-*]\s+\*\*(\d{1,3}:\d{2}(?::\d{2})?)\*\*\s*(?:\*\*([^*]+)\*\*\s*)?[：:]?\s*(.+)$/;
    for (const raw of content.replace(/\r\n?/g, "\n").split("\n")) {
        const m = re.exec(raw.trim());
        if (!m) continue;
        const time = parseTimecode(m[1]);
        if (time === null) continue;
        const text = m[3].trim();
        if (!text) continue;
        out.push({time, text, ...(m[2] ? {speaker: m[2].trim()} : {})});
    }
    return out;
}

function parseTimestampedLines(content: string): TimedLine[] {
    const out: TimedLine[] = [];
    const re = /^\[?(\d{1,3}:\d{2}(?::\d{2})?)(?:[.,]\d+)?\]?\s*(.*)$/;
    for (const raw of content.replace(/\r\n?/g, "\n").split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        const m = re.exec(line);
        if (!m) continue;
        const time = parseTimecode(m[1]);
        if (time === null) continue;
        const text = m[2].replace(/^[-–—:：\s]+/, "").trim();
        if (!text) continue;
        out.push({time, text});
    }
    return out;
}

/**
 * 解析任意带时间戳的转写文本：
 * - 目标 .transcript.json（segments[].start/text/speaker/language）
 * - SRT / WebVTT（HH:MM:SS,mmm -->）
 * - 目标 .transcript.md（- **MM:SS** **说话人**：text）
 * - 目标 .transcript.txt / 通用 [m:ss] / [h:mm:ss] 文本
 */
export function parseTimedTranscript(content: string): {lines: TimedLine[]; language?: string; format: "json" | "srt" | "vtt" | "md" | "txt" | "text"} {
    const raw = String(content ?? "").replace(/^\uFEFF/, "").trim();
    if (!raw) return {lines: [], format: "text"};

    if (raw.startsWith("{") || raw.startsWith("[")) {
        try {
            const parsed: any = JSON.parse(raw);
            const segs = Array.isArray(parsed)
                ? parsed
                : (Array.isArray(parsed?.segments) ? parsed.segments : (Array.isArray(parsed?.lines) ? parsed.lines : null));
            if (segs) {
                const lines: TimedLine[] = [];
                for (const seg of segs) {
                    if (!seg || typeof seg !== "object") continue;
                    const t = Number(seg.start ?? seg.time ?? seg.t);
                    const text = String(seg.text ?? seg.content ?? "").trim();
                    if (!Number.isFinite(t) || t < 0 || !text) continue;
                    const speaker = typeof seg.speaker === "string" && seg.speaker.trim() ? seg.speaker.trim() : undefined;
                    lines.push({time: t, text, ...(speaker ? {speaker} : {})});
                }
                lines.sort((a, b) => a.time - b.time);
                const language = typeof parsed?.language === "string" && parsed.language.trim() ? parsed.language.trim() : undefined;
                return {lines, ...(language ? {language} : {}), format: "json"};
            }
        } catch {
            // 非 JSON，继续按其它格式解析
        }
    }

    if (/-->/.test(raw) && /\d{1,3}:\d{2}/.test(raw)) {
        const isVtt = /^WEBVTT\b/i.test(raw);
        return {lines: parseSubtitleLines(raw), format: isVtt ? "vtt" : "srt"};
    }

    const md = parseMarkdownLines(raw);
    if (md.length > 0) return {lines: md, format: "md"};

    const generic = parseTimestampedLines(raw);
    return {lines: generic, format: "txt"};
}

/** 组装章节生成提示词（严格 JSON 数组契约 + 真实时间码约束） */
export function buildChapterPrompt(lines: readonly TimedLine[], options: ChapterPromptOptions = {}): ChapterPrompt {
    const valid = (lines || [])
        .filter(l => l && Number.isFinite(Number(l.time)) && Number(l.time) >= 0 && String(l.text || "").trim())
        .map(l => ({time: Number(l.time), text: String(l.text).trim(), speaker: l.speaker}))
        .sort((a, b) => a.time - b.time);
    const duration = Number(options.durationSeconds);
    const maxRef = Math.max(
        valid.length ? Math.max(...valid.map(l => l.time)) : 0,
        Number.isFinite(duration) && duration > 0 ? duration : 0,
    );

    const rules = [
        "你是音频转写章节整理助手。请根据带时间戳的转写文本，把录音划分为若干内容完整、跨度分散的章节。",
        "只返回一个 JSON 数组，不要输出 Markdown、代码围栏、解释或任何前后文字。",
        '数组每一项的格式为：{"time": 整秒数, "title": "章节标题"}。',
        "规则：",
        "1. 第一章必须从 0 开始（time 为 0）。",
        "2. time 必须严格递增，且必须取自转写文本中真实存在的行时间码（换算成秒）。",
        "3. 标题简洁准确，不超过 60 个字符，使用与转写相同的语言。",
        "4. 章节数量控制在 3 到 12 个之间；内容很短时可以少于 3 个，但不要制造空章节。",
        "5. 每章应覆盖一段相对完整的主题，跨度尽量均衡，不要过于密集。",
    ];
    if (options.language) rules.push(`转写语言：${options.language}。`);
    if (options.guidance && options.guidance.trim()) rules.push(`额外要求：${options.guidance.trim()}`);
    const system = rules.join("\n");

    const header = Number.isFinite(duration) && duration > 0
        ? `录音时长：${formatDurationText(duration)}（${Math.round(duration)} 秒）`
        : "录音时长：未知";
    const body = valid.length
        ? valid.map(l => `[${formatLineTime(l.time, maxRef)}] ${l.speaker ? `${l.speaker}: ` : ""}${l.text}`).join("\n")
        : "（空）";
    const user = `${header}\n\n带时间戳转写文本：\n${body}\n\n请输出 JSON 数组：`;
    return {system, user};
}

/** 章节最小间隔：短录音至少 1 秒，长录音最多 20 秒（约时长的 1/6） */
export function minChapterSecondsFor(durationSeconds: number): number {
    const d = Number(durationSeconds);
    if (!Number.isFinite(d) || d <= 0) return 1;
    return Math.max(1, Math.min(20, d / 6));
}

function snapToNearest(value: number, times: readonly number[]): number {
    let best = value;
    let bestDiff = Infinity;
    for (const t of times) {
        if (!Number.isFinite(t) || t < 0) continue;
        const diff = Math.abs(t - value);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = t;
        }
    }
    return best;
}

/**
 * 容错解析模型输出：
 * - 提取首个 `[` 到最后一个 `]`，允许代码围栏或前后说明；
 * - time 支持数字、数字字符串、h:mm:ss / m:ss；
 * - 负时间归 0；超过 max+1 秒丢弃，其余截到 max；
 * - 时间吸附到最近的真实转写行；按时间排序后按 minGap 去重。
 */
export function parseChapterResponse(
    output: string,
    maxTimeSeconds?: number | null,
    minGapSeconds?: number,
    snapTimes?: readonly number[],
): GeneratedChapter[] {
    const text = String(output ?? "");
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return [];
    let parsed: any;
    try {
        parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
        return [];
    }
    let items: any[] = [];
    if (Array.isArray(parsed)) items = parsed;
    else if (parsed && Array.isArray(parsed.chapters)) items = parsed.chapters;
    else return [];

    const maxTime = maxTimeSeconds !== null && maxTimeSeconds !== undefined && Number.isFinite(Number(maxTimeSeconds))
        ? Math.max(0, Number(maxTimeSeconds))
        : null;
    const snapList = Array.isArray(snapTimes)
        ? snapTimes.map(Number).filter(t => Number.isFinite(t) && t >= 0 && (maxTime === null || t <= maxTime + 1))
        : [];
    const minGapRaw = Number(minGapSeconds);
    const minGap = Math.max(1, Number.isFinite(minGapRaw) ? minGapRaw : 1);

    const out: GeneratedChapter[] = [];
    for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rawTime = item.time ?? item.start ?? item.t;
        let time: number | null = null;
        if (typeof rawTime === "number") {
            time = Number.isFinite(rawTime) ? rawTime : null;
        } else if (typeof rawTime === "string") {
            time = parseTimecode(rawTime);
        }
        if (time === null || !Number.isFinite(time)) continue;
        if (time < 0) time = 0;
        if (maxTime !== null) {
            if (time > maxTime + 1) continue;
            if (time > maxTime) time = maxTime;
        }
        if (snapList.length > 0) {
            time = snapToNearest(time, snapList);
            if (maxTime !== null && time > maxTime + 1) continue;
            if (maxTime !== null && time > maxTime) time = maxTime;
        }
        const rawTitle = item.title ?? item.label ?? item.name;
        const title = (typeof rawTitle === "string" ? rawTitle : "").trim().slice(0, TITLE_MAX_LENGTH);
        out.push({time, title});
    }

    out.sort((a, b) => a.time - b.time);
    const deduped: GeneratedChapter[] = [];
    for (const chapter of out) {
        const prev = deduped[deduped.length - 1];
        if (prev && chapter.time - prev.time < minGap) continue;
        deduped.push(chapter);
    }
    return deduped;
}

function suffixPath(path: string, n: number): string {
    if (n <= 1) return path;
    return path.replace(/(\.[^./\\]+)$/, `-${n}$1`);
}

function transcriptCandidatePaths(audioPath: string, settings: {outputDir: string; outputFormat: AudioTranscriptFormat}): string[] {
    const names = new Set<string>();
    const audioDir = dirname(audioPath);
    const audioStem = basename(audioPath).replace(/\.[^.]+$/, "");
    const formats: AudioTranscriptFormat[] = [settings.outputFormat, ...TRANSCRIPT_FORMATS.filter(f => f !== settings.outputFormat)];
    const resolvedDefault = resolveTranscriptOutputPath(audioPath, settings as any);
    const settingsDir = dirname(resolvedDefault);

    // 先尝试无后缀的主路径（设置输出目录与音频同目录），再找 -2..-9 重名副本
    const bases: string[] = [];
    for (const format of formats) {
        const settingsPath = `${settingsDir}/${audioStem}.transcript.${format}`;
        bases.push(settingsPath);
        const sameDir = `${audioDir}/${audioStem}.transcript.${format}`;
        if (sameDir !== settingsPath) bases.push(sameDir);
    }
    for (const base of bases) names.add(base);
    for (const base of bases) {
        for (let n = 2; n <= MAX_AUTO_SUFFIX; n++) names.add(suffixPath(base, n));
    }
    return Array.from(names);
}

/**
 * 查找并解析当前媒体的同名转写文件。
 * 注意：/data/assets 的目录索引可能滞后于文件写入，所以逐个候选路径用 readTextFile 探测。
 */
export async function loadTranscriptForMedia(plugin: any, audioPath: string): Promise<LoadedTranscript | null> {
    if (!audioPath) return null;
    let settings: {outputDir: string; outputFormat: AudioTranscriptFormat};
    try {
        settings = await loadAudioTranscribeSettings(plugin);
    } catch {
        settings = {outputDir: "", outputFormat: "json"};
    }
    const candidates = transcriptCandidatePaths(audioPath, settings);
    for (const candidate of candidates) {
        let content: string;
        try {
            content = await readTextFile(candidate);
        } catch {
            continue;
        }
        if (typeof content !== "string" || !content.trim()) continue;
        const parsed = parseTimedTranscript(content);
        if (!parsed.lines.length) continue;
        return {
            path: candidate,
            format: parsed.format,
            lines: parsed.lines,
            ...(parsed.language ? {language: parsed.language} : {}),
        };
    }
    return null;
}

export interface GenerateAudioChaptersInput {
    lines: readonly TimedLine[];
    language?: string;
    guidance?: string;
    duration?: number | null;
}

export interface GenerateAudioChaptersResult {
    chapters: GeneratedChapter[];
    raw: string;
    model: string;
}

/** 用默认对话模型根据带时间戳转写生成章节（只负责调用与解析，不写存储） */
export async function generateAudioChapters(plugin: any, input: GenerateAudioChaptersInput): Promise<GenerateAudioChaptersResult> {
    const lines = (input.lines || [])
        .filter(l => l && Number.isFinite(Number(l.time)) && Number(l.time) >= 0 && String(l.text || "").trim())
        .map(l => ({time: Number(l.time), text: String(l.text).trim(), ...(l.speaker ? {speaker: l.speaker} : {})}))
        .sort((a, b) => a.time - b.time);
    if (!lines.length) throw new Error("转写文本中没有可用的时间戳行");

    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置默认对话模型，无法生成 AI 章节");
    const cfg = toAiConfig(model);
    const duration = input.duration !== null && input.duration !== undefined && Number.isFinite(Number(input.duration)) && Number(input.duration) > 0
        ? Number(input.duration)
        : null;
    const prompt = buildChapterPrompt(lines, {
        language: input.language,
        guidance: input.guidance,
        durationSeconds: duration ?? undefined,
    });
    const raw = await chatCompletion(cfg, [
        {role: "system", content: prompt.system},
        {role: "user", content: prompt.user},
    ], {temperature: 0.2});
    const maxTime = duration ?? Math.max(...lines.map(l => l.time), 0);
    const chapters = parseChapterResponse(
        raw,
        maxTime,
        minChapterSecondsFor(duration ?? maxTime),
        lines.map(l => l.time),
    );
    return {chapters, raw, model: model.model};
}

export const AI_CHAPTER_MERGE_TOLERANCE = CHAPTER_MERGE_TOLERANCE_SECONDS;