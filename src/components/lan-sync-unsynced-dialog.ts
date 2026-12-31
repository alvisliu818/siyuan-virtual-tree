// 独立「未同步中心」：跨所有局域网任务汇总待处理文件。
//
// 同步面板里每个任务各有一份计划，任务多了要逐个展开看。这里把各任务的
// 预览结果聚到一张表，按方向筛选，并可勾选一批文件直接按默认策略执行。
import {confirm, Dialog, showMessage} from "siyuan";
import {formatLanFileSize} from "../utils/lan-links";
import type {Plugin} from "siyuan";
import {
    LanSyncTask,
    SyncPlanChoice,
    SyncPlanKind,
    parseLanSyncTasks,
    saveLanSyncTasks,
} from "../api/lan-sync";
import {isLanTaskRunning, previewLanSync, runLanSync} from "../api/lan-sync-runtime";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {
    isOdTaskRunning,
    parseOdSyncTasks,
    runOdSyncTask,
    saveOdSyncTasks,
} from "../api/onedrive-sync";
import {listOdSyncRuns} from "../api/od-diagnostics";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const KIND_LABEL: Record<SyncPlanKind, string> = {
    push: "待上传",
    pull: "待下载",
    deleteRemote: "待删对端",
    remoteDeleted: "对端已删",
    conflict: "冲突",
    skip: "跳过",
};

function formatSize(n?: number): string {
    if (!n || n < 0) return "";
    return formatLanFileSize(n);
}

interface UnsyncedItem {
    engine: "lan" | "od";
    taskId: string;
    taskName: string;
    path: string;
    kind: SyncPlanKind;
    size?: number;
    remoteSize?: number;
    reason?: string;
}

interface CacheEntry {
    at: number;
    items: UnsyncedItem[];
    errors: string[];
}

/** 0.6.962：未同步中心弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanUnsyncedUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.962：扫描进度仅存活弹窗更新状态栏。 */
export function lanUnsyncedProgressAction(alive: boolean, text: string): {applyUi: boolean; text: string | null} {
    const applyUi = alive === true;
    return {applyUi, text: applyUi ? text : null};
}

/** 0.6.962：扫描完成始终更新缓存，但关闭后不写界面也不弹提示。 */
export function lanUnsyncedScanCompletionAction(alive: boolean, count: number): {updateCache: boolean; applyUi: boolean; message: string | null} {
    const applyUi = alive === true;
    return {updateCache: true, applyUi, message: applyUi ? `扫描完成:${count} 项待处理` : null};
}

/** 0.6.962：批量同步结果提示按存活状态与失败/跳过/完成分类。 */
export function lanUnsyncedRunFeedbackAction(
    alive: boolean,
    errorsDuringRun: string[],
    strategy: string | undefined,
    sentTotal: number,
    pulledTotal: number,
): {applyUi: boolean; message: string | null; level: "info" | "error" | null} {
    if (alive !== true) return {applyUi: false, message: null, level: null};
    if (errorsDuringRun.length) return {applyUi: true, message: `部分任务同步失败:${errorsDuringRun[0]}`, level: "error"};
    if (strategy === "skip") return {applyUi: true, message: "已跳过所选文件，未改动任何内容", level: "info"};
    return {applyUi: true, message: `同步完成:推送 ${sentTotal} · 拉取 ${pulledTotal}`, level: "info"};
}

/** 0.6.962：未同步中心销毁清理与底层销毁仅在首次调用时执行。 */
export function lanUnsyncedDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 0.6.962：批量同步完成后仅在弹窗仍存活且执行完成时重新扫描。 */
export function lanUnsyncedPostRunRescanAction(alive: boolean, completed: boolean): boolean {
    return alive === true && completed === true;
}

