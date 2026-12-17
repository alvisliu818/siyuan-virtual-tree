// Datacore 兼容查询与脚本运行时（思源原生实现，不依赖 Obsidian 插件）。
// - 查询语法：@page / @task / #tag / "路径或文本" / $field 比较，支持 and / or / not / 括号；
// - 脚本模式：用 dc.useQuery / dc.List / dc.Table / dc.Link / dc.Markdown 渲染 HTML。
import type {PropertyNote, PropertyTask} from "./property-parse";

export type DatacoreLanguage = "query" | "js" | "jsx" | "ts" | "tsx";

export interface DcLink {
    path: string;
    title?: string;
    line?: number;
}

export interface DcRow {
    $type: "page" | "task";
    $path: string;
    $id: string;
    $title: string;
    $text: string;
    $link: DcLink;
    $tags: string[];
    $completed?: boolean;
    $line?: number;
    $updated?: string;
    $excerpt?: string;
    [key: string]: any;
}

export interface DatacoreQueryResult {
    rows: DcRow[];
    error?: string;
}

type Token = {type: "lparen" | "rparen" | "and" | "or" | "not" | "op" | "term"; value: string};

const SORTED_OPS = ["!=", ">=", "<=", "=", ">", "<", "~="];

function tokenize(query: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    const src = query;
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === "(") { tokens.push({type: "lparen", value: ch}); i++; continue; }
        if (ch === ")") { tokens.push({type: "rparen", value: ch}); i++; continue; }
        if (ch === "\"" || ch === "'") {
            const quote = ch;
            let out = "";
            i++;
            while (i < src.length && src[i] !== quote) {
                if (src[i] === "\\" && i + 1 < src.length) { out += src[i + 1]; i += 2; }
                else { out += src[i++]; }
            }
            if (i < src.length) i++;
            tokens.push({type: "term", value: out});
            continue;
        }
        const two = src.slice(i, i + 2);
        if (two === "!=" || two === ">=" || two === "<=" || two === "~=") {
            tokens.push({type: "op", value: two});
            i += 2;
            continue;
        }
        if (ch === "=" || ch === ">" || ch === "<") {
            tokens.push({type: "op", value: ch});
            i++;
            continue;
        }
        if (ch === "!") {
            tokens.push({type: "not", value: "!"});
            i++;
            continue;
        }
        if (ch === "#" || ch === "@" || ch === "$") {
            let j = i + 1;
            while (j < src.length && !/[\s()=!<>~]/.test(src[j])) j++;
            tokens.push({type: "term", value: src.slice(i, j)});
            i = j;
            continue;
        }
        let j = i;
        while (j < src.length && !/[\s()=!<>~]/.test(src[j])) j++;
        const word = src.slice(i, j);
        const lower = word.toLowerCase();
        if (lower === "and" || lower === "&&") tokens.push({type: "and", value: "and"});
        else if (lower === "or" || lower === "||") tokens.push({type: "or", value: "or"});
        else if (lower === "not") tokens.push({type: "not", value: "not"});
        else tokens.push({type: "term", value: word});
        i = j;
    }
    return tokens;
}

function fieldValue(row: DcRow, fieldRaw: string): any {
    const field = fieldRaw.replace(/^\$/, "");
    switch (field) {
        case "completed": return row.$completed;
        case "type": return row.$type;
        case "path": return row.$path;
        case "id": return row.$id;
        case "title": return row.$title;
        case "text": return row.$text;
        case "tags": return row.$tags;
        case "line": return row.$line;
        case "updated": return row.$updated;
        case "excerpt": return row.$excerpt;
        case "link": return row.$link;
    }
    if (field in row && !field.startsWith("$")) return row[field];
    const dollar = row[`$${field}`];
    if (dollar !== undefined) return dollar;
    const noteFields = row.$fields as Record<string, string> | undefined;
    if (noteFields && field in noteFields) return noteFields[field];
    return undefined;
}

function looseEquals(a: any, b: string): boolean {
    if (a == null) return false;
    if (Array.isArray(a)) return a.some(v => looseEquals(v, b));
    if (typeof a === "boolean") return String(a) === b.toLowerCase();
    if (typeof a === "number") return a === Number(b);
    return String(a).toLowerCase() === b.toLowerCase();
}

