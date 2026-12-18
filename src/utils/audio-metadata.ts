// 音频元数据解析(music-player 参考实现 ID3/FLAC/MP4 标签、封面与内嵌歌词)。
//
// 只读解析常见容器头部,不依赖第三方库、不联网:
//   - MP3/ID3v2(2.2/2.3/2.4): 标题/歌手/专辑/年份/流派/音轨/USLT 歌词/APIC 封面
//   - ID3v1 尾部标签作为兜底
//   - FLAC: VORBIS_COMMENT 文本标签 + PICTURE 封面
//   - M4A/MP4: moov/udta/meta/ilst 常见文本标签、covr 封面与歌词
// 封面以字节形式返回,由调用方按需转成 Blob URL,避免污染持久化数据。

export interface AudioMetadata {
    title?: string;
    artist?: string;
    album?: string;
    albumArtist?: string;
    genre?: string;
    year?: string;
    track?: string;
    lyrics?: string;
    coverMime?: string;
    coverData?: Uint8Array;
}

function u16be(b: Uint8Array, i: number): number {
    return (b[i] << 8) | b[i + 1];
}
function u32be(b: Uint8Array, i: number): number {
    return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}
function u32le(b: Uint8Array, i: number): number {
    return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}
function syncsafe(b: Uint8Array, i: number): number {
    return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);
}
function ascii(b: Uint8Array, start: number, end: number): string {
    let s = "";
    const lim = Math.min(end, b.length);
    for (let i = Math.max(0, start); i < lim; i++) s += String.fromCharCode(b[i]);
    return s;
}
function decodeLatin1(b: Uint8Array): string {
    return ascii(b, 0, b.length);
}
function decodeBytes(b: Uint8Array, enc: number): string {
    if (!b.length) return "";
    try {
        if (enc === 3) return new TextDecoder("utf-8").decode(b);
        if (enc === 1) {
            if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
            if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
            return new TextDecoder("utf-16le").decode(b);
        }
        if (enc === 2) return new TextDecoder("utf-16be").decode(b);
    } catch {
        // 个别环境缺少对应 TextDecoder 编码时退回 latin1
    }
    return decodeLatin1(b);
}
function cleanString(s: string): string {
    return s.replace(/\u0000+/g, " ").replace(/\s+/g, " ").trim();
}
function trimNul(s: string): string {
    return s.replace(/^\uFEFF/, "").replace(/\u0000+$/g, "");
}
function firstText(s: string): string {
    const part = s.split(/\u0000+/).map(x => x.trim()).filter(Boolean)[0] || "";
    return cleanString(part);
}
function readNullTerminated(b: Uint8Array, start: number, wide: boolean): {text: string; next: number} {
    const end = b.length;
    if (wide) {
        let i = start;
        while (i + 1 < end) {
            if (b[i] === 0 && b[i + 1] === 0) {
                const enc = (start + 1 < b.length && b[start] === 0xfe && b[start + 1] === 0xff) ? 2 : 1;
                return {text: decodeBytes(b.subarray(start, i), enc), next: i + 2};
            }
            i += 2;
        }
        return {text: decodeBytes(b.subarray(start, end), 1), next: end};
    }
    let i = start;
    while (i < end && b[i] !== 0) i++;
    return {text: decodeLatin1(b.subarray(start, i)), next: Math.min(end, i + 1)};
}
function parseId3TextFrame(payload: Uint8Array): string {
    if (!payload.length) return "";
    const enc = payload[0];
    return firstText(decodeBytes(payload.subarray(1), enc));
}
function parseUslt(payload: Uint8Array): string {
    if (payload.length < 5) return "";
    const enc = payload[0];
    const wide = enc === 1 || enc === 2;
    const {next} = readNullTerminated(payload, 4, wide);
    const text = trimNul(decodeBytes(payload.subarray(next), enc));
    return text.replace(/\u0000+$/g, "").replace(/\r\n?/g, "\n").trim();
}
function sniffImageMime(data: Uint8Array): string {
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
    if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
    if (data.length >= 4 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return "image/gif";
    if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[8] === 0x57 && data[9] === 0x45) return "image/webp";
    return "";
}
function parseApic(payload: Uint8Array, v22: boolean): {mime: string; data: Uint8Array} | null {
    if (payload.length < 10) return null;
    const enc = payload[0];
    const wide = enc === 1 || enc === 2;
    let pos = 1;
    let mime = "";
    if (v22) {
        mime = cleanString(ascii(payload, 1, 4)).toLowerCase();
        mime = mime === "png" ? "image/png" : mime === "jpg" || mime === "jpeg" ? "image/jpeg" : mime ? `image/${mime}` : "";
        pos = 4;
    } else {
        let end = pos;
        while (end < payload.length && payload[end] !== 0) end++;
        mime = cleanString(decodeLatin1(payload.subarray(pos, end))).toLowerCase();
        pos = Math.min(payload.length, end + 1);
    }
    if (pos < payload.length) pos++; // picture type
    const desc = readNullTerminated(payload, pos, wide);
    pos = desc.next;
    if (pos >= payload.length) return null;
    const data = payload.slice(pos);
    if (!mime) mime = sniffImageMime(data);
    if (!mime) return null;
    return {mime, data};
}
function deunsync(b: Uint8Array): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < b.length; i++) {
        out.push(b[i]);
        if (b[i] === 0xff && i + 1 < b.length && b[i + 1] === 0x00) i++;
    }
    return new Uint8Array(out);
}

