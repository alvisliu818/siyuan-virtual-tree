// PDF 标注与引用中心（合并 obsidian-my-obsidian 的 pdf-plus / pdf-studio）。
// 不改动 Chromium 原生 PDF 阅读器，只做能落地的部分：
// 解析 Markdown 里的 PDF 页链接/选区引用，按 PDF 聚合、生成引用、导出报告。
import {readTextFile} from "../api/file";
import {basename, dirname, joinPath, normalizePath} from "./path";
import {listMarkdownFiles, listMarkdownInFolder, type MarkdownFileInfo} from "./markdown-files";

export type PdfAnnotationKind = "highlight" | "underline" | "note" | "link";
export type PdfCitationFormat = "link" | "quote" | "callout";

export const PDF_CITATION_FORMATS: {id: PdfCitationFormat; label: string}[] = [
    {id: "link", label: "引用链接"},
    {id: "quote", label: "Markdown 引用块"},
    {id: "callout", label: "Callout 高亮块"},
];

export function normalizePdfCitationFormat(raw: any): PdfCitationFormat {
    return raw === "quote" || raw === "callout" ? raw : "link";
}

export interface PdfLinkRef {
    /** 引用来源 Markdown 路径 */
    sourcePath: string;
    line: number;
    /** 链接里写的 PDF 目标（原始字符串） */
    target: string;
    page: number;
    selection: string;
    color: string;
    /** 显示文本 / 批注文字 */
    text: string;
    kind: PdfAnnotationKind;
    raw: string;
}

export interface PdfLinkGroup {
    target: string;
    refs: PdfLinkRef[];
}

export interface PdfLinkParseOptions {
    sourcePath?: string;
    /** 是否解析 `![[paper.pdf]]` 嵌入写法，默认 true。 */
    includeEmbeds?: boolean;
}

