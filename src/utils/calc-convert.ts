// 计算器扩展：单位换算、进制转换与汇率换算（参考 Hearth calculator/currency 按功能并入）。
// 单位/进制纯本地；汇率走免费 Frankfurter API，结果缓存到 localStorage 6 小时。
import {httpRequest} from "../api/http";
import {assertExternalCallsAllowed} from "./privacy-settings";

export interface ConvertHit {
    text: string;
}

interface UnitDef {
    category: string;
    factor: number;
    label: string;
    offset?: number;
}

const UNITS: Record<string, UnitDef> = {};

function defUnit(aliases: string[], category: string, factor: number, label?: string): void {
    const def: UnitDef = {category, factor, label: label || aliases[0]};
    for (const a of aliases) UNITS[a.toLowerCase()] = def;
}

// 长度（基准：米）
defUnit(["m", "meter", "meters", "metre", "metres"], "length", 1, "m");
defUnit(["km", "kilometer", "kilometers", "kilometre", "kilometres"], "length", 1000, "km");
defUnit(["cm", "centimeter", "centimeters", "centimetre", "centimetres"], "length", 0.01, "cm");
defUnit(["mm", "millimeter", "millimeters", "millimetre", "millimetres"], "length", 0.001, "mm");
defUnit(["mi", "mile", "miles"], "length", 1609.344, "mi");
defUnit(["yd", "yard", "yards"], "length", 0.9144, "yd");
defUnit(["ft", "foot", "feet"], "length", 0.3048, "ft");
defUnit(["in", "inch", "inches"], "length", 0.0254, "in");
defUnit(["nmi", "nauticalmile", "nauticalmiles"], "length", 1852, "nmi");

// 质量（基准：千克）
defUnit(["kg", "kilogram", "kilograms", "千克", "公斤"], "mass", 1, "kg");
defUnit(["g", "gram", "grams", "克"], "mass", 0.001, "g");
defUnit(["mg", "milligram", "milligrams"], "mass", 1e-6, "mg");
defUnit(["t", "tonne", "tonnes", "ton", "tons", "吨"], "mass", 1000, "t");
defUnit(["lb", "lbs", "pound", "pounds", "磅"], "mass", 0.45359237, "lb");
defUnit(["oz", "ounce", "ounces"], "mass", 0.028349523125, "oz");
defUnit(["st", "stone", "stones"], "mass", 6.35029318, "st");

// 时间（基准：秒）
defUnit(["s", "sec", "secs", "second", "seconds", "秒"], "time", 1, "s");
defUnit(["ms", "millisecond", "milliseconds"], "time", 0.001, "ms");
defUnit(["min", "mins", "minute", "minutes", "分钟"], "time", 60, "min");
defUnit(["h", "hr", "hrs", "hour", "hours", "小时"], "time", 3600, "h");
defUnit(["day", "days", "天"], "time", 86400, "day");
defUnit(["week", "weeks", "周"], "time", 604800, "week");

// 容量（基准：升）
defUnit(["l", "liter", "liters", "litre", "litres", "升"], "volume", 1, "L");
defUnit(["ml", "milliliter", "milliliters", "millilitre", "millilitres", "毫升"], "volume", 0.001, "mL");
defUnit(["tsp", "teaspoon", "teaspoons"], "volume", 0.00492892159375, "tsp");
defUnit(["tbsp", "tablespoon", "tablespoons"], "volume", 0.01478676478125, "tbsp");
defUnit(["cup", "cups"], "volume", 0.2365882365, "cup");
defUnit(["pint", "pints"], "volume", 0.473176473, "pint");
defUnit(["qt", "quart", "quarts"], "volume", 0.946352946, "qt");
defUnit(["gal", "gallon", "gallons"], "volume", 3.785411784, "gal");

// 速度（基准：m/s）
defUnit(["m/s", "mps"], "speed", 1, "m/s");
defUnit(["km/h", "kmh", "kph"], "speed", 0.2777777778, "km/h");
defUnit(["mph", "mi/h"], "speed", 0.44704, "mph");
defUnit(["knot", "knots", "kn"], "speed", 0.5144444444, "kn");

// 数据（十进制）
defUnit(["b", "byte", "bytes"], "data", 1, "B");
defUnit(["kb", "kilobyte", "kilobytes"], "data", 1e3, "KB");
defUnit(["mb", "megabyte", "megabytes"], "data", 1e6, "MB");
defUnit(["gb", "gigabyte", "gigabytes"], "data", 1e9, "GB");
defUnit(["tb", "terabyte", "terabytes"], "data", 1e12, "TB");
defUnit(["kib", "kibibyte"], "data", 1024, "KiB");
defUnit(["mib", "mebibyte"], "data", 1024 ** 2, "MiB");
defUnit(["gib", "gibibyte"], "data", 1024 ** 3, "GiB");
defUnit(["tib", "tebibyte"], "data", 1024 ** 4, "TiB");

