// 局域网实时协作客户端：把当前打开的 Markdown/文本文件挂到启用了「实时协作」的
// 局域网同步任务上。每个会话维护一份 LanTextDoc，负责：
//   - 启动时向对端拉取房间全量操作，没有历史时用当前文件内容建立初始操作；
//   - 编辑器每次本地改动转成 CRDT 操作，先落本机待发送队列（断线/重启不丢），再推送对端；
//   - 定时增量拉取对端操作并合并，结果不同则回调宿主更新编辑器与磁盘；
//   - 重复操作按 opId 幂等，多端同时插删由 CRDT 统一收敛。
import type {Plugin} from "siyuan";
import {
    LanTextDoc,
    isValidLanCrdtOp,
    makeCrdtSiteId,
    normalizeCollabPath,
    type LanCrdtOp,
    type LanCrdtStoredOp,
} from "./lan-collab-core";
import {
    lanCollabPull,
    lanCollabPush,
    parseLanSyncTasks,
    type LanSyncTask,
} from "./lan-sync";
import {deviceLocalRoot} from "../utils/sync-root";
import {getWorkspacePath} from "../utils/system-path";
import {loadLocalStateTextMigrated, saveLocalStateJson} from "../utils/local-state";

export type LanCollabPhase = "connecting" | "live" | "offline" | "error" | "closed";

export interface LanCollabStatus {
    phase: LanCollabPhase;
    message?: string;
    taskId: string;
    taskName: string;
    path: string;
    relativePath: string;
    lastSyncedAt?: number;
    pendingOps?: number;
}

export interface LanCollabHooks {
    /** 收到对端合并结果：宿主应把编辑器内容替换成该文本（不得再次当成本地编辑） */
    applyRemoteText(text: string): void;
    /** 把当前合并文本写入模型与磁盘；source=remote 表示内容来自对端 */
    persistText(text: string, source: "local" | "remote"): void | Promise<void>;
    onStatus?(status: LanCollabStatus): void;
}

const COLLAB_STATE_FILE = "lan-collab-client.json";
export const LAN_COLLAB_POLL_DEFAULT_MS = 800;
export const LAN_COLLAB_POLL_MIN_MS = 200;
export const LAN_COLLAB_POLL_MAX_MS = 10000;
const LOCAL_PERSIST_DELAY_MS = 420;
const PUSH_DELAY_MS = 80;

/**
 * 规范化任务级实时协作轮询间隔（毫秒）：
 * 空/缺省/0/非数字返回 undefined（使用默认 800ms）；其它数值四舍五入并限制在 200~10000ms。
 */
export function normalizeLanCollabPollMs(raw: unknown): number | undefined {
    if (raw === undefined || raw === null) return undefined;
    const text = typeof raw === "string" ? raw.trim() : raw;
    if (text === "") return undefined;
    const n = Number(text);
    if (!Number.isFinite(n) || n === 0) return undefined;
    return Math.max(LAN_COLLAB_POLL_MIN_MS, Math.min(LAN_COLLAB_POLL_MAX_MS, Math.round(n)));
}

/** 测试用：0.6.848 任务对话框实时协作轮询间隔配置规范化（默认/范围/取整/非法回退）。 */
/** 0.6.1058：局域网实时协作会话启动与替换并发的生命周期计划。同一路径的多次启动以最新代次为准：旧启动在等待旧会话关闭或读取本地状态后被新启动取代时不再加载/不再安装会话；已安装的会话在 start 期间被停止或新启动替换后由收尾阶段关闭释放，避免同路径出现两个并行会话或旧会话泄漏定时器。 */
export type LanCollabStartPhase = "after-previous-dispose" | "after-load-state" | "after-start";
export interface LanCollabStartPlan {
    proceed: boolean;
    loadState: boolean;
    installSession: boolean;
    keepSession: boolean;
    disposeSession: boolean;
}
export function lanCollabStartLifecyclePlan(current: boolean, phase: LanCollabStartPhase): LanCollabStartPlan {
    const off: LanCollabStartPlan = {proceed: false, loadState: false, installSession: false, keepSession: false, disposeSession: false};
    const known: LanCollabStartPhase[] = ["after-previous-dispose", "after-load-state", "after-start"];
    if (!known.includes(phase)) return off;
    if (current !== true) {
        return phase === "after-start" ? {proceed: false, loadState: false, installSession: false, keepSession: false, disposeSession: true} : off;
    }
    if (phase === "after-previous-dispose") return {proceed: true, loadState: true, installSession: false, keepSession: false, disposeSession: false};
    if (phase === "after-load-state") return {proceed: true, loadState: false, installSession: true, keepSession: false, disposeSession: false};
    return {proceed: true, loadState: false, installSession: false, keepSession: true, disposeSession: false};
}

