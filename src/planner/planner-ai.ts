// 规划器内置 AI 助手：自然语言快速记一笔/建任务、AI 子步骤拆分、日/周/月总结。
// 复用「AI 模型管理」中的默认对话模型；未配置模型时自动降级为本地规则解析或统计摘要。
import {chatCompletion, type AiConfig} from "../api/ai";
import {aiChatStylePrompt, normalizeAiChatStyle, type AiChatStyle} from "../api/ai-chat-styles";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {
    addTask,
    completeTask,
    deleteTask,
    getData,
    getFitness,
    getFinance,
    getHabits,
    getProjects,
    getTasks,
    getWeight,
    updateTask,
} from "./store";
import {addDays, monthStart, todayKey, weekdayOf} from "./dates";
import type {IPlannerPlugin} from "./store";
import type {RecurRule} from "./types";
import {buildSearchQuery, formatSearchContext, searchWebConfigured, webSearchSourceLabel, type WebSearchResponse} from "./web-search";

export async function getPlannerAiConfig(plugin: IPlannerPlugin): Promise<AiConfig | null> {
    try {
        const state = await loadModelHub(plugin as any);
        const model = chatModel(state);
        return model ? toAiConfig(model) : null;
    } catch {
        return null;
    }
}

function tryParseJson(raw: string): any {
    const text = String(raw || "").trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    const body = fenced ? fenced[1].trim() : text;
    const start = body.search(/[\[{]/);
    const end = Math.max(body.lastIndexOf("]"), body.lastIndexOf("}"));
    const slice = start >= 0 && end > start ? body.slice(start, end + 1) : body;
    try {
        return JSON.parse(slice);
    } catch {
        return null;
    }
}

// ==== 自然语言任务解析 ====

export interface ParsedQuickTask {
    title: string;
    due: string;
    /** 是否在文本中显式写明了日期（决定快速添加是否强制设置截止日） */
    explicitDue?: boolean;
    priority?: 1 | 2 | 3;
    scheduledTime?: string;
    endTime?: string;
    estimatedMinutes?: number;
    /** 文本中的循环短语（每天 / 每周一三五 / 每两周 / 每月 / 每年 / every day …） */
    recur?: RecurRule;
    /** #标签 */
    tags?: string[];
    /** @项目名（Momentum QuickAddModal，添加时按名称匹配已有项目） */
    projectName?: string;
    /** 子任务/步骤（子任务: a; b） */
    subtasks?: string[];
    /** 最晚截止日 DDL（ddl:2026-12-25 18:00） */
    deadline?: string;
    deadlineTime?: string;
    /** 是否请求找空闲时段再排（空闲时段 / free slot） */
    pickFreeSlot?: boolean;
    /** 任务备注/描述 */
    note?: string;
    /** 计费任务：时薪/日薪识别（如「时薪50」「50/h」「日薪500」「500/天」） */
    isWorkTask?: boolean;
    paymentType?: "hour" | "day";
    rate?: number;
    overtimeStart?: number;
    overtimeMultiplier?: number;
}

function quickLooseNum(s: string): number {
    if (/^\d+$/.test(s)) return Math.max(1, Number(s));
    const cn: Record<string, number> = {一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10};
    if (s === "十") return 10;
    if (s.length === 1) return cn[s] || 1;
    if (s[0] === "十") return 10 + (cn[s[1]] || 0);
    if (s[1] === "十") return (cn[s[0]] || 1) * 10 + (cn[s[2]] || 0);
    return 1;
}

const QUICK_WD: Record<string, number> = {日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6};

function parseQuickRecur(rest: string): {recur?: RecurRule; rest: string} {
    const tryMatch = (m: RegExpExecArray | null): {recur: RecurRule; rest: string} | null => {
        if (!m) return null;
        return {recur: (m as any).__rule as RecurRule, rest: rest.replace(m[0], " ")};
    };
    void tryMatch;
    let m: RegExpExecArray | null;
    // 每 N 周 + 星期几（每两周周一三五）
    m = /每([一二两三四五六七八九十\d]+)(?:周|星期|礼拜)([一二三四五六日天]+)/.exec(rest);
    if (m) {
        const wds = Array.from(new Set(m[2].split("").map(ch => QUICK_WD[ch]).filter(n => n !== undefined))).sort((a, b) => a - b);
        return {recur: {every: quickLooseNum(m[1]), unit: "week", weekdays: wds.length ? wds : undefined, from: "due"}, rest: rest.replace(m[0], " ")};
    }
    // 每周一三五
    m = /每(?:周|星期|礼拜)([一二三四五六日天]+)/.exec(rest);
    if (m) {
        const wds = Array.from(new Set(m[1].split("").map(ch => QUICK_WD[ch]).filter(n => n !== undefined))).sort((a, b) => a - b);
        return {recur: {every: 1, unit: "week", weekdays: wds.length ? wds : undefined, from: "due"}, rest: rest.replace(m[0], " ")};
    }
    // 每(个)工作日
    m = /每(?:个)?工作日/.exec(rest);
    if (m) return {recur: {every: 1, unit: "week", weekdays: [1, 2, 3, 4, 5], from: "due"}, rest: rest.replace(m[0], " ")};
    // 每年 / 每 N 年
    m = /每(?:([一二两三四五六七八九十\d]+)(?:个)?)?年/.exec(rest);
    if (m) return {recur: {every: m[1] ? quickLooseNum(m[1]) : 1, unit: "year", from: "due"}, rest: rest.replace(m[0], " ")};
    // 每月 / 每 N 个月
    m = /每(?:([一二两三四五六七八九十\d]+)(?:个)?)?月/.exec(rest);
    if (m) return {recur: {every: m[1] ? quickLooseNum(m[1]) : 1, unit: "month", from: "due"}, rest: rest.replace(m[0], " ")};
    // 每 N 周 / 每周
    m = /每(?:([一二两三四五六七八九十\d]+)(?:个)?)?(?:周|星期|礼拜)/.exec(rest);
    if (m) return {recur: {every: m[1] ? quickLooseNum(m[1]) : 1, unit: "week", from: "due"}, rest: rest.replace(m[0], " ")};
    // 每天 / 每日 / 每 N 天
    m = /每(?:([一二两三四五六七八九十\d]+)(?:个)?)?[天日]/.exec(rest);
    if (m) return {recur: {every: m[1] ? quickLooseNum(m[1]) : 1, unit: "day", from: "due"}, rest: rest.replace(m[0], " ")};
    // English: every 2 weeks / every day / daily / weekly / monthly / yearly
    m = /\b(?:every\s+(\d+)\s+(day|week|month|year)s?|(daily|weekly|monthly|yearly))\b/i.exec(rest);
    if (m) {
        const unitMap: Record<string, RecurRule["unit"]> = {day: "day", week: "week", month: "month", year: "year", daily: "day", weekly: "week", monthly: "month", yearly: "year"};
        const every = m[1] ? Math.max(1, Number(m[1])) : 1;
        const unit = unitMap[(m[2] || m[3]).toLowerCase()] || "day";
        return {recur: {every, unit, from: "due"}, rest: rest.replace(m[0], " ")};
    }
    return {rest};
}

function parseClock(text: string): {time?: string; rest: string} {
    let rest = text;
    // 3pm / 3:30 pm / at 9 am
    let m = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(rest);
    if (m) {
        let h = Number(m[1]);
        if (h === 12) h = 0;
        if (/pm/i.test(m[3])) h += 12;
        const hh = String(Math.min(23, h)).padStart(2, "0");
        const mm = m[2] || "00";
        rest = rest.replace(m[0], " ").trim();
        return {time: `${hh}:${mm}`, rest};
    }
    // 14:30 / 下午3:00
    m = /(上午|下午|晚上|中午|早上)?\s*(\d{1,2})[:：](\d{2})/.exec(rest);
    if (m) {
        let h = Number(m[2]);
        const pm = m[1] === "下午" || m[1] === "晚上";
        if (pm && h < 12) h += 12;
        const hh = String(h).padStart(2, "0");
        rest = rest.replace(m[0], " ").trim();
        return {time: `${hh}:${m[3]}`, rest};
    }
    // 下午3点 / 3点 / 3点半
    m = /(上午|下午|晚上|中午|早上)?\s*(\d{1,2})点(半)?/.exec(rest);
    if (m) {
        let h = Number(m[2]);
        const pm = m[1] === "下午" || m[1] === "晚上";
        if (pm && h < 12) h += 12;
        if (m[1] === "中午" && h < 11) h += 12;
        const min = m[3] ? 30 : 0;
        rest = rest.replace(m[0], " ").trim();
        return {time: `${String(Math.min(23, h)).padStart(2, "0")}:${String(min).padStart(2, "0")}`, rest};
    }
    return {rest};
}

function nextWeekdayDate(base: string, targetDow: number, nextWeek: boolean): string {
    const cur = weekdayOf(base);
    let diff = (targetDow - cur + 7) % 7;
    if (diff === 0) diff = 7;
    if (nextWeek) diff += 7;
    return addDays(base, diff);
}

export function parseTaskQuickText(text: string, baseDate: string = todayKey()): ParsedQuickTask {
    let rest = String(text || "").trim();
    let due = baseDate;
    // 结构化片段（备注/子任务/DDL/@项目/找空闲）先提取，避免内部日期/符号干扰标题
    let note: string | undefined;
    const noteM = /(?:备注|描述|note|desc(?:ription)?)\s*[:：]\s*(.+?)(?=(?:\s*[;；|，,]\s*)?(?:ddl\b|deadline\b|最晚|子任务|子步骤|subtasks?\b|步骤|@|空闲|free\s*slot)|$)/i.exec(rest);
    if (noteM) {
        note = noteM[1].trim().slice(0, 500);
        rest = rest.replace(noteM[0], " ");
    }
    let subtasks: string[] | undefined;
    const subM = /(?:子任务|子步骤|subtasks?|步骤)\s*[:：]\s*(.+?)(?=(?:\s*[;；|，,]\s*)?(?:ddl\b|deadline\b|最晚|@|空闲|free\s*slot|备注|描述|note\b|desc(?:ription)?\b)|$)/i.exec(rest);
    if (subM) {
        const list = subM[1].split(/[;；|]|,\s*|，/).map(s => s.replace(/^[\s+\-•*]+/, "").trim()).filter(Boolean).slice(0, 12);
        if (list.length) subtasks = list.map(s => s.slice(0, 60));
        rest = rest.replace(subM[0], " ");
    }
    let deadline: string | undefined;
    let deadlineTime: string | undefined;
    const ddlM = /(?:ddl|deadline|最晚|截止日期|截止)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})(?:\s+([01]?\d|2[0-3])[:：](\d{2}))?/i.exec(rest);
    if (ddlM) {
        deadline = ddlM[1];
        if (ddlM[2] !== undefined) deadlineTime = `${String(Number(ddlM[2])).padStart(2, "0")}:${ddlM[3]}`;
        rest = rest.replace(ddlM[0], " ");
    }
    let projectName: string | undefined;
    rest = rest.replace(/(^|[\s;；|，,])@([^\s@]+)/g, (_m, pre: string, name: string) => {
        if (!projectName && name) projectName = name.slice(0, 60);
        return pre + " ";
    });
    let pickFreeSlot = false;
    if (/空闲时段|空闲时间|找空(?:档)?|空闲安排|free\s*slot/i.test(rest)) {
        pickFreeSlot = true;
        rest = rest.replace(/空闲时段|空闲时间|找空(?:档)?|空闲安排|free\s*slot/gi, " ");
    }
    // 循环短语先于日期解析，避免「每周一」被当成普通的下周一
    const recurParsed = parseQuickRecur(rest);
    const recur = recurParsed.recur;
    rest = recurParsed.rest;
    if (recur) {
        if (recur.unit === "week" && recur.weekdays?.length) {
            for (let i = 1; i <= 14; i++) {
                const d = addDays(baseDate, i);
                const wd = new Date(`${d}T00:00:00`).getDay();
                if (recur.weekdays.includes(wd)) { due = d; break; }
            }
        } else {
            due = baseDate;
        }
    }
    const dateWords: Array<[RegExp, number]> = [
        [/大后天/g, 3],
        [/(?<!大)后天/g, 2],
        [/明天|明日/g, 1],
        [/今天|今日/g, 0],
    ];
    let dateMatched = !!recur;
    for (const [re, delta] of dateWords) {
        if (re.test(rest)) {
            re.lastIndex = 0;
            rest = rest.replace(re, " ");
            due = addDays(baseDate, delta);
            dateMatched = true;
            break;
        }
    }
    if (!dateMatched) {
        const wdMap: Record<string, number> = {日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6};
        const m = /(下)?(?:周|星期|礼拜)([日天一二三四五六])/.exec(rest);
        if (m) {
            due = nextWeekdayDate(baseDate, wdMap[m[2]], !!m[1]);
            rest = rest.replace(m[0], " ");
            dateMatched = true;
        } else if (/(\d{4}-\d{2}-\d{2})/.test(rest)) {
            const dm = /(\d{4}-\d{2}-\d{2})/.exec(rest)!;
            due = dm[1];
            rest = rest.replace(dm[0], " ");
            dateMatched = true;
        } else {
            // 英文自然语言：in 3 days / today / tomorrow / next monday
            const inDays = /\bin\s+(\d+)\s+days?\b/i.exec(rest);
            const enWd: Record<string, number> = {sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6};
            const enWdMatch = /\b(next\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i.exec(rest);
            if (inDays) {
                due = addDays(baseDate, Number(inDays[1]) || 0);
                rest = rest.replace(inDays[0], " ");
                dateMatched = true;
            } else if (/\btomorrow\b/i.test(rest)) {
                due = addDays(baseDate, 1);
                rest = rest.replace(/\btomorrow\b/i, " ");
                dateMatched = true;
            } else if (/\btoday\b/i.test(rest)) {
                due = baseDate;
                rest = rest.replace(/\btoday\b/i, " ");
                dateMatched = true;
            } else if (enWdMatch) {
                due = nextWeekdayDate(baseDate, enWd[enWdMatch[2].toLowerCase()], !!enWdMatch[1]);
                rest = rest.replace(enWdMatch[0], " ");
                dateMatched = true;
            }
        }
    }
    let priority: ParsedQuickTask["priority"];
    if (/!high|高优先级|紧急|!1\b/i.test(rest)) {
        priority = 3;
        rest = rest.replace(/!high|高优先级|紧急|!1\b/gi, " ");
    } else if (/!med|中优先级|!2\b/i.test(rest)) {
        priority = 2;
        rest = rest.replace(/!med|中优先级|!2\b/gi, " ");
    } else if (/!low|低优先级|!3\b/i.test(rest)) {
        priority = 1;
        rest = rest.replace(/!low|低优先级|!3\b/gi, " ");
    }
    let estimatedMinutes: number | undefined;
    const dm = /(\d+(?:\.\d+)?)\s*(小时|h|分钟|min|分)/i.exec(rest);
    if (dm) {
        const n = Number(dm[1]);
        estimatedMinutes = /小时|h/i.test(dm[2]) ? Math.round(n * 60) : Math.round(n);
        rest = rest.replace(dm[0], " ");
    }
    const clock = parseClock(rest);
    rest = clock.rest;
    // 工作计费短语：时薪/日薪（先于标签与标题清理）
    let payType: "hour" | "day" | undefined;
    let rate: number | undefined;
    let overtimeStart: number | undefined;
    let overtimeMultiplier: number | undefined;
    const hourPay = /(?:时薪|每小时|hourly)\s*[:：]?\s*(\d+(?:\.\d+)?)/i.exec(rest)
        || /(\d+(?:\.\d+)?)\s*(?:元|块)?\s*\/\s*(?:小时|时|h|hr)\b/i.exec(rest);
    const dayPay = hourPay ? null : (/(?:日薪|daily)\s*[:：]?\s*(\d+(?:\.\d+)?)/i.exec(rest)
        || /(\d+(?:\.\d+)?)\s*(?:元|块)?\s*\/\s*(?:天|日|day)\b/i.exec(rest));
    const payMatch = hourPay || dayPay;
    if (payMatch) {
        payType = hourPay ? "hour" : "day";
        rate = Number(payMatch[1]) || undefined;
        rest = rest.replace(payMatch[0], " ");
        if (rate) {
            const ot = /加班\s*(\d+(?:\.\d+)?)\s*(?:小时|h)?\s*[x×*]?\s*(\d+(?:\.\d+)?)?/i.exec(rest);
            if (ot && payType === "hour") {
                overtimeStart = Number(ot[1]) || undefined;
                if (ot[2]) overtimeMultiplier = Number(ot[2]) || undefined;
                rest = rest.replace(ot[0], " ");
            }
        } else {
            payType = undefined;
        }
    }
    const tags: string[] = [];
    rest = rest.replace(/(^|\s)#([\p{L}\p{N}_\/-]+)/gu, (_m, pre: string, tag: string) => {
        if (tag && !tags.includes(tag)) tags.push(tag);
        return pre + " ";
    });
    const title = rest.replace(/\s+/g, " ").replace(/^[-—:：\s]+|[-—:：\s]+$/g, "").replace(/^(截止|之前|以前|前|内)\s*/, "").replace(/\s*(截止|之前|以前|前|内)$/, "").trim();
    return {
        title: title || String(text || "").trim(),
        due,
        explicitDue: dateMatched,
        priority,
        scheduledTime: clock.time,
        estimatedMinutes,
        endTime: clock.time && estimatedMinutes ? undefined : undefined,
        recur,
        tags: tags.length ? tags : undefined,
        projectName,
        subtasks,
        deadline,
        deadlineTime,
        pickFreeSlot: pickFreeSlot || undefined,
        note,
        isWorkTask: rate ? true : undefined,
        paymentType: rate ? payType : undefined,
        rate,
        overtimeStart,
        overtimeMultiplier,
    };
}

