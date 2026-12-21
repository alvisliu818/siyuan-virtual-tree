// 外部重命名处理（external-rename-handler 的思源桌面端实现）。
//
// 监听 /data 下在思源之外发生的文件改名/移动：
// - 启动时把当前路径的 inode + birthtime 快照持久化到 external-rename.json，
//   下次启动按同一 inode + birthtime、旧路径已不存在、新路径存在识别「离线重命名」；
// - 运行时用 fs.watch 监听 /data（递归）并辅以目录 mtime 轮询，识别实时重命名；
// - 识别到重命名后，复用 link-rewrite 的批量改写逻辑自动更新双链 / Markdown
//   链接（可关），改写前记录本地版本，并把事件写入最近记录供「外部重命名处理」对话框查看。
import {showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath} from "./system-path";
import {collectLinkRewritesBatch, applyLinkRewrites} from "./link-rewrite";
import {collectScanRoots} from "./wikilink";
import {readTextFile} from "../api/file";
import {recordVersion} from "../version-control/file-versions";
import {migrateAudioMediaPaths} from "./audio-media-rename";

const STORAGE_KEY = "external-rename.json";
const MAX_EVENTS = 60;
const MAX_FILES = 30000;
const MAX_DIRS = 12000;

export interface ExternalRenameSettings {
    /** 监听外部文件重命名（桌面端） */
    enabled: boolean;
    /** 启动时识别关闭期间发生的重命名（离线重命名） */
    detectOffline: boolean;
    /** 识别后自动更新双链 / Markdown 链接 */
    autoUpdateLinks: boolean;
    /** 目录 mtime 轮询间隔（毫秒，0 关闭） */
    pollIntervalMs: number;
    /** 删除/重命名判定延迟（毫秒，合并同一批文件事件） */
    deleteTimeoutMs: number;
}

export const DEFAULT_EXTERNAL_RENAME_SETTINGS: ExternalRenameSettings = {
    enabled: true,
    detectOffline: true,
    autoUpdateLinks: true,
    pollIntervalMs: 2000,
    deleteTimeoutMs: 500,
};

export interface ExternalRenameEvent {
    id: string;
    at: number;
    oldPath: string;
    newPath: string;
    kind: "live" | "offline";
    status: "updated" | "no-links" | "skipped" | "failed";
    files: number;
    links: number;
    message?: string;
}

interface TrackedEntry {
    ino: number;
    birthtimeMs: number;
    mtimeMs: number;
    size: number;
}

interface ExternalRenameStore {
    settings: ExternalRenameSettings;
    map: Record<string, TrackedEntry>;
    events: ExternalRenameEvent[];
    lastScanAt: number;
}

export interface ExternalRenameStatus {
    available: boolean;
    workspace: string;
    tracked: number;
    watcherActive: boolean;
    pollingActive: boolean;
    lastScanAt: number;
    settings: ExternalRenameSettings;
    events: ExternalRenameEvent[];
    message?: string;
}

export interface ExternalRenameController {
    readonly kind: "external-rename-handler";
    getStatus(): ExternalRenameStatus;
    scanNow(source?: "manual" | "watch" | "init"): Promise<{renames: ExternalRenameEvent[]; tracked: number}>;
    updateSettings(patch: Partial<ExternalRenameSettings>): Promise<ExternalRenameSettings>;
    clearEvents(): Promise<void>;
    resetSnapshot(): Promise<{tracked: number}>;
    dispose(): void;
}

interface ScanFile extends TrackedEntry {
    path: string;
}

// /data 下由思源内核/插件管理、与笔记改名无关的顶层目录
const EXCLUDE_TOP = new Set([
    ".siyuan", "storage", "plugins", "temp", "trash", "emojis", "snippets",
    "widgets", "appearance", "conf", "node_modules",
]);

function clamp(n: unknown, min: number, max: number, fallback: number): number {
    const v = Number(n);
    if (!Number.isFinite(v)) return fallback;
    return Math.max(min, Math.min(max, Math.round(v)));
}

