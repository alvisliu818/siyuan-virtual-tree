// 附件元数据笔记(obsidian attachment-manager 的 sidecar 库能力，用思源对接)
//
// 为图片/PDF/Office/音视频生成侧车 Markdown 笔记：YAML 里记录原文件、标题、
// 作者/主题、标签、类型、体积、时间、EXIF/PDF 元数据；支持原文件旁边或专门
// 文件夹（可镜像子目录）、文件名模板/正文模板、批量回填、未链接附件补建、
// 当前文件创建与 Markdown 索引重建。不修改原附件。
import {showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {querySQL, readDir, readTextFile, mkdir, writeFile} from "../api/file";
import {basename, dirname, extname, isSiyuanPath, joinPath} from "../utils/path";
import {toSystemPath} from "../utils/system-path";
import {getOfficeKind, getMediaKind, isImageFile} from "../constants";
import {readImageMetadata} from "../utils/image-metadata";
import {readPdfMetadata} from "../utils/pdf-metadata";
import {formatAttachmentDate, getAttachmentAssetsDirPath} from "../utils/attachment-location";

const STORAGE_KEY = "attachment-sidecar.json";

const ATTACHMENT_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".jfif", ".pjpeg", ".gif", ".bmp", ".ico",
    ".webp", ".tif", ".tiff", ".svg", ".apng", ".avif",
    ".pdf", ".zip", ".gz", ".tar", ".rar", ".7z",
    ".mp3", ".mp4", ".wav", ".webm", ".mov", ".avi", ".mkv", ".flv",
    ".ogg", ".oga", ".m4a", ".aac", ".flac", ".wma", ".opus",
    ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".csv", ".tsv",
    ".ipynb", ".drawio", ".excalidraw", ".canvas",
]);

const DEFAULT_WATCHED_EXTS = [
    "pdf", "docx", "xlsx", "pptx", "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg",
    "mp4", "mov", "webm", "mkv", "mp3", "wav", "m4a", "flac", "ogg", "zip", "7z", "rar",
];

export type AttachmentSidecarLocation = "alongside" | "folder";

export interface AttachmentSidecarSettings {
    noteLocation: AttachmentSidecarLocation;
    /** noteLocation=folder 时的笔记根目录（data 下相对路径）。 */
    noteFolder: string;
    /** 专门文件夹模式是否镜像附件子目录结构。 */
    mirrorSubfolders: boolean;
    /** 侧车笔记文件名模板，默认 {{FULLNAME}} → foo.pdf.md。 */
    sidecarNameFormat: string;
    /** 标签属性名，默认 tags。 */
    tagsProperty: string;
    /** 自动解析 PDF Title/Author/Subject 等元数据。 */
    extractPdfMetadata: boolean;
    /** 自动解析图片尺寸与 EXIF。 */
    extractExif: boolean;
    /** 正文模板，支持 {{PATH}} {{LINK}} {{EMBED}} {{NAME}} {{FULLNAME}} 等。 */
    bodyTemplate: string;
    /** 回填/未链接扫描关注的扩展名（不带点、小写）。 */
    watchedExtensions: string[];
}

export type AttachmentSidecarSettingsPatch = Partial<AttachmentSidecarSettings>;

const DEFAULT_SETTINGS: AttachmentSidecarSettings = {
    noteLocation: "alongside",
    noteFolder: "附件元数据",
    mirrorSubfolders: true,
    sidecarNameFormat: "{{FULLNAME}}",
    tagsProperty: "tags",
    extractPdfMetadata: true,
    extractExif: true,
    bodyTemplate: "![[{{PATH}}]]",
    watchedExtensions: [...DEFAULT_WATCHED_EXTS],
};

let currentSettings: AttachmentSidecarSettings = cloneSettings(DEFAULT_SETTINGS);
let settingsLoaded = false;
let initPlugin: Plugin | null = null;
const inFlightBySource = new Map<string, Promise<string | null>>();

function cloneSettings(settings: AttachmentSidecarSettings): AttachmentSidecarSettings {
    return {...settings, watchedExtensions: [...settings.watchedExtensions]};
}

