// 属性查询对话框（Dataview 简化版）：输入一行 TABLE/LIST 查询，
// 扫描 frontmatter 后渲染表格；点击行打开笔记，可复制 Markdown 表格。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {basename} from "../utils/path";
import {scanPropertyNotesCached} from "../utils/property-browser";
import {resultToMarkdown, runPropertyQuery, type PropertyQueryResult} from "../utils/property-query";
import {runDataviewJs, type DataviewJsResult} from "../utils/dataview-js";
import {openFileTab} from "../tabs/editor-tab";
import {setPendingReveal} from "../editor/model-manager";

const DEFAULT_QUERY = "TABLE title, tags, updated LIMIT 50";
const SAMPLE_QUERY = 'TABLE status, rating, rating * 2 AS "加权分" FROM "notes" WHERE status = "reading" OR rating >= 4 SORT rating DESC LIMIT 50';
const SAMPLE_JS = `// DataviewJS：用 dv.pages() 查询、筛选并渲染
const pages = dv.pages().where(p => Number(p.rating) >= 4).sort(p => Number(p.rating), "desc").limit(20);
dv.header(3, "高评分笔记");
dv.table(["笔记", "状态", "评分"], pages.map(p => [p.file.link, p.status || "—", p.rating || "—"]));`;
const HINT_QUERY = `支持 <code>TABLE [WITHOUT ID]</code> / <code>LIST</code> / <code>TASK</code> / <code>CALENDAR</code>；可接 <code>FROM "目录"</code> 或 <code>FROM #标签</code>、<code>WHERE 字段 = "值" AND 字段2 >= 3</code>（也支持 <code>OR</code>）、<code>FLATTEN 数组字段</code>、<code>GROUP BY 字段</code>、<code>SORT 字段1 DESC, 字段2 ASC</code>、<code>LIMIT 50</code>。字段来自 YAML frontmatter 以及正文内联字段 <code>[key:: value]</code> / <code>(key:: value)</code> / 独占一行的 <code>key:: value</code>。TASK 支持 <code>WHERE !completed</code>、<code>due</code>、<code>scheduled</code>、<code>priority</code>，点任务行会跳到原文行；CALENDAR 传日期字段，如 <code>CALENDAR due FROM "日记"</code>。表达式列和函数仍可用：length / round / upper / lower / contains / default / join / sum / min / max / date。也可以直接在笔记里写 <code>&#96;&#96;&#96;dataview</code> 围栏块，或用内联代码 <code>&#96;= 表达式&#96;</code>（如 <code>&#96;= this.file.name&#96;</code>）。`;
const HINT_JS = `DataviewJS：用 JavaScript 调用 <code>dv.pages()</code> / <code>dv.page()</code> / <code>dv.pagePaths()</code> / <code>dv.table()</code> / <code>dv.list()</code> / <code>dv.taskList()</code> / <code>dv.header()</code> / <code>dv.paragraph()</code> / <code>dv.date()</code> / <code>dv.duration()</code> / <code>dv.func</code> / <code>dv.query()</code> / <code>dv.execute()</code> / <code>dv.evaluate()</code> / <code>dv.luxon</code> / <code>dv.io.load()</code>。查询结果支持 <code>.where().sort().limit().groupBy().mean().sum()</code> 链式调用；支持 <code>async/await</code>，运行超时 8 秒。也可直接在笔记里写 <code>&#96;&#96;&#96;dataviewjs</code> 围栏块；行内 <code>&#96;= 表达式&#96;</code> 是 Dataview 内联，<code>&#96;$= 表达式&#96;</code> 是行内 DataviewJS；<code>dv.io.csv()</code> / <code>dv.io.json()</code> 可读取 vault 内文件。`;

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openPropertyQueryDialog(plugin: Plugin): void {
    let result: PropertyQueryResult | null = null;
    let jsResult: DataviewJsResult | null = null;
    let mode: "query" | "js" = "query";
    let savedQuery = DEFAULT_QUERY;
    let savedJs = SAMPLE_JS;
    let running = false;
    const now = new Date();
    let calendarMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    const dialog = new Dialog({
        title: "属性查询（Dataview / DataviewJS）",
        content: `<div class="b3-dialog__content syfe-pquery">
            <div class="syfe-pquery__modes">
                <button type="button" class="b3-button b3-button--text is-active" id="syfe-pquery-mode-query">查询语法</button>
                <button type="button" class="b3-button b3-button--text" id="syfe-pquery-mode-js">DataviewJS</button>
            </div>
            <div class="syfe-pquery__hint" id="syfe-pquery-hint">${HINT_QUERY}</div>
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
    const hintEl = dialog.element.querySelector("#syfe-pquery-hint") as HTMLElement;
    const modeQueryBtn = dialog.element.querySelector("#syfe-pquery-mode-query") as HTMLButtonElement;
    const modeJsBtn = dialog.element.querySelector("#syfe-pquery-mode-js") as HTMLButtonElement;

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
        if (mode === "js") {
            if (!jsResult) {
                resultEl.innerHTML = "";
                return;
            }
            const logs = jsResult.logs.length
                ? `<pre class="syfe-pquery__jslogs">${escapeHTML(jsResult.logs.join("\n"))}</pre>`
                : "";
            resultEl.innerHTML = `${logs}<div class="syfe-pquery__jsout">${jsResult.html}</div>`;
            resultEl.querySelectorAll<HTMLElement>("[data-dv-open]").forEach(el => {
                el.addEventListener("click", () => {
                    const path = el.dataset.dvOpen || "";
                    const line = Number(el.dataset.dvLine) || 0;
                    if (!path) return;
                    if (line > 0) setPendingReveal(path, line);
                    openFileTab(plugin as any, path);
                    dialog.destroy();
                });
            });
            return;
        }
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
        jsResult = null;
        try {
            const scan = await scanPropertyNotesCached((done, total) => {
                progressText = total > 0
                    ? `读取 frontmatter ${done}/${total}`
                    : `正在列出文件（已访问 ${done} 个目录）`;
                statusEl.textContent = progressText;
            });
            window.clearInterval(ticker);
            if (mode === "js") {
                jsResult = await runDataviewJs(input.value, scan, {timeoutMs: 8000});
                statusEl.textContent = `JS 执行完成 · 扫描 ${scan.scanned} 篇${jsResult.logs.length ? ` · ${jsResult.logs.length} 条日志` : ""}`;
                copyBtn.disabled = true;
                render();
                return;
            }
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
            jsResult = null;
            statusEl.textContent = `查询失败：${(e as Error)?.message || e}`;
            render();
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            window.clearInterval(ticker);
            running = false;
            runBtn.disabled = false;
        }
    };

    const setMode = (next: "query" | "js") => {
        if (mode === next) return;
        if (mode === "js") savedJs = input.value;
        else savedQuery = input.value;
        mode = next;
        modeQueryBtn.classList.toggle("is-active", mode === "query");
        modeJsBtn.classList.toggle("is-active", mode === "js");
        hintEl.innerHTML = mode === "js" ? HINT_JS : HINT_QUERY;
        input.value = mode === "js" ? savedJs : savedQuery;
        input.placeholder = mode === "js" ? "输入 DataviewJS 脚本…" : "输入 Dataview 查询…";
        input.classList.toggle("syfe-pquery__input--code", mode === "js");
        copyBtn.disabled = true;
        copyBtn.hidden = mode === "js";
        resultEl.innerHTML = "";
        statusEl.textContent = "";
        input.focus();
    };
    modeQueryBtn.addEventListener("click", () => setMode("query"));
    modeJsBtn.addEventListener("click", () => setMode("js"));
    runBtn.addEventListener("click", () => void run());
    sampleBtn.addEventListener("click", () => {
        input.value = mode === "js" ? SAMPLE_JS : SAMPLE_QUERY;
        input.focus();
    });
    copyBtn.addEventListener("click", async () => {
        if (mode !== "query" || !result) return;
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
