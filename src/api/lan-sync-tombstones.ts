// 局域网同步删除墓碑。
//
// 对端离线时被删除的文件，如果只靠基线，离线设备重新上线后可能把旧文件
// 当成「本地新增」再推回来。墓碑记录「某任务某路径在什么时候被删除」，
// 30 天内拒绝旧内容复活；用户在删除后重新创建同名文件（mtime 更新）时，
// 墓碑自动失效，不会阻止正常编辑。
import type {Plugin} from "siyuan";
import {loadLocalStateTextMigrated, saveLocalStateJson} from "../utils/local-state";

export const LAN_TOMBSTONES_STORE = "lan-sync-tombstones.json";
export const LAN_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STORE_VERSION = 1;
const MAX_PER_TASK = 5000;

interface StoredTombstone {
    deletedAt: number;
    by?: string;
}

interface TombstoneStore {
    version: number;
    /** taskId → 相对路径 → 删除时间 */
    tasks: Record<string, Record<string, StoredTombstone>>;
}

let cache: TombstoneStore | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savePlugin: Plugin | null = null;
let saveChain: Promise<void> = Promise.resolve();

function emptyStore(): TombstoneStore {
    return {version: STORE_VERSION, tasks: {}};
}

function prune(store: TombstoneStore, now = Date.now()): void {
    const cutoff = now - LAN_TOMBSTONE_TTL_MS;
    for (const [taskId, paths] of Object.entries(store.tasks)) {
        let count = 0;
        for (const [rel, entry] of Object.entries(paths)) {
            if (!entry || !Number.isFinite(entry.deletedAt) || entry.deletedAt < cutoff) {
                delete paths[rel];
                continue;
            }
            count++;
        }
        if (count === 0) delete store.tasks[taskId];
        else if (count > MAX_PER_TASK) {
            // 只保留最新的 MAX_PER_TASK 条，避免批量删除把配置文件撑爆
            const sorted = Object.entries(paths).sort((a, b) => b[1].deletedAt - a[1].deletedAt);
            store.tasks[taskId] = Object.fromEntries(sorted.slice(0, MAX_PER_TASK));
        }
    }
}

async function load(plugin: Plugin): Promise<TombstoneStore> {
    if (cache) return cache;
    try {
        const raw = await loadLocalStateTextMigrated(plugin, LAN_TOMBSTONES_STORE);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!parsed || Number(parsed.version) !== STORE_VERSION || !parsed.tasks || typeof parsed.tasks !== "object") {
            cache = emptyStore();
            return cache;
        }
        cache = emptyStore();
        for (const [taskId, paths] of Object.entries(parsed.tasks as Record<string, any>)) {
            if (!taskId || !paths || typeof paths !== "object") continue;
            const out: Record<string, StoredTombstone> = {};
            for (const [rel, entry] of Object.entries(paths as Record<string, any>)) {
                const deletedAt = Number(entry?.deletedAt ?? entry);
                if (!rel || !Number.isFinite(deletedAt)) continue;
                out[rel] = {deletedAt, ...(entry?.by ? {by: String(entry.by)} : {})};
            }
            if (Object.keys(out).length) cache.tasks[taskId] = out;
        }
        prune(cache);
        return cache;
    } catch {
        cache = emptyStore();
        return cache;
    }
}

function scheduleSave(plugin: Plugin): void {
    savePlugin = plugin;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void flushLanTombstones();
    }, 900);
}

export async function flushLanTombstones(): Promise<void> {
    if (!savePlugin || !cache) return;
    const plugin = savePlugin;
    const store = cache;
    saveChain = saveChain.then(async () => {
        try {
            await saveLocalStateJson(LAN_TOMBSTONES_STORE, JSON.stringify(store));
        } catch (e) {
            console.warn("[siyuan-file-editor] 保存删除墓碑失败:", e);
        }
    });
    await saveChain;
}

/** 记录删除；同一路径只保留最新时间。 */
export async function addLanTombstone(
    plugin: Plugin,
    taskId: string,
    rel: string,
    deletedAt = Date.now(),
    by?: string,
): Promise<void> {
    if (!taskId || !rel) return;
    const store = await load(plugin);
    const paths = store.tasks[taskId] || (store.tasks[taskId] = {});
    const current = paths[rel];
    if (current && current.deletedAt >= deletedAt) return;
    paths[rel] = {deletedAt, ...(by ? {by} : {})};
    prune(store);
    scheduleSave(plugin);
}

/** 该路径的删除时间；不存在或已过期返回 undefined。 */
export async function getLanTombstone(plugin: Plugin, taskId: string, rel: string): Promise<number | undefined> {
    const store = await load(plugin);
    const entry = store.tasks[taskId]?.[rel];
    if (!entry) return undefined;
    if (entry.deletedAt < Date.now() - LAN_TOMBSTONE_TTL_MS) {
        delete store.tasks[taskId][rel];
        scheduleSave(plugin);
        return undefined;
    }
    return entry.deletedAt;
}

/** 文件被重新创建/更新后撤销墓碑。 */
export async function clearLanTombstone(plugin: Plugin, taskId: string, rel: string): Promise<void> {
    const store = await load(plugin);
    const paths = store.tasks[taskId];
    if (!paths || !paths[rel]) return;
    delete paths[rel];
    if (Object.keys(paths).length === 0) delete store.tasks[taskId];
    scheduleSave(plugin);
}

export interface LanTombstoneEntry {
    taskId: string;
    rel: string;
    deletedAt: number;
    by?: string;
}

export async function listLanTombstones(plugin: Plugin, taskId?: string): Promise<LanTombstoneEntry[]> {
    const store = await load(plugin);
    prune(store);
    const out: LanTombstoneEntry[] = [];
    for (const [id, paths] of Object.entries(store.tasks)) {
        if (taskId && id !== taskId) continue;
        for (const [rel, entry] of Object.entries(paths)) {
            out.push({taskId: id, rel, deletedAt: entry.deletedAt, ...(entry.by ? {by: entry.by} : {})});
        }
    }
    return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

export async function clearLanTombstones(plugin: Plugin): Promise<void> {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    await saveChain;
    cache = emptyStore();
    savePlugin = plugin;
    await saveLocalStateJson(LAN_TOMBSTONES_STORE, JSON.stringify(cache));
}
