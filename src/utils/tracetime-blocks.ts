// 块级「最后编辑时间」（Obsidian tracetime 的移植）。
//
// 与 utils/tracetime.ts 的「文件用时统计」互补：这里按块（frontmatter / 标题 /
// 段落 / 代码块 / 引用 / 列表 / 表格）记录最后修改时间，CM6 编辑器右侧显示
// 标签（见 editor/cm6-tracetime.ts），格式按「刚刚 → 分钟 → 小时 → 今天/昨天
// → 天前 → 今年 MM-DD → 完整日期」的阶梯渲染。
//
// 时间迁移：块用「标准化文本的 FNV-1a 哈希」识别；哈希对不上时退回
// 「前 32 / 后 32 字符」指纹，仍对不上才记为当前时间。会话内保留
// hash → 时间 的历史，撤销/重做回到旧内容时能恢复原时间。
import type {Plugin} from "siyuan";

export interface TraceBlockSettings {
    enabled: boolean;
    /** 多少分钟内显示「刚刚」，0 = 关闭 */
    justNowMinutes: number;
    /** 多少分钟内显示「N 分钟前」，0 = 关闭 */
    minutesAgoLimit: number;
    /** 多少小时内显示「N 小时前」，0 = 关闭 */
    hoursAgoLimit: number;
    /** 今天显示 HH:mm */
    todayTimeOnly: boolean;
    /** 昨天显示「昨天 HH:mm」 */
    yesterdayWithTime: boolean;
    /** 多少天内显示「N 天前」，0 = 关闭 */
    daysAgoLimit: number;
    /** 今年显示 MM-DD */
    thisYearShort: boolean;
    /** 更早的块用这个格式兜底 */
    dateFormat: string;
    /** 标签字号（px） */
    fontSize: number;
    /** 紧凑：只显示圆点，悬停展开文字 */
    compact: boolean;
    /** 标签垂直位置 */
    vertical: "start" | "middle" | "end";
}

export const DEFAULT_TRACE_BLOCK_SETTINGS: TraceBlockSettings = {
    enabled: true,
    justNowMinutes: 3,
    minutesAgoLimit: 60,
    hoursAgoLimit: 24,
    todayTimeOnly: false,
    yesterdayWithTime: true,
    daysAgoLimit: 0,
    thisYearShort: false,
    dateFormat: "YYYY-MM-DD HH:mm",
    fontSize: 11,
    compact: false,
    vertical: "middle",
};

const SETTINGS_KEY = "syfe-tracetime-blocks-settings-v1";
const STORAGE_KEY = "tracetime-blocks.json";
const FLUSH_DELAY_MS = 1200;
const NOTE_DELAY_MS = 320;
const HISTORY_LIMIT = 20000;

export interface TraceBlock {
    from: number;
    to: number;
    hash: string;
    prefix: string;
    suffix: string;
    /** 最后修改时间（分钟时间戳） */
    t: number;
    /** 创建时间（分钟） */
    c: number;
}

interface SavedBlock {
    h: string;
    p: string;
    s: string;
    t: number;
    c: number;
}

interface SavedFile {
    len: number;
    blocks: SavedBlock[];
}

interface Store {
    v: 2;
    files: Record<string, SavedFile>;
    backups: Record<string, SavedBlock[]>;
}

interface RememberedBlockTime {
    t: number;
    c: number;
}

let pluginRef: any = null;
let store: Store = {v: 2, files: {}, backups: {}};
const runtime = new Map<string, TraceBlock[]>();
const history = new Map<string, RememberedBlockTime>();
const pending = new Map<string, string>();
let noteTimer = 0;
let flushTimer = 0;

// ===== 设置 =====

function num(v: any, fallback: number, min = 0, max = 100000): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

export function normalizeTraceBlockSettings(raw: any): TraceBlockSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
        enabled: src.enabled !== false,
        justNowMinutes: num(src.justNowMinutes, DEFAULT_TRACE_BLOCK_SETTINGS.justNowMinutes),
        minutesAgoLimit: num(src.minutesAgoLimit, DEFAULT_TRACE_BLOCK_SETTINGS.minutesAgoLimit),
        hoursAgoLimit: num(src.hoursAgoLimit, DEFAULT_TRACE_BLOCK_SETTINGS.hoursAgoLimit),
        todayTimeOnly: src.todayTimeOnly === true,
        yesterdayWithTime: src.yesterdayWithTime !== false,
        daysAgoLimit: num(src.daysAgoLimit, DEFAULT_TRACE_BLOCK_SETTINGS.daysAgoLimit),
        thisYearShort: src.thisYearShort === true,
        dateFormat: typeof src.dateFormat === "string" && src.dateFormat.trim()
            ? src.dateFormat.trim()
            : DEFAULT_TRACE_BLOCK_SETTINGS.dateFormat,
        fontSize: num(src.fontSize, DEFAULT_TRACE_BLOCK_SETTINGS.fontSize, 8, 24),
        compact: src.compact === true,
        vertical: src.vertical === "start" || src.vertical === "end" ? src.vertical : "middle",
    };
}

