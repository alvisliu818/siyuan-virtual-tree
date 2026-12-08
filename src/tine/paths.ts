// Tine 大纲编辑器的宿主持久层：把插件里能打开的 Markdown 文件映射成 Tine 的
// 「库根 + 相对路径」，并一次性扫描出 Tine 图所需的 Markdown 文本。
//
// 参考实现是 Obsidian 的 vault.getFiles()；思源没有等价的「一个库」概念，
// 因此这里按打开的文件反推它的本地根：
//   - /data/...（思源工作空间 data）→ 工作空间 data 目录；
//   - 挂载文件夹里的绝对路径 → 该挂载根（取最长的前缀，合并挂载用第一个源）；
//   - 其他绝对路径 → 文件所在目录，至少保证单文件能打开。
//
// 不把思源文档（.sy JSON）塞进 Tine：Tine 的页面模型是 Markdown 文件，
// 写回 .sy 会破坏思源块结构。思源文档仍走插件自己的结构化编辑器。
import * as fs from "node:fs";
import * as path from "node:path";
import {getRoots, type MountItem} from "../mount-tree";
import {basename, isKernelPath} from "../utils/path";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";

export interface TineLocation {
    /** Tine 图根的系统绝对路径。 */
    rootAbs: string;
    /** 当前文件相对 rootAbs 的路径，统一用 /。 */
    relPath: string;
    /** 插件内部使用的文件路径（/data/... 或系统绝对路径）。 */
    modelPath: string;
    /** 页签标题。 */
    displayName: string;
}

export interface TineSnapshot {
    rootAbs: string;
    paths: string[];
    texts: string[];
    times: Record<string, number>;
}

/** Tine 图只认 Markdown；附件、PDF、源码文件靠这份宿主索引补进 `[[...]]`。 */
export interface TineLinkTarget {
    /** 方括号里可直接写到的名字（附件保留扩展名，另给一个去扩展名别名）。 */
    name: string;
    /** 相对 Tine 根的真实路径，打开时由宿主还原。 */
    rel: string;
    source: "vault";
    origin: string;
    ext: string;
    alias?: boolean;
}

export interface TineLinkIndex {
    targets: TineLinkTarget[];
    truncated: boolean;
}

interface CacheEntry {
    mtime: number;
    time: number;
    text: string;
}

const cacheByRoot = new Map<string, Map<string, CacheEntry>>();
const SKIP_DIRS = new Set([".git", ".svn", "node_modules", ".webpack-cache", "dist", "build", ".siyuan"]);
// 思源 data 根下除了 assets，其他多为插件/外观/历史等内部目录；把它们列进 Tine 的
// 链接补全没有意义，还会让一次索引扫描背上几万个小文件。
const SIYUAN_SKIP_DIRS = new Set([
    "plugins", "widgets", "themes", "icons", "snippets", "remnants",
    "history", "temp", "push", "storage", "conf", "repo",
    "pyright", "vditor",
]);
const MAX_LINK_FILES = 6000;
const LINK_INDEX_TTL_MS = 15_000;
const linkIndexByRoot = new Map<string, {builtAt: number; index: TineLinkIndex}>();

function slash(value: string): string {
    return value.replace(/\\/g, "/");
}

function stripTrailingSlash(value: string): string {
    return slash(value).replace(/\/+$/, "");
}

function isAbsoluteLocal(value: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.startsWith("/");
}

function isUnder(root: string, file: string): boolean {
    const r = stripTrailingSlash(root).toLowerCase();
    const f = slash(file).toLowerCase();
    return f === r || f.startsWith(r + "/");
}

function collectFileMounts(items: MountItem[], out: MountItem[] = []): MountItem[] {
    for (const item of items) {
        if (item.kind === "file" && item.isDir && item.path && !item.merge?.length && isAbsoluteLocal(item.path)) {
            out.push(item);
        }
        if (item.children?.length) collectFileMounts(item.children, out);
    }
    return out;
}

