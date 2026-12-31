// 局域网同步事件与系统日志对话框：参考 Syncthing /rest/system/log、/rest/system/log.txt
// 与 Syncthing Android LogActivity，在同一窗口内切换「实时事件」与「系统日志」，
// 支持按级别/关键词筛选、复制与导出 log.txt；两者都只保存在内存中。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    LAN_SYSTEM_LOG_MAX,
    LanSyncEvent,
    LanSystemLogEntry,
    LanSystemLogLevel,
    clearLanSyncEvents,
    clearLanSystemLogs,
    formatLanSyncEvents,
    formatLanSystemLogTime,
    formatLanSystemLogTxt,
    getLanSystemLogCount,
    lanEventKindLabel,
    lanEventSourceLabel,
    listLanSyncEvents,
    listLanSystemLogs,
    normalizeLanSystemLogLevel,
    subscribeLanSyncEvents,
} from "../api/lan-sync-events";
import {attachDialogHost} from "../tabs/dialog-host-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(ts: number): string {
    if (!ts) return "—";
    const d = new Date(ts);
    return `${d.toLocaleTimeString()} ${String(d.getMilliseconds()).padStart(3, "0")}`;
}

async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
        } catch {
            return false;
        }
    }
}

function downloadTextFile(name: string, text: string): void {
    const blob = new Blob([text], {type: "text/plain;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch { /* 忽略 */ }
    }, 1500);
}

export type LanLogViewMode = "events" | "system";

/** 0.6.1001：实时事件/系统日志清空确认执行计划；弹窗销毁后不执行数据清空、不写回界面也不提示。 */
export function lanEventsClearExecutionPlan(alive: boolean, mode: LanLogViewMode): {clearData: boolean; applyUi: boolean; toast: boolean} {
    const live = alive === true && (mode === "system" || mode === "events");
    return {clearData: live, applyUi: live, toast: live};
}

