// SQL 查询面板公共能力：配置、数据字典 Markdown 解析/模板、AI 使用说明块、
// 查询结果导出 Markdown、外部 SQLite 只读执行与思源内核 SQL 封装。
import {mkdir, readDir, readTextFile, writeFile, querySQL} from "../api/file";
import {getNativeRequire} from "./native-require";

export interface SqlDbEntry {
    alias: string;
    path: string;
    engine?: string;
}

export interface SqlHistoryEntry {
    mode: "kernel" | "sqlite";
    sql: string;
    ts: number;
    db?: string;
    ms?: number;
    rows?: number;
    error?: boolean;
}

export interface SqlConsoleConfig {
    databases: SqlDbEntry[];
    dictionaryPath: string;
    exportFolder: string;
    aiInstructionsPath: string;
    historyLimit: number;
    renderRowCap: number;
    maxRows: number;
    history: SqlHistoryEntry[];
}

export interface SqlResultSet {
    columns: string[];
    rows: any[][];
    ms: number;
    truncated: boolean;
    warnings: string[];
    error?: string;
}

export interface SqlDictionaryColumn {
    name: string;
    type: string;
    desc: string;
}

export interface SqlDictionaryTable {
    name: string;
    desc: string;
    columns: SqlDictionaryColumn[];
}

export interface SqlDictionaryDb {
    name: string;
    engine: string;
    path: string;
    desc: string;
    tables: SqlDictionaryTable[];
}

export interface SqlDictionaryLoadResult {
    entries: SqlDictionaryDb[];
    raw: string;
    missing: boolean;
    error: string;
}

export const SQL_CONSOLE_CONFIG_KEY = "sql-console.json";
export const SQL_AI_MARK_START = "<!-- super-useful-sql-ai:start -->";
export const SQL_AI_MARK_END = "<!-- super-useful-sql-ai:end -->";
export const SQL_DEFAULT_DICT_PATH = "Super Useful SQL/Data dictionary.md";
export const SQL_DEFAULT_EXPORT_FOLDER = "Super Useful SQL";
export const SQL_DEFAULT_AI_PATH = "Super Useful SQL/Super Useful SQL for AI.md";
export const SQL_DEFAULT_HISTORY_LIMIT = 50;
export const SQL_MAX_HISTORY_LIMIT = 500;
export const SQL_DEFAULT_RENDER_ROW_CAP = 500;
export const SQL_DEFAULT_MAX_ROWS = 200000;
export const SQL_MAX_ROWS = 1000000;
export const SQL_MAX_RENDER_ROW_CAP = 50000;
export const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SQL_RESERVED_ALIASES = new Set(["main", "temp", "temporary"]);

export const SQL_DICTIONARY_TEMPLATE = `# Data dictionary

Describes databases, tables and columns for Super Useful SQL. The panel shows this as a tree and
uses it for result column tooltips. Keep it in sync when the schema changes.

## Database <alias>

- **Engine**: sqlite
- **Path**: /absolute/path/to/example.db
- **Description**: what this database holds

### Table <name>

One row per thing. Prose here shows up under the table name.

| Column | Type | Description |
|---|---|---|
| id | INTEGER | primary key, join key |
| created | TEXT | ISO \`YYYY-MM-DD HH:MM:SS\` |
| body | TEXT | free text |
`;

function nativeReq(name: string): any {
    const req = getNativeRequire();
    if (req) return req(name);
    const winReq = (window as any).require;
    if (typeof winReq === "function") return winReq(name);
    throw new Error("当前运行环境没有 Node 原生模块（window.require / __non_webpack_require__ 均不可用）");
}

