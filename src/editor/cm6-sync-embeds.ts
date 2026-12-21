// CM6 同步嵌入块（按功能移植 Obsidian sync-embeds）
//
// 语法：一个语言名为 sync 的围栏代码块，块内每行写一个 Obsidian 嵌入：
//
//   ```sync
//   ![[Note A]]
//   ![[folder/Note B#Heading|别名]]
//   ![[Daily/{{date:YYYY-MM-DD}}|今日]]
//   ![[Note|别名{height:300px,callout:true,collapse:true,title:false}]]
//   ```
//
// 与旧的最小只读版相比，本实现补齐了：
// - 嵌入卡片内直接编辑并防抖写回目标文件（按“原文前缀/正文/后缀”切片，只改正文区）
// - 整篇 / `#标题` / 多级 `#H2#H3` / `#^块引用` 定位；标题区间保护、保留 frontmatter
// - 动态路径 `{{date:FORMAT}}`、`{{date±N[dwmy]:FORMAT}}`、`{{time:FORMAT}}`、`{{title}}`
// - 单项选项 `height/maxHeight/collapse/callout/title` 与全局默认值
// - 编辑/预览切换（Vditor 渲染）、刷新、外部变更轮询、冲突检测（不直接覆盖磁盘新内容）
// - Callout 样式、可折叠标题、属性默认折叠
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import Vditor from "vditor";
import {readDir, readTextFile, writeFile} from "../api/file";
import {resolveWikilink} from "../utils/wikilink";
import {findBacklinksCached} from "../utils/backlink";
import {basename, dirname, extname, joinPath} from "../utils/path";
import {VDITOR_CDN, ensureVditorCSS} from "../utils/vditor-assets";

const SYNC_FENCE = /^\s*```\s*sync\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;
const EMBED_LINE = /^!\[\[([^\]]+)\]\]\s*$/;
const MAX_EMBED_CHARS = 1_000_000;

// 同一目标文件可能被同块/多块里的多个嵌入同时写回；串行化读写避免并发写互相截断/覆盖，
// 串行后后到的卡片能读到前一张卡片写入的磁盘内容，再按标题段做安全合并或报冲突。
const fileSaveChains = new Map<string, Promise<unknown>>();

function withFileSaveLock<T>(path: string, task: () => Promise<T>): Promise<T> {
    const prev = fileSaveChains.get(path) || Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    fileSaveChains.set(path, tail);
    void tail.then(() => {
        if (fileSaveChains.get(path) === tail) fileSaveChains.delete(path);
    });
    return run;
}

export interface SyncEmbedSettings {
    /** 卡片内是否允许直接编辑（阅读态仍强制只读预览） */
    editable: boolean;
    /** 普通嵌入是否显示内联标题 */
    showTitle: boolean;
    /** 默认 Callout 样式（吸顶标题 + 折叠按钮） */
    callout: boolean;
    /** 整篇嵌入时默认折叠 YAML 属性 */
    collapseProperties: boolean;
    /** 全局默认高度（auto / 300px / 500px / 70vh 等） */
    height: string;
    /** 全局最大高度（如 360px / 70vh / none） */
    maxHeight: string;
    /** 多个嵌入之间的间距（如 16px） */
    gap: string;
    /** 轮询目标文件变化并刷新未编辑的嵌入 */
    autoRefresh: boolean;
    /** 聚焦嵌入卡片时显示描边 */
    showFocusHighlight: boolean;
    /** 标题层级被阻止时显示提示 */
    showHeaderHints: boolean;
    /** 懒加载提前量（如 0px / 100px / 200px / 500px） */
    lazyLoadThreshold: string;
    /** 在嵌入编辑框内拦截 Markdown 格式快捷键（Ctrl/Cmd+B/I/K/` 与 Alt+2..6 标题） */
    enableCommandInterception: boolean;
    /** 隐藏整篇嵌入底部的关联提及列表 */
    hideLinkedMentions: boolean;
    /** 调试日志（控制台输出同步嵌入操作） */
    debugMode: boolean;
}

export const DEFAULT_SYNC_EMBED_SETTINGS: SyncEmbedSettings = {
    editable: true,
    showTitle: true,
    callout: false,
    collapseProperties: true,
    height: "auto",
    maxHeight: "360px",
    gap: "16px",
    autoRefresh: true,
    showFocusHighlight: true,
    showHeaderHints: true,
    lazyLoadThreshold: "100px",
    enableCommandInterception: true,
    hideLinkedMentions: true,
    debugMode: false,
};

type EmbedOptionValue = string | boolean;
type EmbedOptions = Record<string, EmbedOptionValue>;

interface ParsedEmbed {
    /** 原始目标（未展开动态日期） */
    rawTarget: string;
    /** 展开动态日期后的目标（仍在 # 前） */
    target: string;
    section: string;
    alias: string;
    options: EmbedOptions;
}

interface SyncBlock {
    from: number;
    to: number;
    source: string;
}

interface EmbedSlice {
    kind: "whole" | "heading" | "block";
    /** 编辑器里展示/编辑的正文（整篇时不含 frontmatter） */
    body: string;
    properties: string;
    /** 原文结构，用于把新正文拼回完整文件 */
    fullText: string;
    /** kind=heading 时被嵌入标题本身的层级（正文内标题必须更深） */
    headingLevel?: number;
    compose: (newBody: string) => string;
}

function clampCssSize(raw: string | undefined, fallback: string): string {
    const s = String(raw ?? "").trim();
    if (!s) return fallback;
    if (s === "auto" || s === "none") return s;
    if (/^\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%)?$/i.test(s)) return s;
    return fallback;
}

/** 解析懒加载提前量（px，允许 0），非法值回退 100px。 */
export function parseLazyLoadThreshold(raw: string | undefined): number {
    const s = String(raw ?? "").trim();
    const m = /^(\d+(?:\.\d+)?)px$/i.exec(s);
    if (!m) return 100;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return 100;
    return Math.max(0, Math.min(5000, Math.round(n)));
}

/** 标题段嵌入正文里出现 <= 父标题层级的标题行时，返回首个违规行号（1 起）；用于阻止层级破坏。 */
export function findSectionHeadingViolation(text: string, rootLevel: number): number | null {
    const lines = String(text ?? "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)(#{1,6})(?=\s|$)/.exec(lines[i]);
        if (m && m[2].length <= rootLevel) return i + 1;
    }
    return null;
}

export interface TextEditResult {
    value: string;
    start: number;
    end: number;
    changed: boolean;
}

/** 与 sync-embeds 的 toggleMarkdownFormatting 一致：去包裹 / 包选区 / 插入成对标记并把光标放在中间。 */
export function toggleMarkdownWrap(value: string, start: number, end: number, marker: string): TextEditResult {
    const src = String(value ?? "");
    const a = Math.max(0, Math.min(start, end, src.length));
    const b = Math.max(0, Math.min(Math.max(start, end), src.length));
    const selection = src.slice(a, b);
    const len = marker.length;
    if (selection && selection.startsWith(marker) && selection.endsWith(marker) && selection.length >= len * 2) {
        const inner = selection.slice(len, selection.length - len);
        return {
            value: src.slice(0, a) + inner + src.slice(b),
            start: a,
            end: a + inner.length,
            changed: true,
        };
    }
    if (selection) {
        return {
            value: src.slice(0, a) + marker + selection + marker + src.slice(b),
            start: a + len,
            end: a + len + selection.length,
            changed: true,
        };
    }
    return {
        value: src.slice(0, a) + marker + marker + src.slice(b),
        start: a + len,
        end: a + len,
        changed: true,
    };
}