/** 把多任务快速输入拆成单条（换行、分号、或「 + 」分隔；参考 Momentum splitTaskLines） */
export function splitQuickTaskLines(text: string): string[] {
    return String(text || "")
        .split(/\r?\n+|;|；|\s+\+\s+/)
        .map(line => line.trim()
            .replace(/^[-*•]\s*/, "")
            .replace(/^\d+[.、)]\s*/, "")
            .replace(/^\[[ xX]\]\s*/, ""))
        .filter(Boolean);
}

/** 本地多任务快速解析：按 splitQuickTaskLines 拆分后逐条使用 parseTaskQuickText */
export function parseQuickTasksLocal(text: string, baseDate: string = todayKey()): ParsedQuickTask[] {
    const out: ParsedQuickTask[] = [];
    for (const line of splitQuickTaskLines(text)) {
        const parsed = parseTaskQuickText(line, baseDate);
        if (parsed.title) out.push(parsed);
    }
    return out;
}

// ==== 自然语言记账 ====

export interface ParsedExpense {
    kind: "expense" | "income";
    amount: number;
    category: string;
    note: string;
}

const EXPENSE_RULES: Array<[RegExp, string]> = [
    [/饭|早餐|午餐|午餐|晚餐|外卖|咖啡|奶茶|零食|餐|饮|吃|面|火锅|烧烤|食堂/, "餐饮"],
    [/地铁|公交|打车|出租|滴滴|高铁|火车|机票|加油|停车|通勤|交通/, "交通"],
    [/淘宝|京东|购物|衣服|鞋|日用品|超市|买|花/, "购物"],
    [/房租|电费|水费|燃气|物业|居住|租房/, "居住"],
    [/电影|游戏|娱乐|KTV|会员|演唱会|门票/, "娱乐"],
    [/药|医院|挂号|体检|医疗|看病/, "医疗"],
    [/书|课程|学习|培训|考试|资料/, "学习"],
    [/红包|礼物|人情|请客|份子/, "人情"],
    [/话费|网费|宽带|流量|通讯/, "通讯"],
];
const INCOME_RULES: Array<[RegExp, string]> = [
    [/工资|薪水|月薪|发薪/, "工资"],
    [/奖金|年终|绩效|提成/, "奖金"],
    [/理财|利息|基金|股票|分红|收益/, "理财"],
    [/兼职|副业|稿费|外快/, "兼职"],
    [/红包|礼金/, "红包"],
];

function guessExpenseCategory(text: string, kind: "expense" | "income"): string {
    const needle = String(text || "").toLowerCase();
    const finance = getFinance();
    // 用户自定义分类优先（名称 + 关键词），再走内置规则
    if (kind === "income") {
        const custom = (finance.incomeCategories || []).filter(Boolean);
        for (const name of custom) {
            const n = String(name).toLowerCase();
            if (needle.includes(n)) return name;
        }
    } else {
        for (const c of finance.expenseCategories || []) {
            if (!c || !c.name) continue;
            const keys = [c.name, ...(c.keywords || [])].map(k => String(k || "").toLowerCase()).filter(Boolean);
            if (keys.some(k => needle.includes(k))) return c.name;
        }
    }
    const rules = kind === "income" ? INCOME_RULES : EXPENSE_RULES;
    for (const [re, cat] of rules) if (re.test(text)) return cat;
    return "其他";
}

