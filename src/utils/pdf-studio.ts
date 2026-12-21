// PDF 标注与引用中心（合并 obsidian-my-obsidian 的 pdf-plus / pdf-studio）。
// 不改动 Chromium 原生 PDF 阅读器，只做能落地的部分：
// 解析 Markdown 里的 PDF 页链接/选区引用，按 PDF 聚合、生成引用、导出报告。
import {readTextFile} from "../api/file";
import {basename, dirname, joinPath, normalizePath} from "./path";
import {listMarkdownFiles, listMarkdownInFolder, type MarkdownFileInfo} from "./markdown-files";
import {hexToRgb, rgbToHex, type PdfAnnotation} from "./pdf-annotations";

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
    /** PDF++ display-text-format = none：链接不写 `|别名`。 */
    noAlias?: boolean;
}

export function buildPdfLink(target: string, options: BuildPdfLinkOptions): string {
    const cleanTarget = String(target || "").trim().replace(/\\/g, "/");
    const params: string[] = [`page=${Math.max(1, Math.floor(options.page || 1))}`];
    if (options.selection?.trim()) params.push(`selection=${encodeURIComponent(options.selection.trim())}`);
    if (options.comment?.trim()) params.push(`note=${encodeURIComponent(options.comment.trim())}`);
    if (options.color?.trim()) params.push(`color=${encodeURIComponent(options.color.trim())}`);
    if (options.kind && options.kind !== "link") params.push(`kind=${options.kind}`);
    const base = `[[${cleanTarget}#${params.join("&")}]]`;
    if (options.noAlias) return base;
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

// ============================================================================
// 学术引用（合并 office-suite domain/pdf/models/citation.ts 的 CitationBuilder）
// ============================================================================

export type PdfAcademicCitationStyle = "markdown" | "apa" | "mla" | "chicago" | "bibtex";

export interface PdfCitationMetadata {
    title?: string;
    author?: string;
    year?: string | number;
    publisher?: string;
    pdfFileName: string;
    pageNumber: number;
    quotedText?: string;
    annotationId?: string;
}

export interface PdfAcademicCitationStyleInfo {
    id: PdfAcademicCitationStyle;
    label: string;
    description: string;
}

export const PDF_ACADEMIC_CITATION_STYLES: PdfAcademicCitationStyleInfo[] = [
    {id: "apa", label: "APA 7th Edition", description: "Author (Year). *Title* (p. N)."},
    {id: "mla", label: "MLA 9th Edition", description: "Author. \"Title.\" Year, p. N."},
    {id: "chicago", label: "Chicago 17th (Author-Date)", description: "Author. Year. \"Title\", p. N."},
    {id: "bibtex", label: "BibTeX", description: "@misc{authorYear_pN, ...}"},
    {id: "markdown", label: "Obsidian Markdown Quote", description: "> \"quote\" + 页深链接"},
];

export function normalizePdfAcademicCitationStyle(raw: any): PdfAcademicCitationStyle {
    return raw === "markdown" || raw === "mla" || raw === "chicago" || raw === "bibtex" || raw === "apa"
        ? raw
        : "markdown";
}

/** 生成 Obsidian 页/标注深链接：[[file.pdf#page=3&annot=id|display]] */
export function buildPdfDeepLink(metadata: PdfCitationMetadata, customDisplayText?: string): string {
    const file = String(metadata.pdfFileName || "").trim().replace(/\\/g, "/");
    const page = Math.max(1, Math.floor(Number(metadata.pageNumber) || 1));
    const pageParam = `page=${page}`;
    const annotParam = metadata.annotationId ? `&annot=${metadata.annotationId}` : "";
    const displaySource = customDisplayText || `${metadata.title || file}, p. ${page}`;
    const display = displaySource.replace(/\|/g, "｜").replace(/\]/g, "）").replace(/\r?\n/g, " ");
    return `[[${file}#${pageParam}${annotParam}|${display}]]`;
}

