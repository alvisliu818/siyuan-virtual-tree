// 局域网同步「已忽略的对端删除」标记。
//
// 任务开启「忽略其他端删除」后，对端删掉的文件不再跟随删除或覆盖本端，
// 而是在本机记一条标记：该路径已被对端删除。后续同步遇到带标记的路径时，
// 只保留本端文件、不自动传回对端（即使本端改过），直到：
//   1. 对端重新创建了这个文件 → 清除标记，恢复正常的三方比较/冲突流程；
//   2. 用户在「已忽略的对端删除」面板里强制同步过去/移除标记。
//
// 数据属于本机运行态（和基线/墓碑一样），放在库外 local-state，不参与官方同步；
// 这里不做跨进程常驻缓存：daemon 跑同步、渲染层管面板，每次读写都直接读盘，
// 避免两个进程各自缓存一份导致面板清了标记 daemon 还按旧标记跳过。
import type {Plugin} from "siyuan";
import {loadLocalStateTextMigrated, saveLocalStateJson} from "../utils/local-state";

export const LAN_IGNORED_DELETES_STORE = "lan-sync-ignored-deletes.json";
const STORE_VERSION = 1;
const MAX_PER_TASK = 20000;

export interface LanIgnoredRemoteDelete {
    taskId: string;
    /** 相对同步根的文件路径（/ 分隔） */
    path: string;
    /** 整目录被对端删除时记录所属目录，供管理面板按文件夹聚合展示 */
    dir?: string;
    markedAt: number;
    /** 标记时的对端标识（地址/共享根），换设备后仍能看出是哪个端删的 */
    remoteIdentity?: string;
    /** 对端展示名（如手机任务名或地址） */
    peerLabel?: string;
    /** 标记时本机目录 */
    localRoot?: string;
    /** 标记时的文件大小/修改时间，仅用于面板展示 */
    size?: number;
    localMtime?: number;
}

export interface LanIgnoredDeleteStore {
    version: number;
    /** taskId → 相对路径 → 标记 */
    tasks: Record<string, Record<string, LanIgnoredRemoteDelete>>;
}

function emptyStore(): LanIgnoredDeleteStore {
    return {version: STORE_VERSION, tasks: {}};
}

export function normalizeIgnoredDeleteRel(raw: unknown): string {
    return String(raw || "")
        .replace(/\\/g, "/")
        .replace(/^\.?\//, "")
        .replace(/\/{2,}/g, "/")
        .replace(/\/$/, "")
        .trim();
}

function normalizeEntry(taskId: string, rel: string, raw: any): LanIgnoredRemoteDelete | null {
    if (!taskId || !rel || !raw || typeof raw !== "object") return null;
    const markedAt = Number(raw.markedAt ?? raw.at ?? raw.deletedAt);
    if (!Number.isFinite(markedAt) || markedAt <= 0) return null;
    const dir = normalizeIgnoredDeleteRel(raw.dir);
    const size = Number(raw.size);
    const localMtime = Number(raw.localMtime);
    return {
        taskId,
        path: rel,
        ...(dir && rel.startsWith(dir + "/") ? {dir} : {}),
        markedAt,
        ...(raw.remoteIdentity ? {remoteIdentity: String(raw.remoteIdentity)} : {}),
        ...(raw.peerLabel ? {peerLabel: String(raw.peerLabel)} : {}),
        ...(raw.localRoot ? {localRoot: String(raw.localRoot)} : {}),
        ...(Number.isFinite(size) && size >= 0 ? {size} : {}),
        ...(Number.isFinite(localMtime) && localMtime > 0 ? {localMtime} : {}),
    };
}

function prune(store: LanIgnoredDeleteStore): void {
    for (const [taskId, paths] of Object.entries(store.tasks)) {
        const entries = Object.entries(paths);
        if (!entries.length) {
            delete store.tasks[taskId];
            continue;
        }
        if (entries.length <= MAX_PER_TASK) continue;
        entries.sort((a, b) => (b[1]?.markedAt || 0) - (a[1]?.markedAt || 0));
        store.tasks[taskId] = Object.fromEntries(entries.slice(0, MAX_PER_TASK));
    }
}

export async function loadLanIgnoredDeleteStore(plugin: Plugin): Promise<LanIgnoredDeleteStore> {
    const store = emptyStore();
    try {
        const raw = await loadLocalStateTextMigrated(plugin, LAN_IGNORED_DELETES_STORE);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!parsed || typeof parsed !== "object" || !parsed.tasks || typeof parsed.tasks !== "object") {
            return store;
        }
        for (const [taskId, paths] of Object.entries(parsed.tasks as Record<string, any>)) {
            if (!taskId || !paths || typeof paths !== "object") continue;
            const out: Record<string, LanIgnoredRemoteDelete> = {};
            for (const [rawRel, rawEntry] of Object.entries(paths as Record<string, any>)) {
                const rel = normalizeIgnoredDeleteRel(rawRel);
                const entry = normalizeEntry(taskId, rel, rawEntry);
                if (entry) out[rel] = entry;
            }
            if (Object.keys(out).length) store.tasks[taskId] = out;
        }
        prune(store);
    } catch {
        // 损坏/不存在都当空存储，不阻断同步
    }
    return store;
}

