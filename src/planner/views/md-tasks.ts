// 「任务」视图里的 Markdown 任务页：把 Obsidian Tasks / task-center / kanban 的
// 核心能力按功能并入 planner，而不是另起一个模块或新导航项。
// 六个视图：收件箱 / 今天 / 即将 / 看板 / 日历 / 已完成。
import {Dialog, Menu, showMessage} from "siyuan";
import type {ViewCtx} from "../context";
import {addDays, dateKey, parseKey, todayKey} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {getVisibleMarkdownContent} from "../../tabs/markdown-tab";
import {mkdir, readDir, writeFile} from "../../api/file";
import {renderTemplateForQuickAdd} from "../../extensions/templates";
import {sanitizeFilename} from "../../utils/heading-tools";
import {
    appendMdTask,
    cycleMdTaskPriority,
    DEFAULT_MD_TASK_SETTINGS,
    formatCustomStatusLines,
    formatQueryPresetLines,
    loadMdTaskSettings,
    mdTaskOverdue,
    mdTaskRecurrenceFollowup,
    mdTaskSourceLabel,
    normalizeMdTaskSettings,
    parseCustomStatusLines,
    parseMdTaskLine,
    parseQueryPresetLines,
    scanMdTasks,
    setMdTaskDescription,
    setMdTaskDue,
    setMdTaskPriority,
    setMdTaskStatus,
    toggleMdTaskComplete,
    updateMdTaskLineEx,
    type MdTask,
    type MdTaskPriority,
    type MdTaskSettings,
    type MdTaskStatus,
} from "../md-tasks";
import {invalidateTasksQueryScanCache, postponeMdTaskLine} from "../../utils/tasks-query";
import {setMdTaskDateField, toggleMdTaskDoneFromLine} from "../../utils/tasks-actions";

type MdView = "inbox" | "today" | "upcoming" | "eisenhower" | "board" | "calendar" | "done";
type MdQuickFilter = "all" | "today" | "overdue" | "high" | "dated";
type MdSort = "default" | "due" | "scheduled" | "start" | "created" | "done" | "priority" | "title" | "status";

const STORAGE_KEY = "md-tasks.json";
const SORT_KEY = "syfe-md-sort-v1";
const SORTS: Array<{id: MdSort; label: string}> = [
    {id: "default", label: "默认排序"},
    {id: "due", label: "按到期日"},
    {id: "scheduled", label: "按计划日"},
    {id: "start", label: "按开始日"},
    {id: "created", label: "按创建日"},
    {id: "done", label: "按完成日"},
    {id: "priority", label: "按优先级"},
    {id: "title", label: "按标题"},
    {id: "status", label: "按状态"},
];
const VIEWS: {id: MdView; label: string}[] = [
    {id: "inbox", label: "收件箱"},
    {id: "today", label: "今天"},
    {id: "upcoming", label: "即将"},
    {id: "eisenhower", label: "四象限"},
    {id: "board", label: "看板"},
    {id: "calendar", label: "日历"},
    {id: "done", label: "已完成"},
];

interface MdState {
    loaded: boolean;
    loading: boolean;
    tasks: MdTask[];
    scanned: number;
    truncated: boolean;
    error: string;
    settings: MdTaskSettings;
    view: MdView;
    quickFilter: MdQuickFilter;
    sort: MdSort;
    month: string;
    query: string;
    tagFilter: string;
    priorityFilter: string;
    statusFilter: string;
    stale: boolean;
    busy: boolean;
    viewInitialized: boolean;
}

function loadSortPref(): MdSort {
    try {
        const raw = localStorage.getItem(SORT_KEY) || "";
        return SORTS.some(s => s.id === raw) ? raw as MdSort : "default";
    } catch {
        return "default";
    }
}

const state: MdState = {
    loaded: false,
    loading: false,
    tasks: [],
    scanned: 0,
    truncated: false,
    error: "",
    settings: {...DEFAULT_MD_TASK_SETTINGS},
    view: "today",
    quickFilter: "all",
    sort: loadSortPref(),
    month: "",
    query: "",
    tagFilter: "",
    priorityFilter: "",
    statusFilter: "",
    stale: true,
    busy: false,
    viewInitialized: false,
};

export function invalidateMdTasks(): void {
    state.stale = true;
}

/** 命令「任务中心：刷新」：让下一次扫描失效，若任务页正打开则立即重新扫描。 */
export function refreshMdTasksNow(): void {
    state.stale = true;
    const btn = document.querySelector('.syfe-planner-tab .syfe-md-tasks [data-md-act="refresh"]') as HTMLElement | null;
    if (btn) btn.click();
}

/** 命令「任务中心：新建任务」：支持指定内容、到期日、优先级、目标文件与收集箱标题。 */
export function openNewMdTaskDialog(plugin: any): void {
    void (async () => {
        const s = await loadSettings(plugin);
        const dialog = new Dialog({
            title: "新建 Markdown 任务",
            width: "460px",
            content: `<div class="b3-dialog__content">
                <div class="b3-form__label" style="display:block;margin-bottom:4px;">任务内容</div>
                <input class="b3-text-field fn__block" id="syfe-md-new-text" placeholder="任务内容（支持 #标签）" />
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">到期日（可选）</div>
                <input class="b3-text-field fn__block" id="syfe-md-new-due" type="date" />
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">优先级（可选）</div>
                <select class="b3-select fn__block" id="syfe-md-new-priority">
                    <option value="">无优先级</option>
                    <option value="highest">最高 🔺</option>
                    <option value="high">高 ⏫</option>
                    <option value="medium">中 🔼</option>
                    <option value="low">低 🔽</option>
                    <option value="lowest">最低 ⏬</option>
                </select>
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">目标文件</div>
                <input class="b3-text-field fn__block" id="syfe-md-new-path" value="${escapeHTML(s.inboxPath)}" placeholder="/data/任务收件箱.md" />
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">收集箱标题</div>
                <input class="b3-text-field fn__block" id="syfe-md-new-heading" value="${escapeHTML(s.quickAddHeading || "## Tasks")}" placeholder="## Tasks" />
                <div class="syfe-pl__hintline syfe-pl__hintline--tiny">任务写成 Tasks 兼容的 Markdown checkbox；到期日与优先级使用 Tasks 的 emoji 语法。</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-new-act="cancel">取消</button>
                <button class="b3-button" data-new-act="create">添加</button>
            </div>`,
        });
        const submit = async () => {
            const text = (dialog.element.querySelector("#syfe-md-new-text") as HTMLInputElement).value.trim();
            if (!text) {
                showMessage("任务内容不能为空", 1800, "info");
                return;
            }
            const due = (dialog.element.querySelector("#syfe-md-new-due") as HTMLInputElement).value;
            const priority = (dialog.element.querySelector("#syfe-md-new-priority") as HTMLSelectElement).value;
            const path = (dialog.element.querySelector("#syfe-md-new-path") as HTMLInputElement).value.trim();
            const heading = (dialog.element.querySelector("#syfe-md-new-heading") as HTMLInputElement).value.trim();
            const priEmoji: Record<string, string> = {highest: "🔺", high: "⏫", medium: "🔼", low: "🔽", lowest: "⏬"};
            let line = `- [ ] ${text}`;
            if (due) line += ` 📅 ${due}`;
            if (priority && priEmoji[priority]) line += ` ${priEmoji[priority]}`;
            try {
                await appendMdTask(s, line, {path, heading});
                dialog.destroy();
                showMessage("任务已添加", 1800, "info");
                invalidateMdTasks();
                const btn = document.querySelector('.syfe-planner-tab .syfe-md-tasks [data-md-act="refresh"]') as HTMLElement | null;
                if (btn) btn.click();
            } catch (e) {
                showMessage(`新建任务失败：${e instanceof Error ? e.message : e}`, 4000, "error");
            }
        };
        dialog.element.addEventListener("click", (ev) => {
            const act = (ev.target as HTMLElement).closest("[data-new-act]")?.getAttribute("data-new-act");
            if (act === "cancel") dialog.destroy();
            else if (act === "create") void submit();
        });
        dialog.element.addEventListener("keydown", (ev) => {
            const ke = ev as KeyboardEvent;
            if (ke.key !== "Enter") return;
            const tag = (ke.target as HTMLElement)?.tagName;
            if (tag === "INPUT") {
                ke.preventDefault();
                void submit();
            }
        });
        window.setTimeout(() => (dialog.element.querySelector("#syfe-md-new-text") as HTMLInputElement | null)?.focus(), 0);
    })();
}

function normalizeDateKey(key: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || "");
    return m ? key : todayKey();
}

/** 任务日期本地化显示：今天/明天/昨天相对词，其余用「M月D日」（跨年带年份）。 */
function formatTaskDateKey(key: string, today: string): string {
    if (!key) return "";
    if (key === today) return "今天";
    if (key === addDays(today, 1)) return "明天";
    if (key === addDays(today, -1)) return "昨天";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (!m) return key;
    const yearPrefix = m[1] === today.slice(0, 4) ? "" : `${m[1]}年`;
    return `${yearPrefix}${Number(m[2])}月${Number(m[3])}日`;
}

const TASK_PRIORITY_RANK: Record<string, number> = {highest: 0, high: 1, medium: 2, low: 3, lowest: 4};
const TASK_STATUS_RANK: Record<string, number> = {doing: 0, todo: 1, done: 2, cancelled: 3};

