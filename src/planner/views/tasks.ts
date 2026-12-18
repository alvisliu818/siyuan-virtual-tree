// 「任务」与「待办」两个视图 —— 同一个实体,两套用法。
//
// 区别只在于给多少字段和操作:
//  - todo  = 快速清单:一行一个,勾掉就完事,重点是低摩擦录入
//  - tasks = 完整管理:筛选、清单、看板、优先级、子步骤、目标关联
// 共用 renderer,靠 mode 切换"露出多少",避免两份实现各自漂移。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addTask,
    completeTask,
    deleteTask,
    deleteTimeLog,
    getActiveTaskTimer,
    getGoals,
    getLists,
    getProjects,
    getProject,
    getTasks,
    getTimeLogs,
    INBOX_LIST_ID,
    listName,
    openTasks,
    reorderTask,
    setTaskStatus,
    startTaskTimer,
    stopTaskTimer,
    updateTask,
} from "../store";
import {bucketTasksByDue, taskSubtaskProgress} from "../stats";
import {openListDialog, openProjectManagerDialog, openTaskDialog} from "../dialogs";
import {addDays, daysLabel, todayKey, yearMonthOf} from "../dates";
import {calculateTaskEarnings, collectMonthWorkEarnings, expectedTaskEarnings, taskHasBilling} from "../task-pay";
import {barHTML, emptyState, escapeHTML} from "../ui-common";
import {Task, TaskStatus} from "../types";
import {renderMdTasksView} from "./md-tasks";
import {parseTaskQuickText} from "../planner-ai";
import {findFreeSlot, fmtDuration, fmtHHMM, isTaskSlotOverdue, parseHHMM} from "../task-time";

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