export async function saveLanIgnoredDeleteStore(plugin: Plugin, store: LanIgnoredDeleteStore): Promise<void> {
    prune(store);
    await saveLocalStateJson(LAN_IGNORED_DELETES_STORE, JSON.stringify({
        version: STORE_VERSION,
        tasks: store.tasks,
    }));
}

export async function listLanIgnoredDeletes(plugin: Plugin, taskId?: string): Promise<LanIgnoredRemoteDelete[]> {
    const store = await loadLanIgnoredDeleteStore(plugin);
    const out: LanIgnoredRemoteDelete[] = [];
    for (const [id, paths] of Object.entries(store.tasks)) {
        if (taskId && id !== taskId) continue;
        for (const entry of Object.values(paths)) out.push(entry);
    }
    return out.sort((a, b) => {
        const da = a.dir || "";
        const db = b.dir || "";
        if (da !== db) return da.localeCompare(db, "zh-CN");
        if (a.path !== b.path) return a.path.localeCompare(b.path, "zh-CN");
        return b.markedAt - a.markedAt;
    });
}

/** 移除指定标记；传 dir 时连同该文件夹分组下的全部路径一起移除。 */
export async function removeLanIgnoredDelete(
    plugin: Plugin,
    taskId: string,
    path: string,
    options?: {includeDir?: string},
): Promise<number> {
    const store = await loadLanIgnoredDeleteStore(plugin);
    const paths = store.tasks[taskId];
    if (!paths) return 0;
    let removed = 0;
    const rel = normalizeIgnoredDeleteRel(path);
    const dir = normalizeIgnoredDeleteRel(options?.includeDir);
    for (const key of Object.keys(paths)) {
        const hit = (rel && key === rel) || (dir && (key === dir || key.startsWith(dir + "/")));
        if (!hit) continue;
        delete paths[key];
        removed++;
    }
    if (!Object.keys(paths).length) delete store.tasks[taskId];
    if (removed > 0) await saveLanIgnoredDeleteStore(plugin, store);
    return removed;
}

export async function clearLanIgnoredDeletesForTask(plugin: Plugin, taskId: string): Promise<number> {
    const store = await loadLanIgnoredDeleteStore(plugin);
    const count = Object.keys(store.tasks[taskId] || {}).length;
    if (count > 0) {
        delete store.tasks[taskId];
        await saveLanIgnoredDeleteStore(plugin, store);
    }
    return count;
}

export async function clearAllLanIgnoredDeletes(plugin: Plugin): Promise<number> {
    const store = await loadLanIgnoredDeleteStore(plugin);
    let count = 0;
    for (const paths of Object.values(store.tasks)) count += Object.keys(paths).length;
    if (count > 0) await saveLanIgnoredDeleteStore(plugin, emptyStore());
    return count;
}