// 属性查询（Dataview 简化版）。
//
// 支持最常用的一行查询，外加表达式列与 OR 条件：
//   TABLE status, rating * 2 AS "加权分", length(tags) AS "标签数"
//     FROM "notes" WHERE status = "reading" OR rating >= 4 SORT rating DESC LIMIT 50
//   LIST FROM #book WHERE rating >= 4 SORT updated DESC
//   TASK FROM "notes" WHERE !completed SORT due ASC
//   CALENDAR due FROM "journal"
//   TABLE file.name, FLATTEN authors FROM "books"
//
// 表达式由 utils/query-expr.ts 求值（纯函数、可单测）；数据来自属性画廊同一套
// frontmatter 扫描（scanPropertyNotes），所以只读、零依赖，字段值保持原始文本；
// 排序时两边都是数字才按数字比。
// 仍然不做：JS 查询脚本。
import {normalizePath} from "./path";
import {buildLinkResolver, type LinkResolver} from "./note-links";
import {scanPropertyNotes, type PropertyNote, type PropertyTask} from "./property-browser";
import {
    evalExpression,
    looksLikeExpression,
    parseAggregate,
    aggregateCell,
    splitTopLevel,
    toNumber,
    toText,
    type AggregateSpec,
    type ExprContext,
} from "./query-expr";

export type QueryKind = "table" | "list" | "task" | "calendar";
export type QueryOp = "=" | "!=" | ">" | "<" | ">=" | "<=" | "contains";

export interface QueryField {
    key: string;
    label: string;
    /** key 是表达式（rating * 2 / length(tags)）时为原文，否则为空 */
    expr?: string;
    /** key 是整列聚合（count() / sum(rating)）时的解析结果，只在 GROUP BY 下生效 */
    agg?: AggregateSpec;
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
    /** WHERE 原始表达式（支持 and/or/not、括号、函数调用等完整 DQL 表达式；无法求值时回退 conditionGroups） */
    whereExpr?: string;
    /** OR 分组：组内 AND，组间 OR */
    conditionGroups: QueryCondition[][];
    /** 第一排序键（兼容旧调用方）；完整排序键见 sorts */
    sort?: {field: string; desc: boolean};
    /** SORT 支持多个排序键，按书写顺序依次比较 */
    sorts?: Array<{field: string; desc: boolean}>;
    limit: number;
    raw: string;
    /** GROUP BY 的显示标签（表达式或 AS 别名）；有值时按组出一行 */
    groupBy?: string;
    /** GROUP BY 简单字段名（GROUP BY field AS alias 时与标签分离） */
    groupByField?: string;
    /** GROUP BY 为函数/运算表达式时的原文（如 dateformat(due, "yyyy-MM")） */
    groupByExpr?: string;
    /** 第一条 FLATTEN（兼容旧调用方） */
    flatten?: {field: string; alias?: string};
    /** 多条 FLATTEN 依次展开 */
    flattens?: Array<{field: string; alias?: string}>;
    /** CALENDAR 使用的日期字段 */
    calendarField?: string;
    /** TABLE WITHOUT ID：显式声明不输出自动列（本实现本来就没有自动列，仅兼容语法） */
    withoutId?: boolean;
}

export interface PropertyQueryRow {
    note: PropertyNote;
    cells: string[];
    /** TASK 行在源文件中的 1-based 行号 */
    line?: number;
}

export interface CalendarDay {
    date: string;
    count: number;
    titles: string[];
    first?: PropertyQueryRow;
}

export interface PropertyQueryResult {
    query: PropertyQuery;
    headers: string[];
    rows: PropertyQueryRow[];
    matched: number;
    scanned: number;
    skipped: number;
    truncated: boolean;
    /** GROUP BY 时的分组数（未分组为 undefined） */
    groupCount?: number;
    /** CALENDAR 查询按日期聚合的条目 */
    calendarDays?: CalendarDay[];
}

const CLAUSE_RE = /\b(FROM|WHERE|FLATTEN|GROUP\s+BY|SORT|LIMIT)\b/i;
const COND_RE = /^(.*?)\s*(contains|!=|>=|<=|=|>|<)\s*(.*)$/i;

function unquote(s: string): string {
    let v = String(s || "").trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
    }
    return v.trim();
}