/** 0.6.1041：未同步中心只读扫描的宿主生命周期计划。扫描启动、任务前、进度、任务返回、完成、异常与收尾按弹窗存活门控；关闭后立即停止后续扫描，不落缓存不渲染不提示，收尾始终复位忙碌标记，未知阶段一律拒绝。 */
export type LanUnsyncedScanHostPhase = "start" | "before-task" | "progress" | "after-task" | "complete" | "error" | "finally";
export interface LanUnsyncedScanHostPlan {
    proceed: boolean;
    applyUi: boolean;
    applyData: boolean;
    resetBusy: boolean;
    render: boolean;
    toast: boolean;
}
export function lanUnsyncedScanHostPlan(alive: boolean, phase: LanUnsyncedScanHostPhase): LanUnsyncedScanHostPlan {
    const off: LanUnsyncedScanHostPlan = {proceed: false, applyUi: false, applyData: false, resetBusy: false, render: false, toast: false};
    const known: LanUnsyncedScanHostPhase[] = ["start", "before-task", "progress", "after-task", "complete", "error", "finally"];
    if (!known.includes(phase)) return off;
    if (phase === "finally") return {proceed: true, applyUi: false, applyData: false, resetBusy: true, render: false, toast: false};
    if (alive !== true) return off;
    if (phase === "start") return {proceed: true, applyUi: true, applyData: false, resetBusy: false, render: false, toast: false};
    if (phase === "before-task") return {proceed: true, applyUi: true, applyData: false, resetBusy: false, render: false, toast: false};
    if (phase === "progress") return {proceed: true, applyUi: true, applyData: false, resetBusy: false, render: false, toast: false};
    if (phase === "after-task") return {proceed: true, applyUi: false, applyData: true, resetBusy: false, render: false, toast: false};
    if (phase === "complete") return {proceed: true, applyUi: true, applyData: true, resetBusy: true, render: true, toast: true};
    return {proceed: true, applyUi: false, applyData: true, resetBusy: false, render: false, toast: false};
}