function applyId3v2(bytes: Uint8Array, meta: AudioMetadata): void {
    if (bytes.length < 10 || ascii(bytes, 0, 3) !== "ID3") return;
    const ver = bytes[3];
    if (ver < 2 || ver > 4) return;
    const flags = bytes[5];
    const tagSize = syncsafe(bytes, 6);
    const end = Math.min(bytes.length, 10 + tagSize);
    let body = bytes.subarray(10, end);
    if (flags & 0x80) body = deunsync(body);
    let pos = 0;
    if (flags & 0x40) {
        if (ver === 3 && body.length >= 4) {
            pos = Math.min(body.length, 4 + u32be(body, 0));
        } else if (ver === 4 && body.length >= 4) {
            pos = Math.min(body.length, syncsafe(body, 0));
        }
    }
    const idMap: Record<string, keyof AudioMetadata> = {
        TIT2: "title", TT2: "title",
        TPE1: "artist", TP1: "artist",
        TALB: "album", TAL: "album",
        TPE2: "albumArtist", TP2: "albumArtist",
        TCON: "genre", TCO: "genre",
        TYER: "year", TYE: "year", TDRC: "year",
        TRCK: "track", TRK: "track",
    };
    while (pos + 6 <= body.length) {
        let id = "";
        let size = 0;
        let headerLen = 0;
        if (ver === 2) {
            if (body[pos] === 0) break;
            id = ascii(body, pos, pos + 3);
            size = (body[pos + 3] << 16) | (body[pos + 4] << 8) | body[pos + 5];
            headerLen = 6;
        } else {
            if (body[pos] === 0) break;
            id = ascii(body, pos, pos + 4);
            size = ver === 4 ? syncsafe(body, pos + 4) : u32be(body, pos + 4);
            headerLen = 10;
        }
        if (!/^[A-Z0-9]{3,4}$/.test(id) || size <= 0 || pos + headerLen + size > body.length) break;
        const payload = body.subarray(pos + headerLen, pos + headerLen + size);
        if (id === "USLT" || id === "ULT") {
            const text = parseUslt(payload);
            if (text) meta.lyrics = meta.lyrics || text;
        } else if (id === "APIC" || id === "PIC") {
            if (!meta.coverData) {
                const pic = parseApic(payload, id === "PIC");
                if (pic && pic.data.length) {
                    meta.coverMime = pic.mime;
                    meta.coverData = pic.data;
                }
            }
        } else if (idMap[id]) {
            const key = idMap[id] as "title" | "artist" | "album" | "albumArtist" | "genre" | "year" | "track";
            const text = parseId3TextFrame(payload);
            if (text && !meta[key]) meta[key] = text;
        }
        pos += headerLen + size;
    }
}