function normalizeFolder(raw: unknown): string {
    let s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (s.startsWith("data/")) s = s.slice(5);
    if (s === "data") s = "";
    return s.replace(/^\/+|\/+$/g, "");
}

function normalizeSettings(raw: any): AttachmentSidecarSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const exts: any[] = Array.isArray(src.watchedExtensions) && src.watchedExtensions.length
        ? src.watchedExtensions
        : DEFAULT_SETTINGS.watchedExtensions;
    const watched: string[] = Array.from(new Set<string>(
        exts
            .map((x: any) => String(x || "").trim().replace(/^\./, "").toLowerCase())
            .filter(Boolean),
    ));
    return {
        noteLocation: src.noteLocation === "folder" ? "folder" : "alongside",
        noteFolder: normalizeFolder(src.noteFolder) || DEFAULT_SETTINGS.noteFolder,
        mirrorSubfolders: src.mirrorSubfolders !== false,
        sidecarNameFormat: String(src.sidecarNameFormat || "").trim() || DEFAULT_SETTINGS.sidecarNameFormat,
        tagsProperty: String(src.tagsProperty || "").trim() || "tags",
        extractPdfMetadata: src.extractPdfMetadata !== false,
        extractExif: src.extractExif !== false,
        bodyTemplate: typeof src.bodyTemplate === "string" ? src.bodyTemplate : DEFAULT_SETTINGS.bodyTemplate,
        watchedExtensions: watched.length ? watched : [...DEFAULT_WATCHED_EXTS],
    };
}

export async function initAttachmentSidecar(plugin: Plugin): Promise<void> {
    initPlugin = plugin;
    settingsLoaded = false;
    currentSettings = cloneSettings(DEFAULT_SETTINGS);
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        currentSettings = normalizeSettings(src);
    } catch {
        currentSettings = cloneSettings(DEFAULT_SETTINGS);
    }
    settingsLoaded = true;
}

async function ensureSettings(plugin?: Plugin): Promise<AttachmentSidecarSettings> {
    if (!settingsLoaded) {
        if (plugin) initPlugin = plugin;
        if (initPlugin) await initAttachmentSidecar(initPlugin);
        else settingsLoaded = true;
    }
    return currentSettings;
}

export function getAttachmentSidecarSettings(): AttachmentSidecarSettings {
    return cloneSettings(currentSettings);
}

export async function saveAttachmentSidecarSettings(
    plugin: Plugin,
    patch: AttachmentSidecarSettingsPatch,
): Promise<AttachmentSidecarSettings> {
    await ensureSettings(plugin);
    const next = normalizeSettings({...currentSettings, ...patch});
    await plugin.saveData(STORAGE_KEY, {version: 1, ...next});
    currentSettings = cloneSettings(next);
    settingsLoaded = true;
    return cloneSettings(next);
}

export function isAttachmentFile(path: string): boolean {
    return ATTACHMENT_EXTS.has(extname(path).toLowerCase());
}

function isIndexableAttachmentPath(path: string, settings: AttachmentSidecarSettings): boolean {
    const ext = extname(path).replace(/^\./, "").toLowerCase();
    if (!ext || ext === "md" || ext === "json" || ext === "sy") return false;
    return settings.watchedExtensions.includes(ext);
}

function attachmentKind(path: string): string {
    if (isImageFile(path)) return "image";
    if (/\.pdf$/i.test(path)) return "pdf";
    const office = getOfficeKind(path);
    if (office) return office;
    const media = getMediaKind(path);
    if (media) return media;
    if (/\.(zip|gz|tar|rar|7z)$/i.test(path)) return "archive";
    if (/\.(ipynb)$/i.test(path)) return "notebook";
    if (/\.(drawio|excalidraw|canvas)$/i.test(path)) return "diagram";
    return "file";
}

function yamlString(s: string): string {
    return JSON.stringify(String(s || ""));
}

export interface AttachmentSidecarOptions {
    tags?: string[];
    source?: string;
    description?: string;
    includeExif?: boolean;
    openNote?: boolean;
    silent?: boolean;
    /** 强制指定侧车路径（导入模态或测试用）。 */
    sidecarPath?: string;
}

