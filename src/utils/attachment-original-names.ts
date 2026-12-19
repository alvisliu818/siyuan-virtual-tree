// custom-attachment-location 原始附件名注册表（按功能并入现有附件定位模块）：
// 记住每个附件第一次进入工作区时的文件名，供 {{originalAttachmentFileName}} 使用；
// 整理/重命名/收集后沿用最初名字，不会因为重复套模板而层层堆叠。
import {basename} from "./path";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {getNativeRequire} from "./native-require";

export const ATTACHMENT_ORIGINAL_NAMES_KEY = "attachmentOriginalNames.json";

interface OriginalNameEntry {
    /** 展示用规范化路径（保留原始大小写） */
    path: string;
    originalFileName: string;
}

interface PluginStoreLike {
    loadData?(key: string): Promise<any>;
    saveData?(key: string, data: any): Promise<void>;
}

let pluginRef: PluginStoreLike | null = null;
let entries = new Map<string, OriginalNameEntry>();
let loadedPromise: Promise<void> | null = null;
let dirty = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let flushPromise: Promise<void> | null = null;

function isWindows(): boolean {
    try {
        return /win/i.test(String((globalThis as any)?.navigator?.platform || ""));
    } catch {
        return false;
    }
}

/** 规范化并统一成工作区相对键（/data/... 或绝对路径），Windows 忽略大小写。 */
export function normalizeAttachmentOriginalNamePath(rawPath: string): string {
    let p = String(rawPath || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!p) return "";
    if (!p.startsWith("/") && !/^[A-Za-z]:\//.test(p)) {
        p = p.startsWith("data/") ? "/" + p : `/data/${p}`;
    }
    const ws = String(getWorkspacePath() || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (ws && p.toLowerCase().startsWith(ws.toLowerCase() + "/")) {
        p = p.slice(ws.length);
    }
    return isWindows() ? p.toLowerCase() : p;
}

function displayPath(rawPath: string): string {
    let p = String(rawPath || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!p) return "";
    if (!p.startsWith("/") && !/^[A-Za-z]:\//.test(p)) {
        p = p.startsWith("data/") ? "/" + p : `/data/${p}`;
    }
    return p;
}

function parseStored(raw: any): Record<string, any> | null {
    if (!raw) return null;
    if (typeof raw === "string") {
        try {
            return JSON.parse(raw);
        } catch {
            return null;
        }
    }
    return typeof raw === "object" ? raw : null;
}

/** 插件 onload 时调用：读取持久化注册表并绑定保存器。 */
export function configureAttachmentOriginalNameStore(plugin: PluginStoreLike | null): Promise<void> {
    pluginRef = plugin;
    if (!plugin?.loadData) return Promise.resolve();
    loadedPromise = (async () => {
        try {
            const stored = parseStored(await plugin.loadData?.(ATTACHMENT_ORIGINAL_NAMES_KEY));
            if (!stored) return;
            const list = stored.entries && typeof stored.entries === "object" ? stored.entries : stored.names && typeof stored.names === "object" ? stored.names : null;
            if (list) {
                for (const [key, value] of Object.entries(list as Record<string, any>)) {
                    const orig = typeof value === "string" ? value : String(value?.originalFileName || "");
                    if (!orig) continue;
                    const path = typeof value === "object" && value?.path ? String(value.path) : String(key);
                    const canonical = normalizeAttachmentOriginalNamePath(String(key)) || normalizeAttachmentOriginalNamePath(path);
                    if (!canonical) continue;
                    if (!entries.has(canonical)) entries.set(canonical, {path: displayPath(path), originalFileName: orig});
                }
            } else if (Array.isArray(stored.records)) {
                for (const item of stored.records) {
                    const path = String(item?.path || "");
                    const orig = String(item?.originalFileName || "");
                    const canonical = normalizeAttachmentOriginalNamePath(path);
                    if (canonical && orig && !entries.has(canonical)) entries.set(canonical, {path: displayPath(path), originalFileName: orig});
                }
            }
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 读取原始附件名记录失败:", e);
        }
    })();
    return loadedPromise;
}

export async function waitAttachmentOriginalNamesLoaded(): Promise<void> {
    if (loadedPromise) await loadedPromise;
}

function snapshotStored(): string {
    const entriesObj: Record<string, OriginalNameEntry> = {};
    for (const [key, entry] of entries) entriesObj[key] = entry;
    return JSON.stringify({version: 1, entries: entriesObj});
}

/** 立即把待保存的注册表写入插件存储（测试/卸载前可显式调用）。 */
export async function flushAttachmentOriginalNames(): Promise<void> {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    if (!pluginRef?.saveData || !dirty) return;
    if (flushPromise) {
        await flushPromise;
        if (!dirty) return;
    }
    dirty = false;
    const payload = snapshotStored();
    flushPromise = (async () => {
        try {
            await pluginRef?.saveData?.(ATTACHMENT_ORIGINAL_NAMES_KEY, payload);
        } catch (e) {
            dirty = true;
            console.warn("[siyuan-virtual-tree] 保存原始附件名记录失败:", e);
        } finally {
            flushPromise = null;
        }
    })();
    await flushPromise;
}

function scheduleSave(): void {
    dirty = true;
    if (!pluginRef?.saveData || saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void flushAttachmentOriginalNames();
    }, 200);
}

