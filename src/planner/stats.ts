// 派生计算:全部是纯函数,读 store 的内存快照、算出 UI 要展示的东西。
// 刻意不缓存 —— 数据量级只是几百条,每次重绘算一遍比重算后还要保证缓存失效更简单可靠。
//
// 几个约定:
// - 「完成」= count >= target,而不是 count > 0。计数型习惯(target=8)只做了一半不算完成。
// - streak 只在**该习惯排班生效的日子**上连算,跳过的休息日不断链(周更习惯才不会每周一就清零)。
// - 今天尚未打卡时,streak 从昨天起算 —— 否则每天早上打开面板都会显示"已断链",这是最伤士气的假信号。
import {
    checkinCount,
    getData,
    getHabit,
    getSettings,
    getTasks,
} from "./store";
import {Countdown, DateKey, Goal, Habit, PomodoroPhase, Task} from "./types";
import {
    addDays,
    addYears,
    dateKey,
    diffDays,
    startOfWeek,
    todayKey,
    weekdayOf,
} from "./dates";

// ==== 习惯排班与完成度 ====

/** 是否为戒除型习惯（checkin 计数 = 破戒记录，干净无破戒才计连续） */
export function isQuitHabit(habit: Habit | null | undefined): boolean {
    return habit?.kind === "quit";
}

/** 是否手动跳过（休假/生病）：不算断签，也不进完成率分母 */
export function isHabitSkipped(habit: Habit | null | undefined, key: DateKey): boolean {
    return habit?.skips?.[key] === true;
}

/** 该习惯在某天是否排班生效（跳过日视为不排班） */
export function isHabitScheduled(habit: Habit, key: DateKey): boolean {
    if (isHabitSkipped(habit, key)) return false;
    if (key < habit.startDate) return false;
    if (habit.endDate && key > habit.endDate) return false;
    if (isQuitHabit(habit)) return true;
    if (habit.freq === "daily" || habit.freq === "perweek") return true;
    if (!habit.days || habit.days.length === 0) return true;   // 空表按每天处理(避免习惯凭空消失)
    if (habit.freq === "weekly") return habit.days.includes(weekdayOf(key));
    // monthly:1…31;当月不足 31 天时按月末那天生效
    const dayOfMonth = Number(key.slice(8, 10));
    const lastDay = new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0).getDate();
    return habit.days.includes(dayOfMonth)
        || (habit.days.some(d => d > lastDay) && dayOfMonth === lastDay);
}

export interface HabitDay {
    count: number;
    target: number;
    ratio: number;    // 0..1,超过目标也钳到 1
    done: boolean;
    scheduled: boolean;
    skipped: boolean;
}

export function habitDay(habitId: string, key: DateKey): HabitDay {
    const habit = getHabit(habitId);
    if (!habit) return {count: 0, target: 1, ratio: 0, done: false, scheduled: false, skipped: false};
    const target = Math.max(1, habit.target);
    const count = checkinCount(habitId, key);
    const skipped = isHabitSkipped(habit, key);
    const scheduled = isHabitScheduled(habit, key);
    if (isQuitHabit(habit)) {
        const clean = scheduled && count === 0;
        return {count, target: 1, ratio: clean ? 1 : 0, done: clean, scheduled, skipped};
    }
    const ratio = target > 0 ? Math.min(1, count / target) : 0;
    return {count, target, ratio, done: !skipped && count >= target, scheduled, skipped};
}

export function isHabitDoneOn(habitId: string, key: DateKey): boolean {
    const h = getHabit(habitId);
    if (!h || !isHabitScheduled(h, key)) return false;
    if (isQuitHabit(h)) return checkinCount(habitId, key) === 0;
    return checkinCount(habitId, key) >= Math.max(1, h.target);
}

/** 习惯的统计周期：普通习惯按天，每周 N 次按周。 */
export function habitPeriod(habit: Habit): "day" | "week" {
    return !isQuitHabit(habit) && habit.freq === "perweek" ? "week" : "day";
}

/** 每周 N 次的目标次数（1…7，默认 3）。 */
export function habitWeeklyTarget(habit: Habit): number {
    const n = Math.round(Number(habit.perWeek ?? 3));
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(7, n);
}