const PDF_LINK_RE = /(!?)\[\[([^\]|#]+\.pdf)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/gi;
const MD_PDF_LINK_RE = /\[([^\]]*)\]\(([^)\s]+\.pdf(?:#[^)\s]*)?)\)/gi;

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function parsePdfFragment(fragment: string): {page: number; selection: string; color: string; kind: PdfAnnotationKind} {
    const raw = String(fragment || "").replace(/^#/, "");
    const params = new URLSearchParams();
    for (const part of raw.split(/[&;]/)) {
        if (!part) continue;
        const idx = part.indexOf("=");
        if (idx < 0) {
            if (/^\d+$/.test(part)) params.set("page", part);
            continue;
        }
        const key = part.slice(0, idx);
        const value = part.slice(idx + 1);
        params.set(key, value);
    }
    const pageRaw = params.get("page") || params.get("p") || "";
    const page = Math.max(1, parseInt(pageRaw, 10) || 1);
    let selection = safeDecode(params.get("selection") || params.get("sel") || params.get("quote") || "");
    if (!selection && raw && !raw.includes("=")) selection = safeDecode(raw);
    const color = safeDecode(params.get("color") || params.get("colour") || "").toLowerCase();
    const kindRaw = (params.get("kind") || params.get("type") || "").toLowerCase();
    let kind: PdfAnnotationKind = "link";
    if (kindRaw === "note" || kindRaw === "underline" || kindRaw === "highlight" || kindRaw === "link") {
        kind = kindRaw;
    } else if (params.has("note") || params.has("annot") || params.has("comment")) {
        kind = "note";
    } else if (selection || /yellow|green|blue|pink|red|purple|orange/.test(color)) {
        kind = "highlight";
    }
    return {page, selection, color, kind};
}

function extractComment(fragment: string): string {
    const raw = String(fragment || "").replace(/^#/, "");
    for (const part of raw.split(/[&;]/)) {
        const idx = part.indexOf("=");
        if (idx < 0) continue;
        const key = part.slice(0, idx).toLowerCase();
        if (key === "note" || key === "annot" || key === "comment") return safeDecode(part.slice(idx + 1));
    }
    return "";
}

export function parsePdfLinksFromMarkdown(content: string, options: PdfLinkParseOptions = {}): PdfLinkRef[] {
    const sourcePath = options.sourcePath || "";
    const lines = String(content ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out: PdfLinkRef[] = [];
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fm) {
            if (fence === null) fence = fm[1][0];
            else if (fence === fm[1][0]) fence = null;
            continue;
        }
        if (fence !== null) continue;

        PDF_LINK_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = PDF_LINK_RE.exec(line))) {
            const embed = m[1] === "!";
            if (embed && options.includeEmbeds === false) continue;
            const target = m[2].trim();
            const fragment = m[3] || "";
            const alias = (m[4] || "").trim();
            const parsed = parsePdfFragment(fragment);
            const comment = extractComment(fragment);
            const selection = parsed.selection || alias;
            const text = comment || selection || alias || target;
            out.push({
                sourcePath,
                line: i + 1,
                target,
                page: parsed.page,
                selection,
                color: parsed.color,
                text,
                kind: embed ? "highlight" : parsed.kind,
                raw: m[0],
            });
        }

        MD_PDF_LINK_RE.lastIndex = 0;
        while ((m = MD_PDF_LINK_RE.exec(line))) {
            const alias = (m[1] || "").trim();
            const href = m[2] || "";
            const hash = href.indexOf("#");
            const target = hash >= 0 ? href.slice(0, hash) : href;
            const fragment = hash >= 0 ? href.slice(hash) : "";
            if (!/\.pdf$/i.test(target)) continue;
            const parsed = parsePdfFragment(fragment);
            const comment = extractComment(fragment);
            const selection = parsed.selection || alias;
            out.push({
                sourcePath,
                line: i + 1,
                target,
                page: parsed.page,
                selection,
                color: parsed.color,
                text: comment || selection || alias || basename(target),
                kind: parsed.kind,
                raw: m[0],
            });
        }
    }
    return out;
}

export interface BuildPdfLinkOptions {
    page: number;
    selection?: string;
    comment?: string;
    color?: string;
    kind?: PdfAnnotationKind;
    alias?: string;
}

export function buildPdfLink(target: string, options: BuildPdfLinkOptions): string {
    const cleanTarget = String(target || "").trim().replace(/\\/g, "/");
    const params: string[] = [`page=${Math.max(1, Math.floor(options.page || 1))}`];
    if (options.selection?.trim()) params.push(`selection=${encodeURIComponent(options.selection.trim())}`);
    if (options.comment?.trim()) params.push(`note=${encodeURIComponent(options.comment.trim())}`);
    if (options.color?.trim()) params.push(`color=${encodeURIComponent(options.color.trim())}`);
    if (options.kind && options.kind !== "link") params.push(`kind=${options.kind}`);
    const aliasSource = options.alias?.trim() || options.selection?.trim() || options.comment?.trim() || `第 ${Math.max(1, Math.floor(options.page || 1))} 页`;
    const alias = aliasSource.replace(/\|/g, "｜").replace(/\]/g, "）").replace(/\r?\n/g, " ").slice(0, 160);
    return `[[${cleanTarget}#${params.join("&")}|${alias}]]`;
}

/** 按 Obsidian PDF++ / pdf-studio 的三种选区引用格式生成 Markdown。 */
export function buildPdfCitation(target: string, options: BuildPdfLinkOptions & {format?: PdfCitationFormat}): string {
    const format = normalizePdfCitationFormat(options.format);
    const link = buildPdfLink(target, options);
    if (format === "link") return link;
    const page = Math.max(1, Math.floor(options.page || 1));
    const selection = String(options.selection || options.comment || options.alias || "").trim();
    const quoted = selection
        ? selection.split(/\r?\n/).map(line => `> ${line}`).join("\n")
        : "";
    if (format === "quote") {
        return quoted ? `${quoted}\n>\n> — ${link}` : `> ${link}`;
    }
    const name = basename(String(target || "").trim()) || String(target || "PDF");
    const body = quoted || "> ";
    return `> [!quote] ${name} · 第 ${page} 页\n${body}\n> ${link}`;
}

export function groupPdfLinks(refs: PdfLinkRef[]): PdfLinkGroup[] {
    const map = new Map<string, PdfLinkRef[]>();
    for (const ref of refs) {
        const key = normalizePath(ref.target) || ref.target;
        const list = map.get(key) || [];
        list.push(ref);
        map.set(key, list);
    }
    return Array.from(map.entries())
        .map(([target, list]) => ({
            target,
            refs: list.slice().sort((a, b) => a.page - b.page || a.sourcePath.localeCompare(b.sourcePath) || a.line - b.line),
        }))
        .sort((a, b) => b.refs.length - a.refs.length || a.target.localeCompare(b.target));
}

export function buildPdfAnnotationReport(groups: PdfLinkGroup[], title = "PDF 引用与批注报告"): string {
    const lines: string[] = [`# ${title}`, "", `> 导出时间：${new Date().toLocaleString("zh-CN", {hour12: false})}`, ""];
    if (!groups.length) {
        lines.push("（还没有 PDF 引用或批注）");
        return `${lines.join("\n")}\n`;
    }
    for (const group of groups) {
        lines.push(`## ${basename(group.target)}`, "", `- 文件：\`${group.target}\``, `- 引用数：${group.refs.length}`, "");
        for (const ref of group.refs) {
            const color = ref.color ? ` · 颜色：${ref.color}` : "";
            const kindLabel = ref.kind === "highlight" ? "高亮" : ref.kind === "underline" ? "下划线" : ref.kind === "note" ? "批注" : "链接";
            lines.push(`- **第 ${ref.page} 页**（${kindLabel}${color}）${ref.text ? `：${ref.text}` : ""}`);
            if (ref.sourcePath) lines.push(`  - 来源：[[${ref.sourcePath.replace(/\.md$/i, "")}]] 第 ${ref.line} 行`);
        }
        lines.push("");
    }
    return `${lines.join("\n").trim()}\n`;
}

export function resolvePdfPath(sourcePath: string, target: string): string {
    const clean = String(target || "").trim().replace(/\\/g, "/");
    if (!clean) return "";
    if (clean.startsWith("/")) return normalizePath(clean);
    const baseDir = dirname(sourcePath || "");
    return normalizePath(baseDir && baseDir !== "." ? joinPath(baseDir, clean) : clean);
}

export interface PdfScanResult {
    groups: PdfLinkGroup[];
    totalLinks: number;
    scannedFiles: number;
    truncated: boolean;
}

export async function scanPdfLinks(scope: {type: "folder" | "vault" | "file"; path?: string}, opts: {maxFiles?: number; maxAnnotations?: number; includeEmbeds?: boolean; onProgress?: (done: number, total: number) => void} = {}): Promise<PdfScanResult> {
    const maxFiles = opts.maxFiles ?? 300;
    const maxAnnotations = Math.max(100, Math.min(50000, Math.round(Number(opts.maxAnnotations) || 5000)));
    let files: MarkdownFileInfo[] = [];
    if (scope.type === "file" && scope.path) {
        files = [{path: normalizePath(scope.path), name: basename(scope.path), size: 0, updated: ""}];
    } else if (scope.type === "folder" && scope.path) {
        files = await listMarkdownInFolder(scope.path, maxFiles);
    } else {
        files = await listMarkdownFiles({maxFiles});
    }
    const refs: PdfLinkRef[] = [];
    let done = 0;
    let capped = false;
    for (let i = 0; i < files.length && !capped; i += 8) {
        const chunk = files.slice(i, i + 8);
        const contents = await Promise.all(chunk.map(async file => {
            try {
                return await readTextFile(file.path);
            } catch {
                return "";
            }
        }));
        chunk.forEach((file, idx) => {
            if (capped || !contents[idx]) return;
            const parsed = parsePdfLinksFromMarkdown(contents[idx], {sourcePath: file.path, includeEmbeds: opts.includeEmbeds});
            if (!parsed.length) return;
            const remain = maxAnnotations - refs.length;
            if (parsed.length >= remain) {
                refs.push(...parsed.slice(0, remain));
                capped = true;
            } else {
                refs.push(...parsed);
            }
        });
        done = Math.min(files.length, i + chunk.length);
        opts.onProgress?.(done, files.length);
    }
    return {
        groups: groupPdfLinks(refs),
        totalLinks: refs.length,
        scannedFiles: done,
        truncated: files.length >= maxFiles || capped,
    };
}

export function normalizePdfTargetForDisplay(target: string): string {
    return normalizePath(target) || target;
}