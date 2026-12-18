// Momentum worklife File Manager (quickAccess) 按功能并入规划器「文件」视图：
// 扫描思源工作空间 /data 下的用户文件（跳过系统目录），聚合存储概览、文件夹树图、
// 文件类型分布、近 12 个月修改活动、最近修改与固定/最近打开列表。
// 不新增模块目录：纯数据逻辑放在这里，界面在 views/files.ts。
import {lsNotebooks, querySQL, readDir} from "../api/file";
import type {DirEntry} from "../types";
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath} from "../utils/system-path";

const PREFS_KEY = "file-manager.json";
const MAX_SCAN_FILES = 30000;
const MAX_PINS = 200;
const MONTH_WINDOW = 12;

// 与 Obsidian vault 中「用户文件」等价的思源 /data 内容：跳过插件/缓存/主题等系统目录。
const IGNORED_DIRS = new Set([
    "storage", "plugins", "widgets", "emojis", "snippets", "templates",
    "themes", "icons", "av", "temp", "trash", ".siyuan", ".git",
]);

export interface WorkspaceFileEntry {
    /** 内核路径（/data/...） */
    path: string;
    /** 相对 /data 的路径 */
    relPath: string;
    name: string;
    /** 小写扩展名（无扩展名时为空字符串） */
    ext: string;
    size: number;
    mtimeMs: number;
    /** 顶层目录名（相对 /data 的第一段；根目录文件为空字符串） */
    folder: string;
    /** .sy 文档对应的块 ID */
    docId?: string;
    /** 显示名称：.sy 文档优先取 SQL 标题，其余为文件名 */
    title: string;
}

export interface FileFolderStat {
    key: string;
    name: string;
    /** 内核目录路径（用于在文件树中定位） */
    path: string;
    count: number;
    size: number;
}

export interface FileTypeStat {
    ext: string;
    count: number;
    size: number;
}

export interface FileMonthStat {
    key: string;
    label: string;
    count: number;
}

export interface FileManagerSnapshot {
    files: WorkspaceFileEntry[];
    folders: FileFolderStat[];
    types: FileTypeStat[];
    months: FileMonthStat[];
    totalCount: number;
    totalSize: number;
    noteCount: number;
    typeCount: number;
    truncated: boolean;
    scannedAt: number;
}

export interface FileManagerPrefs {
    pins: string[];
}

export interface FileManagerPlugin {
    loadData(storageName: string): Promise<any>;
    saveData(storageName: string, content: any): Promise<any>;
}

interface RawFile {
    rel: string;
    name: string;
    size: number;
    mtimeMs: number;
}

export function isIgnoredDataDir(name: string): boolean {
    const n = String(name || "").trim().toLowerCase();
    if (!n) return true;
    if (n.startsWith(".")) return true;
    return IGNORED_DIRS.has(n);
}

export function extensionOf(name: string): string {
    const s = String(name || "");
    const i = s.lastIndexOf(".");
    return i > 0 ? s.slice(i + 1).toLowerCase() : "";
}

export function topFolderOf(relPath: string): string {
    const s = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const i = s.indexOf("/");
    return i > 0 ? s.slice(0, i) : "";
}

