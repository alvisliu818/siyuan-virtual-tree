// 转写 LLM 后处理提示词档案（参考 audio-recorder settings/profiles + profileKinds 的 LlmCleanup / LlmSummary /
// LlmTranslate / LlmCustom 种子）。每个任务（cleanup / summary / translate / custom）可维护多个命名提示词档案，
// 支持设为当前任务使用，并可把正文绑定到普通 .md 来源笔记（每次运行前读取，忽略 frontmatter；失败沿用上次缓存）。
// 不新增独立模块目录，也不依赖第三方库。
import {
    DEFAULT_LLM_CLEANUP_PROMPT,
    DEFAULT_LLM_CUSTOM_INSTRUCTION,
    DEFAULT_LLM_SUMMARY_PROMPT,
    DEFAULT_LLM_TRANSLATE_PROMPT,
    type LlmPostProcessTask,
} from "./audio-transcribe-postprocess";
import {normalizeProfileSourcePath, resolveProfileText, type ResolvedProfileText} from "./audio-profile-notes";

export const AUDIO_POSTPROCESS_PROFILES_KEY = "audio-postprocess-profiles.json";
export const POSTPROCESS_PROMPT_TASKS: readonly LlmPostProcessTask[] = ["cleanup", "summary", "translate", "custom"];
const MAX_PROFILES = 80;
const MAX_NAME_LENGTH = 80;
const MAX_PROMPT_LENGTH = 12000;

export interface PostProcessPromptProfile {
    id: string;
    task: LlmPostProcessTask;
    name: string;
    prompt: string;
    sourcePath?: string;
}

export interface AudioPostProcessProfileConfig {
    version: 1;
    profiles: PostProcessPromptProfile[];
    selected: Partial<Record<LlmPostProcessTask, string>>;
}

export const DEFAULT_AUDIO_POSTPROCESS_PROFILE_CONFIG: AudioPostProcessProfileConfig = {
    version: 1,
    profiles: [],
    selected: {},
};

export function isPostProcessPromptTask(raw: unknown): raw is LlmPostProcessTask {
    return POSTPROCESS_PROMPT_TASKS.includes(String(raw || "") as LlmPostProcessTask);
}

export function defaultPostProcessPrompt(task: LlmPostProcessTask): string {
    switch (task) {
        case "cleanup": return DEFAULT_LLM_CLEANUP_PROMPT;
        case "summary": return DEFAULT_LLM_SUMMARY_PROMPT;
        case "translate": return DEFAULT_LLM_TRANSLATE_PROMPT;
        case "custom": return DEFAULT_LLM_CUSTOM_INSTRUCTION;
    }
}

export function postProcessPromptTaskLabel(task: LlmPostProcessTask): string {
    switch (task) {
        case "cleanup": return "整理（cleanup）";
        case "summary": return "摘要（summary）";
        case "translate": return "翻译（translate）";
        case "custom": return "自定义（custom）";
    }
}

export function normalizePostProcessProfileConfig(input: any): AudioPostProcessProfileConfig {
    const src = typeof input === "string"
        ? (() => { try { return JSON.parse(input); } catch { return null; } })()
        : input;
    const profiles: PostProcessPromptProfile[] = [];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    if (Array.isArray(src?.profiles)) {
        for (const item of src.profiles) {
            if (!item || typeof item !== "object") continue;
            const id = String(item.id || "").trim();
            const task = String(item.task || "").trim() as LlmPostProcessTask;
            const name = String(item.name || "").trim().slice(0, MAX_NAME_LENGTH);
            const prompt = String(item.prompt || "").trim().slice(0, MAX_PROMPT_LENGTH);
            const sourcePath = normalizeProfileSourcePath(item.sourcePath);
            if (!id || !name || !isPostProcessPromptTask(task) || (!prompt && !sourcePath)) continue;
            const nameKey = `${task}:${name.toLowerCase()}`;
            if (seenIds.has(id) || seenNames.has(nameKey)) continue;
            seenIds.add(id);
            seenNames.add(nameKey);
            profiles.push({id, task, name, prompt, ...(sourcePath ? {sourcePath} : {})});
            if (profiles.length >= MAX_PROFILES) break;
        }
    }
    const selected: Partial<Record<LlmPostProcessTask, string>> = {};
    for (const task of POSTPROCESS_PROMPT_TASKS) {
        const requested = String(src?.selected?.[task] || "").trim();
        if (requested && profiles.some(p => p.id === requested && p.task === task)) selected[task] = requested;
    }
    return {version: 1, profiles, selected};
}

