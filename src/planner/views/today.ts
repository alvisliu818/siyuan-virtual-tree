// 「今日」视图 —— Dock 与 Tab 通用的日常落地页。
// 排序刻意按"当下要做什么"来:打卡 → 今天的任务 → 最近的倒数日 → 专注入口,
// 而不是按功能模块排,每天打开第一眼看到的就该是还没做的那几件事。
import {ViewCtx} from "../context";
import {
    getData,
    getHabits,
    getTask,
    getTasks,
    getProjects,
    getActiveTaskTimer,
    addTask,
    completeTask,
    INBOX_LIST_ID,
    toggleCheckin,
} from "../store";
import {
    habitDay,
    habitStreak,
    isHabitScheduled,
    sortedCountdownInfos,
    todaySummary,
    weekFocusSec,
} from "../stats";
import {countdownCardHTML} from "./countdowns";
import {openCountdownDialog, openHabitDialog, openTaskDialog} from "../dialogs";
import {bindTimerTarget, setTimerMode, startTimer} from "../timer";
import {addDays, dateKey, daysLabel, formatCN, formatHumanDuration, todayKey, weekdayCN} from "../dates";
import {emptyState, escapeHTML, ringHTML, sectionShell, setSectionBody} from "../ui-common";
import {Habit, Task} from "../types";
import {getRecentEntries, type RecentEntry} from "../../recent-files";
import {openEntry} from "../../components/entry-menu";
import {basename, dirname} from "../../utils/path";
import {fileIconHTML} from "../../utils/icons";
import {openTaskLinkAction, taskLinkBadgesHTML} from "../task-links";

export function renderToday(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const today = todayKey();
    const summary = todaySummary();
    container.innerHTML = "";

    // —— 头部环形概览 ——
    // 没有任何习惯时,环退化为"今天的待办是否清空",否则一直显示 0% 会让人以为坏了
    const heroRatio = summary.habitsTotal
        ? summary.habitsRatio
        : (summary.tasksDue + summary.tasksOverdue > 0 ? 0 : 1);
    const hero = document.createElement("div");
    hero.className = "syfe-pl__hero";
    hero.innerHTML = `
        <div class="syfe-pl__heroring">
            ${ringHTML({
        ratio: heroRatio,
        size: 92,
        stroke: 9,
        color: "var(--b3-theme-primary, #4285f4)",
        label: `${Math.round(heroRatio * 100)}%`,
        sub: "今日",
    })}
        </div>
        <div class="syfe-pl__herometa">
            <div class="syfe-pl__herotitle">${formatCN(today)} ${weekdayCN(today)}</div>
            <div class="syfe-pl__herostats">
                <span class="syfe-pl__stat"><b>${summary.habitsDone}</b>/${summary.habitsTotal} 习惯</span>
                <span class="syfe-pl__stat">今日待办 <b>${summary.tasksDue}</b></span>
                <span class="syfe-pl__stat ${summary.tasksOverdue ? "is-danger" : ""}">逾期 <b>${summary.tasksOverdue}</b></span>
                <span class="syfe-pl__stat">本周专注 <b>${formatHumanDuration(weekFocusSec())}</b></span>
            </div>
        </div>`;
    container.appendChild(hero);
    container.appendChild(buildDailyOverview(ctx, today));

    container.appendChild(buildHabitSection(ctx, today, summary));
    container.appendChild(buildTaskSection(ctx, today));
    container.appendChild(buildCountdownSection(ctx));
    container.appendChild(buildQuickTimerSection(ctx));
    container.appendChild(buildRecentFilesSection(ctx));
}

// ==== 今日执行概览（对齐 Momentum DailyOverview） ====
// 四项统计（逾期 / 今日任务 / 今明截止 / 今日完成）、计划 vs 实际分钟进度条，
// 以及「现在」/逾期/今明截止/未排时间四宫格和活跃项目汇总。今日截止任务过了计划时段
// （endTime 或 scheduledTime + estimatedMinutes，缺省 60 分钟）才计逾期，不会刚到点就标红。