/** Markdown 引用块 + 深链接，与 CitationBuilder.buildMarkdownQuote 对齐。 */
export function buildPdfMarkdownQuote(metadata: PdfCitationMetadata): string {
    const quote = metadata.quotedText ? metadata.quotedText.trim() : "";
    const link = buildPdfDeepLink(metadata);
    if (!quote) return link;
    return `> "${quote}"\n> — ${link}`;
}

export function buildPdfApaCitation(metadata: PdfCitationMetadata): string {
    const author = metadata.author || "Unknown Author";
    const year = metadata.year ? `(${metadata.year})` : "(n.d.)";
    const title = metadata.title ? `*${metadata.title}*` : `*${metadata.pdfFileName}*`;
    const page = `p. ${Math.max(1, Math.floor(Number(metadata.pageNumber) || 1))}`;
    return `${author} ${year}. ${title} (${page}).`;
}

export function buildPdfMlaCitation(metadata: PdfCitationMetadata): string {
    const author = metadata.author ? `${metadata.author}. ` : "";
    const title = metadata.title ? `"${metadata.title}." ` : `"${metadata.pdfFileName}." `;
    const year = metadata.year ? `${metadata.year}, ` : "";
    const page = `p. ${Math.max(1, Math.floor(Number(metadata.pageNumber) || 1))}.`;
    return `${author}${title}${year}${page}`;
}

export function buildPdfChicagoCitation(metadata: PdfCitationMetadata): string {
    const author = metadata.author || "Unknown Author";
    const year = metadata.year || "n.d.";
    const title = metadata.title ? `"${metadata.title}"` : `"${metadata.pdfFileName}"`;
    return `${author}. ${year}. ${title}, p. ${Math.max(1, Math.floor(Number(metadata.pageNumber) || 1))}.`;
}

export function buildPdfBibtexCitation(metadata: PdfCitationMetadata): string {
    const page = Math.max(1, Math.floor(Number(metadata.pageNumber) || 1));
    const key = (metadata.author ? metadata.author.split(" ")[0].toLowerCase() : "pdf")
        + (metadata.year || new Date().getFullYear())
        + `_p${page}`;
    const author = metadata.author || "Unknown";
    const title = metadata.title || String(metadata.pdfFileName || "").replace(/\.pdf$/i, "");
    const year = metadata.year || new Date().getFullYear();
    return `@misc{${key},\n`
        + `  author = {${author}},\n`
        + `  title = {${title}},\n`
        + `  year = {${year}},\n`
        + `  note = {Page ${page}}\n`
        + `}`;
}

export function buildPdfAcademicCitation(style: PdfAcademicCitationStyle, metadata: PdfCitationMetadata): string {
    switch (normalizePdfAcademicCitationStyle(style)) {
        case "apa": return buildPdfApaCitation(metadata);
        case "mla": return buildPdfMlaCitation(metadata);
        case "chicago": return buildPdfChicagoCitation(metadata);
        case "bibtex": return buildPdfBibtexCitation(metadata);
        case "markdown":
        default:
            return buildPdfMarkdownQuote(metadata);
    }
}

export function buildPdfCitationOptions(metadata: PdfCitationMetadata): {style: PdfAcademicCitationStyle; label: string; description: string; text: string}[] {
    return PDF_ACADEMIC_CITATION_STYLES.map(info => ({
        style: info.id,
        label: info.label,
        description: info.description,
        text: buildPdfAcademicCitation(info.id, metadata),
    }));
}

// ============================================================================
// 配色方案与语义标签（合并 office-suite domain/pdf/models/pdf-color-scheme.ts）
// ============================================================================

export interface PdfTaggedColor {
    id: string;
    hex: string;
    name: string;
    tag: string;
    rgb: [number, number, number];
}