function normalizeFsPath(path: string): string {
    return String(path || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/");
}

function applyCase(value: string, mode: string | undefined): string {
    if (mode === ":UP") return value.toUpperCase();
    if (mode === ":LOW") return value.toLowerCase();
    return value;
}

interface TemplateInfo {
    path: string;
    name: string;
    ext: string;
    ctime: number;
    mtime: number;
    now: number;
}

function templateInfo(path: string, ctime = Date.now(), mtime = ctime): TemplateInfo {
    const full = basename(path);
    const e = extname(path);
    return {
        path,
        name: e ? full.slice(0, -e.length) : full,
        ext: e.replace(/^\./, ""),
        ctime: ctime || Date.now(),
        mtime: mtime || ctime || Date.now(),
        now: Date.now(),
    };
}

/** binary-file-manager 风格的 {{...}} 模板渲染。 */
export function formatSidecarTemplate(input: string, info: TemplateInfo, templatePath = ""): string {
    let output = String(input || "");
    const fullname = templatePath ? basename(templatePath) : `${info.name}${info.ext ? `.${info.ext}` : ""}`;
    output = output.replace(/{{CDATE:([^}\n\r]*)}}/g, (_m, fmt: string) =>
        formatAttachmentDate(new Date(info.ctime), fmt || "YYYY-MM-DD"));
    output = output.replace(/{{NOW:([^}\n\r]*)}}/g, (_m, fmt: string) =>
        formatAttachmentDate(new Date(info.now), fmt || "YYYY-MM-DD"));
    output = output.replace(/{{FULLNAME(?::(UP|LOW))?}}/g, (_m, mode?: string) => applyCase(fullname, mode ? `:${mode}` : undefined));
    output = output.replace(/{{NAME(?::(UP|LOW))?}}/g, (_m, mode?: string) => applyCase(info.name, mode ? `:${mode}` : undefined));
    output = output.replace(/{{EXTENSION(?::(UP|LOW))?}}/g, (_m, mode?: string) => applyCase(info.ext, mode ? `:${mode}` : undefined));
    output = output.replace(/{{PATH(?::(UP|LOW))?}}/g, (_m, mode?: string) => applyCase(info.path, mode ? `:${mode}` : undefined));
    output = output.replaceAll("{{LINK}}", `[[${info.path}]]`);
    output = output.replaceAll("{{EMBED}}", `![[${info.path}]]`);
    return output;
}

export function formatSidecarName(format: string, path: string, ctime = Date.now(), mtime = ctime): string {
    const info = templateInfo(path, ctime, mtime);
    let name = formatSidecarTemplate(format || "{{FULLNAME}}", info).trim();
    name = name.replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
    if (!name) name = basename(path) || "attachment";
    if (!name.toLowerCase().endsWith(".md")) name += ".md";
    return name;
}

function relativeDirUnderAssets(path: string): string {
    const p = normalizeFsPath(path);
    if (p.startsWith("/data/assets/")) {
        const rel = p.slice("/data/assets/".length);
        const idx = rel.lastIndexOf("/");
        return idx > 0 ? rel.slice(0, idx) : "";
    }
    if (p.startsWith("/data/")) {
        const rel = p.slice("/data/".length);
        const idx = rel.lastIndexOf("/");
        return idx > 0 ? rel.slice(0, idx) : "";
    }
    return "";
}

/** 计算附件的侧车笔记路径（不创建文件）。 */
export function getAttachmentSidecarPath(path: string, settings?: AttachmentSidecarSettings, ctime = Date.now(), mtime = ctime): string {
    const cfg = settings ? normalizeSettings(settings) : currentSettings;
    const p = normalizeFsPath(path);
    const name = formatSidecarName(cfg.sidecarNameFormat, p, ctime, mtime);
    if (cfg.noteLocation === "alongside" || !isSiyuanPath(p)) {
        return joinPath(dirname(p), name);
    }
    const root = normalizeFolder(cfg.noteFolder) || DEFAULT_SETTINGS.noteFolder;
    const relDir = cfg.mirrorSubfolders ? relativeDirUnderAssets(p) : "";
    return `/data/${[root, relDir].filter(Boolean).join("/")}/${name}`.replace(/\/+/g, "/");
}

