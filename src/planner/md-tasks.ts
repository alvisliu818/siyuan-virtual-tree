// Markdown checkbox 任务（Obsidian Tasks / task-center / kanban 的按功能整合）。
//
// 不引入新的任务实体：直接扫描/修改工作区 Markdown 里的 GFM checkbox 行，
// 兼容 Obsidian Tasks 常用 emoji 元数据（due/scheduled/start/created/done/cancelled/
// recurrence/priority/tags/taskId/dependsOn），供 planner 的「任务」视图直接展示、
// 勾选、改期、改优先级、看板拖拽。所有写操作都只改动命中行，不动文件其余内容。
import {readTextFile, writeFile} from "../api/file";
import {listMarkdownFiles} from "../utils/markdown-files";
import {basename} from "../utils/path";

export interface MdTaskSettings {
    inboxPath: string;
    folders: string[];
    maxFiles: number;
}

export const DEFAULT_MD_TASK_SETTINGS: MdTaskSettings = {
    inboxPath: "/data/任务收件箱.md",
    folders: [],
    maxFiles: 2000,
};

export function normalizeMdTaskSettings(raw: any): MdTaskSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const inbox = typeof src.inboxPath === "string" && src.inboxPath.trim() ? src.inboxPath.trim() : DEFAULT_MD_TASK_SETTINGS.inboxPath;
    const folders = Array.isArray(src.folders)
        ? src.folders.map((x: any) => String(x || "").trim()).filter(Boolean)
        : [];
    const maxFiles = Math.max(50, Math.min(20000, Number(src.maxFiles) || DEFAULT_MD_TASK_SETTINGS.maxFiles));
    return {
        inboxPath: inbox.startsWith("/") ? inbox : `/${inbox}`,
        folders: folders.map((f: string) => (f.startsWith("/") ? f : `/${f}`)),
        maxFiles,
    };
}

export type MdTaskStatus = "todo" | "doing" | "done" | "cancelled";
export type MdTaskPriority = "highest" | "high" | "medium" | "low" | "lowest" | null;

export interface MdTask {
    id: string;
    path: string;
    line: number;
    raw: string;
    indent: string;
    bullet: string;
    statusChar: string;
    status: MdTaskStatus;
    title: string;
    due?: string;
    scheduled?: string;
    start?: string;
    created?: string;
    done?: string;
    cancelled?: string;
    recurrence?: string;
    priority: MdTaskPriority;
    tags: string[];
    heading: string;
    taskId?: string;
    dependsOn: string[];
}

export const STATUS_CHAR: Record<MdTaskStatus, string> = {
    todo: " ",
    doing: "/",
    done: "x",
    cancelled: "-",
};

const PRIORITY_EMOJI: {emoji: string; key: MdTaskPriority}[] = [
    {emoji: "🔺", key: "highest"},
    {emoji: "⏫", key: "high"},
    {emoji: "🔼", key: "medium"},
    {emoji: "🔽", key: "low"},
    {emoji: "⏬", key: "lowest"},
];

const DATE_FIELDS: {key: "due" | "scheduled" | "start" | "created" | "done" | "cancelled"; emoji: string}[] = [
    {key: "due", emoji: "📅"},
    {key: "scheduled", emoji: "⏳"},
    {key: "start", emoji: "🛫"},
    {key: "created", emoji: "➕"},
    {key: "done", emoji: "✅"},
    {key: "cancelled", emoji: "❌"},
];

const RE_TASK_LINE = /^(\s*)([-*+]|\d+[.)])\s+\[([^\]])\]\s+(.*)$/;
const RE_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const RE_DATE = /(?:📅|📆|🗓️?|⏳|🛫|➕|✅|❌)\s*(\d{4}-\d{2}-\d{2})/u;

function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function statusOfChar(ch: string): MdTaskStatus {
    const c = String(ch || " ").toLowerCase();
    if (c === "x" || c === "X") return "done";
    if (c === "-") return "cancelled";
    if (c === "/" || c === ">" || c === "<") return "doing";
    return "todo";
}