function sanitizeSettings(raw: any): ExternalRenameSettings {
    const s = raw && typeof raw === "object" ? raw : {};
    return {
        enabled: s.enabled !== false,
        detectOffline: s.detectOffline !== false,
        autoUpdateLinks: s.autoUpdateLinks !== false,
        pollIntervalMs: clamp(s.pollIntervalMs, 0, 600000, DEFAULT_EXTERNAL_RENAME_SETTINGS.pollIntervalMs),
        deleteTimeoutMs: clamp(s.deleteTimeoutMs, 0, 60000, DEFAULT_EXTERNAL_RENAME_SETTINGS.deleteTimeoutMs),
    };
}

function sanitizeEntry(raw: any): TrackedEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const ino = Number(raw.ino);
    const birthtimeMs = Number(raw.birthtimeMs);
    const mtimeMs = Number(raw.mtimeMs);
    const size = Number(raw.size);
    if (!Number.isFinite(ino) || !Number.isFinite(birthtimeMs)) return null;
    return {
        ino,
        birthtimeMs: Math.floor(birthtimeMs),
        mtimeMs: Number.isFinite(mtimeMs) ? Math.round(mtimeMs) : 0,
        size: Number.isFinite(size) ? size : 0,
    };
}

function sanitizeStore(raw: any): ExternalRenameStore {
    const src = typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw && typeof raw === "object" ? raw : {});
    const map: Record<string, TrackedEntry> = {};
    if (src.map && typeof src.map === "object") {
        for (const [path, entry] of Object.entries(src.map)) {
            if (!path.startsWith("/")) continue;
            const clean = sanitizeEntry(entry);
            if (clean) map[path] = clean;
        }
    }
    const events: ExternalRenameEvent[] = [];
    if (Array.isArray(src.events)) {
        for (const e of src.events.slice(0, MAX_EVENTS)) {
            if (!e || typeof e !== "object" || !e.oldPath || !e.newPath) continue;
            events.push({
                id: typeof e.id === "string" && e.id ? e.id : newEventId(),
                at: Number.isFinite(Number(e.at)) ? Number(e.at) : Date.now(),
                oldPath: String(e.oldPath),
                newPath: String(e.newPath),
                kind: e.kind === "offline" ? "offline" : "live",
                status: ["updated", "no-links", "skipped", "failed"].includes(String(e.status)) ? e.status : "skipped",
                files: Number.isFinite(Number(e.files)) ? Number(e.files) : 0,
                links: Number.isFinite(Number(e.links)) ? Number(e.links) : 0,
                message: typeof e.message === "string" ? e.message : undefined,
            });
        }
    }
    return {
        settings: sanitizeSettings(src.settings),
        map,
        events,
        lastScanAt: Number.isFinite(Number(src.lastScanAt)) ? Number(src.lastScanAt) : 0,
    };
}

function newEventId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function shortPath(path: string): string {
    const parts = String(path).split("/").filter(Boolean);
    if (parts.length <= 3) return path;
    return `…/${parts.slice(-2).join("/")}`;
}

function trackableFile(name: string): boolean {
    const lower = name.toLowerCase();
    if (lower.startsWith(".")) return false;
    if (lower.endsWith(".sy") || lower.endsWith(".sy.tmp")) return false;
    return true;
}

function shouldSkipDir(parentKernel: string, name: string): boolean {
    if (!name || name.startsWith(".")) return true;
    if (name === "node_modules") return true;
    if (parentKernel === "/data" && EXCLUDE_TOP.has(name)) return true;
    return false;
}

function ignoreWatchName(rel: string): boolean {
    const norm = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!norm) return false;
    const parts = norm.split("/");
    if (parts.some(p => p === "node_modules" || p.startsWith("."))) return true;
    if (EXCLUDE_TOP.has(parts[0])) return true;
    const base = parts[parts.length - 1] || "";
    const lower = base.toLowerCase();
    if (lower.endsWith(".sy") || lower.endsWith(".sy.tmp") || lower.endsWith(".tmp")) return true;
    return false;
}

function sameIdentity(a: {ino: number; birthtimeMs: number}, b: {ino: number; birthtimeMs: number}): boolean {
    return a.ino === b.ino && Math.abs(Math.floor(a.birthtimeMs) - Math.floor(b.birthtimeMs)) <= 2;
}

interface FileSystemDeps {
    fs: any;
    path: any;
    timers: any;
}