export interface PdfColorSchemeProfile {
    id: string;
    name: string;
    description?: string;
    colors: PdfTaggedColor[];
    isBuiltIn?: boolean;
    modifiedAt?: number;
}

export const ZOTERO_HEX_PALETTE = {
    yellow: "#ffd400",
    red: "#ff6666",
    green: "#5fb236",
    blue: "#2ea8e5",
    purple: "#a28ae5",
    magenta: "#e56eee",
    orange: "#f19837",
    gray: "#aaaaaa",
} as const;

function taggedColors(entries: {id: string; name: string; tag: string}[]): PdfTaggedColor[] {
    const palette: Record<string, string> = ZOTERO_HEX_PALETTE;
    return entries.map(entry => {
        const hex = palette[entry.id] || "#aaaaaa";
        return {id: entry.id, hex, name: entry.name, tag: entry.tag, rgb: hexToRgb(hex)};
    });
}

export const ZOTERO_DEFAULT_PROFILE: PdfColorSchemeProfile = {
    id: "zotero-default",
    name: "Zotero Standard",
    description: "Zotero 标准配色与通用学术语义标签",
    isBuiltIn: true,
    colors: taggedColors([
        {id: "green", name: "Green", tag: "New Info"},
        {id: "red", name: "Red", tag: "Important Points"},
        {id: "yellow", name: "Yellow", tag: "Processes"},
        {id: "blue", name: "Blue", tag: "Definitions & Questions"},
        {id: "purple", name: "Purple", tag: "Theories & Claims"},
        {id: "magenta", name: "Magenta", tag: "Methodology & Proofs"},
        {id: "orange", name: "Orange", tag: "Caveats & Objections"},
        {id: "gray", name: "Gray", tag: "References & Context"},
    ]),
};

export const ACADEMIC_RESEARCH_PROFILE: PdfColorSchemeProfile = {
    id: "academic-research",
    name: "Academic Research",
    description: "适合文献综述、实验分析与论文写作",
    isBuiltIn: true,
    colors: taggedColors([
        {id: "red", name: "Red", tag: "Core Thesis / Claim"},
        {id: "green", name: "Green", tag: "Key Evidence / Finding"},
        {id: "yellow", name: "Yellow", tag: "Methodology & Setup"},
        {id: "blue", name: "Blue", tag: "Related Literature"},
        {id: "purple", name: "Purple", tag: "Theoretical Framework"},
        {id: "orange", name: "Orange", tag: "Limitation / Counterargument"},
        {id: "magenta", name: "Magenta", tag: "Novel Contribution"},
        {id: "gray", name: "Gray", tag: "Future Work & Citation"},
    ]),
};

export const LITERATURE_REVIEW_PROFILE: PdfColorSchemeProfile = {
    id: "literature-review",
    name: "Literature & Book Review",
    description: "适合小说、散文与人文文本精读",
    isBuiltIn: true,
    colors: taggedColors([
        {id: "yellow", name: "Yellow", tag: "Memorable Quote"},
        {id: "green", name: "Green", tag: "Theme & Symbolism"},
        {id: "red", name: "Red", tag: "Plot Climax & Conflict"},
        {id: "blue", name: "Blue", tag: "Character Development"},
        {id: "purple", name: "Purple", tag: "Historical Context"},
        {id: "orange", name: "Orange", tag: "Author Tone & Voice"},
        {id: "magenta", name: "Magenta", tag: "Rhetoric & Style"},
        {id: "gray", name: "Gray", tag: "Personal Reflection"},
    ]),
};

