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
