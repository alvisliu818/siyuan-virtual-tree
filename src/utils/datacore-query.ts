// Datacore 兼容查询与脚本运行时（按功能对齐上游 blacksmithgu/datacore，思源原生实现，不分模块）。
// - 查询语言：@page/@task/@file、#tag、[[link]]、id()、path()/epath()、exists()、linksto()/linkedfrom()/connected()、
//   childof()/subtree()/parentof()/supertree()、expr()、以及带函数/成员/算术的原始表达式（且/或/非、括号、隐式 AND）；
// - 表达式函数库：contains/icontains/econtains/containsword、lower/upper/replace/split/startswith/endswith/
//   padleft/padright/substring/truncate、length、sort/flat/join/sum/product/average/all/any/none/filter/map/reduce/
//   nonnull/extract/choice/default、list/link/date/dur/dateformat/number/string/round/min/max/minby/maxby、
//   regextest/regexmatch/regexreplace 等；
// - DataArray：where/filter/map/flatMap/mutate/limit/slice/concat/find/findIndex/includes/join/sort/sortInPlace/
//   groupBy/groupIn/distinct/every/some/none/first/last/to/into/expand/forEach/array，以及 `$field` 字段 swizzle；
// - 脚本 API：dc.useQuery/query/tryQuery/fullquery/useFullQuery/tryFullQuery、currentFile/currentPath/
//   useCurrentFile/useCurrentPath/useFile、useArray/array、fileLink/blockLink/headerLink/parseLink/resolvePath、
//   List/Table/Card/Stack/Group/Callout/Button/Textbox/Checkbox/Slider/Switch/VanillaSelect/Icon/embed 与 React 风格 hooks；
// - JSX/TSX：内置 JSX → __h(...) 转译与 vnode → HTML 渲染，支持 `return function View() { ... }` 视图组件写法。
import type {PropertyNote, PropertyTask} from "./property-parse";

export type DatacoreLanguage = "query" | "js" | "jsx" | "ts" | "tsx";

export interface DcLink {
    path: string;
    title?: string;
    line?: number;
    subpath?: string;
    display?: string;
    embed?: boolean;
}

export interface DcRow {
    $type: "page" | "task";
    $types?: string[];
    $path: string;
    $file?: string;
    $id: string;
    $title: string;
    $name?: string;
    $text: string;
    $link: DcLink;
    $tags: string[];
    $completed?: boolean;
    $line?: number;
    $updated?: string;
    $mtime?: number;
    $excerpt?: string;
    $fields?: Record<string, string>;
    $lists?: Record<string, string[]>;
    $frontmatter?: Record<string, any>;
    $infields?: Record<string, any>;
    $linkTargets?: string[];
    value?(key: string): any;
    field?(key: string): any;
    [key: string]: any;
}

export interface DatacoreQueryResult {
    rows: DcRow[];
    error?: string;
}

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));

function parseDateValue(v: unknown): Date | null {
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === "number") {
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const s = String(v ?? "").trim();
    if (!s) return null;
    let m = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
    if (m) {
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
        return Number.isNaN(d.getTime()) ? null : d;
    }
    m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (m) {
        const now = new Date();
        return new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]), Number(m[3] || 0));
    }
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t);
}

function isDateLike(v: unknown): v is Date {
    return v instanceof Date && !Number.isNaN(v.getTime());
}

/** 解析 Datacore 风格日期简写：today/now/tomorrow/yesterday。 */
function evalShorthand(name: string): Date | null {
    const now = new Date();
    const day = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    switch (name.toLowerCase()) {
        case "today": return day(0);
        case "tomorrow": return day(1);
        case "yesterday": return day(-1);
        case "now": return now;
        default: return null;
    }
}

/** 解析简单时长："1 day"、"2h"、"30m"、"1.5 hours"、"2 days 3 hours"。返回毫秒。 */
function parseDurationValue(v: unknown): number | null {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    const s = String(v ?? "").trim();
    if (!s) return null;
    let total = 0;
    let any = false;
    const re = /(\d+(?:\.\d+)?)\s*(years?|y|months?|mo|weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
        any = true;
        const n = Number(m[1]);
        const unit = m[2].toLowerCase();
        const ms = unit.startsWith("y") ? 365 * 86400000
            : unit.startsWith("mo") ? 30 * 86400000
                : unit.startsWith("w") ? 7 * 86400000
                    : unit.startsWith("d") ? 86400000
                        : unit.startsWith("h") ? 3600000
                            : unit.startsWith("m") ? 60000
                                : 1000;
        total += n * ms;
    }
    return any ? total : null;
}

function formatDateValue(d: Date, fmt: string, locale = "zh-CN"): string {
    const weekdaysFull = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
    const weekdaysShort = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const monthsEn = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const zhFmt = fmt.includes("星期") || fmt.includes("周");
    const tokens: Array<[RegExp, (m: string) => string]> = [
        [/YYYY/, () => String(d.getFullYear())],
        [/YY/, () => String(d.getFullYear()).slice(2)],
        [/MMMM/, (m) => (m.includes("日") || locale.startsWith("zh") ? "" : monthsEn[d.getMonth()]) || `${d.getMonth() + 1}月`],
        [/MMM/, () => monthsEn[d.getMonth()].slice(0, 3)],
        [/MM/, () => pad2(d.getMonth() + 1)],
        [/M(?!M)/, () => String(d.getMonth() + 1)],
        [/DD/, () => pad2(d.getDate())],
        [/D(?!D)/, () => String(d.getDate())],
        [/dddd/, () => weekdaysFull[d.getDay()]],
        [/ddd/, () => weekdaysShort[d.getDay()]],
        [/HH/, () => pad2(d.getHours())],
        [/H(?!H)/, () => String(d.getHours())],
        [/hh/, () => pad2(((d.getHours() + 11) % 12) + 1)],
        [/h(?!h)/, () => String(((d.getHours() + 11) % 12) + 1)],
        [/mm/, () => pad2(d.getMinutes())],
        [/ss/, () => pad2(d.getSeconds())],
    ];
    let out = fmt;
    for (const [re, fn] of tokens) {
        if (zhFmt && (re.source === "MMMM" || re.source === "MMM")) continue;
        out = out.replace(new RegExp(re.source, "g"), (m) => fn(m));
    }
    if (zhFmt) {
        out = out.replace(/dddd/g, weekdaysFull[d.getDay()]).replace(/ddd/g, weekdaysShort[d.getDay()]);
    }
    return out;
}

function linkOf(v: any): DcLink | null {
    if (v == null) return null;
    if (typeof v === "string") return {path: v, title: v};
    if (typeof v === "object" && typeof v.path === "string") return v as DcLink;
    return null;
}

function isLinkLike(v: any): v is DcLink {
    return !!v && typeof v === "object" && !v.__vnode && typeof v.path === "string";
}

function toText(v: any): string {
    if (v == null) return "";
    if (Array.isArray(v)) return v.map(toText).join(", ");
    if (isLinkLike(v)) return v.display || v.title || v.path;
    if (isDateLike(v)) return formatDateValue(v, "YYYY-MM-DD");
    if (typeof v === "boolean") return String(v);
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
}

function isTruthy(v: any): boolean {
    if (v == null) return false;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (isDateLike(v)) return v.getTime() !== 0;
    if (isLinkLike(v)) return !!v.path;
    return true;
}

/** 全序比较，与上游 Literals.compare 对齐：null < boolean < number < date < string < link < 其他。 */
function compareValues(a: any, b: any): number {
    if (a === b) return 0;
    const an = a == null;
    const bn = b == null;
    if (an && bn) return 0;
    if (an) return -1;
    if (bn) return 1;
    // 属性字段多为字符串：数字字符串与数字、日期字符串与 Date 之间做宽松数值/日期比较。
    const numericStr = (v: any) => typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v));
    if ((typeof a === "number" && numericStr(b)) || (typeof b === "number" && numericStr(a))) {
        return Number(a) - Number(b);
    }
    if ((isDateLike(a) && typeof b === "string") || (isDateLike(b) && typeof a === "string")) {
        const da = isDateLike(a) ? a : parseDateValue(a);
        const db = isDateLike(b) ? b : parseDateValue(b);
        if (da && db) return da.getTime() - db.getTime();
    }
    const rank = (v: any): number => {
        if (typeof v === "boolean") return 0;
        if (typeof v === "number") return 1;
        if (isDateLike(v)) return 2;
        if (typeof v === "string") return 3;
        if (isLinkLike(v)) return 4;
        if (Array.isArray(v)) return 5;
        return 6;
    };
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    switch (ra) {
        case 0: return Number(a) - Number(b);
        case 1: return Number(a) - Number(b);
        case 2: return a.getTime() - b.getTime();
        case 3: return String(a).localeCompare(String(b));
        case 4: return String(a.path).localeCompare(String(b.path));
        case 5: {
            const aa = a as any[];
            const bb = b as any[];
            const n = Math.min(aa.length, bb.length);
            for (let i = 0; i < n; i++) {
                const c = compareValues(aa[i], bb[i]);
                if (c !== 0) return c;
            }
            return aa.length - bb.length;
        }
        default:
            return String(toText(a)).localeCompare(String(toText(b)));
    }
}

function valuesEqual(a: any, b: any): boolean {
    if (isLinkLike(a) && isLinkLike(b)) return a.path === b.path && (a.subpath || "") === (b.subpath || "");
    if (isLinkLike(a) && typeof b === "string") return a.path === b || a.title === b;
    if (typeof b === "string" && typeof a === "string") {
        // 允许 ISO 日期字符串与 Date 比较
        return a === b;
    }
    if (isDateLike(a) && typeof b === "string") {
        const d = parseDateValue(b);
        return !!d && d.getTime() === a.getTime();
    }
    if (typeof a === "string" && isLinkLike(b)) return a === b.path || a === b.title;
    return compareValues(a, b) === 0;
}

/* -------------------------------------------------------------------------- */
/* 行构建与字段解析                                                            */
/* -------------------------------------------------------------------------- */

function attachMethods(row: DcRow): DcRow {
    Object.defineProperty(row, "value", {
        value: (key: string) => resolveField(row, key),
        enumerable: false,
    });
    Object.defineProperty(row, "field", {
        value: (key: string) => resolveField(row, key),
        enumerable: false,
    });
    return row;
}

