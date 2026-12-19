// 银行卡管理（并入财务）：信用卡还款 / 免年费刷卡 / 储蓄卡活跃账户。
// 纯计算工具，不依赖 store，便于界面展示与任务同步共用。
import {addDays, addMonths, addYears, diffDays, isValidKey, todayKey} from "./dates";
import type {BankCard, BankCardSettings, BankFeeCycle, DateKey} from "./types";

export interface BankAnnualObligation {
    cardId: string;
    bankName: string;
    cardName: string;
    cycle: BankFeeCycle;
    cycleLabel: string;
    dueDate: DateKey;
    required: number;
    done: number;
    remaining: number;
    priority: number;
    priorityLabel: string;
    daysLeft: number;
    overdue: boolean;
    plannedFinishDate?: DateKey;
    risk: boolean;
    riskDays: number;
}

export interface BankDailyAllocation {
    cardId: string;
    bankName: string;
    cardName: string;
    cycle: BankFeeCycle;
    count: number;
}

export interface BankDailyPlan {
    date: DateKey;
    allocations: BankDailyAllocation[];
    total: number;
}

export interface BankSwipePlan {
    generatedFor: DateKey;
    startDate: DateKey;
    dailySwipeLimit: number;
    reminderLeadDays: number;
    obligations: BankAnnualObligation[];
    totalRemaining: number;
    requiredDays: number;
    completionDate?: DateKey;
    reminderDate?: DateKey;
    reminderPast: boolean;
    dailyPlans: BankDailyPlan[];
    riskCount: number;
    earliestDueDate?: DateKey;
}

function pad2(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

function clampDay(year: number, month: number, day: number): number {
    const last = new Date(year, month, 0).getDate();
    return Math.max(1, Math.min(last, Math.round(day) || 1));
}

/** 构造某年某月某日；day 超过当月天数时自动钳到月末 */
export function dateInMonth(year: number, month: number, day: number): DateKey {
    const d = clampDay(year, month, day);
    return `${year}-${pad2(month)}-${pad2(d)}`;
}

/** 解析 MM-DD；非法返回 null */
export function parseMonthDay(value: string): {month: number; day: number} | null {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(value || "").trim());
    if (!m) return null;
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const max = new Date(2024, month, 0).getDate(); // 闰年校验 2 月 29
    if (day > max) return null;
    return {month, day};
}

/** 规范成 MM-DD；非法返回 undefined */
export function normalizeMonthDay(value: string): string | undefined {
    const parsed = parseMonthDay(value);
    return parsed ? `${pad2(parsed.month)}-${pad2(parsed.day)}` : undefined;
}

/** 下一个年费收取日：今年同月同日，若已早于今天则顺延到明年；今天等于年费日时取今天 */
export function nextAnnualFeeDate(today: DateKey, monthDay: string): DateKey {
    const parsed = parseMonthDay(monthDay);
    const [y] = today.split("-").map(Number);
    if (!parsed) return today;
    const thisYear = dateInMonth(y, parsed.month, parsed.day);
    return thisYear < today ? dateInMonth(y + 1, parsed.month, parsed.day) : thisYear;
}

/** 下一个每月还款日：本月该日，若已早于今天则下月；今天等于还款日取今天 */
export function nextMonthlyDue(today: DateKey, day: number): DateKey {
    const [y, m] = today.split("-").map(Number);
    const thisMonth = dateInMonth(y, m, day);
    if (thisMonth >= today) return thisMonth;
    const next = addMonths(`${y}-${pad2(m)}-01`, 1);
    const [ny, nm] = next.split("-").map(Number);
    return dateInMonth(ny, nm, day);
}

/** 严格在某个日期之后的下一个每月还款日（用于完成任务后推进到下一期） */
export function nextMonthlyDueAfter(base: DateKey, day: number): DateKey {
    const nextDay = addDays(base, 1);
    return nextMonthlyDue(nextDay, day);
}

/**
 * 按年度周期滚动：
 * - 首次使用按年费日初始化本期/下一年收取日；
 * - 本期年费日已过且本期已达标（required<=0 视为不跟踪/免年费）时，把下一年配置提升为本期，
 *   避免跨年后任务卡在旧周期上；
 * - 本期年费日已过但仍未达标时保留为逾期，提醒用户补刷/标记达标。
 */