export function renderTasks(ctx: ViewCtx, mode: TasksMode): void {
    const {plugin, container} = ctx;
    const today = todayKey();
    const filters = readFilters(container, mode);
    const all = getTasks();

    let rows = all;
    if (filters.listId) rows = rows.filter(t => t.listId === filters.listId);
    if (filters.projectId) rows = filters.projectId === "__none__" ? rows.filter(t => !t.projectId) : rows.filter(t => t.projectId === filters.projectId);
    if (filters.status === "open") rows = rows.filter(t => t.status !== "done");
    if (filters.status === "done") rows = rows.filter(t => t.status === "done");
    if (filters.priority) rows = rows.filter(t => t.priority >= filters.priority);
    if (filters.goalId) rows = rows.filter(t => t.goalId === filters.goalId);

    const openCount = openTasks().length;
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
            <button class="b3-button b3-button--text" id="syfe-pl-newtask">+ 新建任务</button>`;
        container2.appendChild(bar);
        bar.addEventListener("change", () => renderTasks(ctx, mode));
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
            }
        });
    }

    // —— 快速录入栏 ——
    const quick = document.createElement("div");
    quick.className = "syfe-pl__quickadd";
    const input = document.createElement("input");
    input.className = "b3-text-field fn__block";
    input.placeholder = mode === "todo" ? "想做点什么?回车加到「待办」" : "快速新建任务,回车加入今天";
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
    aiQuick.title = "自然语言解析：今天/明天/周五、下午3点、1小时、高优先级、空闲时段";
    aiQuick.textContent = "✨ 智能解析";
    aiQuick.addEventListener("click", () => {
        const raw = input.value.trim();
        if (!raw) return;
        const parsed = parseTaskQuickText(raw, today);
        let title = parsed.title;
        let scheduledTime = parsed.scheduledTime;
        let endTime = parsed.endTime;
        let est = parsed.estimatedMinutes;
        if (!scheduledTime && /空闲时段|空闲时间|找空/.test(raw)) {
            title = title.replace(/空闲时段|空闲时间|找空|空闲/g, "").trim() || title;
            const busy = getTasks().filter(x => x.status !== "done" && x.due === parsed.due && x.scheduledTime);
            const slot = findFreeSlot(busy, est || 60);
            if (slot) {
                scheduledTime = slot.scheduledTime;
                endTime = slot.endTime;
            }
        }
        const startMin = parseHHMM(scheduledTime);
        if (startMin !== null && !endTime) endTime = fmtHHMM(startMin + (est || 60));
        const projectId = filters.projectId && filters.projectId !== "__none__" ? filters.projectId : undefined;
        addTask(plugin, {
            title,
            listId: filters.listId || INBOX_LIST_ID,
            due: parsed.due,
            priority: parsed.priority || 0,
            scheduledTime,
            endTime,
            estimatedMinutes: est,
            projectId,
            isWorkTask: parsed.isWorkTask,
            paymentType: parsed.paymentType,
            rate: parsed.rate,
            overtimeStart: parsed.overtimeStart,
            overtimeMultiplier: parsed.overtimeMultiplier,
        });
        input.value = "";
        renderTasks(ctx, mode);
    });
    quick.appendChild(aiQuick);
    container2.appendChild(quick);

    if (rows.length === 0 && !(mode === "tasks" && (filters.view === "matrix" || filters.view === "analytics"))) {
        // 同 habits:innerHTML += 会洗掉快速录入框/工具栏的监听
        container2.insertAdjacentHTML("beforeend", emptyState(
            openCount === 0 ? "清单是空的" : "当前筛选下没有任务",
            openCount === 0 ? "" : "试试放宽筛选条件",
        ));
        return;
    }

    const body = document.createElement("div");
    body.className = "syfe-pl__taskarea";
    if (mode === "tasks" && filters.view === "board") {
        body.innerHTML = renderBoard(rows);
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
        const logDel = target.closest("[data-log-del]") as HTMLElement | null;
        if (logDel) {
            const lid = logDel.dataset.logDel || "";
            if (lid) {
                deleteTimeLog(plugin, lid);
                renderTasks(ctx, mode);
            }
            return;
        }
        const row = target.closest("[data-id]") as HTMLElement | null;
        const id = row?.dataset.id;
        if (!id) return;
        const act = target.dataset.act;
        if (act === "timer") {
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
    return `¥${Math.round(amount).toLocaleString("zh-CN")}`;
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
                ${slotText ? `<span class="syfe-pl__tone syfe-pl__tone--slot">🕒 ${escapeHTML(slotText)}</span>` : ""}
                ${proj ? `<span class="syfe-pl__projbadge" style="--proj:${escapeHTML(proj.color)}" title="所属项目">${escapeHTML(proj.icon)} ${escapeHTML(proj.name)}</span>` : ""}
                ${listLabel ? `<span class="syfe-pl__metaitem">${escapeHTML(listLabel)}</span>` : ""}
                ${t.priority >= 2 ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority}">${t.priority === 3 ? "高" : "中"}</span>` : ""}
                ${sub.total ? `<span class="syfe-pl__metaitem">${barHTML(sub.done / sub.total, "var(--b3-theme-primary)", 4)} ${sub.done}/${sub.total}</span>` : ""}
                ${t.recur ? `<span class="syfe-pl__metaitem" title="重复任务${t.recur.until ? `（至 ${escapeHTML(t.recur.until)}）` : ""}">↻</span>` : ""}
                ${timing ? `<span class="syfe-pl__timing">⏱ 计时中 ${escapeHTML(fmtDuration((Date.now() - (active?.startedAt || Date.now())) / 1000))}</span>` : spent ? `<span class="syfe-pl__metaitem" title="已投入时长">⏱ ${escapeHTML(spent)}</span>` : ""}
                ${t.goalId ? `<span class="syfe-pl__metaitem" title="已关联目标">🎯</span>` : ""}
                ${taskPayBadge(t)}
            </div>
            ${t.note ? `<div class="syfe-pl__cardnote">${escapeHTML(t.note)}</div>` : ""}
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

