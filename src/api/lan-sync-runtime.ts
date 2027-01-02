// 局域网同步运行层:状态、暂停/取消/继续、自动轮询与桌面端实时监听。
//
// 与 OneDrive 同步共用一套交互语义:
//   - 同一任务同一时间只跑一轮,手动/自动/实时互斥;
//   - 主循环按文件检查 AbortSignal,暂停/取消都让当前文件先完成,基线逐文件保留;
//   - 暂停后「继续同步」重新跑一轮三方比对,已完成的文件会自动跳过;
//   - 自动同步只在本窗口跑;多窗口用 localStorage 租约,避免重复推送;
//   - 实时同步:本机 fs.watch + 对端版本号轮询。任一方向有新改动都会触发,
//     不再只依赖分钟级自动同步拉取对端。
import type {Plugin} from "siyuan";
import {
    LanSyncTask,
    LanSyncReport,
    LanSyncSummaryStats,
    LanSyncProgress,
    SyncPlanChoice,
    parseLanSyncTasks,
    saveLanSyncTasks,
    runLanSyncTask,
    hasSyncBaseline,
    hasAnySyncBaseline,
    pickSyncFs,
    lanRemoteRevision,
    lanRevisionWsUrl,
    lanRemoteIdentity,
    formatLanSyncReport,
    startLanSyncServer,
    isLanSyncServerRunning,
    isLanAgentTaskOnline,
    lanSyncLocalClientId,
    resolveFolderMarkerName,
    isLanVersionDirPath,
    resolveLanPullDelaySec,
    resolveLanWatcherTimeoutMs,
    resolveLanProgressIntervalMs,
    relPathAllowed,
    runLanVersionCleanupIfDue,
    isLanSyncReportCompleteSuccess,
    summarizeLanSyncReportCompletion,
    SyncContentHooks,
} from "./lan-sync";
import {applyLanLinkAddressToTasks, applyLinksToConfig, lanUntrustedLinkConflictForTask, matchingLanLinksForTask, parseLanLinks, pausedLanLinkForTask, resolveLanTaskTarget, serializeLanLinks} from "../utils/lan-links";
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {deviceLocalRoot} from "../utils/sync-root";
import {isMobileFrontend} from "../utils/platform";
import {recordLanSyncRun} from "./lan-diagnostics";
import type {LanSyncRunTrigger} from "./lan-diagnostics";
import {
    createLanHistoryCollector,
    newLanHistoryRunId,
    saveLanHistoryDocLocal,
    type LanHistoryCollector,
    type LanHistoryDoc,
} from "../utils/lan-history";
import {recordLanSyncEvent} from "./lan-sync-events";
import {maybeRefreshLanFolderHealth, refreshLanFolderHealth} from "./lan-sync-health";
import {applySwitchedAddressToLinks} from "../utils/lan-auto-switch";
import {detailLog} from "../utils/lan-detail-log";
// 局域网同步不写内容版本(见 runLanSync 内 contentHooks 注释)
import {notifyAgentSynced, resolveLanSyncReconnectIntervalMs} from "./lan-sync-agent";
import {clearDetailLogAsync, detailEntries} from "../utils/lan-detail-log";
import {readDaemonInfo} from "../utils/daemon-client";
import {noteLanSystemError} from "./lan-sync-stats";

type PluginWithConfig = Plugin & {config: any};

// ----- 运行状态(侧边栏/任务对话框共用) -----

export type LanSyncRunPhase = "running" | "paused" | "done" | "error" | "cancelled";

export interface LanSyncRunState {
    taskId: string;
    phase: LanSyncRunPhase;
    message: string;
    startedAt: number;
    finishedAt?: number;
    preview?: boolean;
    error?: string;
    cancelled?: boolean;
    paused?: boolean;
    summary?: {
        pushed: number;
        pulled: number;
        deletedRemote: number;
        deletedLocal?: number;
        remoteDeleted: number;
        ignoredRemoteDeletes?: number;
        ignoredDeletes?: number;
        conflicts: number;
        autoMerged?: number;
        skipped: number;
        localChanges?: number;
        localAdditions?: number;
        localDeletions?: number;
        revertedLocal?: number;
        renamedLocal?: number;
        renamedRemote?: number;
        /** 本轮失败项数量（推送/拉取/删除失败与收尾校验未通过，参考 Syncthing pullErrNum） */
        failedItems?: number;
        /** 收尾校验未通过的路径数 */
        verifyFailed?: number;
        /** 有大文件只下载了一部分，断点已保留、尚待续传 */
        incomplete?: boolean;
        /** 时间片用完提前结束，仍待自动续跑 */
        partial?: boolean;
        /** 文件夹摘要统计（参考 Syncthing FolderSummary） */
        stats?: LanSyncSummaryStats;
    };
}

export const LAN_SYNC_STATE_EVENT = "syfe-lan-sync-state";
export const LAN_SYNC_STATE_KEY = "syfe-lan-sync-states";

/**
 * 0.6.1133：运行状态与运行中任务、活动运行控制共享运行时生命周期计划。
 * 运行状态映射、运行中任务集合、已加载标记与活动运行控制表提升到全局运行时；热更新后新旧 bundle 共用同一份运行状态与运行中集合，已加载命中直接复用共享映射、未命中才读取本地存储并提交，发布状态更新共享映射并按需写盘派发事件，重载时保留共享运行中任务的实时进度，任务开始占用共享运行集合拒绝重复启动，结束按当前活动运行归属释放，避免跨 bundle 运行状态互相覆盖、重复启动同一任务或控制旧运行失效。
 */
