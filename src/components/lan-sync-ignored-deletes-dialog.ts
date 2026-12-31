// 「已忽略的对端删除」管理面板。
//
// 任务开启「忽略对端删除」后，本端保留被对端删除的文件并在本机记标记；
// 这里按任务/文件夹聚合展示这些标记，支持：
//   - 强制同步过去：只跑这些路径并强制上传（推送成功后引擎自动清除标记）；
//   - 移除标记：恢复普通同步（若任务仍开启忽略，下次看到对端删除还会再标记）；
//   - 按任务/关键字筛选，勾选单文件/整个文件夹批量操作。
import {Dialog, showMessage} from "siyuan";
import {formatLanFileSize} from "../utils/lan-links";
import type {Plugin} from "siyuan";
import {parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {
    listLanIgnoredDeletes,
    removeLanIgnoredDelete,
    type LanIgnoredRemoteDelete,
} from "../api/lan-sync-ignored-deletes";
import {isLanTaskRunning, runLanSync} from "../api/lan-sync-runtime";
import {attachDialogHost} from "../tabs/dialog-host-tab";

interface LanIgnoredDialogPlugin extends Plugin {
    app: any;
    name: string;
    config: any;
}

interface IgnoredGroup {
    key: string;
    taskId: string;
    taskName: string;
    task?: LanSyncTask;
    dir?: string;
    entries: LanIgnoredRemoteDelete[];
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(ts?: number): string {
    if (!ts || !Number.isFinite(ts)) return "";
    const d = new Date(ts);
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSize(n?: number): string {
    if (n === undefined || !Number.isFinite(n) || n < 0) return "";
    return formatLanFileSize(n);
}

function entryKey(e: LanIgnoredRemoteDelete): string {
    // 不能把 NUL 当分隔符写进 HTML data-* 属性：浏览器会把 NUL 规范成 U+FFFD，
    // 导致点击按钮时按 key 找不到对应条目/分组。用 JSON 编码可安全放进属性。
    return JSON.stringify([e.taskId, e.path]);
}

function groupKeyOf(e: LanIgnoredRemoteDelete): string {
    return JSON.stringify([e.taskId, e.dir ? `dir:${e.dir}` : `file:${e.path}`]);
}

const COLLAPSED_PREVIEW = 8;
const EXPAND_STEP = 200;

function taskPushBlocker(task: LanSyncTask | undefined): string {
    if (!task) return "任务已删除，仅可移除标记";
    if (task.direction === "pull") return "任务方向为仅拉取，无法同步到对端；请先把方向改为双向或仅推送";
    if (isLanTaskRunning(task.id)) return "任务正在同步，请稍后重试";
    return "";
}

/** 0.6.951：已忽略的对端删除弹窗异步 UI 写回仅在存活时执行。 */
export function lanIgnoredAsyncUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.951：已忽略的对端删除列表刷新仅允许存活弹窗的最新一次刷新写回。 */
export function lanIgnoredLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 0.6.951：强制同步摘要仅在存活弹窗按结果提示 info 或 error。 */
export function lanIgnoredForceSummaryAction(alive: boolean, hasFailures: boolean): {showInfo: boolean; showError: boolean} {
    const live = alive === true;
    return {showInfo: live && hasFailures !== true, showError: live && hasFailures === true};
}

/** 0.6.951：移除标记完成后的界面写回仅在存活时执行。 */
export function lanIgnoredRemoveUiAction(alive: boolean): {applyUi: boolean} {
    return {applyUi: alive === true};
}

/** 0.6.1039：已忽略的对端删除弹窗宿主生命周期计划。启动操作需存活；已开始的强制同步在弹窗关闭后继续完成剩余任务，但不再写状态、重绘或提示；收尾始终复位忙碌标记，未知阶段一律拒绝。 */
export type LanIgnoredHostPhase = "remove-start" | "force-start" | "force-task-start" | "force-progress" | "force-after" | "force-refresh" | "force-summary" | "force-error" | "finally";
export interface LanIgnoredHostPlan {
    proceed: boolean;
    applyUi: boolean;
    render: boolean;
    toast: boolean;
    resetBusy: boolean;
}
export function lanIgnoredDialogHostPlan(alive: boolean, phase: LanIgnoredHostPhase): LanIgnoredHostPlan {
    const off: LanIgnoredHostPlan = {proceed: false, applyUi: false, render: false, toast: false, resetBusy: false};
    const known: LanIgnoredHostPhase[] = ["remove-start", "force-start", "force-task-start", "force-progress", "force-after", "force-refresh", "force-summary", "force-error", "finally"];
    if (!known.includes(phase)) return off;
    if (phase === "finally") return {proceed: true, applyUi: alive === true, render: alive === true, toast: false, resetBusy: true};
    if (alive !== true) {
        if (phase === "force-task-start" || phase === "force-after") return {...off, proceed: true};
        return off;
    }
    if (phase === "remove-start") return {proceed: true, applyUi: true, render: true, toast: false, resetBusy: false};
    if (phase === "force-start") return {proceed: true, applyUi: true, render: true, toast: false, resetBusy: false};
    if (phase === "force-task-start") return {proceed: true, applyUi: true, render: true, toast: false, resetBusy: false};
    if (phase === "force-progress") return {proceed: true, applyUi: true, render: false, toast: false, resetBusy: false};
    if (phase === "force-after") return {proceed: true, applyUi: false, render: false, toast: false, resetBusy: false};
    if (phase === "force-refresh") return {proceed: true, applyUi: true, render: false, toast: false, resetBusy: false};
    if (phase === "force-summary") return {proceed: true, applyUi: true, render: true, toast: true, resetBusy: false};
    if (phase === "force-error") return {proceed: true, applyUi: true, render: true, toast: true, resetBusy: false};
    return off;
}

/** 测试用：0.6.1039 已忽略的对端删除弹窗强制同步循环与收尾宿主脱离门控（8 项）。 */
export function lanIgnoredDialogHost1039ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const removeStartLive = lanIgnoredDialogHostPlan(true, "remove-start");
    const forceStartLive = lanIgnoredDialogHostPlan(true, "force-start");
    const removeStartDead = lanIgnoredDialogHostPlan(false, "remove-start");
    const forceStartDead = lanIgnoredDialogHostPlan(false, "force-start");
    const taskStartLive = lanIgnoredDialogHostPlan(true, "force-task-start");
    const taskStartDead = lanIgnoredDialogHostPlan(false, "force-task-start");
    const progressLive = lanIgnoredDialogHostPlan(true, "force-progress");
    const progressDead = lanIgnoredDialogHostPlan(false, "force-progress");
    const afterLive = lanIgnoredDialogHostPlan(true, "force-after");
    const afterDead = lanIgnoredDialogHostPlan(false, "force-after");
    const refreshLive = lanIgnoredDialogHostPlan(true, "force-refresh");
    const refreshDead = lanIgnoredDialogHostPlan(false, "force-refresh");
    const summaryLive = lanIgnoredDialogHostPlan(true, "force-summary");
    const summaryDead = lanIgnoredDialogHostPlan(false, "force-summary");
    const errorLive = lanIgnoredDialogHostPlan(true, "force-error");
    const errorDead = lanIgnoredDialogHostPlan(false, "force-error");
    const finLive = lanIgnoredDialogHostPlan(true, "finally");
    const finDead = lanIgnoredDialogHostPlan(false, "finally");
    const unknownLive = lanIgnoredDialogHostPlan(true, "unknown" as LanIgnoredHostPhase);
    const unknownDead = lanIgnoredDialogHostPlan(false, "unknown" as LanIgnoredHostPhase);
    const off = (p: LanIgnoredHostPlan): boolean => p.proceed === false && p.applyUi === false && p.render === false && p.toast === false && p.resetBusy === false;
    const checks = [
        {name: "忽略删除弹窗存活时允许移除标记与强制同步启动并写状态重绘", pass: removeStartLive.proceed === true && removeStartLive.applyUi === true && removeStartLive.render === true && forceStartLive.proceed === true && forceStartLive.applyUi === true && forceStartLive.render === true},
        {name: "忽略删除弹窗已关闭时移除标记与强制同步启动均拒绝且静默", pass: off(removeStartDead) && off(forceStartDead)},
        {name: "强制同步多任务循环中弹窗关闭仍继续后续任务但不写状态不重绘", pass: taskStartLive.proceed === true && taskStartLive.applyUi === true && taskStartLive.render === true && taskStartDead.proceed === true && taskStartDead.applyUi === false && taskStartDead.render === false && taskStartDead.toast === false},
        {name: "强制同步进度回调仅弹窗存活时写回状态", pass: progressLive.proceed === true && progressLive.applyUi === true && progressDead.applyUi === false && progressDead.render === false},
        {name: "强制同步任务完成后内部计数继续累计且不回写界面", pass: afterLive.proceed === true && afterLive.applyUi === false && afterDead.proceed === true && afterDead.applyUi === false && afterDead.render === false},
        {name: "强制同步刷新完成后仅存活弹窗继续摘要，关闭立即结束", pass: refreshLive.proceed === true && refreshLive.applyUi === true && off(refreshDead)},
        {name: "强制同步摘要与失败提示仅弹窗存活时写状态重绘并提示", pass: summaryLive.applyUi === true && summaryLive.render === true && summaryLive.toast === true && off(summaryDead) && errorLive.applyUi === true && errorLive.render === true && errorLive.toast === true && off(errorDead)},
        {name: "忽略删除弹窗收尾始终复位忙碌标记且仅存活时重绘，未知阶段一律拒绝", pass: finLive.resetBusy === true && finLive.render === true && finLive.applyUi === true && finDead.proceed === true && finDead.resetBusy === true && finDead.render === false && finDead.applyUi === false && off(unknownLive) && off(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 测试用：0.6.951 已忽略的对端删除弹窗生命周期与异步写回门控（8 项）。 */
export function lanIgnoredDialogLifecycle0951ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanIgnoredForceSummaryAction(true, false);
    const failAlive = lanIgnoredForceSummaryAction(true, true);
    const okClosed = lanIgnoredForceSummaryAction(false, false);
    const failClosed = lanIgnoredForceSummaryAction(false, true);
    const checks = [
        {name: "忽略删除弹窗存活且为最新刷新时允许写回", pass: lanIgnoredLoadApplies(true, 2, 2) === true},
        {name: "忽略删除弹窗关闭后刷新结果不写回", pass: lanIgnoredLoadApplies(false, 2, 2) === false},
        {name: "忽略删除旧刷新晚到时不覆盖最新结果", pass: lanIgnoredLoadApplies(true, 1, 2) === false},
        {name: "忽略删除弹窗关闭后异步 UI 写回跳过", pass: lanIgnoredAsyncUiApplies(true) === true && lanIgnoredAsyncUiApplies(false) === false},
        {name: "强制同步全部成功且弹窗存活时提示 info", pass: okAlive.showInfo === true && okAlive.showError === false},
        {name: "强制同步存在失败且弹窗存活时提示 error", pass: failAlive.showInfo === false && failAlive.showError === true},
        {name: "强制同步摘要关闭后成功失败均静默", pass: okClosed.showInfo === false && okClosed.showError === false && failClosed.showInfo === false && failClosed.showError === false},
        {name: "移除标记完成写回仅在弹窗存活时执行", pass: lanIgnoredRemoveUiAction(true).applyUi === true && lanIgnoredRemoveUiAction(false).applyUi === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanIgnoredDeletesDialog(plugin: LanIgnoredDialogPlugin, initialTaskId?: string): Dialog {
    let entries: LanIgnoredRemoteDelete[] = [];
    let tasks: LanSyncTask[] = [];
    let taskFilter = initialTaskId || "__all__";
    let search = "";
    let busy = false;
    let status = "";
    let statusError = false;
    const selected = new Set<string>();
    const expandedGroups = new Set<string>();
    // 大文件夹分组按批显示:一次只渲染 200 行,避免 9000+ 标记同时展开/重绘把窗口卡死
    const groupLimits = new Map<string, number>();
    let entryIndex = new Map<string, LanIgnoredRemoteDelete>();
    let lastGroupsByKey = new Map<string, IgnoredGroup>();
    let lastVisible: LanIgnoredRemoteDelete[] = [];
    let closed = false;
    let loadSeq = 0;
    let searchTimer: ReturnType<typeof setTimeout> | undefined;

    const content = `
        <div class="syfe-ignored">
            <div class="syfe-ignored__banner">
                <svg><use xlink:href="#iconEyeoff"></use></svg>
                <div>
                    <b>已忽略的其他端删除</b>
                    <p>对端删除文件/文件夹时，本端保留文件并记录「该端已删除」标记；之后同步不会把这些内容自动传回对端。
                    如果对端重新创建了之前删除的文件，标记会自动清除并恢复正常同步与冲突比较。也可以在这里强制同步过去或移除标记。</p>
                </div>
            </div>
            <div class="syfe-ignored__bar">
                <select class="b3-select syfe-ignored__task" id="syfe-ignored-task"></select>
                <input class="b3-text-field syfe-ignored__search" id="syfe-ignored-search" placeholder="搜索路径 / 对端 / 任务…" />
                <button class="b3-button b3-button--outline" id="syfe-ignored-refresh" title="重新读取标记列表">
                    <svg><use xlink:href="#iconRefresh"></use></svg>刷新
                </button>
            </div>
            <div class="syfe-ignored__summary" id="syfe-ignored-summary"></div>
            <div class="syfe-ignored__list" id="syfe-ignored-list"></div>
            <div class="syfe-ignored__status${statusError ? " syfe-ignored__status--err" : ""}" id="syfe-ignored-status"></div>
            <div class="syfe-ignored__foot">
                <label class="syfe-ignored__selectall" title="全选当前筛选结果">
                    <input type="checkbox" id="syfe-ignored-all" /> 全选当前列表
                </label>
                <span class="syfe-ignored__selcount" id="syfe-ignored-selcount"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-ignored-remove-selected">移除所选标记</button>
                <button class="b3-button b3-button--outline" id="syfe-ignored-force-selected">
                    <svg><use xlink:href="#iconPlay"></use></svg>强制同步所选
                </button>
            </div>
        </div>`;

    const dialog = new Dialog({
        title: "已忽略的对端删除",
        width: "800px",
        height: "700px",
        content,
    });
    const root = dialog.element.querySelector(".syfe-ignored") as HTMLElement;
    const taskSel = root.querySelector("#syfe-ignored-task") as HTMLSelectElement;
    const searchInput = root.querySelector("#syfe-ignored-search") as HTMLInputElement;
    const refreshBtn = root.querySelector("#syfe-ignored-refresh") as HTMLButtonElement;
    const summaryEl = root.querySelector("#syfe-ignored-summary") as HTMLElement;
    const listEl = root.querySelector("#syfe-ignored-list") as HTMLElement;
    const statusEl = root.querySelector("#syfe-ignored-status") as HTMLElement;
    const allCheck = root.querySelector("#syfe-ignored-all") as HTMLInputElement;
    const selCountEl = root.querySelector("#syfe-ignored-selcount") as HTMLElement;
    const removeSelectedBtn = root.querySelector("#syfe-ignored-remove-selected") as HTMLButtonElement;
    const forceSelectedBtn = root.querySelector("#syfe-ignored-force-selected") as HTMLButtonElement;
    const alive = (): boolean => !closed && dialog.element.isConnected;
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

    const visibleEntries = (): LanIgnoredRemoteDelete[] => {
        const q = search.trim().toLowerCase();
        return entries.filter(e => {
            if (taskFilter !== "__all__" && e.taskId !== taskFilter) return false;
            if (!q) return true;
            const task = taskById(e.taskId);
            const hay = [e.path, e.dir || "", e.peerLabel || "", e.remoteIdentity || "", task?.name || "", task?.remoteUrl || ""]
                .join("\n").toLowerCase();
            return hay.includes(q);
        });
    };

    const visibleGroups = (vis: LanIgnoredRemoteDelete[] = visibleEntries()): IgnoredGroup[] => {
        const map = new Map<string, IgnoredGroup>();
        for (const e of vis) {
            const key = groupKeyOf(e);
            let g = map.get(key);
            if (!g) {
                g = {
                    key,
                    taskId: e.taskId,
                    taskName: taskNameOf(e.taskId),
                    task: taskById(e.taskId),
                    dir: e.dir,
                    entries: [],
                };
                map.set(key, g);
            }
            g.entries.push(e);
        }
        for (const g of map.values()) {
            g.entries.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
        }
        return Array.from(map.values()).sort((a, b) => {
            if (!!a.dir !== !!b.dir) return a.dir ? -1 : 1;
            const pa = a.dir || a.entries[0]?.path || "";
            const pb = b.dir || b.entries[0]?.path || "";
            if (a.taskName !== b.taskName) return a.taskName.localeCompare(b.taskName, "zh-CN");
            return pa.localeCompare(pb, "zh-CN");
        });
    };

    const selectedEntries = (): LanIgnoredRemoteDelete[] => entries.filter(e => selected.has(entryKey(e)));

    const updateFooter = (vis: LanIgnoredRemoteDelete[] = visibleEntries()): void => {
        const selectedVisible = vis.filter(e => selected.has(entryKey(e)));
        const allOn = vis.length > 0 && selectedVisible.length === vis.length;
        allCheck.checked = allOn;
        allCheck.indeterminate = selectedVisible.length > 0 && !allOn;
        allCheck.disabled = !vis.length || busy;
        selCountEl.textContent = selected.size ? `已选 ${selected.size} 个文件` : "";
        removeSelectedBtn.disabled = busy || selected.size === 0;
        forceSelectedBtn.disabled = busy || selected.size === 0;
        refreshBtn.disabled = busy;
    };

    const renderTaskSelect = (): void => {
        const counts = new Map<string, number>();
        for (const e of entries) counts.set(e.taskId, (counts.get(e.taskId) || 0) + 1);
        if (taskFilter !== "__all__" && !counts.has(taskFilter) && taskFilter !== initialTaskId) taskFilter = "__all__";
        const opts: string[] = [`<option value="__all__">全部任务（${entries.length}）</option>`];
        const seen = new Set<string>();
        for (const t of tasks) {
            if (!counts.has(t.id) && t.id !== taskFilter) continue;
            seen.add(t.id);
            opts.push(`<option value="${esc(t.id)}">${esc(t.name || t.id)}（${counts.get(t.id) || 0}）</option>`);
        }
        // 已删除任务留下的标记也要能管理
        for (const [id, count] of counts) {
            if (seen.has(id)) continue;
            opts.push(`<option value="${esc(id)}">${esc(id)}（任务已删除，${count}）</option>`);
        }
        taskSel.innerHTML = opts.join("");
        taskSel.value = taskFilter;
    };

    const renderList = (): void => {
        if (!lanIgnoredAsyncUiApplies(alive())) return;
        const vis = visibleEntries();
        lastVisible = vis;
        const groups = visibleGroups(vis);
        lastGroupsByKey = new Map(groups.map(g => [g.key, g]));
        const folderCount = groups.filter(g => g.dir).length;
        summaryEl.textContent = entries.length
            ? `共 ${entries.length} 个文件${folderCount ? `，${folderCount} 个文件夹分组` : ""}${taskFilter !== "__all__" || search.trim() ? `；当前筛选 ${vis.length} 个` : ""}`
            : "暂无已忽略的对端删除标记";
        statusEl.textContent = status;
        statusEl.classList.toggle("syfe-ignored__status--err", statusError);

        if (!groups.length) {
            listEl.innerHTML = `<div class="syfe-ignored__empty">
                <svg><use xlink:href="#iconCheck"></use></svg>
                <b>${entries.length ? "没有匹配当前筛选的标记" : "没有需要处理的已忽略删除"}</b>
                <span>${entries.length ? "换个任务或搜索关键词试试" : "在任务里开启「忽略对端删除」后，对端删除的文件/文件夹会出现在这里"}</span>
            </div>`;
            updateFooter(vis);
            return;
        }

        const renderFileRow = (e: LanIgnoredRemoteDelete, inDir: boolean): string => {
            const key = entryKey(e);
            const checked = selected.has(key);
            const task = taskById(e.taskId);
            const blocker = taskPushBlocker(task);
            const peer = e.peerLabel || e.remoteIdentity || task?.remoteUrl || "对端";
            const relPath = inDir && e.dir && e.path.startsWith(e.dir + "/") ? e.path.slice(e.dir.length + 1) : e.path;
            const meta = [
                inDir ? "" : (task?.name || taskNameOf(e.taskId)),
                `对端：${peer}`,
                `标记于 ${fmtTime(e.markedAt)}`,
                fmtSize(e.size),
            ].filter(Boolean).join(" · ");
            return `<div class="syfe-ignored__file${checked ? " syfe-ignored__file--on" : ""}" data-entry="${esc(key)}">
                <input type="checkbox" data-check-entry="${esc(key)}"${checked ? " checked" : ""}${busy ? " disabled" : ""} />
                <svg class="syfe-ignored__fileicon"><use xlink:href="#iconFiles"></use></svg>
                <div class="syfe-ignored__filebody">
                    <div class="syfe-ignored__path" title="${esc(e.path)}">${esc(relPath)}</div>
                    <div class="syfe-ignored__meta">${esc(meta)}</div>
                </div>
                <div class="syfe-ignored__rowactions">
                    <button class="b3-button b3-button--text" data-force-entry="${esc(key)}" title="${esc(blocker || "强制把本端文件重新同步到对端，成功后清除标记")}"${blocker || busy ? " disabled" : ""}>同步过去</button>
                    <button class="b3-button b3-button--text" data-remove-entry="${esc(key)}" title="只移除标记，不删除文件"${busy ? " disabled" : ""}>移除标记</button>
                </div>
            </div>`;
        };

        listEl.innerHTML = groups.map(g => {
            const keys = g.entries.map(entryKey);
            const selectedCount = keys.filter(k => selected.has(k)).length;
            const allSel = selectedCount === keys.length;
            const someSel = selectedCount > 0 && !allSel;
            const blocker = taskPushBlocker(g.task);
            const first = g.entries[0];
            const peerSet = new Set<string>();
            for (const e of g.entries) peerSet.add(e.peerLabel || e.remoteIdentity || g.task?.remoteUrl || "对端");
            const peerText = peerSet.size === 1 ? Array.from(peerSet)[0] : `${peerSet.size} 个对端`;
            const latest = Math.max(...g.entries.map(e => e.markedAt || 0));
            const timeText = g.entries.length > 1 ? `最近标记于 ${fmtTime(latest)}` : `标记于 ${fmtTime(latest)}`;
            if (g.dir) {
                const expanded = expandedGroups.has(g.key);
                const limit = expanded ? Math.max(EXPAND_STEP, groupLimits.get(g.key) || EXPAND_STEP) : COLLAPSED_PREVIEW;
                const visibleChildren = expanded ? g.entries.slice(0, limit) : g.entries.slice(0, COLLAPSED_PREVIEW);
                const more = g.entries.length - visibleChildren.length;
                return `<div class="syfe-ignored__group syfe-ignored__group--dir" data-group="${esc(g.key)}">
                    <div class="syfe-ignored__grouphead">
                        <input type="checkbox" data-check-group="${esc(g.key)}"${allSel ? " checked" : ""}${someSel ? " data-indeterminate=\"1\"" : ""}${busy ? " disabled" : ""} />
                        <svg class="syfe-ignored__diricon"><use xlink:href="#iconFolder"></use></svg>
                        <div class="syfe-ignored__groupbody">
                            <div class="syfe-ignored__path" title="${esc(g.dir)}">${esc(g.dir)}</div>
                            <div class="syfe-ignored__meta">${esc([
                                "文件夹",
                                `${g.entries.length} 个文件`,
                                g.taskName,
                                `对端：${peerText}`,
                                timeText,
                            ].join(" · "))}</div>
                        </div>
                        <div class="syfe-ignored__rowactions">
                            <button class="b3-button b3-button--text" data-force-group="${esc(g.key)}" title="${esc(blocker || "强制把该文件夹下的本端文件重新同步到对端，成功后清除标记")}"${blocker || busy ? " disabled" : ""}>
                                <svg><use xlink:href="#iconPlay"></use></svg>强制同步过去
                            </button>
                            <button class="b3-button b3-button--text" data-remove-group="${esc(g.key)}" title="只移除该文件夹分组的标记，不删除文件"${busy ? " disabled" : ""}>移除标记</button>
                        </div>
                    </div>
                    <div class="syfe-ignored__children">
                        ${visibleChildren.map(e => renderFileRow(e, true)).join("")}
                        ${more > 0 ? `<button class="b3-button b3-button--text syfe-ignored__more" data-toggle-group="${esc(g.key)}"${expanded ? ' data-more-group="1"' : ""}>${expanded ? `再显示 ${Math.min(EXPAND_STEP, more)} 个（剩余 ${more}）` : `展开其余 ${more} 个文件`}</button>` : ""}
                        ${expanded && g.entries.length > COLLAPSED_PREVIEW ? `<button class="b3-button b3-button--text syfe-ignored__more" data-toggle-group="${esc(g.key)}">收起</button>` : ""}
                    </div>
                </div>`;
            }
            return renderFileRow(first, false);
        }).join("");

        // 回填 indeterminate 状态
        for (const box of Array.from(listEl.querySelectorAll<HTMLInputElement>("input[data-check-group][data-indeterminate='1']"))) {
            box.indeterminate = true;
        }
        updateFooter(vis);
    };

    const refresh = async (keepStatus = false): Promise<void> => {
        if (!lanIgnoredAsyncUiApplies(alive())) return;
        const seq = ++loadSeq;
        tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        const nextEntries = await listLanIgnoredDeletes(plugin);
        if (!lanIgnoredLoadApplies(alive(), seq, loadSeq)) return;
        entries = nextEntries;
        entryIndex = new Map(entries.map(e => [entryKey(e), e]));
        const valid = new Set(entryIndex.keys());
        for (const k of Array.from(selected)) if (!valid.has(k)) selected.delete(k);
        if (!keepStatus) {
            status = "";
            statusError = false;
        }
        renderTaskSelect();
        renderList();
    };

    const entryByKey = (key: string): LanIgnoredRemoteDelete | undefined => entryIndex.get(key);
    const groupByKey = (key: string): IgnoredGroup | undefined => lastGroupsByKey.get(key);

    const removeEntries = async (targets: LanIgnoredRemoteDelete[], wholeDir = false): Promise<void> => {
        const startPlan = lanIgnoredDialogHostPlan(alive(), "remove-start");
        if (busy || !targets.length || !startPlan.proceed) return;
        busy = true;
        if (startPlan.applyUi) {
            status = "正在移除标记…";
            statusError = false;
            if (startPlan.render) renderList();
        }
        try {
            let removed = 0;
            if (wholeDir) {
                const groups = new Map<string, {taskId: string; path: string; dir?: string}>();
                for (const e of targets) {
                    const path = e.dir || e.path;
                    groups.set(`${e.taskId}\u0000${path}`, {taskId: e.taskId, path, dir: e.dir});
                }
                for (const g of groups.values()) {
                    removed += await removeLanIgnoredDelete(plugin, g.taskId, g.path, g.dir ? {includeDir: g.dir} : undefined);
                }
            } else {
                for (const e of targets) {
                    removed += await removeLanIgnoredDelete(plugin, e.taskId, e.path);
                }
            }
            if (!lanIgnoredRemoveUiAction(alive()).applyUi) return;
            status = `已移除 ${removed} 个标记。若任务仍开启「忽略对端删除」，下次同步看到对端删除时会再次标记。`;
            statusError = false;
            await refresh(true);
            if (!lanIgnoredRemoveUiAction(alive()).applyUi) return;
            renderList();
        } catch (e) {
            if (!lanIgnoredRemoveUiAction(alive()).applyUi) return;
            status = `移除标记失败：${(e as Error)?.message || e}`;
            statusError = true;
            renderList();
        } finally {
            const finPlan = lanIgnoredDialogHostPlan(alive(), "finally");
            if (finPlan.resetBusy) busy = false;
            if (finPlan.render) renderList();
        }
    };

    const forceEntries = async (targets: LanIgnoredRemoteDelete[]): Promise<void> => {
        if (busy || !targets.length) return;
        const byTask = new Map<string, LanIgnoredRemoteDelete[]>();
        for (const e of targets) {
            if (!byTask.has(e.taskId)) byTask.set(e.taskId, []);
            byTask.get(e.taskId)!.push(e);
        }
        const runnable: Array<{task: LanSyncTask; list: LanIgnoredRemoteDelete[]}> = [];
        const problems: string[] = [];
        for (const [taskId, list] of byTask) {
            const task = taskById(taskId);
            const blocker = taskPushBlocker(task);
            if (!task) {
                problems.push(`任务 ${taskId} 已删除，无法同步`);
                continue;
            }
            if (blocker) {
                problems.push(`任务「${task.name || task.id}」${blocker}`);
                continue;
            }
            runnable.push({task, list});
        }
        if (!runnable.length) {
            if (!lanIgnoredAsyncUiApplies(alive())) return;
            status = problems.join("；") || "没有可同步的任务";
            statusError = true;
            renderList();
            showMessage(status, 3500, "error");
            return;
        }
        const forceStart = lanIgnoredDialogHostPlan(alive(), "force-start");
        if (!forceStart.proceed) return;
        busy = true;
        if (forceStart.applyUi) {
            statusError = false;
            status = "正在强制同步到对端…";
            if (forceStart.render) renderList();
        }
        let pushed = 0;
        const failures: string[] = [];
        const attempted = runnable.flatMap(r => r.list);
        try {
            for (const {task, list} of runnable) {
                const paths = list.map(e => e.path);
                const taskStart = lanIgnoredDialogHostPlan(alive(), "force-task-start");
                if (!taskStart.proceed) break;
                if (taskStart.applyUi) {
                    status = `正在强制同步「${task.name || task.id}」${paths.length} 个文件到对端…`;
                    if (taskStart.render) renderList();
                }
                try {
                    const report = await runLanSync(plugin as any, task, false, msg => {
                        const progress = lanIgnoredDialogHostPlan(alive(), "force-progress");
                        if (!progress.applyUi) return;
                        status = `「${task.name || task.id}」：${msg}`;
                        statusEl.textContent = status;
                    }, {
                        trigger: "manual",
                        onlyPaths: paths,
                        forcePaths: paths,
                    });
                    const after = lanIgnoredDialogHostPlan(alive(), "force-after");
                    if (after.proceed) {
                        pushed += report.pushed.length;
                        const pushedSet = new Set(report.pushed);
                        const notPushed = list.filter(e => !pushedSet.has(e.path));
                        if (notPushed.length) {
                            const skipped = report.skipped?.slice(0, 3) || [];
                            if (skipped.length) failures.push(`「${task.name || task.id}」未全部完成：${skipped.join("；")}`);
                            if (report.cancelled) failures.push(`「${task.name || task.id}」同步被取消`);
                            if (!skipped.length && !report.cancelled && !report.pushed.length) {
                                failures.push(`「${task.name || task.id}」没有文件被推送（可能本端文件已不存在或对端不可写）`);
                            }
                        }
                    }
                } catch (e) {
                    failures.push(`「${task.name || task.id}」同步失败：${(e as Error)?.message || e}`);
                }
            }
            // 以刷新后的真实标记列表为准：引擎可能清除了标记但未推送（如本端文件已缺失），
            // 不能直接用 report.pushed 反推剩余标记数。
            await refresh(true);
            const refreshPlan = lanIgnoredDialogHostPlan(alive(), "force-refresh");
            if (!refreshPlan.proceed) return;
            const remaining = attempted.filter(e => entries.some(x => x.taskId === e.taskId && x.path === e.path)).length;
            const parts = [`已强制同步 ${pushed} 个文件到对端`];
            if (remaining) parts.push(`仍有 ${remaining} 个文件保留标记`);
            if (problems.length) parts.push(problems.join("；"));
            if (failures.length) {
                parts.push(failures.join("；"));
                statusError = true;
            }
            const summaryPlan = lanIgnoredDialogHostPlan(alive(), "force-summary");
            if (summaryPlan.applyUi) {
                status = parts.join("；") + "。";
                if (summaryPlan.render) renderList();
            }
            if (summaryPlan.toast) {
                if (failures.length) showMessage(status, 5000, "error");
                else showMessage(status, 3000, "info");
            }
        } catch (e) {
            const errorPlan = lanIgnoredDialogHostPlan(alive(), "force-error");
            if (!errorPlan.applyUi) return;
            status = `强制同步失败：${(e as Error)?.message || e}`;
            statusError = true;
            if (errorPlan.render) renderList();
            if (errorPlan.toast) showMessage(status, 4500, "error");
        } finally {
            const finPlan = lanIgnoredDialogHostPlan(alive(), "finally");
            if (finPlan.resetBusy) busy = false;
            if (finPlan.render) renderList();
        }
    };

    // 勾选状态只改已有 DOM,不重建整份列表(9000+ 条目时重建一次会卡住窗口)
    const syncSelectionDom = (): void => {
        for (const box of Array.from(listEl.querySelectorAll<HTMLInputElement>("input[data-check-entry]"))) {
            const key = box.dataset.checkEntry || "";
            const on = selected.has(key);
            if (box.checked !== on) box.checked = on;
            box.closest(".syfe-ignored__file")?.classList.toggle("syfe-ignored__file--on", on);
        }
        for (const box of Array.from(listEl.querySelectorAll<HTMLInputElement>("input[data-check-group]"))) {
            const g = groupByKey(box.dataset.checkGroup || "");
            if (!g) continue;
            let n = 0;
            for (const e of g.entries) if (selected.has(entryKey(e))) n++;
            box.checked = n > 0 && n === g.entries.length;
            box.indeterminate = n > 0 && n < g.entries.length;
        }
        updateFooter(lastVisible);
    };

    // 事件绑定
    taskSel.addEventListener("change", () => {
        taskFilter = taskSel.value || "__all__";
        status = "";
        renderList();
    });
    searchInput.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            searchTimer = undefined;
            if (!lanIgnoredAsyncUiApplies(alive())) return;
            search = searchInput.value;
            renderList();
        }, 120);
    });
    refreshBtn.addEventListener("click", () => { void refresh(); });
    allCheck.addEventListener("change", () => {
        const vis = lastVisible;
        if (allCheck.checked) for (const e of vis) selected.add(entryKey(e));
        else for (const e of vis) selected.delete(entryKey(e));
        syncSelectionDom();
    });
    removeSelectedBtn.addEventListener("click", () => { void removeEntries(selectedEntries()); });
    forceSelectedBtn.addEventListener("click", () => { void forceEntries(selectedEntries()); });

    root.addEventListener("change", (ev) => {
        const input = ev.target as HTMLInputElement;
        if (!input || input.tagName !== "INPUT" || input.type !== "checkbox") return;
        if (input.dataset.checkEntry) {
            const key = input.dataset.checkEntry;
            if (input.checked) selected.add(key); else selected.delete(key);
            syncSelectionDom();
            return;
        }
        if (input.dataset.checkGroup) {
            const group = groupByKey(input.dataset.checkGroup);
            if (!group) return;
            for (const e of group.entries) {
                if (input.checked) selected.add(entryKey(e));
                else selected.delete(entryKey(e));
            }
            syncSelectionDom();
        }
    });

    root.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const btn = target.closest("button") as HTMLButtonElement | null;
        if (!btn || btn.disabled) return;
        const ds = btn.dataset;
        if (ds.forceEntry) {
            const e = entryByKey(ds.forceEntry);
            if (e) void forceEntries([e]);
        } else if (ds.removeEntry) {
            const e = entryByKey(ds.removeEntry);
            if (e) void removeEntries([e]);
        } else if (ds.forceGroup) {
            const g = groupByKey(ds.forceGroup);
            if (g) void forceEntries(g.entries);
        } else if (ds.removeGroup) {
            const g = groupByKey(ds.removeGroup);
            if (g) void removeEntries(g.entries, !!g.dir);
        } else if (ds.toggleGroup) {
            const key = ds.toggleGroup;
            if (ds.moreGroup) {
                groupLimits.set(key, (groupLimits.get(key) || EXPAND_STEP) + EXPAND_STEP);
            } else if (expandedGroups.has(key)) {
                expandedGroups.delete(key);
            } else {
                expandedGroups.add(key);
                groupLimits.set(key, EXPAND_STEP);
            }
            renderList();
        }
    });

    // 防止误触「移除全部」没有入口；close 时清掉搜索防抖
    dialog.element.addEventListener("close", () => {
        clearTimeout(searchTimer);
        searchTimer = undefined;
    });
    void refresh();
    return attachDialogHost(plugin, dialog, "lanIgnoredDeletes", "已忽略的对端删除");
}