// 属性查询（Dataview 简化版）。
//
// 不解析 JS / 表达式，只支持最常用的一行查询：
//   TABLE status, rating FROM "notes" WHERE status = "reading" SORT rating DESC LIMIT 50
//   LIST FROM #book WHERE rating >= 4 SORT updated DESC
//
// 数据来自属性画廊同一套 frontmatter 扫描（scanPropertyNotes），所以只读、
// 零依赖，字段值保持原始文本；排序时两边都是数字才按数字比。
import {normalizePath} from "./path";
import {scanPropertyNotes, type PropertyNote} from "./property-browser";

export type QueryKind = "table" | "list";
export type QueryOp = "=" | "!=" | ">" | "<" | ">=" | "<=" | "contains";

export interface QueryField {
    key: string;
    label: string;
}

export interface QueryCondition {
    field: string;
    op: QueryOp;
    value: string;
}

export interface PropertyQuery {
    kind: QueryKind;
    fields: QueryField[];
    from?: string;
    conditions: QueryCondition[];
    sort?: {field: string; desc: boolean};
    limit: number;
    raw: string;
}

export interface PropertyQueryRow {
    note: PropertyNote;
    cells: string[];
}

export interface PropertyQueryResult {
    query: PropertyQuery;
    headers: string[];
    rows: PropertyQueryRow[];
    matched: number;
    scanned: number;
    skipped: number;
    truncated: boolean;
}

const CLAUSE_RE = /\b(FROM|WHERE|SORT|LIMIT)\b/i;
const COND_RE = /^(.*?)\s*(contains|!=|>=|<=|=|>|<)\s*(.*)$/i;

function unquote(s: string): string {
    let v = String(s || "").trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
    }
    return v.trim();
}

function parseFields(raw: string): QueryField[] {
    const out: QueryField[] = [];
    for (const part of String(raw || "").split(",")) {
        const item = part.trim();
        if (!item) continue;
        const as = /^(.+?)\s+AS\s+(.+)$/i.exec(item);
        const key = (as ? as[1] : item).trim();
        if (!key) continue;
        out.push({key, label: (as ? as[2] : key).trim() || key});
    }
    return out.length ? out : [{key: "title", label: "title"}];
}

function parseConditions(raw: string): QueryCondition[] {
    const out: QueryCondition[] = [];
    if (!raw.trim()) return out;
    for (const part of raw.split(/\s+AND\s+/i)) {
        const term = part.trim();
        if (!term) continue;
        const m = COND_RE.exec(term);
        if (!m) {
            // 只有字段名：要求该字段非空
            out.push({field: term, op: "!=", value: ""});
            continue;
        }
        const field = m[1].trim();
        if (!field) continue;
        out.push({field, op: m[2].toLowerCase() as QueryOp, value: unquote(m[3])});
    }
    return out;
}

export function parsePropertyQuery(input: string): PropertyQuery {
    const raw = String(input || "").replace(/\s+/g, " ").trim();
    const km = /^(TABLE|LIST)\b/i.exec(raw);
    if (!km) throw new Error("查询必须以 TABLE 或 LIST 开头");
    const kind = km[1].toUpperCase() === "LIST" ? "list" : "table";
    const body = raw.slice(km[0].length).trim();
    const first = CLAUSE_RE.exec(body);
    const head = first ? body.slice(0, first.index).trim() : body;
    const rest = first ? body.slice(first.index).trim() : "";
    const fields = kind === "table" ? parseFields(head) : [];
    let from: string | undefined;
    let conditions: QueryCondition[] = [];
    let sort: {field: string; desc: boolean} | undefined;
    let limit = 200;
    const fromM = /\bFROM\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(rest);
    if (fromM) from = unquote(fromM[1] ?? fromM[2] ?? fromM[3] ?? "");
    const whereM = /\bWHERE\s+([\s\S]+?)(?=\s+\bSORT\b|\s+\bLIMIT\b|$)/i.exec(rest);
    if (whereM) conditions = parseConditions(whereM[1]);
    const sortM = /\bSORT\s+([^\s]+)(?:\s+(ASC|DESC))?/i.exec(rest);
    if (sortM) sort = {field: sortM[1], desc: (sortM[2] || "").toUpperCase() === "DESC"};
    const limitM = /\bLIMIT\s+(\d+)/i.exec(rest);
    if (limitM) limit = Math.max(1, Math.min(1000, Number(limitM[1]) || 200));
    return {kind, fields, from, conditions, sort, limit, raw};
}

