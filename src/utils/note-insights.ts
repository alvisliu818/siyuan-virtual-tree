// 笔记速览（从 obsidian-my-obsidian 的 note-insights 模块迁移）。
//
// 不依赖渲染 DOM，直接按行解析 Markdown 源码：高亮、加粗、代码块、引述、
// 标签。纯函数，便于全库扫描与单测。
export type InsightKind = "highlight" | "bold" | "code" | "quote" | "tag";

export const INSIGHT_KINDS: InsightKind[] = ["highlight", "bold", "code", "quote", "tag"];

export const INSIGHT_LABELS: Record<InsightKind, string> = {
    highlight: "高亮",
    bold: "加粗",
    code: "代码",
    quote: "引述",
    tag: "标签",
};

export interface InsightItem {
    id: string;
    kind: InsightKind;
    raw: string;
    text: string;
    /** 1-based 行号 */
    line: number;
    endLine: number;
    heading: string;
    language?: string;
    tags?: string[];
}

export interface InsightParseResult {
    items: InsightItem[];
    counts: Record<InsightKind, number>;
    frontmatterTags: string[];
}

export interface InsightParseOptions {
    includeFrontmatterTags?: boolean;
    tagLineText?: boolean;
}

export type InsightScope = "current" | "folder" | "vault";
export type InsightKindFilter = "all" | InsightKind;

export interface NoteInsightsSettings {
    /** 打开面板时默认范围 */
    defaultScope: InsightScope;
    /** 打开面板时默认分类 */
    defaultKind: InsightKindFilter;
    /** 当前活动文件或正文变化时自动刷新速览 */
    autoFollow: boolean;
    /** 把 frontmatter 的 tags 展示为属性标签并纳入标签统计 */
    includeFrontmatterTags: boolean;
    /** 「当前文件夹」是否扫描子文件夹 */
    folderRecursive: boolean;
    /** 标签条目显示整行原文（false 时只显示 #tag） */
    tagLineText: boolean;
    /** 代码块预览行数（3–80） */
    codePreviewLines: number;
    /** 全库 / 文件夹扫描的最大文件数（20–5000） */
    maxFiles: number;
    /** 每种类型最多收录的条目数（20–5000） */
    maxItemsPerKind: number;
}

export function defaultNoteInsightsSettings(): NoteInsightsSettings {
    return {
        defaultScope: "current",
        defaultKind: "all",
        autoFollow: true,
        includeFrontmatterTags: true,
        folderRecursive: false,
        tagLineText: true,
        codePreviewLines: 12,
        maxFiles: 300,
        maxItemsPerKind: 400,
    };
}

function clampInt(raw: any, min: number, max: number, fallback: number): number {
    const n = typeof raw === "number" ? raw : parseInt(String(raw ?? ""), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeNoteInsightsSettings(raw: any): NoteInsightsSettings {
    const def = defaultNoteInsightsSettings();
    if (!raw || typeof raw !== "object") return def;
    const defaultScope: InsightScope = raw.defaultScope === "folder" || raw.defaultScope === "vault"
        ? raw.defaultScope
        : "current";
    const defaultKind: InsightKindFilter = raw.defaultKind === "all" || INSIGHT_KINDS.includes(raw.defaultKind)
        ? raw.defaultKind
        : "all";
    return {
        defaultScope,
        defaultKind,
        autoFollow: typeof raw.autoFollow === "boolean" ? raw.autoFollow : def.autoFollow,
        includeFrontmatterTags: typeof raw.includeFrontmatterTags === "boolean" ? raw.includeFrontmatterTags : def.includeFrontmatterTags,
        folderRecursive: typeof raw.folderRecursive === "boolean" ? raw.folderRecursive : def.folderRecursive,
        tagLineText: typeof raw.tagLineText === "boolean" ? raw.tagLineText : def.tagLineText,
        codePreviewLines: clampInt(raw.codePreviewLines, 3, 80, def.codePreviewLines),
        // 兼容参考 note-insights 的 maxVaultFiles 字段名，同时保留目标既有 maxFiles。
        maxFiles: clampInt(raw.maxFiles ?? raw.maxVaultFiles, 20, 5000, def.maxFiles),
        maxItemsPerKind: clampInt(raw.maxItemsPerKind, 20, 5000, def.maxItemsPerKind),
    };
}

const EMPTY_COUNTS = (): Record<InsightKind, number> => ({
    highlight: 0,
    bold: 0,
    code: 0,
    quote: 0,
    tag: 0,
});

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const CALLOUT_RE = /^\s{0,3}>\s*\[![^\]]+\][+-]?\s*(.*)$/i;

function unescapeHtml(value: string): string {
    return value
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'");
}

export function stripInlineMarkdown(value: string): string {
    let text = value;
    text = text.replace(/<br\s*\/?>/gi, " ");
    text = text.replace(/<mark[^>]*>([\s\S]*?)<\/mark>/gi, "$1");
    text = text.replace(/<span[^>]*>([\s\S]*?)<\/span>/gi, "$1");
    text = text.replace(/<[^>]+>/g, "");
    text = text.replace(/!\[\[([^\]]+)\]\]/g, "$1");
    text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
    text = text.replace(/\[\[([^\]]+)\]\]/g, "$1");
    text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    text = text.replace(/`([^`]+)`/g, "$1");
    text = text.replace(/==([^=]+)==/g, "$1");
    text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
    text = text.replace(/\*([^*\n]+)\*/g, "$1");
    text = text.replace(/_([^_\n]+)_/g, "$1");
    text = unescapeHtml(text);
    return text.replace(/\s+/g, " ").trim();
}

function withoutInlineCode(line: string): string {
    return line.replace(/`[^`]*`/g, m => " ".repeat(m.length));
}

