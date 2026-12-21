// 快速口述润色档案（参考 audio-recorder settings/profiles 与 quick note profiles 的独立档案目录）。
import {normalizeProfileSourcePath, resolveProfileText, type ResolvedProfileText} from "./audio-profile-notes";

export const QUICKNOTE_CONFIG_KEY = "audio-quicknote.json";
export const QUICKNOTE_MAX_PROFILES = 50;
export const QUICKNOTE_MAX_NAME_LENGTH = 60;
export const QUICKNOTE_MAX_PROMPT_LENGTH = 4000;

export const DEFAULT_QUICKNOTE_REWRITE_PROMPT = "请把语音转写整理为通顺、简洁的书面段落，保留原意和所有关键信息，修正口语重复和明显转写错误，不要添加转写中没有的内容。";

export interface QuickNoteProfile {
    id: string;
    name: string;
    prompt: string;
    /** 可选：提示词来源笔记（.md）；每次润色前读取笔记正文并忽略 frontmatter，缺失时沿用缓存 prompt */
    sourcePath?: string;
}

export interface QuickNoteConfig {
    version: 1;
    profiles: QuickNoteProfile[];
    selectedProfileId: string;
    /** 旧版 media-journal.json 的 quickNoteRewrite 是否已迁移成默认档案。 */
    legacyMigrated: boolean;
}

export const DEFAULT_QUICKNOTE_CONFIG: QuickNoteConfig = {
    version: 1,
    profiles: [],
    selectedProfileId: "",
    legacyMigrated: false,
};

export function normalizeQuickNoteConfig(input: any): QuickNoteConfig {
    const src = typeof input === "string"
        ? (() => { try { return JSON.parse(input); } catch { return null; } })()
        : input;
    const profiles: QuickNoteProfile[] = [];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    if (Array.isArray(src?.profiles)) {
        for (const item of src.profiles) {
            if (!item || typeof item !== "object") continue;
            const id = String(item.id || "").trim();
            const name = String(item.name || "").trim().slice(0, QUICKNOTE_MAX_NAME_LENGTH);
            const prompt = String(item.prompt || "").trim().slice(0, QUICKNOTE_MAX_PROMPT_LENGTH);
            const sourcePath = normalizeProfileSourcePath(item.sourcePath);
            if (!id || !name || (!prompt && !sourcePath) || seenIds.has(id) || seenNames.has(name)) continue;
            seenIds.add(id);
            seenNames.add(name);
            profiles.push({id, name, prompt, ...(sourcePath ? {sourcePath} : {})});
            if (profiles.length >= QUICKNOTE_MAX_PROFILES) break;
        }
    }
    const requested = String(src?.selectedProfileId || "").trim();
    const selectedProfileId = profiles.some(p => p.id === requested) ? requested : "";
    return {
        version: 1,
        profiles,
        selectedProfileId,
        legacyMigrated: src?.legacyMigrated === true,
    };
}

export async function loadQuickNoteConfig(plugin: any): Promise<QuickNoteConfig> {
    if (!plugin?.loadData) return {...DEFAULT_QUICKNOTE_CONFIG, profiles: []};
    try {
        const raw = await plugin.loadData(QUICKNOTE_CONFIG_KEY);
        return normalizeQuickNoteConfig(raw);
    } catch {
        return {...DEFAULT_QUICKNOTE_CONFIG, profiles: []};
    }
}

export async function saveQuickNoteConfig(plugin: any, config: QuickNoteConfig): Promise<void> {
    if (!plugin?.saveData) return;
    const normalized = normalizeQuickNoteConfig(config);
    await plugin.saveData(QUICKNOTE_CONFIG_KEY, normalized);
}

