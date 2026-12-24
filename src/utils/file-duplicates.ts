// 虚拟文档树重复文件扫描与处理方案（只读分析）。
//
// 范围：虚拟文档树里挂载的本地文件/文件夹（含合并挂载的各个源文件夹），
// 递归遍历后先按文件大小分组，只对大小相同的候选计算 SHA-256，避免对
// 整个目录树无差别读盘。内容字节完全一致的文件归为一组，并批量查询
// 「谁引用了这些文件」（挂载根文本文件 + 思源文档块/属性），最后为每组
// 给出保留 / 可删除 / 改引后删除的处理方案。
//
// 不修改、不删除任何文件；方案只作为建议与清单导出，实际处理由用户执行。
import {readBinaryFile} from "../api/file";
import {basename, pathDepth} from "./path";
import {getRoots, type MountItem} from "../mount-tree";
import {
    collectScanRoots,
    isDataRootPath,
    normPath,
    walkFiles,
} from "./wikilink";
import {findBacklinksBatch, type BacklinkItem} from "./backlink";
import {compileFilter, type IndexFilter} from "./index-filter";

const DEFAULT_MAX_FILE_SIZE = 16 * 1024 * 1024;
const DEFAULT_MAX_FILES = 6000;
const DEFAULT_MAX_HASH_FILES = 1500;
const MAX_GROUPS = 300;
const MAX_DIRS = 6000;
// 依赖/构建产物目录：默认索引黑名单已处理 node_modules/.git，这里补扫描侧
// 常见噪声目录；命中目录整棵跳过，不参与重复文件统计。
const EXTRA_SKIP_DIRS = new Set([
    "dist", "build", "out", "target", "coverage", "__pycache__",
    "venv", ".venv", ".next", ".nuxt", ".cache", "vendor",
]);
// 专用过滤：不用全局双链索引黑名单（它会排除 data/storage、data/plugins 等
// 思源系统目录，而虚拟文档树允许把插件库/文档目录直接挂成根）。只排除依赖
// 与构建产物目录，挂载根里其余文件都应参与查重。
const DUPLICATE_SCAN_FILTER: IndexFilter = compileFilter("", [
    "node_modules", "bower_components", ...EXTRA_SKIP_DIRS,
].join("\n"));

export type DuplicateFilePlan = "keep" | "delete" | "repoint";

export interface DuplicateFileEntry {
    path: string;
    root: string;
    size: number;
    updated?: string;
    refs: BacklinkItem[];
    /** 引用条目数（同一文件多处引用分别计数） */
    refCount: number;
    /** 引用来源文件/思源文档数（去重） */
    refSourceCount: number;
    plan: DuplicateFilePlan;
    reason: string;
}

export interface DuplicateFileGroup {
    hash: string;
    size: number;
    files: DuplicateFileEntry[];
    keepPath: string;
    canDeleteCount: number;
    needRepointCount: number;
    reclaimableBytes: number;
    summary: string;
}

export interface DuplicateScanProgress {
    phase: "collect" | "hash" | "refs" | "plan";
    done: number;
    total: number;
    message: string;
}

export interface DuplicateFileScanOptions {
    maxFiles?: number;
    maxHashed?: number;
    maxFileSize?: number;
    onProgress?: (progress: DuplicateScanProgress) => void;
}

export interface DuplicateFileScanResult {
    roots: string[];
    scanned: number;
    candidateCount: number;
    hashedCount: number;
    skippedEmpty: number;
    skippedLarge: number;
    truncated: boolean;
    truncatedHashed: boolean;
    truncatedGroups: boolean;
    groups: DuplicateFileGroup[];
    totalGroups: number;
    totalDuplicateFiles: number;
    reclaimableBytes: number;
    scannedAt: number;
    planMarkdown: string;
}

interface ScanCandidate {
    path: string;
    root: string;
    size: number;
    updated?: string;
}

function formatSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// 与 wikilink.ts 相同：优先取 index.ts 注册的全局 getter，兼容 webpack 分块双实例
function mountRootsSnapshot(): MountItem[] {
    const getter = (window as any).__syfeMountTreeGetRoots;
    if (typeof getter === "function") {
        try {
            const r = getter();
            if (Array.isArray(r)) return r;
        } catch {
            // 落回本地模块状态
        }
    }
    return getRoots();
}

