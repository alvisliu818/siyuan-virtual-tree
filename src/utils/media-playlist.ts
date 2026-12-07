// 媒体播放列表（media-extended 的最小版）
//
// ```playlist
// title: 课程音频
// music-test/test1.wav | 第一讲
// music-test/test2.wav | 第二讲
// https://example.com/audio.mp3 | 远程补充
// ```
//
// 只支持直链视频/音频（本地路径、![[...]]、http(s)），不支持 YouTube/B 站 iframe 列表。
import {parseMediaEmbedBlock} from "./media-embed";

export interface MediaPlaylistItem {
    kind: "video" | "audio";
    label: string;
    title: string;
    url: string;
    embedUrl?: string;
    local?: boolean;
    /** 可选的单项播放区间（秒） */
    start?: number;
    end?: number;
}

export interface MediaPlaylistSpec {
    title: string;
    items: MediaPlaylistItem[];
    height: number;
}

const MAX_ITEMS = 100;

function clampHeight(value: number): number {
    if (!Number.isFinite(value)) return 360;
    return Math.max(160, Math.min(800, Math.round(value)));
}

const TIMING = /^\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*-\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?$/;
const TIMING_SECONDS = /^\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?$/;

function isTiming(text: string): boolean {
    return TIMING.test(text) || TIMING_SECONDS.test(text);
}

function parseTimecode(text: string): number {
    const parts = text.trim().split(":");
    if (parts.length === 1) return Number(parts[0]);
    let seconds = 0;
    for (const part of parts) seconds = seconds * 60 + Number(part);
    return seconds;
}

function parseTiming(text: string): {start?: number; end?: number} {
    const match = /^(.+?)\s*-\s*(.+)$/.exec(text.trim());
    if (!match) return {};
    const start = parseTimecode(match[1]!);
    const end = parseTimecode(match[2]!);
    return {
        start: Number.isFinite(start) ? start : undefined,
        end: Number.isFinite(end) ? end : undefined,
    };
}

/** 支持 path | 别名 | 00:10-00:20 和 ![[path|别名|00:10-00:20]] 两种写法。 */
function splitLine(line: string): {
    target: string;
    alias: string;
    start?: number;
    end?: number;
} {
    const embed = /^!\[\[([^\]]+)\]\]$/.exec(line);
    const parts = (embed ? embed[1]! : line).split("|").map((part) => part.trim());
    const target = (parts.shift() || "").trim();
    let timing = "";
    if (parts.length > 1 && isTiming(parts[parts.length - 1]!)) timing = parts.pop()!;
    return {
        target,
        alias: parts.join("|").trim(),
        ...(timing ? parseTiming(timing) : {}),
    };
}

export function parseMediaPlaylistBlock(source: string): MediaPlaylistSpec {
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    let title = "";
    let height = 360;
    const items: MediaPlaylistItem[] = [];
    for (const line of lines) {
        const option = /^(title|height)\s*[:=]\s*(.*)$/i.exec(line);
        if (option) {
            const key = option[1]!.toLowerCase();
            if (key === "title") title = option[2]!.trim();
            else height = clampHeight(Number(option[2]!.trim()));
            continue;
        }
        const {target, alias, start, end} = splitLine(line);
        if (!target) continue;
        if (start !== undefined && end !== undefined && end <= start) {
            throw new Error(`播放区间结束时间必须大于开始时间：${line}`);
        }
        const spec = parseMediaEmbedBlock(target);
        if (spec.kind !== "video" && spec.kind !== "audio") {
            throw new Error(`播放列表只支持直链视频/音频：${target}`);
        }
        items.push({
            kind: spec.kind,
            label: spec.label,
            title: alias || spec.title,
            url: spec.local ? spec.url : spec.embedUrl || spec.url,
            local: spec.local,
            start,
            end,
        });
        if (items.length > MAX_ITEMS) throw new Error(`播放列表最多 ${MAX_ITEMS} 项`);
    }
    if (!items.length) throw new Error("播放列表为空");
    return {title, items, height};
}
