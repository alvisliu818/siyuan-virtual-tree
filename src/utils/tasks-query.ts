// Obsidian Tasks 查询语言（按功能并入单个辅助文件，非模块目录）。
// 支持 tasks 围栏块里常见的过滤 / 排序 / 分组 / 限制 / 表格布局 / 预设 / 全局查询。
import {addDays, addMonths, dateKey, monthEnd, monthStart, parseKey, startOfWeek, todayKey} from "../planner/dates";
import {
    mdTaskOverdue,
    scanMdTasks,
    type MdTask,
    type MdTaskPriority,
    type MdTaskScanResult,
    type MdTaskSettings,
    type MdTaskStatus,
} from "../planner/md-tasks";
import {basename, dirname} from "./path";
import {evalExpression, type ExprContext, type ExprValue} from "./query-expr";
import {applyTasksQueryFileDefaults} from "./tasks-query-defaults";

export interface TasksQueryPlan {
    filters: Array<{raw: string; test: (task: MdTask, ctx: TaskFilterCtx) => boolean}>;
    errors: string[];
    groupBy?: string;
    groupByExpr?: string;
    groupReverse: boolean;
    sorts: Array<{field: string; reverse: boolean; expr?: string}>;
    limit?: number;
    layout: "list" | "table" | "columns";
    columns: string[];
    shortMode: boolean;
    hideBacklinks: boolean;
    hideTaskCount: boolean;
    hideGroupCount: boolean;
    hideTags: boolean;
    hideId: boolean;
    hideDependsOn: boolean;
    hidePriority: boolean;
    hideRecurrence: boolean;
    hideToolbar: boolean;
    hideEditButton: boolean;
    hidePostponeButton: boolean;
    hideNestedBacklinks: boolean;
    hiddenDates: string[];
    explain: boolean;
    instructions: string[];
}

export interface TaskFilterCtx {
    today: string;
    byId: Map<string, MdTask>;
    allTasks: MdTask[];
    settings: MdTaskSettings;
}

export interface TasksQueryGroup {
    key: string;
    label: string;
    tasks: MdTask[];
}

export interface TasksQueryResult {
    ok: boolean;
    errors: string[];
    tasks: MdTask[];
    total: number;
    scanned: number;
    truncated: boolean;
    groups: TasksQueryGroup[] | null;
    groupBy?: string;
    groupByExpr?: string;
    groupReverse: boolean;
    sorts: Array<{field: string; reverse: boolean; expr?: string}>;
    limit?: number;
    layout: "list" | "table" | "columns";
    columns: string[];
    shortMode: boolean;
    hideBacklinks: boolean;
    hideTaskCount: boolean;
    hideGroupCount: boolean;
    hideTags: boolean;
    hideId: boolean;
    hideDependsOn: boolean;
    hidePriority: boolean;
    hideRecurrence: boolean;
    hideToolbar: boolean;
    hideEditButton: boolean;
    hidePostponeButton: boolean;
    hideNestedBacklinks: boolean;
    hiddenDates: string[];
    explain: boolean;
    instructions: string[];
    plan: TasksQueryPlan;
}

const PRIORITY_ORDER: Record<string, number> = {
    highest: 0,
    high: 1,
    medium: 2,
    none: 3,
    low: 4,
    lowest: 5,
};

const PRIORITY_RANK: Record<string, number> = {
    highest: 5,
    high: 4,
    medium: 3,
    low: 2,
    lowest: 1,
    none: 0,
};

const PRIORITY_ALIASES: Record<string, MdTaskPriority | "none"> = {
    highest: "highest", "最高": "highest", "🔺": "highest",
    high: "high", "高": "high", "⏫": "high",
    medium: "medium", "normal": "medium", "中": "medium", "普通": "medium", "🔼": "medium",
    low: "low", "低": "low", "🔽": "low",
    lowest: "lowest", "最低": "lowest", "⏬": "lowest",
    none: "none", "no priority": "none", "无": "none", "无优先级": "none", "": "none",
};

const STATUS_ORDER: Record<string, number> = {todo: 0, doing: 1, done: 2, cancelled: 3};
const DEFAULT_COLUMNS = ["task", "due", "priority", "status", "path"];
const NO_GROUP = "__none__";

function emptyPlan(): TasksQueryPlan {
    return {
        filters: [],
        errors: [],
        groupReverse: false,
        sorts: [],
        layout: "list",
        columns: [],
        shortMode: false,
        hideBacklinks: false,
        hideTaskCount: false,
        hideGroupCount: false,
        hideTags: false,
        hideId: false,
        hideDependsOn: false,
        hidePriority: false,
        hideRecurrence: false,
        hideToolbar: false,
        hideEditButton: false,
        hidePostponeButton: false,
        hideNestedBacklinks: false,
        hiddenDates: [],
        explain: false,
        instructions: [],
    };
}

// Obsidian Tasks 内置预设（与上游文案一致，允许在查询里用 preset hide_date_fields 等）。
const BUILTIN_TASK_QUERY_PRESETS: Record<string, string> = {
    hide_date_fields: "hide due date\nhide scheduled date\nhide start date\nhide created date\nhide done date\nhide cancelled date",
    hide_non_date_fields: "hide id\nhide depends on\nhide recurrence rule\nhide on completion\nhide priority",
    hide_query_elements: "hide toolbar\nhide postpone button\nhide edit button\nhide backlinks\nhide task count",
    hide_everything: "preset hide_date_fields\npreset hide_non_date_fields\npreset hide_query_elements",
};

function stripOuterParens(s: string): string {
    let out = String(s || "").trim();
    while (out.startsWith("(") && out.endsWith(")")) {
        let depth = 0;
        let wraps = true;
        for (let i = 0; i < out.length; i++) {
            const ch = out[i];
            if (ch === "(") depth++;
            else if (ch === ")") {
                depth--;
                if (depth === 0 && i < out.length - 1) { wraps = false; break; }
            }
        }
        if (!wraps) break;
        out = out.slice(1, -1).trim();
    }
    return out;
}

/** 展开 preset: 名称 与全局查询，返回实际指令行。 */
function expandQueryLines(source: string, settings: MdTaskSettings): {lines: string[]; errors: string[]} {
    const errors: string[] = [];
    const rawLines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    const ignoreGlobalQuery = rawLines.some(l => /^ignore\s+global\s+query$/i.test(l.trim()));
    const presetMap = new Map<string, string>();
    for (const p of settings.queryPresets || []) {
        if (p && p.name && p.query) presetMap.set(p.name.trim().toLowerCase(), p.query);
    }
    let presetDepth = 0;
    const pushLines = (text: string, depth: number) => {
        for (const rawLine of String(text || "").split("\n")) {
            const line = rawLine.trim();
            if (!line || line.startsWith("#")) continue;
            const pm = /^preset(?:\s*:\s*|\s+)(.+)$/i.exec(line);
            if (pm) {
                const name = pm[1].trim();
                const preset = presetMap.get(name.toLowerCase()) ?? BUILTIN_TASK_QUERY_PRESETS[name.toLowerCase()];
                if (!preset) {
                    errors.push(`找不到任务查询预设：${name}`);
                    continue;
                }
                if (depth >= 3) {
                    errors.push(`任务查询预设嵌套过深：${name}`);
                    continue;
                }
                pushLines(preset, depth + 1);
                continue;
            }
            out.push(line);
        }
    };
    pushLines(rawLines.join("\n"), presetDepth);
    if (settings.globalQuery && !ignoreGlobalQuery) {
        for (const rawLine of settings.globalQuery.split("\n")) {
            const line = rawLine.trim();
            if (line && !line.startsWith("#")) out.push(line);
        }
    }
    return {lines: out, errors};
}

