// 文档要点提取(doc-assist「关键信息提炼」的最小版)。
// 只读解析 Markdown:标题、加粗、高亮、斜体、下划线、代码、标签、双链、链接、块引用。
import {basename} from "./path";

export type DocHighlightKind =
    | "heading" | "bold" | "highlight" | "italic" | "underline"
    | "inlineCode" | "codeBlock" | "tag" | "wikilink" | "link" | "blockRef";

export interface DocHighlight {
    kind: DocHighlightKind;
    label: string;
    line: number;        // 1-based
    detail?: string;
}

export const DOC_HIGHLIGHT_LABELS: Record<DocHighlightKind, string> = {
    heading: "标题",
    bold: "加粗",
    highlight: "高亮",
    italic: "斜体",
    underline: "下划线",
    inlineCode: "行内代码",
    codeBlock: "代码块",
    tag: "标签",
    wikilink: "双链",
    link: "链接",
    blockRef: "块引用",
};

function clean(s: string): string {
    return String(s || "")
        .replace(/[*_~`=]/g, "")
        .replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, "$1")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .trim()
        .slice(0, 160);
}

export function extractDocHighlights(text: string): DocHighlight[] {
    const out: DocHighlight[] = [];
    const seen = new Set<string>();
    const lines = String(text || "").split(/\r?\n/);
    let fence: string | null = null;
    const add = (kind: DocHighlightKind, line: number, label: string, detail?: string) => {
        const value = clean(label);
        if (!value) return;
        const key = `${kind}:${line}:${value}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({kind, line, label: value, detail});
    };
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const lineNo = i + 1;
        const fenceMatch = /^\s{0,3}(```+|~~~+)(.*)$/.exec(raw);
        if (fenceMatch) {
            if (fence === null) {
                fence = fenceMatch[1][0];
                const lang = fenceMatch[2].trim();
                add("codeBlock", lineNo, lang ? `代码块 (${lang})` : "代码块");
            } else if (fence === fenceMatch[1][0]) {
                fence = null;
            }
            continue;
        }
        if (fence !== null) continue;
        const line = raw.trim();
        if (!line) continue;

        const h = /^(#{1,6})\s+(.+)$/.exec(line);
        if (h) add("heading", lineNo, h[2], `H${h[1].length}`);

        // 加粗 / 高亮 / 斜体 / 下划线 / 行内代码
        for (const m of line.matchAll(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g)) add("bold", lineNo, m[1] || m[2]);
        for (const m of line.matchAll(/==([^=\n]+)==/g)) add("highlight", lineNo, m[1]);
        for (const m of line.matchAll(/<u>([^<\n]+)<\/u>|\+\+([^+\n]+)\+\+/gi)) add("underline", lineNo, m[1] || m[2]);
        for (const m of line.matchAll(/(?<![*_])\*([^*\n]+)\*(?!\*)|(?<![*_])_([^_\n]+)_(?!_)/g)) add("italic", lineNo, m[1] || m[2]);
        for (const m of line.matchAll(/`([^`\n]+)`/g)) add("inlineCode", lineNo, m[1]);

        // 标签:前面必须是行首/空白,避开标题 # 和 URL 片段
        for (const m of line.matchAll(/(?:^|\s)#([A-Za-z0-9_\u4e00-\u9fa5/-]+)/g)) add("tag", lineNo, m[1]);
        // 双链与 Markdown 链接
        for (const m of line.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) add("wikilink", lineNo, m[1]);
        for (const m of line.matchAll(/(!?)\[([^\]]*)\]\(\s*(?:<([^()<>\n]*)>|([^()<>\s]+))(?:\s+"[^"]*")?\s*\)/g)) {
            if (m[1]) continue; // 图片不算链接
            add("link", lineNo, m[2] || m[3] || m[4], m[3] || m[4]);
        }
        const br = /\^([A-Za-z0-9-]{3,})\s*$/.exec(line);
        if (br) add("blockRef", lineNo, br[1]);
    }
    return out.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

export function docHighlightTitle(path: string): string {
    return `文档要点 · ${basename(path)}`;
}

// ===== 关键信息提炼（doc-assist key-info 完整扫描/格式化） =====

export const KEY_INFO_TYPES = [
    "heading", "bold", "highlight", "italic", "inlineCode", "codeBlock", "blockquote", "tag", "link",
] as const;

export type KeyInfoType = typeof KEY_INFO_TYPES[number];

export const KEY_INFO_LABELS: Record<KeyInfoType, string> = {
    heading: "标题",
    bold: "加粗",
    highlight: "高亮",
    italic: "斜体",
    inlineCode: "行内代码",
    codeBlock: "代码块",
    blockquote: "引述",
    tag: "标签",
    link: "双链",
};

export const SUMMARY_CALLOUT_PREFIX = "> [!info] Doc Assist · 关键内容";

export interface KeyInfoItem {
    types: KeyInfoType[];
    /** 标题层级 1–6，仅 heading 项有 */
    level?: number;
    /** 代码块语言 */
    lang?: string;
    /** 1-based 行号 */
    line: number;
    text: string;
}

export interface KeyInfoFormatOptions {
    types?: KeyInfoType[];
    groupByType?: boolean;
    maxLevel?: number;
}

function keyInfoPush(out: string[], value: string): void {
    const text = value.trim();
    if (text) out.push(text);
}

function keyInfoCollect(
    line: string,
    re: RegExp,
    type: KeyInfoType,
    out: string[],
    types: KeyInfoType[],
    wrap?: (value: string) => string,
): void {
    let found = false;
    for (const match of line.matchAll(re)) {
        found = true;
        keyInfoPush(out, wrap ? wrap(match[1] ?? "") : (match[1] ?? ""));
    }
    if (found && !types.includes(type)) types.push(type);
}

/** 按行扫描 Markdown 关键信息；同一行多种要素合并为一条，代码块/引述块收成整段。 */
export function scanKeyInfo(source: string): KeyInfoItem[] {
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    const items: KeyInfoItem[] = [];
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    let fenceLang = "";
    let fenceStart = -1;
    let inQuote = false;
    let skipQuote = false;
    let quoteStart = -1;
    let quoteLines: string[] = [];

    const flushQuote = () => {
        if (!inQuote) return;
        if (!skipQuote) {
            const text = quoteLines.join(" ").trim();
            if (text) items.push({types: ["blockquote"], line: quoteStart, text: text.slice(0, 600)});
        }
        inQuote = false;
        skipQuote = false;
        quoteStart = -1;
        quoteLines = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i] ?? "";
        const fenceMatch = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(raw);
        if (inFence) {
            if (fenceMatch && fenceMatch[1]![0] === fenceChar && fenceMatch[1]!.length >= fenceLen && !fenceMatch[2]) {
                items.push({
                    types: ["codeBlock"],
                    lang: fenceLang || undefined,
                    line: fenceStart,
                    text: `代码块${fenceLang ? `（${fenceLang}）` : ""} 起 ${fenceStart} 行（共 ${Math.max(0, i - fenceStart)} 行）`,
                });
                inFence = false;
                fenceChar = "";
                fenceLen = 0;
                fenceLang = "";
                fenceStart = -1;
            }
            continue;
        }
        if (fenceMatch) {
            flushQuote();
            inFence = true;
            fenceChar = fenceMatch[1]![0] ?? "`";
            fenceLen = fenceMatch[1]!.length;
            fenceLang = fenceMatch[2] ?? "";
            fenceStart = i + 1;
            continue;
        }
        const quote = /^\s{0,3}>\s?(.*)$/.exec(raw);
        if (quote) {
            if (!inQuote) {
                inQuote = true;
                quoteStart = i + 1;
                quoteLines = [];
                skipQuote = raw.startsWith(SUMMARY_CALLOUT_PREFIX);
            }
            if (!skipQuote) {
                const body = quote[1] ?? "";
                const callout = /^\s*\[![^\]]+\][+-]?\s*(.*)$/.exec(body);
                keyInfoPush(quoteLines, callout ? (callout[1] ?? "") : body);
            }
            continue;
        }
        flushQuote();

        const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(raw);
        if (heading) {
            items.push({
                types: ["heading"],
                level: heading[1]!.length,
                line: i + 1,
                text: cleanHeadingLabel(heading[2] ?? ""),
            });
            continue;
        }

        const types: KeyInfoType[] = [];
        const texts: string[] = [];
        const noCode = raw.replace(/`[^`\n]*`/g, match => " ".repeat(match.length));
        keyInfoCollect(noCode, /(?:\*\*|__)([^*_\n]+?)(?:\*\*|__)/g, "bold", texts, types);
        keyInfoCollect(noCode, /==([^=\n]+?)==/g, "highlight", texts, types);
        keyInfoCollect(noCode, /(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/g, "italic", texts, types);
        keyInfoCollect(raw, /`([^`\n]+?)`/g, "inlineCode", texts, types, value => `\`${value}\``);
        keyInfoCollect(raw, /(?<![\w#])#([\p{L}\p{N}_\-/]+)/gu, "tag", texts, types, value => `#${value}`);
        keyInfoCollect(raw, /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]]*)?\]\]/g, "link", texts, types, value => `[[${value}]]`);
        if (types.length) {
            items.push({types, line: i + 1, text: texts.join("；").slice(0, 600)});
        }
    }
    flushQuote();
    if (inFence) {
        items.push({
            types: ["codeBlock"],
            lang: fenceLang || undefined,
            line: fenceStart,
            text: `代码块${fenceLang ? `（${fenceLang}）` : ""} 起 ${fenceStart} 行（未闭合）`,
        });
    }
    return items;
}

function cleanHeadingLabel(value: string): string {
    return clean(value).slice(0, 300);
}

export function formatKeyInfo(items: KeyInfoItem[], options: KeyInfoFormatOptions = {}): string {
    const wanted = options.types?.length ? new Set(options.types) : null;
    const {groupByType = true, maxLevel} = options;
    const kept = items.filter(item => {
        if (wanted && !item.types.some(type => wanted.has(type))) return false;
        if (maxLevel && item.types.includes("heading") && (item.level ?? 1) > maxLevel) return false;
        return true;
    });
    if (!kept.length) return "";
    const lineOf = (item: KeyInfoItem) => `- （第 ${item.line} 行）${item.text}`;
    if (!groupByType) {
        return kept.slice().sort((a, b) => a.line - b.line).map(item => {
            const indent = item.types.includes("heading") && item.level ? "  ".repeat(item.level - 1) : "";
            return `${indent}${lineOf(item)}`;
        }).join("\n");
    }
    const blocks: string[] = [];
    for (const type of KEY_INFO_TYPES) {
        const group = kept.filter(item => item.types.includes(type)).slice().sort((a, b) => a.line - b.line);
        if (!group.length) continue;
        blocks.push(`## ${KEY_INFO_LABELS[type]}（${group.length}）\n${group.map(lineOf).join("\n")}`);
    }
    return blocks.join("\n\n");
}

export function countKeyInfoByType(items: KeyInfoItem[]): string {
    const counts = new Map<KeyInfoType, number>();
    for (const item of items) {
        for (const type of item.types) counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return KEY_INFO_TYPES.filter(type => counts.has(type))
        .map(type => `${KEY_INFO_LABELS[type]} ${counts.get(type)}`)
        .join("，");
}

export function formatKeyInfoCalloutBody(items: KeyInfoItem[], options: KeyInfoFormatOptions = {}): string {
    return formatKeyInfo(items, options);
}
