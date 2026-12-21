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

export interface MediaTimeLink extends MediaTimeTarget {
    label: string;
    href: string;
    startIndex: number;
    endIndex: number;
}

const MEDIA_TIME_LINK_RE = /(?<!!)\[([^\]\n]+)\]\((#[^)\n]+)\)/g;

/** 扫描笔记里的链接式时间戳(如 [00:13](#audio-time=00:13&audio=part1)) */
export function findMediaTimeLinks(text: string): MediaTimeLink[] {
    const out: MediaTimeLink[] = [];
    const raw = String(text || "");
    MEDIA_TIME_LINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MEDIA_TIME_LINK_RE.exec(raw)) !== null) {
        const target = parseMediaTimeHash(m[2]);
        if (!target) continue;
        out.push({
            ...target,
            label: m[1],
            href: m[2],
            startIndex: m.index,
            endIndex: m.index + m[0].length,
        });
    }
    return out;
}

function normMediaPath(path: string): string {
    return String(path || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").toLowerCase();
}

/** 按媒体路径匹配笔记里的嵌入绑定(容忍工作空间前缀/相对路径差异) */
export function mediaEmbeddingForPath(embeddings: MediaEmbedBinding[], path: string): MediaEmbedBinding | null {
    const p = normMediaPath(path);
    if (!p) return null;
    const seen = new Set<string>();
    const hits: MediaEmbedBinding[] = [];
    for (const e of embeddings || []) {
        const r = normMediaPath(e.rawPath);
        if (!r || seen.has(r)) continue;
        if (p === r || p.endsWith(`/${r}`) || r.endsWith(`/${p}`)) {
            seen.add(r);
            hits.push(e);
        }
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return hits.find(e => normMediaPath(e.rawPath) === p) || null;
    // 退化:按文件名匹配唯一候选
    const base = basename(p);
    const byBase = (embeddings || []).filter(e => basename(normMediaPath(e.rawPath)) === base);
    const uniquePaths = new Set(byBase.map(e => normMediaPath(e.rawPath)));
    return uniquePaths.size === 1 ? byBase[0] : null;
}

/** 嵌入的分组键:有别名按 kind:alias,否则按 kind:路径 */
export function mediaEmbeddingGroupKey(binding: MediaEmbedBinding): string {
    if (binding.alias) return `${binding.kind}:${binding.alias.toLowerCase()}`;
    return `${binding.kind}:@${normMediaPath(binding.rawPath)}`;
}

export interface MediaLinkPlaybackContext {
    seconds: number;
    kind?: MediaTimeKind;
    alias?: string;
    mediaPath?: string;
}

/** 当前播放媒体所属的别名/路径分组键 */
export function resolveActiveMediaGroup(
    embeddings: MediaEmbedBinding[],
    ctx: Pick<MediaLinkPlaybackContext, "kind" | "alias" | "mediaPath">,
): string | null {
    const kind = ctx.kind || (ctx.mediaPath ? getMediaKind(ctx.mediaPath) : undefined);
    if (kind && ctx.alias) return `${kind}:${ctx.alias.toLowerCase()}`;
    if (ctx.mediaPath) {
        const byPath = mediaEmbeddingForPath(embeddings, ctx.mediaPath);
        if (byPath) return mediaEmbeddingGroupKey(byPath);
    }
    if (kind) {
        const picked = pickMediaEmbedding(embeddings, kind);
        if (picked.binding) return mediaEmbeddingGroupKey(picked.binding);
    }
    return null;
}

/** 链接式时间戳对应的分组键(无别名且嵌入有歧义时返回 null) */
export function resolveMediaLinkGroupKey(link: Pick<MediaTimeTarget, "kind" | "alias">, embeddings: MediaEmbedBinding[]): string | null {
    if (link.alias) return `${link.kind}:${link.alias.toLowerCase()}`;
    const picked = pickMediaEmbedding(embeddings, link.kind);
    if (!picked.binding) return null;
    return mediaEmbeddingGroupKey(picked.binding);
}

/** 计算当前应高亮的链接式时间戳下标(同一别名分组内不超过当前时间且最接近的一条;同秒全亮) */
export function mediaTimeLinkActiveIndexes(
    links: MediaTimeLink[],
    embeddings: MediaEmbedBinding[],
    ctx: MediaLinkPlaybackContext,
): number[] {
    if (!links?.length || ctx.seconds < 0) return [];
    const activeKey = resolveActiveMediaGroup(embeddings, ctx);
    if (!activeKey) return [];
    let activeSeconds = -1;
    const keys: Array<string | null> = [];
    for (const link of links) {
        const key = resolveMediaLinkGroupKey(link, embeddings);
        keys.push(key);
        if (key !== activeKey) continue;
        if (link.seconds <= ctx.seconds + 0.05 && link.seconds > activeSeconds) activeSeconds = link.seconds;
    }
    if (activeSeconds < 0) return [];
    const out: number[] = [];
    links.forEach((link, i) => {
        if (keys[i] === activeKey && link.seconds === activeSeconds) out.push(i);
    });
    return out;
}
