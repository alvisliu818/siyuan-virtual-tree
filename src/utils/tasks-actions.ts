// 参考 Obsidian Tasks 的命令面板能力：创建/编辑任务、切换完成、推迟、优先级/状态/日期行操作。
import {addDays} from "../planner/dates";
import {
    mdTaskRecurrenceFollowup,
    parseMdTaskLine,
    setMdTaskPriority,
    setMdTaskStatus,
    STATUS_CHAR,
    toggleMdTaskComplete,
    type MdTask,
    type MdTaskPriority,
    type MdTaskStatus,
    type MdTaskStatusDef,
} from "../planner/md-tasks";
import {editMdTaskTitle} from "./tasks-query";

export interface MdTaskEditFields {
    title: string;
    status: MdTaskStatus;
    /** 自定义状态符号；提供时优先于内置状态字符 */
    statusChar?: string;
    priority: MdTaskPriority;
    due?: string;
    scheduled?: string;
    start?: string;
    created?: string;
    done?: string;
    cancelled?: string;
    recurrence?: string;
    tags?: string[];
    taskId?: string;
    dependsOn?: string[];
}

export type MdTaskDateField = "due" | "scheduled" | "start" | "created" | "done" | "cancelled";

const DATE_TOKEN_RE: Record<MdTaskDateField, RegExp> = {
    due: /(?:📅|📆|🗓️?)\s*\d{4}-\d{2}-\d{2}/gu,
    scheduled: /⏳\s*\d{4}-\d{2}-\d{2}/gu,
    start: /🛫\s*\d{4}-\d{2}-\d{2}/gu,
    created: /➕\s*\d{4}-\d{2}-\d{2}/gu,
    done: /✅\s*\d{4}-\d{2}-\d{2}/gu,
    cancelled: /❌\s*\d{4}-\d{2}-\d{2}/gu,
};

const DATE_TOKEN_EMOJI: Record<MdTaskDateField, string> = {
    due: "📅",
    scheduled: "⏳",
    start: "🛫",
    created: "➕",
    done: "✅",
    cancelled: "❌",
};

const PRIORITY_EMOJI: Record<Exclude<MdTaskPriority, null>, string> = {
    highest: "🔺",
    high: "⏫",
    medium: "🔼",
    low: "🔽",
    lowest: "⏬",
};

const PRIORITY_VALUES: MdTaskPriority[] = ["highest", "high", "medium", "low", "lowest", null];

const TASK_LINE_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([^\]])\]\s+(.*)$/;
const LIST_LINE_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function isYmd(raw: string): boolean {
    const s = String(raw || "").trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return false;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const dt = new Date(y, mo - 1, d, 12, 0, 0, 0);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

function normalizeDate(raw: string | undefined): string {
    const s = String(raw ?? "").trim();
    if (!s) return "";
    return isYmd(s) ? s : "";
}

function normalizeSpaces(body: string): string {
    return body.replace(/[ \t]{2,}/g, " ").trim();
}

/** 归一化标签输入：支持空格、逗号、中文逗号分隔，去掉前导 #，去重。 */
export function normalizeMdTaskTags(raw: string | string[] | undefined): string[] {
    const parts = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,，;；]+/u);
    const out: string[] = [];
    for (const part of parts) {
        const tag = String(part || "").trim().replace(/^#+/, "").trim();
        if (tag && !out.includes(tag)) out.push(tag);
    }
    return out;
}

function replaceBodyDate(body: string, field: MdTaskDateField, date: string): string {
    let s = body.replace(DATE_TOKEN_RE[field], " ");
    s = normalizeSpaces(s);
    if (date) s = `${s} ${DATE_TOKEN_EMOJI[field]} ${date}`.trim();
    return s;
}

function rebuildTaskLine(rawLine: string, transformBody: (body: string) => string): string {
    const m = TASK_LINE_RE.exec(String(rawLine || ""));
    if (!m) return rawLine;
    const body = normalizeSpaces(transformBody(m[4]));
    return `${m[1]}${m[2]} [${m[3]}] ${body}`;
}

/** 修改任务行的某个日期 emoji 字段；date 为空串表示删除该字段。 */
export function setMdTaskDateField(rawLine: string, field: MdTaskDateField, date: string | null | undefined): string {
    const value = normalizeDate(date ?? "");
    return rebuildTaskLine(rawLine, body => replaceBodyDate(body, field, value));
}

/** 修改任务行的原始状态符号（自定义状态），不改变完成/取消日期的追加规则。 */
export function setMdTaskStatusChar(rawLine: string, statusChar: string): string {
    const ch = String(statusChar || " ").slice(0, 1) || " ";
    const m = TASK_LINE_RE.exec(String(rawLine || ""));
    if (!m) return rawLine;
    return `${m[1]}${m[2]} [${ch}] ${m[4]}`;
}

