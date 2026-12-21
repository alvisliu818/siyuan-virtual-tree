// planner 的唯一数据源:内存缓存 + 单文件 planner.json 持久化。
//
// 惯例同 src/start-page.ts / src/tags/tag-store.ts:
//  - loadData/saveData 异步 → 内存缓存兜住同步渲染,改动后防抖落盘;
//  - 所有写操作都经过 mutate(),它统一负责「改内存 → 落盘 → 广播」三件事,
//    避免某处忘了发事件导致 Dock 与 Tab 显示不一致(两个视图共享同一份数据,最容易出这种 bug)。
//
// 不做的两件事:
//  - 不做跨窗口实时同步(思源多窗口各自加载插件实例,最后写入者胜;这是个人面板可接受的行为)
//  - 不做向思源文档的导出/导入(2026-10-19 决策:数据留在插件侧)
import {normalizeTodaySectionOrder} from "./today-sections";
import {
    ActiveTaskTimer,
    ActiveWorkoutTimer,
    BankCard,
    BankCardKind,
    BankCardSettings,
    BankFeeCycle,
    BudgetPlanCategory,
    BudgetPlanSavings,
    Checkin,
    Countdown,
    createDefaultBankCardSettings,
    createDefaultData,
    createDefaultFitnessData,
    createDefaultGoogleTasksSyncState,
    createDefaultNutritionData,
    createDefaultSavingsBuckets,
    createDefaultStudiesData,
    createDefaultWeightData,
    DEFAULT_MEAL_PLANS,
    DEFAULT_INCOME_CATEGORIES,
    EMERGENCY_FUND_ID,
    DEFAULT_NUTRITION_TARGETS,
    ExerciseKind,
    FinanceData,
    FinanceEntry,
    FinanceExpenseCategory,
    FinanceIncomeMode,
    FinanceIncomeSource,
    FinanceKind,
    FitnessData,
    FitnessExercise,
    FitnessSplit,
    FocusSession,
    Goal,
    GoogleTasksBaseline,
    GoogleTasksPendingDelete,
    GoogleTasksSyncState,
    Habit,
    INBOX_LIST_ID,
    KanbanBoard,
    KanbanBoardFilters,
    KanbanColumnDef,
    MealItem,
    MealLog,
    MonthBudgetPlan,
    newId,
    NotificationLogEntry,
    NutritionData,
    NutritionTargets,
    PlannerData,
    PlannerSettings,
    Project,
    RecurRule,
    RecurringItem,
    SavingsBucket,
    StudiesData,
    StudyCard,
    StudyColumn,
    StudyTopic,
    Subtask,
    Task,
    TaskList,
    TaskMailLink,
    TaskStatus,
    TaskWebLink,
    TimeBlock,
    TimeBlockOrigin,
    TimeBlockStatus,
    TimeCycleBlock,
    TimeCyclePlan,
    TimeDayPlan,
    TimeFlowLog,
    TimeFlowResult,
    TimeFlowState,
    TimeLog,
    TimeManagementData,
    TimeWeekBlock,
    createDefaultTimeManagementData,
    WeightData,
    WeightEntry,
    WeightGoal,
    WorkoutExerciseLog,
    WorkoutSession,
} from "./types";
import {addDays, addYears, diffDays, isValidKey, todayKey, weekdayOf} from "./dates";
import {normalizeClockCities, normalizeCountdownPresets} from "./clock";
import {
    cycleInfoForDate,
    pickNextPendingBlock,
    sortBlocksByStart,
    slotMinutes,
    normalizeClock,
    parseClock,
    TIME_COLORS,
    weekBlocksForWeekday,
    weekDateKeys,
} from "./time-management";
import {
    bankCardActiveDue,
    bankDailyPlanLine,
    buildBankSwipePlan,
    nextAnnualFeeDate,
    nextMonthlyDue,
    nextMonthlyDueAfter,
    normalizeMonthDay,
    rollBankCardCycles,
} from "./bank-cards";

import {STORAGE_KEY} from "./constants";
import {newTaskLinkId, sanitizeTaskMailLinks, sanitizeTaskWebLinks} from "./task-links";


// 顺手把 Inbox 清单 id 透出去 —— 它是「待办」的同义词,视图层到处要用,
// 不该让每个视图都回头去 types 里再引一次。
export {INBOX_LIST_ID} from "./types";

/** 数据变化(Dock / Tab 都监听它重绘) */
export const PLANNER_CHANGED_EVENT = "syfe:planner-changed";

/** 面板最小化的插件接口(便于单测与复用) */
export interface IPlannerPlugin {
    name: string;
    loadData(storageName: string): Promise<any>;
    saveData(storageName: string, content: any): Promise<any>;
}

let cached: PlannerData = createDefaultData();
let loaded = false;
let pluginRef: IPlannerPlugin | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/** 最近一次我们自己写入的时间戳(用于指出"这次变更是我发的") */
let lastWriteAt = 0;

// ==== 落盘 ====

function emitChanged(detail?: any): void {
    window.dispatchEvent(new CustomEvent(PLANNER_CHANGED_EVENT, {detail}));
}

async function writeNow(p: IPlannerPlugin): Promise<void> {
    try {
        lastWriteAt = Date.now();
        await p.saveData(STORAGE_KEY, cached);
    } catch (e) {
        console.error("[planner] 保存失败:", e);
    }
}

/** 立即落盘(卸载/关窗前调用) */
export function flushPlanner(): void {
    if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
    }
    if (pluginRef) void writeNow(pluginRef);
}

function schedulePersist(): void {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
        flushTimer = null;
        if (pluginRef) void writeNow(pluginRef);
    }, 400);
}

/**
 * 只落盘、不广播。
 * 计时器每 500ms 要更新一下自己的状态,tick 走的是独立的 TIMER_TICK_EVENT;
 * 若这里也发 PLANNER_CHANGED_EVENT,列表/热力图会跟着每半秒重绘一次。
 */
export function persistQuietly(): void {
    schedulePersist();
}

/**
 * 记录"某提醒键在某天已发过"。只落盘不广播 —— 提醒状态变化不需要重绘界面。
 * notified 里超过 7 天的条目顺手清掉,防止无限增长。
 */
export function markNotified(key: string, day: string): void {
    cached.notified[key] = day;
    const cutoff = addDays(day, -7);
    for (const k of Object.keys(cached.notified)) {
        if (cached.notified[k] < cutoff) delete cached.notified[k];
    }
    schedulePersist();
}

function sanitizeNotified(raw: any): Record<string, string> {
    const out: Record<string, string> = {};
    if (raw && typeof raw === "object") {
        for (const k of Object.keys(raw)) {
            if (typeof k === "string" && isValidKey(raw[k])) out[k] = raw[k];
        }
    }
    return out;
}

function sanitizeNotificationHistory(raw: any): NotificationLogEntry[] {
    if (!Array.isArray(raw)) return [];
    const out: NotificationLogEntry[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const title = String(item.title || "").trim();
        if (!title) continue;
        out.push({
            id: typeof item.id === "string" && item.id ? item.id : newId("ntf"),
            at: num(item.at, Date.now()),
            title: title.slice(0, 120),
            body: String(item.body || "").slice(0, 300),
            ok: item.ok !== false,
            source: String(item.source || "系统通知").slice(0, 30),
            detail: item.detail ? String(item.detail).slice(0, 120) : undefined,
        });
        if (out.length >= 100) break;
    }
    return out;
}

/**
 * 记录一条系统通知历史（最多 100 条，只落盘不广播，避免提醒触发时重绘界面）。
 * 供设置页「通知历史与诊断」查看。
 */
export function recordNotificationHistory(entry: {title: string; body?: string; ok: boolean; source?: string; detail?: string}): void {
    const title = String(entry.title || "").trim();
    if (!title) return;
    const item: NotificationLogEntry = {
        id: newId("ntf"),
        at: Date.now(),
        title: title.slice(0, 120),
        body: String(entry.body || "").slice(0, 300),
        ok: !!entry.ok,
        source: String(entry.source || "系统通知").slice(0, 30),
        detail: entry.detail ? String(entry.detail).slice(0, 120) : undefined,
    };
    cached.notificationHistory.unshift(item);
    if (cached.notificationHistory.length > 100) cached.notificationHistory.length = 100;
    schedulePersist();
}

export function clearNotificationHistory(): void {
    cached.notificationHistory = [];
    schedulePersist();
}

/** 所有写操作的唯一入口 */
function mutate<T>(fn: () => T, detail?: any): T {
    const r = fn();
    schedulePersist();
    emitChanged(detail);
    return r;
}

// ==== 载入与清洗 ====

function num(v: any, dflt: number): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : dflt;
}

function str(v: any, dflt = ""): string {
    return typeof v === "string" ? v : dflt;
}

function bool(v: any, dflt = false): boolean {
    return typeof v === "boolean" ? v : dflt;
}

function cleanFinanceFolder(v: any): string {
    return String(v ?? "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .replace(/^data(\/|$)/i, "")
        .split("/")
        .map(seg => seg.trim())
        .filter(seg => seg && seg !== "." && seg !== "..")
        .join("/")
        .slice(0, 240);
}

function sanitizeHabit(h: any): Habit | null {
    if (!h || typeof h !== "object") return null;
    const id = str(h.id);
    if (!id) return null;
    const startDate = isValidKey(h.startDate) ? h.startDate : todayKey();
    const freq: Habit["freq"] = h.kind === "quit"
        ? "daily"
        : (h.freq === "weekly" || h.freq === "perweek" || h.freq === "monthly" ? h.freq : "daily");
    const perWeekRaw = Math.round(num(h.perWeek, 3));
    return {
        id,
        name: str(h.name, "未命名习惯"),
        kind: h.kind === "quit" ? "quit" : "do",
        icon: str(h.icon, "⭐"),
        color: str(h.color, "#4c8bff"),
        freq,
        days: Array.isArray(h.days) ? h.days.filter((x: any) => Number.isFinite(Number(x))).map(Number) : [],
        perWeek: freq === "perweek" ? Math.max(1, Math.min(7, Number.isFinite(perWeekRaw) ? perWeekRaw : 3)) : undefined,
        target: Math.max(1, Math.round(num(h.target, 1))),
        unit: str(h.unit, "次"),
        startDate,
        endDate: isValidKey(h.endDate) ? h.endDate : undefined,
        remindAt: /^\d{2}:\d{2}$/.test(h.remindAt) ? h.remindAt : undefined,
    archived: bool(h.archived),
        note: str(h.note),
        skips: sanitizeHabitSkips(h.skips),
        goalId: typeof h.goalId === "string" ? h.goalId : undefined,
        order: num(h.order, 0),
        createdAt: num(h.createdAt, Date.now()),
    };
}

function sanitizeHabitSkips(raw: any): Record<string, boolean> | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const out: Record<string, boolean> = {};
    for (const [day, value] of Object.entries(raw)) {
        if (value === true && isValidKey(day)) out[day] = true;
    }
    return Object.keys(out).length ? out : undefined;
}

function sanitizeGoal(g: any): Goal | null {
    if (!g || typeof g !== "object") return null;
    const id = str(g.id);
    if (!id) return null;
    return {
        id,
        title: str(g.title, "未命名目标"),
        desc: str(g.desc),
        color: str(g.color, "#3f8ed0"),
        icon: str(g.icon, "🎯"),
        targetValue: Math.max(1, num(g.targetValue, 100)),
        unit: str(g.unit, "%"),
        manualValue: num(g.manualValue, 0),
        source: ["manual", "tasks", "habits", "checkins"].includes(g.source) ? g.source : "manual",
        due: isValidKey(g.due) ? g.due : undefined,
        status: ["active", "done", "archived"].includes(g.status) ? g.status : "active",
        order: num(g.order, 0),
        createdAt: num(g.createdAt, Date.now()),
    };
}

function sanitizeTask(t: any): Task | null {
    if (!t || typeof t !== "object") return null;
    const id = str(t.id);
    if (!id) return null;
    return {
        id,
        title: str(t.title, "未命名任务"),
        note: str(t.note),
        status: (["todo", "doing", "done"].includes(t.status) ? t.status : "todo") as TaskStatus,
        doneAt: Number.isFinite(Number(t.doneAt)) ? Number(t.doneAt) : undefined,
        due: isValidKey(t.due) ? t.due : undefined,
        dueTime: /^\d{2}:\d{2}$/.test(t.dueTime) ? t.dueTime : undefined,
        deadline: isValidKey(t.deadline) ? t.deadline : undefined,
        deadlineTime: /^\d{2}:\d{2}$/.test(t.deadlineTime) ? t.deadlineTime : undefined,
        priority: ([0, 1, 2, 3].includes(Number(t.priority)) ? Number(t.priority) : 0) as Task["priority"],
        listId: str(t.listId, INBOX_LIST_ID),
        goalId: typeof t.goalId === "string" ? t.goalId : undefined,
        habitId: typeof t.habitId === "string" ? t.habitId : undefined,
        tags: Array.isArray(t.tags) ? t.tags.filter((x: any) => typeof x === "string") : [],
        subtasks: Array.isArray(t.subtasks) ? t.subtasks
            .filter((s: any) => s && typeof s.id === "string")
            .map((s: any) => ({id: s.id, title: str(s.title, ""), done: bool(s.done)})) : [],
        mailLinks: sanitizeTaskMailLinks(t.mailLinks),
        webLinks: sanitizeTaskWebLinks(t.webLinks),
        estimatePomodoros: Number.isFinite(Number(t.estimatePomodoros)) ? Number(t.estimatePomodoros) : undefined,
        donePomodoros: Number.isFinite(Number(t.donePomodoros)) ? Number(t.donePomodoros) : undefined,
        spentSec: Math.max(0, num(t.spentSec, 0)),
        projectId: typeof t.projectId === "string" && t.projectId ? t.projectId : undefined,
        scheduledTime: /^\d{2}:\d{2}$/.test(t.scheduledTime) ? t.scheduledTime : undefined,
        endTime: /^\d{2}:\d{2}$/.test(t.endTime) ? t.endTime : undefined,
        estimatedMinutes: Number.isFinite(Number(t.estimatedMinutes)) && Number(t.estimatedMinutes) > 0 ? Math.round(Number(t.estimatedMinutes)) : undefined,
        recur: t.recur && Number.isFinite(Number(t.recur.every)) && ["day", "week", "month", "year"].includes(t.recur.unit)
            ? {
                every: Math.max(1, Math.round(Number(t.recur.every))),
                unit: t.recur.unit,
                weekdays: Array.isArray(t.recur.weekdays)
                    ? Array.from(new Set<number>(t.recur.weekdays.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6))).sort((a, b) => a - b)
                    : undefined,
                from: t.recur.from === "done" ? "done" : "due",
                until: typeof t.recur.until === "string" && isValidKey(t.recur.until) ? t.recur.until : undefined,
            }
            : undefined,
        dependsOn: Array.isArray(t.dependsOn)
            ? Array.from(new Set<string>(t.dependsOn.filter((x: any) => typeof x === "string" && x))).filter((x: string) => x !== id)
            : undefined,
        remindAt: /^\d{2}:\d{2}$/.test(t.remindAt) ? t.remindAt : undefined,
        remindBefore: Number.isFinite(Number(t.remindBefore)) && Number(t.remindBefore) > 0 ? Math.min(7 * 24 * 60, Math.round(Number(t.remindBefore))) : undefined,
        isWorkTask: bool(t.isWorkTask) || undefined,
        paymentType: bool(t.isWorkTask) ? (t.paymentType === "day" ? "day" : "hour") : undefined,
        rate: bool(t.isWorkTask) && Number.isFinite(Number(t.rate)) && Number(t.rate) > 0 ? Number(t.rate) : undefined,
        overtimeStart: bool(t.isWorkTask) && Number.isFinite(Number(t.overtimeStart)) && Number(t.overtimeStart) > 0 ? Number(t.overtimeStart) : undefined,
        overtimeMultiplier: bool(t.isWorkTask) && Number.isFinite(Number(t.overtimeMultiplier)) && Number(t.overtimeMultiplier) > 1 ? Number(t.overtimeMultiplier) : undefined,
        kanbanColumnId: typeof t.kanbanColumnId === "string" && t.kanbanColumnId ? t.kanbanColumnId : undefined,
        carriedOverFrom: isValidKey(t.carriedOverFrom) ? t.carriedOverFrom : undefined,
        googleId: typeof t.googleId === "string" && t.googleId ? t.googleId : undefined,
        googleList: typeof t.googleList === "string" && t.googleList ? t.googleList : undefined,
        googleOrphaned: bool(t.googleOrphaned) || undefined,
        order: num(t.order, 0),
        createdAt: num(t.createdAt, Date.now()),
        updatedAt: num(t.updatedAt, Number(t.createdAt) || Date.now()),
    };
}

function sanitizeProject(p: any): Project | null {
    if (!p || typeof p !== "object") return null;
    const id = str(p.id);
    if (!id) return null;
    return {
        id,
        name: str(p.name, "未命名项目").slice(0, 60) || "未命名项目",
        color: str(p.color, "#4c8bff"),
        icon: str(p.icon, "📁").slice(0, 8) || "📁",
        archived: bool(p.archived),
        order: num(p.order, 0),
        createdAt: num(p.createdAt, Date.now()),
    };
}

function sanitizeKanbanBoard(raw: any): KanbanBoard | null {
    if (!raw || typeof raw !== "object") return null;
    const id = str(raw.id);
    if (!id || id === "default") return null;
    const seenCols = new Set<string>();
    const columns: KanbanColumnDef[] = [];
    if (Array.isArray(raw.columns)) {
        for (const c of raw.columns) {
            if (!c || typeof c !== "object") continue;
            let cid = str(c.id);
            if (!cid || seenCols.has(cid)) cid = newId("kcol");
            seenCols.add(cid);
            const statuses = Array.isArray(c.statuses)
                ? Array.from(new Set<string>(c.statuses.filter((x: any) => ["todo", "doing", "done"].includes(x)))) as TaskStatus[]
                : [];
            columns.push({
                id: cid,
                title: str(c.title).slice(0, 40),
                icon: str(c.icon, "📋").slice(0, 8) || "📋",
                color: str(c.color, "#4c8bff"),
                statuses,
                autoStartTimer: c.autoStartTimer !== false,
            });
        }
    }
    if (!columns.length) return null;
    let filters: KanbanBoardFilters | undefined;
    if (raw.filters && typeof raw.filters === "object") {
        const f = raw.filters;
        filters = {};
        if (typeof f.listId === "string") filters.listId = f.listId;
        if (typeof f.projectId === "string") filters.projectId = f.projectId;
        if (["open", "all", "done"].includes(f.status)) filters.status = f.status;
        if ([0, 2, 3].includes(Number(f.priority))) filters.priority = Number(f.priority);
        if (typeof f.goalId === "string" && f.goalId) filters.goalId = f.goalId;
    }
    return {
        id,
        name: str(raw.name, "自定义看板").slice(0, 40) || "自定义看板",
        icon: str(raw.icon, "🗂").slice(0, 8) || "🗂",
        columns,
        filters,
        order: num(raw.order, 0),
        createdAt: num(raw.createdAt, Date.now()),
    };
}

function sanitizeKanbanBoards(raw: any): KanbanBoard[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: KanbanBoard[] = [];
    for (const b of raw) {
        const board = sanitizeKanbanBoard(b);
        if (!board || seen.has(board.id)) continue;
        seen.add(board.id);
        out.push(board);
    }
    return normalizeOrder(out);
}

function sanitizeTimeLog(l: any): TimeLog | null {
    if (!l || typeof l !== "object") return null;
    const id = str(l.id);
    if (!id) return null;
    const startTime = num(l.startTime, Date.now());
    const endTime = num(l.endTime, startTime);
    const duration = Math.max(0, Math.round(num(l.duration, Math.max(0, (endTime - startTime) / 1000))));
    return {
        id,
        taskId: str(l.taskId),
        taskTitle: str(l.taskTitle, "任务").slice(0, 200),
        projectId: typeof l.projectId === "string" && l.projectId ? l.projectId : undefined,
        startTime,
        endTime,
        duration,
        date: isValidKey(l.date) ? l.date : todayKey(),
    };
}

function sanitizeWeightData(raw: any): WeightData {
    const out = createDefaultWeightData();
    if (!raw || typeof raw !== "object") return out;
    if (Array.isArray(raw.entries)) {
        for (const e of raw.entries) {
            if (!e || typeof e !== "object") continue;
            const weight = Math.round(num(e.weight, 0) * 100) / 100;
            if (!(weight > 0 && weight < 1000) || !isValidKey(e.date)) continue;
            out.entries.push({
                id: typeof e.id === "string" && e.id ? e.id : newId("wt"),
                date: e.date,
                weight,
                note: str(e.note).slice(0, 200) || undefined,
                updatedAt: num(e.updatedAt, Date.now()),
            });
        }
    }
    if (raw.goal && typeof raw.goal === "object") {
        const sw = Number(raw.goal.startWeight);
        const tw = Number(raw.goal.targetWeight);
        out.goal.startWeight = Number.isFinite(sw) && sw > 0 && sw < 1000 ? Math.round(sw * 100) / 100 : null;
        out.goal.targetWeight = Number.isFinite(tw) && tw > 0 && tw < 1000 ? Math.round(tw * 100) / 100 : null;
    }
    return out;
}

function sanitizeActiveTaskTimer(raw: any): ActiveTaskTimer | null {
    if (!raw || typeof raw !== "object") return null;
    const taskId = str(raw.taskId);
    const startedAt = num(raw.startedAt, 0);
    if (!taskId || !(startedAt > 0)) return null;
    return {taskId, startedAt};
}

function sanitizeList(l: any): TaskList | null {
    if (!l || typeof l !== "object") return null;
    const id = str(l.id);
    if (!id) return null;
    return {
        id,
        name: str(l.name, "清单"),
        color: str(l.color, "#8a7c6b"),
        icon: str(l.icon, "📋"),
        builtin: id === INBOX_LIST_ID ? true : bool(l.builtin),
        order: num(l.order, 0),
    };
}

function sanitizeCountdown(c: any): Countdown | null {
    if (!c || typeof c !== "object") return null;
    const id = str(c.id);
    if (!id) return null;
    if (!isValidKey(c.date)) return null;   // 日期不合法的倒数日没有意义,直接丢弃
    return {
        id,
        title: str(c.title, "未命名"),
        date: c.date,
        time: /^\d{2}:\d{2}$/.test(c.time) ? c.time : undefined,
        kind: c.kind === "since" ? "since" : "until",
        repeatYearly: bool(c.repeatYearly),
        color: str(c.color, "#8257c9"),
        icon: str(c.icon, "📅"),
        note: str(c.note),
        pinned: bool(c.pinned),
        order: num(c.order, 0),
    };
}

function sanitizeSession(s: any): FocusSession | null {
    if (!s || typeof s !== "object") return null;
    const id = str(s.id);
    if (!id) return null;
    return {
        id,
        mode: ["pomodoro", "stopwatch", "countdown"].includes(s.mode) ? s.mode : "pomodoro",
        phase: ["focus", "short", "long"].includes(s.phase) ? s.phase : undefined,
        seconds: Math.max(0, num(s.seconds, 0)),
        taskId: typeof s.taskId === "string" ? s.taskId : undefined,
        habitId: typeof s.habitId === "string" ? s.habitId : undefined,
        startedAt: num(s.startedAt, Date.now()),
        endedAt: num(s.endedAt, Date.now()),
        dateKey: isValidKey(s.dateKey) ? s.dateKey : todayKey(),
    };
}

function sanitizeCheckins(raw: any): PlannerData["checkins"] {
    const out: PlannerData["checkins"] = {};
    if (!raw || typeof raw !== "object") return out;
    for (const hid of Object.keys(raw)) {
        const byDate = raw[hid];
        if (!byDate || typeof byDate !== "object") continue;
        const cleaned: Record<string, Checkin> = {};
        for (const day of Object.keys(byDate)) {
            if (!isValidKey(day)) continue;
            const v = byDate[day];
            if (!v || typeof v !== "object") continue;
            cleaned[day] = {
                count: Math.max(0, Math.round(num(v.count, 0))),
                note: typeof v.note === "string" ? v.note : undefined,
                at: num(v.at, Date.now()),
            };
        }
        if (Object.keys(cleaned).length) out[hid] = cleaned;
    }
    return out;
}

/** 把磁盘数据洗成可信结构;任何坏字段都退回默认而不是抛错(损坏文件也要能加载) */
function sanitizeBudgetPlan(raw: any): MonthBudgetPlan {
    const plan: MonthBudgetPlan = {income: 0, categories: [], savings: [], rules: [], updatedAt: 0};
    if (!raw || typeof raw !== "object") return plan;
    plan.income = Math.round(Math.max(0, num(raw.income, 0)) * 100) / 100;
    const seenCat = new Set<string>();
    if (Array.isArray(raw.categories)) {
        for (const c of raw.categories) {
            if (!c || typeof c !== "object") continue;
            let id = typeof c.id === "string" && c.id ? c.id.slice(0, 60) : newId("bpc");
            if (seenCat.has(id)) id = newId("bpc");
            seenCat.add(id);
            const name = String(c.name || "").trim().slice(0, 40) || "未命名分类";
            const amount = Math.round(Math.max(0, num(c.amount, 0)) * 100) / 100;
            plan.categories.push({
                id, name,
                icon: String(c.icon || "📦").trim().slice(0, 8) || "📦",
                amount,
                order: plan.categories.length,
            });
            if (plan.categories.length >= 60) break;
        }
    }
    const seenSav = new Set<string>();
    if (Array.isArray(raw.savings)) {
        for (const s of raw.savings) {
            if (!s || typeof s !== "object") continue;
            let id = typeof s.id === "string" && s.id ? s.id.slice(0, 60) : newId("bps");
            if (seenSav.has(id)) id = newId("bps");
            seenSav.add(id);
            plan.savings.push({
                id,
                name: String(s.name || "").trim().slice(0, 40) || "未命名储蓄",
                icon: String(s.icon || "🏦").trim().slice(0, 8) || "🏦",
                amount: Math.round(Math.max(0, num(s.amount, 0)) * 100) / 100,
                percent: Math.min(100, Math.max(0, Math.round(num(s.percent, 0) * 100) / 100)),
                order: plan.savings.length,
            });
            if (plan.savings.length >= 30) break;
        }
    }
    if (Array.isArray(raw.rules)) {
        for (const r of raw.rules) {
            const text = String(r || "").trim().slice(0, 160);
            if (text) plan.rules.push(text);
            if (plan.rules.length >= 20) break;
        }
    }
    plan.updatedAt = num(raw.updatedAt, 0);
    return plan;
}

