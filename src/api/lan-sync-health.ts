// 局域网同步文件夹健康状态缓存（参考 Syncthing FolderConfiguration.CheckPath / 9f7b4d410）。
//
// 健康检查独立于同步运行态：即使任务暂停或两侧已一致，也会按周期检查本端目录/标记，
// 并把错误通过侧栏徽标、展开详情与诊断报告暴露出来。状态保存在 localStorage,
// 多窗口共享（storage 事件）且刷新页面后仍能立刻显示上次检查结果。
import type {Plugin} from "siyuan";
import {checkLanFolderHealth, parseLanSyncTasks, type LanFolderHealthResult, type LanFolderHealthState} from "./lan-sync";

export type LanSyncHealthState = LanFolderHealthResult;

export const LAN_SYNC_HEALTH_EVENT = "syfe-lan-sync-health";
export const LAN_SYNC_HEALTH_KEY = "syfe-lan-sync-health-states";

const REFRESH_INTERVAL_MS = 25000;

let cache: Record<string, LanSyncHealthState> | null = null;
let lastRefreshAt = 0;
let refreshInFlight: Promise<Record<string, LanSyncHealthState>> | null = null;

function readStorage(): Record<string, LanSyncHealthState> {
    const out: Record<string, LanSyncHealthState> = {};
    try {
        if (typeof localStorage === "undefined") return out;
        const raw = localStorage.getItem(LAN_SYNC_HEALTH_KEY);
        if (!raw) return out;
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object" || Array.isArray(data)) return out;
        for (const [id, value] of Object.entries<any>(data)) {
            if (!value || typeof value !== "object") continue;
            const state = String(value.state || "error");
            const allowed: LanFolderHealthState[] = ["ok", "path-missing", "path-not-directory", "marker-missing", "error"];
            out[id] = {
                taskId: id,
                state: allowed.includes(state as LanFolderHealthState) ? state as LanFolderHealthState : "error",
                ok: value.ok === true && state === "ok",
                ...(value.error ? {error: String(value.error)} : {}),
                root: String(value.root || ""),
                markerName: String(value.markerName || ".stfolder"),
                checkedAt: Number(value.checkedAt) || 0,
            };
        }
    } catch {
        // 坏数据当没有缓存
    }
    return out;
}

function ensureLoaded(): Record<string, LanSyncHealthState> {
    if (!cache) cache = readStorage();
    return cache;
}

export function getLanFolderHealthStates(): Record<string, LanSyncHealthState> {
    return {...ensureLoaded()};
}

export function getLanFolderHealth(taskId: string): LanSyncHealthState | undefined {
    return ensureLoaded()[taskId];
}

/** 中文标签：用于徽标/界面在未带 error 文本时兜底。 */
export function lanFolderHealthLabel(state: string): string {
    if (state === "path-missing") return "本端同步目录不存在或未挂载";
    if (state === "path-not-directory") return "本端同步路径不是文件夹";
    if (state === "marker-missing") return "文件夹标记缺失";
    if (state === "error") return "文件夹检查失败";
    return "正常";
}

function publish(next: Record<string, LanSyncHealthState>): Record<string, LanSyncHealthState> {
    cache = next;
    try {
        if (typeof localStorage !== "undefined") localStorage.setItem(LAN_SYNC_HEALTH_KEY, JSON.stringify(next));
    } catch { /* localStorage 不可用时只保留内存态 */ }
    try {
        if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(LAN_SYNC_HEALTH_EVENT, {detail: {states: {...next}}}));
    } catch { /* 非浏览器环境忽略 */ }
    return {...next};
}

/**
 * 检查所有任务（或传入的任务列表）的文件夹健康并更新缓存。
 * force=false 时 25 秒内不重复执行（自动同步轮询每 15 秒调用一次）。
 */
export async function refreshLanFolderHealth(
    plugin: Plugin & {config?: any},
    opts?: {force?: boolean; tasks?: any[]},
): Promise<Record<string, LanSyncHealthState>> {
    const now = Date.now();
    if (!opts?.force && now - lastRefreshAt < REFRESH_INTERVAL_MS) return getLanFolderHealthStates();
    if (refreshInFlight) {
        if (!opts?.force) return refreshInFlight;
        try { await refreshInFlight; } catch { /* 忽略上一轮错误 */ }
    }
    const run = (async () => {
        const tasks = Array.isArray(opts?.tasks) ? opts!.tasks! : parseLanSyncTasks(plugin?.config?.lanSyncTasks);
        const next: Record<string, LanSyncHealthState> = {};
        for (const task of tasks) {
            if (!task?.id) continue;
            try {
                next[task.id] = await checkLanFolderHealth(plugin as any, task);
            } catch (e) {
                next[task.id] = {
                    taskId: task.id,
                    state: "error",
                    ok: false,
                    error: String((e as Error)?.message || e),
                    root: "",
                    markerName: ".stfolder",
                    checkedAt: Date.now(),
                };
            }
        }
        lastRefreshAt = Date.now();
        return publish(next);
    })();
    refreshInFlight = run;
    try {
        return await run;
    } finally {
        if (refreshInFlight === run) refreshInFlight = null;
    }
}

/** 自动同步轮询里的节流入口：即使没有可同步任务也要检查（并清理已删除任务的状态）。 */
export async function maybeRefreshLanFolderHealth(
    plugin: Plugin & {config?: any},
    tasks?: any[],
    force = false,
): Promise<Record<string, LanSyncHealthState>> {
    return refreshLanFolderHealth(plugin, {force, tasks});
}

/** 清空健康状态缓存（测试清理/插件卸载后重置用）。 */
export function clearLanFolderHealth(): void {
    cache = {};
    lastRefreshAt = 0;
    try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(LAN_SYNC_HEALTH_KEY);
    } catch { /* 忽略 */ }
}