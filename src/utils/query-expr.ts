// 属性查询里的表达式求值(Dataview 简化版的补充)。
//
// 支持的范围刻意很小,但覆盖日常查询真正会用到的写法:
//   TABLE status, rating * 2 AS "加权分", length(tags) AS "标签数"
//   WHERE status = "reading" OR rating >= 4
//
// 语法:字段引用(file.name / status / rating)、数字、字符串、+ - * / %、括号、
// 以及一组内置函数(见 FUNCTIONS)。没有变量、没有闭包、没有 JS —— 求值器不认识
// 的东西一律返回 null,界面显示空单元格,而不是抛异常把整张表打掉。
//
// 单独成文件的原因:纯函数、零依赖,可以脱离思源运行时直接验证。

export type ExprValue = string | number | boolean | string[] | null;

export interface ExprContext {
    /** 按字段名取值;未知字段返回 "" */
    field: (name: string) => ExprValue;
}

const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

/** 数字或数字字符串 → number;其余 → null */
export function toNumber(v: ExprValue): number | null {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "boolean") return v ? 1 : 0;
    const s = String(v ?? "").trim();
    if (!s || !NUMBER_RE.test(s)) return null;
    return Number(s);
}

export function toText(v: ExprValue): string {
    if (v === null || v === undefined) return "";
    if (Array.isArray(v)) return v.join(", ");
    if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
    return String(v);
}

function toList(v: ExprValue): string[] {
    if (Array.isArray(v)) return v.map(x => String(x));
    const s = toText(v);
    return s ? s.split(/\s*,\s*/).filter(Boolean) : [];
}

function truthy(v: ExprValue): boolean {
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "boolean") return v;
    const s = String(v ?? "").trim();
    return !!s && s !== "false" && s !== "0";
}

type Fn = (args: ExprValue[]) => ExprValue;

/** 支持 lambda 参数的高阶函数（`map(list, (x) => ...)`）。 */
const HIGHER_ORDER = new Set(["map", "filter", "reduce", "flatmap", "sort", "sortby", "all", "any", "none", "minby", "maxby"]);

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

function dateParts(v: ExprValue): {y: number; m: number; d: number; hh: number; mm: number; ss: number} | null {
    if (typeof v === "number" && Number.isFinite(v)) {
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) return null;
        return {y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), hh: d.getHours(), mm: d.getMinutes(), ss: d.getSeconds()};
    }
    const raw = toText(v).trim();
    if (!raw) return null;
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(raw);
    if (m) {
        return {
            y: Number(m[1]), m: Number(m[2]), d: Number(m[3]),
            hh: Number(m[4] || 0), mm: Number(m[5] || 0), ss: Number(m[6] || 0),
        };
    }
    const d = new Date(raw.replace(" ", "T"));
    if (Number.isNaN(d.getTime())) return null;
    return {y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), hh: d.getHours(), mm: d.getMinutes(), ss: d.getSeconds()};
}

function parseDurationSeconds(raw: ExprValue): number | null {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    const s = toText(raw).trim().toLowerCase();
    if (!s) return null;
    const iso = /^p(?:(\d+(?:\.\d+)?)d)?(?:t(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?)?$/i.exec(s);
    if (iso && (iso[1] || iso[2] || iso[3] || iso[4])) {
        return (Number(iso[1] || 0) * 86400) + (Number(iso[2] || 0) * 3600) + (Number(iso[3] || 0) * 60) + Number(iso[4] || 0);
    }
    let total = 0;
    let matched = false;
    const re = /(-?\d+(?:\.\d+)?)\s*(days?|d|天|hours?|hrs?|h|小时|时|minutes?|mins?|m|分钟|分|seconds?|secs?|s|秒)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
        matched = true;
        const n = Number(m[1]);
        const unit = m[2].toLowerCase();
        if (/^(day|days|d|天)/.test(unit)) total += n * 86400;
        else if (/^(hour|hours|hr|hrs|h|小时|时)/.test(unit)) total += n * 3600;
        else if (/^(minute|minutes|min|mins|m|分钟|分)/.test(unit)) total += n * 60;
        else total += n;
    }
    return matched ? total : (NUMBER_RE.test(s) ? Number(s) : null);
}

function formatDurationValue(seconds: number, format: string): string {
    const neg = seconds < 0;
    const abs = Math.abs(Math.round(seconds));
    const days = Math.floor(abs / 86400);
    const hours = Math.floor((abs % 86400) / 3600);
    const minutes = Math.floor((abs % 3600) / 60);
    const secs = abs % 60;
    const fmt = format || "d'd' h'h' m'm' s's'";
    let out = "";
    let quoted = false;
    for (let i = 0; i < fmt.length; i++) {
        const ch = fmt[i];
        if (ch === "'") {
            quoted = !quoted;
            continue;
        }
        if (quoted) {
            out += ch;
            continue;
        }
        const two = fmt.slice(i, i + 2);
        if (two === "dd") { out += String(days).padStart(2, "0"); i++; continue; }
        if (two === "hh") { out += String(hours).padStart(2, "0"); i++; continue; }
        if (two === "mm") { out += pad2(minutes); i++; continue; }
        if (two === "ss") { out += pad2(secs); i++; continue; }
        if (ch === "d") out += String(days);
        else if (ch === "h") out += String(hours);
        else if (ch === "m") out += String(minutes);
        else if (ch === "s") out += String(secs);
        else out += ch;
    }
    return (neg ? "-" : "") + out;
}