/** 所在周的周一（周目标按自然周统计，不受设置里的 weekStart 显示偏好影响）。 */
export function habitWeekStartKey(key: DateKey): DateKey {
    return addDays(key, -((weekdayOf(key) + 6) % 7));
}

/** 某自然周内已达标的天数（跳过日与非安排日不计）。 */
export function habitWeekDoneCount(habit: Habit, weekStart: DateKey): number {
    let n = 0;
    for (let i = 0; i < 7; i++) {
        const key = addDays(weekStart, i);
        if (!isHabitScheduled(habit, key)) continue;
        if (isHabitDoneOn(habit.id, key)) n++;
    }
    return n;
}

/**
 * 该自然周的目标次数：min(每周次数, 本周可用天数)。
 * 整周都在建立日之前或全部跳过时返回 0（不计入分母、不算连续）。
 * ignoreAfter 用于只统计到今天（目标进度等场景）。
 */
export function habitWeekTarget(habit: Habit, weekStart: DateKey, ignoreAfter?: DateKey): number {
    let available = 0;
    for (let i = 0; i < 7; i++) {
        const key = addDays(weekStart, i);
        if (ignoreAfter && key > ignoreAfter) continue;
        if (isHabitScheduled(habit, key)) available++;
    }
    if (available <= 0) return 0;
    return Math.min(habitWeeklyTarget(habit), available);
}

/** 每周 N 次：本周是否已达标（达标后剩余天数不再催打卡）。 */
export function habitWeekMet(habit: Habit, day: DateKey = todayKey()): boolean {
    if (habitPeriod(habit) !== "week") return false;
    if (day < habit.startDate) return false;
    const target = habitWeekTarget(habit, habitWeekStartKey(day));
    if (target <= 0) return false;
    return habitWeekDoneCount(habit, habitWeekStartKey(day)) >= target;
}

/** 今天是否已满足习惯要求（周目标型：今天打卡或本周已达标）。 */
export function isHabitSatisfiedOn(habit: Habit, key: DateKey): boolean {
    return isHabitDoneOn(habit.id, key) || habitWeekMet(habit, key);
}

/** 里程碑：天连续（弹提示/展示下个目标用）。 */
export const HABIT_DAY_MILESTONES = [3, 7, 14, 21, 30, 60, 100, 180, 365];
/** 里程碑：周连续（每周 N 次习惯）。 */
export const HABIT_WEEK_MILESTONES = [2, 4, 8, 12, 26, 52];

/** before → after 跨过的最高里程碑；没跨过返回 null。 */
export function habitMilestoneCrossed(before: number, after: number, period: "day" | "week"): number | null {
    const list = period === "week" ? HABIT_WEEK_MILESTONES : HABIT_DAY_MILESTONES;
    let hit: number | null = null;
    for (const m of list) {
        if (before < m && after >= m) hit = m;
    }
    return hit;
}

/** 下一个还没达到的里程碑（已到最高返回 null）。 */
export function habitNextMilestone(current: number, period: "day" | "week"): number | null {
    const list = period === "week" ? HABIT_WEEK_MILESTONES : HABIT_DAY_MILESTONES;
    for (const m of list) {
        if (current < m) return m;
    }
    return null;
}

/** 戒除型习惯：某天是否记录了破戒 */
export function isHabitRelapseOn(habitId: string, key: DateKey): boolean {
    return checkinCount(habitId, key) > 0;
}

/** 戒除型习惯：已连续无破戒天数（开始当天无破戒算 1 天，破戒当天为 0） */
export function habitQuitStreak(habit: Habit, from?: DateKey): number {
    const anchor = from || todayKey();
    if (anchor < habit.startDate) return 0;
    const map = getData().checkins[habit.id] || {};
    const relapses = Object.keys(map)
        .filter(k => k <= anchor && (map[k]?.count || 0) > 0)
        .sort();
    const last = relapses[relapses.length - 1];
    if (last === anchor) return 0;
    if (last) return Math.max(0, diffDays(last, anchor));
    return Math.max(1, diffDays(habit.startDate, anchor) + 1);
}