function applyId3v1(bytes: Uint8Array, meta: AudioMetadata): void {
    if (bytes.length < 128) return;
    const off = bytes.length - 128;
    if (ascii(bytes, off, off + 3) !== "TAG") return;
    const field = (start: number, len: number) => cleanString(decodeLatin1(bytes.subarray(off + start, off + start + len)));
    const title = field(3, 30);
    const artist = field(33, 30);
    const album = field(63, 30);
    const year = field(93, 4);
    const commentRaw = bytes.subarray(off + 97, off + 127);
    const isV11 = commentRaw[28] === 0 && commentRaw[29] !== 0;
    const track = isV11 ? String(commentRaw[29]) : "";
    if (title && !meta.title) meta.title = title;
    if (artist && !meta.artist) meta.artist = artist;
    if (album && !meta.album) meta.album = album;
    if (year && !meta.year) meta.year = year;
    if (track && !meta.track) meta.track = track;
}

function parseFlac(bytes: Uint8Array, meta: AudioMetadata): void {
    if (bytes.length < 8 || ascii(bytes, 0, 4) !== "fLaC") return;
    let pos = 4;
    while (pos + 4 <= bytes.length) {
        const head = bytes[pos];
        const last = !!(head & 0x80);
        const type = head & 0x7f;
        const len = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
        const start = pos + 4;
        const end = Math.min(bytes.length, start + len);
        if (end <= start) break;
        if (type === 4) {
            // VORBIS_COMMENT: vendor + comment list (little endian)
            let p = start;
            if (p + 4 > end) break;
            const vendorLen = u32le(bytes, p);
            p += 4 + vendorLen;
            if (p + 4 > end) break;
            const count = u32le(bytes, p);
            p += 4;
            for (let i = 0; i < count && p + 4 <= end; i++) {
                const clen = u32le(bytes, p);
                p += 4;
                if (p + clen > end) break;
                let item = "";
                try {
                    item = new TextDecoder("utf-8").decode(bytes.subarray(p, p + clen));
                } catch {
                    item = decodeLatin1(bytes.subarray(p, p + clen));
                }
                p += clen;
                const eq = item.indexOf("=");
                if (eq <= 0) continue;
                const key = item.slice(0, eq).toUpperCase();
                const val = firstText(item.slice(eq + 1).replace(/\r\n?/g, "\n"));
                if (!val) continue;
                if (key === "TITLE" && !meta.title) meta.title = val;
                else if (key === "ARTIST" && !meta.artist) meta.artist = val;
                else if (key === "ALBUM" && !meta.album) meta.album = val;
                else if (key === "ALBUMARTIST" && !meta.albumArtist) meta.albumArtist = val;
                else if ((key === "DATE" || key === "YEAR") && !meta.year) meta.year = val;
                else if (key === "GENRE" && !meta.genre) meta.genre = val;
                else if (key === "TRACKNUMBER" && !meta.track) meta.track = val;
                else if ((key === "LYRICS" || key === "UNSYNCEDLYRICS" || key === "SYNCEDLYRICS") && !meta.lyrics) {
                    meta.lyrics = item.slice(eq + 1).replace(/\r\n?/g, "\n").trim();
                }
            }
        } else if (type === 6 && !meta.coverData) {
            // PICTURE: type(4) mimeLen(4) mime descLen(4) desc w h depth colors dataLen(4) data
            let p = start;
            if (p + 8 > end) break;
            p += 4;
            const mimeLen = u32be(bytes, p);
            p += 4;
            if (p + mimeLen + 4 > end) break;
            const mime = cleanString(decodeLatin1(bytes.subarray(p, p + mimeLen))).toLowerCase();
            p += mimeLen;
            const descLen = u32be(bytes, p);
            p += 4 + descLen;
            if (p + 20 > end) break;
            p += 16;
            const dataLen = u32be(bytes, p);
            p += 4;
            if (p + dataLen > end || dataLen <= 0) break;
            const data = bytes.slice(p, p + dataLen);
            meta.coverMime = mime || sniffImageMime(data);
            meta.coverData = data;
        }
        if (last) break;
        pos = start + len;
    }
}

