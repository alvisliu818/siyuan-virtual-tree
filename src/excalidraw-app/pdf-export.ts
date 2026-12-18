// Excalidraw PDF 导出：把每一页的 JPEG 嵌入最小 PDF 1.4 文档（DCTDecode），
// 不依赖第三方 PDF 库；同时提供与上游 ExcalidrawAutomate.getPagePDFDimensions 对齐的页面尺寸换算。

export const STANDARD_PAGE_SIZES = {
    A0: {width: 3179.52, height: 4494.96},
    A1: {width: 2245.76, height: 3179.52},
    A2: {width: 1587.76, height: 2245.76},
    A3: {width: 1122.56, height: 1587.76},
    A4: {width: 794.56, height: 1122.56},
    A5: {width: 559.37, height: 794.56},
    A6: {width: 397.28, height: 559.37},
    Legal: {width: 816, height: 1344},
    Letter: {width: 816, height: 1056},
    Tabloid: {width: 1056, height: 1632},
    Ledger: {width: 1056, height: 1632},
    "HD Screen": {width: 1920, height: 1080},
    "MATCH IMAGE": {width: 0, height: 0},
} as const;

export type PageSize = keyof typeof STANDARD_PAGE_SIZES;
export type PageOrientation = "portrait" | "landscape";
export type PDFPageAlignment =
    | "center"
    | "top-left"
    | "top-center"
    | "top-right"
    | "bottom-left"
    | "bottom-center"
    | "bottom-right"
    | "center-left"
    | "center-right";

export interface PDFPageDimensions {
    width: number;
    height: number;
}

