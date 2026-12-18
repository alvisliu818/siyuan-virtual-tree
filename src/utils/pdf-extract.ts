// PDF 文本提取与原生批注导出（PDF Studio 类能力）：
// 用 pdfjs-dist 逐页读取文本层 / 原生批注，输出 Markdown，可复制或保存为思源笔记。
import {PLUGIN_NAME} from "../constants";
import {readBinaryFile} from "../api/file";
import {basename} from "./path";

let g_pdfjs: any = null;

async function loadPdfJs(): Promise<any> {
    if (g_pdfjs) return g_pdfjs;
    const mod: any = await import("pdfjs-dist");
    g_pdfjs = mod?.getDocument ? mod : (mod?.default || mod);
    const base = new URL(`/plugins/${PLUGIN_NAME}/pdfjs/`, window.location.origin).toString();
    g_pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.js`;
    return g_pdfjs;
}

export async function openPdf(path: string): Promise<{doc: any; pdfjs: any}> {
    const pdfjs = await loadPdfJs();
    const data = await readBinaryFile(path);
    const base = new URL(`/plugins/${PLUGIN_NAME}/pdfjs/`, window.location.origin).toString();
    const task = pdfjs.getDocument({
        data,
        cMapUrl: `${base}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${base}standard_fonts/`,
    });
    const doc = await task.promise;
    return {doc, pdfjs};
}

function textContentToLines(content: any): string {
    const items: any[] = Array.isArray(content?.items) ? content.items : [];
    const lines: string[] = [];
    let buf = "";
    let lastY: number | null = null;
    for (const item of items) {
        const str = String(item?.str ?? "");
        const y = Array.isArray(item?.transform) ? Number(item.transform[5]) : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5 && buf.trim()) {
            lines.push(buf.trimEnd());
            buf = "";
        }
        buf += str;
        if (item?.hasEOL) {
            lines.push(buf.trimEnd());
            buf = "";
            lastY = null;
            continue;
        }
        if (str.trim() && y !== null) lastY = y;
    }
    if (buf.trim()) lines.push(buf.trimEnd());
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface PdfTextResult {
    pageCount: number;
    pages: Array<{page: number; text: string}>;
    markdown: string;
}

export async function extractPdfText(path: string, opts?: {fromPage?: number; toPage?: number; includePageHeadings?: boolean; onProgress?: (done: number, total: number) => void}): Promise<PdfTextResult> {
    const {doc} = await openPdf(path);
    try {
        const total = Number(doc?.numPages || 0);
        const from = Math.max(1, opts?.fromPage || 1);
        const to = Math.min(total, opts?.toPage || total);
        const pages: Array<{page: number; text: string}> = [];
        for (let p = from; p <= to; p++) {
            const page = await doc.getPage(p);
            const content = await page.getTextContent();
            const text = textContentToLines(content);
            pages.push({page: p, text});
            opts?.onProgress?.(p - from + 1, Math.max(1, to - from + 1));
        }
        const includeHeadings = opts?.includePageHeadings !== false;
        const markdown = includeHeadings
            ? pages.map(pg => `## 第 ${pg.page} 页\n\n${pg.text || "（本页无可提取文本）"}`).join("\n\n---\n\n")
            : pages.map(pg => pg.text).filter(Boolean).join("\n\n");
        return {pageCount: total, pages, markdown};
    } finally {
        try { void doc?.destroy?.(); } catch { /* ignore */ }
    }
}

export function renderPdfNativeAnnotationBlock(path: string, result: {pageCount: number; annotations: PdfNativeAnnotation[]; markdown: string}): string {
    const name = basename(path);
    const count = result.annotations.length;
    if (!count) return "";
    const lines = [
        `## PDF 批注 · ${name}`,
        "",
        `> 共 ${count} 条原生批注，共 ${result.pageCount} 页。来源：[${name}](${path})`,
        "",
        result.markdown,
    ];
    return `${lines.join("\n").trim()}\n`;
}

export interface PdfNativeAnnotation {
    page: number;
    subtype: string;
    contents: string;
    author: string;
    modified: string;
    color: string;
    rect: number[];
    label: string;
}

const ANNOT_LABELS: Record<string, string> = {
    Text: "便签",
    Highlight: "高亮",
    Underline: "下划线",
    Squiggly: "波浪线",
    StrikeOut: "删除线",
    FreeText: "文本框",
    Square: "矩形",
    Circle: "椭圆",
    Line: "直线",
    Ink: "手写",
    Stamp: "印章",
    Caret: "插入符",
    Polygon: "多边形",
    PolyLine: "折线",
};

function toHexColor(color: unknown): string {
    if (!Array.isArray(color) || !color.length) return "";
    return "#" + color.slice(0, 3).map(v => {
        const n = Math.max(0, Math.min(255, Math.round(Number(v) * 255)));
        return n.toString(16).padStart(2, "0");
    }).join("");
}

function decodeText(value: unknown): string {
    const s = String(value ?? "").trim();
    // PDF.js 的书签/批注有时带 UTF-16 BOM
    if (/^\ufeff|^þÿ/.test(s)) {
        try {
            const bytes = new Uint8Array(s.length);
            for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
            return new TextDecoder("utf-16be").decode(bytes).replace(/^\ufeff/, "").trim();
        } catch { /* ignore */ }
    }
    return s;
}

export async function extractPdfNativeAnnotations(path: string, onProgress?: (done: number, total: number) => void): Promise<{pageCount: number; annotations: PdfNativeAnnotation[]; markdown: string}> {
    const {doc} = await openPdf(path);
    try {
        const total = Number(doc?.numPages || 0);
        const annotations: PdfNativeAnnotation[] = [];
        for (let p = 1; p <= total; p++) {
            const page = await doc.getPage(p);
            let raw: any[] = [];
            try {
                raw = await page.getAnnotations({intent: "display"});
            } catch {
                raw = [];
            }
            for (const a of raw || []) {
                const subtype = String(a?.subtype || "");
                if (!subtype || subtype === "Link" || subtype === "Popup") continue;
                const contents = decodeText(a?.contents);
                const author = decodeText(a?.titleObj?.str || a?.author);
                const label = ANNOT_LABELS[subtype] || subtype;
                // 跳过既无内容也无坐标元的杂项
                if (!contents && subtype === "Widget") continue;
                annotations.push({
                    page: p,
                    subtype,
                    contents,
                    author,
                    modified: String(a?.creationDate || a?.modDate || ""),
                    color: toHexColor(a?.colorInfo?.color || a?.color),
                    rect: Array.isArray(a?.rect) ? a.rect : [],
                    label,
                });
            }
            onProgress?.(p, Math.max(1, total));
        }
        const markdown = annotations.length
            ? annotations.map(a => {
                const meta = [a.author ? `作者：${a.author}` : "", a.modified ? `时间：${a.modified}` : ""].filter(Boolean).join(" · ");
                return `- **第 ${a.page} 页 · ${a.label}**${meta ? `（${meta}）` : ""}\n  ${a.contents ? a.contents.replace(/\n/g, "\n  ") : "（无批注文字）"}`;
            }).join("\n")
            : "（该 PDF 没有内嵌批注）";
        return {pageCount: total, annotations, markdown};
    } finally {
        try { void doc?.destroy?.(); } catch { /* ignore */ }
    }
}
