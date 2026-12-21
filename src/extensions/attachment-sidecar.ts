// 附件元数据笔记(obsidian attachment-manager 的 sidecar 库能力，用思源对接)
//
// 为图片/PDF/Office/音视频生成侧车 Markdown 笔记：YAML 里记录原文件、标题、
// 作者/主题、标签、类型、体积、时间、EXIF/PDF 元数据；支持原文件旁边或专门
// 文件夹（可镜像子目录）、文件名模板/正文模板、批量回填、未链接附件补建、
// 当前文件创建与 Markdown 索引重建。不修改原附件。
import {showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {querySQL, readDir, readTextFile, mkdir, writeFile, renameFile} from "../api/file";
import {basename, dirname, extname, isSiyuanPath, joinPath} from "../utils/path";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {getNativeRequire} from "../utils/native-require";
import {deleteToTrash} from "../utils/trash";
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

/** attachment-manager EXIF 分组（设置页可逐组关闭）。 */
export const EXIF_GROUP_DEFINITIONS = [
    {id: "date", name: "日期时间", description: "从 EXIF DateTimeOriginal 提取拍摄日期。"},
    {id: "location", name: "GPS 位置", description: "提取经纬度、海拔与 location 字段。"},
    {id: "captions", name: "标题/描述/标签", description: "提取图像标题、描述与标签列表。"},
    {id: "camera", name: "相机参数", description: "提取相机型号、ISO、光圈、快门、焦距、闪光灯。"},
    {id: "image-details", name: "作者/版权", description: "提取 Artist 与 Copyright。"},
] as const;

export type AttachmentExifGroupId = (typeof EXIF_GROUP_DEFINITIONS)[number]["id"];

/** /data 顶层不参与附件监控与遍历的目录。 */
const AUTO_SKIP_TOP = new Set([
    "plugins", "widgets", "themes", "icons", "snippets", "remnants", "history", "temp",
    "push", "storage", "conf", "emojis", "system", "trash", "node_modules", ".siyuan",
]);

export type AttachmentSidecarLocation = "alongside" | "folder";
export type AttachmentImportNoteLocation = "settings" | AttachmentSidecarLocation;

export interface AttachmentSidecarSettings {
    /** 监控目录（data 下相对路径，默认 assets；留空表示整个 /data）。 */
    watchFolder: string;
    noteLocation: AttachmentSidecarLocation;
    /** noteLocation=folder 时的笔记根目录（data 下相对路径）。 */
    noteFolder: string;
    /** 专门文件夹模式是否镜像附件子目录结构。 */
    mirrorSubfolders: boolean;
    /** 侧车笔记文件名模板，默认 {{FULLNAME}} → foo.pdf.md。 */
    sidecarNameFormat: string;
    /** 运行期新出现的关注附件自动生成侧车笔记。 */
    autoCreate: boolean;
    /** 原附件删除时把对应侧车笔记移入插件回收站。 */
    autoDelete: boolean;
    /** 原附件修改时更新侧车 frontmatter 的 updated 日期。 */
    updateDatesOnModify: boolean;
    /** 标签属性名，默认 tags。 */
    tagsProperty: string;
    /** 自动解析 PDF Title/Author/Subject 等元数据。 */
    extractPdfMetadata: boolean;
    /** 自动解析图片尺寸与 EXIF。 */
    extractExif: boolean;
    /** EXIF 分组开关：date/location/captions/camera/image-details，默认全开。 */
    exifGroups: Record<string, boolean>;
    /** 正文模板，支持 {{PATH}} {{LINK}} {{EMBED}} {{NAME}} {{FULLNAME}} 等。 */
    bodyTemplate: string;
    /** 回填/未链接扫描关注的扩展名（不带点、小写）。 */
    watchedExtensions: string[];
    /** 导入弹窗默认原文件目录（data 下相对路径）；留空沿用附件保存位置解析。 */
    importFolder: string;
    /** 导入弹窗默认笔记位置：跟随全局设置，或本次强制 alongside/folder。 */
    importNoteLocation: AttachmentImportNoteLocation;
    /** 导入弹窗强制 folder 时的笔记目录；留空跟随全局 noteFolder。 */
    importNoteFolder: string;
    /** 导入弹窗默认附加标签。 */
    importTags: string[];
    /** 专门文件夹模式下生成兼容 Obsidian Bases 的 Attachments Library.base 索引文件。 */
    generateBaseFile: boolean;
    /** Base 文件位置（data 下相对目录）；留空为工作空间 data 根。 */
    baseFilePath: string;
}

export type AttachmentSidecarSettingsPatch = Partial<AttachmentSidecarSettings>;

function defaultExifGroups(): Record<string, boolean> {
    return Object.fromEntries(EXIF_GROUP_DEFINITIONS.map(g => [g.id, true]));
}

const DEFAULT_SETTINGS: AttachmentSidecarSettings = {
    watchFolder: "assets",
    noteLocation: "alongside",
    noteFolder: "附件元数据",
    mirrorSubfolders: true,
    sidecarNameFormat: "{{FULLNAME}}",
    autoCreate: true,
    autoDelete: true,
    updateDatesOnModify: true,
    tagsProperty: "tags",
    extractPdfMetadata: true,
    extractExif: true,
    exifGroups: defaultExifGroups(),
    bodyTemplate: "![[{{PATH}}]]",
    watchedExtensions: [...DEFAULT_WATCHED_EXTS],
    importFolder: "",
    importNoteLocation: "settings",
    importNoteFolder: "",
    importTags: [],
    generateBaseFile: false,
    baseFilePath: "",
};

let currentSettings: AttachmentSidecarSettings = cloneSettings(DEFAULT_SETTINGS);
let settingsLoaded = false;
let initPlugin: Plugin | null = null;
const inFlightBySource = new Map<string, Promise<string | null>>();

function cloneSettings(settings: AttachmentSidecarSettings): AttachmentSidecarSettings {
    const exifGroups: Record<string, boolean> = {};
    for (const g of EXIF_GROUP_DEFINITIONS) exifGroups[g.id] = settings.exifGroups?.[g.id] !== false;
    return {
        ...settings,
        exifGroups,
        watchedExtensions: [...settings.watchedExtensions],
        importTags: [...(settings.importTags || [])],
    };
}

function normalizeExifGroups(raw: any): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const g of EXIF_GROUP_DEFINITIONS) {
        out[g.id] = !(raw && typeof raw === "object" && raw[g.id] === false);
    }
    return out;
}