/** 测试用：0.6.1001 实时事件与系统日志清空确认在弹窗关闭后不执行清空（8 项）。 */
export function lanEventsClearExecution1001ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const sysLive = lanEventsClearExecutionPlan(true, "system");
    const evtLive = lanEventsClearExecutionPlan(true, "events");
    const sysClosed = lanEventsClearExecutionPlan(false, "system");
    const evtClosed = lanEventsClearExecutionPlan(false, "events");
    const legacyLive = lanEventsClearUiAction(true);
    const legacyClosed = lanEventsClearUiAction(false);
    const checks = [
        {name: "系统日志清空存活允许清空数据", pass: sysLive.clearData === true},
        {name: "系统日志清空存活允许写回界面并提示", pass: sysLive.applyUi === true && sysLive.toast === true},
        {name: "实时事件清空存活允许清空数据", pass: evtLive.clearData === true},
        {name: "实时事件清空存活允许写回界面并提示", pass: evtLive.applyUi === true && evtLive.toast === true},
        {name: "系统日志弹窗关闭后不执行清空数据", pass: sysClosed.clearData === false && sysClosed.applyUi === false && sysClosed.toast === false},
        {name: "实时事件弹窗关闭后不执行清空数据", pass: evtClosed.clearData === false && evtClosed.applyUi === false && evtClosed.toast === false},
        {name: "事件日志清空计划与界面写回门控保持一致", pass: sysLive.applyUi === legacyLive.applyUi && evtLive.applyUi === legacyLive.applyUi && sysClosed.applyUi === legacyClosed.applyUi && evtClosed.applyUi === legacyClosed.applyUi},
        {name: "事件日志关闭后清空确认无数据副作用且静默", pass: sysClosed.clearData === false && sysClosed.toast === false && evtClosed.clearData === false && evtClosed.toast === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.950：实时事件/系统日志弹窗异步 UI 写回仅在存活时执行。 */
export function lanEventsAsyncUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.950：实时事件/系统日志弹窗复制结果仅在存活时显示对应提示。 */
export function lanEventsCopyAction(alive: boolean, ok: boolean): {showOk: boolean; showError: boolean} {
    const live = alive === true;
    return {showOk: live && ok === true, showError: live && ok !== true};
}

/** 0.6.950：清空确认完成后仅存活弹窗写回界面。 */
export function lanEventsClearUiAction(alive: boolean): {applyUi: boolean} {
    return {applyUi: alive === true};
}

/** 测试用：0.6.950 实时事件/系统日志弹窗生命周期与异步写回门控（8 项）。 */
export function lanEventsDialogLifecycle0950ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanEventsCopyAction(true, true);
    const failAlive = lanEventsCopyAction(true, false);
    const okClosed = lanEventsCopyAction(false, true);
    const failClosed = lanEventsCopyAction(false, false);
    const checks = [
        {name: "实时事件弹窗存活时允许异步 UI 写回", pass: lanEventsAsyncUiApplies(true) === true},
        {name: "实时事件弹窗关闭后跳过异步 UI 写回", pass: lanEventsAsyncUiApplies(false) === false},
        {name: "实时事件弹窗存活时复制成功提示成功", pass: okAlive.showOk === true && okAlive.showError === false},
        {name: "实时事件弹窗存活时复制失败提示错误", pass: failAlive.showOk === false && failAlive.showError === true},
        {name: "实时事件弹窗关闭后复制成功提示静默", pass: okClosed.showOk === false && okClosed.showError === false},
        {name: "实时事件弹窗关闭后复制失败提示静默", pass: failClosed.showOk === false && failClosed.showError === false},
        {name: "清空确认在弹窗存活时写回界面", pass: lanEventsClearUiAction(true).applyUi === true},
        {name: "清空确认在弹窗关闭后不写回界面", pass: lanEventsClearUiAction(false).applyUi === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSyncEventsDialog(plugin?: any, initialMode: LanLogViewMode = "events"): Dialog {
    let mode: LanLogViewMode = initialMode === "system" ? "system" : "events";
    let all: LanSyncEvent[] = [];
    let filter = "";
    let levelFilter: "" | LanSystemLogLevel = "";
    let renderTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const dialog = new Dialog({
        title: "局域网实时事件与系统日志",
        width: "980px",
        height: "660px",
        content: `<div class="syfe-lanhist syfe-lanevents">
            <div class="syfe-lanhist__summary" id="syfe-lanevents-summary">正在读取…</div>
            <div class="syfe-lanevents__tools">
                <select class="b3-select" id="syfe-lanevents-view" title="切换实时事件与系统日志" style="width:124px">
                    <option value="events">实时事件</option>
                    <option value="system">系统日志</option>
                </select>
                <select class="b3-select" id="syfe-lanevents-level" title="日志级别筛选" style="width:112px">
                    <option value="">全部级别</option>
                    <option value="DEBUG">DEBUG</option>
                    <option value="INFO">INFO</option>
                    <option value="WARN">WARN</option>
                    <option value="ERROR">ERROR</option>
                </select>
                <input class="b3-text-field" id="syfe-lanevents-filter" placeholder="过滤任务 / 类型 / 内容…" style="flex:1;min-width:160px" />
                <span class="syfe-lanhist__status" id="syfe-lanevents-status"></span>
            </div>
            <div class="syfe-lanhist__scroll">
                <table class="syfe-lanhist__table">
                    <thead id="syfe-lanevents-head"></thead>
                    <tbody id="syfe-lanevents-body"></tbody>
                </table>
                <div class="syfe-lanhist__empty" id="syfe-lanevents-empty" style="display:none">
                    暂无事件。打开实时同步、修改文件或连接对端后会在这里看到过程。
                </div>
            </div>
            <div class="syfe-lanhist__footer">
                <span class="syfe-lanhist__status" id="syfe-lanevents-hint">事件只保存在内存中，最多 500 条；重启思源后清空。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lanevents-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-lanevents-copy">复制事件</button>
                <button class="b3-button b3-button--text" id="syfe-lanevents-export" style="display:none">导出 log.txt</button>
                <button class="b3-button b3-button--text" id="syfe-lanevents-clear">清空</button>
                <button class="b3-button b3-button--cancel" id="syfe-lanevents-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const summaryEl = q("#syfe-lanevents-summary");
    const headEl = q("#syfe-lanevents-head");
    const bodyEl = q("#syfe-lanevents-body");
    const emptyEl = q("#syfe-lanevents-empty");
    const statusEl = q("#syfe-lanevents-status");
    const hintEl = q("#syfe-lanevents-hint");
    const viewSelect = q("#syfe-lanevents-view") as HTMLSelectElement;
    const levelSelect = q("#syfe-lanevents-level") as HTMLSelectElement;
    const filterInput = q("#syfe-lanevents-filter") as HTMLInputElement;
    const copyBtn = q("#syfe-lanevents-copy");
    const exportBtn = q("#syfe-lanevents-export");
    viewSelect.value = mode;
    const alive = (): boolean => !closed && dialog.element.isConnected;

    const visibleEvents = (): LanSyncEvent[] => {
        const needle = filter.trim().toLowerCase();
        if (!needle) return all;
        return all.filter(event => {
            const text = `${event.taskName || ""} ${event.taskId || ""} ${lanEventSourceLabel(event.source)} ${lanEventKindLabel(event.kind)} ${event.message} ${event.detail || ""}`.toLowerCase();
            return text.includes(needle);
        });
    };

    const visibleLogs = (): LanSystemLogEntry[] => listLanSystemLogs({
        level: levelFilter,
        keyword: filter,
        limit: LAN_SYSTEM_LOG_MAX,
    });

    const syncModeUi = (): void => {
        viewSelect.value = mode;
        levelSelect.style.display = mode === "system" ? "" : "none";
        levelSelect.value = levelFilter;
        exportBtn.style.display = mode === "system" ? "" : "none";
        filterInput.placeholder = mode === "system" ? "过滤设施 / 级别 / 消息…" : "过滤任务 / 类型 / 内容…";
        hintEl.textContent = mode === "system"
            ? `系统日志只保存在内存中，最多 ${LAN_SYSTEM_LOG_MAX} 条；重启思源后清空。参考 /rest/system/log 与 Android LogActivity。`
            : "事件只保存在内存中，最多 500 条；重启思源后清空。";
        copyBtn.textContent = mode === "system" ? "复制日志" : "复制事件";
        emptyEl.textContent = mode === "system"
            ? "暂无系统日志。同步、详细调试日志与系统错误会自动记录，可用上方级别/关键字筛选。"
            : "暂无事件。打开实时同步、修改文件或连接对端后会在这里看到过程。";
    };

    const render = (): void => {
        if (!lanEventsAsyncUiApplies(alive())) return;
        if (mode === "system") {
            const list = visibleLogs();
            const total = getLanSystemLogCount();
            const errors = listLanSystemLogs({level: "ERROR", limit: LAN_SYSTEM_LOG_MAX}).length;
            summaryEl.innerHTML = `<span>共 ${total} 条</span>
                <span class="syfe-lanhist__phase--error">错误 ${errors}</span>
                ${levelFilter ? `<span>级别 ${esc(levelFilter)}</span>` : ""}
                ${filter ? `<span>当前筛选 ${list.length} 条</span>` : ""}
                <span>缓冲上限 ${LAN_SYSTEM_LOG_MAX}</span>`;
            emptyEl.style.display = list.length ? "none" : "";
            headEl.innerHTML = `<tr>
                <th style="width:190px">时间</th>
                <th style="width:76px">级别</th>
                <th style="width:110px">设施</th>
                <th>消息</th>
            </tr>`;
            bodyEl.innerHTML = list.slice().reverse().map(entry => {
                const detail = entry.detail ? `<span class="syfe-lanevents__detail"> · ${esc(entry.detail)}</span>` : "";
                const levelCls = entry.level === "ERROR" ? "syfe-lanhist__phase--error" : "";
                return `<tr class="syfe-lanhist__row">
                    <td>${esc(formatLanSystemLogTime(entry.when))}</td>
                    <td class="${levelCls}">${esc(entry.level)}</td>
                    <td>${esc(entry.facility)}</td>
                    <td class="syfe-lanevents__message">${esc(entry.message)}${detail}</td>
                </tr>`;
            }).join("");
            return;
        }
        const list = visibleEvents();
        const errors = all.filter(event => event.kind === "error").length;
        const last = all[all.length - 1];
        summaryEl.innerHTML = `<span>共 ${all.length} 条</span>
            <span class="syfe-lanhist__phase--error">错误 ${errors}</span>
            ${filter ? `<span>当前筛选 ${list.length} 条</span>` : ""}
            ${last ? `<span>最近 ${esc(new Date(last.ts).toLocaleTimeString())}</span>` : ""}`;
        emptyEl.style.display = list.length ? "none" : "";
        headEl.innerHTML = `<tr>
            <th style="width:110px">时间</th>
            <th style="width:80px">来源</th>
            <th style="width:70px">类型</th>
            <th style="width:180px">任务</th>
            <th>事件</th>
        </tr>`;
        bodyEl.innerHTML = list.slice().reverse().map(event => {
            const task = event.taskName || event.taskId || "—";
            const detail = event.detail ? `<span class="syfe-lanevents__detail"> · ${esc(event.detail)}</span>` : "";
            return `<tr class="syfe-lanhist__row">
                <td>${esc(fmtTime(event.ts))}</td>
                <td>${esc(lanEventSourceLabel(event.source))}</td>
                <td class="${event.kind === "error" ? "syfe-lanhist__phase--error" : ""}">${esc(lanEventKindLabel(event.kind))}</td>
                <td title="${esc(event.taskId || "")}">${esc(task)}</td>
                <td class="syfe-lanevents__message">${esc(event.message)}${detail}</td>
            </tr>`;
        }).join("");
    };

    const scheduleRender = (): void => {
        if (!lanEventsAsyncUiApplies(alive())) return;
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            if (!lanEventsAsyncUiApplies(alive())) return;
            all = listLanSyncEvents(500);
            render();
        }, 200);
    };

    const unsubscribe = subscribeLanSyncEvents(() => scheduleRender());

    viewSelect.addEventListener("change", () => {
        mode = viewSelect.value === "system" ? "system" : "events";
        if (mode === "events") {
            levelFilter = "";
            levelSelect.value = "";
        }
        syncModeUi();
        render();
        statusEl.textContent = mode === "system"
            ? `已加载 ${getLanSystemLogCount()} 条系统日志`
            : `已加载 ${all.length} 条事件`;
    });

    levelSelect.addEventListener("change", () => {
        levelFilter = normalizeLanSystemLogLevel(levelSelect.value, "");
        levelSelect.value = levelFilter;
        render();
    });

    filterInput.addEventListener("input", () => {
        filter = filterInput.value;
        render();
    });

    q("#syfe-lanevents-refresh").addEventListener("click", () => {
        if (mode === "system") {
            render();
            statusEl.textContent = `已加载 ${getLanSystemLogCount()} 条系统日志`;
        } else {
            all = listLanSyncEvents(500);
            render();
            statusEl.textContent = `已加载 ${all.length} 条`;
        }
    });

    copyBtn.addEventListener("click", () => {
        if (mode === "system") {
            const list = visibleLogs();
            if (!list.length) {
                showMessage("暂无可复制的系统日志", 2500, "info");
                return;
            }
            void copyText(formatLanSystemLogTxt(list)).then(ok => {
                const action = lanEventsCopyAction(alive(), ok);
                if (action.showOk) showMessage("系统日志已复制", 3000, "info");
                else if (action.showError) showMessage("复制失败，请手动选择文本", 3000, "error");
            });
            return;
        }
        const list = visibleEvents();
        if (!list.length) {
            showMessage("暂无可复制的事件", 2500, "info");
            return;
        }
        void copyText(formatLanSyncEvents(list)).then(ok => {
            const action = lanEventsCopyAction(alive(), ok);
            if (action.showOk) showMessage("事件已复制", 3000, "info");
            else if (action.showError) showMessage("复制失败，请手动选择文本", 3000, "error");
        });
    });

    exportBtn.addEventListener("click", () => {
        const list = visibleLogs();
        if (!list.length) {
            showMessage("暂无可导出的系统日志", 2500, "info");
            return;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        downloadTextFile(`lan-sync-log-${stamp}.txt`, formatLanSystemLogTxt(list));
        showMessage(`已导出 log.txt（${list.length} 条）`, 3000, "info");
    });

    q("#syfe-lanevents-clear").addEventListener("click", () => {
        if (mode === "system") {
            confirm("清空系统日志", "清空当前内存中的全部局域网系统日志？", () => {
                const plan = lanEventsClearExecutionPlan(alive(), "system");
                if (!plan.clearData) return;
                clearLanSystemLogs();
                if (!plan.applyUi) return;
                render();
                statusEl.textContent = "已加载 0 条系统日志";
                if (plan.toast) showMessage("系统日志已清空", 2500, "info");
            }, () => {});
            return;
        }
        confirm("清空实时事件", "清空当前内存中的全部局域网同步事件？", () => {
            const plan = lanEventsClearExecutionPlan(alive(), "events");
            if (!plan.clearData) return;
            clearLanSyncEvents();
            if (!plan.applyUi) return;
            all = [];
            render();
            statusEl.textContent = "已加载 0 条";
            if (plan.toast) showMessage("事件已清空", 2500, "info");
        }, () => {});
    });

    q("#syfe-lanevents-close").addEventListener("click", () => dialog.destroy());

    const destroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        if (renderTimer) {
            clearTimeout(renderTimer);
            renderTimer = null;
        }
        destroy();
    };

    syncModeUi();
    all = listLanSyncEvents(500);
    render();
    statusEl.textContent = mode === "system"
        ? `已加载 ${getLanSystemLogCount()} 条系统日志`
        : `已加载 ${all.length} 条`;
    return attachDialogHost(plugin || (window as any)?.syfePlugin, dialog, "lanEvents", "局域网实时事件与系统日志");
}