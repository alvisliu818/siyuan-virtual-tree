// 属性查询对话框（Dataview 简化版）：输入一行 TABLE/LIST 查询，
// 扫描 frontmatter 后渲染表格；点击行打开笔记，可复制 Markdown 表格。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {basename} from "../utils/path";
import {scanPropertyNotesCached} from "../utils/property-browser";
import {resultToMarkdown, runPropertyQuery, type PropertyQueryResult} from "../utils/property-query";
import {openFileTab} from "../tabs/editor-tab";
import {setPendingReveal} from "../editor/model-manager";

const DEFAULT_QUERY = "TABLE title, tags, updated LIMIT 50";
const SAMPLE_QUERY = 'TABLE status, rating, rating * 2 AS "加权分" FROM "notes" WHERE status = "reading" OR rating >= 4 SORT rating DESC LIMIT 50';

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openPropertyQueryDialog(plugin: Plugin): void {
    let result: PropertyQueryResult | null = null;
    let running = false;
    const now = new Date();
    let calendarMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    const dialog = new Dialog({
        title: "属性查询（Dataview 简化版）",
        content: `<div class="b3-dialog__content syfe-pquery">
            <div class="syfe-pquery__hint">支持 <code>TABLE [WITHOUT ID]</code> / <code>LIST</code> / <code>TASK</code> / <code>CALENDAR</code>；可接 <code>FROM "目录"</code> 或 <code>FROM #标签</code>、<code>WHERE 字段 = "值" AND 字段2 >= 3</code>（也支持 <code>OR</code>）、<code>FLATTEN 数组字段</code>、<code>GROUP BY 字段</code>、<code>SORT 字段1 DESC, 字段2 ASC</code>、<code>LIMIT 50</code>。字段来自 YAML frontmatter 以及正文内联字段 <code>[key:: value]</code> / <code>(key:: value)</code> / 独占一行的 <code>key:: value</code>。TASK 支持 <code>WHERE !completed</code>、<code>due</code>、<code>scheduled</code>、<code>priority</code>，点任务行会跳到原文行；CALENDAR 传日期字段，如 <code>CALENDAR due FROM "日记"</code>。表达式列和函数仍可用：length / round / upper / lower / contains / default / join / sum / min / max / date。</div>
            <textarea class="b3-text-field syfe-pquery__input" id="syfe-pquery-input" spellcheck="false">${escapeHTML(DEFAULT_QUERY)}</textarea>
            <div class="syfe-pquery__actions">
                <button class="b3-button b3-button--text" id="syfe-pquery-sample">填入示例</button>
                <button class="b3-button b3-button--outline" id="syfe-pquery-run">运行</button>
                <button class="b3-button b3-button--text" id="syfe-pquery-copy" disabled>复制 Markdown</button>
                <span class="syfe-pquery__status" id="syfe-pquery-status"></span>
            </div>
            <div class="syfe-pquery__result" id="syfe-pquery-result"></div>
        </div>`,
        width: "1000px",
        height: "680px",
    });
    const input = dialog.element.querySelector("#syfe-pquery-input") as HTMLTextAreaElement;
    const runBtn = dialog.element.querySelector("#syfe-pquery-run") as HTMLButtonElement;
    const sampleBtn = dialog.element.querySelector("#syfe-pquery-sample") as HTMLButtonElement;
    const copyBtn = dialog.element.querySelector("#syfe-pquery-copy") as HTMLButtonElement;
    const statusEl = dialog.element.querySelector("#syfe-pquery-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-pquery-result") as HTMLElement;

    const renderCalendar = () => {
        const days = result?.calendarDays || [];
        const [year, month] = calendarMonth.split("-").map(Number);
        const first = new Date(year, (month || 1) - 1, 1);
        const lead = (first.getDay() + 6) % 7;
        const total = new Date(year, month, 0).getDate();
        const today = new Date();
        const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
        const byDate = new Map(days.map(d => [d.date, d]));
        const week = ["一", "二", "三", "四", "五", "六", "日"].map(w => `<span>${w}</span>`).join("");
        let cells = "";
        for (let i = 0; i < lead; i++) cells += `<span class="syfe-pquery__cal-day is-blank"></span>`;
        for (let d = 1; d <= total; d++) {
            const key = `${calendarMonth}-${String(d).padStart(2, "0")}`;
            const day = byDate.get(key);
            const cls = ["syfe-pquery__cal-day"];
            if (key === todayKey) cls.push("is-today");
            if (day) cls.push("has-entry");
            cells += `<span class="${cls.join(" ")}" data-cal-date="${key}" title="${day ? escapeHTML(day.titles.join("、")) : ""}">${d}${day ? `<i>${day.count}</i>` : ""}</span>`;
        }
        const monthDays = days.filter(d => d.date.startsWith(calendarMonth));
        const detail = monthDays.length
            ? monthDays.map(d => `<div class="syfe-pquery__cal-row" data-cal-open="${escapeHTML(d.first?.note.path || "")}" data-cal-line="${d.first?.line || ""}">
                <span>${d.date.slice(5)}</span><span>${escapeHTML(d.titles.join("、"))}</span><b>${d.count}</b>
            </div>`).join("")
            : `<div class="syfe-pquery__empty">这个月没有匹配的日期。</div>`;
        resultEl.innerHTML = `<div class="syfe-pquery__calendar">
            <div class="syfe-pquery__cal-head">
                <button class="b3-button b3-button--text" data-cal-nav="-1">←</button>
                <span>${year} 年 ${month} 月</span>
                <button class="b3-button b3-button--text" data-cal-nav="1">→</button>
            </div>
            <div class="syfe-pquery__cal-week">${week}</div>
            <div class="syfe-pquery__cal-grid">${cells}</div>
            <div class="syfe-pquery__cal-list">${detail}</div>
        </div>`;
        resultEl.querySelectorAll("[data-cal-nav]").forEach(btn => {
            btn.addEventListener("click", () => {
                const delta = Number((btn as HTMLElement).dataset.calNav) || 0;
                const d = new Date(year, (month || 1) - 1 + delta, 1);
                calendarMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
                renderCalendar();
            });
        });
        resultEl.querySelectorAll("[data-cal-open]").forEach(row => {
            row.addEventListener("click", () => {
                const path = (row as HTMLElement).dataset.calOpen || "";
                const line = Number((row as HTMLElement).dataset.calLine) || 0;
                if (!path) return;
                if (line > 0) setPendingReveal(path, line);
                openFileTab(plugin as any, path);
                dialog.destroy();
            });
        });
    };

    const render = () => {
        if (!result) {
            resultEl.innerHTML = "";
            return;
        }
        if (result.query.kind === "calendar") {
            renderCalendar();
            return;
        }
        if (!result.rows.length) {
            resultEl.innerHTML = `<div class="syfe-pquery__empty">没有匹配的笔记。已扫描 ${result.scanned} 篇，跳过无 frontmatter ${result.skipped} 篇。</div>`;
            return;
        }
        const table = document.createElement("table");
        table.className = "syfe-pquery__table";
        const thead = document.createElement("thead");
        const htr = document.createElement("tr");
        for (const h of result.headers) {
            const th = document.createElement("th");
            th.textContent = h;
            htr.appendChild(th);
        }
        const pathTh = document.createElement("th");
        pathTh.textContent = "文件";
        htr.appendChild(pathTh);
        thead.appendChild(htr);
        table.appendChild(thead);
        const tbody = document.createElement("tbody");
        for (const row of result.rows) {
            const tr = document.createElement("tr");
            tr.title = row.note.path;
            row.cells.forEach((cell, i) => {
                const td = document.createElement("td");
                const h = (result!.headers[i] || "").toLowerCase();
                td.textContent = h === "completed" && (cell === "true" || cell === "false")
                    ? (cell === "true" ? "✅" : "☐")
                    : (cell || "");
                tr.appendChild(td);
            });
            const fileTd = document.createElement("td");
            fileTd.className = "syfe-pquery__file";
            fileTd.textContent = basename(row.note.path);
            tr.appendChild(fileTd);
            tr.addEventListener("click", () => {
                if (row.line && row.line > 0) setPendingReveal(row.note.path, row.line);
                openFileTab(plugin as any, row.note.path);
                dialog.destroy();
            });
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        resultEl.innerHTML = "";
        resultEl.appendChild(table);
        if (result.truncated) {
            const note = document.createElement("div");
            note.className = "syfe-pquery__empty";
            note.textContent = "扫描达到 3000 篇上限，结果可能不完整。";
            resultEl.appendChild(note);
        }
    };

    const run = async () => {
        if (running) return;
        running = true;
        runBtn.disabled = true;
        copyBtn.disabled = true;
        const started = Date.now();
        let progressText = "";
        const ticker = window.setInterval(() => {
            const sec = Math.round((Date.now() - started) / 1000);
            statusEl.textContent = progressText ? `${progressText}（${sec} 秒）` : `扫描 frontmatter…已 ${sec} 秒`;
        }, 1000);
        statusEl.textContent = "扫描 frontmatter…";
        resultEl.innerHTML = "";
        try {
            const scan = await scanPropertyNotesCached((done, total) => {
                progressText = total > 0
                    ? `读取 frontmatter ${done}/${total}`
                    : `正在列出文件（已访问 ${done} 个目录）`;
                statusEl.textContent = progressText;
            });
            window.clearInterval(ticker);
            result = runPropertyQuery(input.value, scan);
            statusEl.textContent = result.query.kind === "calendar"
                ? `扫描 ${result.scanned} 篇，匹配 ${result.matched} 条日期，跨 ${result.calendarDays?.length || 0} 天`
                : typeof result.groupCount === "number"
                    ? `扫描 ${result.scanned} 篇，匹配 ${result.matched} 条，分成 ${result.groupCount} 组，显示 ${result.rows.length} 行`
                    : `扫描 ${result.scanned} 篇，匹配 ${result.matched} 条，显示 ${result.rows.length} 条`;
            copyBtn.disabled = result.rows.length === 0;
            render();
        } catch (e) {
            result = null;
            statusEl.textContent = `查询失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            window.clearInterval(ticker);
            running = false;
            runBtn.disabled = false;
        }
    };

    runBtn.addEventListener("click", () => void run());
    sampleBtn.addEventListener("click", () => {
        input.value = SAMPLE_QUERY;
        input.focus();
    });
    copyBtn.addEventListener("click", async () => {
        if (!result) return;
        try {
            await navigator.clipboard.writeText(resultToMarkdown(result));
            showMessage("Markdown 表格已复制", 2500, "info");
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    input.addEventListener("keydown", e => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void run();
        }
    });
    void run();
}