export interface PDFMargin {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

export interface PDFPageProperties {
    dimensions?: PDFPageDimensions;
    backgroundColor?: string;
    margin?: PDFMargin;
    alignment?: PDFPageAlignment;
}

export interface PdfJpegPage {
    jpeg: Uint8Array;
    width: number;
    height: number;
}

/** 与上游 getPageDimensions 一致：返回 96 DPI 像素尺寸。 */
export function getPagePDFDimensions(
    pageSize: PageSize | string,
    orientation: PageOrientation = "portrait",
    dims?: PDFPageDimensions,
): PDFPageDimensions {
    const key = String(pageSize || "A4") as PageSize;
    let dimensions: PDFPageDimensions = (STANDARD_PAGE_SIZES as any)[key] || STANDARD_PAGE_SIZES.A4;
    if (dims && dimensions.width === 0 && dimensions.height === 0) {
        dimensions = {width: Math.max(1, Number(dims.width) || 1), height: Math.max(1, Number(dims.height) || 1)};
    }
    if (orientation === "portrait" || key === "MATCH IMAGE" || key === "HD Screen") {
        return {width: dimensions.width, height: dimensions.height};
    }
    return {width: dimensions.height, height: dimensions.width};
}

export function getMarginValue(margin: PDFMargin | number | string | undefined): PDFMargin {
    if (typeof margin === "number" && Number.isFinite(margin)) {
        const n = Math.max(0, margin);
        return {left: n, right: n, top: n, bottom: n};
    }
    if (margin && typeof margin === "object") {
        return {
            left: Math.max(0, Number((margin as any).left) || 0),
            right: Math.max(0, Number((margin as any).right) || 0),
            top: Math.max(0, Number((margin as any).top) || 0),
            bottom: Math.max(0, Number((margin as any).bottom) || 0),
        };
    }
    if (margin === "none") return {left: 0, right: 0, top: 0, bottom: 0};
    if (margin === "tiny") return {left: 10, right: 10, top: 10, bottom: 10};
    return {left: 36, right: 36, top: 36, bottom: 36};
}

function num(n: number): string {
    const v = Number.isFinite(n) ? n : 0;
    return v.toFixed(3).replace(/\.?0+$/, "") || "0";
}

function alignOffsets(align: PDFPageAlignment | undefined, freeW: number, freeH: number): {x: number; y: number} {
    const a = align || "center";
    let x = freeW / 2;
    let y = freeH / 2;
    if (a.startsWith("top-")) y = 0;
    else if (a.startsWith("bottom-")) y = freeH;
    if (a.endsWith("-left")) x = 0;
    else if (a.endsWith("-right")) x = freeW;
    return {x, y};
}

/**
 * 生成单页/多页 PDF。pageProps.dimensions 为 96 DPI 像素（与 Excalidraw 内部一致），
 * 写入 PDF 时换算为 pt（×0.75）。每张 JPEG 都会按可用区域等比缩放并按其 alignment 对齐。
 */
export function buildPdfFromJpegPages(
    pages: PdfJpegPage[],
    opts: {pageProps?: PDFPageProperties; backgroundColor?: string} = {},
): Uint8Array {
    const list = (pages || []).filter(p => p && p.jpeg && p.jpeg.length && p.width > 0 && p.height > 0);
    if (!list.length) throw new Error("没有可写入 PDF 的页面");
    const props = opts.pageProps || {};
    const dimsPx = props.dimensions && props.dimensions.width > 0 && props.dimensions.height > 0
        ? props.dimensions
        : getPagePDFDimensions("A4", list[0].width >= list[0].height ? "landscape" : "portrait");
    const pageW = dimsPx.width * 0.75;
    const pageH = dimsPx.height * 0.75;
    const margin = getMarginValue(props.margin);
    const availW = Math.max(1, pageW - margin.left - margin.right);
    const availH = Math.max(1, pageH - margin.top - margin.bottom);

    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    let offset = 0;
    const push = (c: Uint8Array) => {
        chunks.push(c);
        offset += c.length;
    };
    const pushText = (s: string) => push(encoder.encode(s));
    const offsets: number[] = [];
    const beginObj = (id: number) => {
        offsets[id] = offset;
        pushText(`${id} 0 obj\n`);
    };
    const endObj = () => pushText("endobj\n");

    pushText("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    const pageObjIds: number[] = [];
    for (let i = 0; i < list.length; i++) pageObjIds.push(3 + i * 3);

    // 1: Catalog
    beginObj(1);
    pushText("<< /Type /Catalog /Pages 2 0 R >>\n");
    endObj();
    // 2: Pages
    beginObj(2);
    pushText(`<< /Type /Pages /Count ${list.length} /Kids [${pageObjIds.map(id => `${id} 0 R`).join(" ")}] >>\n`);
    endObj();

    for (let i = 0; i < list.length; i++) {
        const page = list[i];
        const pageId = 3 + i * 3;
        const imageId = pageId + 1;
        const contentId = pageId + 2;
        const scale = Math.min(availW / page.width, availH / page.height);
        const drawW = page.width * scale;
        const drawH = page.height * scale;
        const {x: ax, y: ay} = alignOffsets(props.alignment, availW - drawW, availH - drawH);
        const x = margin.left + ax;
        // PDF 原点在左下角；alignment 的 top/bottom 已换算成从底部到图片底边的 y 偏移
        const yFromTop = margin.top + ay;
        const y = pageH - yFromTop - drawH;
        const content = `q\n${num(drawW)} 0 0 ${num(drawH)} ${num(x)} ${num(y)} cm\n/Im0 Do\nQ\n`;
        const contentBytes = encoder.encode(content);

        beginObj(pageId);
        pushText(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(pageW)} ${num(pageH)}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\n`);
        endObj();

        beginObj(imageId);
        pushText(`<< /Type /XObject /Subtype /Image /Width ${Math.round(page.width)} /Height ${Math.round(page.height)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`);
        push(page.jpeg);
        pushText("\nendstream\n");
        endObj();

        beginObj(contentId);
        pushText(`<< /Length ${contentBytes.length} >>\nstream\n`);
        push(contentBytes);
        pushText("endstream\n");
        endObj();
    }

    const xrefPos = offset;
    const maxId = 3 + list.length * 3 - 1;
    pushText(`xref\n0 ${maxId + 1}\n`);
    pushText("0000000000 65535 f \n");
    for (let id = 1; id <= maxId; id++) {
        const off = offsets[id] || 0;
        pushText(`${String(off).padStart(10, "0")} 00000 n \n`);
    }
    pushText(`trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

    const out = new Uint8Array(offset);
    let pos = 0;
    for (const c of chunks) {
        out.set(c, pos);
        pos += c.length;
    }
    return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + step)) as any);
    }
    return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
    const raw = atob(String(b64 || "").replace(/^data:[^,]*,/, ""));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
}

/** 把 data URL（JPEG/PNG）解码为字节和像素尺寸。 */
export async function dataUrlToJpegPage(dataUrl: string): Promise<PdfJpegPage> {
    const blob = await (await fetch(dataUrl)).blob();
    const bmp: any = await createImageBitmap(blob);
    return {jpeg: new Uint8Array(await blob.arrayBuffer()), width: bmp.width, height: bmp.height};
}