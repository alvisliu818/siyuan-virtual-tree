// Syncthing / 第三方同步冲突副本扫描与清理（参考 momentum syncConflicts 按功能并入）。
// 识别 `name.sync-conflict-YYYYMMDD-HHMMSS-XXXX` 与 `name.sync-conflict-... .ext` 两种命名，
// 按修改时间选最新版本写回规范文件，并删除其余冲突副本。
import {postJSON, readDir, readTextFile, removeFile, writeFile} from "../api/file";

export const SYNC_CONFLICT_RE = /\.sync-conflict-\d{8}-\d{6}-[A-Za-z0-9]+/;

const TEXT_EXT_RE = /\.(md|markdown|json|txt|csv|tsv|yaml|yml|sy|js|mjs|cjs|ts|tsx|jsx|css|scss|html|htm|xml|log|ini|conf|toml)$/i;

const SKIP_DIRS = new Set(["assets", "history", "temp", "node_modules", ".git", "av", ".trash", "recycle"]);

export function isSyncConflictName(name: string): boolean {
    return SYNC_CONFLICT_RE.test(String(name ?? ""));
}

/** 从冲突副本名恢复规范文件名。 */
export function baseNameFromConflict(name: string): string {
    const m = /^(.*?)\.sync-conflict-\d{8}-\d{6}-[A-Za-z0-9]+(.*)$/.exec(String(name ?? ""));
    if (!m) return String(name ?? "");
    const head = m[1];
    const tail = m[2] ?? "";
    if (tail.startsWith(".") && !/\.[A-Za-z0-9]+$/.test(head)) return head + tail;
    return head;
}

export interface SyncConflictEntry {
    name: string;
    path: string;
    isConflict: boolean;
    ms: number;
    updated: string;
    size: number;
}

export interface SyncConflictGroup {
    dir: string;
    base: string;
    canonicalPath: string;
    canonicalExists: boolean;
    winnerPath: string;
    winnerName: string;
    needsRestore: boolean;
    removable: string[];
    entries: SyncConflictEntry[];
    /** 无法安全处理时的原因（例如二进制文件的冲突版本更新、需要写回时跳过）。 */
    skippedReason?: string;
}

export interface SyncConflictScanResult {
    dirs: string[];
    groups: SyncConflictGroup[];
    errors: string[];
    totalConflicts: number;
}

export interface SyncConflictCleanupResult {
    removed: number;
    restored: number;
    skipped: number;
    failed: number;
    removedPaths: string[];
    restoredPaths: string[];
    errors: string[];
}

export interface SyncConflictScanOptions {
    recursive?: boolean;
    maxDepth?: number;
}

export interface SyncConflictTarget {
    dir: string;
    recursive?: boolean;
    maxDepth?: number;
}

function normalizeDir(dir: string): string {
    const s = String(dir ?? "").trim().replace(/\\/g, "/");
    if (!s) return "/";
    if (s === "/") return "/";
    return s.replace(/\/+$/, "");
}

function joinDir(dir: string, name: string): string {
    const d = normalizeDir(dir);
    return d === "/" ? `/${name}` : `${d}/${name}`;
}

function entryMs(updated: string): number {
    const t = Date.parse(String(updated ?? ""));
    if (Number.isFinite(t)) return t;
    const n = Number(updated);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
    return 0;
}

function canonicalBaseOf(name: string): string {
    return isSyncConflictName(name) ? baseNameFromConflict(name) : name;
}

export function syncConflictRoots(pluginName?: string): string[] {
    const roots = ["/data"];
    const name = String(pluginName || "").trim() || "siyuan-virtual-tree";
    roots.push(`/data/storage/petal/${name}`, `/data/plugins/${name}`);
    return Array.from(new Set(roots.map(normalizeDir)));
}

interface CollectedDir {
    dir: string;
    entries: SyncConflictEntry[];
}

async function collectDir(dir: string, out: CollectedDir[], errors: string[]): Promise<any[] | null> {
    try {
        const list = await readDir(dir);
        const entries: SyncConflictEntry[] = [];
        for (const item of list || []) {
            if (!item || item.isDir) continue;
            const name = String(item.name ?? "");
            if (!name) continue;
            entries.push({
                name,
                path: joinDir(dir, name),
                isConflict: isSyncConflictName(name),
                ms: entryMs(String(item.updated ?? "")),
                updated: String(item.updated ?? ""),
                size: Number(item.size) || 0,
            });
        }
        if (entries.some(e => e.isConflict)) out.push({dir, entries});
        return list || [];
    } catch (e) {
        errors.push(`${dir}: ${(e as Error)?.message || String(e)}`);
        return null;
    }
}

