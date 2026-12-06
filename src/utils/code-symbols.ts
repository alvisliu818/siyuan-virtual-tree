// 全库代码符号索引(code-link 的符号搜索轻量版)
//
// 扫描 /data 下的源码文件,复用 code-outline 的正则解析,建立「路径 + 符号 + 行号」
// 列表。只做索引和筛选,不建持久化数据库;60 秒内复用内存缓存,重新扫描按钮可强制刷新。
import {readDir, readTextFile} from "../api/file";
import {extname, joinPath} from "./path";
import {normPath} from "./wikilink";
import {parseCodeOutline} from "./code-outline";

const CODE_EXTS = new Set([
    ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte",
    ".py", ".go", ".rs", ".java", ".kt", ".kts", ".cs",
    ".c", ".h", ".cc", ".cpp", ".hpp", ".m", ".mm",
]);
const SKIP_NAMES = new Set([
    ".git", ".siyuan", "node_modules", "plugins", "storage", "temp", "trash",
    "assets", "media", "__pycache__", ".venv", "venv", "dist", "build",
]);
const MAX_DIRS = 12000;
const MAX_FILES = 1500;
const MAX_DEPTH = 24;
const MAX_FILE_CHARS = 1024 * 1024;

export interface CodeSymbolRef {
    path: string;
    name: string;
    kind: string;
    line: number;
}

export interface CodeSymbolScanResult {
    items: CodeSymbolRef[];
    files: number;
    truncated: boolean;
}

let cache: {at: number; result: CodeSymbolScanResult} | null = null;

function shouldSkip(name: string): boolean {
    return !name || name.startsWith(".") || SKIP_NAMES.has(name.toLowerCase());
}

interface ScanTask {
    dir: string;
    depth: number;
}

export async function scanCodeSymbols(force = false): Promise<CodeSymbolScanResult> {
    if (!force && cache && Date.now() - cache.at < 60_000) return cache.result;
    const files: string[] = [];
    const queue: ScanTask[] = [{dir: "/data", depth: 0}];
    const state = {dirs: 0, truncated: false};
    let active = 0;
    await new Promise<void>(resolve => {
        const pump = () => {
            if (files.length >= MAX_FILES || (!queue.length && active === 0)) {
                if (files.length >= MAX_FILES) state.truncated = true;
                resolve();
                return;
            }
            while (active < 6 && queue.length) {
                const task = queue.shift() as ScanTask;
                if (task.depth > MAX_DEPTH || state.dirs >= MAX_DIRS) {
                    state.truncated = true;
                    continue;
                }
                state.dirs++;
                active++;
                void readDir(task.dir).then(entries => {
                    if (!Array.isArray(entries)) return;
                    for (const entry of entries) {
                        if (files.length >= MAX_FILES) {
                            state.truncated = true;
                            break;
                        }
                        if (!entry?.name || shouldSkip(entry.name)) continue;
                        const full = joinPath(task.dir, entry.name);
                        if (entry.isDir) queue.push({dir: full, depth: task.depth + 1});
                        else if (CODE_EXTS.has(extname(entry.name).toLowerCase())) files.push(normPath(full));
                    }
                }).catch(() => {
                    // 单目录失败不影响整体
                }).finally(() => {
                    active--;
                    pump();
                });
            }
        };
        pump();
    });

    const items: CodeSymbolRef[] = [];
    for (const path of files) {
        let text = "";
        try {
            text = await readTextFile(path);
        } catch {
            continue;
        }
        if (!text || text.length > MAX_FILE_CHARS) continue;
        for (const sym of parseCodeOutline(text, path)) {
            items.push({path, name: sym.name, kind: sym.kind, line: sym.line});
        }
    }
    items.sort((a, b) => a.path.localeCompare(b.path, "zh-CN") || a.line - b.line);
    const result = {items, files: files.length, truncated: state.truncated};
    cache = {at: Date.now(), result};
    return result;
}

export function filterCodeSymbols(items: CodeSymbolRef[], query: string, limit = 300): CodeSymbolRef[] {
    const q = query.trim().toLowerCase();
    const out = q
        ? items.filter(i => i.name.toLowerCase().includes(q) || i.kind.includes(q))
        : items;
    return out.slice(0, limit);
}
