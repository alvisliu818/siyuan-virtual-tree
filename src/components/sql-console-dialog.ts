// SQL 查询面板：从 Obsidian super-useful-sql 迁移的「直接查库」能力。
// - 思源模式：输入任意思源内核 SQL(/api/query/sql)，直接展示结果表格；
// - 外部 SQLite 模式：注册库外 .db 文件（别名），用 node:sqlite 只读连接 + query_only +
//   authorizer 执行单条 SELECT/WITH/PRAGMA/EXPLAIN，支持跨库 JOIN、查询历史、数据字典与 CSV 导出；
// - 结果可复制为 Markdown / CSV 表格，只读，不改任何数据。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {querySQL} from "../api/file";
import {getNativeRequire} from "../utils/native-require";

interface Preset {
    name: string;
    sql: string;
}

interface SqlDbEntry {
    alias: string;
    path: string;
}

interface SqlHistoryEntry {
    mode: "kernel" | "sqlite";
    sql: string;
    ts: number;
    ms?: number;
    rows?: number;
    error?: boolean;
}

interface SqlConsoleConfig {
    databases: SqlDbEntry[];
    history: SqlHistoryEntry[];
    maxRows: number;
}

const CONFIG_KEY = "sql-console.json";
const HISTORY_LIMIT = 30;
const DEFAULT_MAX_ROWS = 200;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ALIASES = new Set(["main", "temp", "temporary"]);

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
    if (typeof v === "bigint") return v.toString();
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

function csvCell(v: any): string {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: any[]): string {
    if (!rows.length) return "";
    const cols = Object.keys(rows[0]);
    return [cols.map(csvCell).join(","), ...rows.map(r => cols.map(c => csvCell(r[c])).join(","))].join("\r\n");
}

function normalizeConfig(raw: any): SqlConsoleConfig {
    const databases: SqlDbEntry[] = [];
    const seen = new Set<string>();
    if (Array.isArray(raw?.databases)) {
        for (const item of raw.databases) {
            if (!item || typeof item !== "object") continue;
            const alias = String(item.alias || "").trim();
            const path = String(item.path || "").trim();
            if (!IDENT_RE.test(alias) || RESERVED_ALIASES.has(alias.toLowerCase()) || seen.has(alias) || !path) continue;
            seen.add(alias);
            databases.push({alias, path});
        }
    }
    const history: SqlHistoryEntry[] = [];
    if (Array.isArray(raw?.history)) {
        for (const item of raw.history) {
            if (!item || typeof item !== "object") continue;
            const mode = item.mode === "sqlite" ? "sqlite" : "kernel";
            const sql = String(item.sql || "").trim();
            if (!sql) continue;
            history.push({
                mode,
                sql,
                ts: Number.isFinite(Number(item.ts)) ? Number(item.ts) : Date.now(),
                ...(Number.isFinite(Number(item.ms)) ? {ms: Number(item.ms)} : {}),
                ...(Number.isFinite(Number(item.rows)) ? {rows: Number(item.rows)} : {}),
                ...(item.error === true ? {error: true} : {}),
            });
            if (history.length >= HISTORY_LIMIT) break;
        }
    }
    const rawMax = Number(raw?.maxRows);
    const maxRows = Number.isFinite(rawMax) && rawMax >= 1 ? Math.min(2000, Math.round(rawMax)) : DEFAULT_MAX_ROWS;
    return {databases, history, maxRows};
}

function nativeReq(name: string): any {
    const req = getNativeRequire();
    if (req) return req(name);
    const winReq = (window as any).require;
    if (typeof winReq === "function") return winReq(name);
    throw new Error("当前运行环境没有 Node 原生模块（window.require / __non_webpack_require__ 均不可用）");
}

function loadNodeSqlite(): any {
    try {
        return nativeReq("node:sqlite");
    } catch (first) {
        try {
            return nativeReq("sqlite");
        } catch {
            throw first;
        }
    }
}

function loadNodeFs(): any {
    try {
        return nativeReq("fs");
    } catch {
        return null;
    }
}

function formatTime(ts: number): string {
    try {
        const d = new Date(ts);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
        return "";
    }
}

/** 把 SQL 注释与字符串内容替换成空格，便于做关键字与分号扫描（不改变原 SQL）。 */
function scanSql(sql: string): string {
    return sql
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/--[^\n]*/g, " ")
        .replace(/'(?:''|[^'])*'/g, "''")
        .replace(/"(?:""|[^"])*"/g, '""');
}