/** 戒除型习惯：历史最佳连续无破戒天数 */
export function habitQuitBestStreak(habit: Habit): number {
    const today = todayKey();
    const map = getData().checkins[habit.id] || {};
    const relapses = Object.keys(map)
        .filter(k => k >= habit.startDate && k <= today && (map[k]?.count || 0) > 0)
        .sort();
    let best = 0;
    let cleanStart = habit.startDate;
    for (const r of relapses) {
        if (r > cleanStart) best = Math.max(best, diffDays(cleanStart, r));
        cleanStart = addDays(r, 1);
    }
    if (cleanStart <= today) best = Math.max(best, diffDays(cleanStart, today) + 1);
    return best;
}

/** 破戒次数 */
export function habitRelapseCount(habitId: string): number {
    const map = getData().checkins[habitId] || {};
    return Object.values(map).filter(c => (c?.count || 0) > 0).length;
}

/**
 * 当前连续完成天数。
 * anchor 之前向回溯:排班日未完成 → 断链;非排班日 → 跳过。
 * 今天尚未完成时从昨天起算(见文件头注释)。
 */
export function habitStreak(habit: Habit, from?: DateKey): number {
    if (isQuitHabit(habit)) return habitQuitStreak(habit, from);
    if (habitPeriod(habit) === "week") return habitWeekStreak(habit, from || todayKey());
    const today = todayKey();
    let cursor = addDays(from || today, -1);
    // 今天/锚点日已经完成 → 从它本身开始算;否则从昨天开始
    if (isHabitDoneOn(habit.id, from || today)) {
        cursor = from || today;
    }
    let streak = 0;
    // 上限 400 天:足够长,又能防止 startDate 缺失时的无限循环
    const guard = 400;
    for (let i = 0; i < guard; i++) {
        if (cursor < habit.startDate) break;
        if (isHabitScheduled(habit, cursor)) {
            if (!isHabitDoneOn(habit.id, cursor)) break;
            streak++;
        }
        cursor = addDays(cursor, -1);
    }
    return streak;
}

/** 每周 N 次：当前连续达标周数（本周未达标不算断签，跳过周不计入）。 */
function habitWeekStreak(habit: Habit, from: DateKey): number {
    const startWeek = habitWeekStartKey(habit.startDate);
    const thisWeek = habitWeekStartKey(from);
    if (thisWeek < startWeek) return 0;
    let cursor = thisWeek;
    let streak = 0;
    for (let guard = 0; guard < 520 && cursor >= startWeek; guard++) {
        const target = habitWeekTarget(habit, cursor);
        if (target > 0) {
            const done = habitWeekDoneCount(habit, cursor);
            if (done >= target) streak++;
            else if (cursor !== thisWeek) break;
        }
        cursor = addDays(cursor, -7);
    }
    return streak;
}

/** 每周 N 次：历史最佳连续达标周数。 */
function habitWeekBestStreak(habit: Habit): number {
    const startWeek = habitWeekStartKey(habit.startDate);
    const thisWeek = habitWeekStartKey(todayKey());
    let cursor = startWeek;
    let run = 0;
    let best = 0;
    for (let guard = 0; guard < 520 && cursor <= thisWeek; guard++) {
        const target = habitWeekTarget(habit, cursor);
        if (target > 0) {
            const done = habitWeekDoneCount(habit, cursor);
            if (done >= target) {
                run++;
                if (run > best) best = run;
            } else if (cursor !== thisWeek) {
                run = 0;
            }
        }
        cursor = addDays(cursor, 7);
    }
    return best;
}

/** 历史最佳连续天数(在已有的打卡范围内全量扫一遍) */
export function habitBestStreak(habit: Habit): number {
    if (isQuitHabit(habit)) return habitQuitBestStreak(habit);
    if (habitPeriod(habit) === "week") return habitWeekBestStreak(habit);
    const map = getData().checkins[habit.id] || {};
    const keys = Object.keys(map).filter(k => isHabitDoneOn(habit.id, k)).sort();
    if (keys.length === 0) return 0;
    let best = 1;
    let cur = 1;
    for (let i = 1; i < keys.length; i++) {
        let expected = addDays(keys[i - 1], 1);
        let advanced = 1;
        // 相邻两个完成日之间的休息日不计入断链
        while (expected < keys[i] && advanced < 8) {
            if (!isHabitScheduled(habit, expected)) {
                expected = addDays(expected, 1);
                advanced++;
            } else {
                break;
            }
        }
        if (expected === keys[i]) {
            cur++;
            best = Math.max(best, cur);
        } else {
            cur = 1;
        }
    }
    return best;
}

