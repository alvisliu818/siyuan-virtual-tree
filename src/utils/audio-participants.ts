// 音频转写参与者名单（参考 audio-recorder 的 settings/profiles + profileResolution +
// speakers/participantRoster + settings/profiles.ts 的独立 profile 存取，按功能并入现有媒体工具）。
// 名单保存在插件数据 audio-participants.json，不新增独立模块目录。
// 每行一个参与者姓名，兼容 Markdown 列表、标题、引用、链接与强调标记。
// 0.6.319：补齐名单重命名/删除重选/排序与 note-backed 来源（sourcePath 读取笔记正文并忽略 frontmatter）。
import {readTextFile, writeFile} from "../api/file";

export interface ParticipantProfile {
    id: string;
    name: string;
    body: string;
    /** 可选：正文来源笔记路径（.md）；存在时正文从该笔记读取并忽略 frontmatter */
    sourcePath?: string;
}

export interface AudioParticipantSettings {
    version: 1;
    profiles: ParticipantProfile[];
    /** 转写时默认带入的参与者名单 id；空串表示不带入 */
    selectedProfileId: string;
}

export const AUDIO_PARTICIPANT_SETTINGS_KEY = "audio-participants.json";

const HEADING_LINE = /^\s{0,3}#{1,6}(?:\s|$)/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_ROW = /^\s*\|/;
const COMMENT = /%%[\s\S]*?%%/g;
const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]?)+/;
const CALLOUT_TYPE = /^\[![^\]]*\]/;
const LIST_MARKER = /^(\s*)(?:([-*+])|(\d+)([.)]))(?:\s+|$)(\[.\](?:\s+|$))?/;
const WIKILINK = /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const EMBED = /!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g;
const CODE_SPAN = /(`[^`]+`)/;
const STRUCK = /~~.*?~~/g;

function shownText(entry: string): string {
    return entry
        .split(CODE_SPAN)
        .map((part, index) => index % 2 === 1
            ? part.slice(1, -1)
            : part
                .replace(EMBED, "")
                .replace(MARKDOWN_LINK, "$1")
                .replace(WIKILINK, (_m, target: string, alias?: string) => {
                    if (alias !== undefined && alias.trim()) return alias;
                    const clean = String(target || "").split("#")[0].trim();
                    return clean.split("/").pop() || clean;
                })
                .replace(STRUCK, "")
                .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, "$1")
                .replace(/__(\S(?:.*?\S)?)__/g, "$1")
                .replace(/==(\S(?:.*?\S)?)==/g, "$1"))
        .join("");
}

/**
 * 把名单正文拆成条目：去掉注释、标题、分隔线、表格行、代码块、引用与列表标记，
 * 其余行按 Markdown 显示文本读取；保留原顺序，由 normalizeParticipantNames 负责去空白与去重。
 */
export function participantListEntries(text: string): string[] {
    let fence = "";
    return String(text || "")
        .replace(COMMENT, "")
        .split(/\r?\n/)
        .flatMap(line => {
            const quote = QUOTE_PREFIX.exec(line)?.[0] || "";
            const content = line.slice(quote.length);
            const marker = FENCE.exec(content)?.[1];
            if (fence !== "") {
                if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = "";
                return [];
            }
            if (marker) {
                fence = marker;
                return [];
            }
            if (HEADING_LINE.test(content) || THEMATIC_BREAK.test(content) || TABLE_ROW.test(content)
                || (quote !== "" && CALLOUT_TYPE.test(content))) {
                return [];
            }
            return [shownText(content.replace(LIST_MARKER, ""))];
        });
}

/** 姓名去空白、去重，保持首次出现顺序。 */
export function normalizeParticipantNames(values: readonly unknown[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of values || []) {
        const name = typeof raw === "string" ? raw.trim() : "";
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

/** 把新增姓名合并到已有名单（只追加未见姓名，不改变既有顺序）。 */
export function mergeParticipantNames(current: readonly string[], added: readonly string[]): string[] {
    const out = normalizeParticipantNames(current);
    const seen = new Set(out);
    for (const raw of added || []) {
        const name = typeof raw === "string" ? raw.trim() : "";
        if (name && !seen.has(name)) {
            seen.add(name);
            out.push(name);
        }
    }
    return out;
}

/** 规范化 note-backed 来源路径：仅接受 .md 笔记，统一为正斜杠并去掉 file:// 前缀。 */
export function normalizeParticipantSourcePath(raw: unknown): string {
    let s = typeof raw === "string" ? raw.trim() : "";
    if (!s) return "";
    s = s.replace(/\\/g, "/").replace(/^file:\/{2,3}/i, "");
    if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
    s = s.replace(/\/+/g, "/");
    return /\.md$/i.test(s) ? s : "";
}

/** 去掉 YAML frontmatter，返回笔记正文（参考 ProfileNoteStore.noteBody）。 */
export function participantNoteBody(content: string): string {
    const text = String(content ?? "");
    const match = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
    return match ? text.slice(match[0].length) : text;
}

function cloneProfile(profile: ParticipantProfile): ParticipantProfile {
    return {
        id: profile.id,
        name: profile.name,
        body: profile.body,
        ...(profile.sourcePath ? {sourcePath: profile.sourcePath} : {}),
    };
}

export function normalizeParticipantProfiles(raw: unknown): ParticipantProfile[] {
    if (!Array.isArray(raw)) return [];
    const out: ParticipantProfile[] = [];
    const ids = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        const id = typeof r.id === "string" ? r.id.trim() : "";
        const name = typeof r.name === "string" ? r.name.trim() : "";
        if (!id || !name || ids.has(id)) continue;
        ids.add(id);
        const sourcePath = normalizeParticipantSourcePath(r.sourcePath);
        out.push({
            id,
            name,
            body: typeof r.body === "string" ? r.body : "",
            ...(sourcePath ? {sourcePath} : {}),
        });
    }
    return out;
}

export function normalizeAudioParticipantSettings(raw: unknown): AudioParticipantSettings {
    let doc: any = raw;
    if (typeof doc === "string") {
        try {
            doc = JSON.parse(doc);
        } catch {
            doc = null;
        }
    }
    const obj = doc && typeof doc === "object" && !Array.isArray(doc) ? doc as Record<string, unknown> : {};
    const profiles = normalizeParticipantProfiles(obj.profiles);
    const wanted = typeof obj.selectedProfileId === "string" ? obj.selectedProfileId.trim() : "";
    const selectedProfileId = wanted && profiles.some(p => p.id === wanted) ? wanted : "";
    return {version: 1, profiles, selectedProfileId};
}

export function createParticipantProfileId(profiles: readonly ParticipantProfile[], name: string): string {
    const slug = String(name || "participants")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "participants";
    const existing = new Set(profiles.map(p => p.id));
    if (!existing.has(slug)) return slug;
    for (let i = 2; i < 10000; i++) {
        const id = `${slug}-${i}`;
        if (!existing.has(id)) return id;
    }
    return `${slug}-${Date.now()}`;
}

export type CreateParticipantProfileResult =
    | {ok: true; profile: ParticipantProfile; profiles: ParticipantProfile[]}
    | {ok: false; reason: "empty" | "duplicate"; error: string};

/** 新建参与者名单；名称不能为空也不得与已有名单重名。 */
export function createParticipantProfile(
    profiles: readonly ParticipantProfile[],
    name: string,
    body = "",
): CreateParticipantProfileResult {
    const cleanName = String(name || "").trim();
    if (!cleanName) return {ok: false, reason: "empty", error: "名单名称不能为空"};
    if ((profiles || []).some(p => p.name === cleanName)) {
        return {ok: false, reason: "duplicate", error: `名单「${cleanName}」已存在`};
    }
    const profile: ParticipantProfile = {id: createParticipantProfileId(profiles, cleanName), name: cleanName, body};
    return {ok: true, profile, profiles: [...(profiles || []).map(cloneProfile), profile]};
}

export function updateParticipantProfileBody(
    profiles: readonly ParticipantProfile[],
    id: string,
    body: string,
): ParticipantProfile[] {
    return (profiles || []).map(p => p.id === id ? {...cloneProfile(p), body: String(body || "")} : cloneProfile(p));
}

export type RenameParticipantProfileResult =
    | {ok: true; profiles: ParticipantProfile[]}
    | {ok: false; reason: "empty" | "duplicate" | "missing"; error: string};

/** 重命名名单：不能为空、不能与其它名单重名（参考 profileNameRejection）。 */
export function renameParticipantProfile(
    profiles: readonly ParticipantProfile[],
    id: string,
    name: string,
): RenameParticipantProfileResult {
    const source = (profiles || []).map(cloneProfile);
    const target = source.find(p => p.id === id);
    if (!target) return {ok: false, reason: "missing", error: "找不到要重命名的名单"};
    const cleanName = String(name || "").trim();
    if (!cleanName) return {ok: false, reason: "empty", error: "名单名称不能为空"};
    if (source.some(p => p.id !== id && p.name === cleanName)) {
        return {ok: false, reason: "duplicate", error: `名单「${cleanName}」已存在`};
    }
    target.name = cleanName;
    return {ok: true, profiles: source};
}

/**
 * 删除名单；仅当删除的是当前选中名单时，选中项改选剩余第一个（或空串）。
 * 参考 removeAndReselectProfile：删除未在用的名单不改变当前选择。
 */
export function removeAndReselectParticipantProfile(
    settings: AudioParticipantSettings,
    id: string,
): AudioParticipantSettings {
    const norm = normalizeAudioParticipantSettings(settings);
    const wasInUse = norm.selectedProfileId === id;
    const profiles = norm.profiles.filter(p => p.id !== id).map(cloneProfile);
    const selectedProfileId = wasInUse ? (profiles[0]?.id || "") : norm.selectedProfileId;
    return {version: 1, profiles, selectedProfileId};
}

/** 在名单列表内移动位置（参考 moveProfile 的同 kind 重排）；越界或原位返回副本不变。 */
export function moveParticipantProfile(
    profiles: readonly ParticipantProfile[],
    from: number,
    to: number,
): ParticipantProfile[] {
    const out = (profiles || []).map(cloneProfile);
    if (from === to || from < 0 || to < 0 || from >= out.length || to >= out.length) return out;
    const [moved] = out.splice(from, 1);
    out.splice(to, 0, moved);
    return out;
}

export type SetParticipantSourceResult =
    | {ok: true; profiles: ParticipantProfile[]}
    | {ok: false; error: string};

/** 设置/清除 note-backed 来源；非空路径必须是 .md 笔记（参考 Source 仅接受 markdown 文件）。 */
export function setParticipantProfileSource(
    profiles: readonly ParticipantProfile[],
    id: string,
    sourcePath: string,
): SetParticipantSourceResult {
    const source = (profiles || []).map(cloneProfile);
    const index = source.findIndex(p => p.id === id);
    if (index < 0) return {ok: false, error: "找不到要设置来源的名单"};
    const raw = String(sourcePath || "").trim();
    if (!raw) {
        delete source[index].sourcePath;
        return {ok: true, profiles: source};
    }
    const normalized = normalizeParticipantSourcePath(raw);
    if (!normalized) return {ok: false, error: "来源必须是 .md 笔记路径"};
    source[index].sourcePath = normalized;
    return {ok: true, profiles: source};
}

function nextRosterPrefix(line: string): string {
    const quote = QUOTE_PREFIX.exec(line)?.[0] || "";
    const content = line.slice(quote.length);
    const item = LIST_MARKER.exec(content);
    if (!item) return quote;
    const [, indent = "", bullet, number = "", delimiter = "", task] = item;
    const marker = bullet ?? `${Number(number) + 1}${delimiter}`;
    return `${quote}${indent}${marker} ${task === undefined ? "" : "[ ] "}`;
}

/** 在笔记末尾追加尚不存在的姓名，延续最后一行列表语法（参考 appendParticipantsToNote）。 */
export function appendParticipantsToNoteContent(
    content: string,
    names: readonly string[],
): {content: string; added: string[]; body: string} {
    const source = String(content ?? "");
    const body = participantNoteBody(source);
    const current = participantsOfProfile({id: "note", name: "note", body});
    const fresh = mergeParticipantNames(current, names).slice(current.length);
    if (!fresh.length) return {content: source, added: [], body};
    const text = source.trimEnd();
    let previous = text.slice(text.lastIndexOf("\n") + 1);
    const lines = fresh.map(name => {
        previous = `${nextRosterPrefix(previous)}${name}`;
        return previous;
    });
    const nextContent = `${text}${text === "" ? "" : "\n"}${lines.join("\n")}\n`;
    return {content: nextContent, added: fresh, body: participantNoteBody(nextContent)};
}

/** 读取 note-backed 名单的当前正文（忽略 frontmatter）；失败向上抛出由调用方保留缓存正文。 */
export async function readParticipantProfileNoteBody(sourcePath: string): Promise<string> {
    const path = normalizeParticipantSourcePath(sourcePath);
    if (!path) throw new Error("来源必须是 .md 笔记路径");
    return participantNoteBody(await readTextFile(path));
}

/** 把新增姓名写入 note-backed 名单的来源笔记，返回更新后的正文与新增姓名。 */
export async function appendParticipantNamesToNoteFile(
    sourcePath: string,
    names: readonly string[],
): Promise<{updated: boolean; added: string[]; body: string}> {
    const path = normalizeParticipantSourcePath(sourcePath);
    if (!path) throw new Error("来源必须是 .md 笔记路径");
    const content = await readTextFile(path);
    const next = appendParticipantsToNoteContent(content, names);
    if (next.added.length) await writeFile(path, next.content);
    return {updated: next.added.length > 0, added: next.added, body: next.body};
}

/**
 * 重新从来源笔记读取所有 note-backed 名单正文（打开/转写前调用；失败保留缓存正文并报告 unread）。
 * 对应参考 ProfileNoteStore.reconcile + readProfileNotes 的运行前刷新语义。
 */
export async function syncParticipantProfileNotes(
    settings: AudioParticipantSettings,
): Promise<{settings: AudioParticipantSettings; changed: boolean; unread: string[]}> {
    const norm = normalizeAudioParticipantSettings(settings);
    const cache = new Map<string, {body?: string; error?: boolean}>();
    const unread = new Set<string>();
    let changed = false;
    const profiles: ParticipantProfile[] = [];
    for (const profile of norm.profiles) {
        if (!profile.sourcePath) {
            profiles.push(profile);
            continue;
        }
        const path = profile.sourcePath;
        if (!cache.has(path)) {
            try {
                cache.set(path, {body: await readParticipantProfileNoteBody(path)});
            } catch {
                cache.set(path, {error: true});
            }
        }
        const read = cache.get(path)!;
        if (read.error || typeof read.body !== "string") {
            unread.add(profile.id);
            profiles.push(profile);
            continue;
        }
        if (profile.body !== read.body) {
            changed = true;
            profiles.push({...profile, body: read.body});
        } else {
            profiles.push(profile);
        }
    }
    return {settings: {version: 1, profiles, selectedProfileId: norm.selectedProfileId}, changed, unread: [...unread]};
}

/** 名单里的参与者姓名（Markdown 列表语法与普通逐行输入均可）。 */
export function participantsOfProfile(profile: ParticipantProfile | null | undefined): string[] {
    if (!profile) return [];
    return normalizeParticipantNames(participantListEntries(profile.body));
}

/**
 * 把姓名追加到指定参与者名单正文，保留原文内容与换行风格；
 * 返回更新后的 profiles 与实际新增的姓名。
 */
export function addParticipantsToProfile(
    profiles: readonly ParticipantProfile[],
    profileId: string,
    names: readonly string[],
): {profiles: ParticipantProfile[]; added: string[]} {
    const source = (profiles || []).map(cloneProfile);
    if (!profileId) return {profiles: source, added: []};
    const index = source.findIndex(p => p.id === profileId);
    if (index < 0) return {profiles: source, added: []};
    const profile = source[index];
    const existing = new Set(participantsOfProfile(profile));
    const added: string[] = [];
    for (const raw of names || []) {
        const name = typeof raw === "string" ? raw.trim() : "";
        if (!name || existing.has(name)) continue;
        existing.add(name);
        added.push(name);
    }
    if (!added.length) return {profiles: source, added: []};
    const eol = profile.body.includes("\r\n") ? "\r\n" : "\n";
    const trimmed = profile.body.replace(/(?:\r?\n)+$/, "");
    const appended = trimmed
        ? `${trimmed}${eol}${added.join(eol)}${eol}`
        : `${added.join(eol)}${eol}`;
    source[index] = {...profile, body: appended};
    return {profiles: source, added};
}

export type RememberParticipantsResult = {
    profiles: ParticipantProfile[];
    added: string[];
    noteUpdated: boolean;
    noteError?: string;
};

/**
 * 把姓名记住到指定名单：普通名单只改正文；note-backed 名单优先把新姓名追加进来源笔记，
 * 再把笔记正文回填缓存；笔记写入失败时降级为只更新内存正文并返回 noteError。
 */
export async function rememberParticipantsInProfile(
    profiles: readonly ParticipantProfile[],
    profileId: string,
    names: readonly string[],
): Promise<RememberParticipantsResult> {
    const source = (profiles || []).map(cloneProfile);
    const index = profileId ? source.findIndex(p => p.id === profileId) : -1;
    if (index < 0) return {profiles: source, added: [], noteUpdated: false};
    const profile = source[index];
    if (profile.sourcePath) {
        try {
            const appended = await appendParticipantNamesToNoteFile(profile.sourcePath, names);
            if (appended.added.length) {
                source[index] = {...profile, body: appended.body};
            }
            return {profiles: source, added: appended.added, noteUpdated: appended.updated};
        } catch (e: any) {
            const fallback = addParticipantsToProfile(source, profileId, names);
            return {
                profiles: fallback.profiles,
                added: fallback.added,
                noteUpdated: false,
                noteError: `来源笔记写入失败：${e?.message || e}`,
            };
        }
    }
    const added = addParticipantsToProfile(source, profileId, names);
    return {profiles: added.profiles, added: added.added, noteUpdated: false};
}

/** 解析本次转写应带入的名单：selectedProfileId 不存在时视为不带名单。 */
export function resolveRunParticipants(settings: AudioParticipantSettings): {profileId: string; names: string[]} {
    const norm = normalizeAudioParticipantSettings(settings);
    const profile = norm.profiles.find(p => p.id === norm.selectedProfileId);
    if (!profile) return {profileId: "", names: []};
    return {profileId: profile.id, names: participantsOfProfile(profile)};
}

/** 从插件数据读取参与者名单；损坏/缺失返回空设置。 */
export async function loadAudioParticipantSettings(plugin: any): Promise<AudioParticipantSettings> {
    try {
        const raw = await plugin?.loadData?.(AUDIO_PARTICIPANT_SETTINGS_KEY);
        return normalizeAudioParticipantSettings(raw);
    } catch {
        return normalizeAudioParticipantSettings(null);
    }
}

/** 保存参与者名单设置（规范化后写回）。 */
export async function saveAudioParticipantSettings(plugin: any, settings: AudioParticipantSettings): Promise<boolean> {
    try {
        const norm = normalizeAudioParticipantSettings(settings);
        if (typeof plugin?.saveData !== "function") return false;
        await plugin.saveData(AUDIO_PARTICIPANT_SETTINGS_KEY, norm);
        return true;
    } catch {
        return false;
    }
}