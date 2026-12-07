// 属性画廊(vault-explorer 的思源轻量版)。
//
// 只读扫描 Markdown 的 YAML frontmatter,把顶层属性整理成可筛选的卡片数据:
//   - 扫描 /data 与当前挂载根,跳过插件/存储等系统目录;
//   - 解析标量、行内数组、块数组和常见引号;
//   - 识别 cover/image/banner 等封面字段与 tags;
//   - 不改文件,不做语义推断,字段值保持原始文本。
import {basename, dirname, extname, joinPath, normalizePath, isRemotePath} from "./path";
import {readDir, readTextFile} from "../api/file";
import {collectScanRoots} from "./wikilink";
import {getIndexFilter, getIndexFilterText} from "./config";
import {isPathIndexable} from "./index-filter";
import {COVER_KEYS, parsePropertyNote, parsePropertyFields, resolveNoteFile, splitFrontmatter, updatedTimeMs, type PropertyNote} from "./property-parse";
import {currentScanVersion} from "./scan-cache";
import {daemonRpc, isDaemonReachable} from "./daemon-client";
import {getWorkspacePath, toSystemPath} from "./system-path";
import type {DirEntry} from "../types";

export type {PropertyNote, PropertyTask} from "./property-parse";
export {parsePropertyFields, splitFrontmatter, updatedTimeMs} from "./property-parse";

export interface PropertyScanResult {
    notes: PropertyNote[];
    properties: {key: string; count: number}[];
    scanned: number;
    skipped: number;
    truncated: boolean;
}

const MAX_FILES = 3000;
const MAX_BYTES = 1024 * 1024;
const READ_CONCURRENCY = 8;
const SKIP_FIELD_KEYS = new Set(["title", "tags", "tag", "cover", "image", "banner", "poster", "thumbnail", "封面", "头图"]);

async function readInChunks<T, R>(
    items: T[],
    size: number,
    fn: (item: T) => Promise<R>,
    onChunk?: (done: number, total: number) => void,
): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) {
        const chunk = items.slice(i, i + size);
        out.push(...await Promise.all(chunk.map(fn)));
        onChunk?.(Math.min(i + size, items.length), items.length);
    }
    return out;
}

// 并发目录遍历(只服务属性扫描)。walkFiles 是串行递归,在思源内核 API 上
// 每个 readDir 约 200ms,几百个目录串起来要一两分钟;这里用固定并发池把
// 目录列举并行化,过滤规则仍复用默认黑白名单,结果与 walkFiles 一致。
const WALK_CONCURRENCY = 8;
const WALK_MAX_DEPTH = 20;

interface WalkFile { path: string; name: string; size: number; updated: string }

async function collectMarkdownFiles(
    roots: string[],
    maxFiles: number,
    maxDirs: number,
    onDir?: (dirs: number) => void,
): Promise<WalkFile[]> {
    const filter = getIndexFilter();
    const files: WalkFile[] = [];
    const queue: {dir: string; depth: number}[] = roots.map(dir => ({dir, depth: 0}));
    let dirs = 0;
    let active = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            if (files.length >= maxFiles || dirs >= maxDirs) return;
            const job = queue.shift();
            if (!job) {
                if (active === 0) return; // 没有在跑的任务也没有待办,收工
                await new Promise(r => setTimeout(r, 15));
                continue;
            }
            active++;
            dirs++;
            onDir?.(dirs);
            let entries: DirEntry[] = [];
            try {
                entries = await readDir(job.dir);
            } catch {
                entries = [];
            }
            for (const entry of entries) {
                if (files.length >= maxFiles) break;
                if (!entry.name) continue;
                const full = joinPath(job.dir, entry.name);
                if (entry.isDir) {
                    if (entry.name.startsWith(".") || job.depth >= WALK_MAX_DEPTH) continue;
                    if (!isPathIndexable(full, true, filter)) continue;
                    queue.push({dir: full, depth: job.depth + 1});
                } else {
                    if (extname(entry.name) !== ".md") continue;
                    if (entry.size > MAX_BYTES) continue;
                    if (!isPathIndexable(full, false, filter)) continue;
                    files.push({path: full, name: entry.name, size: entry.size, updated: entry.updated || ""});
                }
            }
            active--;
        }
    };

    await Promise.all(Array.from({length: WALK_CONCURRENCY}, () => worker()));
    return files;
}

export async function scanPropertyNotes(onProgress?: (done: number, total: number) => void): Promise<PropertyScanResult> {
    const roots = ["/data", ...collectScanRoots()];
    const seenRoot = new Set<string>();
    const picked: string[] = [];
    for (const root of roots) {
        const key = normalizePath(root);
        if (!key || seenRoot.has(key)) continue;
        // /data 已经覆盖它下面的挂载根,不重复扫描;外部挂载仍要补扫。
        if (key !== "/data" && key.startsWith("/data/")) continue;
        seenRoot.add(key);
        picked.push(root);
    }
    const files = await collectMarkdownFiles(picked, MAX_FILES, 6000, (dirs) => onProgress?.(dirs, 0));
    const unique = new Map<string, {path: string; name: string; size: number; updated: string}>();
    for (const file of files) unique.set(normalizePath(file.path), file);
    const list = [...unique.values()].sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    let skipped = 0;
    onProgress?.(0, list.length);
    const notes = await readInChunks(list, READ_CONCURRENCY, async (file) => {
        try {
            const text = await readTextFile(file.path);
            const note = parsePropertyNote(file.path, text, file.updated);
            if (!note) skipped++;
            return note;
        } catch {
            skipped++;
            return null;
        }
    }, onProgress);
    const valid = notes.filter((n): n is PropertyNote => !!n);
    const counts = new Map<string, number>();
    for (const note of valid) {
        for (const key of Object.keys(note.fields)) {
            if (SKIP_FIELD_KEYS.has(key)) continue;
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }
    const properties = [...counts.entries()]
        .map(([key, count]) => ({key, count}))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key, "zh-CN"));
    return {
        notes: valid,
        properties,
        scanned: list.length,
        skipped,
        truncated: list.length >= MAX_FILES,
    };
}

