// 生词本(并入自 FleurDict 的核心子集)。
//
// 只保存单词、释义摘要与 SM-2 复习进度;不联网、不记录选中文本以外的内容。
// 查词结果来自 utils/dictionary 的在线词典,词条只在用户点「加入生词本」时落盘。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "wordbook.json";
const MAX_ENTRIES = 3000;
export const DEFAULT_WORDBOOK_CATEGORY = "未分类";

export interface WordbookEntry {
    word: string;
    phonetic?: string;
    definition: string;
    context?: string;
    /** 分类（对应 FleurDict 的 wordbook category；老数据自动归入「未分类」） */
    category: string;
    addedAt: number;
    due: number;
    interval: number;
    ease: number;
    reps: number;
    lapses: number;
    lastReviewed?: number;
}

interface WordbookData {
    version: 1;
    entries: WordbookEntry[];
}

let plugin: Plugin | null = null;
let data: WordbookData = {version: 1, entries: []};
let saveTimer: number | undefined;
let revision = 0;
const changeListeners = new Set<(revision: number) => void>();

export function getWordbookRevision(): number {
    return revision;
}

/** 订阅生词本变化(增删改/复习/加载完成),返回取消订阅函数;编辑器生词高亮用。 */
export function subscribeWordbook(listener: (revision: number) => void): () => void {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
}

function notifyWordbookChange(): void {
    revision += 1;
    for (const listener of changeListeners) {
        try {
            listener(revision);
        } catch { /* 单个订阅者出错不影响其他编辑器刷新 */ }
    }
}

export type WordHighlightLevel = 0 | 1 | 2 | 3;

/**
 * 生词高亮分级:0 陌生(红) / 1 渐熟(黄) / 2 熟悉(绿) / 3 已掌握(不高亮)。
 * 按 SM-2 现有复习进度推导,不额外引入字段,老数据直接可用。
 */
export function wordHighlightLevel(entry: WordbookEntry): WordHighlightLevel {
    if (entry.reps <= 0) return 0;
    if (entry.reps === 1) return 1;
    if (entry.reps <= 3) return 2;
    return 3;
}

function normalizeWord(raw: unknown): string {
    if (typeof raw !== "string") return "";
    return raw
        .replace(/[‘’]/g, "'")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[^\w]+|[^\w]+$/g, "")
        .slice(0, 64);
}

function cleanText(raw: unknown, max = 1200): string {
    if (typeof raw !== "string") return "";
    return raw.replace(/\s+/g, " ").trim().slice(0, max);
}

function clampEase(n: unknown): number {
    const v = typeof n === "number" && Number.isFinite(n) ? n : 2.5;
    return Math.max(1.3, Math.min(3.0, v));
}

function sanitize(raw: unknown): WordbookData {
    const src = (raw ?? {}) as {entries?: unknown};
    const entries: WordbookEntry[] = [];
    if (Array.isArray(src.entries)) {
        for (const item of src.entries) {
            if (!item || typeof item !== "object") continue;
            const e = item as Partial<WordbookEntry>;
            const word = normalizeWord(e.word);
            if (!word) continue;
            const now = Date.now();
            entries.push({
                word,
                phonetic: cleanText(e.phonetic, 80) || undefined,
                definition: cleanText(e.definition) || "(没有保存释义)",
                context: cleanText(e.context, 800) || undefined,
                category: cleanText(e.category, 40) || DEFAULT_WORDBOOK_CATEGORY,
                addedAt: typeof e.addedAt === "number" && Number.isFinite(e.addedAt) ? e.addedAt : now,
                due: typeof e.due === "number" && Number.isFinite(e.due) ? e.due : now,
                interval: typeof e.interval === "number" && Number.isFinite(e.interval) ? Math.max(0, Math.floor(e.interval)) : 0,
                ease: clampEase(e.ease),
                reps: typeof e.reps === "number" && Number.isFinite(e.reps) ? Math.max(0, Math.floor(e.reps)) : 0,
                lapses: typeof e.lapses === "number" && Number.isFinite(e.lapses) ? Math.max(0, Math.floor(e.lapses)) : 0,
                lastReviewed: typeof e.lastReviewed === "number" && Number.isFinite(e.lastReviewed) ? e.lastReviewed : undefined,
            });
        }
    }
    entries.sort((a, b) => b.addedAt - a.addedAt);
    return {version: 1, entries: entries.slice(0, MAX_ENTRIES)};
}