function resolveDateToken(raw: string, today: string): string | undefined {
    let s = String(raw || "").trim().toLowerCase();
    s = s.replace(/[。.,，]+$/g, "");
    if (!s) return undefined;
    if (s === "today" || s === "今天" || s === "今日") return today;
    if (s === "tomorrow" || s === "明天" || s === "明日") return addDays(today, 1);
    if (s === "yesterday" || s === "昨天" || s === "昨日") return addDays(today, -1);
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
    if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        const key = `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        if (dateKey(parseKey(key)) === key) return key;
    }
    return undefined;
}

function dateOfField(task: MdTask, field: string): string | undefined {
    switch (field) {
        case "due": return task.due;
        case "scheduled": return task.scheduled;
        case "start": case "starts": return task.start;
        case "created": return task.created;
        case "done": return task.done;
        case "cancelled": return task.cancelled;
        default: return undefined;
    }
}

function taskHappensDate(task: MdTask): string | undefined {
    return task.due || task.scheduled || task.start;
}

function happensRange(token: string, today: string): {start: string; end: string} | null | "invalid" {
    const t = String(token || "").trim().toLowerCase();
    if (!t) return "invalid";
    if (t === "today" || t === "今天" || t === "今日" || t === "tomorrow" || t === "明天" || t === "yesterday" || t === "昨天") {
        const d = resolveDateToken(t, today);
        return d ? {start: d, end: d} : "invalid";
    }
    if (t === "this week" || t === "本周") {
        const start = startOfWeek(today, 1);
        return {start, end: addDays(start, 6)};
    }
    if (t === "next week" || t === "下周") {
        const start = addDays(startOfWeek(today, 1), 7);
        return {start, end: addDays(start, 6)};
    }
    if (t === "this month" || t === "本月") {
        return {start: monthStart(today), end: monthEnd(today)};
    }
    if (t === "next month" || t === "下月" || t === "下个月") {
        const start = addMonths(monthStart(today), 1);
        return {start, end: monthEnd(start)};
    }
    const n = /^(?:in\s+(?:the\s+)?next\s+|in\s+)(\d+)\s+days?$/.exec(t);
    if (n) {
        const days = Math.max(0, Number(n[1]) || 0);
        return {start: today, end: addDays(today, days)};
    }
    const d = resolveDateToken(t, today);
    if (d) {
        const end = addDays(d, 0);
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
        if (!m) return "invalid";
        return {start: d, end};
    }
    return "invalid";
}

function parsePriorityToken(raw: string): {cmp: "eq" | "above" | "below" | "not"; level: string} | null {
    let s = String(raw || "").trim().toLowerCase();
    let cmp: "eq" | "above" | "below" | "not" = "eq";
    const m = /^(not\s+)?(above|below|higher than|lower than)\s+(.+)$/.exec(s);
    if (m) {
        if (m[1]) return null;
        const op = m[2];
        cmp = op === "above" || op === "higher than" ? "above" : "below";
        s = m[3].trim();
    } else if (s.startsWith("not ")) {
        cmp = "not";
        s = s.slice(4).trim();
    } else if (/^above\s+/.test(s)) {
        cmp = "above";
        s = s.replace(/^above\s+/, "").trim();
    } else if (/^below\s+/.test(s)) {
        cmp = "below";
        s = s.replace(/^below\s+/, "").trim();
    }
    const level = PRIORITY_ALIASES[s];
    if (!level) return null;
    return {cmp, level};
}

function makeSingleFilter(raw: string, ctx: {today: string}): {test?: (task: MdTask, c: TaskFilterCtx) => boolean; error?: string} {
    const line = stripOuterParens(raw).replace(/\s+/g, " ").trim();
    if (!line) return {error: "空的任务查询条件"};
    const lower = line.toLowerCase();

    // not done / done / cancelled 等
    if (lower === "not done" || lower === "is not done") return {test: t => t.status !== "done"};
    if (lower === "done" || lower === "is done") return {test: t => t.status === "done"};
    if (lower === "not cancelled" || lower === "not canceled" || lower === "is not cancelled" || lower === "is not canceled") return {test: t => t.status !== "cancelled"};
    if (lower === "cancelled" || lower === "canceled" || lower === "is cancelled" || lower === "is canceled") return {test: t => t.status === "cancelled"};
    if (lower === "not doing" || lower === "not in progress" || lower === "is not in progress") return {test: t => t.status !== "doing"};
    if (lower === "doing" || lower === "in progress" || lower === "is in progress") return {test: t => t.status === "doing"};
    if (lower === "is task") return {test: () => true};
    if (lower === "is not task") return {test: () => false};
    if (lower === "is recurring" || lower === "recurring") return {test: t => !!t.recurrence};
    if (lower === "is not recurring" || lower === "not recurring") return {test: t => !t.recurrence};
    if (lower === "is blocked") {
        return {test: (t, c) => {
            if (!t.dependsOn.length) return false;
            return t.dependsOn.some(id => {
                const dep = c.byId.get(id);
                return !!dep && dep.status !== "done" && dep.status !== "cancelled";
            });
        }};
    }
    if (lower === "is not blocked") {
        return {test: (t, c) => {
            if (!t.dependsOn.length) return true;
            return !t.dependsOn.some(id => {
                const dep = c.byId.get(id);
                return !!dep && dep.status !== "done" && dep.status !== "cancelled";
            });
        }};
    }
    if (lower === "is blocking") return {test: (t, c) => taskIsBlocking(t, c)};
    if (lower === "is not blocking") return {test: (t, c) => !taskIsBlocking(t, c)};
    if (lower === "has priority") return {test: t => t.priority !== null};
    if (lower === "no priority") return {test: t => t.priority === null};
    if (lower === "has id") return {test: t => !!t.taskId};
    if (lower === "no id") return {test: t => !t.taskId};
    if (lower === "has depends on") return {test: t => t.dependsOn.length > 0};
    if (lower === "no depends on") return {test: t => t.dependsOn.length === 0};
    if (lower === "exclude sub-items") return {test: t => !t.indent || t.indent.length === 0};

    // has/no <field> date
    let m = /^(has|no)\s+(due|scheduled|start|starts|created|done|cancelled|happens)\s+date$/.exec(lower);
    if (m) {
        const want = m[1] === "has";
        const field = m[2];
        return {test: t => !!(field === "happens" ? taskHappensDate(t) : dateOfField(t, field)) === want};
    }

    // status.type / status.name / status.symbol
    m = /^status\s*\.\s*type\s+is\s+(not\s+)?(.+)$/.exec(lower);
    if (m) {
        const neg = !!m[1];
        const target = normalizeStatusTypeToken(m[2]);
        if (!target) return {error: `无法识别的状态类型：${m[2]}`};
        return {test: t => (t.status === target) !== neg};
    }
    m = /^status\s+is\s+(not\s+)?(.+)$/.exec(lower);
    if (m) {
        const neg = !!m[1];
        const target = normalizeStatusTypeToken(m[2]) || normalizeStatusTypeToken(m[2].replace(/^todo$/, "todo"));
        if (target) return {test: t => (t.status === target) !== neg};
    }
    m = /^status\s*\.\s*name\s+(includes|does not include|do not include)\s+(.+)$/.exec(line);
    if (m) {
        const neg = m[1] !== "includes";
        const needle = unquote(m[2]).toLowerCase();
        return {test: t => {
            const name = String(t.statusName || "").toLowerCase();
            const defName = customStatusName(t, ctx);
            return (name.includes(needle) || defName.includes(needle)) !== neg;
        }};
    }
    m = /^status\s*\.\s*symbol\s+is\s+(not\s+)?(.+)$/.exec(line);
    if (m) {
        const neg = !!m[1];
        const sym = unquote(m[2]).slice(0, 1);
        return {test: t => (t.statusChar === sym) !== neg};
    }

    // priority is ...
    m = /^priority\s+is\s+(.+)$/.exec(line);
    if (m) {
        const parsed = parsePriorityToken(m[1]);
        if (!parsed) return {error: `无法识别的优先级条件：${line}`};
        const targetRank = PRIORITY_RANK[parsed.level] ?? 0;
        return {test: t => {
            const rank = PRIORITY_RANK[t.priority || "none"] ?? 0;
            if (parsed.cmp === "above") return rank > targetRank;
            if (parsed.cmp === "below") return rank < targetRank;
            if (parsed.cmp === "not") return rank !== targetRank;
            return rank === targetRank;
        }};
    }

    // tags
    m = /^(?:has tag|tag includes|tags include)\s+(.+)$/.exec(line);
    if (m) {
        const tag = normalizeTag(m[1]);
        return {test: t => t.tags.some(x => normalizeTag(x).toLowerCase().includes(tag.toLowerCase()))};
    }
    m = /^(?:no tag|tag does not include|tags do not include|tag do not include)\s+(.+)$/.exec(line);
    if (m) {
        const tag = normalizeTag(m[1]).toLowerCase();
        return {test: t => !t.tags.some(x => normalizeTag(x).toLowerCase().includes(tag))};
    }

    // path / folder / filename / heading / description regex matches
    m = /^(path|folder|filename|heading|description)\s+regex\s+(does not match|matches)\s+(.+)$/.exec(line);
    if (m) {
        const field = m[1].toLowerCase();
        const neg = m[2] !== "matches";
        let pattern = unquote(m[3]);
        let flags = "";
        const rm = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern);
        if (rm) {
            pattern = rm[1];
            flags = rm[2].replace(/[gy]/g, "");
        }
        let re: RegExp;
        try {
            re = new RegExp(pattern, flags || "i");
        } catch (e) {
            return {error: `无效的正则表达式：${line}`};
        }
        return {test: t => {
            let hay = "";
            if (field === "path") hay = String(t.path || "");
            else if (field === "folder") hay = dirname(String(t.path || ""));
            else if (field === "filename") hay = basename(String(t.path || ""));
            else if (field === "heading") hay = String(t.heading || "");
            else hay = [t.title, ...(t.description || [])].join(" ");
            re.lastIndex = 0;
            return re.test(hay) !== neg;
        }};
    }

    // path / folder / filename / heading / description includes ...
    m = /^(path|folder|filename|heading|description)\s+(includes|does not include|do not include)\s+(.+)$/.exec(line);
    if (m) {
        const field = m[1].toLowerCase();
        const neg = m[2] !== "includes";
        const needle = unquote(m[3]).toLowerCase();
        return {test: t => {
            let hay = "";
            if (field === "path") hay = String(t.path || "");
            else if (field === "folder") hay = dirname(String(t.path || ""));
            else if (field === "filename") hay = basename(String(t.path || ""));
            else if (field === "heading") hay = String(t.heading || "");
            else hay = [t.title, ...(t.description || [])].join(" ");
            return hay.toLowerCase().includes(needle) !== neg;
        }};
    }

    // 自定义元数据键值
    m = /^\[([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)\s*::\s*([^\]]*)\]$/.exec(line);
    if (m) {
        const key = m[1].toLowerCase();
        const val = m[2].trim().toLowerCase();
        return {test: t => String((t.metadata || {})[key] || "").toLowerCase().includes(val)};
    }

    // id / depends on
    m = /^(?:id|task id|taskid)\s+(includes|is|does not include|is not)\s+(.+)$/i.exec(line);
    if (m) {
        const neg = /not/.test(m[1].toLowerCase());
        const needle = unquote(m[2]).toLowerCase();
        const exact = /^(is|is not)$/i.test(m[1]);
        return {test: t => {
            const id = String(t.taskId || "").toLowerCase();
            const hit = exact ? id === needle : id.includes(needle);
            return hit !== neg;
        }};
    }
    m = /^depends\s+on\s+(includes|does not include)\s+(.+)$/i.exec(line);
    if (m) {
        const neg = /does not/.test(m[1].toLowerCase());
        const needle = unquote(m[2]).toLowerCase();
        return {test: t => t.dependsOn.some(x => x.toLowerCase().includes(needle)) !== neg};
    }

    // happens ...
    m = /^happens\s+(.+)$/.exec(lower);
    if (m) {
        const range = happensRange(m[1], ctx.today);
        if (range === "invalid" || !range) return {error: `无法识别 happens 条件：${line}`};
        return {test: t => {
            const d = taskHappensDate(t);
            return !!d && d >= range.start && d <= range.end;
        }};
    }

    // <field> this week / next week / this month / next month / in next N days
    m = /^(due|scheduled|starts?|created|done|cancelled)\s+(this week|next week|this month|next month|in\s+(?:the\s+)?next\s+\d+\s+days?|in\s+\d+\s+days?)$/.exec(lower);
    if (m) {
        const rawField = m[1];
        const field = rawField === "starts" ? "start" : rawField;
        const range = happensRange(m[2], ctx.today);
        if (range === "invalid" || !range) return {error: `无法识别日期范围：${line}`};
        return {test: t => {
            const d = dateOfField(t, field);
            return !!d && d >= range.start && d <= range.end;
        }};
    }

    // <field> <comparison> ...
    m = /^(due|scheduled|starts?|created|done|cancelled)\s+(on or before|on or after|between|in|on|before|after)\s+(.+)$/.exec(lower);
    if (m) {
        const rawField = m[1];
        const field = rawField === "starts" ? "start" : rawField;
        const op = m[2];
        const rest = m[3].trim();
        if (op === "between" || op === "in") {
            const bm = /^(.+?)\s+and\s+(.+)$/.exec(rest);
            if (!bm) return {error: `无法识别日期范围：${line}`};
            const d1 = resolveDateToken(bm[1], ctx.today);
            const d2 = resolveDateToken(bm[2], ctx.today);
            if (!d1 || !d2) return {error: `无法识别日期范围：${line}`};
            const lo = d1 <= d2 ? d1 : d2;
            const hi = d1 <= d2 ? d2 : d1;
            return {test: t => {
                const d = dateOfField(t, field);
                return !!d && d >= lo && d <= hi;
            }};
        }
        const target = resolveDateToken(rest, ctx.today);
        if (!target) return {error: `无法识别日期：${line}`};
        return {test: t => {
            const d = dateOfField(t, field);
            if (!d) return false;
            if (op === "on") return d === target;
            if (op === "before") return d < target;
            if (op === "after") return d > target;
            if (op === "on or before") return d <= target;
            if (op === "on or after") return d >= target;
            return false;
        }};
    }

    // 简写：due today / due tomorrow / scheduled today
    m = /^(due|scheduled|starts?)\s+(today|tomorrow|yesterday)$/.exec(lower);
    if (m) {
        const field = m[1] === "starts" ? "start" : m[1];
        const target = resolveDateToken(m[2], ctx.today)!;
        return {test: t => dateOfField(t, field) === target};
    }
    m = /^is\s+(due|scheduled|starting)\s+(today|tomorrow|yesterday)$/.exec(lower);
    if (m) {
        const field = m[1] === "due" ? "due" : m[1] === "scheduled" ? "scheduled" : "start";
        const target = resolveDateToken(m[2], ctx.today)!;
        return {test: t => dateOfField(t, field) === target};
    }

    return {error: `无法识别的任务查询指令：${line}`};
}

function customStatusName(task: MdTask, _ctx: {today: string}): string {
    return String(task.statusName || "").toLowerCase();
}

function normalizeStatusTypeToken(raw: string): MdTaskStatus | null {
    let s = String(raw || "").trim().toLowerCase();
    s = s.replace(/^(todo|done|doing|cancelled|canceled|in[-_ ]progress|in progress)$/i, m => m.toLowerCase());
    if (s === "not started" || s === "todo") return "todo";
    if (s === "in-progress" || s === "in_progress" || s === "in progress" || s === "doing" || s === "on-hold" || s === "on_hold" || s === "on hold") return "doing";
    if (s === "done" || s === "complete" || s === "completed") return "done";
    if (s === "cancelled" || s === "canceled") return "cancelled";
    return null;
}

function unquote(raw: string): string {
    let s = String(raw || "").trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1);
    }
    return s;
}

function normalizeTag(raw: string): string {
    return unquote(raw).replace(/^#+/, "").trim();
}

type TaskTest = (task: MdTask, ctx: TaskFilterCtx) => boolean;

interface BooleanToken {
    kind: "op" | "expr" | "group";
    value: string;
}

function tokenizeBooleanQuery(line: string): {tokens?: BooleanToken[]; error?: string} {
    const units: Array<{kind: "op" | "word" | "group"; value: string}> = [];
    const closeOf: Record<string, string> = {"(": ")", "[": "]", "{": "}", '"': '"'};
    let i = 0;
    while (i < line.length) {
        if (/\s/.test(line[i])) { i++; continue; }
        const ch = line[i];
        const atBoundary = i === 0 || /\s/.test(line[i - 1]);
        if (atBoundary && (units.length === 0 || units[units.length - 1].kind === "op") && Object.prototype.hasOwnProperty.call(closeOf, ch)) {
            const close = closeOf[ch];
            let j = i + 1;
            let depth = 1;
            let inQuote = false;
            if (ch === '"') {
                while (j < line.length) {
                    if (line[j] === '"' && line[j - 1] !== "\\") { j++; depth = 0; break; }
                    j++;
                }
            } else {
                while (j < line.length) {
                    const c = line[j];
                    if (c === '"') inQuote = !inQuote;
                    else if (!inQuote) {
                        if (c === ch) depth++;
                        else if (c === close) {
                            depth--;
                            if (depth === 0) { j++; break; }
                        }
                    }
                    j++;
                }
            }
            if (depth !== 0) return {error: "布尔查询缺少闭合括号或引号"};
            const inner = line.slice(i + 1, j - 1).trim();
            if (!inner) return {error: "布尔查询存在空条件"};
            units.push({kind: "group", value: inner});
            i = j;
            continue;
        }
        let j = i;
        while (j < line.length && !/\s/.test(line[j])) {
            if (line[j] === '"') {
                j++;
                while (j < line.length) {
                    if (line[j] === '"' && line[j - 1] !== "\\") { j++; break; }
                    j++;
                }
                continue;
            }
            j++;
        }
        const word = line.slice(i, j);
        if (/^(?:AND|OR|XOR|NOT)$/.test(word)) units.push({kind: "op", value: word});
        else units.push({kind: "word", value: word});
        i = j;
    }
    const tokens: BooleanToken[] = [];
    let words: string[] = [];
    const flushWords = () => {
        if (words.length) {
            tokens.push({kind: "expr", value: words.join(" ")});
            words = [];
        }
    };
    for (const u of units) {
        if (u.kind === "word") words.push(u.value);
        else {
            flushWords();
            if (u.kind === "op") tokens.push({kind: "op", value: u.value});
            else tokens.push({kind: "group", value: u.value});
        }
    }
    flushWords();
    return {tokens};
}

function compileBooleanExpression(raw: string, ctx: {today: string}): {test?: TaskTest; error?: string} {
    const tokenized = tokenizeBooleanQuery(raw);
    if (tokenized.error || !tokenized.tokens) return {error: tokenized.error || "无效的布尔查询"};
    const tokens = tokenized.tokens;
    if (!tokens.length) return {error: "空的任务查询条件"};
    let pos = 0;
    const peek = () => tokens[pos];
    const isOp = (value: string) => peek()?.kind === "op" && peek().value === value;

    const parsePrimary = (): {test?: TaskTest; error?: string} => {
        const tok = peek();
        if (!tok) return {error: "布尔查询缺少条件"};
        if (tok.kind === "op") return {error: `布尔查询操作符位置错误：${tok.value}`};
        pos++;
        if (tok.kind === "group") return compileBooleanExpression(tok.value, ctx);
        const parsed = makeSingleFilter(tok.value, ctx);
        return parsed.test ? {test: parsed.test} : {error: parsed.error || `无法识别的任务查询指令：${tok.value}`};
    };

    const parseNot = (): {test?: TaskTest; error?: string} => {
        if (isOp("NOT")) {
            pos++;
            const inner = parseNot();
            if (inner.error || !inner.test) return inner;
            const fn = inner.test;
            return {test: (t, c) => !fn(t, c)};
        }
        return parsePrimary();
    };

    const parseAnd = (): {test?: TaskTest; error?: string} => {
        let left = parseNot();
        if (left.error || !left.test) return left;
        while (isOp("AND")) {
            pos++;
            const right = parseNot();
            if (right.error || !right.test) return right;
            const l = left.test!;
            const r = right.test;
            left = {test: (t, c) => l(t, c) && r(t, c)};
        }
        return left;
    };

    const parseOr = (): {test?: TaskTest; error?: string} => {
        let left = parseAnd();
        if (left.error || !left.test) return left;
        while (isOp("OR")) {
            pos++;
            const right = parseAnd();
            if (right.error || !right.test) return right;
            const l = left.test!;
            const r = right.test;
            left = {test: (t, c) => l(t, c) || r(t, c)};
        }
        return left;
    };

    const parseXor = (): {test?: TaskTest; error?: string} => {
        let left = parseOr();
        if (left.error || !left.test) return left;
        while (isOp("XOR")) {
            pos++;
            const right = parseOr();
            if (right.error || !right.test) return right;
            const l = left.test!;
            const r = right.test;
            left = {test: (t, c) => l(t, c) !== r(t, c)};
        }
        return left;
    };

    const result = parseXor();
    if (result.error || !result.test) return result;
    if (pos < tokens.length) return {error: `布尔查询存在无法识别的部分：${tokens[pos].value}`};
    return result;
}

function parseFilterLine(line: string, ctx: {today: string}, plan: TasksQueryPlan): void {
    const parsed = compileBooleanExpression(line, ctx);
    if (parsed.error || !parsed.test) {
        plan.errors.push(parsed.error || `无法识别的任务查询指令：${line}`);
        return;
    }
    plan.filters.push({raw: line, test: parsed.test});
}

/** Tasks 上游 `filter/group/sort by function` 的安全表达式预处理：把常用方法改写为表达式函数调用。 */
function normalizeTaskFunctionExpr(raw: string): string {
    let out = String(raw || "").trim();
    out = out.replace(/===/g, "==").replace(/!==/g, "!=");
    out = out.replace(/([A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*)\.includes\(\s*([^()]*)\)/g, "contains($1, $2)");
    out = out.replace(/([A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*)\.startsWith\(\s*([^()]*)\)/g, "startswith($1, $2)");
    out = out.replace(/([A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*)\.endsWith\(\s*([^()]*)\)/g, "endswith($1, $2)");
    out = out.replace(/([A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*)\.toLowerCase\(\)/g, "lower($1)");
    out = out.replace(/([A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*)\.toUpperCase\(\)/g, "upper($1)");
    out = out.replace(/([A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*)\.format\(\s*(["'])([^"']+)\2\s*\)/g, 'dateformat($1, "$3")');
    return out;
}

function taskIsBlocked(task: MdTask, byId: Map<string, MdTask>): boolean {
    return task.dependsOn.some(id => {
        const dep = byId.get(id);
        return !!dep && dep.status !== "done" && dep.status !== "cancelled";
    });
}

function taskIsBlocking(task: MdTask, ctx: TaskFilterCtx): boolean {
    if (!task.taskId || task.status === "done" || task.status === "cancelled") return false;
    return (ctx.allTasks || []).some(other => other.id !== task.id
        && other.status !== "done" && other.status !== "cancelled"
        && other.dependsOn.includes(task.taskId!));
}

function taskExprContext(task: MdTask, ctx: TaskFilterCtx): ExprContext {
    return {
        field: (rawName: string): ExprValue => {
            let n = String(rawName || "").trim().toLowerCase();
            if (n.startsWith("task.")) n = n.slice(5);
            if (n.startsWith("this.")) n = n.slice(5);
            if (n.startsWith("file.")) {
                switch (n) {
                    case "file.path": return task.path;
                    case "file.name": return basename(task.path) || "";
                    case "file.folder": return dirname(task.path) || "/";
                    case "file.tags": return task.tags.map(t => `#${t}`);
                    case "file.link": return `[[${basename(task.path)}]]`;
                    case "file.ext": { const m = /\.([^./]+)$/.exec(task.path); return m ? m[1] : ""; }
                }
            }
            if (n.endsWith(".length")) {
                const base = n.slice(0, -7);
                const v = taskExprContext(task, ctx).field(base);
                return Array.isArray(v) ? v.length : toTextForTaskExpr(v).length;
            }
            switch (n) {
                case "description": case "text": case "title": case "task": return task.title;
                case "status": return task.status;
                case "status.type": return task.status;
                case "status.name": case "name": return task.statusName || statusLabel(task.status);
                case "status.symbol": case "symbol": return task.statusChar || " ";
                case "isDone": case "isdone": return task.status === "done";
                case "isNotDone": case "isnotdone": case "notdone": return task.status !== "done";
                case "isCancelled": case "iscancelled": return task.status === "cancelled";
                case "isOverdue": case "isoverdue": return mdTaskOverdue(task, ctx.today);
                case "isRecurring": case "isrecurring": return !!task.recurrence;
                case "isBlocked": case "isblocked": return taskIsBlocked(task, ctx.byId);
                case "isBlocking": case "isblocking": return taskIsBlocking(task, ctx);
                case "priority": return task.priority || "none";
                case "due": return task.due || "";
                case "scheduled": return task.scheduled || "";
                case "start": case "starts": return task.start || "";
                case "created": return task.created || "";
                case "done": return task.done || "";
                case "cancelled": return task.cancelled || "";
                case "tags": return task.tags.map(t => `#${t}`);
                case "dependsOn": case "dependson": case "depends": return task.dependsOn;
                case "id": case "taskid": case "task.id": return task.taskId || "";
                case "recurrence": return task.recurrence || "";
                case "heading": return task.heading || "";
                case "path": return task.path;
                case "folder": return dirname(task.path) || "/";
                case "filename": return basename(task.path) || "";
                case "urgency": return computeUrgency(task, ctx.today);
                case "line": case "lineNumber": case "linenumber": return task.line;
                case "today": case "now": return ctx.today;
            }
            return taskFieldValue(task, n, ctx.today);
        },
    };
}

