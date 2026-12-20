// 音频转写参与者名单（参考 audio-recorder 的 settings/profiles + profileResolution +
// speakers/participantRoster + settings/profiles.ts 的独立 profile 存取，按功能并入现有媒体工具）。
// 名单保存在插件数据 audio-participants.json，不新增独立模块目录。
// 每行一个参与者姓名，兼容 Markdown 列表、标题、引用、链接与强调标记。

export interface ParticipantProfile {
    id: string;
    name: string;
    body: string;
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

function cloneProfile(profile: ParticipantProfile): ParticipantProfile {
    return {id: profile.id, name: profile.name, body: profile.body};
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
        out.push({id, name, body: typeof r.body === "string" ? r.body : ""});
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
    return (profiles || []).map(p => p.id === id ? {...p, body: String(body || "")} : cloneProfile(p));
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