function scheduleSave(): void {
    if (!plugin || saveTimer !== undefined) return;
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        if (plugin) void plugin.saveData(STORAGE_KEY, data);
    }, 300);
}

export function initWordbook(p: Plugin): Promise<void> {
    plugin = p;
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    return (async () => {
        try {
            data = sanitize(await p.loadData(STORAGE_KEY));
        } catch {
            data = {version: 1, entries: []};
        }
        notifyWordbookChange();
    })();
}

export function disposeWordbook(): void {
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    if (plugin) void plugin.saveData(STORAGE_KEY, data);
    plugin = null;
}

/** 测试/退出前立即落盘未保存的生词本修改。 */
export async function flushWordbook(): Promise<void> {
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    if (plugin) await plugin.saveData(STORAGE_KEY, data);
}

export function getWordbookEntries(): WordbookEntry[] {
    return data.entries.slice().sort((a, b) => b.addedAt - a.addedAt);
}

export function findWordbookEntry(word: string): WordbookEntry | undefined {
    const key = normalizeWord(word).toLowerCase();
    return data.entries.find(e => e.word.toLowerCase() === key);
}

export interface NewWordbookEntry {
    word: string;
    phonetic?: string;
    definition: string;
    context?: string;
    category?: string;
}

/** 加入生词本;已存在时更新释义/音标(不重置复习进度)。 */
export function addWordbookEntry(input: NewWordbookEntry): WordbookEntry | null {
    const word = normalizeWord(input.word);
    if (!word) return null;
    const existing = findWordbookEntry(word);
    if (existing) {
        if (input.phonetic) existing.phonetic = cleanText(input.phonetic, 80) || undefined;
        if (input.definition) existing.definition = cleanText(input.definition) || existing.definition;
        if (input.context) existing.context = cleanText(input.context, 800) || undefined;
        if (input.category) existing.category = cleanText(input.category, 40) || DEFAULT_WORDBOOK_CATEGORY;
        scheduleSave();
        notifyWordbookChange();
        return existing;
    }
    const now = Date.now();
    const entry: WordbookEntry = {
        word,
        phonetic: cleanText(input.phonetic, 80) || undefined,
        definition: cleanText(input.definition) || "(没有保存释义)",
        context: cleanText(input.context, 800) || undefined,
        category: cleanText(input.category, 40) || DEFAULT_WORDBOOK_CATEGORY,
        addedAt: now,
        due: now,
        interval: 0,
        ease: 2.5,
        reps: 0,
        lapses: 0,
    };
    data.entries.unshift(entry);
    if (data.entries.length > MAX_ENTRIES) data.entries.length = MAX_ENTRIES;
    scheduleSave();
    notifyWordbookChange();
    return entry;
}

export function removeWordbookEntry(word: string): boolean {
    const key = normalizeWord(word).toLowerCase();
    const index = data.entries.findIndex(e => e.word.toLowerCase() === key);
    if (index < 0) return false;
    data.entries.splice(index, 1);
    scheduleSave();
    notifyWordbookChange();
    return true;
}

export function dueWordbookEntries(now = Date.now()): WordbookEntry[] {
    return getWordbookEntries().filter(e => e.due <= now);
}

export function wordbookDueCount(now = Date.now()): number {
    return data.entries.reduce((n, e) => n + (e.due <= now ? 1 : 0), 0);
}

export interface WordbookStats {
    total: number;
    words: number;
    phrases: number;
    due: number;
    reviewedToday: number;
}

function sameLocalDay(a: number, b: number): boolean {
    const da = new Date(a);
    const db = new Date(b);
    return da.getFullYear() === db.getFullYear()
        && da.getMonth() === db.getMonth()
        && da.getDate() === db.getDate();
}

export function wordbookStats(now = Date.now()): WordbookStats {
    const stats: WordbookStats = {total: 0, words: 0, phrases: 0, due: 0, reviewedToday: 0};
    for (const entry of data.entries) {
        stats.total += 1;
        if (/\s/.test(entry.word)) stats.phrases += 1;
        else stats.words += 1;
        if (entry.due <= now) stats.due += 1;
        if (entry.lastReviewed && sameLocalDay(entry.lastReviewed, now)) stats.reviewedToday += 1;
    }
    return stats;
}