/** 找到 FROM 表达式的结束位置（引用/括号外、空白后紧跟 WHERE/FLATTEN/GROUP BY/SORT/LIMIT） */
function findTopLevelClause(text: string): number {
    let quote = "";
    let depth = 0;
    let bracket = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket = Math.max(0, bracket - 1);
        if (depth || bracket) continue;
        if (/\s/.test(ch)) {
            const m = /^\s+(WHERE|FLATTEN|GROUP\s+BY|SORT|LIMIT)\b/i.exec(text.slice(i));
            if (m) return i;
        }
    }
    return -1;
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
        const agg = parseAggregate(key) ?? undefined;
        const expr = agg ? undefined : (looksLikeExpression(key) ? key : undefined);
        out.push({key, label, expr, agg});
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
            // Dataview 的布尔简写：!completed / completed；不把 completed=false 当成“字段非空”。
            const neg = /^!([A-Za-z_][\w.-]*)$/.exec(term);
            if (neg) {
                conditions.push({field: neg[1], op: "=", value: "false"});
                continue;
            }
            if (/^[A-Za-z_][\w.-]*$/.test(term)) {
                if (term.toLowerCase() === "completed") {
                    conditions.push({field: term, op: "=", value: "true"});
                    continue;
                }
                // 只有字段名：要求该字段非空
                conditions.push({field: term, op: "!=", value: ""});
                continue;
            }
            const m = COND_RE.exec(term);
            if (!m) continue;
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
    const km = /^(TABLE|LIST|TASK|CALENDAR)\b/i.exec(raw);
    if (!km) throw new Error("查询必须以 TABLE、LIST、TASK 或 CALENDAR 开头");
    const upper = km[1].toUpperCase();
    const kind: QueryKind = upper === "LIST" ? "list" : upper === "TASK" ? "task" : upper === "CALENDAR" ? "calendar" : "table";
    const body = raw.slice(km[0].length).trim();
    const first = CLAUSE_RE.exec(body);
    let head = first ? body.slice(0, first.index).trim() : body;
    const rest = first ? body.slice(first.index).trim() : "";
    const calendarField = kind === "calendar" ? (unquote(head) || "date") : undefined;
    let withoutId = false;
    if (kind === "table") {
        const withoutM = /^WITHOUT\s+ID\b/i.exec(head);
        if (withoutM) {
            withoutId = true;
            head = head.slice(withoutM[0].length).trim();
        }
    }
    const fields = kind === "table"
        ? parseFields(head)
        : kind === "task"
            ? parseFields(head || "text, due, completed")
            : kind === "calendar"
                ? [{key: calendarField!, label: calendarField!}]
                : [];
    let from: string | undefined;
    let whereExpr: string | undefined;
    let conditionGroups: QueryCondition[][] = [];
    let sorts: Array<{field: string; desc: boolean}> = [];
    let limit = 200;
    let groupBy: string | undefined;
    let groupByField: string | undefined;
    let groupByExpr: string | undefined;
    let flattens: Array<{field: string; alias?: string}> = [];
    // FROM 支持组合表达式：`"notes" AND #book`、`"notes" -#private`、`(#a OR #b)`、
    // `[[某篇笔记]]` 等，截到下一个子句关键字为止（引号内的 WHERE 等不会误截）。
    const fromM = /\bFROM\s+/i.exec(rest);
    if (fromM) {
        const tail = rest.slice(fromM.index + fromM[0].length);
        const stop = findTopLevelClause(tail);
        const expr = (stop < 0 ? tail : tail.slice(0, stop)).trim();
        if (expr) from = expr;
    }
    const flattenRe = /\bFLATTEN\s+([\s\S]+?)(?=\s+\b(WHERE|FLATTEN|GROUP\s+BY|SORT|LIMIT)\b|$)/gi;
    for (const flattenM of rest.matchAll(flattenRe)) {
        const item = flattenM[1].trim();
        const as = /^([\s\S]+?)\s+AS\s+([\s\S]+)$/i.exec(item);
        const field = unquote((as ? as[1] : item).trim());
        if (field) flattens.push({field, alias: as ? unquote(as[2]) : undefined});
    }
    const groupM = /\bGROUP\s+BY\s+([\s\S]+?)(?=\s+\b(FLATTEN|SORT|LIMIT)\b|$)/i.exec(rest);
    if (groupM) {
        const groupRaw = groupM[1].trim();
        const groupAs = /^([\s\S]+?)\s+AS\s+([\s\S]+)$/i.exec(groupRaw);
        const groupKey = (groupAs ? groupAs[1] : groupRaw).trim();
        const groupAlias = groupAs ? unquote(groupAs[2]) : "";
        const groupKeyClean = unquote(groupKey);
        if (groupKeyClean && looksLikeExpression(groupKeyClean)) {
            groupByExpr = groupKeyClean;
            groupBy = groupAlias || groupKeyClean;
        } else if (groupKeyClean) {
            groupByField = groupKeyClean;
            groupBy = groupAlias || groupKeyClean;
        }
    }
    const whereM = /\bWHERE\s+([\s\S]+?)(?=\s+\b(FLATTEN|GROUP\s+BY|SORT|LIMIT)\b|$)/i.exec(rest);
    if (whereM) {
        whereExpr = whereM[1].trim();
        conditionGroups = parseConditions(whereM[1]);
    }
    const sortM = /\bSORT\s+([\s\S]+?)(?=\s+\bLIMIT\b|$)/i.exec(rest);
    if (sortM) {
        for (const part of splitTopLevel(sortM[1], ",")) {
            const item = part.trim();
            if (!item) continue;
            const dir = /\s+(ASC|DESC)\s*$/i.exec(item);
            const field = (dir ? item.slice(0, dir.index) : item).trim();
            if (field) sorts.push({field, desc: (dir?.[1] || "").toUpperCase() === "DESC"});
        }
    }
    const sort = sorts[0];
    const limitM = /\bLIMIT\s+(\d+)/i.exec(rest);
    if (limitM) limit = Math.max(1, Math.min(1000, Number(limitM[1]) || 200));
    return {kind, fields, from, whereExpr, conditionGroups, sort, sorts, limit, raw, groupBy, groupByField, groupByExpr, flatten: flattens[0], flattens, calendarField, withoutId};
}