function sortTasks(tasks: MdTask[]): MdTask[] {
    const mode = state.sort;
    if (!mode || mode === "default") return tasks;
    const byDate = (pick: (t: MdTask) => string | undefined) => (a: MdTask, b: MdTask): number => {
        const av = pick(a) || "";
        const bv = pick(b) || "";
        if (av && bv) return av.localeCompare(bv);
        if (av) return -1;
        if (bv) return 1;
        return 0;
    };
    const copy = tasks.slice();
    if (mode === "due") copy.sort(byDate(t => t.due));
    else if (mode === "scheduled") copy.sort(byDate(t => t.scheduled));
    else if (mode === "start") copy.sort(byDate(t => t.start));
    else if (mode === "created") copy.sort(byDate(t => t.created));
    else if (mode === "done") copy.sort(byDate(t => t.done));
    else if (mode === "priority") copy.sort((a, b) => {
        const av = a.priority ? (TASK_PRIORITY_RANK[a.priority] ?? 9) : 9;
        const bv = b.priority ? (TASK_PRIORITY_RANK[b.priority] ?? 9) : 9;
        return av - bv;
    });
    else if (mode === "title") copy.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN", {numeric: true}));
    else if (mode === "status") copy.sort((a, b) => (TASK_STATUS_RANK[a.status] ?? 9) - (TASK_STATUS_RANK[b.status] ?? 9));
    return copy;
}

function pathDirname(path: string): string {
    const norm = (path || "").replace(/\\/g, "/");
    const i = norm.lastIndexOf("/");
    return i > 0 ? norm.slice(0, i) : "";
}

function pathBasename(path: string): string {
    const norm = (path || "").replace(/\\/g, "/");
    const i = norm.lastIndexOf("/");
    return i >= 0 ? norm.slice(i + 1) : norm;
}

/** 从任务创建一篇 Markdown 笔记：支持指定目标目录与模板（留空则沿用任务同目录 / 默认正文）。 */
async function createNoteFromTask(task: MdTask, plugin: any): Promise<void> {
    const title = sanitizeFilename(task.title.replace(/\s+/g, " ").trim()).slice(0, 60) || "任务笔记";
    const configuredDir = String(state.settings.convertNoteFolder || "").trim().replace(/\/+$/, "");
    const dir = configuredDir || pathDirname(task.path);
    if (configuredDir) {
        try {
            await mkdir(configuredDir);
        } catch {
            // 目录已存在或无权限创建时继续尝试写入
        }
    }
    let existing: Set<string> | null = null;
    try {
        const entries = await readDir(dir || "/data");
        existing = new Set((entries || []).map(e => String(e?.name || "").toLowerCase()));
    } catch {
        existing = null;
    }
    let target = "";
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    for (let n = 1; n <= 50; n++) {
        const name = existing
            ? (n === 1 ? `${title}.md` : `${title}-${n}.md`)
            : (n === 1 ? `${title}-${stamp}.md` : `${title}-${stamp}-${n}.md`);
        if (existing && existing.has(name.toLowerCase())) continue;
        target = dir ? `${dir}/${name}` : name;
        break;
    }
    if (!target) {
        showMessage("无法创建笔记：同名文件过多", 2600, "error");
        return;
    }
    const templatePath = String(state.settings.convertNoteTemplate || "").trim();
    let templateText = "";
    if (templatePath) {
        try {
            templateText = String(await renderTemplateForQuickAdd(templatePath, plugin, target) || "").trim();
        } catch {
            // 模板读取/渲染失败时回退默认正文
        }
    }
    let content = "";
    if (templateText) {
        const desc = (task.description || []).map(line => `- ${String(line).trim()}`).join("\n");
        content = `${templateText.replace(/\s+$/, "")}${desc ? `\n\n${desc}` : ""}\n`;
    } else {
        const fmLines = ["---", `title: "${title.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`];
        if (task.due) fmLines.push(`due: ${task.due}`);
        if (task.scheduled) fmLines.push(`scheduled: ${task.scheduled}`);
        if (task.priority) fmLines.push(`priority: ${task.priority}`);
        if (task.tags.length) fmLines.push(`tags:\n${task.tags.map(tag => `  - ${tag}`).join("\n")}`);
        fmLines.push(`source: "${pathBasename(task.path).replace(/"/g, "\\\"")}"`, "---");
        const desc = (task.description || []).map(line => `  ${line}`).join("\n");
        const body = [
            "",
            `# ${task.title}`,
            "",
            `- [${task.status === "done" ? "x" : " "}] ${task.title}${task.due ? ` 📅 ${task.due}` : ""}${task.priority ? ` [priority:: ${task.priority}]` : ""}`,
            desc ? desc : "",
            "",
            `来源任务：${pathBasename(task.path)} : ${task.line}`,
            "",
        ].filter(x => x !== "").join("\n");
        content = `${fmLines.join("\n")}\n${body}`;
    }
    try {
        await writeFile(target, content);
        showMessage(`已创建笔记：${pathBasename(target)}`, 2200, "info");
        const anyPlugin = plugin as any;
        try {
            if (typeof anyPlugin.openFileAtLine === "function") anyPlugin.openFileAtLine(target, 1);
            else {
                const {openMarkdownTab} = await import("../../tabs/markdown-tab");
                openMarkdownTab(anyPlugin, target);
            }
        } catch {
            // 创建成功但打开失败时保留提示
        }
    } catch (e) {
        showMessage(`创建笔记失败：${e instanceof Error ? e.message : e}`, 4000, "error");
    }
}

async function loadSettings(plugin: any): Promise<MdTaskSettings> {
    return loadMdTaskSettings(plugin);
}

async function refresh(ctx: ViewCtx): Promise<void> {
    if (state.loading) return;
    state.loading = true;
    state.error = "";
    try {
        const result = await scanMdTasks(state.settings);
        state.tasks = result.tasks;
        state.scanned = result.scanned;
        state.truncated = result.truncated;
        state.loaded = true;
        state.stale = false;
    } catch (e) {
        state.error = e instanceof Error ? e.message : String(e);
    } finally {
        state.loading = false;
        renderMdTasksView(ctx);
    }
}