export function getTraceBlockSettings(): TraceBlockSettings {
    try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        return normalizeTraceBlockSettings(raw ? JSON.parse(raw) : null);
    } catch {
        return {...DEFAULT_TRACE_BLOCK_SETTINGS};
    }
}

export function saveTraceBlockSettings(next: TraceBlockSettings): TraceBlockSettings {
    const normalized = normalizeTraceBlockSettings(next);
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(normalized));
    } catch {
        // 隐私模式/容量不足时不阻断
    }
    return normalized;
}

// ===== 块解析 =====

const FENCE_RE = /^(```|~~~)/;
const HEADING_RE = /^#{1,6}\s/;
const HR_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const LIST_ANY_RE = /^\s*(?:[-*+]|\d{1,9}[.)])\s/;
const CALLOUT_RE = /^>\s*\[![^\]]+\]/;

type BlockKind = "frontmatter" | "heading" | "paragraph" | "code" | "quote" | "list" | "table" | "callout" | "hr";

function normalizeBlockText(text: string): string {
    return text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map(line => line.replace(/\s+$/g, ""))
        .join("\n")
        .trim();
}

function hashText(text: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(16)}-${text.length.toString(36)}`;
}

export function nowMinutes(): number {
    return Math.floor(Date.now() / 60000);
}

interface RawBlock {
    from: number;
    to: number;
    hash: string;
    prefix: string;
    suffix: string;
}

/** 行级块解析：空行分块，代码围栏可跨空行，frontmatter 只在文档开头。 */
export function parseMarkdownBlocks(text: string): RawBlock[] {
    const src = text.replace(/\r\n?/g, "\n");
    const lines = src.split("\n");
    const starts: number[] = new Array(lines.length + 1);
    starts[0] = 0;
    for (let k = 0; k < lines.length; k++) starts[k + 1] = starts[k] + lines[k].length + 1;
    const textEnd = src.length;
    const blocks: RawBlock[] = [];
    const push = (startIdx: number, endIdx: number, _kind: BlockKind) => {
        const from = starts[startIdx];
        const to = Math.min(starts[endIdx] - 1, textEnd);
        if (to <= from) return;
        const normalized = normalizeBlockText(lines.slice(startIdx, endIdx).join("\n"));
        if (!normalized) return;
        blocks.push({
            from,
            to,
            hash: hashText(normalized),
            prefix: normalized.slice(0, 32),
            suffix: normalized.slice(-32),
        });
    };

    let i = 0;
    if (lines.length && lines[0].trim() === "---") {
        let j = 1;
        while (j < lines.length && lines[j].trim() !== "---" && lines[j].trim() !== "...") j++;
        if (j < lines.length) {
            push(0, j + 1, "frontmatter");
            i = j + 1;
        }
    }
    while (i < lines.length) {
        if (!lines[i].trim()) {
            i++;
            continue;
        }
        const s = i;
        const trimmed = lines[i].trimStart();
        let kind: BlockKind = "paragraph";
        if (FENCE_RE.test(trimmed)) {
            const fence = trimmed.slice(0, 3);
            i++;
            while (i < lines.length && !lines[i].trimStart().startsWith(fence)) i++;
            if (i < lines.length) i++;
            kind = "code";
        } else if (HEADING_RE.test(trimmed)) {
            i++;
            kind = "heading";
        } else if (HR_RE.test(lines[i])) {
            i++;
            kind = "hr";
        } else if (CALLOUT_RE.test(trimmed) || trimmed.startsWith(">")) {
            kind = CALLOUT_RE.test(trimmed) ? "callout" : "quote";
            i++;
            while (i < lines.length && lines[i].trim() && !FENCE_RE.test(lines[i].trimStart()) && !HEADING_RE.test(lines[i].trimStart())) i++;
        } else if (LIST_ANY_RE.test(lines[i])) {
            // 每个列表项单独成块（对齐上游 Logseq md 粒度）：
            // 遇到下一个列表标记（含缩进子项）立即断开；缩进续行/缩进代码/缩进引用归属当前项。
            kind = "list";
            i++;
            while (i < lines.length && lines[i].trim() && !LIST_ANY_RE.test(lines[i])) {
                const t = lines[i].trimStart();
                const atColumn0 = !/^\s/.test(lines[i]);
                if (atColumn0 && (FENCE_RE.test(t) || HEADING_RE.test(t) || HR_RE.test(lines[i]) || t.startsWith(">") || t.startsWith("|"))) break;
                i++;
            }
        } else if (trimmed.startsWith("|")) {
            kind = "table";
            i++;
            while (i < lines.length && lines[i].trimStart().startsWith("|")) i++;
        } else {
            i++;
            while (i < lines.length && lines[i].trim()) {
                const t = lines[i].trimStart();
                if (FENCE_RE.test(t) || HEADING_RE.test(t) || HR_RE.test(lines[i]) || LIST_ANY_RE.test(lines[i])) break;
                i++;
            }
        }
        push(s, i, kind);
    }
    return blocks;
}