function loadNodeMods(): FileSystemDeps | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        const fs = req("fs");
        const path = req("path");
        const timers = req("timers");
        if (!fs?.readdirSync || !fs?.statSync || !fs?.watch || !path?.join || !timers?.setTimeout) return null;
        return {fs, path, timers};
    } catch {
        return null;
    }
}

async function walkData(dataRoot: string, deps: FileSystemDeps): Promise<{files: Map<string, TrackedEntry>; dirMtimes: Map<string, number>; truncated: boolean}> {
    const {fs, path: pathMod} = deps;
    const files = new Map<string, TrackedEntry>();
    const dirMtimes = new Map<string, number>();
    let dirCount = 0;
    let truncated = false;
    const stack: Array<{abs: string; kernel: string}> = [{abs: dataRoot, kernel: "/data"}];
    while (stack.length) {
        const cur = stack.pop()!;
        dirCount++;
        if (dirCount > MAX_DIRS) { truncated = true; break; }
        let entries: any[];
        try {
            entries = fs.readdirSync(cur.abs, {withFileTypes: true});
        } catch {
            continue;
        }
        try {
            const st = fs.statSync(cur.abs);
            dirMtimes.set(cur.kernel, Number(st.mtimeMs) || 0);
        } catch { /* ignore */ }
        for (const de of entries) {
            const name = String(de.name || "");
            if (!name) continue;
            const abs = pathMod.join(cur.abs, name);
            const kernel = `${cur.kernel}/${name}`;
            if (de.isSymbolicLink?.()) continue;
            if (de.isDirectory?.()) {
                if (shouldSkipDir(cur.kernel, name)) continue;
                stack.push({abs, kernel});
                continue;
            }
            if (!de.isFile?.() || !trackableFile(name)) continue;
            if (files.size >= MAX_FILES) { truncated = true; continue; }
            try {
                const st = fs.statSync(abs);
                if (!st.isFile()) continue;
                files.set(kernel, {
                    ino: Number(st.ino),
                    birthtimeMs: Math.floor(Number(st.birthtimeMs) || 0),
                    mtimeMs: Math.round(Number(st.mtimeMs) || 0),
                    size: Number(st.size) || 0,
                });
            } catch { /* 文件可能在扫描期间又被移动，下一轮再处理 */ }
        }
    }
    return {files, dirMtimes, truncated};
}

function dirMtimesChanged(prev: Map<string, number>, next: Map<string, number>): boolean {
    if (prev.size !== next.size) return true;
    for (const [k, v] of next) {
        if (!prev.has(k) || Math.abs((prev.get(k) || 0) - v) > 1) return true;
    }
    return false;
}

async function pollDirMtimes(dataRoot: string, deps: FileSystemDeps): Promise<Map<string, number> | null> {
    const {fs, path: pathMod} = deps;
    const map = new Map<string, number>();
    let dirs = 0;
    const stack: Array<{abs: string; kernel: string}> = [{abs: dataRoot, kernel: "/data"}];
    while (stack.length) {
        const cur = stack.pop()!;
        dirs++;
        if (dirs > MAX_DIRS) break;
        let entries: any[];
        try {
            entries = fs.readdirSync(cur.abs, {withFileTypes: true});
        } catch {
            continue;
        }
        try {
            const st = fs.statSync(cur.abs);
            map.set(cur.kernel, Number(st.mtimeMs) || 0);
        } catch { /* ignore */ }
        for (const de of entries) {
            const name = String(de.name || "");
            if (!name || de.isSymbolicLink?.() || !de.isDirectory?.()) continue;
            if (shouldSkipDir(cur.kernel, name)) continue;
            stack.push({abs: pathMod.join(cur.abs, name), kernel: `${cur.kernel}/${name}`});
        }
    }
    return map;
}

