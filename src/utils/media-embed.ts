// 远程/本地媒体嵌入（media-extended 的最小版）。
//
// ```media
// https://www.youtube.com/watch?v=...
// title: 课程第一节
// start: 12:30
// end: 18:00
// height: 420
// ```
//
// 也支持本地音视频：`![[video.mp4]]`、`video-test/lesson.mp4`。
// 只负责把地址归一化成可嵌入地址；不下载、不解析视频元数据、不做播放列表。
import {parseMediaTime} from "./media-timestamp";

export type MediaEmbedKind = "youtube" | "bilibili" | "vimeo" | "video" | "audio" | "link";

export interface MediaEmbedSpec {
    kind: MediaEmbedKind;
    /** 卡片上的平台标签 */
    label: string;
    /** 原始地址，用于“在浏览器打开” */
    url: string;
    /** iframe / video / audio 的地址；link 类型为空 */
    embedUrl?: string;
    /** 本地文件：由宿主解析成 blob URL 后再播放 */
    local?: boolean;
    title: string;
    start?: number;
    end?: number;
    /** 到 end 后回到 start 循环播放（本地音视频/直链） */
    loop?: boolean;
    height: number;
}

function clampHeight(value: number): number {
    if (!Number.isFinite(value)) return 360;
    return Math.max(160, Math.min(800, Math.round(value)));
}

function hostLabel(url: URL): string {
    const host = url.hostname.replace(/^www\./i, "");
    return host || "链接";
}

function youtubeId(url: URL): string | null {
    const host = url.hostname.replace(/^www\./i, "").toLowerCase();
    if (host === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] || null;
    if (host !== "youtube.com" && host !== "m.youtube.com" && host !== "music.youtube.com") return null;
    if (url.searchParams.get("v")) return url.searchParams.get("v");
    const m = /^\/(?:shorts|embed|live|watch)\/([A-Za-z0-9_-]+)/.exec(url.pathname);
    return m ? m[1]! : null;
}

function bilibiliId(url: URL): {key: string; value: string} | null {
    if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return null;
    const m = /\/video\/(BV[A-Za-z0-9]+|av\d+)/i.exec(url.pathname);
    if (!m) return null;
    const id = m[1]!;
    return /^BV/i.test(id) ? {key: "bvid", value: id} : {key: "aid", value: id.slice(2)};
}

function vimeoId(url: URL): string | null {
    if (!/(^|\.)vimeo\.com$/i.test(url.hostname)) return null;
    const m = /^\/(?:video\/)?(\d+)/.exec(url.pathname);
    return m ? m[1]! : null;
}