function normalizeRelKey(s: string): string {
    return String(s || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let idx = 0;
    const n = Math.min(Math.max(1, limit), items.length);
    await Promise.all(Array.from({length: n}, async () => {
        while (idx < items.length) {
            const item = items[idx++];
            await worker(item);
        }
    }));
}

async function scanWithNativeFs(): Promise<{files: RawFile[]; truncated: boolean} | null> {
    const ws = getWorkspacePath();
    if (!ws) return null;
    const req = getNativeRequire();
    if (!req) return null;
    let fs: any;
    try {
        fs = req("fs");
    } catch {
        return null;
    }
    if (!fs || !fs.promises) return null;
    const root = ws.replace(/\\/g, "/").replace(/\/+$/, "") + "/data";
    try {
        const st = await fs.promises.stat(root);
        if (!st || !st.isDirectory()) return null;
    } catch {
        return null;
    }
    const out: RawFile[] = [];
    let truncated = false;
    const stack: Array<{abs: string; rel: string}> = [{abs: root, rel: ""}];
    while (stack.length) {
        const cur = stack.pop()!;
        let entries: any[];
        try {
            entries = await fs.promises.readdir(cur.abs, {withFileTypes: true});
        } catch {
            continue;
        }
        const filesHere: Array<{abs: string; rel: string; name: string}> = [];
        for (const ent of entries) {
            const name = String(ent?.name || "");
            if (!name) continue;
            const rel = cur.rel ? `${cur.rel}/${name}` : name;
            const abs = `${cur.abs}/${name}`;
            if (ent?.isSymbolicLink?.()) continue;
            if (ent?.isDirectory?.()) {
                if (isIgnoredDataDir(name)) continue;
                stack.push({abs, rel});
                continue;
            }
            if (out.length + filesHere.length >= MAX_SCAN_FILES) {
                truncated = true;
                break;
            }
            filesHere.push({abs, rel, name});
        }
        if (filesHere.length) {
            await mapLimit(filesHere, 32, async (f) => {
                try {
                    const st = await fs.promises.stat(f.abs);
                    if (!st || st.isDirectory()) return;
                    out.push({
                        rel: f.rel,
                        name: f.name,
                        size: Number(st.size) || 0,
                        mtimeMs: Number(st.mtimeMs) || 0,
                    });
                } catch {
                    // 单个文件 stat 失败（权限/被删除）不影响整体扫描
                }
            });
        }
        if (truncated) break;
    }
    return {files: out, truncated};
}

async function scanWithKernelReadDir(): Promise<{files: RawFile[]; truncated: boolean}> {
    const out: RawFile[] = [];
    let truncated = false;
    const stack: Array<{v: string; rel: string}> = [{v: "/data", rel: ""}];
    while (stack.length) {
        const cur = stack.pop()!;
        let entries: DirEntry[] = [];
        try {
            entries = await readDir(cur.v);
        } catch {
            continue;
        }
        for (const ent of entries) {
            const name = String(ent?.name || "");
            if (!name) continue;
            const rel = cur.rel ? `${cur.rel}/${name}` : name;
            if (ent.isDir) {
                if (isIgnoredDataDir(name)) continue;
                stack.push({v: `${cur.v}/${name}`, rel});
                continue;
            }
            if (out.length >= MAX_SCAN_FILES) {
                truncated = true;
                break;
            }
            const mtime = ent.updated ? Date.parse(String(ent.updated)) : NaN;
            out.push({
                rel,
                name,
                size: Number(ent.size) || 0,
                mtimeMs: Number.isFinite(mtime) ? mtime : 0,
            });
        }
        if (truncated) break;
    }
    return {files: out, truncated};
}

async function loadNotebookNames(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
        const list = await lsNotebooks();
        for (const nb of list || []) {
            if (nb && nb.id) map.set(String(nb.id), String(nb.name || nb.id));
        }
    } catch {
        // 拿不到笔记本列表时退回目录 ID 作为显示名
    }
    return map;
}

async function loadDocTitles(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
        const rows = await querySQL("SELECT id, content, box, path FROM blocks WHERE type = 'd' LIMIT 30000") as any[];
        for (const row of rows || []) {
            if (!row) continue;
            const key = normalizeRelKey(`${String(row.box || "")}${String(row.path || "")}`);
            if (!key) continue;
            map.set(key, String(row.content || row.id || ""));
        }
    } catch {
        // SQL 不可用时 .sy 文档用文件 ID 作为标题
    }
    return map;
}