function toTextForTaskExpr(v: ExprValue): string {
    if (v === null || v === undefined) return "";
    if (Array.isArray(v)) return v.join(", ");
    return String(v);
}

function evalTaskExpression(raw: string, task: MdTask, ctx: TaskFilterCtx): ExprValue {
    const expr = normalizeTaskFunctionExpr(raw);
    if (!expr) return null;
    try {
        return evalExpression(expr, taskExprContext(task, ctx));
    } catch {
        return null;
    }
}

function isTaskExprTruthy(v: ExprValue): boolean {
    if (v === null || v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    const s = String(v).trim();
    return !!s && s.toLowerCase() !== "false" && s !== "0";
}

function parseGroupExpression(raw: string): {field?: string; expr?: string; reverse: boolean; error?: string} {
    let rest = String(raw || "").trim();
    let reverse = false;
    if (/^reverse\s+/i.test(rest)) {
        reverse = true;
        rest = rest.replace(/^reverse\s+/i, "").trim();
    }
    if (/^function\b/i.test(rest)) {
        let expr = rest.replace(/^function\b/i, "").trim();
        if (/^reverse\s+/i.test(expr)) {
            reverse = true;
            expr = expr.replace(/^reverse\s+/i, "").trim();
        }
        const trailing = /\s+(reverse|desc|descending|ascending|asc)$/i.exec(expr);
        if (trailing) {
            reverse = !/^asc/i.test(trailing[1]);
            expr = expr.slice(0, trailing.index).trim();
        }
        if (!expr) return {reverse, error: "group by function 缺少表达式"};
        return {expr, reverse};
    }
    const trailing = /\s+(reverse|desc|descending|ascending|asc)$/i.exec(rest);
    if (trailing) {
        reverse = !/^asc/i.test(trailing[1]);
        rest = rest.slice(0, trailing.index).trim();
    }
    const field = normalizeFieldName(rest);
    if (!isGroupableField(field)) return {reverse, error: `无法识别的分组字段：${rest}`};
    return {field, reverse};
}

/** 解析 tasks 查询块为可执行计划。source 为围栏内文本。 */
export function parseTasksQuery(source: string, settings: MdTaskSettings, today = todayKey()): TasksQueryPlan {
    const plan = emptyPlan();
    const expanded = expandQueryLines(source, settings);
    plan.errors.push(...expanded.errors);
    const ctx = {today};
    for (const line of expanded.lines) {
        const lower = line.toLowerCase();
        plan.instructions.push(line);
        let m: RegExpExecArray | null;
        if ((m = /^limit(?:\s+to)?\s*:?\s*(\d+)$/i.exec(line))) {
            const n = Math.max(0, Number(m[1]) || 0);
            plan.limit = n;
            continue;
        }
        if ((m = /^group\s+by\s+(.+)$/i.exec(line))) {
            const g = parseGroupExpression(m[1]);
            if (g.error) {
                plan.errors.push(g.error);
                continue;
            }
            plan.groupBy = g.expr ? "function" : g.field;
            plan.groupByExpr = g.expr;
            plan.groupReverse = g.reverse;
            continue;
        }
        if ((m = /^view\s+columns\s+by\s+(.+)$/i.exec(line))) {
            const g = parseGroupExpression(m[1]);
            if (g.error) {
                plan.errors.push(g.error);
                continue;
            }
            plan.layout = "columns";
            plan.groupBy = g.expr ? "function" : g.field;
            plan.groupByExpr = g.expr;
            plan.groupReverse = g.reverse;
            continue;
        }
        if (/^view\s+(list|table)$/i.test(line)) {
            plan.layout = lower.endsWith("table") ? "table" : "list";
            continue;
        }
        if ((m = /^sort\s+by\s+function\s+(.+)$/i.exec(line))) {
            let rest = m[1].trim();
            let reverse = false;
            const rm = /\s+(reverse|desc|descending|ascending|asc)$/i.exec(rest);
            if (rm) {
                reverse = !/^asc/i.test(rm[1]);
                rest = rest.slice(0, rm.index).trim();
            }
            if (!rest) plan.errors.push("sort by function 缺少表达式");
            else plan.sorts.push({field: "function", reverse, expr: rest});
            continue;
        }
        if ((m = /^sort\s+by\s+(.+)$/i.exec(line))) {
            let rest = m[1].trim();
            let reverse = false;
            const rm = /\s+(reverse|desc|descending|ascending|asc)$/i.exec(rest);
            if (rm) {
                reverse = !/^asc/i.test(rm[1]);
                rest = rest.slice(0, rm.index).trim();
            }
            const field = normalizeFieldName(rest);
            if (!isSortableField(field)) {
                plan.errors.push(`无法识别的排序字段：${rest}`);
                continue;
            }
            plan.sorts.push({field, reverse});
            continue;
        }
        if ((m = /^layout\s*:\s*(\w+)$/i.exec(line))) {
            const v = m[1].toLowerCase();
            if (v !== "table" && v !== "list") plan.errors.push(`不支持的布局：${m[1]}`);
            else plan.layout = v as "list" | "table";
            continue;
        }
        if ((m = /^columns\s*:\s*(.+)$/i.exec(line))) {
            const cols = m[1].split(/[,，\s]+/).map(x => normalizeColumnName(x)).filter(Boolean);
            plan.columns = cols.length ? cols : [...DEFAULT_COLUMNS];
            continue;
        }
        if (/^short(\s+mode)?$/i.test(line)) { plan.shortMode = true; continue; }
        if (/^full\s+mode$/i.test(line)) { plan.shortMode = false; continue; }
        if (/^(?:hide|show)\s+group\s+count$/i.test(line)) { plan.hideGroupCount = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+tags$/i.test(line)) { plan.hideTags = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+id$/i.test(line)) { plan.hideId = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+depends\s+on$/i.test(line)) { plan.hideDependsOn = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+priority$/i.test(line)) { plan.hidePriority = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+(?:recurrence(?:\s+rule)?|on\s+completion)$/i.test(line)) { plan.hideRecurrence = /^hide/i.test(line); continue; }
        if ((m = /^(?:hide|show)\s+(due|scheduled|start|created|done|cancelled)\s+date$/i.exec(line))) {
            const field = m[1].toLowerCase();
            const hide = /^hide/i.test(line);
            plan.hiddenDates = plan.hiddenDates.filter(x => x !== field);
            if (hide) plan.hiddenDates.push(field);
            continue;
        }
        if (/^(?:hide|show)\s+date\s+fields$/i.test(line)) {
            plan.hiddenDates = /^hide/i.test(line) ? ["due", "scheduled", "start", "created", "done", "cancelled"] : [];
            continue;
        }
        if (/^(?:hide|show)\s+nested\s+backlinks?$/i.test(line)) { plan.hideNestedBacklinks = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+toolbar$/i.test(line)) { plan.hideToolbar = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+postpone\s+button$/i.test(line)) { plan.hidePostponeButton = /^hide/i.test(line); continue; }
        if (/^(?:hide|show)\s+edit\s+button$/i.test(line)) { plan.hideEditButton = /^hide/i.test(line); continue; }
        if (/^ignore\s+global\s+query$/i.test(line)) { continue; }
        if (/^hide\s+backlinks$/i.test(line)) { plan.hideBacklinks = true; continue; }
        if (/^hide\s+task\s+count$/i.test(line)) { plan.hideTaskCount = true; continue; }
        if (/^explain$/i.test(line)) { plan.explain = true; continue; }
        if (/^show\s+backlinks$/i.test(line)) { plan.hideBacklinks = false; continue; }
        if (/^show\s+task\s+count$/i.test(line)) { plan.hideTaskCount = false; continue; }
        if (/^(?:no\s+)?hide\s+tree$/i.test(line)) { continue; }
        if (/^(?:no\s+)?show\s+tree$/i.test(line)) { continue; }
        if (/^(?:hide|show)\s+urgency$/i.test(line)) { continue; }
        if ((m = /^filter\s+by\s+function\s+(.+)$/i.exec(line))) {
            const expr = m[1].trim();
            if (!expr) plan.errors.push("filter by function 缺少表达式");
            else plan.filters.push({raw: line, test: (t, c) => isTaskExprTruthy(evalTaskExpression(expr, t, c))});
            continue;
        }
        if (lower.startsWith("filter by ")) {
            plan.errors.push(`暂不支持 filter by 表达式：${line}`);
            continue;
        }
        if (lower.startsWith("query ") || lower.startsWith("heading ") || lower.startsWith("name ")) {
            plan.errors.push(`无法识别的任务查询指令：${line}`);
            continue;
        }
        parseFilterLine(line, ctx, plan);
    }
    if (!plan.columns.length) plan.columns = [...DEFAULT_COLUMNS];
    return plan;
}

function normalizeFieldName(raw: string): string {
    return String(raw || "").trim().toLowerCase()
        .replace(/^task\./, "")
        .replace(/^status\.type$/, "status")
        .replace(/^starts?$/, "start")
        .replace(/^file\.path$/, "path")
        .replace(/^file\.name$/, "filename")
        .replace(/^file\.root$/, "root")
        .replace(/^file\.(?:backlink|link)$/, "backlink");
}

function normalizeColumnName(raw: string): string {
    const v = normalizeFieldName(raw);
    const aliases: Record<string, string> = {
        description: "task", text: "task", title: "task",
        duedate: "due", startdate: "start", scheduleddate: "scheduled", createddate: "created", donedate: "done",
        symbol: "status.symbol", name: "status.name", type: "status",
        "status.type": "status",
    };
    return aliases[v] || v;
}

function isGroupableField(field: string): boolean {
    return [
        "path", "folder", "filename", "heading", "status", "status.name", "status.symbol",
        "priority", "due", "scheduled", "start", "created", "done", "cancelled", "tags", "recurrence",
        "urgency", "id", "root", "backlink",
    ].includes(field);
}

function isSortableField(field: string): boolean {
    return [
        "due", "scheduled", "start", "created", "done", "cancelled", "priority", "status",
        "status.name", "status.symbol", "description", "path", "folder", "filename", "heading",
        "tags", "urgency", "recurrence", "id", "root", "backlink", "random",
    ].includes(field);
}

export function taskFieldValue(task: MdTask, field: string, today: string): any {
    const f = normalizeFieldName(field);
    if (f === "description") return task.title;
    if (f === "path") return task.path;
    if (f === "folder") return dirname(task.path);
    if (f === "filename") return basename(task.path);
    if (f === "root") return rootOfPath(task.path);
    if (f === "backlink") return backlinkOfTask(task);
    if (f === "heading") return task.heading || "";
    if (f === "tags") return task.tags.join(" ");
    if (f === "recurrence") return task.recurrence || "";
    if (f === "id") return task.taskId || "";
    if (f === "priority") return task.priority || "none";
    if (f === "status") return task.status;
    if (f === "status.name") return task.statusName || statusLabel(task.status);
    if (f === "status.symbol") return task.statusChar || " ";
    if (f === "due" || f === "scheduled" || f === "start" || f === "created" || f === "done" || f === "cancelled") {
        return dateOfField(task, f) || "";
    }
    if (f === "urgency") return computeUrgency(task, today);
    if (f === "random") return taskRandomHash(task, today);
    return "";
}

function rootOfPath(path: string): string {
    const parts = String(path || "").replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[0] || "/";
}

function backlinkOfTask(task: MdTask): string {
    const base = basename(task.path);
    const heading = task.heading || "";
    if (!heading) return `[[${base}]]`;
    return `[[${base}#${heading}|${base} > ${heading}]]`;
}

// 与上游 Tasks random 排序相同的稳定哈希：date + task description。
function taskRandomHash(task: MdTask, today: string): number {
    const s = `${today} ${task.title}`;
    let hash = 9;
    for (let i = 0; i < s.length; i++) hash = Math.imul(hash ^ s.charCodeAt(i), 387420489);
    return hash ^ (hash >>> 9);
}

function computeUrgency(task: MdTask, today: string): number {
    const statusScore = task.status === "done" || task.status === "cancelled" ? -50 : 0;
    const priScore = task.priority === "highest" ? 15 : task.priority === "high" ? 10 : task.priority === "medium" ? 6 : task.priority === "low" ? 3 : task.priority === "lowest" ? 1 : 0;
    let dueScore = 0;
    const d = task.due || task.scheduled || task.start;
    if (d) {
        const todayMs = parseKey(today).getTime();
        const dMs = parseKey(d).getTime();
        const days = Math.round((dMs - todayMs) / 86400000);
        dueScore = 20 - Math.max(-30, Math.min(30, days));
    }
    return statusScore + priScore + dueScore;
}

function compareField(a: any, b: any, field: string): number {
    if (field === "priority") {
        const ra = PRIORITY_ORDER[a] ?? 3;
        const rb = PRIORITY_ORDER[b] ?? 3;
        return ra - rb;
    }
    if (field === "status") {
        return (STATUS_ORDER[a] ?? 9) - (STATUS_ORDER[b] ?? 9);
    }
    if (field === "due" || field === "scheduled" || field === "start" || field === "created" || field === "done" || field === "cancelled") {
        const va = a || "9999-99-99";
        const vb = b || "9999-99-99";
        return va < vb ? -1 : va > vb ? 1 : 0;
    }
    if (typeof a === "number" && typeof b === "number") return a - b;
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    return sa.localeCompare(sb, "zh-CN", {numeric: true, sensitivity: "base"});
}

function compareTasks(a: MdTask, b: MdTask, sorts: Array<{field: string; reverse: boolean; expr?: string}>, today: string, ctx: TaskFilterCtx): number {
    for (const sort of sorts) {
        const expr = (sort as any).expr as string | undefined;
        const va = expr ? evalTaskExpression(expr, a, ctx) : taskFieldValue(a, sort.field, today) as ExprValue;
        const vb = expr ? evalTaskExpression(expr, b, ctx) : taskFieldValue(b, sort.field, today) as ExprValue;
        let c = compareField(va, vb, sort.field);
        if (sort.field === "due" || sort.field === "scheduled" || sort.field === "start" || sort.field === "created" || sort.field === "done" || sort.field === "cancelled") {
            // 空日期始终排最后，不随 reverse 翻到最前
            const ea = !va || va === "9999-99-99";
            const eb = !vb || vb === "9999-99-99";
            if (ea && eb) c = 0;
            else if (ea) return 1;
            else if (eb) return -1;
        }
        if (c !== 0) return sort.reverse ? -c : c;
    }
    return a.path.localeCompare(b.path) || a.line - b.line;
}

export function groupLabelFor(task: MdTask, groupBy: string | undefined, today: string): {key: string; label: string} {
    if (!groupBy) return {key: "", label: ""};
    const f = normalizeFieldName(groupBy);
    if (f === "status") {
        return {key: task.status, label: task.statusName || statusLabel(task.status)};
    }
    if (f === "status.name") {
        const label = task.statusName || statusLabel(task.status);
        return {key: label, label};
    }
    if (f === "status.symbol") {
        return {key: task.statusChar, label: `[${task.statusChar || " "}]`};
    }
    if (f === "priority") {
        const p = task.priority || "none";
        return {key: p, label: priorityLabel(p)};
    }
    if (f === "folder") {
        const v = dirname(task.path) || "/";
        return {key: v, label: v};
    }
    if (f === "filename") {
        const v = basename(task.path) || "(未知文件)";
        return {key: v, label: v};
    }
    if (f === "path") return {key: task.path, label: task.path};
    if (f === "heading") {
        const v = task.heading || "（无标题）";
        return {key: v, label: v};
    }
    if (f === "tags") {
        const v = task.tags[0] ? `#${task.tags[0]}` : "（无标签）";
        return {key: v, label: v};
    }
    if (f === "due" || f === "scheduled" || f === "start" || f === "created" || f === "done" || f === "cancelled") {
        const v = dateOfField(task, f) || "";
        if (!v) return {key: NO_GROUP, label: "（无日期）"};
        const rel = v === today ? "今天" : v === addDays(today, 1) ? "明天" : v === addDays(today, -1) ? "昨天" : v;
        return {key: v, label: rel};
    }
    const v = String(taskFieldValue(task, f, today) || "").trim();
    if (!v) return {key: NO_GROUP, label: "（无）"};
    return {key: v, label: v};
}

export function statusLabel(status: MdTaskStatus): string {
    if (status === "done") return "完成";
    if (status === "doing") return "进行中";
    if (status === "cancelled") return "已取消";
    return "待办";
}

export function priorityLabel(p: string): string {
    switch (p) {
        case "highest": return "🔺 最高";
        case "high": return "⏫ 高";
        case "medium": return "🔼 中";
        case "low": return "🔽 低";
        case "lowest": return "⏬ 最低";
        default: return "无";
    }
}

function groupOrderValue(key: string, groupBy: string | undefined): number {
    const f = normalizeFieldName(groupBy || "");
    if (f === "status") return STATUS_ORDER[key] ?? 9;
    if (f === "priority") return PRIORITY_ORDER[key] ?? 3;
    return 0;
}

// 同一文档里多个 tasks 块同时渲染时共享一次扫描，避免并发重复 readDir。
let sharedTaskScan: {key: string; at: number; promise: Promise<MdTaskScanResult>} | null = null;

export function invalidateTasksQueryScanCache(): void {
    sharedTaskScan = null;
}

async function scanTasksShared(
    settings: MdTaskSettings,
    overrides: Record<string, string>,
    currentPath?: string,
): Promise<MdTaskScanResult> {
    const key = JSON.stringify({
        settings: [
            settings.inboxPath, settings.folders, settings.maxFiles, settings.globalFilter,
            settings.customStatuses, settings.globalQuery, settings.queryPresets,
        ],
        current: currentPath ? normKey(currentPath) : "",
        text: currentPath && Object.prototype.hasOwnProperty.call(overrides, normKey(currentPath))
            ? overrides[normKey(currentPath)]
            : "",
    });
    const now = Date.now();
    if (sharedTaskScan && sharedTaskScan.key === key && now - sharedTaskScan.at < 2000) {
        return sharedTaskScan.promise;
    }
    const promise = scanMdTasks(settings, undefined, overrides);
    sharedTaskScan = {key, at: now, promise};
    try {
        return await promise;
    } catch (e) {
        if (sharedTaskScan && sharedTaskScan.promise === promise) sharedTaskScan = null;
        throw e;
    }
}

/** 在已扫描的任务数组上执行查询（不读磁盘；供扫描入口和测试复用）。 */
export function runTasksQueryOnTasks(
    source: string,
    tasks: MdTask[],
    settings: MdTaskSettings,
    opts: {today?: string; scanned?: number; truncated?: boolean} = {},
): TasksQueryResult {
    const today = opts.today || todayKey();
    const plan = parseTasksQuery(source, settings, today);
    const scanned = opts.scanned ?? tasks.length;
    const truncated = !!opts.truncated;
    const byId = new Map<string, MdTask>();
    for (const t of tasks) if (t.taskId) byId.set(t.taskId, t);
    const ctx: TaskFilterCtx = {today, byId, allTasks: tasks, settings};
    let filtered = tasks.filter(t => plan.filters.every(f => f.test(t, ctx)));
    if (plan.sorts.length) {
        filtered = [...filtered].sort((a, b) => compareTasks(a, b, plan.sorts, today, ctx));
    }
    const total = filtered.length;
    if (plan.limit !== undefined) filtered = filtered.slice(0, plan.limit);

    let groups: TasksQueryGroup[] | null = null;
    if (plan.groupBy) {
        const map = new Map<string, TasksQueryGroup>();
        for (const t of filtered) {
            let g: {key: string; label: string};
            if (plan.groupByExpr) {
                const value = evalTaskExpression(plan.groupByExpr, t, ctx);
                const key = toTextForTaskExpr(value).trim();
                g = key ? {key, label: key} : {key: NO_GROUP, label: "（无）"};
            } else {
                g = groupLabelFor(t, plan.groupBy, today);
            }
            let entry = map.get(g.key);
            if (!entry) {
                entry = {key: g.key, label: g.label, tasks: []};
                map.set(g.key, entry);
            }
            entry.tasks.push(t);
        }
        groups = Array.from(map.values());
        if (!plan.sorts.length) {
            const natural = normalizeFieldName(plan.groupBy);
            if (natural === "status" || natural === "priority") {
                groups.sort((a, b) => groupOrderValue(a.key, plan.groupBy) - groupOrderValue(b.key, plan.groupBy));
            }
        }
        if (plan.groupReverse) groups.reverse();
    }
    return {
        ok: plan.errors.length === 0,
        errors: plan.errors,
        tasks: filtered,
        total,
        scanned,
        truncated,
        groups,
        groupBy: plan.groupBy,
        groupByExpr: plan.groupByExpr,
        groupReverse: plan.groupReverse,
        sorts: plan.sorts,
        limit: plan.limit,
        layout: plan.layout,
        columns: plan.columns,
        shortMode: plan.shortMode,
        hideBacklinks: plan.hideBacklinks,
        hideTaskCount: plan.hideTaskCount,
        hideGroupCount: plan.hideGroupCount,
        hideTags: plan.hideTags,
        hideId: plan.hideId,
        hideDependsOn: plan.hideDependsOn,
        hidePriority: plan.hidePriority,
        hideRecurrence: plan.hideRecurrence,
        hideToolbar: plan.hideToolbar,
        hideEditButton: plan.hideEditButton,
        hidePostponeButton: plan.hidePostponeButton,
        hideNestedBacklinks: plan.hideNestedBacklinks,
        hiddenDates: plan.hiddenDates,
        explain: plan.explain,
        instructions: plan.instructions,
        plan,
    };
}

/** 推迟任务行：有到期日改到期日，否则推迟计划日，都没有则补到期日为明天（参考 Tasks 推迟按钮）。 */
export function postponeMdTaskLine(rawLine: string, today: string): string {
    const m = /^(\s*)([-*+]|\d+[.)])\s+\[([^\]])\]\s+(.*)$/.exec(String(rawLine || ""));
    if (!m) return rawLine;
    let body = m[4];
    const dueMatch = /(?:📅|📆|🗓️?)\s*(\d{4}-\d{2}-\d{2})/u.exec(body);
    const scheduledMatch = /⏳\s*(\d{4}-\d{2}-\d{2})/u.exec(body);
    if (dueMatch) {
        body = body.replace(/((?:📅|📆|🗓️?)\s*)\d{4}-\d{2}-\d{2}/u, `$1${addDays(dueMatch[1], 1)}`);
    } else if (scheduledMatch) {
        body = body.replace(/(⏳\s*)\d{4}-\d{2}-\d{2}/u, `$1${addDays(scheduledMatch[1], 1)}`);
    } else {
        body = `${body.replace(/\s+$/, "")} 📅 ${addDays(today, 1)}`;
    }
    body = body.replace(/[ \t]{2,}/g, " ").trim();
    return `${m[1]}${m[2]} [${m[3]}] ${body}`;
}