function parseAmount(raw: string): number | null {
    const cleaned = String(raw || "").replace(/[,，\s]/g, "").replace(/[¥￥$元块]/g, "");
    const m = /^(\d+(?:\.\d+)?)([kKwW万])?$/.exec(cleaned);
    if (!m) return null;
    let n = Number(m[1]);
    if (m[2]) n *= /k/i.test(m[2]) ? 1000 : 10000;
    n = Math.round(n * 100) / 100;
    return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseExpenseQuickText(text: string): ParsedExpense[] {
    const raw = String(text || "").trim();
    if (!raw) return [];
    const out: ParsedExpense[] = [];
    const parts = raw.split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        // "午饭 35" / "35元午饭" / "工资+3000" / "打车 12.5"
        let m = /^(.*?)[\s:：]*([+-]?\s*[¥￥$]?\d[\d,，\s]*(?:\.\d{1,2})?)\s*([kKwW万])?\s*(?:元|块|¥)?$/.exec(part);
        let name = "";
        let amountRaw = "";
        let unit = "";
        if (m && m[1].trim()) {
            name = m[1].trim();
            amountRaw = m[2].replace(/\s/g, "") + (m[3] || "");
            unit = m[3] || "";
        } else {
            m = /^([+-]?[¥￥$]?\d[\d,，]*(?:\.\d{1,2})?)\s*(?:元|块)?\s*([kKwW万])?\s*(.*)$/.exec(part);
            if (!m) continue;
            amountRaw = m[1].replace(/\s/g, "") + (m[2] || "");
            unit = m[2] || "";
            name = (m[3] || "").trim();
        }
        void unit;
        const explicitPlus = amountRaw.startsWith("+");
        const amount = parseAmount(amountRaw.replace(/^[+-]/, ""));
        if (amount === null) continue;
        const kind: ParsedExpense["kind"] = explicitPlus || INCOME_RULES.some(([re]) => re.test(name) || re.test(part))
            ? "income" : "expense";
        const category = guessExpenseCategory(name + " " + part, kind);
        const note = name.replace(/^[-—:：\s]+|[-—:：\s]+$/g, "").trim() || category;
        out.push({kind, amount, category, note});
    }
    return out;
}

export async function parseExpenseWithAi(plugin: IPlannerPlugin, text: string): Promise<{items: ParsedExpense[]; usedAi: boolean}> {
    const rule = parseExpenseQuickText(text);
    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {items: rule, usedAi: false};
    try {
        const raw = await chatCompletion(cfg, [
            {
                role: "system",
                content: (() => {
                    const fin = getFinance();
                    const builtinExp = ["餐饮", "交通", "购物", "居住", "娱乐", "医疗", "学习", "人情", "通讯", "其他"];
                    const customExp = (fin.expenseCategories || []).map(c => c.name).filter(n => n && !builtinExp.includes(n));
                    const incCats = (fin.incomeCategories && fin.incomeCategories.length)
                        ? fin.incomeCategories
                        : ["工资", "奖金", "理财", "兼职", "红包", "其他"];
                    return "你是记账助手。把用户的一段话拆成收支条目，只输出 JSON 数组，不要解释。"
                        + "每项格式：{\"kind\":\"expense|income\",\"amount\":数字,\"category\":\"分类\",\"note\":\"简短备注\"}。"
                        + `支出分类只能从：${[...builtinExp, ...customExp].join(",")} 中选择；`
                        + `收入分类只能从：${incCats.join(",")} 中选择。支持 1.2k、1200元、35块 等写法。`;
                })(),
            },
            {role: "user", content: text.slice(0, 2000)},
        ], {temperature: 0.1});
        const parsed = tryParseJson(raw);
        if (Array.isArray(parsed) && parsed.length) {
            const items: ParsedExpense[] = [];
            for (const it of parsed) {
                if (!it || typeof it !== "object") continue;
                const amount = Math.round((Number(it.amount) || 0) * 100) / 100;
                if (!(amount > 0)) continue;
                const kind: ParsedExpense["kind"] = it.kind === "income" ? "income" : "expense";
                const category = String(it.category || "").trim() || guessExpenseCategory(String(it.note || ""), kind);
                const note = String(it.note || "").trim().slice(0, 80) || category;
                items.push({kind, amount, category, note});
            }
            if (items.length) return {items, usedAi: true};
        }
    } catch {
        // 降级到本地规则
    }
    return {items: rule, usedAi: false};
}

// ==== 子步骤拆分 ====

export async function suggestSubtasks(plugin: IPlannerPlugin, title: string, note = ""): Promise<{items: string[]; usedAi: boolean}> {
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) return {items: [], usedAi: false};
    const cfg = await getPlannerAiConfig(plugin);
    if (cfg) {
        try {
            const raw = await chatCompletion(cfg, [
                {
                    role: "system",
                    content: "你是任务拆解助手。把任务拆成 3-6 个短小可执行的中文子步骤，只输出 JSON 字符串数组，例如 [\"步骤一\",\"步骤二\"]。",
                },
                {role: "user", content: `任务：${cleanTitle}${note ? `\n备注：${note}` : ""}`},
            ], {temperature: 0.3});
            const parsed = tryParseJson(raw);
            if (Array.isArray(parsed)) {
                const items = parsed.map(x => String(x || "").trim()).filter(Boolean).slice(0, 8);
                if (items.length) return {items, usedAi: true};
            }
        } catch {
            // fall through
        }
    }
    const fallback = [`明确「${cleanTitle}」的范围与验收标准`, "拆分并完成关键步骤", "检查结果并收尾"];
    return {items: fallback, usedAi: false};
}

// ==== 日 / 周 / 月总结 ====

export type SummaryPeriod = "day" | "week" | "month";

export function periodRange(period: SummaryPeriod, today: string = todayKey()): {start: string; end: string; label: string} {
    if (period === "day") return {start: today, end: today, label: `${today} 日报`};
    if (period === "week") {
        const ws = getData().settings.weekStart;
        const diff = (weekdayOf(today) - ws + 7) % 7;
        const start = addDays(today, -diff);
        return {start, end: today, label: `${start} ~ ${today} 周报`};
    }
    const start = monthStart(today);
    return {start, end: today, label: `${today.slice(0, 7)} 月报`};
}

export interface PlannerDigest {
    period: SummaryPeriod;
    label: string;
    start: string;
    end: string;
    habitDone: number;
    habitTotal: number;
    tasksDone: number;
    tasksOpen: number;
    tasksOverdue: number;
    focusMinutes: number;
    financeIncome: number;
    financeExpense: number;
    workouts: number;
    workoutMinutes: number;
    calories: number;
    weightLatest: number | null;
    weightChange: number | null;
}

export function buildPlannerDigest(plugin: IPlannerPlugin, period: SummaryPeriod, today: string = todayKey()): PlannerDigest {
    void plugin;
    const range = periodRange(period, today);
    const data = getData();
    const inRange = (d?: string) => !!d && d >= range.start && d <= range.end;

    const activeHabits = getHabits().filter(h => !h.archived);
    let habitDone = 0;
    let habitTotal = 0;
    for (const h of activeHabits) {
        const map = data.checkins[h.id] || {};
        for (let d = range.start; d <= range.end; d = addDays(d, 1)) {
            const dayCheck = map[d];
            if (!dayCheck) continue;
            habitTotal++;
            if ((dayCheck.count || 0) >= (h.target || 1)) habitDone++;
        }
    }

    const tasks = getTasks();
    const tasksDone = tasks.filter(t => t.status === "done" && inRange(t.due) && t.doneAt && inRange(new Date(t.doneAt).toISOString().slice(0, 10))).length
        || tasks.filter(t => t.status === "done" && inRange(t.due)).length;
    const tasksOpen = tasks.filter(t => t.status !== "done").length;
    const tasksOverdue = tasks.filter(t => t.status !== "done" && t.due && t.due < today).length;
    const focusMinutes = Math.round(data.sessions.filter(s => inRange(s.dateKey)).reduce((sum, s) => sum + s.seconds, 0) / 60);

    const finance = getFinance();
    const monthEntries = finance.entries.filter(e => inRange(e.date));
    const financeIncome = Math.round(monthEntries.filter(e => e.kind === "income").reduce((s, e) => s + e.amount, 0) * 100) / 100;
    const financeExpense = Math.round(monthEntries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0) * 100) / 100;

    const workouts = getFitness().workouts.filter(w => inRange(w.date));
    const nutrition = getData().nutrition.logs.filter(l => inRange(l.date));
    const calories = Math.round(nutrition.reduce((s, l) => s + l.items.reduce((x, it) => x + (it.cal || 0), 0), 0));
    const weightEntries = getWeight().entries.slice().sort((a, b) => a.date.localeCompare(b.date));
    const latest = weightEntries[weightEntries.length - 1];
    const firstInRange = weightEntries.find(e => inRange(e.date));
    const weightChange = latest && firstInRange ? Math.round((latest.weight - firstInRange.weight) * 100) / 100 : null;

    return {
        period,
        label: range.label,
        start: range.start,
        end: range.end,
        habitDone,
        habitTotal,
        tasksDone,
        tasksOpen,
        tasksOverdue,
        focusMinutes,
        financeIncome,
        financeExpense,
        workouts: workouts.length,
        workoutMinutes: workouts.reduce((s, w) => s + (w.duration || 0), 0),
        calories,
        weightLatest: latest ? latest.weight : null,
        weightChange,
    };
}

