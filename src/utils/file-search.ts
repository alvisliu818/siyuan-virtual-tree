// 统一搜索的本地文件枚举:不限制扩展名,覆盖工作空间 /data 与已配置的扫描根。
// 与 markdown-files.ts 的 Markdown 专用扫描区别:
//   - 任意扩展名都进列表(名称可搜);
//   - 包含 /data/assets(附件/PDF/Office 文档在此),但仍跳过 .sy 原生文档、
//     原生笔记本目录与系统/插件目录;
//   - 内容读取由 file-text.ts 按类型决定(文本解码 / Office/EPUB/PDF 尽力提取)。
import {readDir} from "../api/file";
import type {DirEntry} from "../types";
import {defaultScanRoots} from "./markdown-files";
import {getIndexFilter} from "./config";
import {isPathIndexable} from "./index-filter";
import {normalizePath, joinPath, extname} from "./path";

export interface SearchableFileInfo {
    path: string;
    name: string;
    size: number;
    updated: string;
}

export interface ListAllFilesOptions {
    maxFiles?: number;
    maxDepth?: number;
    maxDirs?: number;
    roots?: string[];
    onProgress?: (files: number, dirs: number) => void;
}

export interface ListAllFilesResult {
    files: SearchableFileInfo[];
    /** 是否因 maxFiles / maxDirs 上限提前停止 */
    truncated: boolean;
    dirs: number;
}

// 注意:这里刻意不跳过 assets;其余系统目录沿用 Markdown 扫描的排除规则。
const SKIP_DIRS = new Set([
    ".git", "node_modules", ".siyuan", "trash", "temp", "widgets", "plugins",
    "storage", "history", "emojis", "snippets", "templates", "public",
    "backups", ".cache", "coverage", "dist", "build", "icons", "themes", "media",
]);
const NATIVE_NOTEBOOK_RE = /^\d{14}-[a-z0-9]{7}$/;
const WALK_CONCURRENCY = 6;

export async function listAllFiles(opts: ListAllFilesOptions = {}): Promise<ListAllFilesResult> {
    const maxFiles = Math.max(1, opts.maxFiles ?? 12000);
    const maxDepth = Math.max(1, opts.maxDepth ?? 12);
    const maxDirs = Math.max(1, opts.maxDirs ?? 15000);
    const roots = opts.roots ?? defaultScanRoots();
    const filter = getIndexFilter();
    const files: SearchableFileInfo[] = [];
    const seenPaths = new Set<string>();
    const queue: Array<{dir: string; depth: number}> = roots.map(dir => ({dir, depth: 0}));
    let dirs = 0;
    let active = 0;
    let truncated = false;

    const worker = async (): Promise<void> => {
        for (;;) {
            if (files.length >= maxFiles || dirs >= maxDirs) {
                truncated = true;
                return;
            }
            const job = queue.shift();
            if (!job) {
                if (active === 0) return;
                await new Promise(r => setTimeout(r, 10));
                continue;
            }
            active++;
            dirs++;
            opts.onProgress?.(files.length, dirs);
            let entries: DirEntry[] = [];
            try {
                entries = await readDir(job.dir);
            } catch {
                entries = [];
            }
            for (const entry of entries) {
                if (files.length >= maxFiles) {
                    truncated = true;
                    break;
                }
                if (!entry.name) continue;
                const full = joinPath(job.dir, entry.name);
                if (entry.isDir) {
                    if (entry.name.startsWith(".") || job.depth >= maxDepth) continue;
                    if (SKIP_DIRS.has(entry.name.toLowerCase()) || NATIVE_NOTEBOOK_RE.test(entry.name)) continue;
                    if (!isPathIndexable(full, true, filter)) continue;
                    queue.push({dir: full, depth: job.depth + 1});
                } else {
                    // .sy 是思源原生文档 JSON,不是用户文件;不进搜索。
                    if (extname(entry.name) === ".sy") continue;
                    const key = normalizePath(full);
                    if (seenPaths.has(key)) continue;
                    if (!isPathIndexable(full, false, filter)) continue;
                    seenPaths.add(key);
                    files.push({path: key, name: entry.name, size: entry.size || 0, updated: entry.updated || ""});
                }
            }
            active--;
        }
    };

    await Promise.all(Array.from({length: WALK_CONCURRENCY}, () => worker()));
    if (dirs >= maxDirs) truncated = true;
    opts.onProgress?.(files.length, dirs);
    return {files, truncated, dirs};
}