interface AtomHeader {
    size: number;
    type: string;
    dataStart: number;
    end: number;
}

function atomHeader(bytes: Uint8Array, pos: number, end: number): AtomHeader | null {
    if (pos + 8 > end) return null;
    let size = u32be(bytes, pos);
    const type = ascii(bytes, pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
        if (pos + 16 > end) return null;
        const hi = u32be(bytes, pos + 8);
        const lo = u32be(bytes, pos + 12);
        size = hi * 4294967296 + lo;
        header = 16;
    } else if (size === 0) {
        size = end - pos;
    }
    if (size < header || pos + size > end) return null;
    return {size, type, dataStart: pos + header, end: pos + size};
}

function applyMp4(bytes: Uint8Array, meta: AudioMetadata): void {
    if (bytes.length < 12 || ascii(bytes, 4, 8) !== "ftyp") return;
    const containers = new Set(["moov", "udta", "trak", "mdia", "minf", "stbl", "meta", "ilst"]);
    const keyMap: Record<string, keyof AudioMetadata> = {
        "\u00A9nam": "title", "\u00A9ART": "artist", "aART": "albumArtist",
        "\u00A9alb": "album", "\u00A9day": "year", "\u00A9gen": "genre",
    };
    const parseDataAtom = (start: number, end: number): {type: number; data: Uint8Array} | null => {
        let p = start;
        while (p + 8 <= end) {
            const h = atomHeader(bytes, p, end);
            if (!h) return null;
            if (h.type === "data" && h.dataStart + 8 <= h.end) {
                const type = u32be(bytes, h.dataStart);
                return {type, data: bytes.subarray(h.dataStart + 8, h.end)};
            }
            p = h.end;
        }
        return null;
    };
    const parseIlst = (start: number, end: number): void => {
        let p = start;
        while (p + 8 <= end) {
            const h = atomHeader(bytes, p, end);
            if (!h) break;
            const data = parseDataAtom(h.dataStart, h.end);
            if (data) {
                if (h.type === "covr" && !meta.coverData && data.data.length) {
                    const mime = data.type === 14 ? "image/png" : data.type === 13 ? "image/jpeg" : sniffImageMime(data.data);
                    if (mime) {
                        meta.coverMime = mime;
                        meta.coverData = data.data.slice();
                    }
                } else if (h.type === "\u00A9lyr" && !meta.lyrics) {
                    const text = trimNul(decodeBytes(data.data, 3)).replace(/\r\n?/g, "\n").trim();
                    if (text) meta.lyrics = text;
                } else if (h.type === "trkn" && !meta.track && data.data.length >= 4) {
                    const n = u16be(data.data, 2);
                    if (n) meta.track = String(n);
                } else if (keyMap[h.type]) {
                    const key = keyMap[h.type] as "title" | "artist" | "album" | "albumArtist" | "genre" | "year";
                    const text = firstText(trimNul(decodeBytes(data.data, 3)));
                    if (text && !meta[key]) meta[key] = text;
                }
            }
            p = h.end;
        }
    };
    const walk = (start: number, end: number, depth: number): void => {
        if (depth > 8) return;
        let p = start;
        while (p + 8 <= end) {
            const h = atomHeader(bytes, p, end);
            if (!h) break;
            if (h.type === "ilst") {
                parseIlst(h.dataStart, h.end);
            } else if (containers.has(h.type)) {
                const childStart = h.type === "meta" ? h.dataStart + 4 : h.dataStart;
                if (childStart < h.end) walk(childStart, h.end, depth + 1);
            }
            p = h.end;
        }
    };
    let p = 0;
    while (p + 8 <= bytes.length) {
        const h = atomHeader(bytes, p, bytes.length);
        if (!h) break;
        if (h.type === "moov") walk(h.dataStart, h.end, 0);
        p = h.end;
    }
}