function taskMetaHTML(t: MdTask, today: string): string {
    const overdue = mdTaskOverdue(t, today);
    const dueLabel = t.due ? formatTaskDateKey(t.due, today) : "";
    const dueText = t.due ? (t.due === today ? "今天" : dueLabel) : "";
    const priorityText = t.priority ? ({
        highest: "最高", high: "高", medium: "中", low: "低", lowest: "最低",
    } as Record<string, string>)[t.priority] : "";
    const blockedDeps = t.dependsOn.filter(id => {
        const dep = state.tasks.find(x => x.taskId === id);
        return !!dep && dep.status !== "done" && dep.status !== "cancelled";
    });
    return `<div class="syfe-pl__taskmeta">
        ${dueText ? `<span class="syfe-pl__tone syfe-pl__tone--${overdue ? "overdue" : "normal"}" title="${escapeHTML(t.due || "")}">${escapeHTML(dueText)}</span>` : ""}
        ${t.scheduled ? `<span class="syfe-pl__metaitem" title="计划日 ${escapeHTML(t.scheduled)}">⏳ ${escapeHTML(formatTaskDateKey(t.scheduled, today))}</span>` : ""}
        ${t.start ? `<span class="syfe-pl__metaitem" title="开始日 ${escapeHTML(t.start)}">🛫 ${escapeHTML(formatTaskDateKey(t.start, today))}</span>` : ""}
        ${priorityText ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority === "highest" || t.priority === "high" ? 3 : 2}">${priorityText}</span>` : ""}
        ${t.tags.map(tag => `<span class="syfe-pl__metaitem">#${escapeHTML(tag)}</span>`).join("")}
        ${t.dependsOn.length ? `<span class="syfe-pl__metaitem" title="依赖任务${blockedDeps.length ? `（未完成：${escapeHTML(blockedDeps.join(", "))}）` : "（已全部完成）"}">⛔ ${escapeHTML(t.dependsOn.join(","))}${blockedDeps.length ? " ⏳" : " ✓"}</span>` : ""}
        ${t.heading ? `<span class="syfe-pl__metaitem">${escapeHTML(t.heading)}</span>` : ""}
        ${t.recurrence ? `<span class="syfe-pl__metaitem" title="重复（完成后自动生成下一次）">↻ ${escapeHTML(t.recurrence)}</span>` : ""}
        ${Object.entries(t.metadata || {}).filter(([k]) => !["due", "scheduled", "start", "priority"].includes(k)).map(([k, v]) =>
            `<span class="syfe-pl__metaitem syfe-md-task__field${v === "" ? " is-empty" : ""}" title="${escapeHTML(k)}:: ${escapeHTML(v)}">${escapeHTML(k)}: ${v === "" ? "（空）" : escapeHTML(v)}</span>`).join("")}
    </div>`;
}

function taskCardHTML(t: MdTask, today: string): string {
    const done = t.status === "done" || t.status === "cancelled";
    const overdue = mdTaskOverdue(t, today);
    const desc = t.description || [];
    return `<div class="syfe-pl__taskcard syfe-md-task${done ? " is-done" : ""}${overdue ? " is-overdue" : ""}" data-md-id="${escapeHTML(t.id)}">
        <span class="syfe-pl__bigcheck" data-md-act="toggle" title="完成/取消完成">${t.status === "done" ? "✓" : t.status === "doing" ? "◐" : t.status === "cancelled" ? "×" : ""}</span>
        <div class="syfe-pl__cardmain">
            <div class="syfe-pl__cardtitle${done ? " is-strike" : ""}" data-md-quick="1" title="点击快速查看 / 编辑">${escapeHTML(t.title)}</div>
            ${desc.length ? `<div class="syfe-md-task__desc" title="${escapeHTML(desc.join("\n"))}">${escapeHTML(desc[0])}${desc.length > 1 ? ` <span class="syfe-md-task__more">+${desc.length - 1}</span>` : ""}</div>` : ""}
            ${taskMetaHTML(t, today)}
            <div class="syfe-md-task__src" title="打开源文件对应行">${escapeHTML(mdTaskSourceLabel(t))}</div>
        </div>
        <div class="syfe-pl__rowacts">
            <span class="syfe-pl__cardact" data-md-act="due-today" title="设为今天">今</span>
            <span class="syfe-pl__cardact" data-md-act="due-tomorrow" title="设为明天">明</span>
            <span class="syfe-pl__cardact" data-md-act="postpone" title="顺延 1 天（无截止日期则设为明天）">延</span>
            <span class="syfe-pl__cardact" data-md-act="priority" title="循环切换优先级">⚑</span>
            <span class="syfe-pl__cardact" data-md-act="open" title="打开源文件">↗</span>
        </div>
    </div>`;
}

function boardCardHTML(t: MdTask, today: string): string {
    const done = t.status === "done" || t.status === "cancelled";
    const overdue = mdTaskOverdue(t, today);
    return `<div class="syfe-pl__boardcard syfe-md-task${done ? " is-done" : ""}${overdue ? " is-overdue" : ""}" draggable="true" data-md-id="${escapeHTML(t.id)}">
        <div class="syfe-pl__cardtitle" data-md-quick="1" title="点击快速查看 / 编辑">${escapeHTML(t.title)}</div>
        ${(t.description || []).length ? `<div class="syfe-md-task__desc">${escapeHTML((t.description || [])[0])}${(t.description || []).length > 1 ? ` <span class="syfe-md-task__more">+${(t.description || []).length - 1}</span>` : ""}</div>` : ""}
        ${taskMetaHTML(t, today)}
        <div class="syfe-md-task__src">${escapeHTML(mdTaskSourceLabel(t))}</div>
    </div>`;
}

// 查询语法：普通词全文匹配；支持 #标签、path:、title:、due:、priority:、status:、is: 与 -排除词。
function matchesQuery(t: MdTask): boolean {
    const q = state.query.trim().toLowerCase();
    if (!q) return true;
    const today = todayKey();
    const tomorrow = addDays(today, 1);
    const hay = [
        t.title,
        t.path,
        t.heading,
        (t.description || []).join(" "),
        t.tags.map(x => `#${x}`).join(" "),
        t.recurrence || "",
        t.dependsOn.join(" "),
        t.raw,
    ].join(" ").toLowerCase();
    const parts = q.split(/\s+/).filter(Boolean);
    for (let rawToken of parts) {
        let token = rawToken;
        let exclude = false;
        if (token.startsWith("-") && token.length > 1) {
            exclude = true;
            token = token.slice(1);
        }
        let hit = true;
        if (token.startsWith("#")) {
            const tag = token.slice(1).replace(/^#/, "").toLowerCase();
            hit = !tag || t.tags.some(x => {
                const xt = x.toLowerCase();
                return xt === tag || xt.startsWith(`${tag}/`);
            });
        } else if (token.startsWith("path:")) {
            hit = t.path.toLowerCase().includes(token.slice(5));
        } else if (token.startsWith("title:")) {
            hit = t.title.toLowerCase().includes(token.slice(6));
        } else if (token.startsWith("status:")) {
            const v = token.slice(7);
            hit = v === "open" ? (t.status === "todo" || t.status === "doing") : t.status === v;
        } else if (token.startsWith("priority:")) {
            const v = token.slice(9);
            const map: Record<string, MdTaskPriority> = {
                highest: "highest", high: "high", medium: "medium", low: "low", lowest: "lowest",
                "最高": "highest", "高": "high", "中": "medium", "低": "low", "最低": "lowest",
                none: null, "无": null,
            };
            hit = v in map ? t.priority === map[v] : false;
        } else if (token.startsWith("due:")) {
            const v = token.slice(4);
            if (v === "none") hit = !t.due;
            else if (v === "overdue") hit = !!t.due && t.due < today && t.status !== "done" && t.status !== "cancelled";
            else if (v === "today") hit = t.due === today;
            else if (v === "tomorrow") hit = t.due === tomorrow;
            else hit = t.due === v;
        } else if (token.startsWith("is:")) {
            const v = token.slice(3);
            if (v === "open") hit = t.status === "todo" || t.status === "doing";
            else if (v === "done") hit = t.status === "done";
            else if (v === "cancelled") hit = t.status === "cancelled";
            else if (v === "overdue") hit = mdTaskOverdue(t, today);
            else if (v === "today") hit = t.due === today;
            else if (v === "recurring") hit = !!t.recurrence;
            else hit = hay.includes(token);
        } else {
            hit = hay.includes(token);
        }
        if (exclude ? hit : !hit) return false;
    }
    return true;
}

const QUAD_DEFAULTS = ["#e5484d", "#f5a524", "#3b82f6", "#8b8f98"];
const QUAD_META: Array<{n: number; title: string; hint: string}> = [
    {n: 1, title: "① 重要且紧急", hint: "立刻做"},
    {n: 2, title: "② 紧急不重要", hint: "尽快处理或委派"},
    {n: 3, title: "③ 重要不紧急", hint: "安排时间"},
    {n: 4, title: "④ 不重要不紧急", hint: "有空再做"},
];

function quadColor(n: number): string {
    try {
        const v = localStorage.getItem(`syfe-md-quad-color-${n}`) || "";
        return /^#[0-9a-fA-F]{6}$/.test(v) ? v : QUAD_DEFAULTS[n - 1] || QUAD_DEFAULTS[0];
    } catch {
        return QUAD_DEFAULTS[n - 1] || QUAD_DEFAULTS[0];
    }
}

function quadrantOf(t: MdTask, today: string): number {
    // 紧急度来自截止日：截止 ≤ 3 天内算紧急，无日期不算紧急（Hearth #518）
    const urgent = !!t.due && t.due <= addDays(today, 3);
    const high = t.priority === "high" || t.priority === "highest";
    const low = t.priority === "low" || t.priority === "lowest";
    const important = high || (!low && (!!t.due || t.status === "doing"));
    if (important && urgent) return 1;
    if (urgent) return 2;
    if (important) return 3;
    return 4;
}

function tagTabMatch(t: MdTask, filter: string): boolean {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return t.tags.some(tag => tag.toLowerCase() === f);
}

function priorityTabMatch(t: MdTask, filter: string): boolean {
    if (!filter) return true;
    if (filter === "none") return !t.priority;
    return t.priority === filter;
}

function statusTabMatch(t: MdTask, filter: string): boolean {
    return !filter || t.status === filter;
}

/** 搜索/快速筛选之后再叠加标签、优先级、状态过滤行（带级联计数）。 */
function tabBaseTasks(today: string): MdTask[] {
    return applyQuickFilter(state.tasks.filter(matchesQuery), today);
}

function filteredTabTasks(today: string): MdTask[] {
    return tabBaseTasks(today).filter(t =>
        tagTabMatch(t, state.tagFilter) && priorityTabMatch(t, state.priorityFilter) && statusTabMatch(t, state.statusFilter));
}

