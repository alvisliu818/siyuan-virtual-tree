// PDF++ 剩余能力：页面视图链接、矩形选区嵌入、书签写入、标注链接文本与页码标签覆盖。
// 坐标沿用 PDF 用户空间（原点左下角、单位 pt）；所有链接格式对齐 Obsidian PDF++。
import {
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFHexString,
    PDFName,
    PDFNumber,
    PDFRef,
} from "pdf-lib";
import type {PdfAnnotation} from "./pdf-annotations";
import {basename} from "./path";

export interface PdfViewLinkState {
    page: number;
    left: number;
    top: number;
    zoom: number;
}

export type PdfRectTuple = [number, number, number, number];

/** 生成指向当前 PDF 页码与滚动/缩放视图的 wikilink（对应 pdf-plus copy-link-to-page-view）。 */
export function buildPdfViewLink(path: string, state: PdfViewLinkState): string {
    const file = String(path || "").replace(/\\/g, "/");
    const page = Math.max(1, Math.floor(Number(state.page) || 1));
    const left = Math.round(Number.isFinite(state.left) ? state.left : 0);
    const top = Number.isFinite(state.top) ? Math.round(state.top * 10) / 10 : 0;
    const zoom = Number.isFinite(state.zoom) ? Math.round(state.zoom * 100) / 100 : 1;
    const display = `${basename(file).replace(/\.pdf$/i, "")}, p. ${page}`;
    return `[[${file}#page=${page}&offset=${left},${top},${zoom}|${display}]]`;
}

/** 生成矩形选区嵌入（对应 pdf-plus rectangular-selection）：![[file.pdf#page=N&rect=left,bottom,right,top]] */
export function buildPdfRectEmbedLink(path: string, page: number, rect: PdfRectTuple, color?: string): string {
    const file = String(path || "").replace(/\\/g, "/");
    const n = Math.max(1, Math.floor(Number(page) || 1));
    const round = (v: number) => Math.round(Number.isFinite(v) ? v : 0);
    const rectPart = rect.map(round).join(",");
    const colorPart = color ? `&color=${encodeURIComponent(color)}` : "";
    return `![[${file}#page=${n}&rect=${rectPart}${colorPart}]]`;
}

/** 生成当前 PDF 标注的 Markdown 列表：每条含原文/批注与可跳转的标注链接。 */
export function buildPdfAnnotationsLinksMarkdown(path: string, annotations: PdfAnnotation[]): string {
    const file = String(path || "").replace(/\\/g, "/");
    const stem = basename(file).replace(/\.pdf$/i, "");
    const lines: string[] = [];
    const sorted = [...(annotations || [])].sort((a, b) => (a.pageIndex - b.pageIndex) || (a.rect[1] - b.rect[1]));
    for (const annot of sorted) {
        const page = Math.max(1, Math.floor((annot.pageIndex || 0) + 1));
        const id = encodeURIComponent(String(annot.id || ""));
        if (!id) continue;
        const text = String(annot.highlightedText || annot.contents || "").replace(/\s+/g, " ").trim();
        const display = `${stem}, p. ${page}`;
        const link = `[[${file}#page=${page}&annotation=${id}|${display}]]`;
        lines.push(text ? `- ${text} — ${link}` : `- ${display} ${link}`);
    }
    return lines.join("\n");
}

/**
 * 向 PDF 现有书签大纲追加一个指向指定页的顶层书签（保存后由 PDF.js getOutline 读取）。
 * 保留原有 Bookmark 树并维护 First/Last/Prev/Next/Count。
 */