function compareValue(a: any, op: string, b: string): boolean {
    if (Array.isArray(a)) {
        if (op === "contains") return a.some(v => String(v).toLowerCase().includes(b.toLowerCase()));
        return a.some(v => compareValue(v, op, b));
    }
    if (a == null) return op === "!=";
    if (op === "contains" || op === "~=") {
        if (Array.isArray(a)) return a.some(v => String(v).toLowerCase().includes(b.toLowerCase()));
        return String(a).toLowerCase().includes(b.toLowerCase());
    }
    const na = Number(a);
    const nb = Number(b);
    const numeric = !Number.isNaN(na) && !Number.isNaN(nb) && String(a).trim() !== "" && b.trim() !== "";
    const av: any = numeric ? na : String(a).toLowerCase();
    const bv: any = numeric ? nb : b.toLowerCase();
    switch (op) {
        case "=": return av === bv;
        case "!=": return av !== bv;
        case ">": return av > bv;
        case "<": return av < bv;
        case ">=": return av >= bv;
        case "<=": return av <= bv;
        default: return looseEquals(a, b);
    }
}

type Predicate = (row: DcRow) => boolean;

class QueryParser {
    private pos = 0;
    constructor(private tokens: Token[]) {}

    private peek(): Token | undefined { return this.tokens[this.pos]; }
    private next(): Token | undefined { return this.tokens[this.pos++]; }

    parse(): Predicate {
        if (!this.tokens.length) throw new Error("查询为空");
        const fn = this.parseOr();
        if (this.pos < this.tokens.length) throw new Error(`无法解析：${this.tokens[this.pos].value}`);
        return fn;
    }

    private parseOr(): Predicate {
        let left = this.parseAnd();
        while (this.peek()?.type === "or") {
            this.next();
            const right = this.parseAnd();
            const l = left;
            left = row => l(row) || right(row);
        }
        return left;
    }

    private startsPrimary(t?: Token): boolean {
        return !!t && (t.type === "lparen" || t.type === "term" || t.type === "not");
    }

    private parseAnd(): Predicate {
        let left = this.parseNot();
        while (true) {
            const t = this.peek();
            if (t?.type === "and") {
                this.next();
                const right = this.parseNot();
                const l = left;
                left = row => l(row) && right(row);
            } else if (this.startsPrimary(t)) {
                const right = this.parseNot();
                const l = left;
                left = row => l(row) && right(row);
            } else {
                break;
            }
        }
        return left;
    }

    private parseNot(): Predicate {
        if (this.peek()?.type === "not") {
            this.next();
            const inner = this.parseNot();
            return row => !inner(row);
        }
        return this.parsePrimary();
    }

    private parsePrimary(): Predicate {
        const tok = this.next();
        if (!tok) throw new Error("查询不完整");
        if (tok.type === "lparen") {
            const inner = this.parseOr();
            const close = this.next();
            if (!close || close.type !== "rparen") throw new Error("缺少右括号 )");
            return inner;
        }
        if (tok.type !== "term") throw new Error(`此处需要条件，得到：${tok.value}`);
        const raw = tok.value;
        if (/^@/i.test(raw)) {
            const kind = raw.slice(1).toLowerCase();
            if (kind === "page" || kind === "file") return row => row.$type === "page";
            if (kind === "task") return row => row.$type === "task";
            if (kind === "block" || kind === "section") return row => row.$type === "page";
            throw new Error(`不支持的对象类型：${raw}`);
        }
        if (raw.startsWith("#")) {
            const tag = raw.slice(1).toLowerCase();
            return row => row.$tags.some(t => t.toLowerCase() === tag || t.toLowerCase().startsWith(`${tag}/`));
        }
        if (raw.startsWith("$")) {
            const field = raw;
            const opTok = this.peek();
            if (opTok?.type === "op" || (opTok?.type === "term" && opTok.value.toLowerCase() === "contains")) {
                this.next();
                const op = opTok.value.toLowerCase() === "contains" ? "contains" : opTok.value;
                const rhs = this.next();
                if (!rhs || (rhs.type !== "term" && rhs.type !== "op")) throw new Error(`字段 ${field} 缺少比较值`);
                const rhsValue = rhs.value;
                return row => compareValue(fieldValue(row, field), op, rhsValue);
            }
            return row => {
                const v = fieldValue(row, field);
                if (Array.isArray(v)) return v.length > 0;
                return !!v && String(v).toLowerCase() !== "false";
            };
        }
        const needle = raw.toLowerCase();
        return row => row.$title.toLowerCase().includes(needle)
            || row.$text.toLowerCase().includes(needle)
            || row.$tags.some(t => t.toLowerCase().includes(needle))
            || Object.values(row.$fields || {}).some(v => String(v).toLowerCase().includes(needle));
    }
}

