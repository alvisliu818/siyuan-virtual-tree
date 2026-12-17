// 每日记录(Obsidian momentum 的轻量版:健身 / 学习 / 支出 / 体重)。
//
// 上游 momentum 是四个独立域加一堆图表;这里只保留"每天填几个数字"这一件事:
// 一条记录对应一天,字段都可选,没填的字段不参与统计。
//
// 统计函数是纯函数(输入记录数组,输出汇总),单独放在文件下半部分,可以脱离
// 思源运行时直接验证 —— 这是本轮唯一需要算对的东西,别埋进对话框里。
import type {Plugin} from "siyuan";

export const DAILY_LOG_STORAGE = "daily-log.json";

export interface DailyLogEntry {
    /** YYYY-MM-DD */
    date: string;
    /** 体重(kg) */
    weight?: number;
    /** 运动分钟 */
    exerciseMin?: number;
    /** 学习分钟 */
    studyMin?: number;
    /** 支出(元) */
    expense?: number;
    /** 睡眠(小时) */
    sleepHours?: number;
    /** 饮水(毫升) */
    waterMl?: number;
    note?: string;
}

interface DailyLogStore {
    version: 1;
    entries: Record<string, DailyLogEntry>;
}

export interface DailyLogSummary {
    days: number;
    /** 有记录的日期数 */
    loggedDays: number;
    avgWeight: number | null;
    totalExerciseMin: number;
    totalStudyMin: number;
    totalExpense: number;
    totalSleepHours: number;
    avgSleepHours: number | null;
    totalWaterMl: number;
    /** 按日期升序的每日序列(没有记录的日期补 0,便于画条) */
    series: Array<{date: string; exerciseMin: number; studyMin: number; expense: number; weight: number | null; sleepHours: number | null; waterMl: number}>;
}

