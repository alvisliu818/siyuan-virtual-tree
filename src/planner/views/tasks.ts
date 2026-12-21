// 「任务」与「待办」两个视图 —— 同一个实体,两套用法。
//
// 区别只在于给多少字段和操作:
//  - todo  = 快速清单:一行一个,勾掉就完事,重点是低摩擦录入
//  - tasks = 完整管理:筛选、清单、看板、优先级、子步骤、目标关联
// 共用 renderer,靠 mode 切换"露出多少",避免两份实现各自漂移。
import {confirm, showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addTask,
    carryOverOverdueTasks,
    clearTimeLogs,
    completeTask,
    deleteTask,
    deleteTimeLog,
    getActiveTaskTimer,
    getGoals,
    getLists,
    getProjects,
    getKanbanBoards,
    getProject,
    getSettings,
    getTasks,
    getTimeLogs,
    IPlannerPlugin,
    INBOX_LIST_ID,
    listName,
    openTasks,
    reorderTask,
    saveKanbanBoardFilters,
    setTaskKanbanColumn,
    setTaskStatus,
    startTaskTimer,
    stopTaskTimer,
    updateTask,
} from "../store";
import {bucketTasksByDue, taskSubtaskProgress} from "../stats";
import {openListDialog, openProjectManagerDialog, openTaskDialog} from "../dialogs";
import {openKanbanBoardDialog, openKanbanBoardManagerDialog} from "../kanban-dialogs";
import {
    DEFAULT_KANBAN_BOARD_ID,
    KanbanBoardView,
    getDefaultKanbanBoardView,
    kanbanBoardToView,
    kanbanColumnIsFree,
    kanbanColumnLabel,
    resolveKanbanDrop,
    taskMatchesKanbanColumn,
    unassignedKanbanTasks,
} from "../kanban";
import {addDays, daysLabel, todayKey, yearMonthOf} from "../dates";
import {calculateTaskEarnings, collectMonthWorkEarnings, expectedTaskEarnings, taskHasBilling} from "../task-pay";
import {buildProjectAnalytics, projectAnalyticsTableHTML} from "../analytics-report";
import {barHTML, emptyState, escapeHTML} from "../ui-common";
import {KanbanBoard, KanbanColumnDef, Task, TaskStatus} from "../types";
import {renderMdTasksView} from "./md-tasks";
import {extractTasksFromText, parseQuickTasksLocal, type ParsedQuickTask} from "../planner-ai";
import {findFreeSlot, fmtDuration, fmtHHMM, isTaskSlotOverdue, parseHHMM} from "../task-time";
import {formatGoogleTasksSyncResult, syncGoogleTasks} from "../google-tasks-sync";
import {openTaskMailLink, openTaskWebLink, taskLinkChipsHTML} from "../task-links";
import {financeCurrencySymbol} from "../finance-format";

export type TasksMode = "tasks" | "todo";

interface Filters {
    listId: string;
    projectId: string;
    status: "open" | "all" | "done";
    priority: number;
    goalId: string;
    view: "list" | "board" | "matrix" | "analytics";
}

function readFilters(container: HTMLElement, mode: TasksMode): Filters {
    const q = (id: string) => (container.querySelector("#" + id) as HTMLSelectElement | HTMLInputElement | null)?.value;
    return {
        listId: mode === "todo" ? INBOX_LIST_ID : (q("syfe-pl-filter-list") ?? ""),
        projectId: mode === "todo" ? "" : (q("syfe-pl-filter-project") ?? ""),
        status: (mode === "todo" ? (container.dataset.status as Filters["status"]) || "all"
            : (q("syfe-pl-filter-status") as Filters["status"]) || "open"),
        priority: mode === "todo" ? 0 : Number(q("syfe-pl-filter-priority") || 0),
        goalId: mode === "todo" ? "" : (q("syfe-pl-filter-goal") ?? ""),
        view: (mode === "todo" ? "list" : (container.dataset.view as Filters["view"]) || "list"),
    };
}

interface ActiveKanbanBoard {
    view: KanbanBoardView;
    record: KanbanBoard | null;
}

function resolveActiveKanbanBoard(container: HTMLElement, boards: KanbanBoard[]): ActiveKanbanBoard {
    const pref = getSettings().defaultKanbanBoardId || DEFAULT_KANBAN_BOARD_ID;
    let id = container.dataset.kanbanBoard || "";
    if (!id) {
        id = pref === DEFAULT_KANBAN_BOARD_ID || boards.some(b => b.id === pref) ? pref : DEFAULT_KANBAN_BOARD_ID;
        container.dataset.kanbanBoard = id;
        container.dataset.kanbanApply = "1";
    }
    let record = id === DEFAULT_KANBAN_BOARD_ID ? null : (boards.find(b => b.id === id) || null);
    if (id !== DEFAULT_KANBAN_BOARD_ID && !record) {
        const fallback = pref === DEFAULT_KANBAN_BOARD_ID ? null : (boards.find(b => b.id === pref) || null);
        if (fallback) {
            record = fallback;
            container.dataset.kanbanBoard = fallback.id;
            container.dataset.kanbanApply = "1";
        } else {
            container.dataset.kanbanBoard = DEFAULT_KANBAN_BOARD_ID;
            container.dataset.kanbanApply = "1";
        }
    }
    return {
        view: record ? kanbanBoardToView(record) : getDefaultKanbanBoardView(),
        record,
    };
}

function filterSnapshot(filters: Filters): NonNullable<KanbanBoard["filters"]> {
    return {
        listId: filters.listId || "",
        projectId: filters.projectId || "",
        status: filters.status,
        priority: filters.priority || 0,
        goalId: filters.goalId || "",
    };
}

function applyBoardFilterSnapshot(filters: Filters, record: KanbanBoard | null): void {
    const f = record?.filters;
    filters.listId = f?.listId || "";
    filters.projectId = f?.projectId || "";
    filters.status = f?.status || "open";
    filters.priority = Number(f?.priority) || 0;
    filters.goalId = f?.goalId || "";
}

function applyKanbanDrop(plugin: IPlannerPlugin, taskId: string, col: KanbanColumnDef): void {
    const task = getTaskSafe(taskId);
    if (!task) return;
    const plan = resolveKanbanDrop(task, col);
    if (!plan.changed) return;
    if (plan.status === null) {
        setTaskKanbanColumn(plugin, taskId, plan.kanbanColumnId);
        showMessage(`已移入「${kanbanColumnLabel(col)}」`, 1400, "info");
        return;
    }
    const patch: Partial<Task> = {status: plan.status, kanbanColumnId: undefined};
    patch.doneAt = plan.status === "done" ? (task.doneAt || Date.now()) : undefined;
    updateTask(plugin, taskId, patch);
    if (plan.autoStartTimer && getActiveTaskTimer()?.taskId !== taskId) {
        const started = startTaskTimer(plugin, taskId);
        showMessage(started ? `已移入「${kanbanColumnLabel(col)}」并开始计时` : `已移入「${kanbanColumnLabel(col)}」`, 1500, "info");
    }
}

interface QuickReviewState {
    mode: TasksMode;
    tasks: ParsedQuickTask[];
    checked: Set<number>;
    usedAi: boolean;
    note?: string;
}
let quickReview: QuickReviewState | null = null;

function resolveQuickProjectId(name?: string, fallbackId?: string): string | undefined {
    const raw = String(name || "").trim().replace(/^@/, "");
    if (raw) {
        const norm = (s: string) => s.trim().toLowerCase();
        const projects = getProjects(true).filter(p => !p.archived);
        const hit = projects.find(p => norm(p.name) === norm(raw))
            || projects.find(p => norm(p.name).includes(norm(raw)) || norm(raw).includes(norm(p.name)));
        if (hit) return hit.id;
    }
    return fallbackId && fallbackId !== "__none__" ? fallbackId : undefined;
}