function pageRow(note: PropertyNote): DcRow {
    const tags = Array.from(new Set([...(note.tags || []), ...(note.lists?.tags || [])].map(t => String(t).replace(/^#/, "").toLowerCase())));
    const row: DcRow = {
        $type: "page",
        $path: note.path,
        $id: note.path,
        $title: note.title || note.path,
        $text: note.title || note.path,
        $link: {path: note.path, title: note.title},
        $tags: tags,
        $updated: note.updated,
        $excerpt: note.excerpt,
        $fields: note.fields || {},
        $lists: note.lists || {},
    };
    return row;
}

function taskRow(note: PropertyNote, task: PropertyTask): DcRow {
    const tags = Array.from(new Set([...(task.tags || []), ...(note.tags || [])].map(t => String(t).replace(/^#/, "").toLowerCase())));
    return {
        $type: "task",
        $path: note.path,
        $id: `${note.path}:${task.line}`,
        $title: note.title || note.path,
        $text: task.text,
        $link: {path: note.path, title: note.title, line: task.line},
        $tags: tags,
        $completed: !!task.done,
        $line: task.line,
        $updated: note.updated,
        $due: task.due,
        $scheduled: task.scheduled,
        $start: task.start,
        $priority: task.priority,
        $fields: note.fields || {},
        $lists: note.lists || {},
    };
}

/** 构建 Datacore 行集合：页面 + 任务。 */
export function buildDatacoreRows(notes: PropertyNote[]): DcRow[] {
    const rows: DcRow[] = [];
    for (const note of notes || []) {
        rows.push(pageRow(note));
        for (const task of note.tasks || []) rows.push(taskRow(note, task));
    }
    return rows;
}

export function runDatacoreQuery(query: string, notes: PropertyNote[]): DatacoreQueryResult {
    try {
        const tokens = tokenize(query);
        const parser = new QueryParser(tokens);
        const pred = parser.parse();
        return {rows: buildDatacoreRows(notes).filter(pred)};
    } catch (e) {
        return {rows: [], error: (e as Error)?.message || String(e)};
    }
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

export function dcLinkHTML(link: DcLink | string | null | undefined, label?: string): string {
    if (!link) return "";
    const path = typeof link === "string" ? link : link.path;
    if (!path) return "";
    const title = label || (typeof link === "string" ? path : (link.title || path));
    const line = typeof link === "string" ? 0 : (link.line || 0);
    return `<a href="#" class="syfe-dc-link" data-extra-action="datacore-open" data-path="${escAttr(path)}" data-line="${line || ""}">${esc(title)}</a>`;
}

export function dcListHTML(rows: DcRow[], opts: {renderer?: (row: DcRow) => string; paging?: number | false} = {}): string {
    if (!rows.length) return `<div class="syfe-start__dash-empty">Datacore 查询没有匹配项</div>`;
    const limit = typeof opts.paging === "number" && opts.paging > 0 ? opts.paging : rows.length;
    const view = rows.slice(0, limit);
    const items = view.map(row => {
        let html = "";
        if (typeof opts.renderer === "function") {
            try { html = String(opts.renderer(row) ?? ""); } catch { html = ""; }
        }
        if (!html) {
            html = row.$type === "task"
                ? `<span class="syfe-dc-badge">${row.$completed ? "☑" : "☐"}</span><span>${esc(row.$text)}</span><span class="syfe-dc-src">${esc(row.$title)}</span>`
                : `<span class="syfe-dc-badge">页</span><span>${esc(row.$title)}</span><span class="syfe-dc-src">${esc(row.$path)}</span>`;
        }
        return `<div class="syfe-dc-list-row" data-extra-action="datacore-open" data-path="${escAttr(row.$link.path)}" data-line="${row.$link.line || ""}">${html}</div>`;
    }).join("");
    const more = rows.length > view.length ? `<div class="syfe-start__dash-empty">共 ${rows.length} 条，显示前 ${view.length} 条</div>` : "";
    return `<div class="syfe-dc-list">${items}</div>${more}`;
}

function dcTableHTML(rows: DcRow[], columns?: string[]): string {
    if (!rows.length) return `<div class="syfe-start__dash-empty">没有匹配项</div>`;
    const cols = columns?.length ? columns : ["title", "path", "tags"];
    const head = cols.map(c => `<th>${esc(c)}</th>`).join("");
    const body = rows.slice(0, 100).map(row => `<tr>${cols.map(c => {
        const v = fieldValue(row, c);
        const text = Array.isArray(v) ? v.join(", ") : (v == null ? "" : String(v));
        return `<td>${c === "title" || c === "text" ? dcLinkHTML(row.$link, text) : esc(text)}</td>`;
    }).join("")}</tr>`).join("");
    return `<table class="syfe-dc-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export interface DatacoreScriptResult {
    html: string;
    error?: string;
}

// TS target=es6 会把 async 函数字面量降级，需从字符串取原生 AsyncFunction 才能支持脚本里的 await。
const AsyncFunction = (new Function("return (async function(){}).constructor")()) as new (...args: string[]) => (...args: any[]) => Promise<any>;

/** 执行 Datacore 脚本：脚本可使用 dc.useQuery / dc.List / dc.Table / dc.Link / dc.Markdown。 */
export async function runDatacoreScript(source: string, language: DatacoreLanguage, notes: PropertyNote[]): Promise<DatacoreScriptResult> {
    const trimmed = String(source || "").trim();
    if (!trimmed) return {html: "", error: "脚本为空"};
    if (language === "query") {
        const res = runDatacoreQuery(trimmed, notes);
        if (res.error) return {html: "", error: res.error};
        return {html: dcListHTML(res.rows)};
    }
    if (language === "jsx" || language === "tsx") {
        if (/<[A-Za-z][^>]*>/.test(trimmed) && !/["'`][^"'`]*<[A-Za-z][^"'`]*["'`]/.test(trimmed)) {
            return {html: "", error: "思源版暂不编译 JSX，请在脚本中用 dc.List / dc.Table / HTML 字符串组织输出（js 模式）"};
        }
    }
    const dc = {
        useQuery: (query: string) => {
            const res = runDatacoreQuery(query, notes);
            if (res.error) throw new Error(res.error);
            return res.rows;
        },
        query: (query: string) => {
            const res = runDatacoreQuery(query, notes);
            if (res.error) throw new Error(res.error);
            return res.rows;
        },
        List: (rows: DcRow[], opts?: any) => dcListHTML(Array.isArray(rows) ? rows : [], opts || {}),
        Table: (rows: DcRow[], columns?: string[]) => dcTableHTML(Array.isArray(rows) ? rows : [], columns),
        Link: (link: any, label?: string) => dcLinkHTML(link, label),
        Markdown: (content: unknown) => esc(content),
        html: esc,
        currentFile: null,
    };
    try {
        // jsx/tsx 无 JSX 时按普通 JS 执行；ts/tsx 去掉简单类型标注。
        let code = trimmed;
        if (language === "ts" || language === "tsx") {
            code = code.replace(/:\s*(string|number|boolean|any|unknown|void|string\[\]|number\[\])\b/g, "");
        }
        const fn = new AsyncFunction("dc", code);
        let out = await fn(dc);
        if (typeof out === "function") out = await out();
        if (out && typeof out === "object" && "html" in out) out = (out as any).html;
        if (out == null) return {html: `<div class="syfe-start__dash-empty">脚本无返回值</div>`};
        return {html: typeof out === "string" ? out : esc(JSON.stringify(out))};
    } catch (e) {
        return {html: "", error: (e as Error)?.message || String(e)};
    }
}

/** 对外暴露给 dashboard 的纯函数版本（便于测试）。 */
export function renderDatacoreQuery(query: string, notes: PropertyNote[], pageSize = 0): {html: string; error?: string} {
    const res = runDatacoreQuery(query, notes);
    if (res.error) return {html: "", error: res.error};
    return {html: dcListHTML(res.rows, {paging: pageSize > 0 ? pageSize : false})};
}