/** 读取某附件的原始名；没有记录返回空串。 */
export function lookupOriginalAttachmentName(rawPath: string): string {
    const key = normalizeAttachmentOriginalNamePath(rawPath);
    return key ? entries.get(key)?.originalFileName || "" : "";
}

/** 读取原始名；缺失时以当前文件名作为原始名登记（对应参考仓库的 reportUnknown 自动回填）。 */
export function getOriginalAttachmentName(rawPath: string, fallbackName?: string): string {
    const key = normalizeAttachmentOriginalNamePath(rawPath);
    if (!key) return fallbackName || "";
    const existing = entries.get(key);
    if (existing) return existing.originalFileName;
    const name = String(fallbackName || basename(rawPath) || "").trim();
    if (!name) return "";
    entries.set(key, {path: displayPath(rawPath), originalFileName: name});
    scheduleSave();
    return name;
}

/** 附件首次进入工作区时登记原始文件名（已有记录时保留最早的）。 */
export function recordAttachmentOriginalName(rawPath: string, originalFileName: string): void {
    const key = normalizeAttachmentOriginalNamePath(rawPath);
    const name = String(originalFileName || "").trim();
    if (!key || !name) return;
    if (entries.has(key)) {
        // 已有记录时只刷新路径展示，不覆盖最初文件名
        const old = entries.get(key)!;
        if (old.path !== displayPath(rawPath)) {
            entries.set(key, {...old, path: displayPath(rawPath)});
            scheduleSave();
        }
        return;
    }
    entries.set(key, {path: displayPath(rawPath), originalFileName: name});
    scheduleSave();
}

/** 手动把当前文件名设为/覆盖为原始名。 */
export function rememberAttachmentOriginalName(rawPath: string, originalFileName: string): void {
    const key = normalizeAttachmentOriginalNamePath(rawPath);
    const name = String(originalFileName || "").trim();
    if (!key || !name) return;
    entries.set(key, {path: displayPath(rawPath), originalFileName: name});
    scheduleSave();
}

/** 附件移动/改名后把原始名记录跟着迁移。 */
export function moveAttachmentOriginalName(fromPath: string, toPath: string): void {
    const fromKey = normalizeAttachmentOriginalNamePath(fromPath);
    const toKey = normalizeAttachmentOriginalNamePath(toPath);
    if (!toKey || fromKey === toKey) return;
    const old = fromKey ? entries.get(fromKey) : undefined;
    if (fromKey) entries.delete(fromKey);
    const name = old?.originalFileName || basename(fromPath);
    if (name) {
        entries.set(toKey, {path: displayPath(toPath), originalFileName: name});
        scheduleSave();
    }
}

/** 附件删除/合并后移除原始名记录。 */
export function forgetAttachmentOriginalName(rawPath: string): void {
    const key = normalizeAttachmentOriginalNamePath(rawPath);
    if (!key) return;
    if (entries.delete(key)) scheduleSave();
}

export function getAttachmentOriginalNameRecords(): {path: string; originalFileName: string}[] {
    return Array.from(entries.values())
        .map(e => ({path: e.path, originalFileName: e.originalFileName}))
        .sort((a, b) => a.path.localeCompare(b.path));
}

/** 清理已不存在文件的原始名记录；未传 existingPaths 时用桌面端文件系统逐条检查。 */
export function pruneAttachmentOriginalNames(existingPaths?: Iterable<string>): {removed: string[]; remaining: number} {
    let exists: (p: string) => boolean;
    if (existingPaths) {
        const set = new Set(Array.from(existingPaths, p => normalizeAttachmentOriginalNamePath(p)));
        exists = p => set.has(normalizeAttachmentOriginalNamePath(p));
    } else {
        const req = getNativeRequire();
        const fs = req ? req("fs") : null;
        if (!fs) {
            return {removed: [], remaining: entries.size};
        }
        exists = p => {
            try {
                const abs = p.startsWith("/") ? toSystemPath(p) : p;
                return fs.existsSync(abs);
            } catch {
                return false;
            }
        };
    }
    const removed: string[] = [];
    for (const [key, entry] of Array.from(entries.entries())) {
        if (!exists(entry.path)) {
            entries.delete(key);
            removed.push(entry.path);
        }
    }
    if (removed.length) scheduleSave();
    return {removed, remaining: entries.size};
}

export async function clearAttachmentOriginalNames(): Promise<void> {
    entries.clear();
    dirty = true;
    await flushAttachmentOriginalNames();
}

/** 测试用：清空内存表并重新读取存储（不触发保存）。 */
export async function reloadAttachmentOriginalNamesForTest(plugin: PluginStoreLike): Promise<void> {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    entries = new Map();
    dirty = false;
    loadedPromise = null;
    await configureAttachmentOriginalNameStore(plugin);
}