function pageRow(note: PropertyNote): DcRow {
    const tags = Array.from(new Set([...(note.tags || []), ...(note.lists?.tags || [])].map(t => String(t).replace(/^#/, "").toLowerCase())));
    const row: DcRow = {
        $type: "page",
        $types: ["file", "markdown", "page"],
        $path: note.path,
        $file: note.path,
        $id: note.path,
        $title: note.title || note.path,
        $name: note.title || note.path,
        $text: note.title || note.path,
        $link: {path: note.path, title: note.title},
        $tags: tags,
        $updated: note.updated,
        $mtime: note.updatedMs,
        $excerpt: note.excerpt,
        $fields: note.fields || {},
        $lists: note.lists || {},
        $frontmatter: note.fields || {},
        $infields: {},
        $linkTargets: note.links || [],
    };
    return attachMethods(row);
}

function taskRow(note: PropertyNote, task: PropertyTask): DcRow {
    const tags = Array.from(new Set([...(task.tags || []), ...(note.tags || [])].map(t => String(t).replace(/^#/, "").toLowerCase())));
    const row: DcRow = {
        $type: "task",
        $types: ["markdown", "list-item", "task"],
        $path: note.path,
        $file: note.path,
        $id: `${note.path}:${task.line}`,
        $title: note.title || note.path,
        $name: note.title || note.path,
        $text: task.text,
        $link: {path: note.path, title: note.title, line: task.line},
        $tags: tags,
        $completed: !!task.done,
        $line: task.line,
        $updated: note.updated,
        $mtime: note.updatedMs,
        $due: task.due,
        $scheduled: task.scheduled,
        $start: task.start,
        $priority: task.priority,
        $fields: note.fields || {},
        $lists: note.lists || {},
        $frontmatter: note.fields || {},
        $infields: {},
        $linkTargets: note.links || [],
        $page: note.path,
    };
    return attachMethods(row);
}

/** 构建 Datacore 行集合：页面 + 任务。 */
export function buildDatacoreRows(notes: PropertyNote[]): DcRow[] {
    const rows: DcRow[] = [];
    for (const note of notes || []) {
        if (note.path === undefined && note.title === undefined) continue;
        rows.push(pageRow(note));
        for (const task of note.tasks || []) rows.push(taskRow(note, task));
    }
    return rows;
}

/** 字段解析：$ 元数据 → 对象属性 → frontmatter/内联字段 → lists → 嵌套路径。 */
function resolveField(row: any, fieldRaw: string): any {
    if (row == null) return undefined;
    if (typeof row !== "object") return undefined;
    const raw = String(fieldRaw || "");
    if (!raw) return undefined;
    // 直接属性（含 $path 等）
    if (raw in row && !raw.startsWith("value")) return row[raw];
    const plain = raw.replace(/^\$/, "");
    if (plain in row && typeof row[plain] !== "function") return row[plain];
    const dollar = (row as any)[`$${plain}`];
    if (dollar !== undefined) return dollar;
    const fields = (row.$fields || row.$frontmatter || {}) as Record<string, any>;
    if (plain in fields) return fields[plain];
    const lists = (row.$lists || {}) as Record<string, any>;
    if (plain in lists) return lists[plain];
    if (plain.startsWith("$")) {
        const inner = plain.slice(1);
        if (inner in row) return row[inner];
    }
    // 嵌套路径 a.b.c
    if (raw.includes(".")) {
        const parts = raw.replace(/^\$/, "").split(".");
        let cur: any = row;
        for (const part of parts) {
            if (cur == null) return undefined;
            if (typeof cur !== "object") return undefined;
            cur = part in cur ? cur[part] : cur[part.replace(/^\$/, "")];
            if (cur === undefined && row.$fields && part in row.$fields) cur = row.$fields[part];
        }
        if (cur !== undefined) return cur;
    }
    // 日期 / 数字字段的字符串形式保留；其余 undefined
    return undefined;
}

/* -------------------------------------------------------------------------- */
/* 查询上下文（链接与父子索引）                                                 */
/* -------------------------------------------------------------------------- */

interface QueryContext {
    rows: DcRow[];
    pageLinks: Map<string, Set<string>>;
    linkedBy: Map<string, Set<string>>;
    pagesOf: Map<string, DcRow[]>;
}

function normalizeLinkKey(v: string): string {
    return String(v || "").trim().replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase();
}

function buildQueryContext(rows: DcRow[]): QueryContext {
    const pages = rows.filter(r => r.$type === "page");
    const byKey = new Map<string, string>();
    for (const p of pages) {
        const path = p.$path;
        const base = path.split("/").pop() || path;
        for (const k of [path, base, p.$title || ""]) {
            const nk = normalizeLinkKey(k);
            if (nk && !byKey.has(nk)) byKey.set(nk, path);
        }
    }
    const pageLinks = new Map<string, Set<string>>();
    const linkedBy = new Map<string, Set<string>>();
    for (const p of pages) {
        const set = new Set<string>();
        for (const target of p.$linkTargets || []) {
            const nk = normalizeLinkKey(String(target).split(/[#^]/)[0]);
            if (!nk) continue;
            const resolved = byKey.get(nk) || byKey.get(nk.split("/").pop() || "") || null;
            if (resolved && resolved !== p.$path) {
                set.add(resolved);
                if (!linkedBy.has(resolved)) linkedBy.set(resolved, new Set());
                linkedBy.get(resolved)!.add(p.$path);
            }
        }
        pageLinks.set(p.$path, set);
    }
    const pagesOf = new Map<string, DcRow[]>();
    for (const r of rows) {
        if (r.$type === "task") {
            if (!pagesOf.has(r.$path)) pagesOf.set(r.$path, []);
            pagesOf.get(r.$path)!.push(r);
        }
    }
    return {rows, pageLinks, linkedBy, pagesOf};
}

/* -------------------------------------------------------------------------- */
/* 词法分析                                                                    */
/* -------------------------------------------------------------------------- */

type TokType = "num" | "str" | "ident" | "tag" | "at" | "link" | "punc" | "eof";
interface Tok { t: TokType; v: string }

const PUNCS_2 = ["==", "!=", ">=", "<=", "&&", "||", "=>", "~="];
const PUNCS_1 = "=<>!+-*/%&|.()[]{},:?";

function tokenize(src: string): Tok[] {
    const out: Tok[] = [];
    const n = src.length;
    let i = 0;
    while (i < n) {
        const ch = src[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
        if (ch === "/" && src[i + 1] === "*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? n : end + 2; continue; }
        if (ch === "[" && src[i + 1] === "[") {
            const end = src.indexOf("]]", i + 2);
            if (end < 0) throw new Error("未闭合的 [[链接]]");
            out.push({t: "link", v: src.slice(i + 2, end).trim()});
            i = end + 2;
            continue;
        }
        if (ch === "\"" || ch === "'" || ch === "`") {
            const quote = ch;
            let s = "";
            i++;
            while (i < n && src[i] !== quote) {
                if (src[i] === "\\" && i + 1 < n) {
                    const nx = src[i + 1];
                    s += nx === "n" ? "\n" : nx === "t" ? "\t" : nx;
                    i += 2;
                } else {
                    s += src[i++];
                }
            }
            if (i >= n) throw new Error("未闭合的字符串");
            i++;
            out.push({t: "str", v: s});
            continue;
        }
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
            let j = i;
            while (j < n && /[0-9._]/.test(src[j])) j++;
            out.push({t: "num", v: src.slice(i, j)});
            i = j;
            continue;
        }
        if (ch === "#") {
            let j = i + 1;
            while (j < n && !/[\s()[\]{},=!<>+*/%&|]/.test(src[j])) j++;
            out.push({t: "tag", v: src.slice(i + 1, j).toLowerCase()});
            i = j;
            continue;
        }
        if (ch === "@") {
            let j = i + 1;
            while (j < n && /[\w$\-\u00C0-\uFFFF]/.test(src[j])) j++;
            out.push({t: "at", v: src.slice(i + 1, j).toLowerCase()});
            i = j;
            continue;
        }
        const two = src.slice(i, i + 2);
        if (PUNCS_2.includes(two)) { out.push({t: "punc", v: two}); i += 2; continue; }
        if (/[A-Za-z_$\u00C0-\uFFFF]/.test(ch)) {
            let j = i + 1;
            while (j < n && /[\w$\-\u00C0-\uFFFF]/.test(src[j])) j++;
            out.push({t: "ident", v: src.slice(i, j)});
            i = j;
            continue;
        }
        if (PUNCS_1.includes(ch)) { out.push({t: "punc", v: ch}); i++; continue; }
        out.push({t: "ident", v: ch});
        i++;
    }
    out.push({t: "eof", v: ""});
    return out;
}

/* -------------------------------------------------------------------------- */
/* 表达式与查询解析                                                            */
/* -------------------------------------------------------------------------- */

type RowPred = (row: DcRow, ctx: QueryContext) => boolean;

interface EvalEnv {
    row: any;
    vars: Record<string, any>;
    ctx: QueryContext;
}

type ExprFn = (env: EvalEnv) => any;

interface LambdaValue {
    __lambda: true;
    params: string[];
    body: ExprFn;
}

function isLambda(v: any): v is LambdaValue {
    return !!v && typeof v === "object" && v.__lambda === true;
}

function callLambda(fn: LambdaValue, args: any[], env: EvalEnv): any {
    const vars: Record<string, any> = {...env.vars};
    fn.params.forEach((p, i) => { vars[p] = args[i]; });
    return fn.body({row: env.row, vars, ctx: env.ctx});
}

function fieldOf(env: EvalEnv, name: string): any {
    if (Object.prototype.hasOwnProperty.call(env.vars, name)) return env.vars[name];
    if (env.row && name.startsWith("$") && name in env.row && typeof env.row[name] !== "function") return env.row[name];
    if (Object.prototype.hasOwnProperty.call(env.vars, name.replace(/^\$/, ""))) return env.vars[name.replace(/^\$/, "")];
    const d = evalShorthand(name);
    if (d && !name.startsWith("$")) {
        const fv = resolveField(env.row, name);
        if (fv === undefined) return d;
    }
    // 成员访问 row.foo
    if (env.row && typeof env.row === "object") {
        const direct = resolveField(env.row, name);
        if (direct !== undefined) return direct;
    }
    return undefined;
}

/** 函数库（语义对齐上游 expressions/functions.ts）。 */
const DCFUNCS: Record<string, (args: any[], env: EvalEnv) => any> = {
    lower: (a) => a[0] == null ? null : String(a[0]).toLowerCase(),
    upper: (a) => a[0] == null ? null : String(a[0]).toUpperCase(),
    replace: (a) => a[0] == null ? null : String(a[0]).split(String(a[1] ?? "")).join(String(a[2] ?? "")),
    regexreplace: (a) => {
        if (a[0] == null) return null;
        try { return String(a[0]).replace(new RegExp(String(a[1]), "g"), String(a[2] ?? "")); } catch { return String(a[0]); }
    },
    regextest: (a) => {
        if (a[0] == null || a[1] == null) return false;
        try { return new RegExp(String(a[0])).test(String(a[1])); } catch { return false; }
    },
    regexmatch: (a) => {
        if (a[0] == null || a[1] == null) return false;
        try {
            let pat = String(a[0]);
            if (!pat.startsWith("^") && !pat.endsWith("$")) pat = `^${pat}$`;
            return new RegExp(pat).test(String(a[1]));
        } catch { return false; }
    },
    split: (a) => {
        if (a[0] == null) return null;
        let sep = String(a[1] ?? "");
        const parts = sep === "" ? Array.from(String(a[0])) : String(a[0]).split(sep);
        return typeof a[2] === "number" ? parts.slice(0, a[2]) : parts;
    },
    startswith: (a) => a[0] != null && String(a[0]).startsWith(String(a[1] ?? "")),
    endswith: (a) => a[0] != null && String(a[0]).endsWith(String(a[1] ?? "")),
    padleft: (a) => a[0] == null ? null : String(a[0]).padStart(Number(a[1]) || 0, String(a[2] ?? " ")),
    padright: (a) => a[0] == null ? null : String(a[0]).padEnd(Number(a[1]) || 0, String(a[2] ?? " ")),
    substring: (a) => a[0] == null ? null : String(a[0]).substring(Number(a[1]) || 0, a[2] === undefined ? undefined : Number(a[2])),
    truncate: (a) => {
        if (a[0] == null) return null;
        const s = String(a[0]);
        const len = Number(a[1]) || 0;
        const suffix = String(a[2] ?? "");
        return s.length > len - suffix.length ? s.substring(0, Math.max(0, len - suffix.length)) + suffix : s;
    },
    length: (a) => {
        const v = a[0];
        if (v == null) return 0;
        if (typeof v === "string" || Array.isArray(v)) return v.length;
        if (isLinkLike(v)) return v.path.length;
        if (typeof v === "object") return Object.keys(v).length;
        return String(v).length;
    },
    contains: (a) => {
        const [hay, needle] = a;
        if (hay == null) return false;
        if (typeof hay === "string") return hay.includes(String(needle ?? ""));
        if (Array.isArray(hay)) return hay.some(e => valuesEqual(e, needle) || (typeof e === "string" && typeof needle === "string" && e === needle));
        if (isLinkLike(hay)) return valuesEqual(hay, needle);
        if (typeof hay === "object") return String(needle) in hay;
        return false;
    },
    icontains: (a) => {
        const [hay, needle] = a;
        if (hay == null) return false;
        const n = String(needle ?? "").toLocaleLowerCase();
        if (typeof hay === "string") return hay.toLocaleLowerCase().includes(n);
        if (Array.isArray(hay)) return hay.some(e => String(toText(e)).toLocaleLowerCase().includes(n));
        return false;
    },
    econtains: (a) => {
        const [hay, needle] = a;
        if (Array.isArray(hay)) return hay.some(e => valuesEqual(e, needle));
        return valuesEqual(hay, needle);
    },
    containsword: (a) => {
        if (a[0] == null) return false;
        const needle = String(a[1] ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        try { return new RegExp(`.*\\b${needle}\\b.*`, "i").test(String(a[0])); } catch { return false; }
    },
    reverse: (a) => {
        const v = a[0];
        if (v == null) return null;
        if (typeof v === "string") return Array.from(v).reverse().join("");
        if (Array.isArray(v)) return v.slice().reverse();
        return v;
    },
    sort: (a, env) => {
        const list = Array.isArray(a[0]) ? a[0].slice() : [];
        const key = a[1];
        const keyFn = (v: any) => typeof key === "function" ? key(v) : isLambda(key) ? callLambda(key, [v], env) : key !== undefined ? resolveField(v, String(key)) : v;
        return list.sort((x, y) => compareValues(keyFn(x), keyFn(y)));
    },
    flat: (a) => Array.isArray(a[0]) ? a[0].flat(typeof a[1] === "number" ? a[1] : 1) : a[0],
    join: (a) => Array.isArray(a[0]) ? a[0].map(toText).join(String(a[1] ?? ", ")) : toText(a[0]),
    sum: (a) => (Array.isArray(a[0]) ? a[0] : [a[0]]).reduce((s: number, v: any) => s + (Number(v) || 0), 0),
    product: (a) => (Array.isArray(a[0]) && a[0].length ? a[0] : [a[0]]).reduce((s: number, v: any) => s * (Number(v) || 0), 1),
    average: (a) => {
        const list = Array.isArray(a[0]) ? a[0] : [a[0]];
        return list.length ? list.reduce((s: number, v: any) => s + (Number(v) || 0), 0) / list.length : 0;
    },
    all: (a, env) => (Array.isArray(a[0]) ? a[0] : []).every((v: any, i: number) => isTruthy(applyFn(a[1], [v, i], env))),
    any: (a, env) => (Array.isArray(a[0]) ? a[0] : []).some((v: any, i: number) => isTruthy(applyFn(a[1], [v, i], env))),
    none: (a, env) => !(Array.isArray(a[0]) ? a[0] : []).some((v: any, i: number) => isTruthy(applyFn(a[1], [v, i], env))),
    filter: (a, env) => (Array.isArray(a[0]) ? a[0] : []).filter((v: any, i: number) => isTruthy(applyFn(a[1], [v, i], env))),
    map: (a, env) => (Array.isArray(a[0]) ? a[0] : []).map((v: any, i: number) => applyFn(a[1], [v, i], env)),
    reduce: (a, env) => {
        const list = Array.isArray(a[0]) ? a[0] : [];
        let acc = a[2];
        let start = 0;
        if (acc === undefined && list.length) { acc = list[0]; start = 1; }
        for (let i = start; i < list.length; i++) acc = applyFn(a[1], [acc, list[i], i], env);
        return acc;
    },
    nonnull: (a) => {
        if (a.length === 1 && Array.isArray(a[0])) return a[0].filter((v: any) => v != null);
        return a.filter(v => v != null);
    },
    extract: (a) => Array.isArray(a[0]) ? a[0].map((v: any) => resolveField(v, String(a[1]))) : resolveField(a[0], String(a[1])),
    default: (a) => a[0] == null ? a[1] : a[0],
    ldefault: (a) => a[0] == null ? a[1] : a[0],
    choice: (a) => isTruthy(a[0]) ? a[1] : a[2],
    list: (a) => a.slice(),
    link: (a) => ({path: String(a[0] ?? ""), subpath: a[1] ? String(a[1]).replace(/^#/, "") : undefined, display: a[2] ? String(a[2]) : undefined}),
    embed: (a) => {
        const l = linkOf(a[0]);
        return l ? `![[${l.path}${l.subpath ? "#" + l.subpath : ""}]]` : "";
    },
    date: (a) => parseDateValue(a[0]),
    dur: (a) => {
        const ms = parseDurationValue(a[0]);
        return ms == null ? null : {__durationMs: ms, ms};
    },
    dateformat: (a) => isDateLike(a[0]) ? formatDateValue(a[0], String(a[1] ?? "YYYY-MM-DD")) : null,
    localtime: (a) => a[0],
    number: (a) => {
        const v = a[0];
        if (v == null) return null;
        const n = Number(v);
        return Number.isNaN(n) ? null : n;
    },
    string: (a) => a[0] == null ? null : toText(a[0]),
    typeof: (a) => {
        const v = a[0];
        if (v == null) return "null";
        if (typeof v === "boolean") return "boolean";
        if (typeof v === "number") return "number";
        if (typeof v === "string") return "string";
        if (isDateLike(v)) return "date";
        if (Array.isArray(v)) return "array";
        if (isLinkLike(v)) return "link";
        if (v && typeof v === "object" && v.__durationMs != null) return "duration";
        return "object";
    },
    object: (a) => {
        const out: Record<string, any> = {};
        for (let i = 0; i + 1 < a.length; i += 2) out[String(a[i])] = a[i + 1];
        return out;
    },
    round: (a) => {
        const n = Number(a[0]);
        if (Number.isNaN(n)) return null;
        const d = Number(a[1]) || 0;
        const f = Math.pow(10, d);
        return Math.round(n * f) / f;
    },
    min: (a) => {
        const list = a.length === 1 && Array.isArray(a[0]) ? a[0] : a;
        return list.reduce((m: any, v: any) => (m === undefined || compareValues(v, m) < 0 ? v : m), undefined);
    },
    max: (a) => {
        const list = a.length === 1 && Array.isArray(a[0]) ? a[0] : a;
        return list.reduce((m: any, v: any) => (m === undefined || compareValues(v, m) > 0 ? v : m), undefined);
    },
    minby: (a, env) => {
        const list = Array.isArray(a[0]) ? a[0] : [];
        let best: any;
        let bestV: any;
        for (const item of list) {
            const v = applyFn(a[1], [item], env);
            if (best === undefined || compareValues(v, bestV) < 0) { best = item; bestV = v; }
        }
        return best;
    },
    maxby: (a, env) => {
        const list = Array.isArray(a[0]) ? a[0] : [];
        let best: any;
        let bestV: any;
        for (const item of list) {
            const v = applyFn(a[1], [item], env);
            if (best === undefined || compareValues(v, bestV) > 0) { best = item; bestV = v; }
        }
        return best;
    },
    meta: (a) => a[0],
};

function applyFn(fn: any, args: any[], env: EvalEnv): any {
    if (isLambda(fn)) return callLambda(fn, args, env);
    if (typeof fn === "function") return fn(...args);
    return fn;
}

class Parser {
    private pos = 0;

    constructor(private tokens: Tok[]) {}

    private peek(offset = 0): Tok {
        return this.tokens[Math.min(this.tokens.length - 1, this.pos + offset)];
    }

    private next(): Tok {
        return this.tokens[Math.min(this.tokens.length - 1, this.pos++)];
    }

    private matchPunc(v: string): boolean {
        const t = this.peek();
        if (t.t === "punc" && t.v === v) { this.pos++; return true; }
        return false;
    }

    private expectPunc(v: string): void {
        if (!this.matchPunc(v)) throw new Error(`需要 ${v}，得到：${this.peek().v || "结尾"}`);
    }

    private matchWord(word: string): boolean {
        const t = this.peek();
        if (t.t === "ident" && t.v.toLowerCase() === word) { this.pos++; return true; }
        return false;
    }

    /* ----------------------------- 查询解析 ----------------------------- */

    parseQuery(): RowPred {
        if (this.peek().t === "eof") throw new Error("查询为空");
        const pred = this.parseQueryOr();
        if (this.peek().t !== "eof") throw new Error(`无法解析：${this.peek().v}`);
        return pred;
    }

    private parseQueryOr(): RowPred {
        let left = this.parseQueryAnd();
        while (this.matchWord("or") || this.matchPunc("||") || this.matchPunc("|")) {
            const right = this.parseQueryAnd();
            const l = left;
            left = (row, ctx) => l(row, ctx) || right(row, ctx);
        }
        return left;
    }

    private queryAtomStarts(t: Tok): boolean {
        if (t.t === "eof") return false;
        if (t.t === "punc" && t.v === ")") return false;
        if (t.t === "punc" && (t.v === "||" || t.v === "|")) return false;
        if (t.t === "ident" && (t.v.toLowerCase() === "or")) return false;
        return true;
    }

    private parseQueryAnd(): RowPred {
        let left = this.parseQueryNot();
        while (true) {
            if (this.matchWord("and") || this.matchPunc("&&") || this.matchPunc("&")) {
                const right = this.parseQueryNot();
                const l = left;
                left = (row, ctx) => l(row, ctx) && right(row, ctx);
            } else if (this.queryAtomStarts(this.peek())) {
                const right = this.parseQueryNot();
                const l = left;
                left = (row, ctx) => l(row, ctx) && right(row, ctx);
            } else {
                break;
            }
        }
        return left;
    }

    private parseQueryNot(): RowPred {
        if (this.matchPunc("!") || this.matchWord("not")) {
            const inner = this.parseQueryNot();
            return (row, ctx) => !inner(row, ctx);
        }
        return this.parseQueryPrimary();
    }

    private parseQueryPrimary(): RowPred {
        const t = this.peek();
        if (t.t === "punc" && t.v === "(") {
            this.next();
            const inner = this.parseQueryOr();
            this.expectPunc(")");
            return inner;
        }
        if (t.t === "tag") {
            this.next();
            const tag = t.v;
            return (row) => row.$tags.some(x => {
                const s = String(x).toLowerCase();
                return s === tag || s.startsWith(`${tag}/`) || s.endsWith(`/${tag}`);
            });
        }
        if (t.t === "at") {
            this.next();
            const kind = t.v;
            if (kind === "page" || kind === "file" || kind === "markdown") return (row) => row.$type === "page";
            if (kind === "task" || kind === "list-item") return (row) => row.$type === "task";
            if (["section", "block", "list", "block-list", "codeblock", "quote", "canvas", "everything"].includes(kind)) return (row) => row.$type === "page";
            throw new Error(`不支持的对象类型：@${kind}`);
        }
        if (t.t === "link") {
            this.next();
            return this.makeLinkedPredicate(this.pageTargetPred(t.v), "incoming");
        }
        if (t.t === "ident") {
            const word = t.v.toLowerCase();
            if (word === "id" && this.peek(1).t === "punc" && this.peek(1).v === "(") {
                this.next(); this.next();
                const arg = this.next();
                if (arg.t !== "str" && arg.t !== "ident" && arg.t !== "num") throw new Error("id() 需要字符串参数");
                this.expectPunc(")");
                const val = arg.v;
                return (row) => row.$id === val || row.$path === val;
            }
            if (word === "path" || word === "epath") {
                if (this.peek(1).t === "punc" && this.peek(1).v === "(") {
                    this.next(); this.next();
                    const arg = this.next();
                    if (arg.t !== "str" && arg.t !== "ident" && arg.t !== "num") throw new Error(`${word}() 需要路径参数`);
                    this.expectPunc(")");
                    const exact = word === "epath";
                    const val = String(arg.v).replace(/^\/+|\/+$/g, "").toLowerCase();
                    return (row) => {
                        const p = String(row.$path || "").toLowerCase();
                        const dir = p.slice(0, Math.max(0, p.lastIndexOf("/")));
                        return exact ? (p === val || dir === val || p.startsWith(val + "/")) : (p.includes(val));
                    };
                }
            }
            if (word === "exists") {
                if (this.peek(1).t === "punc" && this.peek(1).v === "(") {
                    this.next(); this.next();
                    const arg = this.next();
                    if (arg.t !== "ident" && arg.t !== "str") throw new Error("exists() 需要字段名");
                    this.expectPunc(")");
                    const field = arg.v;
                    return (row) => {
                        const v = resolveField(row, field);
                        if (v == null) return false;
                        if (Array.isArray(v)) return v.length > 0;
                        return v !== "";
                    };
                }
            }
            if (word === "linksto" || word === "linkedfrom" || word === "connected") {
                if (this.peek(1).t === "punc" && this.peek(1).v === "(") {
                    this.next(); this.next();
                    const first = this.peek();
                    const second = this.peek(1);
                    let source: RowPred;
                    if (first.t === "link" && second.t === "punc" && second.v === ")") {
                        this.next();
                        source = this.pageTargetPred(first.v);
                    } else if (first.t === "str" && second.t === "punc" && second.v === ")") {
                        this.next();
                        source = this.pageTargetPred(first.v);
                    } else {
                        source = this.parseQueryOr();
                    }
                    this.expectPunc(")");
                    const dir = word === "linksto" ? "incoming" : word === "linkedfrom" ? "outgoing" : "both";
                    return this.makeLinkedPredicate(source, dir);
                }
            }
            if (word === "childof" || word === "subtree" || word === "parentof" || word === "supertree") {
                if (this.peek(1).t === "punc" && this.peek(1).v === "(") {
                    this.next(); this.next();
                    const inner = this.parseQueryOr();
                    this.expectPunc(")");
                    const inclusive = word === "subtree" || word === "supertree";
                    if (word === "childof" || word === "subtree") {
                        return (row, ctx) => {
                            const parents = ctx.rows.filter(r => r.$type === "page" && inner(r, ctx));
                            if (!parents.length) return false;
                            const parentPaths = new Set(parents.map(p => p.$path));
                            if (row.$type === "task") {
                                if (parentPaths.has(row.$path)) return true;
                                return inclusive && inner(row, ctx);
                            }
                            return inclusive && parentPaths.has(row.$path);
                        };
                    }
                    return (row, ctx) => {
                        if (row.$type !== "page") return inclusive && inner(row, ctx);
                        const tasks = ctx.pagesOf.get(row.$path) || [];
                        if (tasks.some(t => inner(t, ctx))) return true;
                        return inclusive && inner(row, ctx);
                    };
                }
            }
            if (word === "expr") {
                if (this.peek(1).t === "punc" && this.peek(1).v === "(") {
                    this.next(); this.next();
                    const expr = this.parseExpr(0);
                    this.expectPunc(")");
                    return (row, ctx) => isTruthy(expr({row, vars: {}, ctx}));
                }
            }
            // 原始表达式：标识符后紧跟运算符 / 成员 / 调用 / 索引
            const nt = this.peek(1);
            const looksExpr = nt.t === "punc" && ["=", "==", "!=", ">", "<", ">=", "<=", ".", "(", "[", "+", "-", "*", "/", "%", "~="].includes(nt.v);
            const isKeywordLit = ["true", "false", "null"].includes(word);
            if (looksExpr || isKeywordLit) {
                const expr = this.parseExpr(3);
                return (row, ctx) => isTruthy(expr({row, vars: {}, ctx}));
            }
            if (t.v.startsWith("$")) {
                this.next();
                return (row) => isTruthy(resolveField(row, t.v));
            }
            this.next();
            return (row) => this.textSearchPred(row, t.v);
        }
        if (t.t === "str" || t.t === "num") {
            const nt = this.peek(1);
            const looksExpr = nt.t === "punc" && ["=", "==", "!=", ">", "<", ">=", "<=", ".", "[", "+", "-", "*", "/", "%", "~="].includes(nt.v);
            if (looksExpr) {
                const expr = this.parseExpr(3);
                return (row, ctx) => isTruthy(expr({row, vars: {}, ctx}));
            }
            this.next();
            return (row) => this.textSearchPred(row, t.v);
        }
        if (t.t === "punc" && t.v === "-") {
            const expr = this.parseExpr(3);
            return (row, ctx) => isTruthy(expr({row, vars: {}, ctx}));
        }
        throw new Error(`此处需要条件，得到：${t.v || "结尾"}`);
    }

    private textSearchPred(row: DcRow, value: string): boolean {
        const needle = String(value).toLowerCase();
        if (!needle) return true;
        return row.$title.toLowerCase().includes(needle)
            || row.$text.toLowerCase().includes(needle)
            || row.$path.toLowerCase().includes(needle)
            || row.$tags.some(t => t.toLowerCase().includes(needle))
            || Object.values(row.$fields || {}).some(v => String(v).toLowerCase().includes(needle));
    }

    private pageTargetPred(targetRaw: string): RowPred {
        const raw = String(targetRaw || "").split("|")[0].split("#")[0].trim().replace(/\.md$/i, "").toLowerCase();
        return (row) => {
            if (row.$type !== "page") return false;
            const p = String(row.$path || "").toLowerCase().replace(/\.md$/i, "");
            const t = String(row.$title || "").toLowerCase();
            const base = p.split("/").pop() || "";
            return p === raw || t === raw || base === raw || p.endsWith("/" + raw);
        };
    }

    private makeLinkedPredicate(source: RowPred, dir: "incoming" | "outgoing" | "both"): RowPred {
        return (row, ctx) => {
            const matched = ctx.rows.filter(r => source(r, ctx));
            const paths = new Set<string>();
            for (const m of matched) {
                if (m.$type === "page") paths.add(m.$path);
                else if (dir !== "outgoing") paths.add(m.$path);
            }
            if (!paths.size) return false;
            if (dir === "incoming") {
                // 指向上面的页面：row 所在页面链接到某个匹配页面
                if (paths.has(row.$path)) return false;
                const links = ctx.pageLinks.get(row.$path);
                if (!links) return false;
                for (const t of links) if (paths.has(t)) return true;
                return false;
            }
            if (dir === "outgoing") {
                // 匹配页面所链接到的页面
                for (const p of matched) {
                    if (p.$type !== "page") continue;
                    if (ctx.pageLinks.get(p.$path)?.has(row.$path)) return true;
                }
                return false;
            }
            for (const t of ctx.pageLinks.get(row.$path) || []) if (paths.has(t)) return true;
            for (const m of matched) {
                if (m.$type === "page" && ctx.pageLinks.get(m.$path)?.has(row.$path)) return true;
            }
            return false;
        };
    }

    /* ----------------------------- 表达式解析 ----------------------------- */

    parseExpr(minPrec: number): ExprFn {
        let left = this.parseUnary();
        while (true) {
            const t = this.peek();
            const opInfo = this.binaryOp(t);
            if (!opInfo || opInfo.prec < minPrec) break;
            this.next();
            const right = this.parseExpr(opInfo.prec + 1);
            left = this.makeBinary(opInfo.op, left, right);
        }
        return left;
    }

    private binaryOp(t: Tok): {op: string; prec: number} | null {
        if (t.t === "ident") {
            const w = t.v.toLowerCase();
            if (w === "or") return {op: "||", prec: 1};
            if (w === "and") return {op: "&&", prec: 2};
            return null;
        }
        if (t.t !== "punc") return null;
        switch (t.v) {
            case "||": case "|": return {op: "||", prec: 1};
            case "&&": case "&": return {op: "&&", prec: 2};
            case "=": case "==": case "!=": case ">": case "<": case ">=": case "<=": case "~=": return {op: t.v === "==" ? "=" : t.v, prec: 3};
            case "+": case "-": return {op: t.v, prec: 4};
            case "*": case "/": case "%": return {op: t.v, prec: 5};
            default: return null;
        }
    }

    private makeBinary(op: string, a: ExprFn, b: ExprFn): ExprFn {
        return (env) => {
            if (op === "&&") return isTruthy(a(env)) && isTruthy(b(env));
            if (op === "||") return isTruthy(a(env)) || isTruthy(b(env));
            const av = a(env);
            const bv = b(env);
            switch (op) {
                case "=": return valuesEqual(av, bv);
                case "!=": return !valuesEqual(av, bv);
                case "~=": return toText(av).toLowerCase().includes(toText(bv).toLowerCase());
                case ">": return compareValues(av, bv) > 0;
                case "<": return compareValues(av, bv) < 0;
                case ">=": return compareValues(av, bv) >= 0;
                case "<=": return compareValues(av, bv) <= 0;
                case "+": {
                    if (typeof av === "string" || typeof bv === "string") return toText(av) + toText(bv);
                    if (isDateLike(av)) {
                        const ms = isDateLike(bv) ? bv.getTime() : (typeof bv === "object" && bv && bv.__durationMs) ? bv.__durationMs : Number(bv) || 0;
                        return new Date(av.getTime() + ms);
                    }
                    if (Array.isArray(av) || Array.isArray(bv)) return [...(Array.isArray(av) ? av : [av]), ...(Array.isArray(bv) ? bv : [bv])];
                    return (Number(av) || 0) + (Number(bv) || 0);
                }
                case "-": {
                    if (isDateLike(av) && isDateLike(bv)) return Math.round((av.getTime() - bv.getTime()) / 86400000);
                    if (isDateLike(av)) {
                        const ms = isDateLike(bv) ? bv.getTime() : (typeof bv === "object" && bv && bv.__durationMs) ? bv.__durationMs : Number(bv) || 0;
                        return new Date(av.getTime() - ms);
                    }
                    return (Number(av) || 0) - (Number(bv) || 0);
                }
                case "*": return (Number(av) || 0) * (Number(bv) || 0);
                case "/": return (Number(bv) || 0) === 0 ? null : (Number(av) || 0) / (Number(bv) || 0);
                case "%": return (Number(bv) || 0) === 0 ? null : (Number(av) || 0) % (Number(bv) || 0);
                default: return null;
            }
        };
    }

    private parseUnary(): ExprFn {
        if (this.matchPunc("!") || this.matchWord("not")) {
            const inner = this.parseUnary();
            return (env) => !isTruthy(inner(env));
        }
        if (this.matchPunc("-")) {
            const inner = this.parseUnary();
            return (env) => -(Number(inner(env)) || 0);
        }
        return this.parsePostfix();
    }

    private parsePostfix(): ExprFn {
        let base = this.parsePrimaryExpr();
        while (true) {
            if (this.matchPunc(".")) {
                const t = this.next();
                if (t.t !== "ident") throw new Error("成员访问需要属性名");
                const name = t.v;
                if (this.peek().t === "punc" && this.peek().v === "(") {
                    const args = this.parseCallArgs();
                    const obj = base;
                    base = (env) => {
                        const recv = obj(env);
                        return this.callMethod(recv, name, args, env);
                    };
                } else {
                    const obj = base;
                    base = (env) => {
                        const recv = obj(env);
                        if (recv == null) return undefined;
                        if (typeof recv === "string") {
                            if (name === "length") return recv.length;
                            if (name === "toLowerCase") return recv.toLowerCase();
                            if (name === "toUpperCase") return recv.toUpperCase();
                            if (name === "trim") return recv.trim();
                        }
                        if (Array.isArray(recv)) {
                            if (name === "length") return recv.length;
                        }
                        if (isDateLike(recv)) {
                            if (name === "year") return recv.getFullYear();
                            if (name === "month") return recv.getMonth() + 1;
                            if (name === "day") return recv.getDate();
                        }
                        if (typeof recv === "object") {
                            if (name in recv) {
                                const v = recv[name];
                                return typeof v === "function" ? v.bind(recv) : v;
                            }
                            return resolveField(recv, name);
                        }
                        return undefined;
                    };
                }
                continue;
            }
            if (this.peek().t === "punc" && this.peek().v === "[") {
                this.next();
                const idx = this.parseExpr(0);
                this.expectPunc("]");
                const obj = base;
                base = (env) => {
                    const recv = obj(env);
                    if (recv == null) return undefined;
                    return recv[idx(env)];
                };
                continue;
            }
            if (this.peek().t === "punc" && this.peek().v === "(") {
                // 以值为函数的调用
                const args = this.parseCallArgs();
                const fnExpr = base;
                base = (env) => applyFn(fnExpr(env), args.map(a => a(env)), env);
                continue;
            }
            break;
        }
        return base;
    }

    private parseCallArgs(): ExprFn[] {
        this.expectPunc("(");
        const args: ExprFn[] = [];
        if (!this.matchPunc(")")) {
            while (true) {
                args.push(this.parseExpr(0));
                if (this.matchPunc(",")) continue;
                this.expectPunc(")");
                break;
            }
        }
        return args;
    }

    private callMethod(recv: any, name: string, args: ExprFn[], env: EvalEnv): any {
        const argv = args.map(a => a(env));
        if (recv == null) return undefined;
        if (recv instanceof DataArrayImpl) {
            const m = (recv as any)[name];
            if (typeof m === "function") return m.apply(recv, argv);
            return undefined;
        }
        if (typeof recv === "string") {
            switch (name) {
                case "contains": return recv.includes(String(argv[0] ?? ""));
                case "icontains": return recv.toLowerCase().includes(String(argv[0] ?? "").toLowerCase());
                case "startsWith": case "startswith": return recv.startsWith(String(argv[0] ?? ""));
                case "endsWith": case "endswith": return recv.endsWith(String(argv[0] ?? ""));
                case "lower": case "toLowerCase": return recv.toLowerCase();
                case "upper": case "toUpperCase": return recv.toUpperCase();
                case "split": return recv.split(String(argv[0] ?? ""));
                case "replace": return recv.split(String(argv[0] ?? "")).join(String(argv[1] ?? ""));
                case "trim": return recv.trim();
                case "substring": return recv.substring(Number(argv[0]) || 0, argv[1] === undefined ? undefined : Number(argv[1]));
                case "length": return recv.length;
                default: return undefined;
            }
        }
        if (Array.isArray(recv)) {
            switch (name) {
                case "contains": return recv.some(v => valuesEqual(v, argv[0]));
                case "includes": return recv.some(v => valuesEqual(v, argv[0]));
                case "length": return recv.length;
                case "join": return recv.map(toText).join(String(argv[0] ?? ", "));
                case "filter": return recv.filter((v, i) => isTruthy(applyFn(argv[0], [v, i], env)));
                case "map": return recv.map((v, i) => applyFn(argv[0], [v, i], env));
                case "some": return recv.some((v, i) => isTruthy(applyFn(argv[0], [v, i], env)));
                case "every": return recv.every((v, i) => isTruthy(applyFn(argv[0], [v, i], env)));
                case "first": return recv[0];
                case "last": return recv[recv.length - 1];
                default: return undefined;
            }
        }
        if (isDateLike(recv)) {
            switch (name) {
                case "format": return formatDateValue(recv, String(argv[0] ?? "YYYY-MM-DD"));
                case "toFormat": return formatDateValue(recv, String(argv[0] ?? "YYYY-MM-DD"));
                case "toMillis": return recv.getTime();
                default: return undefined;
            }
        }
        if (isLinkLike(recv)) {
            if (name === "path") return recv.path;
            if (name === "display") return recv.display || recv.title || recv.path;
            if (name === "subpath") return recv.subpath;
            if (name === "toString") return recv.path;
        }
        if (typeof recv === "object") {
            const v = recv[name];
            if (typeof v === "function") return v.apply(recv, argv);
            if (typeof recv.value === "function") {
                const fv = recv.value(name);
                if (fv !== undefined) return fv;
            }
            return v !== undefined ? v : resolveField(recv, name);
        }
        return undefined;
    }

    private parsePrimaryExpr(): ExprFn {
        const t = this.peek();
        if (t.t === "num") { this.next(); const n = Number(t.v.replace(/_/g, "")); return () => n; }
        if (t.t === "str") { this.next(); return () => t.v; }
        if (t.t === "tag") { this.next(); return () => t.v; }
        if (t.t === "link") {
            this.next();
            const inner = t.v;
            return () => {
                const [pathPart, display] = inner.split("|");
                const [pathRaw, sub] = pathPart.split("#");
                return {path: pathRaw.trim(), subpath: sub ? sub.trim() : undefined, display: display ? display.trim() : undefined};
            };
        }
        if (t.t === "punc" && t.v === "(") {
            // 可能是 lambda: (a, b) => expr
            const save = this.pos;
            const lambda = this.tryParseLambda();
            if (lambda) return lambda;
            this.pos = save;
            this.next();
            const inner = this.parseExpr(0);
            this.expectPunc(")");
            return inner;
        }
        if (t.t === "punc" && t.v === "[") {
            this.next();
            const items: ExprFn[] = [];
            if (!this.matchPunc("]")) {
                while (true) {
                    items.push(this.parseExpr(0));
                    if (this.matchPunc(",")) {
                        if (this.matchPunc("]")) break;
                        continue;
                    }
                    this.expectPunc("]");
                    break;
                }
            }
            return (env) => items.map(i => i(env));
        }
        if (t.t === "punc" && t.v === "{") {
            this.next();
            const pairs: Array<[string, ExprFn]> = [];
            if (!this.matchPunc("}")) {
                while (true) {
                    const k = this.next();
                    if (k.t !== "ident" && k.t !== "str") throw new Error("对象字面量需要键名");
                    this.expectPunc(":");
                    pairs.push([k.v, this.parseExpr(0)]);
                    if (this.matchPunc(",")) continue;
                    this.expectPunc("}");
                    break;
                }
            }
            return (env) => {
                const out: Record<string, any> = {};
                for (const [k, v] of pairs) out[k] = v(env);
                return out;
            };
        }
        if (t.t === "ident") {
            const w = t.v.toLowerCase();
            if (w === "true") { this.next(); return () => true; }
            if (w === "false") { this.next(); return () => false; }
            if (w === "null") { this.next(); return () => null; }
            // 单个参数 lambda: x => expr
            if (this.peek(1).t === "punc" && this.peek(1).v === "=>") {
                this.next(); this.next();
                const body = this.parseExpr(0);
                const param = t.v;
                const lambda: LambdaValue = {__lambda: true, params: [param], body: (env) => body({row: env.row, vars: {...env.vars}, ctx: env.ctx})};
                const paramName = param;
                const bodyExpr = body;
                return (env) => ({__lambda: true, params: [paramName], body: bodyExpr} as LambdaValue);
            }
            // 函数调用 name(...)
            if (this.peek(1).t === "punc" && this.peek(1).v === "(") {
                const name = t.v;
                const lower = w;
                this.next();
                const args = this.parseCallArgs();
                return (env) => {
                    const fn = DCFUNCS[lower] || DCFUNCS[name];
                    if (!fn) throw new Error(`未知函数：${name}`);
                    return fn(args.map(a => a(env)), env);
                };
            }
            this.next();
            const name = t.v;
            return (env) => fieldOf(env, name);
        }
        throw new Error(`无法解析表达式：${t.v || "结尾"}`);
    }

    private tryParseLambda(): ExprFn | null {
        const save = this.pos;
        this.expectPunc("(");
        const params: string[] = [];
        if (!this.matchPunc(")")) {
            while (true) {
                const t = this.next();
                if (t.t !== "ident") { this.pos = save; return null; }
                params.push(t.v);
                if (this.matchPunc(",")) continue;
                if (this.matchPunc(")")) break;
                this.pos = save;
                return null;
            }
        }
        if (!this.matchPunc("=>")) { this.pos = save; return null; }
        const body = this.parseExpr(0);
        return () => ({__lambda: true, params, body} as LambdaValue);
    }
}

export function runDatacoreQuery(query: string, notes: PropertyNote[]): DatacoreQueryResult {
    try {
        const tokens = tokenize(String(query || ""));
        const parser = new Parser(tokens);
        const pred = parser.parseQuery();
        const rows = buildDatacoreRows(notes);
        const ctx = buildQueryContext(rows);
        return {rows: rows.filter(r => pred(r, ctx))};
    } catch (e) {
        return {rows: [], error: (e as Error)?.message || String(e)};
    }
}

/* -------------------------------------------------------------------------- */
/* DataArray（对齐上游 api/data-array.ts 的链式方法，Proxy 字段 swizzle）        */
/* -------------------------------------------------------------------------- */

function toFn<T = any>(spec: any, value?: any, hasValue = false): (v: any, i?: number) => any {
    if (typeof spec === "function") return (v, i) => spec(v, i);
    if (typeof spec === "string") {
        if (hasValue) return (v) => valuesEqual(resolveField(v, spec), value);
        return (v) => isTruthy(resolveField(v, spec));
    }
    if (hasValue) return (v) => valuesEqual(v, value);
    return (v) => isTruthy(v);
}

class DataArrayImpl {
    constructor(public values: any[]) {}

    lwrap(items: any[]): DataArrayImpl {
        return new DataArrayImpl(items);
    }

    get length(): number { return this.values.length; }

    where(predicate: any, value?: any): DataArrayImpl {
        const fn = toFn(predicate, value, arguments.length > 1);
        return this.lwrap(this.values.filter((v, i) => isTruthy(fn(v, i))));
    }

    filter(predicate: any, value?: any): DataArrayImpl {
        return this.where(predicate, value);
    }

    map(f: any): DataArrayImpl {
        const fn = toFn(f, undefined, false);
        return this.lwrap(this.values.map((v, i) => fn(v, i)));
    }

    flatMap(f: any): DataArrayImpl {
        const fn = toFn(f, undefined, false);
        const out: any[] = [];
        this.values.forEach((v, i) => {
            const r = fn(v, i);
            if (Array.isArray(r)) out.push(...r);
            else if (r != null) out.push(r);
        });
        return this.lwrap(out);
    }

    mutate(f: any): DataArrayImpl {
        const fn = toFn(f, undefined, false);
        this.values.forEach((v, i) => fn(v, i));
        return this;
    }

    limit(count: number): DataArrayImpl {
        return this.lwrap(this.values.slice(0, Math.max(0, count)));
    }

    slice(start?: number, end?: number): DataArrayImpl {
        return this.lwrap(this.values.slice(start, end));
    }

    concat(other: any): DataArrayImpl {
        const arr = other instanceof DataArrayImpl ? other.values : (other && typeof other[Symbol.iterator] === "function" ? Array.from(other) : [other]);
        return this.lwrap(this.values.concat(arr));
    }

    indexOf(element: any, fromIndex = 0): number {
        for (let i = fromIndex; i < this.values.length; i++) if (compareValues(this.values[i], element) === 0) return i;
        return -1;
    }

    find(pred: any, value?: any): any {
        const fn = toFn(pred, value, arguments.length > 1);
        const idx = this.values.findIndex((v, i) => isTruthy(fn(v, i)));
        return idx < 0 ? undefined : this.values[idx];
    }

    findIndex(pred: any, fromIndex = 0): number {
        const fn = toFn(pred);
        for (let i = fromIndex; i < this.values.length; i++) if (isTruthy(fn(this.values[i], i))) return i;
        return -1;
    }

    includes(element: any): boolean {
        return this.indexOf(element) >= 0;
    }

    join(sep = ", "): string {
        return this.values.map(toText).join(sep);
    }

    sort(keyOrDir?: any, dirMaybe?: any): DataArrayImpl {
        let key: any = undefined;
        let direction: "asc" | "desc" = "asc";
        let comparator: any = null;
        const isDir = (v: any) => v === "asc" || v === "ascending" || v === "desc" || v === "descending";
        if (typeof keyOrDir === "string" && isDir(keyOrDir)) {
            direction = String(keyOrDir).startsWith("desc") ? "desc" : "asc";
        } else if (typeof keyOrDir === "function" && typeof dirMaybe === "function") {
            comparator = (a: any, b: any) => Number(keyOrDir(a, b)) || 0;
        } else {
            key = keyOrDir;
            if (isDir(dirMaybe)) direction = String(dirMaybe).startsWith("desc") ? "desc" : "asc";
        }
        const copy = this.values.slice();
        const keyFn = (v: any) => {
            if (key === undefined) return v;
            if (typeof key === "function") return key(v);
            if (typeof key === "string") return resolveField(v, key);
            return v;
        };
        copy.sort((a, b) => comparator ? comparator(a, b) : compareValues(keyFn(a), keyFn(b)) * (direction === "desc" ? -1 : 1));
        return this.lwrap(copy);
    }

    sortInPlace(keyOrDir?: any, dir?: any): DataArrayImpl {
        const sorted = this.sort(keyOrDir, dir).values;
        this.values.length = 0;
        this.values.push(...sorted);
        return this;
    }

    groupBy(key: any): DataArrayImpl {
        const keyFn = typeof key === "function" ? key : (v: any) => resolveField(v, String(key));
        const map = new Map<string, {key: any; rows: any[]}>();
        for (const v of this.values) {
            const k = keyFn(v);
            const mapKey = typeof k === "string" ? k : toText(k);
            if (!map.has(mapKey)) map.set(mapKey, {key: k, rows: []});
            map.get(mapKey)!.rows.push(v);
        }
        return this.lwrap(Array.from(map.values()).map(g => ({key: g.key, rows: this.lwrap(g.rows)})));
    }

    groupIn(key: any): Record<string, DataArrayImpl> {
        const out: Record<string, DataArrayImpl> = {};
        for (const g of this.groupBy(key).values) {
            out[typeof g.key === "string" ? g.key : toText(g.key)] = g.rows;
        }
        return out;
    }

    distinct(key?: any): DataArrayImpl {
        const keyFn = key === undefined ? (v: any) => v : typeof key === "function" ? key : (v: any) => resolveField(v, String(key));
        const seen = new Set<string>();
        const out: any[] = [];
        for (const v of this.values) {
            const k = toText(keyFn(v));
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(v);
        }
        return this.lwrap(out);
    }

    every(pred: any, value?: any): boolean {
        const fn = toFn(pred, value, arguments.length > 1);
        return this.values.every((v, i) => isTruthy(fn(v, i)));
    }

    some(pred: any, value?: any): boolean {
        const fn = toFn(pred, value, arguments.length > 1);
        return this.values.some((v, i) => isTruthy(fn(v, i)));
    }

    none(pred: any, value?: any): boolean {
        const fn = toFn(pred, value, arguments.length > 1);
        return !this.values.some((v, i) => isTruthy(fn(v, i)));
    }

    first(): any { return this.values.length ? this.values[0] : undefined; }

    last(): any { return this.values.length ? this.values[this.values.length - 1] : undefined; }

    to(key: string): DataArrayImpl {
        const out: any[] = [];
        for (const child of this.values) {
            const val = resolveField(child, key);
            if (Array.isArray(val)) out.push(...val);
            else if (val !== undefined) out.push(val);
        }
        return this.lwrap(out);
    }

    into(key: string): DataArrayImpl {
        return this.lwrap(this.values.map(child => resolveField(child, key)));
    }

    expand(key: string): DataArrayImpl {
        const out: any[] = [];
        const queue: any[] = this.values.slice();
        while (queue.length) {
            const cur = queue.shift();
            out.push(cur);
            const children = resolveField(cur, key);
            if (Array.isArray(children)) queue.push(...children);
        }
        return this.lwrap(out);
    }

    forEach(f: any): void {
        this.values.forEach((v, i) => f(v, i));
    }

    array(): any[] { return this.values.slice(); }

    toString(): string { return this.values.toString(); }

    [Symbol.iterator](): Iterator<any> { return this.values[Symbol.iterator](); }
}

export type DataArray<T = any> = DataArrayImpl & Record<string, any> & {[index: number]: T};

export function createDataArray<T = any>(items: Iterable<T> | any[] = []): DataArray<T> {
    const arr = Array.from(items || []);
    const impl = new DataArrayImpl(arr);
    return new Proxy(impl, {
        get(target, prop, receiver) {
            if (prop === "values") return target.values;
            if (prop === "length") return target.values.length;
            if (prop === Symbol.iterator) return () => target.values[Symbol.iterator]();
            if (prop === "toString") return () => target.values.toString();
            if (prop === "toJSON") return () => target.values;
            if (prop === "then") return undefined;
            if (typeof prop === "string" && /^\d+$/.test(prop)) return target.values[Number(prop)];
            if (prop in target) {
                const v = (target as any)[prop];
                return typeof v === "function" ? v.bind(target) : v;
            }
            if (typeof prop === "symbol") return (target as any)[prop];
            // 字段 swizzle：pages.$title → DataArray
            const values: any[] = [];
            for (const item of target.values) {
                const v = resolveField(item, prop);
                if (Array.isArray(v)) values.push(...v);
                else if (v !== undefined) values.push(v);
            }
            return createDataArray(values);
        },
        has(target, prop) {
            return prop in target || typeof prop === "string";
        },
    }) as unknown as DataArray<T>;
}

/* -------------------------------------------------------------------------- */
/* HTML 渲染                                                                   */
/* -------------------------------------------------------------------------- */

export function dcLinkHTML(link: DcLink | string | null | undefined, label?: string): string {
    if (!link) return "";
    const path = typeof link === "string" ? link : link.path;
    if (!path) return "";
    const title = label || (typeof link === "string" ? path : (link.display || link.title || path));
    const line = typeof link === "string" ? 0 : (link.line || 0);
    return `<a href="#" class="syfe-dc-link" data-extra-action="datacore-open" data-path="${escAttr(path)}" data-line="${line || ""}">${esc(title)}</a>`;
}

function rowArray(rows: any): DcRow[] {
    if (!rows) return [];
    if (rows instanceof DataArrayImpl) return rows.values;
    if (Array.isArray(rows)) return rows;
    if (typeof rows[Symbol.iterator] === "function") return Array.from(rows);
    return [];
}

export function dcListHTML(rowsIn: any, opts: {renderer?: (row: DcRow) => any; paging?: number | false; type?: "unordered" | "ordered" | "block"} = {}): string {
    const rows = rowArray(rowsIn);
    if (!rows.length) return `<div class="syfe-start__dash-empty">Datacore 查询没有匹配项</div>`;
    const limit = typeof opts.paging === "number" && opts.paging > 0 ? opts.paging : rows.length;
    const view = rows.slice(0, limit);
    const items = view.map(row => {
        let html = "";
        if (typeof opts.renderer === "function") {
            try {
                const out = opts.renderer(row);
                html = out == null ? "" : typeof out === "string" ? out : renderVNode(out);
            } catch { html = ""; }
        }
        if (!html) {
            html = row.$type === "task"
                ? `<span class="syfe-dc-badge">${row.$completed ? "☑" : "☐"}</span><span>${esc(row.$text)}</span><span class="syfe-dc-src">${esc(row.$title)}</span>`
                : `<span class="syfe-dc-badge">页</span><span>${esc(row.$title)}</span><span class="syfe-dc-src">${esc(row.$path)}</span>`;
        }
        return `<div class="syfe-dc-list-row" data-extra-action="datacore-open" data-path="${escAttr(row.$link.path)}" data-line="${row.$link.line || ""}">${html}</div>`;
    }).join("");
    const more = rows.length > view.length ? `<div class="syfe-start__dash-empty">共 ${rows.length} 条，显示前 ${view.length} 条</div>` : "";
    if (opts.type === "ordered") return `<ol class="syfe-dc-list">${items}</ol>${more}`;
    return `<div class="syfe-dc-list">${items}</div>${more}`;
}

interface DcColumn {
    id?: string;
    title?: string;
    label?: string;
    value?: (row: DcRow) => any;
    render?: (row: DcRow) => any;
    width?: string | number;
}

function columnValue(row: DcRow, col: DcColumn | string): any {
    if (typeof col === "string") return resolveField(row, col);
    if (typeof col.value === "function") return col.value(row);
    if (typeof col.render === "function") return col.render(row);
    return resolveField(row, col.id || col.title || "");
}

function dcTableHTML(rowsIn: any, columns?: Array<DcColumn | string>, paging?: number | false): string {
    const rows = rowArray(rowsIn);
    if (!rows.length) return `<div class="syfe-start__dash-empty">没有匹配项</div>`;
    const cols: Array<DcColumn | string> = columns?.length ? columns : ["$title", "$path", "$tags"];
    const limit = typeof paging === "number" && paging > 0 ? paging : 100;
    const view = rows.slice(0, limit);
    const head = cols.map(c => `<th>${esc(typeof c === "string" ? c.replace(/^\$/, "") : (c.title || c.label || c.id || ""))}</th>`).join("");
    const body = view.map(row => `<tr>${cols.map(c => {
        const v = columnValue(row, c);
        const key = typeof c === "string" ? c.replace(/^\$/, "") : (c.id || "");
        let html: string;
        if (isLinkLike(v)) html = dcLinkHTML(v);
        else if (v && typeof v === "object" && (v as any).__vnode) html = renderVNode(v);
        else if (Array.isArray(v)) html = esc(v.map(toText).join(", "));
        else if (typeof c !== "string" && typeof c.render === "function" && typeof v === "string" && /<[a-z][\s\S]*>/i.test(v)) html = v;
        else html = esc(toText(v));
        if (["$title", "title", "$text", "text"].includes(key) && !isLinkLike(v)) html = dcLinkHTML(row.$link, toText(v));
        return `<td>${html}</td>`;
    }).join("")}</tr>`).join("");
    const more = rows.length > view.length ? `<div class="syfe-start__dash-empty">共 ${rows.length} 条，显示前 ${view.length} 条</div>` : "";
    return `<table class="syfe-dc-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

/* -------------------------------------------------------------------------- */
/* JSX 转译与 vnode 渲染                                                       */
/* -------------------------------------------------------------------------- */

export interface VNode {
    __vnode: true;
    tag: any;
    props: Record<string, any>;
    children: any[];
}

export function __h(tag: any, props: Record<string, any> | null, ...children: any[]): VNode {
    const flat: any[] = [];
    const push = (c: any) => {
        if (Array.isArray(c)) c.forEach(push);
        else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
    };
    children.forEach(push);
    return {__vnode: true, tag, props: props || {}, children: flat};
}

export const __Fragment = "__Fragment";

const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link", "area", "base", "col", "embed", "source", "track", "wbr"]);

function styleObjectToCss(style: Record<string, any>): string {
    return Object.keys(style || {}).map(k => {
        const prop = k.startsWith("--") ? k : k.replace(/[A-Z]/g, m => "-" + m.toLowerCase());
        const val = style[k];
        return `${prop}:${typeof val === "number" && !["opacity", "zIndex", "fontWeight", "lineHeight", "flex"].includes(k) ? val + "px" : val}`;
    }).join(";");
}

/** vnode → HTML：函数组件返回 HTML 字符串（原样插入）或 vnode。 */
export function renderVNode(v: any): string {
    if (v === null || v === undefined || v === false || v === true) return "";
    if (typeof v === "string") return esc(v);
    if (typeof v === "number") return esc(String(v));
    if (isDateLike(v)) return esc(formatDateValue(v, "YYYY-MM-DD"));
    if (isLinkLike(v)) return dcLinkHTML(v);
    if (Array.isArray(v)) return v.map(renderVNode).join("");
    if (v instanceof DataArrayImpl) {
        const arr = v.values;
        if (arr.length && arr.every((x: any) => x && typeof x === "object" && "$path" in x && "$type" in x)) return dcListHTML(arr);
        return arr.map(renderVNode).join("");
    }
    if (typeof v === "function") {
        try { return renderComponentOutput(v({children: []})); } catch { return ""; }
    }
    if (typeof v !== "object" || !(v as any).__vnode) return esc(toText(v));
    const node = v as VNode;
    if (node.tag === __Fragment) return node.children.map(renderVNode).join("");
    if (typeof node.tag === "function") {
        const props = {...node.props, children: node.children};
        try { return renderComponentOutput(node.tag(props)); } catch (e) { return `<span class="syfe-dc-error">${esc((e as Error)?.message || e)}</span>`; }
    }
    if (node.tag === "__raw") return String(node.props?.html ?? "");
    const tag = String(node.tag || "div");
    if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(tag)) return node.children.map(renderVNode).join("");
    const attrs: string[] = [];
    let innerHTML: string | null = null;
    for (const [k, raw] of Object.entries(node.props || {})) {
        if (k === "children" || k === "key" || k === "ref" || k === "__source") continue;
        if (k === "dangerouslySetInnerHTML") {
            if (raw && typeof raw === "object" && "__html" in raw) innerHTML = String(raw.__html);
            continue;
        }
        if (/^on[A-Z]/.test(k)) continue;
        if (raw === false || raw === null || raw === undefined) continue;
        let name = k;
        if (name === "className") name = "class";
        else if (name === "htmlFor") name = "for";
        else if (name === "tabIndex") name = "tabindex";
        else if (name === "readOnly") name = "readonly";
        else if (name === "checked" || name === "disabled" || name === "selected") { /* boolean attrs */ }
        if (name === "style" && raw && typeof raw === "object") {
            attrs.push(`style="${escAttr(styleObjectToCss(raw))}"`);
            continue;
        }
        if (raw === true) { attrs.push(name); continue; }
        attrs.push(`${name}="${escAttr(raw)}"`);
    }
    const attrStr = attrs.length ? " " + attrs.join(" ") : "";
    if (VOID_TAGS.has(tag.toLowerCase())) return `<${tag}${attrStr}>`;
    const inner = innerHTML !== null ? innerHTML : node.children.map(renderVNode).join("");
    return `<${tag}${attrStr}>${inner}</${tag}>`;
}

function renderComponentOutput(out: any): string {
    if (typeof out === "string") return out;
    if (Array.isArray(out)) return out.map(x => typeof x === "string" ? x : renderVNode(x)).join("");
    return renderVNode(out);
}

function findMatchingBrace(src: string, openIdx: number): number {
    let depth = 0;
    let i = openIdx;
    const n = src.length;
    while (i < n) {
        const ch = src[i];
        if (ch === "\"" || ch === "'" || ch === "`") {
            const q = ch;
            i++;
            while (i < n && src[i] !== q) {
                if (src[i] === "\\") i++;
                else if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
                    const close = findMatchingBrace(src, i + 1);
                    i = close;
                }
                i++;
            }
            i++;
            continue;
        }
        if (ch === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
        if (ch === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) return i;
        }
        i++;
    }
    throw new Error("JSX 表达式缺少右花括号 }");
}

function isJsxStart(src: string, i: number): boolean {
    if (src[i] !== "<") return false;
    const next = src[i + 1] || "";
    if (next !== ">" && !/[A-Za-z_$]/.test(next)) return false;
    let p = i - 1;
    while (p >= 0 && /\s/.test(src[p])) p--;
    if (p < 0) return true;
    const pc = src[p];
    if (/[A-Za-z0-9_$]/.test(pc)) {
        let s = p;
        while (s >= 0 && /[A-Za-z0-9_$]/.test(src[s])) s--;
        const word = src.slice(s + 1, p + 1);
        return ["return", "yield", "await", "else", "do", "default", "case", "in", "of", "typeof", "void"].includes(word);
    }
    if (pc === ")" || pc === "]") return false;
    return true;
}

function renderTagExpr(tag: string): string {
    if (/^[a-z][a-z0-9-]*$/.test(tag) || tag.includes(".")) return /^[a-z][a-z0-9-]*$/.test(tag) ? JSON.stringify(tag) : tag;
    return tag;
}

function parseJsxElement(src: string, start: number, transform: (s: string) => string): {code: string; next: number} {
    const n = src.length;
    let j = start + 1;
    let tag = "";
    let fragment = false;
    if (src[j] === ">") { fragment = true; j++; }
    else {
        let k = j;
        while (k < n && /[A-Za-z0-9_$.\-]/.test(src[k])) k++;
        tag = src.slice(j, k);
        if (!tag) throw new Error("无效的 JSX 标签");
        j = k;
    }
    const props: string[] = [];
    if (!fragment) {
        while (j < n) {
            while (j < n && /\s/.test(src[j])) j++;
            if (src[j] === "/" && src[j + 1] === ">") {
                j += 2;
                return {code: `__h(${renderTagExpr(tag)}, ${props.length ? `{${props.join(", ")}}` : "null"})`, next: j};
            }
            if (src[j] === ">") { j++; break; }
            if (src.startsWith("{...", j)) {
                const close = findMatchingBrace(src, j);
                const inner = transform(src.slice(j + 4, close));
                props.push(`...(${inner})`);
                j = close + 1;
                continue;
            }
            let k = j;
            while (k < n && /[A-Za-z0-9_$:\-]/.test(src[k])) k++;
            const name = src.slice(j, k);
            if (!name) { j++; continue; }
            j = k;
            while (j < n && /\s/.test(src[j])) j++;
            const key = JSON.stringify(name);
            if (src[j] === "=") {
                j++;
                while (j < n && /\s/.test(src[j])) j++;
                if (src[j] === "\"" || src[j] === "'") {
                    const q = src[j];
                    let e = j + 1;
                    let val = "";
                    while (e < n && src[e] !== q) {
                        if (src[e] === "\\") { val += src[e + 1] ?? ""; e += 2; }
                        else val += src[e++];
                    }
                    props.push(`${key}: ${JSON.stringify(val)}`);
                    j = e + 1;
                } else if (src[j] === "{") {
                    const close = findMatchingBrace(src, j);
                    props.push(`${key}: (${transform(src.slice(j + 1, close))})`);
                    j = close + 1;
                } else {
                    props.push(`${key}: true`);
                }
            } else {
                props.push(`${key}: true`);
            }
        }
    }
    const propsCode = props.length ? `{${props.join(", ")}}` : "null";
    const children: string[] = [];
    while (j < n) {
        if (src[j] === "<" && src[j + 1] === "/") {
            const end = src.indexOf(">", j + 2);
            j = end < 0 ? n : end + 1;
            break;
        }
        if (src[j] === "<" && isJsxStart(src, j)) {
            const res = parseJsxElement(src, j, transform);
            children.push(res.code);
            j = res.next;
            continue;
        }
        if (src[j] === "{") {
            const close = findMatchingBrace(src, j);
            const expr = src.slice(j + 1, close).trim();
            if (expr && !/^\/\*[\s\S]*\*\/$/.test(expr)) children.push(`(${transform(expr)})`);
            j = close + 1;
            continue;
        }
        let k = j;
        while (k < n && src[k] !== "<" && src[k] !== "{") k++;
        const text = src.slice(j, k);
        if (text.trim()) children.push(JSON.stringify(text.replace(/\s+/g, " ")));
        j = k;
    }
    return {code: `__h(${fragment ? "__Fragment" : renderTagExpr(tag)}, ${propsCode}${children.length ? ", " + children.join(", ") : ""})`, next: j};
}

/** 把源码中的 JSX 片段转译为 __h(...) 调用；其余 JS 原样保留。 */
export function transformJsx(src: string): string {
    let out = "";
    const n = src.length;
    let i = 0;
    const transform = (s: string) => transformJsx(s);
    while (i < n) {
        const ch = src[i];
        if (ch === "\"" || ch === "'") {
            let j = i + 1;
            while (j < n && src[j] !== ch) { if (src[j] === "\\") j++; j++; }
            j = Math.min(n, j + 1);
            out += src.slice(i, j);
            i = j;
            continue;
        }
        if (ch === "`") {
            let j = i + 1;
            let buf = "`";
            while (j < n && src[j] !== "`") {
                if (src[j] === "\\") { buf += src.slice(j, j + 2); j += 2; continue; }
                if (src[j] === "$" && src[j + 1] === "{") {
                    const close = findMatchingBrace(src, j + 1);
                    buf += "${" + transform(src.slice(j + 2, close)) + "}";
                    j = close + 1;
                    continue;
                }
                buf += src[j++];
            }
            buf += "`";
            out += buf;
            i = j + 1;
            continue;
        }
        if (ch === "/" && src[i + 1] === "/") {
            let j = src.indexOf("\n", i);
            if (j < 0) j = n;
            out += src.slice(i, j);
            i = j;
            continue;
        }
        if (ch === "/" && src[i + 1] === "*") {
            let j = src.indexOf("*/", i + 2);
            j = j < 0 ? n : j + 2;
            out += src.slice(i, j);
            i = j;
            continue;
        }
        if (ch === "<" && isJsxStart(src, i)) {
            const res = parseJsxElement(src, i, transform);
            out += res.code;
            i = res.next;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/* -------------------------------------------------------------------------- */
/* 脚本运行时                                                                  */
/* -------------------------------------------------------------------------- */

export interface DatacoreScriptResult {
    html: string;
    error?: string;
}

export interface DatacoreScriptContext {
    currentPath?: string;
}

// TS target=es6 会把 async 函数字面量降级，需从字符串取原生 AsyncFunction 才能支持脚本里的 await。
const AsyncFunction = (new Function("return (async function(){}).constructor")()) as new (...args: string[]) => (...args: any[]) => Promise<any>;

function linkMarkdown(l: DcLink): string {
    const sub = l.subpath ? `#${l.subpath}` : "";
    return `${l.embed ? "!" : ""}[[${l.path}${sub}${l.display ? "|" + l.display : ""}]]`;
}

/** 执行 Datacore 脚本：对齐上游 local API（dc.useQuery / DataArray / UI 组件 / hooks / JSX）。 */
export async function runDatacoreScript(source: string, language: DatacoreLanguage, notes: PropertyNote[], context: DatacoreScriptContext = {}): Promise<DatacoreScriptResult> {
    const trimmed = String(source || "").trim();
    if (!trimmed) return {html: "", error: "脚本为空"};
    if (language === "query") {
        const res = runDatacoreQuery(trimmed, notes);
        if (res.error) return {html: "", error: res.error};
        return {html: dcListHTML(res.rows)};
    }
    const rows = buildDatacoreRows(notes);
    const queryCtx = buildQueryContext(rows);
    const runQuery = (query: string): DcRow[] => {
        const res = runDatacoreQuery(query, notes);
        if (res.error) throw new Error(res.error);
        return res.rows;
    };
    const currentPath = String(context.currentPath || "").replace(/^\/+/, "");
    const currentFile = currentPath ? rows.find(r => r.$type === "page" && r.$path === currentPath) || null : null;

    const List: any = (rowsOrProps: any, opts?: any) => {
        if (rowsOrProps && typeof rowsOrProps === "object" && !Array.isArray(rowsOrProps) && !(rowsOrProps instanceof DataArrayImpl) && typeof rowsOrProps[Symbol.iterator] !== "function") {
            const {rows: r, renderer, type, paging} = rowsOrProps;
            return dcListHTML(r, {renderer, type, paging});
        }
        return dcListHTML(rowsOrProps, opts || {});
    };
    const Table: any = (rowsOrProps: any, columns?: any, paging?: any) => {
        if (rowsOrProps && typeof rowsOrProps === "object" && !Array.isArray(rowsOrProps) && !(rowsOrProps instanceof DataArrayImpl) && typeof rowsOrProps[Symbol.iterator] !== "function") {
            return dcTableHTML(rowsOrProps.rows, rowsOrProps.columns, rowsOrProps.paging);
        }
        return dcTableHTML(rowsOrProps, columns, paging);
    };
    const Link: any = (link: any, label?: string) => {
        if (link && typeof link === "object" && !isLinkLike(link) && link.path === undefined) return "";
        return dcLinkHTML(link, label);
    };
    const Card: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        const children = renderVNode(p.children ?? "");
        const title = p.title ? `<div class="syfe-dc-view-card__title">${esc(p.title)}</div>` : "";
        return `<div class="syfe-dc-view-card">${title}<div class="syfe-dc-view-card__body">${children}</div></div>`;
    };
    const Stack: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        const dir = p.direction === "row" ? "row" : "column";
        const gap = p.gap === undefined ? 8 : p.gap;
        return `<div class="syfe-dc-stack" style="display:flex;flex-direction:${dir};gap:${Number(gap) || 0}px">${renderVNode(p.children ?? "")}</div>`;
    };
    const Group: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        const title = p.title ? `<b>${esc(p.title)}</b>` : "";
        return `<div class="syfe-dc-group">${title}${renderVNode(p.children ?? "")}</div>`;
    };
    const Callout: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        const title = p.title ? `<div class="syfe-dc-callout__title">${esc(p.title)}</div>` : "";
        return `<div class="syfe-dc-callout${p.color ? ` syfe-dc-callout--${escAttr(p.color)}` : ""}">${title}${renderVNode(p.children ?? "")}</div>`;
    };
    const Button: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return `<button type="button" class="b3-button b3-button--outline"${p.disabled ? " disabled" : ""}>${renderVNode(p.children ?? p.label ?? "")}</button>`;
    };
    const Textbox: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return `<input class="b3-text-field" value="${escAttr(p.value ?? "")}" placeholder="${escAttr(p.placeholder ?? "")}"${p.disabled ? " disabled" : ""}>`;
    };
    const Checkbox: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return `<input type="checkbox"${p.checked ? " checked" : ""}${p.disabled ? " disabled" : ""}>`;
    };
    const Slider: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return `<input type="range" value="${escAttr(p.value ?? p.min ?? 0)}" min="${escAttr(p.min ?? 0)}" max="${escAttr(p.max ?? 100)}" step="${escAttr(p.step ?? 1)}">`;
    };
    const Switch: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return `<input type="checkbox"${p.value || p.checked ? " checked" : ""}>`;
    };
    const VanillaSelect: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        const opts = Array.isArray(p.options) ? p.options : Object.keys(p.options || {});
        return `<select class="b3-select">${opts.map((o: any) => {
            const v = typeof o === "object" ? (o.value ?? o.id ?? o.label) : o;
            const label = typeof o === "object" ? (o.label ?? o.value ?? o.id) : o;
            return `<option value="${escAttr(v)}"${String(v) === String(p.value) ? " selected" : ""}>${esc(label)}</option>`;
        }).join("")}</select>`;
    };
    const Icon: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return `<span class="syfe-dc-icon">${esc(p.icon ?? p.name ?? "•")}</span>`;
    };
    const Embed: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        return dcLinkHTML(p.path || p.link || "");
    };
    const ProgressBar: any = (props: any) => {
        const p = typeof props === "object" && props ? props : {};
        const value = Number(p.value) || 0;
        const max = Number(p.max) || 100;
        const pct = Math.max(0, Math.min(100, Math.round(value / (max || 1) * 100)));
        return `<div class="syfe-extra-progress" title="${escAttr(`${value}/${max}`)}"><span style="width:${pct}%"></span></div>`;
    };

    const dc: any = {
        currentPath,
        currentFile,
        api: {index: createDataArray(rows)},
        useQuery: (query: string) => createDataArray(runQuery(query)),
        query: (query: string) => runQuery(query),
        tryQuery: (query: string) => {
            try { return {successful: true, value: runQuery(query)}; }
            catch (e) { return {successful: false, error: (e as Error)?.message || String(e)}; }
        },
        fullquery: (query: string) => {
            const t0 = Date.now();
            const results = runQuery(query);
            return {query, results, duration: (Date.now() - t0) / 1000, revision: Date.now()};
        },
        useFullQuery: (query: string) => dc.fullquery(query),
        tryFullQuery: (query: string) => {
            try { return {successful: true, value: dc.fullquery(query)}; }
            catch (e) { return {successful: false, error: (e as Error)?.message || String(e)}; }
        },
        useArray: (input: any, op: (arr: any) => any) => op(createDataArray(input instanceof DataArrayImpl ? input.values : input || [])),
        array: (input: any) => createDataArray(input instanceof DataArrayImpl ? input.values : input || []),
        page: (path: string) => rows.find(r => r.$type === "page" && (r.$path === path || r.$path === String(path).replace(/^\/+/, ""))) || undefined,
        useFile: (path: string) => dc.page(path),
        currentFilePath: currentPath,
        useCurrentFile: () => currentFile,
        useCurrentPath: () => currentPath,
        useIndexUpdates: () => 1,
        useInterning: () => 1,
        useFileMetadata: (path: string) => dc.page(path),
        fileLink: (path: string, subpath?: string, display?: string) => ({path: String(path || ""), subpath, display}),
        blockLink: (path: string, block: string, display?: string) => ({path: String(path || ""), subpath: `^${block}`, display}),
        headerLink: (path: string, header: string, display?: string) => ({path: String(path || ""), subpath: `#${header}`, display}),
        parseLink: (text: string) => {
            const m = /!?\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/.exec(String(text || ""));
            if (!m) return null;
            return {path: m[1].trim(), subpath: m[2] ? m[2].trim() : undefined, display: m[3] ? m[3].trim() : undefined};
        },
        resolvePath: (path: string, from?: string) => {
            const p = String(path || "").replace(/^\/+/, "");
            if (p.startsWith("./") || p.startsWith("../")) {
                const base = String(from || "").replace(/[^/]+$/, "").split("/").filter(Boolean);
                for (const seg of p.split("/")) {
                    if (seg === "." || seg === "") continue;
                    if (seg === "..") base.pop();
                    else base.push(seg);
                }
                return base.join("/");
            }
            return p;
        },
        fileLinkMarkdown: (l: DcLink) => linkMarkdown(l),
        tryEvaluate: (expr: string, row?: DcRow) => {
            try {
                const parser = new Parser(tokenize(expr));
                const fn = parser.parseExpr(0);
                return {successful: true, value: fn({row: row || {}, vars: {}, ctx: queryCtx})};
            } catch (e) { return {successful: false, error: (e as Error)?.message || String(e)}; }
        },
        evaluate: (expr: string, row?: DcRow) => {
            const r = dc.tryEvaluate(expr, row);
            if (!r.successful) throw new Error(r.error);
            return r.value;
        },
        // UI 组件
        List, Table, Link, Card, Stack, Group, Callout, Button, Textbox, Checkbox, Slider, Switch, VanillaSelect, Icon, Embed, ProgressBar,
        Markdown: (content: unknown) => esc(content),
        html: esc,
        render: (v: any) => renderVNode(v),
        // Hooks（静态快照渲染）
        useState: (init: any) => [typeof init === "function" ? init() : init, () => undefined],
        useReducer: (_r: any, init: any, initFn?: any) => [initFn ? initFn(init) : init, () => undefined],
        useMemo: (fn: () => any) => fn(),
        useCallback: (fn: any) => fn,
        useEffect: (_fn: any) => undefined,
        useRef: (v: any) => ({current: v}),
        createContext: (v: any) => ({__context: true, value: v, Provider: (p: any) => p.children}),
        useContext: (ctx: any) => ctx?.value,
    };
    dc.components = {List, Table, Card, Stack, Group, Callout, Button, Textbox, Checkbox, Slider, Switch, VanillaSelect, Icon, Embed, ProgressBar};

    try {
        let code = trimmed;
        if (language === "ts" || language === "tsx") {
            code = code
                .replace(/^\s*(?:export\s+)?interface\s+\w+\s*\{[^}]*\}\s*$/gm, "")
                .replace(/:\s*(string|number|boolean|any|unknown|void|string\[\]|number\[\]|boolean\[\]|DcRow\[\]|Date)\b/g, "");
        }
        if (language === "jsx" || language === "tsx") {
            code = transformJsx(code);
        }
        const fn = new AsyncFunction("dc", "__h", "__Fragment", code);
        let out = await fn(dc, __h, __Fragment);
        if (typeof out === "function") out = await out();
        if (out && typeof out === "object" && !out.__vnode && !Array.isArray(out) && !isLinkLike(out) && "html" in out) out = (out as any).html;
        if (out == null) return {html: `<div class="syfe-start__dash-empty">脚本无返回值</div>`};
        if (typeof out === "string") return {html: out};
        if (isLinkLike(out)) return {html: dcLinkHTML(out)};
        return {html: renderVNode(out)};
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