function sanitizeBankCard(raw: any): BankCard | null {
    if (!raw || typeof raw !== "object") return null;
    const kind: BankCardKind = raw.kind === "debit" ? "debit" : "credit";
    const bankName = String(raw.bankName || "").trim().slice(0, 40) || "我的银行";
    const cardName = String(raw.cardName || "").trim().slice(0, 40) || "未命名卡片";
    const id = typeof raw.id === "string" && raw.id ? raw.id.slice(0, 60) : newId("bc");
    const card: BankCard = {
        id, kind, bankName, cardName,
        note: typeof raw.note === "string" ? raw.note.slice(0, 200) : "",
        currentRequired: 0, currentDone: 0, nextRequired: 0, nextDone: 0,
        createdAt: num(raw.createdAt, Date.now()),
        updatedAt: num(raw.updatedAt, Date.now()),
    };
    const cleanInt = (v: any, min: number, max: number, dflt: number): number => {
        const n = Math.round(num(v, dflt));
        return Math.max(min, Math.min(max, n));
    };
    if (kind === "credit") {
        if (raw.billDay !== undefined && raw.billDay !== null && raw.billDay !== "") {
            card.billDay = cleanInt(raw.billDay, 1, 31, 10);
        }
        if (raw.repaymentDay !== undefined && raw.repaymentDay !== null && raw.repaymentDay !== "") {
            card.repaymentDay = cleanInt(raw.repaymentDay, 1, 31, 20);
            card.nextRepaymentDue = typeof raw.nextRepaymentDue === "string" && isValidKey(raw.nextRepaymentDue)
                ? raw.nextRepaymentDue
                : nextMonthlyDue(todayKey(), card.repaymentDay);
        }
        card.repaymentLeadDays = cleanInt(raw.repaymentLeadDays, 0, 60, 3);
        if (typeof raw.lastRepaymentDate === "string" && isValidKey(raw.lastRepaymentDate)) {
            card.lastRepaymentDate = raw.lastRepaymentDate;
        }
        const feeAmount = num(raw.annualFeeAmount, 0);
        if (feeAmount > 0) card.annualFeeAmount = Math.round(feeAmount * 100) / 100;
        const monthDay = normalizeMonthDay(String(raw.annualFeeMonthDay || ""));
        if (monthDay) {
            card.annualFeeMonthDay = monthDay;
            const fallbackCur = nextAnnualFeeDate(todayKey(), monthDay);
            card.currentCycleDue = typeof raw.currentCycleDue === "string" && isValidKey(raw.currentCycleDue)
                ? raw.currentCycleDue : fallbackCur;
            card.nextCycleDue = typeof raw.nextCycleDue === "string" && isValidKey(raw.nextCycleDue)
                && raw.nextCycleDue > (card.currentCycleDue as string)
                ? raw.nextCycleDue : addYears(card.currentCycleDue as string, 1);
        }
        card.currentRequired = cleanInt(raw.currentRequired, 0, 999, 0);
        card.currentDone = cleanInt(raw.currentDone, 0, card.currentRequired, 0);
        card.nextRequired = cleanInt(raw.nextRequired, 0, 999, 0);
        card.nextDone = cleanInt(raw.nextDone, 0, card.nextRequired, 0);
        if (typeof raw.repaymentTaskId === "string" && raw.repaymentTaskId) {
            card.repaymentTaskId = raw.repaymentTaskId.slice(0, 60);
        }
    } else {
        card.activityIntervalDays = cleanInt(raw.activityIntervalDays, 1, 3650, 90);
        if (typeof raw.lastActiveDate === "string" && isValidKey(raw.lastActiveDate)) {
            card.lastActiveDate = raw.lastActiveDate;
            card.nextActiveDue = typeof raw.nextActiveDue === "string" && isValidKey(raw.nextActiveDue)
                ? raw.nextActiveDue
                : addDays(raw.lastActiveDate, card.activityIntervalDays);
        } else {
            card.lastActiveDate = todayKey();
            card.nextActiveDue = typeof raw.nextActiveDue === "string" && isValidKey(raw.nextActiveDue)
                ? raw.nextActiveDue
                : addDays(todayKey(), card.activityIntervalDays);
        }
        card.activityAction = String(raw.activityAction || "").trim().slice(0, 160)
            || "发生 1 笔主动交易（消费 / 转账 / 缴费）";
        card.managementFeeNote = typeof raw.managementFeeNote === "string" ? raw.managementFeeNote.slice(0, 240) : "";
        if (typeof raw.activityTaskId === "string" && raw.activityTaskId) {
            card.activityTaskId = raw.activityTaskId.slice(0, 60);
        }
    }
    return card;
}

function sanitizeBankSettings(raw: any): BankCardSettings {
    const out = createDefaultBankCardSettings();
    if (!raw || typeof raw !== "object") return out;
    out.dailySwipeLimit = Math.max(1, Math.min(99, Math.round(num(raw.dailySwipeLimit, out.dailySwipeLimit))));
    out.reminderLeadDays = Math.max(0, Math.min(365, Math.round(num(raw.reminderLeadDays, out.reminderLeadDays))));
    if (typeof raw.planStartDate === "string" && isValidKey(raw.planStartDate)) out.planStartDate = raw.planStartDate;
    if (typeof raw.taskListId === "string" && raw.taskListId) out.taskListId = raw.taskListId.slice(0, 60);
    if (typeof raw.masterTaskId === "string" && raw.masterTaskId) out.masterTaskId = raw.masterTaskId.slice(0, 60);
    return out;
}

function sanitizeFinance(raw: any): FinanceData {
    const out: FinanceData = {
        version: 1, entries: [], budgets: {}, startingBalance: 0,
        buckets: createDefaultSavingsBuckets(), recurring: [], incomeModes: {}, manualIncome: {},
        manualIncomeSources: [], incomeCategories: [], expenseCategories: [], budgetPlans: {},
        bankCards: [], bankSettings: createDefaultBankCardSettings(),
    };
    if (!raw || typeof raw !== "object") return out;
    const entries: FinanceEntry[] = [];
    if (Array.isArray(raw.entries)) {
        for (const e of raw.entries) {
            if (!e || typeof e !== "object") continue;
            const amount = Math.abs(num(e.amount, 0));
            if (!Number.isFinite(amount) || amount <= 0) continue;
            entries.push({
                id: typeof e.id === "string" && e.id ? e.id : newId("fin"),
                kind: e.kind === "income" ? "income" : "expense",
                amount: Math.round(amount * 100) / 100,
                category: typeof e.category === "string" && e.category.trim() ? e.category.trim().slice(0, 30) : "其他",
                note: typeof e.note === "string" ? e.note.slice(0, 200) : "",
                date: isValidKey(e.date) ? e.date : todayKey(),
                createdAt: num(e.createdAt, Date.now()),
            });
        }
    }
    out.entries = entries;
    if (raw.budgets && typeof raw.budgets === "object") {
        for (const k of Object.keys(raw.budgets)) {
            if (!/^\d{4}-\d{2}$/.test(k)) continue;
            const v = num(raw.budgets[k], 0);
            if (v > 0) out.budgets[k] = Math.round(v * 100) / 100;
        }
    }
    out.startingBalance = Math.round(num(raw.startingBalance, 0) * 100) / 100;
    const buckets: SavingsBucket[] = [];
    if (Array.isArray(raw.buckets)) {
        for (const b of raw.buckets) {
            if (!b || typeof b !== "object") continue;
            const id = typeof b.id === "string" && b.id ? b.id.slice(0, 60) : newId("sb");
            if (id === EMERGENCY_FUND_ID || buckets.some(x => x.id === id)) continue;
            const name = String(b.name || "").trim().slice(0, 40);
            if (!name) continue;
            const bucket: SavingsBucket = {id, name, kind: "custom", log: {}};
            const goal = num(b.goal, 0);
            if (goal > 0) bucket.goal = Math.round(goal * 100) / 100;
            if (b.log && typeof b.log === "object") {
                for (const k of Object.keys(b.log)) {
                    if (!isValidKey(k)) continue;
                    const v = Math.round(num(b.log[k], 0) * 100) / 100;
                    if (v !== 0) bucket.log[k] = v;
                }
            }
            buckets.push(bucket);
        }
    }
    const rawReserve = Array.isArray(raw.buckets) ? raw.buckets.find((x: any) => x && x.id === EMERGENCY_FUND_ID) : null;
    const reserve: SavingsBucket = {id: EMERGENCY_FUND_ID, name: "应急基金", kind: "reserve", log: {}};
    if (rawReserve && typeof rawReserve === "object") {
        const goal = num(rawReserve.goal, 0);
        if (goal > 0) reserve.goal = Math.round(goal * 100) / 100;
        if (rawReserve.log && typeof rawReserve.log === "object") {
            for (const k of Object.keys(rawReserve.log)) {
                if (!isValidKey(k)) continue;
                const v = Math.round(num(rawReserve.log[k], 0) * 100) / 100;
                if (v !== 0) reserve.log[k] = v;
            }
        }
    }
    out.buckets = [reserve, ...buckets];
    if (Array.isArray(raw.recurring)) {
        const weekdays = new Set(["0", "1", "2", "3", "4", "5", "6"]);
        for (const r of raw.recurring) {
            if (!r || typeof r !== "object") continue;
            const amount = Math.round(Math.abs(num(r.amount, 0)) * 100) / 100;
            if (!(amount > 0)) continue;
            const freq: RecurringItem["freq"] = r.freq === "weekly" ? "weekly" : "monthly";
            const item: RecurringItem = {
                id: typeof r.id === "string" && r.id ? r.id : newId("rec"),
                kind: r.type === "income" || r.kind === "income" ? "income" : "expense",
                category: String(r.category || "").trim().slice(0, 30) || "其他",
                amount,
                note: typeof r.note === "string" ? r.note.slice(0, 200) : "",
                freq,
            };
            if (freq === "monthly") item.day = Math.min(28, Math.max(1, Math.round(num(r.day, 1))));
            else item.weekday = weekdays.has(String(r.weekday)) ? Number(r.weekday) : 1;
            out.recurring.push(item);
        }
    }
    if (raw.incomeModes && typeof raw.incomeModes === "object") {
        for (const k of Object.keys(raw.incomeModes)) {
            if (!/^\d{4}-\d{2}$/.test(k)) continue;
            const m = raw.incomeModes[k];
            if (m === "plan" || m === "fact" || m === "manual") out.incomeModes[k] = m;
        }
    }
    if (raw.manualIncome && typeof raw.manualIncome === "object") {
        for (const k of Object.keys(raw.manualIncome)) {
            if (!/^\d{4}-\d{2}$/.test(k)) continue;
            const v = num(raw.manualIncome[k], NaN);
            if (Number.isFinite(v) && v >= 0) out.manualIncome[k] = Math.round(v * 100) / 100;
        }
    }
    const seenSource = new Set<string>();
    if (Array.isArray(raw.manualIncomeSources)) {
        for (const s of raw.manualIncomeSources) {
            if (!s || typeof s !== "object") continue;
            let id = typeof s.id === "string" && s.id ? s.id.slice(0, 60) : newId("fis");
            if (seenSource.has(id)) id = newId("fis");
            seenSource.add(id);
            const amount = Math.round(Math.abs(num(s.amount, 0)) * 100) / 100;
            if (!(amount > 0)) continue;
            const name = String(s.name || "").trim().slice(0, 60);
            if (!name) continue;
            out.manualIncomeSources.push({
                id, name, amount,
                date: isValidKey(s.date) ? s.date : todayKey(),
                category: String(s.category || "").trim().slice(0, 30) || "其他",
                createdAt: num(s.createdAt, Date.now()),
            });
            if (out.manualIncomeSources.length >= 500) break;
        }
    }
    const hasIncomeCategories = Array.isArray(raw.incomeCategories);
    const cats: string[] = [];
    if (hasIncomeCategories) {
        for (const c of raw.incomeCategories) {
            const name = String(c || "").trim().slice(0, 30);
            if (name && !cats.includes(name)) cats.push(name);
            if (cats.length >= 30) break;
        }
    }
    // 旧数据缺字段 / 空数组时补默认分类；用户删空后刷新也会回到默认集合，与界面兜底一致
    out.incomeCategories = cats.length ? cats : DEFAULT_INCOME_CATEGORIES.slice();
    if (Array.isArray(raw.expenseCategories)) {
        const seenNames = new Set<string>();
        for (const c of raw.expenseCategories) {
            if (!c || typeof c !== "object") continue;
            const name = String(c.name || "").trim().slice(0, 30);
            if (!name || seenNames.has(name)) continue;
            seenNames.add(name);
            out.expenseCategories.push({
                id: typeof c.id === "string" && c.id ? c.id.slice(0, 60) : newId("fec"),
                name,
                icon: String(c.icon || "📦").trim().slice(0, 8) || "📦",
                keywords: Array.isArray(c.keywords)
                    ? Array.from(new Set(c.keywords.map((k: any) => String(k || "").trim().toLowerCase()).filter(Boolean))).slice(0, 30) as string[]
                    : [name.toLowerCase()],
                createdAt: num(c.createdAt, Date.now()),
            });
            if (out.expenseCategories.length >= 50) break;
        }
    }
    if (raw.budgetPlans && typeof raw.budgetPlans === "object") {
        for (const k of Object.keys(raw.budgetPlans)) {
            if (!/^\d{4}-\d{2}$/.test(k)) continue;
            out.budgetPlans[k] = sanitizeBudgetPlan(raw.budgetPlans[k]);
        }
    }
    const seenCards = new Set<string>();
    if (Array.isArray(raw.bankCards)) {
        for (const c of raw.bankCards) {
            const card = sanitizeBankCard(c);
            if (!card) continue;
            let cid = card.id;
            if (seenCards.has(cid)) cid = newId("bc");
            seenCards.add(cid);
            card.id = cid;
            out.bankCards.push(card);
            if (out.bankCards.length >= 200) break;
        }
    }
    out.bankSettings = sanitizeBankSettings(raw.bankSettings);
    return out;
}

function sanitizeFitness(raw: any): FitnessData {
    const out = createDefaultFitnessData();
    if (!raw || typeof raw !== "object") return out;
    if (Array.isArray(raw.splits)) {
        const splits: FitnessSplit[] = [];
        for (const s of raw.splits) {
            if (!s || typeof s !== "object") continue;
            const id = String(s.id || "").trim().slice(0, 12);
            const name = String(s.name || "").trim().slice(0, 40);
            if (!id || !name || splits.some(x => x.id === id)) continue;
            splits.push({id, name});
        }
        if (splits.length) out.splits = splits;
    }
    const splitIds = new Set(out.splits.map(s => s.id));
    if (Array.isArray(raw.exercises)) {
        for (const e of raw.exercises) {
            if (!e || typeof e !== "object") continue;
            const name = String(e.name || "").trim().slice(0, 60);
            if (!name) continue;
            const split = splitIds.has(String(e.split)) ? String(e.split) : out.splits[0].id;
            const kind: ExerciseKind = e.kind === "cardio" ? "cardio" : "strength";
            const exercise: FitnessExercise = {
                id: typeof e.id === "string" && e.id ? e.id : newId("fx"),
                name,
                split,
                kind,
                sets: String(e.sets || "3x10").trim().slice(0, 20) || "3x10",
                weight: Math.max(0, Math.round(num(e.weight, 0) * 10) / 10),
            };
            const td = num(e.targetDistance, 0);
            if (td > 0) exercise.targetDistance = Math.round(td * 100) / 100;
            const tt = num(e.targetDuration, 0);
            if (tt > 0) exercise.targetDuration = Math.round(tt);
            out.exercises.push(exercise);
        }
    }
    if (Array.isArray(raw.workouts)) {
        for (const w of raw.workouts) {
            if (!w || typeof w !== "object" || !isValidKey(w.date)) continue;
            const exercises: WorkoutExerciseLog[] = [];
            if (Array.isArray(w.exercises)) {
                for (const we of w.exercises) {
                    if (!we || typeof we !== "object") continue;
                    const name = String(we.exercise || "").trim().slice(0, 60);
                    if (!name) continue;
                    const kind: ExerciseKind = we.kind === "cardio" ? "cardio" : "strength";
                    const item: WorkoutExerciseLog = {exercise: name, kind};
                    const weight = num(we.weight, 0);
                    if (weight > 0) item.weight = Math.round(weight * 10) / 10;
                    if (typeof we.sets === "string" && we.sets.trim()) item.sets = we.sets.trim().slice(0, 20);
                    const distance = num(we.distance, 0);
                    if (distance > 0) item.distance = Math.round(distance * 100) / 100;
                    const duration = num(we.duration, 0);
                    if (duration > 0) item.duration = Math.round(duration);
                    if (typeof we.feel === "string" && we.feel.trim()) item.feel = we.feel.trim().slice(0, 40);
                    exercises.push(item);
                }
            }
            out.workouts.push({
                id: typeof w.id === "string" && w.id ? w.id : newId("wk"),
                date: w.date,
                split: splitIds.has(String(w.split)) ? String(w.split) : out.splits[0].id,
                duration: Math.max(0, Math.round(num(w.duration, 0))),
                exercises,
                note: typeof w.note === "string" ? w.note.slice(0, 200) : "",
                createdAt: num(w.createdAt, Date.now()),
            });
        }
    }
    if (raw.activeWorkoutTimer && typeof raw.activeWorkoutTimer === "object") {
        const wt = raw.activeWorkoutTimer;
        const split = splitIds.has(String(wt.split)) ? String(wt.split) : out.splits[0].id;
        const startedAt = num(wt.startedAt, Date.now());
        const accumulatedSec = Math.max(0, Math.round(num(wt.accumulatedSec, 0)));
        out.activeWorkoutTimer = {
            split,
            startedAt: startedAt > 0 ? startedAt : Date.now(),
            accumulatedSec,
            paused: bool(wt.paused),
        };
    } else {
        out.activeWorkoutTimer = null;
    }
    return out;
}

function sanitizeMealItem(raw: any): MealItem | null {
    if (!raw || typeof raw !== "object") return null;
    const name = String(raw.name || "").trim().slice(0, 60);
    if (!name) return null;
    const qty = Math.max(0, Math.round(num(raw.qty, 0)));
    const cal = Math.max(0, Math.round(num(raw.cal, 0)));
    const item: MealItem = {name, qty, cal};
    const protein = num(raw.protein, 0);
    if (protein > 0) item.protein = Math.round(protein * 10) / 10;
    const carbs = num(raw.carbs, 0);
    if (carbs > 0) item.carbs = Math.round(carbs * 10) / 10;
    return item;
}

function sanitizeNutrition(raw: any): NutritionData {
    const out = createDefaultNutritionData();
    if (!raw || typeof raw !== "object") return out;
    const rawPlans = Array.isArray(raw.plans) ? raw.plans : [];
    out.plans = DEFAULT_MEAL_PLANS.map(base => {
        const saved = rawPlans.find((p: any) => p && p.id === base.id);
        const items = saved && Array.isArray(saved.items)
            ? saved.items.map(sanitizeMealItem).filter(Boolean) as MealItem[]
            : [];
        return {...base, items};
    });
    const mealIds = new Set(out.plans.map(p => p.id));
    if (Array.isArray(raw.logs)) {
        for (const l of raw.logs) {
            if (!l || typeof l !== "object" || !isValidKey(l.date)) continue;
            const mealId = mealIds.has(String(l.mealId)) ? String(l.mealId) : out.plans[0].id;
            const items = Array.isArray(l.items) ? l.items.map(sanitizeMealItem).filter(Boolean) as MealItem[] : [];
            if (!items.length) continue;
            out.logs.push({
                id: typeof l.id === "string" && l.id ? l.id : newId("ml"),
                date: l.date,
                mealId,
                items,
                createdAt: num(l.createdAt, Date.now()),
            });
        }
    }
    if (raw.water && typeof raw.water === "object") {
        for (const k of Object.keys(raw.water)) {
            if (!isValidKey(k)) continue;
            const v = num(raw.water[k], 0);
            if (v > 0) out.water[k] = Math.round(v);
        }
    }
    if (raw.targets && typeof raw.targets === "object") {
        out.targets = {
            calories: Math.max(200, Math.round(num(raw.targets.calories, DEFAULT_NUTRITION_TARGETS.calories))),
            protein: Math.max(0, Math.round(num(raw.targets.protein, DEFAULT_NUTRITION_TARGETS.protein))),
            carbs: Math.max(0, Math.round(num(raw.targets.carbs, DEFAULT_NUTRITION_TARGETS.carbs))),
            waterMl: Math.max(250, Math.round(num(raw.targets.waterMl, DEFAULT_NUTRITION_TARGETS.waterMl))),
        };
    }
    return out;
}

function sanitizeStudies(raw: any): StudiesData {
    const out = createDefaultStudiesData();
    if (!raw || typeof raw !== "object") return out;
    if (Array.isArray(raw.columns)) {
        const cols: StudyColumn[] = [];
        for (const c of raw.columns) {
            if (!c || typeof c !== "object") continue;
            const id = String(c.id || "").trim().slice(0, 30);
            if (!id || cols.some(x => x.id === id)) continue;
            const name = String(c.name || "").trim().slice(0, 40) || id;
            cols.push({id, name});
        }
        if (cols.length) out.columns = cols;
    }
    const colIds = new Set(out.columns.map(c => c.id));
    if (Array.isArray(raw.topics)) {
        for (const t of raw.topics) {
            if (!t || typeof t !== "object") continue;
            const name = String(t.name || "").trim().slice(0, 40);
            if (!name || out.topics.some(x => x.name === name)) continue;
            out.topics.push({
                id: String(t.id || name.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, 40) || newId("st"),
                name,
                emoji: String(t.emoji || "📚").trim().slice(0, 8) || "📚",
            });
        }
    }
    if (Array.isArray(raw.cards)) {
        for (const c of raw.cards) {
            if (!c || typeof c !== "object") continue;
            const title = String(c.title || "").trim().slice(0, 120);
            if (!title) continue;
            const status = colIds.has(String(c.status)) ? String(c.status) : out.columns[0].id;
            out.cards.push({
                id: typeof c.id === "string" && c.id ? c.id : newId("sc"),
                title,
                topic: String(c.topic || "General").trim().slice(0, 40) || "General",
                subtopic: String(c.subtopic || "").trim().slice(0, 60),
                status,
                url: String(c.url || "").trim().slice(0, 500),
                date: isValidKey(c.date) ? c.date : todayKey(),
                modified: num(c.modified, Date.now()),
                order: num(c.order, 0),
            });
        }
    }
    return out;
}

function sanitizeGoogleTasksSync(raw: any): GoogleTasksSyncState {
    const def = createDefaultGoogleTasksSyncState();
    if (!raw || typeof raw !== "object") return def;
    const baselines: Record<string, GoogleTasksBaseline> = {};
    if (raw.baselines && typeof raw.baselines === "object") {
        for (const [id, b] of Object.entries(raw.baselines)) {
            if (!id || !b || typeof b !== "object") continue;
            const src = b as any;
            baselines[id] = {
                title: str(src.title),
                status: src.status === "completed" ? "completed" : "needsAction",
                due: normalizeYmdKey(src.due),
                notes: typeof src.notes === "string" ? src.notes : "",
            };
        }
    }
    const pendingDeletes: GoogleTasksPendingDelete[] = [];
    if (Array.isArray(raw.pendingDeletes)) {
        for (const item of raw.pendingDeletes) {
            if (item && typeof item.id === "string" && item.id) {
                pendingDeletes.push({id: item.id, list: typeof item.list === "string" ? item.list : ""});
            }
        }
    }
    const listMap: Record<string, string> = {};
    if (raw.listMap && typeof raw.listMap === "object") {
        for (const [k, v] of Object.entries(raw.listMap)) {
            if (k && typeof v === "string" && v) listMap[k] = v;
        }
    }
    const ignoredLists = Array.isArray(raw.ignoredLists)
        ? Array.from(new Set<string>(raw.ignoredLists.filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim())))
        : [];
    return {
        baselines,
        pendingDeletes,
        listMap,
        ignoredLists,
        lastSyncAt: Number.isFinite(Number(raw.lastSyncAt)) && Number(raw.lastSyncAt) > 0 ? Number(raw.lastSyncAt) : undefined,
        lastSummary: typeof raw.lastSummary === "string" ? raw.lastSummary.slice(0, 500) : undefined,
    };
}

function normalizeYmdKey(v: any): string {
    const s = String(v || "").trim();
    if (!s) return "";
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : "";
}

