// Obsidian text-extractor 的思源移植：PDF / Office / 图片提取文本并缓存。
//
// 缓存两种位置（text-extractor.json 持久化设置）：
// - centralized：插件数据目录下 text-extractor-cache/<hash>.json（默认，不污染文件树）；
// - adjacent：原文件旁 <文件名>.text-extractor.json。
// 文本提取复用统一搜索的 file-text 解析器；图片复用本机 OCR（ocr.json 里的 small/medium 档位）。
// 右键菜单动作与命令面板共用本文件的 extractTextToClipboard / extractTextToNewNote。
import type {Plugin} from "siyuan";
import {PLUGIN_NAME} from "../constants";
import {basename, dirname, extname, isRemotePath, joinPath} from "./path";
import {toMarkdownFileLink, toSystemPath} from "./system-path";
import {extractReadableTextFromBuffer} from "./file-text";
import {mkdir, readBinaryFile, readDir, readTextFile, removeFile, writeFile} from "../api/file";
import {runOcr, type OcrModel} from "./ocr";
import {showMessage} from "siyuan";

export const TEXT_EXTRACTOR_STORAGE = "text-extractor.json";
export const ADJACENT_CACHE_SUFFIX = ".text-extractor.json";

export type TextCacheLocation = "centralized" | "adjacent";
export type TextExtractKind = "pdf" | "office" | "image" | "text";

export interface TextExtractorSettings {
    rightClickMenu: boolean;
    cacheLocation: TextCacheLocation;
    /** 相邻缓存模式下写过的源文件路径登记表，便于设置弹窗统计与一键清空 */
    adjacentCache: string[];
}

export interface TextCacheEntry {
    path: string;
    text: string;
    kind: TextExtractKind;
    createdAt: number;
    chars: number;
    cachePath: string;
    cacheLocation: TextCacheLocation;
    ocrModel?: OcrModel;
}

const DEFAULT_SETTINGS: TextExtractorSettings = {
    rightClickMenu: true,
    cacheLocation: "centralized",
    adjacentCache: [],
};

let cachedSettings: TextExtractorSettings = {...DEFAULT_SETTINGS, adjacentCache: []};

function normalizeSettings(raw: any): TextExtractorSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const adjacent = Array.isArray(src.adjacentCache)
        ? src.adjacentCache.filter((p: any) => typeof p === "string" && !!p)
        : [];
    return {
        rightClickMenu: src.rightClickMenu !== false,
        cacheLocation: src.cacheLocation === "adjacent" ? "adjacent" : "centralized",
        adjacentCache: Array.from(new Set(adjacent)),
    };
}

export function getTextExtractorSettingsSync(): TextExtractorSettings {
    return {...cachedSettings, adjacentCache: cachedSettings.adjacentCache.slice()};
}

export function isTextExtractorRightClickEnabled(): boolean {
    return cachedSettings.rightClickMenu !== false;
}

export async function loadTextExtractorSettings(plugin?: any): Promise<TextExtractorSettings> {
    try {
        const raw = await plugin?.loadData?.(TEXT_EXTRACTOR_STORAGE);
        cachedSettings = normalizeSettings(raw);
    } catch {
        cachedSettings = {...DEFAULT_SETTINGS, adjacentCache: []};
    }
    return getTextExtractorSettingsSync();
}

export async function saveTextExtractorSettings(plugin: any, settings: TextExtractorSettings): Promise<TextExtractorSettings> {
    cachedSettings = normalizeSettings(settings);
    try {
        await plugin?.saveData?.(TEXT_EXTRACTOR_STORAGE, cachedSettings);
    } catch (e) {
        showMessage(`保存文本提取设置失败：${(e as Error)?.message || e}`, 4000, "error");
    }
    return getTextExtractorSettingsSync();
}