export const LEGAL_ANALYSIS_PROFILE: PdfColorSchemeProfile = {
    id: "legal-analysis",
    name: "Legal & Case Brief",
    description: "适合判例法、法规与法学案例摘要",
    isBuiltIn: true,
    colors: taggedColors([
        {id: "red", name: "Red", tag: "Holding / Court Ruling"},
        {id: "green", name: "Green", tag: "Legal Rule & Statute"},
        {id: "yellow", name: "Yellow", tag: "Procedural History"},
        {id: "blue", name: "Blue", tag: "Material Facts"},
        {id: "purple", name: "Purple", tag: "Ratio Decidendi"},
        {id: "orange", name: "Orange", tag: "Dissenting Opinion"},
        {id: "magenta", name: "Magenta", tag: "Statutory Interpretation"},
        {id: "gray", name: "Gray", tag: "Precedent & Citations"},
    ]),
};

export const BUILT_IN_PDF_COLOR_PROFILES: PdfColorSchemeProfile[] = [
    ZOTERO_DEFAULT_PROFILE,
    ACADEMIC_RESEARCH_PROFILE,
    LITERATURE_REVIEW_PROFILE,
    LEGAL_ANALYSIS_PROFILE,
];

/** 规范化为小写 #rrggbb */
export function normalizeHexColor(hex: string): string {
    if (!hex) return "#ffd400";
    let clean = String(hex).trim().toLowerCase();
    if (!clean.startsWith("#")) clean = `#${clean}`;
    if (/^#[0-9a-f]{3}$/.test(clean)) {
        clean = `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`;
    }
    return /^#[0-9a-f]{6}$/.test(clean) ? clean : "#ffd400";
}

export function pdfColorDistance(c1: [number, number, number], c2: [number, number, number]): number {
    const dr = (c1[0] ?? 0) - (c2[0] ?? 0);
    const dg = (c1[1] ?? 0) - (c2[1] ?? 0);
    const db = (c1[2] ?? 0) - (c2[2] ?? 0);
    return Math.sqrt(dr * dr + dg * dg + db * db);
}

/** 按十六进制或 RGB 精确/近似匹配语义标签（阈值 0.15） */
export function findTagForColor(
    scheme: PdfColorSchemeProfile | undefined | null,
    color: [number, number, number] | string | undefined | null,
): PdfTaggedColor | undefined {
    if (!scheme || !scheme.colors?.length || color === undefined || color === null) return undefined;
    let targetHex: string;
    let targetRgb: [number, number, number];
    if (typeof color === "string") {
        targetHex = normalizeHexColor(color);
        targetRgb = hexToRgb(targetHex);
    } else {
        targetHex = normalizeHexColor(rgbToHex(color));
        targetRgb = color;
    }
    for (const item of scheme.colors) {
        if (normalizeHexColor(item.hex) === targetHex) return item;
    }
    let best: PdfTaggedColor | undefined;
    let minDistance = 0.15;
    for (const item of scheme.colors) {
        const itemRgb = item.rgb || hexToRgb(item.hex);
        const distance = pdfColorDistance(targetRgb, itemRgb);
        if (distance < minDistance) {
            minDistance = distance;
            best = item;
        }
    }
    return best;
}

