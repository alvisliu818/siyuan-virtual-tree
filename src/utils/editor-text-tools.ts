// editing-toolbar 剩余文本增强命令（按功能并入现有工具条，不新增模块目录）。
// 这里只放纯文本变换与选区作用域决策，CM6 视图接入见 src/editor/cm6-text-tools.ts。
import {clearInlineFormatting, type ToolbarCommandResult} from "./editing-toolbar-config";

export type EditorTextToolId =
    | "plainText"
    | "insertBlankLines"
    | "removeBlankLines"
    | "splitLines"
    | "smartSymbols"
    | "dedupeLines"
    | "trimLineEnds"
    | "compressSpaces"
    | "removeAllWhitespace"
    | "renumberList"
    | "numberLines"
    | "extractBetween"
    | "mergeLines"
    | "listToTable"
    | "tableToList"
    | "toggleInlineMath"
    | "cycleList"
    | "clearFormat";

export interface EditorTextToolResult extends ToolbarCommandResult {
    /** 需要写到剪贴板的纯文本（plainText 工具） */
    copyText?: string;
}

export interface EditorTextToolOptions {
    start?: string;
    end?: string;
    separator?: string;
    preserveParagraphs?: boolean;
    trimLines?: boolean;
    numberStart?: number;
    numberStep?: number;
    numberSeparator?: string;
}

const CJK_RE = /[\u4e00-\u9fff]/;

function normalizeNewlines(text: string): string {
    return String(text ?? "").replace(/\r\n?/g, "\n");
}

function clamp(n: number, min: number, max: number): number {
    if (n < min) return min;
    if (n > max) return max;
    return n;
}

function lineBoundsAt(text: string, offset: number): {start: number; end: number} {
    const pos = clamp(offset, 0, text.length);
    let start = pos;
    while (start > 0 && text[start - 1] !== "\n") start--;
    let end = pos;
    while (end < text.length && text[end] !== "\n") end++;
    return {start, end};
}

function unchanged(text: string, start: number, end: number, notice?: string): EditorTextToolResult {
    return {changed: false, text, selectionStart: start, selectionEnd: end, notice};
}

function replaced(text: string, start: number, end: number, replacement: string, notice?: string, select = true): EditorTextToolResult {
    if (replacement === text.slice(start, end)) return unchanged(text, start, end, notice || "内容没有变化");
    const next = text.slice(0, start) + replacement + text.slice(end);
    return {
        changed: true,
        text: next,
        selectionStart: start,
        selectionEnd: select ? start + replacement.length : start,
        notice,
    };
}

/** 去掉 Markdown 语法，得到可粘贴的纯文本。 */
export function markdownToPlainText(markdown: string): string {
    let out = normalizeNewlines(markdown);
    out = out.replace(/```[^\n]*\n?/g, "");
    out = out.replace(/==(?:🔴|🟠|🟡|🟢|🔵|🟣)/g, "==");
    out = out.replace(/!\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => String(alias || target || ""));
    out = out.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => String(alias || target || ""));
    out = out.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1");
    out = out.replace(/\[([^\[\]]*)\]\([^()]+\)/g, "$1");
    out = out.replace(/^\s{0,3}#{1,6}\s+/gm, "");
    out = out.replace(/^\s*>\s?/gm, "");
    out = out.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, "");
    out = out.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/gm, "");
    out = out.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "");
    out = out.replace(/`([^`\n]+)`/g, "$1");
    out = out.replace(/<\/?[a-zA-Z][^<>]*>/g, "");
    out = out.replace(/\*\*([\s\S]*?)\*\*/g, "$1");
    out = out.replace(/__([\s\S]*?)__/g, "$1");
    out = out.replace(/~~([\s\S]*?)~~/g, "$1");
    out = out.replace(/==([\s\S]*?)==/g, "$1");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2");
    out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1$2");
    out = out.replace(/^[ \t]+|[ \t]+$/gm, "");
    out = out.replace(/\n{2,}/g, "\n");
    return out.trim();
}

/** 在每两行之间插入一个空行。 */
export function insertBlankLinesText(text: string): string {
    return normalizeNewlines(text).replace(/([^\n])\n(?=[^\n])/g, "$1\n\n");
}

export interface WhitespaceOptions {
    trim?: boolean;
    compress?: boolean;
    all?: boolean;
    tabs?: boolean;
    removeEmptyLines?: boolean;
    compactEmptyLines?: boolean;
}

/** 空白清理：行首尾去空格 / 压缩连续空格 / 删除全部空白 / 删除空行。 */
export function processWhitespaceText(text: string, options: WhitespaceOptions = {}): string {
    let result = String(text ?? "");
    if (options.all) {
        result = result.replace(/[ \u3000\t]+/g, "");
    } else {
        if (options.tabs) result = result.replace(/\t/g, "");
        if (options.compress) result = result.replace(/[ \u3000]+/g, " ");
    }
    let lines = result.split(/\r?\n/);
    if (options.trim) lines = lines.map(line => line.trim());
    if (options.removeEmptyLines) {
        lines = lines.filter(line => line.length > 0);
    } else if (options.compactEmptyLines) {
        const compact: string[] = [];
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].length === 0 && i > 0 && lines[i - 1].length === 0) continue;
            compact.push(lines[i]);
        }
        lines = compact;
    }
    result = lines.join("\n");
    if (options.removeEmptyLines) result = result.trim();
    return result;
}

