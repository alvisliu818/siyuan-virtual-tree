// 音视频标记（书签 / 章节）与时间戳(持久化到插件存储)
//
// 场景:看视频/听录音时给某个时间点打点、写个标签(比如"3:12 关键结论"),
// 也支持章节边界、备注与颜色;之后能一键跳回去/切换上一章下一章/复制章节目录,
// 还能把「跳到这个时间点」的链接复制成 Markdown 粘进思源文档
// —— 在思源里点这个链接,插件会打开对应媒体文件并从这个时间点开始播放。
//
// 参考 obsidian-my-obsidian audio-recorder 的 markerModel 补齐书签/章节语义。
// 存储:
//   1) data/storage/petal/<plugin>/media-marks.json
//      { "<文件绝对路径>": [ {t: 12.5, label: "关键结论", kind: "bookmark|chapter", note?: "...", color?: "red|..."} ] }
//   2) 同目录 sidecar <录音>.markers.json（参考 audio-recorder v2 文档）
//      见 utils/media-sidecar.ts：写标记时镜像、打开时自动导入、保留 transcript/playback 段。
// 兼容旧版只有 {t,label} 的数据,读取时统一归一化为书签。

import {IPluginForMediaTab} from "../tabs/media-tab";
import {readSidecarMarkers, writeSidecarMarkers} from "./media-sidecar";

const STORAGE_KEY = "media-marks.json";

export const MARKER_KIND = {
    bookmark: "bookmark",
    chapter: "chapter",
} as const;

export type MarkerKind = (typeof MARKER_KIND)[keyof typeof MARKER_KIND];

export const MARKER_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"] as const;
export type MarkerColor = (typeof MARKER_COLORS)[number];

const COLORS_CYCLE: Array<MarkerColor | undefined> = [...MARKER_COLORS, undefined];
const TIME_EPSILON_SECONDS = 1e-6;
const CHAPTER_LEAD_IN_SECONDS = 2;

export interface MediaMark {
    /** 稳定标识（用于 sidecar 标记 id；旧数据缺失时保存时补齐） */
    id?: string;
    /** 时间点(秒) */
    t: number;
    /** 标签/备注(可为空) */
    label: string;
    /** 书签(跳转点)或章节边界;旧数据缺省视为 bookmark */
    kind?: MarkerKind;
    /** 自由备注 */
    note?: string;
    /** 时间线/列表颜色 */
    color?: MarkerColor;
    /** 是否由「AI 章节生成」自动创建(重新生成时只替换这些标记) */
    auto?: boolean;
}

export interface MarkerRowInfo {
    mark: MediaMark;
    kind: MarkerKind;
    segmentSeconds: number | null;
    active: boolean;
}

export type MarkStore = Record<string, MediaMark[]>;

export interface MarkerHit {
    /** 录音/媒体文件路径 */
    path: string;
    /** 文件名(去目录与扩展名) */
    recordingName: string;
    /** 时间点(秒) */
    time: number;
    /** 标签 */
    label: string;
    /** 书签或章节 */
    kind: MarkerKind;
    /** 备注(没有为空串) */
    note: string;
    /** 颜色 */
    color?: MarkerColor;
    /** 是否由 AI 章节生成 */
    auto?: boolean;
}

export interface CueSheetMeta {
    /** 音频文件名(写入 FILE 行) */
    fileName: string;
    /** 标题(写入 TITLE 行) */
    title: string;
    /** 演出者/作者(可选) */
    performer?: string;
}

function normPath(p: string): string {
    return String(p || "").replace(/\\/g, "/");
}

export function isMarkerColor(value: unknown): value is MarkerColor {
    return typeof value === "string" && (MARKER_COLORS as readonly string[]).includes(value);
}

export function isMarkerKind(value: unknown): value is MarkerKind {
    return value === MARKER_KIND.bookmark || value === MARKER_KIND.chapter;
}