function validateReadOnlySql(rawSql: string): {sql: string; scan: string} | {error: string} {
    const sql = rawSql.trim();
    if (!sql) return {error: "请输入 SQL"};
    const scan = scanSql(sql);
    if (!/^(?:select|with|pragma|explain)\b/i.test(scan)) {
        return {error: "只允许 SELECT / WITH / PRAGMA / EXPLAIN 查询"};
    }
    if (/;/.test(scan.replace(/\s*;\s*$/, ""))) {
        return {error: "一次只能执行一条 SQL 语句（分号后的内容不会执行）"};
    }
    if (/\b(?:insert|update|delete|drop|alter|create|replace|vacuum|attach|detach|reindex|analyze|load_extension)\b/i.test(scan)) {
        return {error: "只读查询面板禁止写入或结构变更语句"};
    }
    if (/^(?:pragma|with|select|explain)\b[\s\S]*\b(?:query_only|writable_schema|load_extension|readfile|writefile)\b/i.test(scan)) {
        return {error: "只读查询面板禁止修改 query_only / writable_schema 或调用文件函数"};
    }
    if (/^pragma\b/i.test(scan) && /=/.test(scan)) {
        return {error: "PRAGMA 仅允许读取型用法，不支持设置参数"};
    }
    return {sql, scan};
}

interface ExternalQueryResult {
    rows: any[];
    columns: string[];
    ms: number;
    truncated: boolean;
    warnings: string[];
}

function executeExternalSqlite(entries: SqlDbEntry[], sql: string, maxRows: number): ExternalQueryResult {
    if (!entries.length) throw new Error("请先添加至少一个外部 SQLite 数据库");
    const fs = loadNodeFs();
    if (fs) {
        for (const e of entries) {
            if (!fs.existsSync(e.path)) throw new Error(`数据库文件不存在：${e.path}`);
        }
    }
    const sqlite = loadNodeSqlite();
    if (!sqlite || typeof sqlite.DatabaseSync !== "function") {
        throw new Error("当前运行时没有 node:sqlite，无法查询外部 SQLite 数据库");
    }
    const C = sqlite.constants || {};
    const allow = new Set<number>([
        C.SQLITE_SELECT, C.SQLITE_READ, C.SQLITE_FUNCTION,
        C.SQLITE_RECURSIVE, C.SQLITE_TRANSACTION, C.SQLITE_SAVEPOINT,
    ].filter((v: any) => typeof v === "number"));
    const denyFns = new Set([
        "load_extension", "readfile", "writefile", "edit", "fts3_tokenizer",
        "fileio_read", "fileio_write", "zipfile",
    ]);
    const warnings: string[] = [];
    const main = entries[0];
    let db: any = null;
    try {
        db = new sqlite.DatabaseSync(main.path, {readOnly: true});
        for (const entry of entries) {
            if (!IDENT_RE.test(entry.alias) || RESERVED_ALIASES.has(entry.alias.toLowerCase())) continue;
            const uri = `file:${String(entry.path).replace(/\\/g, "/").replace(/'/g, "%27")}?mode=ro`;
            try {
                db.exec(`ATTACH DATABASE '${uri.replace(/'/g, "''")}' AS ${entry.alias}`);
            } catch (e) {
                warnings.push(`挂载 ${entry.alias} 失败：${(e as Error)?.message || e}`);
            }
        }
        try { db.exec("PRAGMA query_only=1"); } catch { /* 只读连接本身已限制写入 */ }
        if (typeof db.setAuthorizer === "function" && allow.size) {
            try {
                db.setAuthorizer((action: number, _arg1: any, arg2: any) => {
                    if (action === C.SQLITE_FUNCTION) {
                        return arg2 && denyFns.has(String(arg2).toLowerCase()) ? C.SQLITE_DENY : C.SQLITE_OK;
                    }
                    return allow.has(action) ? C.SQLITE_OK : C.SQLITE_DENY;
                });
            } catch {
                // 某些 node:sqlite 版本没有 authorizer，query_only + readOnly 仍在
            }
        }
        const t0 = Date.now();
        const stmt = db.prepare(sql);
        let columns: string[] = [];
        try {
            if (typeof stmt.columns === "function") columns = stmt.columns().map((c: any) => String(c.name ?? ""));
        } catch { /* ignore */ }
        const rows: any[] = [];
        let truncated = false;
        const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
        const minSafeBig = -maxSafeBig;
        const norm = (v: any) => {
            if (typeof v !== "bigint") return v;
            return (v >= minSafeBig && v <= maxSafeBig) ? Number(v) : v.toString();
        };
        if (typeof stmt.iterate === "function") {
            for (const raw of stmt.iterate()) {
                if (rows.length >= maxRows) {
                    truncated = true;
                    break;
                }
                const row: any = {};
                const vals = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
                const keys = columns.length ? columns : Object.keys(vals);
                keys.forEach((key, idx) => {
                    const v = Array.isArray(raw) ? raw[idx] : vals[key];
                    row[key || `col_${idx + 1}`] = norm(v);
                });
                rows.push(row);
            }
        } else {
            const all = stmt.all();
            truncated = all.length > maxRows;
            for (const raw of all.slice(0, maxRows)) {
                const row: any = {};
                const vals = raw && typeof raw === "object" ? raw : {};
                const keys = columns.length ? columns : Object.keys(vals);
                keys.forEach((key, idx) => {
                    const v = Array.isArray(raw) ? raw[idx] : vals[key];
                    row[key || `col_${idx + 1}`] = norm(v);
                });
                rows.push(row);
            }
        }
        const ms = Date.now() - t0;
        const seenKeys = new Set<string>();
        let dup = false;
        for (const c of columns) {
            if (seenKeys.has(c)) dup = true;
            seenKeys.add(c);
        }
        if (dup) warnings.push("结果包含重名列，已按位置显示；建议用 AS 起别名区分");
        // stmt 无 close 方法也无需显式释放
        return {rows, columns, ms, truncated, warnings};
    } finally {
        try { db?.close?.(); } catch { /* ignore */ }
    }
}