function normalizeTagList(raw: any): string[] {
    const list: string[] = Array.isArray(raw)
        ? raw.map((x: any) => String(x || "").trim())
        : typeof raw === "string" ? raw.split(/[,，]+/).map(s => s.trim()) : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of list) {
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
    }
    return out;
}

function normalizeFolder(raw: unknown): string {
    let s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (s.startsWith("data/")) s = s.slice(5);
    if (s === "data") s = "";
    return s.replace(/^\/+|\/+$/g, "");
}

/** 监控目录：允许显式留空（整个 /data），未配置时用默认值。 */
function normalizeWatchFolder(raw: unknown): string {
    let s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (s.startsWith("data/")) s = s.slice(5);
    if (s === "data" || s === ".") s = "";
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
        watchFolder: src.watchFolder === undefined
            ? (normalizeWatchFolder(getAttachmentAssetsDirPath()) || DEFAULT_SETTINGS.watchFolder)
            : normalizeWatchFolder(src.watchFolder),
        noteLocation: src.noteLocation === "folder" ? "folder" : "alongside",
        noteFolder: normalizeFolder(src.noteFolder) || DEFAULT_SETTINGS.noteFolder,
        mirrorSubfolders: src.mirrorSubfolders !== false,
        sidecarNameFormat: String(src.sidecarNameFormat || "").trim() || DEFAULT_SETTINGS.sidecarNameFormat,
        autoCreate: src.autoCreate !== false,
        autoDelete: src.autoDelete !== false,
        updateDatesOnModify: src.updateDatesOnModify !== false,
        tagsProperty: String(src.tagsProperty || "").trim() || "tags",
        extractPdfMetadata: src.extractPdfMetadata !== false,
        extractExif: src.extractExif !== false,
        exifGroups: normalizeExifGroups(src.exifGroups),
        bodyTemplate: typeof src.bodyTemplate === "string" ? src.bodyTemplate : DEFAULT_SETTINGS.bodyTemplate,
        watchedExtensions: watched.length ? watched : [...DEFAULT_WATCHED_EXTS],
        importFolder: normalizeFolder(src.importFolder),
        importNoteLocation: src.importNoteLocation === "alongside" || src.importNoteLocation === "folder"
            ? src.importNoteLocation
            : "settings",
        importNoteFolder: normalizeFolder(src.importNoteFolder),
        importTags: normalizeTagList(src.importTags),
        generateBaseFile: src.generateBaseFile === true,
        baseFilePath: normalizeFolder(src.baseFilePath),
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
    if (currentSettings.generateBaseFile) void ensureAttachmentBaseFile(plugin, currentSettings).catch(() => undefined);
    restartAttachmentSidecarAutoSync();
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
    if (next.generateBaseFile) {
        try {
            await ensureAttachmentBaseFile(plugin, next);
        } catch {
            // Base 文件生成失败不阻断设置保存
        }
    }
    restartAttachmentSidecarAutoSync();
    return cloneSettings(next);
}

export function isAttachmentFile(path: string): boolean {
    return ATTACHMENT_EXTS.has(extname(path).toLowerCase());
}

function isUnderKernelFolder(path: string, folder: string): boolean {
    const p = normalizeFsPath(path).toLowerCase();
    const f = normalizeFolder(folder).toLowerCase();
    if (!f) return false;
    const prefix = `/data/${f}/`;
    return p.startsWith(prefix);
}

/** 监控目录过滤：watchFolder 为空时监控整个 /data；专门文件夹模式排除笔记目录本身。 */
function inWatchedFolder(path: string, settings: AttachmentSidecarSettings): boolean {
    const watch = normalizeWatchFolder(settings.watchFolder);
    if (watch && !isUnderKernelFolder(path, watch)) return false;
    if (settings.noteLocation === "folder" && settings.noteFolder && isUnderKernelFolder(path, settings.noteFolder)) return false;
    return true;
}

