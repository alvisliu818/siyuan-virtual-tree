// 统一搜索的"可读文本"提取:任意文件类型先按名称可搜,内容按能否读出文本决定。
//
// - 普通文件(含未知扩展名):读二进制后嗅探,UTF-8/UTF-16/GBK 解码,检测为二进制则放弃;
// - 标记文档:.docx/.odt → 解包 XML 去标签;.xlsx/.xlsm/.xls → SheetJS 转 CSV 文本;
//   .pptx/.odp → 幻灯片 XML;.epub → 各章 HTML;.html/.htm/.xml/.svg → 去标签;
// - PDF:零依赖尽力提取(解压 FlateDecode 内容流,收集 Tj/TJ 文本操作符);
//   加密或复杂 CID 字体的 PDF 可能只能搜文件名,完整全文请配合 AnyTXT;
// - 图片/音视频/压缩包/字体/数据库等二进制类型直接跳过内容,仅名称可搜。
import {readBinaryFile} from "../api/file";
import {extname} from "./path";

export interface ExtractedText {
    text: string;
    /** 是否成功读出了文本(空文本文件也算可读;二进制/解析失败为 false) */
    readable: boolean;
    /** 超过大小上限或二进制,未提取内容 */
    skipped?: "binary" | "too-large" | "unsupported";
}

const MAX_TEXT_CHARS = 400_000;

// 明确不可读的二进制类型(图片/音视频/压缩包/可执行/字体/数据库等)。
export const UNREADABLE_EXTENSIONS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tiff", ".tif", ".avif", ".heic", ".psd",
    ".mp3", ".mp4", ".wav", ".webm", ".mov", ".avi", ".mkv", ".flac", ".ogg", ".m4a", ".aac", ".wmv", ".flv",
    ".zip", ".gz", ".tar", ".rar", ".7z", ".bz2", ".xz", ".exe", ".dll", ".so", ".dylib", ".bin", ".iso",
    ".dmg", ".msi", ".apk", ".jar", ".class", ".wasm", ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".sqlite", ".db", ".dat", ".parquet", ".arrow", ".npy", ".pkl", ".pyc", ".o", ".a",
    ".doc", ".ppt", // 旧版 OLE 二进制,无法当纯文本解码(旧版 .xls 交给 SheetJS)
]);

const ZIP_DOC_EXTS = new Set([".docx", ".pptx", ".epub", ".odt", ".ods", ".odp"]);
const SHEET_EXTS = new Set([".xlsx", ".xlsm", ".xls"]);
const MARKUP_EXTS = new Set([".html", ".htm", ".xml", ".svg"]);

/** 该路径是否值得尝试提取文本(二进制扩展名直接跳过,连读取都省掉)。 */
export function isPotentialTextFile(path: string): boolean {
    return !UNREADABLE_EXTENSIONS.has(extname(path));
}

export function isRichDocumentFile(path: string): boolean {
    const ext = extname(path);
    return ZIP_DOC_EXTS.has(ext) || SHEET_EXTS.has(ext) || MARKUP_EXTS.has(ext) || ext === ".pdf" || ext === ".rtf";
}

// ===== 纯函数:解码与标记清理 =====

function controlRatio(text: string): number {
    if (!text) return 0;
    let bad = 0;
    const sample = text.slice(0, 4096);
    for (let i = 0; i < sample.length; i++) {
        const c = sample.charCodeAt(i);
        if (c === 0 || (c < 7) || (c > 13 && c < 32)) bad++;
    }
    return bad / sample.length;
}

/** 字节 → 文本;疑似二进制返回 null。UTF-16 BOM 优先,UTF-8 严格解码失败回退 GBK。 */
export function decodeTextBytes(bytes: Uint8Array): string | null {
    if (!bytes.length) return "";
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        return new TextDecoder("utf-16be").decode(bytes.subarray(2));
    }
    const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
    let nul = 0;
    let ctrl = 0;
    for (const b of sample) {
        if (b === 0) nul++;
        else if (b < 7 || (b > 13 && b < 32)) ctrl++;
    }
    if (nul > 0 || ctrl / sample.length > 0.05) return null;
    let text: string;
    try {
        text = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    } catch {
        try {
            text = new TextDecoder("gbk").decode(bytes);
        } catch {
            text = new TextDecoder("latin1").decode(bytes);
        }
    }
    if (controlRatio(text) > 0.03) return null;
    return text.replace(/^\uFEFF/, "");
}

