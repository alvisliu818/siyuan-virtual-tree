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

function splitAlias(line: string): {target: string; alias: string} {
    const embed = /^!\[\[([^\]]+)\]\]$/.exec(line);
    if (embed) {
        const parts = embed[1]!.split("|");
        return {target: (parts[0] || "").trim(), alias: parts.slice(1).join("|").trim()};
    }
    const pipe = line.lastIndexOf("|");
    if (pipe < 0) return {target: line.trim(), alias: ""};
    return {target: line.slice(0, pipe).trim(), alias: line.slice(pipe + 1).trim()};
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
        const {target, alias} = splitAlias(line);
        if (!target) continue;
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
        });
        if (items.length > MAX_ITEMS) throw new Error(`播放列表最多 ${MAX_ITEMS} 项`);
    }
    if (!items.length) throw new Error("播放列表为空");
    return {title, items, height};
}
