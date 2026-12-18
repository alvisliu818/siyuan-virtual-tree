// PDF 标注模型与 pdf-lib 读写（按功能并入 office-suite 的 PDF 标注编辑能力）。
// 坐标一律使用 PDF 用户空间（原点在页面左下角、单位 pt）；绘制层负责与 viewport 互转。
import {
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFHexString,
    PDFName,
    PDFNumber,
    PDFRef,
    PDFString,
} from "pdf-lib";

export type PdfAnnotationType =
    | "highlight"
    | "underline"
    | "ink"
    | "note"
    | "freetext"
    | "square"
    | "circle"
    | "line";

export type PdfRgb = [number, number, number];
export type PdfRectTuple = [number, number, number, number];

export interface PdfAnnotation {
    id: string;
    type: PdfAnnotationType;
    /** 0-based 页索引 */
    pageIndex: number;
    /** PDF 用户空间 [llx, lly, urx, ury] */
    rect: PdfRectTuple;
    color: PdfRgb;
    opacity: number;
    contents: string;
    author?: string;
    createdAt?: string;
    modifiedAt?: string;
    /** 高亮/下划线关联的原文摘录（与用户评论 contents 分开保存） */
    highlightedText?: string;
    /** 双向链接的 Markdown 笔记路径（PDF /ObsidianNote 自定义键） */
    linkedNote?: string;
    quadPoints?: number[];
    /** 自由画笔：每条路径为 [x,y] 点列（PDF 用户空间） */
    paths?: number[][][];
    strokeWidth?: number;
    linePoints?: [number, number, number, number];
    fontSize?: number;
    /** pdf-lib 对象引用（仅运行期保存用，不序列化到界面） */
    ref?: PDFRef;
}

export interface ParsedPdfAnnotations {
    annotations: PdfAnnotation[];
    pages: number;
}

const MANAGED_SUBTYPES: Record<string, PdfAnnotationType> = {
    highlight: "highlight",
    underline: "underline",
    ink: "ink",
    text: "note",
    freetext: "freetext",
    square: "square",
    circle: "circle",
    line: "line",
};

const DEFAULT_COLORS: Record<PdfAnnotationType, PdfRgb> = {
    highlight: [1, 0.83, 0],
    underline: [0.18, 0.66, 0.9],
    ink: [0.92, 0.22, 0.22],
    note: [1, 0.78, 0.16],
    freetext: [0.12, 0.4, 0.85],
    square: [0.18, 0.66, 0.9],
    circle: [0.18, 0.66, 0.9],
    line: [0.18, 0.66, 0.9],
};

export function normalizePdfRect(rect: PdfRectTuple): PdfRectTuple {
    const [x1, y1, x2, y2] = rect;
    return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

export function rectFromPoints(points: Array<[number, number]>): PdfRectTuple {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of points) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }
    if (!Number.isFinite(minX)) return [0, 0, 0, 0];
    return [minX, minY, maxX, maxY];
}

export function rgbToHex(rgb: PdfRgb): string {
    const to2 = (v: number) => Math.round(Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0)) * 255)
        .toString(16).padStart(2, "0");
    return `#${to2(rgb[0])}${to2(rgb[1])}${to2(rgb[2])}`;
}

export function hexToRgb(hex: string): PdfRgb {
    const clean = String(hex || "").replace(/^#/, "");
    if (/^[0-9a-fA-F]{3}$/.test(clean)) {
        return [
            parseInt(clean[0] + clean[0], 16) / 255,
            parseInt(clean[1] + clean[1], 16) / 255,
            parseInt(clean[2] + clean[2], 16) / 255,
        ];
    }
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
        return [
            parseInt(clean.slice(0, 2), 16) / 255,
            parseInt(clean.slice(2, 4), 16) / 255,
            parseInt(clean.slice(4, 6), 16) / 255,
        ];
    }
    return [1, 0.83, 0];
}

