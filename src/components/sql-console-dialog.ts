// SQL 查询面板：从 Obsidian super-useful-sql 迁移的「直接查库」能力。
// - 思源模式：输入任意思源内核 SQL(/api/query/sql)，直接展示结果表格；
// - 外部 SQLite 模式：注册库外 .db 文件（别名），用 node:sqlite 只读连接 + query_only +
//   authorizer 执行单条 SELECT/WITH/PRAGMA/EXPLAIN，支持跨库 JOIN、查询历史、数据字典 Markdown 解析、
//   结果导出为 Markdown 笔记、AI 使用说明读写与可配置行数上限；
// - 结果可复制为 Markdown / CSV 表格，只读，不改任何数据。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    SQL_DEFAULT_AI_PATH,
    SQL_DEFAULT_DICT_PATH,
    SQL_DEFAULT_EXPORT_FOLDER,
    SQL_IDENT_RE,
    SQL_MAX_HISTORY_LIMIT,
    SQL_MAX_RENDER_ROW_CAP,
    SQL_MAX_ROWS,
    SQL_RESERVED_ALIASES,
    buildDataDictionary,
    buildSqlAiInstructionBlock,
    buildSqlColumnHelp,
    escapeSqlHtml as esc,
    executeExternalSqlite,
    exportSqlResultToNote,
    formatSqlHistoryTime,
    loadNodeFs,
    loadSqlConsoleConfig,
    loadSqlDictionaryFile,
    normalizeSqlConsoleConfig,
    normalizeSqlRelPath,
    runKernelSql,
    saveSqlConsoleConfig,
    sqlCellText,
    sqlDisplayCellText,
    toCsv,
    toMarkdownTable,
    validateReadOnlySql,
    writeSqlAiInstructions,
    writeSqlDictionaryTemplate,
} from "../utils/sql-console";
import type {
    SqlConsoleConfig,
    SqlDictionaryDb,
    SqlDictionaryLoadResult,
    SqlHistoryEntry,
    SqlResultSet,
} from "../utils/sql-console";

interface Preset {
    name: string;
    sql: string;
}

// 兼容旧引用：0.6.339 由本文件导出 toCsv(rows)；现在改为按列 + 二维行。
export {toCsv};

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
        sql: "SELECT b.id, b.content, b.hpath FROM blocks b WHERE b.type = 'd' AND NOT EXISTS (SELECT 1 FROM refs r WHERE r.def_block_root_id = b.id) ORDER BY b.updated DESC LIMIT 30",
    },
    {
        name: "块类型分布",
        sql: "SELECT type, COUNT(*) AS n FROM blocks GROUP BY type ORDER BY n DESC",
    },
];