export function fallbackSummary(d: PlannerDigest): string {
    const lines = [
        `## ${d.label}`,
        "",
        `- 习惯：完成 ${d.habitDone}/${d.habitTotal} 次`,
        `- 任务：完成 ${d.tasksDone} 项，剩余 ${d.tasksOpen} 项${d.tasksOverdue ? `（逾期 ${d.tasksOverdue} 项）` : ""}`,
        `- 专注：${d.focusMinutes} 分钟`,
        `- 财务：收入 ${d.financeIncome.toFixed(2)}，支出 ${d.financeExpense.toFixed(2)}，结余 ${(d.financeIncome - d.financeExpense).toFixed(2)}`,
        `- 健身：${d.workouts} 次 / ${d.workoutMinutes} 分钟；热量摄入 ${d.calories} kcal`,
        d.weightLatest !== null ? `- 体重：最近 ${d.weightLatest} kg${d.weightChange !== null ? `（期内变化 ${d.weightChange > 0 ? "+" : ""}${d.weightChange} kg）` : ""}` : "- 体重：暂无记录",
    ];
    const advice: string[] = [];
    if (d.tasksOverdue > 0) advice.push(`优先处理 ${d.tasksOverdue} 项逾期任务`);
    if (d.habitTotal === 0) advice.push("还没有习惯打卡，挑一个最小习惯开始");
    if (d.financeExpense > d.financeIncome && d.financeExpense > 0) advice.push("本期支出高于收入，注意控制非必要消费");
    if (d.focusMinutes < 25) advice.push("安排一段 25 分钟专注时间");
    if (!advice.length) advice.push("保持当前节奏");
    lines.push("", "### 建议", ...advice.map(a => `- ${a}`));
    return lines.join("\n");
}

export interface FinanceInsightInput {
    month: string;
    income: number;
    expense: number;
    budget: number;
    categories: Array<{name: string; amount: number}>;
    recentMonths: Array<{month: string; income: number; expense: number}>;
}

export interface GeneratedPlanExercise {
    name: string;
    kind: "strength" | "cardio";
    sets?: string;
    weight?: number;
    targetDistance?: number;
    targetDuration?: number;
}

export interface GeneratedPlanItem {
    id: string;
    name: string;
    exercises: GeneratedPlanExercise[];
}

export async function generateWorkoutPlan(
    plugin: IPlannerPlugin,
    goal: "general" | "fat_loss" | "muscle_gain",
    days: number,
): Promise<{plan: GeneratedPlanItem[]; usedAi: boolean}> {
    const dayCount = Math.max(2, Math.min(4, Math.round(days || 3)));
    const byGoal = goal === "fat_loss" ? "减脂" : goal === "muscle_gain" ? "增肌" : "综合体能";
    const templates: Record<number, GeneratedPlanItem[]> = {
        2: [
            {id: "A", name: "全身力量", exercises: [
                {name: "深蹲", kind: "strength", sets: "3x10"}, {name: "卧推", kind: "strength", sets: "3x10"},
                {name: "俯身划船", kind: "strength", sets: "3x10"}, {name: "慢跑", kind: "cardio", targetDistance: 3, targetDuration: 20},
            ]},
            {id: "B", name: "有氧与核心", exercises: [
                {name: "快走/慢跑", kind: "cardio", targetDistance: 5, targetDuration: 35}, {name: "俯卧撑", kind: "strength", sets: "3x12"},
                {name: "卷腹", kind: "strength", sets: "3x15"}, {name: "平板支撑", kind: "strength", sets: "3x40s"},
            ]},
        ],
        3: [
            {id: "A", name: "推（胸肩三头）", exercises: [
                {name: "卧推", kind: "strength", sets: "3x10"}, {name: "哑铃肩推", kind: "strength", sets: "3x10"},
                {name: "绳索下压", kind: "strength", sets: "3x12"}, {name: "慢跑", kind: "cardio", targetDuration: 20},
            ]},
            {id: "B", name: "拉（背二头）", exercises: [
                {name: "引体向上/高位下拉", kind: "strength", sets: "3x10"}, {name: "杠铃划船", kind: "strength", sets: "3x10"},
                {name: "哑铃弯举", kind: "strength", sets: "3x12"}, {name: "划船机", kind: "cardio", targetDuration: 15},
            ]},
            {id: "C", name: "腿与核心", exercises: [
                {name: "深蹲", kind: "strength", sets: "3x10"}, {name: "箭步蹲", kind: "strength", sets: "3x10"},
                {name: "腿举", kind: "strength", sets: "3x12"}, {name: "卷腹", kind: "strength", sets: "3x15"},
            ]},
        ],
        4: [
            {id: "A", name: "上肢推", exercises: [
                {name: "卧推", kind: "strength", sets: "4x8"}, {name: "上斜哑铃卧推", kind: "strength", sets: "3x10"},
                {name: "哑铃肩推", kind: "strength", sets: "3x10"}, {name: "绳索下压", kind: "strength", sets: "3x12"},
            ]},
            {id: "B", name: "下肢", exercises: [
                {name: "深蹲", kind: "strength", sets: "4x8"}, {name: "罗马尼亚硬拉", kind: "strength", sets: "3x10"},
                {name: "箭步蹲", kind: "strength", sets: "3x10"}, {name: "提踵", kind: "strength", sets: "3x15"},
            ]},
            {id: "C", name: "上肢拉", exercises: [
                {name: "高位下拉", kind: "strength", sets: "4x8"}, {name: "杠铃划船", kind: "strength", sets: "3x10"},
                {name: "面拉", kind: "strength", sets: "3x12"}, {name: "哑铃弯举", kind: "strength", sets: "3x12"},
            ]},
            {id: "D", name: "有氧核心", exercises: [
                {name: "慢跑", kind: "cardio", targetDistance: 5, targetDuration: 35}, {name: "开合跳", kind: "cardio", targetDuration: 10},
                {name: "平板支撑", kind: "strength", sets: "3x45s"}, {name: "卷腹", kind: "strength", sets: "3x15"},
            ]},
        ],
    };
    let plan: GeneratedPlanItem[] = JSON.parse(JSON.stringify(templates[dayCount])) as GeneratedPlanItem[];
    if (goal === "fat_loss") {
        for (const item of plan) {
            if (!item.exercises.some(ex => ex.kind === "cardio")) {
                item.exercises.push({name: "慢跑", kind: "cardio", targetDuration: 25});
            }
        }
    } else if (goal === "muscle_gain") {
        for (const item of plan) {
            for (const ex of item.exercises) {
                if (ex.kind === "strength" && ex.sets === "3x10") ex.sets = "4x8";
            }
        }
    }

    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {plan, usedAi: false};
    try {
        const raw = await chatCompletion(cfg, [
            {
                role: "system",
                content: "你是健身教练。根据目标和每周天数生成训练计划，只输出 JSON 数组，不要解释。格式："
                    + "[{\"id\":\"A\",\"name\":\"训练日名称\",\"exercises\":[{\"name\":\"动作名\",\"kind\":\"strength|cardio\",\"sets\":\"3x10\",\"targetDistance\":3,\"targetDuration\":20}]}]。"
                    + "id 依次用 A/B/C/D，力量动作给 sets（组次），有氧动作给 targetDistance（km）或 targetDuration（分钟）。中文动作名。",
            },
            {role: "user", content: `目标：${byGoal}；每周 ${dayCount} 天。`},
        ], {temperature: 0.4});
        const parsed = tryParseJson(raw);
        if (Array.isArray(parsed) && parsed.length) {
            const out: GeneratedPlanItem[] = [];
            parsed.slice(0, 5).forEach((p: any, idx: number) => {
                if (!p || typeof p !== "object" || !Array.isArray(p.exercises)) return;
                const id = String(p.id || String.fromCharCode(65 + idx)).trim().slice(0, 4) || String.fromCharCode(65 + idx);
                const exercises: GeneratedPlanExercise[] = [];
                for (const ex of p.exercises.slice(0, 12)) {
                    if (!ex || typeof ex !== "object") continue;
                    const name = String(ex.name || "").trim();
                    if (!name) continue;
                    const kind = ex.kind === "cardio" ? "cardio" : "strength";
                    exercises.push({
                        name,
                        kind,
                        sets: kind === "strength" ? String(ex.sets || "3x10").trim() : undefined,
                        targetDistance: Number(ex.targetDistance) > 0 ? Number(ex.targetDistance) : undefined,
                        targetDuration: Number(ex.targetDuration) > 0 ? Number(ex.targetDuration) : undefined,
                    });
                }
                if (exercises.length) out.push({id: id.toUpperCase(), name: String(p.name || `训练日 ${id}`).trim().slice(0, 30), exercises});
            });
            if (out.length) return {plan: out, usedAi: true};
        }
    } catch {
        // ignore
    }
    return {plan, usedAi: false};
}

export async function generateFinanceInsights(
    plugin: IPlannerPlugin,
    input: FinanceInsightInput,
): Promise<{text: string; usedAi: boolean}> {
    const top = input.categories[0];
    const balance = Math.round((input.income - input.expense) * 100) / 100;
    const rate = input.income > 0 ? Math.round((balance / input.income) * 100) : null;
    const fallbackLines = [
        `## ${input.month} 财务分析`,
        "",
        `- 收入 ${input.income.toFixed(2)}，支出 ${input.expense.toFixed(2)}，结余 ${balance.toFixed(2)}${rate !== null ? `（储蓄率 ${rate}%）` : ""}`,
        top ? `- 最大支出分类：${top.name} ${top.amount.toFixed(2)}（占支出 ${input.expense > 0 ? Math.round((top.amount / input.expense) * 100) : 0}%）` : "- 本月暂无支出记录",
        input.budget > 0 ? `- 预算 ${input.budget.toFixed(2)}，${input.expense > input.budget ? `已超支 ${(input.expense - input.budget).toFixed(2)}` : `剩余 ${(input.budget - input.expense).toFixed(2)}`}` : "- 尚未设置月预算",
    ];
    const tips: string[] = [];
    if (top && input.expense > 0 && top.amount / input.expense > 0.4) tips.push(`「${top.name}」占比偏高，可设一个分类上限`);
    if (balance < 0) tips.push("本月支出大于收入，建议先削减非必要消费");
    else if (rate !== null && rate < 20 && input.income > 0) tips.push("储蓄率低于 20%，可尝试发薪后先存一部分");
    if (!input.budget) tips.push("设置月预算后用进度环盯住支出");
    if (tips.length) fallbackLines.push("", "### 建议", ...tips.map(t => `- ${t}`));
    const fallback = fallbackLines.join("\n");

    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {text: fallback, usedAi: false};
    try {
        const raw = await chatCompletion(cfg, [
            {
                role: "system",
                content: "你是个人财务分析助手。根据给定收支数据写中文分析，包含本月概况、支出结构、风险提示和 2-3 条可执行建议。只使用给定数字，不要编造；输出 Markdown，不要代码块。",
            },
            {role: "user", content: JSON.stringify(input)},
        ], {temperature: 0.4});
        const text = String(raw || "").trim();
        if (text) return {text, usedAi: true};
    } catch {
        // ignore
    }
    return {text: fallback, usedAi: false};
}

export interface FinanceForecastInput {
    month: string;
    income: number;
    expense: number;
    /** 当前结余（收入 - 支出，可含初始余额） */
    balance: number;
    budget: number;
}