// 面积（基准：平方米）
defUnit(["m2", "sqm", "平方米", "平米"], "area", 1, "m²");
defUnit(["km2", "sqkm", "平方公里"], "area", 1e6, "km²");
defUnit(["cm2", "sqcm"], "area", 1e-4, "cm²");
defUnit(["ha", "hectare", "hectares", "公顷"], "area", 10000, "ha");
defUnit(["acre", "acres", "英亩"], "area", 4046.8564224, "acre");
defUnit(["ft2", "sqft"], "area", 0.09290304, "ft²");

// 温度（单独处理）
const TEMP_UNITS = new Set(["c", "°c", "celsius", "摄氏", "f", "°f", "fahrenheit", "华氏", "k", "kelvin", "开尔文"]);

function normalizeUnit(raw: string): string {
    return String(raw || "").trim().toLowerCase().replace(/[℃]/g, "°c").replace(/[℉]/g, "°f");
}

function convertTemp(value: number, from: string, to: string): number {
    const toC = (v: number, u: string) => {
        if (u === "f" || u === "°f" || u === "fahrenheit" || u === "华氏") return (v - 32) * 5 / 9;
        if (u === "k" || u === "kelvin" || u === "开尔文") return v - 273.15;
        return v;
    };
    const c = toC(value, from);
    if (to === "f" || to === "°f" || to === "fahrenheit" || to === "华氏") return c * 9 / 5 + 32;
    if (to === "k" || to === "kelvin" || to === "开尔文") return c + 273.15;
    return c;
}

function tempLabel(u: string): string {
    if (u === "f" || u === "°f" || u === "fahrenheit" || u === "华氏") return "°F";
    if (u === "k" || u === "kelvin" || u === "开尔文") return "K";
    return "°C";
}

function fmtNumber(n: number): string {
    if (!Number.isFinite(n)) return "∞";
    if (n === 0) return "0";
    const abs = Math.abs(n);
    if (abs >= 1e12 || abs < 1e-6) return n.toExponential(6).replace(/\.?0+e/, "e");
    const rounded = Math.round(n * 1e6) / 1e6;
    return rounded.toLocaleString("en-US", {maximumFractionDigits: 6, useGrouping: false});
}

const CONVERT_SEP = /^\s*(?:to|in|into|as|->|=>|＝|=|换成|转换为|转成|转成多少|等于多少|是多少)\s*$/i;

function splitConversion(raw: string): {left: string; right: string} | null {
    const s = raw.trim();
    const patterns = [
        /^(.+?)\s+(?:to|in|into|as)\s+(.+)$/i,
        /^(.+?)\s*(?:换成|转换为|转成|等于多少|是多少)\s*(.+)$/i,
    ];
    for (const re of patterns) {
        const m = re.exec(s);
        if (!m) continue;
        if (CONVERT_SEP.test(m[2])) continue;
        return {left: m[1].trim(), right: m[2].trim()};
    }
    return null;
}

function parseAmountUnit(raw: string): {value: number; unit: string} | null {
    const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([^\d\s].*)$/.exec(raw.trim());
    if (!m) return null;
    const value = Number(m[1]);
    const unit = m[2].trim();
    if (!Number.isFinite(value) || !unit) return null;
    return {value, unit};
}

function convertUnits(raw: string): string | null {
    const parts = splitConversion(raw);
    if (!parts) return null;
    const left = parseAmountUnit(parts.left);
    if (!left) return null;
    const from = normalizeUnit(left.unit);
    const to = normalizeUnit(parts.right);
    if (!to) return null;
    if (TEMP_UNITS.has(from) && TEMP_UNITS.has(to)) {
        const value = convertTemp(left.value, from, to);
        return `${fmtNumber(left.value)} ${tempLabel(from)} = ${fmtNumber(value)} ${tempLabel(to)}`;
    }
    const a = UNITS[from];
    const b = UNITS[to];
    if (!a || !b || a.category !== b.category) return null;
    const value = (left.value * a.factor) / b.factor;
    return `${fmtNumber(left.value)} ${a.label} = ${fmtNumber(value)} ${b.label}`;
}

const BASE_NAMES: Record<string, {base: number; label: string}> = {
    bin: {base: 2, label: "二进制"},
    binary: {base: 2, label: "二进制"},
    "二进制": {base: 2, label: "二进制"},
    oct: {base: 8, label: "八进制"},
    octal: {base: 8, label: "八进制"},
    "八进制": {base: 8, label: "八进制"},
    dec: {base: 10, label: "十进制"},
    decimal: {base: 10, label: "十进制"},
    "十进制": {base: 10, label: "十进制"},
    hex: {base: 16, label: "十六进制"},
    hexadecimal: {base: 16, label: "十六进制"},
    "十六进制": {base: 16, label: "十六进制"},
};