export function rollBankCardCycles(card: BankCard, today: DateKey = todayKey()): BankCard {
    const out: BankCard = {...card};
    if (out.kind !== "credit" || !out.annualFeeMonthDay) return out;
    const monthDay = normalizeMonthDay(out.annualFeeMonthDay);
    if (!monthDay) return out;
    out.annualFeeMonthDay = monthDay;

    let cur = out.currentCycleDue && isValidKey(out.currentCycleDue)
        ? out.currentCycleDue
        : nextAnnualFeeDate(today, monthDay);
    let next = out.nextCycleDue && isValidKey(out.nextCycleDue) && out.nextCycleDue > cur
        ? out.nextCycleDue
        : addYears(cur, 1);

    let curReq = Math.max(0, Math.round(Number(out.currentRequired) || 0));
    let curDone = Math.max(0, Math.min(curReq, Math.round(Number(out.currentDone) || 0)));
    let nextReq = Math.max(0, Math.round(Number(out.nextRequired) || 0));
    let nextDone = Math.max(0, Math.min(nextReq, Math.round(Number(out.nextDone) || 0)));
    const nextPatternReq = nextReq;

    let guard = 0;
    while (cur < today && guard < 36) {
        const curOk = curReq <= 0 || curDone >= curReq;
        if (!curOk) break;
        cur = next;
        curReq = nextReq;
        curDone = nextDone;
        nextReq = nextPatternReq;
        nextDone = 0;
        next = addYears(cur, 1);
        guard++;
    }

    out.currentCycleDue = cur;
    out.nextCycleDue = next;
    out.currentRequired = curReq;
    out.currentDone = curDone;
    out.nextRequired = nextReq;
    out.nextDone = nextDone;
    return out;
}

/** 取信用卡某一期（本期/下一年）的年费到期日与配置 */
export function bankCardCycleInfo(card: BankCard, cycle: BankFeeCycle, today: DateKey = todayKey()): {
    dueDate: DateKey;
    required: number;
    done: number;
    remaining: number;
} {
    const rolled = rollBankCardCycles(card, today);
    if (cycle === "current") {
        return {
            dueDate: rolled.currentCycleDue || today,
            required: rolled.currentRequired || 0,
            done: rolled.currentDone || 0,
            remaining: Math.max(0, (rolled.currentRequired || 0) - (rolled.currentDone || 0)),
        };
    }
    return {
        dueDate: rolled.nextCycleDue || today,
        required: rolled.nextRequired || 0,
        done: rolled.nextDone || 0,
        remaining: Math.max(0, (rolled.nextRequired || 0) - (rolled.nextDone || 0)),
    };
}

/** 储蓄卡下次活跃任务到期日（缺省按今天 + 周期） */
export function bankCardActiveDue(card: BankCard, today: DateKey = todayKey()): DateKey {
    if (card.kind !== "debit") return today;
    const interval = Math.max(1, Math.round(Number(card.activityIntervalDays) || 90));
    if (card.nextActiveDue && isValidKey(card.nextActiveDue)) return card.nextActiveDue;
    const base = card.lastActiveDate && isValidKey(card.lastActiveDate) ? card.lastActiveDate : today;
    return addDays(base, interval);
}

/** 信用卡下次还款日（优先使用已推进的 nextRepaymentDue，避免完成任务后被重算回旧日期） */
export function bankCardRepaymentDue(card: BankCard, today: DateKey = todayKey()): DateKey {
    if (card.kind !== "credit") return today;
    if (card.nextRepaymentDue && isValidKey(card.nextRepaymentDue)) return card.nextRepaymentDue;
    return nextMonthlyDue(today, Math.max(1, Math.min(31, Math.round(Number(card.repaymentDay) || 1))));
}

/**
 * 多张信用卡的免年费刷卡任务合成一个总任务：
 * - 按年费收取日从早到晚排序分配优先级（P1 最高）；
 * - 每天最多刷 dailySwipeLimit 笔，按优先级顺序自动拆分；
 * - 得出完成总任务所需天数、预计完成日，以及提前 reminderLeadDays 天的提醒日。
 */
