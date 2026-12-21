// 音频歌词/字幕读取(audio-player 的 lyrics 最小版)。
//
// 支持同名 .lrc / .srt / .vtt / .ass:
//   - LRC: [mm:ss.xx]歌词,可一行多时间标签,支持 [offset:500]
//   - SRT/VTT: 取每条 cue 的开始时间,正文去掉 HTML 标签
//   - ASS/SSA: 取 [Events] 的 Dialogue 轨,去掉 {\...} 样式标签与 \N 换行
// 只读、不联网、不改文件;找不到歌词返回 null。
import {readDir, readTextFile} from "../api/file";
import {basename, dirname} from "../utils/path";
import {mediaLanguageCandidates, normalizeMediaSubtitleFolderPath} from "./media-prefs";

export interface LyricWord {
    time: number;
    text: string;
}

export interface LyricLine {
    time: number;
    text: string;
    /** 逐字歌词(karaoke)的分词与时间,普通歌词行没有该字段。 */
    words?: LyricWord[];
}

export interface LoadedLyrics {
    path: string;
    format: "lrc" | "srt" | "vtt" | "ass";
    lines: LyricLine[];
    /** file = 同名外部歌词; embedded = 音频内嵌歌词标签。 */
    source?: "file" | "embedded";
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
        const bodyText = raw.slice(last);
        const parsed = parseLrcBody(bodyText);
        if (!parsed.text) continue;
        for (const t of tags) {
            const line: LyricLine = {time: Math.max(0, t + offset), text: parsed.text};
            if (parsed.words?.length) {
                line.words = parsed.words.map(w => ({time: Math.max(0, w.time + offset), text: w.text}));
            }
            out.push(line);
        }
    }
    return out.sort((a, b) => a.time - b.time);
}

function cleanWordText(s: string): string {
    return s
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/\{\\[^}]+\}/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, " ");
}

/** 解析逐字歌词: [mm:ss.xx]<mm:ss.xx>字<mm:ss.xx>字...;无逐字标签时回退普通文本。 */
function parseLrcBody(bodyText: string): {text: string; words?: LyricWord[]} {
    const tagRe = /<(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
    const tags: Array<{index: number; end: number; time: number}> = [];
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(bodyText)) !== null) {
        tags.push({
            index: m.index,
            end: tagRe.lastIndex,
            time: stampToSeconds(undefined, m[1], m[2], m[3]),
        });
    }
    if (tags.length) {
        const words: LyricWord[] = [];
        const prefix = cleanWordText(bodyText.slice(0, tags[0].index)).trim();
        if (prefix) words.push({time: tags[0].time, text: prefix + " "});
        for (let i = 0; i < tags.length; i++) {
            const start = tags[i].end;
            const end = i + 1 < tags.length ? tags[i + 1].index : bodyText.length;
            const rawWord = cleanWordText(bodyText.slice(start, end));
            if (!rawWord.trim()) continue;
            const isLast = i === tags.length - 1;
            const text = isLast ? rawWord.replace(/\s+$/, "") : rawWord;
            if (text) words.push({time: tags[i].time, text});
        }
        if (words.length) {
            const text = words.map(w => w.text).join("").replace(/\s+/g, " ").trim();
            return {text, words};
        }
    }
    return {text: cleanText(bodyText)};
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

/** ASS/SSA:[Events] 段内的 Dialogue: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text */
export function parseAss(text: string): LyricLine[] {
    const out: LyricLine[] = [];
    const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    let inEvents = false;
    let startIdx = 1;
    let textIdx = 9;
    let fieldCount = 10;
    for (const rawLine of body.split("\n")) {
        const line = rawLine.trim();
        if (!line || line.startsWith(";")) continue;
        if (/^\[.*\]$/.test(line)) {
            inEvents = /^\[events\]$/i.test(line);
            continue;
        }
        if (!inEvents) continue;
        if (/^Format\s*:/i.test(line)) {
            const fields = line.slice(line.indexOf(":") + 1).split(",").map(s => s.trim().toLowerCase());
            const si = fields.indexOf("start");
            const ti = fields.indexOf("text");
            if (si >= 0) startIdx = si;
            if (ti >= 0) textIdx = ti;
            fieldCount = Math.max(fields.length, textIdx + 1);
            continue;
        }
        if (!/^Dialogue\s*:/i.test(line)) continue;
        const rest = line.slice(line.indexOf(":") + 1).trimStart();
        const fields: string[] = [];
        let pos = 0;
        for (let i = 0; i < fieldCount - 1; i++) {
            const comma = rest.indexOf(",", pos);
            if (comma < 0) break;
            fields.push(rest.slice(pos, comma));
            pos = comma + 1;
        }
        fields.push(rest.slice(pos));
        if (fields.length <= Math.max(startIdx, textIdx)) continue;
        const tm = /(\d+):(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?/.exec(fields[startIdx] || "");
        if (!tm) continue;
        const time = stampToSeconds(tm[1], tm[2], tm[3], tm[4]);
        const textBody = (fields[textIdx] || "")
            .replace(/\\[Nn]/g, " ")
            .replace(/\\h/g, " ")
            .replace(/\{[^}]*\}/g, "");
        const clean = cleanText(textBody);
        if (clean) out.push({time, text: clean});
    }
    return out.sort((a, b) => a.time - b.time);
}