function clampInt(raw: any, min: number, max: number, fallback: number): number {
    const n = Number(String(raw ?? "").trim());
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

export function openSqlConsoleDialog(plugin: Plugin, opts?: {sql?: string; autoRun?: boolean; mode?: "kernel" | "sqlite"}): void {
    const dialog = new Dialog({
        title: "SQL 查询",
        content: `<div class="b3-dialog__content syfe-sql">
            <div class="syfe-sql__tabs" role="tablist">
                <button type="button" class="b3-button b3-button--text syfe-sql__tab is-active" data-sql-mode="kernel">思源内核</button>
                <button type="button" class="b3-button b3-button--text syfe-sql__tab" data-sql-mode="sqlite">外部 SQLite</button>
                <span class="syfe-sql__tabs-spacer"></span>
                <button type="button" class="b3-button b3-button--text syfe-sql__tab" id="syfe-sql-settings-toggle">设置</button>
            </div>
            <details class="syfe-sql__settings" id="syfe-sql-settings">
                <summary>查询设置（数据字典 / Markdown 导出目录 / AI 使用说明 / 行数上限）</summary>
                <div class="syfe-sql__settings-grid">
                    <label class="syfe-sql__field"><span>数据字典路径（/data 相对）</span><input class="b3-text-field" id="syfe-sql-dict-path" spellcheck="false"></label>
                    <label class="syfe-sql__field"><span>导出目录（/data 相对）</span><input class="b3-text-field" id="syfe-sql-export-folder" spellcheck="false"></label>
                    <label class="syfe-sql__field"><span>AI 使用说明路径（/data 相对）</span><input class="b3-text-field" id="syfe-sql-ai-path" spellcheck="false"></label>
                    <div class="syfe-sql__field-row">
                        <label class="syfe-sql__field"><span>界面渲染行数</span><input class="b3-text-field" id="syfe-sql-render-cap" type="number" min="1" max="${SQL_MAX_RENDER_ROW_CAP}"></label>
                        <label class="syfe-sql__field"><span>硬行数上限（0=不限）</span><input class="b3-text-field" id="syfe-sql-max-rows" type="number" min="0" max="${SQL_MAX_ROWS}"></label>
                        <label class="syfe-sql__field"><span>历史上限（0=关闭）</span><input class="b3-text-field" id="syfe-sql-history-limit" type="number" min="0" max="${SQL_MAX_HISTORY_LIMIT}"></label>
                    </div>
                </div>
                <div class="syfe-sql__settings-actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-sql-settings-save">保存设置</button>
                    <button type="button" class="b3-button b3-button--outline" id="syfe-sql-ai-copy">复制 AI 使用说明</button>
                    <button type="button" class="b3-button b3-button--outline" id="syfe-sql-ai-write">写入 AI 使用说明</button>
                    <span class="syfe-sql__status" id="syfe-sql-settings-status"></span>
                </div>
            </details>
            <div data-sql-pane="kernel">
                <div class="syfe-sql__hint">直接查询思源内核数据库（只读）。表：blocks / refs / attributes / assets / spans。界面最多渲染 <span id="syfe-sql-kernel-cap">500</span> 行，硬上限 <span id="syfe-sql-kernel-max">200000</span> 行（可在「设置」调整）。</div>
                <div class="syfe-sql__presets" id="syfe-sql-presets"></div>
                <textarea class="b3-text-field syfe-sql__input" id="syfe-sql-input" spellcheck="false" placeholder="SELECT id, content FROM blocks WHERE type = 'd' LIMIT 20"></textarea>
                <div class="syfe-sql__actions">
                    <button class="b3-button b3-button--text" id="syfe-sql-run">执行</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-copy">复制为 Markdown 表格</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-csv-copy">复制 CSV</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-csv-export">导出 CSV</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-export-note">导出 Markdown 笔记</button>
                    <span class="syfe-sql__status" id="syfe-sql-status"></span>
                </div>
            </div>
            <div data-sql-pane="sqlite" hidden>
                <div class="syfe-sql__dbpanel">
                    <div class="syfe-sql__dbhead">外部 SQLite 数据库（只读；SQL 里按 <code>别名.表名</code> 访问，例如 <code>sales.orders</code>）
                        <label class="syfe-sql__maindb">主库 <select class="b3-select" id="syfe-sql-main-db"></select></label>
                    </div>
                    <div class="syfe-sql__dbs" id="syfe-sql-dbs"></div>
                    <div class="syfe-sql__dbadd">
                        <input class="b3-text-field" id="syfe-sql-alias" placeholder="别名（如 sales）" spellcheck="false">
                        <input class="b3-text-field fn__flex-1" id="syfe-sql-path" placeholder="SQLite 文件绝对路径（如 D:\\data\\sales.db）" spellcheck="false">
                        <button class="b3-button b3-button--outline" id="syfe-sql-add-db">添加数据库</button>
                        <button class="b3-button b3-button--outline" id="syfe-sql-dict">生成结构字典</button>
                    </div>
                </div>
                <div class="syfe-sql__dict">
                    <div class="syfe-sql__dict-head">
                        <span>数据字典：<code id="syfe-sql-dict-path-label"></code></span>
                        <button type="button" class="b3-button b3-button--text" id="syfe-sql-dict-refresh">刷新</button>
                        <button type="button" class="b3-button b3-button--text" id="syfe-sql-dict-template">创建模板</button>
                    </div>
                    <div class="syfe-sql__dict-body" id="syfe-sql-dict-body"></div>
                </div>
                <div class="syfe-sql__hint">仅允许 SELECT / WITH / PRAGMA / EXPLAIN；node:sqlite 只读连接 + query_only + authorizer；一次只编译执行一条语句。界面最多渲染 <span id="syfe-sql-ext-cap">500</span> 行，结果可导出 Markdown 笔记。</div>
                <textarea class="b3-text-field syfe-sql__input" id="syfe-sql-ext-input" spellcheck="false" placeholder="SELECT * FROM sales.orders JOIN users.profiles ON ... LIMIT 50"></textarea>
                <div class="syfe-sql__actions">
                    <button class="b3-button b3-button--text" id="syfe-sql-ext-run">执行</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-md-copy">复制为 Markdown 表格</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-csv-copy">复制 CSV</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-csv-export">导出 CSV</button>
                    <button class="b3-button b3-button--outline" id="syfe-sql-ext-export-note">导出 Markdown 笔记</button>
                    <span class="syfe-sql__status" id="syfe-sql-ext-status"></span>
                </div>
                <div class="syfe-sql__history-head"><span id="syfe-sql-history-title">查询历史（最近 50 条）</span><button class="b3-button b3-button--text" id="syfe-sql-history-clear">清空历史</button></div>
                <div class="syfe-sql__history" id="syfe-sql-history"></div>
            </div>
            <div class="syfe-sql__result" id="syfe-sql-result"><div class="syfe-sql__empty">运行查询后在此显示结果</div></div>
        </div>`,
        width: "1040px",
        height: "780px",
    });

    const q = <T extends HTMLElement>(sel: string) => dialog.element.querySelector(sel) as T;
    const presetsEl = q<HTMLElement>("#syfe-sql-presets");
    const inputEl = q<HTMLTextAreaElement>("#syfe-sql-input");
    const extInputEl = q<HTMLTextAreaElement>("#syfe-sql-ext-input");
    const statusEl = q<HTMLElement>("#syfe-sql-status");
    const extStatusEl = q<HTMLElement>("#syfe-sql-ext-status");
    const resultEl = q<HTMLElement>("#syfe-sql-result");
    const dbsEl = q<HTMLElement>("#syfe-sql-dbs");
    const historyEl = q<HTMLElement>("#syfe-sql-history");
    const historyTitleEl = q<HTMLElement>("#syfe-sql-history-title");
    const aliasInput = q<HTMLInputElement>("#syfe-sql-alias");
    const pathInput = q<HTMLInputElement>("#syfe-sql-path");
    const mainDbSelect = q<HTMLSelectElement>("#syfe-sql-main-db");
    const paneKernel = q<HTMLElement>('[data-sql-pane="kernel"]');
    const paneSqlite = q<HTMLElement>('[data-sql-pane="sqlite"]');
    const tabs = Array.from(dialog.element.querySelectorAll<HTMLButtonElement>("[data-sql-mode]"));
    const settingsEl = q<HTMLDetailsElement>("#syfe-sql-settings");
    const dictPathInput = q<HTMLInputElement>("#syfe-sql-dict-path");
    const exportFolderInput = q<HTMLInputElement>("#syfe-sql-export-folder");
    const aiPathInput = q<HTMLInputElement>("#syfe-sql-ai-path");
    const renderCapInput = q<HTMLInputElement>("#syfe-sql-render-cap");
    const maxRowsInput = q<HTMLInputElement>("#syfe-sql-max-rows");
    const historyLimitInput = q<HTMLInputElement>("#syfe-sql-history-limit");
    const settingsStatusEl = q<HTMLElement>("#syfe-sql-settings-status");
    const dictPathLabel = q<HTMLElement>("#syfe-sql-dict-path-label");
    const dictBodyEl = q<HTMLElement>("#syfe-sql-dict-body");
    const kernelCapEl = q<HTMLElement>("#syfe-sql-kernel-cap");
    const kernelMaxEl = q<HTMLElement>("#syfe-sql-kernel-max");
    const extCapEl = q<HTMLElement>("#syfe-sql-ext-cap");

    let config: SqlConsoleConfig = normalizeSqlConsoleConfig(null);
    let dictEntries: SqlDictionaryDb[] = [];
    let dictHelp: Record<string, string> = {};
    let lastResult: SqlResultSet | null = null;
    let lastStatusEl: HTMLElement | null = null;
    let lastSql = "";
    let lastDbLabel = "";
    let selectedMainAlias = "";
    let dictRaw = "";
    let dictMissing = false;

    const persist = () => saveSqlConsoleConfig(plugin, config);

    const applySettingsToInputs = () => {
        dictPathInput.value = config.dictionaryPath;
        exportFolderInput.value = config.exportFolder;
        aiPathInput.value = config.aiInstructionsPath;
        renderCapInput.value = String(config.renderRowCap);
        maxRowsInput.value = String(config.maxRows);
        historyLimitInput.value = String(config.historyLimit);
    };

    const updateCapHints = () => {
        kernelCapEl.textContent = String(config.renderRowCap);
        kernelMaxEl.textContent = String(config.maxRows);
        extCapEl.textContent = String(config.renderRowCap);
        dictPathLabel.textContent = `/data/${config.dictionaryPath}`;
        historyTitleEl.textContent = config.historyLimit > 0
            ? `查询历史（最近 ${config.historyLimit} 条）`
            : "查询历史（已关闭）";
    };

    const renderHistory = () => {
        historyEl.innerHTML = "";
        if (!config.history.length) {
            historyEl.innerHTML = `<div class="syfe-sql__history-empty">${config.historyLimit === 0 ? "— 查询历史已关闭 —" : "— 暂无历史 —"}</div>`;
            return;
        }
        for (const h of config.history) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "syfe-sql__history-item";
            btn.dataset.mode = h.mode;
            btn.title = h.sql;
            const firstLine = h.sql.replace(/\s+/g, " ").slice(0, 110);
            const meta = `${h.mode === "sqlite" ? "SQLite" : "思源"}${h.db ? ` · ${h.db}` : ""} · ${formatSqlHistoryTime(h.ts)}${h.ms != null ? ` · ${h.ms}ms` : ""}${h.rows != null ? ` · ${h.rows}行` : ""}${h.error ? " · 失败" : ""}`;
            btn.innerHTML = `<span class="syfe-sql__history-sql">${esc(firstLine)}</span><span class="syfe-sql__history-meta">${esc(meta)}</span>`;
            btn.addEventListener("click", () => {
                setMode(h.mode);
                (h.mode === "sqlite" ? extInputEl : inputEl).value = h.sql;
                if (h.mode === "sqlite") {
                    if (h.db && config.databases.some(d => d.alias === h.db)) {
                        selectedMainAlias = h.db;
                        mainDbSelect.value = h.db;
                    }
                    void runExternal();
                } else {
                    void runKernel();
                }
            });
            historyEl.appendChild(btn);
        }
    };

    const pushHistory = (entry: SqlHistoryEntry) => {
        const limit = Math.max(0, Math.min(SQL_MAX_HISTORY_LIMIT, config.historyLimit));
        if (limit > 0) {
            config.history = [entry, ...config.history.filter(h => !(h.mode === entry.mode && h.sql === entry.sql))].slice(0, limit);
        } else {
            config.history = [];
        }
        void persist();
        renderHistory();
    };

    const renderDbs = () => {
        dbsEl.innerHTML = "";
        mainDbSelect.innerHTML = "";
        if (!config.databases.length) {
            dbsEl.innerHTML = `<div class="syfe-sql__dbs-empty">还没有数据库。填入别名与 .db 文件绝对路径后点击「添加数据库」。</div>`;
            selectedMainAlias = "";
            const none = document.createElement("option");
            none.value = "";
            none.textContent = "（无）";
            mainDbSelect.appendChild(none);
            return;
        }
        const keep = config.databases.some(d => d.alias === selectedMainAlias) ? selectedMainAlias : config.databases[0].alias;
        for (const d of config.databases) {
            const opt = document.createElement("option");
            opt.value = d.alias;
            opt.textContent = d.alias;
            mainDbSelect.appendChild(opt);
        }
        selectedMainAlias = keep;
        mainDbSelect.value = keep;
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
                if (selectedMainAlias === entry.alias) selectedMainAlias = "";
                void persist();
                renderDbs();
            });
            row.append(alias, path, del);
            dbsEl.appendChild(row);
        }
    };

    const renderDictionaryPanel = () => {
        dictBodyEl.innerHTML = "";
        dictBodyEl.dataset.dictPath = config.dictionaryPath;
        if (!dictEntries.length) {
            const note = document.createElement("div");
            note.className = "syfe-sql__dict-note";
            if (dictMissing) {
                note.textContent = `未找到数据字典文件：/data/${config.dictionaryPath}。点击「创建模板」会生成示例模板；也可以手动创建该 Markdown 文件后点击「刷新」。`;
            } else if (dictRaw) {
                note.textContent = "字典文件已读取，但未识别到「## Database 别名」条目。可点击「创建模板」查看格式示例。";
            } else {
                note.textContent = "数据字典为空或不存在。点击「刷新」重新读取，或点击「创建模板」生成示例。";
            }
            dictBodyEl.appendChild(note);
            return;
        }
        for (const db of dictEntries) {
            const dbEl = document.createElement("div");
            dbEl.className = "syfe-sql__dict-db";
            dbEl.dataset.dictDb = db.name;
            const head = document.createElement("div");
            head.className = "syfe-sql__dict-dbhead";
            const name = document.createElement("strong");
            name.textContent = db.name;
            const meta = document.createElement("span");
            meta.className = "syfe-sql__dict-meta";
            meta.textContent = ` · ${db.engine || "sqlite"}${db.path ? ` · ${db.path}` : ""}${db.desc ? ` · ${db.desc}` : ""}`;
            head.append(name, meta);
            dbEl.appendChild(head);
            for (const tb of db.tables) {
                const tbEl = document.createElement("div");
                tbEl.className = "syfe-sql__dict-table";
                tbEl.dataset.dictTable = tb.name;
                const tbHead = document.createElement("div");
                tbHead.className = "syfe-sql__dict-tablehead";
                tbHead.textContent = `▸ ${tb.name}${tb.desc ? ` — ${tb.desc}` : ""}`;
                tbEl.appendChild(tbHead);
                for (const col of tb.columns) {
                    const colEl = document.createElement("div");
                    colEl.className = "syfe-sql__dict-col";
                    colEl.dataset.dictCol = col.name;
                    colEl.textContent = `${col.name}${col.type ? ` (${col.type})` : ""}${col.desc ? ` — ${col.desc}` : ""}`;
                    tbEl.appendChild(colEl);
                }
                dbEl.appendChild(tbEl);
            }
            dictBodyEl.appendChild(dbEl);
        }
    };

    const refreshDictionary = async () => {
        const res: SqlDictionaryLoadResult = await loadSqlDictionaryFile(config);
        dictEntries = res.entries;
        dictHelp = buildSqlColumnHelp(dictEntries);
        dictRaw = res.raw;
        dictMissing = res.missing;
        dictBodyEl.dataset.missing = res.missing ? "1" : "0";
        renderDictionaryPanel();
        if (lastResult && !lastResult.error && lastStatusEl) renderResult(lastResult, lastStatusEl);
    };

    const renderResult = (res: SqlResultSet, statusNode: HTMLElement) => {
        resultEl.innerHTML = "";
        if (res.error) {
            resultEl.innerHTML = `<div class="syfe-sql__empty">${esc(res.error)}</div>`;
            statusNode.textContent = "执行失败";
            return;
        }
        const cols = res.columns || [];
        const rows = res.rows || [];
        statusNode.textContent = `${cols.length} 列 · ${rows.length} 行 · ${res.ms} ms`;
        const notes: string[] = [];
        if (res.truncated) notes.push(`已截断：达到硬上限 ${config.maxRows} 行`);
        if (new Set(cols).size < cols.length) notes.push("结果包含重名列，已按位置显示；建议用 AS 起别名区分");
        for (const w of res.warnings || []) {
            if (!notes.includes(w)) notes.push(w);
        }
        if (!rows.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-sql__empty";
            empty.textContent = "没有结果";
            resultEl.appendChild(empty);
            appendNotes(notes);
            return;
        }
        const table = document.createElement("table");
        table.className = "syfe-sql__table";
        table.dataset.rowCount = String(rows.length);
        table.dataset.columnCount = String(cols.length);
        const thead = document.createElement("thead");
        const hr = document.createElement("tr");
        for (let j = 0; j < cols.length; j++) {
            const th = document.createElement("th");
            th.textContent = cols[j];
            th.dataset.col = cols[j];
            const help = dictHelp[cols[j]];
            if (help) th.title = help;
            hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const cap = Math.max(1, config.renderRowCap);
        const shown = Math.min(rows.length, cap);
        const tbody = document.createElement("tbody");
        for (let i = 0; i < shown; i++) {
            const tr = document.createElement("tr");
            for (let j = 0; j < cols.length; j++) {
                const td = document.createElement("td");
                td.textContent = sqlDisplayCellText(rows[i][j]);
                td.title = sqlCellText(rows[i][j]);
                tr.appendChild(td);
            }
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        resultEl.appendChild(table);
        appendNotes(notes);
        if (rows.length > cap) {
            const capNote = document.createElement("div");
            capNote.className = "syfe-sql__result-note";
            capNote.dataset.role = "render-cap";
            capNote.textContent = `仅渲染前 ${cap} 行，共 ${rows.length} 行（导出 Markdown 仍包含全部 ${rows.length} 行）`;
            resultEl.appendChild(capNote);
        }
    };

    const appendNotes = (notes: string[]) => {
        if (!notes.length) return;
        const note = document.createElement("div");
        note.className = "syfe-sql__result-note";
        note.dataset.role = "notes";
        note.textContent = notes.join(" · ");
        resultEl.appendChild(note);
    };

    const showError = (msg: string, statusNode: HTMLElement) => {
        lastResult = null;
        lastStatusEl = statusNode;
        lastSql = "";
        resultEl.innerHTML = `<div class="syfe-sql__empty">${esc(msg)}</div>`;
        statusNode.textContent = "执行失败";
    };

    const setMode = (mode: "kernel" | "sqlite", keepResult = false) => {
        tabs.forEach(t => t.classList.toggle("is-active", t.dataset.sqlMode === mode));
        paneKernel.hidden = mode !== "kernel";
        paneSqlite.hidden = mode !== "sqlite";
        dialog.element.dataset.sqlMode = mode;
        if (!keepResult) {
            resultEl.innerHTML = `<div class="syfe-sql__empty">运行查询后在此显示结果</div>`;
            lastResult = null;
            lastStatusEl = null;
        }
    };

    for (const preset of PRESETS) {
        const btn = document.createElement("button");
        btn.type = "button";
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
        const checked = validateReadOnlySql(inputEl.value);
        if ("error" in checked) {
            showMessage(checked.error, 4000, "error");
            statusEl.textContent = checked.error;
            return;
        }
        statusEl.textContent = "执行中…";
        try {
            const res = await runKernelSql(checked.sql, config.maxRows);
            lastResult = res;
            lastStatusEl = statusEl;
            lastSql = checked.sql;
            lastDbLabel = "kernel";
            renderResult(res, statusEl);
            pushHistory({mode: "kernel", sql: checked.sql, ts: Date.now(), ms: res.ms, rows: res.rows.length});
        } catch (e) {
            showError((e as Error)?.message || String(e), statusEl);
            pushHistory({mode: "kernel", sql: checked.sql, ts: Date.now(), error: true});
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
        await new Promise(r => setTimeout(r, 0));
        try {
            const main = config.databases.find(d => d.alias === selectedMainAlias) || config.databases[0];
            const ordered = main ? [main, ...config.databases.filter(d => d !== main)] : [];
            const res = executeExternalSqlite(ordered, checked.sql, config.maxRows);
            lastResult = res;
            lastStatusEl = extStatusEl;
            lastSql = checked.sql;
            lastDbLabel = main?.alias || "sqlite";
            renderResult(res, extStatusEl);
            pushHistory({mode: "sqlite", sql: checked.sql, ts: Date.now(), db: lastDbLabel, ms: res.ms, rows: res.rows.length});
            if (res.warnings.length) showMessage(res.warnings.join("；"), 4000, "info");
        } catch (e) {
            showError((e as Error)?.message || String(e), extStatusEl);
            pushHistory({mode: "sqlite", sql: checked.sql, ts: Date.now(), error: true});
        }
    };

    const ensureResult = () => {
        if (!lastResult || lastResult.error || !lastResult.rows.length) {
            showMessage("还没有可用的结果", 3000, "error");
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

    const copyMarkdown = () => {
        if (!ensureResult()) return;
        void copyText(toMarkdownTable(lastResult!.columns, lastResult!.rows), "已复制 Markdown 表格");
    };

    const copyCsv = () => {
        if (!ensureResult()) return;
        void copyText(toCsv(lastResult!.columns, lastResult!.rows), "已复制 CSV");
    };

    const exportCsv = () => {
        if (!ensureResult()) return;
        try {
            const blob = new Blob(["\ufeff" + toCsv(lastResult!.columns, lastResult!.rows)], {type: "text/csv;charset=utf-8"});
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

    const exportMarkdownNote = async () => {
        if (!ensureResult()) return;
        try {
            const path = await exportSqlResultToNote(config, {
                dbLabel: lastDbLabel,
                sql: lastSql,
                columns: lastResult!.columns,
                rows: lastResult!.rows,
                ms: lastResult!.ms,
                truncated: lastResult!.truncated,
            });
            showMessage(`已导出 Markdown 笔记：${path}`, 3000);
        } catch (e) {
            showMessage(`导出 Markdown 笔记失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const saveSettingsFromInputs = async () => {
        const rawMaxRows = Number(String(maxRowsInput.value).trim());
        if (!Number.isFinite(rawMaxRows) || rawMaxRows < 0) {
            showMessage("硬行数上限必须是不小于 0 的数字（0 表示不限）", 4000, "error");
            return;
        }
        const maxRows = Math.min(SQL_MAX_ROWS, Math.round(rawMaxRows));
        const historyLimit = clampInt(historyLimitInput.value, 0, SQL_MAX_HISTORY_LIMIT, config.historyLimit);
        const renderRowCap = clampInt(renderCapInput.value, 1, SQL_MAX_RENDER_ROW_CAP, config.renderRowCap);
        config = {
            ...config,
            dictionaryPath: normalizeSqlRelPath(dictPathInput.value, SQL_DEFAULT_DICT_PATH),
            exportFolder: normalizeSqlRelPath(exportFolderInput.value, SQL_DEFAULT_EXPORT_FOLDER),
            aiInstructionsPath: normalizeSqlRelPath(aiPathInput.value, SQL_DEFAULT_AI_PATH),
            historyLimit,
            renderRowCap,
            maxRows,
            history: historyLimit > 0 ? config.history.slice(0, historyLimit) : [],
        };
        await persist();
        applySettingsToInputs();
        updateCapHints();
        renderHistory();
        await refreshDictionary();
        settingsStatusEl.textContent = "已保存";
        if (lastResult && !lastResult.error) renderResult(lastResult, lastStatusEl || statusEl);
        showMessage("SQL 查询设置已保存", 2000);
    };

    tabs.forEach(tab => tab.addEventListener("click", () => setMode(tab.dataset.sqlMode === "sqlite" ? "sqlite" : "kernel")));
    mainDbSelect.addEventListener("change", () => {
        selectedMainAlias = mainDbSelect.value;
    });
    q<HTMLButtonElement>("#syfe-sql-settings-toggle").addEventListener("click", () => {
        settingsEl.open = !settingsEl.open;
    });
    q<HTMLButtonElement>("#syfe-sql-settings-save").addEventListener("click", () => void saveSettingsFromInputs());
    q<HTMLButtonElement>("#syfe-sql-ai-copy").addEventListener("click", () => {
        const text = buildSqlAiInstructionBlock(config);
        void copyText(text, "已复制 AI 使用说明");
        settingsStatusEl.textContent = "已复制 AI 使用说明";
    });
    q<HTMLButtonElement>("#syfe-sql-ai-write").addEventListener("click", () => {
        void (async () => {
            try {
                const path = await writeSqlAiInstructions(config);
                settingsStatusEl.textContent = `已写入 ${path}`;
                showMessage(`已写入 AI 使用说明：${path}`, 3000);
            } catch (e) {
                settingsStatusEl.textContent = "写入失败";
                showMessage(`写入 AI 使用说明失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        })();
    });
    q<HTMLButtonElement>("#syfe-sql-run").addEventListener("click", () => void runKernel());
    q<HTMLButtonElement>("#syfe-sql-ext-run").addEventListener("click", () => void runExternal());
    q<HTMLButtonElement>("#syfe-sql-copy").addEventListener("click", copyMarkdown);
    q<HTMLButtonElement>("#syfe-sql-csv-copy").addEventListener("click", copyCsv);
    q<HTMLButtonElement>("#syfe-sql-csv-export").addEventListener("click", exportCsv);
    q<HTMLButtonElement>("#syfe-sql-export-note").addEventListener("click", () => void exportMarkdownNote());
    q<HTMLButtonElement>("#syfe-sql-ext-md-copy").addEventListener("click", copyMarkdown);
    q<HTMLButtonElement>("#syfe-sql-ext-csv-copy").addEventListener("click", copyCsv);
    q<HTMLButtonElement>("#syfe-sql-ext-csv-export").addEventListener("click", exportCsv);
    q<HTMLButtonElement>("#syfe-sql-ext-export-note").addEventListener("click", () => void exportMarkdownNote());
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
    q<HTMLButtonElement>("#syfe-sql-add-db").addEventListener("click", () => {
        const alias = aliasInput.value.trim();
        const path = pathInput.value.trim();
        if (!SQL_IDENT_RE.test(alias)) {
            showMessage("别名只能包含字母、数字、下划线，且不能以数字开头", 4000, "error");
            return;
        }
        if (SQL_RESERVED_ALIASES.has(alias.toLowerCase()) || alias.toLowerCase().startsWith("sqlite_")) {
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
        config.databases.push({alias, path, engine: "sqlite"});
        if (!selectedMainAlias) selectedMainAlias = alias;
        void persist();
        aliasInput.value = "";
        pathInput.value = "";
        renderDbs();
    });
    q<HTMLButtonElement>("#syfe-sql-dict").addEventListener("click", () => {
        try {
            const md = buildDataDictionary(config.databases);
            const dictDialog = new Dialog({
                title: "结构字典",
                content: `<div class="b3-dialog__content syfe-sql">
                    <div class="syfe-sql__hint">根据已注册数据库生成的 Markdown 结构字典（表、视图、列类型、主键与非空信息），可保存为数据字典文件或复制到笔记里。</div>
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
                void copyText(ta.value, "已复制结构字典");
            });
        } catch (e) {
            showMessage(`生成结构字典失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    q<HTMLButtonElement>("#syfe-sql-dict-refresh").addEventListener("click", () => {
        void (async () => {
            await refreshDictionary();
            showMessage("数据字典已刷新", 2000);
        })();
    });
    q<HTMLButtonElement>("#syfe-sql-dict-template").addEventListener("click", () => {
        void (async () => {
            try {
                const res = await writeSqlDictionaryTemplate(config);
                await refreshDictionary();
                showMessage(res.created ? `已创建数据字典模板：${res.path}` : `数据字典文件已存在：${res.path}`, 3000);
            } catch (e) {
                showMessage(`创建数据字典模板失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        })();
    });
    q<HTMLButtonElement>("#syfe-sql-history-clear").addEventListener("click", () => {
        config.history = [];
        void persist();
        renderHistory();
    });

    // 供 CDP / 自动化测试读取内部状态（不参与业务逻辑）。
    (dialog.element as any).__syfeSqlTest = {
        getConfig: () => config,
        getLastResult: () => lastResult,
        getDictionary: () => dictEntries,
        getColumnHelp: () => dictHelp,
        refreshDictionary,
        exportMarkdownNote,
        runKernel,
        runExternal,
        dictionaryRaw: "",
        dictionaryMissing: false,
        dictionaryError: "",
    };

    inputEl.value = PRESETS[0].sql;
    applySettingsToInputs();
    updateCapHints();
    renderResultEmpty();
    void (async () => {
        config = await loadSqlConsoleConfig(plugin);
        applySettingsToInputs();
        updateCapHints();
        renderDbs();
        renderHistory();
        await refreshDictionary();
        if (opts?.sql) {
            const mode = opts.mode || (config.databases.length ? "sqlite" : "kernel");
            setMode(mode);
            if (mode === "sqlite") extInputEl.value = opts.sql;
            else inputEl.value = opts.sql;
            if (opts.autoRun) {
                if (mode === "sqlite") await runExternal();
                else await runKernel();
            }
            return;
        }
        if (opts?.mode) setMode(opts.mode);
        await runKernel();
    })();

    function renderResultEmpty() {
        resultEl.innerHTML = `<div class="syfe-sql__empty">运行查询后在此显示结果</div>`;
    }
}