function normalizeTag(raw: string): string {
    return raw.replace(/^#/, "").replace(/[。，、；：！？…·"'“”‘’（）()\[\]【】《》〈〉「」『』.,;:!?]+$/u, "").trim();
}

function findTags(line: string): string[] {
    const out: string[] = [];
    const source = withoutInlineCode(line);
    const re = /#([\p{L}\p{N}_/-]+)/gu;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source))) {
        const before = source[match.index - 1] ?? "";
        if (before === "#" || /[\p{L}\p{N}_/]/u.test(before)) continue;
        const tag = normalizeTag(match[1] ?? "");
        if (tag && !out.includes(tag)) out.push(tag);
    }
    return out;
}

function findHighlights(line: string): string[] {
    const source = withoutInlineCode(line);
    const out: string[] = [];
    const re = /==([^=\n]+)==|<mark[^>]*>([\s\S]*?)<\/mark>|<span[^>]*style=["'][^"']*background[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source))) {
        const raw = match[1] ?? match[2] ?? match[3] ?? "";
        const text = stripInlineMarkdown(raw);
        if (text) out.push(text);
    }
    return out;
}

function findBold(line: string): string[] {
    const source = withoutInlineCode(line);
    const out: string[] = [];
    const re = /(\*\*|__)(?=\S)([\s\S]*?\S)\1/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source))) {
        const text = stripInlineMarkdown(match[2] ?? "");
        if (text && !out.includes(text)) out.push(text);
    }
    return out;
}