const QUOTE_CLOSERS: Record<string, string> = {
    "\"": "\"",
    "'": "'",
    "“": "”",
    "‘": "’",
    "(": ")",
    "（": "）",
    "《": "》",
    "【": "】",
    "[": "]",
};

function countOutsideQuotes(text: string, separator: string): number {
    let count = 0;
    let closer = "";
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (closer) {
            if (closer.length === 2) {
                if (text.startsWith(closer, i)) {
                    i += closer.length - 1;
                    closer = "";
                }
            } else if (ch === closer) {
                closer = "";
            }
            continue;
        }
        if (text.startsWith("[[", i)) {
            closer = "]]";
            i++;
            continue;
        }
        if (QUOTE_CLOSERS[ch]) {
            closer = QUOTE_CLOSERS[ch];
            continue;
        }
        if (ch === separator) count++;
    }
    return count;
}

function splitOutsideQuotes(text: string, separator: string): string[] {
    const parts: string[] = [];
    let current = "";
    let closer = "";
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (closer) {
            current += ch;
            if (closer.length === 2) {
                if (ch === closer[0] && text[i + 1] === closer[1]) {
                    current += text[i + 1];
                    i++;
                    closer = "";
                }
            } else if (ch === closer) {
                closer = "";
            }
            continue;
        }
        if (text.startsWith("[[", i)) {
            closer = "]]";
            current += "[[";
            i++;
            continue;
        }
        if (QUOTE_CLOSERS[ch]) {
            closer = QUOTE_CLOSERS[ch];
            current += ch;
            continue;
        }
        if (ch === separator) {
            parts.push(current.trim());
            current = "";
            continue;
        }
        current += ch;
    }
    if (current) parts.push(current.trim());
    return parts.filter(Boolean);
}

export interface SplitLinesResult {
    ok: boolean;
    lines: string[];
    separator?: string;
    pattern?: "numbered" | "arrow" | "separator";
}

/** 按编号列表、箭头或常见分隔符把一段文字拆成多行，引号/括号内不拆。 */
export function splitLinesText(text: string): SplitLinesResult {
    const source = normalizeNewlines(text);
    if (!source.trim()) return {ok: false, lines: []};
    const numbered = /\s?\d+[.、]\s?/g;
    const arrow = /\s?[→=>]\s?/g;
    const numberedMatches = source.match(numbered);
    if (numberedMatches && numberedMatches.length > 1) {
        const lines = source.split(numbered).map(s => s.trim()).filter(Boolean);
        return {ok: lines.length > 0, lines, pattern: "numbered"};
    }
    const arrowMatches = source.match(arrow);
    if (arrowMatches && arrowMatches.length > 1) {
        const lines = source.split(arrow).map(s => s.trim()).filter(Boolean);
        return {ok: lines.length > 0, lines, pattern: "arrow"};
    }
    const candidates = ["、", "，", ",", ";", "；", "|", "·"];
    let best = "";
    let max = 0;
    for (const sep of candidates) {
        const count = countOutsideQuotes(source, sep);
        if (count > max) {
            max = count;
            best = sep;
        }
    }
    if (!best) return {ok: false, lines: []};
    const lines = splitOutsideQuotes(source, best);
    return {ok: lines.length > 0, lines, separator: best, pattern: "separator"};
}

