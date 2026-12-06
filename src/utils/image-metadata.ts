// 图片元数据(attachment-manager 图片信息/EXIF 的最小实现)。
// 零依赖:PNG/GIF/BMP/WebP/JPEG 尺寸 + JPEG EXIF(IFD0/Exif SubIFD)。
import {readBinaryFile} from "../api/file";

export interface ImageExif {
    make?: string;
    model?: string;
    lens?: string;
    orientation?: string;
    dateTime?: string;
    dateTimeOriginal?: string;
    exposureTime?: string;
    fNumber?: string;
    iso?: string;
    focalLength?: string;
}

export interface ImageMetadata {
    path: string;
    format: string;
    bytes: number;
    width: number;
    height: number;
    bitDepth?: number;
    colorType?: string;
    exif: ImageExif;
}

function ascii(u8: Uint8Array, start: number, len: number): string {
    let s = "";
    const end = Math.min(u8.length, start + len);
    for (let i = start; i < end; i++) {
        const c = u8[i];
        if (!c) break;
        s += String.fromCharCode(c);
    }
    return s.trim();
}

function u16be(u8: Uint8Array, i: number): number {
    return (u8[i] << 8) | u8[i + 1];
}

function u32be(u8: Uint8Array, i: number): number {
    return ((u8[i] << 24) | (u8[i + 1] << 16) | (u8[i + 2] << 8) | u8[i + 3]) >>> 0;
}

function u16le(u8: Uint8Array, i: number): number {
    return u8[i] | (u8[i + 1] << 8);
}

function u32le(u8: Uint8Array, i: number): number {
    return (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) >>> 0;
}

function u24le(u8: Uint8Array, i: number): number {
    return u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16);
}

function formatExposure(v: number): string {
    if (!v) return "";
    if (v > 0 && v < 1) {
        const den = Math.round(1 / v);
        if (den > 1 && Math.abs(v * den - 1) < 0.03) return `1/${den} s`;
    }
    return `${v >= 1 ? Number(v.toFixed(2)) : v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")} s`;
}

const ORIENTATIONS: Record<number, string> = {
    1: "1 · 正常",
    2: "2 · 水平镜像",
    3: "3 · 旋转 180°",
    4: "4 · 垂直镜像",
    5: "5 · 镜像后旋转 90°",
    6: "6 · 顺时针旋转 90°",
    7: "7 · 镜像后旋转 270°",
    8: "8 · 逆时针旋转 90°",
};

function tiffReader(buf: Uint8Array) {
    const little = buf[0] === 0x49 && buf[1] === 0x49;
    const read16 = (i: number) => little ? u16le(buf, i) : u16be(buf, i);
    const read32 = (i: number) => little ? u32le(buf, i) : u32be(buf, i);
    return {little, read16, read32};
}

function readExifValue(buf: Uint8Array, type: number, count: number, valueOffset: number, little: boolean): string | number | null {
    const size = ({1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8} as Record<number, number>)[type] || 0;
    if (!size) return null;
    const total = size * count;
    const start = total <= 4 ? valueOffset : (little ? u32le(buf, valueOffset) : u32be(buf, valueOffset));
    if (start < 0 || start + total > buf.length) return null;
    if (type === 2) return ascii(buf, start, count);
    if (type === 3) return count ? (little ? u16le(buf, start) : u16be(buf, start)) : null;
    if (type === 4 || type === 9) return count ? (little ? u32le(buf, start) : u32be(buf, start)) : null;
    if (type === 5 || type === 10) {
        if (count < 1) return null;
        const num = type === 5
            ? (little ? u32le(buf, start) : u32be(buf, start))
            : (little ? u32le(buf, start) | 0 : u32be(buf, start) | 0);
        const den = little ? u32le(buf, start + 4) : u32be(buf, start + 4);
        return den ? num / den : null;
    }
    return null;
}

function parseExif(buf: Uint8Array): ImageExif {
    const exif: ImageExif = {};
    if (buf.length < 8) return exif;
    const r = tiffReader(buf);
    if (r.read16(2) !== 42) return exif;
    const ifd0Offset = r.read32(4);
    const readIfd = (offset: number, sub: boolean) => {
        if (offset <= 0 || offset + 2 > buf.length) return 0;
        const count = r.read16(offset);
        if (count > 300) return 0;
        let exifOffset = 0;
        for (let i = 0; i < count; i++) {
            const p = offset + 2 + i * 12;
            if (p + 12 > buf.length) break;
            const tag = r.read16(p);
            const type = r.read16(p + 2);
            const n = r.read32(p + 4);
            const valueOffset = p + 8;
            if (tag === 0x8769 && !sub) {
                exifOffset = r.read32(valueOffset);
                continue;
            }
            const value = readExifValue(buf, type, n, valueOffset, r.little);
            if (!sub) {
                if (tag === 0x010F) exif.make = String(value ?? "");
                else if (tag === 0x0110) exif.model = String(value ?? "");
                else if (tag === 0x0112) exif.orientation = ORIENTATIONS[Number(value) || 1] || String(value);
                else if (tag === 0x0132) exif.dateTime = String(value ?? "");
            } else {
                if (tag === 0x9003) exif.dateTimeOriginal = String(value ?? "");
                else if (tag === 0x829A) exif.exposureTime = typeof value === "number" ? formatExposure(value) : "";
                else if (tag === 0x829D) exif.fNumber = typeof value === "number" ? `f/${value.toFixed(1)}` : "";
                else if (tag === 0x8827) exif.iso = String(value ?? "");
                else if (tag === 0x920A) exif.focalLength = typeof value === "number" ? `${value.toFixed(0)} mm` : "";
                else if (tag === 0xA434) exif.lens = String(value ?? "");
            }
        }
        return exifOffset;
    };
    const sub = readIfd(ifd0Offset, false);
    if (sub) readIfd(sub, true);
    return exif;
}