function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_m, body: string) => {
        const low = body.toLowerCase();
        if (low === "amp") return "&";
        if (low === "lt") return "<";
        if (low === "gt") return ">";
        if (low === "quot") return '"';
        if (low === "apos") return "'";
        if (low === "nbsp") return " ";
        if (low.startsWith("#x")) {
            const code = parseInt(low.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : "";
        }
        if (low.startsWith("#")) {
            const code = parseInt(low.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : "";
        }
        return "";
    });
}

/** HTML / XML / DOCX XML 等 → 可读纯文本(去脚本样式、块级换行、解码实体)。 */
export function stripMarkupText(raw: string): string {
    let s = String(raw || "")
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|noscript|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|w:p|a:p|text:p|text:h|table)>/gi, "\n")
        .replace(/<(?:br|w:br)\b[^>]*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, " ");
    s = decodeEntities(s);
    return s.split(/\r?\n/)
        .map(line => line.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join("\n");
}

function capText(text: string): string {
    return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

// ===== Office / EPUB / PDF 提取 =====

async function loadJsZip(): Promise<any> {
    const mod: any = await import("jszip");
    return mod?.default || mod;
}

function xmlZipText(xml: string): string {
    return stripMarkupText(xml);
}

async function extractDocx(buf: ArrayBuffer): Promise<string> {
    const JSZip = await loadJsZip();
    const zip = await JSZip.loadAsync(buf);
    const parts = ["word/document.xml", "word/footnotes.xml", "word/endnotes.xml"];
    const out: string[] = [];
    for (const name of parts) {
        const file = zip.file(name);
        if (!file) continue;
        out.push(xmlZipText(await file.async("string")));
    }
    return out.join("\n");
}

async function extractPptx(buf: ArrayBuffer): Promise<string> {
    const JSZip = await loadJsZip();
    const zip = await JSZip.loadAsync(buf);
    const slides = Object.keys(zip.files)
        .filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((a, b) => (parseInt(a.match(/(\d+)\.xml$/i)?.[1] || "0", 10) - parseInt(b.match(/(\d+)\.xml$/i)?.[1] || "0", 10)));
    const out: string[] = [];
    for (const name of slides) {
        out.push(xmlZipText(await zip.file(name).async("string")));
    }
    const notes = Object.keys(zip.files).filter(name => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name));
    for (const name of notes) out.push(xmlZipText(await zip.file(name).async("string")));
    return out.join("\n");
}

async function extractEpub(buf: ArrayBuffer): Promise<string> {
    const JSZip = await loadJsZip();
    const zip = await JSZip.loadAsync(buf);
    const pages = Object.keys(zip.files)
        .filter(name => /\.(?:x?html?|xml)$/i.test(name) && !/(?:^|\/)(?:META-INF|toc\.|nav\.)/i.test(name))
        .sort();
    const out: string[] = [];
    for (const name of pages) {
        const file = zip.file(name);
        if (!file) continue;
        const html = await file.async("string");
        out.push(xmlZipText(html));
        if (out.join("\n").length > MAX_TEXT_CHARS) break;
    }
    return out.join("\n");
}

async function extractOdf(buf: ArrayBuffer): Promise<string> {
    const JSZip = await loadJsZip();
    const zip = await JSZip.loadAsync(buf);
    const file = zip.file("content.xml");
    return file ? xmlZipText(await file.async("string")) : "";
}

async function extractXlsx(buf: ArrayBuffer): Promise<string> {
    const XLSX: any = await import("xlsx");
    const wb = XLSX.read(new Uint8Array(buf), {type: "array"});
    const out: string[] = [];
    for (const name of wb.SheetNames || []) {
        const sheet = wb.Sheets?.[name];
        if (!sheet) continue;
        try {
            out.push(String(XLSX.utils.sheet_to_csv(sheet, {blankrows: false})));
        } catch { /* 单表失败不影响其他表 */ }
        if (out.join("\n\n").length > MAX_TEXT_CHARS) break;
    }
    return out.join("\n\n");
}