function directKindOfPath(path: string): "video" | "audio" | null {
    const clean = String(path || "").split(/[?#]/)[0] || "";
    const m = /\.([a-z0-9]+)$/i.exec(clean);
    if (!m) return null;
    const ext = m[1]!.toLowerCase();
    if (["mp4", "webm", "ogv", "mov", "m4v"].includes(ext)) return "video";
    if (["mp3", "m4a", "wav", "ogg", "flac", "aac"].includes(ext)) return "audio";
    return null;
}

function directKind(url: URL): "video" | "audio" | null {
    return directKindOfPath(url.pathname);
}

/** `![[demo.mp4|别名]]` → {src: "demo.mp4", alias: "别名"} */
function unwrapEmbedSource(line: string): {src: string; alias: string} {
    const m = /^!\[\[([^\]]+)\]\]$/.exec(line);
    if (!m) return {src: line, alias: ""};
    const parts = m[1]!.split("|");
    return {src: (parts[0] || "").trim(), alias: parts.slice(1).join("|").trim()};
}

function withMediaFragment(url: string, start?: number, end?: number): string {
    if (start === undefined) return url;
    const hash = end !== undefined && end > start
        ? `#t=${start},${end}`
        : `#t=${start}`;
    return url.includes("#") ? url : url + hash;
}

export function parseMediaEmbedBlock(source: string): MediaEmbedSpec {
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    let rawUrl = "";
    let title = "";
    let start: number | undefined;
    let end: number | undefined;
    let loop = false;
    let height = 360;
    for (const line of lines) {
        const option = /^(url|title|start|end|loop|height)\s*[:=]\s*(.*)$/i.exec(line);
        if (option) {
            const key = option[1]!.toLowerCase();
            const value = option[2]!.trim();
            if (key === "url") rawUrl = value;
            else if (key === "title") title = value;
            else if (key === "start" || key === "end") {
                const seconds = parseMediaTime(value);
                if (seconds === null) throw new Error(`${key} 不是有效时间：${value}`);
                if (key === "start") start = seconds;
                else end = seconds;
            } else if (key === "loop") {
                loop = /^(1|true|yes|on)$/i.test(value);
            } else if (key === "height") {
                height = clampHeight(Number(value));
            }
            continue;
        }
        if (!rawUrl) {
            const source = unwrapEmbedSource(line);
            if (/^https?:\/\//i.test(source.src) || directKindOfPath(source.src)) {
                rawUrl = source.src;
                if (source.alias && !title) title = source.alias;
                continue;
            }
        }
        throw new Error(`无法识别的行：${line}`);
    }
    if (!rawUrl) throw new Error("缺少媒体地址");
    if (!/^https?:\/\//i.test(rawUrl)) {
        const clean = rawUrl.split(/[?#]/)[0] || "";
        const localKind = directKindOfPath(clean);
        if (!localKind) throw new Error("本地媒体只支持视频/音频文件");
        if (start === undefined) {
            const t = /[#?&]t=([\d.:]+)/.exec(rawUrl);
            const parsed = t ? parseMediaTime(t[1]!) : null;
            if (parsed !== null) start = parsed;
        }
        if (end !== undefined && start !== undefined && end <= start) {
            throw new Error("end 必须大于 start");
        }
        return {
            kind: localKind,
            label: localKind === "audio" ? "本地音频" : "本地视频",
            url: clean,
            local: true,
            title: title || (localKind === "audio" ? "本地音频" : "本地视频"),
            start,
            end,
            loop: loop || undefined,
            height: localKind === "audio" ? 64 : clampHeight(height),
        };
    }
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error(`URL 格式不正确：${rawUrl}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("只支持 http/https 媒体地址");
    }
    if (start === undefined) {
        const t = /[#?&]t=([\d.:]+)/.exec(rawUrl);
        const parsed = t ? parseMediaTime(t[1]!) : null;
        if (parsed !== null) start = parsed;
    }
    if (end !== undefined && start !== undefined && end <= start) {
        throw new Error("end 必须大于 start");
    }

    const yt = youtubeId(url);
    if (yt) {
        const params = new URLSearchParams();
        if (start !== undefined) params.set("start", String(Math.floor(start)));
        if (end !== undefined) params.set("end", String(Math.floor(end)));
        const query = params.toString();
        return {
            kind: "youtube",
            label: "YouTube",
            url: rawUrl,
            embedUrl: `https://www.youtube.com/embed/${encodeURIComponent(yt)}${query ? `?${query}` : ""}`,
            title: title || "YouTube 视频",
            start,
            end,
            height: clampHeight(height),
        };
    }
    const bi = bilibiliId(url);
    if (bi) {
        const params = new URLSearchParams({
            [bi.key]: bi.value,
            page: "1",
            high_quality: "1",
            danmaku: "0",
            autoplay: "0",
        });
        if (start !== undefined) params.set("t", String(Math.floor(start)));
        return {
            kind: "bilibili",
            label: "哔哩哔哩",
            url: rawUrl,
            embedUrl: `https://player.bilibili.com/player.html?${params.toString()}`,
            title: title || "哔哩哔哩视频",
            start,
            end,
            height: clampHeight(height),
        };
    }
    const vimeo = vimeoId(url);
    if (vimeo) {
        return {
            kind: "vimeo",
            label: "Vimeo",
            url: rawUrl,
            embedUrl: `https://player.vimeo.com/video/${encodeURIComponent(vimeo)}${start !== undefined ? `#t=${Math.floor(start)}s` : ""}`,
            title: title || "Vimeo 视频",
            start,
            end,
            height: clampHeight(height),
        };
    }
    const direct = directKind(url);
    if (direct) {
        return {
            kind: direct,
            label: direct === "audio" ? "音频" : "视频",
            url: rawUrl,
            embedUrl: withMediaFragment(rawUrl, start, end),
            title: title || (direct === "audio" ? "远程音频" : "远程视频"),
            start,
            end,
            height: direct === "audio" ? 64 : clampHeight(height),
        };
    }
    return {
        kind: "link",
        label: hostLabel(url),
        url: rawUrl,
        title: title || hostLabel(url),
        start,
        end,
        height: clampHeight(height),
    };
}
