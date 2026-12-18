// 训练计划排入任务（Momentum worklife workout/planBuilder 按功能并入）：
// 每个训练日生成一条每周循环任务（截止日=计划结束日），动作作为子步骤（checklist），由现有循环任务机制在完成后顺延。
import {FitnessData, FitnessExercise, FitnessSplit, INBOX_LIST_ID, Subtask, Task} from "./types";
import {addDays, isValidKey, todayKey} from "./dates";
import {addTask, IPlannerPlugin} from "./store";

export interface WorkoutScheduleOptions {
    /** 开始日期 YYYY-MM-DD */
    startDate: string;
    /** 计划周数（1-52） */
    weeks: number;
    /** split id -> 星期几（0=周日…6=周六）；缺省用 suggestSplitWeekdays 的默认安排 */
    weekdays?: Record<string, number>;
    scheduledTime?: string;
    estimatedMinutes?: number;
    projectId?: string;
    /** 任务标题前缀，默认「健身训练」 */
    titlePrefix?: string;
}

export interface WorkoutTaskDraft {
    splitId: string;
    title: string;
    note: string;
    due: string;
    subtasks: Subtask[];
    recur: NonNullable<Task["recur"]>;
    scheduledTime?: string;
    estimatedMinutes?: number;
    projectId?: string;
    tags: string[];
}

export interface WorkoutScheduleResult {
    created: number;
    subtasks: number;
    until: string;
    titles: string[];
}

export const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 按训练日数量给出默认每周安排：2 天=一/四，3 天=一/三/五，4 天=一/二/四/六，更多顺延 */
export function suggestSplitWeekdays(count: number): number[] {
    const n = Math.max(0, Math.floor(count));
    if (n <= 0) return [];
    if (n === 1) return [1];
    if (n === 2) return [1, 4];
    if (n === 3) return [1, 3, 5];
    if (n === 4) return [1, 2, 4, 6];
    return [1, 2, 3, 4, 5, 6, 0].slice(0, Math.min(n, 7));
}

/** 给定日期之后（含当天）第一个指定星期几的日期 */
export function firstDateOnOrAfter(startKey: string, weekday: number): string {
    const safeStart = isValidKey(startKey) ? startKey : todayKey();
    const base = new Date(`${safeStart}T00:00:00`);
    const wd = ((Math.round(Number(weekday)) % 7) + 7) % 7;
    const delta = (wd - base.getDay() + 7) % 7;
    return addDays(safeStart, delta);
}

/** 计划最后一天（含）：start + weeks*7 - 1 天 */
export function planEndDate(startKey: string, weeks: number): string {
    const safeStart = isValidKey(startKey) ? startKey : todayKey();
    const safeWeeks = Math.max(1, Math.min(52, Math.round(Number(weeks) || 1)));
    return addDays(safeStart, safeWeeks * 7 - 1);
}

export function formatWorkoutExerciseLine(ex: FitnessExercise): string {
    if (ex.kind === "cardio") {
        const bits: string[] = [];
        if (ex.targetDuration) bits.push(`${ex.targetDuration} 分钟`);
        if (ex.targetDistance) bits.push(`${ex.targetDistance} km`);
        return `${ex.name}${bits.length ? `（${bits.join(" / ")}）` : ""}`;
    }
    const sets = (ex.sets || "").trim();
    return `${ex.name}${sets ? ` ${sets}` : ""}${ex.weight > 0 ? ` · ${ex.weight} kg` : ""}`;
}

export function buildWorkoutTaskDrafts(
    splits: FitnessSplit[],
    exercises: FitnessExercise[],
    options: WorkoutScheduleOptions,
): WorkoutTaskDraft[] {
    const startDate = isValidKey(options.startDate) ? options.startDate : todayKey();
    const weeks = Math.max(1, Math.min(52, Math.round(Number(options.weeks) || 1)));
    const until = planEndDate(startDate, weeks);
    const prefix = (options.titlePrefix || "健身训练").trim() || "健身训练";
    const defaults = suggestSplitWeekdays(splits.length);
    const drafts: WorkoutTaskDraft[] = [];
    splits.forEach((split, index) => {
        const exs = exercises.filter(e => e.split === split.id);
        if (!exs.length) return;
        const wd = Number.isInteger(options.weekdays?.[split.id])
            ? Number(options.weekdays![split.id])
            : (defaults[index] ?? 1);
        const safeWd = ((wd % 7) + 7) % 7;
        const due = firstDateOnOrAfter(startDate, safeWd);
        const subtasks: Subtask[] = exs.map((e, i) => ({
            id: `st-${split.id}-${e.id || i}`,
            title: formatWorkoutExerciseLine(e),
            done: false,
        }));
        drafts.push({
            splitId: split.id,
            title: `${prefix} · ${split.id} ${split.name}`,
            note: `训练计划共 ${weeks} 周，每周${WEEKDAY_LABELS[safeWd]}；动作见子步骤（勾选完成即记录清单进度）。计划截止：${until}。`,
            due,
            subtasks,
            recur: {every: 1, unit: "week", weekdays: [safeWd], until, from: "due"},
            scheduledTime: options.scheduledTime,
            estimatedMinutes: options.estimatedMinutes && options.estimatedMinutes > 0 ? Math.round(options.estimatedMinutes) : undefined,
            projectId: options.projectId,
            tags: ["健身", `训练日${split.id}`],
        });
    });
    return drafts;
}

export function createWorkoutScheduleTasks(
    plugin: IPlannerPlugin,
    data: Pick<FitnessData, "splits" | "exercises">,
    options: WorkoutScheduleOptions,
): WorkoutScheduleResult {
    const startDate = isValidKey(options.startDate) ? options.startDate : todayKey();
    const weeks = Math.max(1, Math.min(52, Math.round(Number(options.weeks) || 1)));
    const until = planEndDate(startDate, weeks);
    const drafts = buildWorkoutTaskDrafts(data.splits || [], data.exercises || [], {...options, startDate, weeks});
    let subtaskCount = 0;
    for (const draft of drafts) {
        addTask(plugin, {
            title: draft.title,
            note: draft.note,
            listId: INBOX_LIST_ID,
            due: draft.due,
            priority: 0,
            projectId: draft.projectId,
            scheduledTime: draft.scheduledTime,
            estimatedMinutes: draft.estimatedMinutes,
            tags: draft.tags,
            subtasks: draft.subtasks,
            recur: draft.recur,
        });
        subtaskCount += draft.subtasks.length;
    }
    return {created: drafts.length, subtasks: subtaskCount, until, titles: drafts.map(d => d.title)};
}