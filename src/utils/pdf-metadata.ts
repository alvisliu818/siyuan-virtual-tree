// PDF 元数据(attachment-manager pdf.ts 的零依赖最小实现)。
// 只解析未加密 PDF 的页数与 Info 字典中的常见字符串;解析失败时返回页数 0,不阻塞建笔记。
import {readBinaryFile} from "../api/file";

export interface PdfMetadata {
    bytes: number;
    pages: number;
    title: string;
    author: string;
    subject: string;
    producer: string;
    keywords: string[];
    creationDate: string;
    modificationDate: string;
}

function parsePdfKeywords(raw: string): string[] {
    const text = String(raw || "").trim();
    if (!text) return [];
    const out: string[] = [];
    for (const part of text.split(/[,;]+/)) {
        for (const word of part.trim().split(/\s+/)) {
            const clean = word.trim();
            if (clean && !out.includes(clean)) out.push(clean);
        }
    }
    return out;
}

function decodeBytes(bytes: number[]): string {
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        let out = "";
        for (let i = 2; i + 1 < bytes.length; i += 2) {
            out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
        }
        return out.trim();
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        let out = "";
        for (let i = 2; i + 1 < bytes.length; i += 2) {
            out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
        }
        return out.trim();
    }
    return String.fromCharCode(...bytes).trim();
}

function decodePdfString(raw: string): string {
    if (raw.startsWith("<")) {
        const hex = raw.slice(1, -1).replace(/\s+/g, "");
        const bytes: number[] = [];
        for (let i = 0; i + 1 < hex.length; i += 2) {
            const code = parseInt(hex.slice(i, i + 2), 16);
            if (Number.isFinite(code)) bytes.push(code);
        }
        return decodeBytes(bytes);
    }
    let s = raw.slice(1, -1);
    s = s.replace(/\\([nrtbf()\\])/g, (_m, c) => ({
        n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\",
    } as Record<string, string>)[c] || c);
    s = s.replace(/\\([0-7]{1,3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
    s = s.replace(/\\\r?\n/g, "");
    return decodeBytes(Array.from(s, c => c.charCodeAt(0) & 0xff));
}

function pdfDate(raw: string): string {
    const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(raw.trim());
    if (!m) return raw.trim();
    const [, y, mo = "01", d = "01", h = "", mi = ""] = m;
    return `${y}-${mo}-${d}${h ? ` ${h}:${mi || "00"}` : ""}`;
}

function infoValue(text: string, key: string): string {
    const direct = new RegExp(`/${key}\\s*(\\((?:\\\\.|[^\\\\()])*\\)|<[0-9A-Fa-f\\s]+>)`).exec(text);
    if (direct) return decodePdfString(direct[1]);
    // Info 值常写成 /Title 6 0 R,再去对象体里取第一个字符串
    const ref = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(text);
    if (!ref) return "";
    const obj = new RegExp(`(?:^|[\\r\\n])\\s*${ref[1]}\\s+\\d+\\s+obj\\b([\\s\\S]{0,2000}?)endobj`).exec(text);
    if (!obj) return "";
    const value = /(\((?:\\\\.|[^\\\\()])*\)|<[0-9A-Fa-f\s]+>)/.exec(obj[1]);
    return value ? decodePdfString(value[1]) : "";
}

export async function readPdfMetadata(path: string): Promise<PdfMetadata> {
    const buf = await readBinaryFile(path);
    const u8 = new Uint8Array(buf);
    const text = new TextDecoder("latin1").decode(u8);
    let pages = (text.match(/\/Type\s*\/Page\b/g) || []).length;
    if (!pages) {
        const counts = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,300}?\/Count\s+(\d+)/g)]
            .map(m => Number(m[1]))
            .filter(n => Number.isFinite(n) && n > 0);
        if (counts.length) pages = Math.max(...counts);
    }
    return {
        bytes: u8.length,
        pages,
        title: infoValue(text, "Title"),
        author: infoValue(text, "Author"),
        subject: infoValue(text, "Subject"),
        keywords: parsePdfKeywords(infoValue(text, "Keywords")),
        producer: infoValue(text, "Producer"),
        creationDate: pdfDate(infoValue(text, "CreationDate")),
        modificationDate: pdfDate(infoValue(text, "ModDate")),
    };
}