export function parseMdTaskLine(rawLine: string, path: string, line: number, heading = ""): MdTask | null {
    const m = RE_TASK_LINE.exec(rawLine);
    if (!m) return null;
    const [, indent, bullet, statusChar, body] = m;
    const status = statusOfChar(statusChar);
    const takeDate = (emoji: string): string | undefined => {
        const re = new RegExp(`${escapeRe(emoji)}\\s*(\\d{4}-\\d{2}-\\d{2})`, "u");
        return re.exec(body)?.[1];
    };
    const due = takeDate("📅") || takeDate("📆") || takeDate("🗓");
    const scheduled = takeDate("⏳");
    const start = takeDate("🛫");
    const created = takeDate("➕");
    const done = takeDate("✅");
    const cancelled = takeDate("❌");
    const recurrence = /🔁\s*(.+?)(?=\s+(?:[📅📆🗓⏳🛫➕✅❌🔺⏫🔼🔽⏬🆔⛔]|#)|$)/u.exec(body)?.[1]?.trim();
    const taskId = /🆔\s*([A-Za-z0-9_-]+)/u.exec(body)?.[1];
    const dependsRaw = /⛔\s*([^\s#]+)/u.exec(body)?.[1];
    const dependsOn = dependsRaw ? dependsRaw.split(",").map(s => s.trim()).filter(Boolean) : [];
    let priority: MdTaskPriority = null;
    for (const p of PRIORITY_EMOJI) {
        if (body.includes(p.emoji)) { priority = p.key; break; }
    }
    const tags = Array.from(new Set(Array.from(body.matchAll(/(^|\s)#([^\s#]+)/gu)).map(x => x[2]).filter(Boolean)));
    const title = stripTaskMetadata(body);
    return {
        id: `${path}#${line}`,
        path,
        line,
        raw: rawLine,
        indent,
        bullet,
        statusChar,
        status,
        title,
        due,
        scheduled,
        start,
        created,
        done,
        cancelled,
        recurrence,
        priority,
        tags,
        heading,
        taskId,
        dependsOn,
    };
}

function stripTaskMetadata(body: string): string {
    let s = String(body || "");
    for (const d of DATE_FIELDS) {
        s = s.replace(new RegExp(`${escapeRe(d.emoji)}\\s*\\d{4}-\\d{2}-\\d{2}`, "gu"), " ");
    }
    s = s.replace(/🗓️?\s*\d{4}-\d{2}-\d{2}/gu, " ");
    for (const p of PRIORITY_EMOJI) s = s.replaceAll(p.emoji, " ");
    s = s.replace(/🔁\s*.+?(?=\s+(?:[📅📆🗓⏳🛫➕✅❌🔺⏫🔼🔽⏬🆔⛔]|#)|$)/gu, " ");
    s = s.replace(/🆔\s*[A-Za-z0-9_-]+/gu, " ");
    s = s.replace(/⛔\s*[^\s#]+/gu, " ");
    s = s.replace(/(^|\s)#[^\s#]+/gu, "$1");
    return s.replace(/\s{2,}/g, " ").trim() || "(无标题)";
}

/** 解析一份 Markdown 文本里的全部任务（跳过 fenced code）。 */
export function parseMdTasksInText(text: string, path: string): MdTask[] {
    const out: MdTask[] = [];
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    let fence = "";
    let heading = "";
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = /^\s*(`{3,}|~{3,})/.exec(line);
        if (fm) {
            const mark = fm[1][0];
            if (!fence) fence = mark;
            else if (fence === mark) fence = "";
            continue;
        }
        if (fence) continue;
        const hm = RE_HEADING.exec(line);
        if (hm) {
            heading = hm[2].trim();
            continue;
        }
        const task = parseMdTaskLine(line, path, i + 1, heading);
        if (task) out.push(task);
    }
    return out;
}

export interface MdTaskScanResult {
    tasks: MdTask[];
    scanned: number;
    truncated: boolean;
}

export async function scanMdTasks(opts: MdTaskSettings, signal?: AbortSignal): Promise<MdTaskScanResult> {
    const settings = normalizeMdTaskSettings(opts);
    const roots = settings.folders.length ? settings.folders : undefined;
    const files = await listMarkdownFiles({maxFiles: settings.maxFiles, roots});
    const truncated = files.length >= settings.maxFiles;
    const tasks: MdTask[] = [];
    const CONCURRENCY = 8;
    let next = 0;
    const worker = async () => {
        for (;;) {
            if (signal?.aborted) return;
            const idx = next++;
            if (idx >= files.length) return;
            const file = files[idx];
            try {
                const text = await readTextFile(file.path);
                tasks.push(...parseMdTasksInText(text, file.path));
            } catch {
                // 单文件读取失败不影响全库扫描
            }
        }
    };
    await Promise.all(Array.from({length: CONCURRENCY}, () => worker()));
    tasks.sort((a, b) => {
        const ad = a.due || "9999-99-99";
        const bd = b.due || "9999-99-99";
        if (ad !== bd) return ad < bd ? -1 : 1;
        return a.path.localeCompare(b.path) || a.line - b.line;
    });
    return {tasks, scanned: files.length, truncated};
}

function rebuildLine(task: MdTask, next: {statusChar?: string; body?: string}): string {
    const statusChar = next.statusChar ?? task.statusChar;
    const m = RE_TASK_LINE.exec(task.raw)!;
    const body = next.body ?? m[4];
    return `${task.indent}${task.bullet} [${statusChar}] ${body}`;
}

function replaceBodyMetadata(body: string, emoji: string, newToken: string | null): string {
    let s = body;
    const re = new RegExp(`${escapeRe(emoji)}\\s*\\d{4}-\\d{2}-\\d{2}`, "gu");
    s = s.replace(re, " ").replace(/\s{2,}/g, " ").trim();
    if (newToken) s = `${s} ${emoji} ${newToken}`.trim();
    return s;
}

export function toggleMdTaskComplete(rawLine: string, complete: boolean, date: string): string {
    const task = parseMdTaskLine(rawLine, "", 0);
    if (!task) return rawLine;
    const m = RE_TASK_LINE.exec(rawLine)!;
    let body = m[4];
    if (complete) {
        body = replaceBodyMetadata(body, "✅", date);
        return `${m[1]}${m[2]} [x] ${body}`;
    }
    body = replaceBodyMetadata(body, "✅", null);
    return `${m[1]}${m[2]} [ ] ${body}`;
}

export function setMdTaskStatus(rawLine: string, status: MdTaskStatus, date: string): string {
    const task = parseMdTaskLine(rawLine, "", 0);
    if (!task) return rawLine;
    const m = RE_TASK_LINE.exec(rawLine)!;
    let body = m[4];
    if (status === "done") {
        body = replaceBodyMetadata(body, "✅", date);
        return `${m[1]}${m[2]} [x] ${body}`;
    }
    if (status === "cancelled") {
        body = replaceBodyMetadata(body, "❌", date);
        return `${m[1]}${m[2]} [-] ${body}`;
    }
    body = replaceBodyMetadata(body, "✅", null);
    body = replaceBodyMetadata(body, "❌", null);
    return `${m[1]}${m[2]} [${STATUS_CHAR[status]}] ${body}`;
}

export function setMdTaskDue(rawLine: string, date: string | null): string {
    const m = RE_TASK_LINE.exec(rawLine);
    if (!m) return rawLine;
    let body = m[4];
    body = body.replace(/(?:📅|📆|🗓️?)\s*\d{4}-\d{2}-\d{2}/gu, " ").replace(/\s{2,}/g, " ").trim();
    if (date) body = `${body} 📅 ${date}`.trim();
    return `${m[1]}${m[2]} [${m[3]}] ${body}`;
}

const PRIORITY_ORDER: MdTaskPriority[] = [null, "lowest", "low", "medium", "high", "highest"];

export function setMdTaskPriority(rawLine: string, priority: MdTaskPriority): string {
    const m = RE_TASK_LINE.exec(rawLine);
    if (!m) return rawLine;
    let body = m[4];
    for (const p of PRIORITY_EMOJI) body = body.replaceAll(p.emoji, " ");
    body = body.replace(/\s{2,}/g, " ").trim();
    const found = PRIORITY_EMOJI.find(p => p.key === priority);
    if (found) body = `${body} ${found.emoji}`.trim();
    return `${m[1]}${m[2]} [${m[3]}] ${body}`;
}

export function cycleMdTaskPriority(rawLine: string): string {
    const task = parseMdTaskLine(rawLine, "", 0);
    if (!task) return rawLine;
    const idx = PRIORITY_ORDER.indexOf(task.priority);
    return setMdTaskPriority(rawLine, PRIORITY_ORDER[(idx + 1) % PRIORITY_ORDER.length]);
}

/** 只改文件中指定行；如果该行已不是同一个任务（文件被别处改了），抛错让 UI 刷新。 */
export async function updateMdTaskLine(
    path: string,
    line: number,
    transform: (rawLine: string) => string,
): Promise<string> {
    const content = await readTextFile(path);
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const idx = line - 1;
    if (idx < 0 || idx >= lines.length || !RE_TASK_LINE.test(lines[idx])) {
        throw new Error("任务行已变化，请刷新后重试");
    }
    const next = transform(lines[idx]);
    if (next === lines[idx]) return next;
    lines[idx] = next;
    await writeFile(path, lines.join("\n"));
    return next;
}

export async function appendMdTask(settings: MdTaskSettings, line: string): Promise<void> {
    const s = normalizeMdTaskSettings(settings);
    let content = "";
    try {
        content = await readTextFile(s.inboxPath);
    } catch {
        content = "# 任务收件箱\n\n";
    }
    const clean = content.replace(/\r\n/g, "\n").replace(/\s*$/, "");
    const title = String(line || "").trim();
    if (!title) throw new Error("任务内容不能为空");
    const taskLine = /^- \[[^\]]\]\s/.test(title) ? title : `- [ ] ${title}`;
    await writeFile(s.inboxPath, `${clean}\n${taskLine}\n`);
}

export function mdTaskOverdue(task: MdTask, today: string): boolean {
    return (task.status === "todo" || task.status === "doing") && !!task.due && task.due < today;
}

export function mdTaskSourceLabel(task: MdTask): string {
    return `${basename(task.path)}:${task.line}`;
}