export interface FinanceForecastResult {
    text: string;
    usedAi: boolean;
    projectedExpense: number;
    projectedBalance: number;
    dailyPace: number;
    daysLeft: number;
    risk: "low" | "medium" | "high";
}

/** 月末余额预测（参考 Momentum financeAI.forecastBalance：按日均支出推演月末结余与风险） */
export async function generateFinanceForecast(
    plugin: IPlannerPlugin,
    input: FinanceForecastInput,
): Promise<FinanceForecastResult> {
    const today = todayKey();
    const [y, m] = String(input.month || today.slice(0, 7)).split("-").map(Number);
    const year = Number.isFinite(y) && y > 1970 ? y : Number(today.slice(0, 4));
    const mon = Number.isFinite(m) && m >= 1 && m <= 12 ? m : Number(today.slice(5, 7));
    const daysInMonth = new Date(year, mon, 0).getDate();
    const isCurrentMonth = `${year}-${String(mon).padStart(2, "0")}` === today.slice(0, 7);
    const dayOfMonth = isCurrentMonth ? Math.max(1, Number(today.slice(8, 10)) || 1) : daysInMonth;
    const daysLeft = Math.max(0, daysInMonth - dayOfMonth);
    const income = Math.max(0, Number(input.income) || 0);
    const expense = Math.max(0, Number(input.expense) || 0);
    const balance = Number(input.balance) || 0;
    const budget = Math.max(0, Number(input.budget) || 0);
    const dailyPace = expense / Math.max(1, dayOfMonth);
    const projectedExpense = Math.round((expense + dailyPace * daysLeft) * 100) / 100;
    const projectedBalance = Math.round((balance - dailyPace * daysLeft) * 100) / 100;
    let risk: FinanceForecastResult["risk"] = "low";
    if (projectedBalance < 0 || (budget > 0 && projectedExpense > budget * 1.15)) risk = "high";
    else if ((budget > 0 && projectedExpense > budget) || (income > 0 && projectedBalance < income * 0.1)) risk = "medium";
    const riskLabel = risk === "high" ? "偏高" : risk === "medium" ? "中等" : "较低";
    const fallbackLines = [
        `## ${year}-${String(mon).padStart(2, "0")} 月末余额预测`,
        "",
        `- 已支出 ${expense.toFixed(2)}，日均 ${dailyPace.toFixed(2)}；剩余 ${daysLeft} 天预计再支出 ${(projectedExpense - expense).toFixed(2)}`,
        `- 预计月末总支出 ${projectedExpense.toFixed(2)}，预计月末余额 ${projectedBalance.toFixed(2)}（当前结余 ${balance.toFixed(2)}）`,
        budget > 0
            ? `- 月预算 ${budget.toFixed(2)}，预计${projectedExpense > budget ? `超出 ${(projectedExpense - budget).toFixed(2)}` : `结余 ${(budget - projectedExpense).toFixed(2)}`}`
            : "- 尚未设置月预算，建议设定后对照预测控制节奏",
        `- 月末超支/吃紧风险：**${riskLabel}**`,
    ];
    const tips: string[] = [];
    if (risk === "high") tips.push(`未来 ${daysLeft} 天建议把日均支出压到 ${daysLeft > 0 ? Math.max(0, (Math.max(budget || expense, 0) - expense) / daysLeft).toFixed(2) : "0.00"} 元以内`);
    if (budget > 0 && projectedExpense > budget) tips.push("优先检查弹性消费分类，暂停非必要订阅与大额冲动消费");
    if (risk === "low") tips.push("当前节奏可控，可把预计结余的一部分转入储蓄桶或应急基金");
    if (!tips.length) tips.push("保持当前支出节奏，每 3-5 天回看一次日均支出");
    fallbackLines.push("", "### 建议", ...tips.map(t => `- ${t}`));
    const fallback = fallbackLines.join("\n");

    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {text: fallback, usedAi: false, projectedExpense, projectedBalance, dailyPace, daysLeft, risk};
    try {
        const raw = await chatCompletion(cfg, [
            {
                role: "system",
                content: "你是个人财务预测助手。根据给定月度数据写中文月末预测（Markdown），必须包含：日均支出、剩余天数、预计月末总支出、预计月末余额、预算对比、风险等级（低/中/高）与 2-3 条可执行建议。只使用给定数字，不要编造；不要代码块。",
            },
            {role: "user", content: JSON.stringify({month: `${year}-${String(mon).padStart(2, "0")}`, dayOfMonth, daysLeft, daysInMonth, income, expense, balance, budget, dailyPace, projectedExpense, projectedBalance, risk})},
        ], {temperature: 0.3});
        const text = String(raw || "").trim();
        if (text) return {text, usedAi: true, projectedExpense, projectedBalance, dailyPace, daysLeft, risk};
    } catch {
        // fallback
    }
    return {text: fallback, usedAi: false, projectedExpense, projectedBalance, dailyPace, daysLeft, risk};
}

export interface FinanceDistributionInput {
    month: string;
    income: number;
    expense: number;
    balance: number;
    budget: number;
    categories: Array<{name: string; amount: number}>;
    buckets: Array<{name: string; balance: number; goal?: number | null}>;
}

export interface FinanceDistributionResult {
    rules: string[];
    categoryPercents: Array<{name: string; percent: number}>;
    explanation: string;
    usedAi: boolean;
}

/** 收入/结余分配建议（参考 Momentum financeAI.suggestDistribution + 类目占比） */
export async function suggestFinanceDistribution(
    plugin: IPlannerPlugin,
    input: FinanceDistributionInput,
): Promise<FinanceDistributionResult> {
    const income = Math.max(0, Number(input.income) || 0);
    const expense = Math.max(0, Number(input.expense) || 0);
    const balance = Number(input.balance) || 0;
    const budget = Math.max(0, Number(input.budget) || 0);
    const cats = Array.isArray(input.categories) ? input.categories.filter(c => c && c.amount > 0).sort((a, b) => b.amount - a.amount) : [];
    const categoryPercents: Array<{name: string; percent: number}> = [];
    if (expense > 0) {
        const top = cats.slice(0, 5);
        let used = 0;
        for (const c of top) {
            const pct = Math.round((c.amount / expense) * 100);
            categoryPercents.push({name: c.name, percent: pct});
            used += pct;
        }
        if (used < 100 && expense > 0) categoryPercents.push({name: "其他", percent: Math.max(0, 100 - used)});
    }
    const expenseRatio = income > 0 ? expense / income : (budget > 0 ? expense / budget : 0.5);
    const needsPct = expenseRatio > 0.7 ? 60 : 50;
    const wantsPct = expenseRatio > 0.7 ? 20 : 30;
    const savingPct = Math.max(10, 100 - needsPct - wantsPct);
    const savingsAmount = Math.round(Math.max(0, balance) * savingPct / 100 * 100) / 100;
    const topCat = categoryPercents[0];
    const rules: string[] = [
        `必要支出 ${needsPct}%：房租/餐饮/交通等刚性开销${expense > 0 ? `（本月已支出 ${expense.toFixed(2)}，占收入 ${income > 0 ? Math.round(expense / income * 100) : "—"}%）` : ""}`,
        `弹性消费 ${wantsPct}%：娱乐、购物与非必要订阅${topCat ? `；当前最大分类「${topCat.name}」占支出 ${topCat.percent}%` : ""}`,
        `储蓄/还债 ${savingPct}%：建议把当前结余中的 ${savingsAmount.toFixed(2)} 元先存起来或还高息负债`,
    ];
    const gaps = (input.buckets || [])
        .filter(b => b && b.goal && Number(b.goal) > 0 && Number(b.goal) > Number(b.balance || 0))
        .map(b => ({name: b.name, gap: Number(b.goal) - Number(b.balance || 0)}))
        .sort((a, b) => b.gap - a.gap);
    if (gaps.length && savingsAmount > 0) {
        const totalGap = gaps.reduce((s, g) => s + g.gap, 0);
        const parts = gaps.slice(0, 3).map(g => {
            const amt = Math.round(savingsAmount * (g.gap / totalGap) * 100) / 100;
            return `${g.name} ${amt.toFixed(2)}（还差 ${g.gap.toFixed(2)}）`;
        });
        rules.push(`储蓄桶优先分配：${parts.join("、")}`);
    }
    if (budget > 0) rules.push(expense > budget ? `本月已超出预算 ${(expense - budget).toFixed(2)}，下月请先锁定刚性支出上限` : `预算剩余 ${(budget - expense).toFixed(2)}，其中 ${(Math.max(0, budget - expense) * 0.5).toFixed(2)} 可转入储蓄`);
    const fallbackExplain = [`## ${input.month || "本月"} 分配建议`, "", ...rules.map(r => `- ${r}`)].join("\n");

    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {rules, categoryPercents, explanation: fallbackExplain, usedAi: false};
    try {
        const raw = await chatCompletion(cfg, [
            {
                role: "system",
                content: "你是个人预算分配顾问。根据给定收支、类目占比、预算和储蓄桶数据，给出中文分配建议。只输出 JSON 对象，不要解释、不要代码块：{\"rules\":[\"规则1\",\"规则2\",\"规则3\"],\"categoryPercents\":[{\"name\":\"分类\",\"percent\":30}],\"explanation\":\"Markdown 说明\"}。rules 3-5 条，必须含具体金额/百分比；categoryPercents 总和不超过 100；explanation 用 Markdown，不要编造数字。",
            },
            {role: "user", content: JSON.stringify({...input, localRules: rules, localCategoryPercents: categoryPercents})},
        ], {temperature: 0.3});
        const parsed = tryParseJson(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const aiRules = Array.isArray(parsed.rules)
                ? parsed.rules.map((r: any) => String(r || "").trim()).filter(Boolean).slice(0, 6) as string[]
                : [];
            const aiCats: Array<{name: string; percent: number}> = [];
            if (Array.isArray(parsed.categoryPercents)) {
                for (const c of parsed.categoryPercents.slice(0, 8)) {
                    if (!c || typeof c !== "object") continue;
                    const name = String(c.name || "").trim();
                    const pct = Math.max(0, Math.min(100, Math.round(Number(c.percent) || 0)));
                    if (name) aiCats.push({name, percent: pct});
                }
            }
            const explanation = String(parsed.explanation || "").trim();
            if (aiRules.length || explanation) {
                return {
                    rules: aiRules.length ? aiRules : rules,
                    categoryPercents: aiCats.length ? aiCats : categoryPercents,
                    explanation: explanation || fallbackExplain,
                    usedAi: true,
                };
            }
        }
    } catch {
        // fallback
    }
    return {rules, categoryPercents, explanation: fallbackExplain, usedAi: false};
}

