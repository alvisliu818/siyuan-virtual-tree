// 录音面板数据模型与笔记录音链接解析
//
// 参考 obsidian-my-obsidian audio-recorder 的 panel/recordingPanelModel.ts 与
// obsidian/noteRecordings.ts，按功能并入现有录音/侧车体系：
// - 面板是只读视图：参与者/转写来源/失败片段全部来自 sidecar.transcript /
//   sidecar.failedParts 或本插件同名转写文档，不修改任何文件；
// - 参与者顺序与参考一致：transcript.participants 原顺序，再追加被用户命名过的
//   speaker（未命名 speaker 不算人）；本插件转写文档只有 speaker 标签时另列 speakers；
// - 时间格式与参考 formatPanelDate 一致：本地短日期时间到分钟，无法解析则原样显示。

import {readTextFile} from "../api/file";
import {isAudioTrackPath} from "./audio-library";
import {basename, dirname} from "./path";
import {extractNoteLinks} from "./property-parse";
import {resolveWikilink} from "./wikilink";

export interface PanelParticipant {
    name: string;
    speaker: string | null;
}

export interface RecordingPanelSummary {
    participants: PanelParticipant[];
    participantProfile: string | null;
    model: string | null;
    language: string | null;
    transcribedAt: string | null;
    failedParts: number;
    /** 本插件同名转写文档里出现的说话人标签（参考侧车没有对应字段时的补充展示）。 */
    speakers: string[];
    /** 摘要是来自 sidecar.transcript 还是本插件转写文档；都没有为 none。 */
    source: "sidecar" | "document" | "none";
}

export interface RecordingPanelTranscriptSection {
    participants?: unknown;
    speakers?: unknown;
    participantProfileId?: unknown;
    participantProfileName?: unknown;
    provenance?: unknown;
    [key: string]: unknown;
}

export interface RecordingPanelFailedPartsSection {
    parts?: unknown;
    [key: string]: unknown;
}

export interface RecordingPanelDocumentLike {
    meta?: {
        engine?: unknown;
        model?: unknown;
        language?: unknown;
        created?: unknown;
        summary?: unknown;
    } | null;
    segments?: ReadonlyArray<{speaker?: unknown}> | null;
}

export interface RecordingPanelSources {
    transcript?: RecordingPanelTranscriptSection | null;
    failedParts?: RecordingPanelFailedPartsSection | null;
    document?: RecordingPanelDocumentLike | null;
    profiles?: ReadonlyArray<{id: string; name: string}>;
}