/** 测试用：0.6.1041 未同步中心扫描弹窗关闭后停止后续任务与界面门控（8 项）。 */
export function lanUnsyncedScanHost1041ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanUnsyncedScanHostPlan(true, "start");
    const startDead = lanUnsyncedScanHostPlan(false, "start");
    const beforeLive = lanUnsyncedScanHostPlan(true, "before-task");
    const beforeDead = lanUnsyncedScanHostPlan(false, "before-task");
    const progressLive = lanUnsyncedScanHostPlan(true, "progress");
    const progressDead = lanUnsyncedScanHostPlan(false, "progress");
    const afterLive = lanUnsyncedScanHostPlan(true, "after-task");
    const afterDead = lanUnsyncedScanHostPlan(false, "after-task");
    const completeLive = lanUnsyncedScanHostPlan(true, "complete");
    const completeDead = lanUnsyncedScanHostPlan(false, "complete");
    const errLive = lanUnsyncedScanHostPlan(true, "error");
    const errDead = lanUnsyncedScanHostPlan(false, "error");
    const finLive = lanUnsyncedScanHostPlan(true, "finally");
    const finDead = lanUnsyncedScanHostPlan(false, "finally");
    const unknownLive = lanUnsyncedScanHostPlan(true, "unknown" as LanUnsyncedScanHostPhase);
    const unknownDead = lanUnsyncedScanHostPlan(false, "unknown" as LanUnsyncedScanHostPhase);
    const off = (p: LanUnsyncedScanHostPlan): boolean => p.proceed === false && p.applyUi === false && p.applyData === false && p.resetBusy === false && p.render === false && p.toast === false;
    const checks = [
        {name: "未同步中心扫描存活时允许启动并进入忙碌态", pass: startLive.proceed === true && startLive.applyUi === true && startLive.applyData === false && off(startDead)},
        {name: "未同步中心扫描每个任务开始前仅存活继续，关闭立即停止后续扫描", pass: beforeLive.proceed === true && beforeLive.applyUi === true && off(beforeDead)},
        {name: "未同步中心扫描预览回调仅弹窗存活时更新进度", pass: progressLive.proceed === true && progressLive.applyUi === true && off(progressDead)},
        {name: "未同步中心扫描预览返回后弹窗关闭不收集结果直接结束", pass: afterLive.proceed === true && afterLive.applyData === true && afterLive.applyUi === false && off(afterDead)},
        {name: "未同步中心扫描全部完成后存活时才落缓存、复位忙碌、渲染并提示", pass: completeLive.proceed === true && completeLive.applyData === true && completeLive.resetBusy === true && completeLive.render === true && completeLive.toast === true && completeLive.applyUi === true},
        {name: "未同步中心扫描完成前关闭不落缓存不渲染不提示", pass: off(completeDead)},
        {name: "未同步中心扫描异常时存活才收集错误，关闭同样立即结束", pass: errLive.proceed === true && errLive.applyData === true && errLive.applyUi === false && errLive.render === false && off(errDead)},
        {name: "未同步中心扫描收尾始终复位忙碌标记且未知阶段一律拒绝", pass: finLive.proceed === true && finLive.resetBusy === true && finLive.render === false && finDead.proceed === true && finDead.resetBusy === true && off(unknownLive) && off(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanUnsyncedBatchStrategy = "keepLocal" | "keepRemote" | "keepBoth" | "skip";

/** 0.6.1005：未同步中心批量处理确认执行计划。弹窗关闭后不启动批量同步、不修改数据、不提示也不重扫；skip 策略存活时只提示并重扫。 */
export function lanUnsyncedBatchConfirmExecutionPlan(alive: boolean, strategy: LanUnsyncedBatchStrategy): {proceed: boolean; mutateData: boolean; sync: boolean; notify: boolean; rescan: boolean} {
    const valid = strategy === "keepLocal" || strategy === "keepRemote" || strategy === "keepBoth" || strategy === "skip";
    const live = alive === true && valid;
    const sync = live && strategy !== "skip";
    return {proceed: live, mutateData: sync, sync, notify: live, rescan: live};
}

/** 测试用：0.6.1005 未同步中心批量处理确认在弹窗关闭后不执行同步或重扫（8 项）。 */
export function lanUnsyncedBatchConfirmExecution1005ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const keepBothLive = lanUnsyncedBatchConfirmExecutionPlan(true, "keepBoth");
    const keepLocalLive = lanUnsyncedBatchConfirmExecutionPlan(true, "keepLocal");
    const keepRemoteLive = lanUnsyncedBatchConfirmExecutionPlan(true, "keepRemote");
    const skipLive = lanUnsyncedBatchConfirmExecutionPlan(true, "skip");
    const closedAll = (["keepBoth", "keepLocal", "keepRemote", "skip"] as LanUnsyncedBatchStrategy[]).map(s => lanUnsyncedBatchConfirmExecutionPlan(false, s));
    const liveAll = [keepBothLive, keepLocalLive, keepRemoteLive, skipLive];
    const unknown = lanUnsyncedBatchConfirmExecutionPlan(true, "unknown" as LanUnsyncedBatchStrategy);
    const checks = [
        {name: "未同步中心保留两者确认存活允许同步并修改数据", pass: keepBothLive.proceed === true && keepBothLive.mutateData === true && keepBothLive.sync === true},
        {name: "未同步中心本机覆盖确认存活允许同步并修改数据", pass: keepLocalLive.proceed === true && keepLocalLive.mutateData === true && keepLocalLive.sync === true},
        {name: "未同步中心对端覆盖确认存活允许同步并修改数据", pass: keepRemoteLive.proceed === true && keepRemoteLive.mutateData === true && keepRemoteLive.sync === true},
        {name: "未同步中心跳过策略确认存活只提示不修改数据", pass: skipLive.proceed === true && skipLive.mutateData === false && skipLive.sync === false && skipLive.notify === true && skipLive.rescan === true},
        {name: "未同步中心弹窗关闭后四类策略确认均不执行", pass: closedAll.every(p => p.proceed === false && p.mutateData === false && p.sync === false && p.notify === false && p.rescan === false)},
        {name: "未同步中心确认存活允许提示并完成后重扫", pass: liveAll.every(p => p.notify === true && p.rescan === true)},
        {name: "未同步中心批量处理确认计划与存活门控一致", pass: liveAll.every(p => p.proceed === lanUnsyncedUiApplies(true)) && closedAll.every(p => p.proceed === lanUnsyncedUiApplies(false))},
        {name: "未同步中心未知策略一律拒绝", pass: unknown.proceed === false && unknown.mutateData === false && unknown.sync === false && unknown.notify === false && unknown.rescan === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 测试用：0.6.962 未同步中心生命周期、扫描/同步进度与完成后重扫门控（8 项）。 */
export function lanUnsyncedDialogLifecycle0962ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const progressOk = lanUnsyncedProgressAction(true, "正在扫描");
    const progressClosed = lanUnsyncedProgressAction(false, "正在扫描");
    const scanOk = lanUnsyncedScanCompletionAction(true, 3);
    const scanClosed = lanUnsyncedScanCompletionAction(false, 3);
    const errFeedback = lanUnsyncedRunFeedbackAction(true, ["任务A 失败"], undefined, 0, 0);
    const skipFeedback = lanUnsyncedRunFeedbackAction(true, [], "skip", 0, 0);
    const doneFeedback = lanUnsyncedRunFeedbackAction(true, [], undefined, 2, 1);
    const closedErr = lanUnsyncedRunFeedbackAction(false, ["任务A 失败"], undefined, 0, 0);
    const closedDone = lanUnsyncedRunFeedbackAction(false, [], undefined, 2, 1);
    const firstDestroy = lanUnsyncedDestroyAction(false);
    const secondDestroy = lanUnsyncedDestroyAction(true);
    const checks = [
        {name: "未同步中心存活挂载时允许异步写回", pass: lanUnsyncedUiApplies(true) === true && lanUnsyncedUiApplies(false) === false},
        {name: "未同步中心关闭后扫描完成不写界面不提示", pass: scanClosed.applyUi === false && scanClosed.message === null},
        {name: "未同步中心扫描完成始终更新缓存且存活提示正确", pass: scanOk.updateCache === true && scanClosed.updateCache === true && scanOk.applyUi === true && scanOk.message === "扫描完成:3 项待处理"},
        {name: "未同步中心进度回调仅存活时更新状态", pass: progressOk.applyUi === true && progressOk.text === "正在扫描" && progressClosed.applyUi === false && progressClosed.text === null},
        {name: "未同步中心存活同步失败提示错误", pass: errFeedback.applyUi === true && errFeedback.level === "error" && errFeedback.message === "部分任务同步失败:任务A 失败"},
        {name: "未同步中心存活跳过与完成分别提示", pass: skipFeedback.applyUi === true && skipFeedback.level === "info" && skipFeedback.message === "已跳过所选文件，未改动任何内容" && doneFeedback.applyUi === true && doneFeedback.message === "同步完成:推送 2 · 拉取 1"},
        {name: "未同步中心关闭后同步结果静默", pass: closedErr.applyUi === false && closedErr.message === null && closedDone.applyUi === false && closedDone.message === null},
        {name: "未同步中心销毁幂等且完成后仅存活重扫", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false && secondDestroy.destroy === false && lanUnsyncedPostRunRescanAction(true, true) === true && lanUnsyncedPostRunRescanAction(false, true) === false && lanUnsyncedPostRunRescanAction(true, false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

const cacheByPlugin = new WeakMap<object, CacheEntry>();

export function openLanUnsyncedDialog(
    plugin: Plugin & {config: any},
    onOpenTask?: (taskId: string, engine?: "lan" | "od") => void,
): Dialog {
    const lanTasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    const odTasks = parseOdSyncTasks(plugin.config?.odSyncTasks);
    const allTasks = (): Array<{engine: "lan" | "od"; id: string; name: string}> => [
        ...lanTasks.map(t => ({engine: "lan" as const, id: String(t.id), name: String(t.name || t.id)})),
        ...odTasks.map(t => ({engine: "od" as const, id: String(t.id), name: String(t.name || t.id)})),
    ];
    let items: UnsyncedItem[] = cacheByPlugin.get(plugin)?.items || [];
    let errors: string[] = cacheByPlugin.get(plugin)?.errors || [];
    let filter: "all" | "upload" | "download" | "conflict" | "delete" | "skip" = "all";
    let keyword = "";
    let busy = false;
    let closed = false;
    const selected = new Set<string>();
    const keyOf = (it: UnsyncedItem): string => `${it.engine}\u0000${it.taskId}\u0000${it.path}`;
    const taskLabel = (it: UnsyncedItem): string => `${it.engine === "od" ? "OneDrive" : "局域网"} · ${it.taskName}`;

    const dialog = new Dialog({
        title: "未同步中心",
        width: "860px",
        content: `
<div class="b3-dialog__content syfe-unsynced">
    <div class="syfe-unsynced__head">
        <select class="b3-select" id="syfe-unsynced-filter">
            <option value="all">全部</option>
            <option value="upload">待上传</option>
            <option value="download">待下载</option>
            <option value="conflict">冲突</option>
            <option value="delete">删除类</option>
            <option value="skip">跳过</option>
        </select>
        <select class="b3-select" id="syfe-unsynced-strategy" title="批量处理策略">
            <option value="keepBoth">保留两者（冲突留副本）</option>
            <option value="keepLocal">本机版本覆盖对端</option>
            <option value="keepRemote">对端版本覆盖本机</option>
            <option value="skip">跳过</option>
        </select>
        <input class="b3-text-field fn__flex-1" id="syfe-unsynced-search" placeholder="搜索路径或任务名" />
        <button class="b3-button b3-button--outline" id="syfe-unsynced-refresh">重新扫描</button>
    </div>
    <div class="syfe-unsynced__status" id="syfe-unsynced-status"></div>
    <div class="syfe-unsynced__tablewrap">
        <table class="syfe-unsynced__table">
            <thead><tr>
                <th class="syfe-unsynced__check"><input type="checkbox" id="syfe-unsynced-all" /></th>
                <th>任务</th><th>文件</th><th>状态</th><th>大小</th><th>说明</th><th></th>
            </tr></thead>
            <tbody id="syfe-unsynced-body"></tbody>
        </table>
    </div>
    <div class="syfe-unsynced__errors" id="syfe-unsynced-errors"></div>
</div>
<div class="b3-dialog__action">
    <span class="syfe-unsynced__selcount" id="syfe-unsynced-selcount"></span>
    <span class="fn__flex-1"></span>
    <button class="b3-button b3-button--cancel" id="syfe-unsynced-close">关闭</button>
    <button class="b3-button b3-button--outline" id="syfe-unsynced-apply">批量处理</button>
    <button class="b3-button b3-button--text" id="syfe-unsynced-run" disabled>同步选中</button>
</div>`,
    });

    const q = <T extends HTMLElement>(sel: string): T => dialog.element.querySelector(sel) as T;
    const filterEl = q<HTMLSelectElement>("#syfe-unsynced-filter");
    const searchEl = q<HTMLInputElement>("#syfe-unsynced-search");
    const statusEl = q<HTMLElement>("#syfe-unsynced-status");
    const bodyEl = q<HTMLElement>("#syfe-unsynced-body");
    const errorsEl = q<HTMLElement>("#syfe-unsynced-errors");
    const allEl = q<HTMLInputElement>("#syfe-unsynced-all");
    const selCountEl = q<HTMLElement>("#syfe-unsynced-selcount");
    const runBtn = q<HTMLButtonElement>("#syfe-unsynced-run");
    const strategyEl = q<HTMLSelectElement>("#syfe-unsynced-strategy");
    const applyBtn = q<HTMLButtonElement>("#syfe-unsynced-apply");
    type BatchStrategy = "keepLocal" | "keepRemote" | "keepBoth" | "skip";
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanUnsyncedDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        if (action.destroy) originalDestroy();
    };
    const showProgress = (text: string): void => {
        const progress = lanUnsyncedProgressAction(alive(), text);
        if (progress.applyUi && progress.text !== null) statusEl.innerHTML = `<span>${progress.text}</span>`;
    };

    const matchFilter = (it: UnsyncedItem): boolean => {
        if (keyword && !`${it.taskName} ${it.path}`.toLowerCase().includes(keyword.toLowerCase())) return false;
        if (filter === "all") return true;
        if (filter === "upload") return it.kind === "push";
        if (filter === "download") return it.kind === "pull";
        if (filter === "conflict") return it.kind === "conflict";
        if (filter === "delete") return it.kind === "deleteRemote" || it.kind === "remoteDeleted";
        return it.kind === "skip";
    };

    const visibleItems = (): UnsyncedItem[] => items.filter(matchFilter);

    const render = (): void => {
        if (!lanUnsyncedUiApplies(alive())) return;
        const list = visibleItems();
        const counts = {
            total: items.length,
            upload: items.filter(i => i.kind === "push").length,
            download: items.filter(i => i.kind === "pull").length,
            conflict: items.filter(i => i.kind === "conflict").length,
            delete: items.filter(i => i.kind === "deleteRemote" || i.kind === "remoteDeleted").length,
        };
        statusEl.innerHTML = busy
            ? `<span>正在扫描…</span>`
            : `<span>共 ${counts.total} 项</span><span>· 待上传 ${counts.upload}</span><span>· 待下载 ${counts.download}</span><span>· 冲突 ${counts.conflict}</span><span>· 删除 ${counts.delete}</span>${cacheByPlugin.get(plugin)?.at ? `<span>· 扫描于 ${new Date(cacheByPlugin.get(plugin)!.at).toLocaleTimeString()}</span>` : ""}`;
        bodyEl.innerHTML = list.length ? list.slice(0, 1000).map(it => {
            const key = keyOf(it);
            const size = it.size && it.remoteSize
                ? `本 ${formatSize(it.size)} / 对 ${formatSize(it.remoteSize)}`
                : (formatSize(it.size) || formatSize(it.remoteSize));
            const canSelect = it.kind !== "skip";
            return `<tr class="syfe-unsynced__row syfe-unsynced__row--${it.kind}">
                <td class="syfe-unsynced__check">${canSelect ? `<input type="checkbox" data-unsynced-check="${esc(key)}"${selected.has(key) ? " checked" : ""} />` : ""}</td>
                <td class="syfe-unsynced__task" title="${esc(taskLabel(it))}">${esc(taskLabel(it))}</td>
                <td class="syfe-unsynced__path" title="${esc(it.path)}">${esc(it.path)}</td>
                <td><span class="syfe-unsynced__kind syfe-unsynced__kind--${it.kind}">${esc(KIND_LABEL[it.kind])}</span></td>
                <td class="syfe-unsynced__size">${esc(size)}</td>
                <td class="syfe-unsynced__reason" title="${esc(it.reason || "")}">${esc(it.reason || "")}</td>
                <td><button class="b3-button b3-button--text" data-unsynced-open="${esc(it.taskId)}" data-engine="${it.engine}">处理</button></td>
            </tr>`;
        }).join("") : `<tr><td colspan="7"><div class="syfe-unsynced__empty">${busy ? "正在扫描…" : "没有符合条件的未同步文件"}</div></td></tr>`;
        if (list.length > 1000) {
            bodyEl.innerHTML += `<tr><td colspan="7"><div class="syfe-unsynced__empty">仅显示前 1000 项，共 ${list.length} 项</div></td></tr>`;
        }
        const visibleSelectable = list.filter(i => i.kind !== "skip");
        allEl.checked = visibleSelectable.length > 0 && visibleSelectable.every(i => selected.has(keyOf(i)));
        allEl.indeterminate = visibleSelectable.some(i => selected.has(keyOf(i))) && !allEl.checked;
        selCountEl.textContent = selected.size ? `已选 ${selected.size} 项` : "";
        runBtn.disabled = busy || selected.size === 0 || !allTasks().length;
        applyBtn.disabled = busy || visibleSelectable.length === 0 || !allTasks().length;
        applyBtn.textContent = busy ? "处理中…" : selected.size ? `批量处理选中 (${selected.size})` : `批量处理全部 (${visibleSelectable.length})`;
        const errList = errors.slice(0, 10);
        errorsEl.innerHTML = errList.length
            ? `<div class="syfe-unsynced__errhead">以下任务扫描失败:</div>${errList.map(e => `<div>${esc(e)}</div>`).join("")}${errors.length > 10 ? `<div>… 共 ${errors.length} 条</div>` : ""}`
            : "";
        if (busy) runBtn.textContent = "同步中…";
        else runBtn.textContent = selected.size ? `同步选中 (${selected.size})` : "同步选中";
    };

    const scan = async (): Promise<void> => {
        const plan = (phase: LanUnsyncedScanHostPhase): LanUnsyncedScanHostPlan => lanUnsyncedScanHostPlan(alive(), phase);
        const startPlan = plan("start");
        if (busy || !startPlan.proceed) return;
        const total = lanTasks.length + odTasks.length;
        if (!total) {
            showMessage("还没有同步任务", 2500, "info");
            return;
        }
        const progressAlive = (): boolean => plan("progress").applyUi;
        busy = true;
        items = [];
        errors = [];
        selected.clear();
        if (startPlan.applyUi) render();
        const collected: UnsyncedItem[] = [];
        let index = 0;
        try {
            for (const t of lanTasks) {
                index++;
                const before = plan("before-task");
                if (!before.proceed) return;
                if (before.applyUi) showProgress(`正在扫描 ${index}/${total}: ${esc(t.name || t.id)}`);
                if (isLanTaskRunning(t.id)) {
                    errors.push(`${t.name || t.id}: 任务正在运行，已跳过`);
                    continue;
                }
                try {
                    const report = await previewLanSync(plugin, t, msg => {
                        if (!progressAlive()) return;
                        showProgress(`正在扫描 ${index}/${total}: ${esc(t.name || t.id)} · ${esc(msg)}`);
                    });
                    const after = plan("after-task");
                    if (!after.proceed) return;
                    if (after.applyData) {
                        for (const p of report.plan) {
                            collected.push({
                                engine: "lan",
                                taskId: t.id,
                                taskName: t.name || t.id,
                                path: p.path,
                                kind: p.kind,
                                size: p.size,
                                remoteSize: p.remoteSize,
                                reason: p.reason,
                            });
                        }
                    }
                } catch (e) {
                    const err = plan("error");
                    if (!err.proceed) return;
                    if (err.applyData) errors.push(`${t.name || t.id}: ${(e as Error)?.message || e}`);
                }
            }
            // OneDrive 不在未同步中心里自动跑全量预览:260817 这种上万文件的目录
            // 预览一次要几分钟且容易把渲染进程卡死。直接读最近一次完整计划快照。
            for (const t of odTasks) {
                index++;
                const before = plan("before-task");
                if (!before.proceed) return;
                if (before.applyUi) showProgress(`读取 OneDrive 计划 ${index}/${total}: ${esc(t.name || t.id)}`);
                if (isOdTaskRunning(t.id)) {
                    errors.push(`${t.name || t.id}: OneDrive 任务正在运行，已跳过`);
                    continue;
                }
                try {
                    const runs = await listOdSyncRuns(plugin as any, t.id);
                    const after = plan("after-task");
                    if (!after.proceed) return;
                    if (after.applyData) {
                        const run = runs.find(r => r.details?.plan?.length);
                        if (!run) {
                            errors.push(`${t.name || t.id}: 还没有 OneDrive 计划快照，请先在任务里点「计划同步…」`);
                            continue;
                        }
                        for (const p of run.details.plan || []) {
                            collected.push({
                                engine: "od",
                                taskId: t.id,
                                taskName: t.name || t.id,
                                path: p.path,
                                kind: p.kind,
                                size: p.size,
                                remoteSize: p.remoteSize,
                                reason: p.reason,
                            });
                        }
                    }
                } catch (e) {
                    const err = plan("error");
                    if (!err.proceed) return;
                    if (err.applyData) errors.push(`${t.name || t.id}: ${(e as Error)?.message || e}`);
                }
            }
            const completion = plan("complete");
            if (!completion.proceed) return;
            if (completion.applyData) {
                items = collected;
                cacheByPlugin.set(plugin, {at: Date.now(), items, errors});
            }
            if (completion.resetBusy) busy = false;
            if (completion.applyUi) {
                if (completion.render) render();
                const action = lanUnsyncedScanCompletionAction(alive(), items.length);
                if (completion.toast && action.message) showMessage(action.message, 3500, "info");
            }
        } finally {
            const finPlan = plan("finally");
            if (finPlan.resetBusy) busy = false;
        }
    };

    const openTask = (taskId: string, engine: "lan" | "od"): void => {
        if (!onOpenTask) return;
        onOpenTask(taskId, engine);
        dialog.destroy();
    };

    const runKeys = async (keys: string[], strategy?: BatchStrategy): Promise<void> => {
        if (busy || !keys.length || !lanUnsyncedUiApplies(alive())) return;
        busy = true;
        render();
        const groups = new Map<string, {engine: "lan" | "od"; taskId: string; paths: Set<string>}>();
        for (const key of keys) {
            const [engine, taskId, path] = key.split("\u0000");
            if (!taskId || !path || (engine !== "lan" && engine !== "od")) continue;
            const groupKey = `${engine}:${taskId}`;
            if (!groups.has(groupKey)) groups.set(groupKey, {engine, taskId, paths: new Set()});
            groups.get(groupKey)!.paths.add(path);
        }
        const errorsDuringRun: string[] = [];
        let sentTotal = 0;
        let pulledTotal = 0;
        let completed = false;
        try {
            for (const group of groups.values()) {
                const {engine, taskId, paths} = group;
                if (strategy === "skip") continue;
                if (engine === "lan") {
                    const task = lanTasks.find(t => t.id === taskId);
                    if (!task) continue;
                    const planItems = items.filter(i => i.engine === "lan" && i.taskId === taskId);
                    const choices: Record<string, SyncPlanChoice> = {};
                    for (const it of planItems) {
                        if (!paths.has(it.path)) choices[it.path] = "skip";
                        else if (strategy) choices[it.path] = strategy;
                    }
                    showProgress(`正在同步局域网: ${esc(task.name || task.id)}`);
                    try {
                        const report = await runLanSync(plugin, task, false, msg => {
                            if (!lanUnsyncedUiApplies(alive())) return;
                            showProgress(`正在同步局域网: ${esc(task.name || task.id)} · ${esc(msg)}`);
                        }, {choices, trigger: "unsynced"});
                        sentTotal += report.pushed.length;
                        pulledTotal += report.pulled.length;
                        const fresh = lanTasks;
                        const hit = fresh.find(x => x.id === taskId);
                        if (hit && !report.cancelled) {
                            hit.lastSyncTs = Date.now();
                            await saveLanSyncTasks(plugin, fresh);
                        }
                    } catch (e) {
                        errorsDuringRun.push(`${task.name || task.id}: ${(e as Error)?.message || e}`);
                    }
                    continue;
                }
                const task = odTasks.find(t => t.id === taskId);
                if (!task) continue;
                showProgress(`正在同步 OneDrive: ${esc(task.name || task.id)}`);
                try {
                    const odChoices: Record<string, SyncPlanChoice> = {};
                    if (strategy) for (const p of paths) odChoices[p] = strategy;
                    const report = await runOdSyncTask(plugin as any, task, false, msg => {
                        if (!lanUnsyncedUiApplies(alive())) return;
                        showProgress(`正在同步 OneDrive: ${esc(task.name || task.id)} · ${esc(msg)}`);
                    }, {onlyPaths: Array.from(paths), ...(strategy ? {choices: odChoices} : {})});
                    sentTotal += report.pushed.length;
                    pulledTotal += report.pulled.length;
                    if (!report.cancelled) {
                        const fresh = parseOdSyncTasks(plugin.config?.odSyncTasks);
                        const hit = fresh.find(x => x.id === taskId);
                        if (hit) {
                            hit.lastSyncTs = Date.now();
                            await saveOdSyncTasks(plugin as any, fresh);
                        }
                    }
                } catch (e) {
                    errorsDuringRun.push(`${task.name || task.id}: ${(e as Error)?.message || e}`);
                }
            }
            const feedback = lanUnsyncedRunFeedbackAction(alive(), errorsDuringRun, strategy, sentTotal, pulledTotal);
            if (feedback.applyUi) {
                if (errorsDuringRun.length) errors = [...errors, ...errorsDuringRun];
                if (feedback.message) showMessage(feedback.message, feedback.level === "error" ? 6000 : strategy === "skip" ? 3500 : 4500, feedback.level || "info");
                selected.clear();
            }
            completed = true;
        } finally {
            busy = false;
            if (lanUnsyncedUiApplies(alive())) render();
        }
        if (lanUnsyncedPostRunRescanAction(alive(), completed)) await scan();
    };

    filterEl.addEventListener("change", () => {
        filter = filterEl.value as typeof filter;
        render();
    });
    searchEl.addEventListener("input", () => {
        keyword = searchEl.value.trim();
        render();
    });
    q<HTMLButtonElement>("#syfe-unsynced-refresh").addEventListener("click", () => void scan());
    q<HTMLButtonElement>("#syfe-unsynced-close").addEventListener("click", () => {
        if (busy) {
            showMessage("正在扫描或同步，完成后再关闭", 2500, "info");
            return;
        }
        dialog.destroy();
    });
    runBtn.addEventListener("click", () => void runKeys(Array.from(selected)));
    applyBtn.addEventListener("click", () => {
        const keys = selected.size
            ? Array.from(selected)
            : visibleItems().filter(i => i.kind !== "skip").map(keyOf);
        if (!keys.length || busy) return;
        const strategy = strategyEl.value as BatchStrategy;
        const label = strategyEl.selectedOptions[0]?.textContent || strategy;
        confirm("批量处理未同步文件", `将对 ${keys.length} 项应用策略「${label}」，继续？`, () => {
            const execution = lanUnsyncedBatchConfirmExecutionPlan(alive(), strategy);
            if (!execution.proceed) return;
            void runKeys(keys, strategy);
        });
    });
    allEl.addEventListener("change", () => {
        const list = visibleItems().filter(i => i.kind !== "skip");
        for (const it of list) {
            const key = keyOf(it);
            if (allEl.checked) selected.add(key);
            else selected.delete(key);
        }
        render();
    });
    bodyEl.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        if (!input || input.type !== "checkbox") return;
        const key = String(input.dataset.unsyncedCheck || "");
        if (!key) return;
        if (input.checked) selected.add(key);
        else selected.delete(key);
        render();
    });
    bodyEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-unsynced-open]") as HTMLElement | null;
        if (!btn) return;
        openTask(String(btn.dataset.unsyncedOpen || ""), btn.dataset.engine === "od" ? "od" : "lan");
    });

    render();
    // 首次打开自动扫一遍;缓存仍新鲜(5 分钟)则直接用缓存
    const cached = cacheByPlugin.get(plugin);
    if (!cached || Date.now() - cached.at > 5 * 60_000) void scan();
    return attachDialogHost(plugin, dialog, "lanUnsynced", "未同步中心");
}
