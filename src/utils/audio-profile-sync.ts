// 音频档案来源笔记事件同步（参考 audio-recorder settings/ProfileNoteStore 的 vault 事件联动）：
// - 来源笔记保存/变更后，刷新绑定该笔记的档案缓存正文（忽略 frontmatter），读取失败保留旧缓存；
// - 来源笔记重命名/移动后，迁移所有档案的 sourcePath / dictionaryNotePath，并刷新缓存正文；
// - 覆盖章节指引、快速口述润色档案、转写后处理档案、参与者名单与转写词典五类 note-backed 来源。
// 只读写本插件自己的数据文件，不新增独立模块目录。
import {normalizeProfileSourcePath} from "./audio-profile-notes";
import {
    loadAudioChapterSettings,
    normalizeAudioChapterSettings,
    saveAudioChapterSettings,
    syncChapterProfileNotes,
    type AudioChapterSettings,
} from "./audio-chapters";
import {
    loadQuickNoteConfig,
    normalizeQuickNoteConfig,
    saveQuickNoteConfig,
    syncQuickNoteProfileNotes,
    type QuickNoteConfig,
} from "./audio-quicknote";
import {
    loadPostProcessProfileConfig,
    normalizePostProcessProfileConfig,
    savePostProcessProfileConfig,
    syncPostProcessProfileNotes,
    type AudioPostProcessProfileConfig,
} from "./audio-postprocess-profiles";
import {
    loadAudioParticipantSettings,
    normalizeAudioParticipantSettings,
    saveAudioParticipantSettings,
    syncParticipantProfileNotes,
    type AudioParticipantSettings,
} from "./audio-participants";
import {
    loadAudioTranscribeSettings,
    normalizeAudioTranscribeSettings,
    saveAudioTranscribeSettings,
    syncTranscriptionDictionaryNote,
    type AudioTranscribeSettings,
} from "./audio-transcribe";

export interface AudioProfileSyncResult {
    /** 迁移来源路径的档案数量。 */
    pathsUpdated: number;
    /** 缓存正文发生变化的存档数量（按档案配置项计）。 */
    cached: number;
    /** 读取失败沿用旧缓存的档案 id / 词典路径。 */
    unread: string[];
    /** 发生更新的存储键。 */
    stores: string[];
}

interface ProfilePathParts {
    /** 路径前缀（保留用户原始路径风格：/data/、data/、盘符…/data/ 或空）。 */
    prefix: string;
    /** 统一到 data 根下的相对路径 key（用于比较与替换）。 */
    key: string;
}

function emptyResult(): AudioProfileSyncResult {
    return {pathsUpdated: 0, cached: 0, unread: [], stores: []};
}

function splitProfilePath(raw: unknown): ProfilePathParts | null {
    let s = typeof raw === "string" ? raw.trim() : "";
    if (!s) return null;
    s = s.replace(/\\/g, "/").replace(/^file:\/{2,3}/i, "");
    if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
    s = s.replace(/\/+/g, "/");
    if (s.length > 1) s = s.replace(/\/+$/, "");
    const lower = s.toLowerCase();
    if (/^[a-z]:\//.test(lower)) {
        const idx = lower.indexOf("/data/");
        if (idx >= 0) {
            const end = idx + "/data/".length;
            return {prefix: s.slice(0, end), key: s.slice(end)};
        }
        if (lower.endsWith("/data")) return {prefix: `${s}/`, key: ""};
        return {prefix: "", key: s};
    }
    if (lower.startsWith("/data/")) return {prefix: "/data/", key: s.slice("/data/".length)};
    if (lower === "/data") return {prefix: "/data/", key: ""};
    if (lower.startsWith("data/")) return {prefix: "data/", key: s.slice("data/".length)};
    if (lower === "data") return {prefix: "data/", key: ""};
    if (s.startsWith("/")) return {prefix: "/", key: s.slice(1)};
    return {prefix: "", key: s};
}

function canonicalKey(raw: unknown): string {
    const parts = splitProfilePath(raw);
    return parts ? parts.key.replace(/^\/+/, "").toLowerCase() : "";
}

/** 判断两个笔记路径是否指向同一文件（兼容 /data/、data/、盘符 data/ 与裸相对路径写法）。 */
export function sameProfileNotePath(a: unknown, b: unknown): boolean {
    const ka = canonicalKey(a);
    const kb = canonicalKey(b);
    return !!ka && !!kb && ka === kb;
}