// 收集单文件挂载（isDir === false）：collectScanRoots() 只给根路径，调用方
// 需要知道它不是目录，不能直接交给 walkFiles 去 readDir。
function collectDirectFileMounts(): Set<string> {
    const direct = new Set<string>();
    const walk = (items: MountItem[]): void => {
        for (const it of items) {
            if (it.kind === "file" && !(it.merge && it.merge.length > 0) && it.path && it.isDir === false) {
                direct.add(normPath(it.path));
            }
            if (it.children && it.children.length > 0) walk(it.children);
        }
    };
    walk(mountRootsSnapshot());
    return direct;
}

// 只检查挂载根以下的相对目录，不因根路径本身/其祖先目录名命中而跳过整棵树
function shouldSkipSubPath(root: string, path: string): boolean {
    const rootNorm = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const pathNorm = path.replace(/\\/g, "/");
    const rel = pathNorm.startsWith(rootNorm + "/") ? pathNorm.slice(rootNorm.length + 1) : pathNorm;
    const dirParts = rel.split("/").slice(0, -1);
    return dirParts.some(part => EXTRA_SKIP_DIRS.has(part.toLowerCase()));
}

function collectReferencesMap(items: BacklinkItem[]): { sources: number } {
    const sources = new Set<string>();
    for (const item of items) {
        if (item.kind === "siyuan-doc") {
            sources.add(`doc:${item.sourcePath || ""}:${item.blockId || ""}`);
        } else if (item.kind === "md-file") {
            sources.add(`file:${normPath(item.sourcePath || "")}`);
        }
    }
    return {sources: sources.size};
}

function pickKeeper(files: DuplicateFileEntry[]): DuplicateFileEntry {
    return files.slice().sort((a, b) => {
        if (b.refCount !== a.refCount) return b.refCount - a.refCount;
        if (b.refSourceCount !== a.refSourceCount) return b.refSourceCount - a.refSourceCount;
        const depthDiff = pathDepth(a.path) - pathDepth(b.path);
        if (depthDiff !== 0) return depthDiff;
        if (a.path.length !== b.path.length) return a.path.length - b.path.length;
        return a.path.localeCompare(b.path, "zh-CN");
    })[0];
}

/** 每组重复文件的处理方案摘要（用于列表徽标与导出） */
export function duplicateGroupSummary(files: DuplicateFileEntry[], keepPath: string): string {
    const canDelete = files.filter(f => f.plan === "delete").length;
    const repoint = files.filter(f => f.plan === "repoint").length;
    const parts = [`保留 1 份`];
    if (canDelete > 0) parts.push(`${canDelete} 份无引用可删除`);
    if (repoint > 0) parts.push(`${repoint} 份需改引后删除`);
    const keep = files.find(f => f.path === keepPath);
    if (keep && keep.refCount > 0) parts.push(`保留副本被 ${keep.refCount} 处引用`);
    return parts.join(" · ");
}

/** 单组重复文件的 Markdown 处理方案 */
export function buildDuplicateGroupPlanMarkdown(group: DuplicateFileGroup, index = 1): string {
    const lines: string[] = [];
    const name = basename(group.keepPath) || "未命名文件";
    lines.push(`## ${index}. ${name}（${group.files.length} 份，每份 ${formatSize(group.size)}）`);
    lines.push("");
    lines.push(group.summary);
    lines.push("");
    for (const file of group.files) {
        const tag = file.plan === "keep" ? "保留" : file.plan === "delete" ? "可删除" : "改引后删除";
        lines.push(`- [${tag}] \`${file.path}\` — ${file.reason}`);
        if (file.refs.length > 0) {
            for (const ref of file.refs.slice(0, 12)) {
                const loc = ref.kind === "siyuan-doc"
                    ? `思源文档「${ref.title}」${ref.docPath ? `（${ref.docPath}）` : ""}${ref.blockId ? ` #${ref.blockId}` : ""}`
                    : `${ref.sourcePath}${ref.lineNo ? `:${ref.lineNo}` : ""}`;
                const snippet = ref.snippet ? `：${ref.snippet.replace(/\s+/g, " ").slice(0, 120)}` : "";
                lines.push(`  - 引用：${loc}${snippet}`);
            }
            if (file.refs.length > 12) lines.push(`  - …另有 ${file.refs.length - 12} 处引用`);
        }
    }
    lines.push("");
    return lines.join("\n");
}