async function readIfExists(path: string): Promise<string | null> {
    try {
        return await readTextFile(path);
    } catch {
        return null;
    }
}

function sidecarPointsTo(text: string, attachmentPath: string): boolean {
    const p = normalizeFsPath(attachmentPath);
    const m = text.match(/^_filePath:\s*(?:"((?:\\.|[^"])*)"|([^\n]*))/m);
    if (m) {
        let value = m[2] !== undefined ? m[2].trim() : m[1];
        try {
            if (m[1] !== undefined) value = JSON.parse(`"${m[1]}"`);
        } catch { /* 保留原文 */ }
        if (normalizeFsPath(value) === p) return true;
    }
    if (text.includes(p)) return true;
    const att = text.match(/^attachment:\s*(?:"((?:\\.|[^"])*)"|([^\n]*))/m);
    if (att) {
        const raw = att[2] !== undefined ? att[2].trim() : att[1];
        if (raw === `./${basename(p)}` || raw === basename(p)) return true;
    }
    return false;
}

async function uniqueSidecarPath(desired: string): Promise<string> {
    if ((await readIfExists(desired)) === null) return desired;
    const stem = desired.replace(/\.md$/i, "");
    for (let i = 1; i < 1000; i++) {
        const candidate = `${stem}-${i}.md`;
        if ((await readIfExists(candidate)) === null) return candidate;
    }
    return `${stem}-${Date.now()}.md`;
}

async function ensureParentDir(path: string): Promise<void> {
    if (!isSiyuanPath(path)) return;
    const dir = dirname(path);
    if (!dir || dir === "/" || dir === "/data") return;
    const rel = dir.replace(/^\/+|\/+$/g, "");
    const parts = rel.split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : `/${part}`;
        try {
            await mkdir(cur);
        } catch {
            // 目录已存在或内核拒绝重复创建
        }
    }
}

async function fileSize(path: string): Promise<number> {
    try {
        // /data 这类内核路径的 readDir 不返回真实体积,换算成系统路径再读
        const sys = toSystemPath(path);
        const entries = await readDir(dirname(sys));
        const name = basename(sys);
        const hit = entries.find(e => e.name === name && !e.isDir);
        return Number(hit?.size) || 0;
    } catch {
        return 0;
    }
}

function dedupeTags(tags: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
        const value = String(raw || "").trim();
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
    }
    return out;
}

function dateLabel(ms: number): string {
    return formatAttachmentDate(new Date(ms || Date.now()), "YYYY-MM-DD HH:mm");
}

