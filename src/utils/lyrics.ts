// 音频歌词/字幕读取(audio-player 的 lyrics 最小版)。
//
// 支持同名 .lrc / .srt / .vtt:
//   - LRC: [mm:ss.xx]歌词,可一行多时间标签,支持 [offset:500]
//   - SRT/VTT: 取每条 cue 的开始时间,正文去掉 HTML 标签
// 只读、不联网、不改文件;找不到歌词返回 null。
import {readDir, readTextFile} from "../api/file";
import {basename, dirname} from "../utils/path";

export interface LyricLine {
    time: number;
    text: string;
}

export interface LoadedLyrics {
    path: string;
    format: "lrc" | "srt" | "vtt";
    lines: LyricLine[];
}

const MAX_LYRICS_BYTES = 2 * 1024 * 1024;

function cleanText(s: string): string {
    return s
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]+>/g, "")
        .replace(/\{\\[^}]+\}/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function stampToSeconds(h: string | undefined, m: string, s: string, frac?: string): number {
    const hh = h ? Number(h) : 0;
    const mm = Number(m) || 0;
    const ss = Number(s) || 0;
    let ms = 0;
    if (frac) {
        const f = frac.padEnd(3, "0").slice(0, 3);
        ms = Number(f) / 1000;
    }
    return hh * 3600 + mm * 60 + ss + ms;
}

/** LRC:[mm:ss.xx] / [mm:ss:xx] / [hh:mm:ss.xx],一行可多个时间标签。 */
export function parseLrc(text: string): LyricLine[] {
    const out: LyricLine[] = [];
    let offset = 0;
    const offsetM = /^\[offset:\s*([+-]?\d+)\s*\]/im.exec(text);
    if (offsetM) offset = (Number(offsetM[1]) || 0) / 1000;
    for (const raw of text.split(/\r?\n/)) {
        const tags: number[] = [];
        const re = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
        let m: RegExpExecArray | null;
        let last = 0;
        while ((m = re.exec(raw)) !== null) {
            if (m.index !== last) break; // 只有行首连续的时间标签才当歌词
            tags.push(stampToSeconds(undefined, m[1], m[2], m[3]));
            last = re.lastIndex;
        }
        if (!tags.length) continue;
        const body = cleanText(raw.slice(last));
        if (!body) continue;
        for (const t of tags) out.push({time: Math.max(0, t + offset), text: body});
    }
    return out.sort((a, b) => a.time - b.time);
}

function parseCueBlocks(text: string, format: "srt" | "vtt"): LyricLine[] {
    const out: LyricLine[] = [];
    const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const blocks = body.split(/\n{2,}/);
    for (const block of blocks) {
        const lines = block.split("\n").filter(Boolean);
        if (!lines.length) continue;
        if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0])) continue;
        const idx = lines.findIndex(l => l.includes("-->"));
        if (idx < 0) continue;
        const m = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[,.](\d{1,3}))?\s*-->/.exec(lines[idx]);
        if (!m) continue;
        const time = stampToSeconds(m[1], m[2], m[3], m[4]);
        const textLines = lines.slice(idx + 1).map(cleanText).filter(Boolean);
        if (textLines.length) out.push({time, text: textLines.join(" ")});
    }
    return out.sort((a, b) => a.time - b.time);
}

export function parseSrt(text: string): LyricLine[] {
    return parseCueBlocks(text, "srt");
}

export function parseVtt(text: string): LyricLine[] {
    return parseCueBlocks(text, "vtt");
}

function parseByFormat(text: string, format: LoadedLyrics["format"]): LyricLine[] {
    if (format === "lrc") return parseLrc(text);
    if (format === "srt") return parseSrt(text);
    return parseVtt(text);
}

/** 按同名规则找 .lrc/.srt/.vtt;先精确小写再扫目录做大小写不敏感匹配。 */
export async function loadLyricsForAudio(path: string): Promise<LoadedLyrics | null> {
    const stem = basename(path).replace(/\.[^.]+$/, "");
    const dir = dirname(path);
    const candidates: string[] = [];
    for (const ext of ["lrc", "srt", "vtt"]) {
        candidates.push(`${dir}/${stem}.${ext}`);
    }
    for (const p of candidates) {
        try {
            const text = await readTextFile(p);
            if (!text || text.length > MAX_LYRICS_BYTES) continue;
            const format = p.slice(p.lastIndexOf(".") + 1).toLowerCase() as LoadedLyrics["format"];
            const lines = parseByFormat(text, format);
            if (lines.length) return {path: p, format, lines};
        } catch {
            // 精确路径不存在时继续扫目录
        }
    }
    try {
        const entries = await readDir(dir);
        const lowerStem = stem.toLowerCase();
        for (const ext of ["lrc", "srt", "vtt"]) {
            const hit = entries.find(e => !e.isDir && e.name.toLowerCase() === `${lowerStem}.${ext}`);
            if (!hit) continue;
            const p = `${dir}/${hit.name}`;
            const text = await readTextFile(p);
            if (!text || text.length > MAX_LYRICS_BYTES) continue;
            const lines = parseByFormat(text, ext as LoadedLyrics["format"]);
            if (lines.length) return {path: p, format: ext as LoadedLyrics["format"], lines};
        }
    } catch {
        // 目录读不到就当作没有歌词
    }
    return null;
}

/** 当前时间对应的歌词行下标;早于第一句返回 -1。 */
export function activeLyricIndex(lines: LyricLine[], seconds: number): number {
    if (!lines.length) return -1;
    let lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid].time <= seconds + 0.15) {
            ans = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return ans;
}

function vttStamp(seconds: number): string {
    const totalMs = Math.round(Math.max(0, seconds) * 1000);
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    const pad = (n: number, w = 2) => String(n).padStart(w, "0");
    return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

/**
 * 把 LRC/SRT/VTT 解析结果转成浏览器原生字幕轨可用的 WebVTT。
 * 每句持续到下一句开始;最后一句到视频结束,未知时长则延长 5 秒。
 */
export function lyricsToVtt(lines: LyricLine[], duration = 0): string {
    const sorted = lines
        .filter(l => l.text && Number.isFinite(l.time))
        .slice()
        .sort((a, b) => a.time - b.time);
    const out: string[] = ["WEBVTT", ""];
    for (let i = 0; i < sorted.length; i++) {
        const start = Math.max(0, sorted[i].time);
        const next = sorted[i + 1]?.time;
        let end = next !== undefined && next > start ? next : (duration > start ? duration : start + 5);
        if (end <= start + 0.05) end = start + 1;
        out.push(`${vttStamp(start)} --> ${vttStamp(end)}`, sorted[i].text.replace(/\s+/g, " ").trim(), "");
    }
    return out.join("\n");
}