/** 近 N 天的完成率(只统计排班日) */
export function habitCompletionRate(habit: Habit, days: number): number {
    const today = todayKey();
    if (habitPeriod(habit) === "week") {
        const weeks = Math.max(1, Math.min(52, Math.round(days / 7)));
        const thisWeek = habitWeekStartKey(today);
        let due = 0;
        let done = 0;
        for (let w = weeks - 1; w >= 0; w--) {
            const start = addDays(thisWeek, -7 * w);
            const target = habitWeekTarget(habit, start);
            due += target;
            done += Math.min(habitWeekDoneCount(habit, start), target);
        }
        return due > 0 ? done / due : 0;
    }
    let scheduled = 0;
    let done = 0;
    for (let i = 0; i < days; i++) {
        const k = addDays(today, -i);
        if (!isHabitScheduled(habit, k)) continue;
        scheduled++;
        if (isHabitDoneOn(habit.id, k)) done++;
    }
    return scheduled === 0 ? 0 : done / scheduled;
}

export interface HeatCell {
    key: DateKey;
    count: number;
    target: number;
    ratio: number;
    done: boolean;
    scheduled: boolean;
    skipped: boolean;
    future: boolean;
}

/**
 * 热力图数据:weeks 列 × 7 行,列=周日..周六 或 周一..周日(跟随 weekStart)。
 * 返回按列优先展开的一维数组,UI 直接 grid 排。
 */
export function habitHeatmap(habit: Habit, weeks: number, anchorDay?: DateKey): HeatCell[] {
    const anchor = anchorDay || todayKey();
    const ws = getSettings().weekStart;
    const today = todayKey();
    const endOfWeek = addDays(startOfWeek(anchor, ws), 6);
    // 末列 = 今天所在周;从它往回推 weeks-1 周得到首日
    const start = addDays(addDays(endOfWeek, -6), -7 * (weeks - 1));
    const cells: HeatCell[] = [];
    for (let i = 0; i < weeks * 7; i++) {
        const key = addDays(start, i);
        if (key > anchor) {
            cells.push({key, count: 0, target: habit.target, ratio: 0, done: false, scheduled: false, skipped: false, future: true});
            continue;
        }
        const d = habitDay(habit.id, key);
        cells.push({key, count: d.count, target: d.target, ratio: d.ratio, done: d.done, scheduled: d.scheduled, skipped: d.skipped, future: key > today});
    }
    return cells;
}

/** 总打卡次数(所有日期求和) */
export function habitTotalCheckins(habitId: string): number {
    const map = getData().checkins[habitId] || {};
    return Object.values(map).reduce((s, c) => s + (c?.count || 0), 0);
}

// ==== 今日汇总 ====

export interface TodaySummary {
    habitsDone: number;
    habitsTotal: number;
    habitsRatio: number;
    tasksDue: number;
    tasksOverdue: number;
    tasksDoneToday: number;
    focusTodaySec: number;
    pomodorosToday: number;
}

export function todaySummary(): TodaySummary {
    const today = todayKey();
    const habits = getData().habits.filter(h => !h.archived && isHabitScheduled(h, today));
    const habitsDone = habits.filter(h => isHabitSatisfiedOn(h, today)).length;
    const tasks = getTasks();
    const open = tasks.filter(t => t.status !== "done");
    const dueToday = open.filter(t => t.due === today).length;
    const overdue = open.filter(t => !!t.due && t.due < today).length;
    const doneToday = tasks.filter(t => t.status === "done" && t.doneAt && dateKey(t.doneAt) === today).length;
    const todays = getData().sessions.filter(s => s.dateKey === today);
    return {
        habitsDone,
        habitsTotal: habits.length,
        habitsRatio: habits.length ? habitsDone / habits.length : 0,
        tasksDue: dueToday,
        tasksOverdue: overdue,
        tasksDoneToday: doneToday,
        focusTodaySec: todays.reduce((s, x) => s + x.seconds, 0),
        pomodorosToday: todays.filter(s => s.mode === "pomodoro" && s.phase === "focus").length,
    };
}

// ==== 目标进度 ====

export interface GoalProgress {
    value: number;
    target: number;
    ratio: number;      // 0..1
    label: string;      // 例如 "3 / 24 本"
    sourceLabel: string;
}

