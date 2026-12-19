// 任意文件/文件夹的自定义属性存储（对齐 Obsidian file-props 属性语义）。
// 数据持久化在插件数据文件 file-props.json，key 为归一化路径；不要求目标文件
// 是可写文本，也不限制必须位于库内。Markdown frontmatter 仍由 file-props-dialog
// 的另一套编辑器负责，两者互不覆盖。
import type {Plugin} from "siyuan";

export const FILE_PROPS_STORAGE = "file-props.json";
export const TAGS_PROP_KEY = "tags";

export interface StoredFileProp {
    value: string;
    updatedAt: number;
}

export interface StoredFilePropsRecord {
    isDir: boolean;
    updatedAt: number;
    props: Record<string, StoredFileProp>;
}

export interface FilePropsStoreData {
    version: 1;
    records: Record<string, StoredFilePropsRecord>;
}

export interface FilePropsRow {
    path: string;
    isDir: boolean;
    key: string;
    value: string;
    updatedAt: number;
}

export interface FilePropsFilter {
    key?: string;
    value?: string;
    folder?: string;
    ext?: string;
    path?: string;
    limit?: number;
}

const locks = new WeakMap<object, Promise<unknown>>();

function emptyStore(): FilePropsStoreData {
    return {version: 1, records: {}};
}

function parseStored(raw: unknown): FilePropsStoreData {
    let value: any = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return emptyStore();
        }
    }
    if (!value || typeof value !== "object") return emptyStore();
    const src = (value as any).records && typeof (value as any).records === "object"
        ? (value as any).records
        : (value as any).version === 1 ? (value as any).records : value;
    const out = emptyStore();
    if (!src || typeof src !== "object") return out;
    for (const [rawPath, rec] of Object.entries(src as Record<string, any>)) {
        if (!rec || typeof rec !== "object") continue;
        const isDir = !!rec.isDir;
        const path = normalizeFilePropPath(rawPath, isDir);
        if (!path) continue;
        const props: Record<string, StoredFileProp> = {};
        if (rec.props && typeof rec.props === "object") {
            for (const [key, p] of Object.entries(rec.props as Record<string, any>)) {
                const k = String(key || "").trim();
                if (!k) continue;
                const value = typeof p === "object" && p !== null ? p.value : p;
                const updatedAt = typeof p === "object" && p !== null && Number.isFinite(Number(p.updatedAt))
                    ? Number(p.updatedAt)
                    : Number(rec.updatedAt) || 0;
                props[k] = {value: String(value ?? ""), updatedAt};
            }
        }
        if (!Object.keys(props).length) continue;
        out.records[path] = {
            isDir,
            updatedAt: Number(rec.updatedAt) || Date.now(),
            props,
        };
    }
    return out;
}

export function normalizeFilePropPath(raw: string, isDir = false): string {
    let p = String(raw ?? "").trim().replace(/\\/g, "/");
    p = p.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+/g, "/");
    while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    if (p === "." || p === "/") p = "";
    if (isDir) p = p.replace(/\/+$/, "");
    return p;
}

export async function loadFilePropsStore(plugin: Plugin | any): Promise<FilePropsStoreData> {
    if (!plugin?.loadData) return emptyStore();
    try {
        return parseStored(await plugin.loadData(FILE_PROPS_STORAGE));
    } catch {
        return emptyStore();
    }
}

export async function saveFilePropsStore(plugin: Plugin | any, data: FilePropsStoreData): Promise<void> {
    if (!plugin?.saveData) throw new Error("当前插件不支持持久化自定义属性");
    await plugin.saveData(FILE_PROPS_STORAGE, data);
}

async function withStoreLock<T>(plugin: Plugin | any, fn: (data: FilePropsStoreData) => Promise<T> | T): Promise<T> {
    const key = (plugin && typeof plugin === "object") ? plugin : moduleLocksKey;
    const prev = locks.get(key) || Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
        const data = await loadFilePropsStore(plugin);
        return await fn(data);
    });
    locks.set(key, run.catch(() => undefined));
    return run;
}

const moduleLocksKey = {};