function findMountRoot(fileAbs: string): string | null {
    const candidates = collectFileMounts(getRoots())
        .filter(item => isUnder(item.path!, fileAbs))
        .sort((a, b) => stripTrailingSlash(b.path!).length - stripTrailingSlash(a.path!).length);
    return candidates[0]?.path || null;
}

function normalizeRoot(root: string): string {
    return path.resolve(root);
}

/** 从 frontmatter 的 title 取页面显示名；Tine 用它与文件内标题对齐，避免一打开就触发「重命名但 config 未更新」提示。 */
function readFrontmatterTitle(abs: string): string {
    try {
        const text = fs.readFileSync(abs, "utf8");
        const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
        if (!fm) return "";
        const line = /^title[ \t]*:[ \t]*(.*)$/m.exec(fm[1]);
        if (!line) return "";
        let title = line[1].trim();
        if ((title.startsWith('"') && title.endsWith('"')) || (title.startsWith("'") && title.endsWith("'"))) {
            title = title.slice(1, -1);
        }
        return title.trim();
    } catch {
        return "";
    }
}

export function resolveTineLocation(filePath: string): TineLocation | null {
    if (!filePath || filePath.startsWith("sydoc://") || filePath.startsWith("syblock://")) return null;
    if (!/\.(md|markdown)$/i.test(filePath)) return null;

    let rootAbs: string;
    let relPath: string;
    let modelPath: string;

    if (isKernelPath(filePath)) {
        const ws = getWorkspacePath();
        if (!ws || !filePath.toLowerCase().startsWith("/data/")) return null;
        rootAbs = normalizeRoot(toSystemPath("/data", ws));
        relPath = slash(filePath.slice("/data/".length));
        modelPath = filePath;
    } else {
        if (!path.isAbsolute(filePath)) return null;
        const abs = normalizeRoot(filePath);
        const mountRoot = findMountRoot(abs);
        if (mountRoot) {
            rootAbs = normalizeRoot(mountRoot);
            relPath = slash(path.relative(rootAbs, abs));
        } else {
            rootAbs = normalizeRoot(path.dirname(abs));
            relPath = slash(basename(abs));
        }
        modelPath = abs;
    }

    if (!relPath || relPath.startsWith("../") || path.isAbsolute(relPath)) return null;
    const abs = path.join(rootAbs, relPath);
    const title = readFrontmatterTitle(abs);
    return {
        rootAbs,
        relPath: slash(relPath),
        modelPath,
        displayName: title || basename(filePath).replace(/\.(md|markdown)$/i, "") || "Tine 大纲",
    };
}

/** 相对路径 → 插件内部路径（Tine 写回时用来通知已打开的页签）。 */
export function toModelPath(rootAbs: string, relPath: string): string {
    const ws = getWorkspacePath();
    const wsData = ws ? normalizeRoot(path.join(ws, "data")) : "";
    if (wsData && normalizeRoot(rootAbs) === wsData) {
        return `/data/${slash(relPath).replace(/^\/+/, "")}`;
    }
    return path.join(rootAbs, slash(relPath));
}

/** 把 Tine 传来的相对路径安全地还原成系统绝对路径。 */
export function toAbsolutePath(rootAbs: string, relPath: string): string | null {
    const rel = slash(String(relPath || "")).replace(/^\/+/, "");
    if (!rel || rel.includes("\0") || rel.split("/").includes("..")) return null;
    const abs = path.resolve(rootAbs, rel);
    return isUnder(rootAbs, abs) ? abs : null;
}

/** 文件名/相对路径在快照里找到真实条目（重名时优先精确相对路径）。 */
export function matchSnapshotPath(snapshot: TineSnapshot, name: string): string | null {
    const query = slash(String(name || "")).replace(/^\/+/, "");
    if (!query) return null;
    if (snapshot.paths.includes(query)) return query;
    const byBase = snapshot.paths.filter(p => basename(p) === query || p.endsWith("/" + query));
    return byBase.length === 1 ? byBase[0] : byBase[0] || null;
}

async function readMarkdown(file: string): Promise<string> {
    try {
        return await fs.promises.readFile(file, "utf8");
    } catch {
        return "";
    }
}