function renderTaskTabRows(today: string): string {
    const base = tabBaseTasks(today);
    if (!base.length) return "";
    const tagCounts = new Map<string, number>();
    for (const t of base) {
        for (const raw of t.tags) {
            const key = raw.replace(/^#/, "");
            if (!key) continue;
            tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
        }
    }
    let tagList = Array.from(tagCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN")).slice(0, 10);
    if (state.tagFilter && !tagList.some(([tag]) => tag.toLowerCase() === state.tagFilter.toLowerCase())) {
        tagList = [[state.tagFilter, tagCounts.get(state.tagFilter) || 0], ...tagList];
    }
    const rowHTML = (label: string, active: string, attr: string, allCount: number, values: Array<{key: string; label: string; count: number}>) =>
        `<div class="syfe-md-tabrow" data-md-tabrow="${attr}"><span class="syfe-md-tabrow__label">${label}</span>` +
        `<button type="button" class="syfe-md-tasks__tab${active === "" ? " is-active" : ""}" data-md-${attr}-filter="">全部 <em>${allCount}</em></button>` +
        values.map(v => `<button type="button" class="syfe-md-tasks__tab${active === v.key ? " is-active" : ""}" data-md-${attr}-filter="${escapeHTML(v.key)}">${escapeHTML(v.label)} <em>${v.count}</em></button>`).join("") +
        `</div>`;
    const rows: string[] = [];
    if (tagList.length) {
        rows.push(rowHTML("标签", state.tagFilter, "tag", base.length, tagList.map(([tag, count]) => ({key: tag, label: `#${tag}`, count}))));
    }
    const afterTag = base.filter(t => tagTabMatch(t, state.tagFilter));
    const priorityDefs: Array<{key: string; label: string}> = [
        {key: "highest", label: "最高"}, {key: "high", label: "高"}, {key: "medium", label: "中"},
        {key: "low", label: "低"}, {key: "lowest", label: "最低"}, {key: "none", label: "无优先级"},
    ];
    const priCounts = new Map<string, number>();
    for (const t of afterTag) {
        const k = t.priority || "none";
        priCounts.set(k, (priCounts.get(k) || 0) + 1);
    }
    let priValues = priorityDefs.filter(p => (priCounts.get(p.key) || 0) > 0).map(p => ({...p, count: priCounts.get(p.key) || 0}));
    if (state.priorityFilter && !priValues.some(v => v.key === state.priorityFilter)) {
        const def = priorityDefs.find(p => p.key === state.priorityFilter);
        priValues = [...priValues, {key: state.priorityFilter, label: def?.label || state.priorityFilter, count: 0}];
    }
    rows.push(rowHTML("优先级", state.priorityFilter, "priority", afterTag.length, priValues));
    const afterPri = afterTag.filter(t => priorityTabMatch(t, state.priorityFilter));
    const statusDefs: Array<{key: string; label: string}> = [
        {key: "todo", label: "待办"}, {key: "doing", label: "进行中"}, {key: "done", label: "已完成"}, {key: "cancelled", label: "已取消"},
    ];
    const statusCounts = new Map<string, number>();
    for (const t of afterPri) statusCounts.set(t.status, (statusCounts.get(t.status) || 0) + 1);
    const statusValues = statusDefs.map(s => ({...s, count: statusCounts.get(s.key) || 0}));
    rows.push(rowHTML("状态", state.statusFilter, "status", afterPri.length, statusValues));
    return `<div class="syfe-md-tabrows">${rows.join("")}</div>`;
}

function applyQuickFilter(tasks: MdTask[], today: string): MdTask[] {
    switch (state.quickFilter) {
        case "today": return tasks.filter(t => t.due === today || t.scheduled === today);
        case "overdue": return tasks.filter(t => mdTaskOverdue(t, today));
        case "high": return tasks.filter(t => t.priority === "high" || t.priority === "highest");
        case "dated": return tasks.filter(t => !!t.due || !!t.scheduled);
        default: return tasks;
    }
}

function renderEisenhower(today: string): string {
    const open = sortTasks(filteredTabTasks(today))
        .filter(t => t.status === "todo" || t.status === "doing");
    const buckets: Record<number, MdTask[]> = {1: [], 2: [], 3: [], 4: []};
    for (const t of open) buckets[quadrantOf(t, today)].push(t);
    return `<div class="syfe-md-eisen">${QUAD_META.map(q => {
        const color = quadColor(q.n);
        const list = buckets[q.n] || [];
        return `<div class="syfe-md-quad syfe-md-quad--q${q.n}" data-md-quad="${q.n}" style="--mdq-color:${color}">
            <div class="syfe-md-quad__head" style="border-top-color:${color}">
                <div><b>${q.title}</b><span class="syfe-md-quad__hint">${q.hint} · ${list.length}</span></div>
                <input type="color" class="syfe-md-quad__color" data-md-qcolor="${q.n}" value="${color}" title="象限颜色">
            </div>
            <div class="syfe-md-quad__body">
                ${list.length ? list.map(t => taskCardHTML(t, today)).join("") : `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">暂无任务</div>`}
            </div>
        </div>`;
    }).join("")}</div>`;
}

function filterTasks(view: MdView, today: string): MdTask[] {
    const tasks = sortTasks(filteredTabTasks(today));
    const wantClosed = state.statusFilter === "done" || state.statusFilter === "cancelled";
    const isOpen = (t: MdTask) => t.status === "todo" || t.status === "doing";
    if (view === "inbox") {
        return tasks.filter(t => t.path === state.settings.inboxPath
            && (state.settings.includeCompleted || isOpen(t) || wantClosed));
    }
    if (view === "today") {
        return tasks.filter(t => (wantClosed ? !isOpen(t) : isOpen(t)) && !!t.due && t.due <= today);
    }
    if (view === "upcoming") {
        return tasks.filter(t => (wantClosed ? !isOpen(t) : isOpen(t)) && (!!t.due && t.due > today || !!t.scheduled && t.scheduled >= today && !t.due));
    }
    if (view === "eisenhower") {
        return tasks.filter(t => t.status === "todo" || t.status === "doing");
    }
    if (view === "done") {
        return tasks.filter(t => t.status === "done" || t.status === "cancelled");
    }
    return tasks;
}

function renderCalendar(today: string): string {
    if (!state.month) state.month = today.slice(0, 7);
    const month = /^\d{4}-\d{2}$/.test(state.month) ? state.month : today.slice(0, 7);
    const first = parseKey(`${month}-01`);
    const firstWeekday = first.getDay();
    const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const byDay = new Map<string, MdTask[]>();
    for (const t of filteredTabTasks(today)) {
        if (t.status === "done" || t.status === "cancelled") continue;
        const key = t.due || t.scheduled;
        if (!key || !key.startsWith(month)) continue;
        const list = byDay.get(key) || [];
        list.push(t);
        byDay.set(key, list);
    }
    byDay.forEach((list, key) => byDay.set(key, sortTasks(list)));
    const cells: string[] = [];
    for (let i = 0; i < firstWeekday; i++) cells.push(`<div class="syfe-md-cal__cell is-empty"></div>`);
    for (let d = 1; d <= daysInMonth; d++) {
        const key = `${month}-${String(d).padStart(2, "0")}`;
        const list = byDay.get(key) || [];
        const isToday = key === today;
        cells.push(`<div class="syfe-md-cal__cell${isToday ? " is-today" : ""}" data-md-cal-day="${key}">
            <div class="syfe-md-cal__daynum">${d}</div>
            ${list.slice(0, 4).map(t => `<div class="syfe-md-cal__task" data-md-id="${escapeHTML(t.id)}" title="${escapeHTML(t.title)}">${escapeHTML(t.title)}</div>`).join("")}
            ${list.length > 4 ? `<div class="syfe-md-cal__more">+${list.length - 4}</div>` : ""}
        </div>`);
    }
    return `<div class="syfe-md-cal">
        <div class="syfe-md-cal__head">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-md-act="prev-month">←</button>
            <b>${escapeHTML(month)}</b>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-md-act="next-month">→</button>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__hintline syfe-pl__hintline--tiny">按到期/计划日期显示未完成任务</span>
        </div>
        <div class="syfe-md-cal__grid">
            ${["日", "一", "二", "三", "四", "五", "六"].map(x => `<div class="syfe-md-cal__wday">${x}</div>`).join("")}
            ${cells.join("")}
        </div>
    </div>`;
}

function renderBoard(today: string): string {
    const cols: {key: MdTaskStatus; label: string}[] = [
        {key: "todo", label: "待办"},
        {key: "doing", label: "进行中"},
        {key: "done", label: "已完成"},
        {key: "cancelled", label: "已取消"},
    ];
    const visibleTasks = sortTasks(filteredTabTasks(today));
    return `<div class="syfe-pl__board syfe-md-board">${cols.map(c => {
        const list = visibleTasks.filter(t => t.status === c.key);
        return `<div class="syfe-pl__boardcol syfe-md-boardcol" data-md-status="${c.key}">
            <div class="syfe-pl__boardhead"><span>${c.label}</span><span class="syfe-pl__bucketcount">${list.length}</span></div>
            <div class="syfe-pl__boardbody">${list.map(t => boardCardHTML(t, today)).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">拖到这里</div>`}</div>
        </div>`;
    }).join("")}</div>`;
}

function openSettingsDialog(ctx: ViewCtx): void {
    const {plugin} = ctx;
    const s = state.settings;
    const dialog = new Dialog({
        title: "Markdown 任务设置",
        width: "520px",
        content: `<div class="b3-dialog__content">
            <div class="b3-form__label" style="display:block;margin-bottom:4px;">收件箱文件（快速新建写入这里）</div>
            <input class="b3-text-field fn__block" id="syfe-md-inbox" value="${escapeHTML(s.inboxPath)}" placeholder="/data/任务收件箱.md" />
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">收集箱标题（快速新建插入到该标题下；找不到标题则追加到文件末尾）</div>
            <input class="b3-text-field fn__block" id="syfe-md-heading" value="${escapeHTML(s.quickAddHeading || "")}" placeholder="## Tasks" />
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">默认视图（打开 Markdown 任务页时展示）</div>
            <select class="b3-select fn__block" id="syfe-md-defaultview">${VIEWS.map(v =>
                `<option value="${v.id}"${s.defaultView === v.id ? " selected" : ""}>${v.label}</option>`).join("")}</select>
            <div class="syfe-md-tasks__settings-row">
                <label class="syfe-md-tasks__check"><input type="checkbox" id="syfe-md-include-completed" ${s.includeCompleted ? "checked" : ""}/> 收件箱包含已完成</label>
                <label class="syfe-md-tasks__check"><input type="checkbox" id="syfe-md-donedate" ${s.doneDate !== false ? "checked" : ""}/> 完成时写入日期（✅ YYYY-MM-DD）</label>
            </div>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">扫描目录（留空=整库；每行一个路径）</div>
            <textarea class="b3-text-field fn__block" id="syfe-md-folders" rows="4" placeholder="/data">${escapeHTML(s.folders.join("\n"))}</textarea>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">最多扫描文件数</div>
            <input class="b3-text-field fn__block" id="syfe-md-max" type="number" min="50" max="20000" value="${s.maxFiles}" />
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">最多任务数（扫描结果超过后只保留前 N 条）</div>
            <input class="b3-text-field fn__block" id="syfe-md-max-tasks" type="number" min="100" max="20000" value="${s.maxTasks}" />
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">全局过滤（Obsidian Tasks global filter，仅收含该文本的任务，留空=全部）</div>
            <input class="b3-text-field fn__block" id="syfe-md-filter" value="${escapeHTML(s.globalFilter || "")}" placeholder="#task" />
            <div class="syfe-md-tasks__settings-row">
                <label class="syfe-md-tasks__check"><input type="checkbox" id="syfe-md-reminders" ${s.reminders ? "checked" : ""}/> 开启每日任务提醒（逾期 / 今天到期）</label>
                <label class="syfe-md-tasks__check">提醒时间（0-23 点）
                    <input class="b3-text-field syfe-md-tasks__hour" id="syfe-md-reminder-hour" type="number" min="0" max="23" value="${s.reminderHour}" />
                </label>
            </div>
            <div class="syfe-pl__hintline syfe-pl__hintline--tiny">开启后每天到点检查一次，有逾期或今天到期的未完成任务会用闪消息提醒；底部任务页也会显示今日/逾期待办条。</div>
            <div class="b3-form__label" style="display:block;margin:12px 0 4px;">从任务新建笔记：目标目录（留空=与任务所在文件同目录）</div>
            <input class="b3-text-field fn__block" id="syfe-md-note-folder" value="${escapeHTML(s.convertNoteFolder || "")}" placeholder="/data/任务笔记（也支持相对路径 任务笔记）" />
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">笔记模板（可选，.md 路径；支持 {{title}} / Templater 变量，留空=默认正文）</div>
            <input class="b3-text-field fn__block" id="syfe-md-note-template" value="${escapeHTML(s.convertNoteTemplate || "")}" placeholder="/data/模板/任务笔记.md" />
            <div class="syfe-pl__hintline syfe-pl__hintline--tiny">任务右键「从任务新建笔记」会在目标目录创建笔记并按模板渲染（模板渲染失败时回退默认正文）。</div>
            <div class="b3-form__label" style="display:block;margin:12px 0 4px;">自定义任务状态（每行「符号|类型|名称」，类型 todo / doing / done / cancelled）</div>
            <textarea class="b3-text-field fn__block" id="syfe-md-statuses" rows="3" placeholder="?|todo|待确认&#10;!|doing|重要进行中">${escapeHTML(formatCustomStatusLines(s.customStatuses))}</textarea>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">全局查询（追加到每个 tasks 查询块，每行一条，如 path does not include 模板）</div>
            <textarea class="b3-text-field fn__block" id="syfe-md-globalq" rows="3" placeholder="path does not include 模板">${escapeHTML(s.globalQuery || "")}</textarea>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">查询预设（每行「名称|查询内容」，tasks 块首行写 preset: 名称 即可复用）</div>
            <textarea class="b3-text-field fn__block" id="syfe-md-presets" rows="3" placeholder="本周到期|due this week&#10;未完成|not done">${escapeHTML(formatQueryPresetLines(s.queryPresets))}</textarea>
            <div class="syfe-pl__hintline syfe-pl__hintline--tiny">Markdown 里写围栏块（语言标 tasks）即可直接渲染查询结果，支持 not done / due before / folder includes / priority is high / sort by due / group by path / limit 10 / layout: table / short mode / hide task count / explain 等指令；块内可勾选并回写源文件。</div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-md-act="cancel">取消</button>
            <button class="b3-button" data-md-act="save">保存并重新扫描</button>
        </div>`,
    });
    dialog.element.addEventListener("click", async (ev) => {
        const t = ev.target as HTMLElement;
        const act = t.dataset.mdAct;
        if (act === "cancel") { dialog.destroy(); return; }
        if (act !== "save") return;
        const inbox = (dialog.element.querySelector("#syfe-md-inbox") as HTMLInputElement).value.trim();
        const quickAddHeading = (dialog.element.querySelector("#syfe-md-heading") as HTMLInputElement).value.trim();
        const defaultView = ((dialog.element.querySelector("#syfe-md-defaultview") as HTMLSelectElement).value || "today") as MdView;
        const includeCompleted = (dialog.element.querySelector("#syfe-md-include-completed") as HTMLInputElement).checked;
        const doneDate = (dialog.element.querySelector("#syfe-md-donedate") as HTMLInputElement).checked;
        const folders = (dialog.element.querySelector("#syfe-md-folders") as HTMLTextAreaElement).value.split(/\n+/).map(x => x.trim()).filter(Boolean);
        const max = Number((dialog.element.querySelector("#syfe-md-max") as HTMLInputElement).value) || DEFAULT_MD_TASK_SETTINGS.maxFiles;
        const maxTasks = Number((dialog.element.querySelector("#syfe-md-max-tasks") as HTMLInputElement).value) || DEFAULT_MD_TASK_SETTINGS.maxTasks;
        const globalFilter = (dialog.element.querySelector("#syfe-md-filter") as HTMLInputElement).value.trim();
        const reminders = (dialog.element.querySelector("#syfe-md-reminders") as HTMLInputElement).checked;
        const reminderHourRaw = Number((dialog.element.querySelector("#syfe-md-reminder-hour") as HTMLInputElement).value);
        const reminderHour = Number.isFinite(reminderHourRaw) ? Math.max(0, Math.min(23, Math.round(reminderHourRaw))) : DEFAULT_MD_TASK_SETTINGS.reminderHour;
        const convertNoteFolder = (dialog.element.querySelector("#syfe-md-note-folder") as HTMLInputElement).value.trim();
        const convertNoteTemplate = (dialog.element.querySelector("#syfe-md-note-template") as HTMLInputElement).value.trim();
        const customStatuses = parseCustomStatusLines((dialog.element.querySelector("#syfe-md-statuses") as HTMLTextAreaElement).value);
        const globalQuery = (dialog.element.querySelector("#syfe-md-globalq") as HTMLTextAreaElement).value.trim();
        const queryPresets = parseQueryPresetLines((dialog.element.querySelector("#syfe-md-presets") as HTMLTextAreaElement).value);
        const prevDefaultView = state.settings.defaultView;
        state.settings = normalizeMdTaskSettings({
            inboxPath: inbox,
            quickAddHeading,
            defaultView,
            includeCompleted,
            doneDate,
            folders,
            maxFiles: max,
            maxTasks,
            globalFilter,
            reminders,
            reminderHour,
            lastReminderDate: state.settings.lastReminderDate || "",
            convertNoteFolder,
            convertNoteTemplate,
            customStatuses,
            globalQuery,
            queryPresets,
        });
        if (prevDefaultView !== state.settings.defaultView || !state.viewInitialized) {
            state.view = state.settings.defaultView as MdView;
            state.viewInitialized = true;
        }
        try {
            await plugin.saveData(STORAGE_KEY, state.settings);
        } catch {
            // 保存失败也先应用本次设置
        }
        dialog.destroy();
        state.loaded = false;
        state.stale = true;
        renderMdTasksView(ctx);
        void refresh(ctx);
        if (reminders) setTimeout(() => void checkMdTaskReminders(plugin), 1200);
    });
}

let mdQuickCleanup: (() => void) | null = null;

function closeMdQuick(): void {
    if (mdQuickCleanup) {
        mdQuickCleanup();
        mdQuickCleanup = null;
    }
    document.querySelectorAll(".syfe-md-quick").forEach(el => el.remove());
}

const PRIORITY_LABEL: Record<string, string> = {
    highest: "最高 🔺", high: "高 ⏫", medium: "中 🔼", low: "低 🔽", lowest: "最低 ⏬",
};

function openMdQuick(
    task: MdTask,
    anchor: HTMLElement,
    today: string,
    ctx: ViewCtx,
    mutate: (task: MdTask, transform: (raw: string) => string, okMsg?: string, opts?: {spawnRecurring?: boolean}) => Promise<void>,
    openSource: (task: MdTask) => void,
): void {
    closeMdQuick();
    const pop = document.createElement("div");
    pop.className = "syfe-md-quick";
    pop.dataset.mdQuickId = task.id;
    const row = (label: string, value: string) => value
        ? `<div class="syfe-md-quick__row"><span class="syfe-md-quick__k">${label}</span><span class="syfe-md-quick__v">${escapeHTML(value)}</span></div>`
        : "";
    pop.innerHTML = `
        <div class="syfe-md-quick__head">
            <strong class="syfe-md-quick__title">${escapeHTML(task.title)}</strong>
            <button class="syfe-md-quick__x" data-quick-act="close" title="关闭">×</button>
        </div>
        <div class="syfe-md-quick__meta">
            ${row("状态", task.status === "todo" ? "待办" : task.status === "doing" ? "进行中" : task.status === "done" ? "已完成" : "已取消")}
            ${row("到期", task.due ? formatTaskDateKey(task.due, today) : "")}
            ${row("计划", task.scheduled ? formatTaskDateKey(task.scheduled, today) : "")}
            ${row("开始", task.start ? formatTaskDateKey(task.start, today) : "")}
            ${row("优先级", task.priority ? (PRIORITY_LABEL[task.priority] || task.priority) : "")}
            ${row("重复", task.recurrence || "")}
            ${row("标签", task.tags.map(t => `#${t}`).join(" "))}
            ${row("依赖", task.dependsOn.join(", "))}
            ${row("位置", mdTaskSourceLabel(task) + ` : ${task.line}`)}
        </div>
        <div class="syfe-md-quick__raw" title="原始 Markdown 任务行">${escapeHTML(task.raw.trim())}</div>
        <label class="syfe-md-quick__lbl">到期日期</label>
        <div class="syfe-md-quick__inline">
            <input type="date" class="b3-text-field" data-quick-due value="${escapeHTML(task.due || "")}">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="save-due">保存日期</button>
        </div>
        <label class="syfe-md-quick__lbl">说明（每行一条，写入任务下方缩进列表）</label>
        <textarea class="b3-text-field syfe-md-quick__desc" data-quick-desc rows="3" placeholder="补充说明…">${escapeHTML((task.description || []).join("\n"))}</textarea>
        <div class="syfe-md-quick__hint">可用 Obsidian Tasks 语法：📅 到期 / ⏳ 计划 / 🛫 开始 / 🔺⏫🔼🔽⏬ 优先级 / 🔁 重复 / 🆔•⛔ 依赖；也支持行内字段 [priority:: high]、[owner:: me]，会显示为字段芯片。</div>
        <div class="syfe-md-quick__acts">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="toggle">${task.status === "done" ? "恢复未完成" : "标记完成"}</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="due-today">今天</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="due-tomorrow">明天</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="postpone">顺延</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="priority">优先级</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="open">打开原文</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-quick-act="note">新建笔记</button>
            <button class="b3-button syfe-pl__minibtn" data-quick-act="save-desc">保存说明</button>
        </div>`;
    document.body.appendChild(pop);
    const rect = anchor.getBoundingClientRect();
    const width = 344;
    const left = Math.max(10, Math.min(window.innerWidth - width - 10, rect.left));
    const top = Math.max(10, Math.min(window.innerHeight - 360, rect.bottom + 6));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    const onDown = (ev: PointerEvent) => {
        if (!pop.contains(ev.target as Node)) closeMdQuick();
    };
    const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") closeMdQuick();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    mdQuickCleanup = () => {
        document.removeEventListener("pointerdown", onDown, true);
        document.removeEventListener("keydown", onKey, true);
        pop.remove();
    };

    pop.addEventListener("click", async (ev) => {
        const t = ev.target as HTMLElement;
        const act = (t.closest("[data-quick-act]") as HTMLElement | null)?.dataset.quickAct;
        if (!act) return;
        if (act === "close") {
            closeMdQuick();
            return;
        }
        if (act === "open") {
            closeMdQuick();
            openSource(task);
            return;
        }
        if (act === "note") {
            closeMdQuick();
            void createNoteFromTask(task, ctx.plugin);
            return;
        }
        if (act === "save-desc") {
            const val = (pop.querySelector("[data-quick-desc]") as HTMLTextAreaElement).value;
            closeMdQuick();
            state.busy = true;
            try {
                await setMdTaskDescription(task.path, task.line, val);
                showMessage("已保存任务说明", 1800, "info");
                state.stale = true;
                state.loaded = false;
                await refresh(ctx);
            } catch (e) {
                showMessage(`保存说明失败：${e instanceof Error ? e.message : e}`, 4000, "error");
            } finally {
                state.busy = false;
            }
            return;
        }
        if (act === "save-due") {
            const val = (pop.querySelector("[data-quick-due]") as HTMLInputElement).value;
            if (!val) {
                showMessage("请选择到期日期", 1800, "info");
                return;
            }
            closeMdQuick();
            await mutate(task, raw => setMdTaskDue(raw, val), `已设为 ${val}`);
            return;
        }
        if (act === "toggle") {
            const nextDone = task.status !== "done";
            closeMdQuick();
            await mutate(task, raw => toggleMdTaskComplete(raw, nextDone, state.settings.doneDate ? today : ""), nextDone ? "已完成" : "已恢复", {spawnRecurring: nextDone});
        } else if (act === "due-today") {
            closeMdQuick();
            await mutate(task, raw => setMdTaskDue(raw, today), "已设为今天");
        } else if (act === "due-tomorrow") {
            closeMdQuick();
            await mutate(task, raw => setMdTaskDue(raw, addDays(today, 1)), "已设为明天");
        } else if (act === "postpone") {
            closeMdQuick();
            const base = task.due && task.due >= today ? task.due : today;
            await mutate(task, raw => setMdTaskDue(raw, addDays(base, 1)), "已顺延 1 天");
        } else if (act === "priority") {
            closeMdQuick();
            await mutate(task, raw => cycleMdTaskPriority(raw), "已切换优先级");
        }
    });
}

export function renderMdTasksView(ctx: ViewCtx): void {
    closeMdQuick();
    const {plugin, container} = ctx;
    const today = todayKey();

    if (!state.month) state.month = today.slice(0, 7);
    if (!state.loaded && !state.loading) {
        void (async () => {
            state.settings = await loadSettings(plugin);
            if (!state.viewInitialized) {
                state.view = state.settings.defaultView as MdView;
                state.viewInitialized = true;
            }
            await refresh(ctx);
        })();
    } else if (state.stale && !state.loading) {
        void refresh(ctx);
    }

    // 整块替换任务主体容器，避免旧监听器累积；外部的「计划任务 / Markdown 任务」切换栏保留
    const oldHost = container.querySelector(".syfe-md-tasks");
    const host = document.createElement("div");
    host.className = "syfe-md-tasks";
    if (oldHost) oldHost.replaceWith(host);
    else container.appendChild(host);

    const bar = document.createElement("div");
    bar.className = "syfe-pl__toolbar syfe-md-tasks__bar";
    bar.innerHTML = `
        <span class="syfe-pl__seg">${VIEWS.map(v =>
            `<span class="syfe-pl__segitem${state.view === v.id ? " is-active" : ""}" data-md-view="${v.id}">${v.label}</span>`).join("")}
        </span>
        <span class="fn__flex-1"></span>
        <input class="b3-text-field syfe-md-tasks__search" id="syfe-md-search" placeholder="筛选：标题 / #标签 / path: / due:today / priority:high / is:overdue / -排除" value="${escapeHTML(state.query)}" />
        <span class="syfe-md-tasks__status">${state.loading ? "扫描中…" : `${state.scanned} 篇 · ${state.tasks.length} 个任务${state.truncated ? "（达到上限）" : ""}${state.settings.globalFilter ? ` · 过滤 ${state.settings.globalFilter}` : ""}`}</span>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-md-act="refresh" title="重新扫描">刷新</button>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-md-act="settings">设置</button>`;
    host.appendChild(bar);
    const quickFilters: Array<{id: MdQuickFilter; label: string}> = [
        {id: "all", label: "全部"},
        {id: "today", label: "今天"},
        {id: "overdue", label: "逾期"},
        {id: "high", label: "高优先级"},
        {id: "dated", label: "有日期"},
    ];
    const filterRow = document.createElement("div");
    filterRow.className = "syfe-md-filters";
    filterRow.innerHTML = quickFilters.map(f =>
        `<button type="button" class="syfe-md-filter${state.quickFilter === f.id ? " is-active" : ""}" data-md-filter="${f.id}">${f.label}</button>`).join("")
        + `<span class="fn__flex-1"></span><select class="b3-select syfe-md-sort" data-md-sort title="任务排序方式">${SORTS.map(s =>
            `<option value="${s.id}"${state.sort === s.id ? " selected" : ""}>${s.label}</option>`).join("")}</select>`;
    host.appendChild(filterRow);
    if (state.loaded) {
        const tabRowsHTML = renderTaskTabRows(today);
        if (tabRowsHTML) filterRow.insertAdjacentHTML("afterend", tabRowsHTML);
    }
    if (state.loaded) {
        const openTasks = state.tasks.filter(t => t.status === "todo" || t.status === "doing");
        const dueToday = openTasks.filter(t => t.due === today).length;
        const overdue = openTasks.filter(t => !!t.due && t.due < today).length;
        if (dueToday || overdue) {
            const alert = document.createElement("button");
            alert.className = "syfe-md-tasks__alert";
            alert.dataset.mdAct = "goto-today";
            alert.innerHTML = `<span>⏰ 今天到期 ${dueToday} · 已逾期 ${overdue}</span><span class="syfe-md-tasks__alert-go">查看今天 →</span>`;
            host.appendChild(alert);
        }
    }
    const searchEl = bar.querySelector("#syfe-md-search") as HTMLInputElement | null;
    if (searchEl) {
        searchEl.addEventListener("input", () => {
            const q = searchEl.value;
            state.query = q;
            renderMdTasksView(ctx);
            const next = container.querySelector("#syfe-md-search") as HTMLInputElement | null;
            if (next) {
                next.focus();
                try { next.setSelectionRange(q.length, q.length); } catch { /* ignore */ }
            }
        });
    }

    // 快速新建
    const quick = document.createElement("div");
    quick.className = "syfe-pl__quickadd";
    const input = document.createElement("input");
    input.className = "b3-text-field fn__block";
    const placeholders: Record<MdView, string> = {
        inbox: "快速新建到收件箱，回车添加（不支持语法时可写 #标签 📅日期）",
        today: "新建今天的任务，回车添加",
        upcoming: "新建即将到来的任务，回车添加（可带 📅YYYY-MM-DD）",
        eisenhower: "新建任务，回车添加（可用 ⏫ 高优先级、[priority:: high] 或 📅日期）",
        board: "新建待办任务，回车添加",
        calendar: "新建任务，回车添加",
        done: "新建任务，回车添加",
    };
    input.placeholder = placeholders[state.view];
    input.addEventListener("keydown", (ev) => {
        if ((ev as KeyboardEvent).key !== "Enter") return;
        const raw = input.value.trim();
        if (!raw) return;
        const due = state.view === "today" ? ` 📅 ${today}` : "";
        input.value = "";
        state.busy = true;
        void appendMdTask(state.settings, `${raw}${due}`).then(() => {
            showMessage("已写入 Markdown 任务", 1800, "info");
            state.stale = true;
            state.loaded = false;
            state.busy = false;
            void refresh(ctx);
        }).catch((e) => {
            state.busy = false;
            showMessage(`新建任务失败：${e instanceof Error ? e.message : e}`, 4000, "error");
        });
    });
    quick.appendChild(input);
    host.appendChild(quick);

    if (state.error) {
        host.insertAdjacentHTML("beforeend", `<div class="syfe-md-tasks__error">${escapeHTML(state.error)}</div>`);
    }

    if (!state.loaded) {
        host.insertAdjacentHTML("beforeend", emptyState("正在扫描 Markdown 任务…", "首次扫描会读取工作区内的 Markdown 文件"));
    } else if (state.view === "board") {
        host.insertAdjacentHTML("beforeend", renderBoard(today));
    } else if (state.view === "eisenhower") {
        host.insertAdjacentHTML("beforeend", renderEisenhower(today));
    } else if (state.view === "calendar") {
        host.insertAdjacentHTML("beforeend", renderCalendar(today));
    } else {
        const rows = filterTasks(state.view, today);
        if (!rows.length) {
            host.insertAdjacentHTML("beforeend", emptyState(
                state.view === "inbox" ? "收件箱里还没有任务" : "这里还没有任务",
                state.view === "inbox" ? `快速新建会写入 ${state.settings.inboxPath}` : "可切换视图或在上方快速新建",
            ));
        } else {
            host.insertAdjacentHTML("beforeend", `<div class="syfe-pl__tasklist">${rows.map(t => taskCardHTML(t, today)).join("")}</div>`);
        }
    }

    // 事件：视图切换 / 工具栏
    bar.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        const view = t.closest("[data-md-view]") as HTMLElement | null;
        if (view) {
            state.view = view.dataset.mdView as MdView;
            renderMdTasksView(ctx);
            return;
        }
        const act = t.closest("[data-md-act]")?.getAttribute("data-md-act");
        if (act === "refresh") {
            state.stale = true;
            void refresh(ctx);
        } else if (act === "settings") {
            openSettingsDialog(ctx);
        }
    });

    const findTask = (el: HTMLElement | null): MdTask | null => {
        const id = el?.closest("[data-md-id]")?.getAttribute("data-md-id");
        return id ? state.tasks.find(t => t.id === id) || null : null;
    };

    const openTaskSource = (task: MdTask) => {
        const anyPlugin = plugin as any;
        if (typeof anyPlugin.openFileAtLine === "function") {
            anyPlugin.openFileAtLine(task.path, task.line);
            return;
        }
        void (async () => {
            try {
                const {openMarkdownTab} = await import("../../tabs/markdown-tab");
                const {setPendingRef} = await import("../../utils/file-ref");
                setPendingRef(task.path, {path: task.path, line: task.line});
                openMarkdownTab(anyPlugin, task.path);
            } catch (e) {
                showMessage(`打开源文件失败：${e instanceof Error ? e.message : e}`, 4000, "error");
            }
        })();
    };

    const mutate = async (task: MdTask, transform: (raw: string) => string, okMsg?: string, opts?: {spawnRecurring?: boolean}) => {
        if (state.busy) return;
        state.busy = true;
        try {
            const res = await updateMdTaskLineEx(task.path, task.line, transform, {
                spawnRecurring: opts?.spawnRecurring,
                completedDate: todayKey(),
            });
            // 局部更新，避免整库重扫闪烁
            const idx = state.tasks.findIndex(t => t.id === task.id);
            if (idx >= 0) {
                const parsed = parseMdTaskLine(res.raw, task.path, task.line, task.heading, state.settings.customStatuses);
                if (parsed) {
                    parsed.description = (task.description || []).slice();
                    state.tasks[idx] = parsed;
                }
            }
            if (res.spawnedLine) {
                for (const other of state.tasks) {
                    if (other.path === task.path && other.line > task.line) other.line += 1;
                }
                const spawned = parseMdTaskLine(res.spawnedLine, task.path, task.line + 1, task.heading, state.settings.customStatuses);
                if (spawned) state.tasks.splice(idx + 1, 0, spawned);
            }
            if (okMsg) showMessage(res.spawnedLine ? `${okMsg} · 已生成下一次重复任务` : okMsg, 1800, "info");
            renderMdTasksView(ctx);
        } catch (e) {
            showMessage(`更新任务失败：${e instanceof Error ? e.message : e}`, 4000, "error");
            state.stale = true;
            state.loaded = false;
            void refresh(ctx);
        } finally {
            state.busy = false;
        }
    };

    host.addEventListener("click", async (ev) => {
        const clickTarget = ev.target as HTMLElement;
        const tagTab = clickTarget.closest("[data-md-tag-filter]") as HTMLElement | null;
        if (tagTab) {
            state.tagFilter = tagTab.dataset.mdTagFilter || "";
            renderMdTasksView(ctx);
            return;
        }
        const priorityTab = clickTarget.closest("[data-md-priority-filter]") as HTMLElement | null;
        if (priorityTab) {
            state.priorityFilter = priorityTab.dataset.mdPriorityFilter || "";
            renderMdTasksView(ctx);
            return;
        }
        const statusTab = clickTarget.closest("[data-md-status-filter]") as HTMLElement | null;
        if (statusTab) {
            state.statusFilter = statusTab.dataset.mdStatusFilter || "";
            renderMdTasksView(ctx);
            return;
        }
        const filterBtn = clickTarget.closest("[data-md-filter]") as HTMLElement | null;
        if (filterBtn) {
            const next = filterBtn.dataset.mdFilter as MdQuickFilter;
            state.quickFilter = ["all", "today", "overdue", "high", "dated"].includes(next) ? next : "all";
            renderMdTasksView(ctx);
            return;
        }
        if (clickTarget.closest('[data-md-act="goto-today"]')) {
            state.view = "today";
            renderMdTasksView(ctx);
            return;
        }
        if (state.view === "calendar") {
            const t = ev.target as HTMLElement;
            if (t.dataset.mdAct === "prev-month" || t.dataset.mdAct === "next-month") {
                const cur = parseKey(`${state.month}-01`);
                cur.setMonth(cur.getMonth() + (t.dataset.mdAct === "prev-month" ? -1 : 1));
                state.month = dateKey(cur).slice(0, 7);
                renderMdTasksView(ctx);
                return;
            }
            const task = findTask(t);
            if (task) openTaskSource(task);
            return;
        }
        const t = ev.target as HTMLElement;
        const task = findTask(t);
        if (!task) return;
        const act = (t.closest("[data-md-act]") as HTMLElement | null)?.dataset.mdAct;
        if (act === "toggle") {
            const nextDone = task.status !== "done";
            await mutate(task, raw => toggleMdTaskComplete(raw, nextDone, state.settings.doneDate ? todayKey() : ""), nextDone ? "已完成" : "已恢复", {spawnRecurring: nextDone});
        } else if (act === "due-today") {
            await mutate(task, raw => setMdTaskDue(raw, todayKey()), "已设为今天");
        } else if (act === "due-tomorrow") {
            await mutate(task, raw => setMdTaskDue(raw, addDays(todayKey(), 1)), "已设为明天");
        } else if (act === "postpone") {
            const base = task.due && task.due >= todayKey() ? task.due : todayKey();
            await mutate(task, raw => setMdTaskDue(raw, addDays(base, 1)), "已顺延 1 天");
        } else if (act === "priority") {
            await mutate(task, raw => cycleMdTaskPriority(raw), "已切换优先级");
        } else if (act === "open") {
            openTaskSource(task);
        } else if (clickTarget.closest("[data-md-quick]")) {
            openMdQuick(task, (clickTarget.closest(".syfe-md-task") as HTMLElement | null) || clickTarget, today, ctx, mutate, openTaskSource);
        }
    });

    // 右键菜单：状态 / 到期日 / 优先级 / 打开源文件 / 复制任务
    host.addEventListener("contextmenu", (ev) => {
        const task = findTask(ev.target as HTMLElement);
        if (!task) return;
        ev.preventDefault();
        const today = todayKey();
        const menu = new Menu();
        menu.addItem({icon: "iconOpen", label: "打开源文件", click: () => openTaskSource(task)});
        menu.addSeparator();
        const nextDone = task.status !== "done";
        menu.addItem({
            icon: nextDone ? "iconCheck" : "iconUncheck",
            label: nextDone ? "标记完成" : "标记未完成",
            click: () => void mutate(task, raw => toggleMdTaskComplete(raw, nextDone, state.settings.doneDate ? today : ""), nextDone ? "已完成" : "已恢复", {spawnRecurring: nextDone}),
        });
        const statusItems: Array<[MdTaskStatus, string]> = [["todo", "待办"], ["doing", "进行中"], ["done", "已完成"], ["cancelled", "已取消"]];
        const statusIcons: Record<MdTaskStatus, string> = {
            todo: "iconList",
            doing: "iconTaskInProgress",
            done: "iconCheck",
            cancelled: "iconClose",
        };
        for (const [status, label] of statusItems) {
            menu.addItem({
                icon: statusIcons[status],
                label: `状态：${label}`,
                click: () => void mutate(task, raw => setMdTaskStatus(raw, status, state.settings.doneDate ? today : ""), `已设为${label}`, {spawnRecurring: status === "done"}),
            });
        }
        menu.addSeparator();
        const dueItems: Array<[string, string]> = [
            ["今天", today],
            ["明天", addDays(today, 1)],
            ["下周", addDays(today, 7)],
        ];
        for (const [label, date] of dueItems) {
            menu.addItem({
                icon: "iconCalendar",
                label: `到期：${label}`,
                click: () => void mutate(task, raw => setMdTaskDue(raw, date), `已设为${label}到期`),
            });
        }
        menu.addItem({
            icon: "iconClose",
            label: "清除到期日",
            click: () => void mutate(task, raw => setMdTaskDue(raw, null), "已清除到期日"),
        });
        menu.addSeparator();
        const priorities: Array<[MdTaskPriority, string]> = [
            ["highest", "最高"], ["high", "高"], ["medium", "中"], ["low", "低"], ["lowest", "最低"],
        ];
        for (const [priority, label] of priorities) {
            menu.addItem({
                icon: "iconFlag",
                label: `优先级：${label}`,
                click: () => void mutate(task, raw => setMdTaskPriority(raw, priority), `优先级：${label}`),
            });
        }
        menu.addItem({
            icon: "iconClose",
            label: "清除优先级",
            click: () => void mutate(task, raw => setMdTaskPriority(raw, null), "已清除优先级"),
        });
        menu.addSeparator();
        menu.addItem({
            icon: "iconAddDoc",
            label: "从任务新建笔记",
            click: () => void createNoteFromTask(task, plugin),
        });
        menu.addItem({
            icon: "iconCopy",
            label: "复制任务",
            click: () => {
                void navigator.clipboard.writeText(task.raw).then(
                    () => showMessage("已复制任务", 1800, "info"),
                    () => showMessage("复制失败", 2200, "error"),
                );
            },
        });
        menu.open({x: ev.clientX, y: ev.clientY});
    });

    host.addEventListener("change", (ev) => {
        const input = ev.target as HTMLInputElement;
        const sortSel = input?.closest?.("[data-md-sort]") as HTMLSelectElement | null;
        if (sortSel) {
            const next = sortSel.value as MdSort;
            state.sort = SORTS.some(s => s.id === next) ? next : "default";
            try { localStorage.setItem(SORT_KEY, state.sort); } catch { /* ignore */ }
            renderMdTasksView(ctx);
            return;
        }
        const qn = Number(input?.dataset?.mdQcolor || 0);
        if (!qn || qn < 1 || qn > 4) return;
        const v = String(input.value || "");
        if (!/^#[0-9a-fA-F]{6}$/.test(v)) return;
        try { localStorage.setItem(`syfe-md-quad-color-${qn}`, v); } catch { /* ignore */ }
        const quad = input.closest(".syfe-md-quad") as HTMLElement | null;
        if (quad) {
            quad.style.setProperty("--mdq-color", v);
            const head = quad.querySelector(".syfe-md-quad__head") as HTMLElement | null;
            if (head) head.style.borderTopColor = v;
        }
    });

    // 看板拖拽改状态
    if (state.view === "board") {
        let dragId = "";
        host.addEventListener("dragstart", (ev) => {
            const card = (ev.target as HTMLElement).closest("[data-md-id]") as HTMLElement | null;
            dragId = card?.dataset.mdId || "";
            if (dragId) ev.dataTransfer?.setData("text/plain", dragId);
        });
        host.addEventListener("dragover", (ev) => {
            const col = (ev.target as HTMLElement).closest("[data-md-status]");
            if (col) ev.preventDefault();
        });
        host.addEventListener("drop", (ev) => {
            ev.preventDefault();
            const col = (ev.target as HTMLElement).closest("[data-md-status]") as HTMLElement | null;
            const status = col?.dataset.mdStatus as MdTaskStatus | undefined;
            const id = dragId || ev.dataTransfer?.getData("text/plain") || "";
            dragId = "";
            if (!status || !id) return;
            const task = state.tasks.find(t => t.id === id);
            if (!task || task.status === status) return;
            void mutate(task, raw => setMdTaskStatus(raw, status, state.settings.doneDate ? todayKey() : ""), "已移动", {spawnRecurring: status === "done"});
        });
    }
}

// ===== 每日任务提醒（task-center reminders 的思源实现）=====
let taskReminderTimer = 0;
let taskReminderBootTimer = 0;

export async function checkMdTaskReminders(plugin: any, opts: {force?: boolean} = {}): Promise<boolean> {
    try {
        const settings = await loadSettings(plugin);
        if (!settings.reminders) return false;
        const now = new Date();
        if (!opts.force && now.getHours() < settings.reminderHour) return false;
        const today = dateKey(now);
        if (!opts.force && settings.lastReminderDate === today) return false;
        const result = await scanMdTasks(settings);
        const open = result.tasks.filter(t => t.status === "todo" || t.status === "doing");
        const overdue = open.filter(t => !!t.due && t.due < today).length;
        const dueToday = open.filter(t => t.due === today).length;
        settings.lastReminderDate = today;
        try { await plugin?.saveData?.(STORAGE_KEY, settings); } catch { /* ignore */ }
        if (overdue + dueToday > 0) {
            showMessage(`任务提醒：${overdue + dueToday} 个任务逾期或今天到期（逾期 ${overdue}）`, 8000, "info");
        }
        return true;
    } catch {
        return false;
    }
}

export function startMdTaskReminders(plugin: any): void {
    stopMdTaskReminders();
    taskReminderBootTimer = window.setTimeout(() => { void checkMdTaskReminders(plugin); }, 8000);
    taskReminderTimer = window.setInterval(() => { void checkMdTaskReminders(plugin); }, 60000);
}

export function stopMdTaskReminders(): void {
    if (taskReminderBootTimer) {
        window.clearTimeout(taskReminderBootTimer);
        taskReminderBootTimer = 0;
    }
    if (taskReminderTimer) {
        window.clearInterval(taskReminderTimer);
        taskReminderTimer = 0;
    }
}

// ===== 命令面板：对当前 Markdown 页签光标所在任务行执行操作 =====
export type MdTaskLineCommandOp =
    | "toggle" | "cycle"
    | "due-today" | "due-tomorrow" | "due-yesterday" | "due-clear" | "due-next-week"
    | "scheduled-today" | "scheduled-tomorrow" | "scheduled-clear"
    | "start-today" | "start-tomorrow" | "start-clear"
    | "created-today" | "done-today" | "cancelled-today"
    | "postpone"
    | "priority-highest" | "priority-high" | "priority-medium" | "priority-low" | "priority-lowest" | "priority-none"
    | "status-todo" | "status-doing" | "status-done" | "status-cancelled";

export async function runMdTaskLineCommand(
    plugin: any,
    op: MdTaskLineCommandOp,
): Promise<void> {
    const info = getVisibleMarkdownContent(plugin as any);
    const cm = info?.tab?._cm6;
    if (!info?.path || !cm || typeof cm.currentLine !== "function" || typeof cm.replaceLine !== "function") {
        showMessage("请先打开一个 Markdown 页签，并把光标放到任务行", 3200, "info");
        return;
    }
    const line = cm.currentLine();
    const raw = cm.getCaret?.()?.text ?? "";
    const taskSettings = await loadMdTaskSettings(plugin);
    const task = parseMdTaskLine(raw, info.path, line, "", taskSettings.customStatuses);
    const today = todayKey();
    let next = raw;
    let spawned = "";
    let msg = "";
    if (op === "toggle") {
        const result = toggleMdTaskDoneFromLine(raw, today, taskSettings.doneDate, taskSettings.customStatuses);
        next = result.line;
        spawned = result.spawnedLine || "";
        if (!task) msg = "已将当前行转换为任务";
        else if (task.status === "done") msg = "已恢复当前任务";
        else msg = "已完成当前任务";
    } else {
        if (!task) {
            showMessage("当前行不是 Markdown 任务（需形如 - [ ] 标题）", 2800, "info");
            return;
        }
        if (op === "cycle") {
            const order: MdTaskStatus[] = ["todo", "doing", "done", "cancelled"];
            const idx = order.indexOf(task.status);
            const nextStatus = order[(idx + 1) % order.length];
            next = setMdTaskStatus(raw, nextStatus, today);
            msg = `当前任务已设为${nextStatus === "todo" ? "待办" : nextStatus === "doing" ? "进行中" : nextStatus === "done" ? "已完成" : "已取消"}`;
        } else if (op === "due-today") {
            next = setMdTaskDateField(raw, "due", today);
            msg = "当前任务已设为今天到期";
        } else if (op === "due-tomorrow") {
            next = setMdTaskDateField(raw, "due", addDays(today, 1));
            msg = "当前任务已设为明天到期";
        } else if (op === "due-yesterday") {
            next = setMdTaskDateField(raw, "due", addDays(today, -1));
            msg = "当前任务已设为昨天到期";
        } else if (op === "due-next-week") {
            next = setMdTaskDateField(raw, "due", addDays(today, 7));
            msg = "当前任务已设为 7 天后到期";
        } else if (op === "due-clear") {
            next = setMdTaskDateField(raw, "due", "");
            msg = "已清除当前任务到期日";
        } else if (op === "scheduled-today") {
            next = setMdTaskDateField(raw, "scheduled", today);
            msg = "当前任务已设为今天计划";
        } else if (op === "scheduled-tomorrow") {
            next = setMdTaskDateField(raw, "scheduled", addDays(today, 1));
            msg = "当前任务已设为明天计划";
        } else if (op === "scheduled-clear") {
            next = setMdTaskDateField(raw, "scheduled", "");
            msg = "已清除当前任务计划日";
        } else if (op === "start-today") {
            next = setMdTaskDateField(raw, "start", today);
            msg = "当前任务已设为今天开始";
        } else if (op === "start-tomorrow") {
            next = setMdTaskDateField(raw, "start", addDays(today, 1));
            msg = "当前任务已设为明天开始";
        } else if (op === "start-clear") {
            next = setMdTaskDateField(raw, "start", "");
            msg = "已清除当前任务开始日";
        } else if (op === "created-today") {
            next = setMdTaskDateField(raw, "created", today);
            msg = "当前任务创建日已设为今天";
        } else if (op === "done-today") {
            next = setMdTaskDateField(raw, "done", today);
            msg = "当前任务完成日已设为今天";
        } else if (op === "cancelled-today") {
            next = setMdTaskDateField(raw, "cancelled", today);
            msg = "当前任务取消日已设为今天";
        } else if (op === "postpone") {
            next = postponeMdTaskLine(raw, today);
            msg = "已推迟当前任务一天";
        } else if (op.startsWith("priority-")) {
            const pri = op.slice("priority-".length);
            const value: MdTaskPriority = pri === "none" ? null : pri as MdTaskPriority;
            next = setMdTaskPriority(raw, value);
            msg = value ? `当前任务优先级已设为 ${value}` : "已清除当前任务优先级";
        } else if (op.startsWith("status-")) {
            const status = op.slice("status-".length) as MdTaskStatus;
            next = setMdTaskStatus(raw, status, today);
            msg = `当前任务已设为${status === "todo" ? "待办" : status === "doing" ? "进行中" : status === "done" ? "已完成" : "已取消"}`;
            if (status === "done" && task.status !== "done") {
                spawned = mdTaskRecurrenceFollowup(raw, today) || "";
            }
        }
    }
    if (next === raw) {
        showMessage("任务没有变化", 1600, "info");
        return;
    }
    const ok = cm.replaceLine(line, spawned ? `${next}\n${spawned}` : next);
    if (!ok) {
        showMessage("当前编辑面为只读，无法修改任务行", 2600, "info");
        return;
    }
    invalidateMdTasks();
    invalidateTasksQueryScanCache();
    showMessage(msg || "已更新当前任务", 1800, "info");
}