export type LanRunStateStoreSharedPhase = "init-existing" | "init-new" | "load-hit" | "load-miss" | "load-commit" | "publish" | "reload" | "acquire" | "release";
export interface LanRunStateStoreSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    useSharedStates: boolean;
    loadStorage: boolean;
    commitLoadedStates: boolean;
    updateSharedState: boolean;
    persistState: boolean;
    preserveRunning: boolean;
    acquireTask: boolean;
    releaseTask: boolean;
}
export function lanRunStateStoreSharedLifecyclePlan(sharedValid: boolean, guard: boolean, persist: boolean, phase: LanRunStateStoreSharedPhase): LanRunStateStoreSharedPlan {
    const off: LanRunStateStoreSharedPlan = {proceed: false, reuseShared: false, createShared: false, useSharedStates: false, loadStorage: false, commitLoadedStates: false, updateSharedState: false, persistState: false, preserveRunning: false, acquireTask: false, releaseTask: false};
    const known: LanRunStateStoreSharedPhase[] = ["init-existing", "init-new", "load-hit", "load-miss", "load-commit", "publish", "reload", "acquire", "release"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "load-hit") return {...off, proceed: true, useSharedStates: true};
    if (phase === "load-miss") return {...off, proceed: true, loadStorage: true};
    if (phase === "load-commit") return {...off, proceed: true, commitLoadedStates: true};
    if (phase === "publish") return {...off, proceed: true, updateSharedState: true, persistState: persist === true};
    if (phase === "reload") return {...off, proceed: true, preserveRunning: true};
    if (phase === "acquire") return guard === true ? {...off, proceed: true, acquireTask: true} : off;
    return guard === true ? {...off, proceed: true, releaseTask: true} : off;
}
export function lanRunStateStoreSharedLifecycle1133ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanRunStateStoreSharedLifecyclePlan;
    const initOld = p(true, true, false, "init-existing");
    const initOldMissing = p(false, true, false, "init-existing");
    const initNew = p(false, false, false, "init-new");
    const initNewExisting = p(true, false, false, "init-new");
    const hit = p(true, true, false, "load-hit");
    const miss = p(true, true, false, "load-miss");
    const commit = p(true, true, false, "load-commit");
    const pubPersist = p(true, true, true, "publish");
    const pubMemory = p(true, true, false, "publish");
    const reload = p(true, true, false, "reload");
    const acquire = p(true, true, false, "acquire");
    const acquireDup = p(true, false, false, "acquire");
    const release = p(true, true, false, "release");
    const releaseStale = p(true, false, false, "release");
    const invalidHit = p(false, true, false, "load-hit");
    const unknown = p(true, true, true, "unknown" as LanRunStateStoreSharedPhase);
    const off = (x: LanRunStateStoreSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.useSharedStates === false && x.loadStorage === false && x.commitLoadedStates === false && x.updateSharedState === false && x.persistState === false && x.preserveRunning === false && x.acquireTask === false && x.releaseTask === false;
    const checks = [
        {name: "初始化发现已有有效共享运行状态运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享运行状态运行时创建共享状态映射、运行中集合与活动运行表，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "运行状态已加载命中直接复用共享映射，不重复读取本地存储", pass: hit.proceed === true && hit.useSharedStates === true && hit.loadStorage === false && hit.commitLoadedStates === false},
        {name: "运行状态未加载轮到加载时读取本地存储并提交共享映射与已加载标记", pass: miss.proceed === true && miss.loadStorage === true && miss.useSharedStates === false && commit.proceed === true && commit.commitLoadedStates === true},
        {name: "发布运行状态更新共享映射并按需写盘，不持久化时只更新共享内存态", pass: pubPersist.proceed === true && pubPersist.updateSharedState === true && pubPersist.persistState === true && pubMemory.updateSharedState === true && pubMemory.persistState === false},
        {name: "重载运行状态保留共享运行中任务，重新加载后恢复这些任务的实时进度", pass: reload.proceed === true && reload.preserveRunning === true && reload.updateSharedState === false},
        {name: "任务开始占用共享运行中集合且重复启动被拒绝，结束按当前活动运行归属释放", pass: acquire.proceed === true && acquire.acquireTask === true && off(acquireDup) && release.proceed === true && release.releaseTask === true && off(releaseStale)},
        {name: "未知运行状态共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalidHit)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
type LanSyncControlAction = "pause" | "cancel";
interface ActiveLanRun {
    taskId: string;
    controller: AbortController;
    intent?: LanSyncControlAction;
}
export interface LanRunStateSharedRuntimeState {
    runStates: Map<string, LanSyncRunState>;
    runningTasks: Set<string>;
    activeRuns: Map<string, ActiveLanRun>;
    loaded: boolean;
}
const lanRunStateSharedFallback: LanRunStateSharedRuntimeState = {runStates: new Map(), runningTasks: new Set(), activeRuns: new Map(), loaded: false};
export function lanRunStateSharedRuntime(): LanRunStateSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanRunStateSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.runStates instanceof Map && existing.runningTasks instanceof Set && existing.activeRuns instanceof Map && typeof existing.loaded === "boolean");
        const init = lanRunStateStoreSharedLifecyclePlan(valid, true, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanRunStateSharedRuntimeState;
        if (init.createShared) {
            const created: LanRunStateSharedRuntimeState = {runStates: new Map(), runningTasks: new Set(), activeRuns: new Map(), loaded: false};
            g.__syfeLanRunStateSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanRunStateSharedFallback;
}
const lanRunStateShared = lanRunStateSharedRuntime();
const runningTasks = lanRunStateShared.runningTasks;
const runStates = lanRunStateShared.runStates;
const activeRuns = lanRunStateShared.activeRuns;

function loadRunStates(): void {
    const hit = lanRunStateStoreSharedLifecyclePlan(true, true, false, "load-hit");
    if (hit.proceed && hit.useSharedStates && lanRunStateShared.loaded) return;
    const miss = lanRunStateStoreSharedLifecyclePlan(true, true, false, "load-miss");
    if (!miss.proceed || !miss.loadStorage) return;
    try {
        const raw = localStorage.getItem(LAN_SYNC_STATE_KEY);
        const data = raw ? JSON.parse(raw) : null;
        if (data && typeof data === "object") for (const [id, st] of Object.entries<any>(data)) {
            if (!st || typeof st !== "object") continue;
            const startedAt = Number(st.startedAt) || 0;
            // 超过 30 分钟仍显示 running:大概率是上次插件重载/崩溃留下的状态
            const staleRunning = st.phase === "running" && startedAt > 0 && Date.now() - startedAt > 30 * 60_000;
            // 带 summary 的 running 说明上一轮其实已经收尾(旧版本没来得及写 phase=done)
            const looksDone = st.phase === "running" && !!st.summary;
            const rawPhase = String(st.phase || "");
            const phase: LanSyncRunPhase = rawPhase === "running"
                ? (looksDone ? "done" : staleRunning ? "error" : "running")
                : rawPhase === "paused" || rawPhase === "cancelled" ? rawPhase
                    : rawPhase === "done" ? "done" : (st.summary ? "done" : "error");
            runStates.set(id, {
                taskId: id,
                phase,
                message: looksDone ? "同步完成" : staleRunning ? "上次同步被中断" : String(st.message || ""),
                startedAt,
                finishedAt: Number(st.finishedAt) || Date.now(),
                preview: st.preview === true,
                error: staleRunning ? "上次同步被中断" : (st.error ? String(st.error) : undefined),
                cancelled: st.cancelled === true || rawPhase === "cancelled" || undefined,
                paused: st.paused === true || rawPhase === "paused" || undefined,
                summary: st.summary,
            });
        }
    } catch {
        // 坏数据当没有
    }
    const commit = lanRunStateStoreSharedLifecyclePlan(true, true, false, "load-commit");
    if (commit.proceed && commit.commitLoadedStates) lanRunStateShared.loaded = true;
}

function persistRunStates(): void {
    try {
        const out: Record<string, LanSyncRunState> = {};
        for (const [id, st] of runStates) out[id] = st;
        localStorage.setItem(LAN_SYNC_STATE_KEY, JSON.stringify(out));
    } catch {
        // localStorage 不可用:只保留内存态
    }
}

function publishLanState(state: LanSyncRunState, persist = false): void {
    const pub = lanRunStateStoreSharedLifecyclePlan(true, true, persist, "publish");
    if (pub.proceed && pub.updateSharedState) runStates.set(state.taskId, state);
    if (pub.persistState) persistRunStates();
    try {
        window.dispatchEvent(new CustomEvent(LAN_SYNC_STATE_EVENT, {detail: {...state}}));
    } catch {
        // 非浏览器环境忽略
    }
}

export function getLanSyncState(taskId: string): LanSyncRunState | undefined {
    loadRunStates();
    return runStates.get(taskId);
}

export function getLanSyncStates(): Record<string, LanSyncRunState> {
    loadRunStates();
    const out: Record<string, LanSyncRunState> = {};
    for (const [id, st] of runStates) out[id] = st;
    return out;
}

/** 其他窗口写 localStorage 后重读;本窗口正在跑的任务保留实时进度。 */
export function reloadLanSyncStates(): Record<string, LanSyncRunState> {
    const reload = lanRunStateStoreSharedLifecyclePlan(true, true, false, "reload");
    const localRunning = new Map<string, LanSyncRunState>();
    if (reload.proceed && reload.preserveRunning) {
        for (const [id, st] of runStates) {
            if (runningTasks.has(id)) localRunning.set(id, st);
        }
    }
    lanRunStateShared.loaded = false;
    runStates.clear();
    loadRunStates();
    for (const [id, st] of localRunning) runStates.set(id, st);
    return getLanSyncStates();
}

export function isLanTaskRunning(taskId: string): boolean {
    return runningTasks.has(taskId);
}

// ----- 暂停/取消/继续 -----

const LAN_CONTROL_KEY_PREFIX = "syfe-lan-sync-control:";

function applyLanControl(taskId: string, action: LanSyncControlAction): boolean {
    const active = activeRuns.get(taskId);
    if (!active) return false;
    active.intent = action;
    const st = runStates.get(taskId);
    if (st?.phase === "running") {
        publishLanState({
            ...st,
            message: action === "pause"
                ? "正在暂停:当前文件完成后停止…"
                : "正在取消:当前文件完成后停止…",
        });
    }
    active.controller.abort();
    return true;
}

function requestLanControl(taskId: string, action: LanSyncControlAction): boolean {
    if (applyLanControl(taskId, action)) return true;
    // 任务可能跑在另一个窗口(自动同步)。用 localStorage 命令通知持有 active run 的窗口。
    try {
        localStorage.setItem(LAN_CONTROL_KEY_PREFIX + taskId, JSON.stringify({action, at: Date.now()}));
    } catch {
        // localStorage 不可用时退化为仅本窗口控制
    }
    const st = getLanSyncState(taskId);
    if (st?.phase === "running") {
        publishLanState({
            ...st,
            phase: action === "pause" ? "paused" : "cancelled",
            message: action === "pause" ? "已暂停,可继续同步" : "同步已取消(已完成部分保留)",
            error: undefined,
            cancelled: true,
            paused: action === "pause" || undefined,
            finishedAt: Date.now(),
        }, true);
        return true;
    }
    return false;
}

export function pauseLanSyncTask(taskId: string): boolean {
    return requestLanControl(taskId, "pause");
}

export function cancelLanSyncTask(taskId: string): boolean {
    const st = getLanSyncState(taskId);
    if (!st) return false;
    // 任务可能跑在另一个窗口:即使本窗口没有 active run,也要先发取消命令,
    // 否则只改本窗口状态、对端窗口的同步会继续写文件。
    if (st.phase === "running") return requestLanControl(taskId, "cancel");
    if (st.phase === "paused") {
        publishLanState({
            ...st,
            phase: "cancelled",
            message: "同步已取消(已完成部分保留)",
            error: undefined,
            cancelled: true,
            paused: undefined,
            finishedAt: Date.now(),
        }, true);
        return true;
    }
    return false;
}

export interface LanSyncRunOptions {
    choices?: Record<string, SyncPlanChoice>;
    /** 任务级冲突策略（逐项 choices 优先；缺省保持旧行为 keep-both） */
    conflictStrategy?: "keep-both" | "smart-merge" | "local-wins" | "remote-wins" | "newer-wins" | "skip";
    signal?: AbortSignal;
    /** 触发方式,用于同步记录;默认手动。 */
    trigger?: LanSyncRunTrigger;
    /** 本轮时间上限;设备隧道默认 8 分钟,到点自动续跑 */
    budgetMs?: number;
    /** 只处理这些相对路径(其余路径基线保留) */
    onlyPaths?: string[];
    /** 强制同步这些路径:绕过规则、单文件上限与墓碑 */
    forcePaths?: string[];
    /** 用户已确认批量删除保护挂起的删除项；本轮放行推断删除 */
    allowBulkDeletes?: boolean;
    /** 仅拉取任务：还原本地更改（参考 Syncthing Receive Only Revert） */
    receiveOnlyRevert?: boolean;
    /** 仅推送任务：覆盖对端更改（参考 Syncthing Send Only Override Changes） */
    overrideRemote?: boolean;
    /** 本轮同步记录/内容快照 ID(daemon 路径由渲染层生成,保证两边写同一份) */
    historyRunId?: string;
    /** 内容快照落盘回调(daemon 内直接写工作区 external 目录);缺省写本机运行态目录 */
    onHistoryDoc?: (doc: LanHistoryDoc) => Promise<void> | void;
}

function makeLanHistoryHooks(collector: LanHistoryCollector): SyncContentHooks {
    return {
        canCaptureHistory: (rel, size) => collector.canCapture(rel, size),
        onFileHistory: entry => collector.record(entry),
    };
}

async function persistLanHistoryDoc(
    plugin: PluginWithConfig,
    runId: string,
    taskId: string,
    collector: LanHistoryCollector,
    options?: LanSyncRunOptions,
): Promise<void> {
    const doc = collector.doc(runId, taskId);
    if (!doc) return;
    try {
        if (options?.onHistoryDoc) await options.onHistoryDoc(doc);
        else await saveLanHistoryDocLocal(doc);
    } catch (e) {
        console.warn("[siyuan-file-editor] 写入局域网同步历史快照失败:", e);
    }
}

// ===== 进程隔离:引擎跑在 daemon 里 =====
//
// 为什么不放渲染进程:插件代码和 UI 共用一条主线程,一次被云盘机会锁挡住的
// 同步读就会把整页(连同局域网 HTTP 服务)冻住。daemon 是 ELECTRON_RUN_AS_NODE
// 起的独立进程,页面重载/卡顿都伤不到它,这也是 Syncthing「传输与界面分离」的做法。
const daemonSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

// daemon 自己也会调 runLanSync(自动续跑、定时任务),那时不能再「委派给 daemon」——
// 否则会绕回 HTTP 自己调自己,丢掉中止信号。
let engineHostIsDaemon = false;

/** 由 daemon/main.ts 在启动时调用:标记当前进程就是后台引擎宿主。 */
export function markLanSyncEngineInDaemon(): void {
    engineHostIsDaemon = true;
}

function kernelApiBase(): string {
    try {
        return `${location.protocol}//${location.host}`;
    } catch {
        return "";
    }
}

interface DaemonRunState {
    progress?: string;
    done?: boolean;
    error?: string;
    report?: unknown;
    switchedUrl?: string;
}

/** 参考 Syncthing d71087490：不读取正文的 HTTP 响应也必须显式释放，避免浏览器/网络栈长期占住连接。 */
async function discardFetchResponseBody(resp: Response | null | undefined): Promise<void> {
    try { await (resp as any)?.body?.cancel?.(); } catch { /* 忽略 */ }
}

async function daemonCall(info: {port: number; token: string}, route: string, init: RequestInit, timeoutMs = 15000): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        return await fetch(`http://127.0.0.1:${info.port}${route}`, {
            ...init,
            headers: {"x-syfe-token": info.token, "Content-Type": "application/json", ...(init.headers || {})},
            signal: ctrl.signal,
        });
    } catch (e) {
        // 超时 abort 在 Chromium 里只会抛 "signal is aborted without reason",用户完全看不懂;
        // 换成明确的后台服务响应超时提示(调用方的日志/界面都直接展示 message)。
        if (ctrl.signal.aborted) throw new Error(`后台同步服务响应超时(${Math.round(timeoutMs / 1000)}s)`);
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

/** 引擎能否交给 daemon:桌面端 + 未显式关闭 + daemon 起得来 */
async function canRunInDaemon(plugin: PluginWithConfig): Promise<{port: number; token: string} | null> {
    if (engineHostIsDaemon) return null;
    if (isMobileFrontend()) return null;
    if (plugin?.config?.lanSyncUseDaemon === false) return null;
    try {
        const {ensureDaemon} = await import("../utils/daemon-client");
        const info = await ensureDaemon();
        // 老 daemon 没有 /lan-sync/state:探测一次,失败就退回进程内。
        // 注意只能用 GET 探活——POST /lan-sync/run 会真的驱动一次运行,
        // 面板每 3 秒轮询一次就会把正在跑的任务状态冲掉。
        const probe = await daemonCall(info, "/lan-sync/state?taskId=__probe__", {method: "GET"}, 5000);
        // 探活只看状态码，不消费正文；显式取消，避免每轮探测留下未读完的响应流。
        await discardFetchResponseBody(probe);
        if (probe.status === 404) return null;
        return {port: info.port, token: info.token};
    } catch {
        return null;
    }
}

/** 把「后台同步低优先级」设置同步给后台 daemon（参考 Syncthing SetLowPriority；失败不阻塞设置保存）。 */
export async function applyLanDaemonLowPriority(plugin: PluginWithConfig, lowPriority = plugin?.config?.lanSyncLowPriority === true): Promise<any | null> {
    if (isMobileFrontend()) return null;
    try {
        const {ensureDaemon} = await import("../utils/daemon-client");
        const info = await ensureDaemon();
        const res = await daemonCall(info, "/lan-sync/priority", {method: "POST", body: JSON.stringify({lowPriority: lowPriority === true})}, 5000);
        const json = await res.json().catch(() => null);
        return res.ok ? json : null;
    } catch {
        return null;
    }
}

// daemon 换了地址(换热点/换 Wi-Fi 后自动切网)时,渲染层负责回写任务地址、链路地址与事件
async function applyDaemonSwitchedUrl(plugin: PluginWithConfig, task: LanSyncTask, switchedUrl: string): Promise<void> {
    const oldUrl = String(task.remoteUrl || "").trim();
    const newUrl = String(switchedUrl || "").trim().replace(/\/+$/, "");
    if (!newUrl || newUrl === oldUrl.replace(/\/+$/, "")) return;
    applySwitchedAddressToLinks(plugin.config, oldUrl, newUrl);
    const fresh = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    const hit = fresh.find(t => t.id === task.id);
    if (hit) hit.remoteUrl = newUrl;
    await saveLanSyncTasks(plugin, fresh);
    task.remoteUrl = newUrl;
    let ipPort = newUrl.replace(/^https?:\/\//i, "");
    recordLanSyncEvent({
        source: "client",
        kind: "run",
        taskId: task.id,
        taskName: task.name,
        message: `地址不可达，已自动切换到 ${ipPort}`,
        detail: {旧地址: oldUrl, 新地址: newUrl},
    });
    detailLog(task.id, "info", "lan-auto-switch", `换网自动切换地址:${oldUrl} → ${newUrl}`, {data: {旧地址: oldUrl, 新地址: newUrl}});
}

async function runLanSyncInDaemon(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    preview: boolean,
    onProgress: LanSyncProgress | undefined,
    options: LanSyncRunOptions | undefined,
    daemon: {port: number; token: string},
    signal: AbortSignal,
    historyRunId: string,
): Promise<LanSyncReport> {
    const body = JSON.stringify({
        task,
        preview,
        choices: options?.choices,
        conflictStrategy: options?.conflictStrategy,
        onlyPaths: options?.onlyPaths,
        forcePaths: options?.forcePaths,
        allowBulkDeletes: options?.allowBulkDeletes === true,
        receiveOnlyRevert: options?.receiveOnlyRevert === true,
        overrideRemote: options?.overrideRemote === true,
        // 后台 daemon 独立进程跑完整任务即可:不走时间片分段。否则 daemon 内部到点自动续跑时
        // job 已被标成 done,页面轮询会提前把“本轮完成”记成“同步完成”,并重复写历史记录。
        budgetMs: options?.budgetMs ?? 0,
        trigger: options?.trigger,
        historyRunId,
        kernelBase: kernelApiBase(),
        token: String((window as any)?.siyuan?.config?.api?.token || ""),
        lanSyncToken: String(plugin.config?.lanSyncToken || ""),
        lanSyncAutoSwitch: plugin.config?.lanSyncAutoSwitch !== false,
        lanSyncMaxFolderConcurrency: plugin.config?.lanSyncMaxFolderConcurrency,
        lanSyncProgressIntervalSec: plugin.config?.lanSyncProgressIntervalSec,
        lanSyncMaxSendKbps: plugin.config?.lanSyncMaxSendKbps,
        lanSyncMaxRecvKbps: plugin.config?.lanSyncMaxRecvKbps,
        lanSyncLimitBandwidthInLan: plugin.config?.lanSyncLimitBandwidthInLan !== false,
        lanSyncAlwaysLocalNets: String(plugin.config?.lanSyncAlwaysLocalNets || ""),
        lanSyncMinHomeDiskFree: String(plugin.config?.lanSyncMinHomeDiskFree || ""),
        lanSyncAuditEnabled: plugin.config?.lanSyncAuditEnabled === true,
        lanSyncAuditFile: String(plugin.config?.lanSyncAuditFile || ""),
        lanSyncVerboseLog: plugin.config?.lanSyncVerboseLog === true,
        lanSyncDebugFacilities: String(plugin.config?.lanSyncDebugFacilities || ""),
        lanSyncLowPriority: plugin.config?.lanSyncLowPriority === true,
        lanLinks: String(plugin.config?.lanLinks || ""),
        externalStorageRoot: String(plugin.config?.externalStorageRoot || ""),
        lanSyncDataDir: String(plugin.config?.lanSyncDataDir || ""),
    });
    const started = await daemonCall(daemon, "/lan-sync/run", {method: "POST", body}, 45000);
    const startJson = await started.json().catch(() => null);
    if (!started.ok || !startJson?.ok) {
        const why = String(startJson?.error || started.status || "");
        // 后台已经在跑同一个任务:不当作失败,直接跟着它的进度走
        if (!/正在同步|already running/i.test(why)) {
            throw new Error(`后台同步启动失败: ${why}`);
        }
    }
    // 强制/定向同步必须由本轮参数启动:若后台已在跑另一轮(另一个窗口/实时同步的普通全量),
    // 不能直接挂过去轮询——那轮没有 onlyPaths/forcePaths,只会「同步 0 个文件」甚至被别的重启打断。
    const targetedRun = !!(options?.onlyPaths?.length || options?.forcePaths?.length);
    if (startJson?.alreadyRunning && targetedRun) {
        throw new Error("任务正在后台同步，请等当前同步完成后再强制同步");
    }
    let lastProgress = "";
    let lastStateJson = "";
    let stopped = false;
    for (;;) {
        if (signal.aborted && !stopped) {
            stopped = true;
            const stopResp = await daemonCall(daemon, "/lan-sync/stop", {method: "POST", body: JSON.stringify({taskId: task.id})}, 8000).catch(() => null);
            await discardFetchResponseBody(stopResp);
        }
        const resp = await daemonCall(daemon, `/lan-sync/state?taskId=${encodeURIComponent(task.id)}`, {method: "GET"}, 30000);
        const data = await resp.json().catch(() => null);
        if (data?.state) {
            // 把 daemon 里的状态镜像到本窗口(侧边栏/对话框都监听这一个来源);
            // 轮询间隔内状态未变化时不重复派发事件,避免进度节流被 600ms 轮询绕开。
            const stateJson = JSON.stringify(data.state);
            if (stateJson !== lastStateJson) {
                lastStateJson = stateJson;
                publishLanState(data.state as LanSyncRunState);
            }
        }
        const job = data?.job as DaemonRunState | null;
        if (job?.progress && job.progress !== lastProgress) {
            lastProgress = job.progress;
            onProgress?.(lastProgress);
        }
        if (job?.done) {
            if (job.switchedUrl) await applyDaemonSwitchedUrl(plugin, task, job.switchedUrl);
            if (job.error) throw new Error(job.error);
            return (job.report || {
                pushed: [], pulled: [], deletedRemote: [], deletedLocal: [], remoteDeleted: [], ignoredRemoteDeletes: [],
                conflicts: [], conflictCopies: [], skipped: [], partial: false, cancelled: false,
                localChanges: [], localAdditions: [], localDeletions: [], revertedLocal: [],
            }) as LanSyncReport;
        }
        await daemonSleep(600);
    }
}

export async function runLanSync(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
    options?: LanSyncRunOptions,
): Promise<LanSyncReport> {
    const historyRunId = options?.historyRunId || newLanHistoryRunId();
    // 每轮都按当前连接方式解析地址:切换链路/换网后即使配置里的旧任务还没刷新,
    // 自动/手动/实时同步也不会继续请求旧地址。
    task = resolveLanSyncTask(plugin?.config, task);
    if (runningTasks.has(task.id)) {
        throw new Error(`任务「${task.name || task.id}」正在同步,请稍候`);
    }
    // 桌面端优先把引擎交给 daemon(独立进程),渲染层只下发任务、拉进度。
    // daemon 不可用(移动端 / 老版本 / 起不来)时自动退回进程内执行。
    const daemonHost = await canRunInDaemon(plugin);
    if (daemonHost) {
        // canRunInDaemon 是异步的:两个入口(自动/手动/实时)同时触发时,在上面那次检查之后
        // 可能都已经通过;这里同步复查一次,避免重复 POST /lan-sync/run。
        if (runningTasks.has(task.id)) {
            throw new Error(`任务「${task.name || task.id}」正在同步,请稍候`);
        }
        const acquireDaemon = lanRunStateStoreSharedLifecyclePlan(true, !runningTasks.has(task.id), false, "acquire");
        if (!acquireDaemon.proceed || !acquireDaemon.acquireTask) {
            throw new Error(`任务「${task.name || task.id}」正在同步,请稍候`);
        }
        runningTasks.add(task.id);
        const startedAt = Date.now();
        const controller = new AbortController();
        const active: ActiveLanRun = {taskId: task.id, controller};
        activeRuns.set(task.id, active);
        let detachDaemonSignal: (() => void) | undefined;
        if (options?.signal) {
            if (options.signal.aborted) controller.abort();
            else {
                const forward = (): void => controller.abort();
                options.signal.addEventListener("abort", forward, {once: true});
                detachDaemonSignal = () => options.signal?.removeEventListener("abort", forward);
            }
        }
        publishLanState({
            taskId: task.id,
            phase: "running",
            message: preview ? "预览差异…" : "扫描本地与对端…(后台进程)",
            startedAt,
            preview,
        }, true);
        let finalReport: LanSyncReport | undefined;
        try {
            const report = await runLanSyncInDaemon(plugin, task, preview, onProgress, options, daemonHost, controller.signal, historyRunId);
            finalReport = report;
            // 后台跑完必须把「完成」写回本地状态:以前只镜像 daemon 的瞬时状态,
            // 轮询恰好在 done 前结束,localStorage 就永远停在 running,下次打开思源
            // 被 markStaleLanRunning 判成「上次同步已中断」——明明同步成功了却显示失败。
            const cancelled = !!report.cancelled;
            const completion = summarizeLanSyncReportCompletion(report, {preview, cancelled});
            const doneState: LanSyncRunState = {
                taskId: task.id,
                phase: cancelled ? "cancelled" : "done",
                message: completion.message,
                startedAt,
                finishedAt: Date.now(),
                preview,
                cancelled: cancelled || undefined,
                summary: {
                    pushed: report.pushed.length,
                    pulled: report.pulled.length,
                    renamedLocal: report.renamedLocal?.length || 0,
                    renamedRemote: report.renamedRemote?.length || 0,
                    deletedRemote: report.deletedRemote.length,
                    deletedLocal: report.deletedLocal.length,
                    remoteDeleted: report.remoteDeleted.length,
                    ignoredRemoteDeletes: report.ignoredRemoteDeletes?.length || 0,
                    ignoredDeletes: report.ignoredDeletes?.length || 0,
                    conflicts: report.conflicts.length + report.conflictCopies.length,
                    autoMerged: report.autoMerged?.length || 0,
                    skipped: report.skipped.length,
                    localChanges: report.localChanges?.length || 0,
                    localAdditions: report.localAdditions?.length || 0,
                    localDeletions: report.localDeletions?.length || 0,
                    revertedLocal: report.revertedLocal?.length || 0,
                    failedItems: completion.failureCount,
                    verifyFailed: completion.verifyFailed,
                    incomplete: completion.incomplete,
                    partial: completion.partial,
                    stats: report.stats,
                },
            };
            publishLanState(doneState, true);
            try {
                await recordLanSyncRun(plugin, task, {
                    id: historyRunId,
                    startedAt, preview, trigger: options?.trigger, report,
                    phase: cancelled ? "cancelled" : "done",
                    message: doneState.message,
                });
            } catch (e) {
                console.warn("[siyuan-file-editor] 写入局域网同步记录失败:", e);
            }
            // 只有真正成功收尾才通知对端任务记下完成时间；取消、时间片、断点或失败项都不能算成功。
            if (!preview && isLanSyncReportCompleteSuccess(report) && task.remoteRootId.startsWith("agent:")) {
                notifyAgentSynced(task.remoteRootId, Date.now());
            }
            return report;
        } catch (e) {
            const msg = String((e as Error)?.message || e);
            noteLanSyncTaskFailure(task, msg);
            publishLanState({
                taskId: task.id, phase: "error", message: msg, error: msg,
                startedAt, finishedAt: Date.now(), preview,
            }, true);
            throw e;
        } finally {
            detachDaemonSignal?.();
            const releaseDaemon = lanRunStateStoreSharedLifecyclePlan(true, activeRuns.get(task.id) === active, false, "release");
            if (releaseDaemon.proceed && releaseDaemon.releaseTask) {
                runningTasks.delete(task.id);
                activeRuns.delete(task.id);
            }
            noteLiveSyncRunFinished(task, finalReport);
        }
    }
    const acquireLocal = lanRunStateStoreSharedLifecyclePlan(true, !runningTasks.has(task.id), false, "acquire");
    if (!acquireLocal.proceed || !acquireLocal.acquireTask) {
        throw new Error(`任务「${task.name || task.id}」正在同步,请稍候`);
    }
    runningTasks.add(task.id);
    const startedAt = Date.now();
    const controller = new AbortController();
    const active: ActiveLanRun = {taskId: task.id, controller};
    activeRuns.set(task.id, active);
    // 时间片自动续跑只允许挂一次,避免每轮都叠加一条定时器链
    let continued = false;
    let detachExternal: (() => void) | undefined;
    if (options?.signal) {
        if (options.signal.aborted) controller.abort();
        else {
            const forward = (): void => controller.abort();
            options.signal.addEventListener("abort", forward, {once: true});
            detachExternal = () => options.signal?.removeEventListener("abort", forward);
        }
    }
    let controlStorageHandler: ((e: StorageEvent) => void) | undefined;
    if (typeof window !== "undefined") {
        controlStorageHandler = (e: StorageEvent): void => {
            if (e.key !== LAN_CONTROL_KEY_PREFIX + task.id || !e.newValue) return;
            if (activeRuns.get(task.id) !== active) return;
            try {
                const cmd = JSON.parse(e.newValue);
                if (Date.now() - Number(cmd?.at) > 15_000) return;
                if (cmd?.action === "pause" || cmd?.action === "cancel") {
                    active.intent = cmd.action;
                    controller.abort();
                }
            } catch {
                // 坏命令忽略
            }
        };
        window.addEventListener("storage", controlStorageHandler);
    }
    let state: LanSyncRunState = {
        taskId: task.id,
        phase: "running",
        message: preview ? "预览差异…" : "扫描本地与对端…",
        startedAt,
        preview,
    };
    publishLanState(state, true);
    const progressIntervalMs = resolveLanProgressIntervalMs(plugin?.config?.lanSyncProgressIntervalSec);
    let lastProgressAt = Date.now();
    let progressTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingProgressMsg = "";
    const flushProgress = (): void => {
        progressTimer = null;
        if (!pendingProgressMsg) return;
        pendingProgressMsg = "";
        lastProgressAt = Date.now();
        publishLanState(state);
    };
    const publishProgress = (msg: string): void => {
        state = {...state, message: msg};
        onProgress?.(msg);
        if (progressIntervalMs <= 0) {
            if (progressTimer) {
                clearTimeout(progressTimer);
                progressTimer = null;
            }
            pendingProgressMsg = "";
            lastProgressAt = Date.now();
            publishLanState(state);
            return;
        }
        const now = Date.now();
        if (now - lastProgressAt >= progressIntervalMs) {
            if (progressTimer) {
                clearTimeout(progressTimer);
                progressTimer = null;
            }
            pendingProgressMsg = "";
            lastProgressAt = now;
            publishLanState(state);
            return;
        }
        pendingProgressMsg = msg;
        if (!progressTimer) {
            progressTimer = setTimeout(flushProgress, Math.max(0, progressIntervalMs - (now - lastProgressAt)));
        }
    };
    const historyCollector = preview ? null : createLanHistoryCollector();
    let finalReport: LanSyncReport | undefined;
    try {
        const report = await runLanSyncTask(plugin, task, preview, publishProgress, {
            choices: options?.choices,
            conflictStrategy: options?.conflictStrategy,
            onlyPaths: options?.onlyPaths,
            forcePaths: options?.forcePaths,
            allowBulkDeletes: options?.allowBulkDeletes === true,
            receiveOnlyRevert: options?.receiveOnlyRevert === true,
            overrideRemote: options?.overrideRemote === true,
            signal: controller.signal,
            // 局域网同步不写「内容版本」版本库(单份 JSON 每次整份重写,批量首同步会卡死);
            // 这里只在内存收集少量小文本改动,整轮结束写一个独立的 per-run 快照文件供同步历史查看。
            contentHooks: historyCollector ? makeLanHistoryHooks(historyCollector) : undefined,
            budgetMs: options?.budgetMs
                ?? (task.remoteRootId.startsWith("agent:") ? 8 * 60_000 : 0),
        });
        finalReport = report;
        const paused = !!report.cancelled && active.intent === "pause";
        const cancelled = !!report.cancelled;
        const partial = !!report.partial && !paused && !cancelled && !preview;
        const completion = summarizeLanSyncReportCompletion(report, {preview, paused, cancelled});
        state = {
            ...state,
            phase: paused ? "paused" : cancelled ? "cancelled" : "done",
            message: completion.message,
            finishedAt: Date.now(),
            cancelled: cancelled || undefined,
            paused: paused || undefined,
            summary: {
                pushed: report.pushed.length,
                pulled: report.pulled.length,
                deletedRemote: report.deletedRemote.length,
                deletedLocal: report.deletedLocal.length,
                remoteDeleted: report.remoteDeleted.length,
                ignoredRemoteDeletes: report.ignoredRemoteDeletes?.length || 0,
                ignoredDeletes: report.ignoredDeletes?.length || 0,
                conflicts: report.conflicts.length + report.conflictCopies.length,
                autoMerged: report.autoMerged?.length || 0,
                skipped: report.skipped.length,
                localChanges: report.localChanges?.length || 0,
                localAdditions: report.localAdditions?.length || 0,
                localDeletions: report.localDeletions?.length || 0,
                revertedLocal: report.revertedLocal?.length || 0,
                renamedLocal: report.renamedLocal?.length || 0,
                renamedRemote: report.renamedRemote?.length || 0,
                failedItems: completion.failureCount,
                verifyFailed: completion.verifyFailed,
                incomplete: completion.incomplete,
                partial: completion.partial,
                stats: report.stats,
            },
        };
        publishLanState(state, true);
        if (historyCollector) await persistLanHistoryDoc(plugin, historyRunId, task.id, historyCollector, options);
        try {
            const noop = !report.pushed.length && !report.pulled.length
                && !report.deletedRemote.length && !report.deletedLocal.length
                && !report.remoteDeleted.length && !(report.ignoredRemoteDeletes?.length) && !report.conflicts.length
                && !report.conflictCopies.length && !(report.autoMerged?.length)
                && !(report.localChanges?.length) && !(report.localAdditions?.length)
                && !(report.localDeletions?.length) && !(report.revertedLocal?.length)
                && !report.skipped.length;
            // 实时同步由文件监听触发,无变更的重复扫描不写入历史,避免刷屏。
            if (!(options?.trigger === "live" && noop)) {
                await recordLanSyncRun(plugin, task, {
                    id: historyRunId,
                    startedAt,
                    preview,
                    trigger: options?.trigger,
                    report,
                    phase: paused ? "paused" : cancelled ? "cancelled" : "done",
                    message: state.message,
                });
            }
        } catch (e) {
            // 记录失败不影响同步结果
            console.warn("[siyuan-file-editor] 写入局域网同步记录失败:", e);
        }
        // 对端由 agent 隧道共享根时,把完成时间回传;手机端任务才不会一直显示「尚未同步」。
        // 只有真正成功收尾才回传：取消/时间片/断点/失败项都不能让手机端误以为已同步。
        if (!preview && isLanSyncReportCompleteSuccess(report) && task.remoteRootId.startsWith("agent:")) {
            notifyAgentSynced(task.remoteRootId, Date.now());
        }
        // 时间片用完:隔 2 秒自动续跑下一轮,直到没有剩余差异(用户暂停/取消则不续)
        if (partial && !continued) {
            continued = true;
            setTimeout(() => {
                const nextOptions = options ? {...options, historyRunId: undefined} : undefined;
                void runLanSync(plugin, task, false, onProgress, nextOptions).catch(e => {
                    console.warn("[siyuan-file-editor] 局域网同步续跑失败:", e);
                });
            }, 2000);
        }
        return report;
    } catch (e) {
        const msg = String((e as Error)?.message || e);
        noteLanSyncTaskFailure(task, msg);
        state = {...state, phase: "error", message: msg, error: msg, finishedAt: Date.now()};
        publishLanState(state, true);
        if (historyCollector) await persistLanHistoryDoc(plugin, historyRunId, task.id, historyCollector, options);
        try {
            await recordLanSyncRun(plugin, task, {
                id: historyRunId,
                startedAt,
                preview,
                trigger: options?.trigger,
                phase: "error",
                message: state.message,
                error: msg,
            });
        } catch (recordError) {
            console.warn("[siyuan-file-editor] 写入局域网同步记录失败:", recordError);
        }
        throw e;
    } finally {
        if (progressTimer) {
            clearTimeout(progressTimer);
            progressTimer = null;
        }
        pendingProgressMsg = "";
        detachExternal?.();
        if (controlStorageHandler && typeof window !== "undefined") {
            window.removeEventListener("storage", controlStorageHandler);
        }
        const releaseLocal = lanRunStateStoreSharedLifecyclePlan(true, activeRuns.get(task.id) === active, false, "release");
        if (releaseLocal.proceed && releaseLocal.releaseTask) {
            if (activeRuns.get(task.id) === active) activeRuns.delete(task.id);
            runningTasks.delete(task.id);
        }
        noteLiveSyncRunFinished(task, finalReport);
    }
}

export async function previewLanSync(plugin: PluginWithConfig, task: LanSyncTask, onProgress?: LanSyncProgress, signal?: AbortSignal): Promise<LanSyncReport> {
    return await runLanSync(plugin, task, true, onProgress, {signal});
}

// ----- 自动同步(按任务 autoMinutes 轮询;插件卸载时停表) -----

/**
 * 0.6.1115：自动同步周期检查定时器、启动首轮检查定时器与启动代次的共享运行时生命周期计划。
 * 两个定时器句柄与代次提升到全局运行时；热更新后新旧 bundle 共用同一周期定时器、同一启动首轮定时器与同一代次，旧定时回调需同时匹配共享句柄与共享代次，启动与停止在共享运行时上推进代次并清理旧句柄。
 */
export type LanAutoSyncTimersPhase = "init-existing" | "init-new" | "start-gate" | "install-startup" | "install-interval" | "startup-fire" | "interval-fire" | "stop";
export interface LanAutoSyncTimersPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    advanceEpoch: boolean;
    armStartup: boolean;
    armInterval: boolean;
    clearStartupSlot: boolean;
    clearStartupTimer: boolean;
    clearInterval: boolean;
    runTick: boolean;
}
export function lanAutoSyncTimersLifecyclePlan(sharedValid: boolean, handleCurrent: boolean, generationCurrent: boolean, phase: LanAutoSyncTimersPhase): LanAutoSyncTimersPlan {
    const off: LanAutoSyncTimersPlan = {proceed: false, reuseShared: false, createShared: false, advanceEpoch: false, armStartup: false, armInterval: false, clearStartupSlot: false, clearStartupTimer: false, clearInterval: false, runTick: false};
    const known: LanAutoSyncTimersPhase[] = ["init-existing", "init-new", "start-gate", "install-startup", "install-interval", "startup-fire", "interval-fire", "stop"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "start-gate") return {...off, proceed: true, advanceEpoch: true, armInterval: true};
    if (phase === "stop") return {...off, proceed: true, advanceEpoch: true, clearStartupTimer: true, clearInterval: true};
    if (generationCurrent !== true) return off;
    if (phase === "install-startup") return {...off, proceed: true, armStartup: true};
    if (phase === "install-interval") return {...off, proceed: true, armInterval: true};
    if (handleCurrent !== true) return off;
    if (phase === "startup-fire") return {...off, proceed: true, clearStartupSlot: true, runTick: true};
    return {...off, proceed: true, runTick: true};
}
export function lanAutoSyncTimersLifecycle1115ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAutoSyncTimersLifecyclePlan;
    const initOld = p(true, true, true, "init-existing");
    const initOldMissing = p(false, true, true, "init-existing");
    const initNew = p(false, false, false, "init-new");
    const initNewExisting = p(true, true, true, "init-new");
    const startLive = p(true, false, false, "start-gate");
    const startInvalid = p(false, true, true, "start-gate");
    const installStartup = p(true, false, true, "install-startup");
    const installStartupOldGen = p(true, true, false, "install-startup");
    const installInterval = p(true, false, true, "install-interval");
    const installIntervalOldGen = p(true, true, false, "install-interval");
    const startupLive = p(true, true, true, "startup-fire");
    const startupOldHandle = p(true, false, true, "startup-fire");
    const startupOldGen = p(true, true, false, "startup-fire");
    const intervalLive = p(true, true, true, "interval-fire");
    const intervalOldHandle = p(true, false, true, "interval-fire");
    const intervalOldGen = p(true, true, false, "interval-fire");
    const stopLive = p(true, true, true, "stop");
    const stopInvalid = p(false, true, true, "stop");
    const unknown = p(true, true, true, "unknown" as LanAutoSyncTimersPhase);
    const off = (x: LanAutoSyncTimersPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.advanceEpoch === false && x.armStartup === false && x.armInterval === false && x.clearStartupSlot === false && x.clearStartupTimer === false && x.clearInterval === false && x.runTick === false;
    const checks = [
        {name: "初始化发现已有有效共享自动同步定时器运行时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享自动同步定时器运行时创建周期定时器、启动定时器与代次状态", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "启动自动同步在共享运行时推进代次并允许安装周期检查定时器", pass: startLive.proceed === true && startLive.advanceEpoch === true && startLive.armInterval === true && startLive.armStartup === false && off(startInvalid)},
        {name: "当前代允许安装启动首轮检查定时器，旧代拒绝安装", pass: installStartup.proceed === true && installStartup.armStartup === true && installStartup.clearStartupSlot === false && off(installStartupOldGen)},
        {name: "当前代允许安装周期检查定时器，旧代拒绝安装", pass: installInterval.proceed === true && installInterval.armInterval === true && installInterval.runTick === false && off(installIntervalOldGen)},
        {name: "当前代且共享句柄匹配的启动首轮定时回调清除共享槽位并触发检查，旧句柄或旧代拒绝", pass: startupLive.proceed === true && startupLive.clearStartupSlot === true && startupLive.runTick === true && off(startupOldHandle) && off(startupOldGen)},
        {name: "当前代且共享句柄匹配的周期检查定时回调触发自动检查且不清周期槽位，旧句柄或旧代拒绝", pass: intervalLive.proceed === true && intervalLive.runTick === true && intervalLive.clearInterval === false && intervalLive.clearStartupSlot === false && off(intervalOldHandle) && off(intervalOldGen)},
        {name: "停止自动同步清理共享启动定时器与周期定时器并推进代次，无效共享拒绝且未知阶段全部拒绝", pass: stopLive.proceed === true && stopLive.clearStartupTimer === true && stopLive.clearInterval === true && stopLive.advanceEpoch === true && stopLive.runTick === false && off(stopInvalid) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanAutoSyncTimersRuntimeState {
    autoTimer: any;
    autoStartupTimer: any;
    autoStartEpoch: number;
}
const lanAutoSyncTimersFallback: LanAutoSyncTimersRuntimeState = {autoTimer: null, autoStartupTimer: null, autoStartEpoch: 0};
export function lanAutoSyncTimersRuntime(): LanAutoSyncTimersRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanAutoSyncTimersRuntime;
        const valid = !!(existing && typeof existing === "object"
            && "autoTimer" in existing && "autoStartupTimer" in existing
            && typeof existing.autoStartEpoch === "number" && Number.isFinite(existing.autoStartEpoch));
        const init = lanAutoSyncTimersLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanAutoSyncTimersRuntimeState;
        if (init.createShared) {
            const created: LanAutoSyncTimersRuntimeState = {autoTimer: null, autoStartupTimer: null, autoStartEpoch: 0};
            g.__syfeLanAutoSyncTimersRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanAutoSyncTimersFallback;
}

// 0.6.1115：周期检查定时器、启动首轮检查定时器与启动代次统一放在共享运行时 __syfeLanAutoSyncTimersRuntime。
const autoLastTry = new Map<string, number>();
// 自动同步失败原因去重:同一错误每轮都打 console.error 会刷屏,只在变化时打一条
const autoErrLast = new Map<string, string>();
// 自动同步连续失败次数与退避截止时间（参考 Syncthing PullerPauseS 指数退避）
const autoFailures = new Map<string, number>();
const autoBackoffUntil = new Map<string, number>();
// 自动同步因运行条件/暂停被跳过的原因（供调试与面板展示）
const autoConditionSkips = new Map<string, string>();
// 最近一次运行条件评估通过时命中的正向观察（参考 Android RunConditionMonitor.getRunDecisionExplanation）
const autoConditionAllows = new Map<string, string>();
function markLanConditionSkip(taskId: string, reason: string): void {
    autoConditionSkips.set(taskId, reason);
    autoConditionAllows.delete(taskId);
}
function markLanConditionAllowed(taskId: string, reasons?: string[]): void {
    autoConditionSkips.delete(taskId);
    const text = (Array.isArray(reasons) ? reasons : []).map(s => String(s || "").trim()).filter(Boolean).join(" · ");
    if (text) autoConditionAllows.set(taskId, text);
    else autoConditionAllows.delete(taskId);
}
function noteLanSyncTaskFailure(task: LanSyncTask, message: string): void {
    const msg = String(message || "").trim();
    if (!msg) return;
    // 用户暂停/取消触发的 AbortError 不算系统错误
    if (/abort|cancel|取消|已暂停/i.test(msg)) return;
    noteLanSystemError("同步", `任务「${task.name || task.id}」：${msg}`);
}

// ----- 定时全量重扫（参考 Syncthing RescanIntervalS + folder.Reschedule 随机抖动） -----
// 即使任务关闭了周期自动同步/实时监听，也能按间隔重新扫描两侧，弥补文件监听遗漏或网络盘无事件。
interface RescanSchedule {
    taskId: string;
    key: string;
    plugin: PluginWithConfig;
    intervalSec: number;
    nextAt: number;
    lastAt: number;
    lastSkipAt?: number;
    timer: ReturnType<typeof setTimeout> | null;
}
/**
 * 0.6.1116：定时全量重扫调度表、调度代次与定时回调的共享运行时生命周期计划。
 * 调度表 Map 与代次提升到全局运行时；热更新后新旧 bundle 共用同一调度表，新 bundle 同步调度时按 1059 计划清理旧定时器并重建新 plugin 闭包；定时回调与异步收尾仅当共享调度表仍持有本次调度对象且共享代次未变时才允许触发、更新状态与续期。
 */
export type LanRescanSchedulesPhase = "init-existing" | "init-new" | "sync-gate" | "schedule-install" | "timer-fire" | "run-guard" | "clear";
export interface LanRescanSchedulesPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    mutateMap: boolean;
    armTimer: boolean;
    clearTimerSlot: boolean;
    runRescan: boolean;
    continueRun: boolean;
    clearAll: boolean;
    advanceGeneration: boolean;
}
export function lanRescanSchedulesLifecyclePlan(sharedValid: boolean, scheduleCurrent: boolean, generationCurrent: boolean, phase: LanRescanSchedulesPhase): LanRescanSchedulesPlan {
    const off: LanRescanSchedulesPlan = {proceed: false, reuseShared: false, createShared: false, mutateMap: false, armTimer: false, clearTimerSlot: false, runRescan: false, continueRun: false, clearAll: false, advanceGeneration: false};
    const known: LanRescanSchedulesPhase[] = ["init-existing", "init-new", "sync-gate", "schedule-install", "timer-fire", "run-guard", "clear"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "sync-gate") return {...off, proceed: true, mutateMap: true};
    if (phase === "clear") return {...off, proceed: true, clearAll: true, advanceGeneration: true};
    if (generationCurrent !== true) return off;
    if (phase === "schedule-install") return {...off, proceed: true, armTimer: true};
    if (scheduleCurrent !== true) return off;
    if (phase === "timer-fire") return {...off, proceed: true, clearTimerSlot: true, runRescan: true};
    return {...off, proceed: true, continueRun: true};
}
export function lanRescanSchedulesLifecycle1116ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanRescanSchedulesLifecyclePlan;
    const initOld = p(true, true, true, "init-existing");
    const initOldMissing = p(false, true, true, "init-existing");
    const initNew = p(false, false, false, "init-new");
    const initNewExisting = p(true, true, true, "init-new");
    const syncLive = p(true, false, false, "sync-gate");
    const syncInvalid = p(false, true, true, "sync-gate");
    const install = p(true, false, true, "schedule-install");
    const installOldGen = p(true, true, false, "schedule-install");
    const fireLive = p(true, true, true, "timer-fire");
    const fireOldSched = p(true, false, true, "timer-fire");
    const fireOldGen = p(true, true, false, "timer-fire");
    const runLive = p(true, true, true, "run-guard");
    const runOldSched = p(true, false, true, "run-guard");
    const runOldGen = p(true, true, false, "run-guard");
    const clearLive = p(true, true, true, "clear");
    const clearInvalid = p(false, true, true, "clear");
    const unknown = p(true, true, true, "unknown" as LanRescanSchedulesPhase);
    const off = (x: LanRescanSchedulesPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.mutateMap === false && x.armTimer === false && x.clearTimerSlot === false && x.runRescan === false && x.continueRun === false && x.clearAll === false && x.advanceGeneration === false;
    const checks = [
        {name: "初始化发现已有有效共享定时重扫调度运行时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享定时重扫调度运行时创建调度表与代次状态", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "同步定时重扫调度在共享调度表上允许增删改条目，无效共享拒绝", pass: syncLive.proceed === true && syncLive.mutateMap === true && syncLive.armTimer === false && syncLive.clearAll === false && off(syncInvalid)},
        {name: "当前代允许为调度安装定时器，旧代拒绝安装", pass: install.proceed === true && install.armTimer === true && install.clearTimerSlot === false && install.runRescan === false && off(installOldGen)},
        {name: "当前调度对象且当前代的定时回调清除共享槽位并触发重扫，旧调度或旧代拒绝", pass: fireLive.proceed === true && fireLive.clearTimerSlot === true && fireLive.runRescan === true && off(fireOldSched) && off(fireOldGen)},
        {name: "异步重扫返回后仅共享调度表仍持有当前调度对象且代次未变才允许更新状态与续期，旧调度或旧代拒绝", pass: runLive.proceed === true && runLive.continueRun === true && runLive.runRescan === false && off(runOldSched) && off(runOldGen)},
        {name: "清空定时重扫调度清理共享调度表全部定时器并推进共享代次，无效共享拒绝", pass: clearLive.proceed === true && clearLive.clearAll === true && clearLive.advanceGeneration === true && clearLive.armTimer === false && off(clearInvalid)},
        {name: "未知定时重扫调度阶段一律拒绝且不操作共享调度表", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanRescanSchedulesRuntimeState {
    schedules: Map<string, RescanSchedule>;
    generation: number;
}
const lanRescanSchedulesFallback: LanRescanSchedulesRuntimeState = {schedules: new Map<string, RescanSchedule>(), generation: 0};
export function lanRescanSchedulesRuntime(): LanRescanSchedulesRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanRescanSchedulesRuntime;
        const valid = !!(existing && typeof existing === "object"
            && existing.schedules && typeof existing.schedules.get === "function" && typeof existing.schedules.set === "function"
            && typeof existing.schedules.values === "function" && typeof existing.generation === "number" && Number.isFinite(existing.generation));
        const init = lanRescanSchedulesLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanRescanSchedulesRuntimeState;
        if (init.createShared) {
            const created: LanRescanSchedulesRuntimeState = {schedules: new Map<string, RescanSchedule>(), generation: 0};
            g.__syfeLanRescanSchedulesRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanRescanSchedulesFallback;
}

/** 0.6.1059：定时全量重扫调度的所有者复用计划。任务间隔/根目录/忽略配置相同但插件实例已重载替换时不得复用旧闭包（旧定时器捕获旧 plugin 实例，会继续用旧宿主读写配置）；必须清掉旧定时器并按新 plugin 重建，同时把旧调度最近一次运行时间带到新调度。 */
export interface LanRescanScheduleReusePlan {
    reuse: boolean;
    clearTimer: boolean;
    create: boolean;
    preserveLastAt: boolean;
}
export function lanRescanScheduleReusePlan(hasPrev: boolean, sameKey: boolean, samePlugin: boolean): LanRescanScheduleReusePlan {
    if (hasPrev !== true) return {reuse: false, clearTimer: false, create: true, preserveLastAt: false};
    if (sameKey === true && samePlugin === true) return {reuse: true, clearTimer: false, create: false, preserveLastAt: true};
    return {reuse: false, clearTimer: true, create: true, preserveLastAt: true};
}

/** 测试用：0.6.1059 定时全量重扫调度在同配置新插件实例替换时的重建与旧定时器清理门控（8 项）。 */
export function lanRescanScheduleReuse1059ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const fresh = lanRescanScheduleReusePlan(false, false, false);
    const same = lanRescanScheduleReusePlan(true, true, true);
    const newPlugin = lanRescanScheduleReusePlan(true, true, false);
    const newKey = lanRescanScheduleReusePlan(true, false, true);
    const both = lanRescanScheduleReusePlan(true, false, false);
    const checks = [
        {name: "首次安排定时重扫创建新调度且无旧定时器可清", pass: fresh.create === true && fresh.reuse === false && fresh.clearTimer === false && fresh.preserveLastAt === false},
        {name: "同插件同配置复用既有调度且不清旧定时器不重复创建", pass: same.reuse === true && same.clearTimer === false && same.create === false && same.preserveLastAt === true},
        {name: "同配置同插件复用调度保留最近一次重扫时间", pass: same.preserveLastAt === true},
        {name: "同配置但插件实例已替换必须清理旧定时器", pass: newPlugin.clearTimer === true && newPlugin.reuse === false && newPlugin.create === true},
        {name: "同配置但插件实例已替换不得复用旧闭包必须重建", pass: newPlugin.reuse === false && newPlugin.create === true && newPlugin.preserveLastAt === true},
        {name: "配置变更即使同插件也清理旧定时器并重建调度", pass: newKey.clearTimer === true && newKey.create === true && newKey.reuse === false},
        {name: "配置与插件同时变化清理旧定时器并重建调度", pass: both.clearTimer === true && both.create === true && both.reuse === false},
        {name: "任何重建路径均保留旧最近运行时间且不会同时复用与新建", pass: newPlugin.preserveLastAt === true && newKey.preserveLastAt === true && both.preserveLastAt === true && fresh.reuse !== fresh.create && newPlugin.reuse !== newPlugin.create},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1060：实时同步异步轮次应用计划。运行条件评估、基线检查、同步执行、写回配置等 await 返回后必须重新确认 liveWatches 仍是本轮 watcher；轮次被停止/替换后不得继续写旧 live 状态、保存任务或记录过期事件，finally 只在持有锁时释放并只为当前 watcher 恢复待补拉取。 */
export type LanLiveRunApplyPhase = "conditions" | "baseline" | "run-result" | "before-save" | "after-save" | "catch" | "finally";
export interface LanLiveRunApplyPlan {
    proceed: boolean;
    mutateLive: boolean;
    saveTask: boolean;
    recordEvent: boolean;
    scheduleRetry: boolean;
    releaseLock: boolean;
    resumePending: boolean;
}
export function lanLiveRunApplyPlan(alive: boolean, phase: LanLiveRunApplyPhase): LanLiveRunApplyPlan {
    const live = alive === true;
    const off: LanLiveRunApplyPlan = {proceed: false, mutateLive: false, saveTask: false, recordEvent: false, scheduleRetry: false, releaseLock: false, resumePending: false};
    if (phase === "conditions") return {proceed: live, mutateLive: live, saveTask: false, recordEvent: false, scheduleRetry: live, releaseLock: false, resumePending: false};
    if (phase === "baseline") return {proceed: live, mutateLive: live, saveTask: false, recordEvent: false, scheduleRetry: false, releaseLock: false, resumePending: false};
    if (phase === "run-result") return {proceed: live, mutateLive: live, saveTask: false, recordEvent: live, scheduleRetry: false, releaseLock: false, resumePending: false};
    if (phase === "before-save") return {proceed: live, mutateLive: live, saveTask: live, recordEvent: false, scheduleRetry: false, releaseLock: false, resumePending: false};
    if (phase === "after-save") return {proceed: live, mutateLive: live, saveTask: false, recordEvent: live, scheduleRetry: false, releaseLock: false, resumePending: false};
    if (phase === "catch") return {proceed: live, mutateLive: live, saveTask: false, recordEvent: live, scheduleRetry: live, releaseLock: false, resumePending: false};
    if (phase === "finally") return {proceed: true, mutateLive: false, saveTask: false, recordEvent: false, scheduleRetry: false, releaseLock: true, resumePending: live};
    return off;
}

/** 测试用：0.6.1060 实时同步异步轮次在 watcher 停止/替换后的状态写回、事件、锁释放与待补拉取门控（8 项）。 */
export function lanLiveRunApply1060ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const cAlive = lanLiveRunApplyPlan(true, "conditions");
    const cDead = lanLiveRunApplyPlan(false, "conditions");
    const bAlive = lanLiveRunApplyPlan(true, "baseline");
    const bDead = lanLiveRunApplyPlan(false, "baseline");
    const rAlive = lanLiveRunApplyPlan(true, "run-result");
    const rDead = lanLiveRunApplyPlan(false, "run-result");
    const sAlive = lanLiveRunApplyPlan(true, "before-save");
    const sDead = lanLiveRunApplyPlan(false, "before-save");
    const aAlive = lanLiveRunApplyPlan(true, "after-save");
    const aDead = lanLiveRunApplyPlan(false, "after-save");
    const eAlive = lanLiveRunApplyPlan(true, "catch");
    const eDead = lanLiveRunApplyPlan(false, "catch");
    const fAlive = lanLiveRunApplyPlan(true, "finally");
    const fDead = lanLiveRunApplyPlan(false, "finally");
    const unknown = lanLiveRunApplyPlan(true, "unknown" as any);
    const checks = [
        {name: "运行条件评估返回后存活轮次继续并允许写状态与条件重试", pass: cAlive.proceed === true && cAlive.mutateLive === true && cAlive.scheduleRetry === true},
        {name: "运行条件评估返回后 watcher 已停止或替换则不再继续也不写状态", pass: cDead.proceed === false && cDead.mutateLive === false && cDead.scheduleRetry === false},
        {name: "基线检查返回后存活轮次继续执行同步且停止后静默返回", pass: bAlive.proceed === true && bDead.proceed === false && bDead.mutateLive === false},
        {name: "同步执行返回后旧 watcher 不再写抑制窗口与完成事件", pass: rAlive.proceed === true && rAlive.recordEvent === true && rDead.proceed === false && rDead.recordEvent === false},
        {name: "保存上次成功时间前校验存活且停止后不保存任务配置", pass: sAlive.proceed === true && sAlive.saveTask === true && sDead.proceed === false && sDead.saveTask === false},
        {name: "保存返回后旧 watcher 不再记录完成日志与事件", pass: aAlive.proceed === true && aAlive.recordEvent === true && aDead.proceed === false && aDead.recordEvent === false},
        {name: "失败分支旧 watcher 不再累加失败次数、安排退避或记录错误事件", pass: eAlive.proceed === true && eAlive.mutateLive === true && eAlive.scheduleRetry === true && eAlive.recordEvent === true && eDead.proceed === false && eDead.mutateLive === false && eDead.scheduleRetry === false && eDead.recordEvent === false},
        {name: "finally 始终允许释放已持有的锁但仅当前 watcher 恢复待补拉取且未知阶段全部拒绝", pass: fAlive.releaseLock === true && fAlive.resumePending === true && fDead.releaseLock === true && fDead.resumePending === false && unknown.proceed === false && unknown.releaseLock === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1061：自动同步启动链生命周期计划。启动后 20 秒首轮检查定时器与地址刷新/服务端启动/live 启动异步链必须绑定本次 start 代次；停止或重启后旧定时器与旧异步链不得再触发自动同步、启动旧 plugin 的服务端或实时监听；stop 必须清理启动定时器并递增代次。 */
export type LanAutoStartPhase = "startup-tick" | "refresh-settled" | "server-started" | "live-start" | "stop";
export interface LanAutoStartPlan {
    proceed: boolean;
    runTick: boolean;
    ensureServer: boolean;
    startLive: boolean;
    clearStartupTimer: boolean;
    invalidateGeneration: boolean;
}
export function lanAutoStartPlan(alive: boolean, phase: LanAutoStartPhase): LanAutoStartPlan {
    const live = alive === true;
    const off: LanAutoStartPlan = {proceed: false, runTick: false, ensureServer: false, startLive: false, clearStartupTimer: false, invalidateGeneration: false};
    if (phase === "stop") return {proceed: true, runTick: false, ensureServer: false, startLive: false, clearStartupTimer: true, invalidateGeneration: true};
    if (phase === "startup-tick") return live ? {proceed: true, runTick: true, ensureServer: false, startLive: false, clearStartupTimer: false, invalidateGeneration: false} : off;
    if (phase === "refresh-settled") return live ? {proceed: true, runTick: false, ensureServer: true, startLive: true, clearStartupTimer: false, invalidateGeneration: false} : off;
    if (phase === "server-started") return live ? {proceed: true, runTick: false, ensureServer: false, startLive: true, clearStartupTimer: false, invalidateGeneration: false} : off;
    if (phase === "live-start") return live ? {proceed: true, runTick: false, ensureServer: false, startLive: true, clearStartupTimer: false, invalidateGeneration: false} : off;
    return off;
}

/** 测试用：0.6.1061 自动同步启动首轮定时器与地址刷新/服务端/live 启动异步链的代次门控（8 项）。 */
export function lanAutoStartLifecycle1061ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const tickAlive = lanAutoStartPlan(true, "startup-tick");
    const tickDead = lanAutoStartPlan(false, "startup-tick");
    const refreshAlive = lanAutoStartPlan(true, "refresh-settled");
    const refreshDead = lanAutoStartPlan(false, "refresh-settled");
    const serverAlive = lanAutoStartPlan(true, "server-started");
    const serverDead = lanAutoStartPlan(false, "server-started");
    const liveAlive = lanAutoStartPlan(true, "live-start");
    const liveDead = lanAutoStartPlan(false, "live-start");
    const stop = lanAutoStartPlan(true, "stop");
    const unknownAlive = lanAutoStartPlan(true, "unknown" as any);
    const checks = [
        {name: "启动首轮定时器在本次 start 代次存活时触发自动同步", pass: tickAlive.proceed === true && tickAlive.runTick === true},
        {name: "启动后停止或重启导致旧首轮定时器到点不得再触发自动同步", pass: tickDead.proceed === false && tickDead.runTick === false},
        {name: "地址刷新完成且代次仍存活时继续检查服务端并准备启动实时监听", pass: refreshAlive.proceed === true && refreshAlive.ensureServer === true && refreshAlive.startLive === true},
        {name: "地址刷新完成前停止或重启则旧链不再启动服务端或实时监听", pass: refreshDead.proceed === false && refreshDead.ensureServer === false && refreshDead.startLive === false},
        {name: "服务端启动返回且代次仍存活时继续启动实时监听", pass: serverAlive.proceed === true && serverAlive.startLive === true},
        {name: "服务端启动返回前已停止或重启则不得用旧 plugin 启动实时监听", pass: serverDead.proceed === false && serverDead.startLive === false && liveDead.startLive === false},
        {name: "停止链必须清理启动首轮定时器并递增启动代次", pass: stop.proceed === true && stop.clearStartupTimer === true && stop.invalidateGeneration === true && stop.runTick === false && stop.startLive === false},
        {name: "启动链存活检查在 live 启动前仍生效且未知阶段默认全部拒绝", pass: liveAlive.proceed === true && liveAlive.startLive === true && unknownAlive.proceed === false && unknownAlive.ensureServer === false && unknownAlive.startLive === false && unknownAlive.clearStartupTimer === false && unknownAlive.invalidateGeneration === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1062：自动同步 tick 异步轮次应用计划。定时器/定时重扫发起的 lanAutoTick 在地址刷新、健康检查、版本清理、运行条件评估、基线检查与同步执行等 await 返回后必须重新确认所属启动代次或重扫调度仍存活；停止/重启或调度被替换后旧 tick 不得继续安排同步、保存任务、写自动退避状态或记录事件，finally 仍释放已持有的自动同步锁。 */
export type LanAutoTickPhase = "address" | "health" | "cleanup" | "condition" | "baseline" | "run-result" | "catch" | "finally";
export interface LanAutoTickApplyPlan {
    proceed: boolean;
    mutateState: boolean;
    saveTask: boolean;
    recordEvent: boolean;
    releaseLock: boolean;
}
export function lanAutoTickApplyPlan(alive: boolean, phase: LanAutoTickPhase): LanAutoTickApplyPlan {
    const live = alive === true;
    const off: LanAutoTickApplyPlan = {proceed: false, mutateState: false, saveTask: false, recordEvent: false, releaseLock: false};
    if (phase === "address" || phase === "health") return live ? {proceed: true, mutateState: false, saveTask: false, recordEvent: false, releaseLock: false} : off;
    if (phase === "cleanup") return live ? {proceed: true, mutateState: true, saveTask: false, recordEvent: true, releaseLock: false} : off;
    if (phase === "condition" || phase === "baseline") return live ? {proceed: true, mutateState: true, saveTask: false, recordEvent: false, releaseLock: false} : off;
    if (phase === "run-result") return live ? {proceed: true, mutateState: true, saveTask: true, recordEvent: true, releaseLock: false} : off;
    if (phase === "catch") return live ? {proceed: true, mutateState: true, saveTask: false, recordEvent: true, releaseLock: false} : off;
    if (phase === "finally") return {proceed: true, mutateState: false, saveTask: false, recordEvent: false, releaseLock: true};
    return off;
}

/** 测试用：0.6.1062 自动同步 tick 异步轮次在停止/重启或重扫调度替换后的应用门控（8 项）。 */
export function lanAutoTickApply1062ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aAlive = lanAutoTickApplyPlan(true, "address");
    const aDead = lanAutoTickApplyPlan(false, "address");
    const hAlive = lanAutoTickApplyPlan(true, "health");
    const hDead = lanAutoTickApplyPlan(false, "health");
    const cAlive = lanAutoTickApplyPlan(true, "cleanup");
    const cDead = lanAutoTickApplyPlan(false, "cleanup");
    const condAlive = lanAutoTickApplyPlan(true, "condition");
    const condDead = lanAutoTickApplyPlan(false, "condition");
    const bAlive = lanAutoTickApplyPlan(true, "baseline");
    const bDead = lanAutoTickApplyPlan(false, "baseline");
    const rAlive = lanAutoTickApplyPlan(true, "run-result");
    const rDead = lanAutoTickApplyPlan(false, "run-result");
    const eAlive = lanAutoTickApplyPlan(true, "catch");
    const eDead = lanAutoTickApplyPlan(false, "catch");
    const fAlive = lanAutoTickApplyPlan(true, "finally");
    const fDead = lanAutoTickApplyPlan(false, "finally");
    const unknown = lanAutoTickApplyPlan(true, "unknown" as any);
    const checks = [
        {name: "地址刷新返回后 tick 仍存活继续后续健康检查", pass: aAlive.proceed === true && aAlive.mutateState === false},
        {name: "地址刷新返回前已停止或重启则旧 tick 静默退出", pass: aDead.proceed === false && aDead.mutateState === false && aDead.releaseLock === false},
        {name: "健康检查返回后存活 tick 继续而停止后不继续", pass: hAlive.proceed === true && hDead.proceed === false && hDead.recordEvent === false},
        {name: "版本清理返回后旧 tick 不再记录清理事件", pass: cAlive.proceed === true && cAlive.recordEvent === true && cDead.proceed === false && cDead.recordEvent === false},
        {name: "运行条件评估返回后旧 tick 不再写条件跳过或允许标记", pass: condAlive.proceed === true && condAlive.mutateState === true && condDead.proceed === false && condDead.mutateState === false},
        {name: "基线检查返回后旧 tick 不再发布首轮状态或继续同步", pass: bAlive.proceed === true && bAlive.mutateState === true && bDead.proceed === false && bDead.mutateState === false},
        {name: "同步返回后旧 tick 不再保存任务配置或写退避与完成状态及事件", pass: rAlive.proceed === true && rAlive.saveTask === true && rAlive.mutateState === true && rAlive.recordEvent === true && rDead.proceed === false && rDead.saveTask === false && rDead.mutateState === false && rDead.recordEvent === false},
        {name: "失败分支旧 tick 不再写失败退避与日志且 finally 仅释放锁、未知阶段全部拒绝", pass: eAlive.proceed === true && eAlive.mutateState === true && eAlive.recordEvent === true && eDead.proceed === false && eDead.mutateState === false && eDead.recordEvent === false && fAlive.releaseLock === true && fDead.releaseLock === true && fDead.mutateState === false && fDead.saveTask === false && fDead.recordEvent === false && fAlive.mutateState === false && fAlive.saveTask === false && fAlive.recordEvent === false && unknown.proceed === false && unknown.releaseLock === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function resolveLanRescanIntervalSec(task: Pick<LanSyncTask, "rescanIntervalSec"> | null | undefined): number {
    const raw = Number(task?.rescanIntervalSec);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    // Syncthing 用整数秒；最少 1 秒，最多 7 天，防止误填极大值把定时器撑爆
    return Math.min(86400 * 7, Math.max(1, Math.floor(raw)));
}

/** Syncthing folder.Reschedule：在 3/4 ~ 5/4 个间隔之间随机取下一次扫描时间。 */
export function resolveLanRescanJitterMs(intervalSec: number, random = Math.random): number {
    const sec = Math.max(1, Math.floor(Number(intervalSec) || 0));
    return Math.round(sec * 1000 * (0.75 + Math.max(0, Math.min(1, random())) * 0.5));
}

function rescanScheduleKey(plugin: PluginWithConfig, task: LanSyncTask): string {
    const interval = resolveLanRescanIntervalSec(task);
    const root = deviceLocalRoot(resolveLanSyncTask(plugin.config, task));
    return `${interval}|${root}|${String(task?.ignoreSyntax || "")}`;
}

function armLanRescanTimer(plugin: PluginWithConfig, taskId: string, st: RescanSchedule, delay: number, gen: number): void {
    const rt = lanRescanSchedulesRuntime();
    const plan = lanRescanSchedulesLifecyclePlan(true, true, rt.generation === gen, "schedule-install");
    if (!plan.proceed || !plan.armTimer) return;
    st.timer = setTimeout(() => { void runLanScheduledRescan(plugin, taskId, st, gen); }, delay);
}

function syncLanRescanSchedules(plugin: PluginWithConfig): void {
    if (!plugin) return;
    const rt = lanRescanSchedulesRuntime();
    const syncPlan = lanRescanSchedulesLifecyclePlan(true, true, true, "sync-gate");
    if (!syncPlan.proceed || !syncPlan.mutateMap) return;
    const schedules = rt.schedules;
    const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks).map(t => resolveLanSyncTask(plugin.config, t));
    const keep = new Set<string>();
    for (const task of tasks) {
        const intervalSec = resolveLanRescanIntervalSec(task);
        if (intervalSec <= 0 || task.paused === true) continue;
        keep.add(task.id);
        const key = rescanScheduleKey(plugin, task);
        const prev = schedules.get(task.id);
        const reusePlan = lanRescanScheduleReusePlan(!!prev, !!prev && prev.key === key, !!prev && prev.plugin === plugin);
        if (reusePlan.reuse) continue;
        if (prev?.timer) clearTimeout(prev.timer);
        const delay = resolveLanRescanJitterMs(intervalSec);
        const st: RescanSchedule = {
            taskId: task.id,
            key,
            plugin,
            intervalSec,
            nextAt: Date.now() + delay,
            lastAt: reusePlan.preserveLastAt ? (prev?.lastAt || 0) : 0,
            timer: null,
        };
        schedules.set(task.id, st);
        armLanRescanTimer(plugin, task.id, st, delay, rt.generation);
        console.log(`[siyuan-file-editor] 局域网定时重扫已安排: ${task.name || task.id} 每 ${intervalSec} 秒（抖动后 ${Math.round(delay / 1000)} 秒）`);
    }
    for (const [id, st] of Array.from(schedules.entries())) {
        if (keep.has(id)) continue;
        if (st.timer) clearTimeout(st.timer);
        schedules.delete(id);
    }
}

function clearLanRescanSchedules(): void {
    const rt = lanRescanSchedulesRuntime();
    const plan = lanRescanSchedulesLifecyclePlan(true, true, true, "clear");
    if (!plan.proceed || !plan.clearAll) return;
    for (const st of rt.schedules.values()) {
        if (st.timer) clearTimeout(st.timer);
        st.timer = null;
    }
    rt.schedules.clear();
    if (plan.advanceGeneration) rt.generation++;
}

async function runLanScheduledRescan(plugin: PluginWithConfig, taskId: string, expected: RescanSchedule, expectedGen: number): Promise<void> {
    const rt = lanRescanSchedulesRuntime();
    const st = expected;
    if (!st) return;
    const entryPlan = lanRescanSchedulesLifecyclePlan(true, rt.schedules.get(taskId) === st, rt.generation === expectedGen, "timer-fire");
    if (!entryPlan.proceed || !entryPlan.runRescan) return;
    if (entryPlan.clearTimerSlot) st.timer = null;
    const canContinue = (): boolean => lanRescanSchedulesLifecyclePlan(true, rt.schedules.get(taskId) === st, rt.generation === expectedGen, "run-guard").continueRun === true;
    const freshTask = () => parseLanSyncTasks(plugin.config?.lanSyncTasks)
        .map(t => resolveLanSyncTask(plugin.config, t))
        .find(t => t.id === taskId);
    let task = freshTask();
    if (!task || resolveLanRescanIntervalSec(task) <= 0 || task.paused === true) {
        if (rt.schedules.get(taskId) === st) rt.schedules.delete(taskId);
        return;
    }
    try {
        recordLanSyncEvent({
            source: "client",
            kind: "ws",
            taskId,
            taskName: task.name || task.id,
            message: "定时全量重扫触发",
            detail: `间隔 ${st.intervalSec} 秒（RescanIntervalS，实际间隔按 75%~125% 随机抖动）`,
        });
        const attempted = await lanAutoTick(plugin, {onlyTaskId: taskId, rescanTaskId: taskId, guard: () => {
            const crt = lanRescanSchedulesRuntime();
            return crt.schedules.get(taskId) === st && crt.generation === expectedGen && st.plugin === plugin;
        }});
        if (!canContinue()) return;
        if (attempted.includes(taskId)) st.lastAt = Date.now();
        else st.lastSkipAt = Date.now();
    } catch (e) {
        if (!canContinue()) return;
        const msg = String((e as Error)?.message || e);
        st.lastSkipAt = Date.now();
        recordLanSyncEvent({source: "client", kind: "error", taskId, taskName: task.name || task.id, message: "定时全量重扫失败", detail: msg});
    }
    // 运行期间任务被删除/暂停/停止自动同步：不再续期
    if (!canContinue()) return;
    task = freshTask();
    const latestInterval = resolveLanRescanIntervalSec(task);
    if (!task || latestInterval <= 0 || task.paused === true) {
        rt.schedules.delete(taskId);
        return;
    }
    if (rescanScheduleKey(plugin, task) !== st.key) {
        // 间隔或根目录在运行期间改了：按新配置重建调度
        syncLanRescanSchedules(plugin);
        return;
    }
    const delay = resolveLanRescanJitterMs(st.intervalSec);
    st.nextAt = Date.now() + delay;
    armLanRescanTimer(plugin, taskId, st, delay, expectedGen);
}

/**
 * 拉取/实时同步失败后的指数退避毫秒数（参考 Syncthing PullerPauseS + folder.go pullPause）：
 * 基数秒取任务 pullPauseSec（空/0 = 1 秒），第 N 次连续失败等待 base × 2^(N-1)，最长 60 × base。
 */
export function resolveLanPullBackoffMs(task: Pick<LanSyncTask, "pullPauseSec"> | null | undefined, failures: number): number {
    const raw = Number(task?.pullPauseSec);
    const baseSec = Number.isFinite(raw) && raw > 0 ? Math.min(3600, raw) : 1;
    const n = Math.max(1, Math.floor(Number(failures) || 1));
    const multiplier = Math.min(60, Math.pow(2, Math.min(30, n - 1)));
    return Math.round(baseSec * multiplier * 1000);
}

const AUTO_LOCK_PREFIX = "syfe-lan-autosync-lock:";
const AUTO_LOCK_TTL = 15 * 60_000;
// 自动同步运行中每 15 秒由 lanAutoTick 续心跳；页面重载/进程被杀后没有心跳，
// 超过这个时长就视为残留锁，允许新进程接管，不能再白等 15 分钟 TTL。
const AUTO_LOCK_STALE_MS = 90_000;
const autoLockTokens = new Map<string, string>();

function acquireAutoLock(taskId: string): string | null {
    const key = AUTO_LOCK_PREFIX + taskId;
    const now = Date.now();
    const token = now.toString(36) + Math.random().toString(36).slice(2, 8);
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                const held = JSON.parse(raw);
                const until = Number(held?.until) || 0;
                const hbAt = Number(held?.hbAt) || 0;
                // 旧版锁没有 hbAt：按创建时间（until - TTL）估算最后活跃时间。
                const lastAlive = hbAt || (until > 0 ? Math.max(0, until - AUTO_LOCK_TTL) : 0);
                const alive = until > now && (!lastAlive || now - lastAlive <= AUTO_LOCK_STALE_MS);
                if (alive) return null;
            } catch {
                // 坏值按过期处理
            }
        }
        localStorage.setItem(key, JSON.stringify({token, until: now + AUTO_LOCK_TTL, hbAt: now}));
        autoLockTokens.set(taskId, token);
        return token;
    } catch {
        autoLockTokens.set(taskId, token);
        return token; // localStorage 不可用:退化为单窗口语义
    }
}

function touchAutoLocks(): void {
    if (autoLockTokens.size === 0) return;
    const now = Date.now();
    for (const [taskId, token] of Array.from(autoLockTokens.entries())) {
        const key = AUTO_LOCK_PREFIX + taskId;
        try {
            const raw = localStorage.getItem(key);
            const held = raw ? JSON.parse(raw) : null;
            if (!held || held.token !== token) {
                autoLockTokens.delete(taskId);
                continue;
            }
            localStorage.setItem(key, JSON.stringify({token, until: now + AUTO_LOCK_TTL, hbAt: now}));
        } catch {
            // ignore
        }
    }
}

function releaseAutoLock(taskId: string, token: string): void {
    autoLockTokens.delete(taskId);
    const key = AUTO_LOCK_PREFIX + taskId;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const held = JSON.parse(raw);
        if (held?.token === token) localStorage.removeItem(key);
    } catch {
        // ignore
    }
}

export function getLanSyncAutoDebug(): any {
    return {
        timerActive: !!lanAutoSyncTimersRuntime().autoTimer,
        autoLastTry: Object.fromEntries(autoLastTry),
        autoErrLast: Object.fromEntries(autoErrLast),
        autoFailures: Object.fromEntries(autoFailures),
        autoBackoffUntil: Object.fromEntries(autoBackoffUntil),
        running: Array.from(runningTasks),
        conditionSkips: Object.fromEntries(autoConditionSkips),
        rescan: Array.from(lanRescanSchedulesRuntime().schedules.values()).map(st => ({
            taskId: st.taskId,
            intervalSec: st.intervalSec,
            lastAt: st.lastAt || 0,
            lastSkipAt: st.lastSkipAt || 0,
            nextAt: st.nextAt || 0,
            active: !!st.timer,
        })),
    };
}

export function getLanAutoLastTry(taskId: string): number {
    return autoLastTry.get(taskId) || 0;
}

/**
 * 任务实际使用的自动同步间隔(分钟):任务自己填了 >0 就用任务的,否则跟随全局默认(默认 1 分钟,0 = 关闭)。
 * 桌面端开启实时同步后,FS 监听 + 对端 WebSocket 通知已覆盖双向变化,周期自动轮询自动关闭,
 * 避免大目录一轮扫描刚结束就又被定时器拉起来;显式 forceLive(如隧道恢复重试)可临时放行。
 * 移动端没有本机 fs.watch,本机改动仍要靠自动间隔上传,所以移动端不自动关闭。
 */
export function getLanAutoMinutes(plugin: PluginWithConfig | any, task: LanSyncTask, opts?: {forceLive?: boolean}): number {
    const own = Math.floor(Number(task?.autoMinutes) || 0);
    let minutes: number;
    if (own > 0) {
        minutes = own;
    } else {
        const raw = plugin?.config?.lanSyncAutoMinutes;
        // 旧配置里没有这个字段时按默认 1 分钟启用「自动局域网同步」;显式填 0 才关闭
        if (raw === undefined || raw === null || raw === "") minutes = 1;
        else minutes = Math.max(0, Math.floor(Number(raw) || 0));
    }
    if (minutes > 0 && task?.liveSync === true && !isMobileFrontend() && opts?.forceLive !== true) return 0;
    return minutes;
}

// ===== 同步运行条件（参考 Syncthing Android RunConditionMonitor） =====
// 规则：所有字段缺省/空 = 放行（保持旧任务行为）；手动同步不受条件与 paused 限制。
export interface LanRunConditionResult {
    ok: boolean;
    reason?: string;
    /** 条件满足时命中的正向观察（网络类型/充电/电量等，用于运行判定说明） */
    reasons?: string[];
}

export function parseLanWifiWhitelist(raw: string | undefined): string[] {
    return String(raw || "").split(/[\r\n,，;；]+/).map(s => s.trim()).filter(Boolean);
}

export const LAN_KNOWN_WIFI_SSIDS_LIMIT = 50;
const LAN_UNKNOWN_WIFI_SSID_RE = /^<unknown ssid>$/i;

/** 归一单个 SSID：去空白/首尾引号，过滤 Android 的 <unknown ssid> 占位。 */
export function normalizeLanWifiSsid(raw: unknown): string {
    let s = String(raw ?? "").trim();
    if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
        s = s.slice(1, -1).trim();
    }
    if (!s || LAN_UNKNOWN_WIFI_SSID_RE.test(s)) return "";
    return s;
}

function toLanKnownWifiSsidList(raw: unknown): unknown[] {
    if (Array.isArray(raw)) return raw;
    return String(raw ?? "").split(/\r?\n/);
}

/** 解析已知 Wi‑Fi 缓存（每行一个；也接受数组；SSID 内可包含逗号，不按逗号拆分）。 */
export function parseLanKnownWifiSsids(raw: unknown): string[] {
    const out: string[] = [];
    for (const item of toLanKnownWifiSsidList(raw)) {
        const ssid = normalizeLanWifiSsid(item);
        if (ssid && !out.includes(ssid)) out.push(ssid);
    }
    return out.slice(-LAN_KNOWN_WIFI_SSIDS_LIMIT);
}

/** 合并已知 Wi‑Fi 缓存：去重并保留最近探测到的 SSID（参考 Syncthing Android PREF_KNOWN_WIFI_SSIDS 累加语义）。 */
export function mergeLanKnownWifiSsids(existing: unknown, ...candidates: unknown[]): string[] {
    const out = parseLanKnownWifiSsids(existing);
    for (const candidate of candidates) {
        for (const item of toLanKnownWifiSsidList(candidate)) {
            const ssid = normalizeLanWifiSsid(item);
            if (!ssid || out.includes(ssid)) continue;
            out.push(ssid);
        }
    }
    return out.slice(-LAN_KNOWN_WIFI_SSIDS_LIMIT);
}

export function serializeLanKnownWifiSsids(raw: unknown): string {
    return parseLanKnownWifiSsids(raw).join("\n");
}

/** SSID 白名单开关：默认开启，白名单非空才实际校验；关闭后忽略白名单（参考 PREF_USE_WIFI_SSID_WHITELIST）。 */
export function isLanWifiWhitelistEnabled(flag: unknown, raw: string | undefined): boolean {
    return flag !== false && parseLanWifiWhitelist(raw).length > 0;
}

function readLanEnvMock(): any {
    const g = globalThis as any;
    const src = g.__syfeLanEnvMock ?? (typeof window !== "undefined" ? (window as any).__syfeLanEnvMock : null);
    if (typeof src === "function") {
        try {
            const v = src();
            return v && typeof v === "object" ? v : {};
        } catch {
            return {};
        }
    }
    return src && typeof src === "object" ? src : {};
}

interface LanWifiProbeInfo {
    ssid?: string;
    isWifi?: boolean;
}

interface LanWifiProbeOptions {
    fresh?: boolean;
    childProcess?: any;
    platform?: string;
    timeoutMs?: number;
}

/**
 * 0.6.1134：Wi‑Fi 探测缓存与在途探测共享运行时生命周期计划。
 * Wi‑Fi 探测缓存对象与在途探测 Promise 提升到全局运行时；热更新后新旧 bundle 共用同一份 10 秒缓存与同一在途探测，非强制刷新命中缓存直接复用，强制刷新跳过缓存清理后重新探测，在途探测期间其他 bundle 或并发调用加入同一 Promise 不重复启动外部命令，探测完成提交共享缓存，仅当前在途归属收尾清引用，重置同时清共享缓存与在途引用，避免跨 bundle 重复执行系统无线命令与旧结果覆盖新结果。
 */
export type LanWifiProbeCacheSharedPhase = "init-existing" | "init-new" | "cache-check" | "inflight-check" | "start" | "commit" | "finish" | "fresh-clear" | "reset-clear";
export interface LanWifiProbeCacheSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    readCache: boolean;
    joinInFlight: boolean;
    startProbe: boolean;
    commitCache: boolean;
    clearCache: boolean;
    clearInflight: boolean;
}
export function lanWifiProbeCacheSharedLifecyclePlan(sharedValid: boolean, ownerCurrent: boolean, fresh: boolean, phase: LanWifiProbeCacheSharedPhase): LanWifiProbeCacheSharedPlan {
    const off: LanWifiProbeCacheSharedPlan = {proceed: false, reuseShared: false, createShared: false, readCache: false, joinInFlight: false, startProbe: false, commitCache: false, clearCache: false, clearInflight: false};
    const known: LanWifiProbeCacheSharedPhase[] = ["init-existing", "init-new", "cache-check", "inflight-check", "start", "commit", "finish", "fresh-clear", "reset-clear"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "cache-check") return fresh === true ? {...off, proceed: true} : {...off, proceed: true, readCache: true};
    if (phase === "inflight-check") return {...off, proceed: true, joinInFlight: true};
    if (phase === "start") return fresh === true ? {...off, proceed: true, startProbe: true, clearCache: true} : {...off, proceed: true, startProbe: true};
    if (phase === "commit") return {...off, proceed: true, commitCache: true};
    if (phase === "finish") return ownerCurrent === true ? {...off, proceed: true, clearInflight: true} : off;
    if (phase === "fresh-clear") return {...off, proceed: true, clearCache: true};
    return {...off, proceed: true, clearCache: true, clearInflight: true};
}
export function lanWifiProbeCacheSharedLifecycle1134ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanWifiProbeCacheSharedLifecyclePlan;
    const initOld = p(true, true, false, "init-existing");
    const initOldMissing = p(false, true, false, "init-existing");
    const initNew = p(false, false, false, "init-new");
    const initNewExisting = p(true, false, false, "init-new");
    const cacheNormal = p(true, true, false, "cache-check");
    const cacheFresh = p(true, true, true, "cache-check");
    const join = p(true, true, false, "inflight-check");
    const startNormal = p(true, true, false, "start");
    const startFresh = p(true, true, true, "start");
    const commit = p(true, true, false, "commit");
    const finishOk = p(true, true, false, "finish");
    const finishStale = p(true, false, false, "finish");
    const freshClear = p(true, true, true, "fresh-clear");
    const reset = p(true, true, false, "reset-clear");
    const invalid = p(false, true, false, "cache-check");
    const unknown = p(true, true, true, "unknown" as LanWifiProbeCacheSharedPhase);
    const off = (x: LanWifiProbeCacheSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.readCache === false && x.joinInFlight === false && x.startProbe === false && x.commitCache === false && x.clearCache === false && x.clearInflight === false;
    const checks = [
        {name: "初始化发现已有有效共享无线探测缓存运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享无线探测缓存运行时创建共享缓存槽位与在途槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "非强制刷新命中共享缓存允许直接复用，强制刷新跳过缓存读取", pass: cacheNormal.proceed === true && cacheNormal.readCache === true && cacheFresh.proceed === true && cacheFresh.readCache === false && cacheFresh.startProbe === false},
        {name: "在途探测检查允许加入同一共享 Promise，开始探测登记共享在途且强制刷新先清共享缓存", pass: join.proceed === true && join.joinInFlight === true && startNormal.proceed === true && startNormal.startProbe === true && startNormal.clearCache === false && startFresh.startProbe === true && startFresh.clearCache === true},
        {name: "探测完成提交共享探测缓存", pass: commit.proceed === true && commit.commitCache === true && commit.clearInflight === false},
        {name: "仅当前在途归属收尾清共享在途引用，旧探测完成不清新探测引用", pass: finishOk.proceed === true && finishOk.clearInflight === true && off(finishStale)},
        {name: "测试重置同时清共享缓存与在途引用，强制刷新清理仅清共享缓存", pass: reset.proceed === true && reset.clearCache === true && reset.clearInflight === true && freshClear.clearCache === true && freshClear.clearInflight === false},
        {name: "未知无线探测共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalid)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanWifiProbeSharedRuntimeState {
    cache: {at: number; ssid?: string; isWifi?: boolean} | null;
    inFlight: Promise<{at: number; ssid?: string; isWifi?: boolean}> | null;
}
const lanWifiProbeSharedFallback: LanWifiProbeSharedRuntimeState = {cache: null, inFlight: null};
export function lanWifiProbeSharedRuntime(): LanWifiProbeSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanWifiProbeSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing && "inFlight" in existing);
        const init = lanWifiProbeCacheSharedLifecyclePlan(valid, true, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanWifiProbeSharedRuntimeState;
        if (init.createShared) {
            const created: LanWifiProbeSharedRuntimeState = {cache: null, inFlight: null};
            g.__syfeLanWifiProbeSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanWifiProbeSharedFallback;
}
let lanWifiSsidRecorder: ((ssid: string) => void) | null = null;

/** 注册已知 Wi‑Fi 采集回调：运行时探测到新 SSID 时交给插件持久化。 */
export function setLanWifiSsidRecorder(recorder: ((ssid: string) => void) | null): void {
    lanWifiSsidRecorder = recorder;
}

function probeLanWifiPlatformCommand(platform: string): {file: string; args: string[]} | null {
    if (platform === "win32") return {file: "netsh", args: ["wlan", "show", "interfaces"]};
    if (platform === "darwin") {
        return {
            file: "/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport",
            args: ["-I"],
        };
    }
    if (platform) return {file: "iwgetid", args: ["-r"]};
    return null;
}

function parseLanWifiProbeOutput(platform: string, stdout: string): LanWifiProbeInfo {
    const out = String(stdout || "");
    if (platform === "win32") {
        const m = /^\s*SSID\s*:\s*(.+?)\s*$/mi.exec(out);
        const ssid = normalizeLanWifiSsid(m?.[1] || "") || undefined;
        return ssid ? {ssid, isWifi: true} : {};
    }
    if (platform === "darwin") {
        const m = /^\s*SSID:\s*(.+?)\s*$/mi.exec(out);
        const ssid = normalizeLanWifiSsid(m?.[1] || "") || undefined;
        return ssid ? {ssid, isWifi: true} : {};
    }
    const ssid = normalizeLanWifiSsid(out) || undefined;
    return ssid ? {ssid, isWifi: true} : {};
}

function execLanWifiProbeFileAsync(cp: any, file: string, args: string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        if (!cp || typeof cp.execFile !== "function") {
            reject(new Error("child_process.execFile unavailable"));
            return;
        }
        let settled = false;
        const done = (err: any, stdout: any) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve(String(stdout ?? ""));
        };
        try {
            cp.execFile(file, args, {encoding: "utf8", timeout: timeoutMs, windowsHide: true}, done);
        } catch (e) {
            done(e, "");
        }
    });
}

function commitLanWifiProbeInfo(info: LanWifiProbeInfo): {at: number; ssid?: string; isWifi?: boolean} {
    const ssid = normalizeLanWifiSsid(info.ssid) || undefined;
    const isWifi = info.isWifi !== undefined ? !!info.isWifi : (ssid ? true : undefined);
    if (ssid) {
        try { lanWifiSsidRecorder?.(ssid); } catch { /* 记录失败不影响同步条件判断 */ }
    }
    const rt = lanWifiProbeSharedRuntime();
    const next = {at: Date.now(), ...(ssid ? {ssid} : {}), ...(isWifi !== undefined ? {isWifi} : {})};
    const commit = lanWifiProbeCacheSharedLifecyclePlan(true, true, false, "commit");
    if (commit.proceed && commit.commitCache) rt.cache = next;
    return rt.cache || next;
}

/** 测试辅助：清空 Wi‑Fi 探测缓存与在途请求，避免注入的探测结果影响后续条件判断。 */
export function resetLanWifiProbeCacheForTest(): void {
    const rt = lanWifiProbeSharedRuntime();
    const reset = lanWifiProbeCacheSharedLifecyclePlan(true, true, false, "reset-clear");
    if (reset.proceed && reset.clearCache) rt.cache = null;
    if (reset.proceed && reset.clearInflight) rt.inFlight = null;
}

/** 读取当前 Wi‑Fi SSID（无法读取/未连 Wi‑Fi 返回空串）；fresh=true 绕过 10 秒探测缓存。 */
export function probeLanWifiSsid(fresh = false): string {
    if (fresh) clearLanWifiProbeCache();
    return normalizeLanWifiSsid(probeLanWifiInfo().ssid);
}

function clearLanWifiProbeCache(): void {
    const rt = lanWifiProbeSharedRuntime();
    const clear = lanWifiProbeCacheSharedLifecyclePlan(true, true, true, "fresh-clear");
    if (clear.proceed && clear.clearCache) rt.cache = null;
}

function probeLanWifiInfo(): LanWifiProbeInfo {
    const rt = lanWifiProbeSharedRuntime();
    if (rt.cache && Date.now() - rt.cache.at < 10000) return rt.cache;
    let ssid: string | undefined;
    let isWifi: boolean | undefined;
    try {
        const req = getNativeRequire();
        if (req) {
            const cp = req("child_process");
            const platform = String((globalThis as any).process?.platform || "");
            if (platform === "win32") {
                const out = String(cp.execFileSync("netsh", ["wlan", "show", "interfaces"], {encoding: "utf8", timeout: 2500, windowsHide: true}) || "");
                const m = /^\s*SSID\s*:\s*(.+?)\s*$/mi.exec(out);
                if (m && m[1]) {
                    ssid = normalizeLanWifiSsid(m[1]) || undefined;
                    isWifi = !!ssid;
                }
            } else if (platform === "darwin") {
                const out = String(cp.execFileSync(
                    "/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport",
                    ["-I"],
                    {encoding: "utf8", timeout: 2500},
                ) || "");
                const m = /^\s*SSID:\s*(.+?)\s*$/mi.exec(out);
                if (m && m[1]) {
                    ssid = normalizeLanWifiSsid(m[1]) || undefined;
                    isWifi = !!ssid;
                }
            } else {
                const out = String(cp.execFileSync("iwgetid", ["-r"], {encoding: "utf8", timeout: 2500}) || "");
                ssid = normalizeLanWifiSsid(out) || undefined;
                if (ssid) isWifi = true;
            }
        }
    } catch { /* 没有无线网卡/命令不可用/权限不足 */ }
    return commitLanWifiProbeInfo({ssid, isWifi});
}

/**
 * 异步读取当前 Wi‑Fi 信息：用 child_process.execFile 代替 execFileSync，避免 netsh/airport/iwgetid
 * 最长 2.5 秒超时阻塞渲染进程；并发非 fresh 调用复用同一个在途 Promise，10 秒缓存与同步版本共享。
 */
export async function probeLanWifiInfoAsync(opts: LanWifiProbeOptions = {}): Promise<LanWifiProbeInfo> {
    const fresh = opts.fresh === true;
    const rt = lanWifiProbeSharedRuntime();
    const cacheCheck = lanWifiProbeCacheSharedLifecyclePlan(true, true, fresh, "cache-check");
    if (cacheCheck.proceed && cacheCheck.readCache && rt.cache && Date.now() - rt.cache.at < 10000) {
        return {...rt.cache};
    }
    const join = lanWifiProbeCacheSharedLifecyclePlan(true, true, fresh, "inflight-check");
    if (join.proceed && join.joinInFlight && rt.inFlight) return {...await rt.inFlight};
    const start = lanWifiProbeCacheSharedLifecyclePlan(true, true, fresh, "start");
    if (fresh && start.proceed && start.clearCache) rt.cache = null;
    const run = (async (): Promise<{at: number; ssid?: string; isWifi?: boolean}> => {
        let info: LanWifiProbeInfo = {};
        try {
            const cp = opts.childProcess || getNativeRequire()?.("child_process");
            const platform = String(opts.platform ?? (globalThis as any).process?.platform ?? "");
            const command = probeLanWifiPlatformCommand(platform);
            if (cp && command) {
                const timeoutMs = Math.max(1, Number(opts.timeoutMs) || 2500);
                const out = await execLanWifiProbeFileAsync(cp, command.file, command.args, timeoutMs);
                info = parseLanWifiProbeOutput(platform, out);
            }
        } catch { /* 没有无线网卡/命令不可用/权限不足/超时 */ }
        return commitLanWifiProbeInfo(info);
    })();
    if (start.proceed && start.startProbe) rt.inFlight = run;
    try {
        return {...await run};
    } finally {
        const finish = lanWifiProbeCacheSharedLifecyclePlan(true, rt.inFlight === run, fresh, "finish");
        if (finish.proceed && finish.clearInflight && rt.inFlight === run) rt.inFlight = null;
    }
}

/** 异步读取当前 Wi‑Fi SSID（无法读取/未连 Wi‑Fi 返回空串）；fresh=true 绕过 10 秒探测缓存。 */
export async function probeLanWifiSsidAsync(fresh = false, opts: Omit<LanWifiProbeOptions, "fresh"> = {}): Promise<string> {
    return normalizeLanWifiSsid((await probeLanWifiInfoAsync({...opts, fresh})).ssid);
}

/**
 * 0.6.709 测试钩子：验证 Wi‑Fi 探测异步化（不阻塞事件循环、缓存/强制刷新、并发合并、失败回退）。
 * 使用注入的 child_process.execFile，不调用真实无线命令；移动端无 Node child_process 仅检查接口就绪。
 */
export async function lanSyncWifiAsync0709ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail !== undefined ? {detail} : {})});
    };
    rec("wifi_async_api_ready",
        typeof probeLanWifiInfoAsync === "function" && typeof probeLanWifiSsidAsync === "function");
    if (!getNativeRequire()) {
        const reason = "移动端无 Node child_process，跳过 Wi‑Fi 异步探测用例";
        return {skipped: true, skippedReason: reason, reason, checks, ok: checks.every(c => c.pass)};
    }
    const sleep = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));
    try {
        resetLanWifiProbeCacheForTest();
        let calls = 0;
        const fakeCp: any = {
            execFile(_file: string, _args: string[], _opts: any, cb: (err: any, stdout?: string, stderr?: string) => void) {
                calls++;
                setTimeout(() => cb(null, "    Name : Wi-Fi\n    SSID : Home 5G\n", ""), 120);
                return {};
            },
        };
        const started = Date.now();
        let timerAt = -1;
        const timerP = sleep(20).then(() => { timerAt = Date.now() - started; });
        const info = await probeLanWifiInfoAsync({fresh: true, childProcess: fakeCp, platform: "win32"});
        await timerP;
        const elapsed = Date.now() - started;
        rec("win32_probe_nonblocking",
            info.ssid === "Home 5G" && info.isWifi === true && calls === 1
            && timerAt >= 0 && timerAt < 110 && elapsed >= 100,
            {ssid: info.ssid, isWifi: info.isWifi, calls, timerAt, elapsed});

        let calls2 = 0;
        const fakeCp2: any = {
            execFile(_file: string, _args: string[], _opts: any, cb: (err: any, stdout?: string, stderr?: string) => void) {
                calls2++;
                setTimeout(() => cb(null, "    Name : Wi-Fi\n    SSID : Office\n", ""), 25);
                return {};
            },
        };
        const cached = await probeLanWifiSsidAsync(false, {childProcess: fakeCp2, platform: "win32"});
        const cachedCalls = calls2;
        const freshSsid = await probeLanWifiSsidAsync(true, {childProcess: fakeCp2, platform: "win32"});
        rec("cache_hit_and_fresh",
            cached === "Home 5G" && cachedCalls === 0 && freshSsid === "Office" && calls2 === 1,
            {cached, cachedCalls, freshSsid, calls: calls2});

        resetLanWifiProbeCacheForTest();
        let calls3 = 0;
        const fakeSlow: any = {
            execFile(_file: string, _args: string[], _opts: any, cb: (err: any, stdout?: string, stderr?: string) => void) {
                calls3++;
                setTimeout(() => cb(null, "Pixel Hotspot\n", ""), 80);
                return {};
            },
        };
        const [a, b] = await Promise.all([
            probeLanWifiSsidAsync(false, {childProcess: fakeSlow, platform: "linux"}),
            probeLanWifiSsidAsync(false, {childProcess: fakeSlow, platform: "linux"}),
        ]);
        rec("inflight_coalesced",
            calls3 === 1 && a === "Pixel Hotspot" && b === "Pixel Hotspot",
            {a, b, calls: calls3});

        resetLanWifiProbeCacheForTest();
        let calls4 = 0;
        const badCp: any = {
            execFile(_file: string, _args: string[], _opts: any, cb: (err: any, stdout?: string, stderr?: string) => void) {
                calls4++;
                setTimeout(() => cb(new Error("probe timeout"), "", ""), 15);
                return {};
            },
        };
        const bad = await probeLanWifiInfoAsync({fresh: true, childProcess: badCp, platform: "win32"});
        rec("error_returns_empty",
            bad.ssid === undefined && bad.isWifi === undefined && calls4 === 1,
            {ssid: bad.ssid, isWifi: bad.isWifi, calls: calls4});
    } catch (e: any) {
        rec("wifi_async_hook_error", false, {error: String(e?.stack || e)});
    } finally {
        resetLanWifiProbeCacheForTest();
    }
    return {ok: checks.every(c => c.pass), checks};
}

async function readLanBatterySnapshot(): Promise<{pct?: number; charging?: boolean}> {
    const nav: any = typeof navigator !== "undefined" ? navigator : {};
    const gb = nav.getBattery;
    if (typeof gb !== "function") return {};
    try {
        const b: any = await Promise.race([
            gb.call(nav),
            new Promise(resolve => setTimeout(() => resolve(null), 800)),
        ]);
        if (!b) return {};
        const level = Number(b.level);
        return {
            ...(Number.isFinite(level) ? {pct: Math.round(level * 100)} : {}),
            charging: !!b.charging,
        };
    } catch {
        return {};
    }
}

export type LanSyncForceMode = "" | "force-start" | "force-stop";

const LAN_TIME_WINDOWS_KEY = "syfe-lan-time-windows";

interface LanTimeWindowState {
    windowStart: number;
}

/**
 * 0.6.1132：定时运行窗口本地存储缓存共享运行时生命周期计划。
 * 定时运行窗口缓存对象提升到全局运行时；热更新后新旧 bundle 共用同一份窗口缓存，读取命中直接复用共享对象、未命中才从本地存储加载合法对象或退回空缓存并提交共享缓存，写入先替换共享缓存对象再整库落盘，避免跨 bundle 各自缓存窗口快照后整库覆盖其他任务刚更新的运行窗口。
 */
export type LanTimeWindowCacheSharedPhase = "init-existing" | "init-new" | "cache-hit" | "cache-miss" | "load-commit" | "save-update" | "persist-write";
export interface LanTimeWindowCacheSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    useSharedCache: boolean;
    loadStorage: boolean;
    commitSharedCache: boolean;
    replaceSharedCache: boolean;
    writeStorage: boolean;
}
export function lanTimeWindowCacheSharedLifecyclePlan(sharedValid: boolean, phase: LanTimeWindowCacheSharedPhase): LanTimeWindowCacheSharedPlan {
    const off: LanTimeWindowCacheSharedPlan = {proceed: false, reuseShared: false, createShared: false, useSharedCache: false, loadStorage: false, commitSharedCache: false, replaceSharedCache: false, writeStorage: false};
    const known: LanTimeWindowCacheSharedPhase[] = ["init-existing", "init-new", "cache-hit", "cache-miss", "load-commit", "save-update", "persist-write"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "cache-hit") return {...off, proceed: true, useSharedCache: true};
    if (phase === "cache-miss") return {...off, proceed: true, loadStorage: true};
    if (phase === "load-commit") return {...off, proceed: true, commitSharedCache: true};
    if (phase === "save-update") return {...off, proceed: true, replaceSharedCache: true};
    return {...off, proceed: true, writeStorage: true};
}
export function lanTimeWindowCacheSharedLifecycle1132ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanTimeWindowCacheSharedLifecyclePlan;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const hit = p(true, "cache-hit");
    const miss = p(true, "cache-miss");
    const commit = p(true, "load-commit");
    const update = p(true, "save-update");
    const persist = p(true, "persist-write");
    const invalidHit = p(false, "cache-hit");
    const invalidPersist = p(false, "persist-write");
    const unknown = p(true, "unknown" as LanTimeWindowCacheSharedPhase);
    const off = (x: LanTimeWindowCacheSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.useSharedCache === false && x.loadStorage === false && x.commitSharedCache === false && x.replaceSharedCache === false && x.writeStorage === false;
    const checks = [
        {name: "初始化发现已有有效共享定时运行窗口缓存运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享定时运行窗口缓存运行时创建共享缓存槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "定时运行窗口缓存命中直接复用共享缓存对象，不重复读取本地存储", pass: hit.proceed === true && hit.useSharedCache === true && hit.loadStorage === false && hit.commitSharedCache === false},
        {name: "定时运行窗口缓存未命中读取本地存储合法对象并提交共享缓存", pass: miss.proceed === true && miss.loadStorage === true && miss.useSharedCache === false && commit.proceed === true && commit.commitSharedCache === true},
        {name: "定时运行窗口缓存未命中且本地存储缺失或损坏时退回空缓存并提交共享缓存", pass: miss.proceed === true && miss.loadStorage === true && commit.proceed === true && commit.commitSharedCache === true && commit.replaceSharedCache === false},
        {name: "定时运行窗口写入先替换共享缓存对象再写本地存储", pass: update.proceed === true && update.replaceSharedCache === true && update.writeStorage === false && persist.proceed === true && persist.writeStorage === true && persist.replaceSharedCache === false},
        {name: "定时运行窗口写入后共享缓存供其他 bundle 命中并保留最新窗口", pass: update.replaceSharedCache === true && hit.useSharedCache === true && persist.writeStorage === true && persist.commitSharedCache === false},
        {name: "未知定时运行窗口共享缓存阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalidHit) && off(invalidPersist)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanTimeWindowSharedRuntimeState {
    cache: Record<string, LanTimeWindowState> | null;
}
const lanTimeWindowSharedFallback: LanTimeWindowSharedRuntimeState = {cache: null};
export function lanTimeWindowSharedRuntime(): LanTimeWindowSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanTimeWindowSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing);
        const init = lanTimeWindowCacheSharedLifecyclePlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanTimeWindowSharedRuntimeState;
        if (init.createShared) {
            const created: LanTimeWindowSharedRuntimeState = {cache: null};
            g.__syfeLanTimeWindowSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanTimeWindowSharedFallback;
}

function readLanTimeWindows(): Record<string, LanTimeWindowState> {
    const rt = lanTimeWindowSharedRuntime();
    const hit = lanTimeWindowCacheSharedLifecyclePlan(true, "cache-hit");
    if (hit.proceed && hit.useSharedCache && rt.cache) return rt.cache;
    const miss = lanTimeWindowCacheSharedLifecyclePlan(true, "cache-miss");
    let loaded: Record<string, LanTimeWindowState> = {};
    if (miss.proceed && miss.loadStorage) {
        try {
            const raw = typeof localStorage !== "undefined" ? localStorage.getItem(LAN_TIME_WINDOWS_KEY) : "";
            if (raw) {
                const data = JSON.parse(raw);
                if (data && typeof data === "object" && !Array.isArray(data)) loaded = data;
            }
        } catch { /* 无 localStorage/坏数据时只用内存态 */ }
    }
    const commit = lanTimeWindowCacheSharedLifecyclePlan(true, "load-commit");
    if (commit.proceed && commit.commitSharedCache) rt.cache = loaded;
    return rt.cache || loaded;
}

function writeLanTimeWindows(map: Record<string, LanTimeWindowState>): void {
    const rt = lanTimeWindowSharedRuntime();
    const update = lanTimeWindowCacheSharedLifecyclePlan(true, "save-update");
    if (update.proceed && update.replaceSharedCache) rt.cache = map;
    const persist = lanTimeWindowCacheSharedLifecyclePlan(true, "persist-write");
    if (persist.proceed && persist.writeStorage) {
        try {
            if (typeof localStorage !== "undefined") localStorage.setItem(LAN_TIME_WINDOWS_KEY, JSON.stringify(rt.cache || map));
        } catch { /* 忽略 */ }
    }
}

/**
 * 定时运行窗口（参考 Syncthing Android PREF_RUN_ON_TIME_SCHEDULE）：
 * 每轮先睡眠 sleepIntervalMin，再开放 syncDurationMin 的运行窗口；窗口内允许自动/实时同步，
 * 窗口结束后继续等待下一个睡眠间隔。首次启用视为睡眠间隔已结束，立即开放一个窗口。
 */
function evaluateLanTimeWindow(task: LanSyncTask, now: number): LanRunConditionResult | null {
    if (task.runOnTimeSchedule !== true) return null;
    const durationMs = Math.max(1, Number(task.syncDurationMin) || 5) * 60_000;
    const sleepMs = Math.max(1, Number(task.sleepIntervalMin) || 60) * 60_000;
    const map = readLanTimeWindows();
    const state = map[task.id];
    if (!state || !Number.isFinite(state.windowStart) || state.windowStart <= 0 || now < state.windowStart) {
        map[task.id] = {windowStart: now};
        writeLanTimeWindows(map);
        return {ok: true, reasons: ["处于定时运行窗口"]};
    }
    const elapsed = now - state.windowStart;
    if (elapsed < durationMs) return {ok: true, reasons: ["处于定时运行窗口"]};
    const nextAt = state.windowStart + durationMs + sleepMs;
    if (now < nextAt) {
        const minutes = Math.max(1, Math.ceil((nextAt - now) / 60_000));
        return {ok: false, reason: `不在定时运行窗口（约 ${minutes} 分钟后进入下一轮运行时段）`};
    }
    map[task.id] = {windowStart: now};
    writeLanTimeWindows(map);
    return {ok: true, reasons: ["处于定时运行窗口"]};
}

/**
 * 全局运行条件（参考 Syncthing Android SettingsRunConditionsScreen / RunConditionMonitor 全局偏好）：
 * 所有任务的自动/实时同步共用这道前置条件；缺省全部宽松，保持旧行为；手动同步不受限。
 */
export interface LanGlobalRunConditions {
    enabled: boolean;
    wifiOnly: boolean;
    allowMobileData: boolean;
    allowMeteredWifi: boolean;
    allowRoaming: boolean;
    useWifiWhitelist: boolean;
    wifiWhitelist: string;
    powerSource: "any" | "charger" | "battery";
    minBatteryPct: number;
    respectBatterySaving: boolean;
    respectMasterSync: boolean;
    allowFlightMode: boolean;
    timeSchedule: boolean;
    syncDurationMin: number;
    sleepIntervalMin: number;
}

export function normalizeLanGlobalRunConditions(config: any): LanGlobalRunConditions {
    const intIn = (raw: any, min: number, max: number, fallback: number): number => {
        if (raw === undefined || raw === null || raw === "") return fallback;
        const n = Number(raw);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, Math.floor(n)));
    };
    const power = config?.lanSyncRunPowerSource === "charger" || config?.lanSyncRunPowerSource === "battery"
        ? config.lanSyncRunPowerSource
        : "any";
    return {
        enabled: config?.lanSyncRunConditionsEnabled === true,
        wifiOnly: config?.lanSyncRunWifiOnly === true,
        allowMobileData: config?.lanSyncRunAllowMobileData !== false,
        allowMeteredWifi: config?.lanSyncRunAllowMeteredWifi !== false,
        allowRoaming: config?.lanSyncRunAllowRoaming !== false,
        useWifiWhitelist: config?.lanSyncRunUseWifiWhitelist !== false,
        wifiWhitelist: String(config?.lanSyncRunWifiWhitelist || "").trim(),
        powerSource: power,
        minBatteryPct: intIn(config?.lanSyncRunMinBatteryPct, 0, 100, 0),
        respectBatterySaving: config?.lanSyncRunRespectBatterySaving === true,
        respectMasterSync: config?.lanSyncRunRespectMasterSync === true,
        allowFlightMode: config?.lanSyncRunAllowFlightMode === true,
        timeSchedule: config?.lanSyncRunTimeSchedule === true,
        syncDurationMin: intIn(config?.lanSyncRunSyncDurationMin, 1, 1440, 5),
        sleepIntervalMin: intIn(config?.lanSyncRunSleepIntervalMin, 1, 1440, 60),
    };
}

export function formatLanGlobalRunConditions(config: any): string {
    const g = normalizeLanGlobalRunConditions(config);
    if (!g.enabled) return "未启用（参考安卓端 SettingsRunConditionsScreen）";
    const parts: string[] = [];
    const net = [
        g.wifiOnly ? "仅 Wi‑Fi/有线" : "任意网络",
        g.allowMobileData ? "" : "禁移动数据",
        g.allowMeteredWifi ? "" : "禁计费 Wi‑Fi",
        g.allowRoaming ? "" : "禁漫游",
        g.wifiWhitelist ? (g.useWifiWhitelist ? `SSID 白名单[${g.wifiWhitelist}]` : "SSID 白名单未启用") : "",
    ].filter(Boolean);
    parts.push(`网络:${net.join("·")}`);
    const power = [
        g.powerSource === "charger" ? "仅充电" : g.powerSource === "battery" ? "仅电池" : "电源不限",
        g.minBatteryPct > 0 ? `最低电量 ${g.minBatteryPct}%（仅电池供电生效）` : "",
        g.respectBatterySaving ? "省电模式跳过" : "",
        g.respectMasterSync ? "总同步关跳过" : "",
    ].filter(Boolean);
    parts.push(`电源:${power.join("·")}`);
    if (g.allowFlightMode) parts.push("飞行模式仍尝试");
    if (g.timeSchedule) parts.push(`定时窗口 运行 ${g.syncDurationMin} 分钟 / 休眠 ${g.sleepIntervalMin} 分钟`);
    return `${parts.join("；")}（参考安卓端 SettingsRunConditionsScreen）`;
}

export async function evaluateLanGlobalRunConditions(config: any): Promise<LanRunConditionResult> {
    const g = normalizeLanGlobalRunConditions(config);
    if (!g.enabled) return {ok: true};
    const pseudo: LanSyncTask = {
        id: "__global__",
        name: "全局运行条件",
        remoteUrl: "",
        remoteRootId: "",
        remoteToken: "",
        direction: "both",
        includeRules: "",
        excludeRules: "",
        syncWifiOnly: g.wifiOnly,
        syncAllowMobileData: g.allowMobileData,
        syncAllowMeteredWifi: g.allowMeteredWifi,
        syncAllowRoaming: g.allowRoaming,
        syncUseWifiWhitelist: g.useWifiWhitelist,
        syncWifiWhitelist: g.wifiWhitelist,
        chargingOnly: g.powerSource === "charger",
        batteryOnly: g.powerSource === "battery",
        minBatteryPct: g.minBatteryPct,
        respectBatterySaving: g.respectBatterySaving,
        respectMasterSync: g.respectMasterSync,
        allowFlightMode: g.allowFlightMode,
        runOnTimeSchedule: g.timeSchedule,
        syncDurationMin: g.syncDurationMin,
        sleepIntervalMin: g.sleepIntervalMin,
    };
    return evaluateLanTaskConditions(pseudo);
}

async function evaluateLanTaskConditions(task: LanSyncTask): Promise<LanRunConditionResult> {
    const mock = readLanEnvMock();
    const now = Date.now();
    const timeWindow = evaluateLanTimeWindow(task, now);
    if (timeWindow && !timeWindow.ok) return timeWindow;
    const reasons: string[] = [...(timeWindow?.reasons || [])];
    const schedMin = Math.max(0, Number(task.scheduleIntervalMin) || 0);
    const last = Number(task.lastSyncTs) || 0;
    if (schedMin > 0 && last > 0 && now - last < schedMin * 60_000) {
        return {ok: false, reason: `距上次同步不足 ${schedMin} 分钟（时间计划）`};
    }
    const nav: any = typeof navigator !== "undefined" ? navigator : {};
    const online = mock.online !== undefined ? mock.online !== false : nav.onLine !== false;
    const offlineAllowed = !online && task.allowFlightMode === true;
    if (!online && !offlineAllowed) return {ok: false, reason: "当前离线"};
    const conn: any = nav.connection || nav.mozConnection || nav.webkitConnection || {};
    let netType = String(mock.type !== undefined ? mock.type : (conn.type || "")).toLowerCase();
    let metered: boolean | undefined;
    if (mock.metered !== undefined) metered = !!mock.metered;
    else if (typeof conn.metered === "boolean") metered = conn.metered;
    const roaming = mock.roaming !== undefined ? !!mock.roaming : conn.roaming === true;
    const whitelist = isLanWifiWhitelistEnabled(task.syncUseWifiWhitelist, task.syncWifiWhitelist)
        ? parseLanWifiWhitelist(task.syncWifiWhitelist)
        : [];
    let wifiInfo: {ssid?: string; isWifi?: boolean} = {};
    const netTypeKnown = !!netType && netType !== "unknown" && netType !== "none" && netType !== "other";
    const needProbe = !offlineAllowed && (whitelist.length > 0 || (task.syncWifiOnly === true && !netTypeKnown));
    if (needProbe) wifiInfo = {...await probeLanWifiInfoAsync()};
    if (mock.ssid !== undefined) wifiInfo.ssid = String(mock.ssid || "");
    if (mock.isWifi !== undefined) wifiInfo.isWifi = !!mock.isWifi;
    if (task.syncWifiOnly === true && !netTypeKnown && wifiInfo.isWifi === true) netType = "wifi";
    const isCellular = /(cellular|mobile|2g|3g|4g|5g)/.test(netType);
    const isWifi = netType === "wifi" || (wifiInfo.isWifi === true && (!netTypeKnown || netType === "wifi"));
    const isWired = netType === "ethernet" || netType === "wired";
    if (!offlineAllowed) {
        if (task.syncWifiOnly === true) {
            if (isCellular) return {ok: false, reason: "仅允许 Wi‑Fi/有线网络（当前为移动数据）"};
            // 网络类型未知且探测不到 Wi‑Fi 时保守拒绝，避免把移动网络误当 Wi‑Fi 放行
            if (!isWifi && !isWired) {
                return {ok: false, reason: netTypeKnown ? "仅允许 Wi‑Fi/有线网络" : "仅允许 Wi‑Fi/有线网络（无法确认当前网络类型）"};
            }
            if (isWifi && metered === true && task.syncAllowMeteredWifi === false) {
                return {ok: false, reason: "当前为计费 Wi‑Fi，任务已禁止"};
            }
        } else {
            if (task.syncAllowMobileData === false && isCellular) return {ok: false, reason: "已禁止移动数据同步"};
            if (task.syncAllowMeteredWifi === false && isWifi && metered === true) return {ok: false, reason: "已禁止计费 Wi‑Fi 同步"};
        }
        if (task.syncAllowRoaming === false && roaming) return {ok: false, reason: "已禁止漫游网络同步"};
        if (whitelist.length > 0) {
            const ssid = wifiInfo.ssid;
            if (!ssid) return {ok: false, reason: "无法读取当前 Wi‑Fi SSID，无法匹配白名单"};
            if (!whitelist.includes(ssid)) return {ok: false, reason: `当前 Wi‑Fi「${ssid}」不在白名单`};
        }
    }
    if (offlineAllowed) {
        reasons.push("离线（已允许飞行模式）");
    } else {
        if (isWifi) reasons.push(metered === true ? "计费 Wi‑Fi" : metered === false ? "Wi‑Fi（非计费）" : "Wi‑Fi");
        else if (isWired) reasons.push("有线网络");
        else if (isCellular) reasons.push("移动数据");
        else if (netType) reasons.push(`网络类型 ${netType}`);
        if (whitelist.length > 0 && wifiInfo.ssid) reasons.push(`白名单 Wi‑Fi「${wifiInfo.ssid}」`);
    }
    const chargingOnly = task.chargingOnly === true;
    const batteryOnly = task.batteryOnly === true && !chargingOnly;
    let minPct = Math.max(0, Number(task.minBatteryPct) || 0);
    let pct: number | undefined;
    let charging: boolean | undefined;
    if (chargingOnly || batteryOnly || minPct > 0) {
        pct = mock.batteryPct !== undefined ? Number(mock.batteryPct) : undefined;
        charging = mock.charging !== undefined ? !!mock.charging : undefined;
        if (pct === undefined || charging === undefined) {
            const snap = await readLanBatterySnapshot();
            if (pct === undefined && snap.pct !== undefined) pct = snap.pct;
            if (charging === undefined && snap.charging !== undefined) charging = snap.charging;
        }
        if (pct !== undefined && !Number.isFinite(pct)) pct = undefined;
        if (chargingOnly && charging === false) return {ok: false, reason: "仅充电时自动同步（当前未充电）"};
        if (batteryOnly && charging === true) return {ok: false, reason: "仅电池供电时自动同步（当前正在充电）"};
        if (minPct > 0 && pct !== undefined && charging === false && pct < minPct) {
            return {ok: false, reason: `电量 ${pct}% 低于要求 ${minPct}%`};
        }
        if (chargingOnly && charging === true) reasons.push("正在充电");
        if (batteryOnly && charging === false) reasons.push("电池供电");
        if (minPct > 0 && pct !== undefined) {
            // 参考 Syncthing Android 095976dd：最低电量仅在电池供电时阻止同步；充电或状态未知且低于门槛时不得误报「≥门槛」。
            if (charging === false || pct >= minPct) {
                reasons.push(`电量 ${pct}%（≥${minPct}%）`);
            } else if (charging === true) {
                reasons.push(`正在充电，电量 ${pct}% 低于 ${minPct}%（最低电量仅电池供电时生效）`);
            } else {
                reasons.push(`电量 ${pct}% 低于 ${minPct}%（最低电量仅电池供电时生效）`);
            }
        }
    }
    // 参考 Syncthing Android respect_battery_saving / respect_master_sync（可选开关，缺省不阻断旧任务）
    const g = globalThis as any;
    let batterySaving: boolean | undefined;
    if (mock.batterySaving !== undefined) batterySaving = !!mock.batterySaving;
    else if (mock.powerSaveMode !== undefined) batterySaving = !!mock.powerSaveMode;
    else if (g.__syfePowerSaveMode !== undefined) batterySaving = !!g.__syfePowerSaveMode;
    else if (conn.saveData === true) batterySaving = true;
    if (task.respectBatterySaving === true && batterySaving === true) {
        return {ok: false, reason: "系统处于省电模式（任务设置为省电时不自动同步）"};
    }
    let masterSync = true;
    if (mock.masterSync !== undefined) masterSync = !!mock.masterSync;
    else if (g.__syfeMasterSync !== undefined) masterSync = !!g.__syfeMasterSync;
    if (task.respectMasterSync === true && !masterSync) {
        return {ok: false, reason: "系统已关闭自动同步（总同步开关关闭）"};
    }
    return {ok: true, reasons};
}

/** 0.6.615：全局电源条件为「仅充电时自动同步」时最低电量门槛不生效，设置页对应输入禁用（参考 Syncthing Android 095976dd：enabled = powerSource != CHARGER）。 */
export function isLanRunMinBatteryDisabledByPowerSource(powerSource: unknown): boolean {
    return String(powerSource || "any").trim().toLowerCase() === "charger";
}

/** 0.6.615 自检：最低电量门槛仅电池供电时生效，充电时不阻止且运行原因不误报「≥门槛」（参考 Syncthing Android 095976dd PREF_MINIMUM_BATTERY_LEVEL）。 */
export async function lanTempMinBattery0615ForTest(): Promise<any> {
    const win = globalThis as any;
    const prevMock = win.__syfeLanEnvMock;
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 700) : JSON.stringify(detail).slice(0, 700)});
    };
    const baseTask: any = {
        id: "battery-0615", name: "电量测试", remoteUrl: "", remoteRootId: "", remoteToken: "",
        localRoot: "E:/tmp/battery-0615", direction: "both", syncWifiOnly: false, syncAllowMobileData: true,
        syncAllowMeteredWifi: true, syncAllowRoaming: true, syncUseWifiWhitelist: false, syncWifiWhitelist: "",
    };
    const baseMock = {online: true, type: "wifi", metered: false, roaming: false, ssid: "", batterySaving: false, masterSync: true};
    const run = async (mockPatch: any, taskPatch: any = {}): Promise<any> => {
        win.__syfeLanEnvMock = {...baseMock, ...mockPatch};
        return evaluateLanTaskConditions({...baseTask, ...taskPatch});
    };
    try {
        const chargingLow = await run({charging: true, batteryPct: 20}, {minBatteryPct: 50});
        const lowReasons = chargingLow?.reasons || [];
        add("charging_below_min_allowed",
            chargingLow?.ok === true
            && lowReasons.some((r: string) => r.includes("正在充电") && r.includes("20%") && r.includes("低于 50%") && r.includes("仅电池供电"))
            && !lowReasons.some((r: string) => r.includes("≥50%")),
            chargingLow);

        const chargingHigh = await run({charging: true, batteryPct: 80}, {minBatteryPct: 50});
        add("charging_above_min_reason_unchanged",
            chargingHigh?.ok === true && (chargingHigh?.reasons || []).includes("电量 80%（≥50%）"),
            chargingHigh);

        const batteryLow = await run({charging: false, batteryPct: 20}, {minBatteryPct: 50});
        add("battery_below_min_blocked",
            batteryLow?.ok === false && String(batteryLow?.reason || "").includes("电量 20% 低于要求 50%"),
            batteryLow);

        const batteryAtMin = await run({charging: false, batteryPct: 50}, {minBatteryPct: 50});
        add("battery_at_min_allowed",
            batteryAtMin?.ok === true && (batteryAtMin?.reasons || []).includes("电量 50%（≥50%）"),
            batteryAtMin);

        const chargingOnlyOn = await run({charging: true, batteryPct: 10}, {chargingOnly: true, minBatteryPct: 50});
        const chargingOnlyOff = await run({charging: false, batteryPct: 90}, {chargingOnly: true, minBatteryPct: 50});
        add("charging_only_ignores_min",
            chargingOnlyOn?.ok === true && chargingOnlyOff?.ok === false && String(chargingOnlyOff?.reason || "").includes("仅充电时自动同步"),
            {chargingOnlyOn, chargingOnlyOff});

        const summary = formatLanGlobalRunConditions({lanSyncRunConditionsEnabled: true, lanSyncRunMinBatteryPct: 50});
        add("global_summary_battery_only_note", summary.includes("最低电量 50%（仅电池供电生效）"), summary);

        win.__syfeLanEnvMock = {...baseMock, charging: true, batteryPct: 10};
        const globalCharger = await evaluateLanGlobalRunConditions({lanSyncRunConditionsEnabled: true, lanSyncRunPowerSource: "charger", lanSyncRunMinBatteryPct: 50});
        const globalAny = await evaluateLanGlobalRunConditions({lanSyncRunConditionsEnabled: true, lanSyncRunPowerSource: "any", lanSyncRunMinBatteryPct: 50});
        const globalAnyReasons = globalAny?.reasons || [];
        add("global_charger_source_allows_low_battery",
            globalCharger?.ok === true && globalAny?.ok === true
            && globalAnyReasons.some((r: string) => r.includes("低于 50%") && r.includes("仅电池供电"))
            && !globalAnyReasons.some((r: string) => r.includes("≥50%")),
            {globalCharger, globalAny});

        add("power_ui_charger_disables_min_battery",
            isLanRunMinBatteryDisabledByPowerSource("charger") === true
            && isLanRunMinBatteryDisabledByPowerSource("any") === false
            && isLanRunMinBatteryDisabledByPowerSource("battery") === false
            && isLanRunMinBatteryDisabledByPowerSource(undefined) === false,
            {charger: isLanRunMinBatteryDisabledByPowerSource("charger"), any: isLanRunMinBatteryDisabledByPowerSource("any"), battery: isLanRunMinBatteryDisabledByPowerSource("battery")});
    } catch (e: any) {
        add("exception", false, String(e?.stack || e));
    } finally {
        if (prevMock === undefined) delete win.__syfeLanEnvMock;
        else win.__syfeLanEnvMock = prevMock;
    }
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: typeof window !== "undefined" && window.innerWidth <= 480 ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 运行条件评估：任务级条件 + 命中的设备链路级自定义同步条件（参考 Syncthing Android
 * PREF_OBJECT_PREFIX_DEVICE 的设备暂停语义，仅约束自动/实时触发，手动同步仍可运行）。
 */