// ==== 规划器数据多轮问答（Momentum AiAskChat 类功能） ====

export interface PlannerAskMessage {
    role: "user" | "assistant";
    content: string;
}

/** 汇总规划器真实数据为紧凑上下文，供 AI 问答引用。 */
export function buildPlannerAskContext(): string {
    const data: any = getData() || {};
    const today = todayKey();
    const tasks = getTasks() || [];
    const openTasks = tasks.filter((t: any) => t.status !== "done");
    const overdue = openTasks.filter((t: any) => t.due && t.due < today);
    const habits = (data.habits || []).filter((h: any) => !h.archived);
    const counts = (data.countdowns || []).map((c: any) => ({
        title: c.title, date: c.date, repeatYearly: !!c.repeatYearly,
    }));
    const entries = getFinance().entries || [];
    const month = today.slice(0, 7);
    const financeMonth = entries.filter((e: any) => String(e.date || "").startsWith(month) && e.kind !== "transfer");
    const income = financeMonth.filter((e: any) => e.kind === "income").reduce((s: number, e: any) => s + Number(e.amount || 0), 0);
    const expense = financeMonth.filter((e: any) => e.kind === "expense").reduce((s: number, e: any) => s + Number(e.amount || 0), 0);
    const digest = buildPlannerDigest({name: "", loadData: async () => ({}), saveData: async () => ({})} as any, "week");
    const lines: string[] = [
        `今天：${today}`,
        `开放任务 ${openTasks.length} 条（逾期 ${overdue.length} 条）：`,
        ...openTasks.slice(0, 40).map((t: any) => {
            const bits = [
                t.title,
                t.due ? `截止 ${t.due}${t.dueTime ? " " + t.dueTime : ""}` : "无截止",
                t.priority ? `优先级 P${t.priority}` : "",
                t.status === "doing" ? "进行中" : "待办",
                t.estimatedMinutes ? `预计 ${t.estimatedMinutes} 分钟` : "",
            ].filter(Boolean);
            return `- ${bits.join(" | ")}`;
        }),
        `习惯 ${habits.length} 个：`,
        ...habits.slice(0, 30).map((h: any) => {
            const dayCheck = data.checkins?.[h.id]?.[today];
            const doneToday = !!dayCheck && (dayCheck.count || 0) >= (h.target || 1);
            return `- ${h.name}${h.kind === "quit" ? "（戒除）" : ""}${h.schedule ? ` | 计划 ${h.schedule}` : ""}${h.reminder ? ` | 提醒 ${h.reminder}` : ""} | 今日${doneToday ? "已打卡" : "未打卡"}`;
        }),
        `倒计时：${counts.length ? counts.slice(0, 20).map((c: any) => `${c.title}(${c.date}${c.repeatYearly ? " 每年" : ""})`).join("、") : "无"}`,
        `本月收支：收入 ${income.toFixed(2)}，支出 ${expense.toFixed(2)}，结余 ${(income - expense).toFixed(2)}`,
        `本周统计摘要：${JSON.stringify(digest)}`,
    ];
    return lines.join("\n");
}

export interface PlannerAskOptions {
    /** 是否在回答前联网搜索（DuckDuckGo / Wikipedia），结果注入系统提示并随回复返回 */
    webSearch?: boolean;
    /** 对话风格（参考 Momentum AiAskChat：open 开放 / brainstorm 头脑风暴 / advisor 决策顾问） */
    style?: AiChatStyle;
}

export interface PlannerAskResult {
    text: string;
    usedAi: boolean;
    /** 本次问答的联网搜索信息（含检索词、命中的后端、结果或失败原因） */
    search?: {query: string; response: WebSearchResponse};
}

async function runPlannerWebSearch(q: string): Promise<{query: string; response: WebSearchResponse} | undefined> {
    const query = buildSearchQuery(q);
    if (!query) return undefined;
    try {
        return {query, response: await searchWebConfigured(query, 5)};
    } catch (e) {
        return {query, response: {ok: false, results: [], error: String((e as Error)?.message || e || "联网搜索失败")}};
    }
}

export async function askPlannerAi(
    plugin: IPlannerPlugin,
    question: string,
    history: PlannerAskMessage[] = [],
    opts: PlannerAskOptions = {},
): Promise<PlannerAskResult> {
    const q = String(question || "").trim();
    if (!q) return {text: "", usedAi: false};
    const searchInfo = opts.webSearch ? await runPlannerWebSearch(q) : undefined;
    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) {
        if (searchInfo?.response.results.length) {
            const lines = searchInfo.response.results.map((r, i) =>
                `[${i + 1}] ${r.title}\n${r.url}${r.snippet ? `\n${r.snippet}` : ""}`,
            );
            return {
                text: `还没有配置可用的 AI 模型（请先在「AI 模型管理」设置默认对话模型）。已先为你联网检索「${searchInfo.query}」，结果如下：\n\n${lines.join("\n\n")}`,
                usedAi: false,
                search: searchInfo,
            };
        }
        return {
            text: "还没有配置可用的 AI 模型。请先在「AI 模型管理」里设置默认对话模型后再提问；也可以继续使用驾驶舱的「生成总结」查看本地统计摘要。",
            usedAi: false,
            search: searchInfo,
        };
    }
    const context = buildPlannerAskContext();
    let searchBlock = "";
    if (searchInfo) {
        const response = searchInfo.response;
        if (response.results.length) {
            searchBlock = [
                "",
                formatSearchContext(response.results, searchInfo.query),
                `（以上结果来自 ${webSearchSourceLabel(response.source)}；引用时请在相关陈述后用 [1] 这样的编号标注来源，并在末尾列出「参考来源」标题与链接。若结果与问题无关，请忽略并明确说明。）`,
            ].join("\n");
        } else {
            searchBlock = `\n[联网搜索未取得结果：${response.error || "无结果"}。请仅根据规划器数据回答，并说明未能联网获取相关信息。]`;
        }
    }
    const stylePrompt = aiChatStylePrompt(normalizeAiChatStyle(opts.style));
    const system = [
        opts.webSearch
            ? "你是个人效率助手，可结合下面提供的用户规划器真实数据与实时联网搜索结果回答问题。"
            : "你是个人效率助手，只根据下面提供的用户规划器真实数据回答问题。",
        "用中文简洁回答，必要时给出可执行的 1-3 条建议；数据里没有的信息要明确说明不知道，不要编造。",
        stylePrompt,
        "当前规划器数据：",
        context,
        searchBlock,
    ].filter(Boolean).join("\n");
    const messages = [
        {role: "system" as const, content: system},
        ...history.slice(-8).map(m => ({role: m.role, content: String(m.content || "")})),
        {role: "user" as const, content: q},
    ];
    const text = await chatCompletion(cfg, messages, {temperature: 0.5});
    return {text: String(text || "").trim(), usedAi: true, search: searchInfo};
}

export type SummaryStyle = "brief" | "detailed" | "bullets" | "executive" | "custom";

export interface SummaryStyleOptions {
    style?: SummaryStyle;
    /** style=custom 时用户自定义的写作风格/格式要求 */
    customStyle?: string;
    /** 任意风格下追加的额外指令 */
    extraPrompt?: string;
}

function summaryStyleHint(o: SummaryStyleOptions): string {
    const style = o.style || "detailed";
    let hint: string;
    if (style === "brief") {
        hint = "用 2-3 句话概括，只保留最重要的结论";
    } else if (style === "bullets") {
        hint = "只输出要点列表，每条一句";
    } else if (style === "executive") {
        hint = "输出高管摘要 Markdown：先用 `## 结论（TL;DR）` 写一句话结论，再写 `## 关键事实`（3-5 条数据要点），最后写 `## 风险与待决`（1-3 条）";
    } else if (style === "custom") {
        const custom = String(o.customStyle || "").trim();
        hint = custom ? `严格遵循用户自定义的风格与格式要求：${custom}` : "输出 Markdown，包含概况、亮点、风险、下期建议";
    } else {
        hint = "输出 Markdown，包含概况、亮点、风险、下期建议";
    }
    const extra = String(o.extraPrompt || "").trim();
    if (extra) hint += `；额外要求：${extra}`;
    return hint;
}

export async function generatePlannerSummary(
    plugin: IPlannerPlugin,
    period: SummaryPeriod,
    style: SummaryStyle | SummaryStyleOptions = "detailed",
    extraOpts?: SummaryStyleOptions,
): Promise<{text: string; usedAi: boolean; digest: PlannerDigest}> {
    const digest = buildPlannerDigest(plugin, period);
    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {text: fallbackSummary(digest), usedAi: false, digest};
    const opts: SummaryStyleOptions = typeof style === "string" ? {...(extraOpts || {}), style} : {...style};
    const styleHint = summaryStyleHint(opts);
    try {
        const text = await chatCompletion(cfg, [
            {
                role: "system",
                content: `你是个人效率复盘助手。根据用户规划器数据写中文总结，${styleHint}。数字必须来自给定数据，不要编造；只输出 Markdown，不要代码块包裹。`,
            },
            {role: "user", content: `周期：${digest.label}\n数据：\n${JSON.stringify(digest, null, 2)}`},
        ], {temperature: 0.4});
        const clean = String(text || "").trim();
        if (clean) return {text: clean, usedAi: true, digest};
    } catch {
        // fallback below
    }
    return {text: fallbackSummary(digest), usedAi: false, digest};
}
// ==== AI 日程指令：用自然语言批量添加 / 完成 / 改期 / 重命名 / 删除任务 ====
// 无模型时走本地规则解析，有模型时由模型输出结构化操作，预览确认后统一执行。

export type PlannerScheduleOp =
    | {type: "add"; title: string; due?: string; dueTime?: string; priority?: 1 | 2 | 3; estimatedMinutes?: number; recur?: RecurRule; tags?: string[]}
    | {type: "complete"; taskId: string; title: string}
    | {type: "delete"; taskId: string; title: string}
    | {type: "reschedule"; taskId: string; title: string; due?: string; dueTime?: string}
    | {type: "rename"; taskId: string; title: string; newTitle: string};