async function collectDirsRecursive(dir: string, out: CollectedDir[], errors: string[], depth: number, maxDepth: number): Promise<void> {
    const list = await collectDir(dir, out, errors);
    if (!list || depth >= maxDepth) return;
    for (const item of list) {
        if (!item?.isDir) continue;
        const name = String(item.name ?? "");
        if (!name || SKIP_DIRS.has(name.toLowerCase())) continue;
        if (name.startsWith(".") && name !== ".config") continue;
        await collectDirsRecursive(joinDir(dir, name), out, errors, depth + 1, maxDepth);
    }
}

function buildGroups(collected: CollectedDir[]): {groups: SyncConflictGroup[]; totalConflicts: number} {
    const groups: SyncConflictGroup[] = [];
    let totalConflicts = 0;
    for (const {dir, entries} of collected) {
        const byBase = new Map<string, SyncConflictEntry[]>();
        for (const entry of entries) {
            if (!entry.isConflict && entry.name !== canonicalBaseOf(entry.name)) continue;
            const base = canonicalBaseOf(entry.name);
            // 只收规范名与冲突副本；同一目录中与 base 无关的文件不参与
            if (!entry.isConflict && base !== entry.name) continue;
            const list = byBase.get(base) || [];
            list.push(entry);
            byBase.set(base, list);
        }
        for (const [base, groupEntries] of byBase) {
            const conflicts = groupEntries.filter(e => e.isConflict);
            if (!conflicts.length) continue;
            totalConflicts += conflicts.length;
            const canonicalPath = joinDir(dir, base);
            const canonicalEntry = groupEntries.find(e => !e.isConflict && e.path === canonicalPath);
            // 最新修改时间优先；时间相同则优先规范文件，避免无意义重写
            const sorted = [...groupEntries].sort((a, b) => {
                if (b.ms !== a.ms) return b.ms - a.ms;
                if (a.isConflict !== b.isConflict) return a.isConflict ? 1 : -1;
                return a.name.localeCompare(b.name);
            });
            const winner = sorted[0];
            const needsRestore = winner.path !== canonicalPath;
            const removable = conflicts.map(e => e.path);
            let skippedReason: string | undefined;
            if (needsRestore && !TEXT_EXT_RE.test(base)) {
                skippedReason = `非文本文件且最新版本为冲突副本，跳过写回（${base}）`;
            }
            groups.push({
                dir,
                base,
                canonicalPath,
                canonicalExists: !!canonicalEntry,
                winnerPath: winner.path,
                winnerName: winner.name,
                needsRestore,
                removable,
                entries: groupEntries,
                skippedReason,
            });
        }
    }
    return {groups, totalConflicts};
}

/**
 * 默认扫描目标：/data 直层、当前打开的笔记本目录直层、本插件 petal 与插件目录；
 * 额外目录（用户填写）继续递归扫描。避免对 /data 全树递归拖慢大工作空间。
 */