export function buildBankSwipePlan(
    cards: BankCard[],
    settings: BankCardSettings,
    today: DateKey = todayKey(),
): BankSwipePlan {
    const dailySwipeLimit = Math.max(1, Math.min(99, Math.round(Number(settings.dailySwipeLimit) || 6)));
    const reminderLeadDays = Math.max(0, Math.min(365, Math.round(Number(settings.reminderLeadDays) || 0)));
    const startDate = settings.planStartDate && isValidKey(settings.planStartDate) && settings.planStartDate >= today
        ? settings.planStartDate
        : today;

    const raw: Array<Omit<BankAnnualObligation, "priority" | "priorityLabel" | "daysLeft" | "overdue" | "risk" | "riskDays"> & {_order: number}> = [];
    let order = 0;
    for (const card of cards) {
        if (card.kind !== "credit" || !card.annualFeeMonthDay) continue;
        const rolled = rollBankCardCycles(card, today);
        for (const cycle of ["current", "next"] as BankFeeCycle[]) {
            const info = bankCardCycleInfo(rolled, cycle, today);
            if (info.required <= 0 || info.remaining <= 0) continue;
            raw.push({
                cardId: rolled.id,
                bankName: rolled.bankName,
                cardName: rolled.cardName,
                cycle,
                cycleLabel: cycle === "current" ? "本期年费" : "下一年年费",
                dueDate: info.dueDate,
                required: info.required,
                done: info.done,
                remaining: info.remaining,
                _order: order++,
            });
        }
    }
    raw.sort((a, b) => a.dueDate.localeCompare(b.dueDate)
        || a.bankName.localeCompare(b.bankName, "zh-Hans-CN")
        || a.cardName.localeCompare(b.cardName, "zh-Hans-CN")
        || a._order - b._order);

    const obligations: BankAnnualObligation[] = raw.map((r, i) => {
        const daysLeft = diffDays(today, r.dueDate);
        return {
            cardId: r.cardId,
            bankName: r.bankName,
            cardName: r.cardName,
            cycle: r.cycle,
            cycleLabel: r.cycleLabel,
            dueDate: r.dueDate,
            required: r.required,
            done: r.done,
            remaining: r.remaining,
            priority: i + 1,
            priorityLabel: `P${i + 1}`,
            daysLeft,
            overdue: daysLeft < 0,
            risk: false,
            riskDays: 0,
        };
    });

    const totalRemaining = obligations.reduce((s, o) => s + o.remaining, 0);
    const dailyPlans: BankDailyPlan[] = [];
    const plannedFinish: Array<DateKey | undefined> = obligations.map(() => undefined);
    if (totalRemaining > 0) {
        const leftList = obligations.map(o => o.remaining);
        let leftTotal = totalRemaining;
        let dayIndex = 0;
        const maxDays = Math.ceil(totalRemaining / dailySwipeLimit) + 2;
        while (leftTotal > 0 && dayIndex <= maxDays) {
            const date = addDays(startDate, dayIndex);
            let capacity = dailySwipeLimit;
            const allocations: BankDailyAllocation[] = [];
            for (let i = 0; i < obligations.length && capacity > 0; i++) {
                if (leftList[i] <= 0) continue;
                const take = Math.min(leftList[i], capacity);
                leftList[i] -= take;
                capacity -= take;
                leftTotal -= take;
                if (leftList[i] === 0) plannedFinish[i] = date;
                const o = obligations[i];
                allocations.push({
                    cardId: o.cardId,
                    bankName: o.bankName,
                    cardName: o.cardName,
                    cycle: o.cycle,
                    count: take,
                });
            }
            dailyPlans.push({date, allocations, total: dailySwipeLimit - capacity});
            dayIndex++;
        }
    }
    obligations.forEach((o, i) => {
        o.plannedFinishDate = plannedFinish[i];
        if (o.plannedFinishDate && o.plannedFinishDate > o.dueDate) {
            o.risk = true;
            o.riskDays = diffDays(o.dueDate, o.plannedFinishDate);
        }
    });

    const requiredDays = dailyPlans.length;
    const completionDate = dailyPlans.length ? dailyPlans[dailyPlans.length - 1].date : undefined;
    const reminderDate = completionDate ? addDays(completionDate, -reminderLeadDays) : undefined;
    return {
        generatedFor: today,
        startDate,
        dailySwipeLimit,
        reminderLeadDays,
        obligations,
        totalRemaining,
        requiredDays,
        completionDate,
        reminderDate,
        reminderPast: !!reminderDate && reminderDate < today,
        dailyPlans,
        riskCount: obligations.filter(o => o.risk).length,
        earliestDueDate: obligations.length ? obligations[0].dueDate : undefined,
    };
}

/** 供任务说明/提示用：每日计划摘要 */
export function bankDailyPlanLine(day: BankDailyPlan): string {
    return day.allocations
        .map(a => `${a.cardName || a.bankName}${a.cycle === "next" ? "(下一年)" : ""} ×${a.count}`)
        .join("、");
}