// ===== 时间迁移 =====

function remember(hash: string, t: number, c: number): void {
    if (history.size >= HISTORY_LIMIT) history.clear();
    history.set(hash, {t, c});
}

function prevFromSaved(saved: SavedBlock[] | undefined): SavedBlock[] {
    return Array.isArray(saved) ? saved : [];
}

/**
 * 把新解析的块与上一版对齐：
 * 1) 同 hash 直接沿用（撤销/重做也命中 history）；
 * 2) hash 不中时用 prefix+suffix 指纹；
 * 3) 都不中视为新块，记当前时间。
 */
function reconcile(prev: SavedBlock[], raw: RawBlock[], now: number): TraceBlock[] {
    const used = new Array(prev.length).fill(false);
    const out: TraceBlock[] = [];
    for (const block of raw) {
        let t: number | null = null;
        let c: number | null = null;
        for (let i = 0; i < prev.length; i++) {
            if (used[i] || prev[i].h !== block.hash) continue;
            used[i] = true;
            t = prev[i].t;
            c = prev[i].c;
            break;
        }
        if (t === null) {
            // 撤销/重做或内容恢复：先命中历史里的旧 hash，避免被指纹分支误判为新编辑。
            const remembered = history.get(block.hash);
            if (remembered) {
                t = remembered.t;
                c = remembered.c;
            }
        }
        if (t === null) {
            for (let i = 0; i < prev.length; i++) {
                if (used[i]) continue;
                if (prev[i].p === block.prefix && prev[i].s === block.suffix) {
                    used[i] = true;
                    // 指纹相同但全文 hash 变了 = 这个块被改过：创建时间沿用，
                    // 最后编辑时间刷新；同时记住旧 hash 的两个时间，撤销后能还原。
                    remember(prev[i].h, prev[i].t, prev[i].c);
                    t = now;
                    c = prev[i].c;
                    break;
                }
            }
        }
        if (t === null) {
            t = now;
            c = now;
        }
        out.push({
            from: block.from,
            to: block.to,
            hash: block.hash,
            prefix: block.prefix,
            suffix: block.suffix,
            t,
            c: c === null ? t : c,
        });
    }
    for (const block of out) remember(block.hash, block.t, block.c);
    return out;
}

function savedOf(blocks: TraceBlock[]): SavedBlock[] {
    return blocks.map(b => ({h: b.hash, p: b.prefix, s: b.suffix, t: b.t, c: b.c}));
}

function recompute(path: string, text: string): void {
    const now = nowMinutes();
    const prevSaved = store.files[path]?.blocks || [];
    const prevRuntime = runtime.get(path);
    // 运行时块信息（含 from/to）优先，持久化记录只有指纹
    const prev: SavedBlock[] = prevRuntime
        ? prevRuntime.map(b => ({h: b.hash, p: b.prefix, s: b.suffix, t: b.t, c: b.c}))
        : prevFromSaved(prevSaved);
    runtime.set(path, reconcile(prev, parseMarkdownBlocks(text), now));
    scheduleFlush();
    // 解析完成后再通知显示层重绘（编辑时 updateListener 早于本函数）
    try {
        window.dispatchEvent(new CustomEvent("syfe-tracetime-refresh"));
    } catch {
        // 非浏览器环境忽略
    }
}

function scheduleFlush(): void {
    if (flushTimer) window.clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => void flushTracetimeBlocks(), FLUSH_DELAY_MS);
}

// ===== 对外 API =====

export async function initTracetimeBlocks(plugin: Plugin): Promise<void> {
    pluginRef = plugin;
    store = {v: 2, files: {}, backups: {}};
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (src && typeof src === "object") {
            const legacy = Number((src as any).v || 1) < 2;
            const readBlocks = (list: any): SavedBlock[] => {
                const clean = prevFromSaved(list).filter(b => b && typeof b.h === "string");
                return clean.map(b => {
                    const t = Number(b.t) || 0;
                    const c = Number(b.c) || 0;
                    // v1 的字段语义相反（t=创建时间，c=最后修改时间）：迁移时交换。
                    return legacy
                        ? {...b, t: c || t, c: t || c}
                        : {...b, t: t || c, c: c || t};
                });
            };
            for (const [path, file] of Object.entries(src.files || {})) {
                const blocks = readBlocks((file as any)?.blocks);
                if (!path || !blocks.length) continue;
                store.files[path] = {len: Number((file as any)?.len) || 0, blocks};
            }
            for (const [path, blocks] of Object.entries(src.backups || {})) {
                const clean = readBlocks(blocks);
                if (path && clean.length) store.backups[path] = clean;
            }
        }
    } catch {
        store = {v: 2, files: {}, backups: {}};
    }
    for (const [path, file] of Object.entries(store.files)) {
        for (const b of file.blocks) remember(b.h, b.t, b.c);
    }
}