/** 在文本框中插入 [[wikilink]]（有选区包住选区，无选区插入 [[]] 并把光标放到中间）。 */
export function insertWikilinkAtSelection(value: string, start: number, end: number): TextEditResult {
    const src = String(value ?? "");
    const a = Math.max(0, Math.min(start, end, src.length));
    const b = Math.max(0, Math.min(Math.max(start, end), src.length));
    const selection = src.slice(a, b);
    const inner = `[[${selection}]]`;
    const next = src.slice(0, a) + inner + src.slice(b);
    const cursorStart = selection ? a + 2 : a + 2;
    const cursorEnd = selection ? a + 2 + selection.length : a + 2;
    return {value: next, start: cursorStart, end: cursorEnd, changed: true};
}

export interface HeadingToggleResult extends TextEditResult {
    blocked?: boolean;
}

/** 标题快捷命令（Alt+2..6）：选中行统一切换/改级；标题段嵌入中禁止 <= 父标题层级的标题。 */
export function toggleHeadingLines(
    value: string,
    start: number,
    end: number,
    level: number,
    rootLevel?: number | null,
): HeadingToggleResult {
    const src = String(value ?? "");
    const lvl = Math.max(1, Math.min(6, Math.round(level)));
    const a = Math.max(0, Math.min(start, end, src.length));
    const b = Math.max(0, Math.min(Math.max(start, end), src.length));
    if (rootLevel != null && lvl <= rootLevel) {
        return {value: src, start: a, end: b, changed: false, blocked: true};
    }
    const eol = src.includes("\r\n") ? "\r\n" : "\n";
    const lines = src.split(/\r?\n/);
    const starts: number[] = [];
    let offset = 0;
    for (const line of lines) {
        starts.push(offset);
        offset += line.length + eol.length;
    }
    const locate = (pos: number): {line: number; col: number} => {
        let line = 0;
        while (line + 1 < starts.length && starts[line + 1] <= pos) line++;
        return {line, col: Math.min(pos - starts[line], lines[line].length)};
    };
    const p1 = locate(a);
    const p2 = locate(b);
    const from = p1.line;
    const to = p2.line;
    const oldLines = [...lines];
    const prefixMap = new Map<number, {oldPrefix: number; newPrefix: number; oldLen: number; newLen: number}>();
    for (let i = from; i <= to; i++) {
        const line = lines[i];
        const m = /^(\s*)(#{1,6})(?=\s|$)\s*/.exec(line);
        let nextLine: string;
        let oldPrefix = 0;
        let newPrefix = 0;
        if (m) {
            const indent = m[1];
            const cur = m[2].length;
            const rest = line.slice(m[0].length);
            oldPrefix = m[0].length;
            if (cur === lvl) {
                nextLine = indent + rest;
            } else {
                nextLine = indent + "#".repeat(lvl) + " " + rest;
            }
            newPrefix = nextLine.length - rest.length;
        } else {
            nextLine = "#".repeat(lvl) + " " + line;
            oldPrefix = 0;
            newPrefix = lvl + 1;
        }
        lines[i] = nextLine;
        prefixMap.set(i, {oldPrefix, newPrefix, oldLen: oldLines[i].length, newLen: nextLine.length});
    }
    const nextValue = lines.join(eol);
    if (nextValue === src) return {value: src, start: a, end: b, changed: false};
    const mapPosition = (p: {line: number; col: number}): number => {
        const info = prefixMap.get(p.line);
        let col = p.col;
        if (info) {
            if (col <= info.oldPrefix) col = info.newPrefix;
            else col = info.newPrefix + (col - info.oldPrefix);
            col = Math.max(0, Math.min(info.newLen, col));
        }
        // 行号结构不变，重新计算新文本中的行起点
        let newStart = 0;
        for (let i = 0; i < p.line; i++) newStart += lines[i].length + eol.length;
        return newStart + col;
    };
    return {value: nextValue, start: mapPosition(p1), end: mapPosition(p2), changed: true};
}

function scanSyncBlocks(state: EditorState): SyncBlock[] {
    const out: SyncBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        if (!SYNC_FENCE.test(doc.line(n).text)) continue;
        const start = n;
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            if (CLOSE_FENCE.test(text)) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;
        out.push({
            from: doc.line(start).from,
            to: doc.line(end).to,
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function parseOptions(raw: string): EmbedOptions {
    const out: EmbedOptions = {};
    for (const pair of raw.split(",")) {
        const idx = pair.indexOf(":");
        if (idx < 0) continue;
        const key = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        if (!key) continue;
        if (val === "true") out[key] = true;
        else if (val === "false") out[key] = false;
        else out[key] = val;
    }
    return out;
}

/** 解析 `![[target|alias{...}]]`；选项写在 `]]` 前的 `{...}` 内（与上游一致）。 */
export function parseEmbedLine(line: string, resolvePath?: (link: string) => string): ParsedEmbed | null {
    const trimmed = line.trim();
    const m = EMBED_LINE.exec(trimmed);
    if (!m) return null;
    let inner = m[1].trim();
    let options: EmbedOptions = {};
    const optMatch = /\{([^{}]*)\}\s*$/.exec(inner);
    if (optMatch) {
        options = parseOptions(optMatch[1]);
        inner = inner.slice(0, optMatch.index).trim();
    }
    const pipe = inner.lastIndexOf("|");
    let rawTarget = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
    const alias = (pipe >= 0 ? inner.slice(pipe + 1) : "").trim();
    if (!rawTarget) return null;
    if (resolvePath) rawTarget = resolvePath(rawTarget);
    const hash = rawTarget.indexOf("#");
    const target = (hash >= 0 ? rawTarget.slice(0, hash) : rawTarget).trim();
    const section = hash >= 0 ? rawTarget.slice(hash + 1).trim() : "";
    return {rawTarget, target, section, alias, options};
}

function stripFrontmatter(text: string): string {
    if (!/^---\r?\n/.test(text)) return text;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return text;
    const after = text.indexOf("\n", end + 4);
    return after >= 0 ? text.slice(after + 1) : "";
}

function isMissingFilePayload(text: string): boolean {
    const t = text.trim();
    if (!t.startsWith("{") || !/"code"\s*:/.test(t)) return false;
    try {
        const body = JSON.parse(t);
        return typeof body?.code === "number" && body.code !== 0;
    } catch {
        return false;
    }
}

function themeMode(): "dark" | "light" {
    return document.documentElement.classList.contains("theme-dark") ? "dark" : "light";
}

const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad2(n: number, len = 2): string {
    return String(Math.abs(n)).padStart(len, "0");
}

/** 常用 moment.js 标记的轻量格式化（离线环境不依赖 moment）。 */
export function formatMomentDate(date: Date, format: string): string {
    return format.replace(
        /YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|dd|d|HH|H|hh|h|mm|m|ss|s|SSS|A|a|X|x|Z|ZZ/g,
        (token) => {
            const h24 = date.getHours();
            const h12 = h24 % 12 || 12;
            switch (token) {
                case "YYYY": return String(date.getFullYear());
                case "YY": return String(date.getFullYear()).slice(-2);
                case "MMMM": return MONTHS_LONG[date.getMonth()];
                case "MMM": return MONTHS_SHORT[date.getMonth()];
                case "MM": return pad2(date.getMonth() + 1);
                case "M": return String(date.getMonth() + 1);
                case "DD": return pad2(date.getDate());
                case "D": return String(date.getDate());
                case "dddd": return DAYS_LONG[date.getDay()];
                case "ddd": return DAYS_SHORT[date.getDay()];
                case "dd": return DAYS_SHORT[date.getDay()].slice(0, 2);
                case "d": return String(date.getDay());
                case "HH": return pad2(h24);
                case "H": return String(h24);
                case "hh": return pad2(h12);
                case "h": return String(h12);
                case "mm": return pad2(date.getMinutes());
                case "m": return String(date.getMinutes());
                case "ss": return pad2(date.getSeconds());
                case "s": return String(date.getSeconds());
                case "SSS": return pad2(date.getMilliseconds(), 3);
                case "A": return h24 < 12 ? "AM" : "PM";
                case "a": return h24 < 12 ? "am" : "pm";
                case "X": return String(Math.floor(date.getTime() / 1000));
                case "x": return String(date.getTime());
                case "Z": return offsetToken(date, false);
                case "ZZ": return offsetToken(date, true);
                default: return token;
            }
        },
    );
}

function offsetToken(date: Date, compact: boolean): string {
    const mins = -date.getTimezoneOffset();
    const sign = mins >= 0 ? "+" : "-";
    const abs = Math.abs(mins);
    return `${sign}${pad2(Math.floor(abs / 60))}${compact ? "" : ":"}${pad2(abs % 60)}`;
}

function applyDateOffset(base: Date, amount: number, unit: string): Date {
    const d = new Date(base.getTime());
    if (unit === "d") d.setDate(d.getDate() + amount);
    else if (unit === "w") d.setDate(d.getDate() + amount * 7);
    else if (unit === "m") d.setMonth(d.getMonth() + amount);
    else if (unit === "y") d.setFullYear(d.getFullYear() + amount);
    return d;
}

/** 展开 sync 嵌入目标里的动态路径。 */
export function resolveDynamicPath(linkPath: string, currentPath: string, now = new Date()): string {
    let out = linkPath;
    out = out.replace(/\{\{date([+-]\d+)([dwmy]):([^}]+)\}\}/g, (_m, off: string, unit: string, fmt: string) => {
        try {
            const n = parseInt(off, 10);
            if (!isFinite(n) || !/[dwmy]/.test(unit)) return _m;
            return formatMomentDate(applyDateOffset(now, n, unit), fmt);
        } catch {
            return _m;
        }
    });
    out = out.replace(/\{\{date:([^}]+)\}\}/g, (_m, fmt: string) => formatMomentDate(now, fmt));
    out = out.replace(/\{\{time:([^}]+)\}\}/g, (_m, fmt: string) => formatMomentDate(now, fmt));
    out = out.replace(/\{\{time\}\}/g, () => formatMomentDate(now, "HH:mm"));
    out = out.replace(/\{\{date\}\}/g, () => formatMomentDate(now, "YYYY-MM-DD"));
    out = out.replace(/\{\{title\}\}/g, () => {
        const b = basename(currentPath || "");
        const e = extname(b);
        return e ? b.slice(0, -e.length) : b;
    });
    return out;
}

async function directFileExists(path: string): Promise<boolean> {
    try {
        const entries = await readDir(dirname(path));
        if (!Array.isArray(entries)) return false;
        const name = basename(path);
        return entries.some(e => !e.isDir && e.name === name);
    } catch {
        return false;
    }
}

/** 把 ![[目标]] 解析成实际可读路径；优先当前目录同名文件，裸名回退到全库索引。 */
async function resolveEmbedPath(target: string, fromPath: string): Promise<string | null> {
    const core = target.split("#")[0].trim();
    if (!core) return null;
    const addExt = (p: string) => (/\.[A-Za-z0-9]+$/.test(p) ? p : `${p}.md`);
    // 同目录直接命中（![[Note]] 最常见的写法），避免首次打开嵌入先触发全库索引扫描
    if (!core.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(core)) {
        const direct = addExt(joinPath(dirname(fromPath), core));
        if (await directFileExists(direct)) return direct;
    }
    const resolved = await resolveWikilink(core, dirname(fromPath));
    let path = resolved?.path || "";
    if (!path) {
        const guess = core.startsWith("/") ? core : joinPath(dirname(fromPath), core);
        path = addExt(guess);
    } else {
        path = addExt(path);
    }
    return path || null;
}

interface HeadingInfo {
    line: number;
    level: number;
    text: string;
}

function scanHeadings(lines: string[]): HeadingInfo[] {
    const out: HeadingInfo[] = [];
    let fenceChar = "";
    let fenceLen = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fm) {
            const ch = fm[1][0];
            if (!fenceChar) {
                fenceChar = ch;
                fenceLen = fm[1].length;
            } else if (ch === fenceChar && fm[1].length >= fenceLen) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar) continue;
        const hm = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (!hm) continue;
        out.push({line: i, level: hm[1].length, text: hm[2].trim()});
    }
    return out;
}

