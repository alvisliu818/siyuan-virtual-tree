// Markdown 标题大纲：扫描 ATX / Setext 标题，跳过 frontmatter 与代码围栏。
export interface MarkdownHeading {
    level: number;
    text: string;
    /** 1-based 行号 */
    line: number;
}

function cleanHeadingText(text: string): string {
    return text
        .replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[*_`~]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function frontmatterEnd(lines: string[]): number {
    if (!/^---\s*$/.test(lines[0] || "")) return 0;
    for (let i = 1; i < lines.length; i++) {
        if (/^---\s*$/.test(lines[i]!)) return i + 1;
    }
    return 0;
}

/** 从 Markdown 正文提取标题；同文件行号用于跳转。 */
export function parseMarkdownHeadings(source: string): MarkdownHeading[] {
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    const out: MarkdownHeading[] = [];
    let fence: string | null = null;
    for (let i = frontmatterEnd(lines); i < lines.length; i++) {
        const text = lines[i]!;
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(text);
        if (fenceMatch) {
            const ch = fenceMatch[1]![0]!;
            if (fence === null) fence = ch;
            else if (ch === fence) fence = null;
            continue;
        }
        if (fence !== null) continue;

        const atx = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text);
        if (atx) {
            const label = cleanHeadingText(atx[2]!);
            if (label) out.push({level: atx[1]!.length, text: label, line: i + 1});
            continue;
        }

        // Setext：标题下一行全是 = 或 -
        const next = lines[i + 1] || "";
        if (text.trim() && /^\s*(=+|-+)\s*$/.test(next) && !/^\s*([-*+]|\d+[.)])\s+/.test(text)) {
            const label = cleanHeadingText(text);
            if (label) {
                out.push({level: next.trim().startsWith("=") ? 1 : 2, text: label, line: i + 1});
            }
            i++;
        }
    }
    return out;
}