export function normalizeMark(raw: unknown): MediaMark | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const t = Number(r.t);
    if (!Number.isFinite(t) || t < 0) return null;
    const note = typeof r.note === "string" && r.note.trim() ? r.note.trim() : undefined;
    const color = isMarkerColor(r.color) ? r.color : undefined;
    const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : undefined;
    return {
        ...(id !== undefined ? {id} : {}),
        t,
        label: typeof r.label === "string" ? r.label.trim() : "",
        kind: isMarkerKind(r.kind) ? r.kind : MARKER_KIND.bookmark,
        ...(note !== undefined ? {note} : {}),
        ...(color !== undefined ? {color} : {}),
        ...(r.auto === true ? {auto: true} : {}),
    };
}

function ensureMarkerIds(markers: readonly MediaMark[]): MediaMark[] {
    const seen = new Set<string>();
    return markers.map((m, index) => {
        let id = m.id && String(m.id).trim() ? String(m.id).trim() : "";
        if (!id || seen.has(id)) {
            const stamp = Math.max(0, Math.round(m.t * 1000)).toString(36);
            id = `mk-${stamp}-${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 6)}`;
        }
        seen.add(id);
        return {...m, id};
    });
}

export function sortMarkers(markers: readonly MediaMark[]): MediaMark[] {
    return [...markers].sort((a, b) => a.t - b.t);
}

export function markersOfKind(markers: readonly MediaMark[], kind: MarkerKind): MediaMark[] {
    return sortMarkers(markers.filter(m => (m.kind || MARKER_KIND.bookmark) === kind));
}

export function chapters(markers: readonly MediaMark[]): MediaMark[] {
    return markersOfKind(markers, MARKER_KIND.chapter);
}

export function defaultMarkerLabel(markers: readonly MediaMark[], kind: MarkerKind): string {
    const n = markers.filter(m => (m.kind || MARKER_KIND.bookmark) === kind).length;
    return kind === MARKER_KIND.chapter ? `章节 ${n + 1}` : `书签 ${n + 1}`;
}

/** 下一个章节边界时间;没有后续章节返回 null */
export function nextChapterTime(markers: readonly MediaMark[], time: number): number | null {
    for (const chapter of chapters(markers)) {
        if (chapter.t > time + TIME_EPSILON_SECONDS) return chapter.t;
    }
    return null;
}

/** 上一章:刚进入当前章 2 秒内回到上一章,否则回到当前章开头;第一章之前返回 null */
export function previousChapterTime(markers: readonly MediaMark[], time: number): number | null {
    let target: number | null = null;
    for (const chapter of chapters(markers)) {
        if (chapter.t < time - CHAPTER_LEAD_IN_SECONDS) target = chapter.t;
        else break;
    }
    return target;
}

/** 当前所在标记(最后一个不晚于 time 的标记)的索引 */
export function activeMarkerIndex(markers: readonly MediaMark[], time: number): number {
    let index = -1;
    const sorted = sortMarkers(markers);
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i].t <= time + TIME_EPSILON_SECONDS) index = i;
        else break;
    }
    return index;
}

/** 当前章的起止区间(结束为下一章开始,最后一章为 null) */
export function chapterSpan(markers: readonly MediaMark[], time: number): {start: number; end: number | null} | null {
    const cs = chapters(markers);
    const index = activeMarkerIndex(cs, time);
    if (index < 0) return null;
    return {start: cs[index].t, end: cs[index + 1]?.t ?? null};
}

/** 标记到下一个标记(或媒体结尾)的时长 */
export function markerSegmentSeconds(markers: readonly MediaMark[], mark: MediaMark, durationSeconds: number | null = null): number | null {
    const sorted = sortMarkers(markers);
    const index = sorted.findIndex(m => m === mark || (Math.abs(m.t - mark.t) < 0.05 && (m.kind || "bookmark") === (mark.kind || "bookmark")));
    if (index < 0) return null;
    const next = sorted[index + 1];
    if (next) return Math.max(0, next.t - sorted[index].t);
    if (durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > sorted[index].t) {
        return durationSeconds - sorted[index].t;
    }
    return null;
}