function eolOf(text: string): string {
    return text.includes("\r\n") ? "\r\n" : "\n";
}

function findHeadingBounds(lines: string[], headings: HeadingInfo[], section: string): {heading: HeadingInfo; contentStart: number; contentEnd: number} | null {
    const tokens = section.split("#").map(s => s.trim()).filter(Boolean);
    if (!tokens.length) return null;
    let prevLevel = 0;
    let cursor = 0;
    let heading: HeadingInfo | null = null;
    for (const token of tokens) {
        const wanted = token.toLowerCase();
        const found = headings.find(h => h.line >= cursor && h.level > prevLevel && h.text.toLowerCase() === wanted);
        if (!found) return null;
        heading = found;
        prevLevel = found.level;
        cursor = found.line + 1;
    }
    if (!heading) return null;
    const next = headings.find(h => h.line > heading!.line && h.level <= heading!.level);
    let end = next ? next.line : lines.length;
    while (end > heading.line + 1 && lines[end - 1].trim() === "") end--;
    return {heading, contentStart: heading.line + 1, contentEnd: end};
}

function findBlockBounds(lines: string[], blockId: string): {contentStart: number; contentEnd: number; markerInline: boolean; markerLine: number} | null {
    const id = blockId.replace(/^\^/, "").trim();
    if (!id) return null;
    const re = new RegExp(`(?:^|\\s)\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
    let fenceChar = "";
    let found = -1;
    for (let i = 0; i < lines.length; i++) {
        const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]);
        if (fm) {
            const ch = fm[1][0];
            if (!fenceChar) fenceChar = ch;
            else if (ch === fenceChar) fenceChar = "";
            continue;
        }
        if (fenceChar) continue;
        if (re.test(lines[i])) {
            found = i;
            break;
        }
    }
    if (found < 0) return null;
    let start = found;
    while (start > 0 && lines[start - 1].trim() !== "" && !/^\s{0,3}#{1,6}\s+/.test(lines[start - 1])) start--;
    let end = found + 1;
    while (end < lines.length && lines[end].trim() !== "" && !/^\s{0,3}#{1,6}\s+/.test(lines[end])) end++;
    const ownLine = new RegExp(`^\\s*\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`).test(lines[found]);
    if (ownLine) {
        // 块标记单独成行：正文是上方段落，保留标记行作为后缀
        return {contentStart: start, contentEnd: found, markerInline: false, markerLine: found};
    }
    return {contentStart: start, contentEnd: end, markerInline: true, markerLine: found};
}

function buildEmbedSlice(fullText: string, section: string): EmbedSlice | string {
    const eol = eolOf(fullText);
    if (!section) {
        const fm = /^(---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$))/.exec(fullText);
        if (fm) {
            return {
                kind: "whole",
                body: fullText.slice(fm[0].length),
                properties: fm[1],
                fullText,
                compose: (newBody) => fm[1] + newBody,
            };
        }
        return {
            kind: "whole",
            body: fullText,
            properties: "",
            fullText,
            compose: (newBody) => newBody,
        };
    }
    const lines = fullText.split(/\r?\n/);
    if (section.startsWith("^")) {
        const bounds = findBlockBounds(lines, section);
        if (!bounds) return `未找到块引用：#${section}`;
        const id = section.replace(/^\^/, "").trim();
        const bodyLines = lines.slice(bounds.contentStart, bounds.contentEnd);
        if (bounds.markerInline && bodyLines.length) {
            const last = bodyLines.length - 1;
            bodyLines[last] = bodyLines[last].replace(new RegExp(`\\s*\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`), "");
        }
        const markerSuffix = bounds.markerInline ? ` ^${id}` : "";
        const body = bodyLines.join(eol);
        const before = lines.slice(0, bounds.contentStart);
        const after = lines.slice(bounds.markerInline ? bounds.contentEnd : bounds.markerLine + 1);
        const markerLine = bounds.markerInline ? "" : lines[bounds.markerLine];
        return {
            kind: "block",
            body,
            properties: "",
            fullText,
            compose: (newBody) => {
                const nextBody = newBody.split(/\r?\n/);
                if (bounds.markerInline) {
                    if (nextBody.length) nextBody[nextBody.length - 1] += markerSuffix;
                    return [...before, ...nextBody, ...after].join(eol);
                }
                return [...before, ...nextBody, markerLine, ...after].join(eol);
            },
        };
    }
    const headings = scanHeadings(lines);
    const bounds = findHeadingBounds(lines, headings, section);
    if (!bounds) return `未找到标题：#${section}`;
    const before = lines.slice(0, bounds.contentStart);
    const after = lines.slice(bounds.contentEnd);
    return {
        kind: "heading",
        body: lines.slice(bounds.contentStart, bounds.contentEnd).join(eol),
        properties: "",
        fullText,
        headingLevel: bounds.heading.level,
        compose: (newBody) => [...before, ...newBody.split(/\r?\n/), ...after].join(eol),
    };
}

