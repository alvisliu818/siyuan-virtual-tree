// 局域网同步「最近变更」对话框：合并所有任务的最近新增/修改/删除文件。
// 参考 Syncthing Android RecentChangesActivity / RecentChangesScreen：
// 任务筛选、搜索、相对/精确时间切换、清空、刷新，非删除项点击打开本端文件。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    LAN_RECENT_CHANGES_EVENT,
    LAN_RECENT_CHANGES_KEY,
    LanRecentChange,
    canOpenLanRecentChange,
    clearLanRecentChanges,
    fileNameOfRecentPath,
    filterLanRecentChanges,
    formatLanRecentFolderPath,
    formatLanRecentTime,
    lanRecentActionLabel,
    lanRecentTypeLabel,
    listLanRecentChanges,
} from "../api/lan-sync-recent-changes";
import {parseLanSyncTasks} from "../api/lan-sync";
import {deviceLocalRoot} from "../utils/sync-root";
import {openWithExternalApp} from "../utils/external-app";
import {saveConfig} from "../utils/config";
import {attachDialogHost} from "../tabs/dialog-host-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function taskLabelOf(change: LanRecentChange): string {
    return change.taskName || change.taskId || "任务";
}

/** 0.6.1000：最近变更清空确认执行计划；弹窗销毁或脱离文档后不执行数据清空、不写回界面也不提示。 */
export function lanRecentClearExecutionPlan(alive: boolean, connected: boolean): {clearData: boolean; applyUi: boolean; toast: boolean} {
    const live = lanRecentUiApplies(alive, connected);
    return {clearData: live, applyUi: live, toast: live};
}

