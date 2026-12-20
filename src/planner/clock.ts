// 本地时钟 / 世界时钟 / 倒计时输入纯逻辑（参考 life 模块按功能并入）。
//
// 不依赖 DOM 与 Obsidian：IANA 时区由运行环境 ICU 提供；纯函数可直接通过测试
// 或从视图调用。世界城市列表和倒计时预设随 planner.json 的 settings 持久化。
import {ClockCity, newId} from "./types";
import {dateKey, diffDays} from "./dates";

export interface CityClockTime {
    /** HH:mm:ss */
    time: string;
    /** YYYY-MM-DD */
    date: string;
    /** 周一…周日 */
    weekday: string;
    /** UTC+8 / UTC-5:30 */
    offset: string;
    /** 相对本地日期的天数差（-1 昨天，0 今天，1 明天） */
    dayDiff: number;
}

export interface LocalClockSnapshot {
    time: string;
    seconds: string;
    date: string;
    weekday: string;
    hour: number;
    minute: number;
    second: number;
}

const WEEKDAYS_FULL = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const WEEKDAYS_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function isValidTimeZone(tz: string): boolean {
    if (!tz) return false;
    try {
        new Intl.DateTimeFormat("zh-CN", {timeZone: tz}).format(new Date());
        return true;
    } catch {
        return false;
    }
}

/** 本地当前墙钟信息（用于大数字时钟 + 模拟表盘 + 日期行） */
export function localClockSnapshot(now: Date): LocalClockSnapshot {
    const hour = now.getHours();
    const minute = now.getMinutes();
    const second = now.getSeconds();
    const pad = (n: number) => String(n).padStart(2, "0");
    return {
        time: `${pad(hour)}:${pad(minute)}`,
        seconds: `${pad(second)} 秒`,
        date: `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${WEEKDAYS_CN[now.getDay()]}`,
        weekday: WEEKDAYS_CN[now.getDay()],
        hour,
        minute,
        second,
    };
}