class SyncEmbedCard {
    readonly card: HTMLElement;
    private readonly head: HTMLElement;
    private readonly label: HTMLElement;
    private readonly actions: HTMLElement;
    private readonly statusEl: HTMLElement;
    private readonly propsEl: HTMLDetailsElement;
    private readonly bodyEl: HTMLElement;
    private readonly conflictEl: HTMLElement;
    private readonly editorWrap: HTMLElement;
    private readonly previewEl: HTMLDivElement;
    private textarea: HTMLTextAreaElement | null = null;
    private mentionsEl: HTMLElement | null = null;
    private placeholderEl: HTMLElement | null = null;
    private lazyObserver: IntersectionObserver | null = null;
    private contentStarted = false;
    private sectionHeadingLevel: number | null = null;
    private lastValidBody = "";

    private path = "";
    private fullText = "";
    private baseDiskText = "";
    private lastSavedFull = "";
    private baseBody = "";
    private slice: EmbedSlice | null = null;
    private mode: "edit" | "preview" = "preview";
    private dirty = false;
    private destroyed = false;
    private saveTimer = 0;
    private saveInFlight: Promise<void> | null = null;
    private readonly allowEdit: boolean;
    private readonly cardSettings: SyncEmbedSettings;
    private readonly callout: boolean;
    private readonly showTitle: boolean;