export function goalTasks(goalId: string): Task[] {
    return getTasks().filter(t => t.goalId === goalId);
}

export function goalHabits(goalId: string): Habit[] {
    return getData().habits.filter(h => h.goalId === goalId && !h.archived);
}

/** 某习惯自开始日到今天"应完成"的单位总量(累计目标值) */
function expectedUnits(habit: Habit): number {
    const today = todayKey();
    let total = 0;
    if (habitPeriod(habit) === "week") {
        const perDay = Math.max(1, habit.target);
        const thisWeek = habitWeekStartKey(today);
        let cursor = habitWeekStartKey(habit.startDate);
        // 上限 520 周,防御异常数据
        for (let i = 0; i < 520 && cursor <= today; i++) {
            const target = habitWeekTarget(habit, cursor, cursor === thisWeek ? today : undefined);
            total += target * perDay;
            cursor = addDays(cursor, 7);
        }
        return Math.max(1, total);
    }
    let cursor = habit.startDate;
    // 上限 2000 天,防御异常数据
    for (let i = 0; i < 2000 && cursor <= today; i++) {
        if (isHabitScheduled(habit, cursor)) total += Math.max(1, habit.target);
        cursor = addDays(cursor, 1);
    }
    return Math.max(1, total);
}

export function goalProgress(goal: Goal): GoalProgress {
    if (goal.source === "manual") {
        const ratio = Math.min(1, goal.manualValue / Math.max(1, goal.targetValue));
        return {
            value: goal.manualValue,
            target: goal.targetValue,
            ratio,
            label: `${round1(goal.manualValue)} / ${round1(goal.targetValue)} ${goal.unit}`,
            sourceLabel: "手动",
        };
    }
    if (goal.source === "tasks") {
        const tasks = goalTasks(goal.id);
        const done = tasks.filter(t => t.status === "done").length;
        const ratio = tasks.length ? done / tasks.length : 0;
        return {
            value: done,
            target: tasks.length,
            ratio,
            label: `${done} / ${tasks.length} 项任务`,
            sourceLabel: "关联任务",
        };
    }
    const habits = goal.source === "habits" ? goalHabits(goal.id) : getData().habits.filter(h => !h.archived);
    let value = 0;
    let target = 0;
    for (const h of habits) {
        const map = getData().checkins[h.id] || {};
        const today = todayKey();
        for (const k of Object.keys(map)) {
            if (k < h.startDate || k > today) continue;
            value += map[k]?.count || 0;
        }
        target += expectedUnits(h);
    }
    const ratio = target > 0 ? Math.min(1, value / target) : 0;
    return {
        value,
        target,
        ratio,
        label: `${round1(value)} / ${round1(target)} ${goal.unit || "次"}`,
        sourceLabel: goal.source === "habits" ? "关联习惯" : "全部习惯",
    };
}

function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

// ==== 倒数日 ====

export interface CountdownInfo {
    cd: Countdown;
    /** 换算过 repeatYearly 后的实际生效日期 */
    effective: DateKey;
    /** 相差天数(kind=until 为正=还剩多少天;since 为负差表示还未到) */
    days: number;
    /** 是否已过 */
    passed: boolean;
    sortKey: number;
}

/**
 * 处理 yearly 重复:把年份挪到"最近一次"。
 * 今年的已经过了 → 用明年;(到哪里还没到)用今年。
 */
export function effectiveCountdownDate(cd: Countdown, today?: DateKey): DateKey {
    if (!cd.repeatYearly) return cd.date;
    const anchor = today || todayKey();
    let d = cd.date;
    const thisYear = `${anchor.slice(0, 4)}${cd.date.slice(4)}`;
    // 今年的节点排在今天之后 → 用它;已经过去了 → 顺延到明年。
    // d 本身不再参与计算,保留变量只是为了让读代码的人看到原始日期的样子。
    void d;
    if (thisYear >= anchor) return thisYear;
    return addYears(thisYear, 1);
}

export function countdownInfo(cd: Countdown, today?: DateKey): CountdownInfo {
    const anchor = today || todayKey();
    const effective = effectiveCountdownDate(cd, anchor);
    const days = diffDays(anchor, effective);
    return {cd, effective, days, passed: days < 0, sortKey: Math.abs(days)};
}

