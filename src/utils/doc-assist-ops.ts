// 文档加工纯逻辑（从 Obsidian doc-assist 的 core 规则移植，适配行模型与围栏保护）。
// 全部为纯函数：输入 Markdown 文本，返回变换结果，不依赖思源 API。

export type CleanupCounts = {
    removedSupCount: number;
    removedCaretCount: number;
    removedInternetLinkCount: number;
    removedHiddenSpanCount: number;
    removedRefCount: number;
    removedDividerCount: number;
    removedCount: number;
};

export type DeleteRangeResult = {
    text: string;
    deletedFromLine: number;
    deletedToLine: number;
    deletedLineCount: number;
    separatorLineIndex: number | null;
};

const EMPTY_DELETE_RESULT: DeleteRangeResult = {
    text: "",
    deletedFromLine: -1,
    deletedToLine: -1,
    deletedLineCount: 0,
    separatorLineIndex: null,
};

function isFenceLine(line: string): {char: string; length: number} | null {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!m) return null;
    return {char: m[1][0], length: m[1].length};
}

/** 返回 YAML frontmatter 闭合行下标；没有则返回 -1。 */
export function findFrontmatterEnd(lines: string[]): number {
    if (lines.length < 2 || lines[0].trim() !== "---") return -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") return i;
    }
    return -1;
}

/**
 * 逐行遍历围栏外文本；skipFrontmatter 为 true 时 frontmatter 区原样保留。
 * 回调返回 null 表示删除该行。
 */
function transformOutsideFences(
    text: string,
    fn: (line: string, index: number) => string | null,
    skipFrontmatter = false,
): string {
    const lines = String(text ?? "").split(/\r?\n/);
    const fmEnd = skipFrontmatter ? findFrontmatterEnd(lines) : -1;
    const out: string[] = [];
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (fmEnd >= 0 && i <= fmEnd) {
            out.push(line);
            continue;
        }
        const f = isFenceLine(line);
        if (f) {
            if (fence === null) fence = f.char;
            else if (fence === f.char) fence = null;
            out.push(line);
            continue;
        }
        if (fence !== null) {
            out.push(line);
            continue;
        }
        const next = fn(line, i);
        if (next === null) continue;
        out.push(next);
    }
    return out.join("\n");
}

// ===== 剪藏列表前缀 =====
const BULLET_CHARS = "[•·○◦▪▸➢➤►◆◇✓✔★☆→⁃‣⦿⦾◉●]";

/** `- • text` → `- text`、`1. 1. text` → `1. text`；跳过代码围栏与 frontmatter。 */
export function removeClippedListPrefixes(text: string): string {
    const unordered = new RegExp(`^(\\s*(?:[-*+]))\\s+${BULLET_CHARS}\\s*(.*)$`);
    const ordered = /^(\s*)(\d+)([.)])\s+(\d+)([.)])\s+(.*)$/;
    return transformOutsideFences(text, (line) => {
        const um = unordered.exec(line);
        if (um) return `${um[1]} ${um[2]}`;
        const om = ordered.exec(line);
        if (om && om[2] === om[4]) return `${om[1]}${om[2]}${om[3]} ${om[6]}`;
        return line;
    }, true);
}

// ===== AI 报告残留 =====
function stripTrailingInternetLinks(line: string): string {
    if (!line) return line;
    const padding = "[\\p{Cf}\\p{Zs}\\t]*";
    const httpTarget = "(https?:\\/\\/[^)\\s]+(?:\\s+[\"'][^\"'\\n]*[\"'])?)";
    const patterns = [
        new RegExp(`${padding}\\[\\[[^\\]\\n]*\\]\\(${httpTarget}\\)\\]${padding}$`, "iu"),
        new RegExp(`${padding}\\[[^\\]\\n]*\\]\\(${httpTarget}\\)${padding}$`, "iu"),
        new RegExp(`${padding}<https?:\\/\\/[^>\\s]+>${padding}$`, "iu"),
        new RegExp(`${padding}\\[https?:\\/\\/[^\\]\\s]+\\]${padding}$`, "iu"),
        new RegExp(`${padding}https?:\\/\\/[^\\s<>()]+${padding}$`, "iu"),
    ];
    let next = line;
    let removed = false;
    do {
        removed = false;
        for (const pattern of patterns) {
            const m = pattern.exec(next);
            if (!m || m.index < 0) continue;
            next = next.slice(0, m.index);
            removed = true;
            break;
        }
    } while (removed);
    return next;
}

