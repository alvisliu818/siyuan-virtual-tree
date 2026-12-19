// 时间管理纯逻辑：时钟解析、跨天时长、周期日计算、时间线重叠布局、行为链下一项选择。
// 全部供 store / views/calendar / views/timeline 复用（按功能并入现有 planner，不新增模块）。
import {addDays, diffDays, parseKey, weekdayCN, weekdayOf} from "./dates";
import {DateKey, TimeBlock, TimeCycleBlock, TimeCyclePlan, TimeWeekBlock} from "./types";

export const TIME_COLORS = [
    "#4c8bff", "#3b9c8f", "#e8833a", "#8b5cf6", "#e05a7a",
    "#d9a027", "#2fa89b", "#64748b", "#c2569b", "#5aa84f",
];

export const TIME_WEEKDAY_SHORT = ["日", "一", "二", "三", "四", "五", "六"];

/** HH:MM -> 当天分钟数；24:00 返回 1440；非法返回 null */
export function parseClock(v: string): number | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h === 24 && min === 0) return 1440;
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
}

/** 分钟数 -> HH:MM（跨天自动回绕，1440 显示 24:00） */
export function fmtClock(min: number): string {
    const n = Math.max(0, Math.min(24 * 60, Math.round(Number(min) || 0)));
    if (n >= 24 * 60) return "24:00";
    const h = Math.floor(n / 60);
    const m = n % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** 规范成 HH:MM；非法值回退 fallback */
export function normalizeClock(v: any, fallback: string): string {
    const raw = typeof v === "string" ? v.trim() : "";
    let min = parseClock(raw);
    if (min === null) min = parseClock(fallback);
    if (min === null) min = 0;
    if (min > 24 * 60) min = 24 * 60;
    return fmtClock(min);
}

/** 时段的起止分钟与时长；结束 <= 开始视为跨到次日 */
export function slotSpan(start: string, end: string): {startMin: number; endMin: number; durationMin: number; overnight: boolean} {
    const s = parseClock(start) ?? 0;
    let e = parseClock(end);
    if (e === null) e = s + 60;
    let overnight = false;
    if (e <= s) {
        e += 24 * 60;
        overnight = true;
    }
    if (e > 24 * 60 + s) e = 24 * 60 + s;
    return {startMin: s, endMin: e, durationMin: Math.max(1, e - s), overnight};
}

export function slotMinutes(start: string, end: string): number {
    return slotSpan(start, end).durationMin;
}

/** 把一段分钟范围裁到当天 0..1440 内；跨天只显示当天部分 */
export function clampToDay(startMin: number, endMin: number): {s: number; e: number} {
    const s = Math.max(0, Math.min(1440, startMin));
    const e = Math.max(s, Math.min(1440, endMin));
    return {s, e};
}

export function formatMinutesCN(min: number): string {
    const m = Math.max(0, Math.round(min));
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`;
}

/** 所在周 7 天的日期键（按 weekStart 排序） */
export function weekDateKeys(anchor: string, weekStart: 0 | 1): DateKey[] {
    const wd = weekdayOf(anchor);
    const offset = (wd - weekStart + 7) % 7;
    const first = addDays(anchor, -offset);
    const out: DateKey[] = [];
    for (let i = 0; i < 7; i++) out.push(addDays(first, i));
    return out;
}

/** 相对锚点日期的当前周期信息；锚点早于 startDate 时展示第一轮但标记未开始 */
export function cycleInfoForDate(plan: Pick<TimeCyclePlan, "startDate" | "periodDays">, date: string): {
    cycleStart: DateKey;
    cycleEnd: DateKey;
    dayIndex: number;
    daysUntilStart: number;
} {
    const period = Math.max(1, Math.round(Number(plan.periodDays) || 1));
    const diff = diffDays(plan.startDate, date);
    if (diff < 0) {
        return {
            cycleStart: plan.startDate,
            cycleEnd: addDays(plan.startDate, period - 1),
            dayIndex: 1,
            daysUntilStart: -diff,
        };
    }
    const round = Math.floor(diff / period);
    const cycleStart = addDays(plan.startDate, round * period);
    const cycleEnd = addDays(cycleStart, period - 1);
    return {cycleStart, cycleEnd, dayIndex: (diff % period) + 1, daysUntilStart: 0};
}

/** 某一天对应的各周期计划与当天块 */
export function cyclesForDate(cycles: TimeCyclePlan[], date: string): Array<{plan: TimeCyclePlan; dayIndex: number; blocks: TimeCycleBlock[]}> {
    const out: Array<{plan: TimeCyclePlan; dayIndex: number; blocks: TimeCycleBlock[]}> = [];
    for (const plan of cycles) {
        if (plan.archived) continue;
        const info = cycleInfoForDate(plan, date);
        const blocks = plan.blocks.filter(b => b.dayIndex === info.dayIndex);
        out.push({plan, dayIndex: info.dayIndex, blocks});
    }
    return out;
}

export function weekBlocksForWeekday(blocks: TimeWeekBlock[], weekday: number): TimeWeekBlock[] {
    return blocks
        .filter(b => b.weekdays.includes(weekday))
        .slice()
        .sort((a, b) => (parseClock(a.start) ?? 0) - (parseClock(b.start) ?? 0));
}

export function sortBlocksByStart<T extends {start: string; end: string}>(blocks: T[]): T[] {
    return blocks.slice().sort((a, b) => {
        const sa = slotSpan(a.start, a.end).startMin;
        const sb = slotSpan(b.start, b.end).startMin;
        if (sa !== sb) return sa - sb;
        const ea = slotSpan(a.start, a.end).endMin;
        const eb = slotSpan(b.start, b.end).endMin;
        return ea - eb;
    });
}

/**
 * 时间线重叠布局：同列不重叠，重叠块分列显示，返回每个 id 的列号/总列数。
 * 只考虑输入块（调用方先裁到当天可见范围）。
 */
export function layoutTimeline(items: Array<{id: string; start: string; end: string}>): Map<string, {col: number; cols: number}> {
    const raw = items.map(it => {
        const sp = slotSpan(it.start, it.end);
        const c = clampToDay(sp.startMin, sp.endMin);
        return {id: it.id, s: c.s, e: Math.max(c.s + 1, c.e)};
    }).sort((a, b) => a.s - b.s || b.e - a.e);
    const colEnds: number[] = [];
    const placed = raw.map(it => {
        let col = colEnds.findIndex(end => end <= it.s);
        if (col < 0) {
            col = colEnds.length;
            colEnds.push(it.e);
        } else {
            colEnds[col] = it.e;
        }
        return {...it, col, cols: 1};
    });
    let start = 0;
    while (start < placed.length) {
        let end = start + 1;
        let maxEnd = placed[start].e;
        while (end < placed.length && placed[end].s < maxEnd) {
            maxEnd = Math.max(maxEnd, placed[end].e);
            end++;
        }
        const cols = Math.max(...placed.slice(start, end).map(x => x.col)) + 1;
        for (let k = start; k < end; k++) placed[k].cols = cols;
        start = end;
    }
    const out = new Map<string, {col: number; cols: number}>();
    for (const p of placed) out.set(p.id, {col: p.col, cols: p.cols});
    return out;
}

/** 行为链下一项：按时间排序后找当前段之后的下一个待开始段，末尾则回绕到最前面的待开始段 */
export function pickNextPendingBlock(blocks: TimeBlock[], currentId: string): TimeBlock | null {
    const sorted = sortBlocksByStart(blocks);
    const idx = sorted.findIndex(b => b.id === currentId);
    if (idx < 0) return null;
    for (let step = 1; step < sorted.length; step++) {
        const b = sorted[(idx + step) % sorted.length];
        if (b.id !== currentId && b.status === "pending") return b;
    }
    return null;
}

/** 某一天时间线的人类可读日期标题 */
export function dayTitle(key: string): string {
    const d = parseKey(key);
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${weekdayCN(key)}`;
}

export function remainingMinutes(block: {start: string; end: string}, index?: number): number {
    const sp = slotSpan(block.start, block.end);
    if (index === undefined) return sp.durationMin;
    return sp.durationMin;
}