/**
 * 按文件/文件夹重命名映射迁移单个来源笔记路径：
 * - 未命中返回规范化后的原路径；
 * - 命中文件本身或目录前缀时替换对应段并保留原路径风格（/data/…、data/…、盘符…/data/… 等）。
 */
export function remapProfileSourcePath(sourcePath: unknown, oldPath: unknown, newPath: unknown): string {
    const normalizedSource = normalizeProfileSourcePath(sourcePath);
    if (!normalizedSource) return "";
    const src = splitProfilePath(normalizedSource);
    const oldParts = splitProfilePath(oldPath);
    const newParts = splitProfilePath(newPath);
    if (!src || !oldParts || !newParts || !oldParts.key || !newParts.key) return normalizedSource;
    const srcLower = src.key.replace(/^\/+/, "").toLowerCase();
    const oldLower = oldParts.key.replace(/^\/+/, "").toLowerCase();
    let matchedLen = -1;
    if (srcLower === oldLower) matchedLen = oldLower.length;
    else if (srcLower.startsWith(`${oldLower}/`)) matchedLen = oldLower.length;
    if (matchedLen < 0) return normalizedSource;
    const replacement = newParts.key.replace(/^\/+/, "");
    const remainder = src.key.slice(src.key.length - (srcLower.length - matchedLen));
    const mapped = `${replacement}${remainder}`;
    return normalizeProfileSourcePath(`${src.prefix}${mapped}`) || normalizedSource;
}

let profileSyncQueue: Promise<void> = Promise.resolve();

function enqueueProfileSync<T>(task: () => Promise<T>): Promise<T> {
    const next = profileSyncQueue.then(task, task);
    profileSyncQueue = next.then(() => undefined, () => undefined);
    return next;
}

function pushUnread(result: AudioProfileSyncResult, prefix: string, ids: readonly string[]): void {
    for (const id of ids) result.unread.push(`${prefix}:${id}`);
}

async function refreshChapters(plugin: any, notePath: string | null, result: AudioProfileSyncResult): Promise<void> {
    const settings = await loadAudioChapterSettings(plugin);
    const matching = notePath === null
        ? settings.profiles.some(p => !!p.sourcePath)
        : settings.profiles.some(p => sameProfileNotePath(p.sourcePath, notePath));
    if (!matching) return;
    const synced = await syncChapterProfileNotes(settings);
    if (synced.changed) result.cached++;
    pushUnread(result, "chapters", synced.unread);
    if (synced.changed) {
        await saveAudioChapterSettings(plugin, synced.settings);
        result.stores.push("audio-chapters.json");
    }
}

async function refreshQuickNotes(plugin: any, notePath: string | null, result: AudioProfileSyncResult): Promise<void> {
    const config = await loadQuickNoteConfig(plugin);
    const matching = notePath === null
        ? config.profiles.some(p => !!p.sourcePath)
        : config.profiles.some(p => sameProfileNotePath(p.sourcePath, notePath));
    if (!matching) return;
    const synced = await syncQuickNoteProfileNotes(config);
    pushUnread(result, "quicknote", synced.unread);
    if (synced.changed) {
        result.cached++;
        await saveQuickNoteConfig(plugin, synced.config);
        result.stores.push("audio-quicknote.json");
    }
}

async function refreshPostProcess(plugin: any, notePath: string | null, result: AudioProfileSyncResult): Promise<void> {
    const config = await loadPostProcessProfileConfig(plugin);
    const matching = notePath === null
        ? config.profiles.some(p => !!p.sourcePath)
        : config.profiles.some(p => sameProfileNotePath(p.sourcePath, notePath));
    if (!matching) return;
    const synced = await syncPostProcessProfileNotes(config);
    pushUnread(result, "postprocess", synced.unread);
    if (synced.changed) {
        result.cached++;
        await savePostProcessProfileConfig(plugin, synced.config);
        result.stores.push("audio-postprocess-profiles.json");
    }
}

async function refreshParticipants(plugin: any, notePath: string | null, result: AudioProfileSyncResult): Promise<void> {
    const settings = await loadAudioParticipantSettings(plugin);
    const matching = notePath === null
        ? settings.profiles.some(p => !!p.sourcePath)
        : settings.profiles.some(p => sameProfileNotePath(p.sourcePath, notePath));
    if (!matching) return;
    const synced = await syncParticipantProfileNotes(settings);
    pushUnread(result, "participants", synced.unread);
    if (synced.changed) {
        result.cached++;
        await saveAudioParticipantSettings(plugin, synced.settings);
        result.stores.push("audio-participants.json");
    }
}

