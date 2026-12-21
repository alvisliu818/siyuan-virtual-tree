// 视频嵌入解析与宽度持久化（参考 media-journal 的嵌入尺寸与拖拽缩放）。
//
// 支持三种写法：
//   ![alt](assets/demo.webm)
//   ![alt|400](assets/demo.webm)
//   ![[assets/demo.webm|400]]
//   <video src="assets/demo.webm" controls width="400"></video>
// 宽度沿用 120–2000px 范围；未指定宽度时由浏览器按原始比例自适应。

export const VIDEO_EMBED_EXTENSIONS = ["webm", "mp4", "m4v", "mov", "ogv", "ogg", "mkv", "avi"] as const;
export const VIDEO_EMBED_MIN_WIDTH = 120;
export const VIDEO_EMBED_MAX_WIDTH = 2000;
export const DEFAULT_VIDEO_EMBED_WIDTH = 400;

export type VideoEmbedKind = "markdown" | "wikilink" | "html";

export interface VideoEmbedSpec {
    kind: VideoEmbedKind;
    /** 原始路径（可能含 #t= 片段） */
    path: string;
    alt: string;
    width: number | null;
    /** 完整原始行（用于替换/比较） */
    raw: string;
}

export function normalizeVideoEmbedWidth(raw: unknown): number | null {
    const value = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? "").trim());
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.max(VIDEO_EMBED_MIN_WIDTH, Math.min(VIDEO_EMBED_MAX_WIDTH, Math.round(value)));
}

export function splitVideoEmbedPath(path: string): {path: string; fragment: string} {
    const clean = String(path ?? "").trim().replace(/^<|>$/g, "");
    const index = clean.indexOf("#");
    if (index < 0) return {path: clean, fragment: ""};
    return {path: clean.slice(0, index), fragment: clean.slice(index)};
}

export function isVideoEmbedPath(rawPath: string): boolean {
    const {path} = splitVideoEmbedPath(rawPath);
    const clean = path.replace(/\?.*$/, "");
    return new RegExp(`\\.(${VIDEO_EMBED_EXTENSIONS.join("|")})$`, "i").test(clean);
}

function parseAltWidth(alt: string): {alt: string; width: number | null} {
    const match = /^(.*?)\s*\|\s*(\d+)\s*$/.exec(alt);
    if (!match) return {alt, width: null};
    return {alt: match[1] ?? "", width: normalizeVideoEmbedWidth(match[2])};
}

const MD_VIDEO_LINE = /^(\s*)!\[([^\]]*)\]\(\s*(<[^>]+>|[^\s)]+)(\s+["'][^"']*["'])?\s*\)(\s*)$/;
const WIKI_VIDEO_LINE = /^(\s*)!\[\[([^\]]+)\]\](\s*)$/;

function videoAttr(tag: string, name: string): string | null {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
    if (!match) return null;
    return match[1] ?? match[2] ?? match[3] ?? null;
}

/** 解析单行视频嵌入；不是视频嵌入或位于围栏外返回 null。 */
export function parseVideoEmbedLine(rawLine: string): VideoEmbedSpec | null {
    const raw = String(rawLine ?? "");
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const md = MD_VIDEO_LINE.exec(raw);
    if (md) {
        const rawPath = (md[3] || "").replace(/^<|>$/g, "").trim();
        if (!isVideoEmbedPath(rawPath)) return null;
        const parsed = parseAltWidth(md[2] || "");
        return {
            kind: "markdown",
            path: rawPath,
            alt: parsed.alt,
            width: parsed.width,
            raw,
        };
    }

    const wiki = WIKI_VIDEO_LINE.exec(raw);
    if (wiki) {
        const parts = wiki[2]!.split("|");
        const rawPath = (parts[0] || "").trim();
        if (!isVideoEmbedPath(rawPath)) return null;
        let width: number | null = null;
        if (parts.length > 1 && /^\d+$/.test(parts[parts.length - 1]!.trim())) {
            width = normalizeVideoEmbedWidth(parts[parts.length - 1]);
        }
        return {
            kind: "wikilink",
            path: rawPath,
            alt: "",
            width,
            raw,
        };
    }

    if (/^<video\b/i.test(trimmed) && /<\/video>\s*$/i.test(trimmed)) {
        const src = videoAttr(trimmed, "src");
        if (!src || !isVideoEmbedPath(src)) return null;
        return {
            kind: "html",
            path: src,
            alt: "",
            width: normalizeVideoEmbedWidth(videoAttr(trimmed, "width")),
            raw,
        };
    }
    return null;
}

/** 改写单行视频嵌入的宽度，保留其余属性/标题/缩进。 */
export function rewriteVideoEmbedWidth(rawLine: string, rawWidth: unknown): string {
    const width = normalizeVideoEmbedWidth(rawWidth);
    if (width === null) return rawLine;
    const raw = String(rawLine ?? "");

    const md = MD_VIDEO_LINE.exec(raw);
    if (md && isVideoEmbedPath((md[3] || "").replace(/^<|>$/g, "").trim())) {
        const baseAlt = (md[2] || "").replace(/\s*\|\s*\d+\s*$/, "");
        return `${md[1]}![${baseAlt}|${width}](${md[3]}${md[4] || ""})${md[5]}`;
    }

    const wiki = WIKI_VIDEO_LINE.exec(raw);
    if (wiki && isVideoEmbedPath((wiki[2] || "").split("|")[0]!.trim())) {
        const target = (wiki[2] || "").split("|")[0]!.trim();
        return `${wiki[1]}![[${target}|${width}]]${wiki[3]}`;
    }

    if (/^(\s*)<video\b/i.test(raw) && /<\/video>\s*$/i.test(raw.trim())) {
        const openEnd = raw.indexOf(">");
        if (openEnd < 0) return raw;
        const openTag = raw.slice(0, openEnd + 1);
        if (!videoAttr(openTag, "src") || !isVideoEmbedPath(videoAttr(openTag, "src") || "")) return raw;
        const replaced = /\bwidth\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i.test(openTag)
            ? openTag.replace(/\bwidth\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `width="${width}"`)
            : openTag.replace(/\s*\/?>$/, (tail) => ` width="${width}"${tail.replace(/^\s+/, " ")}`);
        return replaced + raw.slice(openEnd + 1);
    }

    return raw;
}

/** 生成 Markdown 视频嵌入（用于录制保存后自动插入笔记）。 */
export function videoEmbedMarkdown(path: string, alt: string, rawWidth?: unknown): string {
    const width = normalizeVideoEmbedWidth(rawWidth);
    const safeAlt = String(alt ?? "").replace(/[\[\]\r\n]/g, "").replace(/\s*\|\s*\d+\s*$/, "") || "video";
    return `![${safeAlt}${width ? `|${width}` : ""}](${String(path ?? "").trim()})`;
}