export function createQuickNoteProfileId(existing: QuickNoteProfile[] = []): string {
    const ids = new Set(existing.map(p => p.id));
    for (let i = 0; i < 20; i++) {
        const id = `qnp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        if (!ids.has(id)) return id;
    }
    return `qnp-${Date.now().toString(36)}`;
}

/**
 * 把旧版「转写后用默认 AI 润色」开关迁移为默认润色档案。
 * 仅在尚未迁移且旧开关开启、当前没有档案时创建；返回是否发生迁移。
 */
export function migrateLegacyQuickNoteRewrite(configInput: QuickNoteConfig, legacyEnabled: boolean): {config: QuickNoteConfig; migrated: boolean} {
    const config = normalizeQuickNoteConfig(configInput);
    if (config.legacyMigrated) return {config, migrated: false};
    if (legacyEnabled && !config.profiles.length) {
        const profile: QuickNoteProfile = {
            id: createQuickNoteProfileId(config.profiles),
            name: "整理为通顺书面段落",
            prompt: DEFAULT_QUICKNOTE_REWRITE_PROMPT,
        };
        return {
            config: normalizeQuickNoteConfig({
                ...config,
                profiles: [profile],
                selectedProfileId: profile.id,
                legacyMigrated: true,
            }),
            migrated: true,
        };
    }
    return {
        config: normalizeQuickNoteConfig({...config, legacyMigrated: true}),
        migrated: false,
    };
}

/** 新增或更新档案；名称为空、要求为空或重名时抛错（中文提示给对话框展示）。 */
export function upsertQuickNoteProfile(
    configInput: QuickNoteConfig,
    input: {id?: string; name: string; prompt: string; sourcePath?: string},
): {config: QuickNoteConfig; profileId: string} {
    const config = normalizeQuickNoteConfig(configInput);
    const name = String(input?.name || "").trim().slice(0, QUICKNOTE_MAX_NAME_LENGTH);
    const prompt = String(input?.prompt || "").trim().slice(0, QUICKNOTE_MAX_PROMPT_LENGTH);
    const rawSource = input?.sourcePath === undefined ? undefined : String(input.sourcePath || "").trim();
    const sourcePath = rawSource === undefined ? undefined : normalizeProfileSourcePath(rawSource);
    if (rawSource && !sourcePath) throw new Error("来源必须是 .md 笔记路径");
    if (!name) throw new Error("请输入润色档案名称");
    if (!prompt && !sourcePath) throw new Error("请输入整理要求（提示词）");
    const wantedId = String(input?.id || "").trim();
    const duplicate = config.profiles.find(p => p.name === name && p.id !== wantedId);
    if (duplicate) throw new Error(`已存在同名档案「${name}」`);
    const profiles = config.profiles.slice();
    let profileId = wantedId;
    if (wantedId) {
        const idx = profiles.findIndex(p => p.id === wantedId);
        if (idx < 0) throw new Error("要修改的润色档案不存在");
        const existing = profiles[idx];
        const nextSource = sourcePath === undefined ? existing.sourcePath : (sourcePath || undefined);
        profiles[idx] = {id: wantedId, name, prompt, ...(nextSource ? {sourcePath: nextSource} : {})};
    } else {
        if (profiles.length >= QUICKNOTE_MAX_PROFILES) throw new Error(`最多保存 ${QUICKNOTE_MAX_PROFILES} 个润色档案`);
        profileId = createQuickNoteProfileId(profiles);
        profiles.push({id: profileId, name, prompt, ...(sourcePath ? {sourcePath} : {})});
    }
    const selectedProfileId = config.selectedProfileId || profileId;
    return {
        config: normalizeQuickNoteConfig({...config, profiles, selectedProfileId, legacyMigrated: true}),
        profileId,
    };
}

/** 设置/清除档案的来源笔记；非空路径必须是 .md 笔记。 */
export function setQuickNoteProfileSource(
    configInput: QuickNoteConfig,
    profileId: string,
    sourcePath: string,
): {ok: boolean; config: QuickNoteConfig; error?: string} {
    const config = normalizeQuickNoteConfig(configInput);
    const id = String(profileId || "").trim();
    const idx = config.profiles.findIndex(p => p.id === id);
    if (idx < 0) return {ok: false, config, error: "找不到要设置来源的润色档案"};
    const raw = String(sourcePath || "").trim();
    if (raw) {
        const normalized = normalizeProfileSourcePath(raw);
        if (!normalized) return {ok: false, config, error: "来源必须是 .md 笔记路径"};
        config.profiles[idx] = {...config.profiles[idx], sourcePath: normalized};
    } else {
        const current = config.profiles[idx];
        config.profiles[idx] = {id: current.id, name: current.name, prompt: current.prompt};
    }
    return {ok: true, config: normalizeQuickNoteConfig(config)};
}

/** 运行前刷新所有 note-backed 档案正文；读取失败保留缓存正文并返回 unread。 */
export async function syncQuickNoteProfileNotes(configInput: QuickNoteConfig): Promise<{config: QuickNoteConfig; changed: boolean; unread: string[]}> {
    const config = normalizeQuickNoteConfig(configInput);
    const cache = new Map<string, ResolvedProfileText>();
    const unread: string[] = [];
    let changed = false;
    const profiles = await Promise.all(config.profiles.map(async profile => {
        if (!profile.sourcePath) return profile;
        let resolved = cache.get(profile.sourcePath);
        if (!resolved) {
            resolved = await resolveProfileText(profile.sourcePath, profile.prompt);
            cache.set(profile.sourcePath, resolved);
        }
        if (resolved.source === "fallback") unread.push(profile.id);
        if (resolved.source !== "note") return profile;
        const prompt = resolved.text.trim().slice(0, QUICKNOTE_MAX_PROMPT_LENGTH);
        if (!prompt || prompt === profile.prompt) return profile;
        changed = true;
        return {...profile, prompt};
    }));
    return {config: normalizeQuickNoteConfig({...config, profiles}), changed, unread};
}

/** 解析一次润色要应用的档案：note-backed 时读取最新笔记正文，失败沿用缓存。 */
export async function resolveQuickNoteProfileForRun(profile: QuickNoteProfile): Promise<{profile: QuickNoteProfile; resolved: ResolvedProfileText}> {
    const resolved = await resolveProfileText(profile.sourcePath, profile.prompt);
    if (resolved.source === "note") {
        const prompt = resolved.text.trim().slice(0, QUICKNOTE_MAX_PROMPT_LENGTH);
        return {profile: {...profile, prompt: prompt || profile.prompt}, resolved};
    }
    return {profile, resolved};
}

export function deleteQuickNoteProfile(configInput: QuickNoteConfig, profileId: string): QuickNoteConfig {
    const config = normalizeQuickNoteConfig(configInput);
    const id = String(profileId || "").trim();
    const profiles = config.profiles.filter(p => p.id !== id);
    const selectedProfileId = config.selectedProfileId === id ? "" : config.selectedProfileId;
    return normalizeQuickNoteConfig({...config, profiles, selectedProfileId, legacyMigrated: true});
}

export function selectQuickNoteProfile(configInput: QuickNoteConfig, profileId: string): QuickNoteConfig {
    const config = normalizeQuickNoteConfig(configInput);
    const id = String(profileId || "").trim();
    const selectedProfileId = id && config.profiles.some(p => p.id === id) ? id : "";
    return normalizeQuickNoteConfig({...config, selectedProfileId, legacyMigrated: true});
}

export function resolveQuickNoteProfile(configInput: QuickNoteConfig, profileId?: string): QuickNoteProfile | null {
    const config = normalizeQuickNoteConfig(configInput);
    const wanted = String(profileId ?? config.selectedProfileId ?? "").trim();
    if (!wanted) return null;
    return config.profiles.find(p => p.id === wanted) || null;
}

/** 把档案提示词与固定约束合并为润色系统提示词。 */
export function buildQuickNoteRewriteInstruction(profile: QuickNoteProfile | null | undefined): string {
    const prompt = String(profile?.prompt || "").trim() || DEFAULT_QUICKNOTE_REWRITE_PROMPT;
    return prompt;
}