export function loadNodeSqlite(): any {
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

export function loadNodeFs(): any {
    try {
        return nativeReq("fs");
    } catch {
        return null;
    }
}

export function normalizeSqlRelPath(raw: any, fallback: string): string {
    let p = String(raw ?? "").trim().replace(/\\/g, "/");
    if (!p) return fallback;
    p = p.replace(/^\/?data\//i, "").replace(/^\/+/, "").replace(/\/+/g, "/");
    const segs = p.split("/").filter(s => s && s !== ".");
    if (!segs.length || segs.some(s => s === "..")) return fallback;
    return segs.join("/");
}

export function normalizeSqlConsoleConfig(raw: any): SqlConsoleConfig {
    const databases: SqlDbEntry[] = [];
    const seen = new Set<string>();
    if (Array.isArray(raw?.databases)) {
        for (const item of raw.databases) {
            if (!item || typeof item !== "object") continue;
            const alias = String(item.alias || "").trim();
            const path = String(item.path || "").trim();
            if (!SQL_IDENT_RE.test(alias) || SQL_RESERVED_ALIASES.has(alias.toLowerCase()) || seen.has(alias) || !path) continue;
            seen.add(alias);
            databases.push({alias, path, engine: typeof item.engine === "string" && item.engine.trim() ? item.engine.trim() : "sqlite"});
        }
    }

    const rawMax = Number(raw?.maxRows);
    const rawCap = Number(raw?.renderRowCap);
    let maxRows: number;
    let renderRowCap: number;
    if (raw && raw.maxRows !== undefined && raw.renderRowCap === undefined
        && Number.isFinite(rawMax) && rawMax >= 1 && rawMax <= 2000) {
        // 0.6.339 及更早版本只有 maxRows（界面「上限」1..2000，默认 200）：迁移为渲染上限。
        renderRowCap = Math.round(rawMax);
        maxRows = SQL_DEFAULT_MAX_ROWS;
    } else {
        maxRows = Number.isFinite(rawMax) && rawMax >= 0
            ? Math.min(SQL_MAX_ROWS, Math.round(rawMax))
            : SQL_DEFAULT_MAX_ROWS;
        renderRowCap = Number.isFinite(rawCap) && rawCap >= 1
            ? Math.min(SQL_MAX_RENDER_ROW_CAP, Math.round(rawCap))
            : SQL_DEFAULT_RENDER_ROW_CAP;
    }

    const rawHistoryLimit = Number(raw?.historyLimit);
    const historyLimit = Number.isFinite(rawHistoryLimit) && rawHistoryLimit >= 0
        ? Math.min(SQL_MAX_HISTORY_LIMIT, Math.round(rawHistoryLimit))
        : SQL_DEFAULT_HISTORY_LIMIT;

    const history: SqlHistoryEntry[] = [];
    if (historyLimit > 0 && Array.isArray(raw?.history)) {
        for (const item of raw.history) {
            if (!item || typeof item !== "object") continue;
            const mode = item.mode === "sqlite" ? "sqlite" : "kernel";
            const sql = String(item.sql || "").trim();
            if (!sql) continue;
            const db = String(item.db || "").trim();
            history.push({
                mode,
                sql,
                ts: Number.isFinite(Number(item.ts)) ? Number(item.ts) : Date.now(),
                ...(db ? {db} : {}),
                ...(Number.isFinite(Number(item.ms)) ? {ms: Number(item.ms)} : {}),
                ...(Number.isFinite(Number(item.rows)) ? {rows: Number(item.rows)} : {}),
                ...(item.error === true ? {error: true} : {}),
            });
            if (history.length >= historyLimit) break;
        }
    }

    return {
        databases,
        dictionaryPath: normalizeSqlRelPath(raw?.dictionaryPath, SQL_DEFAULT_DICT_PATH),
        exportFolder: normalizeSqlRelPath(raw?.exportFolder, SQL_DEFAULT_EXPORT_FOLDER),
        aiInstructionsPath: normalizeSqlRelPath(raw?.aiInstructionsPath, SQL_DEFAULT_AI_PATH),
        historyLimit,
        renderRowCap,
        maxRows,
        history,
    };
}

export async function loadSqlConsoleConfig(plugin: any): Promise<SqlConsoleConfig> {
    try {
        return normalizeSqlConsoleConfig(await plugin?.loadData?.(SQL_CONSOLE_CONFIG_KEY));
    } catch {
        return normalizeSqlConsoleConfig(null);
    }
}

export async function saveSqlConsoleConfig(plugin: any, config: SqlConsoleConfig): Promise<void> {
    try {
        await plugin?.saveData?.(SQL_CONSOLE_CONFIG_KEY, config);
    } catch {
        // 保存失败不影响本次查询
    }
}

export function sqlKernelPath(relPath: string): string {
    return `/data/${relPath}`;
}

async function ensureSqlKernelDir(kernelFilePath: string): Promise<void> {
    const parts = kernelFilePath.replace(/^\/+|\/+$/g, "").split("/");
    parts.pop();
    let cur = "";
    for (const seg of parts) {
        cur += "/" + seg;
        if (cur === "/data" || cur === "/") continue;
        try {
            await mkdir(cur);
        } catch (e) {
            // 目录已存在时 mkdir 可能抛错；能列出目录即视为可用。
            try {
                await readDir(cur);
            } catch {
                throw e;
            }
        }
    }
}

export async function readSqlTextByRel(relPath: string): Promise<string> {
    return await readTextFile(sqlKernelPath(relPath));
}

export async function writeSqlTextByRel(relPath: string, content: string): Promise<string> {
    const kernelPath = sqlKernelPath(relPath);
    await ensureSqlKernelDir(kernelPath);
    await writeFile(kernelPath, content);
    return kernelPath;
}

/** 解析 Markdown 数据字典：`## Database|库 <alias>` / `### Table|表 <name>` / 属性列表 / 列说明表。 */
export function parseSqlDictionary(md: string): SqlDictionaryDb[] {
    const dbs: SqlDictionaryDb[] = [];
    let cur: SqlDictionaryDb | null = null;
    let curTable: SqlDictionaryTable | null = null;
    let inCols = false;
    for (const raw of String(md || "").split(/\r?\n/)) {
        const line = raw.trim();
        const dbM = line.match(/^##\s+(?:Database|库)\s+(\S+)/i);
        if (dbM) {
            cur = {name: dbM[1], engine: "sqlite", path: "", desc: "", tables: []};
            dbs.push(cur);
            curTable = null;
            inCols = false;
            continue;
        }
        if (!cur) continue;
        const tblM = line.match(/^###\s+(?:Table|表)\s+(\S+)/i);
        if (tblM) {
            curTable = {name: tblM[1], desc: "", columns: []};
            cur.tables.push(curTable);
            inCols = false;
            continue;
        }
        const bM = line.match(/^-\s+\*\*(.+?)\*\*\s*[:：]\s*(.*)$/);
        if (bM && !curTable) {
            const k = bM[1].toLowerCase();
            const v = bM[2];
            if (k.includes("engine") || k.includes("引擎")) cur.engine = v;
            else if (k.includes("path") || k.includes("路径")) cur.path = v;
            else if (k.includes("desc") || k.includes("说明")) cur.desc = v;
            continue;
        }
        if (line.startsWith("|")) {
            const cells = line.split("|").slice(1, -1).map(x => x.trim());
            if (cells.length && cells.every(x => x === "" || /^-{2,}$/.test(x))) continue;
            if (cells.length >= 3 && /^(column|列)$/i.test(cells[0])) {
                inCols = true;
                continue;
            }
            if (inCols && curTable && cells.length >= 3) {
                curTable.columns.push({name: cells[0].replace(/`/g, ""), type: cells[1], desc: cells[2]});
            }
            continue;
        }
        if (curTable && !inCols && line && !line.startsWith("#") && !line.startsWith("-") && !line.startsWith(">")) {
            curTable.desc = (curTable.desc ? curTable.desc + " " : "") + line;
        }
    }
    return dbs;
}

export function buildSqlColumnHelp(dbs: SqlDictionaryDb[]): Record<string, string> {
    const map: Record<string, string> = {};
    for (const db of dbs) {
        for (const tb of db.tables) {
            for (const c of tb.columns) {
                if (map[c.name] === undefined) map[c.name] = c.desc;
                else if (map[c.name] !== c.desc && map[c.name].indexOf(c.desc) < 0) map[c.name] = map[c.name] + " / " + c.desc;
            }
        }
    }
    return map;
}

export async function loadSqlDictionaryFile(config: SqlConsoleConfig): Promise<SqlDictionaryLoadResult> {
    try {
        const raw = await readSqlTextByRel(config.dictionaryPath);
        return {entries: parseSqlDictionary(raw), raw, missing: false, error: ""};
    } catch (e) {
        return {entries: [], raw: "", missing: true, error: String((e as Error)?.message || e)};
    }
}

export async function writeSqlDictionaryTemplate(config: SqlConsoleConfig): Promise<{path: string; created: boolean}> {
    const kernelPath = sqlKernelPath(config.dictionaryPath);
    try {
        await readTextFile(kernelPath);
        return {path: kernelPath, created: false};
    } catch {
        await writeSqlTextByRel(config.dictionaryPath, SQL_DICTIONARY_TEMPLATE);
        return {path: kernelPath, created: true};
    }
}

export function buildSqlAiInstructionBlock(config: SqlConsoleConfig): string {
    const dbs = config.databases || [];
    const dbLines = dbs.length
        ? dbs.map(d => `  - \`${d.alias}\` — \`${d.path}\` (${d.engine || "sqlite"})`).join("\n")
        : "  - (尚未注册数据库)";
    return [
        SQL_AI_MARK_START,
        "## Super Useful SQL（思源虚拟树）",
        "",
        "思源虚拟树插件内置 **Super Useful SQL**：只读查询库外 SQLite 数据库（也可查询思源内核数据库），",
        "在对话框中展示结果，不创建或修改笔记。",
        "",
        "程序化调用（桌面端）：",
        "",
        "```js",
        'const r = await window.syfePlugin.sqlQuery("SELECT 1 AS ok", { db: "<alias>" });',
        "```",
        "",
        "返回 `{ columns, rows, ms, error, warnings, truncated }`。`columns` 是字符串数组，`rows` 是与列对齐的",
        "二维数组（重名列保留原位置）。查询思源内核时传 `{ mode: \"kernel\" }`。",
        "",
        "其他入口：`await window.syfePlugin.listSqlConsoleDatabases()`、`await window.syfePlugin.getSqlConsoleDictionary()`、",
        "`await window.syfePlugin.getSqlConsoleAiInstructions()`。",
        "",
        "已注册数据库（别名 — 绝对路径 — 引擎）：",
        dbLines,
        "",
        "编写 SQL 时遵守以下规则：",
        "",
        "- 只读：`INSERT`/`UPDATE`/`DELETE`/`CREATE`/`DROP`/`ALTER`/`REPLACE`/`VACUUM`/`ATTACH`/`DETACH`/`PRAGMA` 写参数均会被拒绝。",
        "- 每次只执行一条语句；第一个 `;` 之后的内容不会执行。",
        "- 跨库查询：传入的 `db` 是主库（未限定表名），其余已注册数据库按别名挂载，用 `alias.table` 引用。",
        "- 只接受纯 SQL：`.shell`、`.tables` 等 sqlite dot-command 会被拒绝。",
        `- 尽量用 WHERE/LIMIT 缩小结果；硬行数上限为 ${config.maxRows}（0 表示不限），对话框渲染前 ${config.renderRowCap} 行，导出 Markdown 笔记包含已取回的全部结果行。`,
        config.dictionaryPath
            ? `- 表结构与列含义：写查询前先读取数据字典 \`${config.dictionaryPath}\`（工作空间 /data 相对路径）。`
            : "- 写查询前先向用户确认表结构。",
        SQL_AI_MARK_END,
        "",
    ].join("\n");
}

/** 幂等合并 AI 说明块：无标记则追加；有起止标记替换块；只有开始标记则替换到末尾。 */
export function mergeSqlAiInstructionBlock(existing: string, block: string): string {
    const old = String(existing || "");
    const a = old.indexOf(SQL_AI_MARK_START);
    if (a < 0) {
        const prefix = old.replace(/\s*$/, "");
        return (prefix ? prefix + "\n\n" : "") + block;
    }
    const b = old.indexOf(SQL_AI_MARK_END, a);
    if (b > a) return old.slice(0, a) + block.trimEnd() + old.slice(b + SQL_AI_MARK_END.length);
    return old.slice(0, a) + block.trimEnd() + old.slice(a + SQL_AI_MARK_START.length);
}

export async function writeSqlAiInstructions(config: SqlConsoleConfig): Promise<string> {
    const kernelPath = sqlKernelPath(config.aiInstructionsPath);
    let existing = "";
    try {
        existing = await readTextFile(kernelPath);
    } catch {
        existing = "";
    }
    const block = buildSqlAiInstructionBlock(config);
    await writeSqlTextByRel(config.aiInstructionsPath, mergeSqlAiInstructionBlock(existing, block));
    return kernelPath;
}

function esc(s: string): string {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function sqlCellText(v: any): string {
    if (v === null || v === undefined) return "";
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Uint8Array) return `<blob ${v.length}B>`;
    return String(v);
}

export function sqlDisplayCellText(v: any): string {
    const s = sqlCellText(v);
    return s.length > 300 ? s.slice(0, 300) + "…" : s;
}

function mdCell(v: any): string {
    return sqlCellText(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function toMarkdownTable(columns: string[], rows: any[][]): string {
    if (!columns.length) return "";
    const head = `| ${columns.map(mdCell).join(" | ")} |`;
    const sep = `| ${columns.map(() => "---").join(" | ")} |`;
    const body = rows.map(r => `| ${columns.map((_, j) => mdCell(r[j])).join(" | ")} |`);
    return [head, sep, ...body].join("\n");
}

function csvCell(v: any): string {
    const s = sqlCellText(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns: string[], rows: any[][]): string {
    if (!columns.length) return "";
    return [columns.map(csvCell).join(","), ...rows.map(r => columns.map((_, j) => csvCell(r[j])).join(","))].join("\r\n");
}

export function buildSqlExportMarkdown(data: {
    dbLabel: string;
    sql: string;
    columns: string[];
    rows: any[][];
    ms: number;
    truncated: boolean;
}): string {
    const cols = data.columns || [];
    const lines: string[] = [];
    lines.push("Query (" + data.dbLabel + ", " + data.rows.length + " rows"
        + (data.truncated ? ", truncated at maxRows" : "") + ", " + data.ms + " ms):");
    lines.push("");
    lines.push("```sql");
    lines.push(data.sql);
    lines.push("```");
    lines.push("");
    lines.push("| " + cols.map(mdCell).join(" | ") + " |");
    lines.push("| " + cols.map(() => "---").join(" | ") + " |");
    for (const row of data.rows) {
        lines.push("| " + cols.map((_, j) => mdCell(row[j])).join(" | ") + " |");
    }
    lines.push("");
    return lines.join("\n");
}

export async function exportSqlResultToNote(config: SqlConsoleConfig, data: {
    dbLabel: string;
    sql: string;
    columns: string[];
    rows: any[][];
    ms: number;
    truncated: boolean;
}): Promise<string> {
    const folder = normalizeSqlRelPath(config.exportFolder, SQL_DEFAULT_EXPORT_FOLDER);
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const base = "sql-" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-"
        + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    let existing = new Set<string>();
    try {
        const list = await readDir(`/data/${folder}`);
        existing = new Set((Array.isArray(list) ? list : []).map((x: any) => String(x?.name || "")));
    } catch {
        existing = new Set();
    }
    let name = base + ".md";
    let suffix = 2;
    while (existing.has(name)) name = `${base}-${suffix++}.md`;
    return await writeSqlTextByRel(`${folder}/${name}`, buildSqlExportMarkdown(data));
}

/** 把 SQL 注释与字符串内容替换成空格，便于做关键字与分号扫描（不改变原 SQL）。 */
function scanSql(sql: string): string {
    return sql
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/--[^\n]*/g, " ")
        .replace(/'(?:''|[^'])*'/g, "''")
        .replace(/"(?:""|[^"])*"/g, '""');
}

export function validateReadOnlySql(rawSql: string): {sql: string; scan: string} | {error: string} {
    const sql = rawSql.trim();
    if (!sql) return {error: "请输入 SQL"};
    if (/^\s*\./.test(sql)) return {error: "只接受纯 SQL，不支持 .shell / .tables 等 dot-command"};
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

export function executeExternalSqlite(entries: SqlDbEntry[], sql: string, maxRows: number): SqlResultSet {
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
    const limit = maxRows > 0 ? maxRows : 0;
    let db: any = null;
    try {
        db = new sqlite.DatabaseSync(main.path, {readOnly: true});
        for (const entry of entries) {
            if (!SQL_IDENT_RE.test(entry.alias) || SQL_RESERVED_ALIASES.has(entry.alias.toLowerCase())) continue;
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
        const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
        const minSafeBig = -maxSafeBig;
        const norm = (v: any) => {
            if (typeof v !== "bigint") return v;
            return (v >= minSafeBig && v <= maxSafeBig) ? Number(v) : v.toString();
        };
        let stmt = db.prepare(sql);
        const useArrays = typeof stmt.setReturnArrays === "function";
        if (useArrays) stmt.setReturnArrays(true);
        let columns: string[] = [];
        try {
            if (typeof stmt.columns === "function") columns = stmt.columns().map((c: any) => String(c.name ?? ""));
        } catch { /* ignore */ }
        const drain = (s: any) => {
            const out: any[][] = [];
            let trunc = false;
            for (const raw of s.iterate()) {
                if (limit && out.length >= limit) {
                    trunc = true;
                    break;
                }
                if (Array.isArray(raw)) {
                    out.push(raw.map(norm));
                } else {
                    const vals = raw && typeof raw === "object" ? raw : {};
                    if (!columns.length) columns = Object.keys(vals);
                    const row = columns.map((c, idx) => norm(vals[c] ?? raw?.[idx] ?? null));
                    out.push(row);
                }
            }
            return {out, trunc};
        };
        let drained: {out: any[][]; trunc: boolean};
        try {
            drained = drain(stmt);
        } catch (e) {
            if (!/too large/i.test(String((e as Error)?.message || e))) throw e;
            stmt = db.prepare(sql);
            if (typeof stmt.setReturnArrays === "function") stmt.setReturnArrays(true);
            if (typeof stmt.setReadBigInts === "function") stmt.setReadBigInts(true);
            drained = drain(stmt);
        }
        if (!columns.length && drained.out.length) {
            columns = drained.out[0].map((_: any, idx: number) => `col_${idx + 1}`);
        }
        if (!useArrays) warnings.push("当前 node:sqlite 不支持 setReturnArrays，重名列可能被合并；建议用 AS 起别名区分");
        const ms = Date.now() - t0;
        const seenKeys = new Set<string>();
        let dup = false;
        for (const c of columns) {
            if (seenKeys.has(c)) dup = true;
            seenKeys.add(c);
        }
        if (dup) warnings.push("结果包含重名列，已按位置显示；建议用 AS 起别名区分");
        return {columns, rows: drained.out, ms, truncated: drained.trunc, warnings};
    } finally {
        try { db?.close?.(); } catch { /* ignore */ }
    }
}

export async function runKernelSql(sql: string, maxRows: number, host?: any): Promise<SqlResultSet> {
    const checked = validateReadOnlySql(sql);
    if ("error" in checked) throw new Error(checked.error);
    const t0 = performance.now();
    const raw = ((host && typeof host.sqlQueryRaw === "function" ? await host.sqlQueryRaw(checked.sql) : await querySQL(checked.sql)) || []) as any[];
    const ms = Math.round(performance.now() - t0);
    const columns = raw.length ? Object.keys(raw[0] || {}) : [];
    const limit = maxRows > 0 ? maxRows : 0;
    const limited = limit ? raw.slice(0, limit) : raw;
    const rows = limited.map(r => columns.map(c => r?.[c] ?? null));
    return {columns, rows, ms, truncated: raw.length > limited.length, warnings: []};
}

export async function runExternalSqlOnConfig(config: SqlConsoleConfig, sql: string, opts?: {db?: string}): Promise<SqlResultSet> {
    const err = (message: string): SqlResultSet => ({columns: [], rows: [], ms: 0, truncated: false, warnings: [], error: message});
    const dbs = config.databases || [];
    if (!dbs.length) return err("请先添加至少一个外部 SQLite 数据库");
    const main = opts?.db ? dbs.find(d => d.alias === opts.db) : dbs[0];
    if (!main) return err(`未知数据库别名：${opts?.db || ""}`);
    if (!main.path) return err("数据库未配置路径");
    if (/^\s*\./.test(sql)) return err("只接受纯 SQL，不支持 .shell / .tables 等 dot-command");
    const checked = validateReadOnlySql(sql);
    if ("error" in checked) return err(checked.error);
    // 主库必须排在第一位；其余注册库按原顺序作为跨库别名挂载。
    const ordered = [main, ...dbs.filter(d => d !== main)];
    try {
        return executeExternalSqlite(ordered, checked.sql, config.maxRows);
    } catch (e) {
        return err(String((e as Error)?.message || e));
    }
}

export function buildDataDictionary(entries: SqlDbEntry[]): string {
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

export function formatSqlHistoryTime(ts: number): string {
    try {
        const d = new Date(ts);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
        return "";
    }
}

export {esc as escapeSqlHtml};