function buildDailyOverview(ctx: ViewCtx, today: string): HTMLElement {
    const {plugin} = ctx;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const nowTime = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const tomorrow = addDays(today, 1);
    const sec = sectionShell("", "今日执行概览", "");

    const tasks = getTasks();
    const activeTasks = tasks.filter(t => t.status !== "done");
    const sortTasks = (list: Task[]) => list.slice().sort((a, b) => {
        const at = a.scheduledTime || "99:99";
        const bt = b.scheduledTime || "99:99";
        if (at !== bt) return at.localeCompare(bt);
        return (a.priority || 0) === (b.priority || 0) ? 0 : (b.priority || 0) - (a.priority || 0);
    });
    const slotOverdue = (t: Task): boolean => {
        if (t.status !== "todo" || !t.scheduledTime) return false;
        // 还没到计划开始时间（含跨午夜时段）不能算逾期
        if (t.scheduledTime > nowTime) return false;
        let end = t.endTime || "";
        if (!end) {
            const [sh, sm] = t.scheduledTime.split(":").map(Number);
            if (!Number.isFinite(sh) || !Number.isFinite(sm)) return false;
            const extra = t.estimatedMinutes && t.estimatedMinutes > 0 ? t.estimatedMinutes : 60;
            const total = sh * 60 + sm + extra;
            end = `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`;
        }
        return end <= nowTime;
    };
    const isTaskOverdue = (t: Task): boolean => {
        if (t.status === "done" || !t.due) return false;
        if (t.due < today) return true;
        return t.due === today && slotOverdue(t);
    };
    const todayTasks = sortTasks(activeTasks.filter(t => t.due === today));
    const inProgressTasks = sortTasks(activeTasks.filter(t => t.status === "doing"));
    const overdueTasks = sortTasks(activeTasks.filter(isTaskOverdue));
    const deadlineToday = sortTasks(activeTasks.filter(t => t.deadline === today));
    const deadlineTomorrow = sortTasks(activeTasks.filter(t => t.deadline === tomorrow));
    const unscheduledToday = todayTasks.filter(t => !t.scheduledTime);
    const upcomingToday = todayTasks.filter(t => !!t.scheduledTime && t.scheduledTime >= nowTime);
    const completedToday = tasks.filter(t => t.status === "done"
        && (t.due === today || (!!t.doneAt && dateKey(t.doneAt) === today))).length;

    const plannedMinutes = (t: Task): number => {
        if (t.estimatedMinutes && t.estimatedMinutes > 0) return t.estimatedMinutes;
        if (t.scheduledTime && t.endTime) {
            const [sh, sm] = t.scheduledTime.split(":").map(Number);
            const [eh, em] = t.endTime.split(":").map(Number);
            const diff = (eh * 60 + em) - (sh * 60 + sm);
            return Number.isFinite(diff) && diff > 0 ? diff : 0;
        }
        return 0;
    };
    const activeTimer = getActiveTaskTimer();
    const actualMinutes = (t: Task): number => {
        const activeMs = activeTimer && activeTimer.taskId === t.id && t.status === "doing"
            ? Math.max(0, Date.now() - activeTimer.startedAt) : 0;
        return Math.round(((Math.max(0, Number(t.spentSec) || 0) * 1000) + activeMs) / 60_000);
    };
    const fmtMinutes = (m: number): string => {
        if (m <= 0) return "0 分";
        const h = Math.floor(m / 60);
        const min = m % 60;
        if (h <= 0) return `${min} 分`;
        return min > 0 ? `${h} 小时 ${min} 分` : `${h} 小时`;
    };
    const plannedToday = todayTasks.reduce((sum, t) => sum + plannedMinutes(t), 0);
    const actualToday = todayTasks.reduce((sum, t) => sum + actualMinutes(t), 0);
    const planPercent = plannedToday > 0 ? Math.min(100, Math.round((actualToday / plannedToday) * 100)) : 0;

    const projectMap = new Map(getProjects().map(p => [p.id, p] as const));
    const projectAgg = new Map<string, {project: ReturnType<typeof getProjects>[number] | null; active: number; today: number; overdue: number}>();
    for (const t of activeTasks) {
        const key = t.projectId || "__none__";
        let row = projectAgg.get(key);
        if (!row) {
            row = {project: t.projectId ? (projectMap.get(t.projectId) || null) : null, active: 0, today: 0, overdue: 0};
            projectAgg.set(key, row);
        }
        row.active += 1;
        if (t.due === today) row.today += 1;
        if (isTaskOverdue(t)) row.overdue += 1;
    }
    const projectRows = [...projectAgg.values()]
        .sort((a, b) => b.today - a.today || b.overdue - a.overdue || b.active - a.active)
        .slice(0, 6);

    const statusLabel = (t: Task): string => t.status === "doing" ? "进行中" : t.status === "done" ? "已完成" : "待办";
    const taskRow = (t: Task, timeLabel: string, tone = ""): string => `
        <div class="syfe-pl__do-task${tone ? " is-" + tone : ""}" data-do-task="${escapeHTML(t.id)}" title="点击编辑任务">
            <span class="syfe-pl__do-time">${escapeHTML(timeLabel)}</span>
            <span class="syfe-pl__do-title">${escapeHTML(t.title)}</span>
            ${taskLinkBadgesHTML(t)}
            <span class="syfe-pl__do-status">${escapeHTML(statusLabel(t))}</span>
        </div>`;
    const panel = (key: string, title: string, rows: Task[], labelOf: (t: Task) => string, empty: string, tone = ""): string => `
        <section class="syfe-pl__do-panel" data-do-panel="${key}">
            <div class="syfe-pl__do-panelhead"><h4>${escapeHTML(title)}</h4><span>${rows.length}</span></div>
            ${rows.length
                ? `<div class="syfe-pl__do-list">${rows.slice(0, 5).map(t => taskRow(t, labelOf(t), tone)).join("")}</div>`
                : `<div class="syfe-pl__do-empty">${escapeHTML(empty)}</div>`}
        </section>`;

    const nowRows = [...inProgressTasks, ...upcomingToday].filter((t, i, arr) => arr.findIndex(x => x.id === t.id) === i);
    const deadlineRows = [...deadlineToday, ...deadlineTomorrow];
    const projectHTML = projectRows.length ? `
        <section class="syfe-pl__do-projects" data-do-panel="projects">
            <div class="syfe-pl__do-panelhead"><h4>活跃项目</h4><span>${projectRows.length}</span></div>
            <div class="syfe-pl__do-projectlist">
                ${projectRows.map(row => {
                    const p = row.project;
                    const color = p?.color || "var(--b3-theme-primary, #4285f4)";
                    const name = p ? `${p.icon ? p.icon + " " : ""}${p.name}` : "未归属项目";
                    return `<div class="syfe-pl__do-project">
                        <span class="syfe-pl__do-dot" style="background:${escapeHTML(color)}"></span>
                        <span class="syfe-pl__do-projectname">${escapeHTML(name)}</span>
                        <span class="syfe-pl__do-projectcount">今日 ${row.today}</span>
                        ${row.overdue > 0 ? `<span class="syfe-pl__do-projectoverdue">逾期 ${row.overdue}</span>` : ""}
                    </div>`;
                }).join("")}
            </div>
        </section>` : "";

    setSectionBody(sec, `
        <div class="syfe-pl__do" data-do-root="1">
            <div class="syfe-pl__do-stats">
                <div class="syfe-pl__do-stat is-danger" data-do-stat="overdue"><b>${overdueTasks.length}</b><span>逾期</span></div>
                <div class="syfe-pl__do-stat" data-do-stat="today"><b>${todayTasks.length}</b><span>今日任务</span></div>
                <div class="syfe-pl__do-stat is-warn" data-do-stat="deadlines"><b>${deadlineToday.length}</b><span>今日截止</span></div>
                <div class="syfe-pl__do-stat is-ok" data-do-stat="done"><b>${completedToday}</b><span>今日完成</span></div>
            </div>
            <div class="syfe-pl__do-plan">
                <div class="syfe-pl__do-plantop"><span>计划 vs 实际</span><strong data-do-planfact="1">${escapeHTML(fmtMinutes(actualToday))} / ${escapeHTML(fmtMinutes(plannedToday))}</strong></div>
                <div class="syfe-pl__do-progress"><span style="width:${planPercent}%" data-do-percent="${planPercent}"></span></div>
            </div>
            <div class="syfe-pl__do-grid">
                ${panel("now", "现在", nowRows, t => t.scheduledTime || "现在", "当前没有进行中或即将开始的任务")}
                ${panel("overdue", "逾期", overdueTasks, t => t.scheduledTime || t.due || "—", "没有逾期任务，保持节奏", "danger")}
                ${panel("deadlines", "今明截止", deadlineRows,
                    t => t.deadline === today ? `今天${t.deadlineTime ? " " + t.deadlineTime : ""}` : `明天${t.deadlineTime ? " " + t.deadlineTime : ""}`,
                    "今明两天没有硬性截止", "warn")}
                ${panel("unscheduled", "未排时间", unscheduledToday, () => "—", "今日任务都排好时间了")}
            </div>
            ${projectHTML}
        </div>`);

    const head = sec.querySelector(".syfe-pl__sechead") as HTMLElement | null;
    if (head) {
        const actions = document.createElement("div");
        actions.className = "syfe-pl__do-actions";
        actions.innerHTML = `
            <button class="b3-button b3-button--text" data-do-go="calendar">打开日程</button>
            <button class="b3-button b3-button--outline" data-do-go="tasks">打开待办</button>`;
        actions.addEventListener("click", (ev) => {
            const btn = (ev.target as HTMLElement).closest("[data-do-go]") as HTMLElement | null;
            if (!btn?.dataset.doGo) return;
            ctx.container.dispatchEvent(new CustomEvent("syfe-pl:goto-timer", {bubbles: true, detail: {view: btn.dataset.doGo}}));
        });
        head.appendChild(actions);
    }

    sec.querySelector(".syfe-pl__secbody")?.addEventListener("click", (ev) => {
        const row = (ev.target as HTMLElement).closest("[data-do-task]") as HTMLElement | null;
        const id = row?.dataset.doTask;
        if (!id) return;
        const task = getTask(id);
        if (!task) return;
        const badge = (ev.target as HTMLElement).closest(".syfe-pl__linkbadge[data-act]") as HTMLElement | null;
        if (badge && openTaskLinkAction(plugin, task, badge.dataset.act || "", badge.dataset.linkId)) return;
        openTaskDialog(plugin, task, () => renderToday(ctx));
    });
    return sec;
}

