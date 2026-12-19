// YAML frontmatter 里的链接解析与跳转(frontmatter-markdown-links 按功能实现)。
// 同时支持 [label](target) Markdown 链接与 [[目标|别名]] Wikilink；支持同一属性值内
// 多个链接、数组与 <...> 目标；只做展示/定位,不重写 frontmatter。
import {dirname, joinPath, normalizePath} from "./path";
import {openExternalUrl} from "./link-mount";

export interface FrontmatterLink {
    label: string;
    target: string;
    kind: "external" | "protocol" | "file";
    syntax?: "markdown" | "wikilink";
    /** 在原始属性值中的位置（parseFrontmatterLinks 返回） */
    start?: number;
    end?: number;
    raw?: string;
}

export interface FrontmatterLinkToken extends FrontmatterLink {
    start: number;
    end: number;
    raw: string;
    syntax: "markdown" | "wikilink";
}

function linkKind(target: string): FrontmatterLink["kind"] {
    if (/^(?:https?:\/\/|mailto:)/i.test(target)) return "external";
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return "protocol";
    return "file";
}

function cleanMarkdownTarget(raw: string): string {
    let target = String(raw || "").trim();
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
    target = target.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
    return target;
}

/** 解析属性值中的全部 Markdown 链接与 Wikilink，带原始偏移（跳过图片 ![alt](src) 与 ![[embed]]）。 */
export function parseFrontmatterLinks(value: string): FrontmatterLinkToken[] {
    const src = String(value || "");
    const out: FrontmatterLinkToken[] = [];
    // 交替匹配 [[wikilink]] 与 [text](href)；先匹配 Wikilink，避免 Markdown 规则吃掉内部方括号
    const re = /(!?)\[\[([^\]]+)\]\]|(!?)\[([^\]]*)\]\(([^)\n]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
        if (m[2] !== undefined) {
            if (m[1] === "!") continue;
            const inner = m[2];
            const pipe = inner.indexOf("|");
            const targetPart = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
            const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
            if (!targetPart) continue;
            out.push({
                label: alias || targetPart,
                target: targetPart,
                kind: "file",
                syntax: "wikilink",
                start: m.index,
                end: m.index + m[0].length,
                raw: m[0],
            });
            continue;
        }
        if (m[3] === "!") continue;
        const target = cleanMarkdownTarget(m[5]);
        if (!target) continue;
        out.push({
            label: (m[4] || "").trim() || target,
            target,
            kind: linkKind(target),
            syntax: "markdown",
            start: m.index,
            end: m.index + m[0].length,
            raw: m[0],
        });
    }
    return out;
}

// 提取值里的链接；兼容旧调用（只返回 label/target/kind 等字段）。
export function extractFrontmatterLinks(value: string): FrontmatterLink[] {
    return parseFrontmatterLinks(value);
}

/** Markdown 链接里常见的 %20/%E4%B8%AD 等转义在打开文件前还原成真实路径。 */
export function normalizeFrontmatterLinkTarget(target: string): string {
    const raw = String(target || "").trim();
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw.replace(/%20/gi, " ");
    }
}

// 相对路径按当前文件所在目录解析;带 #锚点 时跳转只用锚点前的文件部分。
export function resolveFrontmatterFile(currentPath: string, target: string): string {
    const clean = String(target || "").split("#")[0].trim().replace(/%20/gi, " ");
    if (!clean) return "";
    let path = clean;
    if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) {
        path = joinPath(dirname(currentPath), path);
    }
    // 折叠 . 与 ..,避免 /data/a/../b.md 这种路径直接交给内核
    const abs = path.startsWith("/");
    const parts: string[] = [];
    for (const part of path.replace(/\\/g, "/").split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
            parts.pop();
            continue;
        }
        parts.push(part);
    }
    return normalizePath((abs ? "/" : "") + parts.join("/"));
}

export function openFrontmatterLink(plugin: any, currentPath: string, link: FrontmatterLink): void {
    if (link.kind === "external") {
        openExternalUrl(link.target);
        return;
    }
    if (link.kind === "protocol") {
        window.open(link.target, "_blank");
        return;
    }
    // 复用编辑器统一的链接解析：支持短名/相对路径/库根路径与 #标题锚点；
    // 解析失败时回退为直接打开规范化路径。
    const raw = link.kind === "file" ? normalizeFrontmatterLinkTarget(link.target) : String(link.target || "").trim();
    if (raw && plugin) {
        const fallback = resolveFrontmatterFile(currentPath, raw);
        try {
            import("./wikilink").then(({openLinkFromEditor}) => {
                void openLinkFromEditor(plugin, currentPath, raw).catch(() => {
                    if (fallback) plugin.openFile?.(fallback);
                });
            }).catch(() => {
                if (fallback) plugin.openFile?.(fallback);
            });
            return;
        } catch {
            // 继续走同步回退
        }
    }
    const path = resolveFrontmatterFile(currentPath, link.target);
    if (path) plugin?.openFile?.(path);
}