function wikilinkText(path: string, display?: string, embed?: boolean): string {
    const clean = path.replace(/^!?\[\[|\]\]$/g, "");
    const body = display ? `${clean}|${display}` : clean;
    return `${embed ? "!" : ""}[[${body}]]`;
}

// 内置函数:名字 → 实现。全部对参数做宽松处理(数字转不了就当 0,列表用逗号切)。
export const FUNCTIONS: Record<string, Fn> = {
    length: (a) => {
        const v = a[0];
        if (Array.isArray(v)) return v.length;
        return toText(v).length;
    },
    upper: (a) => toText(a[0]).toUpperCase(),
    lower: (a) => toText(a[0]).toLowerCase(),
    trim: (a) => toText(a[0]).trim(),
    round: (a) => {
        const n = toNumber(a[0]) ?? 0;
        const digits = Math.max(0, Math.min(6, toNumber(a[1]) ?? 0));
        const mul = Math.pow(10, digits);
        return Math.round(n * mul) / mul;
    },
    floor: (a) => Math.floor(toNumber(a[0]) ?? 0),
    ceil: (a) => Math.ceil(toNumber(a[0]) ?? 0),
    abs: (a) => Math.abs(toNumber(a[0]) ?? 0),
    number: (a) => {
        if (typeof a[0] === "number") return Number.isFinite(a[0]) ? a[0] : null;
        const m = /[-+]?\d+(?:\.\d+)?/.exec(toText(a[0]));
        return m ? Number(m[0]) : null;
    },
    contains: (a) => {
        // contains(list, item) 判断成员；contains(text, word) 判断子串（不区分大小写）
        const want = toText(a[1]).toLowerCase();
        if (Array.isArray(a[0])) return a[0].some(x => toText(x).toLowerCase() === want || toText(x).toLowerCase().includes(want));
        return toText(a[0]).toLowerCase().includes(want);
    },
    icontains: (a) => {
        const want = toText(a[1]).toLowerCase();
        if (Array.isArray(a[0])) return a[0].some(x => toText(x).toLowerCase().includes(want));
        return toText(a[0]).toLowerCase().includes(want);
    },
    econtains: (a) => {
        const want = toText(a[1]);
        if (Array.isArray(a[0])) return a[0].some(x => toText(x) === want);
        return toText(a[0]) === want;
    },
    startswith: (a) => toText(a[0]).toLowerCase().startsWith(toText(a[1]).toLowerCase()),
    endswith: (a) => toText(a[0]).toLowerCase().endsWith(toText(a[1]).toLowerCase()),
    default: (a) => (truthy(a[0]) ? a[0] : (a[1] ?? "")),
    join: (a) => toList(a[0]).join(toText(a[1]) || ", "),
    first: (a) => toList(a[0])[0] ?? "",
    last: (a) => {
        const list = toList(a[0]);
        return list.length ? list[list.length - 1] : "";
    },
    sum: (a) => {
        // sum(x) 对列表求和;sum(a, b, c) 直接相加
        const values = a.length === 1 ? toList(a[0]) : a;
        return values.reduce<number>((s, v) => s + (toNumber(v) ?? 0), 0);
    },
    min: (a) => {
        const nums = (a.length === 1 ? toList(a[0]) : a).map(toNumber).filter((n): n is number => n !== null);
        return nums.length ? Math.min(...nums) : null;
    },
    max: (a) => {
        const nums = (a.length === 1 ? toList(a[0]) : a).map(toNumber).filter((n): n is number => n !== null);
        return nums.length ? Math.max(...nums) : null;
    },
    date: (a) => {
        const text = toText(a[0]).trim();
        if (!text) return "";
        const parts = dateParts(text);
        if (!parts) return text;
        return `${parts.y}-${pad2(parts.m)}-${pad2(parts.d)}`;
    },
    dur: (a) => parseDurationSeconds(a[0]),
    durationformat: (a) => {
        const secs = parseDurationSeconds(a[0]);
        if (secs === null) return toText(a[0]);
        return formatDurationValue(secs, toText(a[1]) || "d'd' h'h' m'm' s's'");
    },
    localtime: (a) => {
        const p = dateParts(a[0]);
        if (!p) return toText(a[0]);
        return `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.hh)}:${pad2(p.mm)}:${pad2(p.ss)}`;
    },
    striptime: (a) => {
        const p = dateParts(a[0]);
        if (!p) return toText(a[0]);
        return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
    },
    link: (a) => {
        if (a[0] === null || a[0] === undefined) return null;
        const path = toText(a[0]);
        if (!path) return null;
        if (typeof a[1] === "boolean") return wikilinkText(path, toText(a[2]) || undefined, a[1]);
        return wikilinkText(path, a[1] !== null && a[1] !== undefined ? toText(a[1]) : undefined, false);
    },
    embed: (a) => {
        const s = toText(a[0]);
        if (!s) return null;
        const want = a.length >= 2 ? truthy(a[1]) : true;
        const body = s.replace(/^!/, "");
        return want ? `!${body}` : body;
    },
    elink: (a) => {
        const url = toText(a[0]);
        if (!url) return null;
        const label = a[1] !== null && a[1] !== undefined ? toText(a[1]) : url;
        return `[${label}](${url})`;
    },
    meta: (a) => {
        const s = toText(a[0]).trim();
        const m = /^(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(s);
        if (!m) return "";
        return JSON.stringify({path: m[2].trim(), display: m[3] || null, embed: m[1] === "!", subpath: null, type: "file"});
    },
    object: (a) => {
        const out: Record<string, string> = {};
        for (let i = 0; i + 1 < a.length; i += 2) out[toText(a[i])] = toText(a[i + 1]);
        return JSON.stringify(out);
    },
    array: (a) => FUNCTIONS.list(a),
    flat: (a) => {
        const items = toList(a[0]);
        const depth = Math.max(0, toNumber(a[1]) ?? 1);
        let out: string[] = items;
        for (let i = 0; i < depth; i++) {
            out = out.flatMap(s => {
                const t = String(s).trim();
                if ((t.startsWith("[") && t.endsWith("]")) || (t.startsWith("{") && t.endsWith("}"))) {
                    try {
                        const parsed = JSON.parse(t.replace(/'/g, "\""));
                        if (Array.isArray(parsed)) return parsed.map(x => toText(x));
                    } catch { /* ignore */ }
                }
                return [s];
            });
        }
        return out;
    },
    regexreplace: (a) => {
        const s = toText(a[0]);
        try {
            return s.replace(new RegExp(toText(a[1]), "g"), toText(a[2]));
        } catch {
            return s;
        }
    },
    split: (a) => toText(a[0]).split(toText(a[1]) || ",").map(s => s.trim()).filter(Boolean),
    replace: (a) => toText(a[0]).split(toText(a[1])).join(toText(a[2])),
    choice: (a) => (truthy(a[0]) ? (a[1] ?? "") : (a[2] ?? "")),
    avg: (a) => {
        const nums = (a.length === 1 ? toList(a[0]) : a).map(toNumber).filter((n): n is number => n !== null);
        return nums.length ? nums.reduce((s, n) => s + n, 0) / nums.length : null;
    },
    average: (a) => {
        const nums = (a.length === 1 ? toList(a[0]) : a).map(toNumber).filter((n): n is number => n !== null);
        return nums.length ? nums.reduce((s, n) => s + n, 0) / nums.length : null;
    },
    regexmatch: (a) => {
        try {
            return new RegExp(toText(a[0]), "i").test(toText(a[1]));
        } catch {
            return false;
        }
    },
    typeof: (a) => {
        const v = a[0];
        if (v === null || v === undefined) return "null";
        if (Array.isArray(v)) return "array";
        return typeof v;
    },
    clamp: (a) => {
        const n = toNumber(a[0]) ?? 0;
        const lo = toNumber(a[1]);
        const hi = toNumber(a[2]);
        return Math.min(hi ?? Number.POSITIVE_INFINITY, Math.max(lo ?? Number.NEGATIVE_INFINITY, n));
    },
    list: (a) => {
        const out: string[] = [];
        for (const arg of a) {
            if (Array.isArray(arg)) out.push(...arg.map(String));
            else out.push(toText(arg));
        }
        return out;
    },
    unique: (a) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const item of toList(a[0])) {
            const key = item.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                out.push(item);
            }
        }
        return out;
    },
    reverse: (a) => {
        if (Array.isArray(a[0])) return a[0].slice().reverse();
        const s = toText(a[0]);
        return /^[\s\S]*$/.test(s) && toNumber(a[0]) === null ? s.split("").reverse().join("") : s;
    },
    sort: (a) => {
        const items = toList(a[0]);
        const numeric = items.every(x => toNumber(x) !== null);
        return items.slice().sort((x, y) => {
            if (numeric) return (toNumber(x) ?? 0) - (toNumber(y) ?? 0);
            return x.localeCompare(y, "zh-CN");
        });
    },
    padleft: (a) => toText(a[0]).padStart(Math.max(0, toNumber(a[1]) ?? 0), toText(a[2]) || " "),
    padright: (a) => toText(a[0]).padEnd(Math.max(0, toNumber(a[1]) ?? 0), toText(a[2]) || " "),
    pad: (a) => {
        const side = toText(a[3]).toLowerCase() || "left";
        return side === "right"
            ? toText(a[0]).padEnd(Math.max(0, toNumber(a[1]) ?? 0), toText(a[2]) || " ")
            : toText(a[0]).padStart(Math.max(0, toNumber(a[1]) ?? 0), toText(a[2]) || " ");
    },
    substring: (a) => {
        const s = toText(a[0]);
        const start = toNumber(a[1]) ?? 0;
        const end = toNumber(a[2]);
        return end === null ? s.slice(start) : s.slice(start, end);
    },
    slice: (a) => {
        if (Array.isArray(a[0])) {
            const start = toNumber(a[1]) ?? 0;
            const end = toNumber(a[2]);
            return (end === null ? a[0].slice(start) : a[0].slice(start, end)).map(String);
        }
        const s = toText(a[0]);
        const start = toNumber(a[1]) ?? 0;
        const end = toNumber(a[2]);
        return end === null ? s.slice(start) : s.slice(start, end);
    },
    regextest: (a) => {
        try {
            return new RegExp(toText(a[0]), "i").test(toText(a[1]));
        } catch {
            return false;
        }
    },
    replaceregex: (a) => {
        const s = toText(a[0]);
        try {
            const flags = toText(a[3]) || "g";
            return s.replace(new RegExp(toText(a[1]), flags), toText(a[2]));
        } catch {
            return s;
        }
    },
    dateformat: (a) => {
        const raw = a[0];
        let d: Date;
        if (typeof raw === "number") d = new Date(raw);
        else d = new Date(toText(raw).trim().replace(" ", "T"));
        if (Number.isNaN(d.getTime())) return toText(raw);
        const p2 = (n: number) => String(n).padStart(2, "0");
        const p3 = (n: number) => String(n).padStart(3, "0");
        const fmt = toText(a[1]) || "YYYY-MM-DD";
        const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        const monthsShort = months.map(m => m.slice(0, 3));
        const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
        const daysShort = days.map(m => m.slice(0, 3));
        const hour12 = d.getHours() % 12 || 12;
        const tokens: Record<string, string> = {
            YYYY: String(d.getFullYear()), yyyy: String(d.getFullYear()),
            YY: p2(d.getFullYear() % 100), yy: p2(d.getFullYear() % 100),
            MMMM: months[d.getMonth()], MMM: monthsShort[d.getMonth()],
            MM: p2(d.getMonth() + 1), M: String(d.getMonth() + 1),
            DD: p2(d.getDate()), dd: p2(d.getDate()), D: String(d.getDate()), d: String(d.getDate()),
            HH: p2(d.getHours()), H: String(d.getHours()),
            hh: p2(hour12), h: String(hour12),
            mm: p2(d.getMinutes()), m: String(d.getMinutes()),
            ss: p2(d.getSeconds()), s: String(d.getSeconds()),
            SSS: p3(d.getMilliseconds()),
            a: d.getHours() < 12 ? "AM" : "PM",
            EEEE: days[d.getDay()], cccc: days[d.getDay()],
            EEE: daysShort[d.getDay()], ccc: daysShort[d.getDay()],
            Q: String(Math.floor(d.getMonth() / 3) + 1), q: String(Math.floor(d.getMonth() / 3) + 1),
        };
        // Luxon 风格（yyyy-MM-dd / HH:mm）与旧的 Moment 大写（YYYY-MM-DD）同时兼容；
        // 单引号包裹的片段按 Luxon 规则原样输出。
        return fmt.replace(/'(?:[^']*)'|YYYY|yyyy|YY|yy|MMMM|MMM|MM|M|DD|dd|D|d|HH|H|hh|h|mm|m|ss|s|SSS|a|EEEE|EEE|cccc|ccc|Q|q/g, tok => {
            if (tok.startsWith("'") && tok.endsWith("'")) return tok.slice(1, -1);
            return tokens[tok] ?? tok;
        });
    },
    all: (a) => {
        const items = a.length >= 2 && !Array.isArray(a[0]) ? a : toList(a[0]);
        if (a.length >= 2) {
            const want = toText(a[1]).toLowerCase();
            return items.length > 0 && items.every(x => toText(x).toLowerCase().includes(want));
        }
        return items.length > 0 && items.every(x => truthy(x));
    },
    any: (a) => {
        const items = a.length >= 2 && !Array.isArray(a[0]) ? a : toList(a[0]);
        if (a.length >= 2) {
            const want = toText(a[1]).toLowerCase();
            return items.some(x => toText(x).toLowerCase().includes(want));
        }
        return items.some(x => truthy(x));
    },
    none: (a) => {
        const items = a.length >= 2 && !Array.isArray(a[0]) ? a : toList(a[0]);
        if (a.length >= 2) {
            const want = toText(a[1]).toLowerCase();
            return !items.some(x => toText(x).toLowerCase().includes(want));
        }
        return !items.some(x => truthy(x));
    },
    nonnull: (a) => {
        const items = a.length === 1 && Array.isArray(a[0]) ? a[0] : a;
        return items.filter(x => x !== null && x !== undefined && toText(x).trim() !== "").map(x => toText(x));
    },
    product: (a) => {
        const nums = (a.length === 1 ? toList(a[0]) : a).map(toNumber).filter((n): n is number => n !== null);
        if (a.length === 1 && toList(a[0]).length === 0 && nums.length === 0) return null;
        return nums.length ? nums.reduce((s, n) => s * n, 1) : 0;
    },
    string: (a) => toText(a[0]),
    trunc: (a) => Math.trunc(toNumber(a[0]) ?? 0),
    truncate: (a) => {
        const s = toText(a[0]);
        const max = Math.max(0, toNumber(a[1]) ?? 0);
        if (max <= 0 || s.length <= max) return s;
        const suffix = a.length >= 3 ? toText(a[2]) : "…";
        if (suffix.length >= max) return suffix.slice(0, max);
        return s.slice(0, max - suffix.length) + suffix;
    },
    containsword: (a) => {
        const text = toText(a[0]);
        const word = toText(a[1]).trim();
        if (!word) return false;
        if (/^[\x00-\x7f]+$/.test(word)) {
            try {
                return new RegExp(`\\b${escapeRe(word)}\\b`, "i").test(text);
            } catch {
                return false;
            }
        }
        return text.toLowerCase().includes(word.toLowerCase());
    },
    extract: (a) => {
        try {
            const m = new RegExp(toText(a[1]), "i").exec(toText(a[0]));
            if (!m) return "";
            return m[1] ?? m[0];
        } catch {
            return "";
        }
    },
    firstvalue: (a) => toList(a[0])[0] ?? "",
    ldefault: (a) => (truthy(a[0]) ? a[0] : (a[1] ?? "")),
    display: (a) => {
        const text = toText(a[0]);
        const m = /^!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(text.trim());
        if (m) return (m[2] || m[1]).trim();
        return text;
    },
    hash: (a) => {
        const s = toText(a[0]);
        let h1 = 0xdeadbeef;
        let h2 = 0x41c6ce57;
        for (let i = 0; i < s.length; i++) {
            const ch = s.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 4294967296 * (2097151 & h2) + (h1 >>> 0);
    },
    currencyformat: (a) => {
        const n = toNumber(a[0]) ?? 0;
        const currency = toText(a[1]).toUpperCase() || "USD";
        const locale = toText(a[2]) || (currency === "CNY" ? "zh-CN" : "en-US");
        try {
            return new Intl.NumberFormat(locale, {style: "currency", currency}).format(n);
        } catch {
            return `${currency} ${n}`;
        }
    },
    map: () => null,
    filter: () => null,
    reduce: () => null,
    flatmap: () => null,
    sortby: () => null,
};