function buildDataDictionary(entries: SqlDbEntry[]): string {
    if (!entries.length) throw new Error("请先添加至少一个外部 SQLite 数据库");
    const sqlite = loadNodeSqlite();
    if (!sqlite || typeof sqlite.DatabaseSync !== "function") {
        throw new Error("当前运行时没有 node:sqlite，无法读取数据字典");
    }
    const fs = loadNodeFs();
    const lines: string[] = ["# 数据字典", ""];
    for (const entry of entries) {
        if (fs && !fs.existsSync(entry.path)) {
            lines.push(`## ${entry.alias}`, "", `> 文件不存在：${entry.path}`, "");
            continue;
        }
        let db: any = null;
        try {
            db = new sqlite.DatabaseSync(entry.path, {readOnly: true});
            try { db.exec("PRAGMA query_only=1"); } catch { /* ignore */ }
            lines.push(`## ${entry.alias}`, "", `路径：\`${entry.path}\``, "");
            const objects = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as any[];
            if (!objects.length) {
                lines.push("（没有表或视图）", "");
                continue;
            }
            for (const obj of objects) {
                const name = String(obj.name || "");
                lines.push(`### ${entry.alias}.${name}${obj.type === "view" ? "（视图）" : ""}`, "");
                let cols: any[] = [];
                try {
                    cols = db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as any[];
                } catch {
                    try {
                        cols = db.prepare(`PRAGMA ${entry.alias}.table_info(${JSON.stringify(name)})`).all() as any[];
                    } catch { cols = []; }
                }
                if (cols.length) {
                    lines.push("| 列 | 类型 | 非空 | 主键 | 默认值 |", "| --- | --- | --- | --- | --- |");
                    for (const col of cols) {
                        lines.push(`| ${String(col.name ?? "")} | ${String(col.type ?? "")} | ${col.notnull ? "是" : ""} | ${col.pk ? "是" : ""} | ${String(col.dflt_value ?? "").replace(/\|/g, "\\|")} |`);
                    }
                    lines.push("");
                } else {
                    lines.push("（无法读取列信息）", "");
                }
            }
        } catch (e) {
            lines.push(`> 读取失败：${(e as Error)?.message || e}`, "");
        } finally {
            try { db?.close?.(); } catch { /* ignore */ }
        }
    }
    return lines.join("\n").trimEnd();
}

