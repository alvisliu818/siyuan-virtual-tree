// 扫描工作空间里的 Markdown 文件（笔记速览 / 相关笔记 / PDF 标注索引共用）。
// 只读目录，不改文件；沿用属性画廊的索引白/黑名单与并发池，避免把思源原生
// 笔记本目录(.sy)和插件目录整棵扫进来。
import {readDir} from "../api/file";
import {collectScanRoots} from "./wikilink";
import {getIndexFilter} from "./config";
import {isPathIndexable} from "./index-filter";
import {normalizePath, joinPath, extname} from "./path";
import type {DirEntry} from "../types";

export interface MarkdownFileInfo {
    path: string;
    name: string;
    size: number;
    updated: string;
}

export interface ListMarkdownOptions {
    maxFiles?: number;
    maxDepth?: number;
    maxDirs?: number;
    roots?: string[];
    onProgress?: (files: number, dirs: number) => void;
}

const SKIP_DIRS = new Set([
    ".git", "node_modules", ".siyuan", "trash", "temp", "widgets", "plugins",
    "storage", "history", "assets", "emojis", "snippets", "templates", "public",
    "backups", ".cache", "coverage", "dist", "build", "icons", "themes", "media",
]);
const NATIVE_NOTEBOOK_RE = /^\d{14}-[a-z0-9]{7}$/;
const WALK_CONCURRENCY = 6;

export function defaultScanRoots(): string[] {
    const roots = ["/data", ...collectScanRoots()];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of roots) {
        const key = normalizePath(raw);
        if (!key || seen.has(key)) continue;
        if (key !== "/data" && key.startsWith("/data/")) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

export async function listMarkdownFiles(opts: ListMarkdownOptions = {}): Promise<MarkdownFileInfo[]> {
    const maxFiles = Math.max(1, opts.maxFiles ?? 600);
    const maxDepth = Math.max(1, opts.maxDepth ?? 12);
    const maxDirs = Math.max(1, opts.maxDirs ?? 12000);
    const roots = opts.roots ?? defaultScanRoots();
    const filter = getIndexFilter();
    const files: MarkdownFileInfo[] = [];
    const seenPaths = new Set<string>();
    const queue: Array<{dir: string; depth: number}> = roots.map(dir => ({dir, depth: 0}));
    let dirs = 0;
    let active = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            if (files.length >= maxFiles || dirs >= maxDirs) return;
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
                if (files.length >= maxFiles) break;
                if (!entry.name) continue;
                const full = joinPath(job.dir, entry.name);
                if (entry.isDir) {
                    if (entry.name.startsWith(".") || job.depth >= maxDepth) continue;
                    if (SKIP_DIRS.has(entry.name.toLowerCase()) || NATIVE_NOTEBOOK_RE.test(entry.name)) continue;
                    if (!isPathIndexable(full, true, filter)) continue;
                    queue.push({dir: full, depth: job.depth + 1});
                } else {
                    if (extname(entry.name) !== ".md") continue;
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
    opts.onProgress?.(files.length, dirs);
    return files;
}

/** 列出某个文件夹下的 Markdown 文件；供「当前文件夹」范围使用。recursive=false 时只看当前层。 */
export async function listMarkdownInFolder(folder: string, maxFiles = 400, recursive = true): Promise<MarkdownFileInfo[]> {
    const root = normalizePath(folder);
    const out: MarkdownFileInfo[] = [];
    const seen = new Set<string>();
    const queue: Array<{dir: string; depth: number}> = [{dir: root, depth: 0}];
    while (queue.length && out.length < maxFiles) {
        const job = queue.shift()!;
        let entries: DirEntry[] = [];
        try {
            entries = await readDir(job.dir);
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.name) continue;
            const full = joinPath(job.dir, entry.name);
            if (entry.isDir) {
                if (!recursive) continue;
                if (entry.name.startsWith(".") || job.depth >= 10) continue;
                if (SKIP_DIRS.has(entry.name.toLowerCase()) || NATIVE_NOTEBOOK_RE.test(entry.name)) continue;
                queue.push({dir: full, depth: job.depth + 1});
            } else if (extname(entry.name) === ".md") {
                const key = normalizePath(full);
                if (seen.has(key)) continue;
                seen.add(key);
                out.push({path: key, name: entry.name, size: entry.size || 0, updated: entry.updated || ""});
                if (out.length >= maxFiles) break;
            }
        }
    }
    return out;
}