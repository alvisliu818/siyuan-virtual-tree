// 录音同目录 sidecar（<录音>.markers.json）与续播位置记忆
//
// 参考 obsidian-my-obsidian audio-recorder 的 RecordingSidecarStore /
// PlaybackPositionMemory 按功能并入现有媒体标记源码：
// - sidecar 是 v2 JSON 文档：{version: 2, markers: [{id,time,label,kind,note?,color?}],
//   playback?: {position,updatedAt}, transcript?, failedParts?}；
// - 本插件仍以 media-marks.json 为主存储，同时把某文件的标记镜像到同目录 sidecar；
//   打开文件时若主存储没有标记但 sidecar 有（例如从 Obsidian 录音库同步来），自动导入；
// - 写 sidecar 时保留已有文档的 transcript / failedParts / playback 等段，避免覆盖参考插件的数据；
//   解析失败的 sidecar 不覆盖；文档无任何内容时删除 sidecar；
// - 播放位置记忆：>=15 秒且未进入结尾 15 秒才写入 sidecar.playback，播完或回到开头清除。
// - 远程挂载/直链没有本地同目录文件，跳过 sidecar。

import {readTextFile, removeFile, writeFile} from "../api/file";
import {isRemotePath} from "./path";
import type {MediaMark, MarkerColor, MarkerKind} from "./media-marks";
import type {TranscriptNoteOutputTemplates} from "./audio-transcribe-note";

export const SIDECAR_SUFFIX = ".markers.json";
export const SIDECAR_VERSION = 2;
export const PLAYBACK_MEMORY_MIN_SECONDS = 15;
export const PLAYBACK_MEMORY_TAIL_SECONDS = 15;

const MARKER_COLORS: readonly MarkerColor[] = ["red", "orange", "yellow", "green", "blue", "purple"];

export interface SidecarPlayback {
    position: number;
    updatedAt?: string;
}

/** 录音面板读取 sidecar 时需要的结构化结果（不修改文档）。 */
export interface SidecarSections {
    path: string | null;
    exists: boolean;
    corrupt: boolean;
    doc: Record<string, unknown> | null;
    transcript: Record<string, unknown> | null;
    failedParts: Record<string, unknown> | null;
}

interface SidecarState {
    exists: boolean;
    doc: Record<string, unknown>;
    parseError: boolean;
}

function normalizeLocalPath(path: string): string {
    return String(path || "").trim().replace(/\\/g, "/");
}

/** 录音路径对应的同目录 sidecar 路径；远程/虚拟挂载/直链返回 null。 */
export function sidecarPathFor(path: string): string | null {
    const p = normalizeLocalPath(path);
    if (!p) return null;
    // http(s) 等带协议的地址没有本地同目录文件
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p) && !/^[A-Za-z]:\//.test(p)) return null;
    if (/^(blob|data):/i.test(p)) return null;
    try {
        if (isRemotePath(p)) return null;
    } catch {
        // 路径工具异常时按普通本地路径处理
    }
    if (p.endsWith(SIDECAR_SUFFIX)) return p;
    return p + SIDECAR_SUFFIX;
}

function isMarkerColor(value: unknown): value is MarkerColor {
    return typeof value === "string" && (MARKER_COLORS as readonly string[]).includes(value);
}