/** 语境感知的全角/半角标点转换，保护代码、公式、网址与链接。 */
export function smartTypographyText(text: string): {text: string; chinese: boolean} {
    const source = String(text ?? "");
    const cjkCount = (source.match(new RegExp(CJK_RE.source, "g")) || []).length;
    const chinese = source.length > 0 && cjkCount / source.length > 0.1;
    const protectedParts: string[] = [];
    const token = (i: number) => `\uE000SYFE_PROTECTED_${i}\uE001`;
    let result = source;
    const patterns = [
        /```[\s\S]*?```/g,
        /`[^`\n]+`/g,
        /\$\$[\s\S]*?\$\$/g,
        /\$[^$\n]+\$/g,
        /https?:\/\/[^\s)]+/g,
        /!?\[[^\]]*\]\([^)]+\)/g,
        /!?\[\[[^\]]+\]\]/g,
    ];
    for (const re of patterns) {
        result = result.replace(re, match => {
            const idx = protectedParts.length;
            protectedParts.push(match);
            return token(idx);
        });
    }
    if (chinese) {
        result = result
            .replace(/,/g, "，")
            .replace(/\.(?!\d)/g, "。")
            .replace(/;/g, "；")
            .replace(/:/g, "：")
            .replace(/\?/g, "？")
            .replace(/!/g, "！")
            .replace(/\(/g, "（")
            .replace(/\)/g, "）")
            .replace(/"([^"]*)"/g, "“$1”")
            .replace(/([\u4e00-\u9fff])([a-zA-Z0-9])/g, "$1 $2")
            .replace(/([a-zA-Z0-9])([\u4e00-\u9fff])/g, "$1 $2");
    } else {
        result = result
            .replace(/，/g, ", ")
            .replace(/。/g, ". ")
            .replace(/；/g, "; ")
            .replace(/：/g, ": ")
            .replace(/？/g, "? ")
            .replace(/！/g, "! ")
            .replace(/（/g, "(")
            .replace(/）/g, ")")
            .replace(/[“”]/g, "\"")
            .replace(/[‘’]/g, "'")
            .replace(/ {2,}/g, " ")
            .replace(/[ \t]+\n/g, "\n");
    }
    for (let i = 0; i < protectedParts.length; i++) {
        result = result.split(token(i)).join(protectedParts[i]);
    }
    return {text: result, chinese};
}

export interface DedupeOptions {
    includeEmpty?: boolean;
    trimBeforeCompare?: boolean;
    sort?: boolean;
}

/** 按行去重；默认忽略首尾空格差异，并保留空行作为段落分隔。 */
export function dedupeLinesText(text: string, options: DedupeOptions = {}): {text: string; count: number} {
    const lines = normalizeNewlines(text).split("\n");
    const seen = new Set<string>();
    const result: string[] = [];
    for (const line of lines) {
        const content = options.trimBeforeCompare ? line.trim() : line;
        if (content === "") {
            if (options.includeEmpty) {
                if (!seen.has("")) {
                    seen.add("");
                    result.push(line);
                }
            } else {
                result.push(line);
            }
            continue;
        }
        if (!seen.has(content)) {
            seen.add(content);
            result.push(line);
        }
    }
    if (options.sort) {
        result.sort((a, b) => a.localeCompare(b, "zh-CN", {numeric: true}));
    }
    return {text: result.join("\n"), count: result.length};
}

export function numberLinesText(
    text: string,
    start = 1,
    step = 1,
    separator = ". ",
    prefix = "",
): string {
    let current = Number.isFinite(start) ? Math.trunc(start) : 1;
    const increment = Number.isFinite(step) && step !== 0 ? Math.trunc(step) : 1;
    const sep = separator || ". ";
    return normalizeNewlines(text).split("\n").map(line => {
        if (!line.trim()) return line;
        const clean = line.replace(/^\s*\d+[.)）、]?\s*/, "");
        const numbered = `${prefix}${current}${sep}${clean}`;
        current += increment;
        return numbered;
    }).join("\n");
}

/** 按缩进层级重编号有序列表（支持多级列表）。 */
export function renumberListText(text: string, start = 1, step = 1): {text: string; count: number} {
    const lines = normalizeNewlines(text).split("\n");
    const stack: Array<{indent: number; n: number}> = [];
    let count = 0;
    const out = lines.map(line => {
        const m = /^(\s*)(\d+)([.)])(\s+)(.*)$/.exec(line);
        if (!m) return line;
        count++;
        const indentText = m[1].replace(/\t/g, "    ");
        const indent = indentText.length;
        while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
        if (!stack.length || stack[stack.length - 1].indent < indent) {
            stack.push({indent, n: start});
        } else {
            stack[stack.length - 1].n += step;
        }
        const n = stack[stack.length - 1].n;
        return `${m[1]}${n}${m[3]}${m[4]}${m[5]}`;
    });
    return {text: out.join("\n"), count};
}

export interface ExtractBetweenResult {
    ok: boolean;
    matches: string[];
    text: string;
    notice: string;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractBetweenText(text: string, start: string, end: string): ExtractBetweenResult {
    const source = normalizeNewlines(text);
    const s = String(start ?? "");
    const e = String(end ?? "");
    if (!s && !e) return {ok: false, matches: [], text: "", notice: "请至少填写起始字符串或结束字符串"};
    let pattern: RegExp;
    if (s && e) {
        pattern = new RegExp(`${escapeRegExp(s)}([\\s\\S]*?)${escapeRegExp(e)}`, "g");
    } else if (s) {
        pattern = new RegExp(`${escapeRegExp(s)}([\\s\\S]*)`, "g");
    } else {
        pattern = new RegExp(`^([\\s\\S]*?)${escapeRegExp(e)}`, "g");
    }
    const matches: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
        if (match[1] !== undefined) matches.push(match[1]);
        if (match[0].length === 0) pattern.lastIndex++;
    }
    if (!matches.length) return {ok: false, matches: [], text: "", notice: "没有找到匹配内容"};
    const joined = matches.join("\n");
    return {ok: true, matches, text: joined, notice: `已提取 ${matches.length} 处匹配`};
}

export interface MergeLinesOptions {
    separator?: string;
    preserveParagraphs?: boolean;
    trimLines?: boolean;
}

export function mergeLinesText(text: string, options: MergeLinesOptions = {}): string {
    const lines = normalizeNewlines(text).split("\n");
    const separator = options.separator ?? "";
    const hasCustomSep = separator !== "";
    let result = "";
    for (const rawLine of lines) {
        const currentLine = options.trimLines ? rawLine.trim() : rawLine;
        if (currentLine === "") {
            if (options.preserveParagraphs && !hasCustomSep) result += "\n\n";
            continue;
        }
        if (result !== "" && !result.endsWith("\n")) {
            if (hasCustomSep) {
                result += separator;
            } else {
                const lastChar = result.slice(-1);
                const firstChar = currentLine.charAt(0);
                const isCjkConnection = CJK_RE.test(lastChar) && CJK_RE.test(firstChar);
                if (!isCjkConnection) result += " ";
            }
        }
        result += currentLine;
    }
    return result.replace(/[ ]{2,}/g, " ").trim();
}

export interface ListToTableResult {
    ok: boolean;
    text: string;
    notice: string;
}

function escapeTableCell(value: string): string {
    return value.replace(/\|/g, "\\|");
}

/** 多级列表转 Markdown 表格：顶层项成行，子级折叠为右侧单元格 / 多列。 */
export function listToTableText(text: string): ListToTableResult {
    const lines = normalizeNewlines(text).split("\n");
    if (!lines.some(line => /^\s*(?:[-*+]|\d+\.)\s+/.test(line))) {
        return {ok: false, text: "", notice: "请先选择 Markdown 列表文本"};
    }
    const listRegex = /^((\s*)(?:[-*+]|\d+\.)\s+)(.*)/;
    const indents: number[] = [];
    for (const line of lines) {
        const m = listRegex.exec(line);
        if (!m) continue;
        const spaces = m[2].replace(/\t/g, "    ").length;
        if (spaces > 0) indents.push(spaces);
    }
    const tabSize = indents.length ? Math.min(...indents) : 4;
    let maxLevel = 0;
    for (const line of lines) {
        const m = listRegex.exec(line);
        if (!m) continue;
        const level = Math.round(m[2].replace(/\t/g, " ".repeat(tabSize)).length / tabSize);
        if (level > maxLevel) maxLevel = level;
    }
    const preText: string[] = [];
    const tableRows: string[][] = [];
    let currentRow: string[] = [];
    let insideTable = false;
    for (const line of lines) {
        const m = listRegex.exec(line);
        if (m) {
            insideTable = true;
            const content = m[3].trim();
            const level = Math.round(m[2].replace(/\t/g, " ".repeat(tabSize)).length / tabSize);
            if (maxLevel === 1) {
                if (level === 0) {
                    if (currentRow.length) tableRows.push([...currentRow]);
                    currentRow = [content, ""];
                } else {
                    currentRow[1] = currentRow[1] ? `${currentRow[1]}<br>${content}` : content;
                }
            } else {
                if (currentRow[level] !== undefined) {
                    tableRows.push([...currentRow]);
                    currentRow = currentRow.slice(0, level);
                }
                currentRow[level] = content;
            }
        } else if (!insideTable) {
            preText.push(line);
        } else if (line.trim() && currentRow.length) {
            const lastIdx = currentRow.length - 1;
            currentRow[lastIdx] = currentRow[lastIdx] ? `${currentRow[lastIdx]}<br>${line.trim()}` : line.trim();
        }
    }
    if (currentRow.length) tableRows.push([...currentRow]);

    const applyVisualMerge = (rows: string[][]): string[][] => {
        let lastRow: string[] = [];
        return rows.map((row, rowIndex) => {
            if (rowIndex === 0) {
                lastRow = [...row];
                return row;
            }
            const processed = row.map((cell, colIndex) => {
                const samePath = row.slice(0, colIndex).every((c, i) => c === lastRow[i] || c === "");
                if (samePath && cell === lastRow[colIndex]) return "";
                return cell;
            });
            lastRow = [...row];
            return processed;
        });
    };
    const finalized = maxLevel === 1 ? tableRows : applyVisualMerge(tableRows);
    const columnCount = maxLevel + 1;
    const header = `| ${Array.from({length: columnCount}, (_, i) => i === 0 ? "项目" : `内容 ${i}`).join(" | ")} |\n`;
    const sep = `| ${Array.from({length: columnCount}, () => "---").join(" | ")} |\n`;
    const body = finalized.map(row => {
        const cells = Array.from({length: columnCount}, (_, i) => escapeTableCell(row[i] || ""));
        return `| ${cells.join(" | ")} |`;
    }).join("\n");
    let out = `${header}${sep}${body}`;
    if (preText.length > 0) {
        const pre = preText.join("\n").trimEnd();
        if (pre) out = `${pre}\n\n${out}`;
    }
    return {ok: true, text: out, notice: `已转换为 ${columnCount} 列 × ${finalized.length} 行表格`};
}

function splitTableRow(line: string): string[] {
    let source = line.trim();
    if (source.startsWith("|")) source = source.slice(1);
    if (source.endsWith("|") && !source.endsWith("\\|")) source = source.slice(0, -1);
    const cells: string[] = [];
    let current = "";
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === "\\" && source[i + 1] === "|") {
            current += "|";
            i++;
        } else if (ch === "|") {
            cells.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    cells.push(current.trim());
    return cells;
}

export interface TableToListResult {
    ok: boolean;
    text: string;
    notice: string;
}

/** Markdown 表格转多级列表；非表格行原样保留。 */
export function tableToListText(text: string): TableToListResult {
    const lines = normalizeNewlines(text).split("\n");
    const out: string[] = [];
    let tableRows = 0;
    for (const line of lines) {
        if (!line.includes("|")) {
            out.push(line);
            continue;
        }
        if (/^\s*\|?[\s\-:|]+\|?\s*$/.test(line)) continue;
        const cells = splitTableRow(line);
        if (cells.length < 2) {
            out.push(line);
            continue;
        }
        const isSkeleton = cells.every(cell => !cell || cell === "项目" || /^内容(\s+\d+)?$/.test(cell));
        if (isSkeleton) continue;
        tableRows++;
        cells.forEach((cell, index) => {
            if (!cell) return;
            out.push(`${"  ".repeat(index)}- ${cell.replace(/<br\s*\/?>/gi, " ").trim()}`);
        });
    }
    if (!tableRows) return {ok: false, text: "", notice: "请先选中 Markdown 表格或将光标放在表格内"};
    return {ok: true, text: out.join("\n"), notice: `已把 ${tableRows} 行表格转换为多级列表`};
}

function findTableBlock(text: string, offset: number): {start: number; end: number} | null {
    const lines = normalizeNewlines(text).split("\n");
    const offsets: number[] = [];
    let pos = 0;
    for (const line of lines) {
        offsets.push(pos);
        pos += line.length + 1;
    }
    const safe = clamp(offset, 0, text.length);
    let idx = lines.findIndex((line, i) => safe >= offsets[i] && safe <= offsets[i] + line.length);
    if (idx < 0) idx = lines.length - 1;
    if (!lines[idx]?.includes("|")) {
        let best = -1;
        let bestDist = Infinity;
        lines.forEach((line, i) => {
            if (!line.includes("|")) return;
            const dist = Math.abs(offsets[i] - safe);
            if (dist < bestDist) {
                bestDist = dist;
                best = i;
            }
        });
        if (best < 0) return null;
        idx = best;
    }
    let first = idx;
    while (first > 0 && lines[first - 1].includes("|")) first--;
    let last = idx;
    while (last < lines.length - 1 && lines[last + 1].includes("|")) last++;
    return {start: offsets[first], end: offsets[last] + lines[last].length};
}

function listBlockAt(text: string, offset: number): {start: number; end: number} {
    const lines = normalizeNewlines(text).split("\n");
    const offsets: number[] = [];
    let pos = 0;
    for (const line of lines) {
        offsets.push(pos);
        pos += line.length + 1;
    }
    const safe = clamp(offset, 0, text.length);
    let idx = lines.findIndex((line, i) => safe >= offsets[i] && safe <= offsets[i] + line.length);
    if (idx < 0) idx = lines.length - 1;
    const isListLine = (line: string) => /^\s*(?:\d+[.)]|[-*+])\s+/.test(line);
    if (!isListLine(lines[idx] || "")) return lineBoundsAt(text, safe);
    let first = idx;
    while (first > 0 && isListLine(lines[first - 1] || "")) first--;
    let last = idx;
    while (last < lines.length - 1 && isListLine(lines[last + 1] || "")) last++;
    return {start: offsets[first], end: offsets[last] + lines[last].length};
}

function cycleListLine(line: string): string {
    const indent = /^\s*/.exec(line)?.[0] || "";
    const body = line.slice(indent.length);
    if (!body.trim()) return line;
    const task = /^[-*+]\s+\[[ xX]\]\s+(.*)$/.exec(body);
    if (task) return indent + task[1];
    const bullet = /^[-*+]\s+(.*)$/.exec(body);
    if (bullet) return `${indent}1. ${bullet[1]}`;
    const ordered = /^\d+[.)]\s+(.*)$/.exec(body);
    if (ordered) return `${indent}- [ ] ${ordered[1]}`;
    return `${indent}- ${body}`;
}

/**
 * 在完整文档上执行文本工具命令，按选区/当前行/全文决定作用域。
 * 纯函数，便于 CDP 与单元探针直接验证。
 */
export function applyTextToolToText(
    text: string,
    from: number,
    to: number,
    tool: EditorTextToolId,
    options: EditorTextToolOptions = {},
): EditorTextToolResult {
    const doc = String(text ?? "");
    let start = clamp(Math.min(from, to), 0, doc.length);
    let end = clamp(Math.max(from, to), 0, doc.length);
    const hasSelection = start !== end;
    const selectionRequired = (): EditorTextToolResult => unchanged(doc, start, end, "请先选择要处理的文本");

    if (tool === "clearFormat") {
        return clearInlineFormatting(doc, start, end);
    }

    if (tool === "plainText") {
        if (!hasSelection) return unchanged(doc, start, end, "请先选择要转换为纯文本的内容");
        const plain = markdownToPlainText(doc.slice(start, end));
        return {
            changed: false,
            text: doc,
            selectionStart: start,
            selectionEnd: end,
            copyText: plain,
            notice: `已复制纯文本（${plain.length} 字符）`,
        };
    }

    if (tool === "insertBlankLines") {
        let targetStart = start;
        let targetEnd = end;
        if (!hasSelection) {
            targetStart = 0;
            targetEnd = doc.length;
        }
        const target = doc.slice(targetStart, targetEnd);
        const replacedText = insertBlankLinesText(target);
        return replaced(doc, targetStart, targetEnd, replacedText, `已在行间插入空行`);
    }

    if (tool === "toggleInlineMath") {
        if (!hasSelection) {
            const insert = "$$";
            const next = doc.slice(0, start) + insert + doc.slice(start);
            return {
                changed: true,
                text: next,
                selectionStart: start + 1,
                selectionEnd: start + 1,
                notice: "已插入行内公式，光标位于公式内",
            };
        }
        const selected = doc.slice(start, end);
        let result: string;
        if (/^\$[^$][\s\S]*[^$]\$$/.test(selected) || /^\$[^$]\$$/.test(selected)) {
            result = selected.slice(1, -1);
        } else if (selected.startsWith("$$") && selected.endsWith("$$") && selected.length >= 4) {
            result = selected.slice(1, -1);
        } else {
            result = `$${selected}$`;
        }
        return replaced(doc, start, end, result, result.length < selected.length ? "已取消行内公式" : "已包裹为行内公式");
    }

    if (tool === "cycleList") {
        let targetStart = start;
        let targetEnd = end;
        if (!hasSelection) {
            const bounds = lineBoundsAt(doc, start);
            targetStart = bounds.start;
            targetEnd = bounds.end;
        } else {
            const first = lineBoundsAt(doc, targetStart);
            const last = lineBoundsAt(doc, targetEnd);
            targetStart = first.start;
            targetEnd = last.end;
        }
        const target = doc.slice(targetStart, targetEnd);
        const replacedText = target.split("\n").map(cycleListLine).join("\n");
        return replaced(doc, targetStart, targetEnd, replacedText, "已循环切换列表类型");
    }

    if (tool === "renumberList") {
        let targetStart = start;
        let targetEnd = end;
        if (!hasSelection) {
            const block = listBlockAt(doc, start);
            targetStart = block.start;
            targetEnd = block.end;
        } else {
            targetStart = lineBoundsAt(doc, targetStart).start;
            targetEnd = lineBoundsAt(doc, targetEnd).end;
        }
        const target = doc.slice(targetStart, targetEnd);
        if (!/^\s*\d+[.)]\s+/m.test(target)) {
            return unchanged(doc, start, end, "未找到有序列表项，请先选择有序列表或把光标放在列表内");
        }
        const result = renumberListText(target, options.numberStart ?? 1, options.numberStep ?? 1);
        return replaced(doc, targetStart, targetEnd, result.text, `已重编号 ${result.count} 个列表项`);
    }

    if (tool === "tableToList") {
        let targetStart = start;
        let targetEnd = end;
        if (!hasSelection || !doc.slice(start, end).includes("|")) {
            const block = findTableBlock(doc, start);
            if (!block) return unchanged(doc, start, end, "请先选中 Markdown 表格或将光标放在表格内");
            targetStart = block.start;
            targetEnd = block.end;
        }
        const target = doc.slice(targetStart, targetEnd);
        const result = tableToListText(target);
        if (!result.ok) return unchanged(doc, start, end, result.notice);
        return replaced(doc, targetStart, targetEnd, result.text, result.notice);
    }

    if (tool === "extractBetween") {
        let targetStart = start;
        let targetEnd = end;
        if (!hasSelection) {
            targetStart = 0;
            targetEnd = doc.length;
        }
        const target = doc.slice(targetStart, targetEnd);
        const result = extractBetweenText(target, options.start ?? "[", options.end ?? "]");
        if (!result.ok) return unchanged(doc, start, end, result.notice);
        return replaced(doc, targetStart, targetEnd, result.text, result.notice);
    }

    if (tool === "removeBlankLines") {
        if (!hasSelection) return selectionRequired();
        const target = doc.slice(start, end);
        const next = processWhitespaceText(target, {removeEmptyLines: true});
        return replaced(doc, start, end, next, next === target ? "未发现空行" : "已删除空行");
    }

    if (tool === "trimLineEnds" || tool === "compressSpaces" || tool === "removeAllWhitespace") {
        if (!hasSelection) return selectionRequired();
        const target = doc.slice(start, end);
        const opts: WhitespaceOptions = tool === "trimLineEnds"
            ? {trim: true}
            : tool === "compressSpaces"
                ? {compress: true}
                : {all: true};
        const next = processWhitespaceText(target, opts);
        const notice = tool === "trimLineEnds"
            ? "已去除行首尾空格"
            : tool === "compressSpaces"
                ? "已压缩多余空格"
                : "已删除所有空白字符";
        return replaced(doc, start, end, next, next === target ? "没有需要清理的空白" : notice);
    }

    if (tool === "splitLines" || tool === "dedupeLines" || tool === "smartSymbols"
        || tool === "listToTable" || tool === "mergeLines" || tool === "numberLines") {
        if (!hasSelection) return selectionRequired();
        const target = doc.slice(start, end);
        if (tool === "splitLines") {
            const result = splitLinesText(target);
            if (!result.ok) return unchanged(doc, start, end, "未识别到明显分隔符或编号");
            const notice = result.pattern === "numbered"
                ? "已按数字编号拆分为多行"
                : result.pattern === "arrow"
                    ? "已按箭头拆分为多行"
                    : `已按「${result.separator}」拆分为 ${result.lines.length} 行`;
            return replaced(doc, start, end, result.lines.join("\n"), notice);
        }
        if (tool === "dedupeLines") {
            const before = target.split(/\r?\n/).length;
            const result = dedupeLinesText(target, {trimBeforeCompare: true});
            if (result.text === target) return unchanged(doc, start, end, "没有重复行");
            return replaced(doc, start, end, result.text, `已去重，剩余 ${result.count} 行（原 ${before} 行）`);
        }
        if (tool === "smartSymbols") {
            const result = smartTypographyText(target);
            if (result.text === target) return unchanged(doc, start, end, "标点无需转换");
            return replaced(doc, start, end, result.text, result.chinese ? "中文语境：已规范为全角标点" : "英文语境：已规范为半角标点");
        }
        if (tool === "listToTable") {
            const result = listToTableText(target);
            if (!result.ok) return unchanged(doc, start, end, result.notice);
            return replaced(doc, start, end, result.text, result.notice);
        }
        if (tool === "mergeLines") {
            const next = mergeLinesText(target, {
                separator: options.separator ?? "",
                preserveParagraphs: options.preserveParagraphs ?? true,
                trimLines: options.trimLines ?? true,
            });
            const notice = options.separator ? `已按「${options.separator}」合并行` : "已智能合并行";
            return replaced(doc, start, end, next, notice);
        }
        const next = numberLinesText(
            target,
            options.numberStart ?? 1,
            options.numberStep ?? 1,
            options.numberSeparator ?? ". ",
        );
        return replaced(doc, start, end, next, `已从 ${options.numberStart ?? 1} 开始重新编号`);
    }

    return unchanged(doc, start, end, "未知的文本工具");
}