function isDateKey(s: string): boolean {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return false;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    // 只靠正则挡不住 2026-02-31 / 2026-13-01，用真实日期回读校验一次
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function toNum(v: unknown): number | undefined {
    if (v === null || v === undefined || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}

export function todayKeyOf(d = new Date()): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

export function addDaysOf(key: string, delta: number): string {
    const [y, m, d] = key.split("-").map(Number);
    const date = new Date(y, (m || 1) - 1, d || 1);
    date.setDate(date.getDate() + delta);
    return todayKeyOf(date);
}

/** 规范化一条记录:日期不合法返回 null,数字字段去负值。 */
export function normalizeEntry(raw: Partial<DailyLogEntry>): DailyLogEntry | null {
    const date = String(raw.date || "").trim();
    if (!isDateKey(date)) return null;
    const entry: DailyLogEntry = {date};
    const weight = toNum(raw.weight);
    const exercise = toNum(raw.exerciseMin);
    const study = toNum(raw.studyMin);
    const expense = toNum(raw.expense);
    const sleep = toNum(raw.sleepHours);
    const water = toNum(raw.waterMl);
    if (weight !== undefined && weight > 0) entry.weight = weight;
    if (exercise !== undefined && exercise > 0) entry.exerciseMin = Math.round(exercise);
    if (study !== undefined && study > 0) entry.studyMin = Math.round(study);
    if (expense !== undefined && expense > 0) entry.expense = expense;
    if (sleep !== undefined && sleep > 0) entry.sleepHours = Math.min(24, Math.round(sleep * 10) / 10);
    if (water !== undefined && water > 0) entry.waterMl = Math.round(water);
    const note = String(raw.note || "").trim();
    if (note) entry.note = note.slice(0, 200);
    // 一个数字都没填、也没备注 → 视为空记录(相当于删除)
    if (entry.weight === undefined && entry.exerciseMin === undefined
        && entry.studyMin === undefined && entry.expense === undefined
        && entry.sleepHours === undefined && entry.waterMl === undefined && !entry.note) {
        return null;
    }
    return entry;
}

async function loadStore(plugin: Plugin): Promise<DailyLogStore> {
    try {
        const data = await plugin.loadData(DAILY_LOG_STORAGE);
        const parsed = typeof data === "string" ? JSON.parse(data) : data;
        if (parsed && typeof parsed.entries === "object" && parsed.entries) {
            return {version: 1, entries: parsed.entries as Record<string, DailyLogEntry>};
        }
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 读取每日记录失败:", e);
    }
    return {version: 1, entries: {}};
}

async function saveStore(plugin: Plugin, store: DailyLogStore): Promise<void> {
    await plugin.saveData(DAILY_LOG_STORAGE, store);
}

/** 全部记录(按日期升序)。 */
export async function listDailyLogs(plugin: Plugin): Promise<DailyLogEntry[]> {
    const store = await loadStore(plugin);
    return Object.values(store.entries)
        .filter(e => e && isDateKey(e.date))
        .sort((a, b) => a.date.localeCompare(b.date));
}

/** 写一条;normalizeEntry 返回 null 时表示删除该日期。 */
export async function saveDailyLog(plugin: Plugin, raw: Partial<DailyLogEntry>): Promise<DailyLogEntry | null> {
    const store = await loadStore(plugin);
    const date = String(raw.date || "").trim();
    if (!isDateKey(date)) throw new Error("日期格式应为 YYYY-MM-DD");
    const entry = normalizeEntry(raw);
    if (entry) store.entries[date] = entry;
    else delete store.entries[date];
    await saveStore(plugin, store);
    return entry;
}

export async function deleteDailyLog(plugin: Plugin, date: string): Promise<void> {
    const store = await loadStore(plugin);
    delete store.entries[date];
    await saveStore(plugin, store);
}

// ==== 统计(纯函数) ====

/**
 * 最近 days 天的汇总。
 * - 没有记录的日期在 series 里补 0(画连续条形图用),但不计入 loggedDays;
 * - 平均体重只对"填了体重"的天求平均,不会被没称重的日子稀释。
 */
export function summarizeLogs(entries: DailyLogEntry[], days: number, today: string = todayKeyOf()): DailyLogSummary {
    const span = Math.max(1, Math.min(366, Math.round(days) || 7));
    const from = addDaysOf(today, -(span - 1));
    const map = new Map<string, DailyLogEntry>();
    for (const entry of entries) {
        if (!entry || !isDateKey(entry.date)) continue;
        if (entry.date < from || entry.date > today) continue;
        map.set(entry.date, entry);
    }
    const series: DailyLogSummary["series"] = [];
    let weightSum = 0;
    let weightCount = 0;
    let totalExerciseMin = 0;
    let totalStudyMin = 0;
    let totalExpense = 0;
    let totalSleepHours = 0;
    let sleepCount = 0;
    let totalWaterMl = 0;
    for (let i = 0; i < span; i++) {
        const date = addDaysOf(from, i);
        const entry = map.get(date);
        const exerciseMin = entry?.exerciseMin || 0;
        const studyMin = entry?.studyMin || 0;
        const expense = entry?.expense || 0;
        const weight = entry?.weight ?? null;
        const sleepHours = entry?.sleepHours ?? null;
        const waterMl = entry?.waterMl || 0;
        totalExerciseMin += exerciseMin;
        totalStudyMin += studyMin;
        totalExpense += expense;
        if (weight !== null) {
            weightSum += weight;
            weightCount++;
        }
        if (sleepHours !== null) {
            totalSleepHours += sleepHours;
            sleepCount++;
        }
        totalWaterMl += waterMl;
        series.push({date, exerciseMin, studyMin, expense, weight, sleepHours, waterMl});
    }
    return {
        days: span,
        loggedDays: map.size,
        avgWeight: weightCount ? Math.round((weightSum / weightCount) * 10) / 10 : null,
        totalExerciseMin,
        totalStudyMin,
        totalExpense: Math.round(totalExpense * 100) / 100,
        totalSleepHours: Math.round(totalSleepHours * 10) / 10,
        avgSleepHours: sleepCount ? Math.round((totalSleepHours / sleepCount) * 10) / 10 : null,
        totalWaterMl,
        series,
    };
}

/** 连续打卡天数(只看"有记录"的天,今天没记则从昨天起算)。 */
export function dailyLogStreak(entries: DailyLogEntry[], today: string = todayKeyOf()): number {
    const dates = new Set(entries.map(e => e?.date).filter((d): d is string => !!d && isDateKey(d)));
    let cursor = dates.has(today) ? today : addDaysOf(today, -1);
    let streak = 0;
    for (let i = 0; i < 4000; i++) {
        if (!dates.has(cursor)) break;
        streak++;
        cursor = addDaysOf(cursor, -1);
    }
    return streak;
}