function stripRtf(raw: string): string {
    return raw
        .replace(/\\par[d]?\b/g, "\n")
        .replace(/\\tab\b/g, "\t")
        .replace(/\\'([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\\[a-z]+-?\d* ?/gi, "")
        .replace(/[{}]/g, "")
        .replace(/\r/g, "");
}

// ===== PDF 尽力提取(零依赖) =====

function decodePdfBytes(bytes: Uint8Array): string {
    if (!bytes.length) return "";
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        return new TextDecoder("utf-16be").decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    }
    try {
        return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    } catch { /* 非 UTF-8,尝试 GBK/拉丁 */ }
    const gbk = new TextDecoder("gbk").decode(bytes);
    const cjk = (gbk.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjk > 0) return gbk;
    return new TextDecoder("latin1").decode(bytes);
}

function pdfLiteralBytes(token: string): Uint8Array {
    const inner = token.slice(1, -1);
    const bytes: number[] = [];
    const simple: Record<string, number> = {n: 10, r: 13, t: 9, b: 8, f: 12, "(": 40, ")": 41, "\\": 92};
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch !== "\\") {
            bytes.push(ch.charCodeAt(0) & 0xff);
            continue;
        }
        i++;
        if (i >= inner.length) break;
        const esc = inner[i];
        if (esc in simple) {
            bytes.push(simple[esc]);
        } else if (esc === "\r" || esc === "\n") {
            if (esc === "\r" && inner[i + 1] === "\n") i++;
        } else if (/[0-7]/.test(esc)) {
            let oct = esc;
            while (oct.length < 3 && /[0-7]/.test(inner[i + 1] || "")) oct += inner[++i];
            bytes.push(parseInt(oct, 8) & 0xff);
        } else {
            bytes.push(esc.charCodeAt(0) & 0xff);
        }
    }
    return new Uint8Array(bytes);
}

function pdfHexBytes(token: string): Uint8Array {
    let hex = token.slice(1, -1).replace(/[^0-9A-Fa-f]/g, "");
    if (hex.length % 2) hex += "0";
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return bytes;
}