function normalizeMeta(meta: AudioMetadata): AudioMetadata {
    const out: AudioMetadata = {};
    const put = (key: "title" | "artist" | "album" | "albumArtist" | "genre" | "year" | "track", val: unknown) => {
        if (typeof val === "string" && val.trim()) out[key] = cleanString(val);
    };
    put("title", meta.title);
    put("artist", meta.artist);
    put("album", meta.album);
    put("albumArtist", meta.albumArtist);
    put("genre", meta.genre);
    put("year", meta.year);
    put("track", meta.track);
    if (typeof meta.lyrics === "string" && meta.lyrics.trim()) out.lyrics = meta.lyrics.trim();
    if (meta.coverData?.length) {
        out.coverData = meta.coverData;
        out.coverMime = meta.coverMime || sniffImageMime(meta.coverData) || "image/jpeg";
    }
    return out;
}

function applyWav(bytes: Uint8Array, meta: AudioMetadata): void {
    if (bytes.length < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WAVE") return;
    let pos = 12;
    while (pos + 8 <= bytes.length) {
        const id = ascii(bytes, pos, pos + 4);
        const size = u32le(bytes, pos + 4);
        const start = pos + 8;
        const end = Math.min(bytes.length, start + size);
        if (end < start) break;
        if (id === "LIST" && end - start >= 4 && ascii(bytes, start, start + 4) === "INFO") {
            let p = start + 4;
            while (p + 8 <= end) {
                const subId = ascii(bytes, p, p + 4);
                const subSize = u32le(bytes, p + 4);
                const subStart = p + 8;
                const subEnd = Math.min(end, subStart + subSize);
                if (subEnd < subStart) break;
                let val = "";
                try {
                    val = firstText(new TextDecoder("utf-8").decode(bytes.subarray(subStart, subEnd)).replace(/\u0000+$/g, ""));
                } catch {
                    val = firstText(decodeLatin1(bytes.subarray(subStart, subEnd)));
                }
                if (val) {
                    if (subId === "INAM" && !meta.title) meta.title = val;
                    else if (subId === "IART" && !meta.artist) meta.artist = val;
                    else if (subId === "IPRD" && !meta.album) meta.album = val;
                    else if (subId === "ICRD" && !meta.year) meta.year = val;
                    else if (subId === "IGNR" && !meta.genre) meta.genre = val;
                    else if (subId === "ITRK" && !meta.track) meta.track = val;
                }
                p = subStart + subSize + (subSize & 1);
            }
        } else if (id.toLowerCase().trim() === "id3") {
            applyId3v2(bytes.subarray(start, end), meta);
        }
        pos = start + size + (size & 1);
    }
}

/** 解析音频文件头/尾标签,无法识别的格式返回空对象。 */
export function parseAudioMetadata(bytes: Uint8Array): AudioMetadata {
    if (!bytes || !bytes.length) return {};
    const meta: AudioMetadata = {};
    const head = ascii(bytes, 0, 4);
    if (head.startsWith("ID3")) {
        applyId3v2(bytes, meta);
        applyId3v1(bytes, meta);
    } else if (head === "RIFF" && ascii(bytes, 8, 12) === "WAVE") {
        applyWav(bytes, meta);
    } else if (head === "fLaC") {
        parseFlac(bytes, meta);
    } else if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
        applyMp4(bytes, meta);
    } else if (bytes.length >= 128 && ascii(bytes, bytes.length - 128, bytes.length - 125) === "TAG") {
        applyId3v1(bytes, meta);
    }
    return normalizeMeta(meta);
}

/** 持久化缓存只保留轻量文本字段,不保存封面与歌词大字段。 */
export function lightweightMetadata(meta: AudioMetadata): {
    title?: string; artist?: string; album?: string; albumArtist?: string; genre?: string; year?: string; track?: string;
} {
    const out: {
        title?: string; artist?: string; album?: string; albumArtist?: string; genre?: string; year?: string; track?: string;
    } = {};
    for (const k of ["title", "artist", "album", "albumArtist", "genre", "year", "track"] as const) {
        if (meta[k]) out[k] = meta[k];
    }
    return out;
}