/** 编辑释义/音标/语境/分类;单词本身不改名,复习进度保持不变。 */
export interface WordbookPatch {
    phonetic?: string;
    definition?: string;
    context?: string;
    category?: string;
}

export function updateWordbookEntry(word: string, patch: WordbookPatch): WordbookEntry | null {
    const entry = findWordbookEntry(word);
    if (!entry) return null;
    if (patch.phonetic !== undefined) entry.phonetic = cleanText(patch.phonetic, 80) || undefined;
    if (patch.definition !== undefined) entry.definition = cleanText(patch.definition) || "(没有保存释义)";
    if (patch.context !== undefined) entry.context = cleanText(patch.context, 800) || undefined;
    if (patch.category !== undefined) entry.category = cleanText(patch.category, 40) || DEFAULT_WORDBOOK_CATEGORY;
    scheduleSave();
    notifyWordbookChange();
    return entry;
}

/** 分类及数量统计（未分类始终在前，其余按名称排序）。 */
export function wordbookCategories(): {name: string; count: number}[] {
    const counts = new Map<string, number>();
    for (const entry of data.entries) {
        const name = entry.category || DEFAULT_WORDBOOK_CATEGORY;
        counts.set(name, (counts.get(name) || 0) + 1);
    }
    const names = Array.from(counts.keys()).sort((a, b) => {
        if (a === DEFAULT_WORDBOOK_CATEGORY) return -1;
        if (b === DEFAULT_WORDBOOK_CATEGORY) return 1;
        return a.localeCompare(b, "zh-CN");
    });
    return names.map(name => ({name, count: counts.get(name) || 0}));
}

