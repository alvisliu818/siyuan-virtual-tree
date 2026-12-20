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

// ===== 播放列表导出（media-extended playlist/export.ts 按功能并入） =====

/** 取当前思源工作空间目录（用于把 /data/... 内核路径转换成真实本地路径）。 */
export function getSiyuanWorkspaceDir(): string {
    try {
        return String((globalThis as any)?.window?.siyuan?.config?.system?.workspaceDir || "");
    } catch {
        return "";
    }
}

/** 把本地路径转换成 file:// URL（Windows 盘符、UNC、POSIX 均支持）。 */
export function toLocalFileUrl(localPath: string): string {
    let p = String(localPath || "").trim();
    if (!p) return "";
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return p;
    p = p.replace(/\\/g, "/");
    const encodeSegments = (s: string) => s.split("/").map(seg => encodeURIComponent(seg)).join("/");
    if (p.startsWith("//")) {
        // UNC: //server/share/file → file://server/share/file
        const rest = p.slice(2);
        const idx = rest.indexOf("/");
        const host = idx >= 0 ? rest.slice(0, idx) : rest;
        const path = idx >= 0 ? rest.slice(idx) : "";
        return `file://${host}${encodeSegments(path)}`;
    }
    if (/^[A-Za-z]:\//.test(p)) {
        return `file:///${p.charAt(0)}:${encodeSegments(p.slice(2))}`;
    }
    if (p.startsWith("/")) {
        return `file://${encodeSegments(p)}`;
    }
    return encodeSegments(p);
}

/** 解析本地媒体项的真实路径：支持回调解析 + /data/... 映射到工作空间目录。 */
export function resolvePlaylistLocalPath(
    url: string,
    resolveLocalPath?: (url: string) => string | null | undefined,
    workspaceDir: string = getSiyuanWorkspaceDir(),
): string {
    let target = url;
    try {
        const resolved = resolveLocalPath?.(url);
        if (resolved) target = resolved;
    } catch {
        // 解析失败保留原值
    }
    if (/^file:\/\//i.test(target)) return target;
    if (workspaceDir) {
        const ws = workspaceDir.replace(/[\/\\]+$/, "");
        const sep = ws.includes("\\") ? "\\" : "/";
        if (target === "/data" || target.startsWith("/data/")) {
            const rel = target.slice("/data".length).replace(/^\/+/, "");
            return rel ? `${ws}${sep}data${sep}${rel.replace(/\//g, sep)}` : `${ws}${sep}data`;
        }
        // Windows 下的 /assets/...、/2026/... 属于思源数据目录路径空间，映射到工作空间 data 目录
        if (sep === "\\" && target.startsWith("/") && !target.startsWith("//")) {
            const rel = target.replace(/^\/+/, "");
            return rel ? `${ws}${sep}data${sep}${rel.replace(/\//g, sep)}` : `${ws}${sep}data`;
        }
        // 相对路径（assets/a.mp4、./assets/a.mp4）按数据目录下的资源路径处理
        if (!target.startsWith("/") && !target.startsWith("\\\\") && !/^[A-Za-z]:[\\/]/.test(target)) {
            const rel = target.replace(/^\.\//, "").replace(/^\/+/, "");
            if (rel) return `${ws}${sep}data${sep}${rel.replace(/\//g, sep)}`;
        }
    }
    return target;
}

/**
 * 生成 M3U8 播放列表文本（与 media-extended 的 generateM3U8File 格式一致）：
 *   #EXTM3U
 *   #EXTINF:-1,<title>
 *   <url>
 * 本地媒体转换成本机可播放的 file:// URL；远程直链保持原样。
 */
export function buildPlaylistM3U8(
    spec: MediaPlaylistSpec,
    resolveLocalPath?: (url: string) => string | null | undefined,
    workspaceDir: string = getSiyuanWorkspaceDir(),
): string {
    const lines: string[] = ["#EXTM3U"];
    for (const item of spec.items) {
        const safeTitle = String(item.title || item.label || "媒体").replace(/[\r\n]+/g, " ").trim() || "媒体";
        lines.push(`#EXTINF:-1,${safeTitle}`);
        if (item.local) {
            const local = resolvePlaylistLocalPath(item.url, resolveLocalPath, workspaceDir);
            lines.push(toLocalFileUrl(local) || item.url);
        } else {
            lines.push(item.url);
        }
    }
    return lines.join("\n") + "\n";
}

/** 用浏览器 Blob 下载播放列表文件，返回生成的文件名。 */
export function downloadPlaylistM3U8(spec: MediaPlaylistSpec, resolveLocalPath?: (url: string) => string | null | undefined): string {
    const content = buildPlaylistM3U8(spec, resolveLocalPath);
    const base = (spec.title || spec.items[0]?.title || "playlist").replace(/[\\/:*?"<>|]+/g, "_").trim() || "playlist";
    const filename = /\.m3u8$/i.test(base) ? base : `${base}.m3u8`;
    const blob = new Blob([content], {type: "application/vnd.apple.mpegurl;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
        try {
            URL.revokeObjectURL(url);
        } catch {
            // 忽略
        }
    }, 1000);
    return filename;
}
