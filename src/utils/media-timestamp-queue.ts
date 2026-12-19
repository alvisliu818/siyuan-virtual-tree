// 媒体时间戳队列（audio-player insertTimestamp 按功能并入）。
// 在可见笔记里找到当前媒体的嵌入行，把时间戳按时间升序插入媒体行下方连续队列。
import {basename} from "./path";

export interface TimestampQueueResult {
    text: string;
    changed: boolean;
    foundMedia: boolean;
    timeText: string;
    duplicate?: boolean;
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatQueueTime(seconds: number): string {
    const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 解析队列时间戳: h:mm:ss 或 mm:ss（第三段固定为秒）。 */
export function parseQueueTimestamp(text: string): number | null {
    const m = /^(?:(\d{1,3}):)?(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text.trim());
    if (!m) return null;
    const h = m[1] !== undefined ? Number(m[1]) : 0;
    const min = m[1] !== undefined ? Number(m[2]) : Number(m[2]);
    const sec = Number(m[3]);
    const frac = m[4] ? Number(m[4].padEnd(3, "0").slice(0, 3)) / 1000 : 0;
    if (min >= 60 || sec >= 60) return null;
    return h * 3600 + min * 60 + sec + frac;
}

function lineMatchesMedia(line: string, mediaPath: string): boolean {
    const normPath = String(mediaPath || "").replace(/\\/g, "/");
    const base = basename(normPath);
    if (!base) return false;
    const l = line.replace(/\\/g, "/");
    const matchPath = l.includes(base) || (!!normPath && l.includes(normPath));
    const inWiki = /!\[\[[^\]]+\]\]/.test(l) && matchPath;
    const inMd = /!\[[^\]]*\]\([^)]+\)/.test(l) && matchPath;
    const inHtml = /<(?:video|audio)\b[^>]*src\s*=\s*["'][^"']*["']/i.test(l) && matchPath;
    return inWiki || inMd || inHtml;
}

function matchQueueTimestamp(line: string): {seconds: number} | null {
    const text = line.trim();
    if (!text) return null;
    const m = /^(?:[-*]\s+)?(\d{1,3}:\d{2}(?::\d{2})?)(?:\.(\d{1,3}))?$/.exec(text);
    if (!m) return null;
    const seconds = parseQueueTimestamp(m[1] + (m[2] ? `.${m[2]}` : ""));
    return seconds === null ? null : {seconds};
}

/**
 * 把当前播放时间插入 mediaPath 对应媒体嵌入行下方的时间戳队列。
 * 队列行是连续的纯时间戳（如 00:15 / 01:02:03），无队列时紧贴媒体行下一行创建。
 */
export function insertTimestampIntoMediaQueue(text: string, mediaPath: string, seconds: number): TimestampQueueResult {
    const timeText = formatQueueTime(seconds);
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    let mediaLine = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lineMatchesMedia(lines[i], mediaPath)) {
            mediaLine = i;
            break;
        }
    }
    if (mediaLine < 0) return {text: String(text ?? ""), changed: false, foundMedia: false, timeText};

    interface QueueEntry {lineNo: number; seconds: number}
    const entries: QueueEntry[] = [];
    let scan = mediaLine + 1;
    while (scan < lines.length) {
        const trimmed = lines[scan].trim();
        if (!trimmed) {
            if (entries.length === 0) {
                scan++;
                continue;
            }
            break;
        }
        const parsed = matchQueueTimestamp(lines[scan]);
        if (!parsed) break;
        entries.push({lineNo: scan, seconds: parsed.seconds});
        scan++;
    }

    const target = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    if (entries.some(e => Math.abs(e.seconds - target) < 1)) {
        return {text: lines.join("\n"), changed: false, foundMedia: true, timeText, duplicate: true};
    }

    if (entries.length === 0) {
        // 紧贴媒体行下方；若媒体行后已有非空内容，需要额外空行分隔? 参考实现直接插媒体行后
        lines.splice(mediaLine + 1, 0, timeText);
    } else {
        const next = entries.find(e => e.seconds > target);
        if (next) lines.splice(next.lineNo, 0, timeText);
        else lines.splice(entries[entries.length - 1].lineNo + 1, 0, timeText);
    }
    return {text: lines.join("\n"), changed: true, foundMedia: true, timeText};
}

/** 测试/诊断用:从文本里提取媒体行下方的时间戳队列。 */
export function extractTimestampQueue(text: string, mediaPath: string): number[] {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const mediaLine = lines.findIndex(l => lineMatchesMedia(l, mediaPath));
    if (mediaLine < 0) return [];
    const out: number[] = [];
    let scan = mediaLine + 1;
    while (scan < lines.length) {
        const trimmed = lines[scan].trim();
        if (!trimmed) {
            if (out.length === 0) {
                scan++;
                continue;
            }
            break;
        }
        const parsed = matchQueueTimestamp(lines[scan]);
        if (!parsed) break;
        out.push(parsed.seconds);
        scan++;
    }
    return out;
}