async function walk(rootAbs: string, rel: string, files: string[], limit: number): Promise<void> {
    if (files.length >= limit) return;
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(path.join(rootAbs, rel), {withFileTypes: true});
    } catch {
        return;
    }
    const dirs: string[] = [];
    for (const entry of entries) {
        if (files.length >= limit) return;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name.toLowerCase())) dirs.push(childRel);
        } else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
            files.push(childRel);
        }
    }
    // 目录并发 8 路，和参考实现的扫描策略一致；先收集文件再读正文。
    let next = 0;
    const worker = async () => {
        while (next < dirs.length) {
            const dir = dirs[next++];
            await walk(rootAbs, dir, files, limit);
        }
    };
    await Promise.all(Array.from({length: Math.min(8, dirs.length)}, () => worker()));
}

const MAX_FILES = 20000;

/** 扫描 root 下全部 Markdown，只重读 mtime 变化的文件。 */
export async function readSnapshot(rootAbs: string): Promise<TineSnapshot> {
    const files: string[] = [];
    await walk(rootAbs, "", files, MAX_FILES);
    files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    let cache = cacheByRoot.get(rootAbs);
    if (!cache) {
        cache = new Map();
        cacheByRoot.set(rootAbs, cache);
    }

    const paths: string[] = [];
    const texts: string[] = [];
    const times: Record<string, number> = {};
    const mtimeByPath = new Map<string, number>();
    const stale: Array<{rel: string; abs: string; mtime: number}> = [];

    for (const rel of files) {
        const abs = path.join(rootAbs, rel);
        let mtime = 0;
        try {
            mtime = (await fs.promises.stat(abs)).mtimeMs;
        } catch {
            continue;
        }
        mtimeByPath.set(rel, mtime);
        const hit = cache.get(rel);
        if (hit && hit.mtime === mtime) {
            paths.push(rel);
            texts.push(hit.text);
            times[rel] = hit.time;
            continue;
        }
        stale.push({rel, abs, mtime});
    }

    // 已删除的文件从缓存里清掉，避免下一次被旧内容复活。
    for (const rel of [...cache.keys()]) if (!mtimeByPath.has(rel)) cache.delete(rel);

    let next = 0;
    const worker = async () => {
        while (next < stale.length) {
            const {rel, abs, mtime} = stale[next++];
            const text = await readMarkdown(abs);
            const time = Math.floor(mtime / 1000);
            cache!.set(rel, {mtime, time, text});
            paths.push(rel);
            texts.push(text);
            times[rel] = time;
        }
    };
    await Promise.all(Array.from({length: Math.min(8, stale.length)}, () => worker()));

    // 并发读取的结果按路径排序；Tine 的图对顺序敏感（重名解析）。
    const pairs = paths.map((p, i) => ({p, text: texts[i], time: times[p]}));
    pairs.sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
    return {
        rootAbs,
        paths: pairs.map(pair => pair.p),
        texts: pairs.map(pair => pair.text),
        times: Object.fromEntries(pairs.map(pair => [pair.p, pair.time])),
    };
}

/** 某文件被外部（Tine 自己）写过后，把快照缓存里的旧文本丢掉。 */
export function invalidateSnapshot(rootAbs: string, relPath?: string): void {
    const cache = cacheByRoot.get(rootAbs);
    if (!cache) return;
    if (relPath) cache.delete(slash(relPath).replace(/^\/+/, ""));
    else cache.clear();
}

function fileExt(name: string): string {
    const match = /\.[A-Za-z0-9_-]+$/.exec(name);
    return match ? match[0].slice(1).toLowerCase() : "";
}

function fileStem(name: string): string {
    return name.replace(/\.[A-Za-z0-9_-]+$/, "");
}

function isNoisyFile(name: string): boolean {
    const lower = name.toLowerCase();
    return lower.startsWith("~$") || lower === ".ds_store" || lower === "thumbs.db" || lower === "desktop.ini";
}