export async function evaluateLanRunConditions(task: LanSyncTask, opts?: {forceMode?: LanSyncForceMode | string; plugin?: PluginWithConfig | any}): Promise<LanRunConditionResult> {
    const forceMode = String(opts?.forceMode || "");
    // 参考 Syncthing Android PREF_BTNSTATE_FORCE_START_STOP：全局强制开关优先于所有条件
    if (forceMode === "force-stop") return {ok: false, reason: "已强制停止自动同步（全局强制停止）"};
    if (forceMode === "force-start") return {ok: true, reasons: ["全局强制启动（忽略运行条件）"]};
    const reasons: string[] = [];
    const plugin = opts?.plugin;
    if (plugin) {
        const pausedLink = pausedLanLinkForTask(plugin.config, task);
        if (pausedLink) return {ok: false, reason: `设备「${pausedLink.name || pausedLink.id}」已暂停（参考 DeviceConfiguration.Paused）`};
        const untrustedConflict = lanUntrustedLinkConflictForTask(plugin.config, task);
        if (untrustedConflict) return {ok: false, reason: untrustedConflict};
        const globalCond = await evaluateLanGlobalRunConditions(plugin.config);
        if (!globalCond.ok) return {ok: false, reason: `全局运行条件：${globalCond.reason || "当前不满足"}`};
        if (globalCond.reasons?.length) reasons.push(`全局条件：${globalCond.reasons.join("、")}`);
    }
    const base = await evaluateLanTaskConditions(task);
    if (!base.ok) return base;
    if (base.reasons?.length) reasons.push(...base.reasons);
    if (!plugin) return {...base, reasons: Array.from(new Set(reasons))};
    const links = matchingLanLinksForTask(plugin.config, task);
    for (const link of links) {
        const cond = link.conditions || {};
        const hasNetCondition = cond.syncWifiOnly === true
            || cond.syncAllowMobileData === false
            || cond.syncAllowMeteredWifi === false
            || cond.syncAllowRoaming === false
            || !!String(cond.syncWifiWhitelist || "").trim();
        const linkTask: LanSyncTask = {
            id: `link-condition:${link.id}`,
            name: link.name || link.id,
            remoteUrl: link.url || "",
            remoteRootId: "",
            remoteToken: "",
            direction: "both",
            includeRules: "",
            excludeRules: "",
            syncWifiOnly: cond.syncWifiOnly === true ? true : undefined,
            syncAllowMobileData: cond.syncAllowMobileData === false ? false : undefined,
            syncAllowMeteredWifi: cond.syncAllowMeteredWifi === false ? false : undefined,
            syncAllowRoaming: cond.syncAllowRoaming === false ? false : undefined,
            syncWifiWhitelist: cond.syncWifiWhitelist,
            chargingOnly: cond.powerSource === "charger" || undefined,
            batteryOnly: cond.powerSource === "battery" || undefined,
            minBatteryPct: cond.minBatteryPct,
            allowFlightMode: hasNetCondition ? undefined : true,
        };
        const res = await evaluateLanTaskConditions(linkTask);
        if (!res.ok) return {ok: false, reason: `设备「${link.name || link.id}」：${res.reason}`};
        if (res.reasons?.length) reasons.push(`设备「${link.name || link.id}」：${res.reasons.join("、")}`);
    }
    return {ok: true, reasons: Array.from(new Set(reasons))};
}