function decodePdfToken(token: string): string {
    if (!token) return "";
    const bytes = token.startsWith("<") ? pdfHexBytes(token) : pdfLiteralBytes(token);
    const text = decodePdfBytes(bytes);
    // 丢弃不可打印控制字符;保留中英文/常见标点
    return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

/** 从 PDF 内容流文本中提取 Tj / TJ 字符串(纯函数,便于单测)。 */
export function extractPdfContentText(content: string): string {
    const parts: string[] = [];
    const push = (s: string) => {
        const cleaned = s.replace(/\s+/g, " ").trim();
        if (cleaned) parts.push(cleaned);
    };
    // 单遍按出现顺序扫描 TJ 数组与单字符串 Tj/'/" 操作符,保证文本顺序与原文一致。
    const opRe = /\[((?:[^\[\]\\]|\\.)*)\]\s*TJ|(\((?:\\.|[^\\()])*\)|<[^>]*>)\s*(?:Tj|'|")/g;
    let m: RegExpExecArray | null;
    while ((m = opRe.exec(content)) !== null) {
        if (m[1] !== undefined) {
            const tokenRe = /\((?:\\.|[^\\()])*\)|<[^>]*>|-?\d+(?:\.\d+)?/g;
            let im: RegExpExecArray | null;
            let buf = "";
            while ((im = tokenRe.exec(m[1])) !== null) {
                const tok = im[0];
                if (tok.startsWith("(") || tok.startsWith("<")) {
                    buf += decodePdfToken(tok);
                } else if (Number(tok) <= -150) {
                    // 较大的负字距通常表示词间空格
                    buf += " ";
                }
            }
            push(buf);
        } else if (m[2] !== undefined) {
            push(decodePdfToken(m[2]));
        }
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
}

async function inflateBytes(raw: Uint8Array): Promise<Uint8Array | null> {
    for (const format of ["deflate", "deflate-raw"] as const) {
        try {
            const ds = new DecompressionStream(format);
            const stream = new Blob([raw as unknown as BlobPart]).stream().pipeThrough(ds);
            const ab = await new Response(stream).arrayBuffer();
            if (ab.byteLength > 20 * 1024 * 1024) return null;
            return new Uint8Array(ab);
        } catch { /* 尝试下一种格式 */ }
    }
    return null;
}

async function extractPdf(buf: ArrayBuffer): Promise<string> {
    const bytes = new Uint8Array(buf);
    if (bytes.length > 32 * 1024 * 1024) return "";
    const latin = new TextDecoder("latin1").decode(bytes);
    const out: string[] = [];
    const streamRe = /stream\r?\n/g;
    let m: RegExpExecArray | null;
    let streams = 0;
    let scannedBytes = 0;
    while ((m = streamRe.exec(latin)) !== null && streams < 500 && scannedBytes < 40 * 1024 * 1024) {
        const start = m.index + m[0].length;
        const end = latin.indexOf("endstream", start);
        if (end < 0) break;
        streamRe.lastIndex = end + 9;
        streams++;
        const dict = latin.slice(Math.max(0, m.index - 900), m.index);
        if (/\/Subtype\s*\/Image/.test(dict)) continue;
        let endPos = end;
        if (endPos > start && bytes[endPos - 1] === 0x0a) endPos--;
        if (endPos > start && bytes[endPos - 1] === 0x0d) endPos--;
        const raw = bytes.subarray(start, Math.max(start, endPos));
        let contentBytes: Uint8Array | null = raw;
        if (/\/FlateDecode/.test(dict)) contentBytes = await inflateBytes(raw);
        if (!contentBytes || !contentBytes.length) continue;
        scannedBytes += contentBytes.length;
        const content = new TextDecoder("latin1").decode(contentBytes);
        if (!/\b(?:BT|Tj|TJ)\b/.test(content)) continue;
        const text = extractPdfContentText(content);
        if (text) out.push(text);
        if (out.join("\n").length > MAX_TEXT_CHARS) break;
    }
    return capText(out.join("\n"));
}

// ===== 统一入口 =====

/** 读取并提取文件的可读文本;失败返回空文本和 readable=false,不抛异常。 */
export async function extractReadableText(path: string, maxBytes = 0): Promise<ExtractedText> {
    const ext = extname(path);
    if (UNREADABLE_EXTENSIONS.has(ext)) return {text: "", readable: false, skipped: "unsupported"};
    let buf: ArrayBuffer;
    try {
        buf = await readBinaryFile(path);
    } catch {
        return {text: "", readable: false, skipped: "unsupported"};
    }
    if (maxBytes > 0 && buf.byteLength > maxBytes) {
        return {text: "", readable: false, skipped: "too-large"};
    }
    try {
        if (ext === ".pdf") {
            const text = await extractPdf(buf);
            return {text: capText(text), readable: !!text, skipped: text ? undefined : "unsupported"};
        }
        if (SHEET_EXTS.has(ext)) {
            const text = capText(await extractXlsx(buf));
            return {text, readable: true};
        }
        if (ZIP_DOC_EXTS.has(ext)) {
            let text = "";
            if (ext === ".docx") text = await extractDocx(buf);
            else if (ext === ".pptx") text = await extractPptx(buf);
            else if (ext === ".epub") text = await extractEpub(buf);
            else text = await extractOdf(buf);
            return {text: capText(text), readable: true};
        }
        const decoded = decodeTextBytes(new Uint8Array(buf));
        if (decoded === null) return {text: "", readable: false, skipped: "binary"};
        if (MARKUP_EXTS.has(ext)) return {text: capText(stripMarkupText(decoded)), readable: true};
        if (ext === ".rtf") return {text: capText(stripRtf(decoded)), readable: true};
        return {text: capText(decoded), readable: true};
    } catch {
        return {text: "", readable: false, skipped: "unsupported"};
    }
}