    constructor(
        private readonly parent: HTMLElement,
        private readonly embed: ParsedEmbed,
        private readonly rawLine: string,
        private readonly currentPath: string,
        private readonly settings: SyncEmbedSettings,
        private readonly editable: boolean,
        private readonly view: EditorView,
        private readonly onOpenEmbed?: (path: string) => void,
    ) {
        this.allowEdit = editable && settings.editable;
        const optCallout = this.embed.options.callout;
        const optTitle = this.embed.options.title;
        this.callout = typeof optCallout === "boolean" ? optCallout : settings.callout;
        this.showTitle = this.callout || (typeof optTitle === "boolean" ? optTitle : settings.showTitle);
        this.cardSettings = settings;

        this.card = document.createElement("section");
        this.card.className = "syfe-sync-embed" + (this.callout ? " is-callout-style" : "");
        const height = clampCssSize(this.embed.options.height as string | undefined, settings.height);
        const maxHeight = clampCssSize(this.embed.options.maxHeight as string | undefined, settings.maxHeight);
        this.card.style.setProperty("--syfe-sync-height", height);
        this.card.style.setProperty("--syfe-sync-max-height", maxHeight);
        if (this.embed.options.collapse === true) this.card.classList.add("is-collapsed");
        if (settings.showFocusHighlight) {
            this.card.addEventListener("focusin", () => this.card.classList.add("is-focused"));
            this.card.addEventListener("focusout", (e) => {
                const next = e.relatedTarget as Node | null;
                if (!next || !this.card.contains(next)) this.card.classList.remove("is-focused");
            });
        }

        this.head = document.createElement("div");
        this.head.className = "syfe-sync-embed__head";
        this.label = document.createElement("span");
        this.label.className = "syfe-sync-embed__label";
        this.label.textContent = this.embed.alias || this.embed.rawTarget || this.rawLine;
        this.label.hidden = !this.showTitle;
        this.head.appendChild(this.label);

        this.actions = document.createElement("span");
        this.actions.className = "syfe-sync-embed__actions";
        this.head.appendChild(this.actions);

        this.statusEl = document.createElement("span");
        this.statusEl.className = "syfe-sync-embed__status";
        this.head.appendChild(this.statusEl);

        if (this.callout) {
            const fold = document.createElement("button");
            fold.type = "button";
            fold.className = "syfe-sync-embed__fold";
            fold.textContent = "▾";
            fold.title = "折叠/展开";
            fold.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.card.classList.toggle("is-collapsed");
            });
            this.head.insertBefore(fold, this.label);
            this.head.addEventListener("click", (e) => {
                const t = e.target as HTMLElement | null;
                if (t?.closest("a,button,textarea,input")) return;
                this.card.classList.toggle("is-collapsed");
            });
        }

        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-sync-embed__open";
        open.textContent = "打开";
        open.title = "用插件页签打开";
        open.addEventListener("mousedown", (e) => e.preventDefault());
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (this.onOpenEmbed && this.path) this.onOpenEmbed(this.path);
        });
        this.actions.appendChild(open);

        const refresh = document.createElement("button");
        refresh.type = "button";
        refresh.className = "syfe-sync-embed__refresh";
        refresh.textContent = "刷新";
        refresh.title = "从磁盘重新读取";
        refresh.addEventListener("mousedown", (e) => e.preventDefault());
        refresh.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            void this.refreshFromDisk();
        });
        this.actions.appendChild(refresh);

        this.bodyEl = document.createElement("div");
        this.bodyEl.className = "syfe-sync-embed__body";

        this.propsEl = document.createElement("details");
        this.propsEl.className = "syfe-sync-embed__props";
        this.propsEl.hidden = true;

        this.editorWrap = document.createElement("div");
        this.editorWrap.className = "syfe-sync-embed__editor-wrap";

        this.previewEl = document.createElement("div");
        this.previewEl.className = "syfe-sync-embed__preview vditor-reset";
        this.previewEl.hidden = true;

        this.conflictEl = document.createElement("div");
        this.conflictEl.className = "syfe-sync-embed__conflict";
        this.conflictEl.hidden = true;

        this.parent.appendChild(this.card);
    }

    async mount(): Promise<void> {
        this.card.appendChild(this.head);
        this.card.appendChild(this.bodyEl);
        this.bodyEl.appendChild(this.propsEl);
        this.bodyEl.appendChild(this.editorWrap);
        this.bodyEl.appendChild(this.previewEl);
        this.bodyEl.appendChild(this.conflictEl);
        this.mentionsEl = document.createElement("div");
        this.mentionsEl.className = "syfe-sync-embed__mentions";
        this.mentionsEl.hidden = true;
        this.bodyEl.appendChild(this.mentionsEl);
        this.label.textContent = "加载中…";

        // 事件隔离：按钮/输入框不让 CM6 把选区拉进围栏；textarea 保留默认编辑行为
        this.card.addEventListener("mousedown", (e) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest("textarea, input, select, a, button")) {
                e.stopPropagation();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
        });
        this.card.addEventListener("click", (e) => e.stopPropagation());
        this.card.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Escape") (e.target as HTMLElement | null)?.blur?.();
        });
        this.card.addEventListener("wheel", (e) => e.stopPropagation(), {passive: true});

        // 等待一帧让 CM6 把卡片插入文档并完成布局，再按 lazyLoadThreshold 决定是否延后加载
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        if (this.destroyed) return;
        const threshold = parseLazyLoadThreshold(this.cardSettings.lazyLoadThreshold);
        if (typeof IntersectionObserver !== "undefined" && !this.isWithinLazyViewport(threshold)) {
            this.showPlaceholder();
            this.observeLazy(threshold);
            return;
        }
        await this.mountContent();
    }

    private isWithinLazyViewport(threshold: number): boolean {
        if (!this.card.isConnected) return true;
        const rect = this.card.getBoundingClientRect();
        if (!rect.width && !rect.height) return true;
        const viewport = window.innerHeight || document.documentElement.clientHeight || 0;
        return rect.bottom >= -threshold && rect.top <= viewport + threshold;
    }

    private showPlaceholder(): void {
        if (this.placeholderEl) return;
        this.placeholderEl = document.createElement("div");
        this.placeholderEl.className = "syfe-sync-embed__placeholder";
        this.placeholderEl.textContent = "滚动到附近时加载同步嵌入…";
        this.bodyEl.appendChild(this.placeholderEl);
        this.label.textContent = this.embed.alias || this.embed.rawTarget || this.rawLine;
    }

    private observeLazy(threshold: number): void {
        if (this.lazyObserver) return;
        try {
            this.lazyObserver = new IntersectionObserver((entries) => {
                if (entries.some((e) => e.isIntersecting)) {
                    this.disconnectLazy();
                    void this.enterLazyContent();
                }
            }, {rootMargin: `${threshold}px 0px`});
            this.lazyObserver.observe(this.card);
        } catch {
            this.disconnectLazy();
            void this.enterLazyContent();
        }
    }

    private disconnectLazy(): void {
        try {
            this.lazyObserver?.disconnect();
        } catch {
            // ignore
        }
        this.lazyObserver = null;
    }

    private async enterLazyContent(): Promise<void> {
        if (this.destroyed || this.contentStarted) return;
        this.placeholderEl?.remove();
        this.placeholderEl = null;
        this.label.textContent = "加载中…";
        await this.mountContent();
    }

    private async mountContent(): Promise<void> {
        if (this.destroyed || this.contentStarted) return;
        this.contentStarted = true;
        this.debug("mount", this.embed.rawTarget);
        const rawTarget = this.embed.target;
        if (!rawTarget) {
            this.showError(`无法解析嵌入目标：${this.rawLine}`);
            return;
        }
        const path = await resolveEmbedPath(rawTarget, this.currentPath);
        if (!path) {
            this.showError(`无法解析嵌入目标：${this.embed.rawTarget}`);
            return;
        }
        this.path = path;
        if (path === this.currentPath) {
            this.showError("不能递归嵌入当前笔记自身");
            return;
        }
        this.label.textContent = this.embed.alias
            || (this.embed.section ? `${basename(path)} › ${this.embed.section}` : basename(path));
        this.label.title = path + (this.embed.section ? `#${this.embed.section}` : "");
        await this.loadFromDisk(false);
    }

    private debug(...args: unknown[]): void {
        if (this.cardSettings.debugMode) {
            try {
                console.debug("[Sync Embeds]", ...args);
            } catch {
                // ignore
            }
        }
    }

    private showError(message: string): void {
        this.editorWrap.querySelectorAll(".syfe-sync-embed__error").forEach(el => el.remove());
        if (this.textarea) this.textarea.hidden = true;
        this.previewEl.hidden = true;
        this.editorWrap.hidden = false;
        const err = document.createElement("div");
        err.className = "syfe-sync-embed__error";
        err.textContent = message;
        this.editorWrap.appendChild(err);
        this.statusEl.textContent = "";
        this.statusEl.className = "syfe-sync-embed__status";
        this.view.requestMeasure();
    }

    private clearError(): void {
        this.editorWrap.querySelectorAll(".syfe-sync-embed__error").forEach(el => el.remove());
        if (this.textarea) this.textarea.hidden = this.mode === "preview";
    }

    private setStatus(text: string, kind: "ok" | "warn" | "error" | "" = ""): void {
        this.statusEl.textContent = text;
        this.statusEl.title = text;
        this.statusEl.className = "syfe-sync-embed__status" + (kind ? ` is-${kind}` : "");
    }

    private async readDisk(): Promise<string> {
        const text = await readTextFile(this.path);
        if (isMissingFilePayload(text)) throw new Error("文件不存在或无法读取");
        return text;
    }

    private async loadFromDisk(force: boolean): Promise<void> {
        try {
            this.debug("load", this.path, force ? "force" : "");
            const text = await this.readDisk();
            if (text.length > MAX_EMBED_CHARS) {
                this.showError(`内容过长（${text.length} 字符），超过嵌入编辑上限`);
                return;
            }
            if (!force && this.dirty && text !== this.baseDiskText && text !== this.lastSavedFull) {
                this.showConflict();
                return;
            }
            this.baseDiskText = text;
            this.lastSavedFull = text;
            this.fullText = text;
            this.dirty = false;
            this.conflictEl.hidden = true;
            this.applySlice(text);
        } catch (e) {
            this.showError(`读取失败：${(e as Error)?.message || e}`);
        }
    }

    private applySlice(fullText: string): void {
        const res = buildEmbedSlice(fullText, this.embed.section);
        if (typeof res === "string") {
            this.showError(res);
            return;
        }
        this.slice = res;
        this.baseBody = res.body;
        this.lastValidBody = res.body;
        this.sectionHeadingLevel = res.kind === "heading" ? (res.headingLevel ?? null) : null;
        this.editorWrap.hidden = false;
        this.clearError();
        this.renderProperties(res.properties);
        if (this.allowEdit) {
            if (!this.textarea) {
                this.textarea = document.createElement("textarea");
                this.textarea.className = "syfe-sync-embed__editor";
                this.textarea.spellcheck = false;
                this.textarea.setAttribute("aria-label", "同步嵌入正文编辑");
                this.textarea.addEventListener("input", () => this.handleTextareaInput());
                this.textarea.addEventListener("mousedown", (e) => e.stopPropagation());
                this.textarea.addEventListener("keydown", (e) => this.handleTextareaKeydown(e));
                this.textarea.addEventListener("wheel", (e) => e.stopPropagation(), {passive: true});
                this.editorWrap.appendChild(this.textarea);
            }
            this.textarea.value = res.body;
            this.textarea.hidden = this.mode === "preview";
            if (!this.actions.querySelector(".syfe-sync-embed__mode")) {
                const modeBtn = document.createElement("button");
                modeBtn.type = "button";
                modeBtn.className = "syfe-sync-embed__mode";
                modeBtn.addEventListener("mousedown", (e) => e.preventDefault());
                modeBtn.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.setMode(this.mode === "edit" ? "preview" : "edit");
                });
                this.actions.insertBefore(modeBtn, this.actions.firstChild);
            }
        }
        this.setMode(this.allowEdit ? "edit" : "preview");
        this.setStatus("已同步", "ok");
        this.view.requestMeasure();
    }

    private handleTextareaInput(): void {
        const ta = this.textarea;
        if (!ta || this.destroyed) return;
        const next = ta.value;
        if (this.sectionHeadingLevel != null) {
            const badLine = findSectionHeadingViolation(next, this.sectionHeadingLevel);
            if (badLine != null) {
                const selStart = ta.selectionStart;
                const selEnd = ta.selectionEnd;
                const prev = this.lastValidBody;
                ta.value = prev;
                try {
                    ta.setSelectionRange(Math.min(selStart, prev.length), Math.min(selEnd, prev.length));
                } catch {
                    // ignore selection errors
                }
                const root = this.sectionHeadingLevel;
                if (this.cardSettings.showHeaderHints) {
                    const levels = Array.from({length: 6 - root}, (_, i) => `H${root + 1 + i}`).join("/");
                    this.setStatus(`第 ${badLine} 行标题层级不能高于 H${root}（可用 ${levels}，Alt+2..6）`, "warn");
                } else {
                    this.setStatus("标题层级已阻止", "warn");
                }
                return;
            }
        }
        this.lastValidBody = next;
        this.dirty = true;
        this.setStatus("未保存", "warn");
        this.scheduleSave();
    }

    private handleTextareaKeydown(e: KeyboardEvent): void {
        e.stopPropagation();
        if (e.isComposing || !this.cardSettings.enableCommandInterception) return;
        if (e.altKey && !e.ctrlKey && !e.metaKey && /^[2-6]$/.test(e.key)) {
            e.preventDefault();
            this.toggleHeading(Number(e.key));
            return;
        }
        const mod = e.ctrlKey || e.metaKey;
        if (!mod || e.altKey || e.shiftKey) return;
        const key = e.key.toLowerCase();
        if (key === "b") {
            e.preventDefault();
            this.formatSelection("**");
        } else if (key === "i") {
            e.preventDefault();
            this.formatSelection("*");
        } else if (key === "k") {
            e.preventDefault();
            this.insertWikilink();
        } else if (e.key === "`") {
            e.preventDefault();
            this.formatSelection("`");
        }
    }

    private applyTextEdit(edit: TextEditResult): void {
        const ta = this.textarea;
        if (!ta || !edit.changed) return;
        ta.value = edit.value;
        try {
            ta.setSelectionRange(edit.start, edit.end);
        } catch {
            // ignore selection errors
        }
        this.handleTextareaInput();
    }

    private formatSelection(marker: string): void {
        const ta = this.textarea;
        if (!ta) return;
        this.applyTextEdit(toggleMarkdownWrap(ta.value, ta.selectionStart, ta.selectionEnd, marker));
    }

    private insertWikilink(): void {
        const ta = this.textarea;
        if (!ta) return;
        this.applyTextEdit(insertWikilinkAtSelection(ta.value, ta.selectionStart, ta.selectionEnd));
    }

    private toggleHeading(level: number): void {
        const ta = this.textarea;
        if (!ta) return;
        const root = this.sectionHeadingLevel;
        if (root != null && level <= root) {
            if (this.cardSettings.showHeaderHints) {
                const levels = Array.from({length: 6 - root}, (_, i) => `H${root + 1 + i}`);
                this.setStatus(`H${level} 不能用于 H${root} 标题段，可用：${levels.join("/")}（Alt+${levels.map(s => s.slice(1)).join("/+")}）`, "warn");
            } else {
                this.setStatus("标题层级已阻止", "warn");
            }
            return;
        }
        const edit = toggleHeadingLines(ta.value, ta.selectionStart, ta.selectionEnd, level, root);
        if (edit.blocked) return;
        this.applyTextEdit(edit);
    }

    private renderProperties(properties: string): void {
        this.propsEl.hidden = true;
        if (!properties) return;
        this.propsEl.hidden = false;
        this.propsEl.open = !this.cardSettings.collapseProperties;
        this.propsEl.innerHTML = "";
        const summary = document.createElement("summary");
        summary.textContent = "属性";
        const pre = document.createElement("pre");
        pre.textContent = properties.trimEnd();
        this.propsEl.appendChild(summary);
        this.propsEl.appendChild(pre);
    }

    private currentBody(): string {
        if (this.textarea && this.allowEdit) return this.textarea.value;
        return this.slice?.body ?? "";
    }

    private setMode(mode: "edit" | "preview"): void {
        if (!this.allowEdit) mode = "preview";
        const wantPreview = mode === "preview";
        const canEdit = !!this.textarea && this.allowEdit;
        if (wantPreview) {
            this.mode = "preview";
            if (this.textarea) this.textarea.hidden = true;
            this.previewEl.hidden = false;
            void this.renderPreview();
        } else if (canEdit) {
            this.mode = "edit";
            this.previewEl.hidden = true;
            if (this.textarea) {
                this.textarea.hidden = false;
                this.autoSizeTextarea();
            }
        } else {
            this.mode = "preview";
            this.previewEl.hidden = false;
            void this.renderPreview();
        }
        const btn = this.actions.querySelector<HTMLButtonElement>(".syfe-sync-embed__mode");
        if (btn) btn.textContent = this.mode === "edit" ? "预览" : "编辑";
    }

    private autoSizeTextarea(): void {
        // 高度交给 CSS min-height/max-height 与 resizable；这里只保证不出现内部双滚动条
        if (this.textarea) this.textarea.style.height = "";
    }

    private async renderPreview(): Promise<void> {
        if (!this.previewEl || !this.slice) return;
        const body = this.currentBody();
        const token = ++this.previewToken;
        this.previewEl.innerHTML = "";
        if (!body.trim()) {
            this.previewEl.textContent = "（空）";
            void this.renderMentions(token);
            return;
        }
        try {
            ensureVditorCSS();
            await Vditor.preview(this.previewEl, body, {
                mode: themeMode(),
                cdn: VDITOR_CDN,
                theme: {current: themeMode(), path: `${VDITOR_CDN}/dist/css/content-theme`},
            });
            if (token !== this.previewToken || this.destroyed) return;
            this.previewEl.querySelectorAll("a").forEach((a) => {
                a.setAttribute("target", "_blank");
                a.setAttribute("rel", "noreferrer");
            });
        } catch (e) {
            if (token === this.previewToken) this.previewEl.textContent = `预览失败：${(e as Error)?.message || e}`;
        } finally {
            if (!this.destroyed && this.card.isConnected) this.view.requestMeasure();
        }
        void this.renderMentions(token);
    }

    private async renderMentions(token: number): Promise<void> {
        const host = this.mentionsEl;
        if (!host) return;
        host.hidden = true;
        host.innerHTML = "";
        if (this.cardSettings.hideLinkedMentions || !this.slice || this.slice.kind !== "whole" || !this.path) return;
        try {
            const items = await findBacklinksCached(this.path);
            this.debug("mentions", this.path, items.length);
            if (token !== this.previewToken || this.destroyed) return;
            const shown = items
                .filter(it => !(it.kind === "md-file" && it.sourcePath === this.path))
                .slice(0, 30);
            if (!shown.length) return;
            host.hidden = false;
            const title = document.createElement("div");
            title.className = "syfe-sync-embed__mentions-title";
            title.textContent = `关联提及（${shown.length}）`;
            host.appendChild(title);
            const list = document.createElement("div");
            list.className = "syfe-sync-embed__mentions-list";
            for (const it of shown) {
                const row = document.createElement("button");
                row.type = "button";
                row.className = "syfe-sync-embed__mention";
                const target = it.kind === "md-file" ? it.sourcePath : (it.docPath || it.title);
                row.textContent = `${it.title || it.sourcePath}${it.lineNo ? `:${it.lineNo}` : ""}`;
                row.title = it.snippet || target;
                row.addEventListener("mousedown", (e) => e.preventDefault());
                row.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (target && this.onOpenEmbed) this.onOpenEmbed(target);
                });
                list.appendChild(row);
            }
            host.appendChild(list);
        } catch (e) {
            // 反向链接扫描失败不影响嵌入预览
            this.debug("mentions failed", this.path, (e as Error)?.message || String(e));
        }
    }
    private previewToken = 0;

    private scheduleSave(): void {
        if (this.saveTimer) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = 0;
            void this.saveNow(false);
        }, 500);
    }

    private async saveNow(force: boolean): Promise<void> {
        if (!this.slice || !this.allowEdit) return;
        if (this.saveInFlight) {
            await this.saveInFlight;
            if (this.dirty) return this.saveNow(force);
            return;
        }
        let retry = false;
        this.saveInFlight = (async () => {
            this.setStatus("保存中…");
            try {
                await withFileSaveLock(this.path, async () => {
                    const baseKind = this.slice!.kind;
                    const body = this.currentBody();
                    const disk = await this.readDisk();
                    let baseSlice = this.slice!;
                    let mergedFresh = false;
                    if (!force && disk !== this.baseDiskText && disk !== this.lastSavedFull) {
                        // 同目标的其他标题段可能刚保存过：仅当本段磁盘正文未变时按新全文重放本段编辑，
                        // 否则视为外部修改了同一段，给出冲突而不是覆盖。
                        if (baseKind === "heading" || baseKind === "block") {
                            const fresh = buildEmbedSlice(disk, this.embed.section);
                            if (typeof fresh !== "string" && fresh.body === this.baseBody) {
                                baseSlice = fresh;
                                mergedFresh = true;
                            } else {
                                this.showConflict();
                                return;
                            }
                        } else {
                            this.showConflict();
                            return;
                        }
                    }
                    const nextFull = baseSlice.compose(body);
                    if (nextFull !== disk) {
                        this.debug("save", this.path, body.length);
                        await writeFile(this.path, nextFull);
                    }
                    this.baseDiskText = nextFull;
                    this.lastSavedFull = nextFull;
                    this.fullText = nextFull;
                    const updatedSlice = buildEmbedSlice(nextFull, this.embed.section);
                    if (typeof updatedSlice !== "string") this.slice = updatedSlice;
                    this.baseBody = body;
                    const changedDuring = this.currentBody() !== body;
                    this.dirty = changedDuring;
                    retry = changedDuring;
                    if (!changedDuring) {
                        const now = new Date();
                        this.setStatus(`已保存 ${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`, "ok");
                    } else {
                        this.setStatus("未保存", "warn");
                    }
                    if (mergedFresh) this.conflictEl.hidden = true;
                });
            } catch (e) {
                this.setStatus(`保存失败：${(e as Error)?.message || e}`, "error");
            }
        })();
        try {
            await this.saveInFlight;
        } finally {
            this.saveInFlight = null;
        }
        if (retry && this.conflictEl.hidden) this.scheduleSave();
    }

    private showConflict(): void {
        this.conflictEl.hidden = false;
        this.conflictEl.innerHTML = "";
        const msg = document.createElement("span");
        msg.textContent = "磁盘内容已被外部修改，未覆盖：";
        const loadBtn = document.createElement("button");
        loadBtn.type = "button";
        loadBtn.textContent = "载入磁盘版本";
        loadBtn.addEventListener("click", () => void this.loadFromDisk(true));
        const overBtn = document.createElement("button");
        overBtn.type = "button";
        overBtn.textContent = "强制覆盖";
        overBtn.addEventListener("click", () => {
            this.conflictEl.hidden = true;
            void this.saveNow(true);
        });
        this.conflictEl.append(msg, loadBtn, overBtn);
        this.setStatus("检测到磁盘变更", "warn");
    }

    async refreshFromDisk(): Promise<void> {
        if (!this.path) {
            if (this.placeholderEl && !this.contentStarted) {
                this.disconnectLazy();
                await this.enterLazyContent();
            }
            return;
        }
        if (this.saveTimer) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = 0;
        }
        if (this.dirty) {
            // 刷新前先尝试保存当前编辑；冲突或保存失败时停止，避免用旧磁盘覆盖未保存内容
            await this.saveNow(false);
            if (!this.conflictEl.hidden || this.dirty) return;
        }
        await this.loadFromDisk(false);
    }

    async poll(): Promise<void> {
        if (this.destroyed || !this.path || !this.slice || !this.cardSettings.autoRefresh) return;
        if (!this.card.isConnected) return;
        if (this.dirty || document.activeElement === this.textarea) return;
        try {
            const disk = await this.readDisk();
            if (disk === this.baseDiskText || disk === this.lastSavedFull) return;
            this.baseDiskText = disk;
            this.lastSavedFull = disk;
            this.fullText = disk;
            const res = buildEmbedSlice(disk, this.embed.section);
            if (typeof res === "string") {
                this.showError(res);
                return;
            }
            this.slice = res;
            this.baseBody = res.body;
            this.lastValidBody = res.body;
            this.sectionHeadingLevel = res.kind === "heading" ? (res.headingLevel ?? null) : null;
            this.clearError();
            this.renderProperties(res.properties);
            if (this.textarea) this.textarea.value = res.body;
            if (this.mode === "preview") void this.renderPreview();
            this.setStatus("已同步外部修改", "ok");
        } catch {
            // 轮询失败静默，不打断当前编辑
        }
    }

    destroy(): void {
        this.destroyed = true;
        this.previewToken++;
        this.disconnectLazy();
        if (this.saveTimer) window.clearTimeout(this.saveTimer);
        this.saveTimer = 0;
    }
}