function sanitizeTimeManagement(raw: any): TimeManagementData {
    const out = createDefaultTimeManagementData();
    if (!raw || typeof raw !== "object") return out;
    out.autoFlow = raw.autoFlow !== false;
    const colorAt = (v: any, idx: number) => {
        const s = typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v.trim()) ? v.trim() : "";
        return s || TIME_COLORS[idx % TIME_COLORS.length];
    };
    const cleanTitle = (v: any, fallback: string) => (typeof v === "string" ? v.trim().slice(0, 120) : "") || fallback;
    const cleanNote = (v: any) => typeof v === "string" ? v.trim().slice(0, 500) : "";
    const cleanTaskId = (v: any) => typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : undefined;

    // 日计划
    if (raw.dayPlans && typeof raw.dayPlans === "object") {
        for (const [dk, planRaw] of Object.entries(raw.dayPlans)) {
            if (!isValidKey(dk) || !planRaw || typeof planRaw !== "object") continue;
            const pr = planRaw as any;
            const blocks: TimeBlock[] = [];
            const seen = new Set<string>();
            const arr = Array.isArray(pr.blocks) ? pr.blocks : [];
            for (let i = 0; i < arr.length && i < 400; i++) {
                const b = arr[i];
                if (!b || typeof b !== "object") continue;
                const id = typeof b.id === "string" && b.id.trim() ? b.id.trim().slice(0, 80) : newId("tb");
                if (seen.has(id)) continue;
                seen.add(id);
                const start = normalizeClock(b.start, i % 2 === 0 ? "09:00" : "10:00");
                const end = normalizeClock(b.end, "10:00");
                const statusArr: TimeBlockStatus[] = ["pending", "doing", "done", "skipped"];
                const status = statusArr.includes(b.status) ? b.status : "pending";
                const originArr: TimeBlockOrigin[] = ["manual", "week", "cycle"];
                const origin = originArr.includes(b.origin) ? b.origin : "manual";
                blocks.push({
                    id,
                    title: cleanTitle(b.title, "未命名时间段"),
                    note: cleanNote(b.note),
                    color: colorAt(b.color, i),
                    start,
                    end,
                    taskId: cleanTaskId(b.taskId),
                    flowNext: b.flowNext !== false,
                    origin,
                    originId: typeof b.originId === "string" && b.originId ? b.originId.slice(0, 100) : undefined,
                    status,
                    startedAt: Number.isFinite(Number(b.startedAt)) && Number(b.startedAt) > 0 ? Number(b.startedAt) : undefined,
                    completedAt: Number.isFinite(Number(b.completedAt)) && Number(b.completedAt) > 0 ? Number(b.completedAt) : undefined,
                });
            }
            out.dayPlans[dk] = {
                date: dk,
                blocks,
                note: cleanNote(pr.note) || undefined,
                updatedAt: num(pr.updatedAt, Date.now()),
            };
        }
    }

    // 周计划模板
    if (Array.isArray(raw.weekBlocks)) {
        const seen = new Set<string>();
        for (let i = 0; i < raw.weekBlocks.length && i < 400; i++) {
            const b = raw.weekBlocks[i];
            if (!b || typeof b !== "object") continue;
            const id = typeof b.id === "string" && b.id.trim() ? b.id.trim().slice(0, 80) : newId("wk");
            if (seen.has(id)) continue;
            seen.add(id);
            const wds = Array.isArray(b.weekdays)
                ? Array.from(new Set<number>(b.weekdays.map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6)))
                : [];
            if (!wds.length) continue;
            wds.sort((a, b2) => a - b2);
            out.weekBlocks.push({
                id,
                weekdays: wds,
                title: cleanTitle(b.title, "未命名周计划"),
                note: cleanNote(b.note),
                color: colorAt(b.color, i),
                start: normalizeClock(b.start, "09:00"),
                end: normalizeClock(b.end, "10:00"),
                taskId: cleanTaskId(b.taskId),
                flowNext: b.flowNext !== false,
            });
        }
    }

    // 周期计划
    if (Array.isArray(raw.cycles)) {
        const seenPlan = new Set<string>();
        let pc = 0;
        for (const cp of raw.cycles) {
            if (!cp || typeof cp !== "object") continue;
            const id = typeof cp.id === "string" && cp.id.trim() ? cp.id.trim().slice(0, 80) : newId("cy");
            if (seenPlan.has(id)) continue;
            seenPlan.add(id);
            const periodDays = Math.min(366, Math.max(1, Math.round(num(cp.periodDays, 30))));
            const blocks: TimeCycleBlock[] = [];
            const seenBlk = new Set<string>();
            const arr = Array.isArray(cp.blocks) ? cp.blocks : [];
            for (let i = 0; i < arr.length && i < 500; i++) {
                const b = arr[i];
                if (!b || typeof b !== "object") continue;
                const bid = typeof b.id === "string" && b.id.trim() ? b.id.trim().slice(0, 80) : newId("cb");
                if (seenBlk.has(bid)) continue;
                seenBlk.add(bid);
                const di = Math.min(periodDays, Math.max(1, Math.round(num(b.dayIndex, 1))));
                blocks.push({
                    id: bid,
                    dayIndex: di,
                    title: cleanTitle(b.title, "未命名周期安排"),
                    note: cleanNote(b.note),
                    color: colorAt(b.color, i),
                    start: normalizeClock(b.start, "09:00"),
                    end: normalizeClock(b.end, "10:00"),
                    taskId: cleanTaskId(b.taskId),
                    flowNext: b.flowNext !== false,
                });
            }
            out.cycles.push({
                id,
                name: cleanTitle(cp.name, "未命名周期计划"),
                icon: typeof cp.icon === "string" && cp.icon.trim() ? cp.icon.trim().slice(0, 8) : "🔁",
                color: colorAt(cp.color, pc),
                periodDays,
                startDate: isValidKey(cp.startDate) ? cp.startDate : todayKey(),
                blocks,
                note: cleanNote(cp.note),
                archived: !!cp.archived,
                order: num(cp.order, pc),
                createdAt: num(cp.createdAt, Date.now()),
            });
            pc++;
        }
        out.cycles = normalizeOrder(out.cycles);
    }

    // 流动记录
    if (Array.isArray(raw.flowLogs)) {
        const arr = raw.flowLogs.slice(-1000);
        for (let i = 0; i < arr.length; i++) {
            const l = arr[i];
            if (!l || typeof l !== "object") continue;
            const startedAt = num(l.startedAt, 0);
            const endedAt = num(l.endedAt, startedAt);
            if (!(startedAt > 0)) continue;
            const results: TimeFlowResult[] = ["done", "skipped", "stopped"];
            const result = results.includes(l.result) ? l.result : "done";
            out.flowLogs.push({
                id: typeof l.id === "string" && l.id ? l.id : newId("tf"),
                date: isValidKey(l.date) ? l.date : todayKey(),
                blockId: typeof l.blockId === "string" && l.blockId ? l.blockId : undefined,
                title: cleanTitle(l.title, "时间段"),
                color: colorAt(l.color, i),
                startedAt,
                endedAt: Math.max(startedAt, endedAt),
                plannedSec: Math.max(0, Math.round(num(l.plannedSec, 0))),
                durationSec: Math.max(0, Math.round(num(l.durationSec, Math.max(0, (endedAt - startedAt) / 1000)))),
                result,
                auto: l.auto === true || undefined,
            });
        }
    }

    // 正在进行的流转：必须能在 dayPlans 中找到对应块，否则丢弃
    if (raw.flow && typeof raw.flow === "object") {
        const f = raw.flow as any;
        const date = isValidKey(f.date) ? f.date : "";
        const blockId = typeof f.blockId === "string" ? f.blockId : "";
        const plan = date ? out.dayPlans[date] : undefined;
        const block = plan?.blocks.find(b => b.id === blockId);
        const startedAt = num(f.startedAt, 0);
        if (block && startedAt > 0) {
            block.status = "doing";
            block.startedAt = startedAt;
            block.completedAt = undefined;
            out.flow = {date, blockId, startedAt, auto: f.auto === true || undefined} satisfies TimeFlowState;
        }
    }
    return out;
}

function sanitize(raw: any): PlannerData {
    const def = createDefaultData();
    if (!raw || typeof raw !== "object") return def;
    const settings = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
    const pom = settings.pomodoro && typeof settings.pomodoro === "object" ? settings.pomodoro : {};
    const timer = raw.timer && typeof raw.timer === "object" ? raw.timer : {};

    const lists = Array.isArray(raw.lists) ? raw.lists.map(sanitizeList).filter(Boolean) as TaskList[] : [];
    if (!lists.some(l => l.id === INBOX_LIST_ID)) {
        lists.unshift({id: INBOX_LIST_ID, name: "待办", color: "#4c8bff", icon: "📥", builtin: true, order: 0});
    }

    const habits = Array.isArray(raw.habits) ? raw.habits.map(sanitizeHabit).filter(Boolean) as Habit[] : [];
    const kanbanBoards = sanitizeKanbanBoards(raw.kanbanBoards);
    const boardIds = new Set(["default", ...kanbanBoards.map(b => b.id)]);
    const defaultBoardId = typeof settings.defaultKanbanBoardId === "string" && boardIds.has(settings.defaultKanbanBoardId)
        ? settings.defaultKanbanBoardId : "default";

    return {
        version: 1,
        habits,
        checkins: sanitizeCheckins(raw.checkins),
        goals: Array.isArray(raw.goals) ? raw.goals.map(sanitizeGoal).filter(Boolean) as Goal[] : [],
        tasks: Array.isArray(raw.tasks) ? raw.tasks.map(sanitizeTask).filter(Boolean) as Task[] : [],
        lists: normalizeOrder(lists),
        projects: normalizeOrder(Array.isArray(raw.projects) ? raw.projects.map(sanitizeProject).filter(Boolean) as Project[] : []),
        kanbanBoards,
        timeLogs: Array.isArray(raw.timeLogs) ? raw.timeLogs.map(sanitizeTimeLog).filter(Boolean) as TimeLog[] : [],
        activeTaskTimer: sanitizeActiveTaskTimer(raw.activeTaskTimer),
        weight: sanitizeWeightData(raw.weight),
        countdowns: Array.isArray(raw.countdowns) ? raw.countdowns.map(sanitizeCountdown).filter(Boolean) as Countdown[] : [],
        sessions: Array.isArray(raw.sessions) ? raw.sessions.map(sanitizeSession).filter(Boolean) as FocusSession[] : [],
        finance: sanitizeFinance(raw.finance),
        fitness: sanitizeFitness(raw.fitness),
        nutrition: sanitizeNutrition(raw.nutrition),
        studies: sanitizeStudies(raw.studies),
        timeManagement: sanitizeTimeManagement(raw.timeManagement),
        notified: sanitizeNotified(raw.notified),
        notificationHistory: sanitizeNotificationHistory(raw.notificationHistory),
        googleTasksSync: sanitizeGoogleTasksSync(raw.googleTasksSync),
        timer: {
            running: bool(timer.running),
            mode: ["pomodoro", "stopwatch", "countdown"].includes(timer.mode) ? timer.mode : "pomodoro",
            phase: ["focus", "short", "long"].includes(timer.phase) ? timer.phase : "focus",
            targetSec: Math.max(0, num(timer.targetSec, def.timer.targetSec)),
            elapsedSec: Math.max(0, num(timer.elapsedSec, 0)),
            // running 但没有 runningSince(脏数据)→ 视为停止,避免还原出巨大时长
            runningSince: bool(timer.running) ? num(timer.runningSince, 0) : 0,
            taskId: typeof timer.taskId === "string" ? timer.taskId : undefined,
            habitId: typeof timer.habitId === "string" ? timer.habitId : undefined,
            countdownLabel: typeof timer.countdownLabel === "string" && timer.countdownLabel.trim()
                ? timer.countdownLabel.trim().slice(0, 48) : undefined,
            round: Math.max(0, Math.round(num(timer.round, 0))),
        },
        settings: {
            remindersEnabled: settings.remindersEnabled !== false,
            notifyReminders: bool(settings.notifyReminders, def.settings.notifyReminders),
            reminderCheckIntervalMs: Math.min(600000, Math.max(5000, Math.round(num(settings.reminderCheckIntervalMs, def.settings.reminderCheckIntervalMs)))),
            notifyOverdue: bool(settings.notifyOverdue, def.settings.notifyOverdue),
            notifyEstimateExceeded: bool(settings.notifyEstimateExceeded, def.settings.notifyEstimateExceeded),
            notifyDeadlines: bool(settings.notifyDeadlines, def.settings.notifyDeadlines),
            reminderLeadMinutes: Math.min(120, Math.max(0, Math.round(num(settings.reminderLeadMinutes, def.settings.reminderLeadMinutes)))),
            carryOverOverdue: settings.carryOverOverdue !== false,
            pomodoro: {
                focus: Math.max(1, Math.round(num(pom.focus, def.settings.pomodoro.focus))),
                short: Math.max(1, Math.round(num(pom.short, def.settings.pomodoro.short))),
                long: Math.max(1, Math.round(num(pom.long, def.settings.pomodoro.long))),
                longEvery: Math.max(2, Math.round(num(pom.longEvery, def.settings.pomodoro.longEvery))),
                autoStartBreak: bool(pom.autoStartBreak, def.settings.pomodoro.autoStartBreak),
                autoStartNext: bool(pom.autoStartNext, def.settings.pomodoro.autoStartNext),
            },
            defaultCountdownMin: Math.max(1, Math.round(num(settings.defaultCountdownMin, def.settings.defaultCountdownMin))),
            timerCountdownPresets: normalizeCountdownPresets(settings.timerCountdownPresets),
            clockCities: normalizeClockCities(settings.clockCities),
            notify: bool(settings.notify, def.settings.notify),
            sound: bool(settings.sound, def.settings.sound),
            weekStart: num(settings.weekStart, 1) === 0 ? 0 : 1,
            heatmapWeeks: Math.min(53, Math.max(4, Math.round(num(settings.heatmapWeeks, def.settings.heatmapWeeks)))),
            calShowWeekNumbers: bool(settings.calShowWeekNumbers, def.settings.calShowWeekNumbers),
            calHideWeekends: bool(settings.calHideWeekends, def.settings.calHideWeekends),
            homeCalendarShowAdded: bool(settings.homeCalendarShowAdded, def.settings.homeCalendarShowAdded),
            homeCalendarShowModified: bool(settings.homeCalendarShowModified, def.settings.homeCalendarShowModified),
            calStartHour: Math.min(23, Math.max(0, Math.round(num(settings.calStartHour, def.settings.calStartHour)))),
            calEndHour: Math.min(24, Math.max(1, Math.round(num(settings.calEndHour, def.settings.calEndHour)))),
            calHourHeight: Math.min(120, Math.max(28, Math.round(num(settings.calHourHeight, def.settings.calHourHeight)))),
            todaySectionOrder: normalizeTodaySectionOrder(settings.todaySectionOrder),
            ntfyEnabled: bool(settings.ntfyEnabled, def.settings.ntfyEnabled),
            ntfyTopic: String(settings.ntfyTopic || "").trim().slice(0, 80),
            ntfyServer: /^https?:\/\//i.test(String(settings.ntfyServer || "").trim())
                ? String(settings.ntfyServer || "").trim().replace(/\/+$/, "").slice(0, 200)
                : def.settings.ntfyServer,
            ntfyScheduledEnabled: bool(settings.ntfyScheduledEnabled, def.settings.ntfyScheduledEnabled),
            ntfyDailyDigestEnabled: bool(settings.ntfyDailyDigestEnabled, def.settings.ntfyDailyDigestEnabled),
            ntfyDigestTime: /^\d{1,2}:\d{2}$/.test(String(settings.ntfyDigestTime || "")) ? String(settings.ntfyDigestTime) : def.settings.ntfyDigestTime,
            ntfyDigestDelayed: bool(settings.ntfyDigestDelayed, def.settings.ntfyDigestDelayed),
            financeCurrency: String(settings.financeCurrency ?? "").trim().slice(0, 8),
            financeExportFolder: cleanFinanceFolder(settings.financeExportFolder),
            financeExcelExportFolder: cleanFinanceFolder(settings.financeExcelExportFolder),
            defaultKanbanBoardId: defaultBoardId,
            googleTasksEnabled: bool(settings.googleTasksEnabled, def.settings.googleTasksEnabled),
            googleTasksSyncOnStartup: bool(settings.googleTasksSyncOnStartup, def.settings.googleTasksSyncOnStartup),
            googleTasksAccessToken: String(settings.googleTasksAccessToken || "").trim(),
            googleTasksRefreshToken: String(settings.googleTasksRefreshToken || "").trim(),
            googleTasksClientId: String(settings.googleTasksClientId || "").trim(),
            googleTasksClientSecret: String(settings.googleTasksClientSecret || "").trim(),
            googleTasksTokenExpiresAt: Math.max(0, num(settings.googleTasksTokenExpiresAt, 0)),
            googleTasksApiBase: /^https?:\/\//i.test(String(settings.googleTasksApiBase || "").trim())
                ? String(settings.googleTasksApiBase || "").trim().replace(/\/+$/, "").slice(0, 300)
                : def.settings.googleTasksApiBase,
            googleTasksTokenUrl: /^https?:\/\//i.test(String(settings.googleTasksTokenUrl || "").trim())
                ? String(settings.googleTasksTokenUrl || "").trim().slice(0, 300)
                : def.settings.googleTasksTokenUrl,
        },
    };
}

/** 让 T[] 的 order 变成 0..n-1 的连续序号(删除中间的条目后排序不会出现空洞/并列) */
function normalizeOrder<T extends {order: number}>(list: T[]): T[] {
    return list
        .slice()
        .sort((a, b) => a.order - b.order)
        .map((it, i) => (it.order === i ? it : {...it, order: i}));
}

/** 计算新条目的 order(追加到末尾) */
function nextOrder<T extends {order: number}>(list: T[]): number {
    return list.reduce((m, it) => Math.max(m, it.order + 1), 0);
}

export async function loadPlanner(plugin: IPlannerPlugin): Promise<void> {
    pluginRef = plugin;
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        cached = sanitize(typeof raw === "string" && !raw.trim() ? null : raw);
    } catch {
        cached = createDefaultData();
    }
    loaded = true;
}

/** 当前存档里是否已经有内容（迁移只在"全新的空存档"上跑，避免覆盖用户已建的数据） */
export function hasAnyData(): boolean {
    return cached.habits.length > 0
        || cached.tasks.length > 0
        || cached.goals.length > 0
        || cached.countdowns.length > 0
        || (cached.finance?.entries?.length || 0) > 0
        || (cached.fitness?.exercises?.length || 0) > 0
        || (cached.fitness?.workouts?.length || 0) > 0
        || (cached.nutrition?.logs?.length || 0) > 0
        || (cached.nutrition?.plans || []).some(p => p.items.length > 0)
        || (cached.studies?.cards?.length || 0) > 0
        || (cached.studies?.topics?.length || 0) > 0
        || Object.keys(cached.timeManagement?.dayPlans || {}).length > 0
        || (cached.timeManagement?.weekBlocks?.length || 0) > 0
        || (cached.timeManagement?.cycles?.length || 0) > 0
        || (cached.timeManagement?.flowLogs?.length || 0) > 0
        || (cached.weight?.entries?.length || 0) > 0
        || cached.timeLogs.length > 0
        || cached.projects.length > 0
        || cached.kanbanBoards.length > 0
        || cached.sessions.length > 0
        || Object.keys(cached.checkins).length > 0;
}

/** 把外部数据（来自旧插件目录的迁移）清洗成可信结构 */
export function sanitizeForImport(raw: any): PlannerData {
    return sanitize(raw);
}

/** 整体替换存档并落盘（仅供迁移使用） */
export function replaceAll(plugin: IPlannerPlugin, data: PlannerData): void {
    mutate(() => {
        cached = data;
    }, {kind: "import"});
}

export function isLoaded(): boolean {
    return loaded;
}

export function getData(): PlannerData {
    return cached;
}

export function getSettings(): PlannerSettings {
    return cached.settings;
}

export function getGoogleTasksSyncState(): GoogleTasksSyncState {
    return cached.googleTasksSync;
}

/** 同步引擎批量落盘基线 / 映射 / 墓碑状态（内部做一次清洗） */
export function replaceGoogleTasksSyncState(p: IPlannerPlugin, next: GoogleTasksSyncState): void {
    mutate(() => {
        cached.googleTasksSync = sanitizeGoogleTasksSync(next);
    }, {kind: "google-tasks-sync"});
}

/** 仅更新关联键，避免覆盖任务其他字段（同步链接 / 拉取时用） */
export function setTaskGoogleLink(p: IPlannerPlugin, taskId: string, googleId: string, googleList: string): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === taskId);
        if (!t) return;
        t.googleId = googleId || undefined;
        t.googleList = googleList || undefined;
        if (googleId) t.googleOrphaned = undefined;
    }, {kind: "task-google-link", id: taskId});
}

// ==== 通用：不 mutate 的直接读取 ====

export function getLists(): TaskList[] {
    return cached.lists.slice().sort((a, b) => a.order - b.order);
}

export function getList(id: string): TaskList | undefined {
    return cached.lists.find(l => l.id === id);
}

export function listName(id: string): string {
    return getList(id)?.name || "待办";
}

// ==== 习惯 ====

export function getHabits(includeArchived = true): Habit[] {
    const list = includeArchived ? cached.habits.slice() : cached.habits.filter(h => !h.archived);
    return list.sort((a, b) => a.order - b.order);
}

export function getHabit(id: string): Habit | undefined {
    return cached.habits.find(h => h.id === id);
}

export function addHabit(p: IPlannerPlugin, input: Partial<Habit>): Habit {
    const habit: Habit = {
        id: newId("h"),
        name: input.name || "新习惯",
        kind: input.kind === "quit" ? "quit" : "do",
        icon: input.icon || "⭐",
        color: input.color || "#4c8bff",
        freq: input.freq || "daily",
        days: input.days || [],
        perWeek: input.freq === "perweek" ? Math.max(1, Math.min(7, Math.round(input.perWeek || 3))) : undefined,
        target: Math.max(1, input.target || 1),
        unit: input.unit || "次",
        startDate: input.startDate || todayKey(),
        endDate: input.endDate,
        archived: false,
        note: input.note || "",
        goalId: input.goalId,
        order: nextOrder(cached.habits),
        createdAt: Date.now(),
    };
    return mutate(() => {
        cached.habits.push(habit);
        return habit;
    }, {kind: "habit", id: habit.id});
}

export function updateHabit(p: IPlannerPlugin, id: string, patch: Partial<Habit>): void {
    mutate(() => {
        const h = cached.habits.find(x => x.id === id);
        if (!h) return;
        Object.assign(h, patch, {target: patch.target ? Math.max(1, patch.target) : h.target});
        if (patch.perWeek !== undefined) {
            h.perWeek = Math.max(1, Math.min(7, Math.round(Number(patch.perWeek) || 3)));
        } else if (patch.freq === "perweek") {
            h.perWeek = 3;
        } else if (patch.freq) {
            h.perWeek = undefined;
        }
    }, {kind: "habit", id});
}

export function deleteHabit(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        cached.habits = normalizeOrder(cached.habits.filter(h => h.id !== id));
        delete cached.checkins[id];
        // 任务上残留的 habitId 悬空引用要清掉,否则计时归集时会查不到习惯
        for (const t of cached.tasks) {
            if (t.habitId === id) t.habitId = undefined;
        }
    }, {kind: "habit", id});
}

export function reorderHabit(p: IPlannerPlugin, id: string, toIndex: number): void {
    mutate(() => {
        const list = cached.habits.slice().sort((a, b) => a.order - b.order);
        const from = list.findIndex(h => h.id === id);
        if (from < 0) return;
        const target = Math.max(0, Math.min(list.length - 1, toIndex));
        if (from === target) return;
        const [item] = list.splice(from, 1);
        list.splice(target, 0, item);
        cached.habits = normalizeOrder(list);
    }, {kind: "habit", id});
}

// ==== 打卡 ====

export function getCheckin(habitId: string, day: string): Checkin | undefined {
    return cached.checkins[habitId]?.[day];
}

export function checkinCount(habitId: string, day: string): number {
    return getCheckin(habitId, day)?.count || 0;
}

/**
 * 打卡主交互:未达标 +1;已达标的再点一次视为「撤销」归零。
 * (target=1 时就是常规的勾选/取消)
 */
export function toggleCheckin(p: IPlannerPlugin, habitId: string, day: string): number {
    const habit = getHabit(habitId);
    if (!habit) return 0;
    const map = cached.checkins[habitId] || (cached.checkins[habitId] = {});
    const cur = map[day]?.count || 0;
    const next = cur >= habit.target ? 0 : cur + 1;
    mutate(() => {
        if (next === 0) {
            delete map[day];
        } else {
            map[day] = {...(map[day] || {count: 0, note: undefined, at: 0}), count: next, at: Date.now()};
        }
    }, {kind: "checkin", habitId, day});
    return next;
}

export function setCheckin(p: IPlannerPlugin, habitId: string, day: string, count: number, note?: string): void {
    mutate(() => {
        const map = cached.checkins[habitId] || (cached.checkins[habitId] = {});
        const c = Math.max(0, Math.round(count));
        if (c === 0 && !note) {
            delete map[day];
        } else {
            map[day] = {count: c, note: note || undefined, at: Date.now()};
        }
    }, {kind: "checkin", habitId, day});
}

/** 给已经存在的打卡加/改备注(备注为空且 count=0 时会整条删掉) */
export function setCheckinNote(p: IPlannerPlugin, habitId: string, day: string, note: string): void {
    mutate(() => {
        const map = cached.checkins[habitId] || (cached.checkins[habitId] = {});
        if (map[day]) map[day].note = note || undefined;
    }, {kind: "checkin", habitId, day});
}

/** 标记/取消跳过日（休假/生病）：不算断签、不进完成率分母；跳过日不能同时打卡 */
export function setHabitSkip(p: IPlannerPlugin, habitId: string, day: string, skipped: boolean): void {
    if (!isValidKey(day)) return;
    mutate(() => {
        const h = cached.habits.find(x => x.id === habitId);
        if (!h) return;
        if (skipped) {
            const next = {...(h.skips || {})};
            next[day] = true;
            h.skips = next;
            // 跳过当天清掉已有打卡，避免“已打卡又被跳过”的歧义
            const map = cached.checkins[habitId];
            if (map && map[day]) delete map[day];
        } else if (h.skips) {
            const next = {...h.skips};
            delete next[day];
            h.skips = Object.keys(next).length ? next : undefined;
        }
    }, {kind: "habit", id: habitId});
}

// ==== 目标 ====

export function getGoals(status?: Goal["status"]): Goal[] {
    const list = status ? cached.goals.filter(g => g.status === status) : cached.goals.filter(g => g.status !== "archived");
    return list.sort((a, b) => a.order - b.order);
}

export function getGoal(id: string): Goal | undefined {
    return cached.goals.find(g => g.id === id);
}

export function addGoal(p: IPlannerPlugin, input: Partial<Goal>): Goal {
    const goal: Goal = {
        id: newId("g"),
        title: input.title || "新目标",
        desc: input.desc || "",
        color: input.color || "#3f8ed0",
        icon: input.icon || "🎯",
        targetValue: Math.max(1, input.targetValue || 100),
        unit: input.unit || "%",
        manualValue: input.manualValue || 0,
        source: input.source || "manual",
        due: input.due,
        status: "active",
        order: nextOrder(cached.goals),
        createdAt: Date.now(),
    };
    return mutate(() => {
        cached.goals.push(goal);
        return goal;
    }, {kind: "goal", id: goal.id});
}

export function updateGoal(p: IPlannerPlugin, id: string, patch: Partial<Goal>): void {
    mutate(() => {
        const g = cached.goals.find(x => x.id === id);
        if (g) Object.assign(g, patch);
    }, {kind: "goal", id});
}

export function deleteGoal(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        cached.goals = normalizeOrder(cached.goals.filter(g => g.id !== id));
        for (const t of cached.tasks) if (t.goalId === id) t.goalId = undefined;
        for (const h of cached.habits) if (h.goalId === id) h.goalId = undefined;
    }, {kind: "goal", id});
}

export function reorderGoal(p: IPlannerPlugin, id: string, toIndex: number): void {
    mutate(() => {
        const list = cached.goals.slice().sort((a, b) => a.order - b.order);
        const from = list.findIndex(g => g.id === id);
        if (from < 0) return;
        const target = Math.max(0, Math.min(list.length - 1, toIndex));
        if (from === target) return;
        const [item] = list.splice(from, 1);
        list.splice(target, 0, item);
        cached.goals = normalizeOrder(list);
    }, {kind: "goal", id});
}

// ==== 任务 / 待办 ====

export function getTasks(): Task[] {
    return cached.tasks.slice();
}

/** 未完成的任务/待办 */
export function openTasks(): Task[] {
    return cached.tasks.filter(t => t.status !== "done");
}

// ==== 逾期任务顺延（Momentum carryOverOverdue）====
let lastCarryOverDate = "";

/**
 * 把未完成（todo）且截止日早于今天的任务顺延到今天。
 * - 与今天已有同名任务（如重复任务已生成下一期）时跳过，避免重复；
 * - 保留原截止日到 carriedOverFrom，并保留计划时段；
 * - manual=true 时忽略「自动顺延」设置（工具栏按钮显式触发）。
 */
export function carryOverOverdueTasks(p: IPlannerPlugin, opts: {manual?: boolean; today?: string} = {}): number {
    const today = opts.today || todayKey();
    if (!opts.manual && cached.settings.carryOverOverdue === false) return 0;
    const todayTitles = new Set(
        cached.tasks.filter(t => t.due === today).map(t => (t.title || "").trim()).filter(Boolean),
    );
    const candidates = cached.tasks.filter(t =>
        t.status === "todo"
        && !!t.due
        && t.due < today
        && !todayTitles.has((t.title || "").trim()),
    );
    if (!candidates.length) return 0;
    mutate(() => {
        for (const t of candidates) {
            t.carriedOverFrom = t.due;
            t.due = today;
            t.updatedAt = Date.now();
        }
    }, {kind: "task-carry-over", id: today});
    return candidates.length;
}

