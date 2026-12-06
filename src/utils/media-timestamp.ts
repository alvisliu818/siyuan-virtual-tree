// 媒体时间戳链接(audio-player 的 link-style timestamps 最小版)。
//
// 支持 Obsidian audio-player / media-extended 的写法:
//   ![[part1.mp3]] %%audio-id: part1%%
//   [00:13](#audio-time=00:13&audio=part1)
//   ![[demo.mp4]] %%video-id: demo%%
//   [01:40:05](#video-time=1:40:05&video=demo)
//
// 这里只做「解析 + 在笔记里找绑定」;真正打开媒体页签由 wikilink.ts 调用
// openFileTab 完成,避免 utils 层反向依赖 tabs 层。
import {getMediaKind} from "../constants";
import {basename} from "./path";

export type MediaTimeKind = "audio" | "video";

export interface MediaTimeTarget {
    kind: MediaTimeKind;
    seconds: number;
    /** A-B 循环终点;只有与 seconds 组成有效区间时才保留 */
    end?: number;
    /** 是否直接开启 A-B 循环 */
    loop?: boolean;
    alias?: string;
}

export interface MediaEmbedBinding {
    /** 链接里的原始路径(未解析;相对路径/短链/绝对路径都可能) */
    rawPath: string;
    kind: MediaTimeKind;
    alias?: string;
    lineNo: number;
}

/** "12.5" / "1:02" / "1:02:03.500" → 秒;非法返回 null */
export function parseMediaTime(raw: string): number | null {
    const s = String(raw || "").trim();
    if (!s) return null;
    if (s.includes(":")) {
        const parts = s.split(":");
        if (parts.length > 3 || parts.some(p => !/^\d+(?:\.\d+)?$/.test(p))) return null;
        let sec = 0;
        for (const p of parts) sec = sec * 60 + Number(p);
        return Number.isFinite(sec) ? sec : null;
    }
    if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
    return Number(s);
}

/** 解析 #audio-time=...&audio=alias / #video-time=...;不是媒体时间戳返回 null */
export function parseMediaTimeHash(hash: string): MediaTimeTarget | null {
    const s = String(hash || "").replace(/^#/, "").trim();
    if (!s) return null;
    const qi = s.indexOf("?");
    const body = qi >= 0 ? s.slice(0, qi) : s;
    const params = new URLSearchParams(qi >= 0 ? s.slice(qi + 1) : "");
    // 兼容 #audio-time=00:13&audio=part1(没有 ? 的写法,URLSearchParams 也能吃)
    const rawParams = s.includes("?") ? params : new URLSearchParams(s);
    const kind: MediaTimeKind | null = rawParams.has("audio-time")
        ? "audio"
        : (rawParams.has("video-time") ? "video" : null);
    if (!kind) return null;
    // 没 ? 时 body 会包含整个字符串;时间从参数里取
    const timeRaw = rawParams.get(`${kind}-time`) ?? (body.includes("=") ? "" : body);
    const seconds = parseMediaTime(timeRaw || "");
    if (seconds === null) return null;
    const alias = rawParams.get(kind) || undefined;
    const endRaw = rawParams.get(`${kind}-end`) ?? rawParams.get("end") ?? "";
    const end = parseMediaTime(endRaw);
    const validEnd = end !== null && end > seconds ? end : undefined;
    const loop = validEnd !== undefined && (rawParams.get(`${kind}-loop`) === "1" || rawParams.get("loop") === "1");
    return {kind, seconds, alias, end: validEnd, loop};
}

const WIKI_EMBED_RE = /!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
const MD_EMBED_RE = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g;
const ALIAS_RE = /%%\s*(audio|video)-id:\s*([A-Za-z0-9_-]{1,32})\s*%%/i;

/** 从笔记全文里找媒体嵌入及其 %%audio-id/video-id%% 别名 */
export function findMediaEmbeddings(text: string): MediaEmbedBinding[] {
    const out: MediaEmbedBinding[] = [];
    const lines = String(text || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const aliasMatch = ALIAS_RE.exec(line);
        const alias = aliasMatch ? aliasMatch[2] : undefined;
        const aliasKind = aliasMatch ? aliasMatch[1].toLowerCase() as MediaTimeKind : undefined;
        const collect = (raw: string) => {
            const clean = String(raw || "").replace(/[?#].*$/, "").trim();
            if (!clean) return;
            const kind = getMediaKind(clean);
            if (!kind) return;
            // 别名声明了类型时以声明为准(音频文件用 video-id 声明时不收)
            if (aliasKind && aliasKind !== kind) return;
            out.push({rawPath: clean, kind, alias, lineNo: i + 1});
        };
        WIKI_EMBED_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = WIKI_EMBED_RE.exec(line)) !== null) collect(m[1]);
        MD_EMBED_RE.lastIndex = 0;
        while ((m = MD_EMBED_RE.exec(line)) !== null) collect(m[1] ?? m[2]);
    }
    return out;
}

/** 按 alias / 唯一候选选出一个绑定;歧义返回错误说明 */
export function pickMediaEmbedding(
    embeddings: MediaEmbedBinding[],
    kind: MediaTimeKind,
    alias?: string,
): {binding?: MediaEmbedBinding; error?: string} {
    const pool = embeddings.filter(e => e.kind === kind);
    if (!pool.length) return {error: `笔记里没有找到${kind === "audio" ? "音频" : "视频"}嵌入`};
    if (alias) {
        const hits = pool.filter(e => (e.alias || "").toLowerCase() === alias.toLowerCase());
        if (!hits.length) return {error: `没有找到 ${kind}-id: ${alias} 的嵌入`};
        if (hits.length > 1) return {error: `${kind}-id「${alias}」重复声明了 ${hits.length} 次`};
        return {binding: hits[0]};
    }
    if (pool.length === 1) return {binding: pool[0]};
    return {error: `笔记里有 ${pool.length} 个${kind === "audio" ? "音频" : "视频"}，请在链接里加 &${kind}=别名`};
}

/** 媒体嵌入路径的显示名(错误提示用) */
export function mediaEmbeddingLabel(binding: MediaEmbedBinding): string {
    return basename(binding.rawPath);
}
