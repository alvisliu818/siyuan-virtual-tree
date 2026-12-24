// 局域网同步实时事件对话框:内存事件流的只读视图。
//
// 与「同步记录」不同,这里记录的是连接/订阅/收到 revision/本机变化/
// 实时触发等过程事件,用来确认实时同步是否在工作、卡在连接还是同步阶段。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    LanSyncEvent,
    clearLanSyncEvents,
    formatLanSyncEvents,
    lanEventKindLabel,
    lanEventSourceLabel,
    listLanSyncEvents,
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

export function openLanSyncEventsDialog(plugin?: any): Dialog {
    let all: LanSyncEvent[] = [];
    let filter = "";
    let renderTimer: ReturnType<typeof setTimeout> | null = null;

    const dialog = new Dialog({
        title: "局域网实时事件",
        width: "980px",
        height: "660px",
        content: `<div class="syfe-lanhist syfe-lanevents">
            <div class="syfe-lanhist__summary" id="syfe-lanevents-summary">正在读取…</div>
            <div class="syfe-lanevents__tools">
                <input class="b3-text-field" id="syfe-lanevents-filter" placeholder="过滤任务 / 类型 / 内容…" style="flex:1;min-width:160px" />
                <span class="syfe-lanhist__status" id="syfe-lanevents-status"></span>
            </div>
            <div class="syfe-lanhist__scroll">
                <table class="syfe-lanhist__table">
                    <thead><tr>
                        <th style="width:110px">时间</th>
                        <th style="width:80px">来源</th>
                        <th style="width:70px">类型</th>
                        <th style="width:180px">任务</th>
                        <th>事件</th>
                    </tr></thead>
                    <tbody id="syfe-lanevents-body"></tbody>
                </table>
                <div class="syfe-lanhist__empty" id="syfe-lanevents-empty" style="display:none">
                    暂无事件。打开实时同步、修改文件或连接对端后会在这里看到过程。
                </div>
            </div>
            <div class="syfe-lanhist__footer">
                <span class="syfe-lanhist__status">事件只保存在内存中，最多 500 条；重启思源后清空。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lanevents-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-lanevents-copy">复制事件</button>
                <button class="b3-button b3-button--text" id="syfe-lanevents-clear">清空</button>
                <button class="b3-button b3-button--cancel" id="syfe-lanevents-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const summaryEl = q("#syfe-lanevents-summary");
    const bodyEl = q("#syfe-lanevents-body");
    const emptyEl = q("#syfe-lanevents-empty");
    const statusEl = q("#syfe-lanevents-status");
    const filterInput = q("#syfe-lanevents-filter") as HTMLInputElement;

    const visible = (): LanSyncEvent[] => {
        const needle = filter.trim().toLowerCase();
        if (!needle) return all;
        return all.filter(event => {
            const text = `${event.taskName || ""} ${event.taskId || ""} ${lanEventSourceLabel(event.source)} ${lanEventKindLabel(event.kind)} ${event.message} ${event.detail || ""}`.toLowerCase();
            return text.includes(needle);
        });
    };

    const render = (): void => {
        const list = visible();
        const errors = all.filter(event => event.kind === "error").length;
        const last = all[all.length - 1];
        summaryEl.innerHTML = `<span>共 ${all.length} 条</span>
            <span class="syfe-lanhist__phase--error">错误 ${errors}</span>
            ${filter ? `<span>当前筛选 ${list.length} 条</span>` : ""}
            ${last ? `<span>最近 ${esc(new Date(last.ts).toLocaleTimeString())}</span>` : ""}`;
        emptyEl.style.display = list.length ? "none" : "";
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
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            all = listLanSyncEvents(500);
            render();
        }, 200);
    };

    const unsubscribe = subscribeLanSyncEvents(() => scheduleRender());

    filterInput.addEventListener("input", () => {
        filter = filterInput.value;
        render();
    });

    q("#syfe-lanevents-refresh").addEventListener("click", () => {
        all = listLanSyncEvents(500);
        render();
        statusEl.textContent = `已加载 ${all.length} 条`;
    });

    q("#syfe-lanevents-copy").addEventListener("click", () => {
        const list = visible();
        if (!list.length) {
            showMessage("暂无可复制的事件", 2500, "info");
            return;
        }
        void copyText(formatLanSyncEvents(list)).then(ok => {
            showMessage(ok ? "事件已复制" : "复制失败，请手动选择文本", 3000, ok ? "info" : "error");
        });
    });

    q("#syfe-lanevents-clear").addEventListener("click", () => {
        confirm("清空实时事件", "清空当前内存中的全部局域网同步事件？", () => {
            clearLanSyncEvents();
            all = [];
            render();
            showMessage("事件已清空", 2500, "info");
        }, () => {});
    });

    q("#syfe-lanevents-close").addEventListener("click", () => dialog.destroy());

    const destroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        unsubscribe();
        if (renderTimer) clearTimeout(renderTimer);
        destroy();
    };

    all = listLanSyncEvents(500);
    render();
    statusEl.textContent = `已加载 ${all.length} 条`;
    return attachDialogHost(plugin || (window as any)?.syfePlugin, dialog, "lanEvents", "局域网实时事件");
}