export function describeScheduleOp(op: PlannerScheduleOp): string {
    if (op.type === "add") {
        const bits = [op.title];
        if (op.due) bits.push(`截止 ${op.due}${op.dueTime ? " " + op.dueTime : ""}`);
        if (op.priority) bits.push(`P${op.priority}`);
        if (op.estimatedMinutes) bits.push(`预计 ${op.estimatedMinutes} 分钟`);
        if (op.recur) bits.push(`重复 ${op.recur.every}${op.recur.unit === "day" ? "天" : op.recur.unit === "week" ? "周" : op.recur.unit === "month" ? "月" : "年"}`);
        if (op.tags?.length) bits.push(op.tags.map(t => "#" + t).join(" "));
        return `＋ 添加任务：${bits.join(" · ")}`;
    }
    if (op.type === "complete") return `✓ 标记完成：「${op.title}」`;
    if (op.type === "delete") return `🗑 删除任务：「${op.title}」`;
    if (op.type === "rename") return `✎ 重命名：「${op.title}」→「${op.newTitle}」`;
    const when = [op.due, op.dueTime].filter(Boolean).join(" ");
    return `📅 改期：「${op.title}」→ ${when || "清除日期"}`;
}

function matchTaskByKeyword(keyword: string): any | null {
    const kw = String(keyword || "").trim().replace(/^[「『"“']+|[」』"”']+$/g, "").toLowerCase();
    if (!kw) return null;
    const tasks = getTasks();
    const open = tasks.filter(t => t.status !== "done");
    const find = (list: any[]) => list.find(t => String(t.title || "").toLowerCase() === kw)
        || list.find(t => String(t.title || "").toLowerCase().includes(kw));
    return find(open) || find(tasks);
}

/** 纯本地规则解析日程指令，每行一条，不依赖 AI。 */
export function parseLocalScheduleOps(text: string, baseDate: string = todayKey()): {ops: PlannerScheduleOp[]; errors: string[]} {
    const ops: PlannerScheduleOp[] = [];
    const errors: string[] = [];
    const lines = String(text || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const rawLine of lines) {
        const line = rawLine.replace(/^[-*•]\s+/, "").replace(/^\d+[.、)]\s*/, "").trim();
        if (!line) continue;
        let m: RegExpExecArray | null;
        // 完成：完成 报告 / 把 报告 标记为完成 / done report
        m = /^(?:把|将)?\s*(.+?)\s*(?:标记为完成|标记完成|完成了|完成|done)$/i.exec(line)
            || /^(?:完成|标记完成|done)\s*[:：]?\s*(.+)$/i.exec(line);
        if (m) {
            const task = matchTaskByKeyword(m[1]);
            if (task) ops.push({type: "complete", taskId: task.id, title: task.title});
            else errors.push(`未找到任务：「${m[1]}」`);
            continue;
        }
        // 删除：删除 报告 / delete report
        m = /^(?:删除|移除|删掉|delete|remove)\s*(?:任务\s*)?[:：]?\s*(.+)$/i.exec(line);
        if (m) {
            const task = matchTaskByKeyword(m[1]);
            if (task) ops.push({type: "delete", taskId: task.id, title: task.title});
            else errors.push(`未找到任务：「${m[1]}」`);
            continue;
        }
        // 重命名：重命名 报告 为 周报
        m = /^(?:重命名|改名|rename)\s+(.+?)\s*(?:为|成|to)\s*(.+)$/i.exec(line);
        if (m) {
            const task = matchTaskByKeyword(m[1]);
            if (task) ops.push({type: "rename", taskId: task.id, title: task.title, newTitle: m[2].trim()});
            else errors.push(`未找到任务：「${m[1]}」`);
            continue;
        }
        // 改期：把 报告 改到 周五 10:00 / 改期 报告 到 明天 / move report to tomorrow 3pm
        m = /^(?:改期|推迟|延期|调整|reschedule|move)\s+(?:任务\s*)?(.+?)\s*(?:到|至|to)\s*(.+)$/i.exec(line)
            || /^(?:把|将)\s*(.+?)\s*(?:改期到|改到|挪到|推迟到|延期到|移到)\s*(.+)$/i.exec(line);
        if (m) {
            const task = matchTaskByKeyword(m[1]);
            if (!task) { errors.push(`未找到任务：「${m[1]}」`); continue; }
            const targetText = m[2].trim();
            if (/^(无|清除|清空|去掉|none|clear)$/i.test(targetText)) {
                ops.push({type: "reschedule", taskId: task.id, title: task.title});
                continue;
            }
            const parsed = parseTaskQuickText(targetText, baseDate);
            const due = parsed.explicitDue ? parsed.due : task.due;
            const dueTime = parsed.scheduledTime || (parsed.explicitDue ? "" : task.dueTime || "");
            ops.push({type: "reschedule", taskId: task.id, title: task.title, due, dueTime});
            continue;
        }
        // 其余都按「添加任务」解析（可带「添加 / 新增 / 新建 / add」前缀）
        const body = line.replace(/^(?:添加|新增|新建|记一下|todo|add)\s*[:：]?\s*/i, "").trim();
        if (!body) continue;
        const p = parseTaskQuickText(body, baseDate);
        if (!p.title) continue;
        ops.push({
            type: "add",
            title: p.title,
            due: p.explicitDue || p.scheduledTime || p.recur ? p.due : undefined,
            dueTime: p.scheduledTime,
            priority: p.priority,
            estimatedMinutes: p.estimatedMinutes,
            recur: p.recur,
            tags: p.tags,
        });
    }
    return {ops, errors};
}

function validateAiOps(raw: any): PlannerScheduleOp[] {
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.ops) ? raw.ops : [];
    const out: PlannerScheduleOp[] = [];
    const tasks = getTasks();
    const byId = new Map(tasks.map(t => [t.id, t]));
    for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const type = String(item.type || "").toLowerCase();
        const task = item.taskId ? byId.get(String(item.taskId)) : (item.title ? matchTaskByKeyword(String(item.title)) : null);
        if (type === "add" || type === "create" || type === "new") {
            const title = String(item.title || "").trim();
            if (!title) continue;
            const op: PlannerScheduleOp = {type: "add", title};
            if (/^\d{4}-\d{2}-\d{2}$/.test(String(item.due || ""))) op.due = String(item.due);
            if (/^\d{2}:\d{2}$/.test(String(item.dueTime || item.time || ""))) op.dueTime = String(item.dueTime || item.time);
            const prio = Number(item.priority);
            if (prio === 1 || prio === 2 || prio === 3) op.priority = prio as 1 | 2 | 3;
            const mins = Number(item.estimatedMinutes);
            if (Number.isFinite(mins) && mins > 0) op.estimatedMinutes = Math.round(mins);
            out.push(op);
        } else if (type === "complete" || type === "done") {
            if (task) out.push({type: "complete", taskId: task.id, title: task.title});
        } else if (type === "delete" || type === "remove") {
            if (task) out.push({type: "delete", taskId: task.id, title: task.title});
        } else if (type === "rename") {
            const newTitle = String(item.newTitle || item.title2 || item.to || "").trim();
            if (task && newTitle) out.push({type: "rename", taskId: task.id, title: task.title, newTitle});
        } else if (type === "reschedule" || type === "move" || type === "update") {
            if (!task) continue;
            const patch = item.patch || item;
            const dueRaw = patch.due;
            const due = /^\d{4}-\d{2}-\d{2}$/.test(String(dueRaw || "")) ? String(dueRaw) : (dueRaw === null || dueRaw === "" ? "" : task.due);
            const dueTimeRaw = patch.dueTime ?? patch.time;
            const dueTime = /^\d{2}:\d{2}$/.test(String(dueTimeRaw || "")) ? String(dueTimeRaw) : (dueTimeRaw === null || dueTimeRaw === "" ? "" : task.dueTime || "");
            out.push({type: "reschedule", taskId: task.id, title: task.title, due, dueTime});
        }
    }
    return out;
}

export async function planScheduleOps(
    plugin: IPlannerPlugin,
    text: string,
    baseDate: string = todayKey(),
): Promise<{ops: PlannerScheduleOp[]; errors: string[]; usedAi: boolean; aiNote?: string}> {
    const input = String(text || "").trim();
    if (!input) return {ops: [], errors: [], usedAi: false};
    const cfg = await getPlannerAiConfig(plugin);
    if (cfg) {
        try {
            const tasks = getTasks().filter(t => t.status !== "done").slice(0, 120).map(t => ({
                id: t.id, title: t.title, due: t.due || null, dueTime: t.dueTime || null,
                priority: t.priority, status: t.status,
            }));
            const content = await chatCompletion(cfg, [
                {
                    role: "system",
                    content: [
                        "你是个人任务管理助手。根据用户自然语言指令和当前未完成任务，输出要执行的操作 JSON。",
                        "只输出 JSON 数组，不要解释、不要 Markdown 代码块。每项格式：",
                        '{"type":"add","title":"任务标题","due":"YYYY-MM-DD或null","dueTime":"HH:MM或null","priority":0,"estimatedMinutes":null}',
                        '{"type":"complete","taskId":"从任务列表选最匹配的 id"}',
                        '{"type":"delete","taskId":"..."}',
                        '{"type":"reschedule","taskId":"...","due":"YYYY-MM-DD或null","dueTime":"HH:MM或null"}',
                        '{"type":"rename","taskId":"...","newTitle":"新标题"}',
                        `今天日期：${baseDate}。涉及任务修改时必须使用任务列表中完全一致的 id，不要编造。`,
                    ].join("\n"),
                },
                {role: "user", content: `当前未完成任务：\n${JSON.stringify(tasks, null, 2)}\n\n用户指令：\n${input}`},
            ], {temperature: 0.2});
            const ops = validateAiOps(tryParseJson(content));
            if (ops.length) return {ops, errors: [], usedAi: true};
            const local = parseLocalScheduleOps(input, baseDate);
            if (local.ops.length) return {...local, usedAi: false, aiNote: "AI 未返回可执行操作，已改用本地规则解析"};
            return {ops: [], errors: ["AI 没有返回可执行的任务操作"], usedAi: true};
        } catch (e) {
            const local = parseLocalScheduleOps(input, baseDate);
            if (local.ops.length) return {...local, usedAi: false, aiNote: `AI 请求失败（${(e as Error)?.message || e}），已改用本地规则解析`};
            return {ops: [], errors: [`AI 请求失败：${(e as Error)?.message || e}`], usedAi: false};
        }
    }
    return {...parseLocalScheduleOps(input, baseDate), usedAi: false};
}