function parseJpeg(u8: Uint8Array): {width: number; height: number; exif: ImageExif} {
    let width = 0;
    let height = 0;
    let exif: ImageExif = {};
    let i = 2;
    while (i + 4 < u8.length) {
        if (u8[i] !== 0xFF) {
            i++;
            continue;
        }
        const marker = u8[i + 1];
        if (marker === 0xD8 || marker === 0xD9) {
            i += 2;
            continue;
        }
        if (marker >= 0xD0 && marker <= 0xD7) {
            i += 2;
            continue;
        }
        const len = u16be(u8, i + 2);
        if (len < 2 || i + 2 + len > u8.length) break;
        const payload = i + 4;
        if (marker === 0xE1 && ascii(u8, payload, 6) === "Exif") {
            // "Exif\0\0" 后是 TIFF 头
            const tiffStart = payload + 6;
            exif = parseExif(u8.subarray(tiffStart, i + 2 + len));
        } else if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
            if (payload + 5 <= u8.length) {
                height = u16be(u8, payload + 1);
                width = u16be(u8, payload + 3);
            }
        }
        i += 2 + len;
    }
    return {width, height, exif};
}

function pngColorType(type: number): string {
    return ({
        0: "灰度",
        2: "RGB",
        3: "索引色",
        4: "灰度 + Alpha",
        6: "RGBA",
    } as Record<number, string>)[type] || `类型 ${type}`;
}

export async function readImageMetadata(path: string): Promise<ImageMetadata | null> {
    const buf = await readBinaryFile(path);
    const u8 = new Uint8Array(buf);
    const meta: ImageMetadata = {
        path,
        format: "unknown",
        bytes: u8.length,
        width: 0,
        height: 0,
        exif: {},
    };
    if (u8.length >= 26 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) {
        meta.format = "PNG";
        meta.width = u32be(u8, 16);
        meta.height = u32be(u8, 20);
        meta.bitDepth = u8[24];
        meta.colorType = pngColorType(u8[25]);
        return meta;
    }
    if (u8.length >= 10 && ascii(u8, 0, 3) === "GIF") {
        meta.format = "GIF";
        meta.width = u16le(u8, 6);
        meta.height = u16le(u8, 8);
        return meta;
    }
    if (u8.length >= 26 && u8[0] === 0x42 && u8[1] === 0x4D) {
        meta.format = "BMP";
        meta.width = Math.abs(u32le(u8, 18) | 0);
        meta.height = Math.abs(u32le(u8, 22) | 0);
        return meta;
    }
    if (u8.length >= 30 && ascii(u8, 0, 4) === "RIFF" && ascii(u8, 8, 4) === "WEBP") {
        meta.format = "WebP";
        const chunk = ascii(u8, 12, 4);
        if (chunk === "VP8X" && u8.length >= 30) {
            meta.width = u24le(u8, 24) + 1;
            meta.height = u24le(u8, 27) + 1;
        } else if (chunk === "VP8 " && u8.length >= 30 && u8[23] === 0x9D && u8[24] === 0x01 && u8[25] === 0x2A) {
            meta.width = u16le(u8, 26) & 0x3FFF;
            meta.height = u16le(u8, 28) & 0x3FFF;
        }
        return meta;
    }
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xD8) {
        meta.format = "JPEG";
        const jpeg = parseJpeg(u8);
        meta.width = jpeg.width;
        meta.height = jpeg.height;
        meta.exif = jpeg.exif;
        return meta;
    }
    // SVG 是文本格式;只解码开头一小段,避免大文件占用
    if (u8.length >= 5) {
        try {
            const head = new TextDecoder("utf-8").decode(u8.subarray(0, Math.min(u8.length, 8192)));
            if (/<svg[\s>]/i.test(head)) {
                meta.format = "SVG";
                const width = /\bwidth\s*=\s*["']([\d.]+)/i.exec(head);
                const height = /\bheight\s*=\s*["']([\d.]+)/i.exec(head);
                const viewBox = /\bviewBox\s*=\s*["']([^"']+)/i.exec(head);
                if (width && height) {
                    meta.width = Math.round(Number(width[1]));
                    meta.height = Math.round(Number(height[1]));
                } else if (viewBox) {
                    const parts = viewBox[1].trim().split(/[,\s]+/).map(Number);
                    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
                        meta.width = Math.round(parts[2]);
                        meta.height = Math.round(parts[3]);
                    }
                }
                return meta;
            }
        } catch {
            // 不是文本就继续返回 unknown
        }
    }
    return meta;
}

export function formatExifValue(value?: string): string {
    return value && String(value).trim() ? String(value).trim() : "—";
}