/** 调试/面板用：读取某任务最近一次自动同步被跳过时的条件原因。 */
export function getLanRunConditionSkip(taskId: string): string {
    return autoConditionSkips.get(taskId) || "";
}

/** 调试/面板用：读取某任务最近一次运行条件评估通过时命中的正向条件。 */
export function getLanRunConditionAllow(taskId: string): string {
    return autoConditionAllows.get(taskId) || "";
}

/**
 * 运行判定说明（参考 Syncthing Android RunConditionMonitor.getRunDecisionExplanation）：
 * 告诉用户自动/实时同步当前为何运行、为何被跳过或为何不参与自动运行。
 */
export function formatLanRunDecision(input: {
    paused?: boolean;
    forceMode?: string;
    autoEnabled?: boolean;
    liveEnabled?: boolean;
    conditionSkip?: string;
    conditionAllow?: string;
}): string {
    if (input?.paused) return "任务已暂停";
    const force = String(input?.forceMode || "");
    if (force === "force-start") return "全局强制启动（忽略运行条件）";
    if (force === "force-stop") return "全局强制停止（不自动/实时同步）";
    const skip = String(input?.conditionSkip || "").trim();
    if (skip) return "不满足运行条件（自动/实时同步已跳过）";
    if (!input?.autoEnabled && !input?.liveEnabled) return "未启用自动/实时同步（仅手动）";
    const allow = String(input?.conditionAllow || "").trim();
    return allow ? `允许：${allow}` : "跟随运行条件（等待下次检查）";
}

