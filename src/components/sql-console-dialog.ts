// SQL 查询面板：从 Obsidian super-useful-sql 迁移的「直接查库」能力。
// - 输入任意思源内核 SQL(/api/query/sql)，直接展示结果表格；
// - 内置几条常用查询（最近编辑、笔记本统计、大文档、无引用文档）；
// - 结果可复制为 Markdown 表格，只读，不改任何数据。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {querySQL} from "../api/file";

interface Preset {
    name: string;
    sql: string;
}

const PRESETS: Preset[] = [
    {
        name: "最近编辑的文档",
        sql: "SELECT id, content, hpath, updated FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 30",
    },
    {
        name: "按笔记本统计文档数",
        sql: "SELECT box, COUNT(*) AS docs FROM blocks WHERE type = 'd' GROUP BY box ORDER BY docs DESC",
    },
    {
        name: "最大的文档（按块数）",
        sql: "SELECT root_id, COUNT(*) AS blocks FROM blocks WHERE type != 'd' GROUP BY root_id ORDER BY blocks DESC LIMIT 30",
    },
    {
        name: "没有反链的文档",
        sql: "SELECT b.id, b.content, b.hpath FROM blocks b WHERE b.type = 'd' AND NOT EXISTS (SELECT 1 FROM refs r WHERE r.def_block_root_id = b.id) ORDER BY b.updated DESC LIMIT 50",
    },
    {
        name: "块类型分布",
        sql: "SELECT type, COUNT(*) AS n FROM blocks GROUP BY type ORDER BY n DESC",
    },
];

function esc(s: string): string {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function cellText(v: any): string {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return s.length > 300 ? s.slice(0, 300) + "…" : s;
}

function toMarkdownTable(rows: any[]): string {
    if (!rows.length) return "";
    const cols = Object.keys(rows[0]);
    const head = `| ${cols.join(" | ")} |`;
    const sep = `| ${cols.map(() => "---").join(" | ")} |`;
    const body = rows.map(r => `| ${cols.map(c => String(r[c] ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`);
    return [head, sep, ...body].join("\n");
}

export function openSqlConsoleDialog(_plugin: Plugin): void {
    const dialog = new Dialog({
        title: "SQL 查询",
        content: `<div class="b3-dialog__content syfe-sql">
            <div class="syfe-sql__hint">直接查询思源内核数据库（只读）。表：blocks / refs / attributes / assets / spans。结果最多显示 200 行。</div>
            <div class="syfe-sql__presets" id="syfe-sql-presets"></div>
            <textarea class="b3-text-field syfe-sql__input" id="syfe-sql-input" spellcheck="false" placeholder="SELECT id, content FROM blocks WHERE type = 'd' LIMIT 20"></textarea>
            <div class="syfe-sql__actions">
                <button class="b3-button b3-button--text" id="syfe-sql-run">执行</button>
                <button class="b3-button b3-button--outline" id="syfe-sql-copy">复制为 Markdown 表格</button>
                <span class="syfe-sql__status" id="syfe-sql-status"></span>
            </div>
            <div class="syfe-sql__result" id="syfe-sql-result"></div>
        </div>`,
        width: "900px",
        height: "640px",
    });
    const presetsEl = dialog.element.querySelector("#syfe-sql-presets") as HTMLElement;
    const inputEl = dialog.element.querySelector("#syfe-sql-input") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-sql-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-sql-result") as HTMLElement;
    let lastRows: any[] = [];

    for (const preset of PRESETS) {
        const btn = document.createElement("button");
        btn.className = "b3-button b3-button--outline syfe-sql__preset";
        btn.textContent = preset.name;
        btn.title = preset.sql;
        btn.addEventListener("click", () => {
            inputEl.value = preset.sql;
            void run();
        });
        presetsEl.appendChild(btn);
    }

    const render = (rows: any[], elapsed: number) => {
        resultEl.innerHTML = "";
        if (!Array.isArray(rows) || rows.length === 0) {
            resultEl.innerHTML = `<div class="syfe-sql__empty">没有结果</div>`;
            return;
        }
        const cols = Object.keys(rows[0]);
        const table = document.createElement("table");
        table.className = "syfe-sql__table";
        const thead = document.createElement("thead");
        const hr = document.createElement("tr");
        for (const c of cols) {
            const th = document.createElement("th");
            th.textContent = c;
            hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = document.createElement("tbody");
        for (const row of rows) {
            const tr = document.createElement("tr");
            for (const c of cols) {
                const td = document.createElement("td");
                td.textContent = cellText(row[c]);
                td.title = String(row[c] ?? "");
                tr.appendChild(td);
            }
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        resultEl.appendChild(table);
        statusEl.textContent = `${rows.length} 行 · ${elapsed} ms`;
    };

    const run = async () => {
        const sql = inputEl.value.trim();
        if (!sql) return;
        // 只放行查询语句，避免 SQL 面板变成误操作写库的入口
        if (!/^\s*(select|with|pragma|explain)\b/i.test(sql)
            || /\b(insert|update|delete|drop|alter|create|replace|vacuum|attach|detach)\b/i.test(sql)) {
            showMessage("SQL 查询面板只允许 SELECT / WITH / PRAGMA / EXPLAIN", 4000, "error");
            return;
        }
        const t0 = performance.now();
        statusEl.textContent = "执行中…";
        try {
            const rows = (await querySQL(sql)) || [];
            lastRows = rows.slice(0, 200);
            render(lastRows, Math.round(performance.now() - t0));
            if (rows.length > 200) statusEl.textContent += `（已截断，原 ${rows.length} 行）`;
        } catch (e) {
            lastRows = [];
            resultEl.innerHTML = `<div class="syfe-sql__empty">${esc((e as Error)?.message || String(e))}</div>`;
            statusEl.textContent = "执行失败";
        }
    };
    (dialog.element.querySelector("#syfe-sql-run") as HTMLButtonElement).addEventListener("click", () => void run());
    inputEl.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void run();
        }
    });
    (dialog.element.querySelector("#syfe-sql-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!lastRows.length) {
            showMessage("还没有结果", 3000, "error");
            return;
        }
        void navigator.clipboard?.writeText(toMarkdownTable(lastRows)).then(
            () => showMessage("已复制 Markdown 表格", 2000),
            () => showMessage("复制失败", 3000, "error"),
        );
    });
    inputEl.value = PRESETS[0].sql;
    void run();
}