export function applyScheduleOps(plugin: IPlannerPlugin, ops: PlannerScheduleOp[]): {applied: number; failed: number} {
    let applied = 0;
    let failed = 0;
    for (const op of ops) {
        try {
            if (op.type === "add") {
                addTask(plugin, {
                    title: op.title,
                    due: op.due,
                    dueTime: op.dueTime,
                    scheduledTime: op.dueTime,
                    priority: (op.priority || 0) as any,
                    estimatedMinutes: op.estimatedMinutes,
                    recur: op.recur,
                    tags: op.tags,
                });
                applied++;
            } else if (op.type === "complete") {
                completeTask(plugin, op.taskId, true);
                applied++;
            } else if (op.type === "delete") {
                deleteTask(plugin, op.taskId);
                applied++;
            } else if (op.type === "rename") {
                updateTask(plugin, op.taskId, {title: op.newTitle});
                applied++;
            } else if (op.type === "reschedule") {
                const now = new Date();
                const today = todayKey();
                let newDue = op.due;
                if (newDue === today && op.dueTime) {
                    const [hh, mm] = op.dueTime.split(":").map(Number);
                    if (Number.isFinite(hh) && Number.isFinite(mm) && (hh * 60 + mm) < (now.getHours() * 60 + now.getMinutes())) {
                        // 今天已过的时间没写日期时顺延到明天，避免立即逾期
                        newDue = addDays(today, 1);
                    }
                }
                updateTask(plugin, op.taskId, {
                    due: newDue || undefined,
                    dueTime: op.dueTime || undefined,
                    scheduledTime: op.dueTime || undefined,
                });
                applied++;
            }
        } catch {
            failed++;
        }
    }
    return {applied, failed};
}

// ==== AI 提取任务：从一段文字 / 当前笔记中拆出可添加的待办 ====

export interface ExtractTasksOptions {
    /** 已有项目名列表，供 AI 用 @项目 匹配（只传名称，避免无意义 ID 泄漏给模型） */
    projects?: string[];
}

export async function extractTasksFromText(
    plugin: IPlannerPlugin,
    text: string,
    baseDate: string = todayKey(),
    opts: ExtractTasksOptions = {},
): Promise<{tasks: ParsedQuickTask[]; usedAi: boolean; note?: string}> {
    const source = String(text || "").trim();
    if (!source) return {tasks: [], usedAi: false};
    const projects = Array.from(new Set((opts.projects || []).map(p => String(p || "").trim()).filter(Boolean)));
    const cfg = await getPlannerAiConfig(plugin);
    if (cfg) {
        try {
            const content = await chatCompletion(cfg, [
                {
                    role: "system",
                    content: [
                        "从用户给出的文字中提取可执行的待办任务（参考 Momentum AI Quick Add），忽略闲聊和已完成事项。",
                        "只输出 JSON 数组，不要解释、不要代码块。每个元素字段：",
                        '{"title":"任务标题","due":"YYYY-MM-DD或null","scheduledTime":"HH:MM或null","endTime":"HH:MM或null","deadline":"YYYY-MM-DD或null","deadlineTime":"HH:MM或null","priority":0,"estimatedMinutes":null,"projectName":"从给定项目列表匹配或null","tags":["tag"],"subtasks":["子步骤"],"recur":{"every":1,"unit":"day|week|month|year","weekdays":[],"until":null}或null,"description":"补充说明","pickFreeSlot":false}',
                        `今天是 ${baseDate}，相对日期请换算成 YYYY-MM-DD；priority 用 3=高、2=中、1=低、0=无；due 是计划/截止日，deadline 是硬性最晚截止日（DDL），只有原文明确提到最晚/DDL 才填。`,
                        projects.length ? `已有项目（projectName 只能从这里选，匹配不到填 null；原文里 @xxx 也可匹配）：${projects.join("、")}` : "当前没有已有项目，projectName 填 null。",
                        "只有原文明确要求「找空闲时段/空闲时间」时才把 pickFreeSlot 设为 true。标题简洁，去掉日期时间、标签、@项目、DDL 等标记。",
                    ].join("\n"),
                },
                {role: "user", content: source.slice(0, 12000)},
            ], {temperature: 0.2});
            const raw = tryParseJson(content);
            const list = Array.isArray(raw) ? raw : Array.isArray(raw?.tasks) ? raw.tasks : [];
            const tasks: ParsedQuickTask[] = [];
            for (const item of list) {
                if (!item || typeof item !== "object") continue;
                const title = String(item.title || "").trim();
                if (!title) continue;
                const dueRaw = String(item.due || "");
                const hasDue = /^\d{4}-\d{2}-\d{2}$/.test(dueRaw);
                const schedRaw = String(item.scheduledTime || item.dueTime || item.time || "");
                const hasSched = /^([01]\d|2[0-3]):[0-5]\d$/.test(schedRaw);
                const endRaw = String(item.endTime || "");
                const hasEnd = /^([01]\d|2[0-3]):[0-5]\d$/.test(endRaw);
                const dlRaw = String(item.deadline || "");
                const hasDl = /^\d{4}-\d{2}-\d{2}$/.test(dlRaw);
                const dlTimeRaw = String(item.deadlineTime || "");
                const hasDlTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(dlTimeRaw);
                const prio = Number(item.priority);
                const mins = Number(item.estimatedMinutes);
                let projectName = String(item.projectName || "").trim();
                if (projectName) {
                    const hit = projects.find(p => p.toLowerCase() === projectName.toLowerCase())
                        || projects.find(p => p.toLowerCase().includes(projectName.toLowerCase()));
                    projectName = hit || (projects.length && !projects.includes(projectName) ? "" : projectName);
                }
                const tags = Array.isArray(item.tags)
                    ? Array.from(new Set<string>(item.tags.map((t: any) => String(t || "").replace(/^#/, "").trim().slice(0, 40)).filter(Boolean))).slice(0, 12)
                    : undefined;
                const subtasks = Array.isArray(item.subtasks)
                    ? item.subtasks.map((s: any) => typeof s === "string" ? s : String(s?.title || s?.text || ""))
                        .map((s: string) => s.trim().slice(0, 60)).filter(Boolean).slice(0, 12)
                    : Array.isArray(item.checklist)
                        ? item.checklist.map((s: any) => String(s || "").trim().slice(0, 60)).filter(Boolean).slice(0, 12)
                        : undefined;
                let recur: RecurRule | undefined;
                if (item.recur && typeof item.recur === "object") {
                    const every = Math.max(1, Math.round(Number(item.recur.every) || 1));
                    const unit = ["day", "week", "month", "year"].includes(item.recur.unit) ? item.recur.unit as RecurRule["unit"] : null;
                    if (unit) {
                        recur = {every, unit, from: item.recur.from === "done" ? "done" : "due"};
                        if (Array.isArray(item.recur.weekdays)) {
                            const wds = Array.from(new Set<number>(item.recur.weekdays.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6))).sort((a, b) => a - b);
                            if (wds.length) recur.weekdays = wds;
                        }
                        if (/^\d{4}-\d{2}-\d{2}$/.test(String(item.recur.until || ""))) recur.until = String(item.recur.until);
                    }
                }
                const note = String(item.description || item.note || "").trim().slice(0, 500) || undefined;
                const isWorkTask = !!item.isWorkTask;
                const payType = item.paymentType === "day" ? "day" : (item.paymentType === "hour" ? "hour" : undefined);
                const rate = isWorkTask && Number(item.rate) > 0 ? Number(item.rate) : undefined;
                const overtimeStart = isWorkTask && Number(item.overtimeStart) > 0 ? Number(item.overtimeStart) : undefined;
                const overtimeMultiplier = isWorkTask && Number(item.overtimeMultiplier) > 1 ? Number(item.overtimeMultiplier) : undefined;
                tasks.push({
                    title: title.slice(0, 200),
                    due: hasDue ? dueRaw : baseDate,
                    explicitDue: hasDue,
                    scheduledTime: hasSched ? schedRaw : undefined,
                    endTime: hasEnd ? endRaw : undefined,
                    deadline: hasDl ? dlRaw : undefined,
                    deadlineTime: hasDlTime ? dlTimeRaw : undefined,
                    priority: prio === 1 || prio === 2 || prio === 3 ? prio as 1 | 2 | 3 : undefined,
                    estimatedMinutes: Number.isFinite(mins) && mins > 0 ? Math.round(mins) : undefined,
                    recur,
                    tags: tags && tags.length ? tags : undefined,
                    projectName: projectName || undefined,
                    subtasks: subtasks && subtasks.length ? subtasks : undefined,
                    pickFreeSlot: item.pickFreeSlot === true ? true : undefined,
                    note,
                    isWorkTask: isWorkTask || undefined,
                    paymentType: isWorkTask ? payType : undefined,
                    rate,
                    overtimeStart,
                    overtimeMultiplier,
                });
            }
            if (tasks.length) return {tasks, usedAi: true};
        } catch {
            // fallback local below
        }
    }
    const tasks = parseQuickTasksLocal(source, baseDate);
    return {tasks, usedAi: false, note: cfg ? "AI 未返回有效结果，已改用本地多任务规则解析" : "未配置 AI 模型，已用本地多任务规则解析"};
}

/** 为任务生成描述（参考 Momentum aiQuickAdd.generateTaskDescription；无模型时给可执行模板） */
export async function generateTaskDescription(
    plugin: IPlannerPlugin,
    title: string,
    hint: string = "",
): Promise<{text: string; usedAi: boolean}> {
    const name = String(title || "").trim();
    const extra = String(hint || "").trim();
    if (!name) return {text: "", usedAi: false};
    const fallback = [
        `目标：完成「${name}」，先明确可验收的交付物。`,
        "步骤：1) 列出 2-3 个关键小步并估时；2) 先处理最不确定的部分；3) 收尾检查并记录结果。",
        extra ? `补充：${extra}` : "",
    ].filter(Boolean).join("\n");
    const cfg = await getPlannerAiConfig(plugin);
    if (!cfg) return {text: fallback, usedAi: false};
    try {
        const raw = await chatCompletion(cfg, [
            {
                role: "system",
                content: "你是任务规划助手。为任务写 2-4 句简洁中文描述，包含目标、关键步骤、完成标准；具体可执行，不要空话套话，只输出描述正文，不要标题和代码块。",
            },
            {role: "user", content: `任务标题：${name}${extra ? `\n已有备注/补充：${extra}` : ""}`},
        ], {temperature: 0.4});
        const text = String(raw || "").trim().slice(0, 800);
        if (text) return {text, usedAi: true};
    } catch {
        // fallback
    }
    return {text: fallback, usedAi: false};
}
