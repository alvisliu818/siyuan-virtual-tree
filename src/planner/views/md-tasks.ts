// 「任务」视图里的 Markdown 任务页：把 Obsidian Tasks / task-center / kanban 的
// 核心能力按功能并入 planner，而不是另起一个模块或新导航项。
// 六个视图：收件箱 / 今天 / 即将 / 看板 / 日历 / 已完成。
import {Dialog, showMessage} from "siyuan";
import type {ViewCtx} from "../context";
import {addDays, dateKey, parseKey, todayKey} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {
    appendMdTask,
    cycleMdTaskPriority,
    DEFAULT_MD_TASK_SETTINGS,
    mdTaskOverdue,
    mdTaskSourceLabel,
    normalizeMdTaskSettings,
    parseMdTaskLine,
    scanMdTasks,
    setMdTaskDue,
    setMdTaskStatus,
    toggleMdTaskComplete,
    updateMdTaskLineEx,
    type MdTask,
    type MdTaskSettings,
    type MdTaskStatus,
} from "../md-tasks";

type MdView = "inbox" | "today" | "upcoming" | "board" | "calendar" | "done";

const STORAGE_KEY = "md-tasks.json";
const VIEWS: {id: MdView; label: string}[] = [
    {id: "inbox", label: "收件箱"},
    {id: "today", label: "今天"},
    {id: "upcoming", label: "即将"},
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
    month: string;
    query: string;
    stale: boolean;
    busy: boolean;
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
    month: "",
    query: "",
    stale: true,
    busy: false,
};

export function invalidateMdTasks(): void {
    state.stale = true;
}

function normalizeDateKey(key: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || "");
    return m ? key : todayKey();
}

async function loadSettings(plugin: any): Promise<MdTaskSettings> {
    try {
        return normalizeMdTaskSettings(await plugin?.loadData?.(STORAGE_KEY));
    } catch {
        return {...DEFAULT_MD_TASK_SETTINGS};
    }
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
    const dueText = t.due ? (t.due === today ? "今天" : t.due) : "";
    const priorityText = t.priority ? ({
        highest: "最高", high: "高", medium: "中", low: "低", lowest: "最低",
    } as Record<string, string>)[t.priority] : "";
    const blockedDeps = t.dependsOn.filter(id => {
        const dep = state.tasks.find(x => x.taskId === id);
        return !!dep && dep.status !== "done" && dep.status !== "cancelled";
    });
    return `<div class="syfe-pl__taskmeta">
        ${dueText ? `<span class="syfe-pl__tone syfe-pl__tone--${overdue ? "overdue" : "normal"}">${escapeHTML(dueText)}</span>` : ""}
        ${t.scheduled ? `<span class="syfe-pl__metaitem">⏳ ${escapeHTML(t.scheduled)}</span>` : ""}
        ${priorityText ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority === "highest" || t.priority === "high" ? 3 : 2}">${priorityText}</span>` : ""}
        ${t.tags.map(tag => `<span class="syfe-pl__metaitem">#${escapeHTML(tag)}</span>`).join("")}
        ${t.dependsOn.length ? `<span class="syfe-pl__metaitem" title="依赖任务${blockedDeps.length ? `（未完成：${escapeHTML(blockedDeps.join(", "))}）` : "（已全部完成）"}">⛔ ${escapeHTML(t.dependsOn.join(","))}${blockedDeps.length ? " ⏳" : " ✓"}</span>` : ""}
        ${t.heading ? `<span class="syfe-pl__metaitem">${escapeHTML(t.heading)}</span>` : ""}
        ${t.recurrence ? `<span class="syfe-pl__metaitem" title="重复（完成后自动生成下一次）">↻ ${escapeHTML(t.recurrence)}</span>` : ""}
    </div>`;
}

function taskCardHTML(t: MdTask, today: string): string {
    const done = t.status === "done" || t.status === "cancelled";
    const overdue = mdTaskOverdue(t, today);
    return `<div class="syfe-pl__taskcard syfe-md-task${done ? " is-done" : ""}${overdue ? " is-overdue" : ""}" data-md-id="${escapeHTML(t.id)}">
        <span class="syfe-pl__bigcheck" data-md-act="toggle" title="完成/取消完成">${t.status === "done" ? "✓" : t.status === "doing" ? "◐" : t.status === "cancelled" ? "×" : ""}</span>
        <div class="syfe-pl__cardmain">
            <div class="syfe-pl__cardtitle${done ? " is-strike" : ""}">${escapeHTML(t.title)}</div>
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
        <div class="syfe-pl__cardtitle">${escapeHTML(t.title)}</div>
        ${taskMetaHTML(t, today)}
        <div class="syfe-md-task__src">${escapeHTML(mdTaskSourceLabel(t))}</div>
    </div>`;
}

function matchesQuery(t: MdTask): boolean {
    const q = state.query.trim().toLowerCase();
    if (!q) return true;
    const hay = [
        t.title,
        t.path,
        t.heading,
        t.tags.map(x => `#${x}`).join(" "),
        t.recurrence || "",
        t.dependsOn.join(" "),
    ].join(" ").toLowerCase();
    return q.split(/\s+/).every(part => hay.includes(part));
}

