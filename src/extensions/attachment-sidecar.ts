// 附件元数据笔记(obsidian attachment-manager 的 sidecar note 核心能力)
//
// 为图片/PDF/Office/音视频生成「原文件名.ext.md」侧车笔记:YAML 里记录原文件、
// 类型、体积、创建时间;正文留标题,方便继续写来源/摘要/标签。不修改原附件。
import {showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readDir, writeFile} from "../api/file";
import {basename, dirname, extname} from "../utils/path";
import {toSystemPath} from "../utils/system-path";
import {getOfficeKind, getMediaKind, isImageFile} from "../constants";
import {readImageMetadata} from "../utils/image-metadata";
import {readPdfMetadata} from "../utils/pdf-metadata";

const ATTACHMENT_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".jfif", ".pjpeg", ".gif", ".bmp", ".ico",
    ".webp", ".tif", ".tiff", ".svg", ".apng", ".avif",
    ".pdf", ".zip", ".gz", ".tar", ".rar", ".7z",
    ".mp3", ".mp4", ".wav", ".webm", ".mov", ".avi", ".mkv", ".flv",
    ".ogg", ".oga", ".m4a", ".aac", ".flac", ".wma", ".opus",
    ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".csv", ".tsv",
    ".ipynb", ".drawio", ".excalidraw", ".canvas",
]);

export function isAttachmentFile(path: string): boolean {
    return ATTACHMENT_EXTS.has(extname(path).toLowerCase());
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

/** 生成(或打开已存在的)附件侧车笔记;返回侧车路径。 */
export async function createAttachmentSidecar(plugin: Plugin, path: string, options: AttachmentSidecarOptions = {}): Promise<string | null> {
    if (!isAttachmentFile(path)) {
        showMessage("这个文件不是可生成元数据笔记的附件类型", 3000, "info");
        return null;
    }
    const sidecar = `${path}.md`;
    // 已存在就直接打开,绝不覆盖用户写过的内容
    try {
        const dir = dirname(path);
        const name = basename(sidecar);
        const entries = await readDir(dir);
        if (entries.some(e => e.name === name && !e.isDir)) {
            if (options.openNote !== false) (plugin as any).openMarkdown(sidecar);
            if (!options.silent) {
                showMessage(options.openNote !== false ? "附件元数据笔记已存在,已打开" : "附件元数据笔记已存在", 2000, "info");
            }
            return sidecar;
        }
    } catch {
        // 目录读取失败时继续尝试创建
    }

    const name = basename(path);
    const kind = attachmentKind(path);
    const size = await fileSize(path);
    const includeExif = options.includeExif !== false;
    const tags = (options.tags || []).map(t => String(t).trim()).filter(Boolean);
    const source = String(options.source || "").trim();
    const description = String(options.description || "").trim();
    const imageMeta = kind === "image" ? await readImageMetadata(path).catch(() => null) : null;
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
    const pdfMeta = kind === "pdf" ? await readPdfMetadata(path).catch(() => null) : null;
    const pdfLines: string[] = [];
    if (pdfMeta) {
        if (pdfMeta.pages) pdfLines.push(`pdf_pages: ${pdfMeta.pages}`);
        if (pdfMeta.title) pdfLines.push(`pdf_title: ${yamlString(pdfMeta.title)}`);
        if (pdfMeta.author) pdfLines.push(`pdf_author: ${yamlString(pdfMeta.author)}`);
        if (pdfMeta.subject) pdfLines.push(`pdf_subject: ${yamlString(pdfMeta.subject)}`);
        if (pdfMeta.producer) pdfLines.push(`pdf_producer: ${yamlString(pdfMeta.producer)}`);
        if (pdfMeta.creationDate) pdfLines.push(`pdf_created: ${yamlString(pdfMeta.creationDate)}`);
    }
    const now = new Date();
    const created = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const bodyLines: string[] = [];
    if (source) bodyLines.push(`来源: ${source}`, "");
    if (description) bodyLines.push(description, "");
    const body = [
        "---",
        `title: ${yamlString(name)}`,
        `attachment: ${yamlString(`./${name}`)}`,
        `type: ${yamlString(kind)}`,
        `size: ${size}`,
        ...imageLines,
        ...pdfLines,
        `created: ${yamlString(created)}`,
        ...(source ? [`source: ${yamlString(source)}`] : []),
        `tags: ${JSON.stringify(tags)}`,
        "---",
        "",
        `# ${name}`,
        "",
        "## 来源 / 摘要",
        "",
        ...bodyLines,
        "",
    ].join("\n");
    try {
        await writeFile(sidecar, body);
        if (options.openNote !== false) (plugin as any).openMarkdown(sidecar);
        if (!options.silent) showMessage("已生成附件元数据笔记", 2500, "info");
        return sidecar;
    } catch (e) {
        showMessage(`生成元数据笔记失败: ${(e as Error)?.message || e}`, 5000, "error");
        return null;
    }
}
