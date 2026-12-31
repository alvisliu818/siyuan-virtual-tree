// 「失败项」管理面板（参考 Syncthing Failed Items / folder errors）。
//
// 同步过程中真正失败的文件（推送/拉取/删除/校验/扫描错误）按任务持久化保存；
// 后续同步成功后自动消失。这里支持筛选、单文件/批量重试、手动移除记录，
// 重试只重新同步所选路径，不会顺带改动其它文件。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    clearLanFailedItems,
    getLanFailedItemsFromReport,
    listLanFailedItems,
    normalizeLanFailedItemPath,
    parseLanSyncTasks,
    type LanSyncFailedItem,
    type LanSyncFailedItemKind,
    type LanSyncTask,
} from "../api/lan-sync";
import {isLanTaskRunning, runLanSync} from "../api/lan-sync-runtime";
import {attachDialogHost} from "../tabs/dialog-host-tab";

interface LanFailedDialogPlugin extends Plugin {
    app: any;
    name: string;
    config: any;
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(ts?: number): string {
    if (!ts || !Number.isFinite(ts)) return "";
    const d = new Date(ts);
    const now = new Date();
    const p = (n: number): string => String(n).padStart(2, "0");
    const sameYear = d.getFullYear() === now.getFullYear();
    return `${sameYear ? "" : `${d.getFullYear()}/`}${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function kindLabel(kind: LanSyncFailedItemKind): string {
    switch (kind) {
        case "push": return "推送失败";
        case "pull": return "拉取失败";
        case "delete": return "删除失败";
        case "verify": return "校验失败";
        case "scan": return "扫描失败";
        default: return "同步失败";
    }
}

function entryKey(item: LanSyncFailedItem): string {
    return JSON.stringify([item.taskId, item.path]);
}

const MAX_RENDER = 300;

/** 0.6.959：失败项弹窗存活时允许异步 UI 写回。 */
export function lanFailedAsyncUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.959：失败项列表刷新仅允许存活弹窗的最新一次刷新写回。 */
export function lanFailedLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 0.6.959：重试结果提示仅在存活弹窗按是否存在问题提示 info 或 error。 */
export function lanFailedRetryFeedbackAction(alive: boolean, hasIssues: boolean): {show: boolean; level: "info" | "error" | null} {
    if (alive !== true) return {show: false, level: null};
    return {show: true, level: hasIssues === true ? "error" : "info"};
}

/** 0.6.959：移除失败记录完成后的界面写回仅在存活时执行。 */
export function lanFailedRemoveUiAction(alive: boolean): {applyUi: boolean} {
    return {applyUi: alive === true};
}

/** 0.6.1043：失败项弹窗重试/移除动作的宿主生命周期计划。启动需存活；已开始的批量重试关闭后继续完成剩余任务写入与计数，但不再写界面；全部任务结束前关闭跳过刷新与摘要，收尾始终复位忙碌标记，未知阶段一律拒绝。 */
export type LanFailedActionHostPhase = "start" | "task" | "progress" | "after-tasks" | "summary" | "error" | "finally";
export interface LanFailedActionHostPlan {
    proceed: boolean;
    applyUi: boolean;
    applyData: boolean;
    refresh: boolean;
    render: boolean;
    toast: boolean;
    resetBusy: boolean;
}
export function lanFailedActionHostPlan(alive: boolean, phase: LanFailedActionHostPhase): LanFailedActionHostPlan {
    const off: LanFailedActionHostPlan = {proceed: false, applyUi: false, applyData: false, refresh: false, render: false, toast: false, resetBusy: false};
    const known: LanFailedActionHostPhase[] = ["start", "task", "progress", "after-tasks", "summary", "error", "finally"];
    if (!known.includes(phase)) return off;
    if (phase === "finally") return {proceed: true, applyUi: alive === true, applyData: false, refresh: false, render: alive === true, toast: false, resetBusy: true};
    if (phase === "task") return {proceed: true, applyUi: alive === true, applyData: true, refresh: false, render: false, toast: false, resetBusy: false};
    if (phase === "progress") return {proceed: true, applyUi: alive === true, applyData: false, refresh: false, render: false, toast: false, resetBusy: false};
    if (phase === "error") return {proceed: true, applyUi: alive === true, applyData: alive === true, refresh: false, render: alive === true, toast: alive === true, resetBusy: false};
    if (alive !== true) return off;
    if (phase === "start") return {proceed: true, applyUi: true, applyData: false, refresh: false, render: false, toast: false, resetBusy: false};
    if (phase === "after-tasks") return {proceed: true, applyUi: true, applyData: true, refresh: true, render: false, toast: false, resetBusy: false};
    return {proceed: true, applyUi: true, applyData: true, refresh: false, render: true, toast: true, resetBusy: false};
}

/** 测试用：0.6.1043 失败项弹窗批量重试与移除在关闭后的数据继续与界面静默（8 项）。 */
export function lanFailedActionHost1043ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanFailedActionHostPlan(true, "start");
    const startDead = lanFailedActionHostPlan(false, "start");
    const taskLive = lanFailedActionHostPlan(true, "task");
    const taskDead = lanFailedActionHostPlan(false, "task");
    const progressLive = lanFailedActionHostPlan(true, "progress");
    const progressDead = lanFailedActionHostPlan(false, "progress");
    const afterLive = lanFailedActionHostPlan(true, "after-tasks");
    const afterDead = lanFailedActionHostPlan(false, "after-tasks");
    const summaryLive = lanFailedActionHostPlan(true, "summary");
    const summaryDead = lanFailedActionHostPlan(false, "summary");
    const errLive = lanFailedActionHostPlan(true, "error");
    const errDead = lanFailedActionHostPlan(false, "error");
    const finLive = lanFailedActionHostPlan(true, "finally");
    const finDead = lanFailedActionHostPlan(false, "finally");
    const unknownLive = lanFailedActionHostPlan(true, "unknown" as LanFailedActionHostPhase);
    const unknownDead = lanFailedActionHostPlan(false, "unknown" as LanFailedActionHostPhase);
    const off = (p: LanFailedActionHostPlan): boolean => p.proceed === false && p.applyUi === false && p.applyData === false && p.refresh === false && p.render === false && p.toast === false && p.resetBusy === false;
    const checks = [
        {name: "失败项弹窗存活时允许启动重试或移除动作", pass: startLive.proceed === true && startLive.applyUi === true && off(startDead)},
        {name: "失败项批量重试途中弹窗关闭仍继续剩余任务数据但不再写界面", pass: taskLive.proceed === true && taskLive.applyUi === true && taskLive.applyData === true && taskDead.proceed === true && taskDead.applyData === true && taskDead.applyUi === false && taskDead.render === false},
        {name: "失败项重试进度回调仅弹窗存活时写回状态", pass: progressLive.proceed === true && progressLive.applyUi === true && progressDead.applyUi === false && progressDead.render === false},
        {name: "失败项任务全部完成后存活才刷新列表并继续摘要，关闭跳过刷新", pass: afterLive.proceed === true && afterLive.refresh === true && afterLive.applyData === true && off(afterDead)},
        {name: "失败项重试摘要仅在弹窗存活时写状态、重绘并提示", pass: summaryLive.proceed === true && summaryLive.applyUi === true && summaryLive.applyData === true && summaryLive.render === true && summaryLive.toast === true && off(summaryDead)},
        {name: "失败项重试外层异常仅存活时写状态重绘并提示，关闭后静默", pass: errLive.proceed === true && errLive.applyUi === true && errLive.applyData === true && errLive.render === true && errLive.toast === true && errDead.applyUi === false && errDead.applyData === false && errDead.render === false && errDead.toast === false},
        {name: "失败项后摘要关闭状态不渲染不提示且刷新标记为零", pass: summaryDead.refresh === false && summaryDead.render === false && summaryDead.toast === false && afterDead.refresh === false && afterDead.render === false},
        {name: "失败项动作收尾始终复位忙碌标记且仅存活时重绘，未知阶段一律拒绝", pass: finLive.proceed === true && finLive.resetBusy === true && finLive.render === true && finLive.applyUi === true && finDead.proceed === true && finDead.resetBusy === true && finDead.render === false && finDead.applyUi === false && off(unknownLive) && off(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 测试用：0.6.959 失败项弹窗生命周期与异步写回门控（8 项）。 */
export function lanFailedDialogLifecycle0959ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanFailedRetryFeedbackAction(true, false);
    const errAlive = lanFailedRetryFeedbackAction(true, true);
    const okClosed = lanFailedRetryFeedbackAction(false, false);
    const errClosed = lanFailedRetryFeedbackAction(false, true);
    const checks = [
        {name: "失败项弹窗存活且为最新刷新时允许写回", pass: lanFailedLoadApplies(true, 2, 2) === true},
        {name: "失败项弹窗关闭后刷新结果不写回", pass: lanFailedLoadApplies(false, 2, 2) === false},
        {name: "失败项旧刷新晚到时不覆盖最新结果", pass: lanFailedLoadApplies(true, 1, 2) === false},
        {name: "失败项弹窗关闭后异步 UI 写回跳过", pass: lanFailedAsyncUiApplies(true) === true && lanFailedAsyncUiApplies(false) === false},
        {name: "重试完成弹窗存活且无问题时提示 info", pass: okAlive.show === true && okAlive.level === "info"},
        {name: "重试完成弹窗存活且存在问题时提示 error", pass: errAlive.show === true && errAlive.level === "error"},
        {name: "重试提示关闭后成功失败均静默", pass: okClosed.show === false && okClosed.level === null && errClosed.show === false && errClosed.level === null},
        {name: "移除记录完成写回仅在弹窗存活时执行", pass: lanFailedRemoveUiAction(true).applyUi === true && lanFailedRemoveUiAction(false).applyUi === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanFailedItemsDialog(plugin: LanFailedDialogPlugin, initialTaskId?: string, onChanged?: () => void): Dialog {
    let entries: LanSyncFailedItem[] = [];
    let tasks: LanSyncTask[] = [];
    let taskFilter = initialTaskId || "__all__";
    let search = "";
    let busy = false;
    let status = "";
    let statusError = false;
    const selected = new Set<string>();
    let entryIndex = new Map<string, LanSyncFailedItem>();
    let lastVisible: LanSyncFailedItem[] = [];
    let closed = false;
    let loadSeq = 0;
    let searchTimer: ReturnType<typeof setTimeout> | undefined;

    const content = `
        <div class="syfe-ignored syfe-failed">
            <div class="syfe-ignored__banner">
                <svg><use xlink:href="#iconBug"></use></svg>
                <div>
                    <b>失败项</b>
                    <p>同步失败的文件会保留在这里（参考 Failed Items）：推送、拉取、删除、收尾校验或扫描出错时记录原因与次数，
                    之后同步成功会自动消失。可以只重试所选路径，或手动移除已经不需要处理的记录。</p>
                </div>
            </div>
            <div class="syfe-ignored__bar">
                <select class="b3-select syfe-ignored__task" id="syfe-failed-task"></select>
                <input class="b3-text-field syfe-ignored__search" id="syfe-failed-search" placeholder="搜索路径 / 原因 / 任务…" />
                <button class="b3-button b3-button--outline" id="syfe-failed-refresh" title="重新读取失败项列表">
                    <svg><use xlink:href="#iconRefresh"></use></svg>刷新
                </button>
            </div>
            <div class="syfe-ignored__summary" id="syfe-failed-summary"></div>
            <div class="syfe-ignored__list" id="syfe-failed-list"></div>
            <div class="syfe-ignored__status" id="syfe-failed-status"></div>
            <div class="syfe-ignored__foot">
                <label class="syfe-ignored__selectall" title="全选当前筛选结果">
                    <input type="checkbox" id="syfe-failed-all" /> 全选当前列表
                </label>
                <span class="syfe-ignored__selcount" id="syfe-failed-selcount"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-failed-clear-list" title="清空当前列表中的失败记录（不删除任何文件）">清空当前列表记录</button>
                <button class="b3-button b3-button--text" id="syfe-failed-remove-selected" title="只移除所选失败记录，不删除任何文件">移除所选记录</button>
                <button class="b3-button b3-button--outline" id="syfe-failed-retry-selected" title="只重新同步所选路径，成功后对应失败记录自动清除">
                    <svg><use xlink:href="#iconPlay"></use></svg>重试所选
                </button>
            </div>
        </div>`;

    const dialog = new Dialog({
        title: "失败项",
        width: "820px",
        height: "700px",
        content,
    });
    const root = dialog.element.querySelector(".syfe-failed") as HTMLElement;
    const taskSel = root.querySelector("#syfe-failed-task") as HTMLSelectElement;
    const searchInput = root.querySelector("#syfe-failed-search") as HTMLInputElement;
    const refreshBtn = root.querySelector("#syfe-failed-refresh") as HTMLButtonElement;
    const summaryEl = root.querySelector("#syfe-failed-summary") as HTMLElement;
    const listEl = root.querySelector("#syfe-failed-list") as HTMLElement;
    const statusEl = root.querySelector("#syfe-failed-status") as HTMLElement;
    const allCheck = root.querySelector("#syfe-failed-all") as HTMLInputElement;
    const selCountEl = root.querySelector("#syfe-failed-selcount") as HTMLElement;
    const clearListBtn = root.querySelector("#syfe-failed-clear-list") as HTMLButtonElement;
    const removeSelectedBtn = root.querySelector("#syfe-failed-remove-selected") as HTMLButtonElement;
    const retrySelectedBtn = root.querySelector("#syfe-failed-retry-selected") as HTMLButtonElement;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadSeq++;
        clearTimeout(searchTimer);
        searchTimer = undefined;
        originalDestroy();
    };

    const taskById = (id: string): LanSyncTask | undefined => tasks.find(t => t.id === id);
    const taskNameOf = (id: string): string => taskById(id)?.name || id;

    const visibleEntries = (): LanSyncFailedItem[] => {
        const q = search.trim().toLowerCase();
        return entries.filter(item => {
            if (taskFilter !== "__all__" && item.taskId !== taskFilter) return false;
            if (!q) return true;
            const hay = [item.path, item.reason, kindLabel(item.kind), taskNameOf(item.taskId), item.taskId].join("\n").toLowerCase();
            return hay.includes(q);
        });
    };

    const selectedEntries = (): LanSyncFailedItem[] => entries.filter(item => selected.has(entryKey(item)));

    const updateFooter = (vis: LanSyncFailedItem[] = visibleEntries()): void => {
        const selectedVisible = vis.filter(item => selected.has(entryKey(item)));
        const allOn = vis.length > 0 && selectedVisible.length === vis.length;
        allCheck.checked = allOn;
        allCheck.indeterminate = selectedVisible.length > 0 && !allOn;
        allCheck.disabled = !vis.length || busy;
        selCountEl.textContent = selected.size ? `已选 ${selected.size} 个失败项` : "";
        clearListBtn.disabled = busy || vis.length === 0;
        removeSelectedBtn.disabled = busy || selected.size === 0;
        retrySelectedBtn.disabled = busy || selected.size === 0;
        refreshBtn.disabled = busy;
    };

    const renderTaskSelect = (): void => {
        const counts = new Map<string, number>();
        for (const item of entries) counts.set(item.taskId, (counts.get(item.taskId) || 0) + 1);
        const opts: string[] = [`<option value="__all__">全部任务（${entries.length}）</option>`];
        const seen = new Set<string>();
        for (const t of tasks) {
            seen.add(t.id);
            opts.push(`<option value="${esc(t.id)}">${esc(t.name || t.id)}（${counts.get(t.id) || 0}）</option>`);
        }
        for (const [id, count] of counts) {
            if (seen.has(id)) continue;
            opts.push(`<option value="${esc(id)}">${esc(id)}（任务已删除，${count}）</option>`);
        }
        taskSel.innerHTML = opts.join("");
        if (taskFilter !== "__all__" && !seen.has(taskFilter) && !counts.has(taskFilter)) taskFilter = "__all__";
        taskSel.value = taskFilter;
    };

    const renderList = (): void => {
        if (!lanFailedAsyncUiApplies(alive())) return;
        const vis = visibleEntries();
        lastVisible = vis;
        summaryEl.textContent = entries.length
            ? `共 ${entries.length} 个失败项${taskFilter !== "__all__" || search.trim() ? `；当前筛选 ${vis.length} 个` : ""}`
            : "暂无失败项";
        statusEl.textContent = status;
        statusEl.classList.toggle("syfe-ignored__status--err", statusError);

        if (!vis.length) {
            listEl.innerHTML = `<div class="syfe-ignored__empty">
                <svg><use xlink:href="#iconCheck"></use></svg>
                <b>${entries.length ? "没有匹配当前筛选的失败项" : "没有失败项"}</b>
                <span>${entries.length ? "换个任务或搜索关键词试试" : "同步全部成功；以后若有文件推送/拉取/校验/扫描失败，会在这里列出原因和失败次数"}</span>
            </div>`;
            updateFooter(vis);
            return;
        }

        const shown = vis.slice(0, MAX_RENDER);
        listEl.innerHTML = shown.map(item => {
            const key = entryKey(item);
            const checked = selected.has(key);
            const taskName = taskNameOf(item.taskId);
            const taskRunning = !!taskById(item.taskId) && isLanTaskRunning(item.taskId);
            const meta = [
                kindLabel(item.kind),
                taskName,
                `失败 ${item.attempts} 次`,
                `最近 ${fmtTime(item.lastAt)}`,
            ].filter(Boolean).join(" · ");
            return `<div class="syfe-ignored__file syfe-failed__row${checked ? " syfe-ignored__file--on" : ""}" data-entry="${esc(key)}">
                <input type="checkbox" data-check-entry="${esc(key)}"${checked ? " checked" : ""}${busy ? " disabled" : ""} />
                <svg class="syfe-ignored__fileicon syfe-failed__icon"><use xlink:href="#iconBug"></use></svg>
                <div class="syfe-ignored__filebody">
                    <div class="syfe-ignored__path" title="${esc(item.path)}">${esc(item.path)}</div>
                    <div class="syfe-ignored__meta">${esc(meta)}</div>
                    <div class="syfe-failed__reason" title="${esc(item.reason)}">${esc(item.reason || "同步失败")}</div>
                </div>
                <div class="syfe-ignored__rowactions">
                    <button class="b3-button b3-button--text" data-retry-entry="${esc(key)}" title="${esc(taskRunning ? "任务正在同步，请稍后重试" : "只重新同步这个路径，成功后自动清除失败记录")}"${busy || taskRunning || !taskById(item.taskId) ? " disabled" : ""}>
                        <svg><use xlink:href="#iconPlay"></use></svg>重试
                    </button>
                    <button class="b3-button b3-button--text" data-remove-entry="${esc(key)}" title="只移除失败记录，不删除任何文件"${busy ? " disabled" : ""}>移除</button>
                </div>
            </div>`;
        }).join("") + (vis.length > shown.length
            ? `<div class="syfe-ignored__empty syfe-failed__more">仅显示最近 ${shown.length} 项，其余 ${vis.length - shown.length} 项请用任务筛选或搜索缩小范围</div>`
            : "");
        updateFooter(vis);
    };

    const refresh = async (keepStatus = false): Promise<void> => {
        if (!lanFailedAsyncUiApplies(alive())) return;
        const seq = ++loadSeq;
        tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        const nextEntries = await listLanFailedItems(plugin as any);
        if (!lanFailedLoadApplies(alive(), seq, loadSeq)) return;
        entries = nextEntries;
        entryIndex = new Map(entries.map(item => [entryKey(item), item]));
        const valid = new Set(entryIndex.keys());
        for (const k of Array.from(selected)) if (!valid.has(k)) selected.delete(k);
        if (!keepStatus) {
            status = "";
            statusError = false;
        }
        renderTaskSelect();
        renderList();
    };

    const entryByKey = (key: string): LanSyncFailedItem | undefined => entryIndex.get(key);

    const removeEntries = async (targets: LanSyncFailedItem[], statusText?: string): Promise<void> => {
        if (busy || !targets.length) return;
        if (!lanFailedActionHostPlan(alive(), "start").proceed) return;
        busy = true;
        status = statusText || "正在移除失败记录…";
        statusError = false;
        renderList();
        try {
            const byTask = new Map<string, string[]>();
            for (const item of targets) {
                if (!byTask.has(item.taskId)) byTask.set(item.taskId, []);
                byTask.get(item.taskId)!.push(item.path);
            }
            let removed = 0;
            for (const [taskId, paths] of byTask) {
                removed += await clearLanFailedItems(plugin as any, taskId, paths);
            }
            onChanged?.();
            if (!lanFailedRemoveUiAction(alive()).applyUi) return;
            status = `已移除 ${removed} 条失败记录（不删除任何文件）。`;
            statusError = false;
            await refresh(true);
        } catch (e) {
            if (!lanFailedRemoveUiAction(alive()).applyUi) return;
            status = `移除失败记录失败：${(e as Error)?.message || e}`;
            statusError = true;
            renderList();
        } finally {
            busy = false;
            if (lanFailedAsyncUiApplies(alive())) renderList();
        }
    };

    const retryEntries = async (targets: LanSyncFailedItem[]): Promise<void> => {
        if (busy || !targets.length) return;
        if (!lanFailedActionHostPlan(alive(), "start").proceed) return;
        const byTask = new Map<string, LanSyncFailedItem[]>();
        for (const item of targets) {
            if (!byTask.has(item.taskId)) byTask.set(item.taskId, []);
            byTask.get(item.taskId)!.push(item);
        }
        const runnable: Array<{task: LanSyncTask; list: LanSyncFailedItem[]}> = [];
        const problems: string[] = [];
        for (const [taskId, list] of byTask) {
            const task = taskById(taskId);
            if (!task) {
                problems.push(`任务 ${taskId} 已删除，无法重试`);
                continue;
            }
            if (isLanTaskRunning(task.id)) {
                problems.push(`任务「${task.name || task.id}」正在同步，请稍后重试`);
                continue;
            }
            runnable.push({task, list});
        }
        if (!runnable.length) {
            if (!lanFailedAsyncUiApplies(alive())) return;
            status = problems.join("；") || "没有可重试的任务";
            statusError = true;
            renderList();
            showMessage(status, 3500, "error");
            return;
        }
        busy = true;
        statusError = false;
        status = "正在重试所选失败项…";
        renderList();
        let recovered = 0;
        let stillFailed = 0;
        const failures: string[] = [];
        const attempted = runnable.flatMap(r => r.list);
        try {
            for (const {task, list} of runnable) {
                const paths = list.map(item => item.path);
                const taskPlan = lanFailedActionHostPlan(alive(), "task");
                if (taskPlan.applyUi) {
                    status = `正在重试「${task.name || task.id}」${paths.length} 个路径…`;
                    renderList();
                }
                try {
                    const report = await runLanSync(plugin as any, task, false, msg => {
                        const progressPlan = lanFailedActionHostPlan(alive(), "progress");
                        if (!progressPlan.applyUi) return;
                        status = `「${task.name || task.id}」：${msg}`;
                        statusEl.textContent = status;
                    }, {
                        trigger: "manual",
                        onlyPaths: paths,
                    });
                    const current = getLanFailedItemsFromReport(report);
                    const currentRels = new Set(current.map(item => normalizeLanFailedItemPath(item.rel)));
                    const failedHere = paths.filter(p => currentRels.has(normalizeLanFailedItemPath(p))).length;
                    stillFailed += failedHere;
                    recovered += paths.length - failedHere;
                    // 路径已恢复正常（两侧一致或不再需要动作）但本轮没有产生成功事件时，手动清除旧记录。
                    if (!report.cancelled && !report.partial && !report.incomplete) {
                        const fixed = paths.filter(p => !currentRels.has(normalizeLanFailedItemPath(p)));
                        if (fixed.length) await clearLanFailedItems(plugin as any, task.id, fixed);
                    }
                    if (report.cancelled) failures.push(`「${task.name || task.id}」重试被取消`);
                } catch (e) {
                    failures.push(`「${task.name || task.id}」重试失败：${(e as Error)?.message || e}`);
                    stillFailed += paths.length;
                }
            }
            onChanged?.();
            const afterTasks = lanFailedActionHostPlan(alive(), "after-tasks");
            if (!afterTasks.proceed) return;
            await refresh(true);
            const summary = lanFailedActionHostPlan(alive(), "summary");
            if (!summary.proceed) return;
            const remaining = attempted.filter(item => entries.some(x => x.taskId === item.taskId && x.path === item.path)).length;
            if (summary.applyData) {
                const parts = [`已重试 ${attempted.length} 个失败项：恢复 ${recovered} 个`];
                if (remaining || stillFailed) parts.push(`仍有 ${Math.max(remaining, stillFailed)} 个失败`);
                if (problems.length) parts.push(problems.join("；"));
                if (failures.length) {
                    parts.push(failures.join("；"));
                    statusError = true;
                }
                if (remaining) statusError = true;
                status = parts.join("；") + "。";
            }
            if (summary.render) renderList();
            if (summary.toast) {
                const feedback = lanFailedRetryFeedbackAction(alive(), statusError);
                if (feedback.show) showMessage(status, statusError ? 5000 : 3000, feedback.level || "info");
            }
        } catch (e) {
            const errPlan = lanFailedActionHostPlan(alive(), "error");
            if (errPlan.applyData) {
                status = `重试失败：${(e as Error)?.message || e}`;
                statusError = true;
            }
            if (errPlan.render) renderList();
            if (errPlan.toast) showMessage(status, 4500, "error");
        } finally {
            const fin = lanFailedActionHostPlan(alive(), "finally");
            if (fin.resetBusy) busy = false;
            if (fin.render) renderList();
        }
    };

    const syncSelectionDom = (): void => {
        for (const box of Array.from(listEl.querySelectorAll<HTMLInputElement>("input[data-check-entry]"))) {
            const key = box.dataset.checkEntry || "";
            const on = selected.has(key);
            if (box.checked !== on) box.checked = on;
            box.closest(".syfe-failed__row")?.classList.toggle("syfe-ignored__file--on", on);
        }
        updateFooter(lastVisible);
    };

    taskSel.addEventListener("change", () => {
        taskFilter = taskSel.value || "__all__";
        status = "";
        statusError = false;
        renderList();
    });
    searchInput.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            searchTimer = undefined;
            if (!lanFailedAsyncUiApplies(alive())) return;
            search = searchInput.value;
            renderList();
        }, 120);
    });
    refreshBtn.addEventListener("click", () => { void refresh(); });
    allCheck.addEventListener("change", () => {
        const vis = lastVisible;
        if (allCheck.checked) for (const item of vis) selected.add(entryKey(item));
        else for (const item of vis) selected.delete(entryKey(item));
        syncSelectionDom();
    });
    clearListBtn.addEventListener("click", () => {
        void removeEntries(lastVisible);
    });
    removeSelectedBtn.addEventListener("click", () => {
        void removeEntries(selectedEntries());
    });
    retrySelectedBtn.addEventListener("click", () => {
        void retryEntries(selectedEntries());
    });

    root.addEventListener("change", (ev) => {
        const input = ev.target as HTMLInputElement;
        if (!input || input.tagName !== "INPUT" || input.type !== "checkbox") return;
        if (!input.dataset.checkEntry) return;
        const key = input.dataset.checkEntry;
        if (input.checked) selected.add(key);
        else selected.delete(key);
        syncSelectionDom();
    });

    root.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const btn = target.closest("button") as HTMLButtonElement | null;
        if (!btn || btn.disabled) return;
        const ds = btn.dataset;
        if (ds.retryEntry) {
            const item = entryByKey(ds.retryEntry);
            if (item) void retryEntries([item]);
        } else if (ds.removeEntry) {
            const item = entryByKey(ds.removeEntry);
            if (item) void removeEntries([item]);
        }
    });

    dialog.element.addEventListener("close", () => {
        clearTimeout(searchTimer);
        searchTimer = undefined;
    });
    void refresh();
    return attachDialogHost(plugin, dialog, "lanFailedItems", "失败项");
}