function parseBasedNumber(text: string): {value: number; base: number} | null {
    const s = text.trim().toLowerCase();
    if (/^0x[0-9a-f]+$/.test(s)) return {value: parseInt(s.slice(2), 16), base: 16};
    if (/^0b[01]+$/.test(s)) return {value: parseInt(s.slice(2), 2), base: 2};
    if (/^0o[0-7]+$/.test(s)) return {value: parseInt(s.slice(2), 8), base: 8};
    const m = /^([0-9a-f]+)\s*(hex|hexadecimal|二进制|八进制|十进制|bin|binary|oct|octal|dec|decimal|十六进制)?$/i.exec(s);
    if (!m) return null;
    const digits = m[1];
    const hint = m[2]?.toLowerCase();
    if (hint && BASE_NAMES[hint]) {
        const base = BASE_NAMES[hint].base;
        if (base === 2 && !/^[01]+$/.test(digits)) return null;
        if (base === 8 && !/^[0-7]+$/.test(digits)) return null;
        if (base === 16 && !/^[0-9a-f]+$/.test(digits)) return null;
        return {value: parseInt(digits, base), base};
    }
    if (!/^\d+$/.test(digits)) return null;
    return {value: parseInt(digits, 10), base: 10};
}

function formatInBase(value: number, target: string): string | null {
    const info = BASE_NAMES[target];
    if (!info) return null;
    if (!Number.isFinite(value) || value < 0) return null;
    let out: string;
    if (info.base === 2) out = `0b${Math.floor(value).toString(2)}`;
    else if (info.base === 8) out = `0o${Math.floor(value).toString(8)}`;
    else if (info.base === 16) out = `0x${Math.floor(value).toString(16).toUpperCase()}`;
    else out = String(Math.floor(value));
    return out;
}

function convertBases(raw: string): string | null {
    const s = raw.trim();
    // 255 to hex / 0xFF to decimal
    let m = /^(.+?)\s*(?:to|in|as|->|=>|转成|换成)\s*(.+)$/i.exec(s);
    if (!m) return null;
    const leftRaw = m[1].trim();
    const rightRaw = m[2].trim().toLowerCase();
    const targetInfo = BASE_NAMES[rightRaw];
    if (!targetInfo) return null;
    // FF hex to decimal / 1010 binary to hex
    const leftParsed = parseBasedNumber(leftRaw);
    if (!leftParsed) return null;
    // Avoid treating plain "10 km" etc: left side must look like a number token
    if (!/^[0-9a-zA-Z\s°]+$/.test(leftRaw)) return null;
    const formatted = formatInBase(leftParsed.value, rightRaw);
    if (!formatted) return null;
    const fromLabel = Object.values(BASE_NAMES).find(x => x.base === leftParsed.base)?.label || "十进制";
    return `${leftRaw} = ${formatted}（${fromLabel} → ${targetInfo.label}）`;
}

// ---- 汇率 ----

export const CURRENCY_CODES = [
    "eur", "usd", "gbp", "jpy", "chf", "cad", "aud", "nzd", "cny", "hkd",
    "sgd", "sek", "nok", "dkk", "pln", "czk", "huf", "ron", "bgn", "try",
    "ils", "inr", "krw", "mxn", "brl", "zar", "isk", "php", "myr", "thb", "idr",
];
const CURRENCY_SET = new Set(CURRENCY_CODES);
const CURRENCY_SYMBOLS: Record<string, string> = {
    "€": "eur", "$": "usd", "£": "gbp", "¥": "jpy", "₹": "inr", "₩": "krw", "₺": "try",
};
const CURRENCY_NAMES: Record<string, string> = {
    euro: "eur", euros: "eur", 欧元: "eur",
    dollar: "usd", dollars: "usd", 美元: "usd", 美金: "usd",
    yuan: "cny", yuanrenminbi: "cny", renminbi: "cny", 人民币: "cny", 元: "cny", rmb: "cny",
    yen: "jpy", 日元: "jpy", 日圆: "jpy",
    pound: "gbp", pounds: "gbp", 英镑: "gbp",
    franc: "chf", francs: "chf", 瑞士法郎: "chf",
    rupee: "inr", rupees: "inr", 卢比: "inr",
    won: "krw", 韩元: "krw",
    hkd: "hkd", 港币: "hkd", 港元: "hkd",
    sgd: "sgd", 新加坡元: "sgd", 新币: "sgd",
    cad: "cad", aud: "aud", nzd: "nzd",
};

function resolveCurrency(raw: string): string | null {
    const s = String(raw || "").trim().toLowerCase().replace(/[。.!！?？]/g, "");
    if (!s) return null;
    if (CURRENCY_SYMBOLS[s]) return CURRENCY_SYMBOLS[s];
    for (const [sym, code] of Object.entries(CURRENCY_SYMBOLS)) {
        if (s === sym) return code;
    }
    if (CURRENCY_SET.has(s)) return s;
    if (CURRENCY_NAMES[s]) return CURRENCY_NAMES[s];
    return null;
}