export async function listFileProps(plugin: Plugin | any, rawPath: string): Promise<FilePropsRow[]> {
    const path = normalizeFilePropPath(rawPath);
    if (!path) return [];
    const data = await loadFilePropsStore(plugin);
    const rec = data.records[path];
    if (!rec) return [];
    return Object.entries(rec.props)
        .map(([key, p]) => ({
            path,
            isDir: rec.isDir,
            key,
            value: p.value,
            updatedAt: p.updatedAt,
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
}

export async function setFileProp(
    plugin: Plugin | any,
    rawPath: string,
    rawKey: string,
    value: string,
    isDir = false,
): Promise<FilePropsRow> {
    const path = normalizeFilePropPath(rawPath, isDir);
    const key = String(rawKey ?? "").trim();
    if (!path) throw new Error("路径不能为空");
    if (!key) throw new Error("属性名不能为空");
    const now = Date.now();
    const outValue = String(value ?? "");
    await withStoreLock(plugin, async (data) => {
        const existing = data.records[path];
        const rec: StoredFilePropsRecord = existing || {isDir: !!isDir, updatedAt: now, props: {}};
        rec.isDir = !!isDir;
        rec.updatedAt = now;
        rec.props[key] = {value: outValue, updatedAt: now};
        data.records[path] = rec;
        await saveFilePropsStore(plugin, data);
    });
    return {path, isDir: !!isDir, key, value: outValue, updatedAt: now};
}

export async function deleteFileProp(plugin: Plugin | any, rawPath: string, rawKey: string): Promise<boolean> {
    const path = normalizeFilePropPath(rawPath);
    const key = String(rawKey ?? "").trim();
    if (!path || !key) return false;
    return withStoreLock(plugin, async (data) => {
        const rec = data.records[path];
        if (!rec || !rec.props[key]) return false;
        delete rec.props[key];
        if (Object.keys(rec.props).length === 0) {
            delete data.records[path];
        } else {
            rec.updatedAt = Date.now();
            data.records[path] = rec;
        }
        await saveFilePropsStore(plugin, data);
        return true;
    });
}

export async function clearFileProps(plugin: Plugin | any, rawPath: string): Promise<boolean> {
    const path = normalizeFilePropPath(rawPath);
    if (!path) return false;
    return withStoreLock(plugin, async (data) => {
        if (!data.records[path]) return false;
        delete data.records[path];
        await saveFilePropsStore(plugin, data);
        return true;
    });
}

function extOf(path: string): string {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return "";
    return name.slice(dot + 1).toLowerCase();
}

export function queryFileProps(data: FilePropsStoreData, filter: FilePropsFilter = {}, defaultLimit = 500): FilePropsRow[] {
    const key = String(filter.key ?? "").trim();
    const value = String(filter.value ?? "").trim().toLowerCase();
    const rawFolder = String(filter.folder ?? "").trim().replace(/\\/g, "/");
    const folder = normalizeFilePropPath(rawFolder, true);
    const ext = String(filter.ext ?? "").trim().replace(/^\./, "").toLowerCase();
    const pathQ = String(filter.path ?? "").trim().toLowerCase().replace(/\\/g, "/");
    const limitRaw = Number(filter.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : defaultLimit;
    const rows: FilePropsRow[] = [];
    for (const [path, rec] of Object.entries(data.records || {})) {
        const lowerPath = path.toLowerCase();
        if (folder) {
            const lowerFolder = folder.toLowerCase();
            const inFolder = lowerPath === lowerFolder || lowerPath.startsWith(lowerFolder + "/");
            if (!inFolder) continue;
        }
        if (ext && extOf(path) !== ext) continue;
        if (pathQ && !lowerPath.includes(pathQ)) continue;
        for (const [propKey, p] of Object.entries(rec.props || {})) {
            if (key && propKey !== key) continue;
            if (value && !String(p.value ?? "").toLowerCase().includes(value)) continue;
            rows.push({
                path,
                isDir: !!rec.isDir,
                key: propKey,
                value: p.value,
                updatedAt: p.updatedAt,
            });
        }
    }
    rows.sort((a, b) => a.path.localeCompare(b.path) || a.key.localeCompare(b.key));
    return rows.slice(0, limit);
}

export async function queryFilePropsFromStore(plugin: Plugin | any, filter: FilePropsFilter = {}): Promise<FilePropsRow[]> {
    const data = await loadFilePropsStore(plugin);
    return queryFileProps(data, filter);
}

/** 解析 tags 属性：多分隔符、去 #、去空、去重保序（与参考实现一致）。 */
export function parseTagValue(v: string): string[] {
    const out: string[] = [];
    for (const raw of String(v ?? "").split(/[,，、;；\s]+/)) {
        const name = raw.trim().replace(/^#+/, "").trim();
        if (name && !out.includes(name)) out.push(name);
    }
    return out;
}

/** 归一 tags 写入格式。 */
export function formatTagValue(names: string[]): string {
    const out: string[] = [];
    for (const n of names) {
        const name = String(n ?? "").trim().replace(/^#+/, "").trim();
        if (name && !out.includes(name)) out.push(name);
    }
    return out.join(", ");
}

/** 汇总全库自定义属性 tags + 现有标签库，供标签编辑器点选建议。 */
export async function collectFilePropTagSuggestions(plugin: Plugin | any): Promise<string[]> {
    const out: string[] = [];
    const add = (names: string[]) => {
        for (const n of names) if (n && !out.includes(n)) out.push(n);
    };
    try {
        const data = await loadFilePropsStore(plugin);
        for (const rec of Object.values(data.records)) {
            const tagsProp = rec.props?.[TAGS_PROP_KEY];
            if (tagsProp) add(parseTagValue(tagsProp.value));
        }
    } catch {
        // 忽略读取失败，仍可回退到标签库建议
    }
    try {
        const mod = await import("../tags/tag-store");
        for (const t of mod.getAllTags() || []) add([String((t as any)?.name || (t as any)?.id || "")]);
    } catch {
        // 标签库未初始化时忽略
    }
    return out.sort((a, b) => a.localeCompare(b));
}