// ==== 今日打卡 ====

function buildHabitSection(ctx: ViewCtx, today: string, summary: {habitsDone: number; habitsTotal: number}): HTMLElement {
    const {plugin, container} = ctx;
    const sec = sectionShell("", "今日打卡", `${summary.habitsDone}/${summary.habitsTotal}`);
    const habits = getHabits(false).filter(h => isHabitScheduled(h, today));
    if (habits.length === 0) {
        const total = getHabits(false).length;
        setSectionBody(sec, emptyState(
            total === 0 ? "还没有习惯" : "今天排班的习惯都在这儿了",
            total === 0 ? "到「习惯」页新建第一个" : "",
        ));
    } else {
        setSectionBody(sec, `<div class="syfe-pl__todayhabits">${habits.map(h => todayHabitHTML(h, today)).join("")}</div>`);
        sec.querySelector(".syfe-pl__secbody")?.addEventListener("click", (ev) => {
            const target = ev.target as HTMLElement;
            const host = target.closest("[data-habit]") as HTMLElement | null;
            const id = host?.dataset.habit;
            if (!id) return;
            toggleCheckin(plugin, id, today);
            renderToday(ctx);
        });
        // 右键 = 编辑(面板空间紧张,编辑入口藏在这里)
        sec.querySelector(".syfe-pl__secbody")?.addEventListener("contextmenu", (ev) => {
            const target = ev.target as HTMLElement;
            const host = target.closest("[data-habit]") as HTMLElement | null;
            const id = host?.dataset.habit;
            if (!id) return;
            ev.preventDefault();
            openHabitDialog(plugin, getHabits().find(h => h.id === id), () => renderToday(ctx));
        });
    }
    const btn = document.createElement("button");
    btn.className = "b3-button b3-button--outline syfe-pl__addbtn";
    btn.textContent = "+ 新建习惯";
    btn.addEventListener("click", () => openHabitDialog(plugin, undefined, () => renderToday(ctx)));
    sec.querySelector(".syfe-pl__sechead")!.appendChild(btn);
    void container;
    return sec;
}