/** 全部倒数日,按"离今天多近"升序 */
export function sortedCountdownInfos(today?: DateKey): CountdownInfo[] {
    return getData().countdowns
        .map(cd => countdownInfo(cd, today))
        .sort((a, b) => {
            if (a.cd.pinned !== b.cd.pinned) return a.cd.pinned ? -1 : 1;
            return a.sortKey - b.sortKey;
        });
}

// ==== 统计视图 ====

export interface DayStat {
    key: DateKey;
    habitsDone: number;
    habitsTotal: number;
    tasksDone: number;
    focusSec: number;
}

/** 近 days 天每日统计(图表用) */
export function dailyStats(days: number, today?: DateKey): DayStat[] {
    const anchor = today || todayKey();
    const habits = getData().habits.filter(h => !h.archived);
    const tasks = getTasks().filter(t => t.status === "done" && t.doneAt);
    const sessions = getData().sessions;
    const out: DayStat[] = [];
    for (let i = days - 1; i >= 0; i--) {
        const key = addDays(anchor, -i);
        const scheduled = habits.filter(h => isHabitScheduled(h, key));
        out.push({
            key,
            habitsDone: scheduled.filter(h => isHabitSatisfiedOn(h, key)).length,
            habitsTotal: scheduled.length,
            tasksDone: tasks.filter(t => dateKey(t.doneAt!) === key).length,
            focusSec: sessions.filter(s => s.dateKey === key).reduce((s, x) => s + x.seconds, 0),
        });
    }
    return out;
}

/** 周累计专注秒 */
export function weekFocusSec(today?: DateKey): number {
    const anchor = today || todayKey();
    const start = startOfWeek(anchor, getSettings().weekStart);
    return getData().sessions
        .filter(s => s.dateKey >= start && s.dateKey <= anchor)
        .reduce((sum, s) => sum + s.seconds, 0);
}

export function phaseLabel(phase: PomodoroPhase): string {
    return phase === "focus" ? "专注" : phase === "short" ? "短休息" : "长休息";
}

// ==== 任务分组（供任务 / 待办两个视图复用） ====

export interface TaskBucket {
    id: string;
    label: string;
    tasks: Task[];
    /** 分组色调:overdue 红 / today 主题 / week 中性 / later 浅 / none 灰 */
    tone?: "overdue" | "today" | "week" | "later" | "none";
}

/**
 * 四象限式的日期分组:逾期 → 今天 → 未来 7 天 → 更远 → 无日期。
 * 「待办」视图用它不加任何额外筛选,保证两个视图对同一批数据口径一致。
 */
export function bucketTasksByDue(tasks: Task[], today?: DateKey): TaskBucket[] {
    const anchor = today || todayKey();
    const weekEnd = addDays(anchor, 6);
    const buckets: TaskBucket[] = [
        {id: "overdue", label: "已逾期", tasks: [], tone: "overdue"},
        {id: "today", label: "今天", tasks: [], tone: "today"},
        {id: "week", label: "未来 7 天", tasks: [], tone: "week"},
        {id: "later", label: "以后", tasks: [], tone: "later"},
        {id: "none", label: "无日期", tasks: [], tone: "none"},
    ];
    const byId = new Map(buckets.map(b => [b.id, b]));
    for (const t of tasks) {
        if (!t.due) {
            byId.get("none")!.tasks.push(t);
        } else if (t.due < anchor) {
            byId.get("overdue")!.tasks.push(t);
        } else if (t.due === anchor) {
            byId.get("today")!.tasks.push(t);
        } else if (t.due <= weekEnd) {
            byId.get("week")!.tasks.push(t);
        } else {
            byId.get("later")!.tasks.push(t);
        }
    }
    // 组内按优先级降序 → 截止日升序 → order
    for (const b of buckets) {
        b.tasks.sort((a, c) => {
            if (c.priority !== a.priority) return c.priority - a.priority;
            if ((a.due || "") !== (c.due || "")) return (a.due || "9999").localeCompare(c.due || "9999");
            return a.order - c.order;
        });
    }
    return buckets.filter(b => b.tasks.length > 0);
}

/** 展示用的任务进度:子任务展开时的 x/y */
export function taskSubtaskProgress(t: Task): {done: number; total: number} {
    return {
        done: t.subtasks.filter(s => s.done).length,
        total: t.subtasks.length,
    };
}