function fieldValue(note: PropertyNote, field: string): string {
    const f = String(field || "").trim();
    const lower = f.toLowerCase();
    if (lower === "file.name" || lower === "name" || lower === "title") return note.title;
    if (lower === "file.path" || lower === "path") return note.path;
    if (lower === "file.tags" || lower === "tags" || lower === "tag") return note.tags.join(", ");
    if (lower === "file.mtime" || lower === "updated" || lower === "mtime") return note.updated;
    const key = Object.keys(note.fields).find(k => k.toLowerCase() === lower);
    return key ? String(note.fields[key] ?? "") : "";
}

function numeric(s: string): number | null {
    const v = String(s || "").trim();
    if (!v || !/^-?\d+(?:\.\d+)?$/.test(v)) return null;
    return Number(v);
}

function compare(a: string, b: string): number {
    const na = numeric(a);
    const nb = numeric(b);
    if (na !== null && nb !== null) return na - nb;
    return String(a || "").localeCompare(String(b || ""), "zh-CN", {numeric: true, sensitivity: "base"});
}

function matches(note: PropertyNote, cond: QueryCondition): boolean {
    const left = fieldValue(note, cond.field);
    const right = cond.value;
    if (cond.op === "contains") return left.toLowerCase().includes(right.toLowerCase());
    if (cond.op === "=") return compare(left, right) === 0;
    if (cond.op === "!=") return compare(left, right) !== 0;
    const c = compare(left, right);
    if (cond.op === ">") return c > 0;
    if (cond.op === "<") return c < 0;
    if (cond.op === ">=") return c >= 0;
    return c <= 0;
}

function inFrom(note: PropertyNote, from?: string): boolean {
    const f = String(from || "").trim();
    if (!f) return true;
    if (f.startsWith("#")) return note.tags.some(t => t.replace(/^#/, "").toLowerCase() === f.slice(1).toLowerCase());
    const dir = normalizePath(f).replace(/^\/+|\/+$/g, "");
    const p = normalizePath(note.path).replace(/^\/+/, "");
    return p === dir || p.startsWith(dir + "/") || p.includes("/" + dir + "/");
}

function rowCells(note: PropertyNote, query: PropertyQuery): string[] {
    if (query.kind === "list") return [note.title];
    return query.fields.map(f => {
        const raw = fieldValue(note, f.key);
        const key = f.key.toLowerCase();
        if ((key === "updated" || key === "file.mtime" || key === "mtime") && note.updatedMs > 0) {
            return new Date(note.updatedMs).toLocaleString("zh-CN", {hour12: false});
        }
        return raw;
    });
}

export function runPropertyQuery(input: string, scanned: Awaited<ReturnType<typeof scanPropertyNotes>>): PropertyQueryResult {
    const query = parsePropertyQuery(input);
    const matchedNotes = scanned.notes
        .filter(n => inFrom(n, query.from) && query.conditions.every(c => matches(n, c)));
    if (query.sort) {
        const {field, desc} = query.sort;
        matchedNotes.sort((a, b) => {
            const c = compare(fieldValue(a, field), fieldValue(b, field));
            return desc ? -c : c;
        });
    } else {
        matchedNotes.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    }
    const headers = query.kind === "list" ? ["条目"] : query.fields.map(f => f.label);
    const rows = matchedNotes.slice(0, query.limit).map(note => ({note, cells: rowCells(note, query)}));
    return {
        query,
        headers,
        rows,
        matched: matchedNotes.length,
        scanned: scanned.scanned,
        skipped: scanned.skipped,
        truncated: scanned.truncated,
    };
}

export function resultToMarkdown(result: PropertyQueryResult): string {
    const esc = (s: string) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    const lines = [
        `| ${result.headers.map(esc).join(" | ")} |`,
        `| ${result.headers.map(() => "---").join(" | ")} |`,
    ];
    for (const row of result.rows) lines.push(`| ${row.cells.map(esc).join(" | ")} |`);
    return lines.join("\n");
}