async function refreshDictionary(plugin: any, notePath: string | null, result: AudioProfileSyncResult): Promise<void> {
    const settings = await loadAudioTranscribeSettings(plugin);
    if (!settings.dictionaryNotePath) return;
    if (notePath !== null && !sameProfileNotePath(settings.dictionaryNotePath, notePath)) return;
    const synced = await syncTranscriptionDictionaryNote(settings);
    if (synced.unread) result.unread.push(`transcribe:${synced.unread}`);
    if (synced.changed) {
        result.cached++;
        await saveAudioTranscribeSettings(plugin, synced.settings);
        result.stores.push("audio-transcribe.json");
    }
}

function uniqueStores(result: AudioProfileSyncResult): void {
    result.stores = Array.from(new Set(result.stores));
}

async function runEachStore(plugin: any, task: (store: string) => Promise<void>): Promise<void> {
    const stores = ["chapters", "quicknote", "postprocess", "participants", "dictionary"];
    for (const store of stores) {
        try {
            await task(store);
        } catch (e) {
            console.warn(`[audio-profile-sync] ${store} 同步失败`, e);
        }
    }
}

/** 来源笔记保存/变更后，刷新绑定该笔记的档案缓存正文。 */
export function refreshAudioProfileCachesForNote(plugin: any, notePath: string): Promise<AudioProfileSyncResult> {
    return enqueueProfileSync(async () => {
        const result = emptyResult();
        if (!plugin?.loadData || !plugin?.saveData) return result;
        const path = normalizeProfileSourcePath(notePath);
        if (!path) return result;
        await runEachStore(plugin, async store => {
            if (store === "chapters") await refreshChapters(plugin, path, result);
            else if (store === "quicknote") await refreshQuickNotes(plugin, path, result);
            else if (store === "postprocess") await refreshPostProcess(plugin, path, result);
            else if (store === "participants") await refreshParticipants(plugin, path, result);
            else if (store === "dictionary") await refreshDictionary(plugin, path, result);
        });
        uniqueStores(result);
        return result;
    });
}

/** 刷新全部 note-backed 档案缓存（启动/手动同步可用）。 */
export function refreshAllAudioProfileCaches(plugin: any): Promise<AudioProfileSyncResult> {
    return enqueueProfileSync(async () => {
        const result = emptyResult();
        if (!plugin?.loadData || !plugin?.saveData) return result;
        await runEachStore(plugin, async store => {
            if (store === "chapters") await refreshChapters(plugin, null, result);
            else if (store === "quicknote") await refreshQuickNotes(plugin, null, result);
            else if (store === "postprocess") await refreshPostProcess(plugin, null, result);
            else if (store === "participants") await refreshParticipants(plugin, null, result);
            else if (store === "dictionary") await refreshDictionary(plugin, null, result);
        });
        uniqueStores(result);
        return result;
    });
}