/** 今日视图里的一个习惯方块:点圆形按钮 +1,点满了再点一次取消 */
function todayHabitHTML(habit: Habit, today: string): string {
    const d = habitDay(habit.id, today);
    const streak = habitStreak(habit);
    return `<div class="syfe-pl__todayhabit${d.done ? " is-done" : ""}" data-habit="${escapeHTML(habit.id)}"
        title="${escapeHTML(habit.name)} · 右键编辑">
        <div class="syfe-pl__checkcircle" style="--pl-color:${escapeHTML(habit.color)}">
            <span class="syfe-pl__checknum">${d.count}<small>/${d.target}</small></span>
            ${d.done ? "<span class=\"syfe-pl__checkok\">✓</span>" : ""}
        </div>
        <div class="syfe-pl__todayname">${escapeHTML(habit.icon)} ${escapeHTML(habit.name)}</div>
        <div class="syfe-pl__todaysub">${streak > 0 ? `连续 ${streak} 天` : escapeHTML(habit.unit)}</div>
    </div>`;
}

// ==== 今日任务 ====

function buildTaskSection(ctx: ViewCtx, today: string): HTMLElement {
    const {plugin} = ctx;
    const sec = sectionShell("", "今天的任务", "");
    const body = sec.querySelector(".syfe-pl__secbody") as HTMLElement;

    const renderRows = () => {
        const open = getTasks().filter(t => t.status !== "done");
        const overdue = open.filter(t => !!t.due && t.due < today);
        const dueToday = open.filter(t => t.due === today);
        const rows = [...overdue.map(t => taskRowHTML(t, "overdue")), ...dueToday.map(t => taskRowHTML(t, "today"))];
        const listHost = body.querySelector(".syfe-pl__tasklist") as HTMLElement;
        listHost.innerHTML = rows.length
            ? rows.join("")
            : emptyState("今天的清单清空了", "去「待办」看看还没安排日期的事");
    };

    body.innerHTML = `<div class="syfe-pl__tasklist"></div>
        <div class="syfe-pl__quickadd">
            <input class="b3-text-field fn__block" data-role="quick" placeholder="想做点什么?回车直接加到今天">
        </div>`;
    renderRows();

    // 快速录入:回车即建 → 保留输入框焦点,连续录入不用回头点
    body.querySelector("[data-role='quick']")?.addEventListener("keydown", (ev) => {
        if ((ev as KeyboardEvent).key !== "Enter") return;
        const input = ev.target as HTMLInputElement;
        const title = input.value.trim();
        if (!title) return;
        addTask(plugin, {title, listId: INBOX_LIST_ID, due: today});
        input.value = "";
        renderRows();
    });

    body.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const row = target.closest(".syfe-pl__task") as HTMLElement | null;
        const id = row?.dataset.id;
        if (!id) return;
        const badge = target.closest(".syfe-pl__linkbadge[data-act]") as HTMLElement | null;
        if (badge && openTaskLinkAction(plugin, getTask(id), badge.dataset.act || "", badge.dataset.linkId)) return;
        if (target.matches("[data-act='check']")) {
            completeTask(plugin, id, getTask(id)?.status !== "done");
            renderRows();
        } else if (target.matches("[data-act='focus']")) {
            bindTimerTarget({taskId: id});
            setTimerMode("pomodoro");
            startTimer();
            ctx.container.dispatchEvent(new CustomEvent("syfe-pl:goto-timer", {bubbles: true}));
        } else {
            openTaskDialog(plugin, getTask(id), renderRows);
        }
    });

    const btn = document.createElement("button");
    btn.className = "b3-button b3-button--outline syfe-pl__addbtn";
    btn.textContent = "+ 完整编辑";
    btn.addEventListener("click", () => openTaskDialog(plugin, undefined, renderRows));
    sec.querySelector(".syfe-pl__sechead")!.appendChild(btn);
    return sec;
}