function isIndexableAttachmentPath(path: string, settings: AttachmentSidecarSettings): boolean {
    const ext = extname(path).replace(/^\./, "").toLowerCase();
    if (!ext || ext === "md" || ext === "json" || ext === "sy") return false;
    if (!settings.watchedExtensions.includes(ext)) return false;
    if (!inWatchedFolder(path, settings)) return false;
    return true;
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
    /** 导入模态可临时覆盖笔记位置（不改全局设置）。 */
    noteLocation?: AttachmentSidecarLocation;
    /** 导入模态可临时覆盖专门文件夹（仅 noteLocation=folder 生效）。 */
    noteFolder?: string;
    /** 导入模态可临时覆盖是否镜像子目录。 */
    mirrorSubfolders?: boolean;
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

/** 专门文件夹镜像子目录：有监控目录时相对监控目录，否则回退到 assets / data 相对路径。 */
function relativeDirForMirror(path: string, settings: AttachmentSidecarSettings): string {
    const p = normalizeFsPath(path);
    const watch = normalizeWatchFolder(settings.watchFolder);
    if (watch) {
        const base = `/data/${watch}/`;
        if (p.toLowerCase().startsWith(base.toLowerCase())) {
            const rel = p.slice(base.length);
            const idx = rel.lastIndexOf("/");
            return idx > 0 ? rel.slice(0, idx) : "";
        }
    }
    return relativeDirUnderAssets(p);
}

/** 计算附件的侧车笔记路径（不创建文件）。 */
export function getAttachmentSidecarPath(path: string, settings?: AttachmentSidecarSettings, ctime = Date.now(), mtime = ctime): string {
    const cfg = settings ? normalizeSettings(settings) : currentSettings;
    return getAttachmentSidecarPathWith(path, cfg.noteLocation, cfg.noteFolder, cfg.mirrorSubfolders, cfg, ctime, mtime);
}

/** 允许导入弹窗等临时覆盖笔记位置/专门文件夹，不改变全局设置。 */
export function getAttachmentSidecarPathWith(
    path: string,
    location: AttachmentSidecarLocation,
    noteFolder: string,
    mirror: boolean,
    settings?: AttachmentSidecarSettings,
    ctime = Date.now(),
    mtime = ctime,
): string {
    const cfg = settings ? normalizeSettings(settings) : currentSettings;
    const p = normalizeFsPath(path);
    const name = formatSidecarName(cfg.sidecarNameFormat, p, ctime, mtime);
    if (location === "alongside" || !isSiyuanPath(p)) {
        return joinPath(dirname(p), name);
    }
    const root = normalizeFolder(noteFolder) || normalizeFolder(cfg.noteFolder) || DEFAULT_SETTINGS.noteFolder;
    const relDir = mirror ? relativeDirForMirror(p, cfg) : "";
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
        const times = readNativeFileTimes(sourcePath);
        const overrideLocation: AttachmentSidecarLocation = options.noteLocation === "folder"
            ? "folder"
            : options.noteLocation === "alongside" ? "alongside" : settings.noteLocation;
        const overrideNoteFolder = options.noteFolder !== undefined ? normalizeFolder(options.noteFolder) : settings.noteFolder;
        const overrideMirror = options.mirrorSubfolders !== undefined ? options.mirrorSubfolders : settings.mirrorSubfolders;
        const desired = options.sidecarPath
            || getAttachmentSidecarPathWith(sourcePath, overrideLocation, overrideNoteFolder, overrideMirror, settings, times.ctime, times.mtime);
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
        const exifGroups = settings.exifGroups || {};
        const exifGroupOn = (id: AttachmentExifGroupId) => exifGroups[id] !== false;
        const imageMeta = kind === "image" ? await readImageMetadata(sourcePath).catch(() => null) : null;
        const imageLines: string[] = [];
        if (imageMeta) {
            if (imageMeta.format && imageMeta.format !== "unknown") imageLines.push(`image_format: ${yamlString(imageMeta.format)}`);
            if (imageMeta.width && imageMeta.height) {
                imageLines.push(`width: ${imageMeta.width}`, `height: ${imageMeta.height}`);
            }
        }
        const exif = includeExif && imageMeta ? imageMeta.exif || {} : {};
        const exifTitle = includeExif && exifGroupOn("captions")
            ? String(exif.xpTitle || exif.imageDescription || "").trim()
            : "";
        const exifDescription = includeExif && exifGroupOn("captions")
            ? String(exif.imageDescription || "").trim()
            : "";
        const exifTags = includeExif && exifGroupOn("captions") && Array.isArray(exif.tagsList)
            ? exif.tagsList.map(t => String(t || "").trim()).filter(Boolean)
            : [];
        if (includeExif && imageMeta) {
            if (exifGroupOn("date") && (exif.dateTimeOriginal || exif.dateTime)) {
                imageLines.push(`taken_at: ${yamlString(exif.dateTimeOriginal || exif.dateTime || "")}`);
            }
            if (exifGroupOn("camera")) {
                const camera = [exif.make, exif.model].filter(Boolean).join(" ");
                if (camera) imageLines.push(`camera: ${yamlString(camera)}`);
                if (exif.lens) imageLines.push(`lens: ${yamlString(exif.lens)}`);
                if (exif.exposureTime) imageLines.push(`exposure: ${yamlString(exif.exposureTime)}`);
                if (exif.fNumber) imageLines.push(`aperture: ${yamlString(exif.fNumber)}`);
                if (exif.iso) imageLines.push(`iso: ${yamlString(exif.iso)}`);
                if (exif.focalLength) imageLines.push(`focal_length: ${yamlString(exif.focalLength)}`);
                if (exif.orientation) imageLines.push(`orientation: ${yamlString(exif.orientation)}`);
                if (exif.flash) imageLines.push(`flash: ${yamlString(exif.flash)}`);
                if (exif.whiteBalance) imageLines.push(`white_balance: ${yamlString(exif.whiteBalance)}`);
            }
            if (exifGroupOn("location") && typeof exif.gpsLatitude === "number" && typeof exif.gpsLongitude === "number") {
                imageLines.push(`latitude: ${exif.gpsLatitude}`, `longitude: ${exif.gpsLongitude}`);
                imageLines.push(`location: ${yamlString(`${exif.gpsLatitude}, ${exif.gpsLongitude}`)}`);
                if (typeof exif.gpsAltitude === "number") imageLines.push(`altitude: ${exif.gpsAltitude}`);
            }
            if (exifGroupOn("image-details")) {
                if (exif.artist) imageLines.push(`artist: ${yamlString(exif.artist)}`);
                if (exif.copyright) imageLines.push(`copyright: ${yamlString(exif.copyright)}`);
            }
        }
        const pdfMeta = kind === "pdf" && settings.extractPdfMetadata ? await readPdfMetadata(sourcePath).catch(() => null) : null;
        const pdfLines: string[] = [];
        if (pdfMeta) {
            if (pdfMeta.pages) pdfLines.push(`pdf_pages: ${pdfMeta.pages}`);
            if (pdfMeta.title) pdfLines.push(`pdf_title: ${yamlString(pdfMeta.title)}`);
            if (pdfMeta.author) pdfLines.push(`pdf_author: ${yamlString(pdfMeta.author)}`);
            if (pdfMeta.subject) pdfLines.push(`pdf_subject: ${yamlString(pdfMeta.subject)}`);
            if (pdfMeta.keywords?.length) pdfLines.push(`pdf_keywords: [${pdfMeta.keywords.map(yamlString).join(", ")}]`);
            if (pdfMeta.producer) pdfLines.push(`pdf_producer: ${yamlString(pdfMeta.producer)}`);
            if (pdfMeta.creationDate) pdfLines.push(`pdf_created: ${yamlString(pdfMeta.creationDate)}`);
            if (pdfMeta.modificationDate) pdfLines.push(`pdf_modified: ${yamlString(pdfMeta.modificationDate)}`);
        }
        const tags = dedupeTags([...(options.tags || []), ...exifTags, ...(pdfMeta?.keywords || [])]);
        const source = String(options.source || "").trim();
        let description = String(options.description || "").trim() || exifDescription;
        const title = exifTitle || (pdfMeta?.title || "").trim() || name;
        const author = (pdfMeta?.author || "").trim() || (exifGroupOn("image-details") ? String(exif.artist || "").trim() : "");
        const subject = (pdfMeta?.subject || "").trim();
        const now = Date.now();
        const created = dateLabel(now);
        const updated = created;
        const tagsKey = settings.tagsProperty.replace(/[^A-Za-z0-9_-]/g, "") || "tags";
        const info = templateInfo(sourcePath, times.ctime, times.mtime);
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
            if (settings.generateBaseFile) void ensureAttachmentBaseFile(plugin, settings).catch(() => undefined);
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

// ===== 侧车自动同步（attachment-manager 的 autoCreate / autoDelete / updateDatesOnModify / watchFolder）=====

interface AutoAttachmentEntry {
    path: string;
    ino: number;
    birthtimeMs: number;
    ctimeMs: number;
    mtimeMs: number;
    size: number;
}

export interface AttachmentSidecarSyncEvent {
    at: number;
    action: "create" | "delete" | "rename" | "update";
    path: string;
    oldPath?: string;
    sidecarPath?: string;
    ok: boolean;
    error?: string;
}

export interface AttachmentSidecarSyncSummary {
    baseline?: boolean;
    scanned: number;
    created: number;
    deleted: number;
    renamed: number;
    updated: number;
    skipped: number;
    errors: number;
    truncated?: boolean;
}

export interface AttachmentSidecarSyncStatus {
    nativeAvailable: boolean;
    active: boolean;
    watcherActive: boolean;
    pollingActive: boolean;
    baselineReady: boolean;
    trackedCount: number;
    lastScanAt: number;
    lastSummary: AttachmentSidecarSyncSummary | null;
    events: AttachmentSidecarSyncEvent[];
}

interface NodeFsDeps {
    fs: any;
    path: any;
}

function loadNodeFsDeps(): NodeFsDeps | null {
    try {
        const req = getNativeRequire();
        if (!req) return null;
        const fs = req("fs");
        const pathMod = req("path");
        if (!fs?.readdirSync || !fs?.statSync || !fs?.existsSync || !fs?.watch || !pathMod?.join) return null;
        return {fs, path: pathMod};
    } catch {
        return null;
    }
}

function watchRootKernel(settings: AttachmentSidecarSettings): string {
    const watch = normalizeWatchFolder(settings.watchFolder);
    return watch ? `/data/${watch}` : "/data";
}

function readNativeFileTimes(path: string): {ctime: number; mtime: number} {
    const fallback = {ctime: Date.now(), mtime: Date.now()};
    try {
        const mods = loadNodeFsDeps();
        if (!mods) return fallback;
        const ws = getWorkspacePath();
        if (!ws) return fallback;
        const st = mods.fs.statSync(toSystemPath(normalizeFsPath(path), ws));
        const ctime = Number(st.birthtimeMs) || Number(st.ctimeMs) || fallback.ctime;
        const mtime = Number(st.mtimeMs) || ctime;
        return {ctime, mtime};
    } catch {
        return fallback;
    }
}

function collectAttachmentSnapshot(settings: AttachmentSidecarSettings): {entries: Map<string, AutoAttachmentEntry>; truncated: boolean} | null {
    const mods = loadNodeFsDeps();
    if (!mods) return null;
    const {fs, path: pathMod} = mods;
    const ws = getWorkspacePath();
    if (!ws) return {entries: new Map(), truncated: false};
    const rootKernel = watchRootKernel(settings);
    const rootAbs = toSystemPath(rootKernel, ws);
    const entries = new Map<string, AutoAttachmentEntry>();
    let dirs = 0;
    let truncated = false;
    const notePrefix = settings.noteLocation === "folder" && normalizeFolder(settings.noteFolder)
        ? `/data/${normalizeFolder(settings.noteFolder)}`.toLowerCase()
        : "";
    const stack: Array<{abs: string; kernel: string}> = [{abs: rootAbs, kernel: rootKernel}];
    while (stack.length) {
        if (entries.size >= 10000) { truncated = true; break; }
        const cur = stack.pop()!;
        dirs++;
        if (dirs > 4000) { truncated = true; break; }
        let items: any[];
        try {
            items = fs.readdirSync(cur.abs, {withFileTypes: true});
        } catch {
            continue;
        }
        for (const de of items || []) {
            const name = String(de?.name || "");
            if (!name) continue;
            const abs = pathMod.join(cur.abs, name);
            const kernel = `${cur.kernel}/${name}`;
            if (de?.isSymbolicLink?.()) continue;
            if (de?.isDirectory?.()) {
                if (name.startsWith(".") || name === "node_modules") continue;
                if (cur.kernel === "/data" && AUTO_SKIP_TOP.has(name)) continue;
                if (notePrefix && (kernel.toLowerCase() === notePrefix || kernel.toLowerCase().startsWith(`${notePrefix}/`))) continue;
                stack.push({abs, kernel});
                continue;
            }
            if (!de?.isFile?.()) continue;
            if (!isIndexableAttachmentPath(kernel, settings)) continue;
            try {
                const st = fs.statSync(abs);
                if (!st.isFile()) continue;
                entries.set(kernel, {
                    path: kernel,
                    ino: Number(st.ino) || 0,
                    birthtimeMs: Math.floor(Number(st.birthtimeMs) || 0),
                    ctimeMs: Number(st.birthtimeMs) || Number(st.ctimeMs) || 0,
                    mtimeMs: Math.round(Number(st.mtimeMs) || 0),
                    size: Number(st.size) || 0,
                });
            } catch {
                // 文件可能在扫描期间再次变化，下一轮再处理
            }
        }
    }
    return {entries, truncated};
}

function splitFrontmatterParts(text: string): {lines: string[]; body: string} | null {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(text);
    if (!m) return null;
    return {lines: m[1].split(/\r?\n/), body: text.slice(m[0].length)};
}

function joinFrontmatterParts(parts: {lines: string[]; body: string}): string {
    return `---\n${parts.lines.join("\n")}\n---${parts.body}`;
}

function setFrontmatterLine(lines: string[], key: string, value: string): void {
    const prefix = `${key}:`;
    const idx = lines.findIndex(line => line.startsWith(prefix));
    if (idx >= 0) lines[idx] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
}

function dateOnly(ms: number): string {
    return formatAttachmentDate(new Date(ms || Date.now()), "YYYY-MM-DD");
}

/** 原附件修改时更新对应侧车的 updated 日期（仅当侧车确实指向该附件）。 */
export async function updateAttachmentSidecarDatesForPath(
    path: string,
    ctimeMs?: number,
    mtimeMs?: number,
): Promise<{changed: boolean; sidecarPath?: string}> {
    const settings = await ensureSettings();
    const sourcePath = normalizeFsPath(path);
    if (!isIndexableAttachmentPath(sourcePath, settings)) return {changed: false};
    const ctm = ctimeMs || mtimeMs || Date.now();
    const mtm = mtimeMs || ctm;
    const sidecarPath = getAttachmentSidecarPath(sourcePath, settings, ctm, mtm);
    const text = await readIfExists(sidecarPath);
    if (text === null || !sidecarPointsTo(text, sourcePath)) return {changed: false};
    const parts = splitFrontmatterParts(text);
    if (!parts) return {changed: false};
    setFrontmatterLine(parts.lines, "updated", yamlString(dateOnly(mtm)));
    const next = joinFrontmatterParts(parts);
    if (next === text) return {changed: false, sidecarPath};
    await writeFile(sidecarPath, next);
    return {changed: true, sidecarPath};
}

/** 原附件重命名/移动：同步更新并迁移对应侧车笔记。 */
export async function renameAttachmentSidecarForPath(
    oldPath: string,
    newPath: string,
    oldCtimeMs?: number,
    oldMtimeMs?: number,
    newCtimeMs?: number,
    newMtimeMs?: number,
): Promise<{changed: boolean; action: "rename" | "create" | "none"; sidecarPath?: string}> {
    const settings = await ensureSettings();
    const from = normalizeFsPath(oldPath);
    const to = normalizeFsPath(newPath);
    if (!from || !to || from === to) return {changed: false, action: "none"};
    const oldCtm = oldCtimeMs || oldMtimeMs || Date.now();
    const oldMtm = oldMtimeMs || oldCtm;
    const newMtm = newMtimeMs || newCtimeMs || Date.now();
    const newCtm = newCtimeMs || newMtm;
    const oldSidecarPath = getAttachmentSidecarPath(from, settings, oldCtm, oldMtm);
    const oldText = await readIfExists(oldSidecarPath);
    if (oldText === null || !sidecarPointsTo(oldText, from)) {
        if (settings.autoCreate && isIndexableAttachmentPath(to, settings)) {
            const created = await createAttachmentSidecar(initPlugin as Plugin, to, {openNote: false, silent: true});
            if (created) return {changed: true, action: "create", sidecarPath: created};
        }
        return {changed: false, action: "none"};
    }
    const parts = splitFrontmatterParts(oldText);
    if (!parts) return {changed: false, action: "none"};
    const fmBefore = parseFrontmatter(oldText);
    const ext = extname(to).replace(/^\./, "").toLowerCase();
    setFrontmatterLine(parts.lines, "attachment", yamlString(`[[${to}]]`));
    setFrontmatterLine(parts.lines, "resource", yamlString(`[[${to}]]`));
    setFrontmatterLine(parts.lines, "_filePath", yamlString(to));
    setFrontmatterLine(parts.lines, "_fileType", yamlString(ext));
    setFrontmatterLine(parts.lines, "updated", yamlString(dateOnly(newMtm)));
    const oldBase = basename(from);
    const oldName = oldBase.replace(/\.[^.]+$/, "");
    const newBase = basename(to);
    const newName = newBase.replace(/\.[^.]+$/, "");
    if (typeof fmBefore.title === "string") {
        const oldTitle = fmBefore.title.trim();
        if (oldTitle && oldTitle === oldName && newName && newName !== oldName) {
            setFrontmatterLine(parts.lines, "title", yamlString(newName));
        } else if (oldTitle === oldBase && newBase !== oldBase) {
            setFrontmatterLine(parts.lines, "title", yamlString(newBase));
        }
    }
    if (parts.body.includes(from)) parts.body = parts.body.split(from).join(to);
    const nextText = joinFrontmatterParts(parts);
    const desiredPath = getAttachmentSidecarPath(to, settings, newCtm, newMtm);
    if (desiredPath === oldSidecarPath) {
        await writeFile(oldSidecarPath, nextText);
        return {changed: true, action: "rename", sidecarPath: oldSidecarPath};
    }
    let targetPath = desiredPath;
    if ((await readIfExists(targetPath)) !== null) targetPath = await uniqueSidecarPath(targetPath);
    await ensureParentDir(targetPath);
    try {
        await renameFile(oldSidecarPath, targetPath);
        await writeFile(targetPath, nextText);
    } catch {
        await writeFile(targetPath, nextText);
        try { await deleteToTrash(oldSidecarPath, false); } catch { /* ignore */ }
    }
    return {changed: true, action: "rename", sidecarPath: targetPath};
}

/** 原附件删除：把确实指向它的侧车笔记移入插件回收站（可恢复）。 */
export async function removeAttachmentSidecarForPath(
    path: string,
    ctimeMs?: number,
    mtimeMs?: number,
): Promise<{deleted: boolean; sidecarPath?: string}> {
    const settings = await ensureSettings();
    const sourcePath = normalizeFsPath(path);
    if (!isIndexableAttachmentPath(sourcePath, settings)) return {deleted: false};
    const ctm = ctimeMs || mtimeMs || Date.now();
    const mtm = mtimeMs || ctm;
    const sidecarPath = getAttachmentSidecarPath(sourcePath, settings, ctm, mtm);
    const text = await readIfExists(sidecarPath);
    if (text === null || !sidecarPointsTo(text, sourcePath)) return {deleted: false};
    await deleteToTrash(sidecarPath, false);
    return {deleted: true, sidecarPath};
}

const autoSuppressedUntil = new Map<string, number>();
let autoBaseline: Map<string, AutoAttachmentEntry> | null = null;
let autoSyncGeneration = 0;
let autoSyncRunning = false;
let autoScanChain: Promise<any> = Promise.resolve();
let autoEvents: AttachmentSidecarSyncEvent[] = [];
let autoLastScanAt = 0;
let autoLastSummary: AttachmentSidecarSyncSummary | null = null;
let autoWatcher: any = null;
let autoWatcherActive = false;
let autoPollTimer: any = null;
let autoPollingActive = false;
let autoScanTimer: any = null;
let autoRetryTimer: any = null;
let autoFilesListener: (() => void) | null = null;
let autoWindowListenerBound = false;

/** 导入流程刚上传文件时抑制自动建侧车，避免和带标签/描述的手动创建抢跑。 */
export function suppressAttachmentSidecarAuto(path: string, ms = 5000): void {
    const key = normalizeFsPath(path);
    if (!key) return;
    autoSuppressedUntil.set(key, Date.now() + Math.max(0, ms));
    if (autoSuppressedUntil.size > 200) {
        const now = Date.now();
        for (const [p, until] of autoSuppressedUntil) if (until <= now) autoSuppressedUntil.delete(p);
    }
}

function isAutoSuppressed(path: string): boolean {
    const until = autoSuppressedUntil.get(path);
    if (!until) return false;
    if (until <= Date.now()) {
        autoSuppressedUntil.delete(path);
        return false;
    }
    return true;
}

function emptySyncSummary(patch: Partial<AttachmentSidecarSyncSummary> = {}): AttachmentSidecarSyncSummary {
    return {scanned: 0, created: 0, deleted: 0, renamed: 0, updated: 0, skipped: 0, errors: 0, ...patch};
}

function pushAutoEvent(ev: Omit<AttachmentSidecarSyncEvent, "at">): void {
    autoEvents.unshift({...ev, at: Date.now()});
    if (autoEvents.length > 40) autoEvents.length = 40;
}

function sameFileIdentity(a: AutoAttachmentEntry, b: AutoAttachmentEntry): boolean {
    if (!a.ino || a.ino !== b.ino) return false;
    if (a.birthtimeMs && b.birthtimeMs) return Math.abs(a.birthtimeMs - b.birthtimeMs) <= 2;
    return true;
}

async function runAutoScan(options: {baseline?: boolean; trigger?: string} = {}): Promise<AttachmentSidecarSyncSummary> {
    const gen = autoSyncGeneration;
    const settings = await ensureSettings(initPlugin || undefined);
    if (!autoSyncRunning || gen !== autoSyncGeneration) return emptySyncSummary();
    if (!settings.autoCreate && !settings.autoDelete && !settings.updateDatesOnModify) return emptySyncSummary();
    const snapshot = collectAttachmentSnapshot(settings);
    if (!snapshot) return emptySyncSummary();
    autoLastScanAt = Date.now();
    if (options.baseline || autoBaseline === null) {
        autoBaseline = snapshot.entries;
        const summary = emptySyncSummary({baseline: true, scanned: snapshot.entries.size, truncated: snapshot.truncated});
        autoLastSummary = summary;
        return summary;
    }
    if (gen !== autoSyncGeneration) return emptySyncSummary();
    const prev = autoBaseline;
    const current = snapshot.entries;
    const summary = emptySyncSummary({scanned: current.size, truncated: snapshot.truncated});
    const added: Array<[string, AutoAttachmentEntry]> = [];
    const removed: Array<[string, AutoAttachmentEntry]> = [];
    for (const [p, entry] of current) if (!prev.has(p)) added.push([p, entry]);
    for (const [p, entry] of prev) if (!current.has(p)) removed.push([p, entry]);
    const claimedAdded = new Set<string>();
    const plugin = initPlugin as Plugin;

    for (const [oldPath, oldEntry] of removed) {
        if (gen !== autoSyncGeneration) return summary;
        const renamed = added.find(([newPath, newEntry]) =>
            !claimedAdded.has(newPath) && sameFileIdentity(oldEntry, newEntry));
        if (renamed) {
            claimedAdded.add(renamed[0]);
            try {
                const res = await renameAttachmentSidecarForPath(
                    oldPath, renamed[0], oldEntry.ctimeMs, oldEntry.mtimeMs, renamed[1].ctimeMs, renamed[1].mtimeMs);
                if (res.changed) {
                    summary.renamed++;
                    pushAutoEvent({action: "rename", path: renamed[0], oldPath, sidecarPath: res.sidecarPath, ok: true});
                } else {
                    summary.skipped++;
                }
            } catch (e) {
                summary.errors++;
                pushAutoEvent({action: "rename", path: renamed[0], oldPath, ok: false, error: (e as Error)?.message || String(e)});
            }
            continue;
        }
        if (!settings.autoDelete) {
            summary.skipped++;
            continue;
        }
        try {
            const res = await removeAttachmentSidecarForPath(oldPath, oldEntry.ctimeMs, oldEntry.mtimeMs);
            if (res.deleted) {
                summary.deleted++;
                pushAutoEvent({action: "delete", path: oldPath, sidecarPath: res.sidecarPath, ok: true});
            } else {
                summary.skipped++;
            }
        } catch (e) {
            summary.errors++;
            pushAutoEvent({action: "delete", path: oldPath, ok: false, error: (e as Error)?.message || String(e)});
        }
    }

    for (const [newPath, entry] of added) {
        if (gen !== autoSyncGeneration) return summary;
        if (claimedAdded.has(newPath)) continue;
        if (!settings.autoCreate) {
            summary.skipped++;
            continue;
        }
        if (isAutoSuppressed(newPath)) {
            summary.skipped++;
            continue;
        }
        try {
            const desired = getAttachmentSidecarPath(newPath, settings, entry.ctimeMs, entry.mtimeMs);
            const existed = (await readIfExists(desired)) !== null;
            const sidecar = await createAttachmentSidecar(plugin, newPath, {openNote: false, silent: true});
            if (sidecar && !existed) {
                summary.created++;
                pushAutoEvent({action: "create", path: newPath, sidecarPath: sidecar, ok: true});
            } else {
                summary.skipped++;
            }
        } catch (e) {
            summary.errors++;
            pushAutoEvent({action: "create", path: newPath, ok: false, error: (e as Error)?.message || String(e)});
        }
    }

    if (settings.updateDatesOnModify) {
        for (const [p, entry] of current) {
            if (gen !== autoSyncGeneration) return summary;
            const old = prev.get(p);
            if (!old || Math.abs(entry.mtimeMs - old.mtimeMs) <= 1) continue;
            try {
                const res = await updateAttachmentSidecarDatesForPath(p, entry.ctimeMs, entry.mtimeMs);
                if (res.changed) {
                    summary.updated++;
                    pushAutoEvent({action: "update", path: p, sidecarPath: res.sidecarPath, ok: true});
                }
            } catch (e) {
                summary.errors++;
                pushAutoEvent({action: "update", path: p, ok: false, error: (e as Error)?.message || String(e)});
            }
        }
    }

    if (gen !== autoSyncGeneration) return summary;
    // 被导入流程抑制的新增附件暂不纳入基线，抑制过期后的下一轮扫描仍按新增处理，
    // 避免自动同步抢跑后永远漏建侧车。
    const nextBaseline = new Map(current);
    for (const [p] of added) {
        if (isAutoSuppressed(p)) nextBaseline.delete(p);
    }
    autoBaseline = nextBaseline;
    autoLastScanAt = Date.now();
    autoLastSummary = summary;
    return summary;
}

/** 立即执行一次自动同步扫描（测试或手动触发用）。 */
export function scanAttachmentSidecarChangesNow(options: {baseline?: boolean; trigger?: string} = {}): Promise<AttachmentSidecarSyncSummary> {
    const job = autoScanChain.then(() => runAutoScan(options), () => runAutoScan(options));
    autoScanChain = job.catch(() => undefined);
    return job;
}

export function getAttachmentSidecarSyncStatus(): AttachmentSidecarSyncStatus {
    return {
        nativeAvailable: !!loadNodeFsDeps(),
        active: autoSyncRunning && !!(currentSettings.autoCreate || currentSettings.autoDelete || currentSettings.updateDatesOnModify),
        watcherActive: autoWatcherActive,
        pollingActive: autoPollingActive,
        baselineReady: autoBaseline !== null,
        trackedCount: autoBaseline ? autoBaseline.size : 0,
        lastScanAt: autoLastScanAt,
        lastSummary: autoLastSummary ? {...autoLastSummary} : null,
        events: autoEvents.map(e => ({...e})),
    };
}

function scheduleAutoScan(trigger = "watch"): void {
    if (!autoSyncRunning) return;
    if (autoScanTimer) clearTimeout(autoScanTimer);
    autoScanTimer = setTimeout(() => {
        autoScanTimer = null;
        void scanAttachmentSidecarChangesNow({trigger});
    }, 550);
}

function shouldIgnoreWatchEvent(rel: string): boolean {
    const norm = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!norm) return false;
    const parts = norm.split("/").filter(Boolean);
    if (!parts.length) return false;
    if (parts.some(part => part.startsWith(".") || part === "node_modules")) return true;
    if (parts[0] && AUTO_SKIP_TOP.has(parts[0])) return true;
    const base = (parts[parts.length - 1] || "").toLowerCase();
    if (base.endsWith(".sy") || base.endsWith(".sy.tmp") || base.endsWith(".tmp") || base.endsWith(".md")) return true;
    return false;
}

function bindAutoFilesListener(): void {
    if (autoWindowListenerBound) return;
    autoFilesListener = () => scheduleAutoScan("files-changed");
    window.addEventListener("syfe:files-changed", autoFilesListener);
    autoWindowListenerBound = true;
}

function unbindAutoFilesListener(): void {
    if (autoFilesListener) {
        window.removeEventListener("syfe:files-changed", autoFilesListener);
        autoFilesListener = null;
    }
    autoWindowListenerBound = false;
}

function stopAutoWatcher(): void {
    if (autoWatcher) {
        try { autoWatcher.close(); } catch { /* ignore */ }
        autoWatcher = null;
    }
    autoWatcherActive = false;
    if (autoPollTimer) {
        clearInterval(autoPollTimer);
        autoPollTimer = null;
    }
    autoPollingActive = false;
}

function startAutoPollFallback(gen: number): void {
    if (autoPollTimer || gen !== autoSyncGeneration) return;
    autoPollTimer = setInterval(() => {
        if (gen !== autoSyncGeneration) return;
        scheduleAutoScan("poll");
    }, 3000);
    autoPollingActive = true;
}

function startAutoWatcher(attempt = 0): void {
    const gen = autoSyncGeneration;
    if (!autoSyncRunning || gen !== autoSyncGeneration) return;
    const settings = currentSettings;
    if (!settings.autoCreate && !settings.autoDelete && !settings.updateDatesOnModify) return;
    bindAutoFilesListener();
    if (autoBaseline === null) void scanAttachmentSidecarChangesNow({baseline: true, trigger: "init"});
    const mods = loadNodeFsDeps();
    if (!mods) return;
    const ws = getWorkspacePath();
    if (!ws) {
        if (attempt < 20 && gen === autoSyncGeneration) {
            autoRetryTimer = setTimeout(() => startAutoWatcher(attempt + 1), 500);
        }
        return;
    }
    if (autoWatcher || autoPollTimer) return;
    const dataRoot = toSystemPath("/data", ws);
    if (!mods.fs.existsSync(dataRoot)) {
        if (attempt < 20 && gen === autoSyncGeneration) {
            autoRetryTimer = setTimeout(() => startAutoWatcher(attempt + 1), 500);
        }
        return;
    }
    try {
        const watcher = mods.fs.watch(dataRoot, {recursive: true, persistent: false}, (_event: string, filename: any) => {
            if (gen !== autoSyncGeneration) return;
            if (filename && shouldIgnoreWatchEvent(String(filename))) return;
            scheduleAutoScan("watch");
        });
        autoWatcher = watcher;
        autoWatcherActive = true;
        watcher?.on?.("error", () => {
            if (gen !== autoSyncGeneration) return;
            stopAutoWatcher();
            startAutoPollFallback(gen);
        });
    } catch {
        startAutoPollFallback(gen);
    }
}

export function stopAttachmentSidecarAutoSync(): void {
    autoSyncGeneration++;
    autoSyncRunning = false;
    if (autoScanTimer) { clearTimeout(autoScanTimer); autoScanTimer = null; }
    if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
    stopAutoWatcher();
    unbindAutoFilesListener();
    autoBaseline = null;
    autoSuppressedUntil.clear();
}

/** 设置变化或插件加载后重启自动同步，并以当前附件作为新基线（不自动回填旧文件）。 */
export function restartAttachmentSidecarAutoSync(): void {
    autoSyncGeneration++;
    stopAutoWatcher();
    if (autoScanTimer) { clearTimeout(autoScanTimer); autoScanTimer = null; }
    if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
    autoBaseline = null;
    autoEvents = [];
    autoLastSummary = null;
    autoLastScanAt = 0;
    autoSyncRunning = true;
    bindAutoFilesListener();
    startAutoWatcher(0);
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
    const watchRoot = normalizeWatchFolder(cfg.watchFolder);
    if (watchRoot) roots.add(`/data/${watchRoot}`);
    else roots.add("/data");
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
            if (entry?.isDir && name.startsWith(".")) continue;
            if (entry?.isDir && kernelDir === "/data" && AUTO_SKIP_TOP.has(name)) continue;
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
    basePath?: string | null;
}

/**
 * 生成兼容 Obsidian Bases 的索引文件（Attachments Library.base）。
 * 仅在专门文件夹模式且 noteFolder 非空时生效；已存在则不覆盖，与原实现一致。
 */
export async function ensureAttachmentBaseFile(
    plugin: Plugin,
    settingsOverride?: AttachmentSidecarSettings,
): Promise<string | null> {
    const settings = settingsOverride ? normalizeSettings(settingsOverride) : await ensureSettings(plugin);
    if (!settings.generateBaseFile) return null;
    if (settings.noteLocation !== "folder") return null;
    const folder = normalizeFolder(settings.noteFolder);
    if (!folder) return null;
    const baseName = "Attachments Library.base";
    const baseDir = normalizeFolder(settings.baseFilePath);
    const path = `/data/${[baseDir, baseName].filter(Boolean).join("/")}`.replace(/\/+/g, "/");
    if ((await readIfExists(path)) !== null) return path;
    const tagsProp = String(settings.tagsProperty || "").replace(/[^A-Za-z0-9_-]/g, "") || "tags";
    const content = [
        "filters:",
        `  file.inFolder(${JSON.stringify(folder)})`,
        "",
        "properties:",
        "  attachment:",
        `    displayName: "原件"`,
        "  title:",
        `    displayName: "标题"`,
        "  author:",
        `    displayName: "作者"`,
        "  subject:",
        `    displayName: "主题"`,
        "  status:",
        `    displayName: "状态"`,
        `  ${tagsProp}:`,
        `    displayName: "标签"`,
        "  _fileType:",
        `    displayName: "类型"`,
        "",
        "views:",
        "  - type: table",
        `    name: "全部"`,
        "    order:",
        "      - file.name",
        "      - title",
        "      - author",
        "      - status",
        `      - ${tagsProp}`,
        "      - _fileType",
        "",
    ].join("\n");
    await ensureParentDir(path);
    await writeFile(path, content);
    return path;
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
    const basePath = settings.generateBaseFile ? await ensureAttachmentBaseFile(plugin, settings).catch(() => null) : null;
    if (opts?.openNote) (plugin as any).openMarkdown?.(notePath);
    return {notePath, jsonPath, count: records.length, basePath};
}