/** 生成(或打开已存在的)附件侧车笔记;返回侧车路径。 */
export async function createAttachmentSidecar(plugin: Plugin, path: string, options: AttachmentSidecarOptions = {}): Promise<string | null> {
    const settings = await ensureSettings(plugin);
    const sourcePath = normalizeFsPath(path);
    const ext = extname(sourcePath).replace(/^\./, "").toLowerCase();
    if (!isAttachmentFile(sourcePath) && !(ext && settings.watchedExtensions.includes(ext))) {
        showMessage("这个文件不是可生成元数据笔记的附件类型", 3000, "info");
        return null;
    }
    if (ext === "md") return null;
    const pending = inFlightBySource.get(sourcePath);
    if (pending) return pending;

    const task = (async (): Promise<string | null> => {
        const desired = options.sidecarPath || getAttachmentSidecarPath(sourcePath, settings);
        let sidecar = desired;
        const existingText = await readIfExists(sidecar);
        if (existingText !== null) {
            if (sidecarPointsTo(existingText, sourcePath)) {
                if (options.openNote !== false) (plugin as any).openMarkdown?.(sidecar);
                if (!options.silent) {
                    showMessage(options.openNote !== false ? "附件元数据笔记已存在,已打开" : "附件元数据笔记已存在", 2000, "info");
                }
                return sidecar;
            }
            sidecar = await uniqueSidecarPath(desired);
        }

        const name = basename(sourcePath);
        const kind = attachmentKind(sourcePath);
        const size = await fileSize(sourcePath);
        const includeExif = options.includeExif !== false && settings.extractExif;
        const tags = dedupeTags(options.tags || []);
        const source = String(options.source || "").trim();
        let description = String(options.description || "").trim();
        const imageMeta = kind === "image" ? await readImageMetadata(sourcePath).catch(() => null) : null;
        const imageLines: string[] = [];
        if (imageMeta) {
            if (imageMeta.format && imageMeta.format !== "unknown") imageLines.push(`image_format: ${yamlString(imageMeta.format)}`);
            if (imageMeta.width && imageMeta.height) {
                imageLines.push(`width: ${imageMeta.width}`, `height: ${imageMeta.height}`);
            }
        }
        if (imageMeta && includeExif) {
            const exif = imageMeta.exif || {};
            const camera = [exif.make, exif.model].filter(Boolean).join(" ");
            if (camera) imageLines.push(`camera: ${yamlString(camera)}`);
            if (exif.lens) imageLines.push(`lens: ${yamlString(exif.lens)}`);
            if (exif.dateTimeOriginal || exif.dateTime) imageLines.push(`taken_at: ${yamlString(exif.dateTimeOriginal || exif.dateTime || "")}`);
            if (exif.exposureTime) imageLines.push(`exposure: ${yamlString(exif.exposureTime)}`);
            if (exif.fNumber) imageLines.push(`aperture: ${yamlString(exif.fNumber)}`);
            if (exif.iso) imageLines.push(`iso: ${yamlString(exif.iso)}`);
            if (exif.focalLength) imageLines.push(`focal_length: ${yamlString(exif.focalLength)}`);
            if (exif.orientation) imageLines.push(`orientation: ${yamlString(exif.orientation)}`);
        }
        const pdfMeta = kind === "pdf" && settings.extractPdfMetadata ? await readPdfMetadata(sourcePath).catch(() => null) : null;
        const pdfLines: string[] = [];
        if (pdfMeta) {
            if (pdfMeta.pages) pdfLines.push(`pdf_pages: ${pdfMeta.pages}`);
            if (pdfMeta.title) pdfLines.push(`pdf_title: ${yamlString(pdfMeta.title)}`);
            if (pdfMeta.author) pdfLines.push(`pdf_author: ${yamlString(pdfMeta.author)}`);
            if (pdfMeta.subject) pdfLines.push(`pdf_subject: ${yamlString(pdfMeta.subject)}`);
            if (pdfMeta.producer) pdfLines.push(`pdf_producer: ${yamlString(pdfMeta.producer)}`);
            if (pdfMeta.creationDate) pdfLines.push(`pdf_created: ${yamlString(pdfMeta.creationDate)}`);
        }
        const title = (pdfMeta?.title || "").trim() || name;
        const author = (pdfMeta?.author || "").trim();
        const subject = (pdfMeta?.subject || "").trim();
        const now = Date.now();
        const created = dateLabel(now);
        const updated = created;
        const tagsKey = settings.tagsProperty.replace(/[^A-Za-z0-9_-]/g, "") || "tags";
        const info = templateInfo(sourcePath, now, now);
        const bodyTemplate = settings.bodyTemplate.trim() || DEFAULT_SETTINGS.bodyTemplate;
        const bodyEmbed = formatSidecarTemplate(bodyTemplate, info).trim();
        const bodyLines: string[] = [];
        if (source) bodyLines.push(`来源: ${source}`, "");
        if (description) bodyLines.push(description, "");
        const yamlLines = [
            "---",
            `attachment: ${yamlString(`[[${sourcePath}]]`)}`,
            `resource: ${yamlString(`[[${sourcePath}]]`)}`,
            `title: ${yamlString(title)}`,
            `author: ${yamlString(author)}`,
            `subject: ${yamlString(subject)}`,
            `${tagsKey}: ${JSON.stringify(tags)}`,
            `source: ${yamlString(source)}`,
            `status: "unread"`,
            `notes: ""`,
            `type: ${yamlString(kind)}`,
            `size: ${size}`,
            `created: ${yamlString(created)}`,
            `updated: ${yamlString(updated)}`,
            `_fileType: ${yamlString(ext)}`,
            `_filePath: ${yamlString(sourcePath)}`,
            `_attachmentSidecar: true`,
            ...imageLines,
            ...pdfLines,
            "---",
            "",
            `# ${title}`,
        ];
        if (bodyEmbed) yamlLines.push("", bodyEmbed);
        if (bodyLines.length) yamlLines.push("", ...bodyLines);
        yamlLines.push("", "## 来源 / 摘要", "");
        const body = yamlLines.join("\n");
        try {
            await ensureParentDir(sidecar);
            await writeFile(sidecar, body);
            if (options.openNote !== false) (plugin as any).openMarkdown?.(sidecar);
            if (!options.silent) showMessage("已生成附件元数据笔记", 2500, "info");
            return sidecar;
        } catch (e) {
            showMessage(`生成元数据笔记失败: ${(e as Error)?.message || e}`, 5000, "error");
            return null;
        }
    })();

    inFlightBySource.set(sourcePath, task);
    try {
        return await task;
    } finally {
        inFlightBySource.delete(sourcePath);
    }
}