export function openSqlConsoleDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "SQL 查询",
        content: `<div class="b3-dialog__content syfe-sql">
            <div class="syfe-sql__tabs" role="tablist">
                <button type="button" class="b3-button b3-button--text syfe-sql__tab is-active" data-sql-mode="kernel">思源内核</button>
                <button type="button" class="b3-button b3-button--text syfe-sql__tab" data-sql-mode="sqlite">外部 SQLite</button>
            </div>
            <div data-sql-pane="kernel">
                <div class="syfe-sql__hint">直接查询思源内核数据库（只读）。表：blocks / refs / attributes / assets / spans。结果最多显示 200 行。</div>
                <div class="syfe-sql__presets" id="syfe-sql-presets"></div>
                <textarea class="b3-text-field syfe-sql__input" id="syfe-sql-input" spellcheck="false" placeholder="SELECT id, content FROM blocks WHERE type = 'd' LIMIT 20"></textarea>
                <div class="syfe-sql__actions">
                    <button class="b3-button b3-button--text" id="syfe-sql-run">执行</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-copy">复制为 Markdown 表格</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-csv-copy">复制 CSV</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-csv-export">导出 CSV</button>
                    <span class="syfe-sql__status" id="syfe-sql-status"></span>
                </div>
            </div>
            <div data-sql-pane="sqlite" hidden>
                <div class="syfe-sql__dbpanel">
                    <div class="syfe-sql__dbhead">外部 SQLite 数据库（只读；SQL 里按 <code>别名.表名</code> 访问，例如 <code>sales.orders</code>）</div>
                    <div class="syfe-sql__dbs" id="syfe-sql-dbs"></div>
                    <div class="syfe-sql__dbadd">
                        <input class="b3-text-field" id="syfe-sql-alias" placeholder="别名（如 sales）" spellcheck="false">
                        <input class="b3-text-field fn__flex-1" id="syfe-sql-path" placeholder="SQLite 文件绝对路径（如 D:\\data\\sales.db）" spellcheck="false">
                        <button class="b3-button b3-button--outline" id="syfe-sql-add-db">添加数据库</button>
                        <button class="b3-button b3-button--outline" id="syfe-sql-dict">数据字典</button>
                    </div>
                </div>
                <div class="syfe-sql__hint">仅允许 SELECT / WITH / PRAGMA / EXPLAIN；node:sqlite 只读连接 + query_only + authorizer；一次只编译执行一条语句。</div>
                <textarea class="b3-text-field syfe-sql__input" id="syfe-sql-ext-input" spellcheck="false" placeholder="SELECT * FROM sales.orders JOIN users.profiles ON ... LIMIT 50"></textarea>
                <div class="syfe-sql__actions">
                    <button class="b3-button b3-button--text" id="syfe-sql-ext-run">执行</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-md-copy">复制为 Markdown 表格</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-csv-copy">复制 CSV</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-csv-export">导出 CSV</button>
                    <label class="syfe-sql__limit">上限 <input class="b3-text-field" id="syfe-sql-limit" type="number" min="1" max="2000" value="200"></label>
                    <span class="syfe-sql__status" id="syfe-sql-ext-status"></span>
                </div>
                <div class="syfe-sql__history-head"><span>查询历史（最近 ${HISTORY_LIMIT} 条）</span><button class="b3-button b3-button--text" id="syfe-sql-history-clear">清空历史</button></div>
                <div class="syfe-sql__history" id="syfe-sql-history"></div>
            </div>
            <div class="syfe-sql__result" id="syfe-sql-result"></div>
        </div>`,
        width: "960px",
        height: "720px",
    });

    const presetsEl = dialog.element.querySelector("#syfe-sql-presets") as HTMLElement;
    const inputEl = dialog.element.querySelector("#syfe-sql-input") as HTMLTextAreaElement;
    const extInputEl = dialog.element.querySelector("#syfe-sql-ext-input") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-sql-status") as HTMLElement;
    const extStatusEl = dialog.element.querySelector("#syfe-sql-ext-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-sql-result") as HTMLElement;
    const dbsEl = dialog.element.querySelector("#syfe-sql-dbs") as HTMLElement;
    const historyEl = dialog.element.querySelector("#syfe-sql-history") as HTMLElement;
    const aliasInput = dialog.element.querySelector("#syfe-sql-alias") as HTMLInputElement;
    const pathInput = dialog.element.querySelector("#syfe-sql-path") as HTMLInputElement;
    const limitInput = dialog.element.querySelector("#syfe-sql-limit") as HTMLInputElement;
    const paneKernel = dialog.element.querySelector('[data-sql-pane="kernel"]') as HTMLElement;
    const paneSqlite = dialog.element.querySelector('[data-sql-pane="sqlite"]') as HTMLElement;
    const tabs = Array.from(dialog.element.querySelectorAll<HTMLButtonElement>("[data-sql-mode]"));

    let config: SqlConsoleConfig = {databases: [], history: [], maxRows: DEFAULT_MAX_ROWS};
    let lastRows: any[] = [];
    let lastMode: "kernel" | "sqlite" = "kernel";

    const persist = () => {
        try {
            void (plugin as any)?.saveData?.(CONFIG_KEY, config);
        } catch {
            // 保存失败不影响本次查询
        }
    };

    const pushHistory = (entry: SqlHistoryEntry) => {
        config.history = [entry, ...config.history.filter(h => !(h.mode === entry.mode && h.sql === entry.sql))].slice(0, HISTORY_LIMIT);
        persist();
        renderHistory();
    };

    const renderHistory = () => {
        historyEl.innerHTML = "";
        if (!config.history.length) {
            historyEl.innerHTML = `<div class="syfe-sql__history-empty">— 暂无历史 —</div>`;
            return;
        }
        for (const h of config.history) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "syfe-sql__history-item";
            btn.dataset.mode = h.mode;
            btn.title = h.sql;
            const firstLine = h.sql.replace(/\s+/g, " ").slice(0, 90);
            const meta = `${h.mode === "sqlite" ? "SQLite" : "思源"} · ${formatTime(h.ts)}${h.ms != null ? ` · ${h.ms}ms` : ""}${h.rows != null ? ` · ${h.rows}行` : ""}${h.error ? " · 失败" : ""}`;
            btn.innerHTML = `<span class="syfe-sql__history-sql">${esc(firstLine)}</span><span class="syfe-sql__history-meta">${esc(meta)}</span>`;
            btn.addEventListener("click", () => {
                setMode(h.mode);
                (h.mode === "sqlite" ? extInputEl : inputEl).value = h.sql;
                if (h.mode === "sqlite") void runExternal();
                else void runKernel();
            });
            historyEl.appendChild(btn);
        }
    };

    const renderDbs = () => {
        dbsEl.innerHTML = "";
        if (!config.databases.length) {
            dbsEl.innerHTML = `<div class="syfe-sql__dbs-empty">还没有数据库。填入别名与 .db 文件绝对路径后点击「添加数据库」。</div>`;
            return;
        }
        for (const entry of config.databases) {
            const row = document.createElement("div");
            row.className = "syfe-sql__dbrow";
            row.dataset.alias = entry.alias;
            const alias = document.createElement("span");
            alias.className = "syfe-sql__dbalias";
            alias.textContent = entry.alias;
            const path = document.createElement("span");
            path.className = "syfe-sql__dbpath";
            path.textContent = entry.path;
            path.title = entry.path;
            const del = document.createElement("button");
            del.type = "button";
            del.className = "b3-button b3-button--text";
            del.dataset.act = "remove-db";
            del.textContent = "移除";
            del.addEventListener("click", () => {
                config.databases = config.databases.filter(d => d.alias !== entry.alias);
                persist();
                renderDbs();
            });
            row.append(alias, path, del);
            dbsEl.appendChild(row);
        }
    };

    const renderRows = (rows: any[], elapsed: number, statusNode: HTMLElement, extraNote = "") => {
        resultEl.innerHTML = "";
        if (!Array.isArray(rows) || rows.length === 0) {
            resultEl.innerHTML = `<div class="syfe-sql__empty">没有结果</div>`;
            if (!extraNote) statusNode.textContent = `0 行 · ${elapsed} ms`;
            else statusNode.textContent = extraNote;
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
        statusNode.textContent = `${rows.length} 行 · ${elapsed} ms${extraNote ? ` · ${extraNote}` : ""}`;
    };

    const showError = (msg: string, statusNode: HTMLElement) => {
        lastRows = [];
        resultEl.innerHTML = `<div class="syfe-sql__empty">${esc(msg)}</div>`;
        statusNode.textContent = "执行失败";
    };

    const setMode = (mode: "kernel" | "sqlite") => {
        tabs.forEach(t => t.classList.toggle("is-active", t.dataset.sqlMode === mode));
        paneKernel.hidden = mode !== "kernel";
        paneSqlite.hidden = mode !== "sqlite";
        resultEl.innerHTML = "";
        if (lastMode !== mode) lastRows = [];
    };

    for (const preset of PRESETS) {
        const btn = document.createElement("button");
        btn.className = "b3-button b3-button--outline syfe-sql__preset";
        btn.textContent = preset.name;
        btn.title = preset.sql;
        btn.addEventListener("click", () => {
            inputEl.value = preset.sql;
            void runKernel();
        });
        presetsEl.appendChild(btn);
    }

    const runKernel = async () => {
        const sql = inputEl.value.trim();
        if (!sql) return;
        if (!/^\s*(select|with|pragma|explain)\b/i.test(sql)
            || /\b(insert|update|delete|drop|alter|create|replace|vacuum|attach|detach)\b/i.test(sql)) {
            showMessage("SQL 查询面板只允许 SELECT / WITH / PRAGMA / EXPLAIN", 4000, "error");
            return;
        }
        const t0 = performance.now();
        statusEl.textContent = "执行中…";
        try {
            const rows = (await querySQL(sql)) || [];
            const ms = Math.round(performance.now() - t0);
            lastMode = "kernel";
            lastRows = rows.slice(0, 200);
            renderRows(lastRows, ms, statusEl, rows.length > 200 ? `已截断，原 ${rows.length} 行` : "");
            pushHistory({mode: "kernel", sql, ts: Date.now(), ms, rows: rows.length});
        } catch (e) {
            showError((e as Error)?.message || String(e), statusEl);
            pushHistory({mode: "kernel", sql, ts: Date.now(), error: true});
        }
    };

    const runExternal = async () => {
        const checked = validateReadOnlySql(extInputEl.value);
        if ("error" in checked) {
            showMessage(checked.error, 4000, "error");
            extStatusEl.textContent = checked.error;
            return;
        }
        extStatusEl.textContent = "执行中…";
        const maxRows = Math.max(1, Math.min(2000, Math.round(Number(limitInput.value) || DEFAULT_MAX_ROWS)));
        if (config.maxRows !== maxRows) {
            config.maxRows = maxRows;
            persist();
        }
        try {
            const res = executeExternalSqlite(config.databases, checked.sql, maxRows);
            lastMode = "sqlite";
            lastRows = res.rows;
            const noteParts: string[] = [];
            if (res.truncated) noteParts.push(`已截断，显示前 ${maxRows} 行`);
            if (res.warnings.length) noteParts.push(res.warnings.join("；"));
            renderRows(lastRows, res.ms, extStatusEl, noteParts.join(" · "));
            pushHistory({mode: "sqlite", sql: checked.sql, ts: Date.now(), ms: res.ms, rows: res.rows.length});
            if (res.warnings.length) showMessage(res.warnings.join("；"), 4000, "info");
        } catch (e) {
            showError((e as Error)?.message || String(e), extStatusEl);
            pushHistory({mode: "sqlite", sql: checked.sql, ts: Date.now(), error: true});
        }
    };

    const ensureRows = () => {
        if (!lastRows.length) {
            showMessage("还没有结果", 3000, "error");
            return false;
        }
        return true;
    };

    const copyText = async (text: string, okMsg: string) => {
        try {
            await navigator.clipboard.writeText(text);
            showMessage(okMsg, 2000);
        } catch {
            showMessage("复制失败", 3000, "error");
        }
    };

    const exportCsv = () => {
        if (!ensureRows()) return;
        try {
            const blob = new Blob(["\ufeff" + toCsv(lastRows)], {type: "text/csv;charset=utf-8"});
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            const d = new Date();
            const pad = (n: number) => String(n).padStart(2, "0");
            a.href = url;
            a.download = `sql-result-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.csv`;
            a.style.display = "none";
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showMessage("已导出 CSV", 2000);
        } catch (e) {
            showMessage(`导出失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    tabs.forEach(tab => tab.addEventListener("click", () => setMode(tab.dataset.sqlMode === "sqlite" ? "sqlite" : "kernel")));
    (dialog.element.querySelector("#syfe-sql-run") as HTMLButtonElement).addEventListener("click", () => void runKernel());
    (dialog.element.querySelector("#syfe-sql-ext-run") as HTMLButtonElement).addEventListener("click", () => void runExternal());
    inputEl.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void runKernel();
        }
    });
    extInputEl.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void runExternal();
        }
    });
    (dialog.element.querySelector("#syfe-sql-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!ensureRows()) return;
        void copyText(toMarkdownTable(lastRows), "已复制 Markdown 表格");
    });
    (dialog.element.querySelector("#syfe-sql-csv-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!ensureRows()) return;
        void copyText(toCsv(lastRows), "已复制 CSV");
    });
    (dialog.element.querySelector("#syfe-sql-csv-export") as HTMLButtonElement).addEventListener("click", exportCsv);
    (dialog.element.querySelector("#syfe-sql-ext-md-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!ensureRows()) return;
        void copyText(toMarkdownTable(lastRows), "已复制 Markdown 表格");
    });
    (dialog.element.querySelector("#syfe-sql-ext-csv-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!ensureRows()) return;
        void copyText(toCsv(lastRows), "已复制 CSV");
    });
    (dialog.element.querySelector("#syfe-sql-ext-csv-export") as HTMLButtonElement).addEventListener("click", exportCsv);
    (dialog.element.querySelector("#syfe-sql-add-db") as HTMLButtonElement).addEventListener("click", () => {
        const alias = aliasInput.value.trim();
        const path = pathInput.value.trim();
        if (!IDENT_RE.test(alias)) {
            showMessage("别名只能包含字母、数字、下划线，且不能以数字开头", 4000, "error");
            return;
        }
        if (RESERVED_ALIASES.has(alias.toLowerCase()) || alias.toLowerCase().startsWith("sqlite_")) {
            showMessage("别名不能使用 main / temp / sqlite_ 前缀", 4000, "error");
            return;
        }
        if (!path) {
            showMessage("请填写 SQLite 文件绝对路径", 4000, "error");
            return;
        }
        if (config.databases.some(d => d.alias === alias)) {
            showMessage(`别名 ${alias} 已存在`, 3000, "error");
            return;
        }
        const fs = loadNodeFs();
        if (fs && !fs.existsSync(path)) {
            showMessage(`文件不存在：${path}`, 4000, "error");
            return;
        }
        config.databases.push({alias, path});
        persist();
        aliasInput.value = "";
        pathInput.value = "";
        renderDbs();
    });
    (dialog.element.querySelector("#syfe-sql-dict") as HTMLButtonElement).addEventListener("click", () => {
        try {
            const md = buildDataDictionary(config.databases);
            const dictDialog = new Dialog({
                title: "数据字典",
                content: `<div class="b3-dialog__content syfe-sql">
                    <div class="syfe-sql__hint">根据已注册数据库生成的 Markdown 数据字典（表、视图、列类型、主键与非空信息），可复制到笔记里。</div>
                    <textarea class="b3-text-field syfe-sql__input" id="syfe-sql-dict-text" spellcheck="false" style="height:380px;min-height:380px"></textarea>
                    <div class="syfe-sql__actions">
                        <button class="b3-button b3-button--outline" id="syfe-sql-dict-copy">复制 Markdown</button>
                    </div>
                </div>`,
                width: "820px",
                height: "540px",
            });
            const ta = dictDialog.element.querySelector("#syfe-sql-dict-text") as HTMLTextAreaElement;
            ta.value = md;
            (dictDialog.element.querySelector("#syfe-sql-dict-copy") as HTMLButtonElement).addEventListener("click", () => {
                void copyText(ta.value, "已复制数据字典");
            });
        } catch (e) {
            showMessage(`生成数据字典失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-sql-history-clear") as HTMLButtonElement).addEventListener("click", () => {
        config.history = [];
        persist();
        renderHistory();
    });

    inputEl.value = PRESETS[0].sql;
    limitInput.value = String(config.maxRows);
    void (async () => {
        try {
            const raw = await (plugin as any)?.loadData?.(CONFIG_KEY);
            if (raw && typeof raw === "object") {
                config = normalizeConfig(raw);
                limitInput.value = String(config.maxRows);
            }
        } catch {
            // 使用默认配置
        }
        renderDbs();
        renderHistory();
        void runKernel();
    })();
}