// 任务计费（Momentum worklife task-tracker 任务报酬按功能并入）：按小时/按天计费、加班倍率、月度收入汇总。
import {Task} from "./types";
import {dateKey} from "./dates";

export type TaskPaymentType = "hour" | "day";

export interface WorkEarningsRow {
    taskId: string;
    title: string;
    date: string;
    paymentType: TaskPaymentType;
    rate: number;
    /** 生效小时数（按小时计费时有意义） */
    hours: number;
    amount: number;
}

export interface MonthWorkEarnings {
    rows: WorkEarningsRow[];
    total: number;
    doneCount: number;
    expectedOpen: number;
    openCount: number;
}

export function taskHasBilling(t: Pick<Task, "isWorkTask" | "rate">): boolean {
    return !!t.isWorkTask && Number(t.rate) > 0;
}

/** 任务实际有效投入分钟：已计时 > 预估时长 > 时间日志累计 */
export function taskEffectiveMinutes(t: Pick<Task, "spentSec" | "estimatedMinutes">, logSeconds = 0): number {
    if (t.spentSec && t.spentSec > 0) return t.spentSec / 60;
    if (t.estimatedMinutes && t.estimatedMinutes > 0) return t.estimatedMinutes;
    return logSeconds > 0 ? logSeconds / 60 : 0;
}

/** 已计费任务完成后的实际报酬（按小时优先用实际耗时，无耗时用预估；按天直接取单价） */
export function calculateTaskEarnings(t: Task, logSeconds = 0): number {
    if (!taskHasBilling(t) || t.status !== "done") return 0;
    const rate = Number(t.rate) || 0;
    if (!rate) return 0;
    if (t.paymentType === "day") return Math.round(rate);
    const minutes = taskEffectiveMinutes(t, logSeconds);
    if (minutes <= 0) return 0;
    const hours = minutes / 60;
    const overtimeStart = Math.max(0, Number(t.overtimeStart) || 0);
    const overtimeMultiplier = Math.max(1, Number(t.overtimeMultiplier) || 1);
    if (overtimeStart > 0 && overtimeMultiplier > 1 && hours > overtimeStart) {
        return Math.round(rate * (overtimeStart + (hours - overtimeStart) * overtimeMultiplier));
    }
    return Math.round(rate * hours);
}

/** 未完成任务预计报酬：按天取单价；按小时用预估时长或实际已计时（没有则 0） */
export function expectedTaskEarnings(t: Task, logSeconds = 0): number {
    if (!taskHasBilling(t) || t.status === "done") return 0;
    const rate = Number(t.rate) || 0;
    if (!rate) return 0;
    if (t.paymentType === "day") return Math.round(rate);
    const minutes = t.spentSec && t.spentSec > 0
        ? t.spentSec / 60
        : (t.estimatedMinutes && t.estimatedMinutes > 0 ? t.estimatedMinutes : 0);
    if (minutes <= 0) return 0;
    return Math.round(rate * (minutes / 60));
}

export function taskWorkDate(t: Task): string {
    if (t.doneAt && t.doneAt > 0) return dateKey(t.doneAt);
    return t.due || "";
}

export function collectMonthWorkEarnings(
    tasks: Task[],
    logs: Array<{taskId: string; duration: number}>,
    monthKey: string,
): MonthWorkEarnings {
    const logSecondsByTask = new Map<string, number>();
    for (const log of logs) {
        if (!log?.taskId) continue;
        logSecondsByTask.set(log.taskId, (logSecondsByTask.get(log.taskId) || 0) + Math.max(0, Number(log.duration) || 0));
    }
    const rows: WorkEarningsRow[] = [];
    let expectedOpen = 0;
    let openCount = 0;
    for (const t of tasks) {
        if (!taskHasBilling(t)) continue;
        const logSeconds = logSecondsByTask.get(t.id) || 0;
        if (t.status === "done") {
            const day = taskWorkDate(t);
            if (!day.startsWith(monthKey)) continue;
            const amount = calculateTaskEarnings(t, logSeconds);
            if (amount <= 0) continue;
            rows.push({
                taskId: t.id,
                title: t.title,
                date: day,
                paymentType: t.paymentType === "day" ? "day" : "hour",
                rate: Number(t.rate) || 0,
                hours: Math.round((taskEffectiveMinutes(t, logSeconds) / 60) * 100) / 100,
                amount,
            });
        } else if ((t.due || "").startsWith(monthKey)) {
            const expected = expectedTaskEarnings(t, logSeconds);
            if (expected > 0) {
                expectedOpen += expected;
                openCount += 1;
            }
        }
    }
    rows.sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount);
    return {
        rows,
        total: rows.reduce((s, r) => s + r.amount, 0),
        doneCount: rows.length,
        expectedOpen,
        openCount,
    };
}