function fieldValue(note: PropertyNote, field: string): string {
    const f = String(field || "").trim();
    const lower = f.toLowerCase();
    if (lower === "file.name" || lower === "name" || lower === "title" || lower === "file.link" || lower === "link" || lower === "this.file.name") return note.title;
    if (lower === "file.path" || lower === "path" || lower === "this.file.path") return note.path;
    if (lower === "file.folder" || lower === "folder" || lower === "this.file.folder") {
        const p = normalizePath(note.path).replace(/^\/+|\/+$/g, "");
        const idx = p.lastIndexOf("/");
        return idx >= 0 ? "/" + p.slice(0, idx) : "/";
    }
    if (lower === "file.ext" || lower === "extension") {
        const m = /\.([^./]+)$/.exec(note.path);
        return m ? m[1].toLowerCase() : "";
    }
    if (lower === "file.tags" || lower === "tags" || lower === "tag" || lower === "this.file.tags") return note.tags.join(", ");
    if (lower === "file.mtime" || lower === "updated" || lower === "mtime" || lower === "this.file.mtime") return note.updated;
    const key = Object.keys(note.fields).find(k => k.toLowerCase() === lower);
    return key ? String(note.fields[key] ?? "") : "";
}

function numeric(s: string): number | null {
    const v = String(s || "").trim();
    if (!v || !/^-?\d+(?:\.\d+)?$/.test(v)) return null;
    return Number(v);
}