/** 自动顺延：每个自然日只跑一次，忽略设置关闭的情况 */
export function maybeCarryOverOverdue(p: IPlannerPlugin): number {
    const today = todayKey();
    if (cached.settings.carryOverOverdue === false) return 0;
    if (lastCarryOverDate === today) return 0;
    lastCarryOverDate = today;
    return carryOverOverdueTasks(p, {today});
}

export function resetCarryOverDayForTest(): void {
    lastCarryOverDate = "";
}

export function getTask(id: string): Task | undefined {
    return cached.tasks.find(t => t.id === id);
}

export function addTask(p: IPlannerPlugin, input: Partial<Task>): Task {
    const now = Date.now();
    const task: Task = {
        id: newId("t"),
        title: input.title || "",
        note: input.note || "",
        status: input.status || "todo",
        due: input.due,
        dueTime: input.dueTime,
        deadline: input.deadline && isValidKey(input.deadline) ? input.deadline : undefined,
        deadlineTime: /^\d{2}:\d{2}$/.test(input.deadlineTime || "") ? input.deadlineTime : undefined,
        priority: input.priority || 0,
        listId: input.listId || INBOX_LIST_ID,
        goalId: input.goalId,
        habitId: input.habitId,
        tags: input.tags || [],
        subtasks: input.subtasks || [],
        mailLinks: sanitizeTaskMailLinks(input.mailLinks),
        webLinks: sanitizeTaskWebLinks(input.webLinks),
        estimatePomodoros: input.estimatePomodoros,
        donePomodoros: input.donePomodoros || 0,
        spentSec: input.spentSec || 0,
        recur: input.recur,
        dependsOn: input.dependsOn,
        projectId: input.projectId,
        scheduledTime: /^\d{2}:\d{2}$/.test(input.scheduledTime || "") ? input.scheduledTime : undefined,
        endTime: /^\d{2}:\d{2}$/.test(input.endTime || "") ? input.endTime : undefined,
        estimatedMinutes: input.estimatedMinutes && input.estimatedMinutes > 0 ? Math.round(input.estimatedMinutes) : undefined,
        remindAt: /^\d{2}:\d{2}$/.test(input.remindAt || "") ? input.remindAt : undefined,
        remindBefore: Number.isFinite(Number(input.remindBefore)) && Number(input.remindBefore) > 0 ? Math.round(Number(input.remindBefore)) : undefined,
        isWorkTask: input.isWorkTask || undefined,
        paymentType: input.isWorkTask ? (input.paymentType === "day" ? "day" : "hour") : undefined,
        rate: input.isWorkTask && Number(input.rate) > 0 ? Number(input.rate) : undefined,
        overtimeStart: input.isWorkTask && Number(input.overtimeStart) > 0 ? Number(input.overtimeStart) : undefined,
        overtimeMultiplier: input.isWorkTask && Number(input.overtimeMultiplier) > 1 ? Number(input.overtimeMultiplier) : undefined,
        kanbanColumnId: typeof input.kanbanColumnId === "string" && input.kanbanColumnId ? input.kanbanColumnId : undefined,
        googleId: typeof input.googleId === "string" && input.googleId ? input.googleId : undefined,
        googleList: typeof input.googleList === "string" && input.googleList ? input.googleList : undefined,
        googleOrphaned: input.googleOrphaned || undefined,
        order: input.order !== undefined ? input.order : nextOrder(cached.tasks),
        createdAt: now,
        updatedAt: now,
    };
    return mutate(() => {
        cached.tasks.push(task);
        return task;
    }, {kind: "task", id: task.id});
}

export function updateTask(p: IPlannerPlugin, id: string, patch: Partial<Task>): void {
    // 关联邮件/网页统一清洗；传空数组或 undefined 表示清空
    const safePatch: Partial<Task> = {...patch};
    if ("mailLinks" in patch) safePatch.mailLinks = sanitizeTaskMailLinks(patch.mailLinks);
    if ("webLinks" in patch) safePatch.webLinks = sanitizeTaskWebLinks(patch.webLinks);
    mutate(() => {
        const t = cached.tasks.find(x => x.id === id);
        if (!t) return;
        Object.assign(t, safePatch, {updatedAt: Date.now()});
    }, {kind: "task", id});
}

/** 给任务追加一封关联邮件（同一位置/主题+发件人重复时合并更新），返回写入后的条目 */
export function addTaskMailLink(p: IPlannerPlugin, taskId: string, input: Partial<TaskMailLink>): TaskMailLink | null {
    const t = getTask(taskId);
    if (!t) return null;
    const now = Date.now();
    const raw: TaskMailLink = {
        id: input.id || newTaskLinkId("ml"),
        subject: input.subject || "",
        from: input.from,
        location: input.location,
        date: input.date,
        note: input.note,
        addedAt: input.addedAt || now,
    };
    const one = sanitizeTaskMailLinks([raw])?.[0];
    if (!one) return null;
    const list = [...(t.mailLinks || [])];
    const sameLoc = one.location ? list.findIndex(x => x.location === one.location) : -1;
    if (sameLoc >= 0) {
        list[sameLoc] = {...list[sameLoc], ...one, id: list[sameLoc].id, addedAt: list[sameLoc].addedAt || one.addedAt};
    } else {
        list.push(one);
    }
    updateTask(p, taskId, {mailLinks: list});
    return list.find(x => x.location && x.location === one.location) || one;
}

/** 给任务追加一个关联网页（URL 规范化后重复则合并更新标题/备注），返回写入后的条目 */
export function addTaskWebLink(p: IPlannerPlugin, taskId: string, input: Partial<TaskWebLink>): TaskWebLink | null {
    const t = getTask(taskId);
    if (!t) return null;
    const now = Date.now();
    const raw: TaskWebLink = {
        id: input.id || newTaskLinkId("wl"),
        title: input.title || "",
        url: input.url || "",
        note: input.note,
        addedAt: input.addedAt || now,
    };
    const one = sanitizeTaskWebLinks([raw])?.[0];
    if (!one) return null;
    const list = [...(t.webLinks || [])];
    const idx = list.findIndex(x => x.url === one.url);
    if (idx >= 0) {
        list[idx] = {...list[idx], ...one, id: list[idx].id, addedAt: list[idx].addedAt || one.addedAt};
    } else {
        list.push(one);
    }
    updateTask(p, taskId, {webLinks: list});
    return list.find(x => x.url === one.url) || one;
}

/** 移除任务的一条关联邮件/网页 */
export function removeTaskLink(p: IPlannerPlugin, taskId: string, kind: "mail" | "web", linkId: string): boolean {
    const t = getTask(taskId);
    if (!t || !linkId) return false;
    if (kind === "mail") {
        const next = (t.mailLinks || []).filter(x => x.id !== linkId);
        if (next.length === (t.mailLinks || []).length) return false;
        updateTask(p, taskId, {mailLinks: next.length ? next : undefined});
        return true;
    }
    const next = (t.webLinks || []).filter(x => x.id !== linkId);
    if (next.length === (t.webLinks || []).length) return false;
    updateTask(p, taskId, {webLinks: next.length ? next : undefined});
    return true;
}

export function deleteTask(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === id);
        if (t?.googleId) {
            // 本地删除但已关联 Google 的任务：留下墓碑，下次同步优先在 Google 删除，避免被远端复活。
            const deletes = cached.googleTasksSync.pendingDeletes;
            if (!deletes.some(d => d.id === t.googleId)) {
                deletes.push({id: t.googleId, list: t.googleList || ""});
            }
        }
        cached.tasks = cached.tasks.filter(t => t.id !== id);
    }, {kind: "task", id});
}

export function setTaskStatus(p: IPlannerPlugin, id: string, status: TaskStatus): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === id);
        if (!t) return;
        t.status = status;
        t.doneAt = status === "done" ? Date.now() : undefined;
        t.updatedAt = Date.now();
    }, {kind: "task", id});
    if (status === "done") handleBankTaskCompletion(p, id);
}

/**
 * 勾选完成/取消完成。完成时:
 *  - 全部子任务一并勾上(子任务只是拆分步骤,主项完成代表全部完成);
 *  - 有重复规则则按规则生成下一次 occurrence(原任务转为已完成,新的一条待办)。
 */
export function completeTask(p: IPlannerPlugin, id: string, done: boolean): Task | undefined {
    const source = getTask(id);
    if (!source) return undefined;
    mutate(() => {
        const t = cached.tasks.find(x => x.id === id);
        if (!t) return;
        t.status = done ? "done" : "todo";
        t.doneAt = done ? Date.now() : undefined;
        t.updatedAt = Date.now();
        if (done) {
            for (const s of t.subtasks) s.done = true;
        }
    }, {kind: "task", id});
    if (done && source.recur) spawnNextOccurrence(p, source);
    if (done) handleBankTaskCompletion(p, id);
    return getTask(id);
}

/** 计算下一次重复日期（支持天/周(可指定星期几)/月/年，对应 Operon 循环规则）。 */
export function nextRecurDate(rule: RecurRule, baseKey: string): string {
    const every = Math.max(1, Math.round(Number(rule.every) || 1));
    if (rule.unit === "day") return addDays(baseKey, every);
    if (rule.unit === "week") {
        const wds = Array.isArray(rule.weekdays) ? rule.weekdays.filter(n => Number.isInteger(n) && n >= 0 && n <= 6) : [];
        if (!wds.length) return addDays(baseKey, every * 7);
        // 本周内 base 之后（严格晚于 base）的最近星期几；没有则跳到 every 周后的第一个星期几
        const baseDate = new Date(`${baseKey}T00:00:00`);
        const baseWd = baseDate.getDay();
        const later = wds.slice().sort((a, b) => a - b).find(wd => wd > baseWd);
        if (later !== undefined) return addDays(baseKey, later - baseWd);
        const firstWd = wds.slice().sort((a, b) => a - b)[0];
        const toNextCycle = (7 - baseWd) + (every - 1) * 7 + firstWd;
        return addDays(baseKey, toNextCycle);
    }
    if (rule.unit === "year") return addYearsSafe(baseKey, every);
    return addMonthsSafe(baseKey, every);
}

function addYearsSafe(key: string, n: number): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (!m) return key;
    const y = Number(m[1]) + n;
    const mo = Number(m[2]);
    const day = Math.min(Number(m[3]), new Date(y, mo, 0).getDate());
    const p2 = (x: number) => (x < 10 ? "0" + x : String(x));
    return `${y}-${p2(mo)}-${p2(day)}`;
}

/** 判定任务是否被依赖阻塞（存在未完成的 dependsOn 任务）。 */
export function isTaskBlockedOf(task: Task, allTasks: Task[] = cached.tasks): boolean {
    if (!task.dependsOn || !task.dependsOn.length) return false;
    return task.dependsOn.some(id => {
        const dep = allTasks.find(t => t.id === id);
        return !!dep && dep.status !== "done";
    });
}

/** 按重复规则生成下一次 occurrence */
function spawnNextOccurrence(p: IPlannerPlugin, src: Task): void {
    if (!src.recur || !src.due) return;
    // from=due :按原截止日顺延(原任务逾期也不会让后续全部跟着漂移)
    // from=done:按实际完成日
    const base = src.recur.from === "done" ? todayKey() : src.due;
    const nextDue = nextRecurDate(src.recur, base);
    if (src.recur.until && nextDue > src.recur.until) return;
    addTask(p, {
        ...src,
        id: undefined as any,
        status: "todo",
        doneAt: undefined,
        due: nextDue,
        order: src.order,
        spentSec: 0,
        donePomodoros: 0,
        subtasks: (src.subtasks || []).map(s => ({...s, done: false})),
        // 下一次重复任务在 Google Tasks 里是新条目，不能复用上一次的同步键
        googleId: undefined,
        googleList: undefined,
        googleOrphaned: undefined,
    });
}

function addMonthsSafe(key: string, n: number): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (!m) return key;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + n);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    const p2 = (x: number) => (x < 10 ? "0" + x : String(x));
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** 未完成任务按 order 排序（同一清单内拖拖拽调整） */
export function reorderTask(p: IPlannerPlugin, id: string, toIndex: number, listId?: string): void {
    mutate(() => {
        const scope = listId ? cached.tasks.filter(t => t.listId === listId) : cached.tasks;
        const list = scope.slice().sort((a, b) => a.order - b.order);
        const from = list.findIndex(t => t.id === id);
        if (from < 0) return;
        const target = Math.max(0, Math.min(list.length - 1, toIndex));
        if (from === target) return;
        const [item] = list.splice(from, 1);
        list.splice(target, 0, item);
        list.forEach((t, i) => { t.order = i; });
    }, {kind: "task", id});
}

// —— 子任务 ——

export function addSubtask(p: IPlannerPlugin, taskId: string, title: string): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === taskId);
        if (!t) return;
        t.subtasks.push({id: newId("s"), title, done: false});
        t.updatedAt = Date.now();
    }, {kind: "task", id: taskId});
}

export function toggleSubtask(p: IPlannerPlugin, taskId: string, subId: string): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === taskId);
        const s = t?.subtasks.find(x => x.id === subId);
        if (s) s.done = !s.done;
    }, {kind: "task", id: taskId});
}

export function updateSubtask(p: IPlannerPlugin, taskId: string, subId: string, patch: Partial<Subtask>): void {
    mutate(() => {
        const s = cached.tasks.find(x => x.id === taskId)?.subtasks.find(x => x.id === subId);
        if (s) Object.assign(s, patch);
    }, {kind: "task", id: taskId});
}

export function deleteSubtask(p: IPlannerPlugin, taskId: string, subId: string): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === taskId);
        if (t) t.subtasks = t.subtasks.filter(s => s.id !== subId);
    }, {kind: "task", id: taskId});
}

// —— 清单 ——

export function addTaskList(p: IPlannerPlugin, name: string, color?: string, icon?: string): TaskList {
    const list: TaskList = {
        id: newId("l"),
        name: name || "新清单",
        color: color || "#8a7c6b",
        icon: icon || "📋",
        order: nextOrder(cached.lists),
    };
    return mutate(() => {
        cached.lists.push(list);
        return list;
    }, {kind: "list", id: list.id});
}

export function updateTaskList(p: IPlannerPlugin, id: string, patch: Partial<TaskList>): void {
    mutate(() => {
        const l = cached.lists.find(x => x.id === id);
        if (l && !l.builtin) Object.assign(l, patch);
    }, {kind: "list", id});
}

/** 删除清单:其中的任务迁回 Inbox(不允许悄悄丢数据) */
export function deleteTaskList(p: IPlannerPlugin, id: string): void {
    if (id === INBOX_LIST_ID) return;
    mutate(() => {
        const removed = cached.lists.find(l => l.id === id);
        const mapped = cached.googleTasksSync.listMap[id];
        if (removed && removed.name.trim()) {
            const ig = cached.googleTasksSync.ignoredLists;
            if (!ig.includes(removed.name.trim())) ig.push(removed.name.trim());
        }
        if (mapped) delete cached.googleTasksSync.listMap[id];
        cached.lists = normalizeOrder(cached.lists.filter(l => l.id !== id));
        for (const t of cached.tasks) {
            if (t.listId === id) t.listId = INBOX_LIST_ID;
        }
    }, {kind: "list", id});
}

// ==== 倒数日 ====

// ==== 项目 / 时间日志 / 任务计时（Momentum worklife Task Tracker 按功能并入） ====

export function getProjects(includeArchived = true): Project[] {
    const list = includeArchived ? cached.projects : cached.projects.filter(p => !p.archived);
    return list.slice().sort((a, b) => a.order - b.order);
}

export function getProject(id?: string): Project | undefined {
    return id ? cached.projects.find(p => p.id === id) : undefined;
}

export function projectName(id?: string): string {
    return getProject(id)?.name || "";
}

export function addProject(p: IPlannerPlugin, input: Partial<Project>): Project {
    const now = Date.now();
    const project: Project = {
        id: newId("prj"),
        name: (input.name || "").trim().slice(0, 60) || "未命名项目",
        color: input.color || "#4c8bff",
        icon: input.icon || "📁",
        archived: !!input.archived,
        order: input.order !== undefined ? input.order : nextOrder(cached.projects),
        createdAt: now,
    };
    mutate(() => {
        cached.projects.push(project);
    }, {kind: "project", id: project.id});
    return project;
}

export function updateProject(p: IPlannerPlugin, id: string, patch: Partial<Project>): void {
    mutate(() => {
        const prj = cached.projects.find(x => x.id === id);
        if (!prj) return;
        if (patch.name !== undefined) prj.name = String(patch.name || "").trim().slice(0, 60) || prj.name;
        if (patch.color !== undefined) prj.color = String(patch.color || prj.color);
        if (patch.icon !== undefined) prj.icon = String(patch.icon || prj.icon).slice(0, 8) || prj.icon;
        if (patch.archived !== undefined) prj.archived = !!patch.archived;
        if (patch.order !== undefined) prj.order = Number(patch.order) || 0;
    }, {kind: "project-update", id});
}

export function deleteProject(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        cached.projects = cached.projects.filter(x => x.id !== id);
        for (const t of cached.tasks) if (t.projectId === id) delete t.projectId;
        for (const l of cached.timeLogs) if (l.projectId === id) delete l.projectId;
    }, {kind: "project-delete", id});
}

// ==== 自定义任务看板（Momentum worklife KanbanBoard / KanbanBoardModal 按功能并入） ====

export function getKanbanBoards(): KanbanBoard[] {
    return cached.kanbanBoards.slice().sort((a, b) => a.order - b.order);
}

export function getKanbanBoard(id: string): KanbanBoard | undefined {
    return cached.kanbanBoards.find(b => b.id === id);
}

export function addKanbanBoard(
    p: IPlannerPlugin,
    input: {name: string; icon?: string; columns: KanbanColumnDef[]; filters?: KanbanBoardFilters},
): KanbanBoard {
    const board: KanbanBoard = {
        id: newId("kb"),
        name: (input.name || "").trim().slice(0, 40) || "自定义看板",
        icon: (input.icon || "🗂").slice(0, 8) || "🗂",
        columns: input.columns.map(c => ({
            id: c.id || newId("kcol"),
            title: (c.title || "").trim().slice(0, 40),
            icon: (c.icon || "📋").slice(0, 8) || "📋",
            color: c.color || "#4c8bff",
            statuses: Array.from(new Set(c.statuses.filter(s => ["todo", "doing", "done"].includes(s)))),
            autoStartTimer: c.autoStartTimer !== false,
        })),
        filters: input.filters ? {...input.filters} : undefined,
        order: nextOrder(cached.kanbanBoards),
        createdAt: Date.now(),
    };
    mutate(() => {
        cached.kanbanBoards.push(board);
    }, {kind: "kanban-board", id: board.id});
    return board;
}

export function updateKanbanBoard(p: IPlannerPlugin, id: string, patch: Partial<KanbanBoard>): void {
    mutate(() => {
        const b = cached.kanbanBoards.find(x => x.id === id);
        if (!b) return;
        if (patch.name !== undefined) b.name = String(patch.name || "").trim().slice(0, 40) || b.name;
        if (patch.icon !== undefined) b.icon = String(patch.icon || b.icon).slice(0, 8) || b.icon;
        if (patch.columns !== undefined && Array.isArray(patch.columns)) {
            const oldColIds = new Set(b.columns.map(c => c.id));
            b.columns = patch.columns.map(c => ({
                id: c.id || newId("kcol"),
                title: String(c.title || "").trim().slice(0, 40),
                icon: String(c.icon || "📋").slice(0, 8) || "📋",
                color: String(c.color || "#4c8bff"),
                statuses: Array.from(new Set((c.statuses || []).filter(s => ["todo", "doing", "done"].includes(s)))) as TaskStatus[],
                autoStartTimer: c.autoStartTimer !== false,
            }));
            // 被删掉的自由列里的任务回到状态列，避免失踪（只清理本看板旧列，不影响其他看板）
            const colIds = new Set(b.columns.map(c => c.id));
            for (const t of cached.tasks) {
                if (t.kanbanColumnId && oldColIds.has(t.kanbanColumnId) && !colIds.has(t.kanbanColumnId)) {
                    delete t.kanbanColumnId;
                }
            }
        }
        if (patch.filters !== undefined) b.filters = patch.filters ? {...patch.filters} : undefined;
        if (patch.order !== undefined) b.order = Number(patch.order) || 0;
    }, {kind: "kanban-board-update", id});
}

export function deleteKanbanBoard(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const board = cached.kanbanBoards.find(b => b.id === id);
        const colIds = new Set((board?.columns || []).map(c => c.id));
        cached.kanbanBoards = cached.kanbanBoards.filter(b => b.id !== id);
        for (const t of cached.tasks) {
            if (t.kanbanColumnId && colIds.has(t.kanbanColumnId)) delete t.kanbanColumnId;
        }
        if (cached.settings.defaultKanbanBoardId === id) cached.settings.defaultKanbanBoardId = "default";
    }, {kind: "kanban-board-delete", id});
}

export function saveKanbanBoardFilters(p: IPlannerPlugin, id: string, filters: KanbanBoardFilters): void {
    mutate(() => {
        const b = cached.kanbanBoards.find(x => x.id === id);
        if (!b) return;
        b.filters = {...filters};
    }, {kind: "kanban-board-filters", id});
}

export function setTaskKanbanColumn(p: IPlannerPlugin, taskId: string, columnId: string | null): void {
    mutate(() => {
        const t = cached.tasks.find(x => x.id === taskId);
        if (!t) return;
        if (columnId) t.kanbanColumnId = columnId;
        else delete t.kanbanColumnId;
        t.updatedAt = Date.now();
    }, {kind: "task-kanban-column", id: taskId});
}

export function getTimeLogs(): TimeLog[] {
    return cached.timeLogs.slice();
}

export function addTimeLog(
    p: IPlannerPlugin,
    input: {taskId: string; taskTitle: string; projectId?: string; startTime: number; endTime: number; duration?: number; date?: string},
): TimeLog | null {
    if (!input.taskId) return null;
    const endTime = Number(input.endTime) || Date.now();
    const startTime = Number(input.startTime) || endTime;
    const duration = Math.max(1, Math.round(Number(input.duration) || Math.max(1, (endTime - startTime) / 1000)));
    const log: TimeLog = {
        id: newId("tl"),
        taskId: input.taskId,
        taskTitle: input.taskTitle || "任务",
        projectId: input.projectId,
        startTime,
        endTime,
        duration,
        date: input.date && isValidKey(input.date) ? input.date : todayKey(),
    };
    mutate(() => {
        cached.timeLogs.push(log);
        if (cached.timeLogs.length > 500) cached.timeLogs = cached.timeLogs.slice(-500);
    }, {kind: "time-log", id: log.id});
    return log;
}

export function deleteTimeLog(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        cached.timeLogs = cached.timeLogs.filter(l => l.id !== id);
    }, {kind: "time-log-delete", id});
}

export function clearTimeLogs(p: IPlannerPlugin): void {
    if (!cached.timeLogs.length) return;
    mutate(() => {
        cached.timeLogs = [];
    }, {kind: "time-log-clear", id: "all"});
}

export function getActiveTaskTimer(): ActiveTaskTimer | null {
    return cached.activeTaskTimer;
}

/** 开始任务计时；若另一个任务正在计时，会先结算它 */
export function startTaskTimer(p: IPlannerPlugin, taskId: string): boolean {
    const task = cached.tasks.find(t => t.id === taskId);
    if (!task) return false;
    if (cached.activeTaskTimer?.taskId === taskId) return true;
    if (cached.activeTaskTimer) stopTaskTimer(p);
    mutate(() => {
        cached.activeTaskTimer = {taskId, startedAt: Date.now()};
    }, {kind: "task-timer-start", taskId});
    return true;
}

/** 停止当前任务计时并写入时间日志、累加任务 spentSec */
export function stopTaskTimer(p: IPlannerPlugin): TimeLog | null {
    const active = cached.activeTaskTimer;
    if (!active) return null;
    const task = cached.tasks.find(t => t.id === active.taskId);
    const endTime = Date.now();
    const duration = Math.max(1, Math.round((endTime - active.startedAt) / 1000));
    const log: TimeLog = {
        id: newId("tl"),
        taskId: active.taskId,
        taskTitle: task?.title || "任务",
        projectId: task?.projectId,
        startTime: active.startedAt,
        endTime,
        duration,
        date: todayKey(),
    };
    mutate(() => {
        cached.timeLogs.push(log);
        if (cached.timeLogs.length > 500) cached.timeLogs = cached.timeLogs.slice(-500);
        if (task) {
            task.spentSec = Math.round((task.spentSec || 0) + duration);
            task.updatedAt = endTime;
        }
        cached.activeTaskTimer = null;
    }, {kind: "task-timer-stop", taskId: active.taskId});
    return log;
}

// ==== 体重管理（Momentum worklife Weight Tracker 按功能并入） ====

export function getWeight(): WeightData {
    if (!cached.weight) cached.weight = createDefaultWeightData();
    return cached.weight;
}

export function addWeightEntry(p: IPlannerPlugin, input: {date?: string; weight: number; note?: string}): WeightEntry | null {
    const weight = Math.round((Number(input.weight) || 0) * 100) / 100;
    if (!(weight > 0 && weight < 1000)) return null;
    const date = input.date && isValidKey(input.date) ? input.date : todayKey();
    const entry: WeightEntry = {
        id: newId("wt"),
        date,
        weight,
        note: (input.note || "").trim().slice(0, 200) || undefined,
        updatedAt: Date.now(),
    };
    mutate(() => {
        getWeight().entries.push(entry);
    }, {kind: "weight", id: entry.id});
    return entry;
}

export function updateWeightEntry(p: IPlannerPlugin, id: string, patch: Partial<Omit<WeightEntry, "id">>): void {
    mutate(() => {
        const e = getWeight().entries.find(x => x.id === id);
        if (!e) return;
        if (patch.date && isValidKey(patch.date)) e.date = patch.date;
        if (patch.weight !== undefined) {
            const w = Math.round(Number(patch.weight) * 100) / 100;
            if (w > 0 && w < 1000) e.weight = w;
        }
        if (patch.note !== undefined) e.note = String(patch.note || "").trim().slice(0, 200) || undefined;
        e.updatedAt = Date.now();
    }, {kind: "weight-update", id});
}

export function deleteWeightEntry(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const w = getWeight();
        w.entries = w.entries.filter(e => e.id !== id);
    }, {kind: "weight-delete", id});
}