function taskRowHTML(t: Task, tone: "overdue" | "today"): string {
    const sub = t.subtasks.length ? `${t.subtasks.filter(s => s.done).length}/${t.subtasks.length}` : "";
    return `<div class="syfe-pl__task" data-id="${escapeHTML(t.id)}">
        <span class="syfe-pl__taskcheck" data-act="check"></span>
        <span class="syfe-pl__taskbody">
            <span class="syfe-pl__tasktitle">${escapeHTML(t.title)}</span>
            ${taskLinkBadgesHTML(t)}
            <span class="syfe-pl__taskmeta">
                <span class="syfe-pl__tone syfe-pl__tone--${tone}">${tone === "overdue" ? daysLabel(t.due!) : "今天"}</span>
                ${t.goalId ? `<span class="syfe-pl__metaitem" title="已关联目标">🎯</span>` : ""}
                ${sub ? `<span class="syfe-pl__metaitem">子步骤 ${sub}</span>` : ""}
                ${t.priority >= 2 ? `<span class="syfe-pl__pri syfe-pl__pri--${t.priority}">${t.priority === 3 ? "高" : "中"}</span>` : ""}
            </span>
        </span>
        <span class="syfe-pl__taskgo" data-act="focus" title="对着它开始计时">▶</span>
    </div>`;
}