/** 测试用：0.6.1058 局域网实时协作会话并发启动/替换与 stale start 清理门控（8 项）。 */
export function lanCollabStartLifecycle1058ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const afterDispose = lanCollabStartLifecyclePlan(true, "after-previous-dispose");
    const afterState = lanCollabStartLifecyclePlan(true, "after-load-state");
    const afterStart = lanCollabStartLifecyclePlan(true, "after-start");
    const off = (p: LanCollabStartPlan): boolean => p.proceed === false && p.loadState === false && p.installSession === false && p.keepSession === false && p.disposeSession === false;
    const checks = [
        {name: "最新代启动在旧会话关闭完成允许读取本地协作状态", pass: afterDispose.proceed === true && afterDispose.loadState === true && afterDispose.installSession === false && afterDispose.keepSession === false && afterDispose.disposeSession === false},
        {name: "最新代启动读取状态返回允许安装到活跃会话表", pass: afterState.proceed === true && afterState.installSession === true && afterState.loadState === false && afterState.keepSession === false && afterState.disposeSession === false},
        {name: "最新代启动 start 完成后允许保留会话并返回", pass: afterStart.proceed === true && afterStart.keepSession === true && afterStart.loadState === false && afterStart.installSession === false && afterStart.disposeSession === false},
        {name: "最新代启动三阶段动作互斥且不误关闭会话", pass: afterDispose.disposeSession === false && afterState.disposeSession === false && afterStart.disposeSession === false && afterDispose.installSession === false && afterState.loadState === false},
        {name: "被新启动取代的旧启动在旧会话关闭后不再读取状态", pass: off(lanCollabStartLifecyclePlan(false, "after-previous-dispose"))},
        {name: "被新启动取代的旧启动读取状态后不再安装会话", pass: off(lanCollabStartLifecyclePlan(false, "after-load-state"))},
        {name: "被停止或新启动替换的已安装会话在 start 后收尾关闭不保留", pass: lanCollabStartLifecyclePlan(false, "after-start").disposeSession === true && lanCollabStartLifecyclePlan(false, "after-start").keepSession === false && lanCollabStartLifecyclePlan(false, "after-start").proceed === false},
        {name: "未知启动阶段一律拒绝且不加载不安装不保留不关闭", pass: off(lanCollabStartLifecyclePlan(true, "unknown" as LanCollabStartPhase))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1067：局域网实时协作会话销毁等待异步推送/最终落盘期间的生命周期计划。销毁入口一开始就进入 disposing 并置 disposed、立即清空轮询/推送/落盘定时器，阻断新轮询、远端应用和本地编辑；最终推送只允许销毁流程使用，普通异步响应见到 disposed 继续静默；收尾仅当活跃表仍指向当前会话时删除，避免删掉已替换的新会话。 */
export type LanCollabDisposePhase = "begin" | "after-flush" | "after-persist" | "finish";
export interface LanCollabDisposePlan {
    proceed: boolean;
    enterDispose: boolean;
    clearTimers: boolean;
    allowFinalFlush: boolean;
    allowFinalPersist: boolean;
    emitClosed: boolean;
    deleteActive: boolean;
}
export function lanCollabDisposeLifecyclePlan(disposed: boolean, disposing: boolean, phase: LanCollabDisposePhase): LanCollabDisposePlan {
    const off: LanCollabDisposePlan = {proceed: false, enterDispose: false, clearTimers: false, allowFinalFlush: false, allowFinalPersist: false, emitClosed: false, deleteActive: false};
    const known: LanCollabDisposePhase[] = ["begin", "after-flush", "after-persist", "finish"];
    if (!known.includes(phase)) return off;
    if (phase === "begin") {
        if (disposed === true || disposing === true) return off;
        return {proceed: true, enterDispose: true, clearTimers: true, allowFinalFlush: true, allowFinalPersist: false, emitClosed: false, deleteActive: false};
    }
    if (disposing !== true) return off;
    if (phase === "after-flush") return {proceed: true, enterDispose: false, clearTimers: false, allowFinalFlush: false, allowFinalPersist: true, emitClosed: false, deleteActive: false};
    if (phase === "after-persist") return {proceed: true, enterDispose: false, clearTimers: false, allowFinalFlush: false, allowFinalPersist: false, emitClosed: false, deleteActive: false};
    return {proceed: true, enterDispose: false, clearTimers: false, allowFinalFlush: false, allowFinalPersist: false, emitClosed: true, deleteActive: true};
}

/** 测试用：0.6.1067 局域网实时协作会话销毁等待期间生命周期与定时器/活跃表清理门控（8 项）。 */
export function lanCollabDisposeLifecycle1067ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const begin = lanCollabDisposeLifecyclePlan(false, false, "begin");
    const beginAgain = lanCollabDisposeLifecyclePlan(true, false, "begin");
    const beginConcurrent = lanCollabDisposeLifecyclePlan(false, true, "begin");
    const afterFlush = lanCollabDisposeLifecyclePlan(true, true, "after-flush");
    const afterFlushAlive = lanCollabDisposeLifecyclePlan(false, false, "after-flush");
    const afterPersist = lanCollabDisposeLifecyclePlan(true, true, "after-persist");
    const finish = lanCollabDisposeLifecyclePlan(true, true, "finish");
    const finishDone = lanCollabDisposeLifecyclePlan(true, false, "finish");
    const unknown = lanCollabDisposeLifecyclePlan(true, true, "unknown" as LanCollabDisposePhase);
    const off = (p: LanCollabDisposePlan): boolean => p.proceed === false && p.enterDispose === false && p.clearTimers === false && p.allowFinalFlush === false && p.allowFinalPersist === false && p.emitClosed === false && p.deleteActive === false;
    const checks = [
        {name: "存活会话首次销毁允许进入销毁态并立即清空全部定时器", pass: begin.proceed === true && begin.enterDispose === true && begin.clearTimers === true && begin.allowFinalFlush === true && begin.emitClosed === false && begin.deleteActive === false},
        {name: "已销毁或并发第二次进入销毁时不再进入销毁态也不清定时器", pass: off(beginAgain) && off(beginConcurrent)},
        {name: "销毁等待最终推送返回后才允许执行最终本地落盘", pass: afterFlush.proceed === true && afterFlush.allowFinalPersist === true && afterFlush.allowFinalFlush === false && afterFlush.emitClosed === false},
        {name: "非销毁流程的异步推送/落盘检查一律不获得最终落盘许可", pass: off(afterFlushAlive)},
        {name: "最终落盘返回后销毁收尾检查继续但不得重复执行落盘或删除活跃表", pass: afterPersist.proceed === true && afterPersist.allowFinalPersist === false && afterPersist.emitClosed === false && afterPersist.deleteActive === false},
        {name: "销毁收尾仅在 disposing 期间允许派发 closed 并删除当前活跃表", pass: finish.proceed === true && finish.emitClosed === true && finish.deleteActive === true && finish.allowFinalFlush === false && finish.allowFinalPersist === false},
        {name: "已结束销毁后迟到收尾不得再次派发 closed 或删除新会话", pass: off(finishDone)},
        {name: "未知销毁阶段一律拒绝且不进入销毁、不清定时器、不落盘、不派发不删活跃表", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1088：局域网实时协作会话启动初始化单飞、轮询定时器与初始失败重试定时器所有权计划。start 尚未完成前会话已暴露在活跃表，syncNow/tick 并发进入时必须加入同一初始化 Promise 而不是重复拉取、读待发队列和写入初始操作；轮询定时器仅在会话已启动且未销毁时安装一次；初始失败只登记一个已保存句柄的重试定时器，重试触发先清句柄且仅在会话存活、未初始化时继续，初始化成功或销毁后迟到重试只清句柄不再初始化。 */
export type LanCollabStartupPhase = "init-request" | "install-timer" | "schedule-retry" | "retry-fire" | "init-success" | "dispose";
export interface LanCollabStartupPlan {
    proceed: boolean;
    startInit: boolean;
    joinInit: boolean;
    installTimer: boolean;
    scheduleRetry: boolean;
    clearRetryTimer: boolean;
    clearAllTimers: boolean;
}
export function lanCollabStartupLifecyclePlan(
    disposed: boolean,
    started: boolean,
    initialized: boolean,
    initInFlight: boolean,
    retryScheduled: boolean,
    timerInstalled: boolean,
    phase: LanCollabStartupPhase,
): LanCollabStartupPlan {
    const off: LanCollabStartupPlan = {proceed: false, startInit: false, joinInit: false, installTimer: false, scheduleRetry: false, clearRetryTimer: false, clearAllTimers: false};
    const known: LanCollabStartupPhase[] = ["init-request", "install-timer", "schedule-retry", "retry-fire", "init-success", "dispose"];
    if (!known.includes(phase)) return off;
    const dead = disposed === true;
    const running = started === true;
    const done = initialized === true;
    const inflight = initInFlight === true;
    const retry = retryScheduled === true;
    const polled = timerInstalled === true;
    if (phase === "init-request") {
        if (dead || !running || done) return off;
        if (inflight) return {...off, joinInit: true};
        return {...off, proceed: true, startInit: true};
    }
    if (phase === "install-timer") {
        if (dead || !running || polled) return off;
        return {...off, proceed: true, installTimer: true};
    }
    if (phase === "schedule-retry") {
        if (dead || !running || done || retry) return off;
        return {...off, proceed: true, scheduleRetry: true};
    }
    if (phase === "retry-fire") {
        if (!retry) return off;
        if (dead || done) return {...off, clearRetryTimer: true};
        if (inflight) return {...off, joinInit: true, clearRetryTimer: true};
        return {...off, proceed: true, startInit: true, clearRetryTimer: true};
    }
    if (phase === "init-success") {
        if (!retry) return off;
        return {...off, proceed: !dead && done, clearRetryTimer: true};
    }
    return {...off, proceed: true, clearRetryTimer: true, clearAllTimers: true};
}

/** 测试用：0.6.1088 实时协作会话启动初始化单飞、轮询定时器与初始失败重试定时器所有权门控（8 项）。 */
export function lanCollabStartupLifecycle1088ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanCollabStartupLifecyclePlan;
    const off = (x: LanCollabStartupPlan): boolean => x.proceed === false && x.startInit === false && x.joinInit === false && x.installTimer === false && x.scheduleRetry === false && x.clearRetryTimer === false && x.clearAllTimers === false;
    const ready = p(false, true, false, false, false, false, "init-request");
    const join = p(false, true, false, true, false, false, "init-request");
    const done = p(false, true, true, false, false, false, "init-request");
    const notStarted = p(false, false, false, false, false, false, "init-request");
    const deadReq = p(true, true, false, false, false, false, "init-request");
    const install = p(false, true, false, false, false, false, "install-timer");
    const installed = p(false, true, false, false, false, true, "install-timer");
    const installNotStarted = p(false, false, false, false, false, false, "install-timer");
    const deadInstall = p(true, true, false, false, false, false, "install-timer");
    const sched = p(false, true, false, false, false, true, "schedule-retry");
    const schedAgain = p(false, true, false, false, true, true, "schedule-retry");
    const schedDone = p(false, true, true, false, false, true, "schedule-retry");
    const schedDead = p(true, true, false, false, false, true, "schedule-retry");
    const fire = p(false, true, false, false, true, true, "retry-fire");
    const fireJoin = p(false, true, false, true, true, true, "retry-fire");
    const fireDone = p(false, true, true, false, true, false, "retry-fire");
    const fireDead = p(true, false, false, false, true, false, "retry-fire");
    const fireNo = p(false, true, false, false, false, true, "retry-fire");
    const success = p(false, true, true, false, true, true, "init-success");
    const dispose = p(false, true, false, true, true, true, "dispose");
    const disposeAgain = p(true, true, true, false, false, false, "dispose");
    const unknown = p(false, true, false, false, false, false, "unknown" as LanCollabStartupPhase);
    const checks = [
        {name: "已启动未初始化且无在途时允许发起单一初始化", pass: ready.proceed === true && ready.startInit === true && ready.joinInit === false},
        {name: "初始化在途时并发请求加入同一 Promise 不重复发起", pass: join.joinInit === true && join.startInit === false && join.proceed === false},
        {name: "未启动或已初始化或已销毁时拒绝发起初始化", pass: off(done) && off(notStarted) && off(deadReq)},
        {name: "轮询定时器仅在已启动且未安装时安装一次", pass: install.proceed === true && install.installTimer === true && off(installed) && off(installNotStarted) && off(deadInstall)},
        {name: "初始失败仅在存活未初始化且未登记重试时安排单个重试", pass: sched.proceed === true && sched.scheduleRetry === true && off(schedAgain) && off(schedDone) && off(schedDead)},
        {name: "重试触发先清句柄并在无在途时继续初始化或加入在途", pass: fire.clearRetryTimer === true && fire.proceed === true && fire.startInit === true && fireJoin.clearRetryTimer === true && fireJoin.joinInit === true && fireJoin.startInit === false && off(fireNo)},
        {name: "初始化完成或会话销毁后迟到重试只清句柄不初始化且成功会清理重试", pass: fireDone.clearRetryTimer === true && fireDone.proceed === false && fireDone.startInit === false && fireDead.clearRetryTimer === true && fireDead.proceed === false && fireDead.startInit === false && success.clearRetryTimer === true},
        {name: "销毁清理全部定时器与重试句柄且未知阶段一律拒绝", pass: dispose.clearAllTimers === true && dispose.clearRetryTimer === true && disposeAgain.clearAllTimers === true && disposeAgain.clearRetryTimer === true && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1057：局域网实时协作初始同步（initialize）异步阶段的会话生命周期计划。初始拉取、读取本地待发队列或远端文本落盘期间会话被 dispose 后，迟到响应不再应用远端 CRDT 操作、不再调用宿主导入、不再写本地待发队列或 emit live；start/tick 的错误分支也不在关闭后 emit connecting/offline。 */
export type LanCollabInitApplyPhase = "after-pull" | "after-state" | "after-persist" | "start-error" | "tick-error";
export interface LanCollabInitApplyPlan {
    proceed: boolean;
    applyState: boolean;
    reportError: boolean;
}
export function lanCollabInitApplyPlan(disposed: boolean, phase: LanCollabInitApplyPhase): LanCollabInitApplyPlan {
    const off: LanCollabInitApplyPlan = {proceed: false, applyState: false, reportError: false};
    const known: LanCollabInitApplyPhase[] = ["after-pull", "after-state", "after-persist", "start-error", "tick-error"];
    if (!known.includes(phase)) return off;
    if (disposed === true) return off;
    if (phase === "start-error" || phase === "tick-error") return {proceed: true, applyState: false, reportError: true};
    return {proceed: true, applyState: true, reportError: false};
}

/** 测试用：0.6.1057 局域网实时协作初始同步在会话关闭后的迟到应用与错误派发门控（8 项）。 */
export function lanCollabInitApply1057ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const afterPull = lanCollabInitApplyPlan(false, "after-pull");
    const afterState = lanCollabInitApplyPlan(false, "after-state");
    const afterPersist = lanCollabInitApplyPlan(false, "after-persist");
    const startErr = lanCollabInitApplyPlan(false, "start-error");
    const tickErr = lanCollabInitApplyPlan(false, "tick-error");
    const off = (p: LanCollabInitApplyPlan): boolean => p.proceed === false && p.applyState === false && p.reportError === false;
    const checks = [
        {name: "会话存活初始拉取返回允许继续应用远端 CRDT 状态", pass: afterPull.proceed === true && afterPull.applyState === true && afterPull.reportError === false},
        {name: "会话存活读取本地待发队列后允许合并初始化状态", pass: afterState.proceed === true && afterState.applyState === true && afterState.reportError === false},
        {name: "会话存活远端文本落盘后允许提交初始化并派发 live", pass: afterPersist.proceed === true && afterPersist.applyState === true && afterPersist.reportError === false},
        {name: "会话存活 start 初始化失败允许记录 connecting 错误", pass: startErr.proceed === true && startErr.reportError === true && startErr.applyState === false},
        {name: "会话存活 tick 初始化失败允许记录状态错误", pass: tickErr.proceed === true && tickErr.reportError === true && tickErr.applyState === false},
        {name: "会话关闭后初始拉取与读取队列返回均静默不应用状态", pass: off(lanCollabInitApplyPlan(true, "after-pull")) && off(lanCollabInitApplyPlan(true, "after-state"))},
        {name: "会话关闭后落盘后续与 start 错误分支均静默不派发", pass: off(lanCollabInitApplyPlan(true, "after-persist")) && off(lanCollabInitApplyPlan(true, "start-error"))},
        {name: "会话关闭后 tick 错误分支静默且未知阶段一律拒绝", pass: off(lanCollabInitApplyPlan(true, "tick-error")) && off(lanCollabInitApplyPlan(false, "unknown" as LanCollabInitApplyPhase))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1056：局域网实时协作文档异步推送/拉取返回后的会话生命周期计划。会话在推送或轮询请求在途时被关闭（dispose）后，迟到的成功/失败响应一律静默，不再扣减待发队列、写本地状态、应用远端文本到已关闭编辑器或派发 live/offline 状态。 */
export type LanCollabAsyncApplyPhase = "push-success" | "push-error" | "poll-response" | "poll-after-persist" | "poll-error";
export interface LanCollabAsyncApplyPlan {
    proceed: boolean;
    applyPush: boolean;
    reportError: boolean;
    applyPoll: boolean;
    emitState: boolean;
}
export function lanCollabAsyncApplyPlan(disposed: boolean, phase: LanCollabAsyncApplyPhase): LanCollabAsyncApplyPlan {
    const off: LanCollabAsyncApplyPlan = {proceed: false, applyPush: false, reportError: false, applyPoll: false, emitState: false};
    const known: LanCollabAsyncApplyPhase[] = ["push-success", "push-error", "poll-response", "poll-after-persist", "poll-error"];
    if (!known.includes(phase)) return off;
    if (disposed === true) return off;
    if (phase === "push-success") return {proceed: true, applyPush: true, reportError: false, applyPoll: false, emitState: true};
    if (phase === "push-error") return {proceed: true, applyPush: false, reportError: true, applyPoll: false, emitState: true};
    if (phase === "poll-response") return {proceed: true, applyPush: false, reportError: false, applyPoll: true, emitState: false};
    if (phase === "poll-after-persist") return {proceed: true, applyPush: false, reportError: false, applyPoll: false, emitState: true};
    return {proceed: true, applyPush: false, reportError: true, applyPoll: false, emitState: true};
}

/** 测试用：0.6.1056 局域网实时协作会话关闭后迟到推送/轮询结果的静默门控（8 项）。 */
export function lanCollabAsyncApply1056ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const pushOk = lanCollabAsyncApplyPlan(false, "push-success");
    const pushErr = lanCollabAsyncApplyPlan(false, "push-error");
    const pollRes = lanCollabAsyncApplyPlan(false, "poll-response");
    const pollAfter = lanCollabAsyncApplyPlan(false, "poll-after-persist");
    const pollErr = lanCollabAsyncApplyPlan(false, "poll-error");
    const off = (p: LanCollabAsyncApplyPlan): boolean => p.proceed === false && p.applyPush === false && p.reportError === false && p.applyPoll === false && p.emitState === false;
    const checks = [
        {name: "会话存活推送成功允许确认队列并落盘通知", pass: pushOk.proceed === true && pushOk.applyPush === true && pushOk.emitState === true && pushOk.reportError === false && pushOk.applyPoll === false},
        {name: "会话存活推送失败允许记录失败并派发离线状态", pass: pushErr.proceed === true && pushErr.reportError === true && pushErr.emitState === true && pushErr.applyPush === false && pushErr.applyPoll === false},
        {name: "会话存活轮询返回允许应用远端 CRDT 操作", pass: pollRes.proceed === true && pollRes.applyPoll === true && pollRes.applyPush === false && pollRes.reportError === false && pollRes.emitState === false},
        {name: "会话存活远端落盘后允许派发 live 或待发状态", pass: pollAfter.proceed === true && pollAfter.emitState === true && pollAfter.applyPoll === false && pollAfter.reportError === false && pollAfter.applyPush === false},
        {name: "会话存活轮询失败允许记录失败状态", pass: pollErr.proceed === true && pollErr.reportError === true && pollErr.emitState === true && pollErr.applyPoll === false && pollErr.applyPush === false},
        {name: "会话关闭后丢弃迟到推送成功与失败响应不写队列不报错", pass: off(lanCollabAsyncApplyPlan(true, "push-success")) && off(lanCollabAsyncApplyPlan(true, "push-error"))},
        {name: "会话关闭后丢弃迟到轮询响应与落盘后续不应用远端文本不派发状态", pass: off(lanCollabAsyncApplyPlan(true, "poll-response")) && off(lanCollabAsyncApplyPlan(true, "poll-after-persist"))},
        {name: "会话关闭后丢弃轮询错误且未知阶段一律拒绝", pass: off(lanCollabAsyncApplyPlan(true, "poll-error")) && off(lanCollabAsyncApplyPlan(false, "unknown" as LanCollabAsyncApplyPhase))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function lanCollabPollMs0848ForTest(): {ok: boolean; checks: Array<{name: string; ok: boolean; detail?: any}>} {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    try {
        {
            const vals = [undefined, null, "", "   ", 0, "0", "abc", Number.NaN].map(v => normalizeLanCollabPollMs(v));
            rec("empty_zero_invalid_fallback_undefined", vals.every(v => v === undefined), vals);
        }
        {
            const nums = [normalizeLanCollabPollMs("1500"), normalizeLanCollabPollMs(2500), normalizeLanCollabPollMs(800), normalizeLanCollabPollMs(" 500 ")];
            rec("accepts_number_and_numeric_string", nums[0] === 1500 && nums[1] === 2500 && nums[2] === 800 && nums[3] === 500, nums);
        }
        {
            const bounds = [normalizeLanCollabPollMs(1), normalizeLanCollabPollMs("199.4"), normalizeLanCollabPollMs(10000), normalizeLanCollabPollMs(10001), normalizeLanCollabPollMs(99999), normalizeLanCollabPollMs(-5)];
            rec("clamps_to_200_10000_range", bounds[0] === 200 && bounds[1] === 200 && bounds[2] === 10000 && bounds[3] === 10000 && bounds[4] === 10000 && bounds[5] === 200, bounds);
        }
        {
            const rounded = [normalizeLanCollabPollMs(800.6), normalizeLanCollabPollMs("1200.4"), normalizeLanCollabPollMs(199.6), normalizeLanCollabPollMs(9999.6)];
            rec("rounds_fraction_ms", rounded[0] === 801 && rounded[1] === 1200 && rounded[2] === 200 && rounded[3] === 10000, rounded);
        }
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.length === 4 && checks.every(c => c.ok), checks};
}

interface CollabClientState {
    version: number;
    siteId: string;
    pending: Record<string, LanCrdtOp[]>;
}

/**
 * 0.6.1113：协作客户端状态缓存、保存定时器、归属插件与保存链的共享运行时生命周期计划。
 * 内存状态、加载单飞、保存定时器句柄、归属插件、保存链与共享代次放进全局运行时；热更新后新旧 bundle 共用同一状态与同一条保存链，旧 bundle 的保存定时回调需句柄归属与共享代次同时匹配，flush 取消共享定时器并推进代次，排队任务轮到执行时快照共享最新状态。
 */
export type LanCollabClientSaveTimerPhase = "init-existing" | "init-new" | "schedule-new" | "schedule-existing" | "timer-fire" | "flush-begin" | "execute" | "settle" | "settle-error";
export interface LanCollabClientSaveTimerPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    setPlugin: boolean;
    armTimer: boolean;
    keepTimer: boolean;
    clearSlot: boolean;
    runSave: boolean;
    cancelTimer: boolean;
    advanceGeneration: boolean;
    waitChain: boolean;
    snapshotNow: boolean;
    keepChainAlive: boolean;
    preserveCallerError: boolean;
}
export function lanCollabClientSaveTimerLifecyclePlan(
    sharedValid: boolean,
    handleCurrent: boolean,
    generationCurrent: boolean,
    phase: LanCollabClientSaveTimerPhase,
): LanCollabClientSaveTimerPlan {
    const off: LanCollabClientSaveTimerPlan = {proceed: false, reuseShared: false, createShared: false, setPlugin: false, armTimer: false, keepTimer: false, clearSlot: false, runSave: false, cancelTimer: false, advanceGeneration: false, waitChain: false, snapshotNow: false, keepChainAlive: false, preserveCallerError: false};
    const known: LanCollabClientSaveTimerPhase[] = ["init-existing", "init-new", "schedule-new", "schedule-existing", "timer-fire", "flush-begin", "execute", "settle", "settle-error"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (phase === "execute") return sharedValid === true ? {...off, proceed: true, snapshotNow: true} : off;
    if (phase === "settle") return sharedValid === true ? {...off, proceed: true, keepChainAlive: true} : off;
    if (phase === "settle-error") return sharedValid === true ? {...off, proceed: true, keepChainAlive: true, preserveCallerError: true} : off;
    if (sharedValid !== true || generationCurrent !== true) return off;
    if (phase === "schedule-new") return {...off, proceed: true, setPlugin: true, armTimer: true};
    if (phase === "schedule-existing") return {...off, proceed: true, setPlugin: true, keepTimer: true};
    if (phase === "flush-begin") return {...off, proceed: true, cancelTimer: true, advanceGeneration: true, waitChain: true};
    if (handleCurrent !== true) return off;
    return {...off, proceed: true, clearSlot: true, runSave: true};
}
export function lanCollabClientSaveTimerLifecycle1113ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanCollabClientSaveTimerLifecyclePlan;
    const initOld = p(true, true, true, "init-existing");
    const initOldMissing = p(false, true, true, "init-existing");
    const initNew = p(false, false, false, "init-new");
    const initNewExisting = p(true, true, true, "init-new");
    const schedNew = p(true, false, true, "schedule-new");
    const schedExisting = p(true, true, true, "schedule-existing");
    const schedOldGen = p(true, true, false, "schedule-new");
    const timerLive = p(true, true, true, "timer-fire");
    const timerOldHandle = p(true, false, true, "timer-fire");
    const timerOldGen = p(true, true, false, "timer-fire");
    const flushLive = p(true, false, true, "flush-begin");
    const flushOld = p(true, true, false, "flush-begin");
    const executeLive = p(true, false, false, "execute");
    const executeInvalid = p(false, true, true, "execute");
    const settleLive = p(true, false, false, "settle");
    const settleErrLive = p(true, false, false, "settle-error");
    const settleInvalid = p(false, true, true, "settle");
    const unknown = p(true, true, true, "unknown" as LanCollabClientSaveTimerPhase);
    const off = (x: LanCollabClientSaveTimerPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.setPlugin === false && x.armTimer === false && x.keepTimer === false && x.clearSlot === false && x.runSave === false && x.cancelTimer === false && x.advanceGeneration === false && x.waitChain === false && x.snapshotNow === false && x.keepChainAlive === false && x.preserveCallerError === false;
    const checks = [
        {name: "初始化发现已有有效共享协作客户端运行时时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享协作客户端运行时创建状态、保存定时器与保存链", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "当前代无待触发保存定时器时允许设置归属插件并启动防抖定时器", pass: schedNew.proceed === true && schedNew.setPlugin === true && schedNew.armTimer === true && schedNew.keepTimer === false && off(schedOldGen)},
        {name: "当前代已有待触发保存定时器时仅更新共享归属插件不重复启动", pass: schedExisting.proceed === true && schedExisting.setPlugin === true && schedExisting.keepTimer === true && schedExisting.armTimer === false},
        {name: "当前代且句柄匹配的保存定时器回调清除共享槽位并执行落盘", pass: timerLive.proceed === true && timerLive.clearSlot === true && timerLive.runSave === true && timerLive.cancelTimer === false},
        {name: "旧句柄或旧代保存定时器回调拒绝执行与清理共享槽位", pass: off(timerOldHandle) && off(timerOldGen)},
        {name: "显式 flush 取消共享保存定时器、推进共享代次并等待共享保存链", pass: flushLive.proceed === true && flushLive.cancelTimer === true && flushLive.advanceGeneration === true && flushLive.waitChain === true && flushLive.runSave === false && off(flushOld)},
        {name: "保存任务轮到执行时快照共享最新状态，失败保留原始拒绝并保持共享保存链存活，未知阶段全部拒绝", pass: executeLive.proceed === true && executeLive.snapshotNow === true && off(executeInvalid) && settleLive.proceed === true && settleLive.keepChainAlive === true && settleErrLive.proceed === true && settleErrLive.keepChainAlive === true && settleErrLive.preserveCallerError === true && off(settleInvalid) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export interface LanCollabClientStateRuntimeState {
    clientState: CollabClientState | null;
    stateLoading: Promise<CollabClientState> | null;
    stateSaveTimer: any;
    stateSavePlugin: Plugin | null;
    stateSaveChain: Promise<void>;
    generation: number;
}
const lanCollabClientStateFallback: LanCollabClientStateRuntimeState = {clientState: null, stateLoading: null, stateSaveTimer: null, stateSavePlugin: null, stateSaveChain: Promise.resolve(), generation: 0};
export function lanCollabClientStateRuntime(): LanCollabClientStateRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanCollabClientStateRuntime;
        const valid = !!(existing && typeof existing === "object"
            && "clientState" in existing && "stateLoading" in existing && "stateSaveTimer" in existing
            && "stateSavePlugin" in existing && existing.stateSaveChain && typeof existing.stateSaveChain.then === "function"
            && typeof existing.generation === "number" && Number.isFinite(existing.generation));
        const init = lanCollabClientSaveTimerLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanCollabClientStateRuntimeState;
        if (init.createShared) {
            const created: LanCollabClientStateRuntimeState = {clientState: null, stateLoading: null, stateSaveTimer: null, stateSavePlugin: null, stateSaveChain: Promise.resolve(), generation: 0};
            g.__syfeLanCollabClientStateRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanCollabClientStateFallback;
}

/**
 * 0.6.1073：协作客户端待发队列本地存储保存生命周期计划。防抖保存定时器与显式 flush 都必须排进同一保存链，
 * 在轮到本次写入时才快照当前内存状态，保证后排队写入不会用较早快照覆盖较新状态；flush 等待前序链并保留自身写入失败拒绝，
 * 定时器保存失败只记录日志且两者都不得中断保存链。
 */
export type LanCollabStateSavePhase = "schedule-new" | "schedule-existing" | "timer-fire" | "flush-begin" | "execute" | "settle-ok" | "settle-error-timer" | "settle-error-flush" | "empty";
export interface LanCollabStateSavePlan {
    proceed: boolean;
    setPlugin: boolean;
    armTimer: boolean;
    keepTimer: boolean;
    clearTimerOnFire: boolean;
    cancelTimer: boolean;
    waitPrevious: boolean;
    execute: boolean;
    snapshotNow: boolean;
    keepChainAlive: boolean;
    preserveCallerError: boolean;
    logError: boolean;
    skipSave: boolean;
}
export function lanCollabStateSaveLifecyclePlan(phase: LanCollabStateSavePhase): LanCollabStateSavePlan {
    const off: LanCollabStateSavePlan = {proceed: false, setPlugin: false, armTimer: false, keepTimer: false, clearTimerOnFire: false, cancelTimer: false, waitPrevious: false, execute: false, snapshotNow: false, keepChainAlive: false, preserveCallerError: false, logError: false, skipSave: false};
    const known: LanCollabStateSavePhase[] = ["schedule-new", "schedule-existing", "timer-fire", "flush-begin", "execute", "settle-ok", "settle-error-timer", "settle-error-flush", "empty"];
    if (!known.includes(phase)) return off;
    if (phase === "schedule-new") return {...off, proceed: true, setPlugin: true, armTimer: true};
    if (phase === "schedule-existing") return {...off, proceed: true, setPlugin: true, keepTimer: true};
    if (phase === "timer-fire") return {...off, proceed: true, clearTimerOnFire: true};
    if (phase === "flush-begin") return {...off, proceed: true, cancelTimer: true, waitPrevious: true};
    if (phase === "execute") return {...off, proceed: true, execute: true, snapshotNow: true};
    if (phase === "settle-ok") return {...off, proceed: true, keepChainAlive: true};
    if (phase === "settle-error-timer") return {...off, proceed: true, keepChainAlive: true, logError: true};
    if (phase === "settle-error-flush") return {...off, proceed: true, keepChainAlive: true, preserveCallerError: true};
    return {...off, proceed: true, skipSave: true};
}

/** 测试用：0.6.1073 协作待发队列本地存储保存链与 flush 快照门控（8 项）。 */
export function lanCollabStateSaveLifecycle1073ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanCollabStateSaveLifecyclePlan;
    const sn = p("schedule-new");
    const se = p("schedule-existing");
    const tf = p("timer-fire");
    const fb = p("flush-begin");
    const ex = p("execute");
    const ok = p("settle-ok");
    const et = p("settle-error-timer");
    const ef = p("settle-error-flush");
    const em = p("empty");
    const unk = p("unknown" as LanCollabStateSavePhase);
    const off = (x: LanCollabStateSavePlan): boolean => !x.proceed && !x.setPlugin && !x.armTimer && !x.keepTimer && !x.clearTimerOnFire && !x.cancelTimer && !x.waitPrevious && !x.execute && !x.snapshotNow && !x.keepChainAlive && !x.preserveCallerError && !x.logError && !x.skipSave;
    const checks = [
        {name: "首次调度设置归属插件并启动防抖定时器", pass: sn.proceed === true && sn.setPlugin === true && sn.armTimer === true && sn.keepTimer === false},
        {name: "已有防抖定时器时仅更新归属插件不重复启动", pass: se.proceed === true && se.setPlugin === true && se.keepTimer === true && se.armTimer === false},
        {name: "定时器触发先清空定时器引用再排队保存", pass: tf.proceed === true && tf.clearTimerOnFire === true && tf.execute === false},
        {name: "显式 flush 取消待触发定时器并等待前序保存链", pass: fb.proceed === true && fb.cancelTimer === true && fb.waitPrevious === true && fb.execute === false},
        {name: "保存链轮到本次写入时才读取快照并执行落盘", pass: ex.proceed === true && ex.execute === true && ex.snapshotNow === true && ex.waitPrevious === false},
        {name: "保存成功后保存链继续存活", pass: ok.proceed === true && ok.keepChainAlive === true && ok.preserveCallerError === false && ok.logError === false},
        {name: "定时器保存失败仅记录日志且保存链继续存活", pass: et.proceed === true && et.keepChainAlive === true && et.logError === true && et.preserveCallerError === false},
        {name: "flush 保存失败保留调用方原始拒绝且保存链继续存活，空状态跳过保存且未知阶段全部拒绝", pass: ef.proceed === true && ef.keepChainAlive === true && ef.preserveCallerError === true && ef.logError === false && em.skipSave === true && em.execute === false && off(unk)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

async function loadClientState(plugin: Plugin): Promise<CollabClientState> {
    const rt = lanCollabClientStateRuntime();
    if (rt.clientState) return rt.clientState;
    if (!rt.stateLoading) {
        rt.stateLoading = (async () => {
            let parsed: any = null;
            try {
                const raw = await loadLocalStateTextMigrated(plugin as any, COLLAB_STATE_FILE);
                parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            } catch {
                parsed = null;
            }
            const siteId = typeof parsed?.siteId === "string" && parsed.siteId
                ? parsed.siteId
                : makeCrdtSiteId();
            const pending: Record<string, LanCrdtOp[]> = {};
            if (parsed?.pending && typeof parsed.pending === "object") {
                for (const [key, list] of Object.entries(parsed.pending as Record<string, any>)) {
                    if (!Array.isArray(list)) continue;
                    const ops = list.filter(isValidLanCrdtOp);
                    if (ops.length) pending[key] = ops;
                }
            }
            const loaded: CollabClientState = {version: 1, siteId, pending};
            const crt = lanCollabClientStateRuntime();
            crt.clientState = loaded;
            crt.stateLoading = null;
            return loaded;
        })();
    }
    return await rt.stateLoading;
}

function enqueueCollabStateSave(isFlush: boolean): Promise<void> {
    const rt = lanCollabClientStateRuntime();
    const task = async (): Promise<void> => {
        const ex = lanCollabStateSaveLifecyclePlan("execute");
        const sharedEx = lanCollabClientSaveTimerLifecyclePlan(true, true, true, "execute");
        if (!ex.proceed || !ex.execute || !ex.snapshotNow || !sharedEx.proceed || !sharedEx.snapshotNow) return;
        const state = lanCollabClientStateRuntime().clientState;
        if (!state) return;
        await saveLocalStateJson(COLLAB_STATE_FILE, JSON.parse(JSON.stringify(state)));
    };
    const run = rt.stateSaveChain.then(task, task);
    rt.stateSaveChain = run.then(
        () => {
            const ok = lanCollabStateSaveLifecyclePlan("settle-ok");
            const sharedOk = lanCollabClientSaveTimerLifecyclePlan(true, true, true, "settle");
            if (!ok.keepChainAlive || !sharedOk.keepChainAlive) throw new Error("协作状态保存链未续链");
        },
        (e) => {
            const failed = lanCollabStateSaveLifecyclePlan(isFlush ? "settle-error-flush" : "settle-error-timer");
            const sharedFailed = lanCollabClientSaveTimerLifecyclePlan(true, true, true, "settle-error");
            if (failed.logError) console.warn("[siyuan-file-editor] 保存局域网协作待发队列失败:", e);
            // 调用方原始拒绝由 run 自身保留；链侧在此吸收，保证后续保存继续执行。
            if (!failed.keepChainAlive || !(failed.preserveCallerError || failed.logError) || !sharedFailed.keepChainAlive) throw e;
        },
    );
    return run;
}

function scheduleStateSave(plugin: Plugin): void {
    const rt = lanCollabClientStateRuntime();
    const phase: LanCollabClientSaveTimerPhase = rt.stateSaveTimer ? "schedule-existing" : "schedule-new";
    const existing = lanCollabStateSaveLifecyclePlan(phase);
    const sharedExisting = lanCollabClientSaveTimerLifecyclePlan(true, true, true, phase);
    if (!existing.proceed || !sharedExisting.proceed) return;
    if (sharedExisting.setPlugin) rt.stateSavePlugin = plugin;
    if (sharedExisting.keepTimer || !sharedExisting.armTimer) return;
    const gen = rt.generation;
    let saveHandle: any = null;
    saveHandle = setTimeout(() => {
        const crt = lanCollabClientStateRuntime();
        const fire = lanCollabStateSaveLifecyclePlan("timer-fire");
        const sharedFire = lanCollabClientSaveTimerLifecyclePlan(true, crt.stateSaveTimer === saveHandle, crt.generation === gen, "timer-fire");
        if (!fire.proceed || !sharedFire.proceed || !sharedFire.runSave) return;
        if (sharedFire.clearSlot && crt.stateSaveTimer === saveHandle) crt.stateSaveTimer = null;
        if (!crt.clientState || !crt.stateSavePlugin) return;
        void enqueueCollabStateSave(false).catch(() => undefined);
    }, 450);
    rt.stateSaveTimer = saveHandle;
}

/** 测试/卸载清理用：把内存里的待发队列立即落盘。 */
export async function flushLanCollabClientState(plugin: Plugin): Promise<void> {
    const rt = lanCollabClientStateRuntime();
    if (!rt.clientState) return;
    const begin = lanCollabStateSaveLifecyclePlan("flush-begin");
    const sharedBegin = lanCollabClientSaveTimerLifecyclePlan(true, true, true, "flush-begin");
    if (!begin.proceed || !sharedBegin.proceed) return;
    if (sharedBegin.advanceGeneration) rt.generation++;
    if (sharedBegin.cancelTimer && rt.stateSaveTimer) {
        try { clearTimeout(rt.stateSaveTimer); } catch { /* 忽略 */ }
        rt.stateSaveTimer = null;
    }
    if (!begin.waitPrevious || !sharedBegin.waitChain) return;
    await enqueueCollabStateSave(true);
}

function kernelRootOfTask(task: LanSyncTask): string {
    const raw = String(deviceLocalRoot(task) || "").trim();
    if (!raw) return "";
    if (raw.startsWith("/")) {
        const norm = raw.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
        return norm || "/";
    }
    const ws = String(getWorkspacePath() || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const abs = raw.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!ws) return "";
    if (abs.toLowerCase() === ws.toLowerCase()) return "/";
    if (abs.toLowerCase().startsWith(ws.toLowerCase() + "/")) {
        return "/" + abs.slice(ws.length + 1).replace(/^\/+/, "");
    }
    return "";
}

function relPathUnderRoot(kernelPath: string, kernelRoot: string): string {
    const p = String(kernelPath || "").replace(/\\/g, "/");
    if (!p.startsWith("/")) return "";
    if (kernelRoot === "/") return normalizeCollabPath(p);
    if (p === kernelRoot) return "";
    if (!p.startsWith(kernelRoot + "/")) return "";
    return normalizeCollabPath(p.slice(kernelRoot.length + 1));
}

/** 找到覆盖该内核路径、并勾选了「实时协作」的同步任务（最长根优先）。 */
export function findLanCollabTaskForPath(plugin: any, kernelPath: string): {task: LanSyncTask; relativePath: string} | null {
    const tasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks).filter(t => t.collab === true);
    let best: {task: LanSyncTask; relativePath: string; rootLen: number} | null = null;
    for (const task of tasks) {
        const root = kernelRootOfTask(task);
        if (!root) continue;
        const rel = relPathUnderRoot(kernelPath, root);
        if (!rel) continue;
        if (!/\.(md|markdown|txt)$/i.test(rel)) continue;
        if (task.includeRules && task.includeRules.trim()) {
            try {
                const include = task.includeRules.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(s => new RegExp(s));
                if (include.length && !include.some(re => re.test(rel))) continue;
            } catch { /* 无效规则交给任务保存时校验 */ }
        }
        if (task.excludeRules && task.excludeRules.trim()) {
            try {
                const exclude = task.excludeRules.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(s => new RegExp(s));
                if (exclude.some(re => re.test(rel))) continue;
            } catch { /* 忽略无效规则 */ }
        }
        if (!best || root.length > best.rootLen) best = {task, relativePath: rel, rootLen: root.length};
    }
    return best ? {task: best.task, relativePath: best.relativePath} : null;
}

export class LanCollabSession {
    readonly siteId: string;
    private doc = new LanTextDoc();
    private pending: LanCrdtOp[] = [];
    private lastSeq = 0;
    private lastKnownText: string;
    /** 编辑器当前实际文本（含初始化失败期间用户在本地做的修改） */
    private latestText: string;
    private initialized = false;
    private started = false;
    private disposed = false;
    private disposing = false;
    private disposePromise: Promise<void> | null = null;
    private polling = false;
    private flushing = false;
    private applyingRemote = false;
    private timer: ReturnType<typeof setInterval> | null = null;
    private pushTimer: ReturnType<typeof setTimeout> | null = null;
    private persistTimer: ReturnType<typeof setTimeout> | null = null;
    private initRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private initPromise: Promise<void> | null = null;
    private phase: LanCollabPhase = "connecting";
    private lastSyncedAt = 0;
    private pushFailures = 0;
    private stateKey: string;

    constructor(
        private plugin: Plugin,
        readonly task: LanSyncTask,
        readonly path: string,
        readonly relativePath: string,
        initialText: string,
        private hooks: LanCollabHooks,
        siteId: string,
    ) {
        this.siteId = siteId;
        this.lastKnownText = String(initialText ?? "");
        this.latestText = this.lastKnownText;
        this.stateKey = `${task.id}\n${normalizeCollabPath(relativePath)}`;
    }

    isApplyingRemote(): boolean {
        return this.applyingRemote;
    }

    getStatus(): LanCollabStatus {
        return {
            phase: this.phase,
            message: this.statusMessage(),
            taskId: this.task.id,
            taskName: this.task.name || this.task.id,
            path: this.path,
            relativePath: this.relativePath,
            lastSyncedAt: this.lastSyncedAt || undefined,
            pendingOps: this.pending.length || undefined,
        };
    }

    private pollMs(): number {
        return normalizeLanCollabPollMs(this.task.collabPollMs) ?? LAN_COLLAB_POLL_DEFAULT_MS;
    }

    private statusMessage(): string {
        if (this.phase === "live") return this.pending.length ? `协作中 · 待同步 ${this.pending.length} 条` : "协作中";
        if (this.phase === "connecting") return "协作连接中…";
        if (this.phase === "offline") return "协作离线，自动重连中…";
        if (this.phase === "error") return "协作异常，自动重试中…";
        return "协作已停止";
    }

    private emit(phase?: LanCollabPhase): void {
        if (phase) this.phase = phase;
        try {
            this.hooks.onStatus?.(this.getStatus());
        } catch { /* 状态回调失败不影响同步 */ }
    }

    private async initialize(): Promise<void> {
        const res = await lanCollabPull(this.task, this.task.remoteRootId || "", this.relativePath, 0);
        if (!lanCollabInitApplyPlan(this.disposed, "after-pull").applyState) return;
        const stored: LanCrdtStoredOp[] = Array.isArray(res?.ops) ? res.ops : [];
        for (const entry of stored) {
            if (!entry || !isValidLanCrdtOp(entry.op)) continue;
            this.doc.applyOp(entry.op);
            const seq = Math.floor(Number(entry.seq) || 0);
            if (seq > this.lastSeq) this.lastSeq = seq;
        }
        if (Number(res?.latest) > this.lastSeq) this.lastSeq = Number(res.latest);

        const state = await loadClientState(this.plugin);
        if (!lanCollabInitApplyPlan(this.disposed, "after-state").applyState) return;
        const savedPending = state.pending[this.stateKey] || [];
        if (savedPending.length) {
            for (const op of savedPending) this.doc.applyOp(op);
            this.pending = savedPending.slice();
        }

        const hadRemote = stored.length > 0;
        const localNow = this.latestText;
        if (hadRemote || this.pending.length) {
            const merged = this.doc.text();
            if (merged !== localNow) {
                if (localNow !== this.lastKnownText) {
                    // 初始化失败期间用户继续改了本地文件：把这段差异转成新操作叠在远端状态上，
                    // 既不丢本机输入，也不会因为整篇重建而与远端已有字符重复。
                    const ops = this.doc.createLocalOps(localNow, this.siteId);
                    if (ops.length) {
                        this.pending.push(...ops);
                        this.persistPendingState();
                    }
                    this.lastKnownText = this.doc.text();
                    this.latestText = this.lastKnownText;
                } else {
                    this.lastKnownText = merged;
                    this.latestText = merged;
                    this.applyingRemote = true;
                    try {
                        this.hooks.applyRemoteText(merged);
                    } finally {
                        this.applyingRemote = false;
                    }
                    await this.safePersist(merged, "remote");
                    if (!lanCollabInitApplyPlan(this.disposed, "after-persist").applyState) return;
                }
            } else {
                this.lastKnownText = merged;
            }
        } else if (localNow) {
            // 对端还没有这篇文档的协作房间：用当前文件内容建立初始操作。
            const seed = this.doc.createLocalOps(localNow, this.siteId);
            if (seed.length) {
                this.pending.push(...seed);
                this.persistPendingState();
            }
            this.lastKnownText = this.doc.text();
        }
        this.initialized = true;
        this.clearInitRetryOnSuccess();
        if (this.pending.length) void this.flushPending();
        this.lastSyncedAt = Date.now();
        this.pushFailures = 0;
        this.emit("live");
    }

    async start(): Promise<void> {
        if (this.started || this.disposed) return;
        this.started = true;
        this.emit("connecting");
        try {
            await this.ensureInitialize();
        } catch (e) {
            if (!lanCollabInitApplyPlan(this.disposed, "start-error").reportError) return;
            this.pushFailures++;
            this.emit("connecting");
            console.warn("[siyuan-file-editor] 局域网协作初始同步失败，将自动重试:", (e as Error)?.message || e);
            this.scheduleInitRetry();
        }
        if (this.disposed) return;
        this.ensurePollTimer();
    }

    private startupPlan(phase: LanCollabStartupPhase): LanCollabStartupPlan {
        return lanCollabStartupLifecyclePlan(this.disposed, this.started, this.initialized, !!this.initPromise, !!this.initRetryTimer, !!this.timer, phase);
    }

    /** 初始化单飞：start/tick/syncNow 并发进入时共用同一个 Promise，避免重复拉取与重复写入初始操作。 */
    private ensureInitialize(): Promise<void> {
        const plan = this.startupPlan("init-request");
        if (plan.joinInit && this.initPromise) return this.initPromise;
        if (!plan.proceed || !plan.startInit) return Promise.resolve();
        let run: Promise<void> | null = null;
        run = this.initialize().finally(() => {
            if (this.initPromise === run) this.initPromise = null;
        });
        this.initPromise = run;
        return run;
    }

    private ensurePollTimer(): void {
        const plan = this.startupPlan("install-timer");
        if (!plan.proceed || !plan.installTimer || this.timer) return;
        this.timer = setInterval(() => void this.tick(), this.pollMs());
    }

    private scheduleInitRetry(): void {
        const plan = this.startupPlan("schedule-retry");
        if (!plan.proceed || !plan.scheduleRetry || this.initRetryTimer) return;
        // 初始失败时尽快重试一次，不必等第一个完整轮询周期；句柄归当前会话所有，销毁时一并清理。
        const timer = setTimeout(() => {
            if (this.initRetryTimer !== timer) return;
            const fire = this.startupPlan("retry-fire");
            if (fire.clearRetryTimer) this.initRetryTimer = null;
            if (!fire.proceed) return;
            void this.tick();
        }, 1500);
        this.initRetryTimer = timer;
    }

    private clearInitRetryOnSuccess(): void {
        const plan = this.startupPlan("init-success");
        if (!plan.clearRetryTimer || !this.initRetryTimer) return;
        clearTimeout(this.initRetryTimer);
        this.initRetryTimer = null;
    }

    /** 编辑器每次文本变化后调用（远端应用期间宿主导入会跳过）。 */
    handleLocalText(newText: string): void {
        if (this.disposed || this.applyingRemote) return;
        const text = String(newText ?? "");
        this.latestText = text;
        if (!this.initialized) {
            // 首次拉取尚未成功：先记住本地最新内容，initialize 成功后会把差异补成 CRDT 操作。
            return;
        }
        if (text === this.lastKnownText) return;
        const ops = this.doc.createLocalOps(text, this.siteId);
        if (!ops.length) {
            this.lastKnownText = this.doc.text();
            return;
        }
        this.lastKnownText = this.doc.text();
        this.pending.push(...ops);
        this.persistPendingState();
        this.schedulePush();
        this.scheduleLocalPersist(this.lastKnownText);
        this.emit();
    }

    private persistPendingState(): void {
        const state = lanCollabClientStateRuntime().clientState;
        if (!state) return;
        if (this.pending.length) state.pending[this.stateKey] = this.pending.slice();
        else delete state.pending[this.stateKey];
        scheduleStateSave(this.plugin);
    }

    private schedulePush(delay = PUSH_DELAY_MS): void {
        if (this.disposed || this.pushTimer) return;
        this.pushTimer = setTimeout(() => {
            this.pushTimer = null;
            void this.flushPending();
        }, delay);
    }

    private scheduleLocalPersist(text: string): void {
        if (this.persistTimer) clearTimeout(this.persistTimer);
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            if (this.disposed) return;
            void this.safePersist(text, "local");
        }, LOCAL_PERSIST_DELAY_MS);
    }

    private async safePersist(text: string, source: "local" | "remote"): Promise<void> {
        try {
            await this.hooks.persistText(text, source);
        } catch (e) {
            console.warn("[siyuan-file-editor] 局域网协作落盘失败:", (e as Error)?.message || e);
        }
    }

    private async flushPending(): Promise<void> {
        if (this.disposed || this.flushing || !this.pending.length) return;
        this.flushing = true;
        const batch = this.pending.slice(0, 240);
        try {
            await lanCollabPush(this.task, this.task.remoteRootId || "", this.relativePath, batch);
            if (!lanCollabAsyncApplyPlan(this.disposed, "push-success").applyPush) return;
            const ack = new Set(batch.map(op => op.opId));
            this.pending = this.pending.filter(op => !ack.has(op.opId));
            this.pushFailures = 0;
            this.lastSyncedAt = Date.now();
            this.persistPendingState();
            this.scheduleLocalPersist(this.lastKnownText);
            this.emit("live");
        } catch (e) {
            if (!lanCollabAsyncApplyPlan(this.disposed, "push-error").reportError) return;
            this.pushFailures++;
            this.emit(this.pushFailures > 2 ? "offline" : this.phase);
            console.warn("[siyuan-file-editor] 推送局域网协作操作失败，稍后重试:", (e as Error)?.message || e);
        } finally {
            this.flushing = false;
            if (!this.disposed && this.pending.length) this.schedulePush(Math.min(5000, 500 * Math.max(1, this.pushFailures)));
        }
    }

    private async flushPendingForDispose(): Promise<void> {
        const begin = lanCollabDisposeLifecyclePlan(this.disposed, this.disposing, "after-flush");
        if (!begin.proceed) return;
        if (this.flushing || !this.pending.length) return;
        this.flushing = true;
        const batch = this.pending.slice(0, 240);
        try {
            await lanCollabPush(this.task, this.task.remoteRootId || "", this.relativePath, batch);
            if (!lanCollabDisposeLifecyclePlan(this.disposed, this.disposing, "after-flush").allowFinalPersist) return;
            const ack = new Set(batch.map(op => op.opId));
            this.pending = this.pending.filter(op => !ack.has(op.opId));
            this.pushFailures = 0;
            this.lastSyncedAt = Date.now();
            this.persistPendingState();
        } catch {
            // 关闭时推送失败留给下次会话从本地待发队列重试
        } finally {
            this.flushing = false;
        }
    }

    private async pollOnce(): Promise<void> {
        if (this.disposed || this.polling) return;
        this.polling = true;
        try {
            const res = await lanCollabPull(this.task, this.task.remoteRootId || "", this.relativePath, this.lastSeq);
            if (!lanCollabAsyncApplyPlan(this.disposed, "poll-response").applyPoll) return;
            const stored: LanCrdtStoredOp[] = Array.isArray(res?.ops) ? res.ops : [];
            let applied = 0;
            for (const entry of stored) {
                if (!entry || !isValidLanCrdtOp(entry.op)) continue;
                if (this.doc.applyOp(entry.op)) applied++;
                const seq = Math.floor(Number(entry.seq) || 0);
                if (seq > this.lastSeq) this.lastSeq = seq;
            }
            if (Number(res?.latest) > this.lastSeq) this.lastSeq = Number(res.latest);
            if (applied > 0) {
                const text = this.doc.text();
                if (text !== this.lastKnownText) {
                    this.lastKnownText = text;
                    this.latestText = text;
                    this.applyingRemote = true;
                    try {
                        this.hooks.applyRemoteText(text);
                    } finally {
                        this.applyingRemote = false;
                    }
                    await this.safePersist(text, "remote");
                    if (!lanCollabAsyncApplyPlan(this.disposed, "poll-after-persist").emitState) return;
                }
            }
            const wasOffline = this.phase !== "live";
            this.pushFailures = 0;
            this.lastSyncedAt = Date.now();
            if (wasOffline) this.emit("live");
            else if (this.pending.length) this.emit();
        } catch (e) {
            if (!lanCollabAsyncApplyPlan(this.disposed, "poll-error").reportError) return;
            this.pushFailures++;
            this.emit(this.pushFailures > 2 ? "offline" : this.phase);
        } finally {
            this.polling = false;
        }
    }

    private async tick(): Promise<void> {
        if (this.disposed) return;
        if (!this.initialized) {
            try {
                await this.ensureInitialize();
            } catch (e) {
                if (!lanCollabInitApplyPlan(this.disposed, "tick-error").reportError) return;
                this.pushFailures++;
                this.emit(this.pushFailures > 2 ? "offline" : "connecting");
            }
            return;
        }
        if (this.pending.length && !this.flushing) await this.flushPending();
        await this.pollOnce();
    }

    /** 供宿主/测试在本地改动仍处于防抖期时立即推进一轮同步。 */
    async syncNow(): Promise<void> {
        if (this.disposed) return;
        this.ensurePollTimer();
        await this.tick();
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        if (this.disposePromise) return this.disposePromise;
        this.disposePromise = this.performDispose();
        return this.disposePromise;
    }

    private async performDispose(): Promise<void> {
        const begin = lanCollabDisposeLifecyclePlan(this.disposed, this.disposing, "begin");
        if (!begin.proceed) return;
        const hadPendingPersist = !!this.persistTimer;
        const finalText = this.lastKnownText;
        if (begin.enterDispose) {
            this.disposed = true;
            this.disposing = true;
        }
        if (begin.clearTimers) {
            const timerPlan = this.startupPlan("dispose");
            if (timerPlan.clearAllTimers) {
                if (this.timer) clearInterval(this.timer);
                if (this.pushTimer) clearTimeout(this.pushTimer);
                if (this.persistTimer) clearTimeout(this.persistTimer);
                this.timer = null;
                this.pushTimer = null;
                this.persistTimer = null;
            }
            if (timerPlan.clearRetryTimer && this.initRetryTimer) {
                clearTimeout(this.initRetryTimer);
                this.initRetryTimer = null;
            }
        }
        try {
            // 关闭前尽量把待发操作推出去，断网时留在本地待发队列下次继续。
            if (begin.allowFinalFlush && this.initialized && this.pending.length) {
                await this.flushPendingForDispose();
            }
            // 把防抖窗口里还没落盘的本地内容写掉，避免关闭页签后磁盘仍是旧稿。
            const afterFlush = lanCollabDisposeLifecyclePlan(this.disposed, this.disposing, "after-flush");
            if (afterFlush.allowFinalPersist && hadPendingPersist) {
                await this.safePersist(finalText, "local");
            }
            const afterPersist = lanCollabDisposeLifecyclePlan(this.disposed, this.disposing, "after-persist");
            if (!afterPersist.proceed) return;
            const finish = lanCollabDisposeLifecyclePlan(this.disposed, this.disposing, "finish");
            if (finish.emitClosed) this.emit("closed");
            if (finish.deleteActive && activeSessions.get(this.path) === this) activeSessions.delete(this.path);
        } finally {
            this.disposing = false;
        }
    }
}

const activeSessions = new Map<string, LanCollabSession>();
let collabStartSeq = 0;
const collabStartGenerations = new Map<string, number>();

/**
 * 宿主入口：若该路径属于启用了实时协作的局域网任务，返回并启动会话。
 * 不在任务范围 / 未启用协作 / 非文本文件时返回 null（正常走普通编辑）。
 */
export async function startLanCollabSession(
    plugin: any,
    kernelPath: string,
    initialText: string,
    hooks: LanCollabHooks,
): Promise<LanCollabSession | null> {
    const hit = findLanCollabTaskForPath(plugin, kernelPath);
    if (!hit) return null;
    const generation = ++collabStartSeq;
    collabStartGenerations.set(kernelPath, generation);
    const startPlan = (phase: LanCollabStartPhase): LanCollabStartPlan =>
        lanCollabStartLifecyclePlan(collabStartGenerations.get(kernelPath) === generation, phase);
    const prev = activeSessions.get(kernelPath);
    if (prev) await prev.dispose();
    if (!startPlan("after-previous-dispose").loadState) return null;
    const state = await loadClientState(plugin);
    if (!startPlan("after-load-state").installSession) return null;
    const session = new LanCollabSession(plugin, hit.task, kernelPath, hit.relativePath, initialText, hooks, state.siteId);
    activeSessions.set(kernelPath, session);
    try {
        await session.start();
    } catch (e) {
        console.warn("[siyuan-file-editor] 启动局域网协作会话失败:", (e as Error)?.message || e);
    }
    const finishPlan = startPlan("after-start");
    if (finishPlan.disposeSession) {
        try { await session.dispose(); } catch { /* 已停止或替换的会话关闭失败不覆盖新会话 */ }
        return null;
    }
    if (!finishPlan.keepSession) return null;
    return session;
}

export function getLanCollabSession(path: string): LanCollabSession | undefined {
    return activeSessions.get(path);
}

export function getActiveLanCollabStatuses(): LanCollabStatus[] {
    return [...activeSessions.values()].map(s => s.getStatus());
}

/** 立即推进所有活跃协作会话一轮（推送待发操作 + 拉取远端操作），返回会话数。 */
export async function syncLanCollabNow(): Promise<number> {
    const list = [...activeSessions.values()];
    await Promise.all(list.map(s => s.syncNow().catch(() => undefined)));
    return list.length;
}

export async function stopAllLanCollabSessions(): Promise<void> {
    collabStartGenerations.clear();
    collabStartSeq++;
    const list = [...activeSessions.values()];
    activeSessions.clear();
    for (const s of list) {
        try { await s.dispose(); } catch { /* 忽略 */ }
    }
}