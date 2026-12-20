// 音视频标记（书签 / 章节）与时间戳(持久化到插件存储)
//
// 场景:看视频/听录音时给某个时间点打点、写个标签(比如"3:12 关键结论"),
// 也支持章节边界、备注与颜色;之后能一键跳回去/切换上一章下一章/复制章节目录,
// 还能把「跳到这个时间点」的链接复制成 Markdown 粘进思源文档
// —— 在思源里点这个链接,插件会打开对应媒体文件并从这个时间点开始播放。
//
// 参考 obsidian-my-obsidian audio-recorder 的 markerModel 补齐书签/章节语义。
// 存储:data/storage/petal/<plugin>/media-marks.json
//   { "<文件绝对路径>": [ {t: 12.5, label: "关键结论", kind: "bookmark|chapter", note?: "...", color?: "red|..."} ] }
// 兼容旧版只有 {t,label} 的数据,读取时统一归一化为书签。

import {IPluginForMediaTab} from "../tabs/media-tab";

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
}

export interface MarkerRowInfo {
    mark: MediaMark;
    kind: MarkerKind;
    segmentSeconds: number | null;
    active: boolean;
}

type MarkStore = Record<string, MediaMark[]>;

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
    return {
        t,
        label: typeof r.label === "string" ? r.label.trim() : "",
        kind: isMarkerKind(r.kind) ? r.kind : MARKER_KIND.bookmark,
        ...(note !== undefined ? {note} : {}),
        ...(color !== undefined ? {color} : {}),
    };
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

/** 取某个文件的标记(按时间点升序) */
export async function loadMarks(plugin: IPluginForMediaTab, path: string): Promise<MediaMark[]> {
    const store = await loadAllMarks(plugin);
    return (store[normPath(path)] || []).slice().sort((a, b) => a.t - b.t);
}

/** 覆盖写某个文件的标记(归一化、排序、保留书签/章节/备注/颜色字段) */
export async function saveMarks(plugin: IPluginForMediaTab, path: string, marks: MediaMark[]): Promise<MediaMark[]> {
    const clean = sortMarkers((marks || [])
        .map(normalizeMark)
        .filter((m): m is MediaMark => !!m));
    const store = await loadAllMarks(plugin);
    const key = normPath(path);
    if (clean.length > 0) store[key] = clean;
    else delete store[key];
    await saveAllMarks(plugin, store);
    return clean;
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