// ==== 倒数日 ====

function buildCountdownSection(ctx: ViewCtx): HTMLElement {
    const {plugin, container} = ctx;
    const sec = sectionShell("", "倒数日", "");
    const infos = sortedCountdownInfos().slice(0, 4);
    setSectionBody(sec, infos.length
        ? `<div class="syfe-pl__cdgrid">${infos.map(i => countdownCardHTML(i)).join("")}</div>`
        : emptyState("还没有倒数日", "生日、考试、交付日都可以记下来"));
    sec.querySelector(".syfe-pl__secbody")?.addEventListener("click", (ev) => {
        const card = (ev.target as HTMLElement).closest("[data-cd]") as HTMLElement | null;
        const id = card?.dataset.cd;
        if (!id) return;
        const cd = getData().countdowns.find(c => c.id === id);
        if (cd) openCountdownDialog(plugin, cd, () => renderToday(ctx));
    });
    const btn = document.createElement("button");
    btn.className = "b3-button b3-button--outline syfe-pl__addbtn";
    btn.textContent = "+ 新建";
    btn.addEventListener("click", () => openCountdownDialog(plugin, undefined, () => renderToday(ctx)));
    sec.querySelector(".syfe-pl__sechead")!.appendChild(btn);
    void container;
    return sec;
}

// ==== 专注入口 ====

function buildQuickTimerSection(ctx: ViewCtx): HTMLElement {
    const sec = sectionShell("", "开始专注", "");
    const habitOptions = getHabits(false)
        .map(h => `<option value="${escapeHTML(h.id)}">${escapeHTML(h.icon)} ${escapeHTML(h.name)}</option>`).join("");
    const taskOptions = getTasks().filter(t => t.status !== "done").slice(0, 50)
        .map(t => `<option value="${escapeHTML(t.id)}">${escapeHTML(t.title)}</option>`).join("");
    setSectionBody(sec, `
        <div class="syfe-pl__quicktimer">
            <div class="syfe-pl__formrow">
                <div class="syfe-pl__formlabel">计入习惯</div>
                <div class="syfe-pl__formctrl">
                    <select class="b3-select fn__block" data-role="habit">
                        <option value="">（不计入）</option>
                        ${habitOptions}
                    </select>
                </div>
            </div>
            <div class="syfe-pl__formrow">
                <div class="syfe-pl__formlabel">计入任务</div>
                <div class="syfe-pl__formctrl">
                    <select class="b3-select fn__block" data-role="task">
                        <option value="">（不计入）</option>
                        ${taskOptions}
                    </select>
                </div>
            </div>
            <div class="syfe-pl__qtactions">
                <button class="b3-button b3-button--text" data-act="pomodoro">开始番茄钟</button>
                <button class="b3-button b3-button--outline" data-act="stopwatch">正计时</button>
                <button class="b3-button b3-button--outline" data-act="countdown">倒计时</button>
            </div>
        </div>`);
    sec.querySelector(".syfe-pl__secbody")?.addEventListener("click", (ev) => {
        const act = (ev.target as HTMLElement).dataset.act;
        if (!act) return;
        const root = sec.querySelector(".syfe-pl__secbody") as HTMLElement;
        bindTimerTarget({
            habitId: (root.querySelector("[data-role='habit']") as HTMLSelectElement).value || undefined,
            taskId: (root.querySelector("[data-role='task']") as HTMLSelectElement).value || undefined,
        });
        setTimerMode(act as "pomodoro" | "stopwatch" | "countdown");
        startTimer();
        ctx.container.dispatchEvent(new CustomEvent("syfe-pl:goto-timer", {bubbles: true}));
    });
    return sec;
}