export const FUNCTION_NAMES = Object.keys(FUNCTIONS);

// ==== 切分工具 ====
//
// WHERE 的 OR / 字段列表的逗号,都不能在括号或引号里切 —— "a, b" 是一个字符串参数,
// sum(x, y) 是两个参数。所以扫描一遍记录「当前是否在引号/括号里」。

export function splitTopLevel(text: string, separator: string | RegExp): string[] {
    // 必须带 g 才能用 lastIndex 做「从当前位置起匹配」；调用方传进来的正则可能是非全局的
    const re = typeof separator === "string"
        ? new RegExp(escapeRe(separator), "g")
        : new RegExp(separator.source, separator.flags.includes("g") ? separator.flags : separator.flags + "g");
    const src = String(text ?? "");
    const out: string[] = [];
    let depth = 0;
    let bracket = 0;
    let quote = "";
    let last = 0;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket = Math.max(0, bracket - 1);
        if (depth !== 0 || bracket !== 0) continue;
        re.lastIndex = i;
        const m = re.exec(src);
        if (m && m.index === i && m[0].length > 0) {
            out.push(src.slice(last, i));
            last = i + m[0].length;
            i = last - 1;
        }
    }
    out.push(src.slice(last));
    return out.map(s => s.trim()).filter(Boolean);
}