export function rgbaCss(rgb: PdfRgb, alpha = 1): string {
    const r = Math.round(Math.max(0, Math.min(1, rgb[0])) * 255);
    const g = Math.round(Math.max(0, Math.min(1, rgb[1])) * 255);
    const b = Math.round(Math.max(0, Math.min(1, rgb[2])) * 255);
    return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, alpha))})`;
}

export function makeAnnotationId(): string {
    return `syfe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createPdfAnnotation(input: {
    type: PdfAnnotationType;
    pageIndex: number;
    rect: PdfRectTuple;
    color?: PdfRgb | string;
    opacity?: number;
    contents?: string;
    author?: string;
    highlightedText?: string;
    linkedNote?: string;
    quadPoints?: number[];
    paths?: number[][][];
    strokeWidth?: number;
    linePoints?: [number, number, number, number];
    fontSize?: number;
}): PdfAnnotation {
    let color = input.color;
    if (typeof color === "string") color = hexToRgb(color);
    if (!Array.isArray(color) || color.length < 3) color = DEFAULT_COLORS[input.type];
    return {
        id: makeAnnotationId(),
        type: input.type,
        pageIndex: Math.max(0, Math.floor(input.pageIndex || 0)),
        rect: normalizePdfRect(input.rect),
        color: [color[0], color[1], color[2]],
        opacity: input.opacity ?? (input.type === "highlight" ? 0.42 : 1),
        contents: input.contents || "",
        author: input.author || "Syfe PDF",
        highlightedText: input.highlightedText,
        linkedNote: input.linkedNote,
        quadPoints: input.quadPoints,
        paths: input.paths,
        strokeWidth: input.strokeWidth,
        linePoints: input.linePoints,
        fontSize: input.fontSize,
        createdAt: new Date().toISOString(),
        modifiedAt: new Date().toISOString(),
    };
}

// ==================== pdf-lib 读取 ====================

function lookupObject(doc: PDFDocument, value: any): any {
    if (value instanceof PDFRef) return doc.context.lookup(value);
    return value;
}

function readPdfNumber(doc: PDFDocument, value: any): number | undefined {
    const resolved = lookupObject(doc, value);
    if (resolved instanceof PDFNumber) return resolved.asNumber();
    return undefined;
}

function readPdfNumberArray(doc: PDFDocument, value: any): number[] {
    const resolved = lookupObject(doc, value);
    if (!(resolved instanceof PDFArray)) return [];
    const out: number[] = [];
    const size = resolved.size();
    for (let i = 0; i < size; i++) {
        const n = readPdfNumber(doc, resolved.get(i));
        if (n !== undefined && Number.isFinite(n)) out.push(n);
    }
    return out;
}

