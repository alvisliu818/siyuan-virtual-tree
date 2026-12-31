// 侧边栏「局域网同步」面板。
//
// 任务编辑仍在「局域网同步」对话框;这里做日常查看与轻操作:
// 状态/进度、上次成功时间、立即同步、暂停/取消/继续、计划同步、全部同步。
// 运行状态来自 api/lan-sync-runtime.ts:同窗口自定义事件刷新,其他窗口靠 storage 事件同步。
import {Menu, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {LAN_SYNC_DOCK_TYPE} from "../constants";
import {
    LanSyncTask,
    LanSyncReport,
    SyncPlanChoice,
    SyncPlanKind,
    parseLanSyncTasks,
    lanPeerAddresses,
    listLanFailedItems,
    countLanSyncReportFailures,
    saveLanSyncTasks,
    setAllLanSyncTasksPaused,
} from "../api/lan-sync";
import {
    LAN_SYNC_STATE_EVENT,
    LAN_SYNC_STATE_KEY,
    LanSyncRunState,
    cancelLanSyncTask,
    fetchLanDaemonRun,
    markStaleLanRunning,
    getLanAutoLastTry,
    getLanAutoMinutes,
    getLanSyncState,
    getLanSyncStates,
    getLanSyncLiveStatus,
    describeLanWatcherIssue,
    getLanRunConditionSkip,
    getLanRunConditionAllow,
    formatLanRunDecision,
    getLanSyncForceMode,
    isLanTaskRunning,
    pauseLanSyncTask,
    previewLanSync,
    reloadLanSyncStates,
    runLanSync,
    startLanSyncLiveSync,
} from "../api/lan-sync-runtime";
import {getLanAgentIncomingActivity, getLanAgentRemoteFinal, requestLanSyncAgentProgressRefresh} from "../api/lan-sync-agent";
import {getLanTransferStatsSnapshot, formatLanTransferStatsDetail, formatLanTransferSummary, getLanRuntimeStatusSnapshot, formatLanRuntimeStatusDetail, getLanConnectionServiceStatus, formatLanServerStatusDetail, getLanDialStatuses, formatLanDialStatusSummary, formatLanDialStatusDetail, getLanSystemErrors, formatLanSystemErrorDetail} from "../api/lan-sync-stats";
import {getLanFolderStatsForTask, formatLanFolderStatsBrief} from "../api/lan-sync-peer-stats";
import {getLanTotalSyncCompletion, formatLanCompletionSummaryDetail, LAN_COMPLETION_EVENT} from "../api/lan-sync-completion";
import {getLanDiscoveryChannelStatus, listLanPeers} from "../api/lan-sync-discovery";
import {LAN_SYNC_HEALTH_EVENT, LAN_SYNC_HEALTH_KEY, getLanFolderHealth, getLanFolderHealthStates, lanFolderHealthLabel, refreshLanFolderHealth, type LanSyncHealthState} from "../api/lan-sync-health";
import {openLanSyncDialog} from "../components/lan-sync-dialog";
import {deviceLocalRoot, rootScopeTitle} from "../utils/sync-root";
import {openLanSendDialog} from "../components/lan-sync-send-dialog";
import {openLanTempDialog} from "../components/lan-sync-temp-dialog";
import {openLanSyncRootsDialog} from "../components/lan-sync-roots-dialog";
import {openLanSyncHistoryDialog} from "../components/lan-sync-history-dialog";
import {listLanSyncRuns, lanPhaseLabel, type LanSyncRunRecord} from "../api/lan-diagnostics";
import {openLanSyncEventsDialog} from "../components/lan-sync-events-dialog";
import {openLanSyncRecentChangesDialog} from "../components/lan-sync-recent-changes-dialog";
import {openLanSyncDiagnosticsDialog} from "../components/lan-sync-diagnostics-dialog";
import {openLanUnsyncedDialog} from "../components/lan-sync-unsynced-dialog";
import {openLanIgnoredDeletesDialog} from "../components/lan-sync-ignored-deletes-dialog";
import {openLanFailedItemsDialog} from "../components/lan-sync-failed-dialog";
import {openLanFolderIgnoresDialog} from "../components/lan-sync-ignores-dialog";
import {openLanFolderStatusDialog} from "../components/lan-sync-folder-status-dialog";
import {formatLanFolderStatusBrief, getLanFolderStatusSnapshot} from "../api/lan-sync-folder-status";
import {openLanNeedDialog} from "../components/lan-sync-need-dialog";
import {openLanFileIndexDialog} from "../components/lan-sync-file-index-dialog";
import {formatLanSyncNeedBrief, getLanSyncNeedSummaries, type LanSyncNeedSummary} from "../api/lan-sync-need";
import {openOdRecoveryDialog} from "../components/od-recovery-dialog";
import {openLanLinksDialog} from "../components/lan-links-dialog";
import {openLanDetailLogTab} from "../tabs/lan-detail-log-tab";
import {formatLanFileSize, parseLanLinks, filterPausedLanDialStatuses, saveLanLinks, localLanIPv4} from "../utils/lan-links";
import {normalizeSkipDetails, lanSkipCompactSummary, lanSkipCategory, lanSkipCategoryLabel} from "../utils/lan-skip-reason";
import {openWithExternalApp} from "../utils/external-app";
import {isMobileFrontend} from "../utils/platform";
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";
import {closeCompactSelectMenus, isCompactSelectMenuOpen, renderCompactSelect} from "../components/compact-select";

export interface IPluginForLanSync extends Plugin {
    app: any;
    name: string;
    config: any;
}

interface LanPlanState {
    report: LanSyncReport;
    choices: Record<string, SyncPlanChoice>;
    /** 计划中勾选要执行的路径;未勾选的路径执行时转为 skip */
    selected: Set<string>;
    message?: string;
}

interface LanSyncDockInstance {
    element: HTMLElement;
    _selected?: string;
    _busy?: boolean;
    _reports?: Record<string, string>;
    /** 后台进程(daemon)里的真实运行态:进度、结束、错误、本轮报告 */
    _daemon?: Record<string, {progress?: string; done?: boolean; error?: string; report?: any; items?: Array<{label: string; rel: string; size: number; reason?: string}>; at: number}>;
    /** 每个任务最近一轮同步历史(重启后用来回显条目,不依赖内存里的报告) */
    _lastRuns?: Record<string, LanSyncRunRecord>;
    /** 每个任务持久化的失败项数量（参考 Syncthing Failed Items） */
    _failedCounts?: Record<string, number>;
    /** 每个任务最新待处理项/对端还需/仅拉取本机变更清单摘要（参考 Syncthing /rest/db/need 等） */
    _needSummaries?: Record<string, LanSyncNeedSummary>;
    /** 文件夹健康状态缓存（参考 Syncthing CheckPath：独立于运行态，任务暂停/已一致时也显示目录/标记错误） */
    _health?: Record<string, LanSyncHealthState>;
    _plans?: Record<string, LanPlanState>;
    _clickHandler?: (e: MouseEvent) => void;
    _changeHandler?: (e: Event) => void;
    _stateHandler?: () => void;
    _healthHandler?: () => void;
    _completionHandler?: () => void;
    _storageHandler?: (e: StorageEvent) => void;
    _timer?: number;
    _renderTimer?: number;
    _toolbar?: PanelToolbarHandle;
    /** 0.6.1015：面板销毁后禁止在途轮询/加载继续写回状态或安排重绘。 */
    _destroyed?: boolean;
}

/** 0.6.1037：同步侧栏宿主脱离生命周期计划。面板销毁或宿主脱离文档后，渲染、轮询、失败项/待处理/历史回显与操作回写均静默并中断循环；未知阶段一律拒绝。 */
export type LanSyncDockHostPhase = "render" | "poll-start" | "poll-after-fetch" | "failed-after-fetch" | "need-after-fetch" | "history-after-fetch" | "after-await" | "loop" | "toast";
export function lanSyncDockHostPresencePlan(destroyed: boolean, attached: boolean, phase: LanSyncDockHostPhase): {proceed: boolean; applyUi: boolean; mutateState: boolean; scheduleRender: boolean; toast: boolean; breakLoop: boolean} {
    const dead = {proceed: false, applyUi: false, mutateState: false, scheduleRender: false, toast: false, breakLoop: true};
    const unknown = {proceed: false, applyUi: false, mutateState: false, scheduleRender: false, toast: false, breakLoop: false};
    const known: LanSyncDockHostPhase[] = ["render", "poll-start", "poll-after-fetch", "failed-after-fetch", "need-after-fetch", "history-after-fetch", "after-await", "loop", "toast"];
    if (!known.includes(phase)) return unknown;
    if (destroyed === true || attached !== true) return dead;
    if (phase === "render") return {proceed: true, applyUi: true, mutateState: false, scheduleRender: true, toast: false, breakLoop: false};
    if (phase === "poll-start") return {proceed: true, applyUi: false, mutateState: false, scheduleRender: false, toast: false, breakLoop: false};
    if (phase === "poll-after-fetch" || phase === "failed-after-fetch" || phase === "need-after-fetch" || phase === "history-after-fetch") {
        return {proceed: true, applyUi: true, mutateState: true, scheduleRender: true, toast: false, breakLoop: false};
    }
    if (phase === "after-await") return {proceed: true, applyUi: true, mutateState: false, scheduleRender: false, toast: true, breakLoop: false};
    if (phase === "loop") return {proceed: true, applyUi: false, mutateState: false, scheduleRender: false, toast: false, breakLoop: false};
    if (phase === "toast") return {proceed: true, applyUi: false, mutateState: false, scheduleRender: false, toast: true, breakLoop: false};
    return unknown;
}

/** 测试用：0.6.1037 同步侧栏宿主脱离/销毁后异步刷新与操作回写静默（8 项）。 */
export function lanSyncDockHostPresence1037ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const renderLive = lanSyncDockHostPresencePlan(false, true, "render");
    const renderDestroyed = lanSyncDockHostPresencePlan(true, true, "render");
    const renderDetached = lanSyncDockHostPresencePlan(false, false, "render");
    const pollLive = lanSyncDockHostPresencePlan(false, true, "poll-start");
    const fetchLive = lanSyncDockHostPresencePlan(false, true, "poll-after-fetch");
    const pollDestroyed = lanSyncDockHostPresencePlan(true, true, "poll-start");
    const fetchDetached = lanSyncDockHostPresencePlan(false, false, "poll-after-fetch");
    const failedDetached = lanSyncDockHostPresencePlan(false, false, "failed-after-fetch");
    const needDetached = lanSyncDockHostPresencePlan(false, false, "need-after-fetch");
    const historyDetached = lanSyncDockHostPresencePlan(false, false, "history-after-fetch");
    const actionDestroyed = lanSyncDockHostPresencePlan(true, true, "after-await");
    const actionDetached = lanSyncDockHostPresencePlan(false, false, "after-await");
    const toastDetached = lanSyncDockHostPresencePlan(false, false, "toast");
    const loopDetached = lanSyncDockHostPresencePlan(false, false, "loop");
    const unknownLive = lanSyncDockHostPresencePlan(false, true, "unknown" as LanSyncDockHostPhase);
    const unknownDead = lanSyncDockHostPresencePlan(true, false, "unknown" as LanSyncDockHostPhase);
    const quiet = (p: any): boolean => p.proceed === false && p.applyUi === false && p.mutateState === false && p.scheduleRender === false && p.toast === false;
    const checks = [
        {name: "同步侧栏存活且挂载时允许渲染并安排重绘", pass: renderLive.proceed === true && renderLive.applyUi === true && renderLive.scheduleRender === true && renderLive.toast === false},
        {name: "同步侧栏销毁后渲染静默并中断", pass: quiet(renderDestroyed) && renderDestroyed.breakLoop === true},
        {name: "同步侧栏宿主脱离文档后渲染静默并中断", pass: quiet(renderDetached) && renderDetached.breakLoop === true},
        {name: "存活且挂载允许启动轮询并写回拉取状态", pass: pollLive.proceed === true && fetchLive.proceed === true && fetchLive.applyUi === true && fetchLive.mutateState === true && fetchLive.scheduleRender === true && fetchLive.breakLoop === false},
        {name: "销毁后不启动轮询且脱离后拉取返回不写回并中断", pass: pollDestroyed.proceed === false && fetchDetached.proceed === false && quiet(fetchDetached) && fetchDetached.breakLoop === true},
        {name: "宿主脱离后失败项与待处理请求返回不写回不重绘", pass: quiet(failedDetached) && failedDetached.breakLoop === true && quiet(needDetached) && needDetached.breakLoop === true},
        {name: "宿主脱离或销毁后历史回显与操作返回不写回不提示", pass: quiet(historyDetached) && historyDetached.breakLoop === true && quiet(actionDestroyed) && quiet(actionDetached) && quiet(toastDetached) && toastDetached.breakLoop === true && quiet(loopDetached)},
        {name: "同步侧栏宿主生命周期未知阶段一律拒绝且不中断循环", pass: quiet(unknownLive) && unknownLive.breakLoop === false && quiet(unknownDead) && unknownDead.breakLoop === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1015：同步侧栏异步刷新生命周期计划。面板销毁后所有阶段均不写回、不重绘、不提示，并中断轮询循环。 */
export function lanSyncDockAsyncLifecyclePlan(destroyed: boolean, phase: string): {proceed: boolean; applyUi: boolean; mutateState: boolean; scheduleRender: boolean; breakLoop: boolean} {
    if (destroyed === true) return {proceed: false, applyUi: false, mutateState: false, scheduleRender: false, breakLoop: true};
    if (phase === "render") return {proceed: true, applyUi: true, mutateState: false, scheduleRender: true, breakLoop: false};
    if (phase === "poll-start") return {proceed: true, applyUi: false, mutateState: false, scheduleRender: false, breakLoop: false};
    if (phase === "poll-after-fetch" || phase === "failed-after-fetch" || phase === "need-after-fetch" || phase === "history-after-fetch") {
        return {proceed: true, applyUi: true, mutateState: true, scheduleRender: true, breakLoop: false};
    }
    return {proceed: false, applyUi: false, mutateState: false, scheduleRender: false, breakLoop: false};
}

/** 测试用：0.6.1015 同步侧栏异步刷新销毁后门控（8 项）。 */
export function lanSyncDockAsyncLifecycle1015ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveRender = lanSyncDockAsyncLifecyclePlan(false, "render");
    const deadRender = lanSyncDockAsyncLifecyclePlan(true, "render");
    const alivePollStart = lanSyncDockAsyncLifecyclePlan(false, "poll-start");
    const deadPollStart = lanSyncDockAsyncLifecyclePlan(true, "poll-start");
    const alivePollFetch = lanSyncDockAsyncLifecyclePlan(false, "poll-after-fetch");
    const deadPollFetch = lanSyncDockAsyncLifecyclePlan(true, "poll-after-fetch");
    const deadFailed = lanSyncDockAsyncLifecyclePlan(true, "failed-after-fetch");
    const deadNeed = lanSyncDockAsyncLifecyclePlan(true, "need-after-fetch");
    const deadHistory = lanSyncDockAsyncLifecyclePlan(true, "history-after-fetch");
    const unknown = lanSyncDockAsyncLifecyclePlan(false, "unknown");
    const checks = [
        {name: "同步栏存活渲染允许写回并安排重绘", pass: aliveRender.proceed === true && aliveRender.applyUi === true && aliveRender.scheduleRender === true},
        {name: "同步栏销毁后渲染与重绘全部跳过", pass: deadRender.proceed === false && deadRender.applyUi === false && deadRender.scheduleRender === false},
        {name: "同步栏存活允许启动轮询并写回拉取状态", pass: alivePollStart.proceed === true && alivePollFetch.proceed === true && alivePollFetch.mutateState === true && alivePollFetch.scheduleRender === true && alivePollFetch.breakLoop === false},
        {name: "同步栏销毁后不再启动轮询", pass: deadPollStart.proceed === false && deadPollStart.applyUi === false && deadPollStart.scheduleRender === false},
        {name: "同步栏销毁后拉取返回不修改状态不重绘并中断", pass: deadPollFetch.proceed === false && deadPollFetch.mutateState === false && deadPollFetch.scheduleRender === false && deadPollFetch.breakLoop === true},
        {name: "同步栏销毁后失败项与待处理请求返回不写回", pass: deadFailed.proceed === false && deadFailed.applyUi === false && deadFailed.mutateState === false && deadFailed.scheduleRender === false && deadNeed.proceed === false && deadNeed.applyUi === false && deadNeed.mutateState === false && deadNeed.scheduleRender === false},
        {name: "同步栏销毁后历史回显请求返回不写回", pass: deadHistory.proceed === false && deadHistory.applyUi === false && deadHistory.mutateState === false && deadHistory.scheduleRender === false},
        {name: "同步栏未知阶段一律拒绝且不中断循环", pass: unknown.proceed === false && unknown.applyUi === false && unknown.mutateState === false && unknown.scheduleRender === false && unknown.breakLoop === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1017：同步侧栏操作生命周期计划。面板销毁后不再开始新操作，等待返回后不写回界面、不提示、不继续批量循环。 */
export function lanSyncDockActionLifecyclePlan(destroyed: boolean, phase: string): {proceed: boolean; applyUi: boolean; toast: boolean; breakLoop: boolean} {
    if (destroyed === true) return {proceed: false, applyUi: false, toast: false, breakLoop: true};
    if (phase === "after-await") return {proceed: true, applyUi: true, toast: true, breakLoop: false};
    if (phase === "loop") return {proceed: true, applyUi: false, toast: false, breakLoop: false};
    if (phase === "toast") return {proceed: true, applyUi: false, toast: true, breakLoop: false};
    return {proceed: false, applyUi: false, toast: false, breakLoop: false};
}

/** 测试用：0.6.1017 同步侧栏异步操作销毁后门控（8 项）。 */
export function lanSyncDockActionLifecycle1017ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveAfter = lanSyncDockActionLifecyclePlan(false, "after-await");
    const deadAfter = lanSyncDockActionLifecyclePlan(true, "after-await");
    const aliveLoop = lanSyncDockActionLifecyclePlan(false, "loop");
    const deadLoop = lanSyncDockActionLifecyclePlan(true, "loop");
    const aliveToast = lanSyncDockActionLifecyclePlan(false, "toast");
    const deadToast = lanSyncDockActionLifecyclePlan(true, "toast");
    const deadStart = lanSyncDockActionLifecyclePlan(true, "after-await");
    const unknown = lanSyncDockActionLifecyclePlan(false, "unknown");
    const checks = [
        {name: "同步栏存活异步操作完成后允许写回界面与提示", pass: aliveAfter.proceed === true && aliveAfter.applyUi === true && aliveAfter.toast === true && aliveAfter.breakLoop === false},
        {name: "同步栏销毁后异步操作完成后不写回不提示并中断", pass: deadAfter.proceed === false && deadAfter.applyUi === false && deadAfter.toast === false && deadAfter.breakLoop === true},
        {name: "同步栏存活批量循环允许继续下一项", pass: aliveLoop.proceed === true && aliveLoop.breakLoop === false},
        {name: "同步栏销毁后批量循环立即中断", pass: deadLoop.proceed === false && deadLoop.applyUi === false && deadLoop.toast === false && deadLoop.breakLoop === true},
        {name: "同步栏存活提示阶段允许显示结果", pass: aliveToast.proceed === true && aliveToast.toast === true && aliveToast.applyUi === false},
        {name: "同步栏销毁后提示阶段静默", pass: deadToast.proceed === false && deadToast.toast === false && deadToast.breakLoop === true},
        {name: "同步栏销毁后新操作不再开始", pass: deadStart.proceed === false && deadStart.applyUi === false},
        {name: "同步栏未知操作阶段一律拒绝且不中断循环", pass: unknown.proceed === false && unknown.applyUi === false && unknown.toast === false && unknown.breakLoop === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1031：同步侧栏顶部「连接方式」切换生命周期计划。
 * 面板销毁后排队中的保存不再开始；已保存成功的最新连接方式仍需应用到运行态，但不再提示或重绘；
 * 已保存成功的最新连接方式即使面板随后销毁也继续应用，避免配置与运行态不一致；过期选择一律静默。 */
export type LanSyncDockLinkSelectStage = "start" | "save-ok" | "save-error";
export function lanSyncDockLinkSelectLifecyclePlan(destroyed: boolean, stage: LanSyncDockLinkSelectStage, current = true): {proceed: boolean; applyLink: boolean; applyUi: boolean; toast: boolean; toastError: boolean} {
    const live = destroyed !== true;
    const latest = current === true;
    if (stage === "start") return {proceed: live && latest, applyLink: false, applyUi: false, toast: false, toastError: false};
    if (stage === "save-ok") return {proceed: latest, applyLink: latest, applyUi: latest && live, toast: latest && live, toastError: false};
    if (stage === "save-error") return {proceed: latest, applyLink: false, applyUi: false, toast: false, toastError: latest && live};
    return {proceed: false, applyLink: false, applyUi: false, toast: false, toastError: false};
}

/** 测试用：0.6.1031 同步侧栏连接方式切换保存与销毁/过期门控（8 项）。 */
export function lanSyncDockLinkSelectLifecycle1031ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveStart = lanSyncDockLinkSelectLifecyclePlan(false, "start", true);
    const deadStart = lanSyncDockLinkSelectLifecyclePlan(true, "start", true);
    const staleStart = lanSyncDockLinkSelectLifecyclePlan(false, "start", false);
    const aliveOk = lanSyncDockLinkSelectLifecyclePlan(false, "save-ok", true);
    const deadOk = lanSyncDockLinkSelectLifecyclePlan(true, "save-ok", true);
    const staleOk = lanSyncDockLinkSelectLifecyclePlan(false, "save-ok", false);
    const aliveErr = lanSyncDockLinkSelectLifecyclePlan(false, "save-error", true);
    const deadErr = lanSyncDockLinkSelectLifecyclePlan(true, "save-error", true);
    const staleErr = lanSyncDockLinkSelectLifecyclePlan(false, "save-error", false);
    const unknown = lanSyncDockLinkSelectLifecyclePlan(false, "unknown" as any, true);
    const checks = [
        {name: "同步栏存活且选择最新时允许保存连接方式", pass: aliveStart.proceed === true && aliveStart.applyLink === false && aliveStart.applyUi === false && aliveStart.toast === false && aliveStart.toastError === false},
        {name: "同步栏销毁后新连接方式不再开始保存", pass: deadStart.proceed === false && deadStart.applyLink === false && deadStart.applyUi === false && deadStart.toast === false && deadStart.toastError === false},
        {name: "连接方式选择已被新选择替代时旧任务不再保存", pass: staleStart.proceed === false && staleStart.applyLink === false && staleStart.applyUi === false && staleStart.toast === false},
        {name: "同步栏存活保存成功应用新链路并提示与重绘", pass: aliveOk.proceed === true && aliveOk.applyLink === true && aliveOk.applyUi === true && aliveOk.toast === true && aliveOk.toastError === false},
        {name: "同步栏销毁保存成功仍应用新链路但不提示不重绘", pass: deadOk.proceed === true && deadOk.applyLink === true && deadOk.applyUi === false && deadOk.toast === false && deadOk.toastError === false},
        {name: "连接方式已被替代保存成功不应用不提示不重绘", pass: staleOk.proceed === false && staleOk.applyLink === false && staleOk.applyUi === false && staleOk.toast === false && staleOk.toastError === false},
        {name: "保存失败仅存活且最新时提示错误不应用链路", pass: aliveErr.proceed === true && aliveErr.applyLink === false && aliveErr.applyUi === false && aliveErr.toast === false && aliveErr.toastError === true && deadErr.toastError === false && staleErr.toastError === false && staleErr.proceed === false},
        {name: "未知阶段一律拒绝且不应用不写界面不提示", pass: unknown.proceed === false && unknown.applyLink === false && unknown.applyUi === false && unknown.toast === false && unknown.toastError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function directionLabel(d: LanSyncTask["direction"]): string {
    return d === "push" ? "仅推送" : d === "pull" ? "仅拉取" : "双向";
}

function exactTime(ts?: number): string {
    if (!ts) return "从未同步";
    const d = new Date(ts);
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function relativeTime(ts?: number, exact = false): string {
    if (!ts) return "从未同步";
    if (exact) return exactTime(ts);
    const diff = Date.now() - ts;
    if (diff < 0) return "刚刚";
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return new Date(ts).toLocaleString();
}

/**
 * 对端展示文案。
 * 设备隧道（手机/平板）的对端地址存的是「本机局域网服务地址」——是手机主动连进来的
 * 那台服务，所以写 127.0.0.1 并不代表写错了，但对用户来说完全看不懂。
 * 这里统一换成「谁 · 怎么连」，原始值放 title 里备查。
 */
/** 本机局域网服务的监听端口(取当前生效的连接方式,拿不到再退回任务里的地址) */
function lanServerPort(t: LanSyncTask, plugin?: any): string {
    try {
        const store = parseLanLinks(plugin?.config?.lanLinks);
        const active = store.links.find(l => l.id === store.activeId && l.role === "server" && l.port)
            || store.links.find(l => l.role === "server" && l.port);
        if (active?.port) return String(active.port);
    } catch { /* 忽略 */ }
    try { return new URL(t.remoteUrl || "").port || ""; } catch { return ""; }
}

/** 本机局域网服务的可访问地址(手机实际连的那个 IP:端口) */
function lanServerUrl(t: LanSyncTask, plugin?: any): string {
    const port = lanServerPort(t, plugin);
    if (port) {
        try {
            const ip = localLanIPv4()[0];
            if (ip) return `http://${ip}:${port}`;
        } catch { /* 拿不到网卡地址就退回配置值 */ }
        return `http://(本机):${port}`;
    }
    return t.remoteUrl || "";
}

/**
 * 对端展示文案。
 * 手机/平板这类「设备隧道」的对端地址存的是本机局域网服务的地址 —— 手机是主动
 * 连进这台电脑的局域网服务(热点/WiFi 都算局域网),不是点对点直连,别写成「直连」。
 */
/** 对端(手机/平板)当前连接用的 IP,未知返回空串 */
function peerIp(t: LanSyncTask): string {
    try {
        return lanPeerAddresses()[String(t.remoteRootId || "")] || "";
    } catch {
        return "";
    }
}

/**
 * 「对端地址」详情行文案。
 * 只有 remoteRootId 以 agent: 开头才是「对端设备主动连入本机服务」的任务，本机记录了
 * 它的源 IP；手机端直连电脑共享根（如 home-baidusyncdisk）时 remoteRootId 不是
 * agent:，lanPeerAddresses() 里永远没有记录，不能误报「对方未连接」，应展示任务
 * 实际连接的对端地址。
 */
function peerAddressInfo(t: LanSyncTask): {text: string; title: string} {
    const rootId = String(t.remoteRootId || "");
    if (rootId.startsWith("agent:")) {
        const ip = peerIp(t);
        return ip
            ? {text: `${ip}（对方 IP）`, title: "手机/平板在局域网里的 IP（它主动连入本机服务的源地址）"}
            : {text: "对方未连接", title: "手机/平板尚未连入本机局域网服务"};
    }
    const raw = String(t.remoteUrl || "").trim();
    if (!raw) return {text: "未配置", title: "任务未配置对端地址"};
    try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
        return {text: `${u.host}（直连）`, title: `直连的对端服务地址：${raw}`};
    } catch {
        return {text: raw, title: `直连的对端服务地址：${raw}`};
    }
}

function peerLabel(t: LanSyncTask, plugin?: any): string {
    const rootId = String(t.remoteRootId || "");
    if (rootId.startsWith("agent:")) {
        const deviceId = rootId.split(":")[1] || "";
        // 设备名优先取「连接方式」里登记的 deviceName(手机自己在插件里起的名字),
        // 拿不到才退回设备 id —— 让用户看到「我的手机」而不是 d-phone-1e26ce3f。
        let deviceName = "";
        try {
            const store = parseLanLinks(plugin?.config?.lanLinks);
            deviceName = store.links.find(l => l.deviceId && l.deviceId === deviceId)?.deviceName || "";
        } catch { /* 配置异常就按 id 显示 */ }
        return `${deviceName || deviceId || "设备"}`;
    }
    try {
        const u = new URL(t.remoteUrl || "");
        return `${u.host}`;
    } catch {
        return t.remoteUrl || "(未配置)";
    }
}

function peerLabelTitle(t: LanSyncTask, plugin?: any): string {
    const rootId = String(t.remoteRootId || "");
    if (rootId.startsWith("agent:")) {
        const port = lanServerPort(t, plugin);
        return `手机/平板经局域网(热点或同一 WiFi)连入本机局域网服务${port ? `，本机监听 0.0.0.0:${port}` : ""}\n本机地址：${lanServerUrl(t, plugin) || "(未配置)"}\n任务里保存的地址：${t.remoteUrl || "(未配置)"}\n共享根：${rootId}`;
    }
    return `连接地址：${t.remoteUrl || "(未配置)"}\n共享根：${rootId || "(未配置)"}`;
}

function stateSummary(st?: LanSyncRunState, hasSynced = false): string {
    if (!st) return hasSynced ? "上次同步完成" : "尚未同步";
    if (st.phase === "running") return `同步中 · ${st.message || "准备中…"}`;
    if (st.phase === "paused") return "已暂停 · 可继续同步";
    if (st.phase === "cancelled") return "已取消 · 已完成部分保留";
    if (st.phase === "error") return `失败 · ${st.error || st.message || "未知错误"}`;
    const s = st.summary;
    const verifyFailed = Math.max(0, Number(s?.verifyFailed) || 0);
    const failed = Math.max(verifyFailed, Number(s?.failedItems) || 0);
    const incomplete = s?.incomplete === true;
    const partial = s?.partial === true;
    const head = st.preview
        ? "预览完成"
        : partial
            ? "本轮完成，自动续跑"
            : incomplete
                ? "同步未完成"
                : failed
                    ? (verifyFailed ? "校验异常" : "同步异常")
                    : "同步完成";
    const counts = s
        ? `推送 ${s.pushed} · 拉取 ${s.pulled}${s.deletedRemote ? ` · 对端删除 ${s.deletedRemote}` : ""}${s.deletedLocal ? ` · 本机删除 ${s.deletedLocal}` : ""}${s.conflicts ? ` · 冲突 ${s.conflicts}` : ""}${s.skipped ? ` · 跳过 ${s.skipped}` : ""}${failed ? ` · 失败项 ${failed}` : ""}${incomplete ? " · 断点待续传" : ""}`
        : "";
    return `${head}${counts ? ` · ${counts}` : ""}`;
}

/** 历史记录摘要:失败/取消的轮次没有文件计数时不能补「两侧已一致」,否则会同时出现失败和一致 */
function historyStateSummary(run: LanSyncRunRecord, counts: string): string {
    const label = lanPhaseLabel(run);
    const details: any = run.details;
    const verifyFailed = Array.isArray(details?.verify?.failed) ? details.verify.failed.length : 0;
    const failed = countLanSyncReportFailures(details);
    const incomplete = details?.incomplete === true;
    const partial = details?.partial === true;
    const shownLabel = run.phase === "done"
        ? (partial ? "本轮完成，自动续跑" : incomplete ? "同步未完成" : failed ? (verifyFailed ? "校验异常" : "同步异常") : label)
        : label;
    if (counts) return `${shownLabel} · ${counts}`;
    if (run.phase === "error") return `失败 · ${run.error || run.message || "原因见同步记录"}`;
    if (run.phase === "cancelled") return "已取消";
    if (run.phase === "paused") return "已暂停";
    if (partial) return "本轮完成，自动续跑";
    if (incomplete) return "同步未完成 · 断点待续传";
    if (failed) return `${shownLabel} · 失败项 ${failed}`;
    return `${label} · 两侧已一致`;
}

function liveStateText(info?: ReturnType<typeof getLanSyncLiveStatus>["watched"][number]): string {
    if (!info) return "未启动";
    let base = "轮询兜底";
    if (info.remoteWsState === "connected") base = "WebSocket 已连接";
    else if (info.remoteWsState === "connecting") base = "WebSocket 连接中…";
    else if (info.remoteWsState === "error" || info.remoteWsState === "disconnected") base = "WebSocket 断开 · 轮询兜底";
    else if (info.remoteSupported === false) base = "对端版本过旧 · 轮询兜底";
    const issue = describeLanWatcherIssue(info);
    return issue ? `${base} · ${issue.label}` : base;
}

function nextAutoText(t: LanSyncTask, plugin?: any): string {
    const minutes = getLanAutoMinutes(plugin, t);
    if (minutes <= 0) return "";
    const last = Math.max(Number(t.lastSyncTs) || 0, getLanAutoLastTry(t.id));
    if (!last) return `每 ${minutes} 分钟`;
    const left = last + minutes * 60_000 - Date.now();
    return left > 0 ? `约 ${Math.max(1, Math.ceil(left / 60_000))} 分钟后` : "即将自动同步";
}

const PLAN_KIND_LABEL: Record<SyncPlanKind, string> = {
    push: "上传对端",
    pull: "下载本地",
    deleteRemote: "删除对端",
    remoteDeleted: "对端已删",
    conflict: "冲突",
    skip: "跳过",
};

function planKindIcon(kind: SyncPlanKind): string {
    if (kind === "push") return "#iconUpload";
    if (kind === "pull") return "#iconDownload";
    if (kind === "deleteRemote" || kind === "remoteDeleted") return "#iconTrashcan";
    if (kind === "conflict") return "#iconInfo";
    return "#iconClose";
}

function formatSize(n?: number): string {
    if (!n || n < 0) return "";
    return formatLanFileSize(n);
}

/** 文件夹摘要统计一行文本（参考 Syncthing FolderSummary） */
function summaryStatsText(s: any): string {
    if (!s || typeof s !== "object") return "";
    const n = (k: string): number => Math.max(0, Math.floor(Number(s[k]) || 0));
    const bytes = (k: string): string => formatSize(n(k)) || "0 B";
    const invalid = n("invalidFiles");
    const inSyncBytes = n("inSyncBytes");
    const needBytes = n("needBytes");
    const completionRaw = Number(s.completion);
    const completion = s.completion !== undefined && s.completion !== null && Number.isFinite(completionRaw)
        ? Math.max(0, Math.min(100, Math.floor(completionRaw)))
        : (inSyncBytes + needBytes > 0 ? Math.floor((inSyncBytes / (inSyncBytes + needBytes)) * 100) : 100);
    const receiveOnly = n("receiveOnlyChangedFiles");
    const receiveOnlyDeletes = n("receiveOnlyChangedDeletes");
    const hasRemote = s.remoteCompletion !== undefined && s.remoteCompletion !== null && Number.isFinite(Number(s.remoteCompletion));
    const remoteCompletion = hasRemote ? Math.max(0, Math.min(100, Math.floor(Number(s.remoteCompletion)))) : 100;
    const remoteNeedFiles = n("remoteNeedFiles");
    const remoteNeedBytes = n("remoteNeedBytes");
    const remotePart = hasRemote
        ? ` · 对端完成度 ${remoteCompletion}%${remoteNeedFiles || remoteNeedBytes ? `（对端还需 ${remoteNeedFiles} 个 / ${bytes("remoteNeedBytes")}）` : ""}`
        : "";
    return `完成度 ${completion}%${remotePart} · 本机 ${n("localFiles")} 个 / ${bytes("localBytes")} · 对端 ${n("remoteFiles")} 个 / ${bytes("remoteBytes")} · 需处理 ${n("needFiles")} 个 / ${bytes("needBytes")} · 已同步 ${n("inSyncFiles")} 个 / ${bytes("inSyncBytes")}${invalid ? ` · 无效文件名 ${invalid} 个 / ${bytes("invalidBytes")}（不计入需处理）` : ""}${receiveOnly ? ` · 仅拉取本机变更 ${receiveOnly} 个 / ${bytes("receiveOnlyChangedBytes")}${receiveOnlyDeletes ? `（含删除 ${receiveOnlyDeletes} 个）` : ""}` : ""}`;
}

/** 一轮同步的条数摘要(推送 12 · 拉取 3 · 跳过 5…) */
function reportCounts(r: any): string {
    const n = (k: string): number => Array.isArray(r?.[k]) ? r[k].length : 0;
    const parts: string[] = [];
    if (n("pushed")) parts.push(`推送 ${n("pushed")}`);
    if (n("pulled")) parts.push(`拉取 ${n("pulled")}`);
    if (n("renamedLocal")) parts.push(`本机重命名 ${n("renamedLocal")}`);
    if (n("renamedRemote")) parts.push(`远端重命名 ${n("renamedRemote")}`);
    if (n("deletedRemote")) parts.push(`对端删除 ${n("deletedRemote")}`);
    if (n("ignoredRemoteDeletes")) parts.push(`忽略对端删除 ${n("ignoredRemoteDeletes")}`);
    if (n("ignoredDeletes")) parts.push(`忽略远端删除 ${n("ignoredDeletes")}`);
    if (n("deletedLocal")) parts.push(`本机删除 ${n("deletedLocal")}`);
    if (n("revertedLocal")) parts.push(`还原本地 ${n("revertedLocal")}`);
    if (n("localChanges") || n("localAdditions") || n("localDeletions")) {
        parts.push(`仅拉取保护 ${n("localChanges") + n("localAdditions") + n("localDeletions")}`);
    }
    if (n("conflictCopies")) parts.push(`冲突 ${n("conflictCopies")}`);
    const verifyFailedCount = Array.isArray(r?.verify?.failed) ? r.verify.failed.length : 0;
    if (verifyFailedCount) parts.push(`校验失败 ${verifyFailedCount} 项`);
    const failedItemCount = countLanSyncReportFailures(r);
    if (failedItemCount > verifyFailedCount) parts.push(`失败项 ${failedItemCount - verifyFailedCount}`);
    if (n("skipped")) {
        // 跳过里既有「超过上限」这种预期内的,也有「写入失败」这种真问题;
        // 把原因分布直接标出来,避免一句「跳过 25」让人以为有 25 个不同问题。
        const details = normalizeSkipDetails(r);
        const reasons = details.map(d => d.reason).filter(Boolean);
        const summary = lanSkipCompactSummary(reasons);
        parts.push(`跳过 ${details.length || n("skipped")}${summary ? `(${summary})` : ""}`);
    }
    if (n("errors")) parts.push(`错误 ${n("errors")}`);
    const v = r?.verify;
    if (v && Number.isFinite(Number(v.checked)) && Number(v.checked) > 0) {
        const failed = Array.isArray(v.failed) ? v.failed.length : 0;
        parts.push(`校验 ${Number(v.checked) - failed}/${Number(v.checked)}${failed ? `(${failed} 项未落地)` : ""}`);
    }
    return parts.join(" · ");
}

/** 手机端展示桌面端回传的轻量完成计数(只有数字,没有完整明细数组)。
 *  文案保持桌面任务报告的「对端」视角,由 agentFinalStateText 统一在句首标注「对端消息：」，
 *  让用户明确这是桌面端同步引擎回传的结果。 */
function compactSummaryCounts(s: any): string {
    const n = (k: string): number => Math.max(0, Math.floor(Number(s?.[k]) || 0));
    const parts: string[] = [];
    if (n("pushed")) parts.push(`推送 ${n("pushed")}`);
    if (n("pulled")) parts.push(`拉取 ${n("pulled")}`);
    if (n("renamedLocal")) parts.push(`本机重命名 ${n("renamedLocal")}`);
    if (n("renamedRemote")) parts.push(`远端重命名 ${n("renamedRemote")}`);
    if (n("deletedRemote")) parts.push(`对端删除 ${n("deletedRemote")}`);
    if (n("ignoredRemoteDeletes")) parts.push(`忽略对端删除 ${n("ignoredRemoteDeletes")}`);
    if (n("ignoredDeletes")) parts.push(`忽略远端删除 ${n("ignoredDeletes")}`);
    if (n("deletedLocal")) parts.push(`本机删除 ${n("deletedLocal")}`);
    if (n("revertedLocal")) parts.push(`还原本地 ${n("revertedLocal")}`);
    if (n("localChanges") || n("localAdditions") || n("localDeletions")) {
        parts.push(`仅拉取保护 ${n("localChanges") + n("localAdditions") + n("localDeletions")}`);
    }
    if (n("conflictCopies")) parts.push(`冲突 ${n("conflictCopies")}`);
    else if (n("conflicts")) parts.push(`冲突 ${n("conflicts")}`);
    if (n("skipped")) parts.push(`跳过 ${n("skipped")}`);
    const verifyFailed = n("verifyFailed");
    const totalFailed = Math.max(verifyFailed, n("failedItems"));
    if (verifyFailed) parts.push(`校验失败 ${verifyFailed} 项`);
    if (totalFailed > verifyFailed) parts.push(`失败 ${totalFailed - verifyFailed} 项`);
    return parts.join(" · ");
}

function agentFinalStateText(f: ReturnType<typeof getLanAgentRemoteFinal>): string {
    if (!f) return "";
    const counts = compactSummaryCounts(f.summary);
    if (f.phase === "error") return `对端消息：失败 · ${f.error || counts || "原因见桌面端日志"}`;
    if (f.phase === "cancelled") return `对端消息：已取消${counts ? ` · ${counts}` : ""}`;
    if (f.preview) return `对端消息：预览完成${counts ? ` · ${counts}` : ""}`;
    const verifyFailed = Math.max(0, Number(f.summary?.verifyFailed) || 0);
    const totalFailed = Math.max(verifyFailed, Number(f.summary?.failedItems) || 0);
    if (f.summary?.partial === true) {
        return `对端消息：本轮完成，自动续跑${counts ? ` · ${counts}` : ""}`;
    }
    if (f.summary?.incomplete === true) {
        return `对端消息：同步未完成（有文件待续传）${counts ? ` · ${counts}` : ""}`;
    }
    if (totalFailed > 0) {
        return `对端消息：同步未完成（${totalFailed} 项失败${verifyFailed ? "，含校验未通过" : ""}）${counts ? ` · ${counts}` : ""}`;
    }
    return `对端消息：同步完成${counts ? ` · ${counts}` : " · 两侧已一致"}`;
}

/** 把报告里的文件清单摊平成可渲染的行(推送/拉取/删除/冲突/跳过/错误) */
function reportRows(r: any): {icon: string; label: string; path: string; size: string; cls: string; reason?: string}[] {
    const rows: {icon: string; label: string; path: string; size: string; cls: string; reason?: string}[] = [];
    const sizeOf = new Map<string, number>();
    const planReason = new Map<string, string>();
    for (const p of (r?.plan || [])) {
        sizeOf.set(String(p.path), Number(p.size ?? p.remoteSize ?? 0) || 0);
        if (p?.reason) planReason.set(String(p.path), String(p.reason));
    }
    const add = (list: unknown, icon: string, label: string, cls: string): void => {
        if (!Array.isArray(list)) return;
        for (const raw of list) {
            const path = String(raw);
            const reason = planReason.get(path) || "";
            rows.push({icon, label, path, size: formatSize(sizeOf.get(path)), cls, ...(reason ? {reason} : {})});
        }
    };
    add(r?.pushed, "#iconUpload", "推送", "push");
    add(r?.pulled, "#iconDownload", "拉取", "pull");
    add(r?.deletedRemote, "#iconTrashcan", "对端删除", "del");
    add(r?.ignoredRemoteDeletes, "#iconEyeoff", "忽略删除", "del");
    add(r?.ignoredDeletes, "#iconEyeoff", "忽略远端删除", "del");
    add(r?.deletedLocal, "#iconTrashcan", "本机删除", "del");
    add(r?.revertedLocal, "#iconHistory", "还原本地", "del");
    add(r?.localChanges, "#iconInfo", "本机修改未回传", "skip");
    add(r?.localAdditions, "#iconInfo", "本机新增未回传", "skip");
    add(r?.localDeletions, "#iconInfo", "本机删除保留", "skip");
    add(r?.conflictCopies, "#iconInfo", "冲突副本", "warn");
    // 跳过按「路径」去重后逐条显示完整原因;老记录没有 skippedDetail 时
    // normalizeSkipDetails 会从 `路径(原因)` 里反解,路径带括号也不会拆错。
    const skipDetails = normalizeSkipDetails(r);
    for (const d of skipDetails) {
        rows.push({
            icon: "#iconClose", label: "跳过", path: d.rel,
            size: formatSize(sizeOf.get(d.rel)), cls: "skip",
            reason: d.reason || "未记录原因（旧版本记录，请查看详细日志）",
        });
    }
    add(r?.errors, "#iconClose", "错误", "err");
    // 校验未落地的文件也列出来,并在行内写清「期望多少、实际多少」
    for (const raw of (Array.isArray(r?.verify?.failed) ? r.verify.failed : [])) {
        const text = String(raw);
        const hit = /^(.*)\(([^()]*)\)$/.exec(text);
        rows.push({icon: "#iconClose", label: "校验失败", path: hit ? hit[1] : text, size: "", cls: "err", reason: hit ? hit[2] : "体积与期望不一致"});
    }
    return rows;
}

/** 运行中的条目:后台服务把已完成的推送/拉取/跳过/冲突压成清单随状态一起返回,
 *  这样不用等整轮跑完就能看到「这轮到底同步了哪些文件」。 */
function liveRows(items: Array<{label: string; rel: string; size: number; reason?: string}> | undefined): {icon: string; label: string; path: string; size: string; cls: string; reason?: string}[] {
    const style: Record<string, {icon: string; text: string; cls: string}> = {
        push: {icon: "#iconUpload", text: "推送", cls: "push"},
        pull: {icon: "#iconDownload", text: "拉取", cls: "pull"},
        skip: {icon: "#iconClose", text: "跳过", cls: "skip"},
        conflict: {icon: "#iconInfo", text: "冲突副本", cls: "warn"},
        verify: {icon: "#iconCheck", text: "校验", cls: "verify"},
        "verify-fail": {icon: "#iconClose", text: "校验失败", cls: "err"},
        error: {icon: "#iconClose", text: "错误", cls: "err"},
    };
    return (items || []).slice(-200).map(it => {
        const hit = style[it.label] || style.skip;
        const reason = it.reason
            ? String(it.reason)
            : (hit.cls === "skip" || hit.cls === "err" || hit.cls === "warn" ? "未记录原因（见详细日志）" : "");
        return {
            icon: hit.icon,
            label: hit.text,
            path: it.rel,
            size: hit.cls === "skip" || hit.cls === "warn" ? "" : formatSize(it.size),
            cls: hit.cls,
            ...(reason ? {reason} : {}),
        };
    });
}

function formatReport(report: LanSyncReport, outcome?: "paused" | "cancelled"): string {
    const lines: string[] = [];
    const push = (label: string, list: string[]) => {
        if (!list.length) return;
        lines.push(`${label}(${list.length}):`);
        for (const it of list.slice(0, 40)) lines.push("  " + it);
        if (list.length > 40) lines.push(`  … 共 ${list.length} 条`);
    };
    push("推送对端", report.pushed);
    push("拉取本地", report.pulled);
    push("已提交对端删除", report.deletedRemote);
    push("对端已删除(本地保留)", report.remoteDeleted);
    push("已忽略对端删除(不回传)", report.ignoredRemoteDeletes || []);
    push("已删除本机(对端已删)", report.deletedLocal);
    push("还原本地更改", report.revertedLocal || []);
    push("仅拉取保护：本机修改(未回传)", report.localChanges || []);
    push("仅拉取保护：本机新增(未回传)", report.localAdditions || []);
    push("仅拉取保护：本机删除(未删远端)", report.localDeletions || []);
    push("冲突已留副本", report.conflictCopies);
    if (report.autoMerged?.length) push("自动合并", report.autoMerged);
    push("冲突跳过", report.conflicts);
    push("其他跳过", report.skipped);
    if (!lines.length) lines.push("两侧已一致,无需同步");
    if (outcome === "paused") lines.unshift("已暂停:以下为暂停前完成的部分");
    else if (outcome === "cancelled" || report.cancelled) lines.unshift("已取消:以下为取消前完成的部分");
    return lines.join("\n");
}

export function createLanSyncDockConfig(plugin: IPluginForLanSync) {
    return {
        type: LAN_SYNC_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 280, height: 0},
            icon: "iconLink",
            title: "局域网同步",
            hotkey: "",
            show: false,
            // 与 mount-tree(1)/backlink(2)/recent(3)/tag(4)/git(5)/OneDrive(6) 错开
            index: 7,
        },
        data: {},
        init(this: LanSyncDockInstance) {
            const self = this;
            this._destroyed = false;
            let everConnected = !!this.element?.isConnected;
            const hostAttached = (): boolean => {
                if (self.element?.isConnected) {
                    everConnected = true;
                    return true;
                }
                // 离屏自检实例从未挂载过文档时保持可运行；真实面板一旦挂载过，脱离文档即视为宿主已脱离。
                return !everConnected;
            };
            this.element.classList.add("syfe-odsync", "syfe-lansync-dock", "fn__flex-column");
            this.element.innerHTML = `
                ${renderPanelToolbar({
                    className: "syfe-odsync__toolbar",
                    buttons: `
                    <span class="block__icon ariaLabel syfe-toolbar__edge-start" data-action="links" aria-label="连接方式(切换/新增)" data-position="north">
                        <svg><use xlink:href="#iconLink"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="temp" aria-label="局域网临时传送（发送/接收文件）" data-position="north">
                        <svg><use xlink:href="#iconSend"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="send" aria-label="发送文件/文件夹到设备" data-position="north">
                        <svg><use xlink:href="#iconUpload"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="roots" aria-label="共享根管理" data-position="north">
                        <svg><use xlink:href="#iconFolder"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="sync-all" aria-label="全部同步" data-position="north">
                        <svg><use xlink:href="#iconPlay"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="pause-all" aria-label="全部暂停（暂停所有任务的自动/实时同步与运行中任务）" data-position="north">
                        <svg><use xlink:href="#iconPause"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="resume-all" aria-label="全部继续（恢复所有已暂停的同步任务）" data-position="north">
                        <svg><use xlink:href="#iconPlay"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="rescan-all" aria-label="全部重扫（重新扫描所有任务的本地与对端并生成计划，参考安卓端 Rescan All）" data-position="north">
                        <svg><use xlink:href="#iconSearch"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="refresh" aria-label="刷新" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="events" aria-label="实时事件与系统日志" data-position="north">
                        <svg><use xlink:href="#iconList"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="recent-changes" aria-label="最近变更（新增/修改/删除的文件）" data-position="north">
                        <svg><use xlink:href="#iconHistory"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="unsynced" aria-label="未同步中心" data-position="north">
                        <svg><use xlink:href="#iconFiles"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="failed-items" aria-label="失败项（同步失败的文件与重试）" data-position="north">
                        <svg><use xlink:href="#iconBug"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="ignore-rules" aria-label="忽略规则（根目录 .stignore 编辑与测试）" data-position="north">
                        <svg><use xlink:href="#iconFilter"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="ignored-deletes" aria-label="已忽略的对端删除" data-position="north">
                        <svg><use xlink:href="#iconEyeoff"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="diagnostics" aria-label="同步诊断" data-position="north">
                        <svg><use xlink:href="#iconInfo"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="recovery" aria-label="同步回收站与版本" data-position="north">
                        <svg><use xlink:href="#iconTrashcan"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel syfe-toolbar__edge-end" data-action="manage" aria-label="管理同步任务" data-position="north">
                        <svg><use xlink:href="#iconSettings"></use></svg>
                    </span>`,
                })}
                <div class="syfe-odsync__summary"></div>
                <div class="syfe-odsync__scroll">
                    <div class="syfe-odsync__list"></div>
                </div>`;

            const summaryEl = this.element.querySelector(".syfe-odsync__summary") as HTMLElement;
            const scrollEl = this.element.querySelector(".syfe-odsync__scroll") as HTMLElement;
            const listEl = this.element.querySelector(".syfe-odsync__list") as HTMLElement;
            const toolbarEl = this.element.querySelector(".syfe-odsync__toolbar") as HTMLElement;
            this._toolbar = mountPanelToolbar(toolbarEl);
            self._reports = {};
            self._plans = {};
            self._lastRuns = {};
            /** 刚被「忽略」处理掉的路径(当前页面里先从跳过列表移除,不必等下一轮扫描) */
            const recentlyIgnored = new Map<string, Set<string>>();
            /** 当前每轮报告里的全部跳过路径(供「全部强制同步 / 全部忽略」批量处理) */
            const bulkSkipPaths = new Map<string, string[]>();

            const tasksNow = (): LanSyncTask[] => parseLanSyncTasks(plugin.config?.lanSyncTasks);

            // 计划面板空列表提示:只有真正扫描完成且无变更时才显示「两侧已一致」;
            // 执行失败等错误消息不能再配一句「两侧已一致」或「正在生成计划…」。
            const planEmptyText = (p: LanPlanState): string => {
                if (p.report.plan.length) return "";
                const msg = String(p.message || "").trim();
                if (!msg) return "两侧已一致,无需同步";
                if (/正在|扫描|生成计划|准备/.test(msg)) return "正在生成计划…";
                return "";
            };

            const renderPlan = (t: LanSyncTask, p: LanPlanState): string => {
                const order: SyncPlanKind[] = ["conflict", "remoteDeleted", "deleteRemote", "push", "pull", "skip"];
                const items = [...p.report.plan].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
                const count = (k: SyncPlanKind): number => p.report.plan.filter(i => i.kind === k).length;
                const running = isLanTaskRunning(t.id) || getLanSyncState(t.id)?.phase === "running";
                const paused = getLanSyncState(t.id)?.phase === "paused";
                const pushable = t.direction !== "pull";
                const pullable = t.direction !== "push";
                const conflicts = count("conflict");
                const shown = items.slice(0, 200);
                const selectable = p.report.plan.filter(i => i.kind !== "skip");
                const selectedCount = selectable.filter(i => p.selected?.has(i.path)).length;
                const allSelected = selectable.length > 0 && selectedCount === selectable.length;
                const skipped = p.report.plan.filter(i => i.kind === "skip" || p.choices[i.path] === "skip").length;
                const countParts: string[] = [];
                if (count("push")) countParts.push(`上传 ${count("push")}`);
                if (count("pull")) countParts.push(`下载 ${count("pull")}`);
                if (count("deleteRemote")) countParts.push(`删对端 ${count("deleteRemote")}`);
                if (count("remoteDeleted")) countParts.push(`对端已删 ${count("remoteDeleted")}`);
                if (conflicts) countParts.push(`冲突 ${conflicts}`);
                if (skipped) countParts.push(`跳过 ${skipped}`);
                const planning = !!p.message && /正在|扫描|生成计划|准备/.test(String(p.message));
                const countsText = countParts.join(" · ") || (planning && !items.length ? "扫描中…" : "无变更");
                const selectedText = selectable.length ? `已选 ${selectedCount}/${selectable.length}` : "";

                const choiceBtn = (path: string, choice: SyncPlanChoice, label: string): string => {
                    const on = p.choices[path] === choice;
                    return `<button class="b3-button b3-button--text syfe-odsync__choice${on ? " syfe-odsync__choice--on" : ""}" data-plan-choice="${esc(path)}" data-choice="${choice}">${label}</button>`;
                };

                const rows = shown.map(item => {
                    const choice = p.choices[item.path] || "";
                    const isSkip = choice === "skip" || item.kind === "skip";
                    const checkable = item.kind !== "skip";
                    const checked = checkable && !!p.selected?.has(item.path);
                    const size = item.size && item.remoteSize
                        ? `本 ${formatSize(item.size)} · 对 ${formatSize(item.remoteSize)}`
                        : (formatSize(item.size) || formatSize(item.remoteSize));
                    let actions = "";
                    if (item.kind === "conflict") {
                        actions = `${pushable ? choiceBtn(item.path, "keepLocal", "保留本机") : ""}${pullable ? choiceBtn(item.path, "keepRemote", "保留对端") : ""}${pushable ? choiceBtn(item.path, "keepBoth", "保留两者") : ""}${choiceBtn(item.path, "skip", "跳过")}`;
                    } else if (item.kind === "remoteDeleted") {
                        actions = `${pushable ? choiceBtn(item.path, "keepLocal", "重新上传") : ""}${choiceBtn(item.path, "deleteLocal", "删除本机")}${choiceBtn(item.path, "skip", "跳过")}`;
                    } else if (item.kind !== "skip") {
                        actions = `<button class="b3-button b3-button--text syfe-odsync__choice${isSkip ? " syfe-odsync__choice--on" : ""}" data-plan-toggle="${esc(item.path)}">${isSkip ? "恢复" : "跳过"}</button>`;
                    }
                    const hint = item.kind === "conflict" && !choice
                        ? (item.reason && /删除/.test(item.reason) ? item.reason : (t.direction === "pull" ? "默认:对端优先,本机版本留冲突副本" : "默认:本机优先,对端版本留冲突副本"))
                        : item.kind === "remoteDeleted" && !choice
                            ? "默认:保留本机文件"
                            : (item.reason || "");
                    return `<div class="syfe-odsync__planitem syfe-odsync__planitem--${item.kind}${isSkip ? " syfe-odsync__planitem--skip" : ""}">
                        ${checkable ? `<input class="syfe-odsync__plancheck" type="checkbox" data-plan-check="${esc(item.path)}"${checked ? " checked" : ""} />` : `<span class="syfe-odsync__plancheck syfe-odsync__plancheck--empty"></span>`}
                        <svg class="syfe-odsync__planicon"><use xlink:href="${planKindIcon(item.kind)}"></use></svg>
                        <div class="syfe-odsync__planbody">
                            <div class="syfe-odsync__planpath" title="${esc(item.path)}">${esc(item.path)}</div>
                            <div class="syfe-odsync__planmeta">
                                <span class="syfe-odsync__plankind">${PLAN_KIND_LABEL[item.kind]}</span>
                                ${size ? `<span>${esc(size)}</span>` : ""}
                                ${hint ? `<span class="syfe-odsync__planhint">${esc(hint)}</span>` : ""}
                            </div>
                        </div>
                        <div class="syfe-odsync__planactions">${actions}</div>
                    </div>`;
                }).join("");

                return `<div class="syfe-odsync__plan">
                    <div class="syfe-odsync__planhead">
                        <b>同步计划</b>
                        ${selectable.length ? `<label class="syfe-odsync__selectall" title="勾选/取消全部可执行项"><input type="checkbox" data-plan-all="1"${allSelected ? " checked" : ""} /> 全选</label>` : ""}
                        <span class="syfe-odsync__plancounts">${esc([selectedText, countsText].filter(Boolean).join(" · "))}</span>
                    </div>
                    <div class="syfe-odsync__plantools">
                        ${conflicts ? `<button class="b3-button b3-button--text" data-plan-batch="conflictLocal"${!pushable ? " disabled" : ""}>冲突保留本机</button>
                        <button class="b3-button b3-button--text" data-plan-batch="conflictRemote"${!pullable ? " disabled" : ""}>冲突保留对端</button>
                        <button class="b3-button b3-button--text" data-plan-batch="conflictBoth"${!pushable ? " disabled" : ""}>冲突保留两者</button>
                        <button class="b3-button b3-button--text" data-plan-batch="conflictSkip">冲突跳过</button>
                        <button class="b3-button b3-button--text" data-plan-batch="reset">重置</button>` : ""}
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text" data-plan-run="${esc(t.id)}"${running || !items.length || !selectedCount ? " disabled" : ""}>${running ? "执行中…" : paused ? "继续执行" : `执行勾选 (${selectedCount})`}</button>
                        ${running ? `<button class="b3-button b3-button--text" data-plan-pause="${esc(t.id)}">暂停</button>
                        <button class="b3-button b3-button--text" data-plan-cancel="${esc(t.id)}">取消</button>` : paused ? `<button class="b3-button b3-button--text" data-plan-cancel="${esc(t.id)}">取消</button>` : ""}
                        <button class="b3-button b3-button--text" data-plan-close="${esc(t.id)}"${running ? " disabled" : ""}>关闭</button>
                    </div>
                    ${p.message ? `<div class="syfe-odsync__planmsg">${esc(p.message)}</div>` : ""}
                    <div class="syfe-odsync__planlist">${items.length ? rows : `<div class="syfe-odsync__planempty">${esc(planEmptyText(p))}</div>`}${items.length > shown.length ? `<div class="syfe-odsync__planempty">仅显示前 ${shown.length} 项,其余 ${items.length - shown.length} 项默认全部勾选</div>` : ""}</div>
                </div>`;
            };

            const render = (): void => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "render").applyUi) return;
                const tasks = tasksNow();
                const showExactTimes = plugin?.config?.lanSyncShowExactTimes === true;
                const states = getLanSyncStates();
                const auto = tasks.filter(t => getLanAutoMinutes(plugin, t) > 0).length;
                const live = tasks.filter(t => t.liveSync).length;
                const running = tasks.filter(t => states[t.id]?.phase === "running" || isLanTaskRunning(t.id)
                    || !!getLanAgentIncomingActivity(t.id)
                    || (!!self._daemon?.[t.id] && self._daemon[t.id].done !== true)).length;
                const latest = tasks.reduce((max, t) => Math.max(max, Number(t.lastSyncTs) || 0), 0);
                const netStats = getLanTransferStatsSnapshot();
                const netSummary = formatLanTransferSummary(netStats);
                const netDetail = formatLanTransferStatsDetail(netStats, showExactTimes);
                const runtimeDetail = formatLanRuntimeStatusDetail(getLanRuntimeStatusSnapshot(), getLanDiscoveryChannelStatus());
                const serverStatusDetail = formatLanServerStatusDetail(getLanConnectionServiceStatus());
                const dialStatuses = filterPausedLanDialStatuses(getLanDialStatuses(), plugin.config?.lanLinks);
                const latestDial = dialStatuses[0];
                const latestDialText = latestDial ? `${formatLanDialStatusSummary(latestDial)} · ${relativeTime(latestDial.at, showExactTimes)}` : "";
                const allDialTitle = formatLanDialStatusDetail(dialStatuses, showExactTimes);
                const systemErrors = getLanSystemErrors();
                const systemErrorTitle = systemErrors.length
                    ? `本次运行会话记录的系统错误（参考 /rest/system/error，点击打开诊断报告并清除）：${formatLanSystemErrorDetail(systemErrors, showExactTimes)}`
                    : "";

                const linkStore = parseLanLinks(plugin.config?.lanLinks);
                const activeLink = linkStore.links.find(l => l.id === linkStore.activeId) || linkStore.links[0];
                const onlineDeviceIds = new Set<string>();
                try {
                    for (const peer of listLanPeers()) {
                        if (peer?.deviceId) onlineDeviceIds.add(peer.deviceId);
                        if (peer?.tempSenderId) onlineDeviceIds.add(peer.tempSenderId);
                    }
                } catch { /* 发现列表不可用时仅按已记录设备统计 */ }
                if (activeLink?.deviceId) onlineDeviceIds.add(String(activeLink.deviceId));
                const pausedTaskIds = new Set(tasks.filter(t => t.paused === true).map(t => t.id));
                const totalCompletion = getLanTotalSyncCompletion({connectedDeviceIds: onlineDeviceIds, pausedTaskIds});
                const totalCompletionDetail = totalCompletion.overall >= 0 ? formatLanCompletionSummaryDetail(totalCompletion) : "";
                const forceMode = getLanSyncForceMode(plugin);
                const forceLabel = forceMode === "force-start" ? "强制启动" : (forceMode === "force-stop" ? "强制停止" : "");
                const summaryText = [
                    `${tasks.length} 个任务`,
                    totalCompletionDetail ? `总体完成度 ${totalCompletion.overall}%` : "",
                    auto ? `自动 ${auto}` : "",
                    live ? `实时 ${live}` : "",
                    forceLabel ? `全局${forceLabel}` : "",
                    running ? `同步中 ${running}` : (latest ? `最近 ${relativeTime(latest, showExactTimes)}` : ""),
                ].filter(Boolean).join(" · ");
                // 自绘下拉打开时先保留触发条(弹层锚点),否则全量重绘会把锚点移走导致菜单悬空;
                // 选择回调/关闭后下一轮重绘再更新摘要。
                if (!isCompactSelectMenuOpen(summaryEl)) {
                    summaryEl.innerHTML = `<span class="syfe-odsync__summarytext" title="${esc(summaryText)}">${tasks.length} 个任务
                       ${totalCompletion.overall >= 0 ? `<span class="syfe-odsync__completion" data-total-completion="${totalCompletion.overall}" title="${esc(`总体同步进度（参考安卓端 getTotalSyncCompletion）：${totalCompletionDetail}`)}">· 总体完成度 ${totalCompletion.overall}%</span>` : ""}
                       ${auto ? `<span>· 自动 ${auto}</span>` : ""}
                       ${live ? `<span>· 实时 ${live}</span>` : ""}
                       ${forceLabel ? `<span>· 全局${forceLabel}</span>` : ""}
                       ${running ? `<span class="syfe-odsync__running">· 同步中 ${running}</span>` : (latest ? `<span>· 最近 ${relativeTime(latest, showExactTimes)}</span>` : "")}</span>
                       ${netSummary ? `<span class="syfe-odsync__netstat" data-net-stats="1" title="${esc(netDetail)}">${esc(netSummary)}</span>` : ""}
                       ${systemErrors.length ? `<span class="syfe-odsync__syserr" data-action="diagnostics" data-system-errors="${systemErrors.length}" title="${esc(systemErrorTitle)}">系统错误 ${systemErrors.length}</span>` : ""}
                       <span class="syfe-odsync__logbtn" data-action="detail-log" title="打开逐文件/逐块的详细日志页签">详细日志</span>
                       ${linkStore.links.length >= 2 ? renderCompactSelect({
                           className: "syfe-odsync__linkselect",
                           title: activeLink?.name || "连接方式",
                           value: linkStore.activeId || activeLink?.id || "",
                           options: linkStore.links.map(l => ({value: l.id, label: l.name})),
                           data: {"link-select": "1"},
                       }) : ""}`;
                }

                if (!tasks.length) {
                    listEl.innerHTML = `<div class="syfe-odsync__empty">
                        还没有局域网同步任务
                        <div><span class="syfe-odsync__link" data-action="new">新建同步任务…</span></div>
                    </div>`;
                    return;
                }

                const keepTop = scrollEl.scrollTop;
                // 条目列表默认「跟着最新一条走」:重绘前记住是否停在底部,
                // 用户手动往上翻看历史时就不再自动跳回底部。
                const prevBox = listEl.querySelector(".syfe-odsync__items") as HTMLElement | null;
                const stickTop = !prevBox || prevBox.scrollTop <= 8;
                const prevBoxTop = prevBox?.scrollTop || 0;
                const liveInfoById = new Map(getLanSyncLiveStatus().watched.map(w => [w.taskId, w]));
                listEl.innerHTML = tasks.map(t => {
                    const failedCount = self._failedCounts?.[t.id] || 0;
                    const st = states[t.id];
                    const healthInfo = (self._health || {})[t.id] || getLanFolderHealth(t.id);
                    const healthIssue = healthInfo && healthInfo.state !== "ok"
                        ? (healthInfo.error || lanFolderHealthLabel(healthInfo.state))
                        : "";
                    const phase = st?.phase || "idle";
                    const autoText = nextAutoText(t, plugin);
                    const liveInfo = liveInfoById.get(t.id);
                    const liveIssue = describeLanWatcherIssue(liveInfo);
                    const badges: string[] = [];
                    if (autoText) badges.push(`<span class="syfe-odsync__badge" title="${esc(autoText)}">自动 ${getLanAutoMinutes(plugin, t)}′</span>`);
                    if (t.liveSync) badges.push(`<span class="syfe-odsync__badge" title="${esc(liveStateText(liveInfo))}">实时</span>`);
                    if (t.liveSync && liveIssue) badges.push(`<span class="syfe-odsync__badge syfe-odsync__badge--error" data-watch-error="${esc(t.id)}" title="${esc(liveIssue.title)}">监听异常</span>`);
                    if (t.group) badges.push(`<span class="syfe-odsync__badge" title="任务分组（参考 FolderConfiguration.Group）">分组 ${esc(t.group)}</span>`);
                    badges.push(`<span class="syfe-odsync__badge">${esc(directionLabel(t.direction))}</span>`);
                    if (failedCount) badges.push(`<span class="syfe-odsync__badge syfe-odsync__badge--error" data-failed-items="${esc(t.id)}" title="有同步失败的文件，点击查看失败项并重试（参考 Failed Items）">失败项 ${failedCount}</span>`);
                    if (healthIssue) badges.push(`<span class="syfe-odsync__badge syfe-odsync__badge--error" data-folder-health="${esc(t.id)}" title="${esc(healthIssue)}">文件夹异常</span>`);
                    const on = self._selected === t.id;
                    const peerAddr = peerAddressInfo(t);
                    // agent 共享根收到对端经隧道写入/删除时,本机没有本地任务运行态,单独合并入站活跃态。
                    const incoming = getLanAgentIncomingActivity(t.id);
                    const incomingActive = !!incoming;
                    // daemon 里的真实运行态优先:引擎跑在后台进程,渲染进程那份状态
                    // 刷新后会停在「扫描…」或误报「上次同步被中断」。
                    const dr = self._daemon?.[t.id];
                    const drRunning = !!dr && dr.done !== true;
                    const drReport = dr?.done && dr?.report ? dr.report : undefined;
                    // 重启后后台进程没有本轮报告时,用最近一条同步历史显示结果和跳过原因分布,
                    // 不能只剩一句「上次同步完成」让用户以为没有跳过。
                    const histRun = self._lastRuns?.[t.id];
                    const histCounts = histRun ? reportCounts(histRun.details) : "";
                    const localErrorText = st?.error || st?.message || "";
                    // 仅「上次同步被中断」这类重启残留错误不应该压过已经成功的历史记录;
                    // 其它真实失败仍显示失败。文字、圆点、颜色统一从同一个来源(phaseShown)取,
                    // 避免再出现「完成 · 推送 21」却整行标红的自相矛盾。
                    const staleInterrupted = phase === "error" && /上次同步.*中断|后台进程已重启/.test(localErrorText);
                    // 本地状态比历史记录更新(典型:刚跑完一次预览,预览不写历史)时,
                    // 不能让更早的失败历史盖住当前预览结果,否则会出现「失败 · 两侧已一致」。
                    const localAt = Number(st?.finishedAt || st?.startedAt || 0);
                    const agentFinal = getLanAgentRemoteFinal(t.id);
                    const agentFinalAt = Number(agentFinal?.at || 0);
                    // 桌面端刚完成的同步结果比手机本地残留的旧预览结果更新;
                    // 但如果手机之后自己又跑了一轮预览(localAt 更新),仍以本地为准。
                    const useAgentFinal = !incomingActive && !drRunning && !dr?.error && !drReport
                        && !!agentFinal && (!st || agentFinalAt >= localAt);
                    const localNewerThanHistory = !!st && localAt > 0 && localAt >= Number(histRun?.startedAt || 0);
                    const historySuperseded = localNewerThanHistory && !staleInterrupted;
                    const useHistory = !incomingActive && !drRunning && !dr?.error && !drReport && !useAgentFinal && !!histRun
                        && phase !== "paused" && (phase !== "error" || staleInterrupted)
                        && !historySuperseded;
                    const histVerifyFailed = Number(histRun?.details?.verify?.failed?.length) || 0;
                    const verifyFailed = drReport
                        ? Number(drReport.verify?.failed?.length) || 0
                        : useAgentFinal
                            ? Number(agentFinal!.summary?.verifyFailed) || 0
                            : useHistory
                                ? histVerifyFailed
                                : Math.max(0, Number(st?.summary?.verifyFailed) || 0);
                    const failedItems = drReport
                        ? countLanSyncReportFailures(drReport)
                        : useAgentFinal
                            ? Math.max(verifyFailed, Number(agentFinal!.summary?.failedItems) || 0)
                            : useHistory
                                ? countLanSyncReportFailures(histRun?.details as any)
                                : Math.max(verifyFailed, Number(st?.summary?.failedItems) || 0);
                    const incomplete = drReport
                        ? drReport.incomplete === true
                        : useAgentFinal
                            ? agentFinal!.summary?.incomplete === true
                            : useHistory
                                ? histRun?.details?.incomplete === true
                                : st?.summary?.incomplete === true;
                    const partial = drReport
                        ? drReport.partial === true
                        : useAgentFinal
                            ? agentFinal!.summary?.partial === true
                            : useHistory
                                ? histRun?.details?.partial === true
                                : st?.summary?.partial === true;
                    const phaseShown: string = incomingActive
                        ? "running"
                        : drRunning
                            ? "running"
                            : dr?.error
                                ? "error"
                                : drReport
                                    ? (drReport.cancelled ? "cancelled" : "done")
                                    : useAgentFinal
                                        ? agentFinal!.phase
                                        : useHistory
                                            ? (histRun!.phase || "done")
                                            : phase;
                    const busy = incomingActive || drRunning || phase === "running" || isLanTaskRunning(t.id);
                    const paused = phase === "paused";
                    // 成功就整行绿(文字与圆点同一套颜色);校验未落地、失败项或断点待续传统一显示橙色。
                    const stateTone = phaseShown === "error" ? "error" : phaseShown === "done" ? ((failedItems > 0 || incomplete || partial) ? "warn" : "done") : "";
                    // 圆点颜色和文字颜色同源:完成=绿,校验失败=橙,失败=红,避免文字/圆点再出现矛盾色
                    const dotShown = busy ? "running" : stateTone === "done" ? "done" : stateTone === "warn" ? "paused" : stateTone === "error" ? "error" : phaseShown;
                    // 对端同步引擎的进度文本以「对端」为视角(手机就是它的对端),
                    // 在移动端展示时换成手机视角的措辞,避免出现「扫描对端」这种看起来自己在扫描自己的文案。
                    const rawIncomingProgress = String(incoming?.progress || "").trim();
                    const incomingProgress = rawIncomingProgress
                        ? (() => {
                            const translated = rawIncomingProgress
                                .replace(/^扫描对端/, "对端扫描本机")
                                .replace(/^推送\s+/, "接收 ")
                                .replace(/^拉取\s+/, "对端拉取 ");
                            return translated.startsWith("同步中") ? translated : `同步中 · ${translated}`;
                        })()
                        : "";
                    const stateText = incomingActive
                        ? (incomingProgress
                            || (incoming!.total && incoming!.current
                                ? `同步中 ${incoming!.current}/${incoming!.total}${incoming!.rel ? `：${incoming!.rel}` : ""}`
                                : `同步中 · 接收 ${incoming!.rel || "文件"}${incoming!.files ? ` · 已接收 ${incoming!.files} 个` : ""}`))
                        : drRunning
                            ? `同步中 · ${dr?.progress || "准备中…"}（后台进程）`
                            : dr?.error
                                ? `失败 · ${dr.error}`
                                : drReport
                                    ? (() => {
                                        const head = drReport.cancelled
                                            ? "已取消"
                                            : drReport.partial
                                                ? "本轮完成，自动续跑"
                                                : drReport.incomplete
                                                    ? "同步未完成"
                                                    : failedItems > 0
                                                        ? (verifyFailed > 0 ? "校验异常" : "同步异常")
                                                        : "同步完成";
                                        const counts = reportCounts(drReport);
                                        const extra = !drReport.cancelled && drReport.incomplete ? "断点待续传" : "";
                                        const tail = [counts, extra].filter(Boolean).join(" · ");
                                        return `${head}${tail ? ` · ${tail}` : (drReport.cancelled ? "" : " · 两侧已一致")}`;
                                    })()
                                    : useAgentFinal
                                        ? agentFinalStateText(agentFinal)
                                        : useHistory
                                            ? historyStateSummary(histRun!, histCounts)
                                            : stateSummary(st, Number(t.lastSyncTs) > 0);
                    // 文件夹健康错误优先于「同步完成/空闲」展示：目录被卸载或标记缺失时，任务
                    // 即使暂停或两侧已一致也必须让用户立刻看到错误（参考 Syncthing 9f7b4d410）。
                    const healthOverrides = !!healthIssue && !busy && phaseShown !== "error";
                    const finalStateTone = healthOverrides ? "error" : stateTone;
                    const finalDotShown = healthOverrides ? "error" : dotShown;
                    const finalStateText = healthOverrides ? `文件夹错误 · ${healthIssue}` : stateText;
                    const healthDetailText = healthInfo
                        ? (healthIssue
                            ? `异常：${healthIssue}`
                            : `正常${healthInfo.checkedAt ? ` · ${relativeTime(healthInfo.checkedAt, showExactTimes)}检查` : ""}`)
                        : "尚未检查";
                    const rows = drReport ? reportRows(drReport) : (drRunning ? liveRows(dr?.items) : []);
                    // 重启思源后内存里的本轮报告没了,但同步历史还在:
                    // 用最近一轮历史回显条目,跳过原因和「单独处理」菜单仍然可用。
                    // 本地已有更新的结果(例如预览完成)时不再拿旧历史条目充数。
                    const histRows = !drReport && !drRunning && !useAgentFinal && histRun && !historySuperseded ? reportRows(histRun.details) : [];
                    const rawSource = rows.length ? rows : histRows;
                    const fromHistory = !rows.length && histRows.length > 0;
                    const ignoredNow = recentlyIgnored.get(t.id);
                    const shownSource = ignoredNow?.size
                        ? rawSource.filter(r => !(r.cls === "skip" && ignoredNow.has(r.path)))
                        : rawSource;
                    // 倒序:最新的在最上面,列表自动跟到顶部(运行中一直显示刚完成的文件)
                    const shownRows = shownSource.slice(-(drRunning ? 40 : 30)).reverse();
                    const batchSkips = Array.from(new Set(shownSource.filter(r => r.cls === "skip").map(r => r.path)));
                    bulkSkipPaths.set(t.id, batchSkips);
                    const conditionSkip = liveInfo?.lastConditionSkip || getLanRunConditionSkip(t.id) || "";
                    const conditionAllow = liveInfo?.lastConditionAllow || getLanRunConditionAllow(t.id) || "";
                    const runDecision = formatLanRunDecision({
                        paused: t.paused === true || paused,
                        forceMode,
                        autoEnabled: getLanAutoMinutes(plugin, t) > 0,
                        liveEnabled: t.liveSync === true,
                        conditionSkip,
                        conditionAllow,
                    });
                    const statsSource = drReport?.stats || (useAgentFinal ? agentFinal!.summary?.stats : undefined) || (useHistory ? histRun?.details?.stats : undefined) || st?.summary?.stats;
                    const statsText = summaryStatsText(statsSource);
                    const folderStatsText = formatLanFolderStatsBrief(getLanFolderStatsForTask(t.id), {exactTimes: showExactTimes});
                    const folderStatusSnap = getLanFolderStatusSnapshot(t.id);
                    const folderStatusText = folderStatusSnap ? formatLanFolderStatusBrief(folderStatusSnap) : "暂无状态快照";
                    const needSummary = self._needSummaries?.[t.id];
                    const needText = needSummary ? formatLanSyncNeedBrief(needSummary) : "尚无待处理清单";
                    const detail = on ? `
                        <div class="syfe-odsync__detail">
                            <div class="syfe-odsync__kv"><span>本端</span><b title="${esc(rootScopeTitle(t))}">${esc(deviceLocalRoot(t))}</b></div>
                            <div class="syfe-odsync__kv"><span>文件夹健康</span><b data-folder-health-detail="${esc(t.id)}" title="${esc(healthIssue || healthInfo?.root || "尚未检查")}">${esc(healthDetailText)}</b></div>
                            <div class="syfe-odsync__kv"><span>对端</span><b title="${esc(peerLabelTitle(t, plugin))}">${esc(peerLabel(t, plugin))}</b></div>
                            <div class="syfe-odsync__kv"><span>对端地址</span><b title="${esc(peerAddr.title)}">${esc(peerAddr.text)}</b></div>
                            <div class="syfe-odsync__kv"><span>本机地址</span><b title="${esc(`手机/平板连这个地址；本机监听 0.0.0.0:${lanServerPort(t, plugin) || "?"}`)}">${esc(lanServerUrl(t, plugin) || "(本机服务未启动)")}</b></div>
                            <div class="syfe-odsync__kv"><span>共享根</span><b title="${esc(t.remoteRootId)}">${esc(t.remoteRootId)}</b></div>
                            <div class="syfe-odsync__kv"><span>方向</span><b>${esc(directionLabel(t.direction))}</b></div>
                            ${t.group ? `<div class="syfe-odsync__kv"><span>分组</span><b title="参考 FolderConfiguration.Group">${esc(t.group)}</b></div>` : ""}
                            ${statsText ? `<div class="syfe-odsync__kv"><span>同步统计</span><b title="参考 FolderSummary：扫描范围内本机/对端/需处理/已同步的文件数与总大小">${esc(statsText)}</b></div>` : ""}
                            <div class="syfe-odsync__kv"><span>文件统计</span><b data-folder-stats-detail="${esc(t.id)}" title="持久化的任务（文件夹）统计（参考 /rest/stats/folder）：最近扫描、最近同步、最近处理的文件（含删除标记）与失败次数">${esc(folderStatsText)}</b></div>
                            <div class="syfe-odsync__kv"><span>文件夹状态</span><b data-folder-status-brief="${esc(t.id)}" title="最近一次预览/同步记录的文件夹状态快照（参考 /rest/db/status 与 安卓端 FolderStatus）：本机/全局/需处理/已同步文件数、删除项、完成度、忽略规则、仅拉取未回传、失败项与监听异常">${esc(folderStatusText)}</b></div>
                            <div class="syfe-odsync__kv"><span>待处理清单</span><b data-need-brief="${esc(t.id)}" title="最近一次预览/同步保存的待处理项、对端还需与仅拉取本机变更清单（参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files）">${esc(needText)}</b></div>
                            <div class="syfe-odsync__kv"><span>会话流量</span><b data-net-stats-detail="1" title="本次插件运行会话内的局域网同步 HTTP 请求/响应流量（参考安卓端状态页的上传/下载速率与累计流量；不含临时收发）">${esc(netDetail)}</b></div>
                            <div class="syfe-odsync__kv"><span>运行状态</span><b data-runtime-detail="1" title="当前插件会话运行时长、进程内存占用与本机发现通道活跃数（参考 /rest/system/status 与 Android StatusFragment 的 uptime / RAM / announce server）">${esc(runtimeDetail)}</b></div>
                            <div class="syfe-odsync__kv"><span>服务监听</span><b data-server-status-detail="1" title="本机局域网同步服务端监听地址、已监听时长与最近错误（参考 /rest/system/status 的 connectionServiceStatus）">${esc(serverStatusDetail)}</b></div>
                            ${latestDialText ? `<div class="syfe-odsync__kv"><span>最近连接</span><b data-last-dial-detail="1" title="${esc(`最近连接尝试（参考 /rest/system/status 的 lastDialStatus）：${allDialTitle}`)}">${esc(latestDialText)}</b></div>` : ""}
                            <div class="syfe-odsync__kv"><span>上次</span><b>${esc(relativeTime(t.lastSyncTs, showExactTimes))}</b></div>
                            ${t.liveSync ? `<div class="syfe-odsync__kv"><span>实时通道</span><b data-watch-state="${esc(t.id)}" title="${esc([liveInfo?.remoteWsError || liveInfo?.remoteError || "", liveIssue?.title || ""].filter(Boolean).join("\n"))}">${esc(liveStateText(liveInfo))}${liveInfo?.remoteWsLastEventAt ? ` · 最近通知 ${esc(relativeTime(liveInfo.remoteWsLastEventAt, showExactTimes))}` : ""}</b></div>` : ""}
                            ${conditionSkip ? `<div class="syfe-odsync__kv"><span>条件跳过</span><b title="${esc(conditionSkip)}">${esc(conditionSkip)}</b></div>` : ""}
                            <div class="syfe-odsync__kv"><span>运行判定</span><b data-run-decision="${esc(t.id)}" title="${esc(`自动/实时同步当前判定（参考安卓端 RunConditionMonitor.getRunDecisionExplanation）：${runDecision}${conditionAllow ? `；命中条件：${conditionAllow}` : ""}`)}">${esc(runDecision)}</b></div>
                            ${t.liveSync && (liveInfo?.lastEventAt || liveInfo?.remoteWsLastEventAt) ? `<div class="syfe-odsync__kv"><span>最近触发</span><b title="${esc(liveInfo?.lastEventPath || "")}">${esc(relativeTime(Math.max(liveInfo?.lastEventAt || 0, liveInfo?.remoteWsLastEventAt || 0), showExactTimes))}${liveInfo?.lastEventPath ? ` · ${esc(liveInfo.lastEventPath)}` : " · 对端通知"}</b></div>` : ""}
                            ${self._plans?.[t.id] ? renderPlan(t, self._plans[t.id]) : `
                            <div class="syfe-odsync__actions">
                                ${busy
                                    ? `<button class="b3-button b3-button--text" data-pause="${esc(t.id)}">暂停</button>
                                       <button class="b3-button b3-button--text" data-cancel="${esc(t.id)}">取消</button>`
                                    : `<button class="b3-button b3-button--text" data-sync="${esc(t.id)}">${paused ? "继续同步" : "开始同步"}</button>
                                       ${paused ? `<button class="b3-button b3-button--text" data-cancel="${esc(t.id)}">取消</button>` : ""}`}
                                <button class="b3-button b3-button--text" data-preview="${esc(t.id)}"${busy ? " disabled" : ""}>计划同步…</button>
                                <button class="b3-button b3-button--text" data-history="${esc(t.id)}">同步记录…</button>
                                <button class="b3-button b3-button--text" data-detail-log="${esc(t.id)}">详细日志…</button>
                                <button class="b3-button b3-button--text" data-failed-items="${esc(t.id)}" title="查看该任务失败的文件、原因与次数，可只重试这些路径">失败项${failedCount ? ` (${failedCount})` : ""}…</button>
                                <button class="b3-button b3-button--text" data-folder-status="${esc(t.id)}" title="查看该任务最新的文件夹状态快照（参考 /rest/db/status 与 安卓端 FolderStatus）">文件夹状态…</button>
                                <button class="b3-button b3-button--text" data-need-items="${esc(t.id)}" title="查看该任务待处理项、对端还需与仅拉取本机变更清单（参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged）">待处理项…</button>
                                <button class="b3-button b3-button--text" data-file-index="${esc(t.id)}" title="浏览该任务的文件索引与单文件详情（参考 /rest/db/browse、/rest/db/file）：基线、待处理、失败项、历史版本与最近变更">文件索引…</button>
                                <button class="b3-button b3-button--text" data-ignore-rules="${esc(t.id)}" title="编辑本端根目录 .stignore 忽略规则并测试路径是否会被忽略（参考 /rest/db/ignores）">忽略规则…</button>
                                <button class="b3-button b3-button--text" data-ignored-deletes="${esc(t.id)}">已忽略删除…</button>
                                <button class="b3-button b3-button--text" data-edit="${esc(t.id)}">编辑任务…</button>
                            </div>
                            ${self._reports?.[t.id] && !shownSource.length ? `<pre class="syfe-odsync__report">${esc(self._reports[t.id])}</pre>` : ""}
                            ${shownSource.length ? `<div class="syfe-odsync__items" data-items="${esc(t.id)}">
                                <div class="syfe-odsync__itemhead">
                                    <span>${fromHistory ? "上轮" : "本轮"}条目 ${shownSource.length} 项 · 最新在前${fromHistory ? " · 来自同步历史" : ""}${shownSource.length > shownRows.length ? ` · 显示最近 ${shownRows.length} 项` : ""}</span>
                                    ${batchSkips.length && !drRunning ? `<span class="syfe-odsync__itembatch">
                                        <button class="syfe-odsync__quickbtn" data-skip-force-all="1" data-skip-task="${esc(t.id)}" title="对当前列出的全部跳过文件强制同步（绕过上限、排除规则和删除墓碑）">全部强制同步 (${batchSkips.length})</button>
                                        <button class="syfe-odsync__quickbtn" data-skip-ignore-all="1" data-skip-task="${esc(t.id)}" title="把当前列出的全部跳过文件加入任务排除规则">全部忽略</button>
                                    </span>` : ""}
                                </div>
                                ${shownRows.map(r => {
                                    const actionable = r.cls === "skip" || r.cls === "err" || r.cls === "warn" || r.cls === "verify";
                                    return `<div class="syfe-odsync__item syfe-odsync__item--${r.cls}${r.reason ? " syfe-odsync__item--reason" : ""}">
                                    <div class="syfe-odsync__itemtop">
                                        <svg><use xlink:href="${r.icon}"></use></svg>
                                        <span class="syfe-odsync__itemlabel">${esc(r.label)}</span>
                                        ${r.reason ? `<span class="syfe-odsync__itemcat">${esc(lanSkipCategoryLabel(lanSkipCategory(r.reason)))}</span>` : ""}
                                        ${r.size ? `<span class="syfe-odsync__itemsize">${esc(r.size)}</span>` : ""}
                                        <span class="fn__flex-1"></span>
                                        ${r.cls === "skip" && !drRunning ? `<span class="syfe-odsync__itemquick">
                                            <button class="syfe-odsync__quickbtn" data-item-force="1" data-path="${esc(r.path)}" title="强制同步此文件（绕过上限、排除规则和删除墓碑）">强制同步</button>
                                            <button class="syfe-odsync__quickbtn" data-item-ignore="1" data-path="${esc(r.path)}" title="把此文件加入任务排除规则，之后不再同步">忽略</button>
                                        </span>` : ""}
                                        ${actionable ? `<span class="syfe-odsync__itemhandle" data-item-menu="1" data-path="${esc(r.path)}" data-label="${esc(r.label)}" data-reason="${esc(r.reason || "")}" title="单独处理这一项"><svg><use xlink:href="#iconMore"></use></svg></span>` : ""}
                                    </div>
                                    <div class="syfe-odsync__itempath" title="${esc(r.path)}">${esc(r.path)}</div>
                                    ${r.reason ? `<div class="syfe-odsync__itemreason" title="${esc(r.reason)}">原因：${esc(r.reason)}</div>` : ""}
                                </div>`;
                                }).join("")}
                                ${!drRunning && shownSource.length > shownRows.length ? `<div class="syfe-odsync__planempty">仅显示最近 ${shownRows.length} 项，其余 ${shownSource.length - shownRows.length} 项${fromHistory ? "可在「同步记录…」里查看" : "见详细日志"}</div>` : ""}
                            </div>` : ""}`}
                        </div>` : "";
                    return `
                    <div class="syfe-odsync__row${on ? " syfe-odsync__row--on" : ""}" data-id="${esc(t.id)}">
                        <div class="syfe-odsync__head">
                            <span class="syfe-odsync__dot syfe-odsync__dot--${finalDotShown}"></span>
                            <span class="syfe-odsync__name" title="${esc(t.name || t.id)}">${esc(t.name || t.id)}</span>
                            ${badges.join("")}
                            <span class="syfe-odsync__hist" data-history="${esc(t.id)}" title="同步历史记录（每次同步的时间、结果、推送/拉取/跳过与失败原因）">
                                <svg><use xlink:href="#iconHistory"></use></svg>
                            </span>
                            <span class="syfe-odsync__run" data-run="${esc(t.id)}" title="${busy ? "同步中" : paused ? "继续同步" : "开始同步"}">
                                <svg><use xlink:href="#iconPlay"></use></svg>
                            </span>
                        </div>
                        <div class="syfe-odsync__sub" title="${esc(peerLabelTitle(t, plugin))}">${esc(peerLabel(t, plugin))}${peerIp(t) ? ` ${esc(peerIp(t))}` : ""} ⇄ 本机 ${esc(lanServerUrl(t, plugin) || "—")} · ${esc(relativeTime(t.lastSyncTs, showExactTimes))}</div>
                        <div class="syfe-odsync__state${finalStateTone ? ` syfe-odsync__state--${finalStateTone}` : ""}">${esc(finalStateText)}</div>
                        ${detail}
                    </div>`;
                }).join("");
                scrollEl.scrollTop = keepTop;
                const box = listEl.querySelector(".syfe-odsync__items") as HTMLElement | null;
                if (box) box.scrollTop = stickTop ? 0 : prevBoxTop;
            };

            const scheduleRender = (): void => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "render").scheduleRender) return;
                if (self._renderTimer) return;
                self._renderTimer = window.setTimeout(() => {
                    self._renderTimer = undefined;
                    render();
                }, 80);
            };

            /** 读取各任务持久化的失败项数量（daemon 同步写盘后在下一轮刷新读回） */
            let lastFailedRefreshAt = 0;
            const refreshFailedCounts = async (): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "failed-after-fetch").proceed) return;
                lastFailedRefreshAt = Date.now();
                try {
                    const items = await listLanFailedItems(plugin as any);
                    const afterFetch = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "failed-after-fetch");
                    if (!afterFetch.applyUi) return;
                    const counts: Record<string, number> = {};
                    for (const item of items) counts[item.taskId] = (counts[item.taskId] || 0) + 1;
                    const prev = self._failedCounts || {};
                    const changed = Object.keys(prev).length !== Object.keys(counts).length
                        || Object.keys(counts).some(id => prev[id] !== counts[id]);
                    if (afterFetch.mutateState) self._failedCounts = counts;
                    if (changed && afterFetch.scheduleRender) scheduleRender();
                } catch { /* 读不到失败项不影响面板其它内容 */ }
            };
            let lastNeedRefreshAt = 0;
            const refreshNeedSummaries = async (): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "need-after-fetch").proceed) return;
                lastNeedRefreshAt = Date.now();
                try {
                    const next = await getLanSyncNeedSummaries(plugin as any);
                    const afterFetch = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "need-after-fetch");
                    if (!afterFetch.applyUi) return;
                    const prev = self._needSummaries || {};
                    const changed = JSON.stringify(prev) !== JSON.stringify(next);
                    if (afterFetch.mutateState) self._needSummaries = next;
                    if (changed && afterFetch.scheduleRender) scheduleRender();
                } catch { /* 读不到待处理清单不影响面板其它内容 */ }
            };

            const saveLastSync = async (id: string): Promise<void> => {
                const fresh = tasksNow();
                const hit = fresh.find(t => t.id === id);
                if (!hit) return;
                hit.lastSyncTs = Date.now();
                await saveLanSyncTasks(plugin, fresh);
            };

            const runOne = async (id: string, silent = false): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const task = tasksNow().find(t => t.id === id);
                if (!task) return;
                if (isLanTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return;
                }
                self._busy = true;
                delete self._reports?.[id];
                delete self._plans?.[id];
                scheduleRender();
                try {
                    const report = await runLanSync(plugin, task, false, () => scheduleRender(), {trigger: "manual"});
                    const paused = getLanSyncState(id)?.phase === "paused";
                    const outcome = report.cancelled ? (paused ? "paused" as const : "cancelled" as const) : undefined;
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (after.applyUi) self._reports = {...self._reports, [id]: formatReport(report, outcome)};
                    if (!report.cancelled) await saveLastSync(id);
                    const toastAfter = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (!silent && toastAfter.toast) {
                        if (report.cancelled) {
                            showMessage(paused
                                ? `同步已暂停:已完成推送 ${report.pushed.length} · 拉取 ${report.pulled.length}`
                                : `同步已取消:已完成推送 ${report.pushed.length} · 拉取 ${report.pulled.length}`,
                            5000, "info");
                        } else {
                            showMessage(`同步完成:推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${report.conflicts.length + report.conflictCopies.length ? ` · 冲突 ${report.conflicts.length + report.conflictCopies.length}` : ""}`, 5000, "info");
                        }
                    }
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (after.applyUi) self._reports = {...self._reports, [id]: `失败: ${msg}`};
                    if (!silent && after.toast) showMessage(`同步失败:${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                    // 同步结束（无论成功/失败）立刻重检文件夹健康，徽标/状态行无需等下一轮自动轮询
                    void refreshLanFolderHealth(plugin as any, {force: true}).catch(() => undefined);
                }
            };

            const previewOne = async (id: string, silent = false): Promise<boolean> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return false;
                if (self._busy) {
                    if (!silent) showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return false;
                }
                const task = tasksNow().find(t => t.id === id);
                if (!task) return false;
                if (isLanTaskRunning(id)) {
                    if (!silent) showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return false;
                }
                self._busy = true;
                delete self._reports?.[id];
                self._plans = {...self._plans, [id]: {report: {pushed: [], pulled: [], deletedRemote: [], remoteDeleted: [], deletedLocal: [], conflicts: [], conflictCopies: [], skipped: [], plan: []}, choices: {}, selected: new Set(), message: "正在扫描…"}};
                self._selected = id;
                scheduleRender();
                let ok = false;
                try {
                    const report = await previewLanSync(plugin, task, msg => {
                        const p = self._plans?.[id];
                        if (p) p.message = msg;
                        scheduleRender();
                    });
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (!after.applyUi) return false;
                    self._plans = {...self._plans, [id]: {report, choices: {}, selected: new Set(report.plan.filter(i => i.kind !== "skip").map(i => i.path))}};
                    ok = true;
                    if (!silent && after.toast) showMessage(report.cancelled ? "计划生成已取消" : `计划已生成:共 ${report.plan.length} 项(未修改任何文件)`, 3000, "info");
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (after.applyUi) {
                        delete self._plans?.[id];
                        self._reports = {...self._reports, [id]: `计划生成失败: ${msg}`};
                    }
                    if (!silent && after.toast) showMessage(`计划生成失败:${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                }
                return ok;
            };

            /** 全部重扫（参考 Syncthing Android「Rescan All」）：逐任务重新扫描本地与对端并生成计划，不修改任何文件。 */
            const rescanAll = async (): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const allTasks = tasksNow();
                if (!allTasks.length) {
                    showMessage("还没有局域网同步任务", 2500, "info");
                    return;
                }
                const runnable = allTasks.filter(t => !isLanTaskRunning(t.id));
                if (!runnable.length) {
                    showMessage("所有同步任务正在运行,请稍候", 2500, "info");
                    return;
                }
                const keepSelected = self._selected || "";
                let ok = 0;
                let failed = 0;
                let totalItems = 0;
                for (const task of runnable) {
                    const success = await previewOne(task.id, true);
                    if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "loop").proceed) break;
                    if (success) {
                        ok += 1;
                        totalItems += self._plans?.[task.id]?.report.plan?.length || 0;
                    } else {
                        failed += 1;
                    }
                }
                const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                if (!after.applyUi) return;
                if (keepSelected && allTasks.some(t => t.id === keepSelected)) self._selected = keepSelected;
                scheduleRender();
                if (!after.toast) return;
                const skipped = allTasks.length - runnable.length;
                const tail = `${skipped ? `;跳过 ${skipped} 个正在运行的任务` : ""}${failed ? `;失败 ${failed} 个:${runnable.filter(t => !self._plans?.[t.id] && String(self._reports?.[t.id] || "").startsWith("计划生成失败")).map(t => t.name || t.id).join("、")}` : ""}`;
                showMessage(`全部重扫完成:${ok} 个任务已生成计划,共 ${totalItems} 项${tail}`, 5500, failed ? "error" : "info");
            };

            const executePlan = async (id: string): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                const p = self._plans?.[id];
                const task = tasksNow().find(t => t.id === id);
                if (!p || !task) return;
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                if (isLanTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return;
                }
                self._busy = true;
                p.message = "开始执行…";
                const execChoices: Record<string, SyncPlanChoice> = {...p.choices};
                for (const it of p.report.plan) {
                    if (it.kind !== "skip" && !p.selected.has(it.path)) execChoices[it.path] = "skip";
                }
                scheduleRender();
                try {
                    const report = await runLanSync(plugin, task, false, msg => {
                        const cur = self._plans?.[id];
                        if (cur) cur.message = msg;
                        scheduleRender();
                    }, {choices: execChoices, trigger: "plan"});
                    const paused = getLanSyncState(id)?.phase === "paused";
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (after.applyUi) {
                        if (report.cancelled) {
                            const cur = self._plans?.[id];
                            if (cur) cur.message = paused ? "已暂停,可继续执行" : "已取消,可重新执行";
                            self._reports = {...self._reports, [id]: formatReport(report, paused ? "paused" : "cancelled")};
                        } else {
                            self._reports = {...self._reports, [id]: formatReport(report)};
                            delete self._plans?.[id];
                        }
                    }
                    if (!report.cancelled) await saveLastSync(id);
                    if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").toast) return;
                    const extra = report.deletedLocal.length ? ` · 删本机 ${report.deletedLocal.length}` : "";
                    showMessage(report.cancelled
                        ? `${paused ? "同步已暂停" : "同步已取消"}:已完成推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${extra}`
                        : `同步完成:推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${extra}${report.conflicts.length + report.conflictCopies.length ? ` · 冲突 ${report.conflicts.length + report.conflictCopies.length}` : ""}`,
                    5000, "info");
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (after.applyUi) {
                        const cur = self._plans?.[id];
                        if (cur) cur.message = `执行失败: ${msg}`;
                    }
                    if (after.toast) showMessage(`同步失败:${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                }
            };

            const runAll = async (): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const ids = tasksNow().filter(t => !isLanTaskRunning(t.id)).map(t => t.id);
                if (!ids.length) {
                    showMessage("没有可同步的任务", 2500, "info");
                    return;
                }
                for (const id of ids) {
                    await runOne(id, true);
                    if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "loop").proceed) return;
                }
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").toast) return;
                showMessage("全部同步完成", 3000, "info");
            };

            // 参考 Syncthing Web GUI setAllFoldersPause：全部暂停/继续所有任务并持久化 paused 标记
            const setAllPaused = async (paused: boolean): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                const tasks = tasksNow();
                if (!tasks.length) {
                    showMessage("还没有局域网同步任务", 2500, "info");
                    return;
                }
                let stopped = 0;
                if (paused) {
                    for (const task of tasks) {
                        if (isLanTaskRunning(task.id)) {
                            pauseLanSyncTask(task.id);
                            stopped++;
                        }
                    }
                }
                const res = await setAllLanSyncTasksPaused(plugin as any, paused);
                startLanSyncLiveSync(plugin as any);
                const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                if (!after.applyUi) return;
                scheduleRender();
                if (!after.toast) return;
                showMessage(paused
                    ? `已全部暂停 ${res.total} 个同步任务${stopped ? `（其中 ${stopped} 个运行中任务已暂停）` : ""}`
                    : `已全部继续 ${res.total} 个同步任务`, 3500, "info");
            };

            const copyText = async (text: string, ok: string): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "toast").proceed) return;
                try {
                    await navigator.clipboard.writeText(text);
                    if (lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "toast").toast) showMessage(ok, 2200, "info");
                } catch {
                    if (lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "toast").toast) showMessage("复制失败，请手动选择文本", 3000, "error");
                }
            };

            // 强制同步一条或一批跳过文件:引擎按 onlyPaths 限定范围,并绕过任务规则/单文件上限/墓碑;
            // 其他路径的基线原样保留。
            const forcePaths = async (id: string, paths: string[]): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                const task = tasksNow().find(t => t.id === id);
                if (!task) return;
                const clean = Array.from(new Set((paths || [])
                    .map(p => String(p || "").replace(/\\/g, "/").trim())
                    .filter(Boolean)));
                if (!clean.length) return;
                if (self._busy || isLanTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步，请稍候`, 2500, "info");
                    return;
                }
                self._busy = true;
                self._selected = id;
                recentlyIgnored.delete(id);
                scheduleRender();
                try {
                    const report = await runLanSync(plugin, task, false, msg => {
                        const cur = self._daemon?.[id];
                        if (cur) cur.progress = msg;
                        scheduleRender();
                    }, {trigger: "manual", onlyPaths: clean, forcePaths: clean});
                    const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                    if (after.applyUi) self._reports = {...self._reports, [id]: formatReport(report)};
                    if (!report.cancelled) await saveLastSync(id);
                    if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").toast) return;
                    const succeeded = clean.filter(p => report.pushed.includes(p) || report.pulled.includes(p));
                    const still = normalizeSkipDetails(report).filter(d => clean.includes(d.rel));
                    if (clean.length === 1) {
                        const path = clean[0];
                        const hit = still.find(d => d.rel === path);
                        showMessage(succeeded.includes(path)
                            ? `强制同步完成：${path}`
                            : hit
                                ? `强制同步后仍跳过：${hit.reason || "原因未记录"}`
                                : `强制同步完成：${path} 本轮没有变化`,
                        6000, hit ? "error" : "info");
                    } else {
                        showMessage(`强制同步完成：成功 ${succeeded.length}/${clean.length}${still.length ? `，仍跳过 ${still.length}` : ""}`,
                            7000, still.length ? "error" : "info");
                    }
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    if (lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").toast) showMessage(`强制同步失败：${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                }
            };

            // 忽略一条或一批:写进任务黑名单(正则),下一轮不再扫描/传输。
            const ignorePaths = async (id: string, paths: string[]): Promise<void> => {
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await").proceed) return;
                const clean = Array.from(new Set((paths || [])
                    .map(p => String(p || "").replace(/\\/g, "/").trim())
                    .filter(Boolean)));
                if (!clean.length) return;
                const tasks = tasksNow();
                const task = tasks.find(t => t.id === id);
                if (!task) return;
                const lines = String(task.excludeRules || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                for (const path of clean) {
                    const pattern = `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
                    if (!lines.includes(pattern)) lines.push(pattern);
                }
                task.excludeRules = lines.join("\n");
                await saveLanSyncTasks(plugin, tasks);
                const after = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "after-await");
                if (!after.applyUi) return;
                let ignored = recentlyIgnored.get(id);
                if (!ignored) {
                    ignored = new Set<string>();
                    recentlyIgnored.set(id, ignored);
                }
                for (const path of clean) ignored.add(path);
                if (!after.toast) return;
                showMessage(clean.length === 1
                    ? `已忽略：${clean[0]}\n之后可在「编辑任务 → 排除规则」里删除这一行`
                    : `已忽略 ${clean.length} 个文件\n之后可在「编辑任务 → 排除规则」里删除对应行`,
                5000, "info");
                render();
            };

            const openItemMenu = (id: string, path: string, label: string, reason: string, anchor: HTMLElement): void => {
                const task = tasksNow().find(t => t.id === id);
                if (!task) return;
                const menu = new Menu();
                menu.addItem({
                    icon: "iconRefresh",
                    label: "强制同步此文件（忽略上限/规则，只同步这一项）",
                    click: () => void forcePaths(id, [path]),
                });
                menu.addItem({
                    icon: "iconClose",
                    label: "忽略此文件（加入排除规则）",
                    click: () => void ignorePaths(id, [path]),
                });
                menu.addItem({
                    icon: "iconCopy",
                    label: "复制完整路径",
                    click: () => void copyText(path, "路径已复制"),
                });
                if (reason) {
                    menu.addItem({
                        icon: "iconInfo",
                        label: `复制原因（${lanSkipCategoryLabel(lanSkipCategory(reason))}）`,
                        click: () => void copyText(reason, "原因已复制"),
                    });
                }
                if (!isMobileFrontend()) {
                    menu.addSeparator();
                    menu.addItem({
                        icon: "iconOpen",
                        label: "用系统默认应用打开本端文件",
                        click: () => {
                            const root = deviceLocalRoot(task);
                            const abs = `${root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`;
                            void openWithExternalApp(abs).catch(e => {
                    if (lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "toast").toast) showMessage(`打开失败：${(e as Error)?.message || e}`, 4000, "error");
                });
                        },
                    });
                }
                menu.addSeparator();
                menu.addItem({
                    icon: "iconList",
                    label: "打开详细日志",
                    click: () => openLanDetailLogTab(plugin as any, id),
                });
                const rect = anchor.getBoundingClientRect();
                menu.open({x: Math.max(8, Math.min(rect.left, window.innerWidth - 230)), y: rect.bottom + 4});
            };

            const clickHandler = (e: MouseEvent): void => {
                const target = e.target as HTMLElement;
                const forceOneEl = target.closest("[data-item-force]") as HTMLElement | null;
                if (forceOneEl) {
                    e.stopPropagation();
                    const taskId = String((forceOneEl.closest(".syfe-odsync__row") as HTMLElement | null)?.dataset.id || "");
                    const path = String(forceOneEl.dataset.path || "");
                    if (taskId && path) void forcePaths(taskId, [path]);
                    return;
                }
                const ignoreOneEl = target.closest("[data-item-ignore]") as HTMLElement | null;
                if (ignoreOneEl) {
                    e.stopPropagation();
                    const taskId = String((ignoreOneEl.closest(".syfe-odsync__row") as HTMLElement | null)?.dataset.id || "");
                    const path = String(ignoreOneEl.dataset.path || "");
                    if (taskId && path) void ignorePaths(taskId, [path]);
                    return;
                }
                const bulkForceEl = target.closest("[data-skip-force-all]") as HTMLElement | null;
                if (bulkForceEl) {
                    e.stopPropagation();
                    const taskId = String(bulkForceEl.dataset.skipTask || (bulkForceEl.closest(".syfe-odsync__row") as HTMLElement | null)?.dataset.id || "");
                    const paths = taskId ? (bulkSkipPaths.get(taskId) || []) : [];
                    if (taskId && paths.length) void forcePaths(taskId, paths);
                    return;
                }
                const bulkIgnoreEl = target.closest("[data-skip-ignore-all]") as HTMLElement | null;
                if (bulkIgnoreEl) {
                    e.stopPropagation();
                    const taskId = String(bulkIgnoreEl.dataset.skipTask || (bulkIgnoreEl.closest(".syfe-odsync__row") as HTMLElement | null)?.dataset.id || "");
                    const paths = taskId ? (bulkSkipPaths.get(taskId) || []) : [];
                    if (taskId && paths.length) void ignorePaths(taskId, paths);
                    return;
                }
                const itemMenuEl = target.closest("[data-item-menu]") as HTMLElement | null;
                if (itemMenuEl) {
                    e.stopPropagation();
                    const taskRow = itemMenuEl.closest(".syfe-odsync__row") as HTMLElement | null;
                    const taskId = String(taskRow?.dataset.id || "");
                    const path = String(itemMenuEl.dataset.path || "");
                    if (taskId && path) {
                        openItemMenu(taskId, path, String(itemMenuEl.dataset.label || ""), String(itemMenuEl.dataset.reason || ""), itemMenuEl);
                    }
                    return;
                }
                const planRow = target.closest(".syfe-odsync__row") as HTMLElement | null;
                const planId = String(planRow?.dataset.id || self._selected || "");
                const plan = planId ? self._plans?.[planId] : undefined;
                const choiceEl = target.closest("[data-plan-choice]") as HTMLElement | null;
                if (choiceEl && plan) {
                    e.stopPropagation();
                    const path = String(choiceEl.dataset.planChoice || "");
                    const choice = String(choiceEl.dataset.choice || "") as SyncPlanChoice;
                    if (!path) return;
                    if (plan.choices[path] === choice) delete plan.choices[path];
                    else plan.choices[path] = choice;
                    if (choice === "skip") plan.selected.delete(path);
                    else plan.selected.add(path);
                    render();
                    return;
                }
                const toggleEl = target.closest("[data-plan-toggle]") as HTMLElement | null;
                if (toggleEl && plan) {
                    e.stopPropagation();
                    const path = String(toggleEl.dataset.planToggle || "");
                    if (!path) return;
                    if (plan.choices[path] === "skip") {
                        delete plan.choices[path];
                        plan.selected.add(path);
                    } else {
                        plan.choices[path] = "skip";
                        plan.selected.delete(path);
                    }
                    render();
                    return;
                }
                const batchEl = target.closest("[data-plan-batch]") as HTMLElement | null;
                if (batchEl && plan) {
                    e.stopPropagation();
                    const mode = batchEl.dataset.planBatch;
                    if (mode === "reset") {
                        plan.choices = {};
                        plan.selected = new Set(plan.report.plan.filter(i => i.kind !== "skip").map(i => i.path));
                    } else {
                        const choice = mode === "conflictSkip" ? "skip" : mode === "conflictRemote" ? "keepRemote" : mode === "conflictBoth" ? "keepBoth" : "keepLocal";
                        for (const it of plan.report.plan) {
                            if (it.kind !== "conflict") continue;
                            plan.choices[it.path] = choice;
                            if (choice === "skip") plan.selected.delete(it.path);
                            else plan.selected.add(it.path);
                        }
                    }
                    render();
                    return;
                }
                const planRunEl = target.closest("[data-plan-run]") as HTMLElement | null;
                if (planRunEl) {
                    e.stopPropagation();
                    void executePlan(String(planRunEl.dataset.planRun || ""));
                    return;
                }
                const planPauseEl = target.closest("[data-plan-pause]") as HTMLElement | null;
                if (planPauseEl) {
                    e.stopPropagation();
                    const id = String(planPauseEl.dataset.planPause || "");
                    if (!pauseLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const planCancelEl = target.closest("[data-plan-cancel]") as HTMLElement | null;
                if (planCancelEl) {
                    e.stopPropagation();
                    const id = String(planCancelEl.dataset.planCancel || "");
                    if (!cancelLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const planCloseEl = target.closest("[data-plan-close]") as HTMLElement | null;
                if (planCloseEl) {
                    e.stopPropagation();
                    if (self._busy) return;
                    delete self._plans?.[String(planCloseEl.dataset.planClose || "")];
                    render();
                    return;
                }
                const runEl = target.closest("[data-run]") as HTMLElement | null;
                if (runEl) {
                    e.stopPropagation();
                    void runOne(String(runEl.dataset.run || ""));
                    return;
                }
                const pauseEl = target.closest("[data-pause]") as HTMLElement | null;
                if (pauseEl) {
                    e.stopPropagation();
                    const id = String(pauseEl.dataset.pause || "");
                    if (!pauseLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const cancelEl = target.closest("[data-cancel]") as HTMLElement | null;
                if (cancelEl) {
                    e.stopPropagation();
                    const id = String(cancelEl.dataset.cancel || "");
                    if (!cancelLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const syncEl = target.closest("[data-sync]") as HTMLElement | null;
                if (syncEl) {
                    void runOne(String(syncEl.dataset.sync || ""));
                    return;
                }
                const previewEl = target.closest("[data-preview]") as HTMLElement | null;
                if (previewEl) {
                    void previewOne(String(previewEl.dataset.preview || ""));
                    return;
                }
                const historyEl = target.closest("[data-history]") as HTMLElement | null;
                if (historyEl) {
                    const task = tasksNow().find(t => t.id === String(historyEl.dataset.history || ""));
                    if (task) openLanSyncHistoryDialog(plugin, task);
                    return;
                }
                const detailLogEl = target.closest("[data-detail-log]") as HTMLElement | null;
                if (detailLogEl) {
                    openLanDetailLogTab(plugin as any, String(detailLogEl.dataset.detailLog || ""));
                    return;
                }
                const failedItemsEl = target.closest("[data-failed-items]") as HTMLElement | null;
                if (failedItemsEl) {
                    openLanFailedItemsDialog(plugin as any, String(failedItemsEl.dataset.failedItems || ""), () => {
                        void refreshFailedCounts();
                    });
                    return;
                }
                const folderStatusEl = target.closest("[data-folder-status]") as HTMLElement | null;
                if (folderStatusEl) {
                    openLanFolderStatusDialog(plugin as any, String(folderStatusEl.dataset.folderStatus || ""));
                    return;
                }
                const needItemsEl = target.closest("[data-need-items]") as HTMLElement | null;
                if (needItemsEl) {
                    openLanNeedDialog(plugin as any, String(needItemsEl.dataset.needItems || ""));
                    window.setTimeout(() => { void refreshNeedSummaries(); }, 500);
                    return;
                }
                const fileIndexEl = target.closest("[data-file-index]") as HTMLElement | null;
                if (fileIndexEl) {
                    openLanFileIndexDialog(plugin as any, String(fileIndexEl.dataset.fileIndex || ""));
                    return;
                }
                const ignoreRulesEl = target.closest("[data-ignore-rules]") as HTMLElement | null;
                if (ignoreRulesEl) {
                    openLanFolderIgnoresDialog(plugin as any, String(ignoreRulesEl.dataset.ignoreRules || ""));
                    return;
                }
                const ignoredDeletesEl = target.closest("[data-ignored-deletes]") as HTMLElement | null;
                if (ignoredDeletesEl) {
                    openLanIgnoredDeletesDialog(plugin as any, String(ignoredDeletesEl.dataset.ignoredDeletes || ""));
                    return;
                }
                const editEl = target.closest("[data-edit]") as HTMLElement | null;
                if (editEl) {
                    openLanSyncDialog(plugin as any);
                    return;
                }
                const actionEl = target.closest("[data-action]") as HTMLElement | null;
                if (actionEl) {
                    const action = actionEl.dataset.action;
                    if (action === "sync-all") void runAll();
                    else if (action === "rescan-all") void rescanAll();
                    else if (action === "pause-all") void setAllPaused(true);
                    else if (action === "resume-all") void setAllPaused(false);
                    else if (action === "temp") openLanTempDialog(plugin as any);
                    else if (action === "send") openLanSendDialog(plugin as any);
                    else if (action === "roots") openLanSyncRootsDialog(plugin as any);
                    else if (action === "refresh") render();
                    else if (action === "events") openLanSyncEventsDialog();
                    else if (action === "recent-changes") openLanSyncRecentChangesDialog(plugin as any);
                    else if (action === "detail-log") openLanDetailLogTab(plugin as any);
                    else if (action === "unsynced") openLanUnsyncedDialog(plugin as any, id => {
                        self._selected = id;
                        if (!self._plans?.[id]) void previewOne(id);
                        else render();
                    });
                    else if (action === "failed-items") openLanFailedItemsDialog(plugin as any, undefined, () => {
                        void refreshFailedCounts();
                    });
                    else if (action === "ignore-rules") openLanFolderIgnoresDialog(plugin as any, self._selected || undefined);
                    else if (action === "ignored-deletes") openLanIgnoredDeletesDialog(plugin as any);
                    else if (action === "diagnostics") openLanSyncDiagnosticsDialog(plugin as any);
                    else if (action === "recovery") openOdRecoveryDialog(plugin as any);
                    else if (action === "manage") openLanSyncDialog(plugin as any);
                    else if (action === "links") openLanLinksDialog(plugin as any);
                    else if (action === "new") openLanSyncDialog(plugin as any);
                    return;
                }
                const row = target.closest(".syfe-odsync__row") as HTMLElement | null;
                if (row && !target.closest(".syfe-odsync__detail")) {
                    const id = String(row.dataset.id || "");
                    self._selected = self._selected === id ? "" : id;
                    render();
                }
            };
            this._clickHandler = clickHandler;
            this.element.addEventListener("click", clickHandler);

            let linkSwitchSeq = 0;
            let linkSaveChain: Promise<void> = Promise.resolve();
            const changeHandler = (e: Event): void => {
                const input = e.target as HTMLInputElement;
                // 顶部「连接方式」下拉:切换即持久化并立即重连,不需要进设置页
                if (input && input.tagName === "SELECT" && input.dataset.linkSelect) {
                    const store = parseLanLinks(plugin.config?.lanLinks);
                    if (!store.links.some(l => l.id === input.value)) return;
                    store.activeId = input.value;
                    const linkName = store.links.find(l => l.id === store.activeId)?.name || "";
                    const seq = ++linkSwitchSeq;
                    // 0.6.1031：保存串行化并按选择序号只应用最新一次，面板销毁后不再写界面/提示，但最新选择已保存成功仍应用运行态
                    linkSaveChain = linkSaveChain.then(async () => {
                        const start = lanSyncDockLinkSelectLifecyclePlan(self._destroyed === true || !hostAttached(), "start", seq === linkSwitchSeq);
                        if (!start.proceed) return;
                        let saved = false;
                        let errMsg = "";
                        try {
                            await saveLanLinks(plugin as any, store);
                            saved = true;
                        } catch (e) {
                            errMsg = String((e as Error)?.message || e);
                        }
                        const after = lanSyncDockLinkSelectLifecyclePlan(self._destroyed === true || !hostAttached(), saved ? "save-ok" : "save-error", seq === linkSwitchSeq);
                        if (after.applyLink) {
                            try {
                                await (plugin as any).applyLanLinkChange?.();
                            } catch (e) {
                                const fail = lanSyncDockLinkSelectLifecyclePlan(self._destroyed === true || !hostAttached(), "save-error", seq === linkSwitchSeq);
                                if (fail.toastError) showMessage(`应用新连接方式失败：${String((e as Error)?.message || e)}`, 5000, "error");
                                if (fail.applyUi) scheduleRender();
                                return;
                            }
                        }
                        if (after.toast) showMessage(`已切换到「${linkName}」`, 2500, "info");
                        else if (after.toastError) showMessage(`切换连接方式失败：${errMsg || "未知错误"}`, 5000, "error");
                        if (after.applyUi) scheduleRender();
                    }).catch(() => undefined);
                    return;
                }
                if (!input || input.tagName !== "INPUT" || input.type !== "checkbox") return;
                const planRow = input.closest(".syfe-odsync__row") as HTMLElement | null;
                const planId = String(planRow?.dataset.id || self._selected || "");
                const plan = planId ? self._plans?.[planId] : undefined;
                if (!plan) return;
                if (input.dataset.planAll) {
                    plan.selected = input.checked
                        ? new Set(plan.report.plan.filter(i => i.kind !== "skip").map(i => i.path))
                        : new Set();
                    render();
                    return;
                }
                const path = String(input.dataset.planCheck || "");
                if (!path) return;
                if (input.checked) plan.selected.add(path);
                else plan.selected.delete(path);
                render();
            };
            this._changeHandler = changeHandler;
            this.element.addEventListener("change", changeHandler);

            const stateHandler = (): void => scheduleRender();
            this._stateHandler = stateHandler;
            window.addEventListener(LAN_SYNC_STATE_EVENT, stateHandler);

            const healthHandler = (): void => {
                self._health = getLanFolderHealthStates();
                scheduleRender();
            };
            this._healthHandler = healthHandler;
            this._health = getLanFolderHealthStates();
            window.addEventListener(LAN_SYNC_HEALTH_EVENT, healthHandler);
            const completionHandler = (): void => scheduleRender();
            this._completionHandler = completionHandler;
            window.addEventListener(LAN_COMPLETION_EVENT, completionHandler);

            const storageHandler = (e: StorageEvent): void => {
                if (!e.key || e.key === LAN_SYNC_STATE_KEY) {
                    reloadLanSyncStates();
                    scheduleRender();
                } else if (e.key === LAN_SYNC_HEALTH_KEY || !e.key) {
                    self._health = getLanFolderHealthStates();
                    scheduleRender();
                } else if (/lanSyncTasks|config/i.test(e.key)) {
                    scheduleRender();
                }
            };
            this._storageHandler = storageHandler;
            window.addEventListener("storage", storageHandler);

            this._timer = window.setInterval(() => {
                // 0.6.1015：面板销毁后不再发起轮询或安排重绘。
                if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "poll-start").proceed) return;
                // 面板折叠/切走时跳过轮询；部分布局下 position:fixed 面板 offsetParent 为 null，但仍有可见矩形，不能据此判定隐藏。
                if (!self.element || !self.element.getClientRects().length) return;
                // 手机面板可见时主动拉一次对端同步进度/完成态,不依赖后台定时器是否被节流。
                requestLanSyncAgentProgressRefresh();
                if (Date.now() - lastFailedRefreshAt >= 8000) void refreshFailedCounts();
                if (Date.now() - lastNeedRefreshAt >= 8000) void refreshNeedSummaries();
                // 引擎在后台进程里跑:这里顺带把 daemon 的真实运行态拉回来,
                // 否则界面会一直停在「扫描…」或刷新后误报「上次同步被中断」。
                void (async () => {
                    try {
                        const tasks = tasksNow();
                        const out: Record<string, {progress?: string; done?: boolean; error?: string; report?: any; at: number}> = {...(self._daemon || {})};
                        let changed = false;
                        for (const t of tasks) {
                            const r = await fetchLanDaemonRun(plugin, t.id);
                            const afterFetch = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "poll-after-fetch");
                            if (!afterFetch.proceed) return;
                            if (!r) {
                                // daemon 里没有这个任务的运行记录:清掉界面上的假「同步中」
                                if (afterFetch.mutateState && markStaleLanRunning(t.id, Number(t.lastSyncTs) || 0)) changed = true;
                                continue;
                            }
                            const prev = out[t.id];
                            if (!prev || prev.progress !== r.progress || prev.done !== r.done || prev.error !== r.error) {
                                out[t.id] = {...r, at: Date.now()};
                                changed = true;
                            }
                        }
                        const afterFetch = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "poll-after-fetch");
                        if (afterFetch.breakLoop) return;
                        if (changed && afterFetch.applyUi) {
                            if (afterFetch.mutateState) self._daemon = out;
                            if (afterFetch.scheduleRender) scheduleRender();
                        }
                    } catch { /* 拉不到就按缓存渲染 */ }
                })();
                scheduleRender();
            }, 3000);

            void refreshFailedCounts();
            void refreshNeedSummaries();

            // 用同步历史回显「上轮条目」:重启后不必等下一次同步才能处理跳过项。
            void (async () => {
                try {
                    if (!lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "history-after-fetch").proceed) return;
                    const runs = await listLanSyncRuns(plugin as any);
                    const afterFetch = lanSyncDockHostPresencePlan(self._destroyed === true, hostAttached(), "history-after-fetch");
                    if (!afterFetch.applyUi) return;
                    const latest: Record<string, LanSyncRunRecord> = {};
                    for (const r of runs) {
                        if (!latest[r.taskId] || latest[r.taskId].startedAt < r.startedAt) latest[r.taskId] = r;
                    }
                    if (afterFetch.mutateState) self._lastRuns = latest;
                    if (afterFetch.scheduleRender) scheduleRender();
                } catch { /* 读不到历史就只显示运行态 */ }
            })();

            render();
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: LanSyncDockInstance) {
            this._destroyed = true;
            if (isCompactSelectMenuOpen(this.element)) closeCompactSelectMenus();
            if (this._toolbar) {
                this._toolbar.destroy();
                this._toolbar = undefined;
            }
            if (this._clickHandler) this.element.removeEventListener("click", this._clickHandler);
            if (this._changeHandler) this.element.removeEventListener("change", this._changeHandler);
            if (this._stateHandler) window.removeEventListener(LAN_SYNC_STATE_EVENT, this._stateHandler);
            if (this._healthHandler) window.removeEventListener(LAN_SYNC_HEALTH_EVENT, this._healthHandler);
            if (this._completionHandler) window.removeEventListener(LAN_COMPLETION_EVENT, this._completionHandler);
            if (this._storageHandler) window.removeEventListener("storage", this._storageHandler);
            if (this._timer) clearInterval(this._timer);
            if (this._renderTimer) clearTimeout(this._renderTimer);
            this._clickHandler = undefined;
            this._stateHandler = undefined;
            this._healthHandler = undefined;
            this._storageHandler = undefined;
            this._timer = undefined;
            this._renderTimer = undefined;
            this._selected = undefined;
            this._reports = undefined;
            this._plans = undefined;
            this._health = undefined;
            this._busy = undefined;
        },
    };
}
