// 财务收入口径（Momentum worklife finance/income.ts 按功能并入）：
// 每月可选「计划（预计任务报酬）/ 实际（已完成任务报酬）/ 手动（手动覆盖或账本进账）」三种口径。
import {FinanceData, FinanceEntry, FinanceIncomeMode} from "./types";
import type {MonthWorkEarnings} from "./task-pay";

export const DEFAULT_INCOME_MODE: FinanceIncomeMode = "manual";

export interface MonthIncomeBreakdown {
    mode: FinanceIncomeMode;
    /** 账本中手动记录的收入进账合计 */
    ledgerIncome: number;
    ledgerCount: number;
    /** 已完成的计费任务实际报酬 */
    fromTasksActual: number;
    /** 待完成计费任务预计报酬（仅 plan 口径计入 total） */
    fromTasksExpected: number;
    /** 当前口径下计入总收入的任务报酬 */
    fromTasks: number;
    /** 当前口径下计入总收入的手动部分（手动覆盖值为覆盖，其余为账本进账） */
    fromManualSources: number;
    /** manual 口径下显式设置的手动月收入覆盖 */
    manualOverride?: number;
    overrideUsed: boolean;
    total: number;
}

export function normalizeIncomeMode(mode: unknown): FinanceIncomeMode {
    return mode === "plan" || mode === "fact" || mode === "manual" ? mode : DEFAULT_INCOME_MODE;
}

export function incomeModeLabel(mode: FinanceIncomeMode): string {
    if (mode === "plan") return "计划（预计任务报酬）";
    if (mode === "fact") return "实际（已完成任务报酬）";
    return "手动（手动覆盖 / 账本进账）";
}

export function incomeModeShortLabel(mode: FinanceIncomeMode): string {
    if (mode === "plan") return "计划";
    if (mode === "fact") return "实际";
    return "手动";
}

export function sumLedgerIncome(entries: FinanceEntry[], monthKey: string): number {
    return Math.round(
        (entries || [])
            .filter(e => e && e.kind === "income" && String(e.date || "").startsWith(monthKey))
            .reduce((s, e) => s + (Number(e.amount) || 0), 0) * 100,
    ) / 100;
}

export function resolveMonthIncome(
    finance: Pick<FinanceData, "entries" | "incomeModes" | "manualIncome">,
    monthKey: string,
    work?: MonthWorkEarnings,
): MonthIncomeBreakdown {
    const mode = normalizeIncomeMode(finance.incomeModes?.[monthKey]);
    const ledgerIncome = sumLedgerIncome(finance.entries || [], monthKey);
    const ledgerCount = (finance.entries || []).filter(e => e && e.kind === "income" && String(e.date || "").startsWith(monthKey)).length;
    const actual = Math.max(0, Number(work?.total) || 0);
    const expected = Math.max(0, Number(work?.expectedOpen) || 0);
    const rawOverride = finance.manualIncome?.[monthKey];
    const hasOverride = typeof rawOverride === "number" && Number.isFinite(rawOverride) && rawOverride >= 0;
    const manualOverride = hasOverride ? Math.round(rawOverride * 100) / 100 : undefined;

    if (mode === "manual") {
        const total = hasOverride ? manualOverride! : ledgerIncome;
        return {
            mode,
            ledgerIncome,
            ledgerCount,
            fromTasksActual: actual,
            fromTasksExpected: expected,
            fromTasks: 0,
            fromManualSources: total,
            manualOverride,
            overrideUsed: hasOverride,
            total,
        };
    }

    const fromTasks = mode === "plan" ? actual + expected : actual;
    const total = Math.round((ledgerIncome + fromTasks) * 100) / 100;
    return {
        mode,
        ledgerIncome,
        ledgerCount,
        fromTasksActual: actual,
        fromTasksExpected: expected,
        fromTasks,
        fromManualSources: ledgerIncome,
        manualOverride,
        overrideUsed: false,
        total,
    };
}

/** 收入构成的一行中文说明（用于卡片副标题 / 月报 / Excel） */
export function describeMonthIncome(b: MonthIncomeBreakdown): string {
    if (b.mode === "manual") {
        if (b.overrideUsed) return `手动设定 ${b.manualOverride}（未计任务报酬）`;
        return `账本手动进账 ${b.ledgerIncome}（${b.ledgerCount} 笔）`;
    }
    if (b.mode === "plan") {
        return `手动进账 ${b.ledgerIncome} + 任务已完成 ${b.fromTasksActual}${b.fromTasksExpected > 0 ? ` + 待完成预计 ${b.fromTasksExpected}` : ""}`;
    }
    return `手动进账 ${b.ledgerIncome} + 任务已完成 ${b.fromTasksActual}`;
}