export function appendPdfOutlineBookmark(doc: PDFDocument, title: string, pageIndex: number): void {
    const ctx: any = doc.context;
    const catalog = doc.catalog;
    const count = doc.getPageCount();
    const idx = Math.max(0, Math.min(count - 1, Math.floor(Number(pageIndex) || 0)));
    const pageRef = doc.getPage(idx).ref;
    const cleanTitle = String(title || "").trim() || `第 ${idx + 1} 页`;

    let rootRef = catalog.get(PDFName.of("Outlines"));
    let rootDict: PDFDict | undefined;
    if (rootRef instanceof PDFRef) {
        const looked = ctx.lookup(rootRef);
        if (looked instanceof PDFDict) rootDict = looked;
    }
    if (!rootDict) {
        rootDict = ctx.obj({}) as PDFDict;
        rootDict.set(PDFName.of("Type"), PDFName.of("Outlines"));
        rootDict.set(PDFName.of("Count"), PDFNumber.of(0));
        const createdRootRef = ctx.register(rootDict);
        rootRef = createdRootRef;
        catalog.set(PDFName.of("Outlines"), createdRootRef);
    }

    const dest = ctx.obj([]) as PDFArray;
    dest.push(pageRef);
    dest.push(PDFName.of("Fit"));

    const item = ctx.obj({}) as PDFDict;
    item.set(PDFName.of("Title"), PDFHexString.fromText(cleanTitle));
    item.set(PDFName.of("Parent"), rootRef as PDFRef);
    item.set(PDFName.of("Dest"), dest);
    const itemRef = ctx.register(item);

    const lastRaw = rootDict.get(PDFName.of("Last"));
    let lastRef: PDFRef | undefined;
    let lastDict: PDFDict | undefined;
    if (lastRaw instanceof PDFRef) {
        lastRef = lastRaw;
        const looked = ctx.lookup(lastRef);
        if (looked instanceof PDFDict) lastDict = looked;
    }
    if (lastRef) {
        item.set(PDFName.of("Prev"), lastRef);
        lastDict?.set(PDFName.of("Next"), itemRef);
    } else {
        rootDict.set(PDFName.of("First"), itemRef);
    }
    rootDict.set(PDFName.of("Last"), itemRef);

    const countRaw = rootDict.get(PDFName.of("Count"));
    let oldCount = 0;
    if (countRaw instanceof PDFNumber) oldCount = countRaw.asNumber();
    else if (countRaw instanceof PDFRef) {
        const looked = ctx.lookup(countRaw);
        if (looked instanceof PDFNumber) oldCount = looked.asNumber();
    }
    rootDict.set(PDFName.of("Count"), PDFNumber.of(Math.max(0, Math.floor(oldCount)) + 1));
}

// ==================== 页码标签覆盖（用户自定义，持久化在本地插件存储中） ====================
export const PDF_PAGE_LABELS_STORAGE_KEY = "syfe-pdf-page-labels-v1";

export function loadPdfPageLabelOverrides(path: string): string[] | null {
    try {
        const raw = JSON.parse(localStorage.getItem(PDF_PAGE_LABELS_STORAGE_KEY) || "{}");
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const list = (raw as any)[path];
        if (!Array.isArray(list)) return null;
        const out = list.map((item: any) => String(item ?? ""));
        return out.some(v => v.trim()) ? out : null;
    } catch {
        return null;
    }
}

export function savePdfPageLabelOverrides(path: string, labels: string[] | null): void {
    try {
        const raw = JSON.parse(localStorage.getItem(PDF_PAGE_LABELS_STORAGE_KEY) || "{}");
        const map = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        if (!labels || !labels.some(v => String(v || "").trim())) {
            delete map[path];
        } else {
            map[path] = labels.map(v => String(v ?? ""));
        }
        localStorage.setItem(PDF_PAGE_LABELS_STORAGE_KEY, JSON.stringify(map));
    } catch { /* ignore */ }
}

/** 把用户覆盖的页码标签叠加到 PDF 原生页码标签（空行沿用原标签）。 */
export function mergePdfPageLabels(rawLabels: string[], overrides: string[] | null, total: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < total; i++) {
        const raw = String(rawLabels[i] ?? "").trim();
        const custom = String(overrides?.[i] ?? "").trim();
        out.push(custom || raw);
    }
    return out;
}