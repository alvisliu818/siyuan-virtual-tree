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

const DATE_FORMAT_PRESETS = [
    "YYYY-MM-DD HH:mm",
    "YY-MM-DD HH:mm",
    "MM-DD HH:mm",
    "M月D日 HH:mm",
    "M月D日",
    "M月第W周 HH:mm",
    "M月第W周",
    "HH:mm MM/DD YY",
    "HH:mm MM-DD",
    "HH:mm M/D",
    "HH:mm M月D日",
];
const CUSTOM_FORMAT = "__custom__";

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
                <div class="syfe-tracetime__hint">按块（frontmatter / 标题 / 段落 / 代码块 / 引用 / 每个列表项 / 表格）记录最后修改时间，显示在编辑器右侧；撤销回旧内容会按文本指纹恢复原时间。显示规则自上而下匹配，阈值填 0 表示关闭该档。</div>
                <div class="syfe-tracetime__preview" id="syfe-trace-preview"></div>
                <div class="syfe-tracetime__title">显示规则</div>
                <div class="syfe-tracetime__form">
                    <label class="syfe-tracetime__field"><span>启用</span><input id="syfe-trace-enabled" type="checkbox" class="b3-switch" /></label>
                    <label class="syfe-tracetime__field"><span>刚刚阈值（分钟）</span><input id="syfe-trace-justnow" type="number" min="0" max="1440" class="b3-text-field" /></label>
                    <label class="syfe-tracetime__field"><span>分钟前阈值（分钟）</span><input id="syfe-trace-minutes" type="number" min="0" max="1440" class="b3-text-field" /></label>
                    <label class="syfe-tracetime__field"><span>小时前阈值（小时）</span><input id="syfe-trace-hours" type="number" min="0" max="168" class="b3-text-field" /></label>
                    <label class="syfe-tracetime__field"><span>今天只显示时间</span><input id="syfe-trace-today" type="checkbox" class="b3-switch" /></label>
                    <label class="syfe-tracetime__field"><span>昨天显示「昨天 HH:mm」</span><input id="syfe-trace-yesterday" type="checkbox" class="b3-switch" /></label>
                    <label class="syfe-tracetime__field"><span>天前阈值（天）</span><input id="syfe-trace-days" type="number" min="0" max="3650" class="b3-text-field" /></label>
                    <label class="syfe-tracetime__field"><span>今年显示 MM-DD</span><input id="syfe-trace-thisyear" type="checkbox" class="b3-switch" /></label>
                    <label class="syfe-tracetime__field"><span>完整日期格式</span>
                        <select id="syfe-trace-datefmt" class="b3-select">
                            ${DATE_FORMAT_PRESETS.map(p => `<option value="${escapeHTML(p)}">${escapeHTML(p)}</option>`).join("")}
                            <option value="${CUSTOM_FORMAT}">自定义…</option>
                        </select>
                    </label>
                    <label class="syfe-tracetime__field" id="syfe-trace-datecustom-row"><span>自定义格式</span><input id="syfe-trace-datecustom" class="b3-text-field" placeholder="YYYY-MM-DD HH:mm" /></label>
                </div>
                <div class="syfe-tracetime__title">标签外观</div>
                <div class="syfe-tracetime__form">
                    <label class="syfe-tracetime__field"><span>位置</span>
                        <select id="syfe-trace-vertical" class="b3-select">
                            <option value="start">块首行</option>
                            <option value="middle">块中间</option>
                            <option value="end">块末行</option>
                        </select>
                    </label>
                    <label class="syfe-tracetime__field"><span>字号</span><input id="syfe-trace-font" type="number" min="8" max="24" class="b3-text-field" /></label>
                    <label class="syfe-tracetime__field"><span>紧凑（只显示圆点）</span><input id="syfe-trace-compact" type="checkbox" class="b3-switch" /></label>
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
    const dateFmtEl = dialog.element.querySelector("#syfe-trace-datefmt") as HTMLSelectElement;
    const dateCustomEl = dialog.element.querySelector("#syfe-trace-datecustom") as HTMLInputElement;
    const dateCustomRow = dialog.element.querySelector("#syfe-trace-datecustom-row") as HTMLElement;
    const justNowEl = dialog.element.querySelector("#syfe-trace-justnow") as HTMLInputElement;
    const minutesEl = dialog.element.querySelector("#syfe-trace-minutes") as HTMLInputElement;
    const hoursEl = dialog.element.querySelector("#syfe-trace-hours") as HTMLInputElement;
    const todayEl = dialog.element.querySelector("#syfe-trace-today") as HTMLInputElement;
    const yesterdayEl = dialog.element.querySelector("#syfe-trace-yesterday") as HTMLInputElement;
    const daysEl = dialog.element.querySelector("#syfe-trace-days") as HTMLInputElement;
    const thisYearEl = dialog.element.querySelector("#syfe-trace-thisyear") as HTMLInputElement;
    const previewEl = dialog.element.querySelector("#syfe-trace-preview") as HTMLElement;
    const currentEl = dialog.element.querySelector("#syfe-trace-current") as HTMLElement;

    const readFormSettings = (): TraceBlockSettings => {
        const formatValue = dateFmtEl.value === CUSTOM_FORMAT
            ? (dateCustomEl.value.trim() || "YYYY-MM-DD HH:mm")
            : dateFmtEl.value;
        return normalizeTraceBlockSettings({
            ...settings,
            enabled: enabledEl.checked,
            justNowMinutes: Number(justNowEl.value),
            minutesAgoLimit: Number(minutesEl.value),
            hoursAgoLimit: Number(hoursEl.value),
            todayTimeOnly: todayEl.checked,
            yesterdayWithTime: yesterdayEl.checked,
            daysAgoLimit: Number(daysEl.value),
            thisYearShort: thisYearEl.checked,
            dateFormat: formatValue,
            vertical: verticalEl.value,
            fontSize: Number(fontEl.value),
            compact: compactEl.checked,
        });
    };

    const syncDateFormatUi = (value: string): void => {
        const isPreset = DATE_FORMAT_PRESETS.includes(value);
        dateFmtEl.value = isPreset ? value : CUSTOM_FORMAT;
        if (!isPreset) dateCustomEl.value = value;
        dateCustomRow.style.display = dateFmtEl.value === CUSTOM_FORMAT ? "" : "none";
    };

    const renderSettings = () => {
        settings = getTraceBlockSettings();
        enabledEl.checked = settings.enabled;
        justNowEl.value = String(settings.justNowMinutes);
        minutesEl.value = String(settings.minutesAgoLimit);
        hoursEl.value = String(settings.hoursAgoLimit);
        todayEl.checked = settings.todayTimeOnly;
        yesterdayEl.checked = settings.yesterdayWithTime;
        daysEl.value = String(settings.daysAgoLimit);
        thisYearEl.checked = settings.thisYearShort;
        syncDateFormatUi(settings.dateFormat);
        verticalEl.value = settings.vertical;
        fontEl.value = String(settings.fontSize);
        compactEl.checked = settings.compact;
    };

    const renderPreview = () => {
        const candidate = readFormSettings();
        const now = new Date();
        const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 18, 0);
        const samples: Array<[string, Date]> = [
            ["30 秒前编辑", new Date(now.getTime() - 30 * 1000)],
            ["2 分钟前编辑", new Date(now.getTime() - 2 * 60000)],
            ["45 分钟前编辑", new Date(now.getTime() - 45 * 60000)],
            ["3 小时前编辑", new Date(now.getTime() - 3 * 3600000)],
            ["10 小时前编辑", new Date(now.getTime() - 10 * 3600000)],
            ["昨天 18:00 编辑", yesterday],
            ["5 天前编辑", new Date(now.getTime() - 5 * 86400000)],
            ["40 天前编辑", new Date(now.getTime() - 40 * 86400000)],
            ["200 天前编辑", new Date(now.getTime() - 200 * 86400000)],
        ];
        previewEl.innerHTML = `<div class="syfe-tracetime__preview-title">实时预览</div>` + samples.map(([label, at]) => {
            const out = formatTraceBlockTime(Math.floor(at.getTime() / 60000), candidate, now);
            return `<div class="syfe-tracetime__preview-row"><span>${escapeHTML(label)}</span><span style="font-size:${candidate.fontSize}px">${escapeHTML(out)}</span></div>`;
        }).join("");
    };

    const updatePreview = () => {
        if (dateFmtEl.value === CUSTOM_FORMAT) dateCustomRow.style.display = "";
        else dateCustomRow.style.display = "none";
        renderPreview();
    };

    const renderCurrent = () => {
        const doc = activeDoc();
        if (!doc) {
            currentEl.textContent = "当前没有打开本插件的 Markdown 页签。";
            return;
        }
        const blocks = getTracetimeBlocks(doc.path);
        const preview = blocks.length
            ? `最新：${formatTraceBlockTime(Math.max(...blocks.map(b => b.t)), settings)}`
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
    renderPreview();
    renderCurrent();

    const formControls = [
        enabledEl, justNowEl, minutesEl, hoursEl, todayEl, yesterdayEl, daysEl,
        thisYearEl, dateFmtEl, dateCustomEl, verticalEl, fontEl, compactEl,
    ];
    for (const ctl of formControls) {
        ctl.addEventListener("input", updatePreview);
        ctl.addEventListener("change", updatePreview);
    }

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
        const next = readFormSettings();
        saveTraceBlockSettings(next);
        refreshTracetimeLabels();
        renderSettings();
        renderPreview();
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