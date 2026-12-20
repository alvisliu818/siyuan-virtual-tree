// 媒体切换器输入解析（media-extended switcher/modal.ts 按功能并入）
import {getMediaKind} from "../constants";

export type MediaSwitcherTargetKind = "local" | "remote-media" | "web";

export interface MediaSwitcherTarget {
    kind: MediaSwitcherTargetKind;
    /** 本地路径 / 媒体 URL / 网页 URL */
    target: string;
    /** 展示类型标签：本地视频、本地音频、远程媒体、网页 */
    label: string;
    platform?: "youtube" | "bilibili";
}

export interface MediaSwitcherParseOptions {
    /** 把相对路径/嵌入路径解析成本地可读路径（可缺省） */
    resolveLocalPath?: (input: string) => string | null | undefined;
}

function stripWrappingQuotes(s: string): string {
    const t = s.trim();
    if (t.length >= 2 && ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'")))) {
        return t.slice(1, -1).trim();
    }
    return t;
}

function decodeFileUrl(raw: string): string {
    let p = raw.replace(/^file:\/\//i, "");
    // file:///C:/x → C:/x；file://localhost/C:/x → C:/x
    if (/^localhost\//i.test(p)) p = p.slice("localhost".length);
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    try {
        p = decodeURIComponent(p);
    } catch {
        // 保留原样
    }
    if (/^[A-Za-z]:\//.test(p)) p = p.replace(/\//g, "\\");
    return p;
}

function isLocalAbsolute(p: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(p)
        || p.startsWith("\\\\")
        || p.startsWith("/")
        || p === "/data"
        || p.startsWith("/data/");
}

function normalizeWebUrl(raw: string): string | null {
    let candidate = raw.trim();
    if (!candidate) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        if (/^(www\.|m\.)?(youtube\.com|youtu\.be|bilibili\.com|b23\.tv|vimeo\.com|youku\.com|music\.163\.com|qq\.com)\//i.test(candidate)) {
            candidate = "https://" + candidate;
        } else {
            return null;
        }
    }
    try {
        const url = new URL(candidate);
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        return url.toString();
    } catch {
        return null;
    }
}

/**
 * 解析媒体切换器输入：
 * - http(s) 直链媒体（按路径扩展名判断）→ remote-media
 * - YouTube / 哔哩哔哩 / Vimeo 等页面 URL，或裸 YouTube ID / BV 号 / av 号 → web（交给内置浏览器）
 * - 本地绝对路径、file://、/data/...、相对路径 → local
 */
export function parseMediaSwitcherInput(rawInput: string, opts: MediaSwitcherParseOptions = {}): MediaSwitcherTarget | null {
    const raw = stripWrappingQuotes(String(rawInput || ""));
    if (!raw) return null;

    // 裸哔哩哔哩 ID
    if (/^BV[0-9A-Za-z]{10}$/.test(raw) || /^av\d+$/i.test(raw)) {
        return {kind: "web", target: `https://www.bilibili.com/video/${raw}/`, label: "哔哩哔哩网页", platform: "bilibili"};
    }
    // 裸 YouTube 视频 ID（11 位，不含路径分隔符和扩展名）
    if (/^[A-Za-z0-9_-]{11}$/.test(raw) && !/[./\\]/.test(raw)) {
        return {kind: "web", target: `https://www.youtube.com/watch?v=${raw}`, label: "YouTube 网页", platform: "youtube"};
    }

    // file:// 本地地址
    if (/^file:\/\//i.test(raw)) {
        const local = decodeFileUrl(raw);
        const kind = getMediaKind(local.split(/[?#]/)[0] || local);
        return {kind: "local", target: local, label: kind === "audio" ? "本地音频" : kind === "video" ? "本地视频" : "本地文件"};
    }

    // http(s) 地址 / 可补全协议的平台网页
    if (/^https?:\/\//i.test(raw) || /^(www\.|m\.)?(youtube\.com|youtu\.be|bilibili\.com|b23\.tv|vimeo\.com)\//i.test(raw)) {
        const web = normalizeWebUrl(raw);
        if (!web) return null;
        let parsed: URL | null = null;
        try {
            parsed = new URL(web);
        } catch {
            parsed = null;
        }
        const host = parsed?.hostname.toLowerCase() || "";
        if (/(^|\.)youtube\.com$/.test(host) || host === "youtu.be") {
            return {kind: "web", target: web, label: "YouTube 网页", platform: "youtube"};
        }
        if (/(^|\.)bilibili\.com$/.test(host) || host === "b23.tv") {
            return {kind: "web", target: web, label: "哔哩哔哩网页", platform: "bilibili"};
        }
        if (/(^|\.)vimeo\.com$/.test(host)) {
            return {kind: "web", target: web, label: "Vimeo 网页"};
        }
        const pathName = parsed?.pathname || "";
        const mediaKind = getMediaKind(pathName);
        if (mediaKind) {
            return {kind: "remote-media", target: web, label: mediaKind === "audio" ? "远程音频" : "远程视频"};
        }
        // 其它 http(s) 地址：仍交给内置浏览器打开
        return {kind: "web", target: web, label: "网页"};
    }

    // 本地路径（Windows 盘符 / UNC / /data/... / 绝对路径 / 相对路径）
    const resolvedCallback = (() => {
        try {
            return opts.resolveLocalPath?.(raw) || "";
        } catch {
            return "";
        }
    })();
    let local = resolvedCallback || raw;
    if (isLocalAbsolute(local)) {
        const clean = local.split(/[?#]/)[0] || local;
        const kind = getMediaKind(clean);
        return {kind: "local", target: local, label: kind === "audio" ? "本地音频" : kind === "video" ? "本地视频" : "本地文件"};
    }
    // 相对路径：默认视为思源数据目录下的路径（/data/...）
    if (/[\\/]/.test(local) || getMediaKind(local)) {
        const normalized = local.replace(/\\/g, "/").replace(/^\.\//, "");
        local = normalized.startsWith("data/") ? "/" + normalized : "/data/" + normalized;
        const kind = getMediaKind(local);
        return {kind: "local", target: local, label: kind === "audio" ? "本地音频" : kind === "video" ? "本地视频" : "本地文件"};
    }
    return null;
}

/** 本地媒体目标转换为媒体页签可打开的路径；非本地返回空字符串。 */
export function mediaSwitcherLocalPath(parsed: MediaSwitcherTarget | null): string {
    return parsed?.kind === "local" ? parsed.target : "";
}