export function setWeightGoal(p: IPlannerPlugin, patch: Partial<WeightGoal>): void {
    mutate(() => {
        const goal = getWeight().goal;
        if (patch.startWeight !== undefined) {
            const v = Number(patch.startWeight);
            goal.startWeight = Number.isFinite(v) && v > 0 && v < 1000 ? Math.round(v * 100) / 100 : null;
        }
        if (patch.targetWeight !== undefined) {
            const v = Number(patch.targetWeight);
            goal.targetWeight = Number.isFinite(v) && v > 0 && v < 1000 ? Math.round(v * 100) / 100 : null;
        }
    }, {kind: "weight-goal"});
}

export function getCountdowns(): Countdown[] {
    return cached.countdowns.slice().sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return a.order - b.order;
    });
}

export function addCountdown(p: IPlannerPlugin, input: Partial<Countdown>): Countdown | null {
    if (!input.date) return null;
    const cd: Countdown = {
        id: newId("c"),
        title: input.title || "新倒数日",
        date: input.date,
        time: input.time,
        kind: input.kind || "until",
        repeatYearly: input.repeatYearly || false,
        color: input.color || "#8257c9",
        icon: input.icon || "📅",
        note: input.note || "",
        pinned: input.pinned || false,
        order: nextOrder(cached.countdowns),
    };
    return mutate(() => {
        cached.countdowns.push(cd);
        return cd;
    }, {kind: "countdown", id: cd.id});
}

export function updateCountdown(p: IPlannerPlugin, id: string, patch: Partial<Countdown>): void {
    mutate(() => {
        const c = cached.countdowns.find(x => x.id === id);
        if (c) Object.assign(c, patch);
    }, {kind: "countdown", id});
}

export function deleteCountdown(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        cached.countdowns = normalizeOrder(cached.countdowns.filter(c => c.id !== id));
    }, {kind: "countdown", id});
}

export function reorderCountdown(p: IPlannerPlugin, id: string, toIndex: number): void {
    mutate(() => {
        const list = cached.countdowns.slice().sort((a, b) => a.order - b.order);
        const from = list.findIndex(c => c.id === id);
        if (from < 0) return;
        const target = Math.max(0, Math.min(list.length - 1, toIndex));
        if (from === target) return;
        const [item] = list.splice(from, 1);
        list.splice(target, 0, item);
        cached.countdowns = normalizeOrder(list);
    }, {kind: "countdown", id});
}

// ==== 专注会话 ====

export function addSession(p: IPlannerPlugin, s: FocusSession): void {
    mutate(() => {
        cached.sessions.push(s);
        // 会话只保留最近 2000 条,防止长期积累把 json 撑到几 MB
        if (cached.sessions.length > 2000) {
            cached.sessions = cached.sessions.slice(cached.sessions.length - 2000);
        }
        // 时长回填到关联任务
        if (s.taskId) {
            const t = cached.tasks.find(x => x.id === s.taskId);
            if (t) {
                t.spentSec += s.seconds;
                if (s.mode === "pomodoro" && s.phase === "focus") {
                    t.donePomodoros = (t.donePomodoros || 0) + 1;
                }
            }
        }
        // 关联习惯:一个「专注」番茄完成 → 该习惯当天 +1(达 target 即算打卡完成)。
        // 只在**番茄模式的专注段**累计 —— 休息段和单纯的正计时不算,否则喝水 8 杯
        // 这种计数型习惯会被无关的计时意外打满。
        if (s.habitId && s.mode === "pomodoro" && s.phase === "focus") {
            const map = cached.checkins[s.habitId] || (cached.checkins[s.habitId] = {});
            const prev = map[s.dateKey]?.count || 0;
            map[s.dateKey] = {...(map[s.dateKey] || {count: 0, note: undefined, at: 0}), count: prev + 1, at: Date.now()};
        }
    }, {kind: "session", id: s.id});
}

export function getSessions(): FocusSession[] {
    return cached.sessions.slice();
}

// ==== 财务记账 ====

export function getFinance(): FinanceData {
    if (!cached.finance) {
        cached.finance = {
            version: 1, entries: [], budgets: {}, startingBalance: 0,
            buckets: createDefaultSavingsBuckets(), recurring: [], incomeModes: {}, manualIncome: {},
            manualIncomeSources: [], incomeCategories: DEFAULT_INCOME_CATEGORIES.slice(), expenseCategories: [], budgetPlans: {},
            bankCards: [], bankSettings: createDefaultBankCardSettings(),
        };
    }
    if (!Array.isArray(cached.finance.buckets)) cached.finance.buckets = createDefaultSavingsBuckets();
    if (!cached.finance.buckets.some(b => b.id === EMERGENCY_FUND_ID)) {
        cached.finance.buckets.unshift({id: EMERGENCY_FUND_ID, name: "应急基金", kind: "reserve", log: {}});
    }
    if (!Array.isArray(cached.finance.recurring)) cached.finance.recurring = [];
    if (typeof cached.finance.startingBalance !== "number") cached.finance.startingBalance = 0;
    if (!cached.finance.incomeModes || typeof cached.finance.incomeModes !== "object") cached.finance.incomeModes = {};
    if (!cached.finance.manualIncome || typeof cached.finance.manualIncome !== "object") cached.finance.manualIncome = {};
    if (!Array.isArray(cached.finance.manualIncomeSources)) cached.finance.manualIncomeSources = [];
    if (!Array.isArray(cached.finance.incomeCategories)) cached.finance.incomeCategories = [];
    if (!cached.finance.budgetPlans || typeof cached.finance.budgetPlans !== "object") cached.finance.budgetPlans = {};
    if (!Array.isArray(cached.finance.bankCards)) cached.finance.bankCards = [];
    if (!cached.finance.bankSettings || typeof cached.finance.bankSettings !== "object") {
        cached.finance.bankSettings = createDefaultBankCardSettings();
    }
    if (!Number.isFinite(Number(cached.finance.bankSettings.dailySwipeLimit))) cached.finance.bankSettings.dailySwipeLimit = 6;
    if (!Number.isFinite(Number(cached.finance.bankSettings.reminderLeadDays))) cached.finance.bankSettings.reminderLeadDays = 2;
    return cached.finance;
}

// ==== 银行卡管理（信用卡还款 / 免年费刷卡总任务 / 储蓄卡活跃账户）====

export interface BankSyncSummary {
    created: number;
    updated: number;
    completed: number;
    removed: number;
    pendingSwipes: number;
}

function ensureBankTaskList(p: IPlannerPlugin): string {
    const f = getFinance();
    let list = f.bankSettings.taskListId ? cached.lists.find(l => l.id === f.bankSettings.taskListId) : undefined;
    if (!list) list = cached.lists.find(l => l.name === "银行卡任务");
    if (!list) list = addTaskList(p, "银行卡任务", "#3b82f6", "💳");
    if (f.bankSettings.taskListId !== list.id) {
        mutate(() => {
            getFinance().bankSettings.taskListId = list!.id;
        }, {kind: "finance-bank-settings", id: list!.id});
    }
    return list.id;
}

export function getBankCards(): BankCard[] {
    const today = todayKey();
    return getFinance().bankCards.map(c => rollBankCardCycles(c, today));
}

export function getBankCardSettings(): BankCardSettings {
    return {...getFinance().bankSettings};
}

export function addBankCard(p: IPlannerPlugin, input: Partial<BankCard>): BankCard | null {
    const today = todayKey();
    const kind: BankCardKind = input.kind === "debit" ? "debit" : "credit";
    const bankName = String(input.bankName || "").trim().slice(0, 40);
    const cardName = String(input.cardName || "").trim().slice(0, 40);
    if (!bankName || !cardName) return null;
    const base: any = {
        ...input,
        id: newId("bc"), kind, bankName, cardName,
        createdAt: Date.now(), updatedAt: Date.now(),
        repaymentTaskId: undefined, activityTaskId: undefined,
    };
    if (kind === "credit") {
        base.repaymentLeadDays = input.repaymentLeadDays ?? 3;
        if (base.repaymentDay !== undefined && base.repaymentDay !== null && base.repaymentDay !== "") {
            base.repaymentDay = Math.max(1, Math.min(31, Math.round(Number(base.repaymentDay) || 20)));
            base.nextRepaymentDue = nextMonthlyDue(today, base.repaymentDay);
        }
        const md = normalizeMonthDay(String(input.annualFeeMonthDay || ""));
        if (md) {
            base.annualFeeMonthDay = md;
            base.currentCycleDue = nextAnnualFeeDate(today, md);
            base.nextCycleDue = addYears(base.currentCycleDue, 1);
        } else {
            base.annualFeeMonthDay = undefined;
            base.currentCycleDue = undefined;
            base.nextCycleDue = undefined;
        }
    } else {
        base.activityIntervalDays = input.activityIntervalDays ?? 90;
        base.lastActiveDate = input.lastActiveDate && isValidKey(input.lastActiveDate) ? input.lastActiveDate : today;
        base.nextActiveDue = addDays(base.lastActiveDate, Math.max(1, Math.round(Number(base.activityIntervalDays) || 90)));
    }
    const card = sanitizeBankCard(base);
    if (!card) return null;
    mutate(() => {
        getFinance().bankCards.push(card);
    }, {kind: "finance-bankcard", id: card.id});
    return card;
}

export function updateBankCard(p: IPlannerPlugin, id: string, patch: Partial<BankCard>): BankCard | null {
    const f = getFinance();
    const idx = f.bankCards.findIndex(c => c.id === id);
    if (idx < 0) return null;
    const old = f.bankCards[idx];
    const today = todayKey();
    const oldKind = old.kind;
    const kind: BankCardKind = patch.kind === "debit" ? "debit" : patch.kind === "credit" ? "credit" : old.kind;
    if (patch.bankName !== undefined && !String(patch.bankName).trim()) return null;
    if (patch.cardName !== undefined && !String(patch.cardName).trim()) return null;
    const merged: any = {...old, ...patch, id: old.id, kind, updatedAt: Date.now()};
    if (kind === "credit") {
        if (patch.repaymentDay !== undefined && merged.repaymentDay !== old.repaymentDay) {
            const d = Math.max(1, Math.min(31, Math.round(Number(merged.repaymentDay) || 20)));
            merged.repaymentDay = d;
            merged.nextRepaymentDue = nextMonthlyDue(today, d);
        } else if (merged.repaymentDay && (!merged.nextRepaymentDue || !isValidKey(merged.nextRepaymentDue))) {
            merged.nextRepaymentDue = nextMonthlyDue(today, Math.max(1, Math.min(31, Math.round(Number(merged.repaymentDay) || 20))));
        }
        if (patch.annualFeeMonthDay !== undefined || old.annualFeeMonthDay !== merged.annualFeeMonthDay || !old.currentCycleDue || !old.nextCycleDue) {
            const md = normalizeMonthDay(String(merged.annualFeeMonthDay || ""));
            if (md) {
                const feeChanged = md !== old.annualFeeMonthDay || !old.currentCycleDue;
                merged.annualFeeMonthDay = md;
                if (feeChanged) {
                    merged.currentCycleDue = nextAnnualFeeDate(today, md);
                    merged.nextCycleDue = addYears(merged.currentCycleDue, 1);
                }
            } else {
                merged.annualFeeMonthDay = undefined;
                merged.currentCycleDue = undefined;
                merged.nextCycleDue = undefined;
            }
        }
        merged.activityIntervalDays = undefined;
        merged.lastActiveDate = undefined;
        merged.nextActiveDue = undefined;
        merged.activityAction = undefined;
        merged.managementFeeNote = undefined;
        delete merged.activityTaskId;
        if (oldKind !== kind) delete merged.repaymentTaskId;
    } else {
        if (patch.activityIntervalDays !== undefined) {
            merged.activityIntervalDays = Math.max(1, Math.min(3650, Math.round(Number(patch.activityIntervalDays) || 90)));
        }
        if (patch.lastActiveDate !== undefined && isValidKey(String(patch.lastActiveDate || ""))) {
            merged.lastActiveDate = patch.lastActiveDate;
        }
        if (!merged.lastActiveDate || !isValidKey(merged.lastActiveDate)) merged.lastActiveDate = today;
        if (oldKind !== kind) merged.lastActiveDate = today;
        const interval = Math.max(1, Math.round(Number(merged.activityIntervalDays) || 90));
        if (oldKind !== kind || patch.activityIntervalDays !== undefined || patch.lastActiveDate !== undefined || !merged.nextActiveDue) {
            merged.nextActiveDue = addDays(merged.lastActiveDate, interval);
        }
        merged.billDay = undefined;
        merged.repaymentDay = undefined;
        merged.repaymentLeadDays = undefined;
        merged.lastRepaymentDate = undefined;
        merged.nextRepaymentDue = undefined;
        merged.annualFeeAmount = undefined;
        merged.annualFeeMonthDay = undefined;
        merged.currentCycleDue = undefined;
        merged.nextCycleDue = undefined;
        merged.currentRequired = 0;
        merged.currentDone = 0;
        merged.nextRequired = 0;
        merged.nextDone = 0;
        delete merged.repaymentTaskId;
    }
    const card = sanitizeBankCard(merged);
    if (!card) return null;
    moveExistingBankTaskIds(old, card);
    mutate(() => {
        const list = getFinance().bankCards;
        const i = list.findIndex(c => c.id === id);
        if (i >= 0) list[i] = card;
    }, {kind: "finance-bankcard-update", id});
    return card;
}

function moveExistingBankTaskIds(prev: BankCard, next: BankCard): void {
    if (next.kind === "credit" && prev.repaymentTaskId) next.repaymentTaskId = prev.repaymentTaskId;
    if (next.kind === "debit" && prev.activityTaskId) next.activityTaskId = prev.activityTaskId;
}

export function deleteBankCard(p: IPlannerPlugin, id: string): void {
    const f = getFinance();
    const card = f.bankCards.find(c => c.id === id);
    if (!card) return;
    if (card.repaymentTaskId) deleteTask(p, card.repaymentTaskId);
    if (card.activityTaskId) deleteTask(p, card.activityTaskId);
    mutate(() => {
        getFinance().bankCards = getFinance().bankCards.filter(c => c.id !== id);
    }, {kind: "finance-bankcard", id});
}

export function adjustBankCardSwipe(
    p: IPlannerPlugin,
    id: string,
    cycle: BankFeeCycle,
    action: "inc" | "dec" | "done" | "reset",
): BankCard | null {
    const today = todayKey();
    const f = getFinance();
    const raw = f.bankCards.find(c => c.id === id);
    if (!raw) return null;
    let card = rollBankCardCycles(raw, today);
    const reqKey = cycle === "current" ? "currentRequired" : "nextRequired";
    const doneKey = cycle === "current" ? "currentDone" : "nextDone";
    const required = Math.max(0, Math.round(Number(card[reqKey]) || 0));
    const done = Math.max(0, Math.round(Number(card[doneKey]) || 0));
    let nextDone = done;
    if (action === "inc") nextDone = Math.min(required, done + 1);
    else if (action === "dec") nextDone = Math.max(0, done - 1);
    else if (action === "done") nextDone = required;
    else if (action === "reset") nextDone = 0;
    card = {...card, [doneKey]: nextDone, updatedAt: Date.now()};
    mutate(() => {
        const list = getFinance().bankCards;
        const i = list.findIndex(c => c.id === id);
        if (i >= 0) list[i] = card;
    }, {kind: "finance-bankcard-swipe", id});
    return card;
}

export function markBankCardRepaid(p: IPlannerPlugin, id: string): boolean {
    const today = todayKey();
    const f = getFinance();
    const raw = f.bankCards.find(c => c.id === id);
    if (!raw || raw.kind !== "credit" || !raw.repaymentDay) return false;
    const day = Math.max(1, Math.min(31, Math.round(raw.repaymentDay)));
    let card = rollBankCardCycles(raw, today);
    const task = card.repaymentTaskId ? getTask(card.repaymentTaskId) : undefined;
    const baseDue = card.nextRepaymentDue && isValidKey(card.nextRepaymentDue) && card.nextRepaymentDue > today
        ? card.nextRepaymentDue
        : today;
    const nextDue = nextMonthlyDueAfter(baseDue, day);
    card = {...card, lastRepaymentDate: today, nextRepaymentDue: nextDue, updatedAt: Date.now()};
    mutate(() => {
        const list = getFinance().bankCards;
        const i = list.findIndex(c => c.id === id);
        if (i >= 0) list[i] = card;
    }, {kind: "finance-bankcard-repay", id});
    if (task && task.status !== "done") {
        updateTask(p, task.id, {status: "todo", doneAt: undefined, due: nextDue});
    }
    return true;
}

export function markBankCardActive(p: IPlannerPlugin, id: string): boolean {
    const today = todayKey();
    const f = getFinance();
    const raw = f.bankCards.find(c => c.id === id);
    if (!raw || raw.kind !== "debit") return false;
    const interval = Math.max(1, Math.round(Number(raw.activityIntervalDays) || 90));
    const nextDue = addDays(today, interval);
    const card: BankCard = {...raw, lastActiveDate: today, nextActiveDue: nextDue, updatedAt: Date.now()};
    mutate(() => {
        const list = getFinance().bankCards;
        const i = list.findIndex(c => c.id === id);
        if (i >= 0) list[i] = card;
    }, {kind: "finance-bankcard-active", id});
    if (card.activityTaskId) {
        const task = getTask(card.activityTaskId);
        if (task && task.status !== "done") {
            updateTask(p, task.id, {status: "todo", doneAt: undefined, due: nextDue});
        }
    }
    return true;
}

export function updateBankCardSettings(p: IPlannerPlugin, patch: Partial<BankCardSettings>): BankCardSettings {
    const f = getFinance();
    const s = f.bankSettings;
    mutate(() => {
        if (patch.dailySwipeLimit !== undefined) {
            s.dailySwipeLimit = Math.max(1, Math.min(99, Math.round(Number(patch.dailySwipeLimit) || 6)));
        }
        if (patch.reminderLeadDays !== undefined) {
            s.reminderLeadDays = Math.max(0, Math.min(365, Math.round(Number(patch.reminderLeadDays) || 0)));
        }
        if (patch.planStartDate !== undefined) {
            if (isValidKey(String(patch.planStartDate || ""))) s.planStartDate = patch.planStartDate;
            else delete s.planStartDate;
        }
    }, {kind: "finance-bank-settings", id: "bank"});
    return {...s};
}

function applyTaskPatch(p: IPlannerPlugin, task: Task, patch: Partial<Task>): boolean {
    let changed = false;
    for (const k of Object.keys(patch) as Array<keyof Task>) {
        const a = task[k];
        const b = patch[k];
        if (JSON.stringify(a) !== JSON.stringify(b)) {
            changed = true;
            break;
        }
    }
    if (changed) updateTask(p, task.id, patch);
    return changed;
}

function buildMasterTaskNote(plan: ReturnType<typeof buildBankSwipePlan>, settings: BankCardSettings): string {
    const lines: string[] = [];
    lines.push("多张信用卡免年费任务合并为一个总任务，按年费收取日从早到晚分配优先级（P1 最高）。");
    lines.push(`每天计划刷 ${plan.dailySwipeLimit} 笔，剩余共 ${plan.totalRemaining} 笔，预计需要 ${plan.requiredDays} 天完成。`);
    if (plan.completionDate) lines.push(`预计完成日：${plan.completionDate}；提前 ${plan.reminderLeadDays} 天提醒（${plan.reminderDate || plan.completionDate}）。`);
    lines.push("");
    lines.push("各卡免年费进度与优先级：");
    plan.obligations.forEach(o => {
        const risk = o.risk ? `，⚠ 按当前每天 ${plan.dailySwipeLimit} 笔预计 ${o.plannedFinishDate} 完成，比收取日晚 ${o.riskDays} 天` : "";
        lines.push(`${o.priorityLabel} ${o.bankName} ${o.cardName} ${o.cycleLabel}：${o.done}/${o.required}，还差 ${o.remaining} 笔，${o.dueDate} 收取${o.overdue ? "（已过收取日）" : `（还有 ${o.daysLeft} 天）`}${risk}`);
    });
    lines.push("");
    lines.push(`每日自动拆分（从 ${plan.startDate} 开始）：`);
    const shown = plan.dailyPlans.slice(0, 31);
    shown.forEach(d => lines.push(`${d.date}：${bankDailyPlanLine(d)}（${d.total} 笔）`));
    if (plan.dailyPlans.length > shown.length) lines.push(`… 共 ${plan.requiredDays} 天，剩余 ${plan.dailyPlans.length - shown.length} 天请见财务页银行卡管理`);
    lines.push("");
    lines.push("提示：多数银行仅统计消费/计积分交易，存款、取现、转账通常不计入免年费笔数，退货会扣减；具体以发卡行规则为准。");
    return lines.join("\n");
}

/**
 * 把银行卡状态同步为规划器任务：
 * - 每张信用卡一条还款任务（到期前 repaymentLeadDays 天提醒）；
 * - 每张储蓄卡一条活跃账户任务；
 * - 所有信用卡的免年费刷卡需求合并为一条「信用卡免年费总任务」，包含各卡优先级、自动拆分天数与提前提醒。
 */
export function syncBankTasks(p: IPlannerPlugin): BankSyncSummary {
    const today = todayKey();
    const f = getFinance();
    const summary: BankSyncSummary = {created: 0, updated: 0, completed: 0, removed: 0, pendingSwipes: 0};
    const beforeCardsJson = JSON.stringify(f.bankCards);
    const cards: BankCard[] = f.bankCards.map(c => rollBankCardCycles(c, today));
    let cardsDirty = JSON.stringify(cards) !== beforeCardsJson;
    const settings = f.bankSettings;
    let settingsDirty = false;

    if (!cards.length && !settings.masterTaskId) {
        if (cardsDirty) mutate(() => { getFinance().bankCards = cards; }, {kind: "finance-bank-roll", id: today});
        return summary;
    }
    const listId = ensureBankTaskList(p);
    if (settings.taskListId !== listId) settingsDirty = true;

    const tasksAll = () => cached.tasks;
    const findLinked = (id?: string) => id ? tasksAll().find(t => t.id === id) : undefined;

    for (let i = 0; i < cards.length; i++) {
        let card = cards[i];
        let changed = false;
        if (card.kind === "credit") {
            // —— 信用卡还款任务 ——
            if (card.repaymentDay) {
                const day = Math.max(1, Math.min(31, Math.round(card.repaymentDay)));
                let linked = findLinked(card.repaymentTaskId);
                if (linked && linked.status === "done") {
                    const baseDue = card.nextRepaymentDue && isValidKey(card.nextRepaymentDue) && card.nextRepaymentDue > today
                        ? card.nextRepaymentDue
                        : today;
                    const nextDue = nextMonthlyDueAfter(baseDue, day);
                    card = {...card, lastRepaymentDate: today, nextRepaymentDue: nextDue, updatedAt: Date.now()};
                    updateTask(p, linked.id, {status: "todo", doneAt: undefined, due: nextDue});
                    linked = getTask(linked.id);
                    changed = true;
                    summary.updated++;
                }
                if (!card.nextRepaymentDue || !isValidKey(card.nextRepaymentDue)) {
                    card = {...card, nextRepaymentDue: nextMonthlyDue(today, day), updatedAt: Date.now()};
                    changed = true;
                }
                const due = card.nextRepaymentDue as string;
                const leadDays = Math.max(0, Math.min(60, Math.round(Number(card.repaymentLeadDays ?? 3))));
                const daysLeft = diffDays(today, due);
                const priority: 0 | 1 | 2 | 3 = daysLeft <= 0 ? 3 : daysLeft <= 3 ? 2 : 1;
                const title = `信用卡还款：${card.bankName} ${card.cardName}`;
                const note = [
                    `每月 ${day} 日到期还款（账单日 ${card.billDay || "未设置"} 日）。`,
                    `建议到期前 ${leadDays} 天检查自动还款/账户余额；多数银行提供约 3 天宽限期，以发卡行规则为准。`,
                    "在任务列表勾选完成后会自动记录本次还款，并顺延到下一个还款日。",
                    card.note ? `备注：${card.note}` : "",
                ].filter(Boolean).join("\n");
                const patch: Partial<Task> = {
                    title, note, status: "todo", due, dueTime: "09:00",
                    remindAt: leadDays === 0 ? "09:00" : undefined,
                    priority, listId, tags: ["银行卡", "信用卡还款"],
                    remindBefore: leadDays > 0 ? leadDays * 1440 : undefined,
                    recur: undefined,
                };
                if (!linked) {
                    const created = addTask(p, patch);
                    card = {...card, repaymentTaskId: created.id};
                    changed = true;
                    summary.created++;
                } else if (applyTaskPatch(p, linked, patch)) {
                    summary.updated++;
                }
            } else if (card.repaymentTaskId) {
                const linked = findLinked(card.repaymentTaskId);
                if (linked) deleteTask(p, linked.id);
                const {repaymentTaskId: _drop, ...rest} = card;
                card = rest as BankCard;
                changed = true;
                summary.removed++;
            }

            // —— 信用卡免年费状态校验：任务由总任务统一维护，不单独建任务 ——
        } else {
            // —— 储蓄卡活跃账户任务 ——
            const interval = Math.max(1, Math.round(Number(card.activityIntervalDays) || 90));
            let linked = findLinked(card.activityTaskId);
            if (linked && linked.status === "done") {
                const nextDue = addDays(today, interval);
                card = {...card, lastActiveDate: today, nextActiveDue: nextDue, updatedAt: Date.now()};
                updateTask(p, linked.id, {status: "todo", doneAt: undefined, due: nextDue});
                linked = getTask(linked.id);
                changed = true;
                summary.updated++;
            }
            if (!card.nextActiveDue || !isValidKey(card.nextActiveDue)) {
                card = {...card, nextActiveDue: bankCardActiveDue(card, today), updatedAt: Date.now()};
                changed = true;
            }
            const due = card.nextActiveDue as string;
            const daysLeft = diffDays(today, due);
            const priority: 0 | 1 | 2 | 3 = daysLeft <= 0 ? 2 : daysLeft <= 7 ? 1 : 0;
            const action = card.activityAction || "发生 1 笔主动交易（消费 / 转账 / 缴费）";
            const title = `储蓄卡活跃：${card.bankName} ${card.cardName}`;
            const note = [
                `每 ${interval} 天至少活跃一次：${action}。`,
                `上次活跃：${card.lastActiveDate || "未记录"}；下次到期：${due}。`,
                card.managementFeeNote ? `账户管理费/余额提示：${card.managementFeeNote}` : "",
                "在任务列表勾选完成后会自动记录本次活跃，并顺延到下一个活跃周期。",
                "提示：长期无主动交易可能被暂停非柜面业务或转为睡眠账户；以发卡行规则为准。",
                card.note ? `备注：${card.note}` : "",
            ].filter(Boolean).join("\n");
            const leadDays = Math.max(1, Math.min(7, Math.round(Number(settings.reminderLeadDays) || 2)));
            const patch: Partial<Task> = {
                title, note, status: "todo", due, dueTime: "09:00",
                priority, listId, tags: ["银行卡", "储蓄卡活跃"],
                remindBefore: leadDays * 1440,
                recur: undefined,
            };
            if (!linked) {
                const created = addTask(p, patch);
                card = {...card, activityTaskId: created.id};
                changed = true;
                summary.created++;
            } else if (applyTaskPatch(p, linked, patch)) {
                summary.updated++;
            }
        }
        if (changed) {
            if (JSON.stringify(cards[i]) !== JSON.stringify(card)) cardsDirty = true;
            cards[i] = card;
        }
    }

    // —— 多张信用卡免年费：合并为一个总任务 ——
    const plan = buildBankSwipePlan(cards, settings, today);
    summary.pendingSwipes = plan.totalRemaining;
    let master = findLinked(settings.masterTaskId);
    if (plan.totalRemaining > 0) {
        const subtasks: Subtask[] = plan.obligations.map(o => ({
            id: `ob-${o.cardId}-${o.cycle}`,
            title: `[${o.priorityLabel}] ${o.bankName} ${o.cardName} ${o.cycleLabel}：${o.done}/${o.required}，${o.dueDate} 收取${o.overdue ? "（已过收取日）" : ""}${o.risk ? ` ⚠ 可能晚 ${o.riskDays} 天` : ""}`,
            done: false,
        }));
        const title = `信用卡免年费总任务：剩 ${plan.totalRemaining} 笔 · 每天 ${plan.dailySwipeLimit} 笔 · 约 ${plan.requiredDays} 天`;
        const note = buildMasterTaskNote(plan, settings);
        const patch: Partial<Task> = {
            title, note, status: "todo", due: plan.completionDate, dueTime: "09:00",
            remindAt: plan.reminderLeadDays === 0 ? "09:00" : undefined,
            doneAt: undefined, priority: 3, listId, tags: ["银行卡", "信用卡免年费"],
            subtasks, remindBefore: plan.reminderLeadDays > 0 ? plan.reminderLeadDays * 1440 : undefined,
            recur: undefined,
        };
        if (!master) {
            const created = addTask(p, patch);
            settings.masterTaskId = created.id;
            settingsDirty = true;
            summary.created++;
        } else if (applyTaskPatch(p, master, patch)) {
            summary.updated++;
        }
    } else if (master) {
        const doneSubtasks = master.subtasks.map(s => ({...s, done: true}));
        const patch: Partial<Task> = {
            title: "信用卡免年费总任务：全部达标 ✓",
            note: "所有已配置的信用卡免年费刷卡任务均已达标。新增卡片或调整年费条件后会自动重新激活总任务。",
            status: "done", doneAt: master.doneAt || Date.now(), due: undefined, dueTime: undefined,
            remindAt: undefined, remindBefore: undefined, subtasks: doneSubtasks, listId, priority: 0,
        };
        if (applyTaskPatch(p, master, patch)) summary.completed++;
    }

    if (cardsDirty) {
        mutate(() => { getFinance().bankCards = cards; }, {kind: "finance-bank-roll", id: today});
    }
    if (settingsDirty) {
        mutate(() => { getFinance().bankSettings = settings; }, {kind: "finance-bank-settings", id: "sync"});
    }
    return summary;
}