function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ==== 解析 ====
//
// 手写递归下降:表达式 → 加减 → 乘除 → 一元 → 原子。
// 只有这几层,不需要通用解析器;出错直接返回 null(调用方当空值处理)。

type Token =
    | {t: "num"; v: number}
    | {t: "str"; v: string}
    | {t: "ident"; v: string}
    | {t: "op"; v: string}
    | {t: "lp"}
    | {t: "rp"}
    | {t: "lb"}
    | {t: "rb"}
    | {t: "comma"};

function tokenize(src: string): Token[] | null {
    const tokens: Token[] = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (ch === "\"" || ch === "'") {
            const end = src.indexOf(ch, i + 1);
            if (end < 0) return null;
            tokens.push({t: "str", v: src.slice(i + 1, end)});
            i = end + 1;
            continue;
        }
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
            const m = /^\d*\.?\d+/.exec(src.slice(i));
            if (!m) return null;
            tokens.push({t: "num", v: Number(m[0])});
            i += m[0].length;
            continue;
        }
        if (/[A-Za-z_\u4e00-\u9fa5]/.test(ch)) {
            const m = /^[A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5.]*/.exec(src.slice(i));
            if (!m) return null;
            const word = m[0];
            const lowerWord = word.toLowerCase();
            if (lowerWord === "and" || lowerWord === "or" || lowerWord === "not") tokens.push({t: "op", v: lowerWord});
            else tokens.push({t: "ident", v: word});
            i += word.length;
            continue;
        }
        if ("+-*/%".includes(ch)) {
            tokens.push({t: "op", v: ch});
            i++;
            continue;
        }
        if (ch === "&" || ch === "|") {
            const two = src.slice(i, i + 2);
            if (two === "&&" || two === "||") {
                tokens.push({t: "op", v: two});
                i += 2;
                continue;
            }
            return null;
        }
        if (ch === "=" || ch === "!" || ch === "<" || ch === ">") {
            const two = src.slice(i, i + 2);
            if (["=>", "==", "!=", ">=", "<="].includes(two)) {
                tokens.push({t: "op", v: two});
                i += 2;
            } else if (ch === "=" || ch === "<" || ch === ">" || ch === "!") {
                tokens.push({t: "op", v: ch});
                i++;
            } else {
                return null;
            }
            continue;
        }
        if (ch === "(") {
            tokens.push({t: "lp"});
            i++;
            continue;
        }
        if (ch === ")") {
            tokens.push({t: "rp"});
            i++;
            continue;
        }
        if (ch === "[") {
            tokens.push({t: "lb"});
            i++;
            continue;
        }
        if (ch === "]") {
            tokens.push({t: "rb"});
            i++;
            continue;
        }
        if (ch === ",") {
            tokens.push({t: "comma"});
            i++;
            continue;
        }
        return null;
    }
    return tokens;
}

