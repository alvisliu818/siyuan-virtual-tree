// 文件用时统计 + 块级最后编辑时间对话框（tracetime）。
import {Dialog, confirm, showMessage} from "siyuan";
import {clearTracetime, formatTracetime, getTracetimeStats} from "../utils/tracetime";
import {
    clearTracetimeBlocks,
    formatTraceBlockTime,
    getTraceBlockSettings,
    getTracetimeBlocks,
    normalizeTraceBlockSettings,
    reindexTracetime,
    restoreTracetimeBackup,
    saveTraceBlockSettings,
    type TraceBlockSettings,
} from "../utils/tracetime-blocks";
import {getActiveCm6View} from "../editor/cm6-markdown";
import {refreshTracetimeLabels} from "../editor/cm6-tracetime";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function activeDoc(): {path: string; text: string} | null {
    const view = getActiveCm6View();
    const path = view?.dom?.dataset?.syfeTracetimePath || "";
    if (!view || !path) return null;
    return {path, text: view.state.doc.toString()};
}

export function openTracetimeDialog(plugin: any): void {
    let settings = getTraceBlockSettings();
    const dialog = new Dialog({
        title: "文件用时统计与块编辑时间",
        content: `<div class="b3-dialog__content syfe-tracetime">
            <div class="syfe-tracetime__summary" id="syfe-tracetime-summary"></div>
            <div class="syfe-tracetime__list" id="syfe-tracetime-list"></div>
            <div class="syfe-tracetime__actions">
                <button class="b3-button b3-button--outline" id="syfe-tracetime-clear">清空统计</button>
                <button class="b3-button b3-button--cancel" id="syfe-tracetime-close">关闭</button>
            </div>
            <div class="syfe-tracetime__section">
                <div class="syfe-tracetime__title">块级最后编辑时间</div>
                <div class="syfe-tracetime__hint">按块（frontmatter / 标题 / 段落 / 代码块 / 引用 / 列表 / 表格）记录最后修改时间，显示在编辑器右侧；撤销回旧内容会按文本指纹恢复原时间。</div>
                <div class="syfe-tracetime__form">
                    <label class="syfe-tracetime__field"><span>启用</span><input id="syfe-trace-enabled" type="checkbox" class="b3-switch" /></label>
                    <label class="syfe-tracetime__field"><span>位置</span>
                        <select id="syfe-trace-vertical" class="b3-select">
                            <option value="start">块首行</option>
                            <option value="middle">块中间</option>
                            <option value="end">块末行</option>
                        </select>
                    </label>
                    <label class="syfe-tracetime__field"><span>字号</span><input id="syfe-trace-font" type="number" min="8" max="24" class="b3-text-field" /></label>
                    <label class="syfe-tracetime__field"><span>紧凑（只显示圆点）</span><input id="syfe-trace-compact" type="checkbox" class="b3-switch" /></label>
                    <label class="syfe-tracetime__field"><span>日期格式</span><input id="syfe-trace-datefmt" class="b3-text-field" placeholder="YYYY-MM-DD HH:mm" /></label>
                </div>
                <div class="syfe-tracetime__hint" id="syfe-trace-current"></div>
                <div class="syfe-tracetime__actions">
                    <button class="b3-button b3-button--outline" id="syfe-trace-save">保存设置</button>
                    <button class="b3-button b3-button--text" id="syfe-trace-reindex">重建当前文件</button>
                    <button class="b3-button b3-button--text" id="syfe-trace-rollback">回滚当前文件时间</button>
                    <button class="b3-button b3-button--text" id="syfe-trace-clear">清空块记录</button>
                </div>
            </div>
        </div>`,
        width: "720px",
        height: "660px",
    });
    const summaryEl = dialog.element.querySelector("#syfe-tracetime-summary") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-tracetime-list") as HTMLElement;
    const enabledEl = dialog.element.querySelector("#syfe-trace-enabled") as HTMLInputElement;
    const verticalEl = dialog.element.querySelector("#syfe-trace-vertical") as HTMLSelectElement;
    const fontEl = dialog.element.querySelector("#syfe-trace-font") as HTMLInputElement;
    const compactEl = dialog.element.querySelector("#syfe-trace-compact") as HTMLInputElement;
    const dateFmtEl = dialog.element.querySelector("#syfe-trace-datefmt") as HTMLInputElement;
    const currentEl = dialog.element.querySelector("#syfe-trace-current") as HTMLElement;

    const renderSettings = () => {
        settings = getTraceBlockSettings();
        enabledEl.checked = settings.enabled;
        verticalEl.value = settings.vertical;
        fontEl.value = String(settings.fontSize);
        compactEl.checked = settings.compact;
        dateFmtEl.value = settings.dateFormat;
    };

    const renderCurrent = () => {
        const doc = activeDoc();
        if (!doc) {
            currentEl.textContent = "当前没有打开本插件的 Markdown 页签。";
            return;
        }
        const blocks = getTracetimeBlocks(doc.path);
        const preview = blocks.length
            ? `最新：${formatTraceBlockTime(Math.max(...blocks.map(b => b.c)), settings)}`
            : "尚无记录";
        currentEl.textContent = `当前文件：${doc.path} · ${blocks.length} 个块 · ${preview}`;
    };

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
    renderSettings();
    renderCurrent();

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

    (dialog.element.querySelector("#syfe-trace-save") as HTMLButtonElement).addEventListener("click", () => {
        const next: TraceBlockSettings = normalizeTraceBlockSettings({
            ...settings,
            enabled: enabledEl.checked,
            vertical: verticalEl.value,
            fontSize: Number(fontEl.value),
            compact: compactEl.checked,
            dateFormat: dateFmtEl.value,
        });
        saveTraceBlockSettings(next);
        refreshTracetimeLabels();
        renderSettings();
        renderCurrent();
        showMessage("块编辑时间设置已保存", 2000, "info");
    });

    (dialog.element.querySelector("#syfe-trace-reindex") as HTMLButtonElement).addEventListener("click", () => {
        const doc = activeDoc();
        if (!doc) {
            showMessage("没有可重建的 Markdown 页签", 2500, "info");
            return;
        }
        reindexTracetime(doc.path, doc.text);
        refreshTracetimeLabels();
        renderCurrent();
        showMessage(`已重建 ${doc.path} 的块时间索引`, 2500, "info");
    });

    (dialog.element.querySelector("#syfe-trace-rollback") as HTMLButtonElement).addEventListener("click", () => {
        const doc = activeDoc();
        if (!doc) {
            showMessage("没有可回滚的 Markdown 页签", 2500, "info");
            return;
        }
        const ok = restoreTracetimeBackup(doc.path, doc.text);
        refreshTracetimeLabels();
        renderCurrent();
        showMessage(ok ? "已用上一代记录回滚块时间" : "这个文件还没有可用的上一代记录", 3000, ok ? "info" : "error");
    });

    (dialog.element.querySelector("#syfe-trace-clear") as HTMLButtonElement).addEventListener("click", () => {
        confirm("清空块记录", "确定清空全部块编辑时间记录吗？所有文件的时间会重新开始累计。", async () => {
            try {
                await clearTracetimeBlocks();
                refreshTracetimeLabels();
                renderCurrent();
                showMessage("块编辑时间记录已清空", 2500, "info");
            } catch (e) {
                showMessage(`清空失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
    });

    (dialog.element.querySelector("#syfe-tracetime-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
}