/** 生成整次扫描的 Markdown 处理方案（可复制给用户/贴到笔记） */
export function buildDuplicateFilesPlanMarkdown(result: Omit<DuplicateFileScanResult, "planMarkdown">): string {
    const lines: string[] = [];
    lines.push("# 虚拟文档树重复文件处理方案");
    lines.push("");
    lines.push(`- 扫描时间：${new Date(result.scannedAt).toLocaleString("zh-CN")}`);
    lines.push(`- 扫描范围：${result.roots.length} 个挂载根（本地文件/文件夹，含合并挂载源）`);
    lines.push(`- 扫描结果：共扫描 ${result.scanned} 个文件，发现 ${result.totalGroups} 组内容完全相同的文件，涉及 ${result.totalDuplicateFiles} 个文件`);
    lines.push(`- 预计可释放：${formatSize(result.reclaimableBytes)}（每组合并保留 1 份后计算）`);
    if (result.truncated || result.truncatedHashed || result.truncatedGroups) {
        const notes: string[] = [];
        if (result.truncated) notes.push(`文件总数达到扫描上限（${DEFAULT_MAX_FILES}）`);
        if (result.truncatedHashed) notes.push(`候选文件较多，已优先比对较大的 ${result.hashedCount} 个文件`);
        if (result.truncatedGroups) notes.push(`重复分组较多，仅列出前 ${MAX_GROUPS} 组`);
        lines.push(`- 注意：${notes.join("；")}，结果可能不完整`);
    }
    lines.push("");
    lines.push("> 说明：脚本只读扫描，不删除文件。建议先处理「无引用可删除」的副本；「需改引后删除」的副本请先更新引用链接（或确认引用可失效）再清理，保留副本优先选择被引用最多、路径更浅的那份。");
    lines.push("");
    if (!result.groups.length) {
        lines.push("未发现内容完全相同的文件。");
        return lines.join("\n");
    }
    result.groups.forEach((group, index) => {
        lines.push(buildDuplicateGroupPlanMarkdown(group, index + 1));
    });
    return lines.join("\n");
}

