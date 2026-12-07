// 属性查询（Dataview 简化版）。
//
// 支持最常用的一行查询，外加表达式列与 OR 条件：
//   TABLE status, rating * 2 AS "加权分", length(tags) AS "标签数"
//     FROM "notes" WHERE status = "reading" OR rating >= 4 SORT rating DESC LIMIT 50
//   LIST FROM #book WHERE rating >= 4 SORT updated DESC
//
// 表达式由 utils/query-expr.ts 求值（纯函数、可单测）；数据来自属性画廊同一套
// frontmatter 扫描（scanPropertyNotes），所以只读、零依赖，字段值保持原始文本；
// 排序时两边都是数字才按数字比。
// 仍然不做：GROUP BY、FLATTEN、TASK/CALENDAR、JS。
import {normalizePath} from "./path";
import {scanPropertyNotes, type PropertyNote} from "./property-browser";
import {evalExpression, looksLikeExpression, splitTopLevel, toNumber, toText, type ExprContext} from "./query-expr";

export type QueryKind = "table" | "list";
export type QueryOp = "=" | "!=" | ">" | "<" | ">=" | "<=" | "contains";

export interface QueryField {
    key: string;
    label: string;
    /** key 是表达式（rating * 2 / length(tags)）时为原文，否则为空 */
    expr?: string;
}

export interface QueryCondition {
    field: string;
    op: QueryOp;
    value: string;
    /** 左侧是表达式（length(tags) >= 2）时为原文 */
    expr?: string;
}

export interface PropertyQuery {
    kind: QueryKind;
    fields: QueryField[];
    from?: string;
    /** OR 分组：组内 AND，组间 OR */
    conditionGroups: QueryCondition[][];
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
    // 逗号只在括号/引号之外才是分隔符：sum(a, b) 是一个参数列表，不是两列
    for (const part of splitTopLevel(raw, ",")) {
        const item = part.trim();
        if (!item) continue;
        const as = /^(.+?)\s+AS\s+([\s\S]+)$/i.exec(item);
        const key = (as ? as[1] : item).trim();
        if (!key) continue;
        const label = (as ? as[2] : key).trim().replace(/^["']|["']$/g, "") || key;
        const expr = looksLikeExpression(key) ? key : undefined;
        out.push({key, label, expr});
    }
    return out.length ? out : [{key: "title", label: "title"}];
}

function parseConditions(raw: string): QueryCondition[][] {
    const groups: QueryCondition[][] = [];
    if (!raw.trim()) return groups;
    // 先按 OR 切组（忽略括号/引号内的 OR），组内再按 AND 切
    for (const chunk of splitTopLevel(raw, /\s+OR\s+/i)) {
        const conditions: QueryCondition[] = [];
        for (const part of splitTopLevel(chunk, /\s+AND\s+/i)) {
            const term = part.trim();
            if (!term) continue;
            const m = COND_RE.exec(term);
            if (!m) {
                // 只有字段名：要求该字段非空
                conditions.push({field: term, op: "!=", value: ""});
                continue;
            }
            const field = m[1].trim();
            if (!field) continue;
            const expr = looksLikeExpression(field) ? field : undefined;
            conditions.push({field, op: m[2].toLowerCase() as QueryOp, value: unquote(m[3]), expr});
        }
        if (conditions.length) groups.push(conditions);
    }
    return groups;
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
    let conditionGroups: QueryCondition[][] = [];
    let sort: {field: string; desc: boolean} | undefined;
    let limit = 200;
    const fromM = /\bFROM\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(rest);
    if (fromM) from = unquote(fromM[1] ?? fromM[2] ?? fromM[3] ?? "");
    const whereM = /\bWHERE\s+([\s\S]+?)(?=\s+\bSORT\b|\s+\bLIMIT\b|$)/i.exec(rest);
    if (whereM) conditionGroups = parseConditions(whereM[1]);
    const sortM = /\bSORT\s+([\s\S]+?)(?:\s+(ASC|DESC))?(?=\s+\bLIMIT\b|$)/i.exec(rest);
    if (sortM) sort = {field: sortM[1].trim(), desc: (sortM[2] || "").toUpperCase() === "DESC"};
    const limitM = /\bLIMIT\s+(\d+)/i.exec(rest);
    if (limitM) limit = Math.max(1, Math.min(1000, Number(limitM[1]) || 200));
    return {kind, fields, from, conditionGroups, sort, limit, raw};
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

/** 表达式求值上下文:字段名 → 值。数字样式的值转成 number,标签转成数组。 */
function exprContext(note: PropertyNote): ExprContext {
    return {
        field: (name: string) => {
            const lower = String(name || "").toLowerCase();
            if (lower === "file.tags" || lower === "tags" || lower === "tag") return note.tags;
            const value = fieldValue(note, name);
            const num = numeric(value);
            return num !== null ? num : value;
        },
    };
}

/** 取某个字段/表达式在一条笔记上的文本值。 */
function valueOf(note: PropertyNote, field: string): string {
    if (looksLikeExpression(field)) return toText(evalExpression(field, exprContext(note)));
    return fieldValue(note, field);
}

function compare(a: string, b: string): number {
    const na = numeric(a);
    const nb = numeric(b);
    if (na !== null && nb !== null) return na - nb;
    return String(a || "").localeCompare(String(b || ""), "zh-CN", {numeric: true, sensitivity: "base"});
}

function matches(note: PropertyNote, cond: QueryCondition): boolean {
    const left = valueOf(note, cond.field || "");
    const right = cond.value;
    switch (cond.op) {
        case "contains":
            return left.toLowerCase().includes(right.toLowerCase());
        case "=":
            return compare(left, right) === 0;
        case "!=":
            return compare(left, right) !== 0;
        case ">":
            return compare(left, right) > 0;
        case "<":
            return compare(left, right) < 0;
        case ">=":
            return compare(left, right) >= 0;
        default:
            return compare(left, right) <= 0;
    }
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
        const key = f.key.toLowerCase();
        if (!f.expr && (key === "updated" || key === "file.mtime" || key === "mtime") && note.updatedMs > 0) {
            return new Date(note.updatedMs).toLocaleString("zh-CN", {hour12: false});
        }
        return valueOf(note, f.key);
    });
}

export function runPropertyQuery(input: string, scanned: Awaited<ReturnType<typeof scanPropertyNotes>>): PropertyQueryResult {
    const query = parsePropertyQuery(input);
    const matchedNotes = scanned.notes.filter(n => {
        if (!inFrom(n, query.from)) return false;
        // OR 分组：任意一组内全部条件满足即命中；没有 WHERE 时全通过
        if (!query.conditionGroups.length) return true;
        return query.conditionGroups.some(group => group.every(c => matches(n, c)));
    });
    if (query.sort) {
        const {field, desc} = query.sort;
        matchedNotes.sort((a, b) => {
            const c = compare(valueOf(a, field), valueOf(b, field));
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