/** 收集所有附件路径（内核 assets 表 + 实际附件目录遍历，保证未引用/新上传附件也能回填）。 */
export async function listAttachmentPaths(settings?: AttachmentSidecarSettings): Promise<string[]> {
    const cfg = settings || await ensureSettings();
    const out = new Set<string>();
    try {
        const rows = await querySQL("SELECT path FROM assets LIMIT 20000");
        if (Array.isArray(rows)) {
            for (const row of rows) {
                let p = normalizeFsPath(String((row as any)?.path || ""));
                if (!p) continue;
                if (!p.startsWith("/")) p = `/data/${p.replace(/^data\//, "")}`;
                if (!p.startsWith("/data/")) continue;
                if (isIndexableAttachmentPath(p, cfg)) out.add(p);
            }
        }
    } catch {
        // SQL 不可用时仅靠目录遍历
    }

    const roots = new Set<string>(["/data/assets"]);
    const custom = normalizeFolder(getAttachmentAssetsDirPath());
    if (custom && custom !== "assets") roots.add(`/data/${custom}`);
    const maxDepth = 4;
    const maxFiles = 5000;

    // 注意：/data/assets 的 readDir 会走 assets SQL 表，拿不到尚未索引的新上传文件；
    // 遍历改用 toSystemPath 后的真实目录（桌面端），移动端拿不到系统路径时再尝试内核 readDir。
    const walk = async (dir: string, kernelDir: string, depth: number): Promise<void> => {
        if (out.size >= maxFiles) return;
        let entries: any[] = [];
        try {
            const sysDir = toSystemPath(dir);
            entries = await readDir(sysDir || dir);
        } catch {
            return;
        }
        for (const entry of entries || []) {
            if (out.size >= maxFiles) return;
            const name = String(entry?.name || "");
            if (!name) continue;
            const fullKernel = joinPath(kernelDir, name);
            const fullDir = joinPath(dir, name);
            if (entry?.isDir) {
                if (depth > 0) await walk(fullDir, fullKernel, depth - 1);
                continue;
            }
            if (isIndexableAttachmentPath(fullKernel, cfg)) out.add(normalizeFsPath(fullKernel));
        }
    };
    for (const root of roots) {
        await walk(root, root, maxDepth);
    }
    return Array.from(out).sort();
}

function normalizeAttachmentPath(raw: string): string {
    let p = normalizeFsPath(raw);
    if (!p) return "";
    if (!p.startsWith("/") && !p.startsWith("file://")) p = `/data/${p.replace(/^data\//, "")}`;
    return p;
}

export interface BackfillResult {
    created: number;
    skipped: number;
    total: number;
}

export async function backfillAttachmentSidecars(
    plugin: Plugin,
    onProgress?: (done: number, total: number, created: number, skipped: number) => void,
): Promise<BackfillResult> {
    const settings = await ensureSettings(plugin);
    const files = await listAttachmentPaths(settings);
    let created = 0;
    let skipped = 0;
    const total = files.length;
    let cursor = 0;
    let done = 0;
    const worker = async () => {
        while (true) {
            const index = cursor++;
            if (index >= total) return;
            const path = normalizeAttachmentPath(files[index]);
            if (!path) continue;
            const beforePath = getAttachmentSidecarPath(path, settings);
            const existed = (await readIfExists(beforePath)) !== null;
            const note = await createAttachmentSidecar(plugin, path, {openNote: false, silent: true});
            if (note && !existed) created++;
            else skipped++;
            done++;
            try { onProgress?.(done, total, created, skipped); } catch { /* ignore */ }
        }
    };
    await Promise.all(Array.from({length: 4}, worker));
    return {created, skipped, total};
}