// 后台服务的扫描根：把内核虚拟路径（/、/data、/xxx）映射到工作空间下的真实路径，
// 系统绝对路径原样交给 daemon；远程虚拟路径（gitee/bdpan/...）没有本地实体，跳过。
// 拿不到工作空间时返回 null（daemon 无法定位）。
export function daemonScanRoots(): {fs: string; virtual: string}[] | null {
    const ws = getWorkspacePath();
    if (!ws) return null;
    const roots = [{fs: toSystemPath("/data", ws), virtual: "/data"}];
    for (const root of collectScanRoots()) {
        if (!root) continue;
        if (root === "/data" || root.startsWith("/data/")) continue;
        if (isRemotePath(root)) continue;
        if (root === "/") continue; // 工作空间根：/data 已覆盖，避免把 temp/history 也扫一遍
        if (root.startsWith("/")) {
            // 内核虚拟路径：/ → 工作空间根，/xxx → 工作空间/xxx
            roots.push({fs: toSystemPath(root, ws), virtual: root === "/" ? "/" : normalizePath(root)});
            continue;
        }
        roots.push({fs: root, virtual: root.replace(/\\/g, "/")});
    }
    return roots;
}

async function scanViaDaemon(onProgress?: (done: number, total: number) => void): Promise<PropertyScanResult | null> {
    try {
        if (!await isDaemonReachable()) return null;
        const roots = daemonScanRoots();
        if (!roots?.length) return null;
        const payload = await daemonRpc<any>("/scan", {
            roots,
            filter: getIndexFilterText(),
        }, {timeoutMs: 180000});
        if (!payload?.ok || !Array.isArray(payload.notes)) return null;
        onProgress?.(payload.scanned, payload.scanned);
        return {
            notes: payload.notes,
            properties: payload.properties || [],
            scanned: Number(payload.scanned) || 0,
            skipped: Number(payload.skipped) || 0,
            truncated: !!payload.truncated,
        };
    } catch {
        return null;
    }
}

// ===== 扫描缓存 =====
// 属性画廊 / 属性查询 / 命令入口共用同一份扫描结果:3000 篇要读 1 分钟左右,
// 每次开对话框都重扫会让「输入一行查询」变成等待一分钟。同一时刻只允许一个
// 扫描在跑(并发请求共享同一个 Promise),完成后缓存 5 分钟。
const SCAN_CACHE_TTL = 5 * 60 * 1000;
let scanCache: {at: number; ver: number; data: PropertyScanResult} | null = null;
let scanInFlight: Promise<PropertyScanResult> | null = null;
const scanProgressListeners = new Set<(done: number, total: number) => void>();

/** 内容有变动(保存/删除笔记)时调用,让下一次查询重扫。 */
export function invalidatePropertyScan(): void {
    scanCache = null;
}

export function scanPropertyNotesCached(
    onProgress?: (done: number, total: number) => void,
    maxAge = SCAN_CACHE_TTL,
): Promise<PropertyScanResult> {
    const ver = currentScanVersion();
    if (scanCache && scanCache.ver === ver && Date.now() - scanCache.at < maxAge) {
        onProgress?.(scanCache.data.scanned, scanCache.data.scanned);
        return Promise.resolve(scanCache.data);
    }
    if (scanInFlight) {
        if (onProgress) scanProgressListeners.add(onProgress);
        return scanInFlight;
    }
    if (onProgress) scanProgressListeners.add(onProgress);
    const notify = (done: number, total: number) => {
        for (const fn of scanProgressListeners) {
            try {
                fn(done, total);
            } catch {
                /* 单个监听器异常不影响扫描 */
            }
        }
    };
    scanInFlight = (async () => {
        // 重活优先后台服务（直接 fs + 增量缓存）；不可用时退回进程内扫描
        const viaDaemon = await scanViaDaemon(notify);
        if (viaDaemon) return viaDaemon;
        return scanPropertyNotes(notify);
    })()
        .then((data) => {
            scanCache = {at: Date.now(), ver, data};
            return data;
        })
        .finally(() => {
            scanInFlight = null;
            scanProgressListeners.clear();
        });
    return scanInFlight;
}

export function formatPropertyValue(note: PropertyNote, key: string): string {    return String(note.fields[key] || "").trim();
}

export function propertyFieldEntries(note: PropertyNote, limit = 3): {key: string; value: string}[] {
    return Object.entries(note.fields)
        .filter(([key, value]) => !SKIP_FIELD_KEYS.has(key) && String(value || "").trim())
        .slice(0, limit)
        .map(([key, value]) => ({key, value: String(value)}));
}

export function propertyCoverUrl(note: PropertyNote): string {
    return note.cover;
}

/** 卡片/筛选共用的纯文本摘要,避免把路径中的目录名当成标题。 */
export function propertySubtitle(note: PropertyNote): string {
    const dir = dirname(note.path);
    return dir ? dir.replace(/^\/data\/?/, "/") : "/";
}

export function propertyFileName(note: PropertyNote): string {
    return basename(note.path);
}