function replaceRecurrence(body: string, recurrence: string): string {
    let s = normalizeSpaces(body.replace(/🔁\s*.+?(?=\s+(?:[📅📆🗓⏳🛫➕✅❌🔺⏫🔼🔽⏬🆔⛔🏁]|#)|$)/gu, " "));
    if (recurrence) s = `${s} 🔁 ${recurrence}`.trim();
    return s;
}

function replaceTaskId(body: string, taskId: string): string {
    let s = normalizeSpaces(body.replace(/🆔\s*[A-Za-z0-9_-]+/gu, " "));
    if (taskId) s = `${s} 🆔 ${taskId}`.trim();
    return s;
}

function replaceDependsOn(body: string, dependsOn: string[]): string {
    let s = normalizeSpaces(body.replace(/⛔\s*[^\s#]+/gu, " "));
    if (dependsOn.length) s = `${s} ⛔ ${dependsOn.join(",")}`.trim();
    return s;
}

function replaceTags(body: string, tags: string[]): string {
    let s = normalizeSpaces(body.replace(/(^|\s)#[^\s#]+/gu, "$1"));
    if (tags.length) s = `${s} ${tags.map(t => `#${t}`).join(" ")}`.trim();
    return s;
}

/** 用表单字段改写已有任务行；保留标题与未编辑的扩展元数据（如 [owner:: alice]、🏁）。 */
export function applyMdTaskEdit(
    rawLine: string,
    fields: MdTaskEditFields,
    customStatuses: MdTaskStatusDef[] = [],
    today = "",
): string {
    const task = parseMdTaskLine(rawLine, "", 0, "", customStatuses);
    if (!task) throw new Error("当前行不是 Markdown 任务");
    const inlineTags = Array.from(String(fields.title || "").matchAll(/(^|\s)#([^\s#]+)/gu)).map(m => m[2]);
    const cleanTitle = String(fields.title || "").replace(/(^|\s)#[^\s#]+/gu, "$1").replace(/\s+/g, " ").trim();
    if (!cleanTitle) throw new Error("任务标题不能为空");
    const tags = normalizeMdTaskTags([...(fields.tags || []), ...inlineTags]);
    const effectiveToday = today || new Date().toISOString().slice(0, 10);
    const effDone = fields.status === "done"
        ? (normalizeDate(fields.done) || task.done || effectiveToday)
        : normalizeDate(fields.done ?? task.done);
    const effCancelled = fields.status === "cancelled"
        ? (normalizeDate(fields.cancelled) || task.cancelled || effectiveToday)
        : normalizeDate(fields.cancelled ?? task.cancelled);
    const statusDate = fields.status === "done" ? effDone : fields.status === "cancelled" ? effCancelled : effectiveToday;
    let next = editMdTaskTitle(rawLine, cleanTitle);
    next = setMdTaskStatus(next, fields.status || task.status, statusDate);
    if (fields.statusChar && fields.statusChar !== STATUS_CHAR[fields.status || task.status]) {
        next = setMdTaskStatusChar(next, fields.statusChar);
    }
    next = setMdTaskPriority(next, fields.priority ?? task.priority);
    const dates: Record<MdTaskDateField, string> = {
        due: normalizeDate(fields.due !== undefined ? fields.due : task.due),
        scheduled: normalizeDate(fields.scheduled !== undefined ? fields.scheduled : task.scheduled),
        start: normalizeDate(fields.start !== undefined ? fields.start : task.start),
        created: normalizeDate(fields.created !== undefined ? fields.created : task.created),
        done: effDone,
        cancelled: effCancelled,
    };
    for (const field of ["due", "scheduled", "start", "created", "done", "cancelled"] as MdTaskDateField[]) {
        next = setMdTaskDateField(next, field, dates[field]);
    }
    const recurrence = fields.recurrence !== undefined ? String(fields.recurrence || "").replace(/^🔁\s*/u, "").trim() : (task.recurrence || "");
    const taskId = fields.taskId !== undefined ? String(fields.taskId || "").trim().replace(/^🆔\s*/u, "") : (task.taskId || "");
    const dependsOn = fields.dependsOn !== undefined
        ? fields.dependsOn.map(x => String(x || "").trim().replace(/^⛔\s*/u, "")).filter(Boolean)
        : (task.dependsOn || []);
    next = rebuildTaskLine(next, body => {
        let b = replaceRecurrence(body, recurrence);
        b = replaceTaskId(b, taskId);
        b = replaceDependsOn(b, dependsOn);
        b = replaceTags(b, tags);
        return b;
    });
    return next;
}

/** 按表单字段构造一条新的 Tasks 兼容 Markdown 任务行。 */
export function buildMdTaskLine(fields: MdTaskEditFields, customStatuses: MdTaskStatusDef[] = []): string {
    const inlineTags = Array.from(String(fields.title || "").matchAll(/(^|\s)#([^\s#]+)/gu)).map(m => m[2]);
    const title = String(fields.title || "").replace(/(^|\s)#[^\s#]+/gu, "$1").replace(/\s+/g, " ").trim();
    if (!title) throw new Error("任务标题不能为空");
    const tags = normalizeMdTaskTags([...(fields.tags || []), ...inlineTags]);
    const status = fields.status || "todo";
    let char = STATUS_CHAR[status] || " ";
    if (fields.statusChar) {
        const custom = customStatuses.find(c => c.symbol === fields.statusChar);
        if (custom) char = custom.symbol;
        else if (fields.statusChar.length === 1) char = fields.statusChar;
    }
    const parts: string[] = [title];
    const dateFields: Array<[MdTaskDateField, string | undefined]> = [
        ["due", fields.due],
        ["scheduled", fields.scheduled],
        ["start", fields.start],
        ["created", fields.created],
        ["done", fields.done],
        ["cancelled", fields.cancelled],
    ];
    for (const [field, raw] of dateFields) {
        const d = normalizeDate(raw);
        if (d) parts.push(`${DATE_TOKEN_EMOJI[field]} ${d}`);
    }
    const rec = String(fields.recurrence || "").replace(/^🔁\s*/u, "").trim();
    if (rec) parts.push(`🔁 ${rec}`);
    if (fields.priority && PRIORITY_EMOJI[fields.priority]) parts.push(PRIORITY_EMOJI[fields.priority]);
    const id = String(fields.taskId || "").trim().replace(/^🆔\s*/u, "");
    if (id) parts.push(`🆔 ${id}`);
    const deps = (fields.dependsOn || []).map(x => String(x || "").trim().replace(/^⛔\s*/u, "")).filter(Boolean);
    if (deps.length) parts.push(`⛔ ${deps.join(",")}`);
    for (const tag of tags) parts.push(`#${tag}`);
    return `- [${char}] ${parts.join(" ")}`;
}

export interface ToggleMdTaskDoneResult {
    line: string;
    spawnedLine?: string;
    created?: boolean;
}

/**
 * 参考 Tasks 的 Toggle task done：
 * - 任务行：在完成/未完成之间切换（完成时可选写完成日，并生成重复任务下一行）；
 * - 普通列表项：追加 `[ ]` 变成任务；
 * - 其他行（包括空行）：缩进前加 `- [ ] ` 变成任务。
 */
export function toggleMdTaskDoneFromLine(
    rawLine: string,
    today: string,
    includeDoneDate = true,
    customStatuses: MdTaskStatusDef[] = [],
): ToggleMdTaskDoneResult {
    const line = String(rawLine ?? "");
    const task = parseMdTaskLine(line, "", 0, "", customStatuses);
    if (task) {
        const complete = task.status !== "done";
        const next = toggleMdTaskComplete(line, complete, includeDoneDate ? today : "");
        const spawned = complete && includeDoneDate ? mdTaskRecurrenceFollowup(line, today) : null;
        return {line: next, spawnedLine: spawned || undefined};
    }
    const lm = LIST_LINE_RE.exec(line);
    if (lm) {
        return {line: `${lm[1]}${lm[2]} [ ] ${lm[3]}`, created: true};
    }
    const indent = /^[ \t]*/.exec(line)?.[0] || "";
    return {line: `${indent}- [ ] ${line.trim()}`, created: true};
}

/** 优先级/状态的简单校验与归一化，供命令对话框与行命令复用。 */
export function normalizeMdTaskPriorityValue(raw: unknown): MdTaskPriority {
    const s = String(raw ?? "").trim().toLowerCase();
    if ((PRIORITY_VALUES as unknown[]).includes(s)) return (s || null) as MdTaskPriority;
    const map: Record<string, MdTaskPriority> = {
        highest: "highest", "最高": "highest",
        high: "high", "高": "high",
        medium: "medium", normal: "medium", "中": "medium", "普通": "medium",
        low: "low", "低": "low",
        lowest: "lowest", "最低": "lowest",
        none: null, "": null, "无": null, "无优先级": null,
    };
    return map[s] ?? null;
}

export function normalizeMdTaskStatusValue(raw: unknown): MdTaskStatus {
    const s = String(raw ?? "").trim().toLowerCase();
    if (s === "todo" || s === "doing" || s === "done" || s === "cancelled") return s;
    if (s === "canceled") return "cancelled";
    if (s === "in-progress" || s === "in_progress" || s === "in progress" || s === "started") return "doing";
    if (s === "complete" || s === "completed") return "done";
    return "todo";
}

export {addDays};