export async function loadPostProcessProfileConfig(plugin: any): Promise<AudioPostProcessProfileConfig> {
    if (!plugin?.loadData) return {version: 1, profiles: [], selected: {}};
    try {
        const raw = await plugin.loadData(AUDIO_POSTPROCESS_PROFILES_KEY);
        return normalizePostProcessProfileConfig(raw);
    } catch {
        return {version: 1, profiles: [], selected: {}};
    }
}

export async function savePostProcessProfileConfig(plugin: any, config: AudioPostProcessProfileConfig): Promise<AudioPostProcessProfileConfig> {
    const normalized = normalizePostProcessProfileConfig(config);
    if (plugin?.saveData) await plugin.saveData(AUDIO_POSTPROCESS_PROFILES_KEY, normalized);
    return normalized;
}

function newProfileId(): string {
    return `pp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function profileNamesForTask(configInput: AudioPostProcessProfileConfig, task: LlmPostProcessTask, exceptId?: string): string[] {
    const config = normalizePostProcessProfileConfig(configInput);
    return config.profiles.filter(p => p.task === task && p.id !== exceptId).map(p => p.name);
}

export function upsertPostProcessProfile(
    configInput: AudioPostProcessProfileConfig,
    input: {id?: string; task: LlmPostProcessTask; name: string; prompt: string; sourcePath?: string},
): {config: AudioPostProcessProfileConfig; profileId: string} {
    const config = normalizePostProcessProfileConfig(configInput);
    const task = input.task;
    if (!isPostProcessPromptTask(task)) throw new Error("未知的后处理任务类型");
    const name = String(input.name || "").trim().slice(0, MAX_NAME_LENGTH);
    if (!name) throw new Error("请填写档案名称");
    const prompt = String(input.prompt || "").trim().slice(0, MAX_PROMPT_LENGTH);
    const rawSource = String(input.sourcePath || "").trim();
    const sourcePath = rawSource ? normalizeProfileSourcePath(rawSource) : "";
    if (rawSource && !sourcePath) throw new Error("来源必须是 .md 笔记路径");
    if (!prompt && !sourcePath) throw new Error("请填写提示词正文或绑定 .md 来源笔记");
    const id = String(input.id || "").trim() || newProfileId();
    const duplicate = config.profiles.find(p => p.task === task && p.id !== id && p.name.toLowerCase() === name.toLowerCase());
    if (duplicate) throw new Error(`同任务下已存在同名档案：${duplicate.name}`);
    const existing = config.profiles.find(p => p.id === id);
    const profile: PostProcessPromptProfile = {
        id,
        task,
        name,
        prompt,
        ...(sourcePath ? {sourcePath} : {}),
    };
    const profiles = existing
        ? config.profiles.map(p => (p.id === id ? profile : p))
        : [...config.profiles, profile];
    const selected: Partial<Record<LlmPostProcessTask, string>> = {...config.selected};
    if (existing && existing.task !== task && selected[existing.task] === id) delete selected[existing.task];
    return {
        config: normalizePostProcessProfileConfig({version: 1, profiles, selected}),
        profileId: id,
    };
}

export function setPostProcessProfileSource(
    configInput: AudioPostProcessProfileConfig,
    profileId: string,
    sourcePath: string,
): {ok: boolean; config: AudioPostProcessProfileConfig; error?: string} {
    const config = normalizePostProcessProfileConfig(configInput);
    const id = String(profileId || "").trim();
    const profile = config.profiles.find(p => p.id === id);
    if (!profile) return {ok: false, config, error: "档案不存在"};
    const raw = String(sourcePath || "").trim();
    const normalized = raw ? normalizeProfileSourcePath(raw) : "";
    if (raw && !normalized) return {ok: false, config, error: "来源必须是 .md 笔记路径"};
    const next: PostProcessPromptProfile = {...profile};
    if (normalized) next.sourcePath = normalized;
    else delete next.sourcePath;
    if (!next.prompt && !next.sourcePath) return {ok: false, config, error: "手填提示词为空时不能清除来源笔记"};
    return {
        ok: true,
        config: normalizePostProcessProfileConfig({
            version: 1,
            profiles: config.profiles.map(p => (p.id === id ? next : p)),
            selected: config.selected,
        }),
    };
}

export function deletePostProcessProfile(configInput: AudioPostProcessProfileConfig, profileId: string): AudioPostProcessProfileConfig {
    const config = normalizePostProcessProfileConfig(configInput);
    const id = String(profileId || "").trim();
    const profiles = config.profiles.filter(p => p.id !== id);
    const selected: Partial<Record<LlmPostProcessTask, string>> = {...config.selected};
    for (const task of POSTPROCESS_PROMPT_TASKS) {
        if (selected[task] === id) delete selected[task];
    }
    return normalizePostProcessProfileConfig({version: 1, profiles, selected});
}

/** 选择某任务当前使用的档案；profileId 为空或不属于该任务时清空该任务选择。 */
export function selectPostProcessProfile(
    configInput: AudioPostProcessProfileConfig,
    task: LlmPostProcessTask,
    profileId: string,
): AudioPostProcessProfileConfig {
    const config = normalizePostProcessProfileConfig(configInput);
    const id = String(profileId || "").trim();
    const selected: Partial<Record<LlmPostProcessTask, string>> = {...config.selected};
    if (id && config.profiles.some(p => p.id === id && p.task === task)) selected[task] = id;
    else delete selected[task];
    return normalizePostProcessProfileConfig({version: 1, profiles: config.profiles, selected});
}

export function resolveSelectedPostProcessProfile(
    configInput: AudioPostProcessProfileConfig,
    task: LlmPostProcessTask,
): PostProcessPromptProfile | null {
    const config = normalizePostProcessProfileConfig(configInput);
    const id = config.selected[task];
    if (!id) return null;
    return config.profiles.find(p => p.id === id && p.task === task) || null;
}

export interface ResolvedPostProcessPrompt {
    prompt: string;
    /** profile=使用所选档案；none=未选档案（沿用转写设置里的手填提示词/内置默认） */
    source: "profile" | "none";
    profileId?: string;
    profileName?: string;
    /** note=本次读取来源笔记成功；typed=手填正文；fallback=来源笔记读取失败沿用缓存 */
    noteSource?: "typed" | "note" | "fallback";
    notePath?: string;
    error?: string;
}

/** 运行前刷新所有 note-backed 后处理档案正文；读取失败保留缓存正文并返回 unread。 */
export async function syncPostProcessProfileNotes(configInput: AudioPostProcessProfileConfig): Promise<{config: AudioPostProcessProfileConfig; changed: boolean; unread: string[]}> {
    const config = normalizePostProcessProfileConfig(configInput);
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
        const prompt = resolved.text.trim().slice(0, MAX_PROMPT_LENGTH);
        if (!prompt || prompt === profile.prompt) return profile;
        changed = true;
        return {...profile, prompt};
    }));
    return {
        config: normalizePostProcessProfileConfig({version: 1, profiles, selected: config.selected}),
        changed,
        unread,
    };
}

/** 任务运行时解析提示词：所选档案若绑定 .md 来源笔记，先读取最新正文并写回缓存；失败沿用缓存并返回 error 提示。 */
export async function resolvePostProcessPromptForTask(
    plugin: any,
    task: LlmPostProcessTask,
    typedFallback = "",
): Promise<ResolvedPostProcessPrompt> {
    const config = await loadPostProcessProfileConfig(plugin);
    const profile = resolveSelectedPostProcessProfile(config, task);
    if (!profile) return {prompt: String(typedFallback || ""), source: "none"};
    if (!profile.sourcePath) {
        return {prompt: profile.prompt, source: "profile", profileId: profile.id, profileName: profile.name, noteSource: "typed"};
    }
    const resolved = await resolveProfileText(profile.sourcePath, profile.prompt);
    if (resolved.source === "note" && resolved.text.trim() !== profile.prompt) {
        const nextPrompt = resolved.text.trim().slice(0, MAX_PROMPT_LENGTH);
        const nextConfig = normalizePostProcessProfileConfig({
            version: 1,
            profiles: config.profiles.map(p => (p.id === profile.id ? {...p, prompt: nextPrompt} : p)),
            selected: config.selected,
        });
        try {
            await savePostProcessProfileConfig(plugin, nextConfig);
        } catch {
            // 缓存写回失败不影响本次使用已读取的正文
        }
        return {
            prompt: nextPrompt,
            source: "profile",
            profileId: profile.id,
            profileName: profile.name,
            noteSource: "note",
            notePath: resolved.path,
        };
    }
    return {
        prompt: resolved.text.trim(),
        source: "profile",
        profileId: profile.id,
        profileName: profile.name,
        noteSource: resolved.source,
        ...(resolved.path ? {notePath: resolved.path} : {}),
        ...(resolved.error ? {error: resolved.error} : {}),
    };
}