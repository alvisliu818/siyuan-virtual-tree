// 属性查询对话框（Dataview 简化版）：输入一行 TABLE/LIST 查询，
// 扫描 frontmatter 后渲染表格；点击行打开笔记，可复制 Markdown 表格。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {basename} from "../utils/path";
import {scanPropertyNotesCached} from "../utils/property-browser";
import {resultToMarkdown, runPropertyQuery, type PropertyQueryResult} from "../utils/property-query";
import {openFileTab} from "../tabs/editor-tab";

const DEFAULT_QUERY = "TABLE title, tags, updated LIMIT 50";
const SAMPLE_QUERY = 'TABLE status, rating, rating * 2 AS "加权分" FROM "notes" WHERE status = "reading" OR rating >= 4 SORT rating DESC LIMIT 50';

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openPropertyQueryDialog(plugin: Plugin): void {
    let result: PropertyQueryResult | null = null;
    let running = false;

    const dialog = new Dialog({
        title: "属性查询（Dataview 简化版）",
        content: `<div class="b3-dialog__content syfe-pquery">
            <div class="syfe-pquery__hint">支持 <code>TABLE 字段1, 字段2</code> / <code>LIST</code>，可接 <code>FROM "目录"</code> 或 <code>FROM #标签</code>、<code>WHERE 字段 = "值" AND 字段2 >= 3</code>（也支持 <code>OR</code>）、<code>SORT 字段 DESC</code>、<code>LIMIT 50</code>。字段可用 frontmatter 键，或 <code>title / path / tags / updated</code>；也能写表达式列，如 <code>rating * 2 AS "加权分"</code>、<code>length(tags) AS "标签数"</code>，函数有 length / round / upper / lower / contains / default / join / sum / min / max / date；再加 <code>GROUP BY status</code> 就按组出一行，组内可用 <code>count()</code> / <code>sum(rating)</code> / <code>avg(rating)</code> / <code>min(updated)</code> / <code>max(score)</code> 做整列聚合。</div>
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

    const render = () => {
        if (!result) {
            resultEl.innerHTML = "";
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
            for (const cell of row.cells) {
                const td = document.createElement("td");
                td.textContent = cell || "";
                tr.appendChild(td);
            }
            const fileTd = document.createElement("td");
            fileTd.className = "syfe-pquery__file";
            fileTd.textContent = basename(row.note.path);
            tr.appendChild(fileTd);
            tr.addEventListener("click", () => {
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
            statusEl.textContent = typeof result.groupCount === "number"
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
