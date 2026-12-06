// 文件用时统计对话框(tracetime)。
import {Dialog, confirm, showMessage} from "siyuan";
import {clearTracetime, formatTracetime, getTracetimeStats} from "../utils/tracetime";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openTracetimeDialog(plugin: any): void {
    const dialog = new Dialog({
        title: "文件用时统计",
        content: `<div class="b3-dialog__content syfe-tracetime">
            <div class="syfe-tracetime__summary" id="syfe-tracetime-summary"></div>
            <div class="syfe-tracetime__list" id="syfe-tracetime-list"></div>
            <div class="syfe-tracetime__actions">
                <button class="b3-button b3-button--outline" id="syfe-tracetime-clear">清空统计</button>
                <button class="b3-button b3-button--cancel" id="syfe-tracetime-close">关闭</button>
            </div>
        </div>`,
        width: "680px",
        height: "560px",
    });
    const summaryEl = dialog.element.querySelector("#syfe-tracetime-summary") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-tracetime-list") as HTMLElement;

    const render = () => {
        const stats = getTracetimeStats();
        summaryEl.innerHTML = `<div>今天（${escapeHTML(stats.today)}）累计 <b>${escapeHTML(formatTracetime(stats.todayTotal))}</b></div>
            <div class="syfe-tracetime__all">全部累计 ${escapeHTML(formatTracetime(stats.allTotal))}</div>`;
        listEl.innerHTML = "";
        if (!stats.items.length) {
            listEl.innerHTML = `<div class="syfe-tracetime__empty">今天还没有记录。打开本插件的 Markdown 或代码页签并保持前台，5 秒后开始累计。</div>`;
            return;
        }
        for (const item of stats.items) {
            const row = document.createElement("div");
            row.className = "syfe-tracetime__row";
            const path = document.createElement("div");
            path.className = "syfe-tracetime__path";
            path.textContent = item.path;
            path.title = item.path;
            const time = document.createElement("div");
            time.className = "syfe-tracetime__time";
            time.textContent = formatTracetime(item.seconds);
            row.append(path, time);
            listEl.appendChild(row);
        }
    };
    render();

    (dialog.element.querySelector("#syfe-tracetime-clear") as HTMLButtonElement).addEventListener("click", () => {
        confirm("清空用时统计", "确定清空全部文件用时统计吗？此操作不可恢复。", async () => {
            try {
                await clearTracetime();
                render();
                showMessage("用时统计已清空", 2500, "info");
            } catch (e) {
                showMessage(`清空失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
    });
    (dialog.element.querySelector("#syfe-tracetime-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
}