function textOf(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function participantsOf(transcript: RecordingPanelTranscriptSection | null | undefined): PanelParticipant[] {
    if (!transcript) return [];
    const names: string[] = [];
    if (Array.isArray(transcript.participants)) {
        for (const raw of transcript.participants) {
            const name = textOf(raw);
            if (name && !names.includes(name)) names.push(name);
        }
    }
    const speakerOf = new Map<string, string>();
    if (Array.isArray(transcript.speakers)) {
        for (const raw of transcript.speakers) {
            if (!raw || typeof raw !== "object") continue;
            const entry = raw as Record<string, unknown>;
            const label = textOf(entry.label);
            const name = textOf(entry.name);
            if (name && !speakerOf.has(name)) speakerOf.set(name, label);
        }
    }
    for (const name of speakerOf.keys()) {
        if (!names.includes(name)) names.push(name);
    }
    return names.map(name => ({name, speaker: speakerOf.get(name) ?? null}));
}

function speakersOf(document: RecordingPanelDocumentLike | null | undefined): string[] {
    if (!document || !Array.isArray(document.segments)) return [];
    const out: string[] = [];
    for (const seg of document.segments) {
        if (!seg || typeof seg !== "object") continue;
        const label = textOf((seg as Record<string, unknown>).speaker);
        if (label && !out.includes(label)) out.push(label);
    }
    return out;
}

function profileNameOf(
    transcript: RecordingPanelTranscriptSection | null | undefined,
    profiles: ReadonlyArray<{id: string; name: string}> | undefined,
): string | null {
    if (!transcript) return null;
    const explicit = textOf(transcript.participantProfileName);
    if (explicit) return explicit;
    const profileId = textOf(transcript.participantProfileId);
    if (!profileId || !profiles) return null;
    const hit = profiles.find(profile => profile.id === profileId);
    return hit?.name ?? null;
}

function sidecarHasInfo(transcript: RecordingPanelTranscriptSection | null | undefined, participants: PanelParticipant[]): boolean {
    if (!transcript) return false;
    if (participants.length > 0) return true;
    if (textOf(transcript.participantProfileId) || textOf(transcript.participantProfileName)) return true;
    const prov = transcript.provenance;
    if (prov && typeof prov === "object") {
        const p = prov as Record<string, unknown>;
        if (textOf(p.model) || textOf(p.language) || textOf(p.createdAt)) return true;
    }
    return false;
}

function documentHasInfo(document: RecordingPanelDocumentLike | null | undefined): boolean {
    if (!document) return false;
    const meta = document.meta;
    if (meta && (textOf(meta.engine) || textOf(meta.model) || textOf(meta.language) || textOf(meta.created) || textOf(meta.summary))) return true;
    return Array.isArray(document.segments) && document.segments.length > 0;
}

/** 汇总一条录音在面板中展示的只读摘要（参考 summarizeRecording，并兼容本插件转写文档）。 */
export function summarizeRecordingPanel(sources: RecordingPanelSources): RecordingPanelSummary {
    const {transcript, failedParts, document, profiles} = sources;
    const participants = participantsOf(transcript);
    const speakers = speakersOf(document);
    const sidecar = sidecarHasInfo(transcript, participants);
    const doc = !sidecar && documentHasInfo(document);
    const provenance = transcript?.provenance && typeof transcript.provenance === "object" && !Array.isArray(transcript.provenance)
        ? transcript.provenance as Record<string, unknown>
        : null;
    const meta = document?.meta || null;
    const model = textOf(provenance?.model) || textOf(meta?.model) || null;
    const language = textOf(provenance?.language) || textOf(meta?.language) || null;
    const transcribedAt = textOf(provenance?.createdAt) || textOf(meta?.created) || null;
    const parts = failedParts && Array.isArray(failedParts.parts) ? failedParts.parts.length : 0;
    return {
        participants,
        participantProfile: profileNameOf(transcript, profiles),
        model,
        language,
        transcribedAt,
        failedParts: parts,
        speakers,
        source: sidecar ? "sidecar" : (doc ? "document" : "none"),
    };
}

/** 参考 formatPanelDate：本地短日期时间到分钟；手工编辑的非法时间原样显示。 */
export function formatPanelDate(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    try {
        return date.toLocaleString(undefined, {dateStyle: "short", timeStyle: "short"});
    } catch {
        return iso;
    }
}

/** 从笔记文本中提取音频链接目标（沿用插件 extractNoteLinks 的 wikilink / Markdown 解析）。 */
export function audioLinkTargetsInText(text: string): string[] {
    return extractNoteLinks(text).filter(target => {
        const clean = stripAudioTargetQuery(target);
        return !!clean && isAudioTrackPath(clean);
    });
}

function stripAudioTargetQuery(target: string): string {
    return String(target || "").trim().replace(/[?#].*$/, "").trim();
}

function gatherJsonStrings(value: unknown, out: string[], depth = 0): void {
    if (depth > 24) return;
    if (typeof value === "string") {
        if (value) out.push(value);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) gatherJsonStrings(item, out, depth + 1);
        return;
    }
    if (value && typeof value === "object") {
        for (const item of Object.values(value as Record<string, unknown>)) gatherJsonStrings(item, out, depth + 1);
    }
}

/** 读取笔记纯文本用于提取链接：Markdown 原样；思源 .sy JSON 提取所有字符串值（只读，不改 .sy）。 */
export function recordingNoteTextForLinks(path: string, raw: string): string {
    if (!/\.sy$/i.test(path)) return raw;
    try {
        const parsed = JSON.parse(raw);
        const strings: string[] = [];
        gatherJsonStrings(parsed, strings);
        return strings.join("\n");
    } catch {
        return raw;
    }
}

/** 把单个音频链接解析为实际路径；assets/ 开头的链接回退到思源 /data/assets。 */
export async function resolveAudioLinkTarget(target: string, notePath: string): Promise<string | null> {
    const clean = stripAudioTargetQuery(target);
    if (!clean || !isAudioTrackPath(clean)) return null;
    if (/^(https?:|blob:|data:)/i.test(clean)) return null;
    if (/^assets\//i.test(clean)) return `/data/${clean}`;
    if (/^data\//i.test(clean)) return `/${clean}`;
    try {
        const resolved = await resolveWikilink(clean, notePath ? dirname(notePath) : "");
        if (resolved?.path && isAudioTrackPath(resolved.path)) return resolved.path;
    } catch {
        // 解析失败时尝试按原字符串处理
    }
    if (!/[\\/]/.test(clean)) return `/data/assets/${clean}`;
    return clean;
}

/** 从笔记文本解析其引用的本地音频路径（去重、保持出现顺序）。 */
export async function resolveAudioLinksFromText(text: string, notePath: string): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const target of audioLinkTargetsInText(text)) {
        const resolved = await resolveAudioLinkTarget(target, notePath);
        if (!resolved) continue;
        const key = resolved.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(resolved);
    }
    return out;
}

/** 读取笔记文件并解析其中引用的本地录音（参考 recordingsInNote）。 */
export async function recordingsInNote(notePath: string): Promise<string[]> {
    if (!notePath) return [];
    let raw: string;
    try {
        raw = await readTextFile(notePath);
    } catch {
        return [];
    }
    return await resolveAudioLinksFromText(recordingNoteTextForLinks(notePath, raw), notePath);
}

/** 供面板显示：当前录音的文件名（空路径返回空串）。 */
export function panelRecordingName(path: string): string {
    return path ? basename(path) : "";
}