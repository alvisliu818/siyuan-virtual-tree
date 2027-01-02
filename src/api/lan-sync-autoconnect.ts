// 局域网同步「自动连接」。
//
// 目标:思源启动、电脑/手机切换 Wi-Fi 或热点、页面回到前台时,不需要手动点扫描/同步:
//   - 桌面端:按现有配置拉起/保持同步服务端,刷新本机链路 IP 并重播设备发现;
//   - 已配对设备:立即重连设备隧道,同时在后台按同令牌搜索对端并切换到新地址;
//   - 已有同步任务:换网后立刻尝试一轮,不等自动同步间隔计时(仍尊重暂停与 0=关闭)。
//
// 开关:`设置 → 局域网同步 → 自动连接局域网同步`(lanSyncAutoConnect,默认开)。
import type {Plugin} from "siyuan";
import {parseLanSyncTasks, isLanSyncServerRunning, startLanSyncServer, stopLanSyncServer, probeLanSyncServerListener, lanSyncServerPort} from "./lan-sync";
import {kickLanSyncAgentAutoSwitch, lanSyncAgentStatus, startLanSyncAgent} from "./lan-sync-agent";
import {
    getLanSyncState,
    isLanTaskRunning,
    refreshLanSyncTaskAddresses,
    startLanSyncLiveSync,
    triggerLanSyncAutoNow,
} from "./lan-sync-runtime";
import {effectiveAgentConfig, localAgentLink, localLanIPv4, parseLanLinks} from "../utils/lan-links";
import {resetLanAutoSwitchThrottle} from "../utils/lan-auto-switch";
import {isMobileFrontend} from "../utils/platform";
import {refreshLanDiscovery, restartLanDiscovery} from "./lan-sync-discovery";
import {recordLanSyncEvent} from "./lan-sync-events";

type PluginWithConfig = Plugin & {config: any};

export type LanAutoConnectStatus = "off" | "idle" | "connecting" | "connected" | "error";

interface AutoConnectState {
    enabled: boolean;
    status: LanAutoConnectStatus;
    reason: string;
    lastAt: number;
    error: string;
    network: string[];
}

let pluginRef: PluginWithConfig | null = null;
let running = false;
let pendingReason = "";
let lastSignature = "";
let lastPeriodicCheckAt = 0;
let lastNetworkTriggerAt = 0;
let lastServerAttemptAt = 0;
/**
 * 0.6.1151：自动连接服务端任务生命周期共享运行时计划。插件热更新/一键局域网更新后复用旧 bundle 的自动连接运行代次、
 * 启动/探测在途标志与所有权令牌，新 bundle 停止自动连接时递增共享代次、重置共享在途标志并作废旧令牌；
 * 已有共享在途任务时新任务跳过不重复启动探测，当前任务的 finally 才清理共享标志，旧任务 finally 不得清空新任务标志。
 */