// ==== 最近文件（对齐 Obsidian life HOME 的 recentFiles 区块） ====

function fmtRecentTime(ts: number): string {
    const diff = Date.now() - (Number(ts) || 0);
    if (diff >= 0 && diff < 60_000) return "刚刚";
    if (diff >= 0 && diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff >= 0 && diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function recentRowHTML(entry: RecentEntry, idx: number): string {
    const isDoc = entry.kind === "doc";
    const name = isDoc ? (entry.title || entry.id) : basename(entry.path);
    const sub = isDoc ? (entry.hpath || "思源文档") : dirname(entry.path);
    const icon = isDoc
        ? `<svg><use xlink:href="#iconFile"></use></svg>`
        : fileIconHTML(basename(entry.path));
    return `<div class="syfe-pl__recentrow" data-recent-idx="${idx}" title="${escapeHTML(isDoc ? (entry.hpath || entry.title || entry.id) : entry.path)}">
        <span class="syfe-pl__recenticon">${icon}</span>
        <span class="syfe-pl__recentbody">
            <span class="syfe-pl__recentname">${escapeHTML(name)}</span>
            <span class="syfe-pl__recentsub">${escapeHTML(sub)}</span>
        </span>
        <span class="syfe-pl__recenttime">${escapeHTML(fmtRecentTime(entry.ts))}</span>
    </div>`;
}

function buildRecentFilesSection(ctx: ViewCtx): HTMLElement {
    const sec = sectionShell("", "最近文件", "");
    const entries = getRecentEntries().slice(0, 12);
    const body = sec.querySelector(".syfe-pl__secbody") as HTMLElement;
    if (!entries.length) {
        setSectionBody(sec, emptyState("还没有最近打开的文件", "打开文件或思源文档后会出现在这里"));
    } else {
        setSectionBody(sec, `<div class="syfe-pl__recentlist">${entries.map((e, i) => recentRowHTML(e, i)).join("")}</div>`);
        body.addEventListener("click", (ev) => {
            const row = (ev.target as HTMLElement).closest(".syfe-pl__recentrow") as HTMLElement | null;
            if (!row) return;
            const idx = Number(row.dataset.recentIdx);
            const entry = Number.isFinite(idx) ? entries[idx] : null;
            if (entry) openEntry(ctx.plugin as any, entry);
        });
    }
    const btn = document.createElement("button");
    btn.className = "b3-button b3-button--outline syfe-pl__addbtn";
    btn.textContent = "刷新";
    btn.addEventListener("click", () => renderToday(ctx));
    sec.querySelector(".syfe-pl__sechead")!.appendChild(btn);
    return sec;
}

/** Dock 用:只要今天习惯那一小片 */
export function renderTodayHabitsOnly(ctx: ViewCtx): void {
    const today = todayKey();
    const habits = getHabits(false).filter(h => isHabitScheduled(h, today));
    ctx.container.innerHTML = habits.length
        ? habits.map(h => todayHabitHTML(h, today)).join("")
        : `<div class="syfe-pl__hintline">今天没有排班的习惯</div>`;
}