export function buildFileManagerSnapshot(
    rawFiles: RawFile[],
    notebookNames: Map<string, string>,
    docTitles: Map<string, string>,
    truncated: boolean,
    now: Date = new Date(),
): FileManagerSnapshot {
    const files: WorkspaceFileEntry[] = [];
    const folderMap = new Map<string, {count: number; size: number}>();
    const typeMap = new Map<string, {count: number; size: number}>();
    const monthMap = new Map<string, number>();
    let totalSize = 0;
    let noteCount = 0;

    for (const raw of rawFiles) {
        const name = String(raw.name || "");
        const relPath = normalizeRelKey(raw.rel);
        const ext = extensionOf(name);
        const isSy = ext === "sy" || /\.sy$/i.test(name);
        const docId = isSy ? name.replace(/\.sy$/i, "") : undefined;
        const title = isSy ? (docTitles.get(relPath) || docId || name) : name;
        const folder = topFolderOf(relPath);
        const size = Number(raw.size) || 0;
        const mtimeMs = Number(raw.mtimeMs) || 0;
        const entry: WorkspaceFileEntry = {
            path: `/data/${relPath}`,
            relPath,
            name,
            ext,
            size,
            mtimeMs,
            folder,
            docId,
            title,
        };
        files.push(entry);
        totalSize += size;
        if (isSy) noteCount++;

        const fs = folderMap.get(folder) || {count: 0, size: 0};
        fs.count++;
        fs.size += size;
        folderMap.set(folder, fs);

        const extKey = ext || "无扩展名";
        const ts = typeMap.get(extKey) || {count: 0, size: 0};
        ts.count++;
        ts.size += size;
        typeMap.set(extKey, ts);

        if (mtimeMs > 0) {
            const d = new Date(mtimeMs);
            const mk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
            monthMap.set(mk, (monthMap.get(mk) || 0) + 1);
        }
    }

    const folders: FileFolderStat[] = [...folderMap.entries()].map(([key, v]) => ({
        key,
        name: key ? (notebookNames.get(key) || key) : "根目录",
        path: key ? `/data/${key}` : "/data",
        count: v.count,
        size: v.size,
    })).sort((a, b) => b.count - a.count || b.size - a.size || a.name.localeCompare(b.name));

    const types: FileTypeStat[] = [...typeMap.entries()].map(([ext, v]) => ({
        ext,
        count: v.count,
        size: v.size,
    })).sort((a, b) => b.size - a.size || b.count - a.count || a.ext.localeCompare(b.ext));

    const months: FileMonthStat[] = [];
    for (let i = MONTH_WINDOW - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        months.push({key, label: `${d.getMonth() + 1}月`, count: monthMap.get(key) || 0});
    }

    return {
        files,
        folders,
        types,
        months,
        totalCount: files.length,
        totalSize,
        noteCount,
        typeCount: typeMap.size,
        truncated,
        scannedAt: now.getTime(),
    };
}

/** 扫描工作空间 /data 并生成文件管理快照（桌面端优先原生 fs，移动端回退内核 readDir）。 */
export async function scanWorkspaceFiles(): Promise<FileManagerSnapshot> {
    const [rawResult, notebookNames, docTitles] = await Promise.all([
        (async () => (await scanWithNativeFs()) || scanWithKernelReadDir())(),
        loadNotebookNames(),
        loadDocTitles(),
    ]);
    return buildFileManagerSnapshot(rawResult.files, notebookNames, docTitles, rawResult.truncated, new Date());
}

export async function loadFileManagerPrefs(plugin: FileManagerPlugin): Promise<FileManagerPrefs> {
    try {
        const raw = await plugin.loadData(PREFS_KEY);
        const pins = raw && Array.isArray(raw.pins)
            ? (raw.pins as any[]).filter((x): x is string => typeof x === "string" && !!x).slice(0, MAX_PINS)
            : [];
        return {pins: [...new Set(pins)]};
    } catch {
        return {pins: []};
    }
}

export async function saveFileManagerPrefs(plugin: FileManagerPlugin, prefs: FileManagerPrefs): Promise<void> {
    const pins = [...new Set(prefs.pins.filter((x) => typeof x === "string" && !!x))].slice(0, MAX_PINS);
    await plugin.saveData(PREFS_KEY, {pins});
}

export function docPinKey(id: string): string {
    return `doc:${id}`;
}

export function pinKeyOfFile(entry: Pick<WorkspaceFileEntry, "path" | "docId">): string {
    return entry.docId ? docPinKey(entry.docId) : entry.path;
}

export function formatManagerSize(bytes: number): string {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatRelativeTime(ts: number, now: number = Date.now()): string {
    const t = Number(ts) || 0;
    if (!t) return "未知";
    const diff = now - t;
    if (diff >= 0 && diff < 60_000) return "刚刚";
    if (diff >= 0 && diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff >= 0 && diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
    if (diff >= 0 && diff < 30 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`;
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}