export async function scanDuplicateFilesInTree(opts?: DuplicateFileScanOptions): Promise<DuplicateFileScanResult> {
    const maxFiles = Math.max(100, opts?.maxFiles ?? DEFAULT_MAX_FILES);
    const maxHashed = Math.max(50, opts?.maxHashed ?? DEFAULT_MAX_HASH_FILES);
    const maxFileSize = Math.max(1024 * 1024, opts?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE);
    const progress = (phase: DuplicateScanProgress["phase"], done: number, total: number, message: string): void => {
        try {
            opts?.onProgress?.({phase, done, total, message});
        } catch {
            // 进度回调失败不影响扫描
        }
    };

    progress("collect", 0, 0, "正在收集虚拟文档树挂载根…");
    const readRoots = (): string[] => Array.from(new Set(
        collectScanRoots().map(r => r.replace(/[\\/]+$/, "")).filter(Boolean),
    ));
    let roots = readRoots();
    // 插件刚启动/页面刚刷新时挂载树可能还在异步加载，短暂等待避免误报「无挂载根」
    for (let i = 0; i < 6 && roots.length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 200));
        roots = readRoots();
    }
    const directMounts = collectDirectFileMounts();

    const files: ScanCandidate[] = [];
    let truncated = false;
    const seenPath = new Set<string>();
    const pushFile = (path: string, root: string, size: number, updated?: string): void => {
        if (files.length >= maxFiles) {
            truncated = true;
            return;
        }
        const key = normPath(path);
        if (!path || seenPath.has(key)) return;
        seenPath.add(key);
        files.push({path, root, size: Math.max(0, Number(size) || 0), updated});
    };

    // 单文件挂载直接加入；目录挂载递归收集
    for (const root of roots) {
        if (directMounts.has(normPath(root))) {
            pushFile(root, root, 0);
            continue;
        }
        if (files.length >= maxFiles) {
            truncated = true;
            break;
        }
        const found: {path: string; name: string; size: number; updated: string}[] = [];
        try {
            await walkFiles(root, found, {
                maxBytes: maxFileSize,
                maxFiles,
                maxDirs: MAX_DIRS,
                filter: DUPLICATE_SCAN_FILTER,
            }, isDataRootPath(root));
        } catch {
            // 挂载根不可读时跳过该根，不阻断其它根
        }
        for (const f of found) {
            if (files.length >= maxFiles) {
                truncated = true;
                break;
            }
            if (shouldSkipSubPath(root, f.path)) continue;
            pushFile(f.path, root, Number(f.size) || 0, f.updated || "");
        }
        // 旧挂载项可能没记录 isDir=false：walkFiles 读目录失败后回退按单文件读取
        if (found.length === 0 && files.length < maxFiles) {
            try {
                const buf = await readBinaryFile(root);
                if (buf.byteLength > 0) pushFile(root, root, buf.byteLength);
            } catch {
                // 真的是空目录或不可读目录：跳过
            }
        }
        if (files.length >= maxFiles) break;
    }

    const scanned = files.length;
    // 目录里 stat 为 0 字节的文件跳过（避免把空占位文件当重复）；
    // 单文件挂载没有 stat 大小，单独走候选读取
    let skippedEmpty = files.filter(f => f.size <= 0 && !directMounts.has(normPath(f.path))).length;
    const unknownSize = files.filter(f => f.size <= 0 && directMounts.has(normPath(f.path)));
    const knownSize = files.filter(f => f.size > 0);

    // 先按大小分组：只有大小相同的文件才值得读盘算哈希
    progress("collect", files.length, files.length, `已收集 ${files.length} 个文件，按大小筛选候选…`);
    const bySize = new Map<number, ScanCandidate[]>();
    for (const f of knownSize) {
        const list = bySize.get(f.size);
        if (list) list.push(f);
        else bySize.set(f.size, [f]);
    }
    const candidates: ScanCandidate[] = [];
    for (const list of bySize.values()) {
        if (list.length > 1) candidates.push(...list);
    }
    // 单文件挂载没有 stat 大小，直接作为候选读一次（同时丢弃空文件）
    for (const f of unknownSize) {
        if (directMounts.has(normPath(f.path))) candidates.push(f);
    }
    candidates.sort((a, b) => (b.size - a.size) || a.path.localeCompare(b.path, "zh-CN"));
    let truncatedHashed = false;
    let hashedCandidates = candidates;
    if (hashedCandidates.length > maxHashed) {
        truncatedHashed = true;
        hashedCandidates = hashedCandidates.slice(0, maxHashed);
    }
    const candidateCount = candidates.length;

    // 并发读取候选内容并计算 SHA-256
    const byHash = new Map<string, ScanCandidate[]>();
    let hashedCount = 0;
    let skippedLarge = 0;
    let hashedDone = 0;
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (true) {
            const index = cursor++;
            if (index >= hashedCandidates.length) return;
            const item = hashedCandidates[index];
            try {
                const buf = await readBinaryFile(item.path);
                if (buf.byteLength > maxFileSize) {
                    skippedLarge++;
                    continue;
                }
                if (buf.byteLength === 0) {
                    skippedEmpty++;
                    continue;
                }
                const hash = await sha256Hex(buf);
                const entry: ScanCandidate = {...item, size: buf.byteLength};
                const old = byHash.get(hash);
                if (old) old.push(entry);
                else byHash.set(hash, [entry]);
                hashedCount++;
            } catch {
                // 单个文件读取失败/权限不足不阻断整次扫描
            } finally {
                hashedDone++;
                if (hashedDone % 8 === 0 || hashedDone === hashedCandidates.length) {
                    progress("hash", hashedDone, hashedCandidates.length, `正在比对文件内容（${hashedDone}/${hashedCandidates.length}）…`);
                }
            }
        }
    };
    await Promise.all([worker(), worker(), worker()]);

    const groups = Array.from(byHash.values())
        .filter(list => list.length > 1)
        .map(list => ({
            hash: "",
            size: list[0].size,
            items: list,
            reclaimable: (list.length - 1) * list[0].size,
        }))
        .sort((a, b) => b.reclaimable - a.reclaimable || b.size - a.size);
    // 重新用 hash 值填充（Map 遍历时 key 不带在 value 里）
    const hashOf = new Map<ScanCandidate[], string>();
    for (const [hash, list] of byHash) if (list.length > 1) hashOf.set(list, hash);
    const groupsWithHash = groups.map(g => ({...g, hash: hashOf.get(g.items as ScanCandidate[]) || ""}));

    const totalGroups = groupsWithHash.length;
    const shownGroups = groupsWithHash.slice(0, MAX_GROUPS);
    const truncatedGroups = totalGroups > shownGroups.length;

    // 批量查引用：挂载根文本文件一次遍历 + 思源 SQL 一次分块
    const allPaths: string[] = [];
    for (const g of shownGroups) for (const it of g.items) allPaths.push(it.path);
    progress("refs", 0, allPaths.length, `正在查找 ${allPaths.length} 个重复文件被谁引用…`);
    let backlinks = new Map<string, BacklinkItem[]>();
    if (allPaths.length > 0) {
        try {
            backlinks = await findBacklinksBatch(allPaths, {roots, filter: DUPLICATE_SCAN_FILTER});
        } catch {
            backlinks = new Map();
        }
    }
    progress("refs", allPaths.length, allPaths.length, "引用分析完成，正在生成处理方案…");

    const outGroups: DuplicateFileGroup[] = [];
    let totalDuplicateFiles = 0;
    let reclaimableBytes = 0;
    for (const g of shownGroups) {
        const entries: DuplicateFileEntry[] = g.items.map(it => {
            const refs = backlinks.get(it.path) || [];
            const refInfo = collectReferencesMap(refs);
            return {
                path: it.path,
                root: it.root,
                size: g.size,
                updated: it.updated,
                refs,
                refCount: refs.length,
                refSourceCount: refInfo.sources,
                plan: "keep" as DuplicateFilePlan,
                reason: "",
            };
        });
        const keeper = pickKeeper(entries);
        for (const entry of entries) {
            if (entry.path === keeper.path) {
                entry.plan = "keep";
                entry.reason = entry.refCount > 0
                    ? `被 ${entry.refCount} 处引用，优先保留`
                    : "无引用，路径更浅/更短，作为保留副本";
            } else if (entry.refCount === 0) {
                entry.plan = "delete";
                entry.reason = "无引用，可直接删除或移入回收站";
            } else {
                entry.plan = "repoint";
                entry.reason = `被 ${entry.refCount} 处引用，需先把引用改指向保留文件再清理`;
            }
        }
        const canDeleteCount = entries.filter(e => e.plan === "delete").length;
        const needRepointCount = entries.filter(e => e.plan === "repoint").length;
        const summary = duplicateGroupSummary(entries, keeper.path);
        outGroups.push({
            hash: g.hash,
            size: g.size,
            files: entries,
            keepPath: keeper.path,
            canDeleteCount,
            needRepointCount,
            reclaimableBytes: (entries.length - 1) * g.size,
            summary,
        });
        totalDuplicateFiles += entries.length;
        reclaimableBytes += (entries.length - 1) * g.size;
    }
    progress("plan", outGroups.length, outGroups.length, "处理方案已生成");

    const baseResult: Omit<DuplicateFileScanResult, "planMarkdown"> = {
        roots,
        scanned,
        candidateCount,
        hashedCount,
        skippedEmpty,
        skippedLarge,
        truncated,
        truncatedHashed,
        truncatedGroups,
        groups: outGroups,
        totalGroups,
        totalDuplicateFiles,
        reclaimableBytes,
        scannedAt: Date.now(),
    };
    return {
        ...baseResult,
        planMarkdown: buildDuplicateFilesPlanMarkdown(baseResult),
    };
}

export {formatSize as formatDuplicateFileSize};