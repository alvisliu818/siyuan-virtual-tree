// PDF 大纲转 Markdown（对应 pdf-plus 的 copy-outline-as-list / copy-outline-as-headings）。
export interface PdfOutlineEntry {
    title: string;
    depth: number;
    page: number | null;
    url?: string;
    bold?: boolean;
    italic?: boolean;
}

export type PdfOutlineCopyMode = "list" | "heading";

function cleanTitle(raw: unknown): string {
    return String(raw ?? "").replace(/\s+/g, " ").trim() || "未命名书签";
}

function escapeLinkText(raw: string): string {
    return raw.replace(/([\\\[\]])/g, "\\$1");
}

function pdfLinkTarget(path: string, entry: PdfOutlineEntry): string {
    if (entry.page != null && Number.isFinite(entry.page) && entry.page > 0) {
        const base = String(path || "").trim();
        const target = `${base}#page=${Math.round(entry.page)}`;
        return /[\s()<>]/.test(target) ? `<${target}>` : target;
    }
    return String(entry.url || "").trim();
}

function entryLink(path: string, entry: PdfOutlineEntry, display: string): string {
    const target = pdfLinkTarget(path, entry);
    return target ? `[${escapeLinkText(display)}](${target})` : display;
}

/** 把 PDF 大纲条目格式化为 Markdown 列表或标题；不修改 PDF，纯文本导出。 */
export function formatPdfOutlineMarkdown(entries: PdfOutlineEntry[], mode: PdfOutlineCopyMode, pdfPath: string): string {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) return "";
    if (mode === "list") {
        return list.map(entry => {
            const depth = Math.max(0, Math.min(12, Math.floor(entry.depth || 0)));
            const title = cleanTitle(entry.title);
            const link = entryLink(pdfPath, entry, title);
            return `${"  ".repeat(depth)}- ${link}`;
        }).join("\n");
    }
    const blocks: string[] = [];
    for (const entry of list) {
        const depth = Math.max(0, Math.min(4, Math.floor(entry.depth || 0)));
        const level = Math.min(6, 2 + depth);
        const title = cleanTitle(entry.title);
        const target = pdfLinkTarget(pdfPath, entry);
        if (!target) {
            blocks.push(`${"#".repeat(level)} ${title}`);
            continue;
        }
        const display = entry.page != null && entry.page > 0 ? `p.${Math.round(entry.page)}` : title;
        blocks.push(`${"#".repeat(level)} ${title}\n\n[${escapeLinkText(display)}](${target})`);
    }
    return blocks.join("\n\n");
}

export function formatPdfOutlineAsList(entries: PdfOutlineEntry[], pdfPath: string): string {
    return formatPdfOutlineMarkdown(entries, "list", pdfPath);
}

export function formatPdfOutlineAsHeadings(entries: PdfOutlineEntry[], pdfPath: string): string {
    return formatPdfOutlineMarkdown(entries, "heading", pdfPath);
}