export async function initTextExtractorSettings(plugin?: any): Promise<TextExtractorSettings> {
    return loadTextExtractorSettings(plugin);
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const DOC_EXTS = new Set([
    ".pdf", ".docx", ".xlsx", ".xlsm", ".xls", ".pptx", ".epub",
    ".odt", ".ods", ".odp", ".html", ".htm", ".rtf",
]);

export function textExtractKindOf(path: string): TextExtractKind | null {
    const ext = extname(path).toLowerCase();
    if (ext === ".pdf") return "pdf";
    if (IMAGE_EXTS.has(ext)) return "image";
    if (DOC_EXTS.has(ext)) {
        return ext === ".docx" || ext === ".xlsx" || ext === ".xlsm" || ext === ".xls"
            || ext === ".pptx" || ext === ".odt" || ext === ".ods" || ext === ".odp"
            ? "office" : "text";
    }
    return null;
}

export function isTextExtractable(path: string): boolean {
    if (!path || isRemotePath(path)) return false;
    return textExtractKindOf(path) !== null;
}

/** 稳定短哈希（双 FNV-1a 32 位），用于集中缓存文件名，无需 Node crypto。 */
export function textCacheHash(path: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const s = String(path || "");
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= c + i;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function textCacheDirOf(plugin?: any): string {
    const id = plugin?.manifest?.id || plugin?.name || PLUGIN_NAME;
    return `/data/storage/petal/${id}/text-extractor-cache`;
}

export function textCachePathOf(path: string, location: TextCacheLocation, plugin?: any): string {
    if (location === "adjacent") return `${path}${ADJACENT_CACHE_SUFFIX}`;
    return `${textCacheDirOf(plugin)}/${textCacheHash(path)}.json`;
}

async function readEntryFile(cachePath: string): Promise<any | null> {
    try {
        const raw = await readTextFile(cachePath);
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || typeof parsed.text !== "string") return null;
        return parsed;
    } catch {
        return null;
    }
}

export async function readTextCacheEntry(plugin: any, path: string): Promise<TextCacheEntry | null> {
    const settings = await loadTextExtractorSettings(plugin);
    const locations: TextCacheLocation[] = settings.cacheLocation === "adjacent"
        ? ["adjacent", "centralized"]
        : ["centralized", "adjacent"];
    for (const loc of locations) {
        const cachePath = textCachePathOf(path, loc, plugin);
        const raw = await readEntryFile(cachePath);
        if (!raw) continue;
        const kind = ["pdf", "office", "image", "text"].includes(raw.kind)
            ? raw.kind as TextExtractKind
            : (textExtractKindOf(path) || "text");
        return {
            path: typeof raw.path === "string" ? raw.path : path,
            text: raw.text,
            kind,
            createdAt: Number(raw.createdAt) || 0,
            chars: raw.text.length,
            cachePath,
            cacheLocation: loc,
            ocrModel: raw.ocrModel === "medium" ? "medium" : raw.ocrModel === "small" ? "small" : undefined,
        };
    }
    return null;
}

export async function isTextInCache(plugin: any, path: string): Promise<boolean> {
    return (await readTextCacheEntry(plugin, path)) !== null;
}

async function writeTextCacheEntry(plugin: any, entry: Omit<TextCacheEntry, "chars" | "cachePath" | "cacheLocation">): Promise<TextCacheEntry> {
    const settings = await loadTextExtractorSettings(plugin);
    const cachePath = textCachePathOf(entry.path, settings.cacheLocation, plugin);
    const payload = {
        path: entry.path,
        text: entry.text,
        kind: entry.kind,
        createdAt: entry.createdAt || Date.now(),
        ocrModel: entry.ocrModel,
    };
    let wrote = false;
    try {
        if (settings.cacheLocation === "centralized") {
            try { await mkdir(textCacheDirOf(plugin)); } catch { /* 已存在 */ }
        }
        await writeFile(cachePath, JSON.stringify(payload));
        wrote = true;
    } catch {
        // 集中式目录不可写时回退到相邻缓存，反之亦然
        const fallbackLoc: TextCacheLocation = settings.cacheLocation === "centralized" ? "adjacent" : "centralized";
        const fallbackPath = textCachePathOf(entry.path, fallbackLoc, plugin);
        try {
            if (fallbackLoc === "centralized") {
                try { await mkdir(textCacheDirOf(plugin)); } catch { /* 已存在 */ }
            }
            await writeFile(fallbackPath, JSON.stringify(payload));
            if (fallbackLoc === "adjacent" && !settings.adjacentCache.includes(entry.path)) {
                settings.adjacentCache.push(entry.path);
                await saveTextExtractorSettings(plugin, settings);
            }
            wrote = true;
        } catch {
            // 缓存写不进去不影响本次返回提取结果
        }
    }
    if (wrote && settings.cacheLocation === "adjacent" && !settings.adjacentCache.includes(entry.path)) {
        settings.adjacentCache.push(entry.path);
        await saveTextExtractorSettings(plugin, settings);
    }
    return {
        ...entry,
        createdAt: payload.createdAt,
        chars: entry.text.length,
        cachePath,
        cacheLocation: settings.cacheLocation,
    };
}

async function readOcrModel(plugin: any): Promise<OcrModel> {
    try {
        const saved = await plugin?.loadData?.("ocr.json");
        return saved?.model === "medium" ? "medium" : "small";
    } catch {
        return "small";
    }
}

export interface ExtractTextOptions {
    force?: boolean;
    onStatus?: (text: string) => void;
}

export async function extractTextFromFile(plugin: any, path: string, opts: ExtractTextOptions = {}): Promise<TextCacheEntry> {
    const kind = textExtractKindOf(path);
    if (!kind) throw new Error(`不支持提取该文件类型：${basename(path)}`);
    if (!opts.force) {
        const cached = await readTextCacheEntry(plugin, path);
        if (cached) return cached;
    }
    let text = "";
    let ocrModel: OcrModel | undefined;
    if (kind === "image") {
        opts.onStatus?.("正在识别图片文字…");
        const sysPath = toSystemPath(path);
        ocrModel = await readOcrModel(plugin);
        const res = await runOcr(sysPath, {model: ocrModel, onStatus: opts.onStatus});
        text = res.text;
    } else {
        opts.onStatus?.("正在提取文档文本…");
        const buf = await readBinaryFile(path);
        if (buf.byteLength > 40 * 1024 * 1024) throw new Error("文件超过 40MB，已跳过文本提取");
        const res = await extractReadableTextFromBuffer(path, buf);
        text = res.text;
    }
    text = String(text || "").replace(/\r\n/g, "\n").trim();
    if (!text) throw new Error("没有提取到文本（可能是扫描件、复杂字体或空文档）");
    return writeTextCacheEntry(plugin, {
        path,
        text,
        kind,
        createdAt: Date.now(),
        ocrModel,
    });
}

export async function listTextCache(plugin: any): Promise<TextCacheEntry[]> {
    const settings = await loadTextExtractorSettings(plugin);
    const out: TextCacheEntry[] = [];
    const seen = new Set<string>();
    const dir = textCacheDirOf(plugin);
    try {
        const entries = await readDir(dir);
        for (const item of entries) {
            if (item.isDir || !/\.json$/i.test(item.name)) continue;
            const cachePath = `${dir}/${item.name}`;
            const raw = await readEntryFile(cachePath);
            if (!raw) continue;
            seen.add(cachePath);
            out.push({
                path: String(raw.path || ""),
                text: raw.text,
                kind: ["pdf", "office", "image", "text"].includes(raw.kind) ? raw.kind : "text",
                createdAt: Number(raw.createdAt) || 0,
                chars: raw.text.length,
                cachePath,
                cacheLocation: "centralized",
                ocrModel: raw.ocrModel === "medium" ? "medium" : raw.ocrModel === "small" ? "small" : undefined,
            });
        }
    } catch {
        // 缓存目录尚未创建
    }
    for (const p of settings.adjacentCache) {
        const cachePath = `${p}${ADJACENT_CACHE_SUFFIX}`;
        if (seen.has(cachePath)) continue;
        const raw = await readEntryFile(cachePath);
        if (!raw) continue;
        seen.add(cachePath);
        out.push({
            path: p,
            text: raw.text,
            kind: ["pdf", "office", "image", "text"].includes(raw.kind) ? raw.kind : "text",
            createdAt: Number(raw.createdAt) || 0,
            chars: raw.text.length,
            cachePath,
            cacheLocation: "adjacent",
            ocrModel: raw.ocrModel === "medium" ? "medium" : raw.ocrModel === "small" ? "small" : undefined,
        });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || a.path.localeCompare(b.path));
}

export async function clearTextCacheForFile(plugin: any, path: string): Promise<boolean> {
    let removed = false;
    for (const loc of ["centralized", "adjacent"] as TextCacheLocation[]) {
        const cachePath = textCachePathOf(path, loc, plugin);
        try {
            await removeFile(cachePath);
            removed = true;
        } catch {
            // 不存在或已删
        }
    }
    const settings = await loadTextExtractorSettings(plugin);
    if (settings.adjacentCache.includes(path)) {
        settings.adjacentCache = settings.adjacentCache.filter(p => p !== path);
        await saveTextExtractorSettings(plugin, settings);
    }
    return removed;
}

export async function clearAllTextCache(plugin: any): Promise<number> {
    const entries = await listTextCache(plugin);
    let removed = 0;
    for (const entry of entries) {
        try {
            await removeFile(entry.cachePath);
            removed++;
        } catch {
            // 忽略已不存在的文件
        }
    }
    const settings = await loadTextExtractorSettings(plugin);
    settings.adjacentCache = [];
    await saveTextExtractorSettings(plugin, settings);
    return removed;
}

export async function extractTextToClipboard(plugin: any, path: string): Promise<string> {
    try {
        showMessage(`正在提取文本：${basename(path)}…`, 2500, "info");
        const entry = await extractTextFromFile(plugin, path);
        await navigator.clipboard.writeText(entry.text);
        showMessage(`已复制提取文本：${entry.chars} 字符${entry.cacheLocation ? "（已缓存）" : ""}`, 3000, "info");
        return entry.text;
    } catch (e) {
        showMessage(`提取文本失败：${(e as Error)?.message || e}`, 5000, "error");
        throw e;
    }
}

async function uniqueExtractNotePath(sourcePath: string): Promise<string> {
    const dir = dirname(sourcePath);
    const stem = basename(sourcePath).replace(/\.[^.]+$/, "") || "提取文本";
    for (let i = 0; i < 100; i++) {
        const name = `${stem}-提取文本${i ? `-${i + 1}` : ""}.md`;
        const candidate = joinPath(dir, name);
        try {
            await readTextFile(candidate);
        } catch {
            return candidate;
        }
    }
    return joinPath(dir, `${stem}-提取文本-${Date.now()}.md`);
}

export async function extractTextToNewNote(plugin: any, path: string): Promise<string> {
    try {
        showMessage(`正在提取文本：${basename(path)}…`, 2500, "info");
        const entry = await extractTextFromFile(plugin, path);
        const target = await uniqueExtractNotePath(path);
        const link = toMarkdownFileLink(path);
        const source = link ? link.md : `\`${path}\``;
        const content = `# ${basename(path)} 提取文本\n\n> 来源：${source}\n> 提取时间：${new Date(entry.createdAt || Date.now()).toLocaleString()}\n\n${entry.text}\n`;
        await writeFile(target, content);
        showMessage(`已创建提取笔记：${target}（${entry.chars} 字符）`, 3800, "info");
        return target;
    } catch (e) {
        showMessage(`提取文本并创建笔记失败：${(e as Error)?.message || e}`, 5000, "error");
        throw e;
    }
}