/** 从释义文本提取词性标签（如 [noun]、n.、adj.），供生词本可视化展示。 */
export function wordbookPosTags(definition: string): string[] {
    const fullToShort: Record<string, string> = {
        noun: "n.", verb: "v.", adjective: "adj.", adverb: "adv.", preposition: "prep.",
        conjunction: "conj.", pronoun: "pron.", interjection: "interj.", determiner: "det.",
        article: "art.", auxiliary: "aux.", abbreviation: "abbr.", numeral: "num.",
    };
    const tags: string[] = [];
    const push = (raw: string) => {
        const clean = String(raw || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
        if (!clean) return;
        let tag = fullToShort[clean] || clean;
        if (!/[.]$/.test(tag) && /^[a-z]{1,6}$/.test(tag)) tag += ".";
        if (tag.length > 10) return;
        if (!tags.includes(tag)) tags.push(tag);
    };
    const text = String(definition || "");
    for (const m of text.matchAll(/\[([A-Za-z]{1,10}\.?)\]/g)) push(m[1]);
    const head = text.match(/^\s*([A-Za-z]{1,6}\.)\s+/);
    if (head) push(head[1]);
    const sep = text.match(/(?:^|[;；,，/]\s*)((?:n|v|vt|vi|adj|adv|prep|conj|pron|int|interj|det|art|aux|abbr|num)\.)\s+/gi);
    if (sep) for (const m of sep) {
        const token = m.match(/(?:n|v|vt|vi|adj|adv|prep|conj|pron|int|interj|det|art|aux|abbr|num)\./i);
        if (token) push(token[0]);
    }
    return tags.slice(0, 4);
}

export type WordbookReviewMode = "due" | "all" | "random" | "category";

export interface WordbookReviewOptions {
    category?: string;
    limit?: number;
    now?: number;
    /** 可注入洗牌函数，测试随机模式时保证可重复 */
    random?: () => number;
}

function shuffleEntries(entries: WordbookEntry[], random = Math.random): WordbookEntry[] {
    const out = entries.slice();
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.max(0, Math.min(i, Math.floor(random() * (i + 1))));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

/**
 * 生成复习队列（对应 FleurDict 闪卡复习模式）：
 * - due: 到期词（按到期时间升序）
 * - all: 全部词（按到期时间升序，可配合分类过滤）
 * - random: 全部词随机洗牌（可配合分类过滤）
 * - category: 指定分类全部词（按到期时间升序）
 */
export function wordbookReviewQueue(mode: WordbookReviewMode, opts: WordbookReviewOptions = {}): WordbookEntry[] {
    const now = typeof opts.now === "number" ? opts.now : Date.now();
    let entries = getWordbookEntries();
    const category = opts.category && opts.category !== "all" ? cleanText(opts.category, 40) : "";
    if (mode === "category") {
        const target = category || DEFAULT_WORDBOOK_CATEGORY;
        entries = entries.filter(e => (e.category || DEFAULT_WORDBOOK_CATEGORY) === target);
    } else if (category) {
        entries = entries.filter(e => (e.category || DEFAULT_WORDBOOK_CATEGORY) === category);
    }
    if (mode === "due") entries = entries.filter(e => e.due <= now).sort((a, b) => a.due - b.due);
    else if (mode === "random") entries = shuffleEntries(entries, opts.random);
    else entries = entries.sort((a, b) => a.due - b.due);
    if (typeof opts.limit === "number" && opts.limit > 0) entries = entries.slice(0, Math.floor(opts.limit));
    return entries;
}

function exportCell(raw: unknown): string {
    const text = String(raw ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
    return text || "-";
}

function formatDue(ts: number): string {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 导出 Markdown(参考 FleurDict 的生词本导出):单词/短语分表,保留音标、释义、语境与复习进度。 */
export function exportWordbookMarkdown(now = Date.now()): string {
    const entries = getWordbookEntries();
    const words = entries.filter(e => !/\s/.test(e.word));
    const phrases = entries.filter(e => /\s/.test(e.word));
    const stats = wordbookStats(now);
    const lines: string[] = [
        "# 生词本",
        "",
        `> 导出时间：${formatDue(now)} ｜ 共 ${stats.words} 个单词 / ${stats.phrases} 个短语`,
        "",
    ];
    if (words.length) {
        lines.push("## 单词", "", "| 单词 | 分类 | 音标 | 释义 | 语境 | 下次复习 | 复习次数 |", "| --- | --- | --- | --- | --- | --- | --- |");
        for (const entry of words) {
            lines.push(`| ${exportCell(entry.word)} | ${exportCell(entry.category)} | ${exportCell(entry.phonetic)} | ${exportCell(entry.definition)} | ${exportCell(entry.context)} | ${formatDue(entry.due)} | ${entry.reps} |`);
        }
        lines.push("");
    }
    if (phrases.length) {
        lines.push("## 短语", "", "| 短语 | 分类 | 释义 | 语境 | 下次复习 | 复习次数 |", "| --- | --- | --- | --- | --- | --- |");
        for (const entry of phrases) {
            lines.push(`| ${exportCell(entry.word)} | ${exportCell(entry.category)} | ${exportCell(entry.definition)} | ${exportCell(entry.context)} | ${formatDue(entry.due)} | ${entry.reps} |`);
        }
        lines.push("");
    }
    if (!entries.length) lines.push("（生词本为空）", "");
    return lines.join("\n");
}

/** SM-2:quality 0-5;1=忘记 3=模糊 5=记得。首次 1 天、第二次 6 天，之后按 ease 递增。 */
export function reviewWordbookEntry(word: string, quality: number): WordbookEntry | null {
    const entry = findWordbookEntry(word);
    if (!entry) return null;
    const q = Math.max(0, Math.min(5, Math.round(quality)));
    const now = Date.now();
    entry.lastReviewed = now;
    const easeDelta = 0.1 - (5 - q) * (0.08 + (5 - q) * 0.02);
    if (q < 3) {
        entry.reps = 0;
        entry.lapses += 1;
        entry.interval = 0;
        // 失败后 10 分钟重学，避免同一会话里立刻重复出现。
        entry.due = now + 10 * 60 * 1000;
    } else {
        entry.reps += 1;
        if (entry.reps === 1) entry.interval = 1;
        else if (entry.reps === 2) entry.interval = 6;
        else entry.interval = Math.max(1, Math.round((entry.interval || 1) * entry.ease));
        entry.due = now + entry.interval * 86400000;
    }
    // SM-2 要求无论成功或失败都按 quality 调整 ease。
    entry.ease = clampEase(entry.ease + easeDelta);
    scheduleSave();
    notifyWordbookChange();
    return entry;
}