/** 在任务列表勾选完成银行卡关联任务时，回写银行卡状态并自动续上下一个周期 */
function handleBankTaskCompletion(p: IPlannerPlugin, taskId: string): void {
    const today = todayKey();
    const f = getFinance();
    const task = getTask(taskId);
    if (!task || task.status !== "done") return;
    if (f.bankSettings.masterTaskId === taskId) {
        const cards = f.bankCards.map(c => {
            const rolled = rollBankCardCycles(c, today);
            if (rolled.kind !== "credit" || !rolled.annualFeeMonthDay) return c;
            return {
                ...rolled,
                currentDone: Math.max(0, rolled.currentRequired || 0),
                nextDone: Math.max(0, rolled.nextRequired || 0),
                updatedAt: Date.now(),
            };
        });
        mutate(() => { getFinance().bankCards = cards; }, {kind: "finance-bankcard-master", id: taskId});
        syncBankTasks(p);
        return;
    }
    const cardIdx = f.bankCards.findIndex(c => c.repaymentTaskId === taskId || c.activityTaskId === taskId);
    if (cardIdx < 0) return;
    const raw = f.bankCards[cardIdx];
    if (raw.kind === "credit" && raw.repaymentTaskId === taskId) {
        const day = Math.max(1, Math.min(31, Math.round(Number(raw.repaymentDay) || 1)));
        const baseDue = raw.nextRepaymentDue && isValidKey(raw.nextRepaymentDue) && raw.nextRepaymentDue > today
            ? raw.nextRepaymentDue
            : task.due && isValidKey(task.due) && task.due > today ? task.due : today;
        const nextDue = nextMonthlyDueAfter(baseDue, day);
        mutate(() => {
            const i = getFinance().bankCards.findIndex(c => c.id === raw.id);
            if (i >= 0) {
                getFinance().bankCards[i] = {
                    ...rollBankCardCycles(getFinance().bankCards[i], today),
                    lastRepaymentDate: today,
                    nextRepaymentDue: nextDue,
                    updatedAt: Date.now(),
                };
            }
        }, {kind: "finance-bankcard-repay", id: raw.id});
        updateTask(p, taskId, {status: "todo", doneAt: undefined, due: nextDue});
    } else if (raw.kind === "debit" && raw.activityTaskId === taskId) {
        const interval = Math.max(1, Math.round(Number(raw.activityIntervalDays) || 90));
        const nextDue = addDays(today, interval);
        mutate(() => {
            const i = getFinance().bankCards.findIndex(c => c.id === raw.id);
            if (i >= 0) {
                getFinance().bankCards[i] = {
                    ...getFinance().bankCards[i],
                    lastActiveDate: today,
                    nextActiveDue: nextDue,
                    updatedAt: Date.now(),
                };
            }
        }, {kind: "finance-bankcard-active", id: raw.id});
        updateTask(p, taskId, {status: "todo", doneAt: undefined, due: nextDue});
    }
}

export function addFinanceEntry(
    p: IPlannerPlugin,
    input: {kind?: FinanceEntry["kind"]; amount: number; category?: string; note?: string; date?: string},
): FinanceEntry | null {
    const amount = Math.round(Math.abs(Number(input.amount) || 0) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const entry: FinanceEntry = {
        id: newId("fin"),
        kind: input.kind === "income" ? "income" : "expense",
        amount,
        category: String(input.category || "").trim().slice(0, 30) || "其他",
        note: String(input.note || "").slice(0, 200),
        date: input.date && isValidKey(input.date) ? input.date : todayKey(),
        createdAt: Date.now(),
    };
    mutate(() => {
        getFinance().entries.push(entry);
    }, {kind: "finance", id: entry.id});
    return entry;
}

export function updateFinanceEntry(p: IPlannerPlugin, id: string, patch: Partial<Omit<FinanceEntry, "id" | "createdAt">>): void {
    mutate(() => {
        const entry = getFinance().entries.find(e => e.id === id);
        if (!entry) return;
        if (patch.kind === "income" || patch.kind === "expense") entry.kind = patch.kind;
        if (patch.amount !== undefined) {
            const amount = Math.round(Math.abs(Number(patch.amount) || 0) * 100) / 100;
            if (amount > 0) entry.amount = amount;
        }
        if (patch.category !== undefined) entry.category = String(patch.category || "").trim().slice(0, 30) || "其他";
        if (patch.note !== undefined) entry.note = String(patch.note || "").slice(0, 200);
        if (patch.date !== undefined && isValidKey(patch.date)) entry.date = String(patch.date);
    }, {kind: "finance-update", id});
}

export function deleteFinanceEntry(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const f = getFinance();
        f.entries = f.entries.filter(e => e.id !== id);
    }, {kind: "finance-delete", id});
}

export function setFinanceBudget(p: IPlannerPlugin, monthKey: string, amount: number): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const f = getFinance();
        const v = Math.round(Math.max(0, Number(amount) || 0) * 100) / 100;
        if (v > 0) f.budgets[monthKey] = v;
        else delete f.budgets[monthKey];
    }, {kind: "finance-budget", month: monthKey});
}

export function setFinanceStartingBalance(p: IPlannerPlugin, amount: number): void {
    const v = Math.round((Number(amount) || 0) * 100) / 100;
    mutate(() => {
        getFinance().startingBalance = v;
    }, {kind: "finance-starting-balance"});
}

/** 设置某月收入口径（plan 计划预计 / fact 实际 / manual 手动） */
export function setFinanceIncomeMode(p: IPlannerPlugin, monthKey: string, mode: FinanceIncomeMode): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    if (mode !== "plan" && mode !== "fact" && mode !== "manual") return;
    mutate(() => {
        getFinance().incomeModes[monthKey] = mode;
    }, {kind: "finance-income-mode", month: monthKey});
}

/** 设置某月手动收入覆盖；传入 null/NaN 清除覆盖（回退账本手动进账） */
export function setFinanceManualIncome(p: IPlannerPlugin, monthKey: string, amount: number | null): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const f = getFinance();
        if (amount === null || !Number.isFinite(Number(amount))) {
            delete f.manualIncome[monthKey];
            return;
        }
        const v = Math.round(Math.max(0, Number(amount)) * 100) / 100;
        f.manualIncome[monthKey] = v;
    }, {kind: "finance-manual-income", month: monthKey});
}

// ==== 工作收入分析（额外收入来源与收入分类）====

export function addFinanceIncomeSource(
    p: IPlannerPlugin,
    input: {name: string; amount: number; date?: string; category?: string},
): FinanceIncomeSource | null {
    const name = String(input.name || "").trim().slice(0, 60);
    const amount = Math.round(Math.abs(Number(input.amount) || 0) * 100) / 100;
    if (!name || !(amount > 0)) return null;
    const category = String(input.category || "").trim().slice(0, 30) || "其他";
    const source: FinanceIncomeSource = {
        id: newId("fis"),
        name,
        amount,
        date: input.date && isValidKey(input.date) ? input.date : todayKey(),
        category,
        createdAt: Date.now(),
    };
    mutate(() => {
        const f = getFinance();
        if (!f.incomeCategories.length) f.incomeCategories = DEFAULT_INCOME_CATEGORIES.slice();
        f.manualIncomeSources.push(source);
        if (!f.incomeCategories.includes(category)) f.incomeCategories.push(category);
    }, {kind: "finance-income-source-add", id: source.id});
    return source;
}

export function updateFinanceIncomeSource(
    p: IPlannerPlugin,
    id: string,
    patch: Partial<Pick<FinanceIncomeSource, "name" | "amount" | "date" | "category">>,
): void {
    mutate(() => {
        const f = getFinance();
        const src = f.manualIncomeSources.find(s => s.id === id);
        if (!src) return;
        if (patch.name !== undefined) {
            const name = String(patch.name || "").trim().slice(0, 60);
            if (name) src.name = name;
        }
        if (patch.amount !== undefined) {
            const amount = Math.round(Math.abs(Number(patch.amount) || 0) * 100) / 100;
            if (amount > 0) src.amount = Math.round(amount * 100) / 100;
        }
        if (patch.date !== undefined && isValidKey(patch.date)) src.date = String(patch.date);
        if (patch.category !== undefined) {
            src.category = String(patch.category || "").trim().slice(0, 30) || "其他";
            if (!f.incomeCategories.includes(src.category)) f.incomeCategories.push(src.category);
        }
    }, {kind: "finance-income-source-update", id});
}

export function deleteFinanceIncomeSource(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const f = getFinance();
        f.manualIncomeSources = f.manualIncomeSources.filter(s => s.id !== id);
    }, {kind: "finance-income-source-delete", id});
}

export function addFinanceIncomeCategory(p: IPlannerPlugin, name: string): boolean {
    const clean = String(name || "").trim().slice(0, 30);
    if (!clean) return false;
    const f = getFinance();
    if (f.incomeCategories.includes(clean)) return false;
    mutate(() => {
        const finance = getFinance();
        if (!finance.incomeCategories.length) finance.incomeCategories = DEFAULT_INCOME_CATEGORIES.slice();
        if (!finance.incomeCategories.includes(clean)) finance.incomeCategories.push(clean);
    }, {kind: "finance-income-category-add", id: clean});
    return true;
}

// ==== 自定义支出分类（Momentum FinanceTracker ExpenseCategories）====

export function addFinanceExpenseCategory(
    p: IPlannerPlugin,
    input: {name: string; icon?: string; keywords?: string[] | string},
): FinanceExpenseCategory | null {
    const name = String(input.name || "").trim().slice(0, 30);
    if (!name) return null;
    const f = getFinance();
    if (f.expenseCategories.some(c => c.name === name)) return null;
    const rawKeywords = Array.isArray(input.keywords)
        ? input.keywords
        : String(input.keywords || "").split(/[,，\s]+/);
    const keywords = Array.from(new Set(rawKeywords.map(k => String(k || "").trim().toLowerCase()).filter(Boolean))).slice(0, 30);
    const cat: FinanceExpenseCategory = {
        id: newId("fec"),
        name,
        icon: String(input.icon || "📦").trim().slice(0, 8) || "📦",
        keywords: keywords.length ? keywords : [name.toLowerCase()],
        createdAt: Date.now(),
    };
    mutate(() => {
        getFinance().expenseCategories.push(cat);
    }, {kind: "finance-expense-category-add", id: cat.id});
    return cat;
}

export function updateFinanceExpenseCategory(
    p: IPlannerPlugin,
    id: string,
    patch: {name?: string; icon?: string; keywords?: string[] | string},
): void {
    mutate(() => {
        const cat = getFinance().expenseCategories.find(c => c.id === id);
        if (!cat) return;
        if (patch.name !== undefined) {
            const name = String(patch.name || "").trim().slice(0, 30);
            if (name) cat.name = name;
        }
        if (patch.icon !== undefined) {
            cat.icon = String(patch.icon || "📦").trim().slice(0, 8) || "📦";
        }
        if (patch.keywords !== undefined) {
            const raw = Array.isArray(patch.keywords)
                ? patch.keywords
                : String(patch.keywords || "").split(/[,，\s]+/);
            const keywords = Array.from(new Set(raw.map(k => String(k || "").trim().toLowerCase()).filter(Boolean))).slice(0, 30);
            cat.keywords = keywords.length ? keywords : [cat.name.toLowerCase()];
        }
    }, {kind: "finance-expense-category-update", id});
}

export function deleteFinanceExpenseCategory(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const f = getFinance();
        f.expenseCategories = f.expenseCategories.filter(c => c.id !== id);
    }, {kind: "finance-expense-category-delete", id});
}

export function deleteFinanceIncomeCategory(p: IPlannerPlugin, name: string): void {
    mutate(() => {
        const f = getFinance();
        f.incomeCategories = f.incomeCategories.filter(c => c !== name);
    }, {kind: "finance-income-category-delete", id: name});
}

// ==== 月度预算分配计划（Momentum FinanceTracker Budget tab 按功能并入）====

export function emptyBudgetPlan(): MonthBudgetPlan {
    return {income: 0, categories: [], savings: [], rules: [], updatedAt: 0};
}

/** 预算结余 = 计划收入 - 支出分类额度合计 */
export function budgetPlanBalance(plan: MonthBudgetPlan): number {
    const spent = plan.categories.reduce((s, c) => s + (Number(c.amount) || 0), 0);
    return Math.round(((Number(plan.income) || 0) - spent) * 100) / 100;
}

/** 待分配金额 = 预算结余 - 储蓄分配合计 */
export function budgetPlanUnallocated(plan: MonthBudgetPlan): number {
    const saved = plan.savings.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    return Math.round((budgetPlanBalance(plan) - saved) * 100) / 100;
}

export function getBudgetPlan(monthKey: string): MonthBudgetPlan {
    return getFinance().budgetPlans[monthKey] || emptyBudgetPlan();
}

function ensureBudgetPlan(monthKey: string): MonthBudgetPlan {
    const f = getFinance();
    if (!f.budgetPlans[monthKey]) f.budgetPlans[monthKey] = emptyBudgetPlan();
    return f.budgetPlans[monthKey];
}

function prevMonthKey(monthKey: string): string {
    const [y, m] = monthKey.split("-").map(Number);
    const d = new Date(y, m - 2, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function setBudgetPlanIncome(p: IPlannerPlugin, monthKey: string, income: number): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        const v = Math.round(Math.max(0, Number(income) || 0) * 100) / 100;
        plan.income = v;
        // 与参考实现的 reactive 自动重算一致：按百分比分配且尚未填金额（或复制后为 0）的储蓄项随收入重算
        const balance = budgetPlanBalance(plan);
        for (const s of plan.savings) {
            if (s.percent > 0 && (s.amount === 0 || s.amount === undefined)) {
                s.amount = Math.round(Math.max(0, balance) * s.percent) / 100;
            }
        }
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
}

export function addBudgetPlanCategory(
    p: IPlannerPlugin,
    monthKey: string,
    input?: {name?: string; icon?: string; amount?: number},
): BudgetPlanCategory | null {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return null;
    const cat: BudgetPlanCategory = {
        id: newId("bpc"),
        name: String(input?.name || "").trim().slice(0, 40) || "新分类",
        icon: String(input?.icon || "").trim().slice(0, 8) || "📦",
        amount: Math.round(Math.max(0, Number(input?.amount) || 0) * 100) / 100,
        order: 0,
    };
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        cat.order = plan.categories.length;
        plan.categories.push(cat);
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
    return cat;
}

export function updateBudgetPlanCategory(
    p: IPlannerPlugin,
    monthKey: string,
    id: string,
    patch: Partial<Pick<BudgetPlanCategory, "name" | "icon" | "amount">>,
): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        const cat = plan.categories.find(c => c.id === id);
        if (!cat) return;
        if (patch.name !== undefined) {
            const name = String(patch.name || "").trim().slice(0, 40);
            if (name) cat.name = name;
        }
        if (patch.icon !== undefined) cat.icon = String(patch.icon || "").trim().slice(0, 8) || "📦";
        if (patch.amount !== undefined) {
            cat.amount = Math.round(Math.max(0, Number(patch.amount) || 0) * 100) / 100;
        }
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
}

export function deleteBudgetPlanCategory(p: IPlannerPlugin, monthKey: string, id: string): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        plan.categories = plan.categories.filter(c => c.id !== id).map((c, i) => ({...c, order: i}));
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
}

export function addBudgetPlanSavings(
    p: IPlannerPlugin,
    monthKey: string,
    input?: {name?: string; icon?: string; percent?: number; amount?: number},
): BudgetPlanSavings | null {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return null;
    const item: BudgetPlanSavings = {
        id: newId("bps"),
        name: String(input?.name || "").trim().slice(0, 40) || "新储蓄",
        icon: String(input?.icon || "").trim().slice(0, 8) || "🏦",
        amount: 0,
        percent: 0,
        order: 0,
    };
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        const balance = budgetPlanBalance(plan);
        if (input?.percent !== undefined) {
            item.percent = Math.min(100, Math.max(0, Math.round(Number(input.percent) * 100) / 100));
            item.amount = Math.round(Math.max(0, balance) * item.percent) / 100;
        } else if (input?.amount !== undefined) {
            item.amount = Math.round(Math.max(0, Number(input.amount) || 0) * 100) / 100;
            item.percent = balance > 0 ? Math.round((item.amount / balance) * 10000) / 100 : 0;
        } else {
            item.percent = 10;
            item.amount = Math.round(Math.max(0, balance) * 10) / 100;
        }
        item.order = plan.savings.length;
        plan.savings.push(item);
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
    return item;
}

export function updateBudgetPlanSavings(
    p: IPlannerPlugin,
    monthKey: string,
    id: string,
    patch: Partial<Pick<BudgetPlanSavings, "name" | "icon" | "amount" | "percent">>,
): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        const item = plan.savings.find(s => s.id === id);
        if (!item) return;
        if (patch.name !== undefined) {
            const name = String(patch.name || "").trim().slice(0, 40);
            if (name) item.name = name;
        }
        if (patch.icon !== undefined) item.icon = String(patch.icon || "").trim().slice(0, 8) || "🏦";
        const balance = Math.max(0, budgetPlanBalance(plan));
        if (patch.percent !== undefined && patch.amount === undefined) {
            item.percent = Math.min(100, Math.max(0, Math.round(Number(patch.percent) * 100) / 100));
            item.amount = Math.round(balance * item.percent) / 100;
        } else if (patch.amount !== undefined && patch.percent === undefined) {
            item.amount = Math.round(Math.max(0, Number(patch.amount) || 0) * 100) / 100;
            item.percent = balance > 0 ? Math.min(100, Math.round((item.amount / balance) * 10000) / 100) : 0;
        } else if (patch.amount !== undefined && patch.percent !== undefined) {
            item.amount = Math.round(Math.max(0, Number(patch.amount) || 0) * 100) / 100;
            item.percent = Math.min(100, Math.max(0, Math.round(Number(patch.percent) * 100) / 100));
        }
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
}

export function deleteBudgetPlanSavings(p: IPlannerPlugin, monthKey: string, id: string): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        plan.savings = plan.savings.filter(s => s.id !== id).map((s, i) => ({...s, order: i}));
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
}

export function setBudgetPlanRules(p: IPlannerPlugin, monthKey: string, rules: string[]): void {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return;
    const clean = (Array.isArray(rules) ? rules : [])
        .map(r => String(r || "").trim().slice(0, 160))
        .filter(Boolean)
        .slice(0, 20);
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        plan.rules = clean;
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
}

/** 复制上月分配计划：支出分类额度 / 储蓄百分比（按新结余自动重算）/ 规则；不复制计划收入 */
export function copyPreviousBudgetPlan(p: IPlannerPlugin, monthKey: string): boolean {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return false;
    const prevKey = prevMonthKey(monthKey);
    const prev = getFinance().budgetPlans[prevKey];
    if (!prev) return false;
    mutate(() => {
        const plan = ensureBudgetPlan(monthKey);
        plan.categories = prev.categories.map((c, i) => ({
            id: newId("bpc"), name: c.name, icon: c.icon, amount: c.amount, order: i,
        }));
        const balance = Math.max(0, budgetPlanBalance(plan));
        plan.savings = prev.savings.map((s, i) => {
            const percent = s.percent > 0 ? s.percent : 0;
            const amount = percent > 0
                ? Math.round(balance * percent) / 100
                : Math.round(Math.max(0, s.amount) * 100) / 100;
            return {id: newId("bps"), name: s.name, icon: s.icon, amount, percent, order: i};
        });
        plan.rules = prev.rules.slice();
        plan.updatedAt = Date.now();
    }, {kind: "finance-budget-plan", month: monthKey});
    return true;
}

// ==== 储蓄桶 ====

export function savingsBalance(b: SavingsBucket): number {
    return Math.round(Object.values(b.log).reduce((s, v) => s + (Number(v) || 0), 0) * 100) / 100;
}

export function getSavingsBuckets(): SavingsBucket[] {
    return getFinance().buckets;
}

export function addSavingsBucket(p: IPlannerPlugin, name: string): SavingsBucket | null {
    const clean = String(name || "").trim().slice(0, 40);
    if (!clean) return null;
    const f = getFinance();
    if (f.buckets.some(b => b.name.toLowerCase() === clean.toLowerCase())) return null;
    const bucket: SavingsBucket = {id: newId("sb"), name: clean, kind: "custom", log: {}};
    mutate(() => {
        getFinance().buckets.push(bucket);
    }, {kind: "finance-bucket", id: bucket.id});
    return bucket;
}

export function updateSavingsBucket(p: IPlannerPlugin, id: string, patch: {name?: string; goal?: number | null}): void {
    mutate(() => {
        const b = getFinance().buckets.find(x => x.id === id);
        if (!b) return;
        if (b.kind !== "reserve" && patch.name !== undefined) {
            const name = String(patch.name || "").trim().slice(0, 40);
            if (name) b.name = name;
        }
        if (patch.goal !== undefined) {
            const goal = Math.round((Number(patch.goal) || 0) * 100) / 100;
            if (goal > 0) b.goal = goal;
            else delete b.goal;
        }
    }, {kind: "finance-bucket-update", id});
}

export function deleteSavingsBucket(p: IPlannerPlugin, id: string): boolean {
    if (id === EMERGENCY_FUND_ID) return false;
    const f = getFinance();
    if (!f.buckets.some(b => b.id === id && b.kind !== "reserve")) return false;
    mutate(() => {
        const finance = getFinance();
        finance.buckets = finance.buckets.filter(b => b.id !== id || b.kind === "reserve");
    }, {kind: "finance-bucket-delete", id});
    return true;
}

export function addSavingsContribution(p: IPlannerPlugin, id: string, amount: number, date?: string): boolean {
    const delta = Math.round((Number(amount) || 0) * 100) / 100;
    if (!delta) return false;
    const day = date && isValidKey(date) ? date : todayKey();
    let ok = false;
    mutate(() => {
        const b = getFinance().buckets.find(x => x.id === id);
        if (!b) return;
        const next = Math.round(((b.log[day] || 0) + delta) * 100) / 100;
        if (next === 0) delete b.log[day];
        else b.log[day] = next;
        ok = true;
    }, {kind: "finance-bucket-contribute", id});
    return ok;
}

// ==== 周期收支模板 ====

const RECURRING_STARTER_MONTHLY: Array<Omit<RecurringItem, "id">> = [
    {kind: "income", category: "工资", amount: 3000, note: "月薪", freq: "monthly", day: 5},
    {kind: "expense", category: "居住", amount: 1200, note: "房租", freq: "monthly", day: 5},
    {kind: "expense", category: "居住", amount: 120, note: "电费", freq: "monthly", day: 10},
    {kind: "expense", category: "居住", amount: 60, note: "水费", freq: "monthly", day: 10},
    {kind: "expense", category: "通讯", amount: 80, note: "网费", freq: "monthly", day: 15},
    {kind: "expense", category: "通讯", amount: 50, note: "话费", freq: "monthly", day: 15},
    {kind: "expense", category: "医疗", amount: 200, note: "医保/保险", freq: "monthly", day: 8},
    {kind: "expense", category: "娱乐", amount: 40, note: "流媒体订阅", freq: "monthly", day: 20},
];

const RECURRING_STARTER_WEEKLY: Array<Omit<RecurringItem, "id">> = [
    {kind: "expense", category: "餐饮", amount: 150, note: "周末采购", freq: "weekly", weekday: 6},
    {kind: "expense", category: "交通", amount: 40, note: "通勤/加油", freq: "weekly", weekday: 1},
    {kind: "expense", category: "娱乐", amount: 60, note: "周末聚餐", freq: "weekly", weekday: 5},
];

export function getRecurringItems(): RecurringItem[] {
    return getFinance().recurring;
}