/**
 * 清理 Deep Research 类 AI 报告残留：隐藏 span、`<sup>` 脚注、`^^`、行尾来源链接、
 * `[^1]` / `[1_2]` 引用标记与独立分隔线；表格行保护尾部 `|`，frontmatter 与代码块不动。
 */
export function cleanupAiOutputArtifacts(text: string): {text: string; counts: CleanupCounts} {
    const counts: CleanupCounts = {
        removedSupCount: 0,
        removedCaretCount: 0,
        removedInternetLinkCount: 0,
        removedHiddenSpanCount: 0,
        removedRefCount: 0,
        removedDividerCount: 0,
        removedCount: 0,
    };
    const out = transformOutsideFences(String(text || ""), (line) => {
        let next = line;
        next = next.replace(/<span\b[^>]*\bstyle\s*=\s*["'][^"']*\bdisplay\s*:\s*none\b[^"']*["'][^>]*>[\s\S]*?<\/span>/giu, () => {
            counts.removedHiddenSpanCount += 1;
            return "";
        });
        next = next.replace(/[ \t]*<sup\b[^>\n]*>[\s\S]*?<\/sup>/giu, () => {
            counts.removedSupCount += 1;
            return "";
        });
        next = next.replace(/[ \t]*\^\^[ \t]*/g, () => {
            counts.removedCaretCount += 1;
            return "";
        });
        const tableSuffix = next.match(/^([\s\S]*?)(\s*\|\s*)$/u);
        if (tableSuffix) {
            const before = stripTrailingInternetLinks(tableSuffix[1] || "");
            if (before !== (tableSuffix[1] || "")) counts.removedInternetLinkCount += 1;
            next = `${before}${tableSuffix[2]}`;
        } else {
            const stripped = stripTrailingInternetLinks(next);
            if (stripped !== next) counts.removedInternetLinkCount += 1;
            next = stripped;
        }
        next = next.replace(/\[\^[0-9]+(?:_[0-9]+)*\](?!\():?|\[[0-9]+(?:_[0-9]+)+\](?!\()/gu, (match, offset: number) => {
            const isLineStart = /^\s*$/.test(next.slice(0, offset));
            if (!match.includes("^") && isLineStart) return match;
            counts.removedRefCount += 1;
            return "";
        });
        if (/^[ \t]*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(next)) {
            counts.removedDividerCount += 1;
            return null;
        }
        return next;
    }, true);
    counts.removedCount = counts.removedSupCount + counts.removedCaretCount + counts.removedInternetLinkCount
        + counts.removedHiddenSpanCount + counts.removedRefCount + counts.removedDividerCount;
    return {text: out, counts};
}

// ===== 中英文标点互转 =====
export type PunctuationMode = "en-to-zh" | "zh-to-en";

const EN_TO_ZH: Record<string, string> = {
    ",": "，", ".": "。", "?": "？", "!": "！", ":": "：", ";": "；",
    "(": "（", ")": "）", "[": "【", "]": "】", "{": "｛", "}": "｝",
    "<": "《", ">": "》", "．": "。", "［": "【", "］": "】", "＜": "《", "＞": "》",
};
const ZH_TO_EN: Record<string, string> = {
    "，": ",", "。": ".", "？": "?", "！": "!", "：": ":", "；": ";",
    "（": "(", "）": ")", "【": "[", "】": "]", "｛": "{", "｝": "}", "《": "<", "》": ">",
    "、": ",", "“": "\"", "”": "\"", "‘": "'", "’": "'", "｡": ".", "､": ",", "｢": "\"", "｣": "\"",
};
const EN_SET = new Set(Object.keys(EN_TO_ZH));
const ZH_SET = new Set(Object.keys(ZH_TO_EN));

export function detectPunctuationMode(value: string): PunctuationMode {
    let hasSupported = false;
    let hasEnglish = false;
    for (const ch of Array.from(value || "")) {
        if (EN_SET.has(ch)) {
            hasSupported = true;
            hasEnglish = true;
            continue;
        }
        if (ZH_SET.has(ch)) hasSupported = true;
    }
    if (!hasSupported) return "en-to-zh";
    return hasEnglish ? "en-to-zh" : "zh-to-en";
}

function convertPunctuationPart(part: string, mode: PunctuationMode): string {
    const map = mode === "zh-to-en" ? ZH_TO_EN : EN_TO_ZH;
    const chars = Array.from(part);
    return chars.map((ch, index) => {
        if (mode === "en-to-zh" && (ch === "," || ch === ".")) {
            const prev = chars[index - 1];
            const next = chars[index + 1];
            if (prev && next && /[0-9]/.test(prev) && /[0-9]/.test(next)) return ch;
        }
        return map[ch] ?? ch;
    }).join("");
}

const PUNCT_PROTECT = /(`[^`]*`|<[^>\n]+>|!?\[[^\]]*\]\([^)]*\)|!?\[\[[^\]]*\]\]|\[[^\]]*\]\[[^\]]*\]|\[\^[^\]]*\]|https?:\/\/\S+|www\.\S+)/g;

function splitProtected(line: string): string[] {
    return line.split(PUNCT_PROTECT);
}

/** 只转换文本片段；代码、HTML 标签、Markdown 链接/嵌入、引用标记、URL 与行首块语法原样保留。 */
function convertPunctuationLine(line: string, mode: PunctuationMode): string {
    const prefixMatch = /^(\s*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+|>\s*))/.exec(line);
    const prefix = prefixMatch?.[1] ?? "";
    const body = line.slice(prefix.length);
    const mapped = splitProtected(body).map((part, i) => (i % 2 === 1 ? part : convertPunctuationPart(part, mode))).join("");
    return prefix + mapped;
}

/** 按内容自动判向转换中英文标点；跳过代码围栏、行内代码、HTML 标签、链接/URL、frontmatter 与行首结构标记；数字 3.14 / 1,000 内标点保护。 */
export function togglePunctuationOutsideFences(text: string): {text: string; mode: PunctuationMode} {
    const sample = transformOutsideFences(String(text || ""), line => {
        return splitProtected(line).map((part, i) => (i % 2 === 1 ? "" : part)).join("");
    }, true);
    const mode = detectPunctuationMode(sample);
    const out = transformOutsideFences(String(text || ""), line => convertPunctuationLine(line, mode), true);
    return {text: out, mode};
}

// ===== 中英双语段落拆分 =====
type LangLabel = "en" | "zh" | "neutral";
const LINK_PATTERN = /!?\[([^\]]*)\]\([^)]+\)/g;
const INLINE_MARKUP = /[*_~#>]+/g;
const HTML_TAG = /<[^>]+>/g;
const LATIN = /[A-Za-z]/g;
const HAN = /\p{Script=Han}/gu;
const BILINGUAL_SKIP = /`|https?:\/\/|www\./iu;
const SENTENCE_ENDS = new Set([".", "!", "?", ";", "。", "！", "？", "；"]);
const SENTENCE_TAIL = /["'”’)\]】）\s]/u;

function countMatches(value: string, pattern: RegExp): number {
    return value.match(pattern)?.length || 0;
}

function stripMarkdownForLang(value: string): string {
    return (value || "").replace(LINK_PATTERN, "$1").replace(HTML_TAG, " ").replace(INLINE_MARKUP, "");
}

function splitSentences(value: string): string[] {
    const chunks: string[] = [];
    let current = "";
    for (let i = 0; i < value.length; i++) {
        current += value[i];
        if (!SENTENCE_ENDS.has(value[i])) continue;
        while (i + 1 < value.length && SENTENCE_TAIL.test(value[i + 1])) {
            current += value[i + 1];
            i++;
        }
        chunks.push(current);
        current = "";
    }
    if (current) chunks.push(current);
    return chunks.filter(c => c.trim().length > 0);
}

function classifyChunk(value: string): {text: string; label: LangLabel} {
    const normalized = stripMarkdownForLang(value);
    const latin = countMatches(normalized, LATIN);
    const han = countMatches(normalized, HAN);
    if (latin >= 12 && latin >= han * 2) return {text: value, label: "en"};
    if (han >= 6 && han >= latin * 2) return {text: value, label: "zh"};
    return {text: value, label: "neutral"};
}

export function splitBilingualParagraph(paragraph: string): {parts: string[]; changed: boolean} {
    const normalized = (paragraph || "").replace(/\r\n/g, "\n").trim();
    if (!normalized || normalized.includes("\n") || BILINGUAL_SKIP.test(normalized)) {
        return {parts: [paragraph || ""], changed: false};
    }
    const stripped = stripMarkdownForLang(normalized);
    if (countMatches(stripped, LATIN) < 20 || countMatches(stripped, HAN) < 8) {
        return {parts: [paragraph], changed: false};
    }
    const chunks = splitSentences(normalized);
    if (chunks.length < 2) return {parts: [paragraph], changed: false};
    const metas = chunks.map(classifyChunk);
    const dominant = metas.map((m, index) => ({...m, index})).filter(m => m.label !== "neutral");
    if (dominant.length < 2) return {parts: [paragraph], changed: false};
    let splitAt = -1;
    let switches = 0;
    for (let i = 1; i < dominant.length; i++) {
        if (dominant[i - 1].label === dominant[i].label) continue;
        switches++;
        splitAt = dominant[i].index;
    }
    if (switches !== 1 || splitAt <= 0 || splitAt >= chunks.length) return {parts: [paragraph], changed: false};
    const first = chunks.slice(0, splitAt).join("").trim();
    const second = chunks.slice(splitAt).join("").trim();
    if (!first || !second) return {parts: [paragraph], changed: false};
    const firstMeta = classifyChunk(first);
    const secondMeta = classifyChunk(second);
    if (firstMeta.label === "neutral" || secondMeta.label === "neutral" || firstMeta.label === secondMeta.label) {
        return {parts: [paragraph], changed: false};
    }
    return {parts: [first, second], changed: true};
}

/** 全文逐段拆分中英混排：仅当恰好一次语言切换时拆为两段；跳过标题/列表/表格/引用等结构行与代码围栏。 */
export function splitBilingualParagraphsInText(text: string): {text: string; splitCount: number} {
    let splitCount = 0;
    const isStructural = (line: string): boolean => {
        const t = line.trim();
        return /^(#{1,6}\s|>|\||[-*+]\s|\d+[.)]\s|---|\*\*\*|___|```|~~~|:::)/.test(t);
    };
    const out = transformOutsideFences(String(text || ""), (line) => {
        if (!line.trim() || isStructural(line)) return line;
        const res = splitBilingualParagraph(line);
        if (!res.changed) return line;
        splitCount += 1;
        return res.parts.join("\n\n");
    }, true);
    return {text: out, splitCount};
}

// ===== 选区：合并为列表 =====
const LIST_MARKER = /^(\s*)([-+*]|\d+\.)\s+(.+)$/;
const BULLET_ONLY = /^\s*[•·●]\s*$/;
const ORDERED_LINE = /^\s*\d+\.\s/;

/** 把选区文本合并为规范列表：段落行转为列表项或续行、列表行规范化 marker、删除空行/孤立圆点行。 */
export function mergeSelectionIntoList(text: string): string {
    const source = text || "";
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const firstNonEmpty = lines.find(l => l.trim()) || "";
    const isOrdered = ORDERED_LINE.test(firstNonEmpty);
    let index = 1;
    const out: string[] = [];
    let fence: string | null = null;
    let prevWasPlain = false;
    let continuationIndent = "";
    for (const rawLine of lines) {
        const line = rawLine.replace(/\s+$/, "");
        const f = isFenceLine(line);
        if (f) {
            if (fence === null) fence = f.char;
            else if (fence === f.char) fence = null;
            out.push(line);
            prevWasPlain = false;
            continue;
        }
        if (fence !== null) {
            out.push(line);
            prevWasPlain = false;
            continue;
        }
        if (!line.trim() || BULLET_ONLY.test(line)) {
            prevWasPlain = false;
            continue;
        }
        const m = LIST_MARKER.exec(line);
        if (m) {
            const indent = m[1] || "";
            const marker = m[2] || "-";
            const content = (m[3] || "").trim();
            if (!indent) {
                const emit = isOrdered ? `${index++}. ` : "- ";
                out.push(`${emit}${content}`);
                continuationIndent = " ".repeat(emit.length);
            } else {
                out.push(`${indent}${marker} ${content}`);
                continuationIndent = " ".repeat(indent.length + marker.length + 1);
            }
            prevWasPlain = false;
            continue;
        }
        if (!prevWasPlain) {
            const marker = isOrdered ? `${index++}. ` : "- ";
            out.push(`${marker}${line.trim()}`);
            continuationIndent = " ".repeat(marker.length);
            prevWasPlain = true;
        } else {
            out.push(`${continuationIndent}${line.trim()}`);
        }
    }
    return out.join("\n");
}

// ===== 选区：换行 ⇋ 段落 =====
export function singleLineBreaksToParagraphs(text: string): string {
    return (text || "").replace(/\r\n/g, "\n").replace(/(?<!\n)\n(?!\n)/g, "\n\n");
}

export function paragraphBreaksToLines(text: string): string {
    return (text || "").replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n");
}

// ===== 当前段落：断尾求真 / 删前段 =====
const OPENING_SEPARATOR_WINDOW = 10;
const ATX_HEADING = /^#{1,6}\s/;
const LIST_ITEM = /^\s*(?:[-+*]|\d+\.)\s+/;
const QUOTE_LINE = /^\s*>/;
const FENCE_LINE = /^\s*(?:`{3,}|~{3,})/;
const SEPARATOR_LINE = /^\s*-{3,}\s*$/;

function isBlockBoundary(line: string): boolean {
    if (!line.trim()) return true;
    return ATX_HEADING.test(line) || FENCE_LINE.test(line) || LIST_ITEM.test(line)
        || QUOTE_LINE.test(line) || SEPARATOR_LINE.test(line);
}

export function findParagraphStartLine(lines: string[], current: number): number {
    let start = Math.max(0, Math.min(current, lines.length - 1));
    while (start > 0 && !isBlockBoundary(lines[start - 1])) start--;
    return start;
}

export function findParagraphEndLine(lines: string[], current: number): number {
    let end = Math.max(0, Math.min(current, lines.length - 1));
    while (end < lines.length - 1 && !isBlockBoundary(lines[end + 1])) end++;
    return end;
}

export function buildDeleteFromCurrentToEnd(text: string, currentLine: number): DeleteRangeResult {
    const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
    if (!lines.length || !text) return {...EMPTY_DELETE_RESULT, text: text || ""};
    const fmEnd = findFrontmatterEnd(lines);
    const paraStart = findParagraphStartLine(lines, currentLine);
    const deleteStart = Math.max(paraStart, fmEnd >= 0 ? fmEnd + 1 : 0);
    if (deleteStart > lines.length - 1) return {...EMPTY_DELETE_RESULT, text: text || ""};
    const deletedToLine = lines.length - 1;
    return {
        text: lines.slice(0, deleteStart).join("\n"),
        deletedFromLine: deleteStart,
        deletedToLine,
        deletedLineCount: deletedToLine - deleteStart + 1,
        separatorLineIndex: null,
    };
}

export function buildDeleteFromStartToCurrent(text: string, currentLine: number): DeleteRangeResult {
    const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
    if (!lines.length || !text) return {...EMPTY_DELETE_RESULT, text: text || ""};
    const fmEnd = findFrontmatterEnd(lines);
    let deleteStart = fmEnd >= 0 ? fmEnd + 1 : 0;
    if (fmEnd >= 0 && currentLine <= fmEnd) return {...EMPTY_DELETE_RESULT, text: text || ""};
    let separatorLineIndex: number | null = null;
    const windowEnd = Math.min(deleteStart + OPENING_SEPARATOR_WINDOW, currentLine);
    for (let i = windowEnd - 1; i >= deleteStart; i--) {
        if (SEPARATOR_LINE.test(lines[i]) && i < currentLine) {
            separatorLineIndex = i;
            deleteStart = i + 1;
            break;
        }
    }
    const paraEnd = findParagraphEndLine(lines, currentLine);
    if (deleteStart > paraEnd) return {...EMPTY_DELETE_RESULT, text: text || ""};
    return {
        text: [...lines.slice(0, deleteStart), ...lines.slice(paraEnd + 1)].join("\n"),
        deletedFromLine: deleteStart,
        deletedToLine: paraEnd,
        deletedLineCount: paraEnd - deleteStart + 1,
        separatorLineIndex,
    };
}