/** 测试用：0.6.1000 最近变更清空确认在弹窗关闭或脱离后不执行数据清空（8 项）。 */
export function lanRecentClearExecution1000ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const live = lanRecentClearExecutionPlan(true, true);
    const closed = lanRecentClearExecutionPlan(false, true);
    const detached = lanRecentClearExecutionPlan(true, false);
    const closedDetached = lanRecentClearExecutionPlan(false, false);
    const legacyAlive = lanRecentClearAfterAction(true, true);
    const legacyClosed = lanRecentClearAfterAction(false, true);
    const checks = [
        {name: "最近变更清空存活且挂载允许清空数据", pass: live.clearData === true},
        {name: "最近变更清空存活且挂载允许写回界面并提示", pass: live.applyUi === true && live.toast === true},
        {name: "最近变更弹窗关闭后不执行清空数据", pass: closed.clearData === false && closed.applyUi === false && closed.toast === false},
        {name: "最近变更弹窗脱离文档后不执行清空数据", pass: detached.clearData === false && detached.applyUi === false && detached.toast === false},
        {name: "最近变更弹窗关闭且脱离后不执行清空数据", pass: closedDetached.clearData === false && closedDetached.applyUi === false && closedDetached.toast === false},
        {name: "最近变更清空计划与界面写回门控保持一致", pass: live.applyUi === legacyAlive.applyUi && live.toast === legacyAlive.toast && closed.applyUi === legacyClosed.applyUi && closed.toast === legacyClosed.toast},
        {name: "最近变更关闭后清空确认无数据副作用且静默", pass: closed.clearData === false && closed.applyUi === false && closed.toast === false},
        {name: "最近变更脱离后清空确认无数据副作用且静默", pass: detached.clearData === false && detached.applyUi === false && detached.toast === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.957：最近变更弹窗存活且已挂载时允许渲染或事件调度。 */
export function lanRecentUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.957：清空确认后的界面写回与提示仅在弹窗存活时执行；数据清空动作始终保留。 */
export function lanRecentClearAfterAction(alive: boolean, connected: boolean): {applyUi: boolean; toast: boolean} {
    const live = lanRecentUiApplies(alive, connected);
    return {applyUi: live, toast: live};
}

/** 0.6.957：打开本端文件的异步失败提示仅在弹窗存活且已挂载时弹出。 */
export function lanRecentOpenFailureApplies(alive: boolean, connected: boolean): boolean {
    return lanRecentUiApplies(alive, connected);
}

/** 测试用：0.6.957 最近变更弹窗生命周期与事件/清空/打开异步门控（8 项）。 */
export function lanRecentDialogLifecycle0957ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const clearAlive = lanRecentClearAfterAction(true, true);
    const clearClosed = lanRecentClearAfterAction(false, true);
    const clearDetached = lanRecentClearAfterAction(true, false);
    const checks = [
        {name: "最近变更弹窗存活且挂载时允许渲染", pass: lanRecentUiApplies(true, true) === true},
        {name: "最近变更弹窗关闭后渲染跳过", pass: lanRecentUiApplies(false, true) === false},
        {name: "最近变更弹窗脱离文档后渲染跳过", pass: lanRecentUiApplies(true, false) === false},
        {name: "最近变更弹窗关闭且脱离后事件调度跳过", pass: lanRecentUiApplies(false, false) === false},
        {name: "最近变更刷新按钮存活且挂载时允许提示", pass: lanRecentUiApplies(true, true) === true},
        {name: "打开本端文件失败仅在存活且挂载时提示错误", pass: lanRecentOpenFailureApplies(true, true) === true && lanRecentOpenFailureApplies(false, true) === false && lanRecentOpenFailureApplies(true, false) === false},
        {name: "清空确认存活且挂载时写回界面并提示", pass: clearAlive.applyUi === true && clearAlive.toast === true},
        {name: "清空确认关闭或脱离后不写回界面不提示", pass: clearClosed.applyUi === false && clearClosed.toast === false && clearDetached.applyUi === false && clearDetached.toast === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

async function openRecentChangeLocal(plugin: any, change: LanRecentChange, isAlive: () => boolean = () => true): Promise<void> {
    if (!canOpenLanRecentChange(change)) return;
    const task = parseLanSyncTasks(plugin?.config?.lanSyncTasks).find(t => t.id === change.taskId);
    if (!task) {
        if (isAlive()) showMessage("任务配置已不存在，无法打开本端文件", 3500, "error");
        return;
    }
    const root = deviceLocalRoot(task);
    if (!root) {
        if (isAlive()) showMessage("任务本端目录为空，无法打开文件", 3500, "error");
        return;
    }
    const rel = change.path.replace(/^[\\/]+/, "");
    const abs = `${root.replace(/[\\/]+$/, "")}/${rel}`;
    try {
        await openWithExternalApp(abs);
    } catch (e) {
        if (isAlive()) showMessage(`打开失败：${(e as Error)?.message || e}`, 4000, "error");
    }
}

export function openLanSyncRecentChangesDialog(plugin?: any): Dialog {
    const activePlugin = plugin || (window as any)?.syfePlugin;
    let all: LanRecentChange[] = listLanRecentChanges();
    let taskFilter = "";
    let query = "";
    let exactTimes = activePlugin?.config?.lanSyncShowExactTimes === true;
    let renderTimer: ReturnType<typeof setTimeout> | null = null;

    const dialog = new Dialog({
        title: "局域网同步 · 最近变更",
        width: "1040px",
        height: "680px",
        content: `<div class="syfe-lanhist syfe-lanrecent">
            <div class="syfe-lanhist__summary" id="syfe-lanrecent-summary">正在读取…</div>
            <div class="syfe-lanevents__tools syfe-lanrecent__tools">
                <select class="b3-select" id="syfe-lanrecent-task" title="按任务筛选（参考安卓端最近变更）">
                    <option value="">全部任务</option>
                </select>
                <input class="b3-text-field" id="syfe-lanrecent-search" placeholder="搜索文件名 / 路径 / 任务 / 来源…" style="flex:1;min-width:160px" />
                <button class="b3-button b3-button--outline" id="syfe-lanrecent-exact" title="切换相对时间 / 精确时间（参考安卓端 PREF_SHOW_EXACT_TIMES）">精确时间</button>
                <span class="syfe-lanhist__status" id="syfe-lanrecent-status"></span>
            </div>
            <div class="syfe-lanhist__scroll">
                <table class="syfe-lanhist__table">
                    <thead><tr>
                        <th style="width:66px">动作</th>
                        <th style="width:32%">文件名</th>
                        <th>位置</th>
                        <th style="width:130px">来源</th>
                        <th style="width:110px">时间</th>
                    </tr></thead>
                    <tbody id="syfe-lanrecent-body"></tbody>
                </table>
                <div class="syfe-lanhist__empty" id="syfe-lanrecent-empty" style="display:none">
                    暂无最近变更。完成一次非预览同步后，会在这里记录新增 / 修改 / 删除的文件。
                </div>
            </div>
            <div class="syfe-lanhist__footer">
                <span class="syfe-lanhist__status">最多保留 100 条最近变更；点击非删除项打开本端文件，删除项不可打开。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lanrecent-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-lanrecent-clear">清空</button>
                <button class="b3-button b3-button--cancel" id="syfe-lanrecent-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const summaryEl = q("#syfe-lanrecent-summary");
    const bodyEl = q("#syfe-lanrecent-body");
    const emptyEl = q("#syfe-lanrecent-empty");
    const statusEl = q("#syfe-lanrecent-status");
    const taskSelect = q("#syfe-lanrecent-task") as HTMLSelectElement;
    const searchInput = q("#syfe-lanrecent-search") as HTMLInputElement;
    const exactBtn = q("#syfe-lanrecent-exact") as HTMLButtonElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;

    const renderTaskOptions = (): void => {
        if (!lanRecentUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const seen = new Map<string, string>();
        for (const change of all) {
            if (!seen.has(change.taskId)) seen.set(change.taskId, taskLabelOf(change));
        }
        const ids = Array.from(seen.keys()).sort((a, b) => seen.get(a)!.localeCompare(seen.get(b)!));
        if (taskFilter && !seen.has(taskFilter)) taskFilter = "";
        taskSelect.innerHTML = `<option value="">全部任务</option>${ids.map(id => `<option value="${esc(id)}">${esc(seen.get(id)!)}</option>`).join("")}`;
        taskSelect.value = taskFilter;
    };

    const render = (): void => {
        if (!lanRecentUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const visible = filterLanRecentChanges(all, {taskId: taskFilter, query});
        const deleted = all.filter(item => item.action === "deleted").length;
        const tasks = new Set(all.map(item => item.taskId)).size;
        summaryEl.innerHTML = `<span>共 ${all.length} 条</span>
            <span>涉及 ${tasks} 个任务</span>
            <span>删除 ${deleted} 条</span>
            <span>当前显示 ${visible.length} 条</span>
            ${taskFilter ? `<span>任务筛选：${esc(taskLabelOf(all.find(item => item.taskId === taskFilter)!))}</span>` : ""}`;
        searchInput.placeholder = "搜索文件名 / 路径 / 任务 / 来源…";
        if (searchInput.value !== query) searchInput.value = query;
        exactBtn.textContent = exactTimes ? "相对时间" : "精确时间";
        exactBtn.dataset.exact = exactTimes ? "1" : "0";
        exactBtn.setAttribute("aria-pressed", exactTimes ? "true" : "false");
        exactBtn.title = exactTimes
            ? "当前显示精确时间，点击切回相对时间"
            : "当前显示相对时间，点击切换精确时间（参考安卓端 PREF_SHOW_EXACT_TIMES）";
        emptyEl.style.display = visible.length ? "none" : "";
        emptyEl.textContent = all.length
            ? "没有符合当前任务/搜索条件的最近变更。"
            : "暂无最近变更。完成一次非预览同步后，会在这里记录新增 / 修改 / 删除的文件。";
        const now = Date.now();
        bodyEl.innerHTML = visible.map(change => {
            const clickable = canOpenLanRecentChange(change);
            const name = fileNameOfRecentPath(change.path);
            const folder = formatLanRecentFolderPath(change);
            const actionLabel = lanRecentActionLabel(change.action);
            const typeLabel = lanRecentTypeLabel(change.type);
            return `<tr class="syfe-lanhist__row${clickable ? " syfe-lanrecent__openable" : " syfe-lanrecent__muted"}" data-recent-id="${change.id}" data-action="${change.action}" data-source="${change.source}" title="${esc(clickable ? "点击打开本端文件" : "已删除，无法打开")}">
                <td><span class="syfe-lanhist__op syfe-lanhist__op--${change.action}">${actionLabel}</span></td>
                <td class="syfe-lanrecent__name" title="${esc(change.path)}"><svg class="syfe-lanrecent__fileicon"><use xlink:href="${change.type === "dir" ? "#iconFolder" : "#iconFile"}"></use></svg><span>${esc(name)}</span></td>
                <td class="syfe-lanrecent__path" title="${esc(`${typeLabel} · ${folder}`)}">${esc(folder)}</td>
                <td class="syfe-lanrecent__source" title="${esc(change.source === "local" ? "本机修改" : "对端修改")}">${esc(change.modifiedBy)}</td>
                <td class="syfe-lanrecent__time" title="${esc(new Date(change.time).toLocaleString())}">${esc(formatLanRecentTime(change.time, exactTimes, now))}</td>
            </tr>`;
        }).join("");
        statusEl.textContent = `${visible.length} / ${all.length} 条`;
    };

    const scheduleRender = (): void => {
        if (!lanRecentUiApplies(alive(), !!dialog.element?.isConnected) || renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            if (!lanRecentUiApplies(alive(), !!dialog.element?.isConnected)) return;
            all = listLanRecentChanges();
            renderTaskOptions();
            render();
        }, 80);
    };

    const onStorage = (e: StorageEvent): void => {
        if (e.key && e.key !== LAN_RECENT_CHANGES_KEY) return;
        scheduleRender();
    };

    window.addEventListener(LAN_RECENT_CHANGES_EVENT, scheduleRender);
    window.addEventListener("storage", onStorage);

    taskSelect.addEventListener("change", () => {
        taskFilter = taskSelect.value || "";
        render();
    });
    searchInput.addEventListener("input", () => {
        query = searchInput.value;
        render();
    });
    exactBtn.addEventListener("click", () => {
        exactTimes = !exactTimes;
        if (activePlugin?.config) {
            activePlugin.config.lanSyncShowExactTimes = exactTimes;
            try {
                void saveConfig(activePlugin, activePlugin.config).catch(() => {});
            } catch {
                /* 落盘失败只影响下次打开默认值 */
            }
        }
        render();
    });
    bodyEl.addEventListener("click", e => {
        const tr = (e.target as HTMLElement)?.closest?.("[data-recent-id]") as HTMLElement | null;
        if (!tr) return;
        const id = Number(tr.dataset.recentId);
        const change = all.find(item => item.id === id);
        if (!change || !canOpenLanRecentChange(change)) return;
        void openRecentChangeLocal(activePlugin, change, () => lanRecentUiApplies(alive(), !!dialog.element?.isConnected));
    });
    q("#syfe-lanrecent-refresh").addEventListener("click", () => {
        if (!lanRecentUiApplies(alive(), !!dialog.element?.isConnected)) return;
        all = listLanRecentChanges();
        renderTaskOptions();
        render();
        showMessage(`已加载 ${all.length} 条最近变更`, 2000, "info");
    });
    q("#syfe-lanrecent-clear").addEventListener("click", () => {
        confirm("清空最近变更", "清空最近变更记录？（只清空列表，不会删除任何文件）", () => {
            const connected = !!dialog.element?.isConnected;
            const execution = lanRecentClearExecutionPlan(alive(), connected);
            if (!execution.clearData) return;
            clearLanRecentChanges();
            const action = lanRecentClearAfterAction(alive(), connected);
            if (!action.applyUi) return;
            all = [];
            renderTaskOptions();
            render();
            if (execution.toast && action.toast) showMessage("最近变更已清空", 2500, "info");
        }, () => {});
    });
    q("#syfe-lanrecent-close").addEventListener("click", () => dialog.destroy());

    const destroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        window.removeEventListener(LAN_RECENT_CHANGES_EVENT, scheduleRender);
        window.removeEventListener("storage", onStorage);
        if (renderTimer) clearTimeout(renderTimer);
        renderTimer = null;
        destroy();
    };

    all = listLanRecentChanges();
    renderTaskOptions();
    render();
    return attachDialogHost(activePlugin, dialog, "lanRecentChanges", "最近变更");
}