function dayText(d: Date): string {
    const p2 = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

function dateKeyOffset(base: Date, days: number): string {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
    return dayText(d);
}

/** DQL 内置日期变量（today / now / tomorrow / yesterday / sow / eow / som / eom / soy / eoy）。 */
function dynamicDateValue(name: string): string | null {
    const lower = name.toLowerCase();
    if (!["today", "now", "tomorrow", "yesterday", "sow", "eow", "som", "eom", "soy", "eoy"].includes(lower)) return null;
    const now = new Date();
    if (lower === "now") {
        const p2 = (n: number) => String(n).padStart(2, "0");
        return `${dayText(now)} ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}`;
    }
    if (lower === "today") return dayText(now);
    if (lower === "tomorrow") return dateKeyOffset(now, 1);
    if (lower === "yesterday") return dateKeyOffset(now, -1);
    if (lower === "sow") {
        const dow = (now.getDay() + 6) % 7;
        return dateKeyOffset(now, -dow);
    }
    if (lower === "eow") {
        const dow = (now.getDay() + 6) % 7;
        return dateKeyOffset(now, 6 - dow);
    }
    if (lower === "som") return dayText(new Date(now.getFullYear(), now.getMonth(), 1));
    if (lower === "eom") return dayText(new Date(now.getFullYear(), now.getMonth() + 1, 0));
    if (lower === "soy") return `${now.getFullYear()}-01-01`;
    return `${now.getFullYear()}-12-31`;
}

/** 表达式求值上下文:字段名 → 值。数字样式的值转成 number,标签转成数组。 */
function exprContext(note: PropertyNote): ExprContext {
    return {
        field: (name: string) => {
            const lower = String(name || "").toLowerCase();
            const dyn = dynamicDateValue(lower);
            if (dyn !== null) return dyn;
            if (lower === "file.tags" || lower === "tags" || lower === "tag" || lower === "this.file.tags") return note.tags.map(t => (t.startsWith("#") ? t : `#${t}`));
            if (lower === "this") return note.title;
            if (lower === "completed") return note.fields.completed === "true" || note.fields.completed === "1";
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

function whereMatches(note: PropertyNote, query: PropertyQuery): boolean {
    if (query.whereExpr) {
        const value = evalExpression(query.whereExpr, exprContext(note));
        if (value !== null) {
            if (Array.isArray(value)) return value.length > 0;
            if (typeof value === "boolean") return value;
            if (typeof value === "number") return value !== 0;
            const s = String(value).trim();
            return !!s && s.toLowerCase() !== "false" && s !== "0";
        }
    }
    if (!query.conditionGroups.length) return true;
    return query.conditionGroups.some(group => group.every(c => matches(note, c)));
}

function splitFromTerms(expr: string): string[] {
    // 顶层空白分隔（引号/括号/[[ ]] 内的空白不算），用于 `"notes" -#private` 这种隐式 AND
    const out: string[] = [];
    let cur = "";
    let quote = "";
    let depth = 0;
    let bracket = 0;
    const src = String(expr || "");
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            cur += ch;
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket = Math.max(0, bracket - 1);
        if (!depth && !bracket && /\s/.test(ch)) {
            if (cur.trim()) out.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function inFromTerm(note: PropertyNote, term: string, resolver?: LinkResolver): boolean {
    const f = term.trim();
    if (!f) return true;
    const quoted = (f.startsWith("\"") && f.endsWith("\"")) || (f.startsWith("'") && f.endsWith("'"));
    const value = unquote(f);
    if (!value) return true;
    // outgoing([[note]]) / incoming([[note]])：按链接图筛选
    const linkFn = /^(outgoing|incoming)\s*\(\s*([\s\S]*?)\s*\)$/i.exec(f);
    if (linkFn) {
        if (!resolver) return false;
        const kind = linkFn[1].toLowerCase();
        const target = linkFn[2].trim();
        const set = kind === "outgoing" ? resolver.outgoing(target) : resolver.incoming(target);
        const p = normalizePath(note.path).toLowerCase();
        return set.has(p) || set.has(p.replace(/^\/data\//, "")) || set.has("/" + p.replace(/^\/data\//, ""));
    }
    if (value.startsWith("#")) {
        const tag = value.slice(1).toLowerCase();
        const tagHit = note.tags.some(t => {
            const cleaned = t.replace(/^#/, "").toLowerCase();
            return cleaned === tag || cleaned.startsWith(tag + "/");
        });
        if (tagHit) return true;
        return note.tasks.some(task => task.tags.some(t => t.replace(/^#/, "").toLowerCase() === tag));
    }
    const wiki = /^\[\[([\s\S]+)\]\]$/.exec(value);
    if (wiki) {
        const target = wiki[1].split("|")[0].split("#")[0].trim().toLowerCase();
        if (!target) return true;
        const path = normalizePath(note.path).replace(/^\/+/, "").toLowerCase();
        const name = path.split("/").pop() || "";
        const stem = name.replace(/\.[^.]+$/, "");
        const title = String(note.title || "").toLowerCase();
        return path === target || path.replace(/^data\//, "") === target
            || name === target || stem === target || title === target
            || path === target + ".md" || path.replace(/^data\//, "") === target + ".md";
    }
    const p = normalizePath(note.path).replace(/^\/+/, "");
    if (!quoted && !/[\\/]/.test(f) && !/^[A-Za-z]:/.test(f) && !f.endsWith(".md")) {
        // 末级目录名：路径里任一段同名即命中，文件名不算目录。
        return p.split("/").some(part => part.toLowerCase() === value.toLowerCase());
    }
    const dir = normalizePath(value).replace(/^\/+|\/+$/g, "");
    if (!dir) return false;
    const lower = p.toLowerCase();
    const d = dir.toLowerCase();
    return lower === d || lower === d + ".md" || lower.startsWith(d + "/") || lower.includes("/" + d + "/");
}

function inFrom(note: PropertyNote, from?: string, resolver?: LinkResolver): boolean {
    const f = String(from || "").trim();
    if (!f) return true;
    // OR 优先级最低：任意一支命中即可
    const ors = splitTopLevel(f, /\s+OR\s+/i);
    if (ors.length > 1) return ors.some(part => inFrom(note, part, resolver));
    const ands = splitTopLevel(f, /\s+AND\s+/i);
    if (ands.length > 1) return ands.every(part => inFrom(note, part, resolver));
    const terms = splitFromTerms(f);
    if (terms.length > 1) return terms.every(part => inFrom(note, part, resolver));
    if (f.startsWith("-") && f.length > 1) return !inFrom(note, f.slice(1).trim(), resolver);
    if (f.startsWith("(") && f.endsWith(")")) {
        let depth = 0;
        let wraps = true;
        for (let i = 0; i < f.length; i++) {
            if (f[i] === "(") depth++;
            else if (f[i] === ")") {
                depth--;
                if (depth === 0 && i < f.length - 1) {
                    wraps = false;
                    break;
                }
            }
        }
        if (wraps) return inFrom(note, f.slice(1, -1), resolver);
    }
    return inFromTerm(note, f, resolver);
}

// ==== TASK / FLATTEN ====
function taskRowNote(note: PropertyNote, task: PropertyTask): PropertyNote {
    const tags = Array.from(new Set([...note.tags, ...task.tags]));
    return {
        ...note,
        title: task.text,
        fields: {
            ...note.fields,
            text: task.text,
            task: task.text,
            completed: task.done ? "true" : "false",
            done: task.done ? "true" : "false",
            due: task.due || "",
            scheduled: task.scheduled || "",
            start: task.start || "",
            priority: task.priority || "",
            line: String(task.line),
            __line: String(task.line),
        },
        lists: {},
        tags,
        tasks: [],
    };
}

function expandTasks(notes: PropertyNote[]): PropertyNote[] {
    const out: PropertyNote[] = [];
    for (const note of notes) {
        for (const task of note.tasks || []) out.push(taskRowNote(note, task));
    }
    return out;
}

function listValue(note: PropertyNote, field: string): string[] | null {
    const key = Object.keys(note.lists || {}).find(k => k.toLowerCase() === field.toLowerCase());
    if (key) return note.lists[key] || [];
    const raw = fieldValue(note, field);
    if (!raw) return null;
    // 没有 YAML 列表元信息时，兼容 “a、b、c” 这种属性画廊的展示串。
    if (raw.includes("、")) return raw.split("、").map(s => s.trim()).filter(Boolean);
    return null;
}

function flattenOnce(notes: PropertyNote[], spec: {field: string; alias?: string}): PropertyNote[] {
    const {field, alias} = spec;
    return notes.flatMap(note => {
        const items = listValue(note, field) ?? (() => {
        const scalar = valueOf(note, field).trim();
        return scalar ? [scalar] : null;
    })();
        if (!items || !items.length) return [note];
        return items.map(item => ({
            ...note,
            fields: {
                ...note.fields,
                [field]: item,
                ...(alias ? {[alias]: item} : {}),
            },
        }));
    });
}

function flattenNotes(notes: PropertyNote[], query: PropertyQuery): PropertyNote[] {
    const specs = query.flattens?.length ? query.flattens : query.flatten ? [query.flatten] : [];
    let out = notes;
    for (const spec of specs) out = flattenOnce(out, spec);
    return out;
}

function dayKeyOf(value: string): string {
    const s = String(value || "").trim();
    const m = /^(\d{4})[-/.](\d{2})[-/.](\d{2})/.exec(s);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
}

function buildCalendar(notes: PropertyNote[], query: PropertyQuery): CalendarDay[] {
    const field = query.calendarField || "date";
    const buckets = new Map<string, CalendarDay>();
    for (const note of notes) {
        const date = dayKeyOf(valueOf(note, field));
        if (!date) continue;
        let day = buckets.get(date);
        if (!day) {
            day = {date, count: 0, titles: []};
            buckets.set(date, day);
        }
        day.count++;
        day.titles.push(note.title);
        if (!day.first) day.first = {note, cells: [date, "1", note.title], line: Number(note.fields.__line) || undefined};
    }
    const days = [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date));
    for (const day of days) {
        if (day.first) day.first.cells = [day.date, String(day.count), day.titles.join("、")];
    }
    return days;
}

function rowCells(note: PropertyNote, query: PropertyQuery): string[] {
    if (query.kind === "list") return [note.title];
    return query.fields.map(f => {
        const key = f.key.toLowerCase();
        if (!f.expr && (key === "updated" || key === "file.mtime" || key === "mtime") && note.updatedMs > 0) {
            return new Date(note.updatedMs).toLocaleString("zh-CN", {hour12: false});
        }
        if (f.agg) return aggregateForField(f.agg, [note]);
        return valueOf(note, f.key);
    });
}

// ==== GROUP BY ====
//
// 每组的展示值：聚合列按整组算，其余列取组内第一条（Dataview 也是这个口径）。
// 点击行打开的就是那第一条笔记 —— 分组视图更多是"看分布"，不是逐条点开。
function aggregateForField(spec: AggregateSpec, notes: PropertyNote[]): string {
    if (spec.fn === "count") return String(notes.length);
    const values = notes.map(n => (spec.field ? valueOf(n, spec.field) : ""));
    return aggregateCell(spec, values);
}

/** GROUP BY 后 `rows` 是组内全部笔记：支持 length(rows)、rows.length、sum(rows.x)、average/avg/min/max/count(rows.x)。 */
function aggregateRowsExpr(expr: string | undefined, notes: PropertyNote[]): string | null {
    if (!expr) return null;
    const e = String(expr).trim();
    if (/^(?:length|count)\(\s*rows\s*\)$/i.test(e) || /^rows\.length$/i.test(e)) return String(notes.length);
    const bare = /^rows\.([A-Za-z_][\w.-]*)$/i.exec(e);
    if (bare) return notes.map(n => valueOf(n, bare[1])).filter(v => v !== "").join(", ");
    const m = /^(sum|average|avg|mean|min|max|length|count)\(\s*rows\.([A-Za-z_][\w.-]*)\s*\)$/i.exec(e);
    if (!m) return null;
    const fn = m[1].toLowerCase();
    const field = m[2];
    const values = notes.map(n => valueOf(n, field)).filter(v => v !== "");
    if (fn === "length" || fn === "count") return String(values.length);
    if (fn === "sum" || fn === "average" || fn === "avg" || fn === "mean") {
        const nums = values.map(v => numeric(v)).filter((v): v is number => v !== null);
        if (!nums.length) return "";
        const total = nums.reduce((a, b) => a + b, 0);
        if (fn === "sum") return String(total);
        const avg = total / nums.length;
        return String(Math.round(avg * 10000) / 10000);
    }
    if (!values.length) return "";
    return fn === "min"
        ? values.reduce((a, b) => compare(a, b) <= 0 ? a : b)
        : values.reduce((a, b) => compare(a, b) >= 0 ? a : b);
}

function cellForField(field: QueryField, notes: PropertyNote[]): string {
    const rowsAgg = aggregateRowsExpr(field.expr || field.key, notes);
    if (rowsAgg !== null) return rowsAgg;
    if (field.agg) return aggregateForField(field.agg, notes);
    const first = notes[0];
    if (!first) return "";
    const key = field.key.toLowerCase();
    if (!field.expr && (key === "updated" || key === "file.mtime" || key === "mtime") && first.updatedMs > 0) {
        return new Date(first.updatedMs).toLocaleString("zh-CN", {hour12: false});
    }
    return valueOf(first, field.key);
}

function groupKeyOf(note: PropertyNote, query: PropertyQuery): string {
    if (query.groupByExpr) return toText(evalExpression(query.groupByExpr, exprContext(note))).trim();
    return valueOf(note, query.groupByField || query.groupBy || "").trim();
}

function groupSortValue(fieldName: string, query: PropertyQuery, notes: PropertyNote[]): string {
    const match = query.fields.find(f => f.key === fieldName || f.label === fieldName);
    if (match) return cellForField(match, notes);
    const rowsAgg = aggregateRowsExpr(fieldName, notes);
    if (rowsAgg !== null) return rowsAgg;
    const first = notes[0];
    if (!first) return "";
    return valueOf(first, fieldName);
}

/** 排序键可以是表达式列/别名，也可以是普通字段。 */
function sortValueOf(note: PropertyNote, query: PropertyQuery, field: string): string {
    const match = query.fields.find(f => f.key === field || f.label === field);
    if (match) return match.expr ? toText(evalExpression(match.expr, exprContext(note))) : valueOf(note, match.key);
    return valueOf(note, field);
}

function activeSorts(query: PropertyQuery): Array<{field: string; desc: boolean}> {
    if (query.sorts?.length) return query.sorts;
    return query.sort ? [query.sort] : [];
}

export function runPropertyQuery(input: string, scanned: Awaited<ReturnType<typeof scanPropertyNotes>>): PropertyQueryResult {
    const query = parsePropertyQuery(input);
    // 无 frontmatter 的任务笔记只服务 TASK；TABLE/LIST/CALENDAR 仍只扫有属性的笔记。
    const propertyNotes = scanned.notes.filter(n => Object.keys(n.fields).length > 0);
    const sourceNotes = query.kind === "task" ? expandTasks(scanned.notes) : propertyNotes;
    const needsLinkGraph = !!query.from && /\b(outgoing|incoming)\s*\(/i.test(query.from);
    const linkResolver = needsLinkGraph ? buildLinkResolver(scanned.notes) : undefined;
    const matchedNotes = sourceNotes.filter(n => {
        if (!inFrom(n, query.from, linkResolver)) return false;
        return whereMatches(n, query);
    });

    if (query.kind === "calendar") {
        const days = buildCalendar(matchedNotes, query);
        return {
            query,
            headers: ["日期", "数量", "条目"],
            rows: days.map(d => d.first!).filter(Boolean),
            matched: days.reduce((n, d) => n + d.count, 0),
            scanned: scanned.scanned,
            skipped: scanned.skipped,
            truncated: scanned.truncated,
            calendarDays: days,
        };
    }

    const workingNotes = flattenNotes(matchedNotes, query);

    if (query.groupBy) {
        const buckets = new Map<string, PropertyNote[]>();
        for (const note of workingNotes) {
            const key = groupKeyOf(note, query);
            const list = buckets.get(key);
            if (list) list.push(note);
            else buckets.set(key, [note]);
        }
        const groups = Array.from(buckets.entries()).map(([key, notes]) => ({key, notes}));
        const sorts = activeSorts(query);
        if (sorts.length) {
            const isGroupKeySort = (name: string) => name === query.groupBy || name === query.groupByExpr || name === query.groupByField;
            groups.sort((a, b) => {
                for (const s of sorts) {
                    const c = compare(
                        isGroupKeySort(s.field) ? a.key : groupSortValue(s.field, query, a.notes),
                        isGroupKeySort(s.field) ? b.key : groupSortValue(s.field, query, b.notes),
                    );
                    if (c !== 0) return s.desc ? -c : c;
                }
                return 0;
            });
        } else {
            groups.sort((a, b) => compare(a.key, b.key));
        }
        const headers = query.kind === "list"
            ? [query.groupBy || "分组", "数量"]
            : [query.groupBy || "分组", ...query.fields.map(f => f.label)];
        const rows = groups.slice(0, query.limit).map(group => ({
            note: group.notes[0],
            cells: query.kind === "list"
                ? [group.key, String(group.notes.length)]
                : [group.key, ...query.fields.map(f => cellForField(f, group.notes))],
            line: Number(group.notes[0].fields.__line) || undefined,
        }));
        return {
            query,
            headers,
            rows,
            matched: workingNotes.length,
            scanned: scanned.scanned,
            skipped: scanned.skipped,
            truncated: scanned.truncated,
            groupCount: groups.length,
        };
    }

    const sorts = activeSorts(query);
    if (sorts.length) {
        workingNotes.sort((a, b) => {
            for (const s of sorts) {
                const c = compare(sortValueOf(a, query, s.field), sortValueOf(b, query, s.field));
                if (c !== 0) return s.desc ? -c : c;
            }
            return 0;
        });
    } else {
        workingNotes.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    }
    const headers = query.kind === "list" ? ["条目"] : query.fields.map(f => f.label);
    const rows = workingNotes.slice(0, query.limit).map(note => ({
        note,
        cells: rowCells(note, query),
        line: Number(note.fields.__line) || undefined,
    }));
    return {
        query,
        headers,
        rows,
        matched: workingNotes.length,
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