/** 当前活动插件页签里的附件路径（供「为当前文件创建元数据笔记」命令用）。 */
export function getActiveAttachmentFilePath(plugin: any): string {
    try {
        const opened = plugin?.getOpenedTab?.() || {};
        for (const list of Object.values(opened)) {
            for (const c of (list as any[]) || []) {
                const head = (c?.headElement || c?.parent?.headElement) as HTMLElement | undefined;
                const path = String(c?.data?.path || c?._path || "");
                if (!path) continue;
                if (head?.classList?.contains("item--focus")) return path;
            }
        }
    } catch {
        // ignore
    }
    return "";
}

export async function createSidecarForActiveAttachment(plugin: Plugin): Promise<string | null> {
    const path = getActiveAttachmentFilePath(plugin);
    if (!path) {
        showMessage("当前没有打开可生成元数据笔记的附件页签", 3500, "info");
        return null;
    }
    if (!isAttachmentFile(path)) {
        showMessage("当前页签不是附件文件（图片/PDF/Office/音视频等）", 3500, "info");
        return null;
    }
    return createAttachmentSidecar(plugin, path);
}

export interface UnlinkedSidecarResult {
    created: number;
    total: number;
    skipped: number;
}

/**
 * 未链接附件路径：
 * - 复用 findUnusedAttachments 的引用分析结果（覆盖已索引附件与 Markdown/块引用）；
 * - 再补上尚未进入 assets SQL 表的新上传文件（readDir('/data/assets') 走 SQL 会漏掉它们），
 *   用块/属性里出现的文件名粗筛引用，避免把刚上传但未引用的二进制文件漏掉。
 */
async function findUnlinkedAttachmentPaths(settings: AttachmentSidecarSettings): Promise<string[]> {
    const {findUnusedAttachments} = await import("../utils/backlink");
    const unused = await findUnusedAttachments({maxFiles: 5000});
    const unusedPaths = new Set<string>();
    for (const item of unused) {
        const p = normalizeAttachmentPath(String((item as any)?.path || ""));
        if (p) unusedPaths.add(p);
    }
    const allPaths = await listAttachmentPaths(settings);
    const candidates = new Set<string>();
    for (const p of allPaths) {
        if (isIndexableAttachmentPath(p, settings) && unusedPaths.has(p)) candidates.add(p);
    }

    const indexedAssets = new Set<string>();
    try {
        const rows = await querySQL("SELECT path FROM assets LIMIT 20000");
        if (Array.isArray(rows)) {
            for (const row of rows) {
                const p = normalizeAttachmentPath(String((row as any)?.path || ""));
                if (p) indexedAssets.add(p);
            }
        }
    } catch {
        // ignore
    }
    const unindexed = allPaths.filter(p =>
        !indexedAssets.has(p) && !unusedPaths.has(p) && isIndexableAttachmentPath(p, settings));
    if (unindexed.length) {
        const blobParts: string[] = [];
        try {
            const rows = await querySQL(
                "SELECT markdown FROM blocks WHERE markdown LIKE '%assets/%' OR markdown LIKE '%file://%' LIMIT 5000");
            if (Array.isArray(rows)) for (const row of rows) blobParts.push(String((row as any)?.markdown || ""));
        } catch {
            // ignore
        }
        try {
            const rows = await querySQL(
                "SELECT value FROM attributes WHERE value LIKE '%assets/%' OR value LIKE '%file://%' LIMIT 5000");
            if (Array.isArray(rows)) for (const row of rows) blobParts.push(String((row as any)?.value || ""));
        } catch {
            // ignore
        }
        const blob = blobParts.join("\n");
        for (const p of unindexed) {
            const name = basename(p);
            if (name && !blob.includes(name)) candidates.add(p);
        }
    }
    return Array.from(candidates).sort();
}