/** 表达式求值;语法不认识时返回 null(界面显示空,不抛错)。 */
export function evalExpression(expr: string, ctx: ExprContext): ExprValue {
    const src = String(expr ?? "").trim();
    if (!src) return null;
    const tokens = tokenize(src);
    if (!tokens || !tokens.length) return null;
    const toks: Token[] = tokens;
    let pos = 0;

    const peek = (): Token | undefined => toks[pos];

    function parseExpr(): ExprValue {
        return parseOr();
    }

    function parseOr(): ExprValue {
        let left = parseAnd();
        while (peek()?.t === "op" && ["||", "or"].includes((peek() as {v: string}).v)) {
            pos++;
            const right = parseAnd();
            left = truthy(left) || truthy(right);
        }
        return left;
    }

    function parseAnd(): ExprValue {
        let left = parseComparison();
        while (peek()?.t === "op" && ["&&", "and"].includes((peek() as {v: string}).v)) {
            pos++;
            const right = parseComparison();
            left = truthy(left) && truthy(right);
        }
        return left;
    }

    function parseComparison(): ExprValue {
        let left = parseAdd();
        while (peek()?.t === "op" && ["=", "==", "!=", ">", "<", ">=", "<="].includes((peek() as {v: string}).v)) {
            const op = (toks[pos++] as {v: string}).v;
            if (!peek()) return null;
            const right = parseAdd();
            const a = toNumber(left);
            const b = toNumber(right);
            let cmp: number;
            if (a !== null && b !== null) cmp = a === b ? 0 : a > b ? 1 : -1;
            else {
                const sa = toText(left);
                const sb = toText(right);
                cmp = compareValues(sa, sb);
            }
            if (op === "=" || op === "==") left = cmp === 0;
            else if (op === "!=") left = cmp !== 0;
            else if (op === ">") left = cmp > 0;
            else if (op === "<") left = cmp < 0;
            else if (op === ">=") left = cmp >= 0;
            else left = cmp <= 0;
        }
        return left;
    }

    function parseAdd(): ExprValue {
        let left = parseTerm();
        while (peek()?.t === "op" && ["+", "-"].includes((peek() as {v: string}).v)) {
            const op = (toks[pos++] as {v: string}).v;
            // 运算符后面没有东西了："rating +" 这种半截表达式按不合法处理
            if (!peek()) return null;
            const right = parseTerm();
            if (op === "+") {
                const a = toNumber(left);
                const b = toNumber(right);
                // 两边都是数字才做加法,否则按字符串拼接(与 Dataview 的直觉一致)
                left = a !== null && b !== null ? a + b : toText(left) + toText(right);
            } else {
                left = (toNumber(left) ?? 0) - (toNumber(right) ?? 0);
            }
        }
        return left;
    }

    function parseTerm(): ExprValue {
        let left = parseUnary();
        while (peek()?.t === "op" && ["*", "/", "%"].includes((peek() as {v: string}).v)) {
            const op = (toks[pos++] as {v: string}).v;
            if (!peek()) return null;
            const right = parseUnary();
            const a = toNumber(left) ?? 0;
            const b = toNumber(right) ?? 0;
            if (op === "*") left = a * b;
            else if (op === "/") left = b === 0 ? null : a / b;
            else left = b === 0 ? null : a % b;
        }
        return left;
    }

    function parseUnary(): ExprValue {
        if (peek()?.t === "op" && ["-", "!", "not"].includes((peek() as {v: string}).v)) {
            const op = (toks[pos++] as {v: string}).v;
            const value = parseUnary();
            if (op === "-") return -(toNumber(value) ?? 0);
            return !truthy(value);
        }
        return parsePrimary();
    }

    function inputsToExpr(arr: Token[]): string {
        return arr.map(t => t.t === "str" ? JSON.stringify(t.v) : t.t === "num" ? String(t.v) : t.t === "ident" ? t.v : t.t === "lp" ? "(" : t.t === "rp" ? ")" : t.t === "lb" ? "[" : t.t === "rb" ? "]" : t.t === "comma" ? "," : t.v).join(" ");
    }

    function bindLambda(base: ExprContext, params: string[], values: ExprValue[]): ExprContext {
        return {
            field: (name: string): ExprValue => {
                const idx = params.indexOf(name);
                if (idx >= 0) return values[idx] ?? "";
                return base.field(name);
            },
        };
    }

    function parseLambdaSlice(slice: Token[]): {params: string[]; body: Token[]} | null {
        const arrow = slice.findIndex(t => t.t === "op" && t.v === "=>");
        if (arrow < 0) return null;
        const params = slice.slice(0, arrow).filter((t): t is {t: "ident"; v: string} => t.t === "ident").map(t => t.v);
        const body = slice.slice(arrow + 1);
        if (!params.length || !body.length) return null;
        return {params, body};
    }

    function applyHigher(fname: string, args: Array<{lambda?: {params: string[]; body: Token[]}; value?: ExprValue}>): ExprValue | undefined {
        const lam = args.find(a => a.lambda)?.lambda;
        const values = args.map(a => (a.lambda ? null : (a.value ?? null)) as ExprValue);
        if (!lam) {
            const items0 = toList(values[0]);
            if (fname === "reduce") {
                const op = toText(values[1]).trim();
                if (!items0.length) return null;
                if (values.length >= 3 && values[2] !== null && values[2] !== undefined) {
                    let acc: ExprValue = values[2];
                    for (const x of items0) acc = foldBinary(acc, op, x);
                    return acc;
                }
                let acc: ExprValue = items0[0];
                for (let i = 1; i < items0.length; i++) acc = foldBinary(acc, op, items0[i]);
                return acc;
            }
            const fn = FUNCTIONS[fname];
            return fn ? fn(values) : null;
        }
        const callLambda = (vals: ExprValue[]): ExprValue => evalExpression(inputsToExpr(lam.body), bindLambda(ctx, lam.params, vals));
        const items = toList(values[0]);
        if (fname === "map") return items.map(x => toText(callLambda([x])));
        if (fname === "filter") return items.filter(x => truthy(callLambda([x])));
        if (fname === "flatmap") {
            const out: string[] = [];
            for (const x of items) {
                const r = callLambda([x]);
                if (Array.isArray(r)) out.push(...r.map(String));
                else if (r !== null && r !== undefined && toText(r) !== "") out.push(toText(r));
            }
            return out;
        }
        if (fname === "reduce") {
            let acc: ExprValue = args.length >= 3 && args[2].value !== undefined ? args[2].value : "";
            for (const x of items) {
                acc = lam.params.length >= 2 ? callLambda([acc, x]) : callLambda([x, acc]);
            }
            return acc;
        }
        if (fname === "sort" || fname === "sortby") {
            return items.slice().sort((a, b) => compareValues(toText(callLambda([a])), toText(callLambda([b]))));
        }
        if (fname === "minby" || fname === "maxby") {
            if (!items.length) return null;
            let best = items[0];
            let bestKey = toText(callLambda([best]));
            for (let i = 1; i < items.length; i++) {
                const key = toText(callLambda([items[i]]));
                const cmp = compareValues(key, bestKey);
                if ((fname === "minby" && cmp < 0) || (fname === "maxby" && cmp > 0)) {
                    best = items[i];
                    bestKey = key;
                }
            }
            return best;
        }
        if (fname === "all") return items.length > 0 && items.every(x => truthy(callLambda([x])));
        if (fname === "any") return items.some(x => truthy(callLambda([x])));
        if (fname === "none") return !items.some(x => truthy(callLambda([x])));
        return undefined;
    }

    function foldBinary(a: ExprValue, op: string, b: ExprValue): ExprValue {
        if (op === "&") return toText(a) + toText(b);
        if (op === "+") {
            const na = toNumber(a);
            const nb = toNumber(b);
            return na !== null && nb !== null ? na + nb : toText(a) + toText(b);
        }
        if (op === "-") return (toNumber(a) ?? 0) - (toNumber(b) ?? 0);
        if (op === "*") return (toNumber(a) ?? 0) * (toNumber(b) ?? 0);
        if (op === "/") {
            const nb = toNumber(b) ?? 0;
            return nb === 0 ? null : (toNumber(a) ?? 0) / nb;
        }
        if (op === "|") {
            return Array.from(new Set([...toList(a), ...toList(b)]));
        }
        return null;
    }

    function parsePrimary(): ExprValue {
        const token = toks[pos];
        if (!token) return null;
        if (token.t === "num") {
            pos++;
            return token.v;
        }
        if (token.t === "str") {
            pos++;
            return token.v;
        }
        if (token.t === "lp") {
            pos++;
            const value = parseExpr();
            if (peek()?.t === "rp") pos++;
            return value;
        }
        if (token.t === "lb") {
            pos++;
            const out: string[] = [];
            if (peek()?.t !== "rb") {
                out.push(toText(parseExpr()));
                while (peek()?.t === "comma") {
                    pos++;
                    out.push(toText(parseExpr()));
                }
            }
            if (peek()?.t === "rb") pos++;
            return out;
        }
        if (token.t === "ident") {
            pos++;
            const name = token.v;
            // 函数调用:标识符后面紧跟左括号
            if (peek()?.t === "lp") {
                pos++;
                const fname = name.toLowerCase();
                if (HIGHER_ORDER.has(fname)) {
                    // 把参数按顶层逗号切片，lambda 参数保留为 token 片段按元素再求值
                    const slices: Token[][] = [];
                    let cur: Token[] = [];
                    let depth = 0;
                    let bracket = 0;
                    while (pos < toks.length) {
                        const t = toks[pos++];
                        if (t.t === "lp") {
                            depth++;
                            cur.push(t);
                        } else if (t.t === "rp") {
                            if (depth === 0) {
                                slices.push(cur);
                                break;
                            }
                            depth--;
                            cur.push(t);
                        } else if (t.t === "lb") {
                            bracket++;
                            cur.push(t);
                        } else if (t.t === "rb") {
                            bracket = Math.max(0, bracket - 1);
                            cur.push(t);
                        } else if (t.t === "comma" && depth === 0 && bracket === 0) {
                            slices.push(cur);
                            cur = [];
                        } else {
                            cur.push(t);
                        }
                    }
                    const parsed: Array<{lambda?: {params: string[]; body: Token[]}; value?: ExprValue}> = [];
                    for (const slice of slices) {
                        if (!slice.length) continue;
                        const lam = parseLambdaSlice(slice);
                        if (lam) parsed.push({lambda: lam});
                        else parsed.push({value: evalExpression(inputsToExpr(slice), ctx)});
                    }
                    try {
                        return applyHigher(fname, parsed) ?? null;
                    } catch {
                        return null;
                    }
                }
                const args: ExprValue[] = [];
                if (peek()?.t !== "rp") {
                    args.push(parseExpr());
                    while (peek()?.t === "comma") {
                        pos++;
                        args.push(parseExpr());
                    }
                }
                if (peek()?.t === "rp") pos++;
                const fn = FUNCTIONS[fname];
                if (!fn) return null;
                try {
                    return fn(args);
                } catch {
                    return null;
                }
            }
            const lower = name.toLowerCase();
            if (lower === "true") return true;
            if (lower === "false") return false;
            return ctx.field(name);
        }
        return null;
    }

    try {
        const value = parseExpr();
        // 有多余 token(比如 "a b")视为表达式不合法
        if (pos !== toks.length) return null;
        return value;
    } catch {
        return null;
    }
}