export async function flushTracetimeBlocks(): Promise<void> {
    if (flushTimer) {
        window.clearTimeout(flushTimer);
        flushTimer = 0;
    }
    if (!pluginRef) return;
    for (const [path, blocks] of runtime) {
        const prev = store.files[path];
        if (prev) store.backups[path] = prev.blocks;
        store.files[path] = {len: blocks.length ? blocks[blocks.length - 1].to : 0, blocks: savedOf(blocks)};
    }
    try {
        await pluginRef.saveData(STORAGE_KEY, store);
    } catch {
        // 落盘失败不阻断编辑；下次变更会重试
    }
}

/** 打开文件时建立索引（没有索引才解析，避免重复计算）。 */
export function ensureTracetimeBlocks(path: string, text: string): void {
    if (!path || runtime.has(path)) return;
    recompute(path, text);
}

/** 编辑变更入口：合并短时间内的连续输入后全文重解析（块数通常远小于 1000）。 */
export function noteTracetimeDoc(path: string, text: string): void {
    if (!path) return;
    pending.set(path, text);
    if (noteTimer) window.clearTimeout(noteTimer);
    noteTimer = window.setTimeout(() => {
        noteTimer = 0;
        for (const [p, t] of pending) recompute(p, t);
        pending.clear();
    }, NOTE_DELAY_MS);
}

export function getTracetimeBlocks(path: string): TraceBlock[] {
    return runtime.get(path) || [];
}

/** 用上一代备份回滚块时间；返回是否命中备份。 */
export function restoreTracetimeBackup(path: string, text: string): boolean {
    const backup = store.backups[path];
    if (!backup || !backup.length) return false;
    const now = nowMinutes();
    runtime.set(path, reconcile(backup, parseMarkdownBlocks(text), now));
    scheduleFlush();
    return true;
}

/** 丢弃某文件的块索引，下一次打开时重建。 */
export function reindexTracetime(path: string, text: string): void {
    runtime.delete(path);
    recompute(path, text);
}

export async function clearTracetimeBlocks(): Promise<void> {
    runtime.clear();
    store = {v: 2, files: {}, backups: {}};
    history.clear();
    pending.clear();
    if (pluginRef) await pluginRef.saveData(STORAGE_KEY, store);
}

// ===== 格式 =====

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

export function renderTraceDateFormat(format: string, d: Date): string {
    const tokens: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: pad2(d.getFullYear() % 100),
        MM: pad2(d.getMonth() + 1),
        M: String(d.getMonth() + 1),
        DD: pad2(d.getDate()),
        D: String(d.getDate()),
        HH: pad2(d.getHours()),
        mm: pad2(d.getMinutes()),
        W: String(Math.ceil(d.getDate() / 7)),
    };
    return format.replace(/YYYY|YY|MM|M|DD|D|HH|mm|W/g, t => tokens[t]);
}

function daySerial(d: Date): number {
    return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86400000);
}

export function formatTraceBlockTime(minutes: number, settings: TraceBlockSettings, now: Date = new Date()): string {
    const d = new Date(minutes * 60000);
    const diffMin = Math.max(0, Math.floor((now.getTime() - d.getTime()) / 60000));
    if (settings.justNowMinutes > 0 && diffMin < settings.justNowMinutes) return "刚刚";
    if (settings.minutesAgoLimit > 0 && diffMin < settings.minutesAgoLimit) return `${diffMin} 分钟前`;
    const diffHours = Math.floor(diffMin / 60);
    if (settings.hoursAgoLimit > 0 && diffHours >= 1 && diffHours < settings.hoursAgoLimit) return `${diffHours} 小时前`;
    const dayDiff = daySerial(now) - daySerial(d);
    if (settings.todayTimeOnly && dayDiff === 0) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (settings.yesterdayWithTime && dayDiff === 1) return `昨天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (settings.daysAgoLimit > 0 && dayDiff >= 1 && dayDiff <= settings.daysAgoLimit) return `${dayDiff} 天前`;
    if (settings.thisYearShort && d.getFullYear() === now.getFullYear()) return renderTraceDateFormat("MM-DD", d);
    return renderTraceDateFormat(settings.dateFormat || "YYYY-MM-DD HH:mm", d);
}