function newQuickSubtaskId(): string {
    return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/** 把一条自然语言解析结果转成 addTask 参数；空闲时段按当前已排任务动态找空 */
function buildQuickTaskInput(
    parsed: ParsedQuickTask,
    opts: {filters: Filters; today: string; mode: TasksMode; busy: Task[]},
): Partial<Task> | null {
    let title = String(parsed.title || "").trim();
    if (!title) return null;
    let scheduledTime = parsed.scheduledTime;
    let endTime = parsed.endTime;
    const est = parsed.estimatedMinutes;
    const due = parsed.due || opts.today;
    if (!scheduledTime && parsed.pickFreeSlot) {
        title = title.replace(/空闲时段|空闲时间|找空(?:档)?|空闲安排/g, "").trim() || title;
        const busy = opts.busy.filter(x => x.status !== "done" && x.due === due && x.scheduledTime);
        const slot = findFreeSlot(busy, est || 60);
        if (slot) {
            scheduledTime = slot.scheduledTime;
            endTime = slot.endTime;
        }
    }
    const startMin = parseHHMM(scheduledTime);
    if (startMin !== null && !endTime) endTime = fmtHHMM(startMin + (est || 60));
    const projectId = resolveQuickProjectId(parsed.projectName, opts.filters.projectId);
    return {
        title,
        note: parsed.note || "",
        listId: opts.filters.listId || INBOX_LIST_ID,
        due: opts.mode === "todo" && !parsed.explicitDue && !scheduledTime && !parsed.recur && !parsed.deadline ? undefined : due,
        priority: (parsed.priority || 0) as Task["priority"],
        scheduledTime,
        endTime,
        estimatedMinutes: est,
        projectId,
        tags: parsed.tags && parsed.tags.length ? parsed.tags : undefined,
        subtasks: parsed.subtasks && parsed.subtasks.length
            ? parsed.subtasks.map(t => ({id: newQuickSubtaskId(), title: t, done: false}))
            : undefined,
        recur: parsed.recur,
        deadline: parsed.deadline,
        deadlineTime: parsed.deadlineTime,
        isWorkTask: parsed.isWorkTask,
        paymentType: parsed.paymentType,
        rate: parsed.rate,
        overtimeStart: parsed.overtimeStart,
        overtimeMultiplier: parsed.overtimeMultiplier,
    };
}

function quickTaskMetaHTML(p: ParsedQuickTask): string {
    const bits: string[] = [];
    if (p.due) bits.push(`📅 ${escapeHTML(p.due)}${p.scheduledTime ? " " + escapeHTML(p.scheduledTime) : ""}`);
    if (p.deadline) bits.push(`⏰ DDL ${escapeHTML(p.deadline)}${p.deadlineTime ? " " + escapeHTML(p.deadlineTime) : ""}`);
    if (p.projectName) bits.push(`📁 @${escapeHTML(p.projectName)}`);
    if (p.tags?.length) bits.push(p.tags.map(t => `#${escapeHTML(t)}`).join(" "));
    if (p.priority) bits.push(p.priority === 3 ? "高优先级" : p.priority === 2 ? "中优先级" : "低优先级");
    if (p.estimatedMinutes) bits.push(`${p.estimatedMinutes} 分钟`);
    if (p.recur) bits.push(`↻ 每 ${p.recur.every}${p.recur.unit === "day" ? "天" : p.recur.unit === "week" ? "周" : p.recur.unit === "month" ? "月" : "年"}`);
    if (p.subtasks?.length) bits.push(`子任务 ${p.subtasks.length} 项`);
    if (p.pickFreeSlot) bits.push("找空闲时段");
    if (p.isWorkTask && p.rate) bits.push(`计费 ${p.rate}/${p.paymentType === "day" ? "天" : "小时"}`);
    return bits.join(" · ");
}

function quickReviewHTML(state: QuickReviewState): string {
    const items = state.tasks.map((t, i) => {
        const meta = quickTaskMetaHTML(t);
        return `<label class="syfe-qrev__item">
            <input type="checkbox" class="syfe-qrev-cb" data-idx="${i}"${state.checked.has(i) ? " checked" : ""}>
            <span class="syfe-qrev__title">${escapeHTML(t.title)}</span>
            ${meta ? `<span class="syfe-qrev__meta">${meta}</span>` : ""}
        </label>`;
    }).join("");
    const note = state.note || (state.usedAi ? "由 AI 拆分，勾选确认后逐条添加" : "按本地多任务规则解析，勾选确认后逐条添加");
    return `<div class="syfe-pl__quickreview">
        <div class="syfe-qrev__head">
            <span>🤖 快速添加预览（${state.checked.size}/${state.tasks.length}）· ${state.usedAi ? "AI" : "本地规则"}</span>
            <span class="syfe-pl__small">${escapeHTML(note)}</span>
        </div>
        <div class="syfe-qrev__list">${items}</div>
        <div class="syfe-qrev__acts">
            <button type="button" class="b3-button syfe-pl__minibtn" id="syfe-pl-quick-confirm">添加选中</button>
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-quick-cancel">取消</button>
        </div>
    </div>`;
}

export function renderTasks(ctx: ViewCtx, mode: TasksMode): void {
    const {plugin, container} = ctx;
    const today = todayKey();
    const filters = readFilters(container, mode);
    const allBoards = getKanbanBoards();
    const activeBoard = mode === "tasks" && filters.view === "board"
        ? resolveActiveKanbanBoard(container, allBoards) : null;
    if (activeBoard && container.dataset.kanbanApply === "1") {
        applyBoardFilterSnapshot(filters, activeBoard.record);
        container.dataset.kanbanApply = "0";
    }
    const all = getTasks();

    let rows = all;
    if (filters.listId) rows = rows.filter(t => t.listId === filters.listId);
    if (filters.projectId) rows = filters.projectId === "__none__" ? rows.filter(t => !t.projectId) : rows.filter(t => t.projectId === filters.projectId);
    if (filters.status === "open") rows = rows.filter(t => t.status !== "done");
    if (filters.status === "done") rows = rows.filter(t => t.status === "done");
    if (filters.priority) rows = rows.filter(t => t.priority >= filters.priority);
    if (filters.goalId) rows = rows.filter(t => t.goalId === filters.goalId);

    const openCount = openTasks().length;
    const overdueTodoCount = all.filter(t => t.status === "todo" && !!t.due && t.due < today).length;
    const container2 = container;
    const taskSource = mode === "tasks" ? ((container.dataset.taskSource as "planner" | "md") || "planner") : "planner";
    container2.innerHTML = "";

    // 「任务」视图内切换：计划任务（planner 自有数据）/ Markdown 任务（全库 checkbox + 看板/日历）
    if (mode === "tasks") {
        const sourceBar = document.createElement("div");
        sourceBar.className = "syfe-pl__toolbar syfe-md-sourcebar";
        sourceBar.innerHTML = `<span class="syfe-pl__seg">
            <span class="syfe-pl__segitem${taskSource === "planner" ? " is-active" : ""}" data-task-source="planner">计划任务</span>
            <span class="syfe-pl__segitem${taskSource === "md" ? " is-active" : ""}" data-task-source="md">Markdown 任务</span>
        </span>
        <span class="syfe-md-sourcebar__hint">${taskSource === "md" ? "扫描工作区 Markdown checkbox，支持 Tasks 语法与看板/日历" : "planner 内置任务、清单、子步骤与目标关联"}</span>`;
        container2.appendChild(sourceBar);
        sourceBar.addEventListener("click", (ev) => {
            const t = (ev.target as HTMLElement).closest("[data-task-source]") as HTMLElement | null;
            if (!t) return;
            container2.dataset.taskSource = t.dataset.taskSource || "planner";
            renderTasks(ctx, mode);
        });
        if (taskSource === "md") {
            renderMdTasksView({plugin, container: container2});
            return;
        }
    }

    // —— 筛选栏(只有「任务」模式有) ——
    if (mode === "tasks") {
        const bar = document.createElement("div");
        bar.className = "syfe-pl__toolbar syfe-pl__filterbar";
        bar.innerHTML = `
            <select class="b3-select" id="syfe-pl-filter-list" title="按清单筛选">
                <option value="">全部清单</option>
                ${getLists().map(l => `<option value="${escapeHTML(l.id)}"${l.id === filters.listId ? " selected" : ""}>${escapeHTML(l.name)}</option>`).join("")}
            </select>
            <select class="b3-select" id="syfe-pl-filter-project" title="按项目筛选">
                <option value="">全部项目</option>
                ${getProjects().filter(pr => !pr.archived || pr.id === filters.projectId).map(pr => `<option value="${escapeHTML(pr.id)}"${pr.id === filters.projectId ? " selected" : ""}>${escapeHTML(pr.icon)} ${escapeHTML(pr.name)}</option>`).join("")}
                <option value="__none__"${filters.projectId === "__none__" ? " selected" : ""}>未归属项目</option>
            </select>
            <select class="b3-select" id="syfe-pl-filter-status">
                <option value="open"${filters.status === "open" ? " selected" : ""}>未完成</option>
                <option value="all"${filters.status === "all" ? " selected" : ""}>全部</option>
                <option value="done"${filters.status === "done" ? " selected" : ""}>已完成</option>
            </select>
            <select class="b3-select" id="syfe-pl-filter-priority">
                <option value="0"${filters.priority === 0 ? " selected" : ""}>全部优先级</option>
                <option value="2"${filters.priority === 2 ? " selected" : ""}>≥ 中</option>
                <option value="3"${filters.priority === 3 ? " selected" : ""}>高</option>
            </select>
            <select class="b3-select" id="syfe-pl-filter-goal">
                <option value="">全部目标</option>
                ${getGoals("active").map(g => `<option value="${escapeHTML(g.id)}"${g.id === filters.goalId ? " selected" : ""}>${escapeHTML(g.title)}</option>`).join("")}
            </select>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__seg">
                <span class="syfe-pl__segitem${filters.view === "list" ? " is-active" : ""}" data-view="list">列表</span>
                <span class="syfe-pl__segitem${filters.view === "board" ? " is-active" : ""}" data-view="board">看板</span>
                <span class="syfe-pl__segitem${filters.view === "matrix" ? " is-active" : ""}" data-view="matrix" title="艾森豪威尔四象限">四象限</span>
                <span class="syfe-pl__segitem${filters.view === "analytics" ? " is-active" : ""}" data-view="analytics" title="项目统计与时间日志">分析</span>
            </span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-lists">管理清单</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-projects">管理项目</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-carry-over"${overdueTodoCount ? "" : " disabled"} title="把所有未完成且已逾期的待办顺延到今天（保留原截止日；可在设置里开关每日自动顺延）">⏩ 顺延逾期${overdueTodoCount ? ` (${overdueTodoCount})` : ""}</button>
            ${getSettings().googleTasksEnabled ? `<button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-google-sync" title="与 Google Tasks 双向同步（清单按名称配对，内置待办对应默认清单；手动同步允许删除核对与批量写入）">☁ 同步 Google Tasks</button>` : ""}
            <button class="b3-button b3-button--text" id="syfe-pl-newtask">+ 新建任务</button>`;
        container2.appendChild(bar);
        bar.addEventListener("change", () => {
            if (mode === "tasks" && container2.dataset.view === "board") {
                const active = resolveActiveKanbanBoard(container2, getKanbanBoards());
                if (active.record) saveKanbanBoardFilters(plugin, active.record.id, filterSnapshot(readFilters(container2, mode)));
            }
            renderTasks(ctx, mode);
        });
        bar.addEventListener("click", (ev) => {
            const t = ev.target as HTMLElement;
            if (t.dataset.view) {
                container2.dataset.view = t.dataset.view;
                renderTasks(ctx, mode);
            } else if (t.id === "syfe-pl-newtask") {
                openTaskDialog(plugin, undefined, () => renderTasks(ctx, mode));
            } else if (t.id === "syfe-pl-lists") {
                openListDialog(plugin, undefined, () => renderTasks(ctx, mode));
            } else if (t.id === "syfe-pl-projects") {
                openProjectManagerDialog(plugin, () => renderTasks(ctx, mode));
            } else if (t.id === "syfe-pl-carry-over") {
                const moved = carryOverOverdueTasks(plugin, {manual: true});
                showMessage(moved ? `已将 ${moved} 条逾期任务顺延到今天` : "没有需要顺延的逾期任务", 1800, "info");
                renderTasks(ctx, mode);
            } else if (t.id === "syfe-pl-google-sync") {
                const btn = t as HTMLButtonElement;
                btn.disabled = true;
                btn.textContent = "☁ 同步中…";
                void (async () => {
                    try {
                        const res = await syncGoogleTasks(plugin, {confirmed: true});
                        const summary = formatGoogleTasksSyncResult(res);
                        showMessage(`Google Tasks 同步完成：${summary}${res.errors.length ? `（${res.errors[0]}）` : ""}`, 3200, res.errors.length ? "error" : "info");
                    } catch (e) {
                        showMessage(`Google Tasks 同步失败：${String((e as Error)?.message || e)}`, 3200, "error");
                    } finally {
                        if (ctx && container2.isConnected) renderTasks(ctx, mode);
                    }
                })();
            }
        });
    }

    // —— 快速录入栏（本地多任务 + AI 快速添加预览，参考 Momentum QuickAdd / aiQuickAdd） ——
    const quickWrap = document.createElement("div");
    quickWrap.className = "syfe-pl__quickwrap";
    const quick = document.createElement("div");
    quick.className = "syfe-pl__quickadd";
    const input = document.createElement("input");
    input.className = "b3-text-field fn__block";
    input.placeholder = mode === "todo"
        ? "想做点什么?回车加到「待办」；; 分隔多条，支持 @项目 #标签"
        : "快速新建任务,回车加入今天；; 分隔多条，支持 @项目 #标签 子任务:… ddl:…";
    input.addEventListener("keydown", (ev) => {
        if ((ev as KeyboardEvent).key !== "Enter") return;
        const title = input.value.trim();
        if (!title) return;
        // 待办模式不加默认日期 —— 待办本来就是"还没安排时间"的事
        addTask(plugin, {
            title,
            listId: filters.listId || INBOX_LIST_ID,
            due: mode === "todo" ? undefined : today,
        });
        input.value = "";
        renderTasks(ctx, mode);
    });
    quick.appendChild(input);
    const aiQuick = document.createElement("button");
    aiQuick.type = "button";
    aiQuick.id = "syfe-pl-quick-parse";
    aiQuick.className = "b3-button b3-button--outline syfe-pl__minibtn";
    aiQuick.title = "本地自然语言解析（支持分号分隔多条）：日期、时间、时长、优先级、@项目、#标签、空闲时段、子任务:…、ddl:…、循环";
    aiQuick.textContent = "✨ 智能解析";
    aiQuick.addEventListener("click", () => {
        const raw = input.value.trim();
        if (!raw) return;
        const parsedList = parseQuickTasksLocal(raw, today);
        if (!parsedList.length) {
            showMessage("没有识别到任务内容", 1800, "error");
            return;
        }
        const busyNow = getTasks().slice();
        let added = 0;
        for (const parsed of parsedList) {
            const payload = buildQuickTaskInput(parsed, {filters, today, mode, busy: busyNow});
            if (!payload) continue;
            const created = addTask(plugin, payload);
            busyNow.push(created);
            added++;
        }
        if (!added) {
            showMessage("没有可添加的任务", 1800, "error");
            return;
        }
        input.value = "";
        quickReview = null;
        renderTasks(ctx, mode);
        if (added > 1) showMessage(`已按本地规则添加 ${added} 条任务`, 2000, "info");
    });
    quick.appendChild(aiQuick);
    const aiAssist = document.createElement("button");
    aiAssist.type = "button";
    aiAssist.id = "syfe-pl-quick-ai";
    aiAssist.className = "b3-button b3-button--outline syfe-pl__minibtn";
    aiAssist.title = "AI 快速添加（未配置模型时用本地规则）：拆成多条并生成预览，可勾选确认；支持 @项目/#标签/子任务/DDL/循环/空闲时段";
    aiAssist.textContent = "🤖 AI 快速添加";
    aiAssist.addEventListener("click", async () => {
        const raw = input.value.trim();
        if (!raw) return;
        aiAssist.disabled = true;
        aiAssist.textContent = "解析中…";
        try {
            const projects = getProjects(true).filter(p => !p.archived).map(p => p.name);
            const res = await extractTasksFromText(plugin, raw, today, {projects});
            if (!res.tasks.length) {
                showMessage("没有识别到可添加的任务", 2000, "error");
                return;
            }
            quickReview = {
                mode,
                tasks: res.tasks,
                checked: new Set(res.tasks.map((_, i) => i)),
                usedAi: res.usedAi,
                note: res.note,
            };
            renderTasks(ctx, mode);
            showMessage(res.usedAi
                ? `AI 已拆分为 ${res.tasks.length} 条任务，请勾选确认`
                : `已按本地规则拆分 ${res.tasks.length} 条任务，请勾选确认`, 2400, "info");
        } catch (e) {
            showMessage(`快速解析失败：${(e as Error)?.message || e}`, 2800, "error");
        } finally {
            if (aiAssist.isConnected) {
                aiAssist.disabled = false;
                aiAssist.textContent = "🤖 AI 快速添加";
            }
        }
    });
    quick.appendChild(aiAssist);
    quickWrap.appendChild(quick);
    if (quickReview && quickReview.mode === mode) {
        const reviewHost = document.createElement("div");
        reviewHost.innerHTML = quickReviewHTML(quickReview);
        const reviewEl = reviewHost.firstElementChild as HTMLElement | null;
        if (reviewEl) quickWrap.appendChild(reviewEl);
    }
    quickWrap.addEventListener("change", (ev) => {
        const cb = (ev.target as HTMLElement).closest(".syfe-qrev-cb") as HTMLInputElement | null;
        if (!cb || !quickReview) return;
        const idx = Number(cb.dataset.idx);
        if (!Number.isInteger(idx)) return;
        if (cb.checked) quickReview.checked.add(idx);
        else quickReview.checked.delete(idx);
        const head = quickWrap.querySelector(".syfe-qrev__head > span");
        if (head) head.textContent = `🤖 快速添加预览（${quickReview.checked.size}/${quickReview.tasks.length}）· ${quickReview.usedAi ? "AI" : "本地规则"}`;
    });
    quickWrap.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        if (target.closest("#syfe-pl-quick-cancel")) {
            quickReview = null;
            renderTasks(ctx, mode);
            return;
        }
        if (target.closest("#syfe-pl-quick-confirm")) {
            const state = quickReview;
            if (!state || state.mode !== mode) return;
            const busyNow = getTasks().slice();
            let added = 0;
            for (let i = 0; i < state.tasks.length; i++) {
                if (!state.checked.has(i)) continue;
                const payload = buildQuickTaskInput(state.tasks[i], {filters, today, mode, busy: busyNow});
                if (!payload) continue;
                const created = addTask(plugin, payload);
                busyNow.push(created);
                added++;
            }
            if (!added) {
                showMessage("请至少勾选一条任务", 1800, "error");
                return;
            }
            quickReview = null;
            input.value = "";
            renderTasks(ctx, mode);
            showMessage(`已添加 ${added} 条任务`, 2000, "info");
        }
    });
    container2.appendChild(quickWrap);

    if (rows.length === 0 && !(mode === "tasks" && (filters.view === "matrix" || filters.view === "analytics" || filters.view === "board"))) {
        // 同 habits:innerHTML += 会洗掉快速录入框/工具栏的监听
        container2.insertAdjacentHTML("beforeend", emptyState(
            openCount === 0 ? "清单是空的" : "当前筛选下没有任务",
            openCount === 0 ? "" : "试试放宽筛选条件",
        ));
        return;
    }

    const body = document.createElement("div");
    body.className = "syfe-pl__taskarea";
    if (mode === "tasks" && filters.view === "board" && activeBoard) {
        body.innerHTML = renderBoard(rows, activeBoard, allBoards, today);
    } else if (mode === "tasks" && filters.view === "matrix") {
        body.innerHTML = renderMatrix(rows, today);
    } else if (mode === "tasks" && filters.view === "analytics") {
        body.innerHTML = renderTaskAnalytics(rows);
    } else {
        body.innerHTML = renderBuckets(rows, mode);
    }
    container2.appendChild(body);

    body.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        if (target.closest("[data-log-clear]")) {
            confirm("清空时间日志", "确定清空全部时间日志？任务已累计的投入时长（spentSec）不受影响。", () => {
                clearTimeLogs(plugin);
                renderTasks(ctx, mode);
            });
            return;
        }
        const logDel = target.closest("[data-log-del]") as HTMLElement | null;
        if (logDel) {
            const lid = logDel.dataset.logDel || "";
            if (lid) {
                deleteTimeLog(plugin, lid);
                renderTasks(ctx, mode);
            }
            return;
        }
        if (target.closest("#syfe-pl-board-new")) {
            openKanbanBoardDialog(plugin, null, (newId) => {
                if (newId) {
                    container2.dataset.kanbanBoard = newId;
                    container2.dataset.kanbanApply = "1";
                }
                renderTasks(ctx, mode);
            });
            return;
        }
        if (target.closest("#syfe-pl-board-manage")) {
            openKanbanBoardManagerDialog(plugin, () => renderTasks(ctx, mode));
            return;
        }
        const row = target.closest("[data-id]") as HTMLElement | null;
        const id = row?.dataset.id;
        if (!id) return;
        const act = target.dataset.act;
        if (act === "open-mail" || act === "open-web") {
            const t = getTaskSafe(id);
            const linkId = target.dataset.linkId || (target.closest("[data-link-id]") as HTMLElement | null)?.dataset.linkId || "";
            if (t && linkId) {
                if (act === "open-mail") {
                    const link = (t.mailLinks || []).find(x => x.id === linkId);
                    if (link) openTaskMailLink(plugin, link);
                } else {
                    const link = (t.webLinks || []).find(x => x.id === linkId);
                    if (link) openTaskWebLink(plugin, link);
                }
            }
            return;
        }
        if (act === "movecol") {
            const colId = target.dataset.colId || (target.closest("[data-col-id]") as HTMLElement | null)?.dataset.colId || "";
            if (colId) {
                const activeNow = resolveActiveKanbanBoard(container2, getKanbanBoards());
                const col = activeNow.view.columns.find(c => c.id === colId);
                if (col) applyKanbanDrop(plugin, id, col);
            }
            renderTasks(ctx, mode);
        } else if (act === "timer") {
            const active = getActiveTaskTimer();
            if (active?.taskId === id) {
                const log = stopTaskTimer(plugin);
                if (log) showMessage(`已结束计时：${fmtDuration(log.duration)}`, 1800, "info");
            } else {
                if (startTaskTimer(plugin, id)) showMessage("开始计时，再次点击停止并写入时间日志", 1800, "info");
            }
            renderTasks(ctx, mode);
        } else if (act === "check") {
            completeTask(plugin, id, getTaskSafe(id)?.status !== "done");
            renderTasks(ctx, mode);
        } else if (act === "status") {
            setTaskStatus(plugin, id, target.dataset.status as TaskStatus);
            renderTasks(ctx, mode);
        } else if (act === "delete") {
            deleteTask(plugin, id);
            renderTasks(ctx, mode);
        } else if (act === "tomorrow") {
            const t = getTaskSafe(id);
            if (t) updateTask(plugin, id, {due: addDays(today, 1)});
            renderTasks(ctx, mode);
        } else if (act === "today") {
            updateTask(plugin, id, {due: today});
            renderTasks(ctx, mode);
        } else if (act === "up" || act === "down") {
            const list = rows.filter(t => (filters.listId ? t.listId === filters.listId : true));
            const idx = list.findIndex(t => t.id === id);
            reorderTask(plugin, id, act === "up" ? idx - 1 : idx + 1, filters.listId);
            renderTasks(ctx, mode);
        } else {
            openTaskDialog(plugin, getTaskSafe(id), () => renderTasks(ctx, mode));
        }
    });

    if (mode === "tasks" && filters.view === "board") {
        body.addEventListener("change", (ev) => {
            const sel = (ev.target as HTMLElement).closest("#syfe-pl-board-select") as HTMLSelectElement | null;
            if (!sel) return;
            container2.dataset.kanbanBoard = sel.value;
            container2.dataset.kanbanApply = "1";
            renderTasks(ctx, mode);
        });
        let dragTaskId: string | null = null;
        const clearDragOver = () => {
            body.querySelectorAll(".syfe-pl__boardcol.is-dragover").forEach(x => x.classList.remove("is-dragover"));
        };
        body.addEventListener("dragstart", (ev) => {
            if ((ev.target as HTMLElement).closest("[data-act]")) {
                ev.preventDefault();
                return;
            }
            const card = (ev.target as HTMLElement).closest(".syfe-pl__boardcard[data-id]") as HTMLElement | null;
            if (!card) return;
            dragTaskId = card.dataset.id || null;
            card.classList.add("is-dragging");
            if ((ev as DragEvent).dataTransfer) {
                (ev as DragEvent).dataTransfer!.effectAllowed = "move";
                (ev as DragEvent).dataTransfer!.setData("text/plain", dragTaskId || "");
            }
        });
        body.addEventListener("dragend", (ev) => {
            const card = (ev.target as HTMLElement).closest(".syfe-pl__boardcard") as HTMLElement | null;
            card?.classList.remove("is-dragging");
            clearDragOver();
            dragTaskId = null;
        });
        body.addEventListener("dragover", (ev) => {
            const col = (ev.target as HTMLElement).closest("[data-board-col]") as HTMLElement | null;
            if (!col) return;
            ev.preventDefault();
            if ((ev as DragEvent).dataTransfer) (ev as DragEvent).dataTransfer!.dropEffect = "move";
            body.querySelectorAll(".syfe-pl__boardcol.is-dragover").forEach(x => {
                if (x !== col) x.classList.remove("is-dragover");
            });
            col.classList.add("is-dragover");
        });
        body.addEventListener("dragleave", (ev) => {
            const col = (ev.target as HTMLElement).closest("[data-board-col]") as HTMLElement | null;
            if (!col) return;
            const related = (ev as DragEvent).relatedTarget as Node | null;
            if (!related || !col.contains(related)) col.classList.remove("is-dragover");
        });
        body.addEventListener("drop", (ev) => {
            const colEl = (ev.target as HTMLElement).closest("[data-board-col]") as HTMLElement | null;
            if (!colEl) return;
            ev.preventDefault();
            const taskId = (ev as DragEvent).dataTransfer?.getData("text/plain") || dragTaskId || "";
            const colId = colEl.dataset.boardCol || "";
            if (taskId && colId) {
                const activeNow = resolveActiveKanbanBoard(container2, getKanbanBoards());
                const col = activeNow.view.columns.find(c => c.id === colId);
                if (col) applyKanbanDrop(plugin, taskId, col);
            }
            dragTaskId = null;
            renderTasks(ctx, mode);
        });
    }
}

function getTaskSafe(id: string): Task | undefined {
    return getTasks().find(t => t.id === id);
}

// ==== 列表视图 ====

function renderBuckets(rows: Task[], mode: TasksMode): string {
    const dones = rows.filter(t => t.status === "done");
    const opens = rows.filter(t => t.status !== "done");
    const buckets = bucketTasksByDue(opens);
    const html = buckets.map(b => `
        <div class="syfe-pl__bucket${b.tone === "overdue" ? " is-overdue" : ""}">
            <div class="syfe-pl__buckethead">
                <span class="syfe-pl__bucketname">${escapeHTML(b.label)}</span>
                <span class="syfe-pl__bucketcount">${b.tasks.length}</span>
            </div>
            <div class="syfe-pl__tasklist">${b.tasks.map(t => taskCardHTML(t, mode)).join("")}</div>
        </div>`).join("");
    const doneHtml = dones.length && mode === "todo"
        ? `<div class="syfe-pl__bucket">
            <div class="syfe-pl__buckethead">
                <span class="syfe-pl__bucketname">已完成</span>
                <span class="syfe-pl__bucketcount">${dones.length}</span>
            </div>
            <div class="syfe-pl__tasklist">${dones.map(t => taskCardHTML(t, mode)).join("")}</div>
        </div>`
        : "";
    return `<div class="syfe-pl__buckets">${html}${doneHtml}</div>`;
}

function fmtPay(amount: number): string {
    return `${financeCurrencySymbol()}${Math.round(amount).toLocaleString("zh-CN")}`;
}

function taskPayBadge(t: Task): string {
    if (!taskHasBilling(t)) return "";
    const logs = getTimeLogs();
    const logSeconds = logs.filter(l => l.taskId === t.id).reduce((s, l) => s + (l.duration || 0), 0);
    const typeLabel = t.paymentType === "day" ? "日薪" : "时薪";
    const rateLabel = `${typeLabel} ${fmtPay(t.rate || 0)}${t.paymentType === "day" ? "/天" : "/小时"}`;
    if (t.status === "done") {
        const amount = calculateTaskEarnings(t, logSeconds);
        if (amount <= 0) return "";
        return `<span class="syfe-pl__metaitem syfe-pl__pay" title="工作计费收入（${escapeHTML(rateLabel)}）">💰 ${escapeHTML(fmtPay(amount))}</span>`;
    }
    const expected = expectedTaskEarnings(t, logSeconds);
    if (expected <= 0) return "";
    return `<span class="syfe-pl__metaitem syfe-pl__pay" title="预计工作收入（${escapeHTML(rateLabel)}）">💰 预计 ${escapeHTML(fmtPay(expected))}</span>`;
}

function taskCardHTML(t: Task, mode: TasksMode): string {
    const today = todayKey();
    const sub = taskSubtaskProgress(t);
    const overdue = t.status !== "done" && ((!!t.due && t.due < today) || isTaskSlotOverdue(t));
    const dueText = t.due ? (t.due === today ? "今天" : daysLabel(t.due)) : "";
    const listLabel = t.listId && t.listId !== INBOX_LIST_ID ? listName(t.listId) : "";
    const spent = t.spentSec > 0 ? fmtDuration(t.spentSec) : "";
    const proj = getProject(t.projectId);
    const active = getActiveTaskTimer();
    const timing = active?.taskId === t.id;
    const slotText = t.scheduledTime ? `${t.scheduledTime}${t.endTime ? `–${t.endTime}` : ""}` : "";
    return `<div class="syfe-pl__taskcard${t.status === "done" ? " is-done" : ""}${overdue ? " is-overdue" : ""}" data-id="${escapeHTML(t.id)}">
        <span class="syfe-pl__bigcheck" data-act="check" title="完成/取消">${t.status === "done" ? "✓" : ""}</span>
        <div class="syfe-pl__cardmain">
            <div class="syfe-pl__cardtitle${t.status === "done" ? " is-strike" : ""}">${escapeHTML(t.title)}</div>
            <div class="syfe-pl__taskmeta">
                ${dueText ? `<span class="syfe-pl__tone syfe-pl__tone--${overdue ? "overdue" : "normal"}">${escapeHTML(dueText)}${t.dueTime ? " " + escapeHTML(t.dueTime) : ""}</span>` : ""}
                ${t.deadline ? `<span class="syfe-pl__tone syfe-pl__tone--ddl${t.status !== "done" && t.deadline < today ? " is-overdue" : ""}" title="最晚截止 DDL ${escapeHTML(t.deadline)}${t.deadlineTime ? " " + escapeHTML(t.deadlineTime) : ""}">⏰ DDL ${escapeHTML(t.deadline.slice(5))}${t.deadlineTime ? " " + escapeHTML(t.deadlineTime) : ""}</span>` : ""}
                ${t.carriedOverFrom ? `<span class="syfe-pl__tone syfe-pl__tone--carry" title="原截止 ${escapeHTML(t.carriedOverFrom)}，已顺延到今天">⏩ 顺延自 ${escapeHTML(t.carriedOverFrom.slice(5))}${t.due ? `（原 ${escapeHTML(t.carriedOverFrom)}）` : ""}</span>` : ""}
                ${slotText ? `<span class="syfe-pl__tone syfe-pl__tone--slot">🕒 ${escapeHTML(slotText)}</span>` : ""}
                ${proj ? `<span class="syfe-pl__projbadge" style="--proj:${escapeHTML(proj.color)}" title="所属项目">${escapeHTML(proj.icon)} ${escapeHTML(proj.name)}</span>` : ""}
                ${listLabel ? `<span class="syfe-pl__metaitem">${escapeHTML(listLabel)}</span>` : ""}
                ${t.priority >= 2 ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority}">${t.priority === 3 ? "高" : "中"}</span>` : ""}
                ${sub.total ? `<span class="syfe-pl__metaitem">${barHTML(sub.done / sub.total, "var(--b3-theme-primary)", 4)} ${sub.done}/${sub.total}</span>` : ""}
                ${t.recur ? `<span class="syfe-pl__metaitem" title="重复任务${t.recur.until ? `（至 ${escapeHTML(t.recur.until)}）` : ""}">↻</span>` : ""}
                ${timing ? `<span class="syfe-pl__timing">⏱ 计时中 ${escapeHTML(fmtDuration((Date.now() - (active?.startedAt || Date.now())) / 1000))}</span>` : spent ? `<span class="syfe-pl__metaitem" title="已投入时长">⏱ ${escapeHTML(spent)}</span>` : ""}
                ${t.goalId ? `<span class="syfe-pl__metaitem" title="已关联目标">🎯</span>` : ""}
                ${t.googleId ? `<span class="syfe-pl__metaitem" title="已关联 Google Tasks（${escapeHTML(t.googleList || "")}）">☁</span>` : ""}
                ${t.googleOrphaned ? `<span class="syfe-pl__metaitem" title="原 Google 任务已在远端删除，已归档并停止同步">☁✕</span>` : ""}
                ${taskPayBadge(t)}
            </div>
            ${t.note ? `<div class="syfe-pl__cardnote">${escapeHTML(t.note)}</div>` : ""}
            ${taskLinkChipsHTML(t)}
            ${sub.total && mode === "tasks" ? `<div class="syfe-pl__sublist">${(t.subtasks || []).map(s =>
        `<span class="syfe-pl__subpill${s.done ? " is-done" : ""}">${escapeHTML(s.title)}</span>`).join("")}</div>` : ""}
        </div>
        <div class="syfe-pl__rowacts">
            <span class="syfe-pl__cardact${timing ? " is-active" : " syfe-pl__timerbtn"}" data-act="timer" title="${timing ? "停止计时并记录时间日志" : "开始任务计时"}">${timing ? "⏹" : "▶"}</span>
            <span class="syfe-pl__cardact" data-act="today" title="设为今天">今</span>
            <span class="syfe-pl__cardact" data-act="tomorrow" title="推到明天">→</span>
            <span class="syfe-pl__cardact" data-act="up" title="上移">↑</span>
            <span class="syfe-pl__cardact" data-act="down" title="下移">↓</span>
            <span class="syfe-pl__cardact syfe-pl__danger" data-act="delete" title="删除">🗑</span>
        </div>
    </div>`;
}

// ==== 看板视图 ====

function renderBoard(rows: Task[], active: ActiveKanbanBoard, boards: KanbanBoard[], _today: string): string {
    const view = active.view;
    const columns = view.columns;
    const defaultId = getSettings().defaultKanbanBoardId || DEFAULT_KANBAN_BOARD_ID;
    const selectOptions = [
        `<option value="${DEFAULT_KANBAN_BOARD_ID}"${view.id === DEFAULT_KANBAN_BOARD_ID ? " selected" : ""}>🗂 默认看板${defaultId === DEFAULT_KANBAN_BOARD_ID ? " ★" : ""}</option>`,
        ...boards.map(b => `<option value="${escapeHTML(b.id)}"${view.id === b.id ? " selected" : ""}>${escapeHTML(b.icon || "🗂")} ${escapeHTML(b.name)}${defaultId === b.id ? " ★" : ""}</option>`),
    ].join("");
    const columnsHtml = columns.map(col => {
        const list = rows.filter(t => taskMatchesKanbanColumn(t, col));
        return `<div class="syfe-pl__boardcol${kanbanColumnIsFree(col) ? " is-free" : ""}" data-board-col="${escapeHTML(col.id)}" style="--colcolor:${escapeHTML(col.color || "#4c8bff")}">
            <div class="syfe-pl__boardhead">
                <span class="syfe-pl__boardcolicon">${escapeHTML(col.icon || "📋")}</span>
                <span class="syfe-pl__boardcolname">${escapeHTML(kanbanColumnLabel(col))}</span>
                ${kanbanColumnIsFree(col) ? `<span class="syfe-pl__boardfree">自由列</span>` : ""}
                <span class="fn__flex-1"></span>
                <span class="syfe-pl__bucketcount">${list.length}</span>
            </div>
            <div class="syfe-pl__boardbody">
                ${list.map(t => boardCardHTML(t, columns, col.id)).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">空</div>`}
            </div>
        </div>`;
    }).join("");
    const unassigned = unassignedKanbanTasks(rows, columns);
    const unassignedHtml = unassigned.length ? `<div class="syfe-pl__boardunassigned">
        <div class="syfe-pl__boardhead">
            <span>📦 未归入当前看板</span>
            <span class="syfe-pl__bucketcount">${unassigned.length}</span>
            <span class="syfe-pl__small">拖到上方任意列，或点卡片底部箭头移动</span>
        </div>
        <div class="syfe-pl__boardbody syfe-pl__boardbody--inline">
            ${unassigned.map(t => boardCardHTML(t, columns, null)).join("")}
        </div>
    </div>` : "";
    return `<div class="syfe-pl__kanbanbar">
        <span class="syfe-pl__kanbanlabel">看板</span>
        <select class="b3-select" id="syfe-pl-board-select" title="切换看板">${selectOptions}</select>
        ${view.custom ? `<span class="syfe-kb__badge">自定义</span>` : ""}
        <span class="syfe-pl__small">${view.custom ? "拖拽卡片到其他列，或点卡片底部箭头移动 · 每个自定义看板独立记住筛选" : "拖拽卡片到其他列，或点卡片底部箭头移动"}</span>
        <span class="fn__flex-1"></span>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-board-new" type="button">+ 新建看板</button>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-pl-board-manage" type="button">管理看板</button>
    </div>
    <div class="syfe-pl__boardwrap">
        <div class="syfe-pl__board" style="grid-template-columns:repeat(${Math.max(columns.length, 1)},minmax(210px,1fr))">${columnsHtml}</div>
    </div>
    ${unassignedHtml}`;
}

// ==== 四象限（艾森豪威尔矩阵）视图 ====

function renderMatrix(rows: Task[], today: string): string {
    const open = rows.filter(t => t.status !== "done");
    const done = rows.filter(t => t.status === "done");
    const tomorrow = addDays(today, 1);
    const isUrgent = (t: Task) => (!!t.due && t.due <= tomorrow) || t.priority >= 3;
    const isImportant = (t: Task) => t.priority >= 2 || !!t.goalId;
    const quads: Array<{id: string; label: string; hint: string; match: (t: Task) => boolean}> = [
        {id: "q1", label: "重要且紧急", hint: "马上做", match: t => isImportant(t) && isUrgent(t)},
        {id: "q2", label: "重要不紧急", hint: "安排时间", match: t => isImportant(t) && !isUrgent(t)},
        {id: "q3", label: "紧急不重要", hint: "尽快处理 / 委托", match: t => !isImportant(t) && isUrgent(t)},
        {id: "q4", label: "不重要不紧急", hint: "有空再做", match: t => !isImportant(t) && !isUrgent(t)},
    ];
    return `<div class="syfe-pl__matrix">${quads.map(q => {
        const list = open.filter(q.match);
        return `<div class="syfe-pl__quadrant syfe-pl__quadrant--${q.id}">
            <div class="syfe-pl__quadranthead">
                <div><b>${escapeHTML(q.label)}</b><span class="syfe-pl__small"> ${escapeHTML(q.hint)}</span></div>
                <span class="syfe-pl__bucketcount">${list.length}</span>
            </div>
            <div class="syfe-pl__quadrantbody">
                ${list.map(t => taskCardHTML(t, "tasks")).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">这里为空</div>`}
            </div>
        </div>`;
    }).join("")}</div>
    ${done.length ? `<div class="syfe-pl__small syfe-pl__matrixdone">已完成 ${done.length} 项未显示在象限中，可切回「列表」或「看板」查看。</div>` : ""}`;
}

function boardCardHTML(t: Task, cols: KanbanColumnDef[], currentColId: string | null): string {
    const today = todayKey();
    const overdue = t.status !== "done" && ((!!t.due && t.due < today) || isTaskSlotOverdue(t));
    const dueText = t.due ? (t.due === today ? "今天" : daysLabel(t.due)) : "";
    const proj = getProject(t.projectId);
    const active = getActiveTaskTimer();
    const timing = active?.taskId === t.id;
    const slotText = t.scheduledTime ? `${t.scheduledTime}${t.endTime ? `–${t.endTime}` : ""}` : "";
    const others = cols.filter(c => c.id !== currentColId)
        .map(c => `<span class="syfe-pl__move" data-act="movecol" data-col-id="${escapeHTML(c.id)}" data-status="${escapeHTML(c.statuses[0] || "")}" title="移到 ${escapeHTML(kanbanColumnLabel(c))}">→ ${escapeHTML(c.icon || "📋")} ${escapeHTML(kanbanColumnLabel(c))}</span>`).join("");
    return `<div class="syfe-pl__boardcard${overdue ? " is-overdue" : ""}" data-id="${escapeHTML(t.id)}"${currentColId ? ` data-col="${escapeHTML(currentColId)}"` : ""} draggable="true">
        <div class="syfe-pl__cardtitle">${escapeHTML(t.title)}</div>
        <div class="syfe-pl__taskmeta">
            ${dueText ? `<span class="syfe-pl__tone syfe-pl__tone--${overdue ? "overdue" : "normal"}">${escapeHTML(dueText)}</span>` : ""}
            ${t.deadline ? `<span class="syfe-pl__tone syfe-pl__tone--ddl${t.status !== "done" && t.deadline < today ? " is-overdue" : ""}" title="最晚截止 DDL ${escapeHTML(t.deadline)}${t.deadlineTime ? " " + escapeHTML(t.deadlineTime) : ""}">⏰ DDL ${escapeHTML(t.deadline.slice(5))}${t.deadlineTime ? " " + escapeHTML(t.deadlineTime) : ""}</span>` : ""}
            ${t.carriedOverFrom ? `<span class="syfe-pl__tone syfe-pl__tone--carry" title="原截止 ${escapeHTML(t.carriedOverFrom)}">⏩ 顺延自 ${escapeHTML(t.carriedOverFrom.slice(5))}</span>` : ""}
            ${slotText ? `<span class="syfe-pl__tone syfe-pl__tone--slot">🕒 ${escapeHTML(slotText)}</span>` : ""}
            ${proj ? `<span class="syfe-pl__projbadge" style="--proj:${escapeHTML(proj.color)}">${escapeHTML(proj.icon)} ${escapeHTML(proj.name)}</span>` : ""}
            ${t.priority >= 2 ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority}">${t.priority === 3 ? "高" : "中"}</span>` : ""}
            ${taskPayBadge(t)}
        </div>
        ${taskLinkChipsHTML(t)}
        <div class="syfe-pl__boardacts">${others}
            <span class="syfe-pl__cardact${timing ? " is-active" : " syfe-pl__timerbtn"}" data-act="timer" title="${timing ? "停止计时" : "开始计时"}">${timing ? "⏹" : "▶"}</span>
            <span class="syfe-pl__cardact syfe-pl__danger" data-act="delete" title="删除">🗑</span>
        </div>
    </div>`;
}

// ==== 任务分析（项目统计 + 时间日志） ====

function renderTaskAnalytics(rows: Task[]): string {
    const projects = getProjects();
    const groups: Array<{id: string; name: string; icon: string; color: string; tasks: Task[]}> = [];
    for (const pr of projects) {
        const list = rows.filter(t => t.projectId === pr.id);
        if (list.length || !pr.archived) groups.push({id: pr.id, name: pr.name, icon: pr.icon, color: pr.color, tasks: list});
    }
    const unassigned = rows.filter(t => !t.projectId || !projects.some(pr => pr.id === t.projectId));
    if (unassigned.length) groups.push({id: "", name: "未归属项目", icon: "📥", color: "#8a7c6b", tasks: unassigned});
    if (!rows.length) {
        return emptyState("还没有可分析的任务", "先新建任务并设置项目、截止日与时间");
    }
    const cards = groups.map(g => {
        const done = g.tasks.filter(t => t.status === "done").length;
        const open = g.tasks.length - done;
        const overdue = g.tasks.filter(t => t.status !== "done" && ((!!t.due && t.due < todayKey()) || isTaskSlotOverdue(t))).length;
        const spent = g.tasks.reduce((s, t) => s + (t.spentSec || 0), 0);
        const ratio = g.tasks.length ? done / g.tasks.length : 0;
        return `<div class="syfe-pl__anacard">
            <div class="syfe-pl__anahead">
                <span class="syfe-pl__projbadge" style="--proj:${escapeHTML(g.color)}">${escapeHTML(g.icon)} ${escapeHTML(g.name)}</span>
                <span class="fn__flex-1"></span>
                <b>${Math.round(ratio * 100)}%</b>
            </div>
            <div class="syfe-pl__anabar">${barHTML(ratio, g.color, 6)}</div>
            <div class="syfe-pl__anameta">
                <span>共 ${g.tasks.length}</span>
                <span>完成 ${done}</span>
                <span>未完成 ${open}</span>
                ${overdue ? `<span class="syfe-pl__danger">逾期 ${overdue}</span>` : ""}
                <span>投入 ${escapeHTML(spent ? fmtDuration(spent) : "0")}</span>
            </div>
        </div>`;
    }).join("");
    const ids = new Set(rows.map(t => t.id));
    const allLogs = getTimeLogs().filter(l => ids.has(l.taskId));
    const projectStatsHTML = projectAnalyticsTableHTML(
        buildProjectAnalytics(getTasks(), projects, getTimeLogs()),
        {showEmpty: true},
    );
    const logs = allLogs.slice().sort((a, b) => b.endTime - a.endTime).slice(0, 40);
    const logTotal = allLogs.reduce((s, l) => s + l.duration, 0);
    const dayTotals = new Map<string, number>();
    for (const l of allLogs) dayTotals.set(l.date, (dayTotals.get(l.date) || 0) + l.duration);
    const daySeries = Array.from(dayTotals.entries()).sort((a, b) => a[0].localeCompare(b[0])).slice(-14);
    const maxDayDur = Math.max(1, ...daySeries.map(([, dur]) => dur));
    const logChartHTML = daySeries.length ? `<div class="syfe-pl__logchart">
        <div class="syfe-pl__logchart-head"><span>每日投入</span><span class="syfe-pl__small">近 ${daySeries.length} 天 · 单日最高 ${escapeHTML(fmtDuration(maxDayDur))}</span></div>
        <div class="syfe-pl__logchart-bars">${daySeries.map(([date, dur]) => `<div class="syfe-pl__logbar" title="${escapeHTML(date)} · ${escapeHTML(fmtDuration(dur))}">
            <div class="syfe-pl__logbar-fill" style="height:${Math.max(3, Math.round((dur / maxDayDur) * 100))}%"></div>
        </div>`).join("")}</div>
        <div class="syfe-pl__logchart-axis">${daySeries.map(([date]) => `<span>${escapeHTML(date.slice(5))}</span>`).join("")}</div>
    </div>` : "";
    const logGroups = new Map<string, typeof logs>();
    for (const l of logs) {
        const list = logGroups.get(l.date);
        if (list) list.push(l);
        else logGroups.set(l.date, [l]);
    }
    const todayKeyStr = todayKey();
    const yesterdayKeyStr = addDays(todayKeyStr, -1);
    const logDateLabel = (date: string) => date === todayKeyStr ? "今天" : date === yesterdayKeyStr ? "昨天" : date;
    const logRows = Array.from(logGroups.entries()).map(([date, list]) => `<div class="syfe-pl__logday" data-log-day="${escapeHTML(date)}">
        <div class="syfe-pl__logday-head"><b>${escapeHTML(logDateLabel(date))}</b><span class="syfe-pl__small">${date === todayKeyStr || date === yesterdayKeyStr ? escapeHTML(date) + " · " : ""}${list.length} 条 · ${escapeHTML(fmtDuration(dayTotals.get(date) || 0))}</span></div>
        ${list.map(l => {
            const pr = getProject(l.projectId);
            return `<div class="syfe-pl__logrow">
                <span class="syfe-pl__small">${new Date(l.startTime).toTimeString().slice(0, 5)}–${new Date(l.endTime).toTimeString().slice(0, 5)}</span>
                <b class="fn__flex-1">${escapeHTML(l.taskTitle)}</b>
                ${pr ? `<span class="syfe-pl__projbadge" style="--proj:${escapeHTML(pr.color)}">${escapeHTML(pr.icon)} ${escapeHTML(pr.name)}</span>` : ""}
                <span>${escapeHTML(fmtDuration(l.duration))}</span>
                <button class="syfe-pl__cardact syfe-pl__danger" data-log-del="${escapeHTML(l.id)}" title="删除时间日志">🗑</button>
            </div>`;
        }).join("")}
    </div>`).join("");
    const monthWork = collectMonthWorkEarnings(getTasks(), getTimeLogs(), yearMonthOf(todayKey()));
    const hasBilling = getTasks().some(taskHasBilling);
    const workRows = monthWork.rows.slice(0, 8).map(r => `<div class="syfe-pl__logrow">
        <span class="syfe-pl__small">${escapeHTML(r.date)}</span>
        <b class="fn__flex-1">${escapeHTML(r.title)}</b>
        <span class="syfe-pl__small">${r.paymentType === "day" ? "按天" : `按小时 ${r.hours}h`}</span>
        <span class="syfe-pl__pay">${escapeHTML(fmtPay(r.amount))}</span>
    </div>`).join("");
    const workPanel = hasBilling ? `<div class="syfe-pl__analogs syfe-pl__paypanel">
        <div class="syfe-pl__panelhead">工作计费收入 <span class="syfe-pl__small">本月已完成 ${monthWork.doneCount} 项${monthWork.openCount ? ` · 待完成 ${monthWork.openCount} 项预计 ${escapeHTML(fmtPay(monthWork.expectedOpen))}` : ""}</span></div>
        <div class="syfe-pl__paytotal"><span>本月工作收入</span><b>${escapeHTML(fmtPay(monthWork.total))}</b><span class="syfe-pl__small">只统计勾选「工作计费」且已完成的任务</span></div>
        ${workRows ? `<div class="syfe-pl__loglist">${workRows}</div>` : `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">本月还没有已完成的工作计费任务</div>`}
    </div>` : "";
    return `<div class="syfe-pl__analytics">
        ${workPanel}
        <div class="syfe-pl__anasummary">
            <div class="syfe-pl__panelhead">项目进度 <span class="syfe-pl__small">${groups.length} 个项目</span></div>
            <div class="syfe-pl__anagrid">${cards}</div>
        </div>
        ${projectStatsHTML ? `<div class="syfe-pl__analogs">
            <div class="syfe-pl__panelhead">项目统计 <span class="syfe-pl__small">全部任务 · 时间（实际计时 &gt; 预估 &gt; 时间日志） · 收入（已完成计费任务） · 占比</span></div>
            ${projectStatsHTML}
        </div>` : ""}
        <div class="syfe-pl__analogs">
            <div class="syfe-pl__panelhead">时间日志 <span class="syfe-pl__small">${allLogs.length} 条${allLogs.length && logTotal > 0 ? ` · 共 ${escapeHTML(fmtDuration(logTotal))}` : ""}</span>
                <span class="fn__flex-1"></span>
                ${allLogs.length ? `<button class="b3-button b3-button--outline syfe-pl__minibtn syfe-pl__danger" data-log-clear title="清空全部时间日志">清空全部</button>` : ""}
            </div>
            ${logChartHTML}
            ${logs.length ? `<div class="syfe-pl__loglist">${logRows}</div>` : `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">点击任务上的 ▶ 开始计时，停止后在这里显示时间日志</div>`}
        </div>
    </div>`;
}
