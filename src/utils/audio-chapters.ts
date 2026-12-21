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
import {
    allModels,
    chatModel,
    loadModelHub,
    parseRefKey,
    refKey,
    resolveModel,
    toAiConfig,
    type ModelHubState,
    type ResolvedModel,
} from "../api/model-hub";
import {basename, dirname} from "./path";
import {applyGeneratedChapters, updateMarks} from "./media-marks";
import {
    AudioTranscriptFormat,
    loadAudioTranscribeSettings,
    resolveTranscriptOutputPath,
} from "./audio-transcribe";
import {
    normalizeProfileSourcePath,
    resolveProfileText,
    type ResolvedProfileText,
} from "./audio-profile-notes";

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
    /** 转写文件携带的录音时长（秒），没有则为空 */
    duration?: number;
}

export interface ChapterGuidanceProfile {
    id: string;
    name: string;
    guidance: string;
    /** 可选：指引正文来源笔记（.md）；每次生成前读取最新正文并忽略 frontmatter，缺失时沿用缓存 guidance */
    sourcePath?: string;
}

/**
 * AI 章节设置（audio-chapters.json）：
 * - profiles：命名章节指引配置（相当于参考仓库的 ChapterPrompt profiles）
 * - selectedProfileId：当前默认指引，供自动生成与下次打开弹窗使用
 * - modelRef："providerId::model"，为空时回退模型中心的默认对话模型
 * 转写后是否自动生成保存在 audio-transcribe.json 的 autoChapters。
 */
export interface AudioChapterSettings {
    version: 1;
    profiles: ChapterGuidanceProfile[];
    selectedProfileId: string;
    modelRef: string;
}

export const AUDIO_CHAPTERS_KEY = "audio-chapters.json";

export const DEFAULT_AUDIO_CHAPTER_SETTINGS: AudioChapterSettings = {
    version: 1,
    profiles: [],
    selectedProfileId: "",
    modelRef: "",
};

const TRANSCRIPT_FORMATS: AudioTranscriptFormat[] = ["json", "srt", "vtt", "md", "txt"];
const MAX_AUTO_SUFFIX = 9;
const TITLE_MAX_LENGTH = 120;
const CHAPTER_MERGE_TOLERANCE_SECONDS = 1;

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

function trimText(v: unknown): string {
    return typeof v === "string" ? v.trim() : "";
}