/** 构造列表展示行(按时间排序、带分段时长与当前激活态) */
export function markerRows(markers: readonly MediaMark[], time: number, durationSeconds: number | null = null): MarkerRowInfo[] {
    const sorted = sortMarkers(markers);
    const active = activeMarkerIndex(sorted, time);
    return sorted.map((mark, index) => ({
        mark,
        kind: mark.kind || MARKER_KIND.bookmark,
        segmentSeconds: markerSegmentSeconds(sorted, mark, durationSeconds),
        active: index === active,
    }));
}

export function cycleMarkerColor(current?: MarkerColor): MarkerColor | undefined {
    const idx = COLORS_CYCLE.findIndex(c => c === current);
    return COLORS_CYCLE[(idx + 1) % COLORS_CYCLE.length];
}

export function formatMarkerTime(seconds: number): string {
    const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const total = Math.floor(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    const p = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

// ---- 章节导出（参考 audio-recorder chapterExport：时间码列表 / CUE / 可点击 Markdown 大纲） ----

/** 导出用时间码：同一导出以最长标记决定是否显示小时，分钟不补零（0:08 / 1:02:03） */
export function formatExportTimecode(seconds: number, referenceSeconds: number = seconds): string {
    const reference = Number.isFinite(referenceSeconds) ? referenceSeconds : seconds;
    const showHours = Number.isFinite(reference) && reference >= 3600;
    if (!Number.isFinite(seconds) || seconds < 0) return showHours ? "0:00:00" : "0:00";
    const rounded = Math.floor(seconds);
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const secs = rounded % 60;
    const p = (n: number) => String(n).padStart(2, "0");
    return hours > 0 || showHours ? `${hours}:${p(minutes)}:${p(secs)}` : `${minutes}:${p(secs)}`;
}

/** 时间码列表（视频简介/播客节目单）：所有标记按时间排序，备注附在短横线后 */
export function formatChapterList(markers: readonly MediaMark[]): string {
    const sorted = sortMarkers(markers);
    const reference = sorted.reduce((max, m) => Math.max(max, m.t), 0);
    return sorted.map(m => {
        const line = `${formatExportTimecode(m.t, reference)} ${m.label}`.trimEnd();
        return m.note ? `${line} - ${m.note}` : line;
    }).join("\n");
}

const CUE_FILE_TYPES: Readonly<Record<string, string>> = {
    wav: "WAVE",
    wave: "WAVE",
    mp3: "MP3",
    aiff: "AIFF",
    aif: "AIFF",
};

function cueFileType(fileName: string): string {
    const dot = fileName.lastIndexOf(".");
    const ext = dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
    return CUE_FILE_TYPES[ext] || "BINARY";
}

function cueTime(seconds: number): string {
    const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const minutes = Math.floor(safe / 60);
    const remainder = safe - minutes * 60;
    const wholeSeconds = Math.floor(remainder);
    let frames = Math.round((remainder - wholeSeconds) * 75);
    const carry = frames === 75 ? 1 : 0;
    if (carry) frames = 0;
    const totalSeconds = wholeSeconds + carry;
    const m = minutes + Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return [m, s, frames].map(n => String(n).padStart(2, "0")).join(":");
}

function cueQuoted(value: string): string {
    return `"${String(value || "").replace(/"/g, "")}"`;
}

/** CUE 章节表：只有章节进入 TRACK，书签只是打点不切分音轨 */
export function formatCueSheet(markers: readonly MediaMark[], meta: CueSheetMeta): string {
    const lines: string[] = [];
    if (meta.performer) lines.push(`PERFORMER ${cueQuoted(meta.performer)}`);
    lines.push(`TITLE ${cueQuoted(meta.title)}`);
    lines.push(`FILE ${cueQuoted(meta.fileName)} ${cueFileType(meta.fileName)}`);
    sortMarkers(chapters(markers)).forEach((chapter, index) => {
        lines.push(`  TRACK ${String(index + 1).padStart(2, "0")} AUDIO`);
        lines.push(`    TITLE ${cueQuoted(chapter.label)}`);
        lines.push(`    INDEX 01 ${cueTime(chapter.t)}`);
    });
    return `${lines.join("\n")}\n`;
}

/** Markdown 大纲：每行一个标记，时间码本身是指向媒体时间点的可点击链接，书签带后缀标识 */
export function formatChapterOutline(
    markers: readonly MediaMark[],
    buildLink: (seconds: number, label: string) => string,
): string {
    const sorted = sortMarkers(markers);
    const reference = sorted.reduce((max, m) => Math.max(max, m.t), 0);
    return sorted.map(m => {
        const stamp = formatExportTimecode(m.t, reference);
        const link = buildLink(m.t, stamp);
        const title = (m.kind || MARKER_KIND.bookmark) === MARKER_KIND.chapter
            ? m.label
            : `${m.label}（书签）`;
        const line = `- ${link} ${title}`.trimEnd();
        return m.note ? `${line} - ${m.note}` : line;
    }).join("\n");
}

/** 把媒体标记存储摊平成全局搜索索引条目（按路径、时间排序） */
export function collectMarkerHits(store: MarkStore): MarkerHit[] {
    const hits: MarkerHit[] = [];
    for (const [key, list] of Object.entries(store || {})) {
        const path = normPath(key);
        const base = path.split("/").pop() || path;
        const recordingName = base.replace(/\.[^.]+$/, "");
        for (const mark of sortMarkers(list || [])) {
            const kind = mark.kind || MARKER_KIND.bookmark;
            hits.push({
                path,
                recordingName,
                time: mark.t,
                label: mark.label || "",
                kind,
                note: mark.note || "",
                ...(mark.color ? {color: mark.color} : {}),
                ...(mark.auto ? {auto: true} : {}),
            });
        }
    }
    return hits.sort((a, b) => a.path.localeCompare(b.path) || a.time - b.time);
}

function isSubsequence(needle: string, haystack: string): boolean {
    if (!needle) return true;
    let i = 0;
    for (let j = 0; j < haystack.length && i < needle.length; j++) {
        if (haystack[j] === needle[i]) i++;
    }
    return i === needle.length;
}

/** 跨录音搜索标记：按标签、录音名、备注匹配；空白分隔的每个词都要命中（支持子序列模糊） */
export function searchMarkerHits(hits: readonly MarkerHit[], query: string): MarkerHit[] {
    const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [...hits].sort((a, b) => a.path.localeCompare(b.path) || a.time - b.time);
    const scored: Array<{hit: MarkerHit; score: number}> = [];
    for (const hit of hits) {
        const label = hit.label.toLowerCase();
        const recording = hit.recordingName.toLowerCase();
        const note = hit.note.toLowerCase();
        const all = `${label} ${recording} ${note}`;
        let score = 0;
        let ok = true;
        for (const token of tokens) {
            let s = 0;
            if (label === token) s += 100;
            else if (label.startsWith(token)) s += 55;
            else if (label.includes(token)) s += 35;
            if (recording.includes(token)) s += 20;
            if (note.includes(token)) s += 12;
            if (!s && isSubsequence(token, all)) s += 5;
            if (!s) {
                ok = false;
                break;
            }
            score += s;
        }
        if (ok) scored.push({hit, score});
    }
    return scored
        .sort((a, b) => b.score - a.score || a.hit.path.localeCompare(b.hit.path) || a.hit.time - b.hit.time)
        .map(s => s.hit);
}

// 读取全部(失败时退化为空表,不让存储问题影响播放器)
export async function loadAllMarks(plugin: IPluginForMediaTab): Promise<MarkStore> {
    try {
        const data = await plugin.loadData(STORAGE_KEY);
        if (!data || typeof data !== "object") return {};
        const out: MarkStore = {};
        for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
            if (!Array.isArray(value)) continue;
            const list = value.map(normalizeMark).filter((m): m is MediaMark => !!m);
            if (list.length) out[normPath(key)] = sortMarkers(list);
        }
        return out;
    } catch {
        return {};
    }
}

// 写回(静默失败:标记丢了也比播放不了强)
async function saveAllMarks(plugin: IPluginForMediaTab, store: MarkStore): Promise<void> {
    try {
        await plugin.saveData(STORAGE_KEY, store);
    } catch {
        // 忽略
    }
}

/** 取某个文件的标记(按时间点升序)；主存储没有时尝试从同目录 .markers.json 导入 */
export async function loadMarks(plugin: IPluginForMediaTab, path: string): Promise<MediaMark[]> {
    const store = await loadAllMarks(plugin);
    const existing = (store[normPath(path)] || []).slice().sort((a, b) => a.t - b.t);
    if (existing.length > 0) return existing;
    try {
        const fromSidecar = await readSidecarMarkers(path);
        if (fromSidecar.length > 0) {
            // 经 updateMarks 写回主存储并镜像 sidecar（保留 id），避免每次打开重复导入
            return await updateMarks(plugin, path, () => fromSidecar);
        }
    } catch {
        // sidecar 不可读时按无标记处理
    }
    return existing;
}

// 标记写入串行化：AI 章节在模型返回后才回写，期间用户可能刚加了书签，
// 通过 updateMarks 做原子的读取-修改-写回，避免旧快照覆盖新标记。
let markWriteChain: Promise<void> = Promise.resolve();

/**
 * 原子更新某个文件的标记：读取最新标记列表 → 交给 updater 合并 → 写回。
 * 所有写操作串行执行，异步生成章节与手工打点不会互相覆盖。
 */
export function updateMarks(
    plugin: IPluginForMediaTab,
    path: string,
    updater: (marks: MediaMark[]) => MediaMark[] | Promise<MediaMark[]>,
): Promise<MediaMark[]> {
    const run = markWriteChain.then(async () => {
        const store = await loadAllMarks(plugin);
        const key = normPath(path);
        const existing = (store[key] || []).slice().sort((a, b) => a.t - b.t);
        const nextRaw = await updater(existing);
        const clean = ensureMarkerIds(sortMarkers((nextRaw || [])
            .map(normalizeMark)
            .filter((m): m is MediaMark => !!m)));
        if (clean.length > 0) store[key] = clean;
        else delete store[key];
        await saveAllMarks(plugin, store);
        try {
            await writeSidecarMarkers(key, clean);
        } catch {
            // 主存储已保存；sidecar 写盘失败不影响播放器标记
        }
        return clean;
    });
    markWriteChain = run.then(() => undefined, () => undefined);
    return run;
}

/** 覆盖写某个文件的标记(归一化、排序、保留书签/章节/备注/颜色字段) */
export async function saveMarks(plugin: IPluginForMediaTab, path: string, marks: MediaMark[]): Promise<MediaMark[]> {
    return await updateMarks(plugin, path, () => marks);
}

/** 追加或更新一个标记(同一时间点覆盖标签/类型等字段) */
export async function upsertMark(plugin: IPluginForMediaTab, path: string, mark: MediaMark): Promise<MediaMark[]> {
    const list = await loadMarks(plugin, path);
    const clean = normalizeMark(mark);
    if (!clean) return list;
    const hit = list.find(m => Math.abs(m.t - clean.t) < 0.05);
    if (hit) {
        Object.assign(hit, {
            label: clean.label,
            kind: clean.kind,
            ...(clean.note !== undefined ? {note: clean.note} : {}),
            ...(clean.color !== undefined ? {color: clean.color} : {}),
            ...(clean.auto ? {auto: true} : {}),
        });
    } else {
        list.push(clean);
    }
    return await saveMarks(plugin, path, list);
}

/** 追加一个新标记;同一时间点已有标记时更新其类型/标签(默认生成"书签 N"/"章节 N") */
export async function addMark(plugin: IPluginForMediaTab, path: string, t: number, kind: MarkerKind, label?: string): Promise<{marks: MediaMark[]; mark: MediaMark}> {
    const list = await loadMarks(plugin, path);
    const at = Math.max(0, Number.isFinite(t) ? t : 0);
    const hit = list.find(m => Math.abs(m.t - at) < 0.05);
    if (hit) {
        hit.kind = kind;
        if (label !== undefined) hit.label = label.trim();
        else if (!hit.label) hit.label = defaultMarkerLabel(list.filter(m => m !== hit), kind);
        const saved = await saveMarks(plugin, path, list);
        return {marks: saved, mark: saved.find(m => Math.abs(m.t - at) < 0.05) || hit};
    }
    const mark: MediaMark = {
        t: at,
        label: (label !== undefined ? label : defaultMarkerLabel(list, kind)).trim(),
        kind,
    };
    const saved = await saveMarks(plugin, path, [...list, mark]);
    return {marks: saved, mark: saved.find(m => Math.abs(m.t - at) < 0.05) || mark};
}

/** 按时间定位并局部更新一个标记(可修改 time/label/kind/note/color;note/color 传 undefined 清除) */
export async function updateMark(plugin: IPluginForMediaTab, path: string, t: number, patch: Partial<MediaMark>): Promise<MediaMark[]> {
    const list = await loadMarks(plugin, path);
    const hit = list.find(m => Math.abs(m.t - t) < 0.05);
    if (!hit) return list;
    if (patch.t !== undefined && Number.isFinite(patch.t) && patch.t >= 0) hit.t = patch.t;
    if (patch.label !== undefined) hit.label = String(patch.label).trim();
    if (patch.kind !== undefined && isMarkerKind(patch.kind)) hit.kind = patch.kind;
    if ("note" in patch) {
        if (patch.note && String(patch.note).trim()) hit.note = String(patch.note).trim();
        else delete hit.note;
    }
    if ("color" in patch) {
        if (isMarkerColor(patch.color)) hit.color = patch.color;
        else delete hit.color;
    }
    return await saveMarks(plugin, path, list);
}

/** 删除一个标记(同时间点容差内全部移除,兼容旧行为) */
export async function removeMark(plugin: IPluginForMediaTab, path: string, t: number): Promise<MediaMark[]> {
    const list = await loadMarks(plugin, path);
    return await saveMarks(plugin, path, list.filter(m => Math.abs(m.t - t) >= 0.05));
}

// ---- AI 章节生成结果合并（参考 audio-recorder chapterGeneration.applyGeneratedChapters） ----

/**
 * 将模型生成的章节合并进现有标记：
 * - 先移除旧的 AI 自动章节（auto=true），保留书签与手工章节；
 * - 与保留章节起点相差不到 1 秒的生成章节跳过，避免覆盖手工结构；
 * - 新章节标记 auto=true，按时间排序。
 */
export function applyGeneratedChapters(
    existing: readonly MediaMark[],
    generated: ReadonlyArray<{time: number; title: string}>,
): MediaMark[] {
    const kept = (existing || []).filter(m => !(m.auto === true && (m.kind || MARKER_KIND.bookmark) === MARKER_KIND.chapter));
    const keptChapterTimes = kept
        .filter(m => (m.kind || MARKER_KIND.bookmark) === MARKER_KIND.chapter)
        .map(m => m.t);
    const out: MediaMark[] = kept.map(m => ({...m}));
    for (const item of generated || []) {
        const t = Number(item?.time);
        if (!Number.isFinite(t)) continue;
        const at = Math.max(0, t);
        if (keptChapterTimes.some(kt => Math.abs(kt - at) < 1)) continue;
        out.push({
            t: at,
            label: String(item?.title || "").trim() || `章节 ${out.length + 1}`,
            kind: MARKER_KIND.chapter,
            auto: true,
        });
    }
    return sortMarkers(out);
}