/** 全局强制启动/停止自动同步（参考 Syncthing Android PREF_BTNSTATE_FORCE_START_STOP）。 */
export function getLanSyncForceMode(plugin?: PluginWithConfig | any): LanSyncForceMode {
    const raw = String(plugin?.config?.lanSyncForceMode || "");
    return raw === "force-start" || raw === "force-stop" ? raw : "";
}

export async function setLanSyncForceMode(plugin: PluginWithConfig, mode: LanSyncForceMode | string): Promise<LanSyncForceMode> {
    const next: LanSyncForceMode = mode === "force-start" || mode === "force-stop" ? mode : "";
    const prev = plugin.config?.lanSyncForceMode;
    plugin.config.lanSyncForceMode = next;
    const {saveConfig} = await import("../utils/config");
    try {
        await saveConfig(plugin, plugin.config);
    } catch (e) {
        // 0.6.987：保存失败时回滚内存模式，避免配置与磁盘不一致；保存成功后不再抛错影响已保存状态。
        plugin.config.lanSyncForceMode = prev;
        throw e;
    }
    try {
        window.dispatchEvent(new CustomEvent(LAN_SYNC_STATE_EVENT, {detail: {taskId: "", forceMode: next}}));
    } catch { /* 忽略 */ }
    if (next === "force-start") {
        // 强制启动：立刻按忽略运行条件的方式尝试一轮自动/实时同步
        void triggerLanSyncAutoNow(plugin, {forceLive: true}).catch(() => undefined);
    } else if (next === "force-stop") {
        try {
            for (const task of parseLanSyncTasks(plugin.config?.lanSyncTasks)) {
                markLanConditionSkip(task.id, "已强制停止自动同步（全局强制停止）");
            }
        } catch { /* 保存已成功，后续标记失败不影响模式 */ }
    } else {
        try {
            for (const task of parseLanSyncTasks(plugin.config?.lanSyncTasks)) {
                if (autoConditionSkips.get(task.id) === "已强制停止自动同步（全局强制停止）") {
                    autoConditionSkips.delete(task.id);
                    autoConditionAllows.delete(task.id);
                }
            }
        } catch { /* 保存已成功，后续清理失败不影响模式 */ }
    }
    return next;
}

/** 按当前连接方式解析任务对端地址(不修改原对象) */
export function resolveLanSyncTask(config: any, task: LanSyncTask): LanSyncTask {
    const target = resolveLanTaskTarget(config, task);
    const oldUrl = String(task.remoteUrl || "").trim().replace(/\/+$/, "");
    const oldToken = String(task.remoteToken || "");
    if (target.remoteUrl === oldUrl && target.remoteToken === oldToken) return task;
    return {...task, remoteUrl: target.remoteUrl, remoteToken: target.remoteToken};
}

/** 0.6.1091：任务地址刷新串行队列与最新配置生效门控。自动同步启动、自动连接和周期自动轮询可能同时调用地址刷新；同一插件实例的刷新按调用顺序排队，轮到执行时才读取最新连接方式与任务列表并回写，避免旧快照后完成覆盖较新链路/地址或重复保存；单次刷新异常向调用方抛错且不伪报成功，但队列吸收错误继续后续刷新；无变更返回 false 不触发保存。 */
export type LanTaskAddressRefreshPhase = "begin" | "apply-links" | "save-tasks" | "save-links" | "unchanged" | "failed" | "queue-next";
export interface LanTaskAddressRefreshPlan {
    proceed: boolean;
    applyLinks: boolean;
    saveTasks: boolean;
    saveLinks: boolean;
    reportChanged: boolean;
    reportUnchanged: boolean;
    throwError: boolean;
    continueQueue: boolean;
}
export function lanTaskAddressRefreshLifecyclePlan(phase: LanTaskAddressRefreshPhase): LanTaskAddressRefreshPlan {
    const off: LanTaskAddressRefreshPlan = {proceed: false, applyLinks: false, saveTasks: false, saveLinks: false, reportChanged: false, reportUnchanged: false, throwError: false, continueQueue: false};
    const known: LanTaskAddressRefreshPhase[] = ["begin", "apply-links", "save-tasks", "save-links", "unchanged", "failed", "queue-next"];
    if (!known.includes(phase)) return off;
    if (phase === "begin") return {...off, proceed: true};
    if (phase === "apply-links") return {...off, proceed: true, applyLinks: true};
    if (phase === "save-tasks") return {...off, proceed: true, saveTasks: true, reportChanged: true};
    if (phase === "save-links") return {...off, proceed: true, saveLinks: true, reportChanged: true};
    if (phase === "unchanged") return {...off, proceed: true, reportUnchanged: true};
    if (phase === "failed") return {...off, proceed: false, throwError: true, continueQueue: true};
    return {...off, proceed: true, continueQueue: true};
}