function renderBoard(rows: Task[]): string {
    const cols: {key: TaskStatus; label: string}[] = [
        {key: "todo", label: "待开始"},
        {key: "doing", label: "进行中"},
        {key: "done", label: "已完成"},
    ];
    return `<div class="syfe-pl__board">${cols.map(c => {
        const list = rows.filter(t => t.status === c.key);
        return `<div class="syfe-pl__boardcol">
            <div class="syfe-pl__boardhead">
                <span>${escapeHTML(c.label)}</span>
                <span class="syfe-pl__bucketcount">${list.length}</span>
            </div>
            <div class="syfe-pl__boardbody">
                ${list.map(t => boardCardHTML(t, cols)).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">空</div>`}
            </div>
        </div>`;
    }).join("")}</div>`;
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

function boardCardHTML(t: Task, cols: {key: TaskStatus; label: string}[]): string {
    const today = todayKey();
    const overdue = t.status !== "done" && ((!!t.due && t.due < today) || isTaskSlotOverdue(t));
    const dueText = t.due ? (t.due === today ? "今天" : daysLabel(t.due)) : "";
    const proj = getProject(t.projectId);
    const active = getActiveTaskTimer();
    const timing = active?.taskId === t.id;
    const slotText = t.scheduledTime ? `${t.scheduledTime}${t.endTime ? `–${t.endTime}` : ""}` : "";
    const others = cols.filter(c => c.key !== t.status)
        .map(c => `<span class="syfe-pl__move" data-act="status" data-status="${c.key}">→ ${escapeHTML(c.label)}</span>`).join("");
    return `<div class="syfe-pl__boardcard${overdue ? " is-overdue" : ""}" data-id="${escapeHTML(t.id)}">
        <div class="syfe-pl__cardtitle">${escapeHTML(t.title)}</div>
        <div class="syfe-pl__taskmeta">
            ${dueText ? `<span class="syfe-pl__tone syfe-pl__tone--${overdue ? "overdue" : "normal"}">${escapeHTML(dueText)}</span>` : ""}
            ${slotText ? `<span class="syfe-pl__tone syfe-pl__tone--slot">🕒 ${escapeHTML(slotText)}</span>` : ""}
            ${proj ? `<span class="syfe-pl__projbadge" style="--proj:${escapeHTML(proj.color)}">${escapeHTML(proj.icon)} ${escapeHTML(proj.name)}</span>` : ""}
            ${t.priority >= 2 ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority}">${t.priority === 3 ? "高" : "中"}</span>` : ""}
            ${taskPayBadge(t)}
        </div>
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
    const logs = getTimeLogs().filter(l => ids.has(l.taskId)).sort((a, b) => b.endTime - a.endTime).slice(0, 40);
    const logRows = logs.map(l => {
        const pr = getProject(l.projectId);
        return `<div class="syfe-pl__logrow">
            <span class="syfe-pl__small">${escapeHTML(l.date)} ${new Date(l.startTime).toTimeString().slice(0, 5)}–${new Date(l.endTime).toTimeString().slice(0, 5)}</span>
            <b class="fn__flex-1">${escapeHTML(l.taskTitle)}</b>
            ${pr ? `<span class="syfe-pl__projbadge" style="--proj:${escapeHTML(pr.color)}">${escapeHTML(pr.icon)} ${escapeHTML(pr.name)}</span>` : ""}
            <span>${escapeHTML(fmtDuration(l.duration))}</span>
            <button class="syfe-pl__cardact syfe-pl__danger" data-log-del="${escapeHTML(l.id)}" title="删除时间日志">🗑</button>
        </div>`;
    }).join("");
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
        <div class="syfe-pl__analogs">
            <div class="syfe-pl__panelhead">时间日志 <span class="syfe-pl__small">${logs.length} 条${logs.length ? ` · 共 ${logs.reduce((s, l) => s + l.duration, 0) > 0 ? escapeHTML(fmtDuration(logs.reduce((s, l) => s + l.duration, 0))) : ""}` : ""}</span></div>
            ${logs.length ? `<div class="syfe-pl__loglist">${logRows}</div>` : `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">点击任务上的 ▶ 开始计时，停止后在这里显示时间日志</div>`}
        </div>
    </div>`;
}