export function addRecurringItem(
    p: IPlannerPlugin,
    input: {kind?: FinanceKind; category?: string; amount: number; note?: string; freq?: "monthly" | "weekly"; day?: number; weekday?: number},
): RecurringItem | null {
    const amount = Math.round(Math.abs(Number(input.amount) || 0) * 100) / 100;
    if (!(amount > 0)) return null;
    const freq: RecurringItem["freq"] = input.freq === "weekly" ? "weekly" : "monthly";
    const item: RecurringItem = {
        id: newId("rec"),
        kind: input.kind === "income" ? "income" : "expense",
        category: String(input.category || "").trim().slice(0, 30) || "其他",
        amount,
        note: String(input.note || "").trim().slice(0, 200),
        freq,
    };
    if (freq === "monthly") item.day = Math.min(28, Math.max(1, Math.round(Number(input.day) || 1)));
    else item.weekday = Math.min(6, Math.max(0, Math.round(Number(input.weekday ?? 1))));
    mutate(() => {
        getFinance().recurring.push(item);
    }, {kind: "finance-recurring", id: item.id});
    return item;
}

export function updateRecurringItem(
    p: IPlannerPlugin,
    id: string,
    patch: {kind?: FinanceKind; category?: string; amount?: number; note?: string; freq?: "monthly" | "weekly"; day?: number; weekday?: number},
): void {
    mutate(() => {
        const item = getFinance().recurring.find(x => x.id === id);
        if (!item) return;
        if (patch.kind === "income" || patch.kind === "expense") item.kind = patch.kind;
        if (patch.category !== undefined) item.category = String(patch.category || "").trim().slice(0, 30) || "其他";
        if (patch.amount !== undefined) {
            const amount = Math.round(Math.abs(Number(patch.amount) || 0) * 100) / 100;
            if (amount > 0) item.amount = amount;
        }
        if (patch.note !== undefined) item.note = String(patch.note || "").trim().slice(0, 200);
        if (patch.freq === "weekly" || patch.freq === "monthly") item.freq = patch.freq;
        if (patch.day !== undefined) item.day = Math.min(28, Math.max(1, Math.round(Number(patch.day) || 1)));
        if (patch.weekday !== undefined) item.weekday = Math.min(6, Math.max(0, Math.round(Number(patch.weekday) || 0)));
        if (item.freq === "monthly") {
            if (item.day === undefined) item.day = 1;
            delete item.weekday;
        } else {
            if (item.weekday === undefined) item.weekday = 1;
            delete item.day;
        }
    }, {kind: "finance-recurring-update", id});
}

export function deleteRecurringItem(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const f = getFinance();
        f.recurring = f.recurring.filter(x => x.id !== id);
    }, {kind: "finance-recurring-delete", id});
}

export function seedRecurringTemplate(p: IPlannerPlugin, template: "monthly" | "weekly"): number {
    const starter = template === "weekly" ? RECURRING_STARTER_WEEKLY : RECURRING_STARTER_MONTHLY;
    let added = 0;
    mutate(() => {
        const f = getFinance();
        const key = (c: string, n: string) => `${c.toLowerCase()}|${n.toLowerCase()}`;
        const have = new Set(f.recurring.map(x => key(x.category, x.note)));
        for (const s of starter) {
            if (have.has(key(s.category, s.note))) continue;
            f.recurring.push({...s, id: newId("rec")});
            added++;
        }
    }, {kind: "finance-recurring-seed", template});
    return added;
}

export function recurringDatesInMonth(item: RecurringItem, monthKey: string): string[] {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return [];
    const year = Number(monthKey.slice(0, 4));
    const month = Number(monthKey.slice(5, 7));
    const daysInMonth = new Date(year, month, 0).getDate();
    if (item.freq === "weekly") {
        const wd = item.weekday ?? 1;
        const out: string[] = [];
        for (let d = 1; d <= daysInMonth; d++) {
            if (new Date(year, month - 1, d).getDay() === wd) out.push(`${monthKey}-${String(d).padStart(2, "0")}`);
        }
        return out;
    }
    const day = Math.min(Math.max(item.day || 1, 1), 28);
    return [`${monthKey}-${String(day).padStart(2, "0")}`];
}

export function recurringMonthlyEquivalent(item: RecurringItem, monthKey: string): number {
    return item.freq === "weekly" ? item.amount * recurringDatesInMonth(item, monthKey).length : item.amount;
}

export function applyRecurringToMonth(
    p: IPlannerPlugin,
    monthKey: string,
    filter?: {freq?: "monthly" | "weekly"; week?: number},
): {created: number; skipped: number} {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return {created: 0, skipped: 0};
    let created = 0;
    let skipped = 0;
    mutate(() => {
        const f = getFinance();
        const year = Number(monthKey.slice(0, 4));
        const month = Number(monthKey.slice(5, 7));
        const daysInMonth = new Date(year, month, 0).getDate();
        const week = filter?.week;
        const lo = week !== undefined ? (week - 1) * 7 + 1 : 1;
        const hi = week !== undefined ? (week >= 4 ? daysInMonth : week * 7) : daysInMonth;
        for (const item of f.recurring) {
            if (filter?.freq && item.freq !== filter.freq) continue;
            for (const date of recurringDatesInMonth(item, monthKey)) {
                const day = Number(date.slice(8, 10));
                if (day < lo || day > hi) continue;
                const dup = f.entries.some(e => e.date === date && e.kind === item.kind && e.category === item.category
                    && (e.note || "") === (item.note || "") && Math.abs(e.amount - item.amount) < 0.005);
                if (dup) {
                    skipped++;
                    continue;
                }
                f.entries.push({
                    id: newId("fin"),
                    kind: item.kind,
                    amount: item.amount,
                    category: item.category,
                    note: item.note,
                    date,
                    createdAt: Date.now() + created,
                });
                created++;
            }
        }
    }, {kind: "finance-recurring-apply", month: monthKey});
    return {created, skipped};
}

// ==== 健身训练（Momentum Fitness 按功能并入） ====

export function getFitness(): FitnessData {
    if (!cached.fitness) cached.fitness = createDefaultFitnessData();
    return cached.fitness;
}

export function getFitnessSplits(): FitnessSplit[] {
    return getFitness().splits;
}

export function addFitnessExercise(
    p: IPlannerPlugin,
    input: {name: string; split: string; kind?: ExerciseKind; sets?: string; weight?: number; targetDistance?: number; targetDuration?: number},
): FitnessExercise | null {
    const name = String(input.name || "").trim().slice(0, 60);
    if (!name) return null;
    const fitness = getFitness();
    const split = fitness.splits.some(s => s.id === input.split) ? input.split : fitness.splits[0].id;
    const kind: ExerciseKind = input.kind === "cardio" ? "cardio" : "strength";
    const exercise: FitnessExercise = {
        id: newId("fx"),
        name,
        split,
        kind,
        sets: String(input.sets || "3x10").trim().slice(0, 20) || "3x10",
        weight: Math.max(0, Math.round((Number(input.weight) || 0) * 10) / 10),
    };
    const td = Number(input.targetDistance) || 0;
    if (td > 0) exercise.targetDistance = Math.round(td * 100) / 100;
    const tt = Number(input.targetDuration) || 0;
    if (tt > 0) exercise.targetDuration = Math.round(tt);
    mutate(() => {
        getFitness().exercises.push(exercise);
    }, {kind: "fitness-exercise", id: exercise.id});
    return exercise;
}

export function deleteFitnessExercise(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const f = getFitness();
        f.exercises = f.exercises.filter(e => e.id !== id);
    }, {kind: "fitness-exercise-delete", id});
}

const SAMPLE_FITNESS_EXERCISES: Array<Omit<FitnessExercise, "id">> = [
    {name: "卧推", split: "A", kind: "strength", sets: "3x10", weight: 40},
    {name: "肩推", split: "A", kind: "strength", sets: "3x10", weight: 20},
    {name: "三头下压", split: "A", kind: "strength", sets: "3x12", weight: 15},
    {name: "引体向上", split: "B", kind: "strength", sets: "3x8", weight: 0},
    {name: "杠铃划船", split: "B", kind: "strength", sets: "3x10", weight: 35},
    {name: "哑铃弯举", split: "B", kind: "strength", sets: "3x12", weight: 12},
    {name: "深蹲", split: "C", kind: "strength", sets: "3x10", weight: 50},
    {name: "硬拉", split: "C", kind: "strength", sets: "3x8", weight: 60},
    {name: "平板支撑", split: "D", kind: "strength", sets: "3x60s", weight: 0},
    {name: "跑步", split: "D", kind: "cardio", sets: "1x", weight: 0, targetDistance: 3, targetDuration: 20},
];

export function seedSampleFitnessExercises(p: IPlannerPlugin): number {
    let added = 0;
    mutate(() => {
        const f = getFitness();
        for (const sample of SAMPLE_FITNESS_EXERCISES) {
            if (!f.splits.some(s => s.id === sample.split)) continue;
            if (f.exercises.some(e => e.split === sample.split && e.name === sample.name)) continue;
            f.exercises.push({...sample, id: newId("fx")});
            added++;
        }
    }, {kind: "fitness-seed"});
    return added;
}

export function applyFitnessPlan(
    p: IPlannerPlugin,
    plan: Array<{id: string; name: string; exercises: Array<{name: string; kind: ExerciseKind; sets?: string; weight?: number; targetDistance?: number; targetDuration?: number}>}>,
): number {
    let count = 0;
    mutate(() => {
        const f = getFitness();
        for (const item of plan.slice(0, 7)) {
            const id = String(item.id || "").toUpperCase().slice(0, 4);
            if (!id) continue;
            let split = f.splits.find(s => s.id === id);
            if (!split) {
                const created: FitnessSplit = {id, name: String(item.name || `训练日 ${id}`).trim().slice(0, 30)};
                f.splits.push(created);
                split = created;
            } else if (item.name) {
                split.name = String(item.name).trim().slice(0, 30) || split.name;
            }
            f.exercises = f.exercises.filter(e => e.split !== id);
            for (const ex of (item.exercises || []).slice(0, 12)) {
                const name = String(ex.name || "").trim().slice(0, 60);
                if (!name) continue;
                const kind: ExerciseKind = ex.kind === "cardio" ? "cardio" : "strength";
                const out: FitnessExercise = {
                    id: newId("fx"), name, split: id, kind,
                    sets: String(ex.sets || (kind === "cardio" ? "1" : "3x10")).slice(0, 20),
                    weight: Math.max(0, Math.round((Number(ex.weight) || 0) * 10) / 10),
                };
                if (kind === "cardio") {
                    if (Number(ex.targetDistance) > 0) out.targetDistance = Math.round(Number(ex.targetDistance) * 100) / 100;
                    if (Number(ex.targetDuration) > 0) out.targetDuration = Math.round(Number(ex.targetDuration));
                }
                f.exercises.push(out);
                count++;
            }
        }
    }, {kind: "fitness-plan"});
    return count;
}

export function addWorkoutSession(
    p: IPlannerPlugin,
    input: {date?: string; split: string; duration?: number; exercises?: WorkoutExerciseLog[]; note?: string},
): WorkoutSession | null {
    const fitness = getFitness();
    const split = fitness.splits.some(s => s.id === input.split) ? input.split : fitness.splits[0].id;
    const date = input.date && isValidKey(input.date) ? input.date : todayKey();
    const exercises: WorkoutExerciseLog[] = [];
    for (const we of input.exercises || []) {
        const name = String(we.exercise || "").trim().slice(0, 60);
        if (!name) continue;
        const kind: ExerciseKind = we.kind === "cardio" ? "cardio" : "strength";
        const item: WorkoutExerciseLog = {exercise: name, kind};
        const weight = Number(we.weight) || 0;
        if (weight > 0) item.weight = Math.round(weight * 10) / 10;
        if (we.sets && String(we.sets).trim()) item.sets = String(we.sets).trim().slice(0, 20);
        const distance = Number(we.distance) || 0;
        if (distance > 0) item.distance = Math.round(distance * 100) / 100;
        const duration = Number(we.duration) || 0;
        if (duration > 0) item.duration = Math.round(duration);
        if (we.feel && String(we.feel).trim()) item.feel = String(we.feel).trim().slice(0, 40);
        exercises.push(item);
    }
    const session: WorkoutSession = {
        id: newId("wk"),
        date,
        split,
        duration: Math.max(1, Math.round(Number(input.duration) || 45)),
        exercises,
        note: String(input.note || "").trim().slice(0, 200),
        createdAt: Date.now(),
    };
    mutate(() => {
        getFitness().workouts.push(session);
    }, {kind: "fitness-workout", id: session.id});
    return session;
}

export function deleteWorkoutSession(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const f = getFitness();
        f.workouts = f.workouts.filter(w => w.id !== id);
    }, {kind: "fitness-workout-delete", id});
}

// —— 训练实时计时（Momentum Fitness active workout timer 按功能并入） ——

export function getWorkoutTimer(): ActiveWorkoutTimer | null {
    return getFitness().activeWorkoutTimer || null;
}

export function workoutTimerElapsedSec(timer: ActiveWorkoutTimer): number {
    const live = timer.paused ? 0 : Math.max(0, (Date.now() - timer.startedAt) / 1000);
    return Math.max(0, Math.round(timer.accumulatedSec + live));
}

export function startWorkoutTimer(p: IPlannerPlugin, split?: string): ActiveWorkoutTimer {
    const fitness = getFitness();
    const validSplit = fitness.splits.some(s => s.id === split) ? String(split) : fitness.splits[0].id;
    const timer: ActiveWorkoutTimer = {
        split: validSplit,
        startedAt: Date.now(),
        accumulatedSec: 0,
        paused: false,
    };
    mutate(() => {
        getFitness().activeWorkoutTimer = timer;
    }, {kind: "workout-timer"});
    return timer;
}

export function pauseWorkoutTimer(p: IPlannerPlugin): void {
    const timer = getWorkoutTimer();
    if (!timer || timer.paused) return;
    const elapsed = workoutTimerElapsedSec(timer);
    mutate(() => {
        const t = getFitness().activeWorkoutTimer;
        if (!t) return;
        t.accumulatedSec = elapsed;
        t.paused = true;
    }, {kind: "workout-timer"});
}

export function resumeWorkoutTimer(p: IPlannerPlugin): void {
    const timer = getWorkoutTimer();
    if (!timer || !timer.paused) return;
    mutate(() => {
        const t = getFitness().activeWorkoutTimer;
        if (!t || !t.paused) return;
        t.startedAt = Date.now();
        t.paused = false;
    }, {kind: "workout-timer"});
}

export function cancelWorkoutTimer(p: IPlannerPlugin): void {
    mutate(() => {
        getFitness().activeWorkoutTimer = null;
    }, {kind: "workout-timer"});
}

export function finishWorkoutTimer(p: IPlannerPlugin): {split: string; elapsedSec: number} | null {
    const timer = getWorkoutTimer();
    if (!timer) return null;
    const result = {split: timer.split, elapsedSec: workoutTimerElapsedSec(timer)};
    mutate(() => {
        getFitness().activeWorkoutTimer = null;
    }, {kind: "workout-timer"});
    return result;
}

// ==== 营养记录（Momentum Nutrition 按功能并入） ====

export function getNutrition(): NutritionData {
    if (!cached.nutrition) cached.nutrition = createDefaultNutritionData();
    return cached.nutrition;
}

export function addMealPlanItem(p: IPlannerPlugin, mealId: string, rawItem: MealItem): boolean {
    const item = sanitizeMealItem(rawItem);
    if (!item) return false;
    let ok = false;
    mutate(() => {
        const plan = getNutrition().plans.find(x => x.id === mealId);
        if (!plan) return;
        plan.items.push(item);
        ok = true;
    }, {kind: "nutrition-plan", id: mealId});
    return ok;
}

export function deleteMealPlanItem(p: IPlannerPlugin, mealId: string, index: number): void {
    mutate(() => {
        const plan = getNutrition().plans.find(x => x.id === mealId);
        if (!plan || index < 0 || index >= plan.items.length) return;
        plan.items.splice(index, 1);
    }, {kind: "nutrition-plan-delete", id: mealId});
}

export function addMealLog(
    p: IPlannerPlugin,
    input: {date?: string; mealId: string; items: MealItem[]},
): MealLog | null {
    const items = (input.items || []).map(sanitizeMealItem).filter(Boolean) as MealItem[];
    if (!items.length) return null;
    const nutrition = getNutrition();
    const mealId = nutrition.plans.some(x => x.id === input.mealId) ? input.mealId : nutrition.plans[0].id;
    const date = input.date && isValidKey(input.date) ? input.date : todayKey();
    const log: MealLog = {id: newId("ml"), date, mealId, items, createdAt: Date.now()};
    mutate(() => {
        getNutrition().logs.push(log);
    }, {kind: "nutrition-log", id: log.id});
    return log;
}

export function deleteMealLog(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const n = getNutrition();
        n.logs = n.logs.filter(l => l.id !== id);
    }, {kind: "nutrition-log-delete", id});
}

export function addNutritionWater(p: IPlannerPlugin, date: string, deltaMl: number): void {
    if (!isValidKey(date)) return;
    mutate(() => {
        const n = getNutrition();
        const next = Math.max(0, Math.round((n.water[date] || 0) + (Number(deltaMl) || 0)));
        if (next > 0) n.water[date] = next;
        else delete n.water[date];
    }, {kind: "nutrition-water", date});
}

export function setNutritionTargets(p: IPlannerPlugin, patch: Partial<NutritionTargets>): void {
    mutate(() => {
        const t = getNutrition().targets;
        if (patch.calories !== undefined) t.calories = Math.max(200, Math.round(Number(patch.calories) || t.calories));
        if (patch.protein !== undefined) t.protein = Math.max(0, Math.round(Number(patch.protein) || 0));
        if (patch.carbs !== undefined) t.carbs = Math.max(0, Math.round(Number(patch.carbs) || 0));
        if (patch.waterMl !== undefined) t.waterMl = Math.max(250, Math.round(Number(patch.waterMl) || t.waterMl));
    }, {kind: "nutrition-targets"});
}

// ==== 学习看板（Momentum Studies 按功能并入） ====

export function getStudies(): StudiesData {
    if (!cached.studies) cached.studies = createDefaultStudiesData();
    return cached.studies;
}

export function getStudyTopics(): StudyTopic[] {
    return getStudies().topics.slice();
}

export function addStudyTopic(p: IPlannerPlugin, input: {name: string; emoji?: string}): StudyTopic | null {
    const name = String(input.name || "").trim().slice(0, 40);
    if (!name) return null;
    const studies = getStudies();
    const existing = studies.topics.find(t => t.name === name);
    if (existing) return existing;
    const topic: StudyTopic = {
        id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || newId("st"),
        name,
        emoji: String(input.emoji || "📚").trim().slice(0, 8) || "📚",
    };
    mutate(() => {
        getStudies().topics.push(topic);
    }, {kind: "study-topic", id: topic.id});
    return topic;
}

export function updateStudyTopic(p: IPlannerPlugin, oldName: string, patch: {name?: string; emoji?: string}): void {
    const name = String(patch.name ?? oldName).trim().slice(0, 40);
    if (!name) return;
    mutate(() => {
        const s = getStudies();
        const topic = s.topics.find(t => t.name === oldName);
        if (!topic) return;
        if (name !== oldName) {
            if (s.topics.some(t => t.name === name && t !== topic)) return;
            topic.name = name;
            for (const c of s.cards) if (c.topic === oldName) c.topic = name;
        }
        if (patch.emoji !== undefined) topic.emoji = String(patch.emoji || "📚").trim().slice(0, 8) || "📚";
    }, {kind: "study-topic-update", id: oldName});
}

export function deleteStudyTopic(p: IPlannerPlugin, name: string): void {
    mutate(() => {
        const s = getStudies();
        s.topics = s.topics.filter(t => t.name !== name);
    }, {kind: "study-topic-delete", id: name});
}

export function addStudyColumn(p: IPlannerPlugin, input: {name: string; emoji?: string}): StudyColumn | null {
    const raw = String(input.name || "").trim().slice(0, 32);
    if (!raw) return null;
    const s = getStudies();
    if (s.columns.length >= 5) return null;
    const id = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || newId("scol");
    if (s.columns.some(c => c.id === id)) return null;
    const col: StudyColumn = {id, name: `${String(input.emoji || "").trim()} ${raw}`.trim()};
    mutate(() => {
        getStudies().columns.push(col);
    }, {kind: "study-column", id});
    return col;
}

export function updateStudyColumn(p: IPlannerPlugin, id: string, input: {name: string; emoji?: string}): void {
    const raw = String(input.name || "").trim().slice(0, 32);
    if (!raw) return;
    mutate(() => {
        const col = getStudies().columns.find(c => c.id === id);
        if (!col) return;
        col.name = `${String(input.emoji || "").trim()} ${raw}`.trim();
    }, {kind: "study-column-update", id});
}

export function moveStudyColumn(p: IPlannerPlugin, id: string, dir: -1 | 1): void {
    mutate(() => {
        const cols = getStudies().columns;
        const i = cols.findIndex(c => c.id === id);
        const j = i + dir;
        if (i < 0 || j < 0 || j >= cols.length) return;
        [cols[i], cols[j]] = [cols[j], cols[i]];
    }, {kind: "study-column-move", id});
}

/** 删除状态列（done 列保护；至少保留一列），卡片回落到第一列 */
export function deleteStudyColumn(p: IPlannerPlugin, id: string): boolean {
    const s = getStudies();
    if (id === "done" || s.columns.length <= 1) return false;
    let ok = false;
    mutate(() => {
        const studies = getStudies();
        const remaining = studies.columns.filter(c => c.id !== id);
        if (!remaining.length) return;
        const fallback = remaining[0].id;
        for (const c of studies.cards) if (c.status === id) c.status = fallback;
        studies.columns = remaining;
        ok = true;
    }, {kind: "study-column-delete", id});
    return ok;
}

function studyOrder(a: StudyCard, b: StudyCard): number {
    return (a.order - b.order) || b.modified - a.modified;
}

export function addStudyCard(
    p: IPlannerPlugin,
    input: {title: string; topic?: string; subtopic?: string; status?: string; url?: string},
): StudyCard | null {
    const title = String(input.title || "").trim().slice(0, 120);
    if (!title) return null;
    const s = getStudies();
    const status = s.columns.some(c => c.id === input.status) ? String(input.status) : s.columns[0].id;
    const minOrder = s.cards.filter(c => c.status === status).reduce((m, c) => Math.min(m, c.order), 0);
    const card: StudyCard = {
        id: newId("sc"),
        title,
        topic: String(input.topic || "General").trim().slice(0, 40) || "General",
        subtopic: String(input.subtopic || "").trim().slice(0, 60),
        status,
        url: String(input.url || "").trim().slice(0, 500),
        date: todayKey(),
        modified: Date.now(),
        order: minOrder - 1,
    };
    mutate(() => {
        getStudies().cards.push(card);
    }, {kind: "study-card", id: card.id});
    return card;
}

export function updateStudyCard(
    p: IPlannerPlugin,
    id: string,
    patch: {title?: string; topic?: string; subtopic?: string; status?: string; url?: string},
): void {
    mutate(() => {
        const s = getStudies();
        const card = s.cards.find(c => c.id === id);
        if (!card) return;
        if (patch.title !== undefined) {
            const t = String(patch.title).trim().slice(0, 120);
            if (t) card.title = t;
        }
        if (patch.topic !== undefined) card.topic = String(patch.topic).trim().slice(0, 40) || "General";
        if (patch.subtopic !== undefined) card.subtopic = String(patch.subtopic).trim().slice(0, 60);
        if (patch.status !== undefined && s.columns.some(c => c.id === patch.status)) card.status = patch.status;
        if (patch.url !== undefined) card.url = String(patch.url).trim().slice(0, 500);
        card.modified = Date.now();
    }, {kind: "study-card-update", id});
}

/** 切换完成/恢复：done 列 <-> 第一列（与参考实现一致） */
export function setStudyCardStatus(p: IPlannerPlugin, id: string, status: string): void {
    mutate(() => {
        const s = getStudies();
        const card = s.cards.find(c => c.id === id);
        if (!card) return;
        const col = s.columns.some(c => c.id === status) ? status : s.columns[0].id;
        card.status = col;
        const minOrder = s.cards.filter(c => c.status === col && c.id !== id).reduce((m, c) => Math.min(m, c.order), 0);
        card.order = minOrder - 1;
        card.modified = Date.now();
    }, {kind: "study-card-status", id});
}

/** 拖拽移动：移到目标列并插到 afterId 之后（afterId=null 表示插到最上面） */
export function moveStudyCard(p: IPlannerPlugin, id: string, toStatus: string, afterId: string | null): void {
    mutate(() => {
        const s = getStudies();
        const card = s.cards.find(c => c.id === id);
        if (!card) return;
        const col = s.columns.some(c => c.id === toStatus) ? toStatus : s.columns[0].id;
        card.status = col;
        card.modified = Date.now();
        const colCards = s.cards.filter(c => c.status === col && c.id !== id).sort(studyOrder);
        let idx = afterId ? colCards.findIndex(c => c.id === afterId) + 1 : 0;
        if (afterId && idx === 0) idx = colCards.length;
        if (idx > colCards.length) idx = colCards.length;
        colCards.splice(idx, 0, card);
        colCards.forEach((c, i) => { c.order = i; });
    }, {kind: "study-card-move", id});
}

export function deleteStudyCard(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const s = getStudies();
        s.cards = s.cards.filter(c => c.id !== id);
    }, {kind: "study-card-delete", id});
}

// ==== 设置 ====

export function updatePlannerSettings(p: IPlannerPlugin, patch: Partial<PlannerSettings>): void {
    mutate(() => {
        Object.assign(cached.settings, patch);
    }, {kind: "settings"});
}

// ==== 一键导入示例数据（空面板引导用） ====

export function seedSamples(p: IPlannerPlugin): void {
    const today = todayKey();
    mutate(() => {
        const habit = addHabitInternal("每日运动", "🏃", "#5aa84f", 1, "次");
        addHabitInternal("每天读书", "📖", "#3d8fd1", 1, "分钟");
        addHabitInternal("喝足 8 杯水", "💧", "#2fa89b", 8, "杯");
        const goal = {
            id: newId("g"), title: "年底前读 24 本书", desc: "", color: "#3f8ed0", icon: "🎯",
            targetValue: 24, unit: "本", manualValue: 0, source: "manual" as const,
            due: undefined, status: "active" as const, order: 0, createdAt: Date.now(),
        };
        cached.goals.push(goal);
        const task: Task = {
            id: newId("t"), title: "示例：把这一天的安排过一遍", note: "",
            status: "todo", due: today, priority: 2, listId: INBOX_LIST_ID,
            tags: [], subtasks: [{id: newId("s"), title: "打开「待办」确认今日清单", done: false}],
            spentSec: 0, order: 0, createdAt: Date.now(), updatedAt: Date.now(),
        };
        cached.tasks.push(task);
        // 未来 30 天的一个倒数日,放进 deleted 颜色
        cached.countdowns.push({
            id: newId("c"), title: "示例：项目交付日", date: addDays(today, 30), kind: "until",
            repeatYearly: false, color: "#8257c9", icon: "🎁", note: "", pinned: true, order: 0,
        });
        // 给运动习惯造两周打卡,热力图不至于全灰看不出效果
        for (let i = 0; i < 14; i++) {
            if (i % 3 === 0) continue;
            const k = addDays(today, -i);
            (cached.checkins[habit.id] ||= {})[k] = {count: 1, at: Date.now()};
        }
        cached.checkins[habit.id] ||= {};
    }, {kind: "seed"});
}

