// 「今日」视图 —— Dock 与 Tab 通用的日常落地页。
// 排序刻意按"当下要做什么"来:打卡 → 今天的任务 → 最近的倒数日 → 专注入口,
// 而不是按功能模块排,每天打开第一眼看到的就该是还没做的那几件事。
import {ViewCtx} from "../context";
import {Dialog, showMessage} from "siyuan";
import {
    getData,
    getSettings,
    getHabits,
    getTask,
    getTasks,
    getProjects,
    getActiveTaskTimer,
    addTask,
    completeTask,
    INBOX_LIST_ID,
    setHabitSkip,
    toggleCheckin,
} from "../store";
import {
    habitDay,
    habitMilestoneCrossed,
    habitPeriod,
    habitStreak,
    habitWeekDoneCount,
    habitWeekMet,
    habitWeekStartKey,
    habitWeekTarget,
    habitWeeklyTarget,
    isHabitDoneOn,
    isHabitScheduled,
    isHabitSkipped,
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
import {openVaultLogDialog} from "../../components/vault-log-dialog";
import {openGitLocalHistoryDialog} from "../../components/git-local-dialogs";
import {findRepoRoot, gitLocalCommitFiles, gitLocalLog} from "../../api/git-local";
import {getWorkspacePath} from "../../utils/system-path";
import {
    dayKeyOf,
    diffSnapshots,
    formatVaultLogTime,
    loadVaultLog,
    recordVaultLog,
    scanVaultSignatures,
    triggerLabel,
    type VaultLogData,
    type VaultLogRecord,
} from "../../utils/vault-log";
import {getVersionedPaths, getVersions, getVersionStats, type FileVersion} from "../../version-control/file-versions";
import {openLocalVersionHistoryPanel, showVersionHistory} from "../../version-control/version-ui";
import {normalizeTodaySectionOrder, type TodaySectionId} from "../today-sections";
import {MOUNT_TREE_DOCK_TYPE} from "../../constants";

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
    // 区块顺序取自 planner 设置 todaySectionOrder（参考 life HOME 组件排序）；
    // hero（环形概览）固定在顶部，不参与排序。
    const sectionBuilders: Record<TodaySectionId, () => HTMLElement> = {
        overview: () => buildDailyOverview(ctx, today),
        habits: () => buildHabitSection(ctx, today, summary),
        tasks: () => buildTaskSection(ctx, today),
        countdowns: () => buildCountdownSection(ctx),
        timer: () => buildQuickTimerSection(ctx),
        recentFiles: () => buildRecentFilesSection(ctx),
        todayChanges: () => buildTodayChangesSection(ctx),
        vaultRecords: () => buildVaultRecordsSection(ctx),
        gitHistory: () => buildGitHistorySection(ctx),
        saveHistory: () => buildSaveHistorySection(ctx),
    };
    for (const id of normalizeTodaySectionOrder(getSettings().todaySectionOrder)) {
        container.appendChild(sectionBuilders[id]());
    }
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
            const habit = getHabits(true).find(h => h.id === id);
            if (!habit) return;
            const period = habitPeriod(habit);
            if (period === "week" && habitWeekMet(habit, today) && !isHabitDoneOn(id, today)) {
                showMessage(`「${habit.name}」本周 ${habitWeeklyTarget(habit)} 次目标已完成`);
                return;
            }
            const beforeStreak = habitStreak(habit, today);
            if (isHabitSkipped(habit, today)) setHabitSkip(plugin, id, today, false);
            toggleCheckin(plugin, id, today);
            const milestone = habitMilestoneCrossed(beforeStreak, habitStreak(habit, today), period);
            if (milestone) {
                showMessage(`🔥「${habit.name}」连续 ${milestone} ${period === "week" ? "周" : "天"}了`);
            }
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
    const period = habitPeriod(habit);
    const weekly = period === "week";
    const weekStart = habitWeekStartKey(today);
    const weekMet = weekly && habitWeekMet(habit, today);
    const weekDone = weekly ? habitWeekDoneCount(habit, weekStart) : 0;
    const weekTarget = weekly ? (habitWeekTarget(habit, weekStart) || habitWeeklyTarget(habit)) : 0;
    const done = !isHabitSkipped(habit, today) && (d.done || weekMet);
    const streak = habitStreak(habit);
    const subLabel = weekly
        ? `连续 ${streak} 周 · 本周 ${weekDone}/${weekTarget}`
        : (streak > 0 ? `连续 ${streak} 天` : escapeHTML(habit.unit));
    const numHTML = weekly && weekMet && !d.done ? `✓` : `${d.count}<small>/${d.target}</small>`;
    return `<div class="syfe-pl__todayhabit${done ? " is-done" : ""}" data-habit="${escapeHTML(habit.id)}"
        title="${escapeHTML(habit.name)}${weekly ? ` · 每周 ${habitWeeklyTarget(habit)} 次` : ""} · 右键编辑">
        <div class="syfe-pl__checkcircle" style="--pl-color:${escapeHTML(habit.color)}">
            <span class="syfe-pl__checknum">${numHTML}</span>
            ${d.done ? "<span class=\"syfe-pl__checkok\">✓</span>" : ""}
        </div>
        <div class="syfe-pl__todayname">${escapeHTML(habit.icon)} ${escapeHTML(habit.name)}</div>
        <div class="syfe-pl__todaysub">${subLabel}</div>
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

// ==== 今日库变化 / 库记录 / Git 历史 / 保存历史（对齐 Obsidian life HOME 的其余区块） ====
// 说明：今日视图此前只落了 recentFiles；这里把 life HOME 的 todayChanges、vaultLog、
// gitHistory、saveHistory 也按功能接进来，复用现有 vault-log / git-local / file-versions 能力，
// 不新增模块目录，也不修改 .sy 文件。

interface TodayScanCache {
    at: number;
    files: Record<string, any>;
    truncated: boolean;
}

let todayScanCache: TodayScanCache | null = null;
let vlogFilterDate = "";
let vlogExpandedId = "";
let todayGitRoot = "";

function pulseHeaderBtn(sec: HTMLElement, label: string, title: string, onClick: () => void): HTMLButtonElement {
    const head = sec.querySelector(".syfe-pl__sechead") as HTMLElement | null;
    let wrap = head?.querySelector(".syfe-pl__pulse-btns") as HTMLElement | null;
    if (head && !wrap) {
        wrap = document.createElement("div");
        wrap.className = "syfe-pl__pulse-btns";
        head.appendChild(wrap);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "b3-button b3-button--outline syfe-pl__pulsebtn";
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener("click", onClick);
    (wrap || head || sec).appendChild(btn);
    return btn;
}

function pulseCountText(added: number, modified: number, deleted: number, renamed: number): string {
    const parts: string[] = [];
    if (added) parts.push(`新增 ${added}`);
    if (modified) parts.push(`修改 ${modified}`);
    if (deleted) parts.push(`删除 ${deleted}`);
    if (renamed) parts.push(`重命名 ${renamed}`);
    return parts.length ? parts.join(" · ") : "无变化";
}

function pulseFileListHTML(paths: string[], attr: string, clickable = true, limit = 6): string {
    if (!paths.length) return "";
    const shown = paths.slice(0, limit);
    const rows = shown.map((p) => {
        const cls = `syfe-pl__pulse-filerow${clickable ? "" : " is-static"}`;
        const clickAttr = clickable ? ` data-${attr}="${escapeHTML(p)}"` : "";
        return `<div class="${cls}"${clickAttr} title="${escapeHTML(p)}">
            <span class="syfe-pl__pulse-filename">${escapeHTML(basename(p) || p)}</span>
            <span class="syfe-pl__pulse-filepath">${escapeHTML(dirname(p) || "")}</span>
        </div>`;
    }).join("");
    const more = paths.length > shown.length ? `<div class="syfe-pl__pulse-more">…还有 ${paths.length - shown.length} 个</div>` : "";
    return `<div class="syfe-pl__pulse-files">${rows}${more}</div>`;
}

function pulseRenameListHTML(renamed: Array<{from: string; to: string}>, limit = 6): string {
    if (!renamed.length) return "";
    const shown = renamed.slice(0, limit);
    const rows = shown.map((r) => `<div class="syfe-pl__pulse-filerow" data-renamed-to="${escapeHTML(r.to)}" title="${escapeHTML(r.from)} → ${escapeHTML(r.to)}">
        <span class="syfe-pl__pulse-filename">${escapeHTML(basename(r.to) || r.to)}</span>
        <span class="syfe-pl__pulse-filepath">${escapeHTML(basename(r.from) || r.from)} → ${escapeHTML(dirname(r.to) || "")}</span>
    </div>`).join("");
    const more = renamed.length > shown.length ? `<div class="syfe-pl__pulse-more">…还有 ${renamed.length - shown.length} 个</div>` : "";
    return `<div class="syfe-pl__pulse-files">${rows}${more}</div>`;
}

function buildTodayChangesSection(ctx: ViewCtx): HTMLElement {
    const sec = sectionShell("", "今日库变化", "");
    const body = sec.querySelector(".syfe-pl__secbody") as HTMLElement;
    let loading = false;

    const load = async (forceScan: boolean): Promise<void> => {
        if (loading) return;
        loading = true;
        if (sec.isConnected) {
            setSectionBody(sec, `<div class="syfe-pl__hintline">正在对比当前库与上次打点…</div>`);
        }
        try {
            const data = await loadVaultLog(ctx.plugin as any);
            if (!sec.isConnected) return;
            if (!data.latest || !Object.keys(data.latest.files || {}).length) {
                setSectionBody(sec, emptyState("还没有库基线快照", "点击右上角「记录快照」建立基线，之后这里会显示新增 / 修改 / 删除 / 重命名"));
                return;
            }
            let scan: TodayScanCache | null = (!forceScan && todayScanCache && Date.now() - todayScanCache.at < 12_000) ? todayScanCache : null;
            if (!scan) {
                const r = await scanVaultSignatures(data.settings.ignoreOfficeLocks !== false);
                scan = {at: Date.now(), files: r.files as Record<string, any>, truncated: r.truncated};
                todayScanCache = scan;
            }
            if (!sec.isConnected) return;
            const diff = diffSnapshots(data.latest.files as any, scan.files);
            const total = diff.added.length + diff.modified.length + diff.deleted.length + diff.renamed.length;
            const baseAt = data.latest.at || 0;
            const baseDay = baseAt ? dayKeyOf(baseAt) : "";
            const today = dayKeyOf(Date.now());
            const baseLabel = !baseAt
                ? "上次打点"
                : baseDay === today
                    ? `今天 ${formatVaultLogTime(baseAt).slice(11)} 最后打点`
                    : `${formatVaultLogTime(baseAt).slice(5)} 最后打点`;
            const chips = `
                <span class="syfe-pl__pulse-chip is-add">新增 <b>${diff.added.length}</b></span>
                <span class="syfe-pl__pulse-chip is-mod">修改 <b>${diff.modified.length}</b></span>
                <span class="syfe-pl__pulse-chip is-del">删除 <b>${diff.deleted.length}</b></span>
                <span class="syfe-pl__pulse-chip is-ren">重命名 <b>${diff.renamed.length}</b></span>`;
            let details = "";
            if (total > 0) {
                const blocks: string[] = [];
                if (diff.added.length) blocks.push(`<details class="syfe-pl__pulse-detail"><summary>新增 ${diff.added.length}</summary>${pulseFileListHTML(diff.added, "vault-path", true)}</details>`);
                if (diff.modified.length) blocks.push(`<details class="syfe-pl__pulse-detail"><summary>修改 ${diff.modified.length}</summary>${pulseFileListHTML(diff.modified, "vault-path", true)}</details>`);
                if (diff.deleted.length) blocks.push(`<details class="syfe-pl__pulse-detail"><summary>删除 ${diff.deleted.length}</summary>${pulseFileListHTML(diff.deleted, "vault-path", false)}</details>`);
                if (diff.renamed.length) blocks.push(`<details class="syfe-pl__pulse-detail"><summary>重命名 ${diff.renamed.length}</summary>${pulseRenameListHTML(diff.renamed)}</details>`);
                details = `<div class="syfe-pl__pulse-detailgrid">${blocks.join("")}</div>`;
            }
            setSectionBody(sec, `
                <div class="syfe-pl__pulse-summary">${chips}</div>
                <div class="syfe-pl__pulse-meta">此刻 vs ${escapeHTML(baseLabel)}${scan.truncated ? " · 扫描已达上限" : ""}${total === 0 ? " · 与基线一致，还没有新变化" : " · 点击分类展开明细"}</div>
                ${details}`);
        } catch (e) {
            if (sec.isConnected) {
                setSectionBody(sec, emptyState("读取库变化失败", String((e as Error)?.message || e)));
            }
        } finally {
            loading = false;
        }
    };

    pulseHeaderBtn(sec, "刷新", "重新扫描当前库并与上次打点比较", () => {
        todayScanCache = null;
        void load(true);
    });
    const snapBtn = pulseHeaderBtn(sec, "记录快照", "记录一次库快照", () => {
        void (async () => {
            snapBtn.disabled = true;
            snapBtn.textContent = "记录中…";
            try {
                const res = await recordVaultLog(ctx.plugin as any, "manual");
                const n = res.record.added.length + res.record.modified.length + res.record.deleted.length + res.record.renamed.length;
                showMessage(res.record.first ? "已建立库基线快照" : `已记录库快照：${n} 项变化`, 2600, "info");
                todayScanCache = null;
                if (sec.isConnected) renderToday(ctx);
            } catch (e) {
                showMessage(`记录库快照失败：${String((e as Error)?.message || e)}`, 3200, "error");
            } finally {
                snapBtn.disabled = false;
                snapBtn.textContent = "记录快照";
            }
        })();
    });

    body.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const fileEl = target.closest("[data-vault-path]") as HTMLElement | null;
        if (fileEl) {
            ev.preventDefault();
            const path = fileEl.dataset.vaultPath || "";
            if (path) openEntry(ctx.plugin as any, {kind: "file", path});
            return;
        }
        const renamed = target.closest("[data-renamed-to]") as HTMLElement | null;
        if (renamed) {
            const path = renamed.dataset.renamedTo || "";
            if (path) openEntry(ctx.plugin as any, {kind: "file", path});
        }
    });

    void load(false);
    return sec;
}

function vlogRecordRowHTML(r: VaultLogRecord, expanded: boolean): string {
    const counts = r.first
        ? "首次记录（仅建立基线）"
        : pulseCountText(r.added?.length || 0, r.modified?.length || 0, r.deleted?.length || 0, r.renamed?.length || 0);
    let expandedHTML = "";
    if (expanded) {
        const blocks: string[] = [];
        if (r.added?.length) blocks.push(`<div class="syfe-pl__pulse-group"><div class="syfe-pl__pulse-grouptitle">新增 ${r.added.length}</div>${pulseFileListHTML(r.added, "vlog-file", true, 8)}</div>`);
        if (r.modified?.length) blocks.push(`<div class="syfe-pl__pulse-group"><div class="syfe-pl__pulse-grouptitle">修改 ${r.modified.length}</div>${pulseFileListHTML(r.modified, "vlog-file", true, 8)}</div>`);
        if (r.deleted?.length) blocks.push(`<div class="syfe-pl__pulse-group"><div class="syfe-pl__pulse-grouptitle">删除 ${r.deleted.length}</div>${pulseFileListHTML(r.deleted, "vlog-file", false, 8)}</div>`);
        if (r.renamed?.length) blocks.push(`<div class="syfe-pl__pulse-group"><div class="syfe-pl__pulse-grouptitle">重命名 ${r.renamed.length}</div>${pulseRenameListHTML(r.renamed, 8)}</div>`);
        expandedHTML = `<div class="syfe-pl__pulse-expand">
            <div class="syfe-pl__pulse-meta">共扫描 ${r.total || 0} 个文件${r.trigger ? ` · ${triggerLabel(r.trigger)}` : ""}</div>
            ${blocks.length ? blocks.join("") : `<div class="syfe-pl__pulse-more">本次记录没有文件变化。</div>`}
        </div>`;
    }
    return `<div class="syfe-pl__pulse-item" data-vlog-id="${escapeHTML(r.id)}">
        <div class="syfe-pl__pulse-row" data-vlog-toggle="${escapeHTML(r.id)}">
            <span class="syfe-pl__pulse-chev">${expanded ? "▾" : "▸"}</span>
            <span class="syfe-pl__pulse-main">
                <span class="syfe-pl__pulse-name">${escapeHTML(formatVaultLogTime(r.at))} · ${escapeHTML(triggerLabel(r.trigger))}</span>
                <span class="syfe-pl__pulse-sub">${escapeHTML(counts)}${r.total ? ` · 共 ${r.total} 个文件` : ""}</span>
            </span>
        </div>
        ${expandedHTML}
    </div>`;
}

function buildVaultRecordsSection(ctx: ViewCtx): HTMLElement {
    const sec = sectionShell("", "库记录", "");
    const body = sec.querySelector(".syfe-pl__secbody") as HTMLElement;
    let data: VaultLogData | null = null;

    const renderList = (): void => {
        const listEl = body.querySelector("[data-role='vlog-list']") as HTMLElement | null;
        const hintEl = body.querySelector("[data-role='vlog-hint']") as HTMLElement | null;
        if (!listEl) return;
        if (!data) return;
        const all = (data.records || []).slice().sort((a, b) => b.at - a.at);
        const shown = vlogFilterDate ? all.filter((r) => dayKeyOf(r.at) === vlogFilterDate) : all;
        if (hintEl) {
            hintEl.textContent = `${all.length} 条记录${vlogFilterDate ? ` · ${vlogFilterDate} 有 ${shown.length} 条` : ""}`;
        }
        if (!shown.length) {
            listEl.innerHTML = vlogFilterDate
                ? emptyState(`${vlogFilterDate} 当天没有记录`, "点「全部」清除日期筛选")
                : emptyState("暂无库记录", "点击右上角「记录快照」生成第一条记录");
            return;
        }
        const listHTML = shown.slice(0, 10).map((r) => vlogRecordRowHTML(r, vlogExpandedId === r.id)).join("");
        const more = shown.length > 10 ? `<div class="syfe-pl__pulse-more">…还有 ${shown.length - 10} 条记录（点「全部记录」查看完整时间线）</div>` : "";
        listEl.innerHTML = `<div class="syfe-pl__pulse-list-inner">${listHTML}${more}</div>`;
    };

    body.innerHTML = `
        <div class="syfe-pl__pulse-toolbar">
            <label class="syfe-pl__pulse-filter">日期
                <input type="date" class="b3-text-field syfe-pl__pulse-date" data-role="vlog-date" value="${escapeHTML(vlogFilterDate)}" aria-label="按日期筛选库记录">
            </label>
            <button type="button" class="b3-button b3-button--text syfe-pl__pulseclearbtn" data-act="vlog-clear">全部</button>
            <span class="syfe-pl__pulse-hint" data-role="vlog-hint">加载中…</span>
        </div>
        <div class="syfe-pl__pulse-list" data-role="vlog-list"><div class="syfe-pl__hintline">正在读取库记录…</div></div>`;

    body.addEventListener("change", (ev) => {
        const input = ev.target as HTMLInputElement;
        if (input.dataset.role === "vlog-date") {
            vlogFilterDate = input.value.trim();
            renderList();
        }
    });
    body.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        if (target.closest("[data-act='vlog-clear']")) {
            vlogFilterDate = "";
            const input = body.querySelector("[data-role='vlog-date']") as HTMLInputElement | null;
            if (input) input.value = "";
            renderList();
            return;
        }
        const fileEl = target.closest("[data-vlog-file]") as HTMLElement | null;
        if (fileEl) {
            ev.preventDefault();
            ev.stopPropagation();
            const path = fileEl.dataset.vlogFile || "";
            if (path) openEntry(ctx.plugin as any, {kind: "file", path});
            return;
        }
        const renamed = target.closest("[data-renamed-to]") as HTMLElement | null;
        if (renamed) {
            ev.preventDefault();
            ev.stopPropagation();
            const path = renamed.dataset.renamedTo || "";
            if (path) openEntry(ctx.plugin as any, {kind: "file", path});
            return;
        }
        const toggle = target.closest("[data-vlog-toggle]") as HTMLElement | null;
        if (toggle) {
            const id = toggle.dataset.vlogToggle || "";
            vlogExpandedId = vlogExpandedId === id ? "" : id;
            renderList();
        }
    });

    const load = async (): Promise<void> => {
        try {
            data = await loadVaultLog(ctx.plugin as any);
            if (!sec.isConnected) return;
            renderList();
        } catch (e) {
            if (!sec.isConnected) return;
            const listEl = body.querySelector("[data-role='vlog-list']") as HTMLElement | null;
            if (listEl) listEl.innerHTML = emptyState("读取库记录失败", String((e as Error)?.message || e));
        }
    };

    pulseHeaderBtn(sec, "全部记录", "在库变更日志对话框查看完整时间线", () => {
        void openVaultLogDialog(ctx.plugin as any);
    });
    const snapBtn = pulseHeaderBtn(sec, "记录快照", "记录一次库快照", () => {
        void (async () => {
            snapBtn.disabled = true;
            snapBtn.textContent = "记录中…";
            try {
                const res = await recordVaultLog(ctx.plugin as any, "manual");
                const n = res.record.added.length + res.record.modified.length + res.record.deleted.length + res.record.renamed.length;
                showMessage(res.record.first ? "已建立库基线快照" : `已记录库快照：${n} 项变化`, 2600, "info");
                todayScanCache = null;
                data = res.data;
                if (sec.isConnected) renderToday(ctx);
            } catch (e) {
                showMessage(`记录库快照失败：${String((e as Error)?.message || e)}`, 3200, "error");
            } finally {
                snapBtn.disabled = false;
                snapBtn.textContent = "记录快照";
            }
        })();
    });

    void load();
    return sec;
}

function fmtGitWhen(raw: string): string {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) return String(raw || "").slice(0, 16);
    return fmtRecentTime(t);
}

function gitFilesHTML(files: string[]): string {
    if (!files.length) return `<div class="syfe-pl__pulse-more">没有文件变更（合并 / 空提交）。</div>`;
    const shown = files.slice(0, 20);
    const rows = shown.map((f) => `<div class="syfe-pl__pulse-filerow" data-git-file="${escapeHTML(f)}" title="查看该文件历史：${escapeHTML(f)}">
        <span class="syfe-pl__pulse-filename">${escapeHTML(basename(f) || f)}</span>
        <span class="syfe-pl__pulse-filepath">${escapeHTML(dirname(f) || "")}</span>
    </div>`).join("");
    const more = files.length > shown.length ? `<div class="syfe-pl__pulse-more">…还有 ${files.length - shown.length} 个文件</div>` : "";
    return `<div class="syfe-pl__pulse-files">${rows}${more}</div>`;
}

function buildGitHistorySection(ctx: ViewCtx): HTMLElement {
    const sec = sectionShell("", "Git 历史", "");
    const body = sec.querySelector(".syfe-pl__secbody") as HTMLElement;
    let entries: any[] = [];
    let root = "";
    let loading = false;
    const expanded = new Set<string>();
    const fileCache = new Map<string, string[]>();

    const render = (): void => {
        if (!sec.isConnected) return;
        if (!root) {
            setSectionBody(sec, emptyState("当前工作空间不在 Git 仓库中", "把工作空间纳入 Git 后，这里会显示最近提交与文件变更"));
            return;
        }
        if (!entries.length) {
            setSectionBody(sec, emptyState("暂无提交", `仓库：${basename(root) || root}`));
            return;
        }
        const rows = entries.map((c) => {
            const sha = String(c.sha || "");
            const open = expanded.has(sha);
            let files = "";
            if (open) {
                const cached = fileCache.get(sha);
                files = `<div class="syfe-pl__pulse-expand" data-git-files="${escapeHTML(sha)}">${cached ? gitFilesHTML(cached) : `<div class="syfe-pl__pulse-more">正在读取文件列表…</div>`}</div>`;
            }
            return `<div class="syfe-pl__pulse-item">
                <div class="syfe-pl__pulse-row" data-git-sha="${escapeHTML(sha)}" title="${escapeHTML(String(c.subject || ""))}">
                    <span class="syfe-pl__pulse-chev">${open ? "▾" : "▸"}</span>
                    <code class="syfe-pl__pulse-code">${escapeHTML(String(c.short || sha.slice(0, 7)))}</code>
                    <span class="syfe-pl__pulse-main">
                        <span class="syfe-pl__pulse-name">${escapeHTML(String(c.subject || "(无提交信息)"))}</span>
                        <span class="syfe-pl__pulse-sub">${escapeHTML(String(c.author || ""))} · ${escapeHTML(fmtGitWhen(String(c.date || "")))}</span>
                    </span>
                </div>
                ${files}
            </div>`;
        }).join("");
        setSectionBody(sec, `<div class="syfe-pl__pulse-meta">仓库：${escapeHTML(basename(root) || root)} · 最近 ${entries.length} 条提交 · 点击提交展开文件</div><div class="syfe-pl__pulse-list-inner">${rows}</div>`);
    };

    const loadFiles = async (sha: string): Promise<void> => {
        if (!root || !sha || fileCache.has(sha)) return;
        try {
            const files = await gitLocalCommitFiles(root, sha);
            fileCache.set(sha, files);
            if (!sec.isConnected) return;
            const box = body.querySelector(`[data-git-files="${sha}"]`) as HTMLElement | null;
            if (box && expanded.has(sha)) box.innerHTML = gitFilesHTML(files);
        } catch (e) {
            if (!sec.isConnected) return;
            const box = body.querySelector(`[data-git-files="${sha}"]`) as HTMLElement | null;
            if (box) box.innerHTML = `<div class="syfe-pl__pulse-more">读取文件列表失败：${escapeHTML(String((e as Error)?.message || e))}</div>`;
        }
    };

    const load = async (): Promise<void> => {
        if (loading) return;
        loading = true;
        setSectionBody(sec, `<div class="syfe-pl__hintline">正在读取 Git 历史…</div>`);
        try {
            let ws = "";
            try {
                ws = getWorkspacePath();
            } catch {
                ws = "";
            }
            root = todayGitRoot || (ws ? (await findRepoRoot(ws) || "") : "");
            if (root) todayGitRoot = root;
            if (!root) {
                render();
                return;
            }
            entries = await gitLocalLog(root, {limit: 10}).catch(() => []);
            if (sec.isConnected) render();
        } catch (e) {
            if (sec.isConnected) setSectionBody(sec, emptyState("读取 Git 历史失败", String((e as Error)?.message || e)));
        } finally {
            loading = false;
        }
    };

    body.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const fileEl = target.closest("[data-git-file]") as HTMLElement | null;
        if (fileEl) {
            ev.preventDefault();
            ev.stopPropagation();
            if (root) openGitLocalHistoryDialog(root, fileEl.dataset.gitFile || undefined);
            return;
        }
        const row = target.closest("[data-git-sha]") as HTMLElement | null;
        if (!row) return;
        const sha = row.dataset.gitSha || "";
        if (!sha) return;
        if (expanded.has(sha)) expanded.delete(sha);
        else expanded.add(sha);
        render();
        if (expanded.has(sha) && !fileCache.has(sha)) void loadFiles(sha);
    });

    pulseHeaderBtn(sec, "刷新", "重新读取 Git 历史", () => {
        todayGitRoot = "";
        void load();
    });
    pulseHeaderBtn(sec, "历史视图", "打开 Git 历史对话框", () => {
        if (root) openGitLocalHistoryDialog(root);
        else showMessage("当前工作空间不在 Git 仓库中", 2400, "info");
    });

    void load();
    return sec;
}

type TodaySaveDetailMode = "overall" | "folder";

interface TodaySaveTreeFile {
    path: string;
    versions: FileVersion[];
}

interface TodaySaveTreeDir {
    name: string;
    fullPath: string;
    dirs: Map<string, TodaySaveTreeDir>;
    files: TodaySaveTreeFile[];
}

// 今日页保存历史视图状态（参考 life HOME：列表 / 按文件夹、文件版本展开、目录折叠）
let todaySaveDetailMode: TodaySaveDetailMode = "overall";
const todaySaveExpandedFiles = new Set<string>();
const todaySaveCollapsedDirs = new Set<string>();

function fmtSaveWhen(ts: number): string {
    const d = new Date(Number(ts) || 0);
    if (Number.isNaN(d.getTime())) return "";
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function saveVersionKindLabel(kind?: FileVersion["kind"]): string {
    switch (kind) {
        case "manual": return "手动";
        case "autosave": return "自动快照";
        case "pre-restore": return "恢复前备份";
        case "write": return "写盘";
        case "write-pre": return "写盘前";
        default: return "保存前";
    }
}

function saveVersionDisplayName(v: FileVersion): string {
    return (v.label || "").trim() || saveVersionKindLabel(v.kind);
}

// 只读快照预览：与参考 life SnapshotPreviewModal 等价，内容直接来自本地版本记录。
function openTodaySnapshotPreview(path: string, version: FileVersion): void {
    try {
        const content = String(version.content ?? "");
        const dialog = new Dialog({
            title: `${path} · ${fmtSaveWhen(version.time)}`,
            width: "720px",
            height: "560px",
            content: `<div class="b3-dialog__content syfe-pl__snap-preview"><pre>${escapeHTML(content || "(空文件)")}</pre></div>`,
        });
        dialog.element.classList.add("syfe-pl__snap-dialog");
    } catch (e) {
        showMessage(`读取历史版本失败:${String((e as Error)?.message || e).slice(0, 80)}`, 3000, "error");
    }
}

function buildTodaySaveTree(files: TodaySaveTreeFile[]): TodaySaveTreeDir {
    const root: TodaySaveTreeDir = {name: "", fullPath: "", dirs: new Map(), files: []};
    for (const file of files) {
        const segs = file.path.replace(/\\/g, "/").split("/").filter(Boolean);
        segs.pop();
        let node = root;
        for (const seg of segs) {
            let next = node.dirs.get(seg);
            if (!next) {
                next = {
                    name: seg,
                    fullPath: node.fullPath ? `${node.fullPath}/${seg}` : seg,
                    dirs: new Map(),
                    files: [],
                };
                node.dirs.set(seg, next);
            }
            node = next;
        }
        node.files.push(file);
    }
    return root;
}

function countTodaySaveTreeFiles(node: TodaySaveTreeDir): number {
    let n = node.files.length;
    for (const child of node.dirs.values()) n += countTodaySaveTreeFiles(child);
    return n;
}

function todaySaveFileRowHTML(file: TodaySaveTreeFile, depth: number): string {
    const expanded = todaySaveExpandedFiles.has(file.path);
    const lastAt = file.versions[0]?.time || 0;
    const pad = 6 + depth * 14;
    const row = `<div class="syfe-pl__save-row is-file${expanded ? " is-expanded" : ""}" data-save-file="${escapeHTML(file.path)}" data-save-depth="${depth}" style="padding-left:${pad}px" title="${escapeHTML(file.path)}（点击展开版本，双击打开完整历史）">
        <span class="syfe-pl__save-chev">${expanded ? "▾" : "▸"}</span>
        <span class="syfe-pl__save-name">${escapeHTML(basename(file.path) || file.path)}</span>
        <span class="syfe-pl__save-meta">${file.versions.length} 版本 · ${escapeHTML(fmtSaveWhen(lastAt))}</span>
    </div>`;
    if (!expanded) return row;
    const snaps = file.versions.slice(0, 10).map((v) => `<div class="syfe-pl__save-row is-snap" data-save-version-path="${escapeHTML(file.path)}" data-save-version-time="${Number(v.time) || 0}" title="点击预览该历史版本">
        <span class="syfe-pl__save-name">${escapeHTML(saveVersionDisplayName(v))}${v.favorite ? " ★" : ""}</span>
        <span class="syfe-pl__save-meta">${escapeHTML(fmtSaveWhen(v.time))} · ${String(v.content ?? "").length} 字</span>
    </div>`).join("");
    const more = file.versions.length > 10 ? `<div class="syfe-pl__pulse-more">…还有 ${file.versions.length - 10} 个版本</div>` : "";
    return `${row}<div class="syfe-pl__save-files" style="margin-left:${24 + depth * 14}px">${snaps}${more}</div>`;
}

function todaySaveTreeHTML(node: TodaySaveTreeDir, depth: number): string {
    let html = "";
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const dir of dirs) {
        const collapsed = todaySaveCollapsedDirs.has(dir.fullPath);
        const pad = 6 + depth * 14;
        html += `<div class="syfe-pl__save-row is-dir" data-save-dir="${escapeHTML(dir.fullPath)}" style="padding-left:${pad}px" title="${escapeHTML(dir.fullPath)}">
            <span class="syfe-pl__save-chev">${collapsed ? "▸" : "▾"}</span>
            <span class="syfe-pl__save-name">${escapeHTML(dir.name)}</span>
            <span class="syfe-pl__save-meta">${countTodaySaveTreeFiles(dir)} 个文件</span>
        </div>`;
        if (!collapsed) html += todaySaveTreeHTML(dir, depth + 1);
    }
    const files = [...node.files].sort((a, b) => (basename(a.path) || a.path).localeCompare(basename(b.path) || b.path));
    for (const file of files) html += todaySaveFileRowHTML(file, depth);
    return html;
}

function buildSaveHistorySection(ctx: ViewCtx): HTMLElement {
    const stats = getVersionStats();
    const sec = sectionShell("", "保存历史", stats.files ? `${stats.files} 个文件 · ${stats.versions} 个版本` : "");
    const body = sec.querySelector(".syfe-pl__secbody") as HTMLElement;
    const paths = getVersionedPaths();
    if (!paths.length) {
        setSectionBody(sec, emptyState("还没有保存历史", "编辑并保存文件后会自动生成版本；右键文件也可手动保存版本"));
    } else {
        const allFiles: TodaySaveTreeFile[] = paths.map((p) => ({path: p, versions: getVersions(p)}));
        const modeRow = `<div class="syfe-pl__save-modes">
            <button type="button" class="syfe-pl__save-modebtn${todaySaveDetailMode === "overall" ? " is-active" : ""}" data-save-mode="overall">列表</button>
            <button type="button" class="syfe-pl__save-modebtn${todaySaveDetailMode === "folder" ? " is-active" : ""}" data-save-mode="folder">按文件夹</button>
        </div>`;
        let listHTML = "";
        if (todaySaveDetailMode === "overall") {
            // 列表模式只看最近 10 个文件；按文件夹模式查看全部
            const shownFiles = allFiles.slice(0, 10);
            listHTML = shownFiles.map((f) => todaySaveFileRowHTML(f, 0)).join("");
            if (allFiles.length > shownFiles.length) {
                listHTML += `<div class="syfe-pl__pulse-more">…还有 ${allFiles.length - shownFiles.length} 个文件（切到「按文件夹」查看全部）</div>`;
            }
        } else {
            listHTML = todaySaveTreeHTML(buildTodaySaveTree(allFiles), 0);
        }
        setSectionBody(sec, `${modeRow}<div class="syfe-pl__save-list" data-save-mode-active="${todaySaveDetailMode}">${listHTML}</div>`);
    }

    body.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const modeBtn = target.closest("[data-save-mode]") as HTMLElement | null;
        if (modeBtn) {
            const mode = modeBtn.dataset.saveMode === "folder" ? "folder" : "overall";
            if (todaySaveDetailMode !== mode) {
                todaySaveDetailMode = mode;
                renderToday(ctx);
            }
            return;
        }
        const dirRow = target.closest("[data-save-dir]") as HTMLElement | null;
        if (dirRow) {
            const dir = dirRow.dataset.saveDir || "";
            if (dir) {
                if (todaySaveCollapsedDirs.has(dir)) todaySaveCollapsedDirs.delete(dir);
                else todaySaveCollapsedDirs.add(dir);
                renderToday(ctx);
            }
            return;
        }
        const verRow = target.closest("[data-save-version-path]") as HTMLElement | null;
        if (verRow) {
            ev.preventDefault();
            ev.stopPropagation();
            const path = verRow.dataset.saveVersionPath || "";
            const when = Number(verRow.dataset.saveVersionTime || 0);
            const version = path ? getVersions(path).find((v) => Number(v.time) === when) : undefined;
            if (path && version) openTodaySnapshotPreview(path, version);
            else showMessage("读取历史版本失败:版本已不存在", 2600, "error");
            return;
        }
        const fileRow = target.closest("[data-save-file]") as HTMLElement | null;
        if (fileRow) {
            const path = fileRow.dataset.saveFile || "";
            if (!path) return;
            if (todaySaveExpandedFiles.has(path)) todaySaveExpandedFiles.delete(path);
            else todaySaveExpandedFiles.add(path);
            renderToday(ctx);
        }
    });
    body.addEventListener("dblclick", (ev) => {
        const fileRow = (ev.target as HTMLElement).closest("[data-save-file]") as HTMLElement | null;
        if (!fileRow) return;
        const path = fileRow.dataset.saveFile || "";
        if (path) {
            ev.preventDefault();
            ev.stopPropagation();
            showVersionHistory(ctx.plugin as any, path);
        }
    });

    pulseHeaderBtn(sec, "刷新", "重新读取本地保存历史", () => renderToday(ctx));
    pulseHeaderBtn(sec, "全部历史", "打开本地版本历史（全部文件）", () => {
        openLocalVersionHistoryPanel(ctx.plugin as any, "", true);
    });
    pulseHeaderBtn(sec, "云端历史", "OneDrive / 百度同步空间：在挂载面板右键文件 →「云端历史版本」", () => {
        const revealed = revealMountTreePanelForCloudHistory();
        showMessage(
            revealed
                ? "在挂载面板右键 OneDrive / 百度网盘文件 →「云端历史版本」。"
                : "请先打开「虚拟文档树」挂载面板，再右键 OneDrive / 百度网盘文件 →「云端历史版本」。",
            4200,
            "info",
        );
    });
    return sec;
}

/** 参考 life HOME「云端历史」按钮：切到 virtual-tree 的挂载面板（不可见则点 dock 图标）。 */
function revealMountTreePanelForCloudHistory(): boolean {
    const panel = document.querySelector(".syfe-mtree-dock") as HTMLElement | null;
    const visible = !!panel && panel.getClientRects().length > 0;
    if (visible) return true;
    const dockItem = document.querySelector(`.dock__item[data-type$="${MOUNT_TREE_DOCK_TYPE}"]`) as HTMLElement | null;
    if (!dockItem) return false;
    dockItem.click();
    return true;
}
/** Dock 用:只要今天习惯那一小片 */
export function renderTodayHabitsOnly(ctx: ViewCtx): void {
    const today = todayKey();
    const habits = getHabits(false).filter(h => isHabitScheduled(h, today));
    ctx.container.innerHTML = habits.length
        ? habits.map(h => todayHabitHTML(h, today)).join("")
        : `<div class="syfe-pl__hintline">今天没有排班的习惯</div>`;
}