function parseFrontmatterTags(lines: string[]): {tags: string[]; end: number} {
    if ((lines[0] ?? "").trim() !== "---") return {tags: [], end: -1};
    let end = -1;
    for (let i = 1; i < Math.min(lines.length, 300); i++) {
        if ((lines[i] ?? "").trim() === "---") {
            end = i;
            break;
        }
    }
    if (end < 0) return {tags: [], end: -1};
    const tags: string[] = [];
    const push = (value: string): void => {
        for (const part of value.split(/[,\s]+/)) {
            const tag = normalizeTag(part.replace(/^["']|["']$/g, ""));
            if (tag && !tags.includes(tag)) tags.push(tag);
        }
    };
    for (let i = 1; i < end; i++) {
        const line = lines[i] ?? "";
        const inline = line.match(/^\s*tags?\s*:\s*(.+)$/i);
        if (inline) {
            const value = inline[1]?.trim() ?? "";
            if (value.startsWith("[") && value.endsWith("]")) {
                for (const part of value.slice(1, -1).split(",")) push(part);
            } else if (value) {
                push(value);
            }
            continue;
        }
        if (/^\s*tags?\s*:\s*$/i.test(line)) {
            for (let j = i + 1; j < end; j++) {
                const item = lines[j] ?? "";
                const list = item.match(/^\s*-\s+(.+)$/);
                if (!list) break;
                push(list[1] ?? "");
            }
        }
    }
    return {tags, end};
}

function makeItem(
    kind: InsightKind,
    raw: string,
    line: number,
    endLine: number,
    heading: string,
    index: number,
    extra?: Partial<InsightItem>,
): InsightItem {
    return {
        id: `${kind}:${line}:${index}`,
        kind,
        raw,
        text: stripInlineMarkdown(raw),
        line,
        endLine,
        heading,
        ...extra,
    };
}

function parseOneLine(
    line: string,
    lineNo: number,
    heading: string,
    items: InsightItem[],
    tagLineText: boolean,
): void {
    const tags = findTags(line);
    const highlights = findHighlights(line);
    const bolds = findBold(line);

    for (const [i, text] of highlights.entries()) {
        items.push(makeItem("highlight", text, lineNo, lineNo, heading, i));
    }
    for (const [i, text] of bolds.entries()) {
        items.push(makeItem("bold", text, lineNo, lineNo, heading, i));
    }
    if (tags.length) {
        const raw = tagLineText ? line.trim() : tags.map(tag => `#${tag}`).join(" ");
        items.push(makeItem("tag", raw, lineNo, lineNo, heading, 0, {tags}));
    }
}

export function parseInsights(content: string, options: InsightParseOptions = {}): InsightParseResult {
    const lines = content.replace(/\r\n?/g, "\n").split("\n");
    const frontmatter = parseFrontmatterTags(lines);
    const items: InsightItem[] = [];
    let heading = "";
    let fenceChar = "";
    let fenceLen = 0;
    let codeStart = -1;
    let codeLang = "";
    let codeLines: string[] = [];
    let quoteStart = -1;
    let quoteLines: string[] = [];

    const flushQuote = (): void => {
        if (quoteStart < 0) return;
        const raw = quoteLines.join("\n").trim();
        if (raw) {
            items.push(
                makeItem("quote", raw, quoteStart + 1, quoteStart + 1 + Math.max(0, quoteLines.length - 1), heading, 0),
            );
        }
        quoteStart = -1;
        quoteLines = [];
    };

    const flushCode = (endLine: number): void => {
        if (codeStart < 0) return;
        const raw = codeLines.join("\n");
        if (raw.trim()) {
            items.push(
                makeItem("code", raw, codeStart + 1, endLine + 1, heading, 0, {
                    language: codeLang || "text",
                }),
            );
        }
        codeStart = -1;
        codeLines = [];
        codeLang = "";
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";

        if (frontmatter.end > 0 && i <= frontmatter.end) continue;

        if (fenceChar) {
            const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
            if (close && close[1]?.[0] === fenceChar && (close[1]?.length ?? 0) >= fenceLen) {
                flushCode(i - 1);
                fenceChar = "";
                fenceLen = 0;
            } else {
                codeLines.push(line);
            }
            continue;
        }

        const fence = line.match(FENCE_RE);
        if (fence) {
            flushQuote();
            fenceChar = fence[1]?.[0] ?? "`";
            fenceLen = fence[1]?.length ?? 3;
            codeStart = i;
            codeLang = (fence[2] ?? "").trim();
            codeLines = [];
            continue;
        }

        const quote = line.match(BLOCKQUOTE_RE);
        if (quote) {
            if (quoteStart < 0) quoteStart = i;
            const text = CALLOUT_RE.test(line) ? (line.match(CALLOUT_RE)?.[1] ?? "") : (quote[1] ?? "");
            quoteLines.push(text);
            continue;
        }
        flushQuote();

        const headingMatch = line.match(HEADING_RE);
        if (headingMatch) {
            heading = stripInlineMarkdown(headingMatch[2] ?? "");
            continue;
        }

        parseOneLine(line, i + 1, heading, items, options.tagLineText !== false);
    }

    flushQuote();
    flushCode(lines.length - 1);

    const counts = EMPTY_COUNTS();
    for (const item of items) counts[item.kind] += 1;

    return {
        items,
        counts,
        frontmatterTags: options.includeFrontmatterTags === false ? [] : frontmatter.tags,
    };
}

export function filterInsights(items: InsightItem[], query: string): InsightItem[] {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(item => {
        const hay = [item.raw, item.text, item.heading, item.language ?? "", ...(item.tags ?? [])]
            .join("\n")
            .toLowerCase();
        return hay.includes(q);
    });
}

export function groupInsights<T extends InsightItem>(items: T[]): Array<{kind: InsightKind; items: T[]}> {
    const grouped = new Map<InsightKind, T[]>();
    for (const item of items) {
        const bucket = grouped.get(item.kind);
        if (bucket) bucket.push(item);
        else grouped.set(item.kind, [item]);
    }
    return INSIGHT_KINDS.map(kind => ({kind, items: grouped.get(kind) ?? []})).filter(group => group.items.length > 0);
}

export function previewCode(code: string, maxLines: number): {text: string; truncated: boolean; lines: number} {
    const lines = code.split("\n");
    const limit = Math.max(1, Math.floor(maxLines));
    if (lines.length <= limit) return {text: code, truncated: false, lines: lines.length};
    return {text: `${lines.slice(0, limit).join("\n")}\n…`, truncated: true, lines: lines.length};
}