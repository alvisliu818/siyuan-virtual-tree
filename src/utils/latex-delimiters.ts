// LaTeX 分隔符渲染（按功能并入自 obsidian-my-obsidian/modules/latex-delimiter-renderer）：
// 渲染 \(...\) 行内公式与 \[...\] 展示公式，但不改动笔记源文件；
// 同时给静态 Markdown 渲染面提供只读的 in-memory 转换（代码围栏/行内码内保持原样）。

export type MathDelimiterMatch = {
    from: number;
    to: number;
    source: string;
    display: boolean;
};

/** 判断 position 处的字符是否被奇数个反斜杠转义（CommonMark 的 \\ 语义）。 */
export function isEscaped(text: string, index: number): boolean {
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor--) {
        backslashes++;
    }
    return backslashes % 2 === 1;
}

/** 查找未被转义的闭合分隔符；找不到返回 -1。 */
export function findClosingDelimiter(text: string, from: number, close: string): number {
    for (let cursor = from; cursor <= text.length - close.length; cursor++) {
        if (text.startsWith(close, cursor) && !isEscaped(text, cursor)) return cursor;
    }
    return -1;
}

/**
 * 在纯文本里查找 \(...\) / \[...\] 公式（不做代码区排除，调用方负责排除围栏与行内码）。
 * 空公式忽略；行内 \(...\) 的源文本不允许跨行（与参考实现一致）。
 */
export function findMathDelimiters(text: string, offset = 0): MathDelimiterMatch[] {
    const matches: MathDelimiterMatch[] = [];
    for (let cursor = 0; cursor < text.length - 1; cursor++) {
        if (text[cursor] !== "\\" || isEscaped(text, cursor)) continue;
        const kind = text[cursor + 1];
        if (kind !== "(" && kind !== "[") continue;
        const display = kind === "[";
        const close = display ? "\\]" : "\\)";
        const closeAt = findClosingDelimiter(text, cursor + 2, close);
        if (closeAt === -1) continue;
        const source = text.slice(cursor + 2, closeAt);
        if (source.trim().length === 0 || (!display && source.includes("\n"))) continue;
        matches.push({
            from: offset + cursor,
            to: offset + closeAt + close.length,
            source,
            display,
        });
        cursor = closeAt + close.length - 1;
    }
    return matches;
}

function convertPlainSegment(text: string): string {
    const matches = findMathDelimiters(text);
    if (matches.length === 0) return text;
    let converted = "";
    let cursor = 0;
    for (const match of matches) {
        converted += text.slice(cursor, match.from);
        converted += match.display ? `$$${match.source}$$` : `$${match.source}$`;
        cursor = match.to;
    }
    return converted + text.slice(cursor);
}

/** 仅供内存渲染转换使用：代码围栏与行内代码内的分隔符保持字面量。 */
export function convertForObsidianRender(markdown: string): string {
    const fencedPattern = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/g;
    const inlineCodePattern = /(`+[^`\n]*?`+)/g;
    return markdown
        .split(fencedPattern)
        .map((block) => {
            if (block.startsWith("```") || block.startsWith("~~~")) return block;
            return block
                .split(inlineCodePattern)
                .map((piece) => (piece.startsWith("`") ? piece : convertPlainSegment(piece)))
                .join("");
        })
        .join("");
}

/** Markdown 转义后的可见文本：\(E=mc^2\) → (E=mc^2)，a\,b → a,b。 */
const ESCAPABLE = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
export function stripMarkdownEscapes(source: string): string {
    let result = "";
    for (let index = 0; index < source.length; index++) {
        if (source[index] === "\\" && ESCAPABLE.includes(source[index + 1] ?? "")) {
            result += source[index + 1];
            index++;
            continue;
        }
        result += source[index];
    }
    return result;
}

/** 去掉 Markdown 会吃掉的强调标记（LaTeX 下标里的 _ 常见）。 */
export function stripEmphasis(source: string): string {
    return source.replace(/[*_~]/g, "");
}

/** 公式渲染后的可见外形：\(a\,b\) → (a,b)。 */
export function visibleForm(match: MathDelimiterMatch): string {
    return stripMarkdownEscapes(
        (match.display ? "\\[" : "\\(") + match.source + (match.display ? "\\]" : "\\)"),
    );
}

const DRIFT_WINDOW = 120;

/**
 * 在渲染后的可见文本里定位公式：精确命中 → 向前 120 字符漂移窗口 → 去强调归一化匹配。
 * 每步都有界，命中失败时宁可保持原文，也不会把别处相似文本当成公式。
 */
export function locateVisible(
    text: string,
    needle: string,
    from: number,
    at: number,
): {from: number; to: number} | null {
    const anchor = Math.max(from, at);
    const exact = text.indexOf(needle, anchor);
    if (exact !== -1) return {from: exact, to: exact + needle.length};

    const back = Math.max(from, at - DRIFT_WINDOW);
    if (back < anchor) {
        const retry = text.indexOf(needle, back);
        if (retry !== -1) return {from: retry, to: retry + needle.length};
    }

    const start = text.indexOf(needle[0], anchor);
    if (start === -1) return null;
    const want = stripEmphasis(needle.slice(1, -1));
    const limit = Math.min(text.length, start + 1 + needle.length + DRIFT_WINDOW);
    for (let close = start + 1; close < limit; close++) {
        if (text[close] !== needle[needle.length - 1]) continue;
        if (stripEmphasis(text.slice(start + 1, close)) === want) {
            return {from: start, to: close + 1};
        }
    }
    return null;
}

/** 从整篇文本与行区间切出该渲染元素对应的原文片段。 */
export function sectionTextOf(section: {
    text: string;
    lineStart: number;
    lineEnd: number;
}): string {
    return section.text.split("\n").slice(section.lineStart, section.lineEnd + 1).join("\n");
}