function foldName(value: string): string {
    return slash(value).replace(/^\/+|\/+$/g, "").replace(/\s+/g, " ").toLowerCase();
}

async function walkNonMarkdown(rootAbs: string, rel: string, files: string[], limit: number): Promise<void> {
    if (files.length >= limit) return;
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(path.join(rootAbs, rel), {withFileTypes: true});
    } catch {
        return;
    }
    const dirs: string[] = [];
    for (const entry of entries) {
        if (files.length >= limit) return;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            const lower = entry.name.toLowerCase();
            if (!SKIP_DIRS.has(lower) && !SIYUAN_SKIP_DIRS.has(lower)) dirs.push(childRel);
        } else if (entry.isFile() && !isNoisyFile(entry.name)
            && !/\.(md|markdown)$/i.test(entry.name) && !/\.sy$/i.test(entry.name)) {
            files.push(childRel);
        }
    }
    let next = 0;
    const worker = async () => {
        while (next < dirs.length && files.length < limit) {
            const dir = dirs[next++];
            await walkNonMarkdown(rootAbs, dir, files, limit);
        }
    };
    await Promise.all(Array.from({length: Math.min(8, dirs.length)}, () => worker()));
}

/**
 * 扫描根下非 Markdown 文件，作为 Tine 的 `links.index`。
 *
 * Tine 图只包含 `.md`；`[[photo.png]]`、`[[report.pdf]]` 如果没有这份索引，
 * 会被渲染成「缺失页」并点进空白页。索引带一个去扩展名别名（`photo.png`
 * 也接受 `[[photo]]`），但真实文件同名时别名让位，避免猜错。
 */
export async function readLinkIndex(rootAbs: string): Promise<TineLinkIndex> {
    const hit = linkIndexByRoot.get(rootAbs);
    if (hit && Date.now() - hit.builtAt < LINK_INDEX_TTL_MS) return hit.index;
    const files: string[] = [];
    await walkNonMarkdown(rootAbs, "", files, MAX_LINK_FILES);
    files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const targets: TineLinkTarget[] = [];
    for (const rel of files) {
        const name = basename(rel);
        const ext = fileExt(name);
        const slash = rel.lastIndexOf("/");
        targets.push({
            name,
            rel,
            source: "vault",
            origin: slash > 0 ? rel.slice(0, slash) : path.basename(rootAbs),
            ext,
        });
    }
    const claimed = new Set(targets.map(target => foldName(target.name)));
    for (const target of targets) {
        const stem = fileStem(target.name);
        if (!target.ext || !stem || stem === target.name || claimed.has(foldName(stem))) continue;
        claimed.add(foldName(stem));
        targets.push({...target, name: stem, alias: true});
    }
    const index: TineLinkIndex = {targets, truncated: files.length >= MAX_LINK_FILES};
    linkIndexByRoot.set(rootAbs, {builtAt: Date.now(), index});
    return index;
}

/** 写入/删除后让下一次 links.index 重新扫描。 */
export function invalidateLinkIndex(rootAbs: string): void {
    linkIndexByRoot.delete(rootAbs);
}

/** 在宿主索引里按名字/相对路径找一个可打开的非 Markdown 文件。 */
export function resolveLinkTarget(index: TineLinkIndex, raw: string): string | null {
    let query = String(raw || "").trim();
    if (query.startsWith("[[") && query.endsWith("]]")) query = query.slice(2, -2);
    query = query.split("|")[0].split("#")[0].replace(/\^.*$/, "").trim();
    if (!query) return null;
    const byPath = index.targets.filter(target => foldName(target.rel) === foldName(query) && !target.alias);
    if (byPath.length) return byPath[0].rel;
    const byName = index.targets.filter(target => foldName(target.name) === foldName(query) && !target.alias);
    if (byName.length === 1) return byName[0].rel;
    const aliases = index.targets.filter(target => target.alias && foldName(target.name) === foldName(query));
    if (aliases.length === 1) {
        const owner = index.targets.find(target => !target.alias && target.rel === aliases[0].rel);
        return owner?.rel ?? aliases[0].rel;
    }
    return null;
}
