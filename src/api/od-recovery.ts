// OneDrive 同步回收站(本设备删除记录簿)。
//
// OneDrive 官方没有「列回收站」API,恢复只能靠 driveItem id —— 这个 id 只在
// 删除发生的那一刻在手里。因此每次引擎成功删除云端文件,就把 id/路径/时刻
// 记到本机插件数据里,供「同步回收站」按 id 调 POST /items/{id}/restore。
// 官方回收站保留约 30 天,记录簿同窗口;过期记录在读/写时自动裁掉。
import type {Plugin} from "siyuan";
import {getOneDriveConfig, odRestoreItem} from "./onedrive";
import {joinPath} from "../utils/path";
import {OD_PREFIX} from "../utils/onedrive-path";
import {loadLocalStateTextMigrated, saveLocalStateJson} from "../utils/local-state";

export const OD_RECOVERY_STORE = "od-sync-deletions.json";
export const OD_RECOVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STORE_VERSION = 1;

export interface OdDeletionEntry {
    /** OneDrive driveItem id,恢复的唯一入口 */
    remoteId: string;
    /** 删除时的云端虚拟路径(onedrive:///...) */
    path: string;
    /** 任务内相对路径 */
    rel: string;
    taskId: string;
    taskName: string;
    deletedAt: number;
    kind: "file" | "folder";
    /** 删除时的 OneDrive 账号,换号后不展示旧账号记录 */
    account?: string;
}

interface OdDeletionStore {
    version: number;
    entries: OdDeletionEntry[];
}

export interface OdDeletionInput {
    rel: string;
    remoteId: string;
    kind?: "file" | "folder";
}

function emptyStore(): OdDeletionStore {
    return {version: STORE_VERSION, entries: []};
}

function normalizeEntry(raw: any): OdDeletionEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const remoteId = String(raw.remoteId || "");
    const rel = String(raw.rel || "");
    const path = String(raw.path || "");
    const deletedAt = Number(raw.deletedAt);
    if (!remoteId || !path || !Number.isFinite(deletedAt)) return null;
    return {
        remoteId,
        path,
        rel,
        taskId: String(raw.taskId || ""),
        taskName: String(raw.taskName || ""),
        deletedAt,
        kind: raw.kind === "folder" ? "folder" : "file",
        ...(raw.account ? {account: String(raw.account)} : {}),
    };
}

async function loadStore(plugin: Plugin): Promise<OdDeletionStore> {
    try {
        const raw = await loadLocalStateTextMigrated(plugin, OD_RECOVERY_STORE);
        if (!raw) return emptyStore();
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!parsed || Number(parsed.version) !== STORE_VERSION || !Array.isArray(parsed.entries)) {
            return emptyStore();
        }
        const entries: OdDeletionEntry[] = [];
        for (const it of parsed.entries) {
            const e = normalizeEntry(it);
            if (e) entries.push(e);
        }
        return {version: STORE_VERSION, entries};
    } catch (e) {
        console.warn("[siyuan-file-editor] 读取 OneDrive 删除记录失败:", e);
        return emptyStore();
    }
}

async function saveStore(plugin: Plugin, store: OdDeletionStore): Promise<void> {
    try {
        await saveLocalStateJson(OD_RECOVERY_STORE, JSON.stringify(store));
    } catch (e) {
        console.warn("[siyuan-file-editor] 保存 OneDrive 删除记录失败:", e);
    }
}

function prune(store: OdDeletionStore, now = Date.now()): {store: OdDeletionStore; changed: boolean} {
    const cutoff = now - OD_RECOVERY_RETENTION_MS;
    const entries = store.entries.filter(e => e.deletedAt >= cutoff);
    if (entries.length === store.entries.length) return {store, changed: false};
    return {store: {version: STORE_VERSION, entries}, changed: true};
}

function taskRemotePath(remotePath: string, rel: string): string {
    const raw = String(remotePath || "").trim();
    const base = raw === OD_PREFIX || raw === `${OD_PREFIX}/` ? OD_PREFIX : raw.replace(/\/+$/, "");
    return joinPath(base || OD_PREFIX, rel);
}

/** 一次同步结束时批量写记录:同一 remoteId 覆盖旧记录,避免逐文件重写整个 JSON。 */
export async function recordOdDeletions(
    plugin: Plugin,
    task: {id: string; name?: string; remotePath: string},
    items: OdDeletionInput[],
    now = Date.now(),
): Promise<void> {
    if (!items.length) return;
    const loaded = await loadStore(plugin);
    const pruned = prune(loaded, now);
    const map = new Map(pruned.store.entries.map(e => [e.remoteId, e]));
    const account = getOneDriveConfig().account || "";
    for (const it of items) {
        const remoteId = String(it.remoteId || "");
        if (!remoteId) continue;
        map.set(remoteId, {
            remoteId,
            path: taskRemotePath(task.remotePath, it.rel),
            rel: it.rel,
            taskId: task.id,
            taskName: task.name || task.id,
            deletedAt: now,
            kind: it.kind === "folder" ? "folder" : "file",
            ...(account ? {account} : {}),
        });
    }
    await saveStore(plugin, {version: STORE_VERSION, entries: [...map.values()]});
}

/** 当前账号可见、未过期的删除记录,按删除时间倒序。 */
export async function listOdDeletions(plugin: Plugin): Promise<OdDeletionEntry[]> {
    const loaded = await loadStore(plugin);
    const pruned = prune(loaded);
    if (pruned.changed) await saveStore(plugin, pruned.store);
    const account = getOneDriveConfig().account || "";
    return pruned.store.entries
        .filter(e => !e.account || !account || e.account === account)
        .sort((a, b) => b.deletedAt - a.deletedAt);
}

export async function removeOdDeletion(plugin: Plugin, remoteId: string): Promise<void> {
    const loaded = await loadStore(plugin);
    const entries = loaded.entries.filter(e => e.remoteId !== remoteId);
    await saveStore(plugin, {version: STORE_VERSION, entries});
}

export async function clearOdDeletions(plugin: Plugin): Promise<void> {
    await saveStore(plugin, emptyStore());
}

/** 从 OneDrive 回收站恢复一项;成功后才移除本机记录。 */
export async function restoreOdDeletion(plugin: Plugin, entry: OdDeletionEntry): Promise<void> {
    const account = getOneDriveConfig().account || "";
    if (entry.account && account && entry.account !== account) {
        throw new Error(`该记录属于账号 ${entry.account},请先切换回原账号`);
    }
    await odRestoreItem(entry.remoteId);
    await removeOdDeletion(plugin, entry.remoteId);
}

/** 记录剩余天数(0 = 今天到期),UI 用。 */
export function odRecoveryDaysLeft(entry: OdDeletionEntry, now = Date.now()): number {
    return Math.max(0, Math.ceil((entry.deletedAt + OD_RECOVERY_RETENTION_MS - now) / 86_400_000));
}