function addHabitInternal(name: string, icon: string, color: string, target: number, unit: string): Habit {
    const h: Habit = {
        id: newId("h"), name, icon, color, freq: "daily", days: [], target, unit,
        startDate: todayKey(), archived: false, note: "", order: nextOrder(cached.habits),
        createdAt: Date.now(),
    };
    cached.habits.push(h);
    return h;
}

/** 全量替换(目前仅 Tab 的「清空数据」用) */
export function resetPlanner(p: IPlannerPlugin): void {
    mutate(() => {
        cached = createDefaultData();
    }, {kind: "reset"});
}

// ==== 时间管理（时间线 / 日计划 / 周计划 / 周期计划 / 流转流动） ====

export interface TimeBlockInput {
    title?: string;
    note?: string;
    color?: string;
    start?: string;
    end?: string;
    taskId?: string;
    flowNext?: boolean;
}

export interface TimeWeekBlockInput extends TimeBlockInput {
    weekdays?: number[];
}

export interface TimeCycleBlockInput extends TimeBlockInput {
    dayIndex?: number;
}

function ensureTimeManagement(): TimeManagementData {
    if (!cached.timeManagement) cached.timeManagement = createDefaultTimeManagementData();
    return cached.timeManagement;
}

function ensureDayPlan(tm: TimeManagementData, date: string): TimeDayPlan {
    let plan = tm.dayPlans[date];
    if (!plan) {
        plan = {date, blocks: [], updatedAt: Date.now()};
        tm.dayPlans[date] = plan;
    }
    if (!Array.isArray(plan.blocks)) plan.blocks = [];
    return plan;
}

function cleanTimeTitle(v: any, fallback: string): string {
    const s = typeof v === "string" ? v.trim().slice(0, 120) : "";
    return s || fallback;
}

function cleanTimeNote(v: any): string {
    return typeof v === "string" ? v.trim().slice(0, 500) : "";
}

function cleanTimeColor(v: any, fallbackIdx = 0): string {
    const s = typeof v === "string" ? v.trim() : "";
    return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : TIME_COLORS[fallbackIdx % TIME_COLORS.length];
}

function cleanTaskRef(v: any): string | undefined {
    return typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : undefined;
}

function pushTimeFlowLog(tm: TimeManagementData, log: TimeFlowLog): void {
    tm.flowLogs.push(log);
    if (tm.flowLogs.length > 1000) tm.flowLogs = tm.flowLogs.slice(-1000);
}

/** 把时间段的实际用时回填到关联任务（TimeLog + spentSec），让待办计时与时间线真正绑定 */
function creditTaskTimeInternal(taskId: string | undefined, date: string, startedAt: number, endedAt: number, durationSec: number): void {
    if (!taskId || !(durationSec > 0)) return;
    const task = cached.tasks.find(t => t.id === taskId);
    if (!task) return;
    task.spentSec = Math.round((task.spentSec || 0) + durationSec);
    task.updatedAt = endedAt;
    cached.timeLogs.push({
        id: newId("tl"),
        taskId,
        taskTitle: task.title,
        projectId: task.projectId,
        startTime: startedAt,
        endTime: endedAt,
        duration: durationSec,
        date,
    });
    if (cached.timeLogs.length > 500) cached.timeLogs = cached.timeLogs.slice(-500);
}

/** 把当前正在进行的流转暂停：记录 stopped 日志并把该时间段退回待开始 */
function pauseActiveInternal(tm: TimeManagementData, now: number): TimeFlowLog | null {
    const f = tm.flow;
    if (!f) return null;
    const plan = tm.dayPlans[f.date];
    const block = plan?.blocks.find(b => b.id === f.blockId);
    const startedAt = f.startedAt || now;
    const durationSec = Math.max(0, Math.round((now - startedAt) / 1000));
    let log: TimeFlowLog | null = null;
    if (block) {
        const plannedSec = slotMinutes(block.start, block.end) * 60;
        log = {
            id: newId("tf"),
            date: f.date,
            blockId: block.id,
            title: block.title,
            color: block.color,
            startedAt,
            endedAt: now,
            plannedSec,
            durationSec,
            result: "stopped",
            auto: f.auto,
        };
        pushTimeFlowLog(tm, log);
        creditTaskTimeInternal(block.taskId, f.date, startedAt, now, durationSec);
        block.status = "pending";
        delete block.startedAt;
        delete block.completedAt;
    }
    tm.flow = null;
    return log;
}

function activateTimeBlock(tm: TimeManagementData, date: string, block: TimeBlock, now: number, auto: boolean): TimeFlowState {
    block.status = "doing";
    block.startedAt = now;
    delete block.completedAt;
    tm.flow = {date, blockId: block.id, startedAt: now, auto: auto || undefined};
    return tm.flow;
}

/** 完成/跳过当前段后，根据行为链与自动流转开关接续下一待开始段 */
function autoFlowNextInternal(tm: TimeManagementData, date: string, currentId: string, now: number): TimeBlock | null {
    if (!tm.autoFlow) return null;
    const plan = tm.dayPlans[date];
    const current = plan?.blocks.find(b => b.id === currentId);
    if (!plan || !current || !current.flowNext) return null;
    const next = pickNextPendingBlock(plan.blocks, currentId);
    if (!next) return null;
    activateTimeBlock(tm, date, next, now, true);
    return next;
}

export function getTimeManagement(): TimeManagementData {
    return ensureTimeManagement();
}

export function setTimeAutoFlow(p: IPlannerPlugin, on: boolean): void {
    mutate(() => {
        ensureTimeManagement().autoFlow = !!on;
    }, {kind: "time-settings"});
}

export function getDayTimePlan(date: string): TimeDayPlan | null {
    return ensureTimeManagement().dayPlans[date] || null;
}

export function addTimeBlock(p: IPlannerPlugin, date: string, input: TimeBlockInput): TimeBlock {
    const d = isValidKey(date) ? date : todayKey();
    let created: TimeBlock | null = null;
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = ensureDayPlan(tm, d);
        const start = normalizeClock(input.start, "09:00");
        const end = normalizeClock(input.end, "10:00");
        const block: TimeBlock = {
            id: newId("tb"),
            title: cleanTimeTitle(input.title, "未命名时间段"),
            note: cleanTimeNote(input.note),
            color: cleanTimeColor(input.color, plan.blocks.length),
            start,
            end,
            taskId: cleanTaskRef(input.taskId),
            flowNext: input.flowNext !== false,
            origin: "manual",
            status: "pending",
        };
        plan.blocks.push(block);
        plan.updatedAt = Date.now();
        created = block;
    }, {kind: "time-block-add", date: d});
    return created!;
}

export function updateTimeBlock(p: IPlannerPlugin, date: string, id: string, patch: Partial<TimeBlockInput>): void {
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = tm.dayPlans[date];
        const block = plan?.blocks.find(b => b.id === id);
        if (!plan || !block) return;
        if (patch.title !== undefined) block.title = cleanTimeTitle(patch.title, block.title);
        if (patch.note !== undefined) block.note = cleanTimeNote(patch.note);
        if (patch.color !== undefined) block.color = cleanTimeColor(patch.color, 0);
        if (patch.start !== undefined) block.start = normalizeClock(patch.start, block.start);
        if (patch.end !== undefined) block.end = normalizeClock(patch.end, block.end);
        if (patch.taskId !== undefined) block.taskId = cleanTaskRef(patch.taskId);
        if (patch.flowNext !== undefined) block.flowNext = !!patch.flowNext;
        plan.updatedAt = Date.now();
    }, {kind: "time-block-update", date, id});
}

export function toggleTimeBlockFlow(p: IPlannerPlugin, date: string, id: string): boolean {
    let next = false;
    mutate(() => {
        const plan = ensureTimeManagement().dayPlans[date];
        const block = plan?.blocks.find(b => b.id === id);
        if (!plan || !block) return;
        block.flowNext = !block.flowNext;
        next = block.flowNext;
        plan.updatedAt = Date.now();
    }, {kind: "time-block-flow", date, id});
    return next;
}

export function deleteTimeBlock(p: IPlannerPlugin, date: string, id: string): void {
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = tm.dayPlans[date];
        if (!plan) return;
        const target = plan.blocks.find(b => b.id === id);
        if (!target) return;
        if (tm.flow && tm.flow.date === date && tm.flow.blockId === id) {
            pauseActiveInternal(tm, Date.now());
        }
        plan.blocks = plan.blocks.filter(b => b.id !== id);
        plan.updatedAt = Date.now();
    }, {kind: "time-block-delete", date, id});
}

/** 开始某个时间段；若另一段正在进行会先暂停并记录 stopped 日志 */
export function startTimeBlock(p: IPlannerPlugin, date: string, id: string): boolean {
    let ok = false;
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = ensureDayPlan(tm, date);
        const block = plan.blocks.find(b => b.id === id);
        if (!block || block.status === "done") return;
        const now = Date.now();
        if (tm.flow && tm.flow.date === date && tm.flow.blockId === id) {
            ok = true;
            return;
        }
        if (tm.flow) pauseActiveInternal(tm, now);
        activateTimeBlock(tm, date, block, now, false);
        plan.updatedAt = now;
        ok = true;
    }, {kind: "time-block-start", date, id});
    return ok;
}

/** 完成某段并记入实际流动日志；从进行中的段完成时按行为链自动流转到下一段 */
export function completeTimeBlock(p: IPlannerPlugin, date: string, id: string): {block: TimeBlock; next: TimeBlock | null; log: TimeFlowLog | null} | null {
    let result: {block: TimeBlock; next: TimeBlock | null; log: TimeFlowLog | null} | null = null;
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = tm.dayPlans[date];
        const block = plan?.blocks.find(b => b.id === id);
        if (!plan || !block || block.status === "done") return;
        const now = Date.now();
        const wasActive = !!(tm.flow && tm.flow.date === date && tm.flow.blockId === id);
        if (tm.flow && !wasActive) pauseActiveInternal(tm, now);
        const startedAt = wasActive ? (tm.flow!.startedAt || block.startedAt || now) : (block.startedAt || now);
        const durationSec = wasActive ? Math.max(0, Math.round((now - startedAt) / 1000)) : (block.startedAt ? Math.max(0, Math.round((now - block.startedAt) / 1000)) : 0);
        const log: TimeFlowLog = {
            id: newId("tf"),
            date,
            blockId: block.id,
            title: block.title,
            color: block.color,
            startedAt,
            endedAt: now,
            plannedSec: slotMinutes(block.start, block.end) * 60,
            durationSec,
            result: "done",
            auto: wasActive ? tm.flow?.auto : undefined,
        };
        block.status = "done";
        block.startedAt = startedAt;
        block.completedAt = now;
        if (wasActive) tm.flow = null;
        pushTimeFlowLog(tm, log);
        creditTaskTimeInternal(block.taskId, date, startedAt, now, durationSec);
        plan.updatedAt = now;
        const next = wasActive ? autoFlowNextInternal(tm, date, id, now) : null;
        result = {block, next, log};
    }, {kind: "time-block-complete", date, id});
    return result;
}

export function skipTimeBlock(p: IPlannerPlugin, date: string, id: string): {block: TimeBlock; next: TimeBlock | null} | null {
    let result: {block: TimeBlock; next: TimeBlock | null} | null = null;
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = tm.dayPlans[date];
        const block = plan?.blocks.find(b => b.id === id);
        if (!plan || !block || block.status === "done") return;
        const now = Date.now();
        const wasActive = !!(tm.flow && tm.flow.date === date && tm.flow.blockId === id);
        if (tm.flow && !wasActive) pauseActiveInternal(tm, now);
        if (wasActive) {
            const startedAt = tm.flow!.startedAt || block.startedAt || now;
            const durationSec = Math.max(0, Math.round((now - startedAt) / 1000));
            pushTimeFlowLog(tm, {
                id: newId("tf"),
                date,
                blockId: block.id,
                title: block.title,
                color: block.color,
                startedAt,
                endedAt: now,
                plannedSec: slotMinutes(block.start, block.end) * 60,
                durationSec,
                result: "skipped",
                auto: tm.flow?.auto,
            });
            creditTaskTimeInternal(block.taskId, date, startedAt, now, durationSec);
            tm.flow = null;
        }
        block.status = "skipped";
        delete block.startedAt;
        block.completedAt = undefined;
        plan.updatedAt = now;
        const next = wasActive ? autoFlowNextInternal(tm, date, id, now) : null;
        result = {block, next};
    }, {kind: "time-block-skip", date, id});
    return result;
}

/** 暂停当前流转：把时间段退回待开始并记一条 stopped 流动记录 */
export function pauseTimeFlow(p: IPlannerPlugin): void {
    if (!cached.timeManagement?.flow) return;
    mutate(() => {
        pauseActiveInternal(ensureTimeManagement(), Date.now());
    }, {kind: "time-flow-pause"});
}

/** 把已完成/已跳过的时间段重置回待开始 */
export function reopenTimeBlock(p: IPlannerPlugin, date: string, id: string): void {
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = tm.dayPlans[date];
        const block = plan?.blocks.find(b => b.id === id);
        if (!plan || !block) return;
        if (tm.flow && tm.flow.date === date && tm.flow.blockId === id) tm.flow = null;
        block.status = "pending";
        delete block.startedAt;
        delete block.completedAt;
        plan.updatedAt = Date.now();
    }, {kind: "time-block-reopen", date, id});
}

function appendTemplateBlock(plan: TimeDayPlan, src: {id: string; title: string; note: string; color: string; start: string; end: string; taskId?: string; flowNext: boolean}, origin: TimeBlockOrigin, originId: string): boolean {
    if (plan.blocks.some(b => b.origin === origin && b.originId === originId)) return false;
    plan.blocks.push({
        id: newId("tb"),
        title: src.title,
        note: src.note,
        color: src.color,
        start: src.start,
        end: src.end,
        taskId: src.taskId,
        flowNext: src.flowNext !== false,
        origin,
        originId,
        status: "pending",
    });
    return true;
}

function applyWeekTemplateDateInternal(tm: TimeManagementData, date: string): number {
    const sources = weekBlocksForWeekday(tm.weekBlocks, weekdayOf(date));
    if (!sources.length) return 0;
    const plan = ensureDayPlan(tm, date);
    let added = 0;
    for (const b of sortBlocksByStart(sources)) {
        if (appendTemplateBlock(plan, b, "week", b.id)) added++;
    }
    if (added) plan.updatedAt = Date.now();
    return added;
}

/** 把周计划模板中该星期几的条目套用到某一天（按模板 id 去重，不会重复添加） */
export function applyWeekTemplateToDate(p: IPlannerPlugin, date: string): number {
    let added = 0;
    mutate(() => {
        added = applyWeekTemplateDateInternal(ensureTimeManagement(), date);
    }, {kind: "time-template-week", date});
    return added;
}

/** 把周计划模板套用到 anchor 所在的整周（按天、按模板 id 去重） */
export function applyWeekTemplateToWeek(p: IPlannerPlugin, anchor: string, weekStart: 0 | 1): number {
    let added = 0;
    mutate(() => {
        const tm = ensureTimeManagement();
        for (const d of weekDateKeys(anchor, weekStart)) {
            added += applyWeekTemplateDateInternal(tm, d);
        }
    }, {kind: "time-template-week-all", date: anchor});
    return added;
}

export function addWeekTimeBlock(p: IPlannerPlugin, input: TimeWeekBlockInput): TimeWeekBlock {
    let created: TimeWeekBlock | null = null;
    mutate(() => {
        const tm = ensureTimeManagement();
        const wds = Array.isArray(input.weekdays)
            ? Array.from(new Set<number>(input.weekdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))).sort((a, b) => a - b)
            : [];
        const block: TimeWeekBlock = {
            id: newId("wk"),
            weekdays: wds.length ? wds : [weekdayOf(todayKey())],
            title: cleanTimeTitle(input.title, "未命名周计划"),
            note: cleanTimeNote(input.note),
            color: cleanTimeColor(input.color, tm.weekBlocks.length),
            start: normalizeClock(input.start, "09:00"),
            end: normalizeClock(input.end, "10:00"),
            taskId: cleanTaskRef(input.taskId),
            flowNext: input.flowNext !== false,
        };
        tm.weekBlocks.push(block);
        created = block;
    }, {kind: "time-week-add"});
    return created!;
}

export function updateWeekTimeBlock(p: IPlannerPlugin, id: string, patch: Partial<TimeWeekBlockInput>): void {
    mutate(() => {
        const block = ensureTimeManagement().weekBlocks.find(b => b.id === id);
        if (!block) return;
        if (patch.title !== undefined) block.title = cleanTimeTitle(patch.title, block.title);
        if (patch.note !== undefined) block.note = cleanTimeNote(patch.note);
        if (patch.color !== undefined) block.color = cleanTimeColor(patch.color, 0);
        if (patch.start !== undefined) block.start = normalizeClock(patch.start, block.start);
        if (patch.end !== undefined) block.end = normalizeClock(patch.end, block.end);
        if (patch.taskId !== undefined) block.taskId = cleanTaskRef(patch.taskId);
        if (patch.flowNext !== undefined) block.flowNext = !!patch.flowNext;
        if (patch.weekdays !== undefined) {
            const wds = Array.from(new Set<number>(patch.weekdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))).sort((a, b) => a - b);
            if (wds.length) block.weekdays = wds;
        }
    }, {kind: "time-week-update", id});
}

export function deleteWeekTimeBlock(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const tm = ensureTimeManagement();
        tm.weekBlocks = tm.weekBlocks.filter(b => b.id !== id);
    }, {kind: "time-week-delete", id});
}

export function addTimeCycle(p: IPlannerPlugin, input: Partial<Pick<TimeCyclePlan, "name" | "icon" | "color" | "periodDays" | "startDate" | "note">>): TimeCyclePlan {
    let created: TimeCyclePlan | null = null;
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan: TimeCyclePlan = {
            id: newId("cy"),
            name: cleanTimeTitle(input.name, "新周期计划"),
            icon: typeof input.icon === "string" && input.icon.trim() ? input.icon.trim().slice(0, 8) : "🔁",
            color: cleanTimeColor(input.color, tm.cycles.length),
            periodDays: Math.min(366, Math.max(1, Math.round(Number(input.periodDays) || 30))),
            startDate: isValidKey(input.startDate || "") ? input.startDate! : todayKey(),
            blocks: [],
            note: cleanTimeNote(input.note),
            archived: false,
            order: nextOrder(tm.cycles),
            createdAt: Date.now(),
        };
        tm.cycles.push(plan);
        created = plan;
    }, {kind: "time-cycle-add"});
    return created!;
}

export function updateTimeCycle(p: IPlannerPlugin, id: string, patch: Partial<Pick<TimeCyclePlan, "name" | "icon" | "color" | "periodDays" | "startDate" | "note" | "archived">>): void {
    mutate(() => {
        const plan = ensureTimeManagement().cycles.find(c => c.id === id);
        if (!plan) return;
        if (patch.name !== undefined) plan.name = cleanTimeTitle(patch.name, plan.name);
        if (patch.icon !== undefined) plan.icon = (typeof patch.icon === "string" && patch.icon.trim() ? patch.icon.trim().slice(0, 8) : plan.icon);
        if (patch.color !== undefined) plan.color = cleanTimeColor(patch.color, 0);
        if (patch.periodDays !== undefined) {
            const days = Math.min(366, Math.max(1, Math.round(Number(patch.periodDays) || plan.periodDays)));
            plan.periodDays = days;
            for (const b of plan.blocks) b.dayIndex = Math.min(days, Math.max(1, b.dayIndex));
        }
        if (patch.startDate !== undefined && isValidKey(patch.startDate)) plan.startDate = patch.startDate;
        if (patch.note !== undefined) plan.note = cleanTimeNote(patch.note);
        if (patch.archived !== undefined) plan.archived = !!patch.archived;
    }, {kind: "time-cycle-update", id});
}

export function deleteTimeCycle(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const tm = ensureTimeManagement();
        tm.cycles = normalizeOrder(tm.cycles.filter(c => c.id !== id));
    }, {kind: "time-cycle-delete", id});
}

export function addCycleTimeBlock(p: IPlannerPlugin, planId: string, input: TimeCycleBlockInput): TimeCycleBlock | null {
    let created: TimeCycleBlock | null = null;
    mutate(() => {
        const plan = ensureTimeManagement().cycles.find(c => c.id === planId);
        if (!plan) return;
        const block: TimeCycleBlock = {
            id: newId("cb"),
            dayIndex: Math.min(plan.periodDays, Math.max(1, Math.round(Number(input.dayIndex) || 1))),
            title: cleanTimeTitle(input.title, "未命名周期安排"),
            note: cleanTimeNote(input.note),
            color: cleanTimeColor(input.color, plan.blocks.length),
            start: normalizeClock(input.start, "09:00"),
            end: normalizeClock(input.end, "10:00"),
            taskId: cleanTaskRef(input.taskId),
            flowNext: input.flowNext !== false,
        };
        plan.blocks.push(block);
        created = block;
    }, {kind: "time-cycle-block-add", planId});
    return created;
}

export function updateCycleTimeBlock(p: IPlannerPlugin, planId: string, blockId: string, patch: Partial<TimeCycleBlockInput>): void {
    mutate(() => {
        const plan = ensureTimeManagement().cycles.find(c => c.id === planId);
        const block = plan?.blocks.find(b => b.id === blockId);
        if (!plan || !block) return;
        if (patch.title !== undefined) block.title = cleanTimeTitle(patch.title, block.title);
        if (patch.note !== undefined) block.note = cleanTimeNote(patch.note);
        if (patch.color !== undefined) block.color = cleanTimeColor(patch.color, 0);
        if (patch.start !== undefined) block.start = normalizeClock(patch.start, block.start);
        if (patch.end !== undefined) block.end = normalizeClock(patch.end, block.end);
        if (patch.taskId !== undefined) block.taskId = cleanTaskRef(patch.taskId);
        if (patch.flowNext !== undefined) block.flowNext = !!patch.flowNext;
        if (patch.dayIndex !== undefined) {
            block.dayIndex = Math.min(plan.periodDays, Math.max(1, Math.round(Number(patch.dayIndex) || block.dayIndex)));
        }
    }, {kind: "time-cycle-block-update", planId, blockId});
}

export function deleteCycleTimeBlock(p: IPlannerPlugin, planId: string, blockId: string): void {
    mutate(() => {
        const plan = ensureTimeManagement().cycles.find(c => c.id === planId);
        if (!plan) return;
        plan.blocks = plan.blocks.filter(b => b.id !== blockId);
    }, {kind: "time-cycle-block-delete", planId, blockId});
}

function applyCycleDateInternal(tm: TimeManagementData, planId: string, date: string): number {
    const plan = tm.cycles.find(c => c.id === planId);
    if (!plan) return 0;
    const info = cycleInfoForDate(plan, date);
    const sources = plan.blocks.filter(b => b.dayIndex === info.dayIndex);
    if (!sources.length) return 0;
    const dayPlan = ensureDayPlan(tm, date);
    let added = 0;
    for (const b of sortBlocksByStart(sources)) {
        if (appendTemplateBlock(dayPlan, b, "cycle", `${plan.id}:${b.id}`)) added++;
    }
    if (added) dayPlan.updatedAt = Date.now();
    return added;
}

/** 把周期计划在 date 所在周期日（第 X 天）的安排套用到当天时间线 */
export function applyCyclePlanToDate(p: IPlannerPlugin, planId: string, date: string): number {
    let added = 0;
    mutate(() => {
        added = applyCycleDateInternal(ensureTimeManagement(), planId, date);
    }, {kind: "time-template-cycle", planId, date});
    return added;
}

/** 把周期计划当前一整轮的安排套用到周期内每一天 */
export function applyCyclePlanToCurrentCycle(p: IPlannerPlugin, planId: string, anchor: string): {added: number; days: number} {
    let added = 0;
    let days = 0;
    mutate(() => {
        const tm = ensureTimeManagement();
        const plan = tm.cycles.find(c => c.id === planId);
        if (!plan) return;
        const info = cycleInfoForDate(plan, anchor);
        for (let i = 0; i < plan.periodDays; i++) {
            const d = addDays(info.cycleStart, i);
            const n = applyCycleDateInternal(tm, planId, d);
            if (n > 0) {
                added += n;
                days++;
            }
        }
    }, {kind: "time-template-cycle-all", planId});
    return {added, days};
}

/** 把 fromDate 的全部时间段复制到 toDate（新块均为待开始） */
export function copyTimeDayPlan(p: IPlannerPlugin, fromDate: string, toDate: string): number {
    let count = 0;
    mutate(() => {
        const tm = ensureTimeManagement();
        const src = tm.dayPlans[fromDate];
        if (!src || !src.blocks.length) return;
        const dst = ensureDayPlan(tm, toDate);
        for (const b of sortBlocksByStart(src.blocks)) {
            dst.blocks.push({
                id: newId("tb"),
                title: b.title,
                note: b.note,
                color: b.color,
                start: b.start,
                end: b.end,
                taskId: b.taskId,
                flowNext: b.flowNext !== false,
                origin: "manual",
                status: "pending",
            });
            count++;
        }
        dst.updatedAt = Date.now();
    }, {kind: "time-day-copy", fromDate, toDate});
    return count;
}

/** 把 fromDate 未完成（待开始/已跳过）的时间段流动到 toDate，已存在同名同时段的不重复添加 */
export function flowUnfinishedToDate(p: IPlannerPlugin, fromDate: string, toDate: string): number {
    let count = 0;
    mutate(() => {
        const tm = ensureTimeManagement();
        const src = tm.dayPlans[fromDate];
        if (!src || !src.blocks.length) return;
        const unfinished = sortBlocksByStart(src.blocks.filter(b => b.status !== "done"));
        if (!unfinished.length) return;
        const dst = ensureDayPlan(tm, toDate);
        for (const b of unfinished) {
            if (dst.blocks.some(x => x.start === b.start && x.end === b.end && x.title === b.title)) continue;
            dst.blocks.push({
                id: newId("tb"),
                title: b.title,
                note: b.note,
                color: b.color,
                start: b.start,
                end: b.end,
                taskId: b.taskId,
                flowNext: b.flowNext !== false,
                origin: "manual",
                status: "pending",
            });
            count++;
        }
        dst.updatedAt = Date.now();
    }, {kind: "time-day-flow-over", fromDate, toDate});
    return count;
}

export function deleteTimeFlowLog(p: IPlannerPlugin, id: string): void {
    mutate(() => {
        const tm = ensureTimeManagement();
        tm.flowLogs = tm.flowLogs.filter(l => l.id !== id);
    }, {kind: "time-flow-log-delete", id});
}

export function clearTimeFlowLogs(p: IPlannerPlugin): void {
    if (!ensureTimeManagement().flowLogs.length) return;
    mutate(() => {
        ensureTimeManagement().flowLogs = [];
    }, {kind: "time-flow-log-clear"});
}