export async function createSidecarsForUnlinkedAttachments(plugin: Plugin): Promise<UnlinkedSidecarResult> {
    const settings = await ensureSettings(plugin);
    const candidates = await findUnlinkedAttachmentPaths(settings);
    let created = 0;
    let skipped = 0;
    for (const path of candidates) {
        const beforePath = getAttachmentSidecarPath(path, settings);
        const existed = (await readIfExists(beforePath)) !== null;
        const note = await createAttachmentSidecar(plugin, path, {openNote: false, silent: true});
        if (note && !existed) created++;
        else skipped++;
    }
    return {created, total: candidates.length, skipped};
}

function parseFrontmatter(text: string): Record<string, any> {
    const out: Record<string, any> = {};
    if (!text.startsWith("---")) return out;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return out;
    const block = text.slice(3, end).split(/\r?\n/);
    for (const line of block) {
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (!m) continue;
        let value: any = m[2];
        const raw = String(value || "").trim();
        try {
            if (raw.startsWith("[") || raw.startsWith("{") || raw.startsWith('"')) value = JSON.parse(raw);
            else value = raw;
        } catch {
            value = raw;
        }
        out[m[1]] = value;
    }
    return out;
}

function mdCell(value: any): string {
    return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export interface AttachmentIndexResult {
    notePath: string;
    jsonPath: string;
    count: number;
}

/** 重建「附件索引」：扫描所有附件对应的侧车笔记，生成 Markdown 表格与 JSON。 */
export async function rebuildAttachmentIndex(plugin: Plugin, opts?: {openNote?: boolean}): Promise<AttachmentIndexResult> {
    const settings = await ensureSettings(plugin);
    const files = await listAttachmentPaths(settings);
    const records: {
        attachment: string;
        path: string;
        title: string;
        kind: string;
        size: number;
        tags: string[];
        source: string;
    }[] = [];
    for (const raw of files) {
        const path = normalizeAttachmentPath(raw);
        if (!path) continue;
        const sidecar = getAttachmentSidecarPath(path, settings);
        const text = await readIfExists(sidecar);
        if (text === null) continue;
        const fm = parseFrontmatter(text);
        const tagsRaw = fm[settings.tagsProperty] ?? fm.tags ?? [];
        const tags = Array.isArray(tagsRaw) ? tagsRaw.map(String) : String(tagsRaw || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
        records.push({
            attachment: basename(path),
            path,
            title: String(fm.title || basename(path)),
            kind: String(fm.type || fm._fileType || extname(path).replace(/^\./, "") || "file"),
            size: Number(fm.size) || 0,
            tags,
            source: String(fm.source || ""),
        });
    }
    const root = normalizeFolder(settings.noteFolder) || DEFAULT_SETTINGS.noteFolder;
    const indexDir = `/data/${root}`;
    const notePath = `${indexDir}/附件索引.md`;
    const jsonPath = `${indexDir}/附件索引.json`;
    const generated = dateLabel(Date.now());
    const lines = [
        "# 附件索引",
        "",
        `> 生成时间：${generated} · 共 ${records.length} 条（只收录已生成侧车笔记的附件）`,
        "",
        "| 附件 | 类型 | 大小 | 标题 | 标签 | 来源 | 笔记 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ];
    for (const r of records) {
        const sidecar = getAttachmentSidecarPath(r.path, settings);
        lines.push(`| ${mdCell(r.attachment)} | ${mdCell(r.kind)} | ${r.size || ""} | ${mdCell(r.title)} | ${mdCell(r.tags.join(", "))} | ${mdCell(r.source)} | [[${mdCell(sidecar)}|${mdCell(basename(sidecar))}]] |`);
    }
    lines.push("");
    await ensureParentDir(notePath);
    await writeFile(notePath, lines.join("\n"));
    await writeFile(jsonPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        settings: {
            noteLocation: settings.noteLocation,
            noteFolder: root,
            sidecarNameFormat: settings.sidecarNameFormat,
        },
        count: records.length,
        items: records,
    }, null, 2));
    if (opts?.openNote) (plugin as any).openMarkdown?.(notePath);
    return {notePath, jsonPath, count: records.length};
}