function readPdfText(doc: PDFDocument, value: any): string {
    const resolved = lookupObject(doc, value);
    if (!resolved) return "";
    try {
        if (typeof resolved.decodeText === "function") return resolved.decodeText();
        if (typeof resolved.asString === "function") return resolved.asString().replace(/^\//, "");
    } catch { /* ignore */ }
    return "";
}

function readPdfDict(doc: PDFDocument, dict: PDFDict, key: string): PDFDict | undefined {
    const resolved = lookupObject(doc, dict.get(PDFName.of(key)));
    return resolved instanceof PDFDict ? resolved : undefined;
}

function readPdfArray(doc: PDFDocument, dict: PDFDict, key: string): PDFArray | undefined {
    const resolved = lookupObject(doc, dict.get(PDFName.of(key)));
    return resolved instanceof PDFArray ? resolved : undefined;
}

function parseInkPaths(doc: PDFDocument, array: PDFArray | undefined): number[][][] {
    if (!array) return [];
    const paths: number[][][] = [];
    for (let i = 0; i < array.size(); i++) {
        const nums = readPdfNumberArray(doc, array.get(i));
        const stroke: number[][] = [];
        for (let k = 0; k + 1 < nums.length; k += 2) {
            stroke.push([nums[k], nums[k + 1]]);
        }
        if (stroke.length) paths.push(stroke);
    }
    return paths;
}

function parseAnnotationDict(
    doc: PDFDocument,
    pageIndex: number,
    refOrDict: PDFRef | PDFDict,
    fallbackSeq: number,
    pageHeight: number,
): PdfAnnotation | null {
    const dict = lookupObject(doc, refOrDict);
    if (!(dict instanceof PDFDict)) return null;
    const subtype = readPdfText(doc, dict.get(PDFName.of("Subtype"))).toLowerCase();
    const type = MANAGED_SUBTYPES[subtype];
    if (!type) return null;

    let rectValues = readPdfNumberArray(doc, dict.get(PDFName.of("Rect")));
    if (rectValues.length < 4) return null;
    let rect = normalizePdfRect([rectValues[0], rectValues[1], rectValues[2], rectValues[3]]);
    // 损坏或退化的矩形兜底：粘滞便签至少给可点击区域
    if (type === "note" && rect[2] - rect[0] < 2 && rect[3] - rect[1] < 2) {
        rect = normalizePdfRect([rect[0], rect[1], rect[0] + 24, rect[1] + 24]);
    }

    const colorValues = readPdfNumberArray(doc, dict.get(PDFName.of("C")));
    const color: PdfRgb = colorValues.length >= 3
        ? [colorValues[0], colorValues[1], colorValues[2]]
        : [...DEFAULT_COLORS[type]] as PdfRgb;

    const bsDict = readPdfDict(doc, dict, "BS");
    let strokeWidth = bsDict ? readPdfNumber(doc, bsDict.get(PDFName.of("W"))) : undefined;
    if (strokeWidth === undefined) {
        const border = readPdfNumberArray(doc, dict.get(PDFName.of("Border")));
        if (border.length >= 3) strokeWidth = border[2];
    }

    let quadPoints: number[] | undefined;
    if (type === "highlight" || type === "underline") {
        quadPoints = readPdfNumberArray(doc, dict.get(PDFName.of("QuadPoints")));
        if (!quadPoints.length) {
            const [llx, lly, urx, ury] = rect;
            quadPoints = [llx, ury, urx, ury, llx, lly, urx, lly];
        }
    }

    let paths: number[][][] | undefined;
    if (type === "ink") {
        paths = parseInkPaths(doc, readPdfArray(doc, dict, "InkList"));
        if (paths.length) {
            const allPoints: Array<[number, number]> = [];
            for (const stroke of paths) for (const pt of stroke) allPoints.push([pt[0], pt[1]]);
            const pathRect = rectFromPoints(allPoints);
            if (pathRect[2] >= pathRect[0] && pathRect[3] >= pathRect[1]) rect = pathRect;
        }
    }

    let linePoints: [number, number, number, number] | undefined;
    if (type === "line") {
        const l = readPdfNumberArray(doc, dict.get(PDFName.of("L")));
        if (l.length >= 4) linePoints = [l[0], l[1], l[2], l[3]];
    }

    const ca = readPdfNumber(doc, dict.get(PDFName.of("CA")));
    const opacity = ca !== undefined ? Math.max(0, Math.min(1, ca)) : (type === "highlight" ? 0.5 : 1);

    const rawContents = readPdfText(doc, dict.get(PDFName.of("Contents")));
    const isTextMark = type === "highlight" || type === "underline";
    const storedHighlight = isTextMark ? readPdfText(doc, dict.get(PDFName.of("ObsidianHighlight"))) : "";
    // 旧的/外部 PDF 高亮把选中原文放在 /Contents；新格式同时写 /ObsidianHighlight 以区分用户评论
    const highlightedText = isTextMark ? (storedHighlight || rawContents || undefined) : undefined;
    let contents = rawContents;
    if (isTextMark && !storedHighlight) contents = "";
    if (!contents && (type === "note" || type === "freetext")) contents = "";

    let fontSize: number | undefined;
    if (type === "freetext") {
        const da = readPdfText(doc, dict.get(PDFName.of("DA")));
        const m = da.match(/\/(?:Helv|Helvetica)[^\d]*([\d.]+)\s+Tf/i);
        if (m) fontSize = Number(m[1]) || undefined;
    }

    const id = readPdfText(doc, dict.get(PDFName.of("NM")))
        || `pdf-${pageIndex}-${fallbackSeq}-${Math.random().toString(36).slice(2, 7)}`;

    return {
        id,
        type,
        pageIndex,
        rect,
        color,
        opacity,
        contents,
        author: readPdfText(doc, dict.get(PDFName.of("T"))) || undefined,
        createdAt: readPdfText(doc, dict.get(PDFName.of("M"))) || undefined,
        modifiedAt: readPdfText(doc, dict.get(PDFName.of("M"))) || undefined,
        highlightedText,
        linkedNote: readPdfText(doc, dict.get(PDFName.of("ObsidianNote"))) || undefined,
        quadPoints,
        paths,
        strokeWidth: strokeWidth ?? (type === "ink" || type === "underline" || type === "square" || type === "circle" || type === "line" ? 2 : undefined),
        linePoints,
        fontSize: readPdfNumber(doc, dict.get(PDFName.of("DA")) as any) ?? undefined,
        ref: refOrDict instanceof PDFRef ? refOrDict : undefined,
    };
}

/** 读取 PDF 内已有标准标注（Highlight / Underline / Ink / Text / FreeText / Square / Circle / Line）。 */
export function readPdfAnnotations(doc: PDFDocument): ParsedPdfAnnotations {
    const annotations: PdfAnnotation[] = [];
    const usedIds = new Set<string>();
    const pages = doc.getPages();
    pages.forEach((page, pageIndex) => {
        const annots = page.node.Annots();
        if (!annots) return;
        const pageHeight = page.getHeight();
        for (let i = 0; i < annots.size(); i++) {
            const entry = annots.get(i) as any;
            const parsed = parseAnnotationDict(doc, pageIndex, entry, i, pageHeight);
            if (!parsed) continue;
            // 复制页面后同一 /NM 可能出现在多页，界面内必须保证唯一 id
            let uniqueId = parsed.id;
            let suffix = 1;
            while (usedIds.has(uniqueId)) {
                uniqueId = `${parsed.id}-${pageIndex + 1}-${suffix++}`;
            }
            parsed.id = uniqueId;
            usedIds.add(uniqueId);
            annotations.push(parsed);
        }
    });
    return {annotations, pages: pages.length};
}

// ==================== pdf-lib 写入 ====================

function pdfText(value: string): PDFHexString {
    return PDFHexString.fromText(String(value || ""));
}

function pdfColor(context: any, color: PdfRgb): PDFArray {
    return context.obj([
        Math.round(color[0] * 1000) / 1000,
        Math.round(color[1] * 1000) / 1000,
        Math.round(color[2] * 1000) / 1000,
    ]) as PDFArray;
}

function buildAnnotationDict(doc: PDFDocument, annot: PdfAnnotation, page: any): PDFDict {
    const context: any = doc.context;
    const dict = context.obj({}) as PDFDict;
    const subtypeMap: Record<PdfAnnotationType, string> = {
        highlight: "Highlight",
        underline: "Underline",
        ink: "Ink",
        note: "Text",
        freetext: "FreeText",
        square: "Square",
        circle: "Circle",
        line: "Line",
    };
    const rect = normalizePdfRect(annot.rect);
    dict.set(PDFName.of("Type"), PDFName.of("Annot"));
    dict.set(PDFName.of("Subtype"), PDFName.of(subtypeMap[annot.type]));
    dict.set(PDFName.of("NM"), pdfText(annot.id));
    dict.set(PDFName.of("Rect"), context.obj(rect.map(v => Math.round(v * 100) / 100)));
    dict.set(PDFName.of("F"), PDFNumber.of(annot.type === "note" ? 28 : 4));
    dict.set(PDFName.of("T"), pdfText(annot.author || "Syfe PDF"));
    const modified = annot.modifiedAt ? new Date(annot.modifiedAt) : null;
    const dateForPdf = modified && !Number.isNaN(modified.getTime()) ? modified : new Date(annot.createdAt || Date.now());
    dict.set(PDFName.of("M"), PDFString.of(formatPdfDate(dateForPdf)));
    if (page?.ref) dict.set(PDFName.of("P"), page.ref);
    dict.set(PDFName.of("C"), pdfColor(context, annot.color));
    const opacity = Math.max(0, Math.min(1, annot.opacity ?? 1));
    dict.set(PDFName.of("CA"), PDFNumber.of(opacity));
    if (annot.contents) dict.set(PDFName.of("Contents"), pdfText(annot.contents));
    else if ((annot.type === "highlight" || annot.type === "underline") && annot.highlightedText) {
        dict.set(PDFName.of("Contents"), pdfText(annot.highlightedText));
    }
    if (annot.highlightedText) dict.set(PDFName.of("ObsidianHighlight"), pdfText(annot.highlightedText));
    if (annot.linkedNote) dict.set(PDFName.of("ObsidianNote"), pdfText(annot.linkedNote));

    if (annot.type === "highlight" || annot.type === "underline") {
        dict.set(PDFName.of("Subj"), PDFString.of(annot.type === "highlight" ? "Highlight" : "Underline"));
        const quad = annot.quadPoints && annot.quadPoints.length >= 8
            ? annot.quadPoints
            : (() => {
                const [llx, lly, urx, ury] = rect;
                return [llx, ury, urx, ury, llx, lly, urx, lly];
            })();
        dict.set(PDFName.of("QuadPoints"), context.obj(quad.map(v => Math.round(v * 100) / 100)));
        const bs = context.obj({
            Type: PDFName.of("Border"),
            W: PDFNumber.of(annot.type === "underline" ? (annot.strokeWidth || 1.5) : 0),
        }) as PDFDict;
        dict.set(PDFName.of("BS"), bs);
    } else if (annot.type === "ink") {
        dict.set(PDFName.of("Subj"), PDFString.of("Drawing"));
        dict.set(PDFName.of("BS"), context.obj({
            Type: PDFName.of("Border"),
            W: PDFNumber.of(annot.strokeWidth || 2),
        }));
        const inkList = context.obj([]) as PDFArray;
        for (const stroke of annot.paths || []) {
            const flat: any[] = [];
            for (const pt of stroke) {
                flat.push(Math.round(pt[0] * 100) / 100, Math.round(pt[1] * 100) / 100);
            }
            inkList.push(context.obj(flat));
        }
        dict.set(PDFName.of("InkList"), inkList);
    } else if (annot.type === "note") {
        dict.set(PDFName.of("Subj"), PDFString.of("Sticky Note"));
        dict.set(PDFName.of("Name"), PDFName.of("Comment"));
        dict.set(PDFName.of("Open"), context.obj(false));
    } else if (annot.type === "freetext") {
        dict.set(PDFName.of("Subj"), PDFString.of("Text Box"));
        const fontSize = annot.fontSize || 12;
        const [r, g, b] = annot.color;
        dict.set(PDFName.of("DA"), PDFString.of(`/Helv ${fontSize} Tf 0 0 0 rg`));
        dict.set(PDFName.of("Q"), PDFNumber.of(0));
        dict.set(PDFName.of("BS"), context.obj({
            Type: PDFName.of("Border"),
            W: PDFNumber.of(0.8),
            S: PDFName.of("S"),
        }));
        dict.set(PDFName.of("IC"), pdfColor(context, [1, 1, 1]));
        dict.set(PDFName.of("C"), pdfColor(context, [r, g, b]));
        if (!annot.contents) dict.set(PDFName.of("Contents"), pdfText(" "));
    } else if (annot.type === "square" || annot.type === "circle" || annot.type === "line") {
        dict.set(PDFName.of("Subj"), PDFString.of("Shape"));
        dict.set(PDFName.of("BS"), context.obj({
            Type: PDFName.of("Border"),
            W: PDFNumber.of(annot.strokeWidth || 2),
        }));
        if (annot.type === "line") {
            const [llx, lly, urx, ury] = rect;
            const lp = annot.linePoints || [llx, lly, urx, ury];
            dict.set(PDFName.of("L"), context.obj(lp.map(v => Math.round(v * 100) / 100)));
        }
    }
    return dict;
}

function formatPdfDate(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `D:${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}Z`;
}

/** 把一条新标注写入 pdf-lib 文档并挂到对应页，返回注册后的 ref。 */
export function addAnnotationToPdf(doc: PDFDocument, annot: PdfAnnotation): PDFRef | null {
    const pages = doc.getPages();
    const page = pages[annot.pageIndex];
    if (!page) return null;
    const dict = buildAnnotationDict(doc, annot, page);
    const ref = doc.context.register(dict);
    page.node.addAnnot(ref);
    annot.ref = ref;
    return ref;
}

/** 更新已有标注：先从页面移除旧 ref，再按最新内容重新注册。 */
export function updateAnnotationInPdf(doc: PDFDocument, annot: PdfAnnotation): PDFRef | null {
    const pages = doc.getPages();
    const page = pages[annot.pageIndex];
    if (!page) return null;
    if (annot.ref) {
        try {
            page.node.removeAnnot(annot.ref);
        } catch { /* 旧 ref 可能属于旧页面，忽略 */ }
    }
    return addAnnotationToPdf(doc, annot);
}

/** 从 PDF 页面移除标注并清空运行期 ref。 */
export function removeAnnotationFromPdf(doc: PDFDocument, annot: PdfAnnotation): void {
    const page = doc.getPages()[annot.pageIndex];
    if (page && annot.ref) {
        try {
            page.node.removeAnnot(annot.ref);
        } catch { /* ignore */ }
    }
    annot.ref = undefined;
}

/** 保存 pdf-lib 文档为字节数组。 */
export async function savePdfDocument(doc: PDFDocument): Promise<Uint8Array> {
    return doc.save({
        useObjectStreams: true,
        addDefaultPage: false,
        updateFieldAppearances: false,
    });
}