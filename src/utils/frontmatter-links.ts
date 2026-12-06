// YAML frontmatter 里的 Markdown 链接(frontmatter-markdown-links 的最小版)。
// 只做展示与跳转:不重写 frontmatter,不解析整段 YAML。
import {dirname, joinPath, normalizePath} from "./path";
import {openExternalUrl} from "./link-mount";

export interface FrontmatterLink {
    label: string;
    target: string;
    kind: "external" | "protocol" | "file";
}

// 提取值里的 [label](target);跳过图片 ![alt](src)。
// 目标支持 <...> 包裹和可选的 "title" / 'title' 后缀。
export function extractFrontmatterLinks(value: string): FrontmatterLink[] {
    const out: FrontmatterLink[] = [];
    const re = /(!?)\[([^\]]*)\]\(([^)]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(String(value || "")))) {
        if (m[1] === "!") continue;
        let target = m[3].trim();
        if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
        target = target.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
        if (!target) continue;
        const kind: FrontmatterLink["kind"] = /^(?:https?:\/\/|mailto:)/i.test(target)
            ? "external"
            : /^[a-z][a-z0-9+.-]*:\/\//i.test(target)
                ? "protocol"
                : "file";
        out.push({label: m[2].trim() || target, target, kind});
    }
    return out;
}

// 相对路径按当前文件所在目录解析;带 #锚点 时跳转只用锚点前的文件部分。
export function resolveFrontmatterFile(currentPath: string, target: string): string {
    const clean = String(target || "").split("#")[0].trim();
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
    const path = resolveFrontmatterFile(currentPath, link.target);
    if (path) plugin?.openFile?.(path);
}
