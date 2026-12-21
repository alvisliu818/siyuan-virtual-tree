// 空文件夹扫描(obsidian maintenance 的 empty folders 核心能力)
//
// 从挂载根递归向下,返回「没有任何文件、且所有子目录也为空」的最上层文件夹:
// 父目录空时只报父目录,避免一次清理列出整条空路径。隐藏目录、插件/存储/
// node_modules/.git 等系统目录不参与判定,防止误报工作空间骨架。
import {readDir} from "../api/file";
import {joinPath, basename} from "../utils/path";
import {collectScanRoots, normPath} from "../utils/wikilink";

export interface EmptyDir {
    path: string;
    depth: number;
}

const SKIP_NAMES = new Set([
    ".git", ".siyuan", "node_modules", "plugins", "storage", "temp", "trash",
    "__pycache__", ".venv", "venv", "dist", "build",
]);
const MAX_DIRS = 12000;
const MAX_DEPTH = 24;
// 思源工作空间 /data 下由内核维护的骨架目录：空文件夹清理不应把它们当成用户空目录删掉（相当于参考排除 .obsidian/.trash）
const DATA_SKELETON_DIRS = new Set(["emojis", "snippets", "themes", "widgets", "icons", "av"]);

interface ScanState {
    dirs: number;
    truncated: boolean;
}

function shouldSkip(name: string, parentDir = ""): boolean {
    if (!name || name.startsWith(".")) return true;
    const lower = name.toLowerCase();
    if (SKIP_NAMES.has(lower)) return true;
    return normPath(parentDir) === "/data" && DATA_SKELETON_DIRS.has(lower);
}

async function scanDir(dir: string, depth: number, state: ScanState): Promise<{empty: boolean; list: EmptyDir[]}> {
    if (state.dirs >= MAX_DIRS || depth > MAX_DEPTH) {
        state.truncated = true;
        return {empty: false, list: []};
    }
    state.dirs++;
    let entries;
    try {
        entries = await readDir(dir);
    } catch {
        return {empty: false, list: []};
    }
    if (!Array.isArray(entries)) return {empty: false, list: []};
    const visible = entries.filter(e => e.name && !shouldSkip(e.name, dir));
    const hasFile = visible.some(e => !e.isDir);
    const childDirs = visible.filter(e => e.isDir);
    let allEmpty = !hasFile;
    const found: EmptyDir[] = [];
    const childEmptyLists: EmptyDir[] = [];
    for (const child of childDirs) {
        const res = await scanDir(joinPath(dir, child.name), depth + 1, state);
        if (!res.empty) {
            allEmpty = false;
            found.push(...res.list);
        } else {
            childEmptyLists.push(...res.list);
        }
    }
    if (allEmpty) {
        // 父目录已空:只报父目录,子目录不再单列。根目录本身不删,改报它下面的空目录。
        return {empty: true, list: depth === 0 ? childEmptyLists : [{path: dir, depth}]};
    }
    // 父目录本身不空,但它下面的空子树仍要报出来;否则空目录会被“兄弟非空”吞掉。
    return {empty: false, list: [...childEmptyLists, ...found]};
}

export async function findEmptyDirs(): Promise<{items: EmptyDir[]; truncated: boolean}> {
    // /data 是工作空间数据根,即使没有手工挂载也必须扫:空文件夹清理是全局维护动作,
    // 不能依赖文件树当前打开了哪个挂载点(实测未挂载时 collectScanRoots 返回空)。
    const roots = ["/data", ...collectScanRoots()];
    const seen = new Set<string>();
    const items: EmptyDir[] = [];
    const state: ScanState = {dirs: 0, truncated: false};
    for (const root of roots) {
        const key = normPath(root);
        if (seen.has(key)) continue;
        seen.add(key);
        const res = await scanDir(root, 0, state);
        // 根目录本身永远不删;根为空时只清理它下面的空目录
        for (const item of res.list) {
            const k = normPath(item.path);
            if (k === key || seen.has(k)) continue;
            seen.add(k);
            items.push(item);
        }
    }
    items.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path, "zh-CN"));
    return {items, truncated: state.truncated};
}

/** 仅用于界面提示:最后一段目录名 */
export function emptyDirName(path: string): string {
    return basename(path);
}
