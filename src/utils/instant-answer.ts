// Hearth Instant Answers：搜索框里的即时答案（本地计算优先）。
// 支持：数学表达式、单位/进制换算、汇率换算、日期/天数差、世界时间、掷骰/抛硬币/随机数。
import {calcDecimalSeparator, evaluateExpression, formatCalcValue} from "./calc-expr";
import {isCurrencyQuery, resolveCurrencyConversion, tryConvertSync} from "./calc-convert";

export interface InstantAnswer {
    kind: string;
    label: string;
    value: string;
    detail?: string;
}

const CITY_TZ: Record<string, {name: string; tz: string}> = {
    "东京": {name: "东京", tz: "Asia/Tokyo"},
    "tokyo": {name: "东京", tz: "Asia/Tokyo"},
    "北京": {name: "北京", tz: "Asia/Shanghai"},
    "上海": {name: "上海", tz: "Asia/Shanghai"},
    "深圳": {name: "深圳", tz: "Asia/Shanghai"},
    "beijing": {name: "北京", tz: "Asia/Shanghai"},
    "shanghai": {name: "上海", tz: "Asia/Shanghai"},
    "shenzhen": {name: "深圳", tz: "Asia/Shanghai"},
    "香港": {name: "香港", tz: "Asia/Hong_Kong"},
    "hong kong": {name: "香港", tz: "Asia/Hong_Kong"},
    "台北": {name: "台北", tz: "Asia/Taipei"},
    "taipei": {name: "台北", tz: "Asia/Taipei"},
    "首尔": {name: "首尔", tz: "Asia/Seoul"},
    "seoul": {name: "首尔", tz: "Asia/Seoul"},
    "新加坡": {name: "新加坡", tz: "Asia/Singapore"},
    "singapore": {name: "新加坡", tz: "Asia/Singapore"},
    "曼谷": {name: "曼谷", tz: "Asia/Bangkok"},
    "bangkok": {name: "曼谷", tz: "Asia/Bangkok"},
    "迪拜": {name: "迪拜", tz: "Asia/Dubai"},
    "dubai": {name: "迪拜", tz: "Asia/Dubai"},
    "伦敦": {name: "伦敦", tz: "Europe/London"},
    "london": {name: "伦敦", tz: "Europe/London"},
    "巴黎": {name: "巴黎", tz: "Europe/Paris"},
    "paris": {name: "巴黎", tz: "Europe/Paris"},
    "柏林": {name: "柏林", tz: "Europe/Berlin"},
    "berlin": {name: "柏林", tz: "Europe/Berlin"},
    "莫斯科": {name: "莫斯科", tz: "Europe/Moscow"},
    "moscow": {name: "莫斯科", tz: "Europe/Moscow"},
    "纽约": {name: "纽约", tz: "America/New_York"},
    "new york": {name: "纽约", tz: "America/New_York"},
    "洛杉矶": {name: "洛杉矶", tz: "America/Los_Angeles"},
    "los angeles": {name: "洛杉矶", tz: "America/Los_Angeles"},
    "芝加哥": {name: "芝加哥", tz: "America/Chicago"},
    "chicago": {name: "芝加哥", tz: "America/Chicago"},
    "多伦多": {name: "多伦多", tz: "America/Toronto"},
    "toronto": {name: "多伦多", tz: "America/Toronto"},
    "悉尼": {name: "悉尼", tz: "Australia/Sydney"},
    "sydney": {name: "悉尼", tz: "Australia/Sydney"},
    "墨尔本": {name: "墨尔本", tz: "Australia/Melbourne"},
    "melbourne": {name: "墨尔本", tz: "Australia/Melbourne"},
    "圣保罗": {name: "圣保罗", tz: "America/Sao_Paulo"},
    "sao paulo": {name: "圣保罗", tz: "America/Sao_Paulo"},
    "utc": {name: "UTC", tz: "UTC"},
    "gmt": {name: "UTC", tz: "UTC"},
};

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

function formatLocalDate(d: Date): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function weekdayCN(d: Date): string {
    const names = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
    return names[d.getDay()] || "";
}

