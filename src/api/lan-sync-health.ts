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
let healthEpoch = 0;

/**
 * 0.6.1074：文件夹健康刷新代次与清理作废计划。非强制刷新在已有在途任务时加入同一 Promise；
 * 强制刷新或清理后重新刷新会立即开启新代次并作废旧代，旧代检查结果不得发布或覆盖新状态，
 * 旧代收尾也不得清空新代在途引用；clear 递增代次、分离在途引用并重置缓存与节流时间。
 */
export interface LanHealthRefreshPlan {
    proceed: boolean;
    joinExisting: boolean;
    startRun: boolean;
    newToken: boolean;
    supersedeOld: boolean;
    continueRun: boolean;
    abandonRun: boolean;
    publish: boolean;
    updateLastRefresh: boolean;
    clearInFlight: boolean;
    keepCurrentInFlight: boolean;
    invalidate: boolean;
    detachInFlight: boolean;
    resetCache: boolean;
    resetLastRefresh: boolean;
}
export type LanHealthRefreshPhase = "begin" | "after-check" | "publish" | "finish" | "clear";
export function lanHealthRefreshLifecyclePlan(force: boolean, inFlight: boolean, current: boolean, phase: LanHealthRefreshPhase): LanHealthRefreshPlan {
    const off: LanHealthRefreshPlan = {proceed: false, joinExisting: false, startRun: false, newToken: false, supersedeOld: false, continueRun: false, abandonRun: false, publish: false, updateLastRefresh: false, clearInFlight: false, keepCurrentInFlight: false, invalidate: false, detachInFlight: false, resetCache: false, resetLastRefresh: false};
    const known: LanHealthRefreshPhase[] = ["begin", "after-check", "publish", "finish", "clear"];
    if (!known.includes(phase)) return off;
    if (phase === "begin") {
        if (inFlight && !force) return {...off, joinExisting: true};
        return {...off, proceed: true, startRun: true, newToken: true, supersedeOld: inFlight && force};
    }
    if (phase === "after-check") return current ? {...off, proceed: true, continueRun: true} : {...off, abandonRun: true};
    if (phase === "publish") return current ? {...off, proceed: true, publish: true, updateLastRefresh: true} : {...off, keepCurrentInFlight: true};
    if (phase === "finish") {
        if (!current) return {...off, keepCurrentInFlight: true};
        return {...off, proceed: true, clearInFlight: true};
    }
    return {...off, proceed: true, invalidate: true, detachInFlight: true, resetCache: true, resetLastRefresh: true};
}

/** 测试用：0.6.1074 文件夹健康刷新代次与清理作废门控（8 项）。 */
export function lanHealthRefreshLifecycle1074ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanHealthRefreshLifecyclePlan;
    const start = p(false, false, true, "begin");
    const join = p(false, true, true, "begin");
    const force = p(true, true, true, "begin");
    const cont = p(false, false, true, "after-check");
    const abandon = p(false, false, false, "after-check");
    const pub = p(false, false, true, "publish");
    const stalePub = p(false, false, false, "publish");
    const finOwn = p(false, false, true, "finish");
    const finStale = p(false, false, false, "finish");
    const clear = p(false, true, false, "clear");
    const unk = p(false, false, true, "unknown" as LanHealthRefreshPhase);
    const off = (x: LanHealthRefreshPlan): boolean => !x.proceed && !x.joinExisting && !x.startRun && !x.newToken && !x.supersedeOld && !x.continueRun && !x.abandonRun && !x.publish && !x.updateLastRefresh && !x.clearInFlight && !x.keepCurrentInFlight && !x.invalidate && !x.detachInFlight && !x.resetCache && !x.resetLastRefresh;
    const checks = [
        {name: "无在途健康检查时非强制刷新开启新代次执行", pass: start.proceed === true && start.startRun === true && start.newToken === true && start.supersedeOld === false && start.joinExisting === false},
        {name: "已有在途健康检查时非强制刷新加入同一 Promise 不启动新代次", pass: join.joinExisting === true && join.startRun === false && join.newToken === false && join.proceed === false},
        {name: "已有在途健康检查时强制刷新立即开启新代次并作废旧代", pass: force.proceed === true && force.startRun === true && force.newToken === true && force.supersedeOld === true && force.joinExisting === false},
        {name: "每项检查返回后当前代继续循环而旧代立即放弃剩余任务", pass: cont.proceed === true && cont.continueRun === true && cont.abandonRun === false && abandon.abandonRun === true && abandon.continueRun === false},
        {name: "仅当前代允许发布健康状态与更新节流时间，旧代不得发布", pass: pub.proceed === true && pub.publish === true && pub.updateLastRefresh === true && stalePub.publish === false && stalePub.updateLastRefresh === false && stalePub.keepCurrentInFlight === true},
        {name: "收尾仅当前代清空在途引用，旧代不得清新代引用", pass: finOwn.proceed === true && finOwn.clearInFlight === true && finStale.clearInFlight === false && finStale.keepCurrentInFlight === true},
        {name: "清理健康状态递增代次分离在途引用并重置缓存与节流时间", pass: clear.invalidate === true && clear.detachInFlight === true && clear.resetCache === true && clear.resetLastRefresh === true && clear.publish === false},
        {name: "未知计划阶段一律拒绝全部动作", pass: off(unk)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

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
    const force = opts?.force === true;
    const begin = lanHealthRefreshLifecyclePlan(force, !!refreshInFlight, true, "begin");
    if (begin.joinExisting && refreshInFlight) return refreshInFlight;
    if (!begin.proceed || !begin.startRun) return getLanFolderHealthStates();
    const token = begin.newToken ? ++healthEpoch : healthEpoch;
    let run: Promise<Record<string, LanSyncHealthState>> | null = null;
    run = (async () => {
        try {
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
                const after = lanHealthRefreshLifecyclePlan(false, false, token === healthEpoch, "after-check");
                if (!after.continueRun) return getLanFolderHealthStates();
            }
            const pub = lanHealthRefreshLifecyclePlan(false, false, token === healthEpoch, "publish");
            if (pub.publish) {
                if (pub.updateLastRefresh) lastRefreshAt = Date.now();
                return publish(next);
            }
            return getLanFolderHealthStates();
        } finally {
            const fin = lanHealthRefreshLifecyclePlan(false, false, token === healthEpoch && refreshInFlight === run, "finish");
            if (fin.clearInFlight) refreshInFlight = null;
        }
    })();
    refreshInFlight = run;
    return await run;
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
    const plan = lanHealthRefreshLifecyclePlan(false, !!refreshInFlight, false, "clear");
    if (plan.invalidate) healthEpoch++;
    if (plan.detachInFlight) refreshInFlight = null;
    if (plan.resetCache) cache = {};
    if (plan.resetLastRefresh) lastRefreshAt = 0;
    try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(LAN_SYNC_HEALTH_KEY);
    } catch { /* 忽略 */ }
}