class SyncEmbedBlockWidget extends WidgetType {
    private readonly settings: SyncEmbedSettings;

    constructor(
        readonly source: string,
        readonly currentPath: string,
        settings: Partial<SyncEmbedSettings> | undefined,
        readonly canEdit: boolean,
        readonly onOpenEmbed?: (path: string) => void,
    ) {
        super();
        this.settings = {...DEFAULT_SYNC_EMBED_SETTINGS, ...(settings || {})};
        this.settings.height = clampCssSize(this.settings.height, DEFAULT_SYNC_EMBED_SETTINGS.height);
        this.settings.maxHeight = clampCssSize(this.settings.maxHeight, DEFAULT_SYNC_EMBED_SETTINGS.maxHeight);
        this.settings.gap = clampCssSize(this.settings.gap, DEFAULT_SYNC_EMBED_SETTINGS.gap);
        this.settings.lazyLoadThreshold = `${parseLazyLoadThreshold(this.settings.lazyLoadThreshold)}px`;
        this.settings.showFocusHighlight = this.settings.showFocusHighlight !== false;
        this.settings.showHeaderHints = this.settings.showHeaderHints !== false;
        this.settings.enableCommandInterception = this.settings.enableCommandInterception !== false;
        this.settings.hideLinkedMentions = this.settings.hideLinkedMentions !== false;
        this.settings.debugMode = this.settings.debugMode === true;
    }