function parseByFormat(text: string, format: LoadedLyrics["format"]): LyricLine[] {
    if (format === "lrc") return parseLrc(text);
    if (format === "srt") return parseSrt(text);
    if (format === "ass") return parseAss(text);
    return parseVtt(text);
}

export function detectLyricsFormat(text: string): LoadedLyrics["format"] {
    const head = text.replace(/^\uFEFF/, "").trimStart().slice(0, 64);
    if (/^WEBVTT\b/i.test(head)) return "vtt";
    if (/^\[Script Info\]|^\[Events\]|Dialogue\s*:/im.test(text)) return "ass";
    if (/^\d{1,2}:\d{2}(?::\d{2})?[,.]\d{1,3}\s*-->/.test(head) || /\n\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(text)) return "srt";
    return "lrc";
}

/** 解析音频内嵌歌词标签(LRC / 逐字 LRC / SRT / VTT 自动识别)。 */
export function parseEmbeddedLyrics(text: string): LyricLine[] {
    if (!text || !text.trim()) return [];
    const format = detectLyricsFormat(text);
    return parseByFormat(text, format);
}

export interface LyricsLoadOptions {
    /** 额外字幕目录（参考 media-extended subtitleFolderPath）；空 = 只查媒体同目录 */
    subtitleFolderPath?: string;
    /** 优先语言（参考 defaultLanguage，如 zh-CN / en）；空 = 跟随系统 */
    language?: string;
}

/** 按同名规则找 .lrc/.srt/.vtt;先精确小写再扫目录做大小写不敏感匹配。 */
export async function loadLyricsForAudio(path: string, embeddedText?: string, options?: LyricsLoadOptions): Promise<LoadedLyrics | null> {
    const stem = basename(path).replace(/\.[^.]+$/, "");
    const dir = dirname(path);
    const dirs = [dir];
    const extraDir = normalizeMediaSubtitleFolderPath(options?.subtitleFolderPath);
    if (extraDir && extraDir.replace(/\/+$/, "") !== dir.replace(/\/+$/, "")) dirs.push(extraDir);
    const langs = mediaLanguageCandidates(options?.language);
    const exts: Array<LoadedLyrics["format"]> = ["lrc", "srt", "vtt", "ass"];
    const namesFor = (lower = false): string[] => {
        const base = lower ? stem.toLowerCase() : stem;
        const names: string[] = [];
        for (const lang of langs) {
            for (const ext of exts) names.push(`${base}.${lang}.${ext}`);
        }
        for (const ext of exts) names.push(`${base}.${ext}`);
        return names;
    };
    const candidateNames = namesFor(false);
    for (const d of dirs) {
        for (const name of candidateNames) {
            const p = `${d}/${name}`;
            try {
                const text = await readTextFile(p);
                if (!text || text.length > MAX_LYRICS_BYTES) continue;
                const format = name.slice(name.lastIndexOf(".") + 1).toLowerCase() as LoadedLyrics["format"];
                const lines = parseByFormat(text, format);
                if (lines.length) return {path: p, format, lines, source: "file"};
            } catch {
                // 精确路径不存在时继续扫目录
            }
        }
    }
    for (const d of dirs) {
        try {
            const entries = await readDir(d);
            const lowerNames = namesFor(true);
            for (const wanted of lowerNames) {
                const hit = entries.find(e => !e.isDir && e.name.toLowerCase() === wanted);
                if (!hit) continue;
                const p = `${d}/${hit.name}`;
                const text = await readTextFile(p);
                if (!text || text.length > MAX_LYRICS_BYTES) continue;
                const format = hit.name.slice(hit.name.lastIndexOf(".") + 1).toLowerCase() as LoadedLyrics["format"];
                const lines = parseByFormat(text, format);
                if (lines.length) return {path: p, format, lines, source: "file"};
            }
        } catch {
            // 目录读不到就当作没有外部歌词
        }
    }
    if (embeddedText && embeddedText.trim() && embeddedText.length <= MAX_LYRICS_BYTES) {
        const format = detectLyricsFormat(embeddedText);
        const lines = parseByFormat(embeddedText, format);
        if (lines.length) return {path: `${path}#embedded`, format, lines, source: "embedded"};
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