/** 取某时区在 now 时刻的墙钟信息；非法时区返回 null。 */
export function cityClockTime(now: Date, tz: string): CityClockTime | null {
    if (!isValidTimeZone(tz)) return null;
    try {
        const parts = new Intl.DateTimeFormat("zh-CN", {
            timeZone: tz,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
        }).formatToParts(now);
        const get = (type: string): string => parts.find(p => p.type === type)?.value ?? "0";
        const year = Number(get("year"));
        const month = Number(get("month"));
        const day = Number(get("day"));
        const hour = Number(get("hour"));
        const minute = Number(get("minute"));
        const second = Number(get("second"));
        const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        const py = new Date(year, month - 1, day);
        const weekday = WEEKDAYS_FULL[(py.getDay() + 6) % 7] ?? "";
        const offsetMin = Math.round((Date.UTC(year, month - 1, day, hour, minute, second) - now.getTime()) / 60000);
        const sign = offsetMin >= 0 ? "+" : "-";
        const abs = Math.abs(offsetMin);
        const oh = Math.floor(abs / 60);
        const om = abs % 60;
        return {
            time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`,
            date,
            weekday,
            offset: `UTC${sign}${oh}${om ? ":" + String(om).padStart(2, "0") : ""}`,
            dayDiff: diffDays(dateKey(now), date),
        };
    } catch {
        return null;
    }
}

/** 常用城市预设（同一时区的多个城市可同时添加，例如北京/香港/新加坡并列展示）。 */
export const CLOCK_CITY_PRESETS: Array<{name: string; tz: string}> = [
    {name: "北京", tz: "Asia/Shanghai"},
    {name: "香港", tz: "Asia/Hong_Kong"},
    {name: "东京", tz: "Asia/Tokyo"},
    {name: "首尔", tz: "Asia/Seoul"},
    {name: "新加坡", tz: "Asia/Singapore"},
    {name: "曼谷", tz: "Asia/Bangkok"},
    {name: "迪拜", tz: "Asia/Dubai"},
    {name: "伦敦", tz: "Europe/London"},
    {name: "巴黎", tz: "Europe/Paris"},
    {name: "柏林", tz: "Europe/Berlin"},
    {name: "莫斯科", tz: "Europe/Moscow"},
    {name: "纽约", tz: "America/New_York"},
    {name: "芝加哥", tz: "America/Chicago"},
    {name: "洛杉矶", tz: "America/Los_Angeles"},
    {name: "悉尼", tz: "Australia/Sydney"},
    {name: "奥克兰", tz: "Pacific/Auckland"},
];

export interface ClockCityGroup {
    tz: string;
    cities: ClockCity[];
}

/** 清洗持久化的世界城市：校验 IANA 时区、允许同一时区多城市并列（仅去重完全相同的城市名+时区）、最多 12 个 */
export function normalizeClockCities(raw: unknown): ClockCity[] {
    if (!Array.isArray(raw)) return [];
    const out: ClockCity[] = [];
    const seenIds = new Set<string>();
    const seenPairs = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        const tz = typeof o.tz === "string" ? o.tz.trim() : "";
        if (!isValidTimeZone(tz)) continue;
        const rawName = typeof o.name === "string" ? o.name.trim() : "";
        const name = rawName ? rawName.slice(0, 24) : (tz.split("/").pop() || tz);
        const pairKey = `${tz}\u0000${name}`;
        if (seenPairs.has(pairKey)) continue;
        const rawId = typeof o.id === "string" && o.id ? o.id : "";
        const id = rawId && !seenIds.has(rawId) ? rawId : newId("city");
        seenIds.add(id);
        seenPairs.add(pairKey);
        out.push({id, name, tz});
    }
    return out.slice(0, 12);
}

/** 按 IANA 时区分组（保留首次出现顺序）：同一时区多城市在世界时钟里并列显示、共用同一时间行。 */
export function groupClockCities(cities: ClockCity[]): ClockCityGroup[] {
    const groups: ClockCityGroup[] = [];
    const byTz = new Map<string, ClockCityGroup>();
    for (const city of cities || []) {
        if (!city || !isValidTimeZone(city.tz)) continue;
        let group = byTz.get(city.tz);
        if (!group) {
            group = {tz: city.tz, cities: []};
            byTz.set(city.tz, group);
            groups.push(group);
        }
        group.cities.push(city);
    }
    return groups;
}

export const DEFAULT_COUNTDOWN_PRESETS = [5, 10, 25, 45, 60];

/** 清洗倒计时预设：1..1440 分钟整数、去重、保留最多 8 个 */
export function normalizeCountdownPresets(raw: unknown): number[] {
    if (!Array.isArray(raw)) return DEFAULT_COUNTDOWN_PRESETS.slice();
    const out: number[] = [];
    for (const item of raw) {
        const n = Math.round(Number(item));
        if (!Number.isFinite(n) || n < 1 || n > 1440) continue;
        if (!out.includes(n)) out.push(n);
        if (out.length >= 8) break;
    }
    return out.length ? out : DEFAULT_COUNTDOWN_PRESETS.slice();
}

/**
 * 解析倒计时输入：`25`（分钟）、`25:30`（分:秒）、`1:05:00`（时:分:秒）。
 * 与 life 的 parseDurationInput 一致，但分/秒位必须小于 60；返回毫秒，非法返回 null。
 */
export function parseDurationInput(raw: string): number | null {
    const s = String(raw ?? "").trim();
    if (!/^\d{1,3}(:\d{1,2}){0,2}$/.test(s)) return null;
    const parts = s.split(":").map(Number);
    if (parts.some(n => !Number.isFinite(n))) return null;
    let ms = 0;
    if (parts.length === 1) {
        ms = parts[0] * 60000;
    } else if (parts.length === 2) {
        if (parts[1] >= 60) return null;
        ms = parts[0] * 60000 + parts[1] * 1000;
    } else {
        if (parts[1] >= 60 || parts[2] >= 60) return null;
        ms = parts[0] * 3600000 + parts[1] * 60000 + parts[2] * 1000;
    }
    return ms > 0 ? ms : null;
}

/** 时长（毫秒）→ 6 位数字串（供倒计时大屏测试/导出使用） */
export function formatCountdownDigits(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${p(h)}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}