function parseDateText(raw: string): Date | null {
    const m = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?/.exec(raw);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const date = new Date(y, mo - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
    return date;
}

function startOfDay(d: Date): number {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function timeInZone(tz: string): {time: string; offset: string} | null {
    try {
        const now = new Date();
        const time = new Intl.DateTimeFormat("zh-CN", {
            timeZone: tz,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        }).format(now);
        let offset = "";
        try {
            const dtf = new Intl.DateTimeFormat("en-US", {
                timeZone: tz,
                hour12: false,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
            });
            const parts: Record<string, string> = {};
            for (const p of dtf.formatToParts(now)) parts[p.type] = p.value;
            const asUTC = Date.UTC(
                Number(parts.year),
                Number(parts.month) - 1,
                Number(parts.day),
                Number(parts.hour) === 24 ? 0 : Number(parts.hour),
                Number(parts.minute),
                Number(parts.second),
            );
            const diffMin = Math.round((asUTC - now.getTime()) / 60000);
            const sign = diffMin >= 0 ? "+" : "-";
            const abs = Math.abs(diffMin);
            offset = `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${pad2(abs % 60)}` : ""}`;
        } catch {
            // 忽略时区偏移
        }
        return {time, offset};
    } catch {
        return null;
    }
}

function chanceAnswer(raw: string): InstantAnswer | null {
    const s = raw.trim();
    if (/^(coin|coinflip|flip|抛硬币|硬币)$/i.test(s)) {
        const v = Math.random() < 0.5 ? "正面" : "反面";
        return {kind: "chance", label: "抛硬币", value: v, detail: "再按回车可重新随机"};
    }
    const dice = /^(?:roll\s+)?(\d*)d(\d+)$/i.exec(s);
    if (dice || /^(roll|dice|掷骰子|骰子)$/i.test(s)) {
        let count = dice ? Number(dice[1] || "1") : 1;
        const sides = dice ? Number(dice[2]) : 6;
        if (!Number.isFinite(count) || count < 1 || count > 50 || !Number.isFinite(sides) || sides < 2 || sides > 1000) return null;
        count = Math.max(1, Math.min(50, Math.floor(count)));
        const rolls: number[] = [];
        for (let i = 0; i < count; i++) rolls.push(1 + Math.floor(Math.random() * sides));
        const sum = rolls.reduce((a, b) => a + b, 0);
        return {
            kind: "chance",
            label: `${count}d${sides} 掷骰`,
            value: String(sum),
            detail: count > 1 ? rolls.join(" + ") : `1–${sides} 随机结果`,
        };
    }
    const range = /^(?:random|rand|随机)\s+(-?\d+)\s*(?:-|\.\.|~|to|到)\s*(-?\d+)$/i.exec(s);
    if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const v = lo + Math.floor(Math.random() * (hi - lo + 1));
        return {kind: "chance", label: "随机数", value: String(v), detail: `范围 ${lo}–${hi}`};
    }
    const pick = /^(?:pick|choose|随机选)\s+(.+)$/i.exec(s);
    if (pick) {
        const items = pick[1].split(/\s*[,，|/]\s*/).map(x => x.trim()).filter(Boolean);
        if (items.length >= 2) {
            const v = items[Math.floor(Math.random() * items.length)];
            return {kind: "chance", label: "随机选择", value: v, detail: `候选 ${items.length} 项`};
        }
    }
    return null;
}

function dateTimeAnswer(raw: string): InstantAnswer | null {
    const s = raw.trim();
    const low = s.toLowerCase();
    // 相对日期
    if (/^(today|今天|今日)$/i.test(s)) {
        const d = new Date();
        return {kind: "date", label: "今天", value: `${formatLocalDate(d)} · ${weekdayCN(d)}`};
    }
    if (/^(tomorrow|明天)$/i.test(s)) {
        const d = new Date();
        d.setDate(d.getDate() + 1);
        return {kind: "date", label: "明天", value: `${formatLocalDate(d)} · ${weekdayCN(d)}`};
    }
    if (/^(yesterday|昨天)$/i.test(s)) {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        return {kind: "date", label: "昨天", value: `${formatLocalDate(d)} · ${weekdayCN(d)}`};
    }
    if (/^(now|现在|当前时间|现在几点|几点)$/i.test(s)) {
        const d = new Date();
        return {
            kind: "time",
            label: "当前时间",
            value: `${formatLocalDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
            detail: weekdayCN(d),
        };
    }
    // 日期本身的星期
    const pureDate = parseDateText(s);
    if (pureDate && /^\s*\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}\s*日?\s*$/.test(s)) {
        return {kind: "date", label: "日期", value: `${formatLocalDate(pureDate)} · ${weekdayCN(pureDate)}`};
    }
    // 天数差：days until / 到…还有几天 / 距离…还有几天
    if (/(days?\s+(?:until|till|to)|还有几?天|还有多少天|倒计时|距今)/i.test(s)) {
        const date = parseDateText(s);
        if (date) {
            const today = new Date();
            const diff = Math.round((startOfDay(date) - startOfDay(today)) / 86400000);
            const value = diff === 0 ? "就是今天" : diff > 0 ? `还有 ${diff} 天` : `已经过去 ${-diff} 天`;
            return {
                kind: "date",
                label: `距 ${formatLocalDate(date)}`,
                value,
                detail: `${formatLocalDate(date)} · ${weekdayCN(date)}`,
            };
        }
    }
    // 星期几
    if (/星期几|周几|weekday|day of week/i.test(s)) {
        const date = parseDateText(s);
        if (date) return {kind: "date", label: "星期", value: `${formatLocalDate(date)} · ${weekdayCN(date)}`};
    }
    // 世界时间：time in Tokyo / 东京现在几点 / 东京时间
    let zoneQuery = "";
    const enTime = /^(?:what\s+time(?:\s+is\s+it)?\s+in|time\s+in)\s+(.+?)\??$/i.exec(s);
    if (enTime) zoneQuery = enTime[1].trim();
    const cnTime = /^(.+?)\s*(?:现在几点|当地时间|现在时间|时间)$/.exec(s);
    if (!zoneQuery && cnTime) zoneQuery = cnTime[1].trim();
    if (zoneQuery) {
        const key = zoneQuery.toLowerCase().replace(/\s+/g, " ");
        let entry = CITY_TZ[key] || CITY_TZ[zoneQuery];
        if (!entry && /^[A-Za-z_]+(?:\/[A-Za-z_+-]+)+$/.test(zoneQuery)) {
            entry = {name: zoneQuery, tz: zoneQuery};
        }
        if (entry) {
            const info = timeInZone(entry.tz);
            if (info) {
                return {
                    kind: "time",
                    label: `${entry.name}时间`,
                    value: info.time,
                    detail: info.offset || entry.tz,
                };
            }
        }
    }
    return null;
}

function mathAnswer(raw: string): InstantAnswer | null {
    const s = raw.trim();
    if (!s || s.length > 160 || s.startsWith("=")) return null;
    if (/^\s*\d{4}\s*[-/年]\s*\d{1,2}/.test(s)) return null;
    // 单位 / 进制换算（同步）
    const conv = tryConvertSync(s);
    if (conv) return {kind: "calc", label: "换算", value: conv.text};
    // 数学表达式：必须带数字与运算符/函数，避免普通词被当表达式
    if (!/[0-9]/.test(s)) return null;
    const hasOp = /[+\-*/^%()]/.test(s);
    const hasFunc = /\b(?:sqrt|sin|cos|tan|asin|acos|atan|log|ln|abs|round|floor|ceil|min|max|pi|e)\b/i.test(s);
    if (!hasOp && !hasFunc) return null;
    if (/^[A-Za-z]+:/.test(s)) return null;
    const sep = calcDecimalSeparator();
    const res = evaluateExpression(s, sep);
    if (res.ok && res.value !== undefined) {
        return {kind: "calc", label: "计算", value: `= ${formatCalcValue(res.value, sep)}`};
    }
    return null;
}

/** 同步即时答案：不需要网络。 */
export function tryInstantSync(raw: string): InstantAnswer | null {
    const s = String(raw || "").trim();
    if (!s || s.length > 160) return null;
    return chanceAnswer(s)
        || dateTimeAnswer(s)
        || mathAnswer(s);
}

/** 异步即时答案：补充汇率换算。 */
export async function resolveInstant(raw: string): Promise<InstantAnswer | null> {
    const s = String(raw || "").trim();
    if (!s) return null;
    const sync = tryInstantSync(s);
    if (sync) return sync;
    if (isCurrencyQuery(s)) {
        const text = await resolveCurrencyConversion(s);
        if (text) return {kind: "currency", label: "汇率换算", value: text};
    }
    return null;
}