/** 测试用：0.6.1091 任务地址刷新串行、先回写链路再保存任务或链路配置、无变更不保存及失败续队门控（8 项）。 */
export function lanTaskAddressRefreshLifecycle1091ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanTaskAddressRefreshLifecyclePlan;
    const begin = p("begin");
    const links = p("apply-links");
    const saveTasks = p("save-tasks");
    const saveLinks = p("save-links");
    const unchanged = p("unchanged");
    const failed = p("failed");
    const next = p("queue-next");
    const unknown = p("unknown" as LanTaskAddressRefreshPhase);
    const off = (x: LanTaskAddressRefreshPlan): boolean => x.proceed === false && x.applyLinks === false && x.saveTasks === false && x.saveLinks === false && x.reportChanged === false && x.reportUnchanged === false && x.throwError === false && x.continueQueue === false;
    const checks = [
        {name: "地址刷新排队轮到时允许开始且不提前回写或保存", pass: begin.proceed === true && begin.applyLinks === false && begin.saveTasks === false && begin.saveLinks === false && begin.reportChanged === false},
        {name: "链路配置有变化时只允许把激活链路回写到内存配置", pass: links.proceed === true && links.applyLinks === true && links.saveTasks === false && links.saveLinks === false && links.reportChanged === false},
        {name: "任务地址有变化时保存任务并报告变更且不重复保存链路配置", pass: saveTasks.proceed === true && saveTasks.saveTasks === true && saveTasks.reportChanged === true && saveTasks.saveLinks === false && saveTasks.reportUnchanged === false},
        {name: "仅链路配置有变化时保存配置并报告变更", pass: saveLinks.proceed === true && saveLinks.saveLinks === true && saveLinks.reportChanged === true && saveLinks.saveTasks === false && saveLinks.reportUnchanged === false},
        {name: "地址与链路都无变化时直接报告未变更且不保存不报告变更", pass: unchanged.proceed === true && unchanged.reportUnchanged === true && unchanged.saveTasks === false && unchanged.saveLinks === false && unchanged.reportChanged === false},
        {name: "地址刷新异常向调用方抛错且不报告变更同时队列继续后续刷新", pass: failed.proceed === false && failed.throwError === true && failed.continueQueue === true && failed.reportChanged === false && failed.reportUnchanged === false && failed.applyLinks === false && failed.saveTasks === false && failed.saveLinks === false},
        {name: "队列推进阶段只推进后续刷新不重复回写或保存", pass: next.proceed === true && next.continueQueue === true && next.applyLinks === false && next.saveTasks === false && next.saveLinks === false && next.reportChanged === false && next.reportUnchanged === false},
        {name: "未知地址刷新阶段拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

const taskAddressRefreshChains = new WeakMap<object, Promise<void>>();
function enqueueLanTaskAddressRefreshJob<T>(plugin: object, job: () => Promise<T>): Promise<T> {
    const prev = taskAddressRefreshChains.get(plugin) || Promise.resolve();
    const run = prev.then(job);
    let tail: Promise<void>;
    const settle = (): void => {
        const plan = lanTaskAddressRefreshLifecyclePlan("queue-next");
        if (!plan.continueQueue) return;
        if (taskAddressRefreshChains.get(plugin) === tail) taskAddressRefreshChains.delete(plugin);
    };
    tail = run.then(settle, settle);
    taskAddressRefreshChains.set(plugin, tail);
    return run;
}

/** 把当前连接方式/本机地址回写到任务并落盘;force=true 用于用户主动切换/修改链路时 */
export async function refreshLanSyncTaskAddresses(plugin: PluginWithConfig, force = false): Promise<boolean> {
    const runRefresh = async (): Promise<boolean> => {
        const beginPlan = lanTaskAddressRefreshLifecyclePlan("begin");
        if (!beginPlan.proceed) throw new Error("刷新局域网任务地址开始阶段被拒绝");
        try {
            const store = parseLanLinks(plugin?.config?.lanLinks);
            const nextLinks = store.links.length ? serializeLanLinks(store) : "";
            const linksChanged = !!nextLinks && nextLinks !== String(plugin?.config?.lanLinks || "");
            const linksPlan = lanTaskAddressRefreshLifecyclePlan("apply-links");
            if (linksChanged && linksPlan.applyLinks) applyLinksToConfig(plugin.config, store);
            const tasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks);
            const tasksChanged = tasks.length > 0 && applyLanLinkAddressToTasks(plugin.config, tasks, force);
            if (tasksChanged) {
                const tasksPlan = lanTaskAddressRefreshLifecyclePlan("save-tasks");
                if (tasksPlan.saveTasks) await saveLanSyncTasks(plugin, tasks);
                if (tasksPlan.reportChanged) return true;
                throw new Error("刷新局域网任务地址保存任务阶段被拒绝");
            }
            if (linksChanged) {
                const linksSavePlan = lanTaskAddressRefreshLifecyclePlan("save-links");
                if (linksSavePlan.saveLinks) {
                    const {saveConfig} = await import("../utils/config");
                    await saveConfig(plugin, plugin.config);
                }
                if (linksSavePlan.reportChanged) return true;
                throw new Error("刷新局域网任务地址保存链路阶段被拒绝");
            }
            const unchangedPlan = lanTaskAddressRefreshLifecyclePlan("unchanged");
            if (unchangedPlan.proceed && unchangedPlan.reportUnchanged) return false;
            throw new Error("刷新局域网任务地址无变更阶段被拒绝");
        } catch (e) {
            const failPlan = lanTaskAddressRefreshLifecyclePlan("failed");
            if (failPlan.throwError) throw e;
            throw e;
        }
    };
    if (!plugin || typeof plugin !== "object") return await runRefresh();
    return await enqueueLanTaskAddressRefreshJob(plugin, runRefresh);
}

export function startLanSyncAutoSync(plugin: PluginWithConfig): void {
    stopLanSyncAutoSync();
    const rt = lanAutoSyncTimersRuntime();
    const startPlan = lanAutoSyncTimersLifecyclePlan(true, true, true, "start-gate");
    if (!startPlan.proceed) return;
    const startEpoch = startPlan.advanceEpoch ? ++rt.autoStartEpoch : rt.autoStartEpoch;
    const alive = (): boolean => {
        const crt = lanAutoSyncTimersRuntime();
        return crt.autoStartEpoch === startEpoch && crt.autoTimer !== null;
    };
    // 与 OneDrive 一致:关闭「启动后自动同步」时,首次自动同步等到任务间隔之后;
    // 开启时在启动高峰过后(20 秒)先检查一轮。
    if (plugin.config?.lanSyncOnStartup !== true) {
        const now = Date.now();
        for (const task of parseLanSyncTasks(plugin.config?.lanSyncTasks)) autoLastTry.set(task.id, now);
    } else {
        const startupPlan = lanAutoSyncTimersLifecyclePlan(true, true, rt.autoStartEpoch === startEpoch, "install-startup");
        if (startupPlan.proceed && startupPlan.armStartup) {
            let timer: any = null;
            timer = setTimeout(() => {
                const crt = lanAutoSyncTimersRuntime();
                const firePlan = lanAutoSyncTimersLifecyclePlan(true, crt.autoStartupTimer === timer, crt.autoStartEpoch === startEpoch, "startup-fire");
                if (!firePlan.proceed || !firePlan.runTick) return;
                if (firePlan.clearStartupSlot && crt.autoStartupTimer === timer) crt.autoStartupTimer = null;
                const plan = lanAutoStartPlan(alive(), "startup-tick");
                if (!plan.proceed || !plan.runTick) return;
                void lanAutoTick(plugin, {guard: alive});
            }, 20_000);
            rt.autoStartupTimer = timer;
        }
    }
    // 每 15 秒检查一次,最小自动间隔 1 分钟时也能在 60~75 秒内触发(不用等整 2 分钟)
    const intervalPlan = lanAutoSyncTimersLifecyclePlan(true, true, rt.autoStartEpoch === startEpoch, "install-interval");
    if (intervalPlan.proceed && intervalPlan.armInterval) {
        let timer: any = null;
        timer = setInterval(() => {
            const crt = lanAutoSyncTimersRuntime();
            const firePlan = lanAutoSyncTimersLifecyclePlan(true, crt.autoTimer === timer, crt.autoStartEpoch === startEpoch, "interval-fire");
            if (!firePlan.proceed || !firePlan.runTick) return;
            void lanAutoTick(plugin, {guard: alive});
        }, 15_000);
        rt.autoTimer = timer;
    }
    syncLanRescanSchedules(plugin);
    // 启动后立刻做一轮文件夹健康检查（参考 Syncthing 9f7b4d410：即使任务暂停或已一致也要报告目录/标记错误）
    void refreshLanFolderHealth(plugin, {force: true}).catch(e => {
        console.warn("[siyuan-file-editor] 局域网文件夹健康检查失败:", e);
    });
    // 先对齐一次任务地址(含服务端换网后的端口/回环地址),再启动实时监听;
    // 桌面端必须先确保局域网服务端已监听,否则实时监听一开始就会连 127.0.0.1 报 ECONNREFUSED。
    void refreshLanSyncTaskAddresses(plugin).catch(e => {
        console.warn("[siyuan-file-editor] 刷新局域网任务地址失败:", e);
    }).finally(() => {
        void (async () => {
            const settled = lanAutoStartPlan(alive(), "refresh-settled");
            if (!settled.proceed) return;
            if (settled.ensureServer && !isMobileFrontend()
                && (plugin.config?.lanSyncEnabled === true || plugin.config?.lanTempReceiveEnabled === true)
                && !isLanSyncServerRunning()) {
                try {
                    await startLanSyncServer(plugin);
                } catch (e) {
                    console.warn("[siyuan-file-editor] 局域网同步服务端启动失败:", e);
                }
                if (!lanAutoStartPlan(alive(), "server-started").proceed) return;
            }
            const livePlan = lanAutoStartPlan(alive(), "live-start");
            if (!livePlan.proceed || !livePlan.startLive) return;
            try {
                startLanSyncLiveSync(plugin);
            } catch (e) {
                console.warn("[siyuan-file-editor] 局域网实时同步启动失败:", e);
            }
        })();
    });
}

export function stopLanSyncAutoSync(): void {
    const stopPlan = lanAutoStartPlan(false, "stop");
    const rt = lanAutoSyncTimersRuntime();
    const sharedStop = lanAutoSyncTimersLifecyclePlan(true, true, true, "stop");
    if (sharedStop.proceed) {
        if (stopPlan.clearStartupTimer && sharedStop.clearStartupTimer && rt.autoStartupTimer) {
            clearTimeout(rt.autoStartupTimer);
            rt.autoStartupTimer = null;
        }
        if (stopPlan.invalidateGeneration && sharedStop.advanceEpoch) rt.autoStartEpoch += 1;
        if (sharedStop.clearInterval && rt.autoTimer) {
            clearInterval(rt.autoTimer);
            rt.autoTimer = null;
        }
    }
    clearLanRescanSchedules();
    stopLanSyncLiveSync();
}

// 任务有过历史同步时间，但基线文件里整条记录都不存在（例如旧版本/清理导致基线丢失，
// 或对端曾发起同步只回写了 lastSyncTs）。此时允许自动同步一次以重建基线；
// 如果基线记录存在但目录/对端身份 scope 不匹配，仍按首轮保护要求先生成计划。
async function canRebuildMissingBaseline(plugin: PluginWithConfig, task: any): Promise<boolean> {
    if ((Number(task?.lastSyncTs) || 0) <= 0) return false;
    try {
        return !(await hasAnySyncBaseline(plugin, task.id));
    } catch {
        return false;
    }
}

async function lanAutoTick(plugin: PluginWithConfig, opts?: {immediate?: boolean; forceLive?: boolean; onlyTaskId?: string; rescanTaskId?: string; guard?: () => boolean}): Promise<string[]> {
    const attempted: string[] = [];
    const guard = typeof opts?.guard === "function" ? opts.guard : null;
    const alive = (): boolean => !guard || guard() === true;
    if (!lanAutoTickApplyPlan(alive(), "address").proceed) return attempted;
    touchAutoLocks();
    try {
        await refreshLanSyncTaskAddresses(plugin);
    } catch (e) {
        console.warn("[siyuan-file-editor] 局域网自动同步前刷新地址失败:", e);
    }
    if (!lanAutoTickApplyPlan(alive(), "address").proceed) return attempted;
    const rawTasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    const tasks = rawTasks.map(t => resolveLanSyncTask(plugin.config, t));
    // 文件夹健康检查独立于同步是否到期/任务是否暂停：每轮自动轮询顺带节流检查一次，
    // 这样两侧已一致（无需同步）或任务暂停时也能发现目录被卸载/标记缺失。
    try {
        await maybeRefreshLanFolderHealth(plugin, rawTasks, opts?.immediate === true || opts?.forceLive === true);
    } catch (e) {
        console.warn("[siyuan-file-editor] 局域网文件夹健康检查失败:", e);
    }
    if (!lanAutoTickApplyPlan(alive(), "health").proceed) return attempted;
    if (tasks.length === 0) return attempted;
    const now = Date.now();
    // 空闲版本清理（Syncthing versionCleanupTimer）：不依赖本轮是否同步/网络条件，
    // 仅跳过暂停任务；未配置清理间隔或未启用版本保留时函数内部直接返回。
    for (const task of tasks) {
        if (opts?.onlyTaskId && task.id !== opts.onlyTaskId) continue;
        if (task.paused === true) continue;
        if (!lanAutoTickApplyPlan(alive(), "cleanup").proceed) return attempted;
        try {
            const removed = await runLanVersionCleanupIfDue(plugin, task);
            const cleanupPlan = lanAutoTickApplyPlan(alive(), "cleanup");
            if (!cleanupPlan.proceed) return attempted;
            if (removed > 0 && cleanupPlan.recordEvent) {
                recordLanSyncEvent({
                    source: "client",
                    kind: "ws",
                    taskId: task.id,
                    taskName: task.name || task.id,
                    message: "清理过期历史版本",
                    detail: `空闲清理移除 ${removed} 个版本（清理间隔 ${task.versionCleanupIntervalMin} 分钟）`,
                });
            }
        } catch { /* 清理失败已在函数内记日志，不阻断同步 */ }
    }
    for (const task of tasks) {
        if (opts?.onlyTaskId && task.id !== opts.onlyTaskId) continue;
        if (!lanAutoTickApplyPlan(alive(), "condition").proceed) return attempted;
        const isRescan = opts?.rescanTaskId === task.id;
        // 桌面端实时同步开启时 getLanAutoMinutes 返回 0(自动轮询自动关闭);
        // forceLive 用于隧道恢复/换网重试,可临时放行一次自动检查；定时重扫独立于自动间隔。
        const minutes = getLanAutoMinutes(plugin, task, {forceLive: opts?.forceLive === true});
        if (minutes <= 0 && !isRescan) continue;
        if (runningTasks.has(task.id)) continue;
        // 用户手动暂停后,自动同步不再自动恢复;必须手动「继续同步」。
        if (getLanSyncState(task.id)?.phase === "paused") continue;
        const backoffUntil = autoBackoffUntil.get(task.id) || 0;
        if (backoffUntil > now) {
            markLanConditionSkip(task.id, `上次同步失败，${Math.max(1, Math.ceil((backoffUntil - now) / 1000))} 秒后重试`);
            continue;
        }
        if (task.paused === true) {
            markLanConditionSkip(task.id, "任务已暂停");
            continue;
        }
        let allowedReasons: string[] | undefined;
        let conditionOk = true;
        let conditionReason = "";
        try {
            const cond = await evaluateLanRunConditions(task, {forceMode: getLanSyncForceMode(plugin), plugin});
            conditionOk = cond.ok === true;
            conditionReason = cond.reason || "";
            if (conditionOk) allowedReasons = cond.reasons;
        } catch { /* 条件探测异常时放行，避免误阻断 */ }
        const conditionPlan = lanAutoTickApplyPlan(alive(), "condition");
        if (!conditionPlan.proceed) return attempted;
        if (!conditionOk) {
            if (conditionPlan.mutateState) markLanConditionSkip(task.id, conditionReason || "同步运行条件不满足");
            continue;
        }
        if (conditionPlan.mutateState) markLanConditionAllowed(task.id, allowedReasons);
        const last = Math.max(Number(task.lastSyncTs) || 0, autoLastTry.get(task.id) || 0);
        if (!isRescan && !opts?.immediate && now - last < minutes * 60_000) continue;
        autoLastTry.set(task.id, now);
        attempted.push(task.id);
        const lock = acquireAutoLock(task.id);
        if (!lock) continue;
        try {
            // 首轮强制计划:没有基线时自动同步不能直接大范围写文件。
            const remoteIdentity = lanRemoteIdentity(task);
            const hasBaseline = await hasSyncBaseline(plugin, task.id, baselineRootOf(task), remoteIdentity);
            const rebuildMissing = !hasBaseline && await canRebuildMissingBaseline(plugin, task);
            const baselinePlan = lanAutoTickApplyPlan(alive(), "baseline");
            if (!baselinePlan.proceed) return attempted;
            if (!hasBaseline && !rebuildMissing) {
                if (baselinePlan.mutateState) {
                    publishLanState({
                        taskId: task.id,
                        phase: "done",
                        message: "首轮同步需先生成计划(自动同步未修改文件)",
                        startedAt: now,
                        finishedAt: Date.now(),
                        preview: true,
                        summary: {pushed: 0, pulled: 0, deletedRemote: 0, deletedLocal: 0, remoteDeleted: 0, conflicts: 0, skipped: 0},
                    }, true);
                }
                continue;
            }
            const report = await runLanSync(plugin, task, false, undefined, {trigger: "auto"});
            const runPlan = lanAutoTickApplyPlan(alive(), "run-result");
            if (!runPlan.proceed) return attempted;
            const completion = summarizeLanSyncReportCompletion(report);
            // 只有真正成功收尾才更新「上次同步」时间；校验未通过/存在失败项/断点未续完不算完成
            // （参考 Syncthing f57e92c20：pullErrNum > 0 时不能报告本轮已同步）。
            if (completion.complete && runPlan.saveTask) {
                const fresh = parseLanSyncTasks(plugin.config?.lanSyncTasks);
                const hit = fresh.find(t => t.id === task.id);
                if (hit) {
                    hit.lastSyncTs = Date.now();
                    await saveLanSyncTasks(plugin, fresh);
                }
            }
            const afterPlan = lanAutoTickApplyPlan(alive(), "run-result");
            if (!afterPlan.proceed) return attempted;
            if (afterPlan.recordEvent) console.log("[siyuan-file-editor] 局域网自动同步结束:", formatLanSyncReport(report));
            if (afterPlan.mutateState) {
                if (completion.complete) {
                    autoErrLast.delete(task.id);
                    autoFailures.delete(task.id);
                    autoBackoffUntil.delete(task.id);
                } else if (!report.cancelled && !completion.partial) {
                    const msg = String(completion.message || "同步未完成").replace(/^同步未完成：/, "");
                    const failures = (autoFailures.get(task.id) || 0) + 1;
                    const delayMs = resolveLanPullBackoffMs(task, failures);
                    autoFailures.set(task.id, failures);
                    autoBackoffUntil.set(task.id, Date.now() + delayMs);
                    markLanConditionSkip(task.id, `上次同步未完成（${msg}），将在退避后重试`);
                    if (afterPlan.recordEvent && autoErrLast.get(task.id) !== msg) {
                        autoErrLast.set(task.id, msg);
                        console.warn("[siyuan-file-editor] 局域网自动同步未完成:", task.name || task.id, msg);
                    }
                }
            }
        } catch (e) {
            const errPlan = lanAutoTickApplyPlan(alive(), "catch");
            if (errPlan.proceed) {
                const msg = String((e as Error)?.message || e);
                const failures = (autoFailures.get(task.id) || 0) + 1;
                const delayMs = resolveLanPullBackoffMs(task, failures);
                if (errPlan.mutateState) {
                    autoFailures.set(task.id, failures);
                    autoBackoffUntil.set(task.id, Date.now() + delayMs);
                    markLanConditionSkip(task.id, `上次同步失败，${Math.max(1, Math.round(delayMs / 1000))} 秒后重试`);
                }
                if (errPlan.recordEvent) {
                    if (autoErrLast.get(task.id) !== msg) {
                        autoErrLast.set(task.id, msg);
                        console.error("[siyuan-file-editor] 局域网自动同步失败:", task.name || task.id, e);
                    } else {
                        console.debug("[siyuan-file-editor] 局域网自动同步重试仍失败:", task.name || task.id, msg);
                    }
                }
            }
        } finally {
            const finallyPlan = lanAutoTickApplyPlan(alive(), "finally");
            if (finallyPlan.releaseLock && lock) releaseAutoLock(task.id, lock);
        }
    }
    return attempted;
}

/**
 * 自动连接/网络事件后尝试一轮自动同步,不必等任务的自动间隔计时。
 * 仍尊重暂停状态与 0=关闭自动同步 的任务/全局设置;
 * 开启实时同步的任务默认跳过(除非调用方显式 forceLive,例如隧道恢复重试),
 * 避免启动/换网时把实时任务立刻拉去全量扫描。
 */
export async function triggerLanSyncAutoNow(plugin: PluginWithConfig, opts?: {forceLive?: boolean}): Promise<void> {
    await lanAutoTick(plugin, {immediate: true, forceLive: opts?.forceLive === true});
}

// ----- 实时同步(桌面端 fs.watch;本机改动防抖后触发一次增量同步) -----

interface LiveWatch {
    watcher: any;
    timer: ReturnType<typeof setTimeout> | null;
    suppressUntil: number;
    root: string;
    /** 上一次同步收尾/开始监听的时间:用于识别云盘占位文件属性刷新等“只有元数据、没有内容变化”的 fs.watch 噪声 */
    localBaseTs?: number;
    lastEventAt?: number;
    /** 当前这一串连续事件首次到达时间：用于 FSWatcherTimeoutS 最长等待（防抖一直被新事件重置时的兜底） */
    firstEventAt?: number;
    /** 0.6.696：异步元数据判定串行链，保证 fs.watch 事件按到达顺序处理且旧监听停止后自动失效 */
    localEventChain?: Promise<void>;
    /** 0.6.696：异步确认根目录并挂载 fs.watch 期间保持条目存活，完成后清除 */
    localAttachPending?: boolean;
    lastEventPath?: string;
    lastRunAt?: number;
    lastError?: string;
    remoteTimer?: ReturnType<typeof setInterval> | null;
    remoteLastKey?: string;
    remoteSupported?: boolean;
    remoteError?: string;
    remoteLastCheckAt?: number;
    remoteNextAt?: number;
    /** WebSocket revision 通知通道;不可用时退回 remoteTimer 轮询 */
    remoteWs?: WebSocket | null;
    remoteWsState?: "off" | "connecting" | "connected" | "error" | "disconnected";
    remoteWsError?: string;
    remoteWsLastEventAt?: number;
    remoteWsAttempt?: number;
    remoteWsReconnectTimer?: ReturnType<typeof setTimeout> | null;
    remoteWsClosed?: boolean;
    /** agent 隧道离线期间积压的待同步标记:设备重连后触发一轮同步并清掉 */
    pendingSync?: boolean;
    /** 运行条件不满足时的延迟重试定时器 */
    conditionRetryTimer?: ReturnType<typeof setTimeout> | null;
    /** 最近一次因运行条件被跳过的原因 */
    lastConditionSkip?: string;
    /** 最近一次运行条件评估通过时命中的正向条件 */
    lastConditionAllow?: string;
    /** 连续同步失败次数（参考 Syncthing PullerPauseS；成功后清零） */
    failures?: number;
    /** 失败退避截止时间戳；未到点前忽略新触发，到点由 backoffTimer 重试 */
    nextRetryAt?: number;
    backoffTimer?: ReturnType<typeof setTimeout> | null;
    backoffReason?: "local" | "remote";
    /** 本轮实时同步运行中标记：期间到达的对端通知记为待补同步，结束后按聚合延迟补跑 */
    running?: boolean;
    /** 运行期间/抑制窗口内又收到对端新版本（参考 Syncthing PullerDelayS）：标记待补同步，不丢弃 */
    remotePending?: boolean;
    remotePendingKey?: string;
    pendingRemoteNotifications?: number;
    /** 对端变更聚合延迟定时器与预计触发时间 */
    remotePullTimer?: ReturnType<typeof setTimeout> | null;
    remotePullAt?: number;
    /** 本机 fs.watch 监听中断后的自动重连（参考 Syncthing monitorWatch：1 分钟起指数退避，最长 1 小时） */
    watchRetryTimer?: ReturnType<typeof setTimeout> | null;
    watchRetryAt?: number;
    watchRetryPauseMs?: number;
    watchStartedAt?: number;
    watchError?: string;
    watchRetries?: number;
}

/**
 * 实时监听最长等待（参考 Syncthing FSWatcherTimeoutS / aggregator.go notifyTimeout）：
 * 事件持续不断时防抖定时器会一直被重置，超过该上限必须强制触发一轮同步。
 * 公式与共享根服务端监听共用 ./lan-sync 中的 resolveLanWatcherTimeoutMs。
 */
export { resolveLanWatcherTimeoutMs };

const liveWatches = new Map<string, LiveWatch>();
const liveErrors = new Map<string, string>();
let livePlugin: PluginWithConfig | null = null;

function clearRemotePending(live: LiveWatch): void {
    live.remotePending = false;
    live.remotePendingKey = undefined;
    live.pendingRemoteNotifications = 0;
    live.remotePullAt = undefined;
    if (live.remotePullTimer) {
        clearTimeout(live.remotePullTimer);
        live.remotePullTimer = null;
    }
}

/** 安排一次对端聚合拉取（参考 Syncthing PullerDelayS）：多次版本通知在延迟窗口内合并；
 *  抑制窗口/失败退避期间延后到窗口结束，运行中则由本轮收尾负责补跑。 */
function scheduleRemotePull(taskId: string, live: LiveWatch, task: LanSyncTask): void {
    if (liveWatches.get(taskId) !== live || !live.remotePending) return;
    if (live.running || runningTasks.has(taskId)) return;
    if (live.remotePullTimer) {
        clearTimeout(live.remotePullTimer);
        live.remotePullTimer = null;
    }
    if (live.backoffTimer) {
        // 已有失败退避重试在排队，到点统一运行（会消费 pending）
        live.remotePullAt = Number(live.nextRetryAt || 0);
        return;
    }
    const delayMs = resolveLanPullDelaySec(task) * 1000;
    const now = Date.now();
    const suppressAt = live.suppressUntil && now < live.suppressUntil ? live.suppressUntil + 50 : 0;
    const backoffAt = Number(live.nextRetryAt || 0) > now ? Number(live.nextRetryAt) : 0;
    const runAt = Math.max(now + delayMs, suppressAt, backoffAt);
    live.remotePullAt = runAt;
    live.remotePullTimer = setTimeout(() => {
        live.remotePullTimer = null;
        live.remotePullAt = undefined;
        flushPendingRemotePull(taskId, live);
    }, Math.max(0, runAt - now));
}

function flushPendingRemotePull(taskId: string, live: LiveWatch): void {
    if (liveWatches.get(taskId) !== live || !live.remotePending) return;
    if (live.running || runningTasks.has(taskId)) return;
    const plugin = livePlugin;
    if (!plugin) return;
    const found = parseLanSyncTasks(plugin.config?.lanSyncTasks).find(t => t.id === taskId);
    const task = found ? resolveLanSyncTask(plugin.config, found) : undefined;
    if (!task?.liveSync || task.paused === true || getLanSyncState(taskId)?.phase === "paused") {
        clearRemotePending(live);
        return;
    }
    if (Date.now() < live.suppressUntil) {
        scheduleRemotePull(taskId, live, task);
        return;
    }
    if (Number(live.nextRetryAt || 0) > Date.now()) {
        live.backoffReason = live.backoffReason || "remote";
        scheduleLiveBackoffRetry(taskId, live, "remote");
        return;
    }
    void runLiveSync(taskId, "remote");
}

function resumePendingRemotePull(taskId: string): void {
    const live = liveWatches.get(taskId);
    if (!live || !live.remotePending) return;
    if (live.running || runningTasks.has(taskId)) return;
    const plugin = livePlugin;
    if (!plugin) return;
    const found = parseLanSyncTasks(plugin.config?.lanSyncTasks).find(t => t.id === taskId);
    const task = found ? resolveLanSyncTask(plugin.config, found) : undefined;
    if (!task?.liveSync || task.paused === true || getLanSyncState(taskId)?.phase === "paused") {
        clearRemotePending(live);
        return;
    }
    if (Number(live.nextRetryAt || 0) > Date.now()) {
        live.backoffReason = live.backoffReason || "remote";
        scheduleLiveBackoffRetry(taskId, live, "remote");
        return;
    }
    scheduleRemotePull(taskId, live, task);
}

/** 任意一轮同步(手动/自动/实时)结束后的收尾:
 * 1) 给实时监听留 5 秒抑制窗口,覆盖同步末尾落盘产生的 fs.watch 事件;
 * 2) 重新读取对端 revision 作为基线,避免本轮自己写入触发的版本通知再引发一轮同步;
 * 3) 运行期间/抑制窗口内收到过对端新版本时保留待补标记，按 PullerDelayS 聚合延迟补跑。 */
/** 0.6.1053：实时同步一轮结束后的异步 revision 刷新与延迟补跑宿主生命周期计划。刷新期间实时监听被停止/重建（live 对象不再是当前 watcher）时，旧刷新的结果与 finally 均静默，不再给旧监听回写基线，也不在新监听上调度或触发延迟补跑。 */
export type LanLiveRunFinishPhase = "start" | "revision-result" | "resume-schedule" | "resume-fire";
export interface LanLiveRunFinishPlan {
    proceed: boolean;
    applyRevision: boolean;
    scheduleResume: boolean;
    resume: boolean;
}
export function lanLiveRunFinishLifecyclePlan(liveCurrent: boolean, phase: LanLiveRunFinishPhase): LanLiveRunFinishPlan {
    const off: LanLiveRunFinishPlan = {proceed: false, applyRevision: false, scheduleResume: false, resume: false};
    const known: LanLiveRunFinishPhase[] = ["start", "revision-result", "resume-schedule", "resume-fire"];
    if (!known.includes(phase)) return off;
    if (liveCurrent !== true) return off;
    if (phase === "start") return {proceed: true, applyRevision: false, scheduleResume: false, resume: false};
    if (phase === "revision-result") return {proceed: true, applyRevision: true, scheduleResume: false, resume: false};
    if (phase === "resume-schedule") return {proceed: true, applyRevision: false, scheduleResume: true, resume: false};
    return {proceed: true, applyRevision: false, scheduleResume: false, resume: true};
}

/** 测试用：0.6.1053 实时同步结束异步刷新在 watcher 停止/重建后的基线写回与延迟补跑门控（8 项）。 */
export function lanLiveRunFinishLifecycle1053ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanLiveRunFinishLifecyclePlan(true, "start");
    const revisionLive = lanLiveRunFinishLifecyclePlan(true, "revision-result");
    const scheduleLive = lanLiveRunFinishLifecyclePlan(true, "resume-schedule");
    const fireLive = lanLiveRunFinishLifecyclePlan(true, "resume-fire");
    const startStale = lanLiveRunFinishLifecyclePlan(false, "start");
    const revisionStale = lanLiveRunFinishLifecyclePlan(false, "revision-result");
    const scheduleStale = lanLiveRunFinishLifecyclePlan(false, "resume-schedule");
    const fireStale = lanLiveRunFinishLifecyclePlan(false, "resume-fire");
    const unknownLive = lanLiveRunFinishLifecyclePlan(true, "unknown" as LanLiveRunFinishPhase);
    const off = (p: LanLiveRunFinishPlan): boolean => p.proceed === false && p.applyRevision === false && p.scheduleResume === false && p.resume === false;
    const checks = [
        {name: "实时同步结束当前监听存活允许开始异步刷新对端基线", pass: startLive.proceed === true && startLive.applyRevision === false && startLive.scheduleResume === false && startLive.resume === false},
        {name: "实时同步结束当前监听仍为同一 watcher 时允许回写 revision 基线", pass: revisionLive.proceed === true && revisionLive.applyRevision === true && revisionLive.scheduleResume === false && revisionLive.resume === false},
        {name: "实时同步结束当前监听仍存活时允许安排延迟补跑检查", pass: scheduleLive.proceed === true && scheduleLive.scheduleResume === true && scheduleLive.applyRevision === false && scheduleLive.resume === false},
        {name: "实时同步结束当前监听仍存活时允许到点触发延迟补跑", pass: fireLive.proceed === true && fireLive.resume === true && fireLive.applyRevision === false && fireLive.scheduleResume === false},
        {name: "实时监听被停止或重建后旧刷新开始即静默不写任何状态", pass: off(startStale)},
        {name: "实时监听被停止或重建后旧刷新返回 revision 不写回旧基线", pass: off(revisionStale)},
        {name: "实时监听被停止或重建后旧刷新 finally 不安排延迟补跑", pass: off(scheduleStale)},
        {name: "实时监听被停止或重建后延迟补跑到点不触发且未知阶段一律拒绝", pass: off(fireStale) && off(unknownLive)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

function noteLiveSyncRunFinished(task: LanSyncTask, report?: LanSyncReport): void {
    const live = liveWatches.get(task.id);
    if (!live) return;
    live.running = false;
    live.suppressUntil = Date.now() + 5000;
    live.localBaseTs = Math.max(live.localBaseTs || 0, Date.now());
    if (task.direction === "push") {
        resumePendingRemotePull(task.id);
        return;
    }
    const wroteRemote = !!report && (report.pushed.length > 0 || report.deletedRemote.length > 0);
    const livePlan = (phase: LanLiveRunFinishPhase): LanLiveRunFinishPlan =>
        lanLiveRunFinishLifecyclePlan(liveWatches.get(task.id) === live, phase);
    if (!livePlan("start").proceed) return;
    void lanRemoteRevision(task).then(rev => {
        if (!livePlan("revision-result").applyRevision) return;
        const latestKey = `${rev.serverId}:${rev.revision}`;
        if (live.remotePending) {
            // 本轮自己写入对端会触发一次版本回显；只有「仅收到一次通知、通知版本就是本轮写入后的最新版本」才吞掉，
            // 运行期间真正的对端改动（多次通知，或本轮没有写对端）保留下来补跑。
            if (wroteRemote && live.pendingRemoteNotifications === 1 && live.remotePendingKey === latestKey) {
                clearRemotePending(live);
            }
            if (!live.remotePending) live.remoteLastKey = latestKey;
            return;
        }
        live.remoteLastKey = latestKey;
    }).catch(() => {
        // 对端暂时不可达/旧版:保持原值,下一次通知或轮询会自愈
    }).finally(() => {
        if (!livePlan("resume-schedule").scheduleResume) return;
        setTimeout(() => {
            if (!livePlan("resume-fire").resume) return;
            resumePendingRemotePull(task.id);
        }, 0);
    });
}

export interface LanSyncWatcherIssue {
    /** 侧栏/详情短标签，如「本机监听异常 · 30 秒后重试（第 2 次）」 */
    label: string;
    /** 原始 watchError 文本 */
    detail: string;
    /** 悬浮提示完整文案 */
    title: string;
    retryInSec: number;
}

/** 把本机 fs.watch 异常整理成可展示文案（参考 Syncthing FolderSummary.WatchError / monitorWatch 指数退避）。 */
export function describeLanWatcherIssue(
    info?: {watchError?: string; watchRetryAt?: number; watchRetries?: number} | null,
    now = Date.now(),
): LanSyncWatcherIssue | null {
    const detail = String(info?.watchError || "").trim();
    if (!detail) return null;
    const retryAt = Number(info?.watchRetryAt) || 0;
    const retryInSec = retryAt > 0 ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
    const retries = Math.max(0, Math.floor(Number(info?.watchRetries) || 0));
    const retryText = retryAt > 0
        ? (retryInSec > 0 ? `${retryInSec} 秒后重试` : "即将重试")
        : "等待重试";
    const label = `本机监听异常 · ${retryText}${retries > 0 ? `（第 ${retries} 次）` : ""}`;
    const title = `本机文件监听异常：${detail}；${retryText}${retries > 0 ? `（已重试 ${retries} 次）` : ""}（参考 FolderSummary.WatchError）`;
    return {label, detail, title, retryInSec};
}

export function getLanSyncLiveStatus(): {watched: Array<{taskId: string; root: string; lastEventAt?: number; lastEventPath?: string; lastRunAt?: number; lastError?: string; lastConditionSkip?: string; lastConditionAllow?: string; failures?: number; nextRetryAt?: number; watchError?: string; watchRetryAt?: number; watchRetries?: number; remoteSupported?: boolean; remoteError?: string; remoteLastCheckAt?: number; remoteWsState?: string; remoteWsError?: string; remoteWsLastEventAt?: number; remotePending?: boolean; remotePullAt?: number}>; rescan: Array<{taskId: string; intervalSec: number; lastAt: number; lastSkipAt: number; nextAt: number; active: boolean}>; errors: Record<string, string>} {
    return {
        watched: Array.from(liveWatches.entries()).map(([taskId, live]) => ({
            taskId,
            root: live.root,
            lastEventAt: live.lastEventAt,
            lastEventPath: live.lastEventPath,
            lastRunAt: live.lastRunAt,
            lastError: live.lastError,
            lastConditionSkip: live.lastConditionSkip,
            lastConditionAllow: live.lastConditionAllow,
            failures: live.failures || 0,
            nextRetryAt: live.nextRetryAt || 0,
            watchError: live.watchError,
            watchRetryAt: live.watchRetryAt || 0,
            watchRetries: live.watchRetries || 0,
            remoteSupported: live.remoteSupported,
            remoteError: live.remoteError,
            remoteLastCheckAt: live.remoteLastCheckAt,
            remoteWsState: live.remoteWsState,
            remoteWsError: live.remoteWsError,
            remoteWsLastEventAt: live.remoteWsLastEventAt,
            remotePending: live.remotePending === true,
            remotePullAt: live.remotePullAt || 0,
        })),
        rescan: Array.from(lanRescanSchedulesRuntime().schedules.values()).map(st => ({
            taskId: st.taskId,
            intervalSec: st.intervalSec,
            lastAt: st.lastAt || 0,
            lastSkipAt: st.lastSkipAt || 0,
            nextAt: st.nextAt || 0,
            active: !!st.timer,
        })),
        errors: Object.fromEntries(liveErrors),
    };
}

function liveRootOf(task: LanSyncTask): string {
    const root = deviceLocalRoot(task);
    try {
        return toSystemPath(root, getWorkspacePath()) || root;
    } catch {
        return root;
    }
}

// 基线 scope 存的是引擎实际使用的根:桌面端为系统绝对路径,移动端为 /data/...。 
// 自动/实时做首轮检查时必须用同一个根,否则 /data/... 与 E:\... 会被判成两个目录。
function baselineRootOf(task: LanSyncTask): string {
    try {
        return pickSyncFs(task).root;
    } catch {
        return deviceLocalRoot(task);
    }
}

function shouldIgnoreLivePath(filename: string | Buffer | null): boolean {
    const text = String(filename || "").replace(/\\/g, "/");
    if (!text) return false;
    if (/(^|\/)\.baiduyun\.[^/]*$/i.test(text)) return true;
    return /(^|\/)(\.git|node_modules|\.siyuan|\.tmp|trash)(\/|$)/i.test(text);
}

/**
 * 云盘同步盘（如 BaiduSyncdisk）里的文件在后台预热/刷新占位属性时，Windows 会发出
 * `change` 事件，但文件内容的大小与 mtime 都没有变。这类噪声不应触发整轮局域网全量扫描，
 * 否则同步刚完成就会因为云盘后台操作再次进入「同步中」。
 * 只过滤 `change` 且 mtime 不晚于上次同步时间的路径；`rename`（新增/删除/改名，包含云盘新下载的
 * 0 时间戳文件）以及 mtime 更新的真实编辑都照常触发；stat 失败（文件已删除）也按真实变化处理。
 */
function isMetadataOnlyLocalWatchEvent(fs: any, root: string, filename: string | Buffer | null, eventType: string, baseTs: number): boolean {
    if (eventType !== "change" || !filename || !baseTs) return false;
    try {
        const pathMod = getNativeRequire()?.("path");
        const text = String(filename);
        const full = pathMod?.resolve ? pathMod.resolve(root, text) : `${root}/${text}`;
        const st = fs.statSync(full);
        return Number(st.mtimeMs || 0) <= baseTs;
    } catch {
        return false;
    }
}

/** 0.6.696：实时监听事件元数据判定异步化（优先 promises.stat，缺失时回退同步 statSync）。 */
async function isMetadataOnlyLocalWatchEventAsync(fs: any, root: string, filename: string | Buffer | null, eventType: string, baseTs: number): Promise<boolean> {
    if (eventType !== "change" || !filename || !baseTs) return false;
    if (typeof fs?.promises?.stat !== "function") return isMetadataOnlyLocalWatchEvent(fs, root, filename, eventType, baseTs);
    try {
        const pathMod = getNativeRequire()?.("path");
        const text = String(filename);
        const full = pathMod?.resolve ? pathMod.resolve(root, text) : `${root}/${text}`;
        const st: any = await fs.promises.stat(full);
        return Number(st?.mtimeMs || 0) <= baseTs;
    } catch {
        return false;
    }
}

/** 0.6.696：监听挂载前异步确认根目录存在且为目录（优先 promises.stat，缺失时回退 statSync）。 */
async function isLiveWatchRootDirectoryAsync(fs: any, root: string): Promise<boolean> {
    if (typeof fs?.promises?.stat === "function") {
        const st: any = await fs.promises.stat(root);
        return !!st && typeof st.isDirectory === "function" && st.isDirectory() === true;
    }
    const st: any = fs.statSync(root);
    return !!st && typeof st.isDirectory === "function" && st.isDirectory() === true;
}

/** 任务是否指向本机配置的局域网服务端口(127.0.0.1/localhost)。 */
function isConfiguredLocalServerTask(task: LanSyncTask): boolean {
    const raw = String(task.remoteUrl || "").trim();
    if (!raw) return false;
    try {
        const u = new URL(raw);
        if (!/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname)) return false;
        const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
        const configured = Number(livePlugin?.config?.lanSyncPort) || 39099;
        return port === configured;
    } catch {
        return false;
    }
}

export function stopLanSyncLiveSync(): void {
    for (const live of liveWatches.values()) {
        live.remoteWsClosed = true;
        if (live.timer) clearTimeout(live.timer);
        if (live.conditionRetryTimer) clearTimeout(live.conditionRetryTimer);
        if (live.backoffTimer) clearTimeout(live.backoffTimer);
        if (live.remotePullTimer) clearTimeout(live.remotePullTimer);
        if (live.watchRetryTimer) clearTimeout(live.watchRetryTimer);
        if (live.remoteTimer) clearInterval(live.remoteTimer);
        if (live.remoteWsReconnectTimer) clearTimeout(live.remoteWsReconnectTimer);
        if (live.remoteWs) {
            try {
                live.remoteWs.close();
            } catch { /* 忽略 */ }
            live.remoteWs = null;
        }
        try {
            live.watcher?.close?.();
        } catch {
            // 忽略
        }
    }
    liveWatches.clear();
    liveErrors.clear();
    livePlugin = null;
}

function resetLiveBackoff(live: LiveWatch): void {
    live.failures = 0;
    live.nextRetryAt = 0;
    if (live.backoffTimer) {
        clearTimeout(live.backoffTimer);
        live.backoffTimer = null;
    }
}

// 参考 Syncthing folder.go pullFailTimer：失败后按指数退避安排下一次拉取/实时同步，
// 退避期间新的本机/对端触发不会立刻重跑，避免对端不可达时反复全量扫描。
function scheduleLiveBackoffRetry(taskId: string, live: LiveWatch, reason: "local" | "remote"): void {
    if (liveWatches.get(taskId) !== live || live.backoffTimer) return;
    const delay = Math.max(0, Number(live.nextRetryAt || 0) - Date.now());
    live.backoffTimer = setTimeout(() => {
        live.backoffTimer = null;
        if (liveWatches.get(taskId) !== live) return;
        void runLiveSync(taskId, live.backoffReason || reason);
    }, delay);
}

// 对端版本号通知:
//   - 首选 WebSocket(/api/lan-sync/ws):服务端每次写入/删除/文件监听变化都会推送 revision,
//     真正是“对端一改就触发”,不再等轮询;
//   - WebSocket 连不上/对端旧版时,退回 15 秒 /revision 轮询。
// 真正的内容差异仍由三方比对算,通知通道只传一个 revision 号。
function startRemoteRevisionPoll(task: LanSyncTask, live: LiveWatch): void {
    live.remoteWsClosed = false;
    live.remoteWsState = "off";

    const acceptRevision = (serverId: string, revision: number, origin = ""): void => {
        live.remoteLastCheckAt = Date.now();
        live.remoteSupported = true;
        live.remoteError = undefined;
        const key = `${serverId}:${revision}`;
        // 本插件实例写入对端触发的版本回显（服务端广播带 origin）：推进版本基线但不当作对端改动，
        // 否则一次推送多个文件会产生多条通知，被误判为对端新改动并在抑制窗口后补跑一轮。
        if (origin && origin === lanSyncLocalClientId()) {
            live.remoteLastKey = key;
            return;
        }
        if (!live.remoteLastKey) {
            // 首轮只记基线,不立刻触发:插件启动/重载时对端没变就不该无端跑一轮
            live.remoteLastKey = key;
            return;
        }
        if (key === live.remoteLastKey) return;
        const prevCut = live.remoteLastKey.lastIndexOf(":");
        const prevSid = prevCut > 0 ? live.remoteLastKey.slice(0, prevCut) : "";
        if (serverId && prevSid && serverId !== prevSid) {
            // 对端服务端进程重启(更新插件/重启思源/设置里重启服务):serverId 变化、revision 归零,
            // 不代表共享文件有改动。切换窗口后 WebSocket 重连收到 hello 时如果把它当成新版本,
            // 就会在同步刚完成后立刻又跑一轮全量扫描(agent 根和普通共享根都一样)。
            // 这里只更新版本基线,不触发同步;真正的新改动会由后续 revision 通知带来。
            live.remoteLastKey = key;
            recordLanSyncEvent({
                source: "client",
                kind: "ws",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "对端服务已重启，已更新版本基线",
                detail: `${prevSid} → ${serverId}`,
            });
            return;
        }
        if (String(task.remoteRootId || "").startsWith("agent:")) {
            if (isLanAgentTaskOnline(task) === false) {
                // 手机/设备隧道离线时先记下版本和待同步标记,等设备接入后服务端会广播新版本再触发;
                // 这里不发起同步,避免刚连上就报「隧道未连接」。
                live.remoteLastKey = key;
                live.pendingSync = true;
                live.lastError = "等待手机/设备隧道接入";
                return;
            }
            if (!live.pendingSync) {
                // agent 根版本变化大多来自服务端自身上报(设备接入/本机写入),
                // 没有离线期间积压的改动时只更新基线,不触发全量扫描。
                live.remoteLastKey = key;
                return;
            }
            live.pendingSync = false;
        }
        live.remoteLastKey = key;
        live.remoteWsLastEventAt = Date.now();
        recordLanSyncEvent({
            source: "client",
            kind: "revision",
            taskId: task.id,
            taskName: task.name || task.id,
            message: "收到对端版本变化",
            detail: key,
        });
        if (getLanSyncState(task.id)?.phase === "paused" || task.paused === true) return;
        // 不丢弃运行中/抑制窗口内到达的对端变更：先记待补同步，再按 PullerDelayS 聚合延迟补跑
        live.remotePending = true;
        live.remotePendingKey = key;
        live.pendingRemoteNotifications = (live.pendingRemoteNotifications || 0) + 1;
        if (live.running || runningTasks.has(task.id)) return;
        scheduleRemotePull(task.id, live, task);
    };

    const tickPlan = (phase: LanRemotePollTickPhase): LanRemotePollTickPlan =>
        lanRemotePollTickLifecyclePlan(liveWatches.get(task.id) === live, live.remoteWsClosed === true, live.remoteWsState === "connected", phase);
    const tick = async (): Promise<void> => {
        const plugin = livePlugin;
        if (!plugin) return;
        if (!tickPlan("start").proceed) return;
        if (live.remoteWsState === "connected") return;
        if (Date.now() < (live.remoteNextAt || 0)) return;
        if (runningTasks.has(task.id)) return;
        if (getLanSyncState(task.id)?.phase === "paused") return;
        if (isConfiguredLocalServerTask(task) && !isLanSyncServerRunning()) {
            // 本机服务端还没起来(启动/设置重启瞬间):静默等下一轮,不刷 ECONNREFUSED 警告
            live.remoteNextAt = Date.now() + 3000;
            return;
        }
        try {
            const rev = await lanRemoteRevision(task);
            if (!tickPlan("revision-ok").applyRevision) return;
            acceptRevision(rev.serverId, rev.revision);
        } catch (e) {
            if (!tickPlan("revision-error").reportError) return;
            live.remoteLastCheckAt = Date.now();
            const err = e as Error & {status?: number};
            if (err?.status === 404) {
                // 旧版对端没有 /revision:完全退回自动同步;每分钟探测一次,
                // 对端升级后不用重启本插件也能自动恢复实时。
                live.remoteSupported = false;
                live.remoteError = "对端版本过旧,缺少实时版本接口";
                live.remoteNextAt = Date.now() + 60000;
                recordLanSyncEvent({
                    source: "client",
                    kind: "ws",
                    taskId: task.id,
                    taskName: task.name || task.id,
                    message: "对端旧版:缺少 /revision,已回退自动同步",
                });
                return;
            }
            const message = String(err?.message || err);
            const localNotReady = /ECONNREFUSED/i.test(message) && isConfiguredLocalServerTask(task);
            if (localNotReady) {
                // 本机服务端暂时不可达:静默快速重试,不记错误事件/不刷控制台警告
                live.remoteError = undefined;
                live.remoteNextAt = Date.now() + 2000;
                return;
            }
            if (live.remoteError !== message) {
                live.remoteError = message;
                console.warn("[siyuan-file-editor] 局域网实时同步:对端版本检查失败:", task.name || task.id, message);
                recordLanSyncEvent({
                    source: "client",
                    kind: "error",
                    taskId: task.id,
                    taskName: task.name || task.id,
                    message: "对端版本检查失败",
                    detail: message,
                });
            }
            live.remoteNextAt = Date.now() + 15000;
        }
    };

    live.remoteTimer = setInterval(() => void tick(), 15000);
    void tick();

    const scheduleReconnect = (): void => {
        if (live.remoteWsClosed || live.remoteWsReconnectTimer) return;
        const attempt = (live.remoteWsAttempt || 0) + 1;
        live.remoteWsAttempt = attempt;
        // 参考 Syncthing ReconnectIntervalS：在配置的断线重连间隔基础上指数退避，最多 30 秒
        const baseMs = resolveLanSyncReconnectIntervalMs(livePlugin);
        const delay = Math.min(30000, baseMs * Math.pow(2, Math.min(2, attempt - 1)));
        live.remoteWsReconnectTimer = setTimeout(() => {
            live.remoteWsReconnectTimer = null;
            connect();
        }, delay);
    };

    const connect = (): void => {
        if (live.remoteWsClosed || !livePlugin) return;
        if (typeof WebSocket === "undefined") {
            live.remoteWsState = "error";
            live.remoteWsError = "当前环境不支持 WebSocket,已回退版本轮询";
            return;
        }
        // 本机服务端尚未监听时不要 new WebSocket,否则控制台会刷一条连接失败;
        // 等服务端就绪后再连(重连定时器继续尝试)。
        if (isConfiguredLocalServerTask(task) && !isLanSyncServerRunning()) {
            live.remoteWsState = "disconnected";
            scheduleReconnect();
            return;
        }
        const url = lanRevisionWsUrl(task);
        if (!url) {
            live.remoteWsState = "off";
            return;
        }
        live.remoteWsState = "connecting";
        let ws: WebSocket;
        try {
            ws = new WebSocket(url);
        } catch (e) {
            live.remoteWsState = "error";
            live.remoteWsError = String((e as Error)?.message || e);
            scheduleReconnect();
            return;
        }
        live.remoteWs = ws;
        ws.onopen = () => {
            if (live.remoteWs !== ws || live.remoteWsClosed) return;
            live.remoteWsState = "connected";
            live.remoteWsError = undefined;
            live.remoteWsAttempt = 0;
            live.remoteLastCheckAt = Date.now();
            live.remoteSupported = true;
            console.log("[siyuan-file-editor] 局域网实时同步:WebSocket 已连接", task.name || task.id);
            recordLanSyncEvent({
                source: "client",
                kind: "ws",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "WebSocket 已连接",
            });
        };
        ws.onmessage = (ev) => {
            if (live.remoteWs !== ws || live.remoteWsClosed) return;
            let msg: any;
            try {
                msg = JSON.parse(String(ev.data));
            } catch {
                return;
            }
            if (msg?.type !== "hello" && msg?.type !== "revision") return;
            if (String(msg.rootId || "") !== String(task.remoteRootId || "")) return;
            acceptRevision(String(msg.serverId || ""), Number(msg.revision) || 0, String(msg.origin || ""));
        };
        ws.onerror = () => {
            if (live.remoteWs !== ws || live.remoteWsClosed) return;
            live.remoteWsState = "error";
            live.remoteWsError = "WebSocket 连接失败,自动重连/轮询兜底";
            recordLanSyncEvent({
                source: "client",
                kind: "error",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "WebSocket 连接失败,稍后重连",
            });
        };
        ws.onclose = () => {
            if (live.remoteWs !== ws) return;
            live.remoteWs = null;
            if (live.remoteWsClosed) return;
            live.remoteWsState = "disconnected";
            live.remoteWsError = "WebSocket 已断开,自动重连/轮询兜底";
            recordLanSyncEvent({
                source: "client",
                kind: "ws",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "WebSocket 已断开,稍后重连",
            });
            scheduleReconnect();
        };
    };

    connect();
}

/** 0.6.1055：实时对端版本轮询 tick 的生命周期计划。异步 HTTP /revision 请求返回前若监听已停止/重建，丢弃结果与错误不写旧基线、不记过期错误；请求期间 WebSocket 已连上接管推送时也丢弃旧轮询结果，避免旧版本号覆盖 WS 基线与误触发同步。 */
export type LanRemotePollTickPhase = "start" | "revision-ok" | "revision-error";
export interface LanRemotePollTickPlan {
    proceed: boolean;
    applyRevision: boolean;
    reportError: boolean;
}
export function lanRemotePollTickLifecyclePlan(liveCurrent: boolean, closed: boolean, wsConnected: boolean, phase: LanRemotePollTickPhase): LanRemotePollTickPlan {
    const off: LanRemotePollTickPlan = {proceed: false, applyRevision: false, reportError: false};
    const known: LanRemotePollTickPhase[] = ["start", "revision-ok", "revision-error"];
    if (!known.includes(phase)) return off;
    if (liveCurrent !== true || closed === true || wsConnected === true) return off;
    if (phase === "start") return {proceed: true, applyRevision: false, reportError: false};
    if (phase === "revision-ok") return {proceed: true, applyRevision: true, reportError: false};
    return {proceed: true, applyRevision: false, reportError: true};
}

/** 测试用：0.6.1055 实时对端版本轮询 tick 在监听停止/重建或 WS 接管后的结果与错误应用门控（8 项）。 */
export function lanRemotePollTickLifecycle1055ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanRemotePollTickLifecyclePlan(true, false, false, "start");
    const okLive = lanRemotePollTickLifecyclePlan(true, false, false, "revision-ok");
    const errLive = lanRemotePollTickLifecyclePlan(true, false, false, "revision-error");
    const startWs = lanRemotePollTickLifecyclePlan(true, false, true, "start");
    const okWs = lanRemotePollTickLifecyclePlan(true, false, true, "revision-ok");
    const errWs = lanRemotePollTickLifecyclePlan(true, false, true, "revision-error");
    const okStopped = lanRemotePollTickLifecyclePlan(false, false, false, "revision-ok");
    const errClosed = lanRemotePollTickLifecyclePlan(true, true, false, "revision-error");
    const unknown = lanRemotePollTickLifecyclePlan(true, false, false, "unknown" as LanRemotePollTickPhase);
    const off = (p: LanRemotePollTickPlan): boolean => p.proceed === false && p.applyRevision === false && p.reportError === false;
    const checks = [
        {name: "当前监听未连接 WS 时允许开始版本轮询", pass: startLive.proceed === true && startLive.applyRevision === false && startLive.reportError === false},
        {name: "当前监听轮询成功允许应用对端 revision 基线", pass: okLive.proceed === true && okLive.applyRevision === true && okLive.reportError === false},
        {name: "当前监听轮询失败允许记录错误并延后重试", pass: errLive.proceed === true && errLive.reportError === true && errLive.applyRevision === false},
        {name: "请求期间 WS 已连接后不再开始新轮询", pass: off(startWs)},
        {name: "请求期间 WS 已连接后丢弃旧轮询 revision 不回写基线", pass: off(okWs)},
        {name: "请求期间 WS 已连接后丢弃旧轮询错误不误报故障", pass: off(errWs)},
        {name: "监听已停止或重建后丢弃迟到的轮询成功结果不写旧基线", pass: off(okStopped)},
        {name: "监听已关闭后丢弃迟到轮询错误且未知阶段一律拒绝", pass: off(errClosed) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1054：本机 fs.watch 错误回调与监听重连定时器的 watcher 生命周期计划。旧 watcher 在监听停止/重建后才抛 error 时仍关闭句柄释放资源，但不得在新 watcher 上写入监听错误或安排重连；旧重连定时器也不得重新挂监听。 */
export type LanWatchRestartPhase = "error-event" | "schedule" | "timer-fire";
export interface LanWatchRestartPlan {
    proceed: boolean;
    closeWatcher: boolean;
    scheduleRestart: boolean;
    attach: boolean;
}
export function lanWatchRestartLifecyclePlan(liveCurrent: boolean, phase: LanWatchRestartPhase): LanWatchRestartPlan {
    const off: LanWatchRestartPlan = {proceed: false, closeWatcher: false, scheduleRestart: false, attach: false};
    const known: LanWatchRestartPhase[] = ["error-event", "schedule", "timer-fire"];
    if (!known.includes(phase)) return off;
    if (phase === "error-event") {
        if (liveCurrent !== true) return {proceed: false, closeWatcher: true, scheduleRestart: false, attach: false};
        return {proceed: true, closeWatcher: true, scheduleRestart: true, attach: false};
    }
    if (liveCurrent !== true) return off;
    if (phase === "schedule") return {proceed: true, closeWatcher: false, scheduleRestart: true, attach: false};
    return {proceed: true, closeWatcher: false, scheduleRestart: false, attach: true};
}

/** 测试用：0.6.1054 本机文件监听错误回调与重连定时器的 watcher 生命周期门控（8 项）。 */
export function lanWatchRestartLifecycle1054ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const errorLive = lanWatchRestartLifecyclePlan(true, "error-event");
    const scheduleLive = lanWatchRestartLifecyclePlan(true, "schedule");
    const fireLive = lanWatchRestartLifecyclePlan(true, "timer-fire");
    const errorStale = lanWatchRestartLifecyclePlan(false, "error-event");
    const scheduleStale = lanWatchRestartLifecyclePlan(false, "schedule");
    const fireStale = lanWatchRestartLifecyclePlan(false, "timer-fire");
    const unknown = lanWatchRestartLifecyclePlan(true, "unknown" as LanWatchRestartPhase);
    const off = (p: LanWatchRestartPlan): boolean => p.proceed === false && p.closeWatcher === false && p.scheduleRestart === false && p.attach === false;
    const checks = [
        {name: "当前 watcher 报错允许关闭旧句柄并安排重连", pass: errorLive.proceed === true && errorLive.closeWatcher === true && errorLive.scheduleRestart === true && errorLive.attach === false},
        {name: "当前 watcher 的重连调度阶段允许写入错误与定时器", pass: scheduleLive.proceed === true && scheduleLive.scheduleRestart === true && scheduleLive.closeWatcher === false && scheduleLive.attach === false},
        {name: "当前 watcher 的重连定时器到点允许重新挂载本机监听", pass: fireLive.proceed === true && fireLive.attach === true && fireLive.closeWatcher === false && fireLive.scheduleRestart === false},
        {name: "当前 watcher 三个阶段动作互斥且错误回调不直接挂载", pass: errorLive.attach === false && scheduleLive.attach === false && fireLive.scheduleRestart === false && errorLive.closeWatcher === true},
        {name: "已停止或重建的旧 watcher 报错仍关闭旧句柄但不安排重连", pass: errorStale.proceed === false && errorStale.closeWatcher === true && errorStale.scheduleRestart === false && errorStale.attach === false},
        {name: "已停止或重建的旧 watcher 调度阶段静默不写错误和定时器", pass: off(scheduleStale)},
        {name: "已停止或重建的旧 watcher 重连定时器到点不重新挂载", pass: off(fireStale)},
        {name: "未知阶段一律拒绝且不关闭句柄不调度不挂载", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function startLanSyncLiveSync(plugin: PluginWithConfig): void {
    stopLanSyncLiveSync();
    livePlugin = plugin;
    if (!plugin) return;
    // 定时全量重扫与实时监听分开维护：重扫调度保留已存在的同配置定时器，不会因重启监听被反复重置
    syncLanRescanSchedules(plugin);
    let fs: any = null;
    try {
        fs = getNativeRequire()?.("fs") || null;
    } catch {
        // 移动端没有 Node fs;只拉取/双向任务仍可用 WebSocket 收对端改动
    }
    const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks).map(t => resolveLanSyncTask(plugin.config, t));
    for (const task of tasks) {
        if (!task.liveSync) continue;
        // 参考 Syncthing FolderConfiguration.FSWatcherEnabled：关闭本机文件监听后仍保留对端实时通知与自动/定时重扫
        const needsLocal = task.direction !== "pull" && task.fsWatcherEnabled !== false;
        const needsRemote = task.direction !== "push";
        const root = liveRootOf(task);
        const live: LiveWatch = {watcher: null, timer: null, suppressUntil: 0, root, failures: 0, nextRetryAt: 0};
        live.localBaseTs = Number(task.lastSyncTs) || 0;
        // 先登记再挂监听：watch 初装失败/重试回调里要靠 liveWatches 身份校验避免已停止的旧监听复活
        liveWatches.set(task.id, live);

        // 本机 fs.watch 失败/中断后的自动重连（对齐 Syncthing lib/model/folder.go monitorWatch）：
        // 1 分钟起指数退避，最长 1 小时；监听稳定运行超过当前退避间隔后再失败则重置并立即重试。
        const scheduleWatchRestart = (reason: string): void => {
            if (!lanWatchRestartLifecyclePlan(liveWatches.get(task.id) === live, "schedule").scheduleRestart) return;
            if (!needsLocal || !fs?.watch) return;
            if (live.watchRetryTimer) return;
            const now = Date.now();
            let pause = live.watchRetryPauseMs || 60_000;
            const started = live.watchStartedAt || 0;
            const ran = started > 0 ? now - started : 0;
            live.watchStartedAt = 0;
            let next: number;
            if (started > 0 && ran > pause) {
                pause = 60_000;
                next = 0;
            } else {
                next = Math.max(0, pause - ran);
                if (pause < 60 * 60_000) pause = Math.min(60 * 60_000, pause * 2);
            }
            live.watchRetryPauseMs = pause;
            live.watchRetries = (live.watchRetries || 0) + 1;
            live.watchRetryAt = now + next;
            live.watchError = reason;
            liveErrors.set(task.id, `本机文件监听中断，将自动重连: ${reason}`);
            const waitText = next > 0 ? `${Math.max(1, Math.round(next / 1000))} 秒后重试` : "立即重试";
            recordLanSyncEvent({
                source: "client",
                kind: "ws",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "本机文件监听中断，将自动重连",
                detail: `${reason}；${waitText}`,
            });
            console.warn("[siyuan-file-editor] 局域网实时同步监听失败，将自动重连:", task.name || task.id, reason, waitText);
            live.watchRetryTimer = setTimeout(() => {
                if (!lanWatchRestartLifecyclePlan(liveWatches.get(task.id) === live, "timer-fire").attach) return;
                live.watchRetryTimer = null;
                live.watchRetryAt = 0;
                void attachLocalWatcher();
            }, next);
        };

        const attachLocalWatcher = async (): Promise<void> => {
            if (!needsLocal || !fs?.watch) return;
            if (liveWatches.get(task.id) !== live) return;
            live.localAttachPending = true;
            try {
                const rootIsDir = await isLiveWatchRootDirectoryAsync(fs, root);
                if (liveWatches.get(task.id) !== live) return;
                if (!rootIsDir) throw new Error(`目录不存在: ${root}`);
                const schedule = (filename: string | Buffer | null, eventType = "change"): void => {
                    if (liveWatches.get(task.id) !== live) return;
                    // 同步引擎自己跑的时候落盘会触发 fs.watch;运行期间与结束后的抑制窗口都忽略,
                    // 否则每次同步完都会把自己的写入当成新一轮本机改动再次触发全量扫描。
                    if (runningTasks.has(task.id) || Date.now() < live.suppressUntil || shouldIgnoreLivePath(filename)) return;
                    const eventPath = filename ? String(filename).replace(/\\/g, "/").replace(/^\/+/, "") : "";
                    if (eventPath) {
                        // 自定义 MarkerName 的标记目录只在本机使用，不同步；其中的文件变动不应触发同步
                        let markerName = ".stfolder";
                        try { markerName = resolveFolderMarkerName(task); } catch { /* 非法配置交给 runLanSyncTask 报错 */ }
                        if (eventPath === markerName || eventPath.startsWith(markerName + "/")) return;
                        // 版本归档目录（默认或任务自定义）只在本机保留，写入/清理历史版本不触发同步
                        if (isLanVersionDirPath(eventPath, task)) return;
                        // 任务黑名单/忽略规则排除的路径不触发同步（对齐 Syncthing watcher 的 ignores）；
                        // 根 .stignore 例外：修改忽略规则后必须重新扫描让新规则生效。
                        if (eventPath !== ".stignore" && !relPathAllowed(task, eventPath)) return;
                    }
                    const applyWatchEvent = (): void => {
                        if (liveWatches.get(task.id) !== live) return;
                        if ((live.nextRetryAt || 0) > Date.now()) {
                            // 失败退避中：记下本次事件但不重置退避计时，到点由退避定时器统一重试。
                            live.lastEventAt = Date.now();
                            live.lastEventPath = String(filename || "");
                            live.backoffReason = live.backoffReason || "local";
                            return;
                        }
                        live.lastEventAt = Date.now();
                        live.lastEventPath = String(filename || "");
                        recordLanSyncEvent({
                            source: "client",
                            kind: "local",
                            taskId: task.id,
                            taskName: task.name || task.id,
                            message: "检测到本机文件变化",
                            detail: live.lastEventPath || undefined,
                        });
                        if (live.timer) clearTimeout(live.timer);
                        // 本机变化防抖秒数可配置（参考 Syncthing FSWatcherDelayS）；缺省 3.5 秒
                        const rawDelay = task.watcherDelaySec;
                        const delaySec = rawDelay === undefined || rawDelay === null || String(rawDelay) === ""
                            ? 3.5
                            : Math.max(0, Number(rawDelay) || 0);
                        // 防抖被连续事件不断重置时，FSWatcherTimeoutS 到点强制触发，避免一直不同步
                        if (!live.firstEventAt) live.firstEventAt = Date.now();
                        const maxDelayMs = resolveLanWatcherTimeoutMs(task, delaySec);
                        const remainingMs = Math.max(0, live.firstEventAt + maxDelayMs - Date.now());
                        const waitMs = Math.max(0, Math.min(delaySec * 1000, remainingMs));
                        live.timer = setTimeout(() => {
                            live.timer = null;
                            live.firstEventAt = 0;
                            void runLiveSync(task.id, "local");
                        }, waitMs);
                    };
                    // .stignore/非 change 或无基线时间戳无需 stat；仅可能为云盘占位噪声的 change 事件异步判定元数据。
                    if (!eventPath || eventPath === ".stignore" || eventType !== "change" || !(Number(live.localBaseTs) > 0)) {
                        applyWatchEvent();
                        return;
                    }
                    const handleAsync = async (): Promise<void> => {
                        try {
                            if (liveWatches.get(task.id) !== live) return;
                            if (runningTasks.has(task.id) || Date.now() < live.suppressUntil) return;
                            const metaOnly = await isMetadataOnlyLocalWatchEventAsync(fs, root, filename, eventType, Number(live.localBaseTs) || 0);
                            if (metaOnly) return;
                            if (liveWatches.get(task.id) !== live) return;
                            if (runningTasks.has(task.id) || Date.now() < live.suppressUntil) return;
                            applyWatchEvent();
                        } catch {
                            // 事件处理异常不能影响监听存活
                        }
                    };
                    live.localEventChain = live.localEventChain ? live.localEventChain.then(handleAsync, handleAsync) : handleAsync();
                };
                // Windows/macOS 支持 recursive;Linux 退化为根目录监听(子目录改动仍会触发)
                const platform = (window as any).process?.platform || "";
                const attach = (recursive: boolean): any => fs.watch(root, {recursive}, (eventType: string, filename: string | Buffer | null) => schedule(filename, eventType));
                let watcher: any;
                try {
                    watcher = attach(platform === "win32" || platform === "darwin");
                } catch {
                    watcher = attach(false);
                }
                watcher.on?.("error", (e: Error) => {
                    const reason = String(e?.message || e || "监听中断");
                    const errorPlan = lanWatchRestartLifecyclePlan(liveWatches.get(task.id) === live, "error-event");
                    if (errorPlan.closeWatcher) {
                        try {
                            watcher.close();
                        } catch {
                            // 忽略
                        }
                    }
                    if (live.watcher === watcher) live.watcher = null;
                    if (!errorPlan.scheduleRestart) return;
                    scheduleWatchRestart(reason);
                });
                live.watcher = watcher;
                const recovered = !!live.watchError;
                live.watchStartedAt = Date.now();
                live.watchError = undefined;
                live.watchRetryAt = 0;
                if (recovered) {
                    liveErrors.delete(task.id);
                    // 监听恢复后补扫一轮，弥补中断期间可能漏掉的改动（对齐 Syncthing watch 错误后的扫描）
                    void runLiveSync(task.id, "local");
                }
                console.log("[siyuan-file-editor] 局域网实时同步监听:", task.name || task.id, root);
            } catch (e) {
                scheduleWatchRestart(String((e as Error)?.message || e));
            } finally {
                if (liveWatches.get(task.id) === live) live.localAttachPending = false;
            }
        };
        void attachLocalWatcher();

        if (needsRemote) startRemoteRevisionPoll(task, live);
        // 只要有任一方向的实时能力就保留条目;runLiveSync 会再按任务方向处理
        if (live.watcher || live.localAttachPending || live.remoteTimer || live.watchRetryTimer) {
            recordLanSyncEvent({
                source: "client",
                kind: "ws",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "实时监听已启动",
                detail: `${live.watcher || live.localAttachPending ? "fs.watch" : (live.watchRetryTimer ? "本机监听重连中" : (task.fsWatcherEnabled === false && task.direction !== "pull" ? "本机监听已关闭" : "无本机监听"))}${live.remoteTimer ? " + 对端通知" : ""}`,
            });
        } else {
            // 双向/推送任务既没有本机 fs.watch 也没有对端轮询/重连安排：无需保留空条目
            if (liveWatches.get(task.id) === live) liveWatches.delete(task.id);
        }
    }
}

function scheduleLanConditionRetry(taskId: string, live: LiveWatch, reason: "local" | "remote"): void {
    if (live.conditionRetryTimer) return;
    live.conditionRetryTimer = setTimeout(() => {
        live.conditionRetryTimer = null;
        if (liveWatches.get(taskId) !== live) return;
        void runLiveSync(taskId, reason);
    }, 30_000);
}

async function runLiveSync(taskId: string, reason: "local" | "remote" = "local"): Promise<void> {
    const plugin = livePlugin;
    if (!plugin) return;
    const found = parseLanSyncTasks(plugin.config?.lanSyncTasks).find(t => t.id === taskId);
    const task = found ? resolveLanSyncTask(plugin.config, found) : undefined;
    const live = liveWatches.get(taskId);
    if (!live) return;
    if (!task?.liveSync || task.paused === true) {
        clearRemotePending(live);
        return;
    }
    if (live.running || runningTasks.has(task.id)) return;
    if (Date.now() < live.suppressUntil) {
        // 抑制窗口内到达的对端变更不丢弃：安排到窗口结束后按 PullerDelayS 补跑
        if (live.remotePending) scheduleRemotePull(taskId, live, task);
        return;
    }
    if (getLanSyncState(task.id)?.phase === "paused") {
        clearRemotePending(live);
        return;
    }
    const backoffLeft = Number(live.nextRetryAt || 0) - Date.now();
    if (backoffLeft > 0) {
        // 失败退避窗口内忽略新的触发，保持原错误信息，确保退避定时器已安排。
        live.backoffReason = live.backoffReason || reason;
        scheduleLiveBackoffRetry(taskId, live, reason);
        return;
    }
    // 进入真实运行（含条件/基线检查）后立即占住实时通道，避免检查期间又触发第二轮
    const liveAlive = (): boolean => liveWatches.get(taskId) === live;
    live.running = true;
    try {
        const cond = await evaluateLanRunConditions(task, {forceMode: getLanSyncForceMode(plugin), plugin});
        const condGate = lanLiveRunApplyPlan(liveAlive(), "conditions");
        if (!condGate.proceed) {
            live.running = false;
            return;
        }
        if (!cond.ok) {
            if (condGate.mutateLive) {
                live.lastConditionSkip = cond.reason || "同步运行条件不满足";
                live.lastConditionAllow = undefined;
                live.lastError = `运行条件不满足: ${live.lastConditionSkip}`;
            }
            markLanConditionSkip(task.id, cond.reason || "同步运行条件不满足");
            detailLog(task.id, "info", "condition-skip", `实时同步跳过: ${live.lastConditionSkip}`);
            if (condGate.scheduleRetry) scheduleLanConditionRetry(taskId, live, reason);
            live.running = false;
            return;
        }
        live.lastConditionSkip = undefined;
        live.lastConditionAllow = (cond.reasons || []).join(" · ") || undefined;
        markLanConditionAllowed(task.id, cond.reasons);
    } catch { /* 条件探测失败时放行 */ }
    if (isLanAgentTaskOnline(task) === false) {
        // 设备隧道离线(手机退后台/重连中):记下待同步标记,等设备接入后由版本广播触发
        live.pendingSync = true;
        live.lastError = "等待手机/设备隧道接入";
        live.running = false;
        return;
    }
    live.pendingSync = false;
    live.lastRunAt = Date.now();
    live.lastError = undefined;
    const lock = acquireAutoLock(task.id);
    if (!lock) {
        live.lastError = "自动同步锁被其他窗口占用";
        live.running = false;
        return;
    }
    try {
        const remoteIdentity = lanRemoteIdentity(task);
        const hasBaseline = await hasSyncBaseline(plugin, task.id, baselineRootOf(task), remoteIdentity);
        const rebuildMissing = !hasBaseline && await canRebuildMissingBaseline(plugin, task);
        if (!lanLiveRunApplyPlan(liveAlive(), "baseline").proceed) return;
        if (!hasBaseline && !rebuildMissing) {
            clearRemotePending(live);
            resetLiveBackoff(live);
            live.lastError = "首轮需先生成计划";
            console.log("[siyuan-file-editor] 局域网实时同步跳过:首轮需先生成计划", task.name || task.id);
            recordLanSyncEvent({
                source: "client",
                kind: "run",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "实时同步跳过:首轮需先生成计划",
            });
            return;
        }
        // 本轮即将扫描对端最新状态：先消费等待中的待补标记；运行期间再到的对端通知会重新置位
        clearRemotePending(live);
        recordLanSyncEvent({
            source: "client",
            kind: "run",
            taskId: task.id,
            taskName: task.name || task.id,
            message: reason === "remote" ? "对端改动触发实时同步" : "本机改动触发实时同步",
        });
        const report = await runLanSync(plugin, task, false, undefined, {trigger: "live"});
        const runGate = lanLiveRunApplyPlan(liveAlive(), "run-result");
        if (!runGate.proceed) return;
        if (runGate.mutateLive) live.suppressUntil = Date.now() + 5000;
        if (report.cancelled) {
            if (runGate.recordEvent) {
                recordLanSyncEvent({
                    source: "client",
                    kind: "run",
                    taskId: task.id,
                    taskName: task.name || task.id,
                    message: "实时同步已取消",
                });
            }
            return;
        }
        const completion = summarizeLanSyncReportCompletion(report);
        // 校验未通过/存在失败项/断点未续完：走失败退避重试，不更新上次成功时间。
        if (!completion.complete) throw new Error(completion.message);
        resetLiveBackoff(live);
        const beforeSave = lanLiveRunApplyPlan(liveAlive(), "before-save");
        if (!beforeSave.proceed) return;
        const fresh = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        const hit = fresh.find(t => t.id === task.id);
        if (hit && beforeSave.saveTask) {
            hit.lastSyncTs = Date.now();
            await saveLanSyncTasks(plugin, fresh);
        }
        const afterSave = lanLiveRunApplyPlan(liveAlive(), "after-save");
        if (!afterSave.proceed) return;
        if (afterSave.recordEvent) {
            console.log(`[siyuan-file-editor] 局域网实时同步完成(${reason === "remote" ? "对端改动" : "本机改动"}):`, formatLanSyncReport(report));
            recordLanSyncEvent({
                source: "client",
                kind: "run",
                taskId: task.id,
                taskName: task.name || task.id,
                message: "实时同步完成",
                detail: formatLanSyncReport(report).replace(/\n/g, " ").slice(0, 500),
            });
        }
    } catch (e) {
        const errGate = lanLiveRunApplyPlan(liveAlive(), "catch");
        if (errGate.proceed) {
            const failures = (live.failures || 0) + 1;
            if (errGate.mutateLive) {
                live.lastError = String((e as Error)?.message || e);
                live.failures = failures;
            }
            const delayMs = resolveLanPullBackoffMs(task, failures);
            if (errGate.mutateLive) {
                live.nextRetryAt = Date.now() + delayMs;
                live.backoffReason = reason;
                if (live.backoffTimer) {
                    clearTimeout(live.backoffTimer);
                    live.backoffTimer = null;
                }
            }
            if (errGate.scheduleRetry) scheduleLiveBackoffRetry(taskId, live, reason);
            const transient = /隧道未连接|隧道未|已断开|ECONNREFUSED|无法连接对端局域网服务|connect refused/i.test(live.lastError || "");
            if (transient) {
                console.warn("[siyuan-file-editor] 局域网实时同步暂不可用(等待对端接入):", task.name || task.id, live.lastError);
            } else {
                console.error("[siyuan-file-editor] 局域网实时同步失败:", task.name || task.id, e);
            }
            detailLog(task.id, "warn", "live-backoff", `连续失败 ${failures} 次，${Math.max(1, Math.round(delayMs / 1000))} 秒后重试`);
            if (errGate.recordEvent) {
                recordLanSyncEvent({
                    source: "client",
                    kind: "error",
                    taskId: task.id,
                    taskName: task.name || task.id,
                    message: transient ? "等待对端接入" : "实时同步失败",
                    detail: `${live.lastError}（连续失败 ${live.failures} 次，约 ${Math.max(1, Math.round(delayMs / 1000))} 秒后重试）`,
                });
            }
        }
    } finally {
        live.running = false;
        const finallyGate = lanLiveRunApplyPlan(liveAlive(), "finally");
        if (finallyGate.releaseLock && lock) releaseAutoLock(task.id, lock);
        if (finallyGate.resumePending) resumePendingRemotePull(taskId);
    }
}

// ===== 详细日志的读取通道 =====
// 引擎可能跑在 daemon 里,页面读不到它的内存,所以统一从这里取:
// daemon 在就向 daemon 拉(它自己记账),否则直接读本进程的环形缓冲。
export interface LanLogQuery {
    taskId?: string;
    since?: number;
    limit?: number;
    levels?: string[];
}

export interface LanLogPage {
    entries: any[];
    lastSeq: number;
    total: number;
    dropped: number;
    host: "daemon" | "local";
}

/**
 * 0.6.1137：后台进程日志探测缓存与在途探测共享运行时生命周期计划。
 * 后台进程信息缓存与在途探测 Promise 提升到全局运行时；热更新后新旧 bundle 共用同一份 30 秒缓存与同一在途探测，缓存有效期内且 daemon.json 端口令牌匹配直接复用共享信息，缓存过期或令牌不匹配先清理共享缓存再探测，已有在途探测加入同一 Promise，无在途时登记共享在途探测，探测完成提交共享缓存（含空结果），请求异常清理共享缓存，避免跨 bundle 重复探测后台进程与旧令牌缓存导致日志读取失败。
 */
export type LanLogDaemonCacheSharedPhase = "init-existing" | "init-new" | "cache-hit" | "probe-check" | "inflight-join" | "inflight-begin" | "commit" | "clear";
export interface LanLogDaemonCacheSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    useSharedCache: boolean;
    probeDaemon: boolean;
    joinInFlight: boolean;
    beginProbe: boolean;
    commitCache: boolean;
    clearCache: boolean;
}
export function lanLogDaemonCacheSharedLifecyclePlan(sharedValid: boolean, cacheValid: boolean, phase: LanLogDaemonCacheSharedPhase): LanLogDaemonCacheSharedPlan {
    const off: LanLogDaemonCacheSharedPlan = {proceed: false, reuseShared: false, createShared: false, useSharedCache: false, probeDaemon: false, joinInFlight: false, beginProbe: false, commitCache: false, clearCache: false};
    const known: LanLogDaemonCacheSharedPhase[] = ["init-existing", "init-new", "cache-hit", "probe-check", "inflight-join", "inflight-begin", "commit", "clear"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "cache-hit") return cacheValid === true ? {...off, proceed: true, useSharedCache: true} : off;
    if (phase === "probe-check") return cacheValid === false ? {...off, proceed: true, probeDaemon: true} : off;
    if (phase === "inflight-join") return {...off, proceed: true, joinInFlight: true};
    if (phase === "inflight-begin") return {...off, proceed: true, beginProbe: true};
    if (phase === "commit") return {...off, proceed: true, commitCache: true};
    return {...off, proceed: true, clearCache: true};
}
export function lanLogDaemonCacheSharedLifecycle1137ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanLogDaemonCacheSharedLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const hit = p(true, true, "cache-hit");
    const hitInvalid = p(true, false, "cache-hit");
    const probe = p(true, false, "probe-check");
    const probeValid = p(true, true, "probe-check");
    const join = p(true, false, "inflight-join");
    const begin = p(true, false, "inflight-begin");
    const commit = p(true, false, "commit");
    const clear = p(true, false, "clear");
    const invalidClear = p(false, false, "clear");
    const unknown = p(true, true, "unknown" as LanLogDaemonCacheSharedPhase);
    const off = (x: LanLogDaemonCacheSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.useSharedCache === false && x.probeDaemon === false && x.joinInFlight === false && x.beginProbe === false && x.commitCache === false && x.clearCache === false;
    const checks = [
        {name: "初始化发现已有有效共享后台日志探测缓存运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享后台日志探测缓存运行时创建共享缓存与在途槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "后台日志探测有效缓存命中直接复用共享后台信息，不重复探测", pass: hit.proceed === true && hit.useSharedCache === true && hit.probeDaemon === false && off(hitInvalid)},
        {name: "后台日志探测缓存过期或令牌不匹配时清理共享缓存并进入探测", pass: probe.proceed === true && probe.probeDaemon === true && probe.useSharedCache === false && off(probeValid) && clear.proceed === true && clear.clearCache === true},
        {name: "已有在途后台探测允许加入同一共享 Promise，无在途时登记共享在途探测", pass: join.proceed === true && join.joinInFlight === true && join.beginProbe === false && begin.proceed === true && begin.beginProbe === true && begin.joinInFlight === false},
        {name: "后台探测完成提交共享缓存包含空结果供后续请求复用", pass: commit.proceed === true && commit.commitCache === true && commit.clearCache === false && commit.probeDaemon === false},
        {name: "后台探测失败或请求异常清理共享缓存，下一次请求重新探测", pass: clear.proceed === true && clear.clearCache === true && clear.commitCache === false && off(invalidClear)},
        {name: "未知后台日志探测共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(p(false, false, "cache-hit")) && off(p(false, false, "probe-check"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanLogDaemonSharedRuntimeState {
    cache: {at: number; info: {port: number; token: string} | null} | null;
    inFlight: Promise<{port: number; token: string} | null> | null;
}
const lanLogDaemonSharedFallback: LanLogDaemonSharedRuntimeState = {cache: null, inFlight: null};
export function lanLogDaemonSharedRuntime(): LanLogDaemonSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanLogDaemonSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing && "inFlight" in existing);
        const init = lanLogDaemonCacheSharedLifecyclePlan(valid, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanLogDaemonSharedRuntimeState;
        if (init.createShared) {
            const created: LanLogDaemonSharedRuntimeState = {cache: null, inFlight: null};
            g.__syfeLanLogDaemonSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanLogDaemonSharedFallback;
}
function clearLanLogDaemonCache(): void {
    const rt = lanLogDaemonSharedRuntime();
    const clear = lanLogDaemonCacheSharedLifecyclePlan(true, false, "clear");
    if (clear.proceed && clear.clearCache) rt.cache = null;
}

async function lanLogDaemon(plugin: PluginWithConfig): Promise<{port: number; token: string} | null> {
    // ensureDaemon 会去探端口,不能每次轮询都调一遍;但 daemon 重启后端口会变,
    // 缓存必须用最新 daemon.json 校验,否则旧端口请求会在控制台报 ERR_CONNECTION_REFUSED。
    const rt = lanLogDaemonSharedRuntime();
    let cacheValid = false;
    if (rt.cache && Date.now() - rt.cache.at < 30000) {
        if (!rt.cache.info) cacheValid = true;
        else {
            try {
                const cur = readDaemonInfo();
                if (cur && cur.port === rt.cache.info.port && cur.token === rt.cache.info.token) cacheValid = true;
            } catch { /* 忽略读取失败 */ }
        }
        const hit = lanLogDaemonCacheSharedLifecyclePlan(true, cacheValid, "cache-hit");
        if (hit.proceed && hit.useSharedCache) return rt.cache.info;
        clearLanLogDaemonCache();
    } else if (rt.cache) {
        clearLanLogDaemonCache();
    }
    const probeCheck = lanLogDaemonCacheSharedLifecyclePlan(true, false, "probe-check");
    if (!probeCheck.proceed || !probeCheck.probeDaemon) return null;
    const join = lanLogDaemonCacheSharedLifecyclePlan(true, false, "inflight-join");
    if (join.proceed && join.joinInFlight && rt.inFlight) return await rt.inFlight;
    const begin = lanLogDaemonCacheSharedLifecyclePlan(true, false, "inflight-begin");
    const probe = (async (): Promise<{port: number; token: string} | null> => {
        try {
            return await canRunInDaemon(plugin);
        } catch {
            return null;
        }
    })();
    if (begin.proceed && begin.beginProbe) rt.inFlight = probe;
    try {
        const info = await probe;
        const commit = lanLogDaemonCacheSharedLifecyclePlan(true, false, "commit");
        if (commit.proceed && commit.commitCache) rt.cache = {at: Date.now(), info};
        return info;
    } finally {
        if (rt.inFlight === probe) rt.inFlight = null;
    }
}

export async function fetchLanDetailLog(plugin: PluginWithConfig, q: LanLogQuery = {}): Promise<LanLogPage> {
    const info = await lanLogDaemon(plugin);
    if (info) {
        try {
            const qs = new URLSearchParams();
            if (q.taskId) qs.set("taskId", q.taskId);
            if (q.since) qs.set("since", String(q.since));
            if (q.limit) qs.set("limit", String(q.limit));
            if (q.levels?.length) qs.set("levels", q.levels.join(","));
            const resp = await daemonCall(info, `/lan-sync/log?${qs.toString()}`, {method: "GET"}, 8000);
            if (resp.ok) {
                const data = await resp.json();
                if (data?.ok) return {...data, host: "daemon"};
            } else {
                await discardFetchResponseBody(resp);
            }
        } catch {
            // daemon 挂了就退回本进程,下一次轮询会重新探测
            clearLanLogDaemonCache();
        }
    }
    const local = detailEntries(q as any);
    return {...local, host: "local"};
}

/**
 * 读后台进程里的同步运行态。
 * 引擎跑在 daemon 里,渲染进程自己的 runStates 只是旧缓存(刷新页面后还会留下
 * 「失败 · 上次同步被中断」这种假状态),所以界面必须以这里为准。
 * 返回 null 表示 daemon 没在跑(或没连上)。
 */
export async function fetchLanDaemonRun(
    plugin: PluginWithConfig,
    taskId: string,
): Promise<{running: boolean; progress?: string; done?: boolean; error?: string; report?: any; items?: Array<{label: string; rel: string; size: number; reason?: string}>} | null> {
    const info = await lanLogDaemon(plugin);
    if (!info) return null;
    try {
        const resp = await daemonCall(info, `/lan-sync/state?taskId=${encodeURIComponent(taskId)}`, {method: "GET"}, 8000);
        if (!resp.ok) {
            await discardFetchResponseBody(resp);
            return null;
        }
        const data = await resp.json();
        const job = data?.job;
        if (!job) return null;
        return {
            running: job.done !== true,
            progress: job.progress,
            done: job.done === true,
            error: job.error,
            report: job.report,
            items: Array.isArray(job.items) ? job.items : undefined,
        };
    } catch {
        clearLanLogDaemonCache();
        return null;
    }
}

/**
 * 后台进程里已经没有这个任务的运行记录,但界面还停在「同步中」时,把它纠正成中断。
 * 典型场景:同步途中思源/插件重启,localStorage 里留着 phase=running 的旧状态,
 * 结果面板不给「开始同步」按钮,用户以为还在跑。
 */
export function markStaleLanRunning(taskId: string, lastSyncTs = 0): boolean {
    const st = runStates.get(taskId);
    if (!st || st.phase !== "running") return false;
    if (runningTasks.has(taskId) || activeRuns.has(taskId)) return false;
    // 任务的 lastSyncTs 晚于这次运行的开始时间,说明它其实已经成功跑完,
    // 只是 localStorage 里残留了 running(旧版本没写回完成态)。修成完成,别误报失败。
    if (lastSyncTs > 0 && lastSyncTs >= (st.startedAt || 0)) {
        publishLanState({
            ...st, phase: "done", message: "同步完成", error: undefined, finishedAt: lastSyncTs,
        }, true);
        return true;
    }
    if (Date.now() - (st.startedAt || 0) < 20_000) return false;
    const reason = "上次同步已中断（后台进程已重启）";
    publishLanState({...st, phase: "error", message: reason, error: reason, finishedAt: Date.now()}, true);
    return true;
}

export async function clearLanDetailLog(plugin: PluginWithConfig): Promise<void> {
    const info = await lanLogDaemon(plugin);
    if (info) {
        try {
            const resp = await daemonCall(info, "/lan-sync/log/clear", {method: "POST", body: "{}"}, 8000);
            await discardFetchResponseBody(resp);
        } catch { /* 忽略 */ }
    }
    // 0.6.700：异步清空本进程环形缓冲与落盘文件，等旧批次落盘结束后再截断，避免旧日志回写或阻塞界面
    await clearDetailLogAsync();
}

/** 0.6.696 自检：实时监听元数据异步判定与根目录异步检查（桌面 4 项、移动端 1 项）。 */
export async function lanSyncWatchAsync0696ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any): void => {
        checks.push({name, ok: !!ok, detail});
    };
    rec("live_watch_async_api_ready",
        typeof isMetadataOnlyLocalWatchEventAsync === "function"
        && typeof isLiveWatchRootDirectoryAsync === "function");
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, skippedReason: "移动端无 Node fs，实时监听异步化用例跳过", checks};
    }
    const yieldTask = (): Promise<void> => new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => { try { ch.port1.close(); } catch { /* 忽略 */ } resolve(); };
        ch.port2.postMessage(0);
    });
    const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const runTimed = async (fn: () => Promise<any>): Promise<{value: any; ticks: number}> => {
        let ticks = 0;
        let running = true;
        const pump = (async () => {
            while (running) {
                await yieldTask();
                if (running) ticks++;
            }
        })();
        try {
            return {value: await fn(), ticks};
        } finally {
            running = false;
            await pump;
        }
    };
    try {
        const pathMod = req("path");
        const osMod = req("os");
        const root = pathMod.join(osMod.tmpdir(), "syfe-watch-root-0696");
        const oldPath = pathMod.resolve(root, "old.txt");
        const newPath = pathMod.resolve(root, "new.txt");
        const missingPath = pathMod.resolve(root, "missing.txt");

        // 1) 异步 stat：旧 mtime 判为元数据噪声、新 mtime 为真实改动、rename/空文件名/无基线不 stat、stat 失败按真实改动。
        const asyncStats = new Map<string, any>([
            [oldPath, {mtimeMs: 1000}],
            [newPath, {mtimeMs: 5000}],
        ]);
        let asyncStatCalls = 0;
        const asyncFs: any = {
            promises: {
                stat: async (p: string) => {
                    asyncStatCalls++;
                    await delay(25);
                    const st = asyncStats.get(p);
                    if (!st) throw new Error("ENOENT");
                    return st;
                },
            },
            statSync: () => { throw new Error("sync stat called"); },
        };
        const timed = await runTimed(async () => {
            const oldMeta = await isMetadataOnlyLocalWatchEventAsync(asyncFs, root, "old.txt", "change", 2000);
            const newMeta = await isMetadataOnlyLocalWatchEventAsync(asyncFs, root, "new.txt", "change", 2000);
            const missingMeta = await isMetadataOnlyLocalWatchEventAsync(asyncFs, root, "missing.txt", "change", 2000);
            const callsBeforeRename = asyncStatCalls;
            const renameMeta = await isMetadataOnlyLocalWatchEventAsync(asyncFs, root, "old.txt", "rename", 2000);
            const emptyMeta = await isMetadataOnlyLocalWatchEventAsync(asyncFs, root, null, "change", 2000);
            const zeroBaseMeta = await isMetadataOnlyLocalWatchEventAsync(asyncFs, root, "old.txt", "change", 0);
            return {oldMeta, newMeta, missingMeta, renameMeta, emptyMeta, zeroBaseMeta,
                renameStatSkipped: asyncStatCalls === callsBeforeRename,
                callsAfterRenameExtras: asyncStatCalls};
        });
        const tv = timed.value;
        rec("live_watch_metadata_async_filter",
            tv.oldMeta === true && tv.newMeta === false && tv.missingMeta === false
            && tv.renameMeta === false && tv.emptyMeta === false && tv.zeroBaseMeta === false
            && tv.renameStatSkipped === true && asyncStatCalls === 3 && timed.ticks >= 1,
            {...tv, ticks: timed.ticks, asyncStatCalls});

        // 2) promises 缺失时同步回退，保持原有噪声过滤语义。
        const syncStats = new Map<string, any>([
            [oldPath, {mtimeMs: 1000}],
            [newPath, {mtimeMs: 5000}],
        ]);
        let syncStatCalls = 0;
        const syncFs: any = {
            statSync: (p: string) => {
                syncStatCalls++;
                const st = syncStats.get(p);
                if (!st) throw new Error("ENOENT");
                return st;
            },
        };
        const fbOld = await isMetadataOnlyLocalWatchEventAsync(syncFs, root, "old.txt", "change", 2000);
        const fbNew = await isMetadataOnlyLocalWatchEventAsync(syncFs, root, "new.txt", "change", 2000);
        const fbMissing = await isMetadataOnlyLocalWatchEventAsync(syncFs, root, "missing.txt", "change", 2000);
        const fbRename = await isMetadataOnlyLocalWatchEventAsync(syncFs, root, "old.txt", "rename", 2000);
        rec("live_watch_metadata_sync_fallback",
            fbOld === true && fbNew === false && fbMissing === false && fbRename === false && syncStatCalls === 3,
            {fbOld, fbNew, fbMissing, fbRename, syncStatCalls});

        // 3) 根目录检查异步化：promises.stat 让出事件循环并识别目录/文件/缺失；无 promises 时同步回退。
        let rootAsyncCalls = 0;
        const rootAsyncFs: any = {
            promises: {
                stat: async (p: string) => {
                    rootAsyncCalls++;
                    await delay(25);
                    if (p !== root && p !== newPath) throw new Error("ENOENT");
                    return {isDirectory: () => p === root};
                },
            },
            statSync: () => { throw new Error("sync stat called"); },
        };
        const rootTimed = await runTimed(async () => ({
            dir: await isLiveWatchRootDirectoryAsync(rootAsyncFs, root),
            file: await isLiveWatchRootDirectoryAsync(rootAsyncFs, newPath),
        }));
        let rootMissingRejected = false;
        try {
            await isLiveWatchRootDirectoryAsync(rootAsyncFs, missingPath);
        } catch {
            rootMissingRejected = true;
        }
        const rootSyncCalls: string[] = [];
        const rootSyncFs: any = {
            statSync: (p: string) => {
                rootSyncCalls.push(p);
                return {isDirectory: () => p === root};
            },
        };
        const rootSyncDir = await isLiveWatchRootDirectoryAsync(rootSyncFs, root);
        const rootSyncFile = await isLiveWatchRootDirectoryAsync(rootSyncFs, newPath);
        rec("live_watch_root_directory_async_and_fallback",
            rootTimed.value.dir === true && rootTimed.value.file === false && rootTimed.ticks >= 1
            && rootMissingRejected === true && rootAsyncCalls === 3
            && rootSyncDir === true && rootSyncFile === false && rootSyncCalls.length === 2,
            {...rootTimed.value, ticks: rootTimed.ticks, rootMissingRejected, rootAsyncCalls, rootSyncDir, rootSyncFile, rootSyncCalls});
        return {ok: checks.every(c => c.ok), skipped: false, skippedReason: "", checks};
    } catch (e: any) {
        checks.push({name: "live_watch_async_0696_unexpected_error", ok: false, detail: String(e?.stack || e?.message || e)});
        return {ok: false, skipped: false, skippedReason: "", checks};
    }
}