/** 判断一段文本像不像「表达式」而非单纯字段名。 */
export function looksLikeExpression(text: string): boolean {
    const s = String(text || "").trim();
    if (!s) return false;
    if (/[+\-*/%()]/.test(s)) return true;
    if (FUNCTIONS[s.toLowerCase().split("(")[0]] !== undefined) return true;
    return false;
}

// ==== GROUP BY 的聚合列 ====
//
// 聚合函数不能像普通函数那样先求值再调用：count() 要知道整组有多少行，
// sum(rating) 要拿到字段名而不是某一行求出来的值。所以单独识别这几种写法，
// 由调用方按组计算。

export interface AggregateSpec {
    fn: "count" | "sum" | "avg" | "min" | "max";
    /** 参与聚合的字段/表达式；count 可为空 */
    field?: string;
}

const AGG_RE = /^(count|sum|avg|min|max)\s*\(\s*([^()]*?)\s*\)$/i;
const FIELD_NAME_RE = /^[A-Za-z_\u4e00-\u9fa5][\w.\u4e00-\u9fa5]*$/;

/** `count()` / `sum(rating)` 这类整列聚合；不是这种形式返回 null。 */
export function parseAggregate(expr: string): AggregateSpec | null {
    const src = String(expr || "").trim();
    // length(rows) 是 Dataview 里惯用的「每组多少条」，等价于 count()
    if (/^length\s*\(\s*rows\s*\)$/i.test(src)) return {fn: "count"};
    const m = AGG_RE.exec(src);
    if (!m) return null;
    const fn = m[1].toLowerCase() as AggregateSpec["fn"];
    const field = (m[2] || "").trim();
    if (!field) return {fn};
    // 参数必须是字段名（或字段表达式），否则交给普通表达式求值（如 sum("1,2,3")）
    if (!FIELD_NAME_RE.test(field)) return null;
    return {fn, field};
}

/** 数字优先的字符串比较（与属性查询的排序口径一致）。 */
export function compareValues(a: string, b: string): number {
    const na = toNumber(a);
    const nb = toNumber(b);
    if (na !== null && nb !== null) return na - nb;
    return String(a ?? "").localeCompare(String(b ?? ""), "zh-CN", {numeric: true, sensitivity: "base"});
}

/**
 * 按组计算一个聚合列的展示值。
 * @param values 组内每一条在该字段上的取值（空串表示没有值）
 */
export function aggregateCell(spec: AggregateSpec, values: string[]): string {
    if (spec.fn === "count") return String(values.length);
    const present = values.map(v => String(v ?? "").trim()).filter(v => v !== "");
    if (spec.fn === "sum" || spec.fn === "avg") {
        const nums = present.map(toNumber).filter((n): n is number => n !== null);
        if (!nums.length) return "";
        const total = nums.reduce((s, n) => s + n, 0);
        const out = spec.fn === "sum" ? total : total / nums.length;
        return toText(Math.round(out * 1000) / 1000);
    }
    if (!present.length) return "";
    const sorted = present.slice().sort(compareValues);
    return spec.fn === "min" ? sorted[0] : sorted[sorted.length - 1];
}