function generateMarkerId(t: number, index: number): string {
    const stamp = Math.max(0, Math.round((Number.isFinite(t) ? t : 0) * 1000)).toString(36);
    return `mk-${stamp}-${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 解析 sidecar 里的 markers（兼容 v1/v2 与裸数组；字段 time→t，缺失 id 时补齐）。 */
export function parseSidecarMarkers(raw: unknown): MediaMark[] {
    let list: unknown = raw;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        list = (raw as Record<string, unknown>).markers;
    }
    if (!Array.isArray(list)) return [];
    const out: MediaMark[] = [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== "object") continue;
        const r = entry as Record<string, unknown>;
        const t = Number(r.time ?? r.t);
        if (!Number.isFinite(t) || t < 0) continue;
        const kind: MarkerKind = r.kind === "chapter" ? "chapter" : "bookmark";
        const note = typeof r.note === "string" && r.note.trim() ? r.note.trim() : undefined;
        const color = isMarkerColor(r.color) ? r.color : undefined;
        const id = typeof r.id === "string" && r.id.trim()
            ? r.id.trim()
            : generateMarkerId(t, i);
        out.push({
            id,
            t,
            label: typeof r.label === "string" ? r.label.trim() : "",
            kind,
            ...(note !== undefined ? {note} : {}),
            ...(color !== undefined ? {color} : {}),
            ...(r.auto === true ? {auto: true} : {}),
        });
    }
    return out.sort((a, b) => a.t - b.t);
}

/** 序列化为参考 audio-recorder v2 sidecar 标记形状（id/time/label/kind/note?/color?）。 */
export function serializeSidecarMarkers(markers: readonly MediaMark[]): Array<Record<string, unknown>> {
    return markers.map((m, index) => ({
        id: m.id && String(m.id).trim() ? String(m.id).trim() : generateMarkerId(m.t, index),
        time: m.t,
        label: m.label || "",
        kind: m.kind === "chapter" ? "chapter" : "bookmark",
        ...(m.note ? {note: m.note} : {}),
        ...(m.color ? {color: m.color} : {}),
    }));
}

async function readSidecarByPath(sp: string): Promise<SidecarState> {
    let text: string;
    try {
        text = await readTextFile(sp);
    } catch {
        return {exists: false, doc: {}, parseError: false};
    }
    if (!text || !text.trim()) return {exists: true, doc: {}, parseError: false};
    try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return {exists: true, doc: {markers: parsed}, parseError: false};
        if (!parsed || typeof parsed !== "object") return {exists: true, doc: {}, parseError: true};
        return {exists: true, doc: parsed as Record<string, unknown>, parseError: false};
    } catch {
        return {exists: true, doc: {}, parseError: true};
    }
}

function hasTranscriptContent(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const t = value as Record<string, unknown>;
    for (const key of ["speakers", "participants", "noteOutputs", "fileOutputs", "history"]) {
        if (Array.isArray(t[key]) && (t[key] as unknown[]).length > 0) return true;
    }
    return !!(t.participantProfileId || t.provenance);
}

function hasSidecarContent(doc: Record<string, unknown>, markers: unknown): boolean {
    if (Array.isArray(markers) && markers.length > 0) return true;
    if (doc.playback && typeof doc.playback === "object") return true;
    if (doc.failedParts && typeof doc.failedParts === "object") return true;
    if (hasTranscriptContent(doc.transcript)) return true;
    // 未知扩展段也保留，不轻易删除用户/其他版本写入的数据
    for (const key of Object.keys(doc)) {
        if (key === "version" || key === "markers") continue;
        const value = doc[key];
        if (value !== undefined && value !== null && value !== "") return true;
    }
    return false;
}

function buildSidecarPayload(doc: Record<string, unknown>, markers: unknown): Record<string, unknown> {
    const payload: Record<string, unknown> = {version: SIDECAR_VERSION, markers};
    for (const [key, value] of Object.entries(doc)) {
        if (key === "version" || key === "markers") continue;
        if (value === undefined) continue;
        payload[key] = value;
    }
    return payload;
}

async function writeSidecarPayload(sp: string, state: SidecarState, doc: Record<string, unknown>, markers: unknown): Promise<void> {
    if (state.parseError) return;
    if (!hasSidecarContent(doc, markers)) {
        if (state.exists) {
            try {
                await removeFile(sp);
            } catch {
                // 文件可能已被外部删除
            }
        }
        return;
    }
    const payload = buildSidecarPayload(doc, markers);
    await writeFile(sp, JSON.stringify(payload, null, 2) + "\n");
}

// 串行化所有 sidecar 写入，避免标记保存与播放位置保存互相覆盖
let sidecarWriteChain: Promise<void> = Promise.resolve();

function enqueueSidecar<T>(task: () => Promise<T>): Promise<T> {
    const run = sidecarWriteChain.then(task, task);
    sidecarWriteChain = run.then(() => undefined, () => undefined);
    return run;
}

/** 读取 sidecar 原始文本；不存在返回 null。 */
export async function readSidecarRaw(path: string): Promise<string | null> {
    const sp = sidecarPathFor(path);
    if (!sp) return null;
    try {
        return await readTextFile(sp);
    } catch {
        return null;
    }
}

/** 写入或清除 sidecar 的 failedParts 段（保留标记、transcript、playback 等其他段）；空列表移除该段。 */
export function writeSidecarFailedParts(path: string, parts: readonly Record<string, unknown>[] | null): Promise<void> {
    const sp = sidecarPathFor(path);
    if (!sp) return Promise.resolve();
    return enqueueSidecar(async () => {
        const state = await readSidecarByPath(sp);
        if (state.parseError) return;
        const doc = {...state.doc};
        if (!parts || parts.length === 0) delete doc.failedParts;
        else {
            doc.failedParts = {
                parts: parts.map(part => ({...part})),
                recordedAt: new Date().toISOString(),
            };
        }
        const payloadMarkers = Array.isArray(state.doc.markers) ? state.doc.markers : [];
        await writeSidecarPayload(sp, state, doc, payloadMarkers);
    });
}

export interface SidecarTranscriptOutput {
    path: string;
    format: string;
    writtenAt: string;
    /** 译文输出标记翻译目标语言；原转写不写该字段。 */
    language?: string;
}

export interface SidecarTranscriptNoteOutput {
    /** 插入转写/链接的笔记路径 */
    path: string;
    /** 插入时使用的标题（空字符串表示未插入标题） */
    heading: string;
    writtenAt: string;
    /** 本次渲染使用的模板，便于之后在笔记中定位/重放 */
    templates: TranscriptNoteOutputTemplates;
}

export interface SidecarTranscriptProvenance {
    language?: string;
    model?: string;
    createdAt?: string;
}

/** 说话人名单条目（参考 recordingSidecarModel.SpeakerEntry）。 */
export interface SidecarSpeakerEntry {
    /** 引擎原始标签（如“说话人 1”/“Speaker 1”） */
    label: string;
    /** 用户指定的显示名；未改名时省略 */
    name?: string;
    /** 该说话人首次连续发言开始秒数 */
    firstStart?: number;
    /** 该说话人首次连续发言结束秒数 */
    firstEnd?: number;
}

/** 一次已应用的说话人重命名记录（用于撤销）。 */
export interface SidecarRenameHistoryEntry {
    at: string;
    names: Record<string, string>;
}

export interface SidecarTranscriptSection {
    speakers: SidecarSpeakerEntry[];
    participants: string[];
    participantProfileId?: string;
    noteOutputs: SidecarTranscriptNoteOutput[];
    fileOutputs: SidecarTranscriptOutput[];
    history: SidecarRenameHistoryEntry[];
    provenance?: SidecarTranscriptProvenance;
}

export const SIDECAR_HISTORY_LIMIT = 10;

export function normalizeSidecarSpeakerEntry(raw: unknown): SidecarSpeakerEntry | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const label = typeof r.label === "string" ? r.label.trim() : "";
    if (!label) return null;
    const out: SidecarSpeakerEntry = {label};
    if (typeof r.name === "string" && r.name.trim()) out.name = r.name.trim();
    const fs = Number(r.firstStart);
    const fe = Number(r.firstEnd);
    if (r.firstStart !== undefined && r.firstStart !== null && Number.isFinite(fs)) out.firstStart = Math.max(0, fs);
    if (r.firstEnd !== undefined && r.firstEnd !== null && Number.isFinite(fe)) out.firstEnd = Math.max(0, fe);
    return out;
}

function cloneSpeakerEntry(entry: SidecarSpeakerEntry): SidecarSpeakerEntry {
    return {
        label: entry.label,
        ...(entry.name ? {name: entry.name} : {}),
        ...(entry.firstStart !== undefined ? {firstStart: entry.firstStart} : {}),
        ...(entry.firstEnd !== undefined ? {firstEnd: entry.firstEnd} : {}),
    };
}

/** 从转写分段推导说话人名单（首次出现的标签顺序，记录首次连续发言起止秒）。 */
export function buildSidecarSpeakerRoster(
    segments: readonly {start?: number; end?: number; speaker?: string}[],
): SidecarSpeakerEntry[] {
    const out: SidecarSpeakerEntry[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(segments) ? segments : [];
    for (let i = 0; i < list.length; i++) {
        const seg = list[i];
        const label = String(seg?.speaker ?? "").trim();
        if (!label || seen.has(label)) continue;
        seen.add(label);
        const start = Number(seg.start);
        let end = Number(seg.end);
        for (let j = i + 1; j < list.length; j++) {
            const nextLabel = String(list[j]?.speaker ?? "").trim();
            if (nextLabel !== label) break;
            const nextEnd = Number(list[j]?.end);
            if (Number.isFinite(nextEnd)) end = nextEnd;
        }
        out.push({
            label,
            ...(Number.isFinite(start) ? {firstStart: Math.max(0, start)} : {}),
            ...(Number.isFinite(end) ? {firstEnd: Math.max(0, end)} : {}),
        });
    }
    return out;
}

/** 解析 sidecar 的 transcript 段为结构化说话人名单/输出记录/历史（缺失字段给空值）。 */
export function parseSidecarTranscriptSection(raw: unknown): SidecarTranscriptSection {
    const t = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const speakers = Array.isArray(t.speakers)
        ? (t.speakers as unknown[]).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e)
        : [];
    const participants = Array.isArray(t.participants)
        ? Array.from(new Set((t.participants as unknown[]).map(x => typeof x === "string" ? x.trim() : "").filter(Boolean)))
        : [];
    const history: SidecarRenameHistoryEntry[] = [];
    if (Array.isArray(t.history)) {
        for (const rawEntry of t.history as unknown[]) {
            if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
            const r = rawEntry as Record<string, unknown>;
            const namesRaw = r.names && typeof r.names === "object" && !Array.isArray(r.names) ? r.names as Record<string, unknown> : {};
            const names: Record<string, string> = {};
            for (const [k, v] of Object.entries(namesRaw)) {
                if (typeof v === "string" && v.trim()) names[k] = v.trim();
            }
            history.push({at: typeof r.at === "string" ? r.at : "", names});
        }
    }
    const noteOutputs: SidecarTranscriptNoteOutput[] = [];
    if (Array.isArray(t.noteOutputs)) {
        for (const rawNote of t.noteOutputs as unknown[]) {
            if (!rawNote || typeof rawNote !== "object" || Array.isArray(rawNote)) continue;
            const r = rawNote as Record<string, unknown>;
            const path = typeof r.path === "string" ? r.path.trim() : "";
            if (!path) continue;
            const tm = r.templates && typeof r.templates === "object" && !Array.isArray(r.templates)
                ? r.templates as Record<string, unknown>
                : {};
            noteOutputs.push({
                path,
                heading: typeof r.heading === "string" ? r.heading : "",
                writtenAt: typeof r.writtenAt === "string" ? r.writtenAt : "",
                templates: {
                    lineFormat: String(tm.lineFormat || "{timestamp} {speaker} {text}"),
                    speakerFormat: String(tm.speakerFormat || "**{speaker}**"),
                    timestampFormat: String(tm.timestampFormat || "{time}"),
                    includeTimestamps: tm.includeTimestamps !== false,
                    timestampLinks: tm.timestampLinks !== false,
                    includeSpeakers: tm.includeSpeakers !== false,
                    mergeConsecutiveSpeaker: tm.mergeConsecutiveSpeaker !== false,
                },
            });
        }
    }
    const fileOutputs: SidecarTranscriptOutput[] = [];
    if (Array.isArray(t.fileOutputs)) {
        for (const rawFile of t.fileOutputs as unknown[]) {
            if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) continue;
            const r = rawFile as Record<string, unknown>;
            const path = typeof r.path === "string" ? r.path.trim() : "";
            const format = typeof r.format === "string" ? r.format.trim() : "";
            if (!path || !format) continue;
            fileOutputs.push({
                path,
                format,
                writtenAt: typeof r.writtenAt === "string" ? r.writtenAt : "",
                ...(typeof r.language === "string" && r.language.trim() ? {language: r.language.trim()} : {}),
            });
        }
    }
    const provenance = t.provenance && typeof t.provenance === "object" && !Array.isArray(t.provenance)
        ? t.provenance as SidecarTranscriptProvenance
        : undefined;
    return {
        speakers,
        participants,
        ...(typeof t.participantProfileId === "string" && t.participantProfileId.trim() ? {participantProfileId: t.participantProfileId.trim()} : {}),
        noteOutputs,
        fileOutputs,
        history,
        ...(provenance ? {provenance} : {}),
    };
}

/** 读取 sidecar 的 transcript 段（结构化）；损坏 JSON 返回 corrupt=true，不修改文件。 */
export async function readSidecarTranscriptSection(path: string): Promise<{path: string | null; exists: boolean; corrupt: boolean; section: SidecarTranscriptSection}> {
    const sp = sidecarPathFor(path);
    if (!sp) {
        return {path: null, exists: false, corrupt: false, section: parseSidecarTranscriptSection(null)};
    }
    const state = await readSidecarByPath(sp);
    if (!state.exists) {
        return {path: sp, exists: false, corrupt: false, section: parseSidecarTranscriptSection(null)};
    }
    if (state.parseError) {
        return {path: sp, exists: true, corrupt: true, section: parseSidecarTranscriptSection(null)};
    }
    const transcript = state.doc.transcript;
    return {path: sp, exists: true, corrupt: false, section: parseSidecarTranscriptSection(transcript)};
}

async function mutateSidecarTranscript(
    path: string,
    mutate: (transcript: Record<string, unknown>) => boolean,
): Promise<boolean> {
    const sp = sidecarPathFor(path);
    if (!sp) return false;
    return enqueueSidecar(async () => {
        const state = await readSidecarByPath(sp);
        if (state.parseError) return false;
        const doc = {...state.doc};
        const transcript = doc.transcript && typeof doc.transcript === "object" && !Array.isArray(doc.transcript)
            ? {...(doc.transcript as Record<string, unknown>)}
            : {};
        if (!mutate(transcript)) return false;
        doc.transcript = transcript;
        const payloadMarkers = Array.isArray(state.doc.markers) ? state.doc.markers : [];
        await writeSidecarPayload(sp, state, doc, payloadMarkers);
        return true;
    });
}

/** 写入/覆盖 sidecar 说话人名单（转写完成后记录，保留输出记录与历史）。 */
export function recordSidecarSpeakers(path: string, entries: readonly SidecarSpeakerEntry[]): Promise<boolean> {
    const list = (entries || []).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e).map(cloneSpeakerEntry);
    if (!list.length) return Promise.resolve(false);
    return mutateSidecarTranscript(path, transcript => {
        transcript.speakers = list.map(cloneSpeakerEntry);
        return true;
    });
}

/** 只追加尚未登记的说话人标签（不覆盖既有名称与历史），返回是否写入。 */
export function addSidecarSpeakers(path: string, entries: readonly SidecarSpeakerEntry[]): Promise<boolean> {
    const list = (entries || []).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e).map(cloneSpeakerEntry);
    if (!list.length) return Promise.resolve(false);
    return mutateSidecarTranscript(path, transcript => {
        const existing = Array.isArray(transcript.speakers)
            ? (transcript.speakers as unknown[]).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e)
            : [];
        const known = new Set(existing.map(e => e.label));
        const added = list.filter(e => !known.has(e.label));
        if (!added.length) return false;
        transcript.speakers = [...existing, ...added].map(cloneSpeakerEntry);
        return true;
    });
}

function mergeSidecarParticipants(transcript: Record<string, unknown>, participants: readonly string[]): string[] {
    const merged: string[] = Array.isArray(transcript.participants)
        ? Array.from(new Set((transcript.participants as unknown[]).map(x => typeof x === "string" ? x.trim() : "").filter(Boolean)))
        : [];
    for (const raw of participants || []) {
        const name = typeof raw === "string" ? raw.trim() : "";
        if (name && !merged.includes(name)) merged.push(name);
    }
    if (merged.length) transcript.participants = merged;
    return merged;
}

function applySidecarParticipantProfileId(transcript: Record<string, unknown>, profileId: string | undefined): void {
    const clean = typeof profileId === "string" ? profileId.trim() : "";
    if (clean) transcript.participantProfileId = clean;
    else delete transcript.participantProfileId;
}

/**
 * 参考 replaceSpeakers + applyParticipants：新名单作为头部（同标签替换、保留字段），
 * 未出现在本次名单中的旧标签保留在后面，供未来转写再次使用；参与者姓名只增不减，
 * 并记录/清除本次参与者名单 id。
 */
export function refreshSidecarSpeakers(
    path: string,
    entries: readonly SidecarSpeakerEntry[],
    participants: readonly string[] = [],
    profileId = "",
): Promise<boolean> {
    const list = (entries || []).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e).map(cloneSpeakerEntry);
    if (!list.length) return Promise.resolve(false);
    return mutateSidecarTranscript(path, transcript => {
        const existing = Array.isArray(transcript.speakers)
            ? (transcript.speakers as unknown[]).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e)
            : [];
        const mentioned = new Set(list.map(e => e.label));
        const kept = existing.filter(e => !mentioned.has(e.label)).map(cloneSpeakerEntry);
        transcript.speakers = [...list.map(cloneSpeakerEntry), ...kept];
        mergeSidecarParticipants(transcript, participants);
        applySidecarParticipantProfileId(transcript, profileId);
        return true;
    });
}

/**
 * 原子提交一次说话人重命名：更新名单、追加历史（上限 10 条）并合并参与者名称；
 * profileId 非空记录本次名单来源，空串清除来源（参考 applyParticipants）。
 */
export function commitSidecarSpeakerRename(
    path: string,
    entries: readonly SidecarSpeakerEntry[],
    names: Record<string, string>,
    participants: readonly string[] = [],
    profileId = "",
): Promise<boolean> {
    const list = (entries || []).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e).map(cloneSpeakerEntry);
    return mutateSidecarTranscript(path, transcript => {
        const existingSpeakers = Array.isArray(transcript.speakers)
            ? transcript.speakers.map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e).map(cloneSpeakerEntry)
            : [];
        const incomingLabels = new Set(list.map(entry => entry.label));
        transcript.speakers = [...list.map(cloneSpeakerEntry), ...existingSpeakers.filter(entry => !incomingLabels.has(entry.label))];
        const existingHistory = Array.isArray(transcript.history)
            ? (transcript.history as unknown[]).filter(item => item && typeof item === "object" && !Array.isArray(item))
            : [];
        const cleanNames: Record<string, string> = {};
        for (const [k, v] of Object.entries(names || {})) {
            if (typeof v === "string" && v.trim()) cleanNames[k] = v.trim();
        }
        transcript.history = [...existingHistory, {at: new Date().toISOString(), names: cleanNames}].slice(-SIDECAR_HISTORY_LIMIT);
        mergeSidecarParticipants(transcript, participants);
        applySidecarParticipantProfileId(transcript, profileId);
        return true;
    });
}

/** 撤销时只回写说话人名单（不改历史，历史由 popSidecarRenameHistory 消费）。 */
export function setSidecarSpeakers(path: string, entries: readonly SidecarSpeakerEntry[]): Promise<boolean> {
    const list = (entries || []).map(normalizeSidecarSpeakerEntry).filter((e): e is SidecarSpeakerEntry => !!e).map(cloneSpeakerEntry);
    return mutateSidecarTranscript(path, transcript => {
        transcript.speakers = list.map(cloneSpeakerEntry);
        return true;
    });
}

/** 移除最新一条重命名历史（空历史不写盘）。 */
export function popSidecarRenameHistory(path: string): Promise<boolean> {
    return mutateSidecarTranscript(path, transcript => {
        const history = Array.isArray(transcript.history) ? [...(transcript.history as unknown[])] : [];
        if (!history.length) return false;
        transcript.history = history.slice(0, -1);
        return true;
    });
}

/**
 * 记录一次转写实际写出的文件与来源信息（参考 audio-recorder RecordingSidecarStore.recordFileOutput /
 * recordProvenance）：按路径 upsert `transcript.fileOutputs`，更新 `transcript.provenance`，
 * 保留 transcript 中的 speakers/participants/history 以及 markers/playback/failedParts 等段。
 */
export function recordTranscriptOutputs(
    path: string,
    outputs: readonly SidecarTranscriptOutput[],
    provenance?: SidecarTranscriptProvenance,
    noteOutputs: readonly SidecarTranscriptNoteOutput[] = [],
): Promise<void> {
    const sp = sidecarPathFor(path);
    if (!sp) return Promise.resolve();
    const cleanOutputs = outputs
        .filter(o => o && typeof o.path === "string" && o.path.trim() && typeof o.format === "string" && o.format.trim())
        .map(o => ({
            path: o.path.trim(),
            format: o.format.trim(),
            writtenAt: o.writtenAt || new Date().toISOString(),
            ...(o.language ? {language: o.language.trim()} : {}),
        }));
    const cleanNotes = noteOutputs
        .filter(n => n && typeof n.path === "string" && n.path.trim())
        .map(n => ({
            path: n.path.trim(),
            heading: typeof n.heading === "string" ? n.heading.trim() : "",
            writtenAt: n.writtenAt || new Date().toISOString(),
            templates: {
                lineFormat: String(n.templates?.lineFormat || ""),
                speakerFormat: String(n.templates?.speakerFormat || ""),
                timestampFormat: String(n.templates?.timestampFormat || ""),
                includeTimestamps: n.templates?.includeTimestamps !== false,
                timestampLinks: n.templates?.timestampLinks !== false,
                includeSpeakers: n.templates?.includeSpeakers !== false,
                mergeConsecutiveSpeaker: n.templates?.mergeConsecutiveSpeaker !== false,
            },
        }));
    const cleanProvenance: SidecarTranscriptProvenance = {};
    if (provenance?.language && String(provenance.language).trim()) cleanProvenance.language = String(provenance.language).trim();
    if (provenance?.model && String(provenance.model).trim()) cleanProvenance.model = String(provenance.model).trim();
    if (provenance?.createdAt && String(provenance.createdAt).trim()) cleanProvenance.createdAt = String(provenance.createdAt).trim();
    if (!cleanOutputs.length && !cleanNotes.length && !Object.keys(cleanProvenance).length) return Promise.resolve();
    return enqueueSidecar(async () => {
        const state = await readSidecarByPath(sp);
        if (state.parseError) return;
        const doc = {...state.doc};
        const transcript = doc.transcript && typeof doc.transcript === "object" && !Array.isArray(doc.transcript)
            ? {...(doc.transcript as Record<string, unknown>)}
            : {};
        const existing = Array.isArray(transcript.fileOutputs)
            ? (transcript.fileOutputs as unknown[]).filter((item): item is Record<string, unknown> =>
                !!item && typeof item === "object" && !Array.isArray(item))
                .map(item => ({...item}))
            : [];
        for (const output of cleanOutputs) {
            const idx = existing.findIndex(item => String(item.path || "") === output.path);
            if (idx >= 0) existing[idx] = {...output};
            else existing.push({...output});
        }
        if (existing.length) transcript.fileOutputs = existing;
        const existingNotes = Array.isArray(transcript.noteOutputs)
            ? (transcript.noteOutputs as unknown[]).filter((item): item is Record<string, unknown> =>
                !!item && typeof item === "object" && !Array.isArray(item))
                .map(item => ({...item}))
            : [];
        for (const note of cleanNotes) {
            const idx = existingNotes.findIndex(item => String(item.path || "") === note.path);
            if (idx >= 0) existingNotes[idx] = {...note};
            else existingNotes.push({...note});
        }
        if (existingNotes.length) transcript.noteOutputs = existingNotes;
        if (Object.keys(cleanProvenance).length) transcript.provenance = {...cleanProvenance};
        doc.transcript = transcript;
        const payloadMarkers = Array.isArray(state.doc.markers) ? state.doc.markers : [];
        await writeSidecarPayload(sp, state, doc, payloadMarkers);
    });
}

/** 读取 sidecar 的 transcript / failedParts 段供录音面板只读摘要使用；损坏 JSON 标为 corrupt。 */
export async function readSidecarSections(path: string): Promise<SidecarSections> {
    const sp = sidecarPathFor(path);
    if (!sp) {
        return {path: null, exists: false, corrupt: false, doc: null, transcript: null, failedParts: null};
    }
    const state = await readSidecarByPath(sp);
    if (!state.exists) {
        return {path: sp, exists: false, corrupt: false, doc: null, transcript: null, failedParts: null};
    }
    if (state.parseError) {
        return {path: sp, exists: true, corrupt: true, doc: null, transcript: null, failedParts: null};
    }
    const transcript = state.doc.transcript && typeof state.doc.transcript === "object" && !Array.isArray(state.doc.transcript)
        ? state.doc.transcript as Record<string, unknown>
        : null;
    const failedParts = state.doc.failedParts && typeof state.doc.failedParts === "object" && !Array.isArray(state.doc.failedParts)
        ? state.doc.failedParts as Record<string, unknown>
        : null;
    return {path: sp, exists: true, corrupt: false, doc: state.doc, transcript, failedParts};
}

/** 读取 sidecar 标记（不存在/解析失败返回空数组）。 */
export async function readSidecarMarkers(path: string): Promise<MediaMark[]> {
    const sp = sidecarPathFor(path);
    if (!sp) return [];
    const state = await readSidecarByPath(sp);
    if (!state.exists || state.parseError) return [];
    return parseSidecarMarkers(state.doc.markers);
}

/** 把某录音的标记镜像到同目录 sidecar；空标记时保留其他段或删除空文件。 */
export function writeSidecarMarkers(path: string, markers: readonly MediaMark[]): Promise<void> {
    const sp = sidecarPathFor(path);
    if (!sp) return Promise.resolve();
    return enqueueSidecar(async () => {
        const state = await readSidecarByPath(sp);
        if (state.parseError) return;
        const doc = {...state.doc};
        const payloadMarkers = markers.length > 0 ? serializeSidecarMarkers(markers) : [];
        await writeSidecarPayload(sp, state, doc, payloadMarkers);
    });
}

/** 读取 sidecar 里记住的播放位置。 */
export async function readSidecarPlayback(path: string): Promise<SidecarPlayback | null> {
    const sp = sidecarPathFor(path);
    if (!sp) return null;
    const state = await readSidecarByPath(sp);
    if (!state.exists || state.parseError) return null;
    const raw = state.doc.playback;
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const position = Number(r.position);
    if (!Number.isFinite(position) || position < 0) return null;
    return {
        position,
        ...(typeof r.updatedAt === "string" ? {updatedAt: r.updatedAt} : {}),
    };
}

/** 写入或清除 sidecar 的 playback 段（保留标记、transcript 等其他段）。 */
export function writeSidecarPlayback(path: string, position: number | null): Promise<void> {
    const sp = sidecarPathFor(path);
    if (!sp) return Promise.resolve();
    return enqueueSidecar(async () => {
        const state = await readSidecarByPath(sp);
        if (state.parseError) return;
        const doc = {...state.doc};
        if (position === null) delete doc.playback;
        else {
            doc.playback = {
                position: Math.floor(Math.max(0, position)),
                updatedAt: new Date().toISOString(),
            };
        }
        const payloadMarkers = Array.isArray(state.doc.markers) ? state.doc.markers : [];
        await writeSidecarPayload(sp, state, doc, payloadMarkers);
    });
}

/** 纯函数：计算应写入 sidecar 的整秒位置；开头 15 秒内或结尾 15 秒内返回 null（应清除）。 */
export function playbackPositionToRemember(position: number, duration: number | null): number | null {
    const seconds = Math.floor(Math.max(0, Number.isFinite(position) ? position : 0));
    if (seconds < PLAYBACK_MEMORY_MIN_SECONDS) return null;
    if (duration !== null && Number.isFinite(duration) && duration > 0 && seconds >= duration - PLAYBACK_MEMORY_TAIL_SECONDS) {
        return null;
    }
    return seconds;
}

// 每个 sidecar 最近一次落盘的整秒位置（0 表示没有记住的位置），避免重复暂停/拖动时反复写盘
const lastWrittenPlayback = new Map<string, number>();

/** 读取 sidecar 播放位置并作为本会话去重基线。 */
export async function loadPlaybackPosition(path: string): Promise<number | null> {
    const sp = sidecarPathFor(path);
    if (!sp) return null;
    const state = await readSidecarByPath(sp);
    if (!state.exists || state.parseError) {
        lastWrittenPlayback.set(sp, 0);
        return null;
    }
    const stored = state.doc.playback;
    if (!stored || typeof stored !== "object") {
        lastWrittenPlayback.set(sp, 0);
        return null;
    }
    const position = Number((stored as Record<string, unknown>).position);
    if (!Number.isFinite(position) || position < 0) {
        lastWrittenPlayback.set(sp, 0);
        return null;
    }
    const whole = Math.floor(position);
    lastWrittenPlayback.set(sp, whole);
    return whole;
}

/** 记录当前播放位置（按参考策略过滤开头/结尾），写入失败静默忽略。 */
export async function rememberPlaybackPosition(path: string, position: number, duration: number | null): Promise<void> {
    const sp = sidecarPathFor(path);
    if (!sp) return;
    const next = playbackPositionToRemember(position, duration);
    const prev = lastWrittenPlayback.get(sp);
    if (next === null) {
        if (prev === 0) return;
        lastWrittenPlayback.set(sp, 0);
        try {
            await writeSidecarPlayback(path, null);
        } catch {
            // 续播只是便利功能，不因写盘失败打断播放
        }
        return;
    }
    if (prev === next) return;
    lastWrittenPlayback.set(sp, next);
    try {
        await writeSidecarPlayback(path, next);
    } catch {
        // 同上
    }
}

/** 清除记住的播放位置（播完或用户要求从头播放）。 */
export async function forgetPlaybackPosition(path: string): Promise<void> {
    const sp = sidecarPathFor(path);
    if (!sp) return;
    if (lastWrittenPlayback.get(sp) === 0) return;
    lastWrittenPlayback.set(sp, 0);
    try {
        await writeSidecarPlayback(path, null);
    } catch {
        // 忽略
    }
}

/** 测试辅助：重置播放位置去重缓存（不影响磁盘 sidecar）。 */
export function resetPlaybackMemoryForTest(): void {
    lastWrittenPlayback.clear();
}