/** 仅修改任务标题，保留行内日期/优先级/标签/ID/依赖/重复规则等元数据。 */
export function editMdTaskTitle(rawLine: string, title: string): string {
    const m = /^(\s*)([-*+]|\d+[.)])\s+\[([^\]])\]\s+(.*)$/.exec(String(rawLine || ""));
    if (!m) return rawLine;
    const nextTitle = String(title ?? "").replace(/\s+/g, " ").trim();
    if (!nextTitle) throw new Error("任务标题不能为空");
    const body = m[4];
    const metaRe = /(?:📅|📆|🗓️?|⏳|🛫|➕|✅|❌|🔺|⏫|🔼|🔽|⏬|🔁|🆔|⛔|🏁|\[[A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*\s*::\s*[^\]]*\]|(?:^|\s)#[^\s#]+)/u;
    const mm = metaRe.exec(body);
    const meta = mm ? body.slice(mm.index).trim() : "";
    return `${m[1]}${m[2]} [${m[3]}] ${[nextTitle, meta].filter(Boolean).join(" ")}`;
}

/** 运行 tasks 查询块：扫描工作区任务、过滤、排序、分组、限制。 */
export async function runTasksQuery(
    source: string,
    settings: MdTaskSettings,
    opts: {today?: string; currentPath?: string; currentText?: string; scanned?: number; truncated?: boolean} = {},
): Promise<TasksQueryResult> {
    const today = opts.today || todayKey();
    const overrides: Record<string, string> = {};
    if (opts.currentPath && typeof opts.currentText === "string") {
        overrides[normKey(opts.currentPath)] = opts.currentText;
    }
    let tasks: MdTask[] = [];
    let scanned = opts.scanned ?? 0;
    let truncated = !!opts.truncated;
    let scanError = "";
    try {
        const scan = await scanTasksShared(settings, overrides, opts.currentPath);
        tasks = scan.tasks;
        scanned = scan.scanned;
        truncated = scan.truncated;
    } catch (e) {
        scanError = `扫描任务失败：${(e as Error)?.message || e}`;
    }
    const result = runTasksQueryOnTasks(applyTasksQueryFileDefaults(source, opts.currentText), tasks, settings, {today, scanned, truncated});
    if (scanError) {
        result.errors.unshift(scanError);
        result.ok = false;
    }
    return result;
}

function normKey(p: string): string {
    const s = String(p || "").replace(/\\/g, "/");
    return s.startsWith("/") ? s : "/" + s.replace(/^\.?\/*/, "");
}

/** 供渲染器/测试复用：单条任务是否通过查询（不扫描，直接解析单行）。 */
export function taskMatchesQuery(task: MdTask, source: string, settings: MdTaskSettings, today = todayKey()): boolean {
    const plan = parseTasksQuery(source, settings, today);
    const byId = new Map<string, MdTask>();
    if (task.taskId) byId.set(task.taskId, task);
    const ctx: TaskFilterCtx = {today, byId, allTasks: [task], settings};
    return plan.filters.every(f => f.test(task, ctx));
}

export function taskOverdue(task: MdTask, today: string): boolean {
    return mdTaskOverdue(task, today);
}