export async function defaultSyncConflictTargets(pluginName?: string, extraDirs: string[] = []): Promise<SyncConflictTarget[]> {
    const name = String(pluginName || "").trim() || "siyuan-virtual-tree";
    const targets: SyncConflictTarget[] = [
        {dir: "/data", recursive: false},
        {dir: `/data/storage/petal/${name}`, recursive: true, maxDepth: 2},
        {dir: `/data/plugins/${name}`, recursive: false},
    ];
    try {
        const data = await postJSON<any>("/api/notebook/lsNotebooks", {});
        const notebooks = Array.isArray(data) ? data : (Array.isArray(data?.notebooks) ? data.notebooks : []);
        for (const nb of notebooks) {
            const id = String(nb?.id ?? "").trim();
            if (id) targets.push({dir: `/data/${id}`, recursive: false});
        }
    } catch {
        // lsNotebooks 不可用时仍扫描 /data 直层与插件目录，用户可手填额外目录
    }
    for (const extra of extraDirs || []) {
        const dir = normalizeDir(extra);
        if (dir && dir !== "/") targets.push({dir, recursive: true, maxDepth: 3});
    }
    const seen = new Set<string>();
    const out: SyncConflictTarget[] = [];
    for (const t of targets) {
        const dir = normalizeDir(t.dir);
        const key = `${dir}#${t.recursive === false ? "0" : "1"}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({...t, dir});
    }
    return out;
}

/** 扫描指定目标目录中的 Syncthing 冲突副本（只读，不改文件）。 */
export async function scanSyncConflictTargets(targets: SyncConflictTarget[]): Promise<SyncConflictScanResult> {
    const errors: string[] = [];
    const collected: CollectedDir[] = [];
    const dirs: string[] = [];
    const seen = new Set<string>();
    for (const target of targets || []) {
        const root = normalizeDir(target.dir);
        if (!root || seen.has(root)) continue;
        seen.add(root);
        dirs.push(root);
        const recursive = target.recursive !== false;
        const maxDepth = Number.isFinite(target.maxDepth) ? Math.max(0, Number(target.maxDepth)) : 4;
        if (recursive) await collectDirsRecursive(root, collected, errors, 0, maxDepth);
        else await collectDir(root, collected, errors);
    }
    const {groups, totalConflicts} = buildGroups(collected);
    return {dirs, groups, errors, totalConflicts};
}

/** 扫描指定目录中的 Syncthing 冲突副本（统一按同一递归选项处理）。 */
export async function scanSyncConflicts(dirs: string[], options: SyncConflictScanOptions = {}): Promise<SyncConflictScanResult> {
    return scanSyncConflictTargets((dirs || []).map(dir => ({
        dir,
        recursive: options.recursive !== false,
        maxDepth: options.maxDepth,
    })));
}

async function runSyncConflictCleanup(
    scan: SyncConflictScanResult,
): Promise<{scan: SyncConflictScanResult; result: SyncConflictCleanupResult}> {
    const result: SyncConflictCleanupResult = {
        removed: 0,
        restored: 0,
        skipped: 0,
        failed: 0,
        removedPaths: [],
        restoredPaths: [],
        errors: [],
    };
    const remainingGroups: SyncConflictGroup[] = [];
    for (const group of scan.groups) {
        if (group.skippedReason) {
            result.skipped++;
            remainingGroups.push(group);
            continue;
        }
        let groupFailed = false;
        try {
            if (group.needsRestore) {
                const content = await readTextFile(group.winnerPath);
                await writeFile(group.canonicalPath, content);
                result.restored++;
                result.restoredPaths.push(group.canonicalPath);
            }
            for (const path of group.removable) {
                try {
                    await removeFile(path);
                    result.removed++;
                    result.removedPaths.push(path);
                } catch (e) {
                    groupFailed = true;
                    result.failed++;
                    result.errors.push(`${path}: ${(e as Error)?.message || String(e)}`);
                }
            }
        } catch (e) {
            groupFailed = true;
            result.failed++;
            result.errors.push(`${group.canonicalPath}: ${(e as Error)?.message || String(e)}`);
        }
        if (groupFailed) remainingGroups.push(group);
    }
    // 用清理结果直接推导剩余分组，避免清理后再做一轮慢速目录扫描
    const postScan: SyncConflictScanResult = {
        ...scan,
        groups: remainingGroups,
        totalConflicts: remainingGroups.reduce((n, g) => n + g.removable.length, 0),
    };
    return {scan: postScan, result};
}

/** 对已有扫描结果执行清理（不再重扫目录，适合对话框先扫描后清理）。 */
export async function cleanupScannedSyncConflicts(
    scan: SyncConflictScanResult,
): Promise<{scan: SyncConflictScanResult; result: SyncConflictCleanupResult}> {
    return runSyncConflictCleanup(scan);
}

/** 清理目标目录的冲突副本：最新内容写回规范文件，删除冲突副本。 */
export async function cleanupSyncConflictTargets(
    targets: SyncConflictTarget[],
): Promise<{scan: SyncConflictScanResult; result: SyncConflictCleanupResult}> {
    const scan = await scanSyncConflictTargets(targets);
    return runSyncConflictCleanup(scan);
}

/** 清理冲突副本（统一按同一递归选项处理）。 */
export async function cleanupSyncConflicts(
    dirs: string[],
    options: SyncConflictScanOptions = {},
): Promise<{scan: SyncConflictScanResult; result: SyncConflictCleanupResult}> {
    const targets = (dirs || []).map(dir => ({
        dir,
        recursive: options.recursive !== false,
        maxDepth: options.maxDepth,
    }));
    const scan = await scanSyncConflictTargets(targets);
    return runSyncConflictCleanup(scan);
}