function newChapterProfileId(existing: readonly ChapterGuidanceProfile[]): string {
    for (let i = 0; i < 20; i++) {
        const id = `chp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        if (!existing.some(p => p.id === id)) return id;
    }
    return `chp_${Date.now().toString(36)}_${existing.length + 1}`;
}

export function normalizeAudioChapterSettings(raw: any): AudioChapterSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const profiles: ChapterGuidanceProfile[] = [];
    const seenNames = new Set<string>();
    if (Array.isArray(src.profiles)) {
        for (const item of src.profiles) {
            if (!item || typeof item !== "object") continue;
            const name = trimText(item.name);
            if (!name) continue;
            const key = name.toLowerCase();
            if (seenNames.has(key)) continue;
            seenNames.add(key);
            let id = trimText(item.id);
            if (!id || profiles.some(p => p.id === id)) id = newChapterProfileId(profiles);
            const sourcePath = normalizeProfileSourcePath(item.sourcePath);
            profiles.push({
                id,
                name,
                guidance: trimText(item.guidance),
                ...(sourcePath ? {sourcePath} : {}),
            });
        }
    }
    const wantedSelected = trimText(src.selectedProfileId);
    const selectedProfileId = profiles.some(p => p.id === wantedSelected) ? wantedSelected : "";
    return {
        version: 1,
        profiles,
        selectedProfileId,
        modelRef: trimText(src.modelRef),
    };
}

export async function loadAudioChapterSettings(plugin?: any): Promise<AudioChapterSettings> {
    if (!plugin?.loadData) return {...DEFAULT_AUDIO_CHAPTER_SETTINGS, profiles: []};
    try {
        const raw = await plugin.loadData(AUDIO_CHAPTERS_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        return normalizeAudioChapterSettings(src || {});
    } catch {
        return {...DEFAULT_AUDIO_CHAPTER_SETTINGS, profiles: []};
    }
}

export async function saveAudioChapterSettings(plugin: any, settings: AudioChapterSettings): Promise<AudioChapterSettings> {
    const normalized = normalizeAudioChapterSettings(settings);
    if (plugin?.saveData) await plugin.saveData(AUDIO_CHAPTERS_KEY, normalized);
    return normalized;
}

export function selectedChapterProfile(settings: AudioChapterSettings | null | undefined): ChapterGuidanceProfile | null {
    if (!settings || !settings.selectedProfileId) return null;
    return (settings.profiles || []).find(p => p.id === settings.selectedProfileId) || null;
}

/** 当前默认章节指引文本；未选配置或配置为空时返回空串（只用基础提示词） */
export function resolveChapterGuidance(settings: AudioChapterSettings | null | undefined): string {
    return selectedChapterProfile(settings)?.guidance || "";
}

/**
 * 新增或更新一个章节指引配置；名称为空或与其它配置重名时抛错。
 * 不改变当前选中项（由调用方决定是否选中新配置）。
 */
export function upsertChapterProfile(
    settings: AudioChapterSettings,
    input: {id?: string; name: string; guidance: string; sourcePath?: string},
): {settings: AudioChapterSettings; profile: ChapterGuidanceProfile} {
    const base = normalizeAudioChapterSettings(settings);
    const name = trimText(input?.name);
    if (!name) throw new Error("请填写章节指引配置名称");
    const guidance = typeof input?.guidance === "string" ? input.guidance.trim() : "";
    const rawSource = input?.sourcePath === undefined ? undefined : String(input.sourcePath || "").trim();
    const sourcePath = rawSource === undefined ? undefined : normalizeProfileSourcePath(rawSource);
    if (rawSource && !sourcePath) throw new Error("来源必须是 .md 笔记路径");
    const id = trimText(input?.id);
    const existingIndex = id ? base.profiles.findIndex(p => p.id === id) : -1;
    const duplicate = base.profiles.some((p, index) => index !== existingIndex && p.name.toLowerCase() === name.toLowerCase());
    if (duplicate) throw new Error(`已存在同名章节指引配置：${name}`);
    let profile: ChapterGuidanceProfile;
    if (existingIndex >= 0) {
        const existing = base.profiles[existingIndex];
        const nextSource = sourcePath === undefined ? existing.sourcePath : (sourcePath || undefined);
        profile = {id: existing.id, name, guidance, ...(nextSource ? {sourcePath: nextSource} : {})};
        base.profiles[existingIndex] = profile;
    } else {
        profile = {id: newChapterProfileId(base.profiles), name, guidance, ...(sourcePath ? {sourcePath} : {})};
        base.profiles.push(profile);
    }
    return {settings: base, profile};
}

/** 设置/清除章节指引配置的来源笔记；非空路径必须是 .md 笔记。 */
export function setChapterProfileSource(
    settings: AudioChapterSettings,
    id: string,
    sourcePath: string,
): {ok: boolean; settings: AudioChapterSettings; error?: string} {
    const base = normalizeAudioChapterSettings(settings);
    const target = trimText(id);
    const index = base.profiles.findIndex(p => p.id === target);
    if (index < 0) return {ok: false, settings: base, error: "找不到要设置来源的章节指引配置"};
    const raw = trimText(sourcePath);
    if (!raw) {
        const current = base.profiles[index];
        base.profiles[index] = {id: current.id, name: current.name, guidance: current.guidance};
        return {ok: true, settings: base};
    }
    const normalized = normalizeProfileSourcePath(raw);
    if (!normalized) return {ok: false, settings: base, error: "来源必须是 .md 笔记路径"};
    base.profiles[index] = {...base.profiles[index], sourcePath: normalized};
    return {ok: true, settings: base};
}

/** 运行前刷新所有 note-backed 章节指引正文；读取失败保留缓存正文并返回 unread。 */
export async function syncChapterProfileNotes(settingsInput: AudioChapterSettings): Promise<{settings: AudioChapterSettings; changed: boolean; unread: string[]}> {
    const settings = normalizeAudioChapterSettings(settingsInput);
    const cache = new Map<string, ResolvedProfileText>();
    const unread: string[] = [];
    let changed = false;
    const profiles = await Promise.all(settings.profiles.map(async profile => {
        if (!profile.sourcePath) return profile;
        let resolved = cache.get(profile.sourcePath);
        if (!resolved) {
            resolved = await resolveProfileText(profile.sourcePath, profile.guidance);
            cache.set(profile.sourcePath, resolved);
        }
        if (resolved.source === "fallback") unread.push(profile.id);
        if (resolved.source !== "note") return profile;
        const guidance = resolved.text.trim();
        if (!guidance || guidance === profile.guidance) return profile;
        changed = true;
        return {...profile, guidance};
    }));
    return {settings: normalizeAudioChapterSettings({...settings, profiles}), changed, unread};
}

/** 运行前解析默认章节指引：note-backed 时读取笔记最新正文，失败沿用缓存正文。 */
export async function resolveChapterGuidanceForRun(settings: AudioChapterSettings | null | undefined): Promise<{guidance: string; resolved?: ResolvedProfileText; profileName?: string}> {
    const profile = selectedChapterProfile(settings);
    if (!profile) return {guidance: ""};
    const resolved = await resolveProfileText(profile.sourcePath, profile.guidance);
    if (resolved.source === "note") {
        const guidance = resolved.text.trim();
        return {guidance: guidance || profile.guidance || "", resolved, profileName: profile.name};
    }
    return {guidance: profile.guidance || "", resolved, profileName: profile.name};
}

export function removeChapterProfile(settings: AudioChapterSettings, id: string): AudioChapterSettings {
    const base = normalizeAudioChapterSettings(settings);
    const target = trimText(id);
    if (!target) return base;
    base.profiles = base.profiles.filter(p => p.id !== target);
    if (base.selectedProfileId === target || !base.profiles.some(p => p.id === base.selectedProfileId)) {
        base.selectedProfileId = "";
    }
    return base;
}

/** 解析某次章节生成使用的模型：优先指定/记住的模型，失效时回退默认对话模型 */
export function resolveChapterModel(state: ModelHubState, modelRef?: string | null): ResolvedModel | null {
    const parsed = parseRefKey(trimText(modelRef));
    if (parsed) {
        const resolved = resolveModel(state, parsed);
        if (resolved) return resolved;
    }
    return chatModel(state);
}

export function chapterModelRefOf(model: ResolvedModel | null | undefined): string {
    if (!model) return "";
    return refKey({providerId: model.provider.id, model: model.model});
}

export interface ChapterModelOption {
    key: string;
    label: string;
    providerId: string;
    model: string;
}

/** 弹窗模型下拉框候选：全部已启用模型，去重保序 */
export function listChapterModelOptions(state: ModelHubState): ChapterModelOption[] {
    const out: ChapterModelOption[] = [];
    const seen = new Set<string>();
    for (const item of allModels(state)) {
        const key = chapterModelRefOf(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({
            key,
            label: `${item.provider.name || item.provider.id} / ${item.model}`,
            providerId: item.provider.id,
            model: item.model,
        });
    }
    return out;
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
export function parseTimedTranscript(content: string): {
    lines: TimedLine[];
    language?: string;
    duration?: number;
    format: "json" | "srt" | "vtt" | "md" | "txt" | "text";
} {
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
                let maxEnd = 0;
                for (const seg of segs) {
                    if (!seg || typeof seg !== "object") continue;
                    const t = Number(seg.start ?? seg.time ?? seg.t);
                    const text = String(seg.text ?? seg.content ?? "").trim();
                    if (!Number.isFinite(t) || t < 0 || !text) continue;
                    const endRaw = Number(seg.end ?? seg.stop);
                    if (Number.isFinite(endRaw) && endRaw > maxEnd) maxEnd = endRaw;
                    const speaker = typeof seg.speaker === "string" && seg.speaker.trim() ? seg.speaker.trim() : undefined;
                    lines.push({time: t, text, ...(speaker ? {speaker} : {})});
                }
                lines.sort((a, b) => a.time - b.time);
                const language = typeof parsed?.language === "string" && parsed.language.trim() ? parsed.language.trim() : undefined;
                const durationRaw = Number(parsed?.duration);
                const duration = Number.isFinite(durationRaw) && durationRaw > 0
                    ? durationRaw
                    : (maxEnd > 0 ? maxEnd : undefined);
                return {
                    lines,
                    ...(language ? {language} : {}),
                    ...(duration ? {duration} : {}),
                    format: "json",
                };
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
            ...(parsed.duration ? {duration: parsed.duration} : {}),
        };
    }
    return null;
}

export interface GenerateAudioChaptersInput {
    lines: readonly TimedLine[];
    language?: string;
    guidance?: string;
    duration?: number | null;
    /** "providerId::model"；为空/失效时使用默认对话模型 */
    modelRef?: string | null;
}

export interface GenerateAudioChaptersResult {
    chapters: GeneratedChapter[];
    raw: string;
    model: string;
    modelRef: string;
}

/** 用默认对话模型（或指定的章节模型）根据带时间戳转写生成章节（只负责调用与解析，不写存储） */
export async function generateAudioChapters(plugin: any, input: GenerateAudioChaptersInput): Promise<GenerateAudioChaptersResult> {
    const lines = (input.lines || [])
        .filter(l => l && Number.isFinite(Number(l.time)) && Number(l.time) >= 0 && String(l.text || "").trim())
        .map(l => ({time: Number(l.time), text: String(l.text).trim(), ...(l.speaker ? {speaker: l.speaker} : {})}))
        .sort((a, b) => a.time - b.time);
    if (!lines.length) throw new Error("转写文本中没有可用的时间戳行");

    const state = await loadModelHub(plugin);
    const model = resolveChapterModel(state, input.modelRef);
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
    return {chapters, raw, model: model.model, modelRef: chapterModelRefOf(model)};
}

export const AI_CHAPTER_MERGE_TOLERANCE = CHAPTER_MERGE_TOLERANCE_SECONDS;

// ---- 自动章节服务（参考 audio-recorder AutoChapterService / chapterRunSettings） ----

export interface ChapterTranscriptInput {
    lines: TimedLine[];
    language?: string;
    duration?: number | null;
}

export interface MediaChapterJob {
    plugin: any;
    audioPath: string;
    /** 刚完成的转写（内存中）；缺省时读取同目录已落盘的转写文件 */
    transcript?: ChapterTranscriptInput;
    /** 媒体总时长（秒）；缺省用转写里的时长或最后一行时间 */
    duration?: number | null;
    /** 显式指引；缺省读取 audio-chapters.json 的默认指引配置 */
    guidance?: string;
    /** 显式模型；缺省读取 audio-chapters.json 记住的章节模型 */
    modelRef?: string | null;
    /** 进度/结果通知（自动生成时接到 Notice 或弹窗状态栏） */
    notify?: (message: string) => void;
}

export interface MediaChapterOutcome {
    ok: boolean;
    status: "applied" | "empty" | "no-transcript" | "error";
    chapters: GeneratedChapter[];
    /** 写回后的标记总数 */
    totalMarks: number;
    transcriptPath?: string;
    model?: string;
    guidance?: string;
    error?: string;
}

/**
 * 面向一次媒体文件的完整章节生成：解析/接受转写 → 调 LLM → 原子合并标记。
 * 永不抛出，所有结果通过返回值与 notify 报告；书签与手工章节会被保留。
 */
export async function generateChaptersForMedia(plugin: any, job: Omit<MediaChapterJob, "plugin">): Promise<MediaChapterOutcome> {
    const audioPath = String(job?.audioPath || "");
    const baseName = basename(audioPath) || audioPath;
    const notify = (message: string) => {
        try {
            job?.notify?.(message);
        } catch {
            // 通知失败不影响生成
        }
    };
    let settings: AudioChapterSettings = {...DEFAULT_AUDIO_CHAPTER_SETTINGS, profiles: []};
    try {
        settings = await loadAudioChapterSettings(plugin);
    } catch {
        // 使用默认设置
    }
    try {
        if (!audioPath) {
            const error = "未指定媒体文件";
            notify(`AI 章节生成失败：${error}`);
            return {ok: false, status: "error", chapters: [], totalMarks: 0, error};
        }
        let lines: TimedLine[] = Array.isArray(job.transcript?.lines) ? job.transcript!.lines.slice() : [];
        let language = job.transcript?.language;
        let transcriptPath = "";
        let duration = job.transcript?.duration ?? job.duration ?? null;
        if (!lines.length) {
            const found = await loadTranscriptForMedia(plugin, audioPath);
            if (found) {
                lines = found.lines;
                language = found.language;
                transcriptPath = found.path;
                if (!duration || !Number.isFinite(Number(duration)) || Number(duration) <= 0) {
                    duration = found.duration ?? null;
                }
            }
        }
        if (!lines.length) {
            const error = `未找到 ${baseName} 的转写文件，请先转写音频`;
            notify(error);
            return {ok: false, status: "no-transcript", chapters: [], totalMarks: 0, error};
        }
        if (!duration || !Number.isFinite(Number(duration)) || Number(duration) <= 0) {
            duration = Math.max(0, ...lines.map(l => Number(l.time) || 0)) || null;
        }
        let guidance: string;
        if (job.guidance !== undefined) {
            guidance = String(job.guidance || "").trim();
        } else {
            const resolvedGuidance = await resolveChapterGuidanceForRun(settings);
            guidance = resolvedGuidance.guidance;
            if (resolvedGuidance.resolved?.source === "fallback") {
                notify("章节指引来源笔记无法读取，沿用上次正文");
            }
        }
        const modelRef = job.modelRef !== undefined ? job.modelRef : settings.modelRef;
        notify(`正在为 ${baseName} 生成 AI 章节…`);
        const res = await generateAudioChapters(plugin, {
            lines,
            language,
            guidance: guidance || undefined,
            duration,
            modelRef,
        });
        if (!res.chapters.length) {
            notify("模型未返回可用章节，标记未修改");
            return {
                ok: false,
                status: "empty",
                chapters: [],
                totalMarks: 0,
                ...(transcriptPath ? {transcriptPath} : {}),
                model: res.model,
                guidance,
            };
        }
        const saved = await updateMarks(plugin, audioPath, existing => applyGeneratedChapters(existing, res.chapters));
        notify(`已为 ${baseName} 生成 ${res.chapters.length} 个 AI 章节`);
        return {
            ok: true,
            status: "applied",
            chapters: res.chapters,
            totalMarks: saved.length,
            ...(transcriptPath ? {transcriptPath} : {}),
            model: res.model,
            guidance,
        };
    } catch (e: any) {
        const error = String(e?.message || e);
        console.warn("[siyuan-virtual-tree] AI 章节生成失败:", audioPath, e);
        notify(`AI 章节生成失败：${error}`);
        return {ok: false, status: "error", chapters: [], totalMarks: 0, error};
    }
}

interface QueuedChapterJob extends MediaChapterJob {
    resolve: (outcome: MediaChapterOutcome) => void;
}

const autoChapterQueue: QueuedChapterJob[] = [];
let autoChapterQueueRunning = false;

async function drainAutoChapterQueue(): Promise<void> {
    if (autoChapterQueueRunning) return;
    autoChapterQueueRunning = true;
    try {
        while (autoChapterQueue.length > 0) {
            const job = autoChapterQueue.shift() as QueuedChapterJob;
            let outcome: MediaChapterOutcome;
            try {
                outcome = await generateChaptersForMedia(job.plugin, job);
            } catch (e: any) {
                outcome = {
                    ok: false,
                    status: "error",
                    chapters: [],
                    totalMarks: 0,
                    error: String(e?.message || e),
                };
            }
            job.resolve(outcome);
        }
    } finally {
        autoChapterQueueRunning = false;
        // 若在收尾瞬间又有新任务入队，继续消费
        if (autoChapterQueue.length > 0) void drainAutoChapterQueue();
    }
}

/** 入队后台自动生成章节；同一时间只跑一个 LLM 作业，按入队顺序执行（参考 AutoChapterService 的 fire-and-forget 调用） */
export function enqueueAutoChapterGeneration(plugin: any, job: Omit<MediaChapterJob, "plugin">): Promise<MediaChapterOutcome> {
    return new Promise(resolve => {
        autoChapterQueue.push({...job, plugin, resolve});
        void drainAutoChapterQueue();
    });
}

export function getAutoChapterQueueStatus(): {pending: number; running: boolean} {
    return {pending: autoChapterQueue.length, running: autoChapterQueueRunning};
}

/** 等待自动章节队列清空（测试/脚本用） */
export async function waitForAutoChapterQueueIdle(timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 30_000);
    while (autoChapterQueueRunning || autoChapterQueue.length > 0) {
        if (Date.now() > deadline) return false;
        await new Promise(r => setTimeout(r, 50));
    }
    return true;
}

/** 是否已有 AI 自动章节（用于提示重新生成会替换旧 AI 章节） */
export function hasGeneratedAutoChapters(marks: ReadonlyArray<{auto?: boolean; kind?: string}>): boolean {
    return (marks || []).some(m => m && m.auto === true && (m.kind || "bookmark") === "chapter");
}