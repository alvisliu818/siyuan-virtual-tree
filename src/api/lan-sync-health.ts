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

interface LanHealthSharedRuntimeState {
    cache: Record<string, LanSyncHealthState> | null;
    lastRefreshAt: number;
    refreshInFlight: Promise<Record<string, LanSyncHealthState>> | null;
    healthEpoch: number;
}

/**
 * 0.6.1119：文件夹健康状态缓存、节流时间、在途刷新 Promise 与刷新代次共享运行时生命周期计划。
 * 热更新后新旧 bundle 共用同一份健康缓存、同一节流时间与同一条在途刷新；非强制刷新加入共享在途 Promise，强制刷新递增共享代次作废旧代；旧代检查返回后不得继续循环、不得发布健康状态或更新节流时间，收尾也不得清空新代在途引用；清理递增共享代次、分离共享在途引用并重置共享缓存与节流时间。
 */
export type LanHealthSharedRuntimePhase = "init-existing" | "init-new" | "begin-idle" | "begin-join" | "begin-force" | "check" | "publish" | "finish" | "clear";
export interface LanHealthSharedRuntimePlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    joinExisting: boolean;
    startRun: boolean;
    newToken: boolean;
    supersedeOld: boolean;
    recordInflight: boolean;
    allowCheck: boolean;
    commitPublish: boolean;
    updateSharedLastRefresh: boolean;
    clearInflight: boolean;
    keepCurrentInflight: boolean;
    invalidateToken: boolean;
    detachInflight: boolean;
    resetCache: boolean;
    resetLastRefresh: boolean;
}
export function lanHealthSharedRuntimeLifecyclePlan(sharedValid: boolean, current: boolean, phase: LanHealthSharedRuntimePhase): LanHealthSharedRuntimePlan {
    const off: LanHealthSharedRuntimePlan = {proceed: false, reuseShared: false, createShared: false, joinExisting: false, startRun: false, newToken: false, supersedeOld: false, recordInflight: false, allowCheck: false, commitPublish: false, updateSharedLastRefresh: false, clearInflight: false, keepCurrentInflight: false, invalidateToken: false, detachInflight: false, resetCache: false, resetLastRefresh: false};
    const known: LanHealthSharedRuntimePhase[] = ["init-existing", "init-new", "begin-idle", "begin-join", "begin-force", "check", "publish", "finish", "clear"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "begin-idle") return {...off, proceed: true, startRun: true, newToken: true, recordInflight: true};
    if (phase === "begin-join") return {...off, proceed: true, joinExisting: true};
    if (phase === "begin-force") return {...off, proceed: true, startRun: true, newToken: true, supersedeOld: true, recordInflight: true};
    if (phase === "check") return current === true ? {...off, proceed: true, allowCheck: true} : off;
    if (phase === "publish") return current === true ? {...off, proceed: true, commitPublish: true, updateSharedLastRefresh: true} : {...off, keepCurrentInflight: true};
    if (phase === "finish") return current === true ? {...off, proceed: true, clearInflight: true} : {...off, keepCurrentInflight: true};
    return {...off, proceed: true, invalidateToken: true, detachInflight: true, resetCache: true, resetLastRefresh: true};
}
export function lanHealthSharedRuntimeLifecycle1119ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanHealthSharedRuntimeLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, true, "init-new");
    const idle = p(true, true, "begin-idle");
    const idleInvalid = p(false, true, "begin-idle");
    const join = p(true, true, "begin-join");
    const force = p(true, true, "begin-force");
    const chk = p(true, true, "check");
    const staleChk = p(true, false, "check");
    const pub = p(true, true, "publish");
    const stalePub = p(true, false, "publish");
    const fin = p(true, true, "finish");
    const staleFin = p(true, false, "finish");
    const clear = p(true, true, "clear");
    const clearInvalid = p(false, true, "clear");
    const unknown = p(true, true, "unknown" as LanHealthSharedRuntimePhase);
    const off = (x: LanHealthSharedRuntimePlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.joinExisting === false && x.startRun === false && x.newToken === false && x.supersedeOld === false && x.recordInflight === false && x.allowCheck === false && x.commitPublish === false && x.updateSharedLastRefresh === false && x.clearInflight === false && x.keepCurrentInflight === false && x.invalidateToken === false && x.detachInflight === false && x.resetCache === false && x.resetLastRefresh === false;
    const checks = [
        {name: "初始化发现已有有效共享健康运行时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享健康运行时创建共享缓存节流在途与代次状态", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "无在途共享刷新时开启新代次并登记共享在途，无效共享拒绝", pass: idle.proceed === true && idle.startRun === true && idle.newToken === true && idle.recordInflight === true && idle.joinExisting === false && idle.supersedeOld === false && off(idleInvalid)},
        {name: "已有共享在途刷新时非强制刷新加入同一共享 Promise", pass: join.proceed === true && join.joinExisting === true && join.startRun === false && join.newToken === false && join.recordInflight === false},
        {name: "已有共享在途刷新时强制刷新开启新共享代次并作废旧代", pass: force.proceed === true && force.startRun === true && force.newToken === true && force.supersedeOld === true && force.recordInflight === true && force.joinExisting === false},
        {name: "每项健康检查返回后仅共享当前代允许继续循环，旧代拒绝继续", pass: chk.proceed === true && chk.allowCheck === true && staleChk.allowCheck === false && staleChk.proceed === false},
        {name: "仅共享当前代允许发布健康状态并更新共享节流时间，旧代不得发布且保留当前在途", pass: pub.proceed === true && pub.commitPublish === true && pub.updateSharedLastRefresh === true && stalePub.commitPublish === false && stalePub.updateSharedLastRefresh === false && stalePub.keepCurrentInflight === true},
        {name: "收尾仅共享当前代清空在途引用，旧代保留当前在途；清理递增共享代次分离在途并重置共享缓存与节流时间，无效共享与未知阶段拒绝全部动作", pass: fin.proceed === true && fin.clearInflight === true && staleFin.clearInflight === false && staleFin.keepCurrentInflight === true && clear.proceed === true && clear.invalidateToken === true && clear.detachInflight === true && clear.resetCache === true && clear.resetLastRefresh === true && off(clearInvalid) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
const lanHealthSharedRuntimeFallback: LanHealthSharedRuntimeState = {cache: null, lastRefreshAt: 0, refreshInFlight: null, healthEpoch: 0};
export function lanHealthSharedRuntime(): LanHealthSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanHealthSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && typeof existing.healthEpoch === "number" && typeof existing.lastRefreshAt === "number");
        const init = lanHealthSharedRuntimeLifecyclePlan(valid, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanHealthSharedRuntimeState;
        if (init.createShared) {
            const created: LanHealthSharedRuntimeState = {cache: null, lastRefreshAt: 0, refreshInFlight: null, healthEpoch: 0};
            g.__syfeLanHealthSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanHealthSharedRuntimeFallback;
}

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
    const rt = lanHealthSharedRuntime();
    if (!rt.cache) rt.cache = readStorage();
    return rt.cache;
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
    const rt = lanHealthSharedRuntime();
    rt.cache = next;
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
    const rt = lanHealthSharedRuntime();
    const now = Date.now();
    if (!opts?.force && now - rt.lastRefreshAt < REFRESH_INTERVAL_MS) return getLanFolderHealthStates();
    const force = opts?.force === true;
    const begin = lanHealthRefreshLifecyclePlan(force, !!rt.refreshInFlight, true, "begin");
    if (begin.joinExisting && rt.refreshInFlight) return rt.refreshInFlight;
    if (!begin.proceed || !begin.startRun) return getLanFolderHealthStates();
    const sharedBegin = lanHealthSharedRuntimeLifecyclePlan(true, true, begin.supersedeOld ? "begin-force" : "begin-idle");
    if (!sharedBegin.proceed || !sharedBegin.startRun || !sharedBegin.recordInflight) return getLanFolderHealthStates();
    const token = begin.newToken && sharedBegin.newToken ? ++rt.healthEpoch : rt.healthEpoch;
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
                const current = token === rt.healthEpoch;
                const sharedCheck = lanHealthSharedRuntimeLifecyclePlan(true, current, "check");
                const after = lanHealthRefreshLifecyclePlan(false, false, current && sharedCheck.allowCheck, "after-check");
                if (!after.continueRun || !sharedCheck.allowCheck) return getLanFolderHealthStates();
            }
            const current = token === rt.healthEpoch;
            const sharedPub = lanHealthSharedRuntimeLifecyclePlan(true, current, "publish");
            const pub = lanHealthRefreshLifecyclePlan(false, false, current && sharedPub.commitPublish, "publish");
            if (pub.publish && sharedPub.proceed && sharedPub.commitPublish) {
                if (pub.updateLastRefresh && sharedPub.updateSharedLastRefresh) rt.lastRefreshAt = Date.now();
                return publish(next);
            }
            return getLanFolderHealthStates();
        } finally {
            const current = token === rt.healthEpoch && rt.refreshInFlight === run;
            const sharedFin = lanHealthSharedRuntimeLifecyclePlan(true, current, "finish");
            const fin = lanHealthRefreshLifecyclePlan(false, false, current && sharedFin.clearInflight, "finish");
            if (fin.clearInFlight && sharedFin.clearInflight) rt.refreshInFlight = null;
        }
    })();
    rt.refreshInFlight = run;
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
    const rt = lanHealthSharedRuntime();
    const sharedClear = lanHealthSharedRuntimeLifecyclePlan(true, true, "clear");
    const plan = lanHealthRefreshLifecyclePlan(false, !!rt.refreshInFlight, false, "clear");
    if (plan.invalidate && sharedClear.invalidateToken) rt.healthEpoch++;
    if (plan.detachInFlight && sharedClear.detachInflight) rt.refreshInFlight = null;
    if (plan.resetCache && sharedClear.resetCache) rt.cache = {};
    if (plan.resetLastRefresh && sharedClear.resetLastRefresh) rt.lastRefreshAt = 0;
    try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(LAN_SYNC_HEALTH_KEY);
    } catch { /* 忽略 */ }
}