function filterTasks(view: MdView, today: string): MdTask[] {
    const tasks = state.tasks.filter(matchesQuery);
    if (view === "inbox") {
        return tasks.filter(t => t.path === state.settings.inboxPath);
    }
    if (view === "today") {
        return tasks.filter(t => (t.status === "todo" || t.status === "doing") && !!t.due && t.due <= today);
    }
    if (view === "upcoming") {
        return tasks.filter(t => (t.status === "todo" || t.status === "doing") && (!!t.due && t.due > today || !!t.scheduled && t.scheduled >= today && !t.due));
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
    for (const t of state.tasks) {
        if (!matchesQuery(t)) continue;
        if (t.status === "done" || t.status === "cancelled") continue;
        const key = t.due || t.scheduled;
        if (!key || !key.startsWith(month)) continue;
        const list = byDay.get(key) || [];
        list.push(t);
        byDay.set(key, list);
    }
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
    const visibleTasks = state.tasks.filter(matchesQuery);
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
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">扫描目录（留空=整库；每行一个路径）</div>
            <textarea class="b3-text-field fn__block" id="syfe-md-folders" rows="4" placeholder="/data">${escapeHTML(s.folders.join("\n"))}</textarea>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">最多扫描文件数</div>
            <input class="b3-text-field fn__block" id="syfe-md-max" type="number" min="50" max="20000" value="${s.maxFiles}" />
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">全局过滤（Obsidian Tasks global filter，仅收含该文本的任务，留空=全部）</div>
            <input class="b3-text-field fn__block" id="syfe-md-filter" value="${escapeHTML(s.globalFilter || "")}" placeholder="#task" />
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
        const folders = (dialog.element.querySelector("#syfe-md-folders") as HTMLTextAreaElement).value.split(/\n+/).map(x => x.trim()).filter(Boolean);
        const max = Number((dialog.element.querySelector("#syfe-md-max") as HTMLInputElement).value) || DEFAULT_MD_TASK_SETTINGS.maxFiles;
        const globalFilter = (dialog.element.querySelector("#syfe-md-filter") as HTMLInputElement).value.trim();
        state.settings = normalizeMdTaskSettings({inboxPath: inbox, folders, maxFiles: max, globalFilter});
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
    });
}

export function renderMdTasksView(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const today = todayKey();

    if (!state.month) state.month = today.slice(0, 7);
    if (!state.loaded && !state.loading) {
        void (async () => {
            state.settings = await loadSettings(plugin);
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
        <input class="b3-text-field syfe-md-tasks__search" id="syfe-md-search" placeholder="筛选标题 / 标签 / 路径" value="${escapeHTML(state.query)}" />
        <span class="syfe-md-tasks__status">${state.loading ? "扫描中…" : `${state.scanned} 篇 · ${state.tasks.length} 个任务${state.truncated ? "（达到上限）" : ""}${state.settings.globalFilter ? ` · 过滤 ${state.settings.globalFilter}` : ""}`}</span>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-md-act="refresh" title="重新扫描">刷新</button>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-md-act="settings">设置</button>`;
    host.appendChild(bar);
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
                const parsed = parseMdTaskLine(res.raw, task.path, task.line, task.heading);
                if (parsed) state.tasks[idx] = parsed;
            }
            if (res.spawnedLine) {
                for (const other of state.tasks) {
                    if (other.path === task.path && other.line > task.line) other.line += 1;
                }
                const spawned = parseMdTaskLine(res.spawnedLine, task.path, task.line + 1, task.heading);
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
            await mutate(task, raw => toggleMdTaskComplete(raw, nextDone, todayKey()), nextDone ? "已完成" : "已恢复", {spawnRecurring: nextDone});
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
            void mutate(task, raw => setMdTaskStatus(raw, status, todayKey()), "已移动", {spawnRecurring: status === "done"});
        });
    }
}