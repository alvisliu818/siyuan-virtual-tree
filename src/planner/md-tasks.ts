// Markdown checkbox 任务（Obsidian Tasks / task-center / kanban 的按功能整合）。
//
// 不引入新的任务实体：直接扫描/修改工作区 Markdown 里的 GFM checkbox 行，
// 兼容 Obsidian Tasks 常用 emoji 元数据（due/scheduled/start/created/done/cancelled/
// recurrence/priority/tags/taskId/dependsOn），供 planner 的「任务」视图直接展示、
// 勾选、改期、改优先级、看板拖拽。所有写操作都只改动命中行，不动文件其余内容。
import {mkdir, readTextFile, writeFile} from "../api/file";
import {listMarkdownFiles} from "../utils/markdown-files";
import {basename} from "../utils/path";

export const MD_TASK_STORAGE_KEY = "md-tasks.json";

export type MdTaskDefaultView = "inbox" | "today" | "upcoming" | "eisenhower" | "board" | "calendar" | "done";
const MD_TASK_VIEWS: MdTaskDefaultView[] = ["inbox", "today", "upcoming", "eisenhower", "board", "calendar", "done"];

export interface MdTaskStatusDef {
    symbol: string;
    name: string;
    type: MdTaskStatus;
}

export interface TasksQueryPreset {
    name: string;
    query: string;
}

export interface MdTaskSettings {
    inboxPath: string;
    /** 快速新建任务插入到收件箱的哪个标题下（默认 `## Tasks`，找不到该标题时追加到文件末尾）。 */
    quickAddHeading: string;
    /** 打开「Markdown 任务」视图时默认展示的视图。 */
    defaultView: MdTaskDefaultView;
    /** 收件箱视图是否也显示已完成 / 已取消任务。 */
    includeCompleted: boolean;
    /** 勾选完成时是否追加 `✅ YYYY-MM-DD`。 */
    doneDate: boolean;
    folders: string[];
    maxFiles: number;
    /** 扫描结果超过后只保留前 N 条，避免大库卡顿（参考 task-center maxTasks）。 */
    maxTasks: number;
    globalFilter: string;
    reminders: boolean;
    reminderHour: number;
    lastReminderDate?: string;
    /** 「从任务新建笔记」的目标目录；留空 = 与任务所在 Markdown 同目录。 */
    convertNoteFolder?: string;
    /** 「从任务新建笔记」使用的 Markdown 模板路径（支持 {{title}}/Templater 变量）；留空 = 默认正文。 */
    convertNoteTemplate?: string;
    /** Obsidian Tasks 自定义状态（符号 / 名称 / 类型）。 */
    customStatuses: MdTaskStatusDef[];
    /** 附加到所有 tasks 查询块末尾的全局查询行。 */
    globalQuery: string;
    /** tasks 查询块可用的预设（首行 `preset: 名称`）。 */
    queryPresets: TasksQueryPreset[];
}

export const DEFAULT_MD_TASK_SETTINGS: MdTaskSettings = {
    inboxPath: "/data/任务收件箱.md",
    quickAddHeading: "## Tasks",
    defaultView: "today",
    includeCompleted: false,
    doneDate: true,
    folders: [],
    maxFiles: 2000,
    maxTasks: 2000,
    globalFilter: "",
    reminders: false,
    reminderHour: 9,
    convertNoteFolder: "",
    convertNoteTemplate: "",
    customStatuses: [],
    globalQuery: "",
    queryPresets: [],
};

const STATUS_TYPE_ALIASES: Record<string, MdTaskStatus> = {
    todo: "todo",
    "not started": "todo",
    "in-progress": "doing",
    "in_progress": "doing",
    "in progress": "doing",
    doing: "doing",
    started: "doing",
    done: "done",
    complete: "done",
    completed: "done",
    cancelled: "cancelled",
    canceled: "cancelled",
    cancel: "cancelled",
};

export function normalizeMdTaskStatusType(raw: any): MdTaskStatus {
    const key = String(raw || "").trim().toLowerCase();
    return STATUS_TYPE_ALIASES[key] || "todo";
}

