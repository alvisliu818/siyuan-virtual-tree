// 统一搜索的本地索引缓存（持久化到外部存储目录）。
//
// 目录约定：<外部存储根>/<工作空间名>/unified-index/index.json
//   - 桌面端且配置了工作空间路径 → 写真实磁盘文件（库外，不随思源工作空间同步/备份，
//     不污染内核数据库；删除该目录即可重建）；
//   - 移动端/无 Node 环境 → 回退到插件存储数据 unified-search-index.json。
// 缓存只存相对轻量的元数据 + 可读文本；文件 size/updated 变化即失效重新提取。
// 文本总量超过上限时把较旧条目的正文降级为未索引（下次按需重提），不截断导致漏搜。
import {readTextFile, writeFile} from "../api/file";
import {isNativeFsAvailable} from "../api/native-fs";
import {currentWorkspaceDir, workspaceRuntimeFolder} from "./external-storage";

export const UNIFIED_INDEX_FOLDER = "unified-index";
export const UNIFIED_INDEX_FILE = "index.json";
export const UNIFIED_INDEX_STORAGE_KEY = "unified-search-index.json";

/** 单文件可缓存正文字符上限（与提取上限一致即可；这里防止个别超长文件撑爆索引） */
export const MAX_CACHED_TEXT_PER_FILE = 400_000;
/** 索引里正文总字符预算（超出后较旧的大文件正文不落盘，搜索时按需重提，避免漏搜） */
export const MAX_CACHED_TOTAL_CHARS = 24_000_000;

export interface IndexedFileEntry {
    path: string;
    name: string;
    size: number;
    updated: string;
    /** 是否已经做过正文提取（包括判断为二进制/不可读的负缓存） */
    contentIndexed: boolean;
    readable: boolean;
    text: string;
    tags: string[];
    indexedAt: number;
}

export interface UnifiedSearchIndexData {
    version: 1;
    updatedAt: number;
    files: Record<string, IndexedFileEntry>;
}

export interface IndexLoadResult {
    data: UnifiedSearchIndexData;
    location: "external" | "plugin";
    path: string;
}

export function emptyUnifiedIndex(): UnifiedSearchIndexData {
    return {version: 1, updatedAt: 0, files: {}};
}

export function sanitizeUnifiedIndex(raw: any): UnifiedSearchIndexData {
    const out = emptyUnifiedIndex();
    const src = raw && typeof raw === "object" ? raw : {};
    out.updatedAt = Number(src.updatedAt) || 0;
    const files = src.files && typeof src.files === "object" ? src.files : {};
    for (const [path, rawEntry] of Object.entries(files)) {
        const e = rawEntry as any;
        if (!e || typeof e !== "object") continue;
        const name = String(e.name || path.split("/").pop() || path);
        const tags = Array.isArray(e.tags) ? e.tags.filter((t: any) => typeof t === "string") : [];
        const text = typeof e.text === "string" ? e.text.slice(0, MAX_CACHED_TEXT_PER_FILE) : "";
        const contentIndexed = e.contentIndexed === true;
        out.files[path] = {
            path,
            name,
            size: Number(e.size) || 0,
            updated: String(e.updated || ""),
            contentIndexed,
            readable: contentIndexed ? e.readable === true : false,
            text: contentIndexed ? text : "",
            tags: contentIndexed ? tags : [],
            indexedAt: Number(e.indexedAt) || 0,
        };
    }
    return out;
}

/** 缓存条目的文件版本是否仍然匹配（size + updated 都一致才复用）。 */
export function isIndexEntryFresh(
    entry: IndexedFileEntry | undefined,
    file: {size: number; updated: string},
): entry is IndexedFileEntry {
    if (!entry) return false;
    return entry.size === Number(file.size || 0) && entry.updated === String(file.updated || "");
}

/** 控制索引正文体量：优先保留最近索引的条目；超出预算的条目正文降级为待重提。 */
export function pruneUnifiedIndex(index: UnifiedSearchIndexData): UnifiedSearchIndexData {
    let total = 0;
    const entries = Object.values(index.files)
        .filter(e => e.contentIndexed && e.text)
        .sort((a, b) => (b.indexedAt || 0) - (a.indexedAt || 0));
    for (const entry of entries) {
        if (entry.text.length > MAX_CACHED_TEXT_PER_FILE) entry.text = entry.text.slice(0, MAX_CACHED_TEXT_PER_FILE);
        if (total + entry.text.length > MAX_CACHED_TOTAL_CHARS) {
            entry.text = "";
            entry.contentIndexed = false;
            entry.readable = false;
            entry.tags = [];
            continue;
        }
        total += entry.text.length;
    }
    return index;
}

/** 解析当前工作空间的外部索引文件绝对路径；没有工作空间目录时返回 null。 */
export function resolveUnifiedIndexFile(configuredRoot?: string, workspaceDir = currentWorkspaceDir()): string | null {
    if (!workspaceDir) return null;
    return `${workspaceRuntimeFolder(UNIFIED_INDEX_FOLDER, configuredRoot, workspaceDir)}/${UNIFIED_INDEX_FILE}`;
}

export async function loadUnifiedSearchIndex(plugin: any, configuredRoot?: string): Promise<IndexLoadResult> {
    const file = resolveUnifiedIndexFile(configuredRoot);
    if (file && isNativeFsAvailable()) {
        try {
            const text = await readTextFile(file);
            if (text) {
                const parsed = JSON.parse(text);
                return {data: sanitizeUnifiedIndex(parsed), location: "external", path: file};
            }
        } catch { /* 索引尚未建立/读取失败 → 空索引 */ }
        return {data: emptyUnifiedIndex(), location: "external", path: file};
    }
    try {
        const raw = await plugin?.loadData?.(UNIFIED_INDEX_STORAGE_KEY);
        let parsed: any = raw;
        if (typeof raw === "string") {
            try {
                parsed = JSON.parse(raw);
            } catch {
                parsed = null;
            }
        }
        return {data: sanitizeUnifiedIndex(parsed), location: "plugin", path: UNIFIED_INDEX_STORAGE_KEY};
    } catch {
        return {data: emptyUnifiedIndex(), location: "plugin", path: UNIFIED_INDEX_STORAGE_KEY};
    }
}

export async function saveUnifiedSearchIndex(
    plugin: any,
    index: UnifiedSearchIndexData,
    configuredRoot?: string,
): Promise<{location: "external" | "plugin" | "none"; path: string}> {
    index.updatedAt = Date.now();
    pruneUnifiedIndex(index);
    const file = resolveUnifiedIndexFile(configuredRoot);
    if (file && isNativeFsAvailable()) {
        try {
            await writeFile(file, JSON.stringify(index));
            return {location: "external", path: file};
        } catch { /* 外部目录不可写 → 回退插件存储 */ }
    }
    try {
        await plugin?.saveData?.(UNIFIED_INDEX_STORAGE_KEY, index);
        return {location: "plugin", path: UNIFIED_INDEX_STORAGE_KEY};
    } catch {
        return {location: "none", path: ""};
    }
}