    eq(other: SyncEmbedBlockWidget): boolean {
        return other.source === this.source
            && other.currentPath === this.currentPath
            && other.canEdit === this.canEdit
            && JSON.stringify(other.settings) === JSON.stringify(this.settings);
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-sync-embeds";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", "同步嵌入");
        wrap.style.setProperty("--syfe-sync-height", this.settings.height);
        wrap.style.setProperty("--syfe-sync-gap", this.settings.gap);
        wrap.style.setProperty("--syfe-sync-max-height", this.settings.maxHeight);

        const controllers: SyncEmbedCard[] = [];
        const refreshAllCards = async (): Promise<void> => {
            for (const c of controllers) await c.refreshFromDisk();
        };

        const head = document.createElement("div");
        head.className = "syfe-sync-embeds__head";
        const title = document.createElement("span");
        title.className = "syfe-sync-embeds__title";
        title.textContent = "同步嵌入";
        head.appendChild(title);

        const refreshAll = document.createElement("button");
        refreshAll.type = "button";
        refreshAll.className = "syfe-sync-embeds__refresh";
        refreshAll.textContent = "刷新全部";
        refreshAll.title = "重新读取所有嵌入目标";
        refreshAll.addEventListener("mousedown", (e) => e.preventDefault());
        refreshAll.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            void refreshAllCards();
        });
        head.appendChild(refreshAll);
        wrap.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-sync-embeds__body";
        body.textContent = "正在加载…";
        wrap.appendChild(body);

        wrap.addEventListener("mousedown", (e) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest("textarea, input, select, a, button")) {
                e.stopPropagation();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
        });

        const refreshEvent = () => void refreshAllCards();
        window.addEventListener("syfe:refresh-sync-embeds", refreshEvent);

        let pollTimer = 0;
        if (this.settings.autoRefresh) {
            pollTimer = window.setInterval(() => {
                if (!wrap.isConnected) return;
                for (const c of controllers) void c.poll();
            }, 3000);
        }
        (wrap as any).__syfeSyncCleanup = () => {
            window.removeEventListener("syfe:refresh-sync-embeds", refreshEvent);
            if (pollTimer) window.clearInterval(pollTimer);
            for (const c of controllers) c.destroy();
        };

        void this.render(body, view, controllers).then(() => view.requestMeasure());
        return wrap;
    }

    private async render(body: HTMLElement, view: EditorView, controllers: SyncEmbedCard[]): Promise<void> {
        if (this.settings.debugMode) {
            try {
                console.debug("[Sync Embeds] render", this.currentPath, this.source.split(/\r?\n/).length);
            } catch {
                // ignore
            }
        }
        const resolvedDate = new Date();
        const embeds: Array<{parsed: ParsedEmbed; raw: string}> = [];
        for (const line of this.source.split(/\r?\n/)) {
            const parsed = parseEmbedLine(line, (link) => resolveDynamicPath(link, this.currentPath, resolvedDate));
            if (parsed) embeds.push({parsed, raw: line.trim()});
        }
        if (!embeds.length) {
            body.textContent = "sync 块里没有 ![[...]] 引用";
            return;
        }
        body.innerHTML = "";
        const allowEdit = this.canEdit && this.settings.editable;
        const cards = embeds.map(({parsed, raw}) => new SyncEmbedCard(
            body, parsed, raw, this.currentPath, this.settings, allowEdit, view, this.onOpenEmbed,
        ));
        controllers.push(...cards);
        await Promise.all(cards.map(c => c.mount()));
        if (!body.children.length) body.textContent = "没有可显示的嵌入";
    }

    destroy(dom: HTMLElement): void {
        try {
            const cleanup = (dom as any).__syfeSyncCleanup;
            if (typeof cleanup === "function") cleanup();
            delete (dom as any).__syfeSyncCleanup;
        } catch {
            // ignore cleanup errors
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(
    state: EditorState,
    currentPath: string,
    opts: {settings?: Partial<SyncEmbedSettings>; editable?: boolean; onOpenEmbed?: (path: string) => void},
): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    const editable = !state.readOnly && opts.editable !== false;
    for (const block of scanSyncBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new SyncEmbedBlockWidget(
                block.source,
                currentPath,
                opts.settings,
                editable,
                opts.onOpenEmbed,
            ),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export interface Cm6SyncEmbedsOptions {
    currentPath: string;
    settings?: Partial<SyncEmbedSettings>;
    onOpenEmbed?: (path: string) => void;
}

/** 生成插入命令用的 sync 代码块模板（不依赖编辑器/文件系统）。
 *  返回值里保留宿主 insertMarkdownIntoVisibleTab 的光标标记（\uE000SYFE_CURSOR\uE000），
 *  由宿主插入时移除并把光标放到标记处。 */
export function buildSyncEmbedSnippet(kind: "single" | "multi" | "date", selection = ""): string {
    const marker = "\uE000SYFE_CURSOR\uE000";
    if (kind === "multi") {
        return "```sync\n![[Note 1]]\n![[Note 2]]\n```" + marker;
    }
    if (kind === "date") {
        return "```sync\n![[Daily/{{date:YYYY-MM-DD}}|今日]]\n```" + marker;
    }
    const target = selection.trim().replace(/\r?\n+/g, " ").trim() || "Note Name";
    return "```sync\n![[" + target + "]]\n```" + marker;
}

/** 通知当前页面所有同步嵌入卡片从磁盘刷新。 */
export function requestSyncEmbedsRefresh(): number {
    const count = document.querySelectorAll(".syfe-sync-embed").length;
    window.dispatchEvent(new CustomEvent("syfe:refresh-sync-embeds"));
    return count;
}

/** 两态（live / reading）都能挂；没有 sync 块时只是一个空的 StateField。 */
export function cm6SyncEmbeds(opts: Cm6SyncEmbedsOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts.currentPath, {
            settings: opts.settings,
            editable: !state.readOnly,
            onOpenEmbed: opts.onOpenEmbed,
        }),
        update: (value, tr) => {
            if (tr.docChanged) {
                return buildDecorations(tr.state, opts.currentPath, {
                    settings: opts.settings,
                    editable: !tr.state.readOnly,
                    onOpenEmbed: opts.onOpenEmbed,
                });
            }
            if (tr.startState.readOnly !== tr.state.readOnly) {
                return buildDecorations(tr.state, opts.currentPath, {
                    settings: opts.settings,
                    editable: !tr.state.readOnly,
                    onOpenEmbed: opts.onOpenEmbed,
                });
            }
            return value.map(tr.changes);
        },
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}