export interface CurrencyQuery {
    amount: number;
    from: string;
    to: string;
}

export function parseCurrencyQuery(raw: string): CurrencyQuery | null {
    const s = raw.trim();
    if (!s) return null;
    const leftRe = "^(.+?)\\s*(?:to|in|into|as|->|=>|换成|转换为|转成|等于多少|是多少)\\s*(.+)$";
    const m = new RegExp(leftRe, "i").exec(s);
    if (!m) return null;
    const left = m[1].trim();
    const to = resolveCurrency(m[2].trim());
    if (!to) return null;
    let amount: number | null = null;
    let from: string | null = null;
    // €10 / $5
    let lm = /^([€$£¥₹₩₺])\s*([0-9][0-9,]*(?:\.[0-9]+)?)$/.exec(left);
    if (lm) {
        from = CURRENCY_SYMBOLS[lm[1]];
        amount = Number(lm[2].replace(/,/g, ""));
    }
    if (amount === null) {
        // 10€ / 10 usd / 100美元
        lm = /^([0-9][0-9,]*(?:\.[0-9]+)?)\s*(.+)$/.exec(left);
        if (lm) {
            const unit = resolveCurrency(lm[2].trim());
            if (unit) {
                amount = Number(lm[1].replace(/,/g, ""));
                from = unit;
            }
        }
    }
    if (amount === null || !from || !Number.isFinite(amount)) return null;
    if (from === to) return null;
    return {amount, from, to};
}

export function isCurrencyQuery(raw: string): boolean {
    return !!parseCurrencyQuery(raw);
}

const RATE_CACHE_KEY = "syfe-calc-currency-rates-v1";
const RATE_TTL = 6 * 60 * 60 * 1000;

function readRateCache(): Record<string, {rate: number; fetched: number}> {
    try {
        const raw = JSON.parse(localStorage.getItem(RATE_CACHE_KEY) || "{}");
        return raw && typeof raw === "object" ? raw : {};
    } catch {
        return {};
    }
}

function writeRateCache(cache: Record<string, {rate: number; fetched: number}>): void {
    try {
        localStorage.setItem(RATE_CACHE_KEY, JSON.stringify(cache));
    } catch {
        // ignore
    }
}

async function getRate(from: string, to: string): Promise<number> {
    const key = `${from}_${to}`;
    const cache = readRateCache();
    const hit = cache[key];
    const hasUsableHit = !!hit && Number.isFinite(hit.rate) && hit.rate > 0;
    if (hasUsableHit && Date.now() - hit!.fetched < RATE_TTL) return hit!.rate;
    const url = `https://api.frankfurter.app/latest?from=${encodeURIComponent(from.toUpperCase())}&to=${encodeURIComponent(to.toUpperCase())}`;
    try {
        assertExternalCallsAllowed();
        const resp = await httpRequest(url, {method: "GET", timeoutMs: 10000});
        if (resp.status < 200 || resp.status >= 300) throw new Error(`HTTP ${resp.status}`);
        const data = JSON.parse(new TextDecoder().decode(resp.bytes));
        const rate = Number(data?.rates?.[to.toUpperCase()]);
        if (!Number.isFinite(rate) || rate <= 0) throw new Error("接口没有返回该货币对");
        cache[key] = {rate, fetched: Date.now()};
        writeRateCache(cache);
        return rate;
    } catch (e) {
        // 断网 / 接口失败时沿用上次成功缓存的旧汇率，跨会话保留（Hearth ECB 汇率同理）
        if (hasUsableHit) return hit!.rate;
        throw e;
    }
}

/** 同步可判定的换算：单位 / 进制。不是换算表达式时返回 null。 */
export function tryConvertSync(raw: string): ConvertHit | null {
    const s = raw.trim();
    if (!s) return null;
    const base = convertBases(s);
    if (base) return {text: base};
    const unit = convertUnits(s);
    if (unit) return {text: unit};
    return null;
}

export async function resolveCurrencyConversion(raw: string): Promise<string | null> {
    const q = parseCurrencyQuery(raw);
    if (!q) return null;
    const fromLabel = `${fmtNumber(q.amount)} ${q.from.toUpperCase()}`;
    try {
        const rate = await getRate(q.from, q.to);
        return `${fromLabel} ≈ ${fmtNumber(q.amount * rate)} ${q.to.toUpperCase()}（1 ${q.from.toUpperCase()} = ${fmtNumber(rate)} ${q.to.toUpperCase()}）`;
    } catch (e) {
        return `汇率获取失败：${(e as Error)?.message || e}`;
    }
}