function createController(plugin: Plugin, deps: FileSystemDeps): ExternalRenameController {
    let store: ExternalRenameStore = {settings: {...DEFAULT_EXTERNAL_RENAME_SETTINGS}, map: {}, events: [], lastScanAt: 0};
    let disposed = false;
    let started = false;
    let startAttempts = 0;
    let rootWaitAttempts = 0;
    let watcher: any = null;
    let pollTimer: number | undefined;
    let scanTimer: number | undefined;
    let saveTimer: number | undefined;
    let workspace = "";
    let dataRoot = "";
    let dirMtimes = new Map<string, number>();
    let lastError = "";
    let scanChain: Promise<any> = Promise.resolve();
    let scheduledSource: "watch" | "manual" | "init" = "watch";
    let lastScanAtMemory = 0;
    let eventsMemory: ExternalRenameEvent[] = [];
    const state = {watcherActive: false, pollingActive: false};

    const persistNow = async (): Promise<void> => {
        if (saveTimer !== undefined) {
            deps.timers.clearTimeout(saveTimer);
            saveTimer = undefined;
        }
        if (!plugin) return;
        try {
            await plugin.saveData(STORAGE_KEY, store);
        } catch { /* 持久化失败不影响监听 */ }
    };

    const scheduleSave = (): void => {
        if (saveTimer !== undefined) return;
        saveTimer = deps.timers.setTimeout(() => {
            saveTimer = undefined;
            void persistNow();
        }, 350);
    };

    const addEvent = (ev: Omit<ExternalRenameEvent, "id" | "at">): ExternalRenameEvent => {
        const item: ExternalRenameEvent = {...ev, id: newEventId(), at: Date.now()};
        store.events.unshift(item);
        if (store.events.length > MAX_EVENTS) store.events.length = MAX_EVENTS;
        eventsMemory = store.events.slice();
        return item;
    };

    const stopWatcher = (): void => {
        if (scanTimer !== undefined) {
            deps.timers.clearTimeout(scanTimer);
            scanTimer = undefined;
        }
        if (pollTimer !== undefined) {
            deps.timers.clearInterval(pollTimer);
            pollTimer = undefined;
        }
        if (watcher) {
            try { watcher.close(); } catch { /* ignore */ }
            watcher = null;
        }
        state.watcherActive = false;
        state.pollingActive = false;
    };

    const scheduleScan = (source: "watch" | "manual" | "init" = "watch"): void => {
        if (disposed || !started) return;
        scheduledSource = source;
        // 合并同一批文件事件，但不用新事件无限重置计时器（否则持续写入的无关目录会让扫描永远不触发）
        if (scanTimer !== undefined) return;
        const delay = Math.max(120, store.settings.deleteTimeoutMs || 0);
        scanTimer = deps.timers.setTimeout(() => {
            scanTimer = undefined;
            void controller.scanNow(scheduledSource).catch((e: any) => {
                lastError = String(e?.message || e);
            });
        }, delay);
    };

    const startWatchers = (): void => {
        stopWatcher();
        if (disposed || !started || !store.settings.enabled) return;
        try {
            watcher = deps.fs.watch(dataRoot, {recursive: true, persistent: false}, (_event: string, filename: any) => {
                if (filename && ignoreWatchName(String(filename))) return;
                scheduleScan("watch");
            });
            state.watcherActive = true;
        } catch (e: any) {
            lastError = `文件监听启动失败：${e?.message || e}`;
        }
        if (store.settings.pollIntervalMs > 0) {
            state.pollingActive = true;
            pollTimer = deps.timers.setInterval(() => {
                if (disposed) return;
                void (async () => {
                    try {
                        const next = await pollDirMtimes(dataRoot, deps);
                        if (!next) return;
                        if (dirMtimes.size === 0) { dirMtimes = next; return; }
                        if (dirMtimesChanged(dirMtimes, next)) {
                            dirMtimes = next;
                            scheduleScan("watch");
                        }
                    } catch { /* ignore poll errors */ }
                })();
            }, store.settings.pollIntervalMs);
        }
    };

    const doScan = async (source: "manual" | "watch" | "init"): Promise<{renames: ExternalRenameEvent[]; tracked: number}> => {
        if (!dataRoot) return {renames: [], tracked: Object.keys(store.map).length};
        const scanned = await walkData(dataRoot, deps);
        const current = scanned.files;
        dirMtimes = scanned.dirMtimes;
        const prev = store.map || {};
        const oldByIno = new Map<number, Array<{path: string; entry: TrackedEntry}>>();
        for (const [path, entry] of Object.entries(prev)) {
            const list = oldByIno.get(entry.ino) || [];
            list.push({path, entry});
            oldByIno.set(entry.ino, list);
        }
        const claimedOld = new Set<string>();
        const renames: Array<{oldPath: string; newPath: string}> = [];
        for (const [path, entry] of current) {
            const before = prev[path];
            if (before && sameIdentity(before, entry)) continue;
            const candidates = oldByIno.get(entry.ino) || [];
            const hit = candidates.find(c =>
                c.path !== path
                && !current.has(c.path)
                && !claimedOld.has(c.path)
                && sameIdentity(c.entry, entry),
            );
            if (hit) {
                claimedOld.add(hit.path);
                renames.push({oldPath: hit.path, newPath: path});
            }
        }
        // map 变更检测（保持内存 map 最新，同时决定是否需要落盘）
        let mapChanged = false;
        const prevKeys = Object.keys(prev);
        if (prevKeys.length !== current.size) mapChanged = true;
        if (!mapChanged) {
            for (const [path, entry] of current) {
                const before = prev[path];
                if (!before || before.ino !== entry.ino || before.birthtimeMs !== entry.birthtimeMs || before.size !== entry.size || before.mtimeMs !== entry.mtimeMs) {
                    mapChanged = true;
                    break;
                }
            }
        }
        const nextMap: Record<string, TrackedEntry> = {};
        for (const [path, entry] of current) nextMap[path] = entry;
        store.map = nextMap;
        lastScanAtMemory = Date.now();
        store.lastScanAt = lastScanAtMemory;

        const out: ExternalRenameEvent[] = [];
        const offlineAllowed = source !== "init" || store.settings.detectOffline;
        if (renames.length && offlineAllowed) {
            const kind: "live" | "offline" = source === "init" ? "offline" : "live";
            // 外部重命名后同步迁移音频媒体数据（sidecar、媒体标记/章节、音乐库收藏与歌单、转写队列）
            for (const r of renames) {
                try {
                    const migrated = await migrateAudioMediaPaths(r.oldPath, r.newPath);
                    if (migrated.errors.length) {
                        console.warn("[siyuan-file-editor] 迁移外部重命名音频媒体数据存在错误:", migrated.errors);
                    }
                } catch (e) {
                    console.warn("[siyuan-file-editor] 迁移外部重命名音频媒体数据失败:", e);
                }
                try {
                    window.dispatchEvent(new CustomEvent("syfe:audio-profile-paths-moved", {detail: {oldPath: r.oldPath, newPath: r.newPath}}));
                } catch {
                    // 非浏览器环境忽略
                }
            }
            let result = {files: 0, links: 0, errors: [] as string[]};
            let repairFailed = "";
            if (store.settings.autoUpdateLinks) {
                try {
                    const mappings = renames.map(r => ({oldPath: r.oldPath, newPath: r.newPath}));
                    const sources = await collectLinkRewritesBatch(mappings, {assumeBareOld: true});
                    for (const src of sources) {
                        try {
                            const oldText = await readTextFile(src.path);
                            if (typeof oldText === "string") recordVersion(src.path, oldText, {force: true});
                        } catch { /* 版本记录失败不阻止链接更新 */ }
                    }
                    result = await applyLinkRewrites(sources);
                } catch (e: any) {
                    repairFailed = String(e?.message || e);
                }
            }
            const status: ExternalRenameEvent["status"] = repairFailed || result.errors.length
                ? "failed"
                : !store.settings.autoUpdateLinks
                    ? "skipped"
                    : result.links > 0 ? "updated" : "no-links";
            for (const r of renames) {
                const ev = addEvent({
                    oldPath: r.oldPath,
                    newPath: r.newPath,
                    kind,
                    status,
                    files: result.files,
                    links: result.links,
                    message: repairFailed || result.errors.join("; ") || undefined,
                });
                out.push(ev);
            }
            if (out.length) {
                const head = out.length === 1
                    ? `外部重命名：${shortPath(out[0].oldPath)} → ${shortPath(out[0].newPath)}`
                    : `检测到 ${out.length} 项外部重命名`;
                if (status === "updated") {
                    showMessage(`${head}，已更新 ${result.files} 篇笔记 ${result.links} 处链接`, 5000, "info");
                } else if (status === "no-links") {
                    showMessage(`${head}，未发现需要更新的链接`, 4500, "info");
                } else if (status === "skipped") {
                    showMessage(`${head}（未开启自动更新链接）`, 4500, "info");
                } else {
                    showMessage(`${head}，链接更新失败：${repairFailed || result.errors[0] || "未知错误"}`, 6500, "error");
                }
            }
        } else if (renames.length && source === "init" && !store.settings.detectOffline) {
            // 关闭离线识别时静默更新 map，不提示、不改链接
            mapChanged = true;
        }
        if (mapChanged || out.length) {
            await persistNow();
        } else if (source === "manual") {
            await persistNow();
        }
        return {renames: out, tracked: current.size};
    };

    const controller: ExternalRenameController = {
        get kind(): "external-rename-handler" { return "external-rename-handler"; },
        getStatus(): ExternalRenameStatus {
            return {
                available: !!dataRoot || !lastError && !!workspace,
                workspace,
                tracked: Object.keys(store.map).length,
                watcherActive: state.watcherActive,
                pollingActive: state.pollingActive,
                lastScanAt: lastScanAtMemory || store.lastScanAt,
                settings: {...store.settings},
                events: (store.events || []).map(e => ({...e})),
                message: lastError || undefined,
            };
        },
        scanNow(source: "manual" | "watch" | "init" = "manual") {
            const run = scanChain.then(() => doScan(source));
            scanChain = run.catch(() => undefined);
            return run;
        },
        async updateSettings(patch: Partial<ExternalRenameSettings>): Promise<ExternalRenameSettings> {
            store.settings = sanitizeSettings({...store.settings, ...patch});
            if (started) {
                if (store.settings.enabled) startWatchers();
                else stopWatcher();
            }
            await persistNow();
            return {...store.settings};
        },
        async clearEvents(): Promise<void> {
            store.events = [];
            eventsMemory = [];
            await persistNow();
        },
        async resetSnapshot(): Promise<{tracked: number}> {
            if (!dataRoot) return {tracked: 0};
            const scanned = await walkData(dataRoot, deps);
            dirMtimes = scanned.dirMtimes;
            const next: Record<string, TrackedEntry> = {};
            for (const [path, entry] of scanned.files) next[path] = entry;
            store.map = next;
            lastScanAtMemory = Date.now();
            store.lastScanAt = lastScanAtMemory;
            await persistNow();
            return {tracked: scanned.files.size};
        },
        dispose(): void {
            disposed = true;
            stopWatcher();
            if (saveTimer !== undefined) {
                deps.timers.clearTimeout(saveTimer);
                saveTimer = undefined;
            }
            void persistNow();
        },
    };

    const begin = async (): Promise<void> => {
        try {
            const raw = await plugin.loadData(STORAGE_KEY);
            store = sanitizeStore(raw);
            eventsMemory = store.events.slice();
            lastScanAtMemory = store.lastScanAt || 0;
        } catch {
            store = {settings: {...DEFAULT_EXTERNAL_RENAME_SETTINGS}, map: {}, events: [], lastScanAt: 0};
        }
        if (disposed) return;
        const beginScanAndWatch = (): void => {
            dataRoot = deps.path.join(workspace, "data");
            started = true;
            try {
                // 初次扫描识别关闭期间的重命名，并建立 inode 快照
                const run = scanChain.then(() => doScan("init"));
                scanChain = run.catch(() => undefined);
                void run.catch((e: any) => { lastError = String(e?.message || e); });
            } catch (e: any) {
                lastError = String(e?.message || e);
            }
            startWatchers();
        };
        const tryStart = (): void => {
            if (disposed) return;
            workspace = getWorkspacePath();
            if (!workspace) {
                startAttempts++;
                if (startAttempts <= 24) deps.timers.setTimeout(tryStart, 500);
                else lastError = "未取得思源工作空间路径，外部重命名监听未启动";
                return;
            }
            // 离线重命名要靠挂载根/文件树根做链接改写；等布局恢复出扫描根再启动初始扫描
            try {
                if (collectScanRoots().length === 0 && rootWaitAttempts < 30) {
                    rootWaitAttempts++;
                    deps.timers.setTimeout(tryStart, 500);
                    return;
                }
            } catch { /* ignore */ }
            beginScanAndWatch();
        };
        tryStart();
    };
    void begin();

    return controller;
}

export async function initExternalRenameHandler(plugin: Plugin): Promise<ExternalRenameController | null> {
    const deps = loadNodeMods();
    if (!deps) return null;
    try {
        return createController(plugin, deps);
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 外部重命名监听初始化失败:", e);
        return null;
    }
}