export function clonePdfColorProfile(profile: PdfColorSchemeProfile, newId?: string, newName?: string): PdfColorSchemeProfile {
    return {
        id: newId || `profile_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: newName || `${profile.name} (Copy)`,
        description: profile.description,
        isBuiltIn: false,
        modifiedAt: Date.now(),
        colors: (profile.colors || []).map(color => ({
            id: color.id,
            hex: normalizeHexColor(color.hex),
            name: color.name,
            tag: color.tag,
            rgb: color.rgb ? [color.rgb[0], color.rgb[1], color.rgb[2]] : hexToRgb(color.hex),
        })),
    };
}

/** 校验并规范化来自 localStorage 的方案对象；无有效颜色时回退 Zotero 默认。 */
export function ensureValidPdfColorProfile(raw: any, fallbackId = "zotero-default"): PdfColorSchemeProfile {
    if (!raw || typeof raw !== "object") return clonePdfColorProfile(ZOTERO_DEFAULT_PROFILE, fallbackId);
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "Custom Color Scheme";
    const description = typeof raw.description === "string" ? raw.description : undefined;
    const isBuiltIn = Boolean(raw.isBuiltIn);
    const modifiedAt = typeof raw.modifiedAt === "number" ? raw.modifiedAt : Date.now();
    const colors: PdfTaggedColor[] = [];
    if (Array.isArray(raw.colors)) {
        for (const color of raw.colors) {
            if (!color || typeof color !== "object" || typeof color.hex !== "string") continue;
            const hex = normalizeHexColor(color.hex);
            colors.push({
                id: typeof color.id === "string" && color.id.trim() ? color.id.trim() : hex.replace("#", ""),
                hex,
                name: typeof color.name === "string" && color.name.trim() ? color.name.trim() : "Color",
                tag: typeof color.tag === "string" ? color.tag.trim() : "",
                rgb: Array.isArray(color.rgb) && color.rgb.length === 3
                    ? [Number(color.rgb[0]) || 0, Number(color.rgb[1]) || 0, Number(color.rgb[2]) || 0]
                    : hexToRgb(hex),
            });
        }
    }
    if (!colors.length) return clonePdfColorProfile(ZOTERO_DEFAULT_PROFILE, id, name);
    return {id, name, description, isBuiltIn, modifiedAt, colors};
}

export function buildPdfTaggedColor(hex: string, name = "Color", tag = "", id?: string): PdfTaggedColor {
    const cleanHex = normalizeHexColor(hex);
    return {
        id: id || `custom_${cleanHex.replace("#", "")}_${Date.now().toString(36)}`,
        hex: cleanHex,
        name: name.trim() || "Color",
        tag: tag.trim(),
        rgb: hexToRgb(cleanHex),
    };
}

// ============================================================================
// 标注导出为 Markdown 笔记（合并 office-suite CitationService.exportAnnotationsToMarkdown）
// ============================================================================

export interface BuildPdfAnnotationsMarkdownOptions {
    pdfFileName: string;
    docTitle?: string;
    annotations: PdfAnnotation[];
    totalPages: number;
    colorScheme?: PdfColorSchemeProfile;
}

export function buildPdfAnnotationsMarkdown(options: BuildPdfAnnotationsMarkdownOptions): string {
    const {pdfFileName, docTitle, annotations, totalPages, colorScheme} = options;
    const title = docTitle || String(pdfFileName || "").replace(/\.pdf$/i, "");
    const dateStr = new Date().toISOString().split("T")[0];
    const lines: string[] = [
        "---",
        `title: "Annotations: ${title}"`,
        `source: "[[${pdfFileName}]]"`,
        `date: ${dateStr}`,
        `total_annotations: ${annotations.length}`,
        `color_scheme: "${colorScheme?.name || "Default"}"`,
        "tags:",
        "  - pdf-annotations",
        "---",
        "",
        `# Annotations for [[${pdfFileName}|${title}]]`,
        "",
        `*Generated on ${new Date().toLocaleString()} — ${annotations.length} annotation(s) across ${totalPages} page(s).*`,
        "",
    ];
    if (colorScheme?.colors?.length) {
        lines.push(`### Color Scheme: ${colorScheme.name}`);
        lines.push("| Color | Name | Tag / Meaning |");
        lines.push("| :---: | :--- | :--- |");
        for (const col of colorScheme.colors) {
            lines.push(`| <span style="color:${col.hex}">■</span> | **${col.name}** | \`${col.tag || "Untagged"}\` |`);
        }
        lines.push("");
    }
    lines.push("---", "");
    if (!annotations.length) {
        lines.push("*No annotations found in this document.*");
        return `${lines.join("\n")}\n`;
    }
    const pageMap = new Map<number, PdfAnnotation[]>();
    for (const annot of annotations) {
        const pageNum = Math.max(1, (annot.pageIndex || 0) + 1);
        const list = pageMap.get(pageNum) || [];
        list.push(annot);
        pageMap.set(pageNum, list);
    }
    const sortedPages = Array.from(pageMap.keys()).sort((a, b) => a - b);
    if (sortedPages.length > 1) {
        lines.push(`**Jump to:** ${sortedPages.map(p => `[[#Page ${p}|Page ${p}]]`).join(" • ")}`);
        lines.push("");
    }
    for (const pageNum of sortedPages) {
        lines.push(`## Page ${pageNum}`, "");
        for (const annot of pageMap.get(pageNum) || []) {
            const link = buildPdfDeepLink({pdfFileName, title, pageNumber: pageNum, annotationId: annot.id}, `Page ${pageNum}`);
            const taggedColor = colorScheme ? findTagForColor(colorScheme, annot.color) : undefined;
            const tagLabel = taggedColor?.tag ? ` [${taggedColor.tag}]` : "";
            const contents = String(annot.contents || "").trim();
            const quote = String(annot.highlightedText || ((annot.type === "highlight" || annot.type === "underline") ? annot.contents : "") || "").trim();
            const comment = annot.highlightedText ? contents : ((annot.type === "highlight" || annot.type === "underline") ? "" : contents);
            const pushTag = () => {
                if (!taggedColor?.tag) return;
                lines.push(`> **Tag:** \`${taggedColor.tag}\` (${taggedColor.name})`);
                lines.push("> ");
            };
            if (annot.type === "highlight" || annot.type === "underline") {
                const kindLabel = annot.type === "highlight" ? "Highlight" : "Underline";
                lines.push(`> [!quote] ${kindLabel}${tagLabel} (${link})`);
                pushTag();
                if (quote) lines.push(`> "${quote}"`);
                if (comment) lines.push(`> **Note:** ${comment}`);
                lines.push("");
            } else if (annot.type === "note") {
                lines.push(`> [!note] Sticky Note${tagLabel} (${link})`);
                pushTag();
                lines.push(`> **Author:** ${annot.author || "User"}`);
                if (annot.highlightedText && annot.highlightedText !== contents) lines.push(`> **Quote:** "${annot.highlightedText}"`);
                if (contents) {
                    lines.push("> ", `> ${contents}`);
                }
                if (annot.linkedNote) lines.push(`> **Linked note:** [[${annot.linkedNote}|${annot.linkedNote.split("/").pop() || annot.linkedNote}]]`);
                lines.push("");
            } else if (annot.type === "freetext") {
                lines.push(`> [!example] Text Box${tagLabel} (${link})`);
                if (taggedColor?.tag) lines.push(`> **Tag:** \`${taggedColor.tag}\``);
                if (contents) lines.push(`> "${contents}"`);
                if (annot.linkedNote) lines.push(`> **Linked note:** [[${annot.linkedNote}|${annot.linkedNote.split("/").pop() || annot.linkedNote}]]`);
                lines.push("");
            } else if (annot.type === "ink") {
                lines.push(`- ✏️ **Drawing${tagLabel}** on ${link}`);
                if (taggedColor?.tag) lines.push(`  - Tag: \`${taggedColor.tag}\``);
                if (contents) lines.push(`  - Note: ${contents}`);
                if (annot.linkedNote) lines.push(`  - Linked note: [[${annot.linkedNote}|${annot.linkedNote.split("/").pop() || annot.linkedNote}]]`);
                lines.push("");
            } else {
                lines.push(`- 🔷 **${String(annot.type).toUpperCase()} Shape${tagLabel}** on ${link}`);
                if (taggedColor?.tag) lines.push(`  - Tag: \`${taggedColor.tag}\``);
                if (contents) lines.push(`  - Note: ${contents}`);
                if (annot.linkedNote) lines.push(`  - Linked note: [[${annot.linkedNote}|${annot.linkedNote.split("/").pop() || annot.linkedNote}]]`);
                lines.push("");
            }
        }
    }
    return lines.join("\n");
}