const STATUS_TYPE_LABEL: Record<MdTaskStatus, string> = {
    todo: "待办",
    doing: "进行中",
    done: "完成",
    cancelled: "已取消",
};

export function normalizeCustomStatuses(raw: any): MdTaskStatusDef[] {
    const out: MdTaskStatusDef[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(raw) ? raw : [];
    for (const item of list) {
        if (!item) continue;
        const symbol = typeof item === "string" ? "" : String(item.symbol ?? item.char ?? "").slice(0, 1);
        if (!symbol || /\s/.test(symbol) || symbol === "]" || symbol === "[") continue;
        if (seen.has(symbol)) continue;
        seen.add(symbol);
        const type = normalizeMdTaskStatusType(item.type ?? item.statusType);
        const name = String(item.name || item.label || "").trim() || STATUS_TYPE_LABEL[type];
        out.push({symbol, name, type});
    }
    return out.slice(0, 32);
}

/** 设置页文本域格式：每行 `符号|类型|名称`（类型 todo/doing/done/cancelled）。 */
export function parseCustomStatusLines(text: string): MdTaskStatusDef[] {
    const out: MdTaskStatusDef[] = [];
    for (const rawLine of String(text || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const parts = line.split(/[|｜]/).map(x => x.trim());
        if (!parts[0]) continue;
        const symbol = Array.from(parts[0])[0];
        const type = normalizeMdTaskStatusType(parts[1] || "todo");
        const name = parts[2] || STATUS_TYPE_LABEL[type];
        out.push({symbol, type, name});
    }
    return normalizeCustomStatuses(out);
}

export function formatCustomStatusLines(defs: MdTaskStatusDef[]): string {
    return normalizeCustomStatuses(defs).map(d => `${d.symbol}|${d.type}|${d.name}`).join("\n");
}

export function parseQueryPresetLines(text: string): TasksQueryPreset[] {
    const out: TasksQueryPreset[] = [];
    const seen = new Set<string>();
    for (const rawLine of String(text || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const m = /^(.+?)\s*(?:\||｜|=|:)\s*(.+)$/.exec(line);
        if (!m) continue;
        const name = m[1].trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        out.push({name, query: m[2].trim()});
    }
    return out;
}

export function formatQueryPresetLines(presets: TasksQueryPreset[]): string {
    return (Array.isArray(presets) ? presets : [])
        .filter(p => p && p.name && p.query)
        .map(p => `${p.name}|${String(p.query).replace(/\r?\n/g, " ")}`)
        .join("\n");
}

function normalizeQueryPresets(raw: any): TasksQueryPreset[] {
    const out: TasksQueryPreset[] = [];
    const seen = new Set<string>();
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (!item) continue;
            const name = String(item.name || "").trim();
            const query = String(item.query || "").replace(/\r\n/g, "\n").trim();
            if (!name || !query || seen.has(name.toLowerCase())) continue;
            seen.add(name.toLowerCase());
            out.push({name, query});
        }
    } else if (raw && typeof raw === "object") {
        for (const [name, query] of Object.entries(raw)) {
            const n = String(name || "").trim();
            const q = String(query || "").trim();
            if (!n || !q || seen.has(n.toLowerCase())) continue;
            seen.add(n.toLowerCase());
            out.push({name: n, query: q});
        }
    }
    return out.slice(0, 40);
}

export async function loadMdTaskSettings(plugin: any): Promise<MdTaskSettings> {
    try {
        return normalizeMdTaskSettings(await plugin?.loadData?.(MD_TASK_STORAGE_KEY));
    } catch {
        return {...DEFAULT_MD_TASK_SETTINGS};
    }
}

export function normalizeMdTaskSettings(raw: any): MdTaskSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const inbox = typeof src.inboxPath === "string" && src.inboxPath.trim() ? src.inboxPath.trim() : DEFAULT_MD_TASK_SETTINGS.inboxPath;
    const folders = Array.isArray(src.folders)
        ? src.folders.map((x: any) => String(x || "").trim()).filter(Boolean)
        : [];
    const maxFiles = Math.max(50, Math.min(20000, Number(src.maxFiles) || DEFAULT_MD_TASK_SETTINGS.maxFiles));
    const maxTasks = Math.max(100, Math.min(20000, Number(src.maxTasks) || DEFAULT_MD_TASK_SETTINGS.maxTasks));
    const rawHour = Number(src.reminderHour);
    const reminderHour = Number.isFinite(rawHour)
        ? Math.max(0, Math.min(23, Math.round(rawHour)))
        : DEFAULT_MD_TASK_SETTINGS.reminderHour;
    const normNotePath = (rawVal: any, trimFolder: boolean): string => {
        let v = String(rawVal || "").trim().replace(/\\/g, "/");
        if (!v) return "";
        if (trimFolder) v = v.replace(/\/+$/, "");
        if (!v) return "";
        if (!v.startsWith("/") && !/^[A-Za-z]:\//.test(v)) v = `/data/${v.replace(/^\.?\/*/, "")}`;
        return v;
    };
    const quickAddHeading = typeof src.quickAddHeading === "string" && src.quickAddHeading.trim()
        ? src.quickAddHeading.trim()
        : DEFAULT_MD_TASK_SETTINGS.quickAddHeading;
    const defaultView = MD_TASK_VIEWS.includes(src.defaultView as MdTaskDefaultView)
        ? src.defaultView as MdTaskDefaultView
        : DEFAULT_MD_TASK_SETTINGS.defaultView;
    return {
        inboxPath: inbox.startsWith("/") ? inbox : `/${inbox}`,
        quickAddHeading,
        defaultView,
        includeCompleted: src.includeCompleted === true,
        doneDate: src.doneDate !== false,
        folders: folders.map((f: string) => (f.startsWith("/") ? f : `/${f}`)),
        maxFiles,
        maxTasks,
        globalFilter: String(src.globalFilter || "").trim(),
        reminders: src.reminders === true,
        reminderHour,
        lastReminderDate: typeof src.lastReminderDate === "string" ? src.lastReminderDate : "",
        convertNoteFolder: normNotePath(src.convertNoteFolder, true),
        convertNoteTemplate: normNotePath(src.convertNoteTemplate, false),
        customStatuses: normalizeCustomStatuses(src.customStatuses),
        globalQuery: String(src.globalQuery || "").replace(/\r\n/g, "\n").trim(),
        queryPresets: normalizeQueryPresets(src.queryPresets),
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
    /** 状态显示名（自定义状态名；未配置时用内置中文标签）。 */
    statusName: string;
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
    /** Obsidian Tasks / Dataview 行内字段，如 [priority:: high]、[owner:: alice] */
    metadata?: Record<string, string>;
    /** 任务下方缩进说明行（去掉缩进与列表符号） */
    description?: string[];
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

function statusOfChar(ch: string, customStatuses: MdTaskStatusDef[] = []): {status: MdTaskStatus; name: string} {
    const raw = String(ch || " ");
    for (const def of customStatuses) {
        if (def.symbol === raw) return {status: def.type, name: def.name};
    }
    const c = raw.toLowerCase();
    if (c === "x") return {status: "done", name: "完成"};
    if (c === "-") return {status: "cancelled", name: "已取消"};
    if (c === "/" || c === ">" || c === "<") return {status: "doing", name: "进行中"};
    return {status: "todo", name: "待办"};
}

export function parseMdTaskLine(
    rawLine: string,
    path: string,
    line: number,
    heading = "",
    customStatuses: MdTaskStatusDef[] = [],
): MdTask | null {
    const m = RE_TASK_LINE.exec(rawLine);
    if (!m) return null;
    const [, indent, bullet, statusChar, body] = m;
    const st = statusOfChar(statusChar, customStatuses);
    const status = st.status;
    const takeDate = (emoji: string): string | undefined => {
        const re = new RegExp(`${escapeRe(emoji)}\\s*(\\d{4}-\\d{2}-\\d{2})`, "u");
        return re.exec(body)?.[1];
    };
    const metadata: Record<string, string> = {};
    for (const mm of body.matchAll(/\[([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)\s*::\s*([^\]]*)\]/gu)) {
        const k = mm[1].trim().toLowerCase();
        const v = mm[2].trim();
        if (k) metadata[k] = v;
    }
    const metaDate = (key: string): string | undefined => {
        const m = /(\d{4})-(\d{2})-(\d{2})/.exec(metadata[key] || "");
        return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
    };
    const dueMeta = takeDate("📅") || takeDate("📆") || takeDate("🗓");
    const scheduledMeta = takeDate("⏳");
    const startMeta = takeDate("🛫");
    const created = takeDate("➕");
    const done = takeDate("✅");
    const cancelled = takeDate("❌");
    const recurrence = /🔁\s*(.+?)(?=\s+(?:[📅📆🗓⏳🛫➕✅❌🔺⏫🔼🔽⏬🆔⛔🏁]|#)|$)/u.exec(body)?.[1]?.trim();
    const taskId = /🆔\s*([A-Za-z0-9_-]+)/u.exec(body)?.[1];
    const dependsRaw = /⛔\s*([^\s#]+)/u.exec(body)?.[1];
    const dependsOn = dependsRaw ? dependsRaw.split(",").map(s => s.trim()).filter(Boolean) : [];
    let priority: MdTaskPriority = null;
    for (const p of PRIORITY_EMOJI) {
        if (body.includes(p.emoji)) { priority = p.key; break; }
    }
    if (!priority && metadata.priority) {
        const pm: Record<string, MdTaskPriority> = {
            highest: "highest", high: "high", medium: "medium", normal: "medium", low: "low", lowest: "lowest",
            "最高": "highest", "高": "high", "中": "medium", "低": "low", "最低": "lowest",
        };
        priority = pm[metadata.priority.toLowerCase()] ?? null;
    }
    const due = dueMeta || metaDate("due");
    const scheduled = scheduledMeta || metaDate("scheduled");
    const start = startMeta || metaDate("start");
    const tags = Array.from(new Set([
        ...Array.from(body.matchAll(/(^|\s)#([^\s#]+)/gu)).map(x => x[2]).filter(Boolean),
    ]));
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
        statusName: st.name,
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
        metadata,
        description: [],
    };
}

function stripTaskMetadata(body: string): string {
    let s = String(body || "");
    for (const d of DATE_FIELDS) {
        s = s.replace(new RegExp(`${escapeRe(d.emoji)}\\s*\\d{4}-\\d{2}-\\d{2}`, "gu"), " ");
    }
    s = s.replace(/🗓️?\s*\d{4}-\d{2}-\d{2}/gu, " ");
    for (const p of PRIORITY_EMOJI) s = s.replaceAll(p.emoji, " ");
    s = s.replace(/🔁\s*.+?(?=\s+(?:[📅📆🗓⏳🛫➕✅❌🔺⏫🔼🔽⏬🆔⛔🏁]|#)|$)/gu, " ");
    s = s.replace(/🆔\s*[A-Za-z0-9_-]+/gu, " ");
    s = s.replace(/⛔\s*[^\s#]+/gu, " ");
    // 🏁 完成标记（Tasks 7.4）：完成日期不留在标题里
    s = s.replace(/🏁\s*\d{4}-\d{2}-\d{2}/gu, " ");
    s = s.replace(/\[([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)\s*::\s*([^\]]*)\]/gu, " ");
    s = s.replace(/(^|\s)#[^\s#]+/gu, "$1");
    return s.replace(/\s{2,}/g, " ").trim() || "(无标题)";
}

/** 解析一份 Markdown 文本里的全部任务（跳过 fenced code）。 */
export function parseMdTasksInText(text: string, path: string, customStatuses: MdTaskStatusDef[] = []): MdTask[] {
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
        const task = parseMdTaskLine(line, path, i + 1, heading, customStatuses);
        if (task) {
            const desc: string[] = [];
            for (let j = i + 1; j < lines.length; j++) {
                const next = lines[j];
                if (!next.trim()) break;
                if (RE_TASK_LINE.test(next)) break;
                if (/^[ \t]+\S/.test(next)) {
                    const cleaned = next
                        .replace(/^[ \t]+/, "")
                        .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
                        .trim();
                    if (cleaned) desc.push(cleaned);
                    continue;
                }
                break;
            }
            if (desc.length) task.description = desc;
            out.push(task);
        }
    }
    return out;
}

/** 改写任务下方的缩进说明行；传入空串则清除说明。 */
export async function setMdTaskDescription(path: string, line: number, description: string): Promise<void> {
    const content = await readTextFile(path);
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const idx = line - 1;
    if (idx < 0 || idx >= lines.length || !RE_TASK_LINE.test(lines[idx])) {
        throw new Error("任务行已变化，请刷新后重试");
    }
    const newDesc = String(description || "")
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => `  - ${s}`);
    let end = idx + 1;
    while (end < lines.length) {
        const ln = lines[end];
        if (!ln.trim()) break;
        if (/^[ \t]+\S/.test(ln) && !RE_TASK_LINE.test(ln)) {
            end++;
            continue;
        }
        break;
    }
    lines.splice(idx + 1, end - (idx + 1), ...newDesc);
    await writeFile(path, lines.join(eol));
}

export interface MdTaskScanResult {
    tasks: MdTask[];
    scanned: number;
    truncated: boolean;
}

export async function scanMdTasks(
    opts: MdTaskSettings,
    signal?: AbortSignal,
    overrides?: Record<string, string>,
): Promise<MdTaskScanResult> {
    const settings = normalizeMdTaskSettings(opts);
    const roots = settings.folders.length ? settings.folders : undefined;
    const files = await listMarkdownFiles({maxFiles: settings.maxFiles, roots});
    const truncated = files.length >= settings.maxFiles;
    const tasks: MdTask[] = [];
    const normOverride: Record<string, string> = {};
    const normKey = (p: string) => {
        const s = String(p || "").replace(/\\/g, "/");
        return s.startsWith("/") ? s : "/" + s.replace(/^\.?\/*/, "");
    };
    if (overrides) {
        for (const [k, v] of Object.entries(overrides)) normOverride[normKey(k)] = String(v);
    }
    const CONCURRENCY = 8;
    let next = 0;
    const worker = async () => {
        for (;;) {
            if (signal?.aborted) return;
            const idx = next++;
            if (idx >= files.length) return;
            const file = files[idx];
            try {
                const normPath = normKey(file.path);
                const text = Object.prototype.hasOwnProperty.call(normOverride, normPath)
                    ? normOverride[normPath]
                    : await readTextFile(file.path);
                const parsed = parseMdTasksInText(text, file.path, settings.customStatuses);
                const filter = settings.globalFilter.toLowerCase();
                tasks.push(...(filter ? parsed.filter(t => t.raw.toLowerCase().includes(filter)) : parsed));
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
    const tasksTruncated = tasks.length > settings.maxTasks;
    return {tasks: tasksTruncated ? tasks.slice(0, settings.maxTasks) : tasks, scanned: files.length, truncated: truncated || tasksTruncated};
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
        body = replaceBodyMetadata(body, "✅", date ? date : null);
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
        body = replaceBodyMetadata(body, "✅", date ? date : null);
        return `${m[1]}${m[2]} [x] ${body}`;
    }
    if (status === "cancelled") {
        body = replaceBodyMetadata(body, "❌", date ? date : null);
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
    const res = await updateMdTaskLineEx(path, line, transform);
    return res.raw;
}

function parseYmd(key: string): Date | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || "").trim());
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const dt = new Date(y, mo - 1, d, 12, 0, 0, 0);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d ? dt : null;
}

function fmtYmd(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDaysYmd(key: string, n: number): string {
    const d = parseYmd(key);
    if (!d) return key;
    d.setDate(d.getDate() + n);
    return fmtYmd(d);
}

function addMonthsYmd(key: string, n: number): string {
    const d = parseYmd(key);
    if (!d) return key;
    const day = d.getDate();
    const target = new Date(d.getFullYear(), d.getMonth() + n, 1, 12, 0, 0, 0);
    const last = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12, 0, 0, 0).getDate();
    target.setDate(Math.min(day, last));
    return fmtYmd(target);
}

const WEEKDAY_INDEX: Record<string, number> = {
    sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
    wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
    fri: 5, friday: 5, sat: 6, saturday: 6,
};

/** 解析 Obsidian Tasks 风格重复规则，返回严格晚于 baseDate 的下一次日期（无法识别返回 null）。 */
export function nextRecurrenceDate(rule: string, baseDate: string): string | null {
    const text = String(rule || "").replace(/\u{1F501}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
    const base = parseYmd(baseDate);
    if (!text || !base) return null;

    if (/\bevery\s+(?:weekday|weekdays)\b/.test(text)) {
        let k = addDaysYmd(baseDate, 1);
        for (let i = 0; i < 7; i++) {
            const d = parseYmd(k);
            if (d && d.getDay() >= 1 && d.getDay() <= 5) return k;
            k = addDaysYmd(k, 1);
        }
        return null;
    }
    const unitMatch = /\bevery\s+(?:(\d+)\s+)?(day|days|week|weeks|month|months|year|years)\b/.exec(text);
    if (unitMatch) {
        const n = Math.max(1, Number(unitMatch[1] || 1));
        const unit = unitMatch[2];
        if (unit.startsWith("day")) return addDaysYmd(baseDate, n);
        if (unit.startsWith("week")) {
            const onMatch = /\bon\s+([a-z,\s]+)/.exec(text);
            if (onMatch) {
                const days = new Set<number>();
                for (const part of onMatch[1].split(/[,\s]+/)) {
                    if (WEEKDAY_INDEX[part] !== undefined) days.add(WEEKDAY_INDEX[part]);
                }
                if (days.size) {
                    let k = addDaysYmd(baseDate, 1);
                    for (let i = 0; i < 7 * n * 2; i++) {
                        const d = parseYmd(k);
                        if (d && days.has(d.getDay())) return k;
                        k = addDaysYmd(k, 1);
                    }
                }
            }
            return addDaysYmd(baseDate, 7 * n);
        }
        if (unit.startsWith("month")) {
            const onMatch = /\bon\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/.exec(text);
            if (onMatch) {
                const day = Math.max(1, Math.min(31, Number(onMatch[1])));
                let key = baseDate;
                for (let i = 0; i < 13; i++) {
                    const next = addMonthsYmd(key, i === 0 ? n : 1);
                    const y = Number(next.slice(0, 4)), m = Number(next.slice(5, 7));
                    const last = new Date(y, m, 0, 12, 0, 0, 0).getDate();
                    const candidate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
                    if (candidate > baseDate) return candidate;
                }
            }
            return addMonthsYmd(baseDate, n);
        }
        if (unit.startsWith("year")) return addMonthsYmd(baseDate, 12 * n);
    }
    const weekdayMatch = /\bevery\s+([a-z]+)\b/.exec(text);
    if (weekdayMatch && WEEKDAY_INDEX[weekdayMatch[1]] !== undefined) {
        const targetDay = WEEKDAY_INDEX[weekdayMatch[1]];
        let k = addDaysYmd(baseDate, 1);
        for (let i = 0; i < 14; i++) {
            const d = parseYmd(k);
            if (d && d.getDay() === targetDay) return k;
            k = addDaysYmd(k, 1);
        }
    }
    return null;
}

/** 完成重复任务后生成下一次待办行；无法识别重复规则时返回 null。 */
export function mdTaskRecurrenceFollowup(rawLine: string, completedDate: string): string | null {
    const task = parseMdTaskLine(rawLine, "", 0);
    if (!task || !task.recurrence) return null;
    if (task.status === "done" || task.status === "cancelled") return null;
    const rule = task.recurrence.replace(/^\u{1F501}\s*/u, "");
    const whenDone = /\bwhen\s+done\b/i.test(rule);
    const base = whenDone ? completedDate : (task.due || task.scheduled || task.start || completedDate);
    const nextDate = nextRecurrenceDate(rule, base);
    if (!nextDate) return null;
    const m = RE_TASK_LINE.exec(rawLine);
    if (!m) return null;
    let body = m[4];
    body = body.replace(/✅\s*\d{4}-\d{2}-\d{2}/gu, " ");
    body = body.replace(/❌\s*\d{4}-\d{2}-\d{2}/gu, " ");
    body = body.replace(/🆔\s*\S+/gu, " ");
    if (task.due) {
        body = body.replace(/(?:📅|📆|🗓️?)\s*\d{4}-\d{2}-\d{2}/u, `📅 ${nextDate}`);
    } else if (task.scheduled) {
        body = body.replace(/⏳\s*\d{4}-\d{2}-\d{2}/u, `⏳ ${nextDate}`);
    } else {
        body = `${body} 📅 ${nextDate}`;
    }
    body = body.replace(/[ \t]{2,}/g, " ").trim();
    return `${m[1]}${m[2]} [ ] ${body}`;
}

export interface UpdateMdTaskResult {
    raw: string;
    spawnedLine?: string;
}

/** 更新指定任务行；传入 spawnRecurring 时，若任务被完成且带重复规则，则在其后插入下一次任务。 */
export async function updateMdTaskLineEx(
    path: string,
    line: number,
    transform: (rawLine: string) => string,
    options?: {spawnRecurring?: boolean; completedDate?: string},
): Promise<UpdateMdTaskResult> {
    const content = await readTextFile(path);
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const idx = line - 1;
    if (idx < 0 || idx >= lines.length || !RE_TASK_LINE.test(lines[idx])) {
        throw new Error("任务行已变化，请刷新后重试");
    }
    const rawLine = lines[idx];
    const next = transform(rawLine);
    let spawnedLine: string | undefined;
    if (options?.spawnRecurring && next !== rawLine) {
        const nextTask = parseMdTaskLine(next, path, line);
        if (nextTask && nextTask.status === "done") {
            spawnedLine = mdTaskRecurrenceFollowup(rawLine, options.completedDate || nextTask.done || "") || undefined;
        }
    }
    if (next !== rawLine) {
        lines[idx] = next;
        if (spawnedLine) lines.splice(idx + 1, 0, spawnedLine);
        await writeFile(path, lines.join("\n"));
    }
    return {raw: next, spawnedLine};
}

export interface AppendMdTaskOptions {
    /** 覆盖目标文件（留空使用设置里的收件箱文件）。 */
    path?: string;
    /** 覆盖插入标题（留空使用设置里的收集箱标题）。 */
    heading?: string;
}

export async function appendMdTask(settings: MdTaskSettings, line: string, options?: AppendMdTaskOptions): Promise<void> {
    const s = normalizeMdTaskSettings(settings);
    const title = String(line || "").trim();
    if (!title) throw new Error("任务内容不能为空");
    const taskLine = /^[-*+] \[[^\]]\]\s/.test(title) ? title : `- [ ] ${title}`;
    let targetPath = String(options?.path || "").trim().replace(/\\/g, "/");
    if (!targetPath) {
        targetPath = s.inboxPath;
    } else {
        if (!targetPath.startsWith("/") && !/^[A-Za-z]:\//.test(targetPath)) targetPath = `/data/${targetPath.replace(/^\.?\/*/, "")}`;
        if (!/\.md$/i.test(targetPath)) targetPath = `${targetPath}.md`;
    }
    const heading = String(options?.heading || "").trim() || s.quickAddHeading || DEFAULT_MD_TASK_SETTINGS.quickAddHeading;
    let content = "";
    let exists = true;
    try {
        content = await readTextFile(targetPath);
    } catch {
        exists = false;
        content = `${heading}\n\n`;
    }
    const parent = targetPath.slice(0, targetPath.lastIndexOf("/"));
    if (!exists && parent && parent.startsWith("/data/")) {
        try {
            await mkdir(parent);
        } catch {
            // 目录已存在或无权限时继续尝试写入
        }
    }
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    const headingIndex = lines.findIndex(value => value.trim() === heading.trim());
    if (headingIndex >= 0) {
        let insert = headingIndex + 1;
        while (insert < lines.length && lines[insert].trim() === "") insert++;
        lines.splice(insert, 0, taskLine);
    } else {
        if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
        lines.push(heading.trim(), "", taskLine);
    }
    await writeFile(targetPath, `${lines.join("\n")}\n`);
}

export function mdTaskOverdue(task: MdTask, today: string): boolean {
    return (task.status === "todo" || task.status === "doing") && !!task.due && task.due < today;
}

export function mdTaskSourceLabel(task: MdTask): string {
    return `${basename(task.path)}:${task.line}`;
}