/** 来源笔记重命名/移动后，迁移所有档案的来源路径并刷新缓存正文。 */
export function migrateAudioProfileSourcePaths(plugin: any, oldPath: string, newPath: string): Promise<AudioProfileSyncResult> {
    return enqueueProfileSync(async () => {
        const result = emptyResult();
        if (!plugin?.loadData || !plugin?.saveData) return result;
        const oldParts = splitProfilePath(oldPath);
        const newParts = splitProfilePath(newPath);
        if (!oldParts?.key || !newParts?.key) return result;

        await runEachStore(plugin, async store => {
            try {
                if (store === "chapters") {
                    const settings = await loadAudioChapterSettings(plugin);
                    let mappedCount = 0;
                    let changedPath = false;
                    const profiles = settings.profiles.map(profile => {
                        if (!profile.sourcePath) return profile;
                        const mapped = remapProfileSourcePath(profile.sourcePath, oldPath, newPath);
                        if (!mapped || mapped === profile.sourcePath) return profile;
                        mappedCount++;
                        changedPath = true;
                        return {...profile, sourcePath: mapped};
                    });
                    if (!changedPath) return;
                    result.pathsUpdated += mappedCount;
                    const mapped: AudioChapterSettings = normalizeAudioChapterSettings({...settings, profiles});
                    const synced = await syncChapterProfileNotes(mapped);
                    pushUnread(result, "chapters", synced.unread);
                    if (synced.changed) result.cached++;
                    await saveAudioChapterSettings(plugin, synced.settings);
                    result.stores.push("audio-chapters.json");
                    return;
                }
                if (store === "quicknote") {
                    const config = await loadQuickNoteConfig(plugin);
                    let mappedCount = 0;
                    const profiles = config.profiles.map(profile => {
                        if (!profile.sourcePath) return profile;
                        const mapped = remapProfileSourcePath(profile.sourcePath, oldPath, newPath);
                        if (!mapped || mapped === profile.sourcePath) return profile;
                        mappedCount++;
                        return {...profile, sourcePath: mapped};
                    });
                    if (!mappedCount) return;
                    result.pathsUpdated += mappedCount;
                    const mapped: QuickNoteConfig = normalizeQuickNoteConfig({...config, profiles});
                    const synced = await syncQuickNoteProfileNotes(mapped);
                    pushUnread(result, "quicknote", synced.unread);
                    if (synced.changed) result.cached++;
                    await saveQuickNoteConfig(plugin, synced.config);
                    result.stores.push("audio-quicknote.json");
                    return;
                }
                if (store === "postprocess") {
                    const config = await loadPostProcessProfileConfig(plugin);
                    let mappedCount = 0;
                    const profiles = config.profiles.map(profile => {
                        if (!profile.sourcePath) return profile;
                        const mapped = remapProfileSourcePath(profile.sourcePath, oldPath, newPath);
                        if (!mapped || mapped === profile.sourcePath) return profile;
                        mappedCount++;
                        return {...profile, sourcePath: mapped};
                    });
                    if (!mappedCount) return;
                    result.pathsUpdated += mappedCount;
                    const mapped: AudioPostProcessProfileConfig = normalizePostProcessProfileConfig({...config, profiles, selected: config.selected});
                    const synced = await syncPostProcessProfileNotes(mapped);
                    pushUnread(result, "postprocess", synced.unread);
                    if (synced.changed) result.cached++;
                    await savePostProcessProfileConfig(plugin, synced.config);
                    result.stores.push("audio-postprocess-profiles.json");
                    return;
                }
                if (store === "participants") {
                    const settings = await loadAudioParticipantSettings(plugin);
                    let mappedCount = 0;
                    const profiles = settings.profiles.map(profile => {
                        if (!profile.sourcePath) return profile;
                        const mapped = remapProfileSourcePath(profile.sourcePath, oldPath, newPath);
                        if (!mapped || mapped === profile.sourcePath) return profile;
                        mappedCount++;
                        return {...profile, sourcePath: mapped};
                    });
                    if (!mappedCount) return;
                    result.pathsUpdated += mappedCount;
                    const mapped: AudioParticipantSettings = normalizeAudioParticipantSettings({...settings, profiles});
                    const synced = await syncParticipantProfileNotes(mapped);
                    pushUnread(result, "participants", synced.unread);
                    if (synced.changed) result.cached++;
                    await saveAudioParticipantSettings(plugin, synced.settings);
                    result.stores.push("audio-participants.json");
                    return;
                }
                if (store === "dictionary") {
                    const settings = await loadAudioTranscribeSettings(plugin);
                    if (!settings.dictionaryNotePath) return;
                    const mappedPath = remapProfileSourcePath(settings.dictionaryNotePath, oldPath, newPath);
                    if (!mappedPath || mappedPath === settings.dictionaryNotePath) return;
                    result.pathsUpdated++;
                    const mapped: AudioTranscribeSettings = normalizeAudioTranscribeSettings({
                        ...settings,
                        dictionaryNotePath: mappedPath,
                    });
                    const synced = await syncTranscriptionDictionaryNote(mapped);
                    if (synced.unread) result.unread.push(`transcribe:${synced.unread}`);
                    if (synced.changed) result.cached++;
                    await saveAudioTranscribeSettings(plugin, synced.settings);
                    result.stores.push("audio-transcribe.json");
                }
            } catch (e) {
                console.warn(`[audio-profile-sync] ${store} 路径迁移失败`, e);
            }
        });
        uniqueStores(result);
        return result;
    });
}