export type LanAutoConnectLifecycleSharedPhase = "init-existing" | "init-new" | "stop" | "probe-skip" | "probe-begin" | "probe-finally-current" | "probe-finally-stale" | "start-skip" | "start-begin" | "start-finally-current" | "start-finally-stale";
export interface LanAutoConnectLifecycleSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    advanceEpoch: boolean;
    resetFlags: boolean;
    clearTokens: boolean;
    skip: boolean;
    setProbeFlag: boolean;
    setStartFlag: boolean;
    clearProbeFlag: boolean;
    clearStartFlag: boolean;
    ignore: boolean;
}
export function lanAutoConnectLifecycleSharedPlan(sharedValid: boolean, slotValid: boolean, phase: LanAutoConnectLifecycleSharedPhase): LanAutoConnectLifecycleSharedPlan {
    const off: LanAutoConnectLifecycleSharedPlan = {proceed: false, reuseShared: false, createShared: false, advanceEpoch: false, resetFlags: false, clearTokens: false, skip: false, setProbeFlag: false, setStartFlag: false, clearProbeFlag: false, clearStartFlag: false, ignore: false};
    const known: LanAutoConnectLifecycleSharedPhase[] = ["init-existing", "init-new", "stop", "probe-skip", "probe-begin", "probe-finally-current", "probe-finally-stale", "start-skip", "start-begin", "start-finally-current", "start-finally-stale"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "stop") return {...off, proceed: true, advanceEpoch: true, resetFlags: true, clearTokens: true};
    if (phase === "probe-skip") return slotValid === true ? {...off, proceed: true, skip: true} : off;
    if (phase === "probe-begin") return slotValid === false ? {...off, proceed: true, setProbeFlag: true} : off;
    if (phase === "probe-finally-current") return slotValid === true ? {...off, proceed: true, clearProbeFlag: true} : off;
    if (phase === "probe-finally-stale") return slotValid === false ? {...off, ignore: true} : off;
    if (phase === "start-skip") return slotValid === true ? {...off, proceed: true, skip: true} : off;
    if (phase === "start-begin") return slotValid === false ? {...off, proceed: true, setStartFlag: true} : off;
    if (phase === "start-finally-current") return slotValid === true ? {...off, proceed: true, clearStartFlag: true} : off;
    return slotValid === false ? {...off, ignore: true} : off;
}
export function lanAutoConnectLifecycleShared1151ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAutoConnectLifecycleSharedPlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const stop = p(true, true, "stop");
    const probeSkip = p(true, true, "probe-skip");
    const probeSkipFree = p(true, false, "probe-skip");
    const probeBegin = p(true, false, "probe-begin");
    const probeBeginBusy = p(true, true, "probe-begin");
    const probeFinCurrent = p(true, true, "probe-finally-current");
    const probeFinStale = p(true, false, "probe-finally-stale");
    const probeFinStaleBusy = p(true, true, "probe-finally-stale");
    const startSkip = p(true, true, "start-skip");
    const startSkipFree = p(true, false, "start-skip");
    const startBegin = p(true, false, "start-begin");
    const startBeginBusy = p(true, true, "start-begin");
    const startFinCurrent = p(true, true, "start-finally-current");
    const startFinStale = p(true, false, "start-finally-stale");
    const startFinStaleBusy = p(true, true, "start-finally-stale");
    const invalidStop = p(false, false, "stop");
    const invalidBegin = p(false, false, "start-begin");
    const unknown = p(true, true, "unknown" as LanAutoConnectLifecycleSharedPhase);
    const off = (x: LanAutoConnectLifecycleSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.advanceEpoch === false && x.resetFlags === false && x.clearTokens === false && x.skip === false && x.setProbeFlag === false && x.setStartFlag === false && x.clearProbeFlag === false && x.clearStartFlag === false && x.ignore === false;
    const checks = [
        {name: "初始化发现已有有效共享自动连接生命周期运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享自动连接生命周期运行时创建运行代次、启动与探测在途标志和所有权令牌，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "停止自动连接递增共享运行代次并重置启动与探测在途标志、作废共享所有权令牌", pass: stop.proceed === true && stop.advanceEpoch === true && stop.resetFlags === true && stop.clearTokens === true && stop.skip === false && stop.ignore === false},
        {name: "共享启动或探测在途时新任务跳过不重复启动探测", pass: probeSkip.proceed === true && probeSkip.skip === true && probeSkip.setProbeFlag === false && off(probeSkipFree) && startSkip.proceed === true && startSkip.skip === true && startSkip.setStartFlag === false && off(startSkipFree)},
        {name: "无共享在途任务时登记共享探测在途标志与所有权令牌，当前探测收尾清理共享标志，旧探测收尾不清理新探测", pass: probeBegin.proceed === true && probeBegin.setProbeFlag === true && off(probeBeginBusy) && probeFinCurrent.proceed === true && probeFinCurrent.clearProbeFlag === true && probeFinStale.ignore === true && probeFinStale.clearProbeFlag === false && off(probeFinStaleBusy)},
        {name: "无共享在途任务时登记共享启动在途标志与所有权令牌，当前启动收尾清理共享标志，旧启动收尾不清理新启动", pass: startBegin.proceed === true && startBegin.setStartFlag === true && off(startBeginBusy) && startFinCurrent.proceed === true && startFinCurrent.clearStartFlag === true && startFinStale.ignore === true && startFinStale.clearStartFlag === false && off(startFinStaleBusy)},
        {name: "共享运行代次在旧 bundle 停止后延续递增，旧代任务不得继续应用结果或清理新任务标志", pass: stop.advanceEpoch === true && probeFinStale.ignore === true && startFinStale.ignore === true && probeFinStale.clearProbeFlag === false && startFinStale.clearStartFlag === false},
        {name: "未知自动连接生命周期共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalidStop) && off(invalidBegin) && off(p(false, false, "probe-begin")) && off(p(false, true, "probe-finally-current")) && off(p(false, false, "start-finally-stale"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanAutoConnectLifecycleSharedRuntimeState {
    lifecycleEpoch: number;
    serverStarting: boolean;
    serverProbeInFlight: boolean;
    serverStartToken: object | null;
    serverProbeToken: object | null;
}
const autoConnectLifecycleSharedFallback: LanAutoConnectLifecycleSharedRuntimeState = {
    lifecycleEpoch: 0, serverStarting: false, serverProbeInFlight: false, serverStartToken: null, serverProbeToken: null,
};
export function sharedLanAutoConnectLifecycleRuntime(): LanAutoConnectLifecycleSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanAutoConnectLifecycleSharedRuntime;
        const valid = !!(existing && typeof existing === "object"
            && typeof existing.lifecycleEpoch === "number" && typeof existing.serverStarting === "boolean" && typeof existing.serverProbeInFlight === "boolean"
            && "serverStartToken" in existing && "serverProbeToken" in existing);
        const init = lanAutoConnectLifecycleSharedPlan(valid, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanAutoConnectLifecycleSharedRuntimeState;
        if (init.createShared) {
            const created: LanAutoConnectLifecycleSharedRuntimeState = {lifecycleEpoch: 0, serverStarting: false, serverProbeInFlight: false, serverStartToken: null, serverProbeToken: null};
            g.__syfeLanAutoConnectLifecycleSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return autoConnectLifecycleSharedFallback;
}
const autoConnectLifecycleShared = sharedLanAutoConnectLifecycleRuntime();
// 0.6.1065：服务端启动/探测异步任务所有权令牌；停止自动连接重置标志并作废旧令牌，旧任务 finally 不得清空新任务标志。
let lastServerProbeAt = 0;
let lastServerProbeResult = "";
let lastServerRecoverAt = 0;
let serverRecoverCount = 0;
let lastServerRecoverReason = "";
let lastAgentReconnectAt = 0;
let eventsBound = false;
let onlineHandler: (() => void) | null = null;
let visibilityHandler: (() => void) | null = null;
let state: AutoConnectState = {
    enabled: false,
    status: "off",
    reason: "",
    lastAt: 0,
    error: "",
    network: [],
};
let testNetworkOverride: string[] | null = null;
/** 0.6.1040：自动连接运行代际。停止/重启自动连接时递增，旧代在途异步返回后不得再变更状态、启动基础设施或复位新代运行标记；0.6.1151 起并入共享运行时 __syfeLanAutoConnectLifecycleSharedRuntime。 */

/**
 * 0.6.1065：自动连接 ensureServer 的启动/探测异步任务生命周期计划。
 * probe-finally/start-finally 仅当任务所有权仍属于自己时清标志；结果写回和日志还要求当前自动连接运行代次存活。
 * stop 阶段重置两个在途标志并作废所有权令牌，避免旧代在途任务阻塞新代启动/探测或在返回时清掉新任务标志。
 */
export type LanAutoConnectServerPhase = "probe-finally" | "probe-return" | "start-success" | "start-error" | "start-finally" | "stop";
export interface LanAutoConnectServerPlan {
    proceed: boolean;
    clearProbeFlag: boolean;
    clearStartFlag: boolean;
    applyState: boolean;
    logError: boolean;
    resetFlags: boolean;
    invalidateOwners: boolean;
}
export function lanAutoConnectServerPlan(guardAlive: boolean, ownerCurrent: boolean, phase: LanAutoConnectServerPhase): LanAutoConnectServerPlan {
    const off: LanAutoConnectServerPlan = {proceed: false, clearProbeFlag: false, clearStartFlag: false, applyState: false, logError: false, resetFlags: false, invalidateOwners: false};
    if (phase === "stop") return {proceed: true, clearProbeFlag: false, clearStartFlag: false, applyState: false, logError: false, resetFlags: true, invalidateOwners: true};
    if (phase === "probe-finally") return ownerCurrent ? {proceed: false, clearProbeFlag: true, clearStartFlag: false, applyState: false, logError: false, resetFlags: false, invalidateOwners: false} : off;
    if (phase === "start-finally") return ownerCurrent ? {proceed: false, clearProbeFlag: false, clearStartFlag: true, applyState: false, logError: false, resetFlags: false, invalidateOwners: false} : off;
    const active = guardAlive === true && ownerCurrent === true;
    if (phase === "probe-return") return active ? {proceed: true, clearProbeFlag: false, clearStartFlag: false, applyState: true, logError: false, resetFlags: false, invalidateOwners: false} : off;
    if (phase === "start-success") return active ? {proceed: true, clearProbeFlag: false, clearStartFlag: false, applyState: true, logError: false, resetFlags: false, invalidateOwners: false} : off;
    if (phase === "start-error") return active ? {proceed: true, clearProbeFlag: false, clearStartFlag: false, applyState: true, logError: true, resetFlags: false, invalidateOwners: false} : off;
    return off;
}
export function lanAutoConnectServerLifecycle1065ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const probeFinOwn = lanAutoConnectServerPlan(false, true, "probe-finally");
    const probeFinOld = lanAutoConnectServerPlan(true, false, "probe-finally");
    const probeRetLive = lanAutoConnectServerPlan(true, true, "probe-return");
    const probeRetStale = lanAutoConnectServerPlan(true, false, "probe-return");
    const probeRetDead = lanAutoConnectServerPlan(false, true, "probe-return");
    const startOkLive = lanAutoConnectServerPlan(true, true, "start-success");
    const startOkStale = lanAutoConnectServerPlan(true, false, "start-success");
    const startErrLive = lanAutoConnectServerPlan(true, true, "start-error");
    const startErrDead = lanAutoConnectServerPlan(false, true, "start-error");
    const startFinOwn = lanAutoConnectServerPlan(false, true, "start-finally");
    const startFinOld = lanAutoConnectServerPlan(true, false, "start-finally");
    const stop = lanAutoConnectServerPlan(false, false, "stop");
    const unknown = lanAutoConnectServerPlan(true, true, "unknown" as LanAutoConnectServerPhase);
    const checks = [
        {name: "探测任务所有权仍属于自己时 finally 清除探测在途标志", pass: probeFinOwn.clearProbeFlag === true && probeFinOwn.clearStartFlag === false && probeFinOwn.applyState === false},
        {name: "旧代探测 finally 不得清空新代探测在途标志", pass: probeFinOld.clearProbeFlag === false && probeFinOld.applyState === false && probeFinOld.logError === false},
        {name: "探测返回时当前运行代次与所有权均存活才应用探测结果", pass: probeRetLive.proceed === true && probeRetLive.applyState === true && probeRetLive.clearProbeFlag === false},
        {name: "探测返回前停止或新代探测接管时旧探测不得应用结果或恢复服务", pass: probeRetStale.proceed === false && probeRetStale.applyState === false && probeRetDead.proceed === false && probeRetDead.applyState === false},
        {name: "服务端启动成功后当前代次与所有权存活才写成功探测状态", pass: startOkLive.proceed === true && startOkLive.applyState === true && startOkStale.proceed === false && startOkStale.applyState === false},
        {name: "服务端启动失败仅当前代次与所有权存活才写错误日志与状态", pass: startErrLive.proceed === true && startErrLive.applyState === true && startErrLive.logError === true && startErrDead.proceed === false && startErrDead.applyState === false && startErrDead.logError === false},
        {name: "启动 finally 仅所有权属于自己时清启动标志，旧任务不得清空新任务标志", pass: startFinOwn.clearStartFlag === true && startFinOwn.clearProbeFlag === false && startFinOld.clearStartFlag === false && startFinOld.applyState === false},
        {name: "停止自动连接重置启动与探测标志并作废所有权令牌，未知阶段全部拒绝", pass: stop.proceed === true && stop.resetFlags === true && stop.invalidateOwners === true && stop.applyState === false && stop.logError === false && unknown.proceed === false && unknown.clearProbeFlag === false && unknown.clearStartFlag === false && unknown.applyState === false && unknown.logError === false && unknown.resetFlags === false && unknown.invalidateOwners === false}
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export type LanAutoConnectRunPhase = "begin" | "after-refresh" | "after-server" | "infra" | "after-sync" | "state" | "error" | "finally";
export interface LanAutoConnectRunPlan {
    proceed: boolean;
    applyState: boolean;
    mutateInfra: boolean;
    resetRunning: boolean;
    schedulePending: boolean;
    logError: boolean;
}
export function lanAutoConnectRunPlan(alive: boolean, current: boolean, phase: LanAutoConnectRunPhase): LanAutoConnectRunPlan {
    const off: LanAutoConnectRunPlan = {proceed: false, applyState: false, mutateInfra: false, resetRunning: false, schedulePending: false, logError: false};
    const known: LanAutoConnectRunPhase[] = ["begin", "after-refresh", "after-server", "infra", "after-sync", "state", "error", "finally"];
    if (!known.includes(phase)) return off;
    const active = alive === true && current === true;
    if (phase === "error") return {proceed: active, applyState: active, mutateInfra: false, resetRunning: false, schedulePending: false, logError: true};
    if (phase === "finally") return {proceed: true, applyState: false, mutateInfra: false, resetRunning: current === true, schedulePending: active, logError: false};
    if (!active) return off;
    if (phase === "begin") return {proceed: true, applyState: true, mutateInfra: false, resetRunning: false, schedulePending: false, logError: false};
    if (phase === "infra") return {proceed: true, applyState: false, mutateInfra: true, resetRunning: false, schedulePending: false, logError: false};
    if (phase === "state") return {proceed: true, applyState: true, mutateInfra: false, resetRunning: false, schedulePending: false, logError: false};
    return {proceed: true, applyState: false, mutateInfra: false, resetRunning: false, schedulePending: false, logError: false};
}

/** 测试用：0.6.1040 局域网自动连接在途异步在停止/重启后的代际生命周期门控（8 项）。 */
export function lanAutoConnectRun1040ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const beginLive = lanAutoConnectRunPlan(true, true, "begin");
    const beginStale = lanAutoConnectRunPlan(true, false, "begin");
    const beginDead = lanAutoConnectRunPlan(false, false, "begin");
    const refreshStale = lanAutoConnectRunPlan(true, false, "after-refresh");
    const serverStale = lanAutoConnectRunPlan(true, false, "after-server");
    const infraLive = lanAutoConnectRunPlan(true, true, "infra");
    const infraStale = lanAutoConnectRunPlan(true, false, "infra");
    const syncLive = lanAutoConnectRunPlan(true, true, "after-sync");
    const syncStale = lanAutoConnectRunPlan(true, false, "after-sync");
    const stateLive = lanAutoConnectRunPlan(true, true, "state");
    const stateStale = lanAutoConnectRunPlan(true, false, "state");
    const stateDead = lanAutoConnectRunPlan(false, false, "state");
    const errStale = lanAutoConnectRunPlan(true, false, "error");
    const errLive = lanAutoConnectRunPlan(true, true, "error");
    const errDead = lanAutoConnectRunPlan(false, false, "error");
    const finLive = lanAutoConnectRunPlan(true, true, "finally");
    const finDisabled = lanAutoConnectRunPlan(false, true, "finally");
    const finStale = lanAutoConnectRunPlan(true, false, "finally");
    const unknownLive = lanAutoConnectRunPlan(true, true, "unknown" as LanAutoConnectRunPhase);
    const unknownDead = lanAutoConnectRunPlan(false, false, "unknown" as LanAutoConnectRunPhase);
    const off = (p: LanAutoConnectRunPlan): boolean => p.proceed === false && p.applyState === false && p.mutateInfra === false && p.resetRunning === false && p.schedulePending === false && p.logError === false;
    const checks = [
        {name: "自动连接存活且同代时允许启动并写入连接状态", pass: beginLive.proceed === true && beginLive.applyState === true && beginLive.mutateInfra === false && beginLive.logError === false},
        {name: "自动连接已停止或代际失效时启动门控拒绝且不写状态", pass: off(beginStale) && off(beginDead)},
        {name: "自动连接在刷新地址或服务端探测后代际失效立即中止后续操作", pass: refreshStale.proceed === false && refreshStale.applyState === false && serverStale.proceed === false && serverStale.applyState === false},
        {name: "服务端就绪后仅当前存活代允许执行发现、隧道与实时监听基础设施动作", pass: infraLive.proceed === true && infraLive.mutateInfra === true && infraStale.proceed === false && infraStale.mutateInfra === false},
        {name: "自动连接同步触发返回后仅当前存活代继续重试调度与状态收尾", pass: syncLive.proceed === true && syncLive.mutateInfra === false && off(syncStale)},
        {name: "自动连接连接状态写入仅属于当前存活代际", pass: stateLive.proceed === true && stateLive.applyState === true && off(stateStale) && off(stateDead)},
        {name: "自动连接异常始终记录日志但仅当前存活代写入错误状态", pass: errStale.logError === true && errStale.applyState === false && errLive.logError === true && errLive.applyState === true && errDead.logError === true && errDead.applyState === false},
        {name: "自动连接收尾仅当前代复位运行标记并处理排队原因，未知阶段一律拒绝", pass: finLive.proceed === true && finLive.resetRunning === true && finLive.schedulePending === true && finDisabled.resetRunning === true && finDisabled.schedulePending === false && finStale.resetRunning === false && finStale.schedulePending === false && off(unknownLive) && off(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1049：自动连接隧道重试定时器的代际生命周期计划。停止/重启后旧代调度不清除新代定时器；定时器触发与同步触发的成功/失败收尾均需插件仍启用且代际一致，旧代结果不再续排下一轮重试。 */
export type LanAutoConnectRetryPhase = "schedule" | "timer" | "after-trigger" | "trigger-error";
export interface LanAutoConnectRetryPlan {
    proceed: boolean;
    armTimer: boolean;
    runNow: boolean;
    scheduleNext: boolean;
}
export function lanAutoConnectRetryPlan(live: boolean, canRetry: boolean, phase: LanAutoConnectRetryPhase): LanAutoConnectRetryPlan {
    const off: LanAutoConnectRetryPlan = {proceed: false, armTimer: false, runNow: false, scheduleNext: false};
    const known: LanAutoConnectRetryPhase[] = ["schedule", "timer", "after-trigger", "trigger-error"];
    if (!known.includes(phase)) return off;
    if (live !== true) return off;
    if (phase === "schedule") return {proceed: true, armTimer: canRetry === true, runNow: false, scheduleNext: false};
    if (canRetry !== true) return off;
    if (phase === "timer") return {proceed: true, armTimer: false, runNow: true, scheduleNext: false};
    return {proceed: true, armTimer: false, runNow: false, scheduleNext: true};
}

/** 测试用：0.6.1049 自动连接隧道重试定时器停止/重启后的代际门控与续排收尾（8 项）。 */
export function lanAutoConnectRetry1049ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const scheduleLive = lanAutoConnectRetryPlan(true, true, "schedule");
    const scheduleAtLimit = lanAutoConnectRetryPlan(true, false, "schedule");
    const scheduleStale = lanAutoConnectRetryPlan(false, true, "schedule");
    const timerLive = lanAutoConnectRetryPlan(true, true, "timer");
    const timerStale = lanAutoConnectRetryPlan(false, true, "timer");
    const timerAtLimit = lanAutoConnectRetryPlan(true, false, "timer");
    const afterLive = lanAutoConnectRetryPlan(true, true, "after-trigger");
    const afterAtLimit = lanAutoConnectRetryPlan(true, false, "after-trigger");
    const afterStale = lanAutoConnectRetryPlan(false, true, "after-trigger");
    const errorLive = lanAutoConnectRetryPlan(true, true, "trigger-error");
    const errorStale = lanAutoConnectRetryPlan(false, true, "trigger-error");
    const unknownLive = lanAutoConnectRetryPlan(true, true, "unknown" as LanAutoConnectRetryPhase);
    const off = (p: LanAutoConnectRetryPlan): boolean => p.proceed === false && p.armTimer === false && p.runNow === false && p.scheduleNext === false;
    const checks = [
        {name: "自动连接当前代允许调度隧道重试并设置定时器", pass: scheduleLive.proceed === true && scheduleLive.armTimer === true && scheduleLive.runNow === false && scheduleLive.scheduleNext === false},
        {name: "自动连接达到重试上限时允许进入清理但不设置新定时器", pass: scheduleAtLimit.proceed === true && scheduleAtLimit.armTimer === false && scheduleAtLimit.runNow === false && scheduleAtLimit.scheduleNext === false},
        {name: "自动连接停止或重启后旧代重试调度不继续也不清理新代定时器", pass: off(scheduleStale)},
        {name: "自动连接当前代定时器触发时允许立即触发同步重试", pass: timerLive.proceed === true && timerLive.runNow === true && timerLive.armTimer === false && timerLive.scheduleNext === false},
        {name: "自动连接停止或重启后旧代定时器触发时不再执行同步重试", pass: off(timerStale) && off(timerAtLimit)},
        {name: "自动连接同步重试成功返回仅当前代且未达上限时续排下一轮", pass: afterLive.proceed === true && afterLive.scheduleNext === true && afterLive.armTimer === false && afterLive.runNow === false && off(afterAtLimit)},
        {name: "自动连接同步重试失败返回当前代允许续排且旧代静默", pass: errorLive.proceed === true && errorLive.scheduleNext === true && errorLive.armTimer === false && errorLive.runNow === false && off(errorStale)},
        {name: "自动连接停止或重启后同步重试成功返回不再续排且未知阶段一律拒绝", pass: off(afterStale) && off(unknownLive)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1094：自动连接周期检查异步轮次的代际计划。tick 在读取网络快照、调用 ensureServer 的探测/启动以及 await 返回后的移动端隧道重连/候选扫描前都必须确认插件引用、启用状态与生命周期代次仍属于本轮；停止/重启后旧轮不得写快照、探测启动服务端或拉起移动端隧道与扫描。 */
export type LanAutoConnectTickPhase = "begin" | "network" | "server" | "after-server" | "mobile-agent";
export interface LanAutoConnectTickPlan {
    proceed: boolean;
    updateNetwork: boolean;
    ensureServer: boolean;
    runMobileAgent: boolean;
}
export function lanAutoConnectTickPlan(alive: boolean, current: boolean, phase: LanAutoConnectTickPhase): LanAutoConnectTickPlan {
    const off: LanAutoConnectTickPlan = {proceed: false, updateNetwork: false, ensureServer: false, runMobileAgent: false};
    const known: LanAutoConnectTickPhase[] = ["begin", "network", "server", "after-server", "mobile-agent"];
    if (!known.includes(phase)) return off;
    if (alive !== true || current !== true) return off;
    if (phase === "network") return {proceed: true, updateNetwork: true, ensureServer: false, runMobileAgent: false};
    if (phase === "server") return {proceed: true, updateNetwork: false, ensureServer: true, runMobileAgent: false};
    if (phase === "mobile-agent") return {proceed: true, updateNetwork: false, ensureServer: false, runMobileAgent: true};
    return {proceed: true, updateNetwork: false, ensureServer: false, runMobileAgent: false};
}

/** 测试用：0.6.1094 自动连接周期检查异步返回后的代际门控与移动端隧道/扫描收尾（8 项）。 */
export function lanAutoConnectTick1094ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const beginLive = lanAutoConnectTickPlan(true, true, "begin");
    const beginDead = lanAutoConnectTickPlan(false, true, "begin");
    const beginStale = lanAutoConnectTickPlan(true, false, "begin");
    const netLive = lanAutoConnectTickPlan(true, true, "network");
    const netDead = lanAutoConnectTickPlan(false, true, "network");
    const netStale = lanAutoConnectTickPlan(true, false, "network");
    const srvLive = lanAutoConnectTickPlan(true, true, "server");
    const srvDead = lanAutoConnectTickPlan(false, true, "server");
    const srvStale = lanAutoConnectTickPlan(true, false, "server");
    const afterLive = lanAutoConnectTickPlan(true, true, "after-server");
    const afterDead = lanAutoConnectTickPlan(false, true, "after-server");
    const afterStale = lanAutoConnectTickPlan(true, false, "after-server");
    const mobLive = lanAutoConnectTickPlan(true, true, "mobile-agent");
    const mobDead = lanAutoConnectTickPlan(false, true, "mobile-agent");
    const mobStale = lanAutoConnectTickPlan(true, false, "mobile-agent");
    const unknownLive = lanAutoConnectTickPlan(true, true, "unknown" as LanAutoConnectTickPhase);
    const unknownDead = lanAutoConnectTickPlan(false, true, "unknown" as LanAutoConnectTickPhase);
    const off = (p: LanAutoConnectTickPlan): boolean => p.proceed === false && p.updateNetwork === false && p.ensureServer === false && p.runMobileAgent === false;
    const checks = [
        {name: "自动连接当前存活代入口检查允许继续", pass: beginLive.proceed === true && beginLive.updateNetwork === false && beginLive.ensureServer === false && beginLive.runMobileAgent === false},
        {name: "自动连接插件引用或启用状态失效入口检查拒绝", pass: off(beginDead) && off(beginStale)},
        {name: "自动连接当前存活代网络阶段允许更新网络快照且不触发服务端", pass: netLive.proceed === true && netLive.updateNetwork === true && netLive.ensureServer === false && netLive.runMobileAgent === false},
        {name: "自动连接停止或重启后旧代网络阶段不更新快照", pass: off(netDead) && off(netStale)},
        {name: "自动连接当前存活代服务端阶段允许探测与启动局域网服务", pass: srvLive.proceed === true && srvLive.ensureServer === true && srvLive.updateNetwork === false && srvLive.runMobileAgent === false},
        {name: "自动连接服务端返回后仅当前存活代允许继续后续链路", pass: afterLive.proceed === true && afterLive.ensureServer === false && afterLive.updateNetwork === false && afterLive.runMobileAgent === false && off(afterDead) && off(afterStale) && off(srvDead) && off(srvStale)},
        {name: "自动连接移动端隧道重连与候选扫描仅当前存活代允许", pass: mobLive.proceed === true && mobLive.runMobileAgent === true && mobLive.ensureServer === false && mobLive.updateNetwork === false && off(mobDead) && off(mobStale)},
        {name: "自动连接周期检查未知阶段无论代次是否存活一律拒绝", pass: off(unknownLive) && off(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

/** 测试/诊断:模拟本机网卡 IPv4 列表;传 null 恢复真实网卡。 */
export function setLanSyncAutoConnectNetworkForTest(ips: string[] | null): void {
    testNetworkOverride = ips ? ips.map(ip => String(ip || "").trim()).filter(Boolean) : null;
}

/**
 * 0.6.1109：自动连接四个定时器（周期检查、启动延时、隧道重试、代理补扫）的共享运行时生命周期计划。
 * 定时器句柄与共享代次放进全局运行时；启动/停止清理所有句柄并推进代次，热更新后旧 bundle 的周期回调、延时回调与异步续排都因句柄不匹配或旧代次而静默，不会清理或覆盖新 bundle 定时器。
 */
export type LanAutoConnectTimerPhase =
    | "init-existing"
    | "init-new"
    | "start"
    | "stop"
    | "startup-fire"
    | "interval-fire"
    | "retry-fire"
    | "agent-kick-fire"
    | "retry-schedule"
    | "retry-after-trigger"
    | "agent-kick-schedule"
    | "trigger-now-cancel-startup";
export interface LanAutoConnectTimerPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    clearAll: boolean;
    advanceGeneration: boolean;
    clearSlot: boolean;
    execute: boolean;
}
export function lanAutoConnectTimerLifecyclePlan(
    sharedValid: boolean,
    handleCurrent: boolean,
    generationCurrent: boolean,
    phase: LanAutoConnectTimerPhase,
): LanAutoConnectTimerPlan {
    const off: LanAutoConnectTimerPlan = {proceed: false, reuseShared: false, createShared: false, clearAll: false, advanceGeneration: false, clearSlot: false, execute: false};
    const known: LanAutoConnectTimerPhase[] = [
        "init-existing", "init-new", "start", "stop",
        "startup-fire", "interval-fire", "retry-fire", "agent-kick-fire",
        "retry-schedule", "retry-after-trigger", "agent-kick-schedule", "trigger-now-cancel-startup",
    ];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (phase === "start" || phase === "stop") return {...off, proceed: true, clearAll: true, advanceGeneration: true};
    const both = sharedValid === true && handleCurrent === true && generationCurrent === true;
    if (phase === "trigger-now-cancel-startup") return both ? {...off, proceed: true, clearSlot: true} : off;
    if (phase === "startup-fire" || phase === "retry-fire" || phase === "agent-kick-fire") {
        return both ? {...off, proceed: true, clearSlot: true, execute: true} : off;
    }
    if (phase === "interval-fire") return both ? {...off, proceed: true, execute: true} : off;
    if (phase === "retry-schedule" || phase === "retry-after-trigger" || phase === "agent-kick-schedule") {
        return sharedValid === true && generationCurrent === true ? {...off, proceed: true, execute: true} : off;
    }
    return off;
}
export function lanAutoConnectTimerLifecycle1109ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const initOld = lanAutoConnectTimerLifecyclePlan(true, true, true, "init-existing");
    const initOldMissing = lanAutoConnectTimerLifecyclePlan(false, true, true, "init-existing");
    const initNew = lanAutoConnectTimerLifecyclePlan(false, true, true, "init-new");
    const initNewExisting = lanAutoConnectTimerLifecyclePlan(true, true, true, "init-new");
    const start = lanAutoConnectTimerLifecyclePlan(false, false, false, "start");
    const stop = lanAutoConnectTimerLifecyclePlan(false, false, false, "stop");
    const startupLive = lanAutoConnectTimerLifecyclePlan(true, true, true, "startup-fire");
    const startupOldHandle = lanAutoConnectTimerLifecyclePlan(true, false, true, "startup-fire");
    const startupOldGen = lanAutoConnectTimerLifecyclePlan(true, true, false, "startup-fire");
    const startupStopped = lanAutoConnectTimerLifecyclePlan(true, false, false, "startup-fire");
    const intervalLive = lanAutoConnectTimerLifecyclePlan(true, true, true, "interval-fire");
    const retryLive = lanAutoConnectTimerLifecyclePlan(true, true, true, "retry-fire");
    const kickLive = lanAutoConnectTimerLifecyclePlan(true, true, true, "agent-kick-fire");
    const intervalOldHandle = lanAutoConnectTimerLifecyclePlan(true, false, true, "interval-fire");
    const retryOldGen = lanAutoConnectTimerLifecyclePlan(true, true, false, "retry-fire");
    const kickOldHandle = lanAutoConnectTimerLifecyclePlan(true, false, true, "agent-kick-fire");
    const retryAfterLive = lanAutoConnectTimerLifecyclePlan(true, true, true, "retry-after-trigger");
    const retryAfterOld = lanAutoConnectTimerLifecyclePlan(true, true, false, "retry-after-trigger");
    const kickScheduleLive = lanAutoConnectTimerLifecyclePlan(true, false, true, "agent-kick-schedule");
    const kickScheduleOld = lanAutoConnectTimerLifecyclePlan(true, true, false, "agent-kick-schedule");
    const triggerCancel = lanAutoConnectTimerLifecyclePlan(true, true, true, "trigger-now-cancel-startup");
    const triggerStale = lanAutoConnectTimerLifecyclePlan(true, false, true, "trigger-now-cancel-startup");
    const unknown = lanAutoConnectTimerLifecyclePlan(true, true, true, "unknown" as LanAutoConnectTimerPhase);
    const off = (p: LanAutoConnectTimerPlan): boolean => p.proceed === false && p.reuseShared === false && p.createShared === false && p.clearAll === false && p.advanceGeneration === false && p.clearSlot === false && p.execute === false;
    const checks = [
        {name: "初始化发现已有有效共享自动连接定时器运行时时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享定时器运行时时创建新的运行时状态", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "启动或停止自动连接时清空四个共享定时器槽位并推进共享代次", pass: start.proceed === true && start.clearAll === true && start.advanceGeneration === true && stop.proceed === true && stop.clearAll === true && stop.advanceGeneration === true},
        {name: "当前代且句柄匹配的启动延时回调清除槽位并执行启动自动连接", pass: startupLive.proceed === true && startupLive.clearSlot === true && startupLive.execute === true},
        {name: "旧句柄、旧代或已停止后的启动延时回调不执行也不清空新定时器", pass: off(startupOldHandle) && off(startupOldGen) && off(startupStopped)},
        {name: "当前代且句柄匹配的周期检查与隧道重试回调执行并清理对应槽位", pass: intervalLive.proceed === true && intervalLive.execute === true && intervalLive.clearSlot === false && retryLive.proceed === true && retryLive.execute === true && retryLive.clearSlot === true && kickLive.proceed === true && kickLive.execute === true && kickLive.clearSlot === true},
        {name: "旧代周期检查、隧道重试、代理补扫回调与续排全部被拒绝", pass: off(intervalOldHandle) && off(retryOldGen) && off(kickOldHandle) && off(retryAfterOld) && off(kickScheduleOld) && retryAfterLive.proceed === true && retryAfterLive.execute === true && kickScheduleLive.proceed === true && kickScheduleLive.execute === true},
        {name: "手动立即触发仅取消当前共享启动定时器，未知阶段全部拒绝", pass: triggerCancel.proceed === true && triggerCancel.clearSlot === true && triggerCancel.execute === false && off(triggerStale) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export interface LanAutoConnectTimersRuntimeState {
    timer: any;
    startupTimer: any;
    retryTimer: any;
    agentKickTimer: any;
    generation: number;
}
const lanAutoConnectTimersFallback: LanAutoConnectTimersRuntimeState = {timer: null, startupTimer: null, retryTimer: null, agentKickTimer: null, generation: 0};
export function lanAutoConnectTimersRuntime(): LanAutoConnectTimersRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanAutoConnectTimersRuntime;
        const valid = !!(existing && typeof existing === "object" && typeof existing.generation === "number" && Number.isFinite(existing.generation)
            && "timer" in existing && "startupTimer" in existing && "retryTimer" in existing && "agentKickTimer" in existing);
        const init = lanAutoConnectTimerLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing;
        if (init.createShared) {
            const created: LanAutoConnectTimersRuntimeState = {timer: null, startupTimer: null, retryTimer: null, agentKickTimer: null, generation: 0};
            g.__syfeLanAutoConnectTimersRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanAutoConnectTimersFallback;
}

function clearAutoConnectTimerSlots(rt: LanAutoConnectTimersRuntimeState): void {
    if (rt.timer) {
        try { clearInterval(rt.timer); } catch { /* 忽略 */ }
        rt.timer = null;
    }
    if (rt.startupTimer) {
        try { clearTimeout(rt.startupTimer); } catch { /* 忽略 */ }
        rt.startupTimer = null;
    }
    if (rt.retryTimer) {
        try { clearTimeout(rt.retryTimer); } catch { /* 忽略 */ }
        rt.retryTimer = null;
    }
    if (rt.agentKickTimer) {
        try { clearTimeout(rt.agentKickTimer); } catch { /* 忽略 */ }
        rt.agentKickTimer = null;
    }
}

function advanceAutoConnectTimerGeneration(phase: "start" | "stop"): LanAutoConnectTimersRuntimeState {
    const rt = lanAutoConnectTimersRuntime();
    const plan = lanAutoConnectTimerLifecyclePlan(true, true, true, phase);
    if (plan.clearAll) clearAutoConnectTimerSlots(rt);
    if (plan.advanceGeneration) rt.generation++;
    return rt;
}

export function isLanSyncAutoConnectEnabled(source: any): boolean {
    const config = source && typeof source.config === "object" ? source.config : source;
    return config?.lanSyncAutoConnect !== false;
}

function readNetwork(): string[] {
    if (testNetworkOverride !== null) return testNetworkOverride.slice().sort();
    if (isMobileFrontend()) return [];
    try {
        return localLanIPv4(true).slice().sort();
    } catch {
        return [];
    }
}

function signatureOf(list: string[]): string {
    return list.join(",");
}

function clearTimers(): void {
    advanceAutoConnectTimerGeneration("stop");
}

function bindEvents(): void {
    if (eventsBound || typeof window === "undefined" || typeof document === "undefined") return;
    eventsBound = true;
    onlineHandler = () => {
        const plugin = pluginRef;
        if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        requestNetworkConnect(plugin, "online");
    };
    visibilityHandler = () => {
        if (document.visibilityState !== "visible") return;
        const plugin = pluginRef;
        if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        requestNetworkConnect(plugin, "visibility");
    };
    window.addEventListener("online", onlineHandler);
    document.addEventListener("visibilitychange", visibilityHandler);
}

function unbindEvents(): void {
    if (!eventsBound) return;
    eventsBound = false;
    if (onlineHandler) {
        try { window.removeEventListener("online", onlineHandler); } catch { /* 忽略 */ }
        onlineHandler = null;
    }
    if (visibilityHandler) {
        try { document.removeEventListener("visibilitychange", visibilityHandler); } catch { /* 忽略 */ }
        visibilityHandler = null;
    }
}

function requestNetworkConnect(plugin: PluginWithConfig, reason: string): void {
    const now = Date.now();
    if (now - lastNetworkTriggerAt < 1800) return;
    lastNetworkTriggerAt = now;
    // 窗口最小化后重新显示只是恢复可见性,不代表网络变了;
    // 这里只做连接/服务端检查,不能当成网络变化去重启实时监听并立即全量同步。
    const fromVisibility = reason === "visibility";
    void runAutoConnect(plugin, reason, {networkChange: !fromVisibility, syncNow: !fromVisibility});
}

async function ensureServer(plugin: PluginWithConfig, opts: {forceProbe?: boolean} = {}, guard?: () => boolean): Promise<void> {
    if (guard && !guard()) return;
    if (isMobileFrontend()) return;
    const wantServer = plugin.config?.lanSyncEnabled === true || plugin.config?.lanTempReceiveEnabled === true;
    if (!wantServer) return;
    const now = Date.now();
    // 参考 LocalSend 63efbe6b ensureRunning + 89303dcf：监听可能被系统静默回收（server 仍非空但不再接受连接）。
    // 回到前台/手动触发时强制探测，平时最多每 30 秒探测一次；不可达则先停掉旧状态再重建。
    if (isLanSyncServerRunning()) {
        const probeBusy = autoConnectLifecycleShared.serverStarting || autoConnectLifecycleShared.serverProbeInFlight;
        if (lanAutoConnectLifecycleSharedPlan(true, probeBusy, "probe-skip").skip) return;
        if (!opts.forceProbe && now - lastServerProbeAt < 30000) return;
        if (guard && !guard()) return;
        const probeToken: object = {};
        const probeBeginPlan = lanAutoConnectLifecycleSharedPlan(true, false, "probe-begin");
        if (probeBeginPlan.proceed && probeBeginPlan.setProbeFlag) {
            autoConnectLifecycleShared.serverProbeToken = probeToken;
            autoConnectLifecycleShared.serverProbeInFlight = true;
        }
        lastServerProbeAt = now;
        let alive = false;
        let probeOwnedAfter = false;
        try {
            alive = await probeLanSyncServerListener(2000);
        } catch {
            alive = false;
        } finally {
            probeOwnedAfter = autoConnectLifecycleShared.serverProbeToken === probeToken;
            const probeFinPlan = lanAutoConnectLifecycleSharedPlan(true, probeOwnedAfter, probeOwnedAfter ? "probe-finally-current" : "probe-finally-stale");
            if (lanAutoConnectServerPlan(true, probeOwnedAfter, "probe-finally").clearProbeFlag && probeFinPlan.proceed && probeFinPlan.clearProbeFlag) {
                autoConnectLifecycleShared.serverProbeInFlight = false;
                autoConnectLifecycleShared.serverProbeToken = null;
            }
        }
        const probePlan = lanAutoConnectServerPlan(!guard || guard() === true, probeOwnedAfter, "probe-return");
        if (!probePlan.proceed) return;
        lastServerProbeResult = alive ? "ok" : "failed";
        if (alive) return;
        if (now - lastServerRecoverAt < 5000) return;
        lastServerRecoverAt = now;
        serverRecoverCount++;
        lastServerRecoverReason = "probe-failed";
        recordLanSyncEvent({
            source: "server",
            kind: "server",
            message: "局域网同步服务监听无响应，自动重启",
            detail: `端口 ${lanSyncServerPort() || "未知"}`,
        });
        try { stopLanSyncServer(); } catch { /* 忽略 */ }
        lastServerAttemptAt = 0;
    }
    if (guard && !guard()) return;
    if (isLanSyncServerRunning()) return;
    if (lanAutoConnectLifecycleSharedPlan(true, autoConnectLifecycleShared.serverStarting, "start-skip").skip) return;
    if (!opts.forceProbe && now - lastServerAttemptAt < 15000) return;
    lastServerAttemptAt = now;
    const startToken: object = {};
    const startBeginPlan = lanAutoConnectLifecycleSharedPlan(true, false, "start-begin");
    if (startBeginPlan.proceed && startBeginPlan.setStartFlag) {
        autoConnectLifecycleShared.serverStartToken = startToken;
        autoConnectLifecycleShared.serverStarting = true;
    }
    try {
        await startLanSyncServer(plugin);
        const successPlan = lanAutoConnectServerPlan(!guard || guard() === true, autoConnectLifecycleShared.serverStartToken === startToken, "start-success");
        if (!successPlan.proceed) return;
        if (successPlan.applyState) {
            state.error = "";
            lastServerProbeAt = Date.now();
            lastServerProbeResult = "ok";
        }
    } catch (e) {
        const errorPlan = lanAutoConnectServerPlan(!guard || guard() === true, autoConnectLifecycleShared.serverStartToken === startToken, "start-error");
        if (!errorPlan.proceed) return;
        const msg = String((e as Error)?.message || e);
        if (errorPlan.applyState) {
            state.error = msg;
            state.status = "error";
            lastServerProbeResult = "failed";
        }
        if (errorPlan.logError) console.warn("[siyuan-virtual-tree] 自动连接局域网同步:启动服务端失败:", msg);
    } finally {
        const startOwnedAfter = autoConnectLifecycleShared.serverStartToken === startToken;
        const startFinPlan = lanAutoConnectLifecycleSharedPlan(true, startOwnedAfter, startOwnedAfter ? "start-finally-current" : "start-finally-stale");
        if (lanAutoConnectServerPlan(true, startOwnedAfter, "start-finally").clearStartFlag && startFinPlan.proceed && startFinPlan.clearStartFlag) {
            autoConnectLifecycleShared.serverStarting = false;
            autoConnectLifecycleShared.serverStartToken = null;
        }
    }
}

function scheduleTunnelRetry(plugin: PluginWithConfig, delay: number, attempt = 0, expectedEpoch = autoConnectLifecycleShared.lifecycleEpoch, expectedRuntimeGen = lanAutoConnectTimersRuntime().generation): void {
    const retryPlan = (phase: LanAutoConnectRetryPhase, canRetry: boolean): LanAutoConnectRetryPlan =>
        lanAutoConnectRetryPlan(pluginRef === plugin && isLanSyncAutoConnectEnabled(plugin) && autoConnectLifecycleShared.lifecycleEpoch === expectedEpoch && lanAutoConnectTimersRuntime().generation === expectedRuntimeGen, canRetry, phase);
    const startPlan = retryPlan("schedule", attempt < 4);
    if (!startPlan.proceed) return;
    const rt = lanAutoConnectTimersRuntime();
    const scheduleGuard = lanAutoConnectTimerLifecyclePlan(true, true, rt.generation === expectedRuntimeGen, "retry-schedule");
    if (!scheduleGuard.proceed || !scheduleGuard.execute) return;
    if (rt.retryTimer) {
        try { clearTimeout(rt.retryTimer); } catch { /* 忽略 */ }
        rt.retryTimer = null;
    }
    if (!startPlan.armTimer) return;
    const epoch = expectedEpoch;
    let retryHandle: any = null;
    retryHandle = setTimeout(() => {
        const crt = lanAutoConnectTimersRuntime();
        const fireGuard = lanAutoConnectTimerLifecyclePlan(true, crt.retryTimer === retryHandle, crt.generation === expectedRuntimeGen, "retry-fire");
        if (!fireGuard.proceed || !fireGuard.execute) return;
        if (fireGuard.clearSlot) crt.retryTimer = null;
        if (!retryPlan("timer", attempt < 4).runNow) return;
        const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks)
            .filter(task => String(task.remoteRootId || "").startsWith("agent:"));
        if (!tasks.length) return;
        if (tasks.some(task => isLanTaskRunning(task.id))) {
            scheduleTunnelRetry(plugin, 3500, attempt + 1, epoch, expectedRuntimeGen);
            return;
        }
        const tunnelError = tasks.some(task => {
            const st = getLanSyncState(task.id);
            return st?.phase === "error"
                && /隧道未连接|未连接|agent/i.test(String(st.error || st.message || ""));
        });
        if (!tunnelError) return;
        const nextAttempt = attempt + 1;
        void triggerLanSyncAutoNow(plugin, {forceLive: true})
            .then(() => {
                const art = lanAutoConnectTimersRuntime();
                const afterGuard = lanAutoConnectTimerLifecyclePlan(true, true, art.generation === expectedRuntimeGen, "retry-after-trigger");
                const plan = lanAutoConnectRetryPlan(pluginRef === plugin && isLanSyncAutoConnectEnabled(plugin) && autoConnectLifecycleShared.lifecycleEpoch === epoch && afterGuard.proceed && afterGuard.execute, nextAttempt < 4, "after-trigger");
                if (plan.proceed && plan.scheduleNext) scheduleTunnelRetry(plugin, 4500 + attempt * 1500, nextAttempt, epoch, expectedRuntimeGen);
            })
            .catch(() => {
                const art = lanAutoConnectTimersRuntime();
                const afterGuard = lanAutoConnectTimerLifecyclePlan(true, true, art.generation === expectedRuntimeGen, "retry-after-trigger");
                const plan = lanAutoConnectRetryPlan(pluginRef === plugin && isLanSyncAutoConnectEnabled(plugin) && autoConnectLifecycleShared.lifecycleEpoch === epoch && afterGuard.proceed && afterGuard.execute, nextAttempt < 4, "trigger-error");
                if (plan.proceed && plan.scheduleNext) scheduleTunnelRetry(plugin, 4500 + attempt * 1500, nextAttempt, epoch, expectedRuntimeGen);
            });
    }, delay);
    rt.retryTimer = retryHandle;
}

async function runAutoConnect(
    plugin: PluginWithConfig,
    reason: string,
    opts: {networkChange?: boolean; syncNow?: boolean; startup?: boolean} = {},
): Promise<void> {
    if (!isLanSyncAutoConnectEnabled(plugin)) return;
    if (running) {
        pendingReason = reason;
        return;
    }
    const epoch = autoConnectLifecycleShared.lifecycleEpoch;
    const runtimeGen = lanAutoConnectTimersRuntime().generation;
    const runPlan = (phase: LanAutoConnectRunPhase): LanAutoConnectRunPlan => lanAutoConnectRunPlan(
        pluginRef === plugin && isLanSyncAutoConnectEnabled(plugin),
        autoConnectLifecycleShared.lifecycleEpoch === epoch && lanAutoConnectTimersRuntime().generation === runtimeGen,
        phase,
    );
    const beginPlan = runPlan("begin");
    if (!beginPlan.proceed) return;
    running = true;
    const isNetworkEvent = opts.networkChange === true || reason === "online" || reason === "network-change";
    if (beginPlan.applyState) {
        state = {
            ...state,
            enabled: true,
            status: "connecting",
            reason,
            lastAt: Date.now(),
            error: "",
        };
    }
    if (isNetworkEvent) resetLanAutoSwitchThrottle();
    try {
        const network = readNetwork();
        if (!isMobileFrontend()) {
            lastSignature = signatureOf(network);
            state.network = network;
        }
        try {
            await refreshLanSyncTaskAddresses(plugin);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 自动连接局域网同步:刷新任务地址失败:", e);
        }
        if (!runPlan("after-refresh").proceed) return;
        await ensureServer(plugin, {forceProbe: reason === "visibility" || reason === "manual"}, () => runPlan("after-server").proceed);
        if (!runPlan("after-server").proceed) return;
        const infra = runPlan("infra");
        if (!infra.proceed) return;
        if (!isMobileFrontend() && infra.mutateInfra) {
            try {
                // 参考 LocalSend 63efbe6b：回到前台时组播/广播 socket 可能已被系统静默回收，直接重新绑定发现服务。
                if (reason === "visibility") restartLanDiscovery(plugin);
                else refreshLanDiscovery();
            } catch {
                // 发现广播失败不影响连接
            }
        }
        const store = parseLanLinks(plugin.config?.lanLinks);
        const agentCfg = effectiveAgentConfig(plugin.config, store);
        const wantAgent = !!localAgentLink(store) || agentCfg.enabled;
        if (wantAgent && infra.mutateInfra) {
            const agentNow = lanSyncAgentStatus().state;
            const forceReconnect = isNetworkEvent || reason === "manual"
                || (reason === "visibility" && isMobileFrontend())
                || agentNow === "off" || agentNow === "error";
            if (forceReconnect) {
                lastAgentReconnectAt = Date.now();
                try {
                    startLanSyncAgent(plugin);
                } catch (e) {
                    console.warn("[siyuan-virtual-tree] 自动连接局域网同步:重连设备隧道失败:", e);
                }
            }
            // 旧地址不可达时后台立刻扫同令牌服务端,不用等候选地址逐个超时后再触发。
            const kickRt = lanAutoConnectTimersRuntime();
            const kickGuard = lanAutoConnectTimerLifecyclePlan(true, true, kickRt.generation === runtimeGen, "agent-kick-schedule");
            if (kickGuard.proceed && kickGuard.execute) {
                if (kickRt.agentKickTimer) {
                    try { clearTimeout(kickRt.agentKickTimer); } catch { /* 忽略 */ }
                    kickRt.agentKickTimer = null;
                }
                const kickGen = kickRt.generation;
                let kickHandle: any = null;
                kickHandle = setTimeout(() => {
                    const krt = lanAutoConnectTimersRuntime();
                    const fireGuard = lanAutoConnectTimerLifecyclePlan(true, krt.agentKickTimer === kickHandle, krt.generation === kickGen, "agent-kick-fire");
                    if (!fireGuard.proceed || !fireGuard.execute) return;
                    if (fireGuard.clearSlot) krt.agentKickTimer = null;
                    if (!pluginRef || pluginRef !== plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
                    if (lanSyncAgentStatus().state === "connected") return;
                    try {
                        kickLanSyncAgentAutoSwitch(plugin);
                    } catch {
                        // 扫描失败不影响 agent 自身重连
                    }
                }, isNetworkEvent || reason === "manual" ? 300 : 1800);
                kickRt.agentKickTimer = kickHandle;
            }
        }
        if (isNetworkEvent && infra.mutateInfra) {
            try {
                startLanSyncLiveSync(plugin);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 自动连接局域网同步:重启实时监听失败:", e);
            }
        }
        if (opts.syncNow && infra.mutateInfra) {
            await triggerLanSyncAutoNow(plugin);
            if (!runPlan("after-sync").proceed) return;
            scheduleTunnelRetry(plugin, 4500, 0, epoch, runtimeGen);
        }
        const statePlan = runPlan("state");
        if (!statePlan.proceed) return;
        if (statePlan.applyState) {
            if (isNetworkEvent) {
                recordLanSyncEvent({
                    source: "client",
                    kind: "ws",
                    message: `检测到网络变化，已自动连接局域网同步${network.length ? `（${network.join("、")}）` : ""}`,
                    detail: reason,
                });
            }
            const serverUp = !isMobileFrontend() && isLanSyncServerRunning();
            const agentUp = wantAgent && lanSyncAgentStatus().state === "connected";
            state.status = serverUp || agentUp ? "connected" : "idle";
        }
    } catch (e) {
        const errPlan = runPlan("error");
        const msg = String((e as Error)?.message || e);
        if (errPlan.logError) console.warn("[siyuan-virtual-tree] 自动连接局域网同步失败:", e);
        if (errPlan.applyState) {
            state.status = "error";
            state.error = msg;
        }
    } finally {
        const finPlan = runPlan("finally");
        if (finPlan.resetRunning) running = false;
        if (finPlan.schedulePending && pendingReason) {
            const next = pendingReason;
            pendingReason = "";
            void runAutoConnect(plugin, next, {
                networkChange: next !== "visibility" && next !== "startup",
                syncNow: next !== "startup" && next !== "visibility",
            });
        }
    }
}

async function tick(plugin: PluginWithConfig): Promise<void> {
    if (!pluginRef || pluginRef !== plugin) return;
    if (!isLanSyncAutoConnectEnabled(plugin)) {
        stopLanSyncAutoConnect();
        return;
    }
    const epoch = autoConnectLifecycleShared.lifecycleEpoch;
    const runtimeGen = lanAutoConnectTimersRuntime().generation;
    const tickPlan = (phase: LanAutoConnectTickPhase): LanAutoConnectTickPlan =>
        lanAutoConnectTickPlan(
            pluginRef === plugin && isLanSyncAutoConnectEnabled(plugin),
            autoConnectLifecycleShared.lifecycleEpoch === epoch && lanAutoConnectTimersRuntime().generation === runtimeGen,
            phase,
        );
    if (!tickPlan("begin").proceed) return;
    if (!isMobileFrontend()) {
        const netPlan = tickPlan("network");
        if (!netPlan.proceed) return;
        const network = readNetwork();
        const sig = signatureOf(network);
        if (netPlan.updateNetwork) state.network = network;
        if (sig !== lastSignature) {
            const previous = lastSignature;
            lastSignature = sig;
            // 断网只更新快照;重新拿到地址(连上热点/Wi-Fi)时自动连接。
            if (sig && sig !== previous) {
                requestNetworkConnect(plugin, "network-change");
                return;
            }
        }
    }
    const now = Date.now();
    if (now - lastPeriodicCheckAt >= 10000) {
        const serverPlan = tickPlan("server");
        if (!serverPlan.proceed || !serverPlan.ensureServer) return;
        lastPeriodicCheckAt = now;
        await ensureServer(plugin, {}, () => tickPlan("after-server").proceed);
        if (!tickPlan("after-server").proceed) return;
        if (isMobileFrontend()) {
            const mobilePlan = tickPlan("mobile-agent");
            if (!mobilePlan.proceed || !mobilePlan.runMobileAgent) return;
            const store = parseLanLinks(plugin.config?.lanLinks);
            const agentCfg = effectiveAgentConfig(plugin.config, store);
            const wantAgent = !!localAgentLink(store) || agentCfg.enabled;
            const agentState = lanSyncAgentStatus().state;
            if (wantAgent && agentState !== "connected" && agentState !== "connecting"
                && now - lastAgentReconnectAt > 12000) {
                lastAgentReconnectAt = now;
                try {
                    startLanSyncAgent(plugin);
                    kickLanSyncAgentAutoSwitch(plugin);
                } catch {
                    // 保持后台重试节奏
                }
            }
        }
    }
}

/** 启动自动连接监控(设置开关默认开;重载/再次调用会先停掉旧定时器)。 */
export function startLanSyncAutoConnect(plugin: PluginWithConfig): void {
    stopLanSyncAutoConnect();
    if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) {
        state = {enabled: false, status: "off", reason: "", lastAt: 0, error: "", network: []};
        return;
    }
    pluginRef = plugin;
    const network = readNetwork();
    lastSignature = signatureOf(network);
    state = {
        enabled: true,
        status: "idle",
        reason: "startup",
        lastAt: 0,
        error: "",
        network,
    };
    bindEvents();
    const timerRt = advanceAutoConnectTimerGeneration("start");
    const timerGen = timerRt.generation;
    let startupHandle: any = null;
    startupHandle = setTimeout(() => {
        const rt = lanAutoConnectTimersRuntime();
        const fireGuard = lanAutoConnectTimerLifecyclePlan(true, rt.startupTimer === startupHandle, rt.generation === timerGen, "startup-fire");
        if (!fireGuard.proceed || !fireGuard.execute) return;
        if (fireGuard.clearSlot) rt.startupTimer = null;
        if (!pluginRef || pluginRef !== plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        void runAutoConnect(plugin, "startup", {startup: true});
    }, 1200);
    timerRt.startupTimer = startupHandle;
    let intervalHandle: any = null;
    intervalHandle = setInterval(() => {
        const rt = lanAutoConnectTimersRuntime();
        const fireGuard = lanAutoConnectTimerLifecyclePlan(true, rt.timer === intervalHandle, rt.generation === timerGen, "interval-fire");
        if (!fireGuard.proceed || !fireGuard.execute) return;
        void tick(plugin);
    }, 2500);
    timerRt.timer = intervalHandle;
}

export function stopLanSyncAutoConnect(): void {
    const stopPlan = lanAutoConnectServerPlan(false, false, "stop");
    const lifeStopPlan = lanAutoConnectLifecycleSharedPlan(true, false, "stop");
    if (lifeStopPlan.proceed && lifeStopPlan.advanceEpoch) autoConnectLifecycleShared.lifecycleEpoch++;
    if (stopPlan.resetFlags && lifeStopPlan.resetFlags) {
        autoConnectLifecycleShared.serverStarting = false;
        autoConnectLifecycleShared.serverProbeInFlight = false;
    }
    if (stopPlan.invalidateOwners && lifeStopPlan.clearTokens) {
        autoConnectLifecycleShared.serverStartToken = null;
        autoConnectLifecycleShared.serverProbeToken = null;
    }
    clearTimers();
    unbindEvents();
    pluginRef = null;
    running = false;
    pendingReason = "";
    state = {enabled: false, status: "off", reason: "", lastAt: 0, error: "", network: []};
}

/** 立即执行一次自动连接(设置保存/手动诊断/网络事件共用)。 */
export async function triggerLanSyncAutoConnectNow(plugin: PluginWithConfig, reason = "manual"): Promise<void> {
    if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
    if (!lanAutoConnectTimersRuntime().timer) startLanSyncAutoConnect(plugin);
    const rt = lanAutoConnectTimersRuntime();
    if (rt.startupTimer) {
        const cancelPlan = lanAutoConnectTimerLifecyclePlan(true, true, true, "trigger-now-cancel-startup");
        if (cancelPlan.proceed && cancelPlan.clearSlot) {
            try { clearTimeout(rt.startupTimer); } catch { /* 忽略 */ }
            rt.startupTimer = null;
        }
    }
    if (reason === "network-change") resetLanAutoSwitchThrottle();
    await runAutoConnect(plugin, reason, {
        networkChange: reason === "network-change",
        syncNow: reason === "manual" || reason === "network-change",
    });
}

/** 调试/诊断状态(不包含令牌等敏感信息)。 */
export function getLanSyncAutoConnectDebug(): Record<string, unknown> {
    return {
        ...state,
        timerActive: !!lanAutoConnectTimersRuntime().timer,
        running,
        networkSignature: lastSignature,
        serverRunning: !isMobileFrontend() && isLanSyncServerRunning(),
        serverProbeInFlight: autoConnectLifecycleShared.serverProbeInFlight,
        lastServerProbeAt,
        lastServerProbeResult,
        serverRecoverCount,
        lastServerRecoverReason,
        agentState: lanSyncAgentStatus().state,
        agentError: lanSyncAgentStatus().error,
    };
}