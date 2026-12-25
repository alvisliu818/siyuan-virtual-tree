// 局域网同步「文件索引与单文件详情」（参考 Syncthing /rest/db/browse 的全局目录树与
// /rest/db/file 的 global/local/availability 单文件详情）。
//
// 本插件是文件级同步协议，不维护块级索引；这里把本机已有数据汇总成只读文件索引：
//  - 上次同步基线 lan-sync-baseline.json（本机/对端大小、修改时间、可选哈希）；
//  - 最新待处理清单 lan-sync-need.json（待处理项 / 对端还需 / 仅拉取本机变更）；
//  - 失败项存储（推送/拉取/删除/校验/扫描失败）；
//  - 历史版本条目（.lansync-versions）与最近变更记录。
// 不重新扫描磁盘或网络；点击文件时仅按需 stat 本机对应路径显示实时存在/大小/修改时间。
import type {Plugin} from "siyuan";
import {
    getLanSyncBaselineEntries,
    listLanFailedItems,
    loadLanSyncVersions,
    type LanSyncBaselineEntry,
    type LanSyncFailedItem,
    type LanSyncTask,
    type LanSyncVersionEntry,
} from "./lan-sync";
import {
    getLanSyncNeedSnapshot,
    lanSyncLocalChangeLabel,
    lanSyncNeedActionLabel,
    type LanSyncLocalChangeKind,
    type LanSyncNeedItem,
    type LanSyncNeedSnapshot,
} from "./lan-sync-need";
import {
    lanRecentActionLabel,
    lanRecentTypeLabel,
    listLanRecentChanges,
    type LanRecentChange,
} from "./lan-sync-recent-changes";
import {isNativeFsAvailable, nativeStat} from "./native-fs";
import {joinPath} from "../utils/path";

export const LAN_FILE_INDEX_RECENT_LIMIT = 20;

export interface LanSyncFileRecentItem {
    time: number;
    action: string;
    type: string;
    source: string;
    modifiedBy: string;
}

export interface LanSyncFileFailedInfo {
    kind: string;
    reason: string;
    firstAt: number;
    lastAt: number;
    attempts: number;
}

export interface LanSyncFileIndexEntry {
    /** 相对同步根路径（统一 / 分隔） */
    path: string;
    name: string;
    parent: string;
    /** 该路径已知的最大字节数（基线本机/对端或待处理/本机变更大小取最大） */
    size: number;
    baseline: LanSyncBaselineEntry | null;
    need: LanSyncNeedItem | null;
    remoteNeed: boolean;
    localChange: LanSyncLocalChangeKind | null;
    localChangeSize: number;
    failed: LanSyncFileFailedInfo | null;
    versionCount: number;
    versionLatestAt: number;
    recent: LanSyncFileRecentItem[];
    /** 关注项计数：待处理 + 对端还需 + 仅拉取本机变更 + 失败项（每类最多计 1） */
    issueCount: number;
    /** 数据来源标记：baseline / need / remoteNeed / localChanged / failed / version / recent */
    flags: string[];
}

export interface LanSyncFileIndexInput {
    taskId?: string;
    baseline?: Record<string, LanSyncBaselineEntry> | null;
    needSnapshot?: LanSyncNeedSnapshot | null;
    failedItems?: LanSyncFailedItem[] | null;
    versions?: LanSyncVersionEntry[] | null;
    recentChanges?: LanRecentChange[] | null;
}

export interface LanSyncFileIndexBundle {
    generatedAt: number;
    taskId: string;
    taskName: string;
    localRoot: string;
    entries: LanSyncFileIndexEntry[];
    needSnapshot: LanSyncNeedSnapshot | null;
    versions: LanSyncVersionEntry[];
    recentChanges: LanRecentChange[];
}

export interface LanSyncFileIndexSummary {
    taskId: string;
    taskName: string;
    generatedAt: number;
    indexedFiles: number;
    baselineFiles: number;
    needFiles: number;
    remoteNeedFiles: number;
    localChangedFiles: number;
    failedFiles: number;
    versionFiles: number;
    versionEntries: number;
    recentFiles: number;
    issueFiles: number;
    totalBytes: number;
}

export interface LanSyncFileIndexAggregate {
    totalTasks: number;
    indexedFiles: number;
    baselineFiles: number;
    issueFiles: number;
    versionEntries: number;
}

export interface LanSyncBrowseEntry {
    name: string;
    path: string;
    type: "dir" | "file";
    size: number;
    fileCount: number;
    issueCount: number;
    flags: string[];
}

export interface LanSyncFileDetail {
    taskId: string;
    taskName: string;
    path: string;
    name: string;
    parent: string;
    generatedAt: number;
    flags: string[];
    availability: "both" | "local-only" | "remote-only" | "unknown";
    availabilityLabel: string;
    summary: string;
    baseline: LanSyncBaselineEntry | null;
    plan: {action: string; actionLabel: string; size: number; reason: string; choice: string} | null;
    remoteNeed: boolean;
    localChange: {kind: string; label: string; size: number} | null;
    failed: {kind: string; kindLabel: string; reason: string; firstAt: number; lastAt: number; attempts: number} | null;
    versions: Array<{archivedAt: number; size: number; kind: string; archiveRel: string}>;
    recent: Array<{time: number; action: string; actionLabel: string; type: string; typeLabel: string; source: string; sourceLabel: string; modifiedBy: string}>;
    onDisk: {checked: boolean; exists: boolean; size: number; mtime: number};
    report: string[];
}

export function normalizeLanSyncIndexPath(raw: unknown): string {
    let p = String(raw ?? "").trim().replace(/\\/g, "/");
    p = p.replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    if (!p || p === "." || p.split("/").some(seg => seg === "..")) return "";
    return p;
}

export function lanSyncFileParentPath(path: string): string {
    const p = normalizeLanSyncIndexPath(path);
    const idx = p.lastIndexOf("/");
    return idx > 0 ? p.slice(0, idx) : "";
}

export function lanSyncFileNameOfPath(path: string): string {
    const p = normalizeLanSyncIndexPath(path);
    const idx = p.lastIndexOf("/");
    return idx >= 0 ? p.slice(idx + 1) : p;
}

export function lanSyncFailedKindLabel(kind: string): string {
    switch (kind) {
        case "push": return "推送失败";
        case "pull": return "拉取失败";
        case "delete": return "删除失败";
        case "verify": return "校验失败";
        case "scan": return "扫描失败";
        default: return "同步失败";
    }
}

export function lanSyncVersionKindLabel(kind: string): string {
    switch (kind) {
        case "simple": return "旧版本";
        case "staggered": return "分级版本";
        case "trashcan": return "回收站版本";
        default: return kind || "历史版本";
    }
}

export function formatLanSyncFileBytes(bytes: number): string {
    const v = Math.max(0, Number(bytes) || 0);
    if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
    if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${Math.floor(v)} B`;
}

export function formatLanSyncFileTime(ms: number): string {
    const n = Number(ms) || 0;
    if (n <= 0) return "—";
    try {
        return new Date(n).toLocaleString("zh-CN", {hour12: false});
    } catch {
        return new Date(n).toISOString();
    }
}

/** 把基线、待处理清单、失败项、历史版本与最近变更合并成按路径排序的文件索引。 */
export function buildLanSyncFileIndex(input: LanSyncFileIndexInput): LanSyncFileIndexEntry[] {
    const map = new Map<string, LanSyncFileIndexEntry>();
    const ensure = (rawPath: string): LanSyncFileIndexEntry | null => {
        const path = normalizeLanSyncIndexPath(rawPath);
        if (!path) return null;
        let entry = map.get(path);
        if (!entry) {
            entry = {
                path,
                name: lanSyncFileNameOfPath(path),
                parent: lanSyncFileParentPath(path),
                size: 0,
                baseline: null,
                need: null,
                remoteNeed: false,
                localChange: null,
                localChangeSize: 0,
                failed: null,
                versionCount: 0,
                versionLatestAt: 0,
                recent: [],
                issueCount: 0,
                flags: [],
            };
            map.set(path, entry);
        }
        return entry;
    };

    for (const [rawPath, base] of Object.entries(input.baseline || {})) {
        if (!base || typeof base !== "object") continue;
        const entry = ensure(rawPath);
        if (!entry) continue;
        entry.baseline = {
            size: Math.max(0, Number(base.size) || 0),
            localMtime: Number(base.localMtime) || 0,
            remoteSize: Math.max(0, Number(base.remoteSize) || 0),
            remoteMtime: Number(base.remoteMtime) || 0,
            localHash: base.localHash ? String(base.localHash) : undefined,
            remoteHash: base.remoteHash ? String(base.remoteHash) : undefined,
        };
        entry.size = Math.max(entry.size, entry.baseline.size, entry.baseline.remoteSize);
    }

    const snap = input.needSnapshot || null;
    for (const item of snap?.need || []) {
        const entry = ensure(item?.path);
        if (!entry || !item) continue;
        entry.need = {
            path: entry.path,
            action: item.action,
            size: Math.max(0, Number(item.size) || 0),
            reason: item.reason ? String(item.reason) : undefined,
            choice: item.choice ? String(item.choice) : undefined,
        };
        entry.size = Math.max(entry.size, entry.need.size);
    }
    for (const item of snap?.remoteNeed || []) {
        const entry = ensure(item?.path);
        if (!entry || !item) continue;
        entry.remoteNeed = true;
        entry.size = Math.max(entry.size, Math.max(0, Number(item.size) || 0));
    }
    for (const item of snap?.localChanged || []) {
        const entry = ensure(item?.path);
        if (!entry || !item) continue;
        entry.localChange = item.change;
        entry.localChangeSize = Math.max(0, Number(item.size) || 0);
        entry.size = Math.max(entry.size, entry.localChangeSize);
    }

    for (const item of input.failedItems || []) {
        if (!item) continue;
        if (input.taskId && item.taskId && item.taskId !== input.taskId) continue;
        const entry = ensure(item.path);
        if (!entry) continue;
        entry.failed = {
            kind: String(item.kind || "other"),
            reason: String(item.reason || ""),
            firstAt: Number(item.firstAt) || 0,
            lastAt: Number(item.lastAt) || 0,
            attempts: Math.max(1, Math.floor(Number(item.attempts) || 1)),
        };
    }

    for (const v of input.versions || []) {
        if (!v) continue;
        const entry = ensure(v.rel);
        if (!entry) continue;
        entry.versionCount += 1;
        entry.versionLatestAt = Math.max(entry.versionLatestAt, Number(v.archivedAt) || 0);
        entry.size = Math.max(entry.size, Math.max(0, Number(v.size) || 0));
    }

    for (const rc of input.recentChanges || []) {
        if (!rc) continue;
        if (input.taskId && rc.taskId && rc.taskId !== input.taskId) continue;
        const entry = ensure(rc.path);
        if (!entry) continue;
        entry.recent.push({
            time: Number(rc.time) || 0,
            action: String(rc.action || ""),
            type: String(rc.type || "file"),
            source: String(rc.source || ""),
            modifiedBy: String(rc.modifiedBy || ""),
        });
    }

    const out: LanSyncFileIndexEntry[] = [];
    for (const entry of map.values()) {
        if (entry.recent.length) {
            entry.recent.sort((a, b) => b.time - a.time);
            if (entry.recent.length > LAN_FILE_INDEX_RECENT_LIMIT) entry.recent.length = LAN_FILE_INDEX_RECENT_LIMIT;
        }
        const flags: string[] = [];
        let issues = 0;
        if (entry.baseline) flags.push("baseline");
        if (entry.need) { flags.push("need"); issues++; }
        if (entry.remoteNeed) { flags.push("remoteNeed"); issues++; }
        if (entry.localChange) { flags.push("localChanged"); issues++; }
        if (entry.failed) { flags.push("failed"); issues++; }
        if (entry.versionCount > 0) flags.push("version");
        if (entry.recent.length > 0) flags.push("recent");
        entry.issueCount = issues;
        entry.flags = flags;
        out.push(entry);
    }
    out.sort((a, b) => a.path.localeCompare(b.path, "zh-CN", {numeric: true}));
    return out;
}

/** 读取某任务的文件索引数据包（只读：基线 + 待处理清单 + 失败项 + 历史版本 + 最近变更）。 */
export async function loadLanSyncFileIndex(plugin: Plugin & {config?: any}, task: Pick<LanSyncTask, "id" | "name" | "localRoot">): Promise<LanSyncFileIndexBundle> {
    const taskId = String(task.id || "");
    const taskName = String(task.name || taskId);
    const safe = async <T>(p: Promise<T>, fallback: T): Promise<T> => {
        try { return await p; } catch { return fallback; }
    };
    const [baseline, needSnapshot, failedItems, versions, recentAll] = await Promise.all([
        safe(getLanSyncBaselineEntries(plugin as any, taskId), {} as Record<string, LanSyncBaselineEntry>),
        safe(getLanSyncNeedSnapshot(plugin as any, taskId), undefined),
        safe(listLanFailedItems(plugin as any, taskId), [] as LanSyncFailedItem[]),
        safe(loadLanSyncVersions(plugin as any, taskId), [] as LanSyncVersionEntry[]),
        safe(Promise.resolve(listLanRecentChanges()), [] as LanRecentChange[]),
    ]);
    const taskRecentAll = (recentAll || []).filter(rc => rc && rc.taskId === taskId);
    const entries = buildLanSyncFileIndex({
        taskId,
        baseline,
        needSnapshot: needSnapshot || null,
        failedItems,
        versions,
        recentChanges: taskRecentAll,
    });
    return {
        generatedAt: Date.now(),
        taskId,
        taskName,
        localRoot: String(task.localRoot || ""),
        entries,
        needSnapshot: needSnapshot || null,
        versions: versions || [],
        recentChanges: taskRecentAll,
    };
}

export function summarizeLanSyncFileIndexBundle(bundle: LanSyncFileIndexBundle): LanSyncFileIndexSummary {
    const entries = bundle?.entries || [];
    const countFlag = (flag: string): number => entries.filter(e => e.flags.includes(flag)).length;
    return {
        taskId: bundle?.taskId || "",
        taskName: bundle?.taskName || bundle?.taskId || "",
        generatedAt: Number(bundle?.generatedAt) || 0,
        indexedFiles: entries.length,
        baselineFiles: countFlag("baseline"),
        needFiles: countFlag("need"),
        remoteNeedFiles: countFlag("remoteNeed"),
        localChangedFiles: countFlag("localChanged"),
        failedFiles: countFlag("failed"),
        versionFiles: countFlag("version"),
        versionEntries: entries.reduce((sum, e) => sum + (Number(e.versionCount) || 0), 0),
        recentFiles: countFlag("recent"),
        issueFiles: entries.filter(e => e.issueCount > 0).length,
        totalBytes: entries.reduce((sum, e) => sum + Math.max(0, Number(e.size) || 0), 0),
    };
}

export function summarizeLanSyncFileIndexBundles(bundles: LanSyncFileIndexBundle[]): LanSyncFileIndexAggregate {
    const list = Array.isArray(bundles) ? bundles : [];
    let indexedFiles = 0;
    let baselineFiles = 0;
    let issueFiles = 0;
    let versionEntries = 0;
    for (const b of list) {
        const s = summarizeLanSyncFileIndexBundle(b);
        indexedFiles += s.indexedFiles;
        baselineFiles += s.baselineFiles;
        issueFiles += s.issueFiles;
        versionEntries += s.versionEntries;
    }
    return {totalTasks: list.length, indexedFiles, baselineFiles, issueFiles, versionEntries};
}

export function formatLanSyncFileIndexSummaryDetail(s: LanSyncFileIndexSummary): string {
    return `${s.taskName || s.taskId || "任务"}：索引 ${s.indexedFiles} 个文件（基线 ${s.baselineFiles} · 待处理 ${s.needFiles} · 对端还需 ${s.remoteNeedFiles} · 仅拉取 ${s.localChangedFiles} · 失败 ${s.failedFiles} · 历史版本 ${s.versionEntries}）`;
}

export function formatLanSyncFileIndexAggregateDetail(a: LanSyncFileIndexAggregate): string {
    if (!a.totalTasks) return "尚无文件索引（需先完成同步或预览以生成基线/待处理清单）";
    return `${a.totalTasks} 个任务共索引 ${a.indexedFiles} 个文件（基线 ${a.baselineFiles} · 需关注 ${a.issueFiles} · 历史版本 ${a.versionEntries}）`;
}

export function formatLanSyncFileIndexReportLines(summaries: LanSyncFileIndexSummary[]): string[] {
    const list = Array.isArray(summaries) ? summaries : [];
    if (!list.length) return ["  - 暂无文件索引记录。"];
    return list.map(s => `  - ${formatLanSyncFileIndexSummaryDetail(s)}`);
}

/** 列出某目录前缀下的一级子目录与文件（目录在前，文件在后；参考 /rest/db/browse 的目录树）。 */
export function listLanSyncDirectory(entries: LanSyncFileIndexEntry[], rawPrefix = ""): LanSyncBrowseEntry[] {
    const prefix = normalizeLanSyncIndexPath(rawPrefix);
    const prefixSlash = prefix ? `${prefix}/` : "";
    const dirs = new Map<string, {fileCount: number; size: number; issueCount: number; flags: Set<string>}>();
    const files: LanSyncBrowseEntry[] = [];
    for (const entry of entries || []) {
        if (!entry?.path) continue;
        if (prefix && entry.path === prefix) continue;
        if (prefixSlash && !entry.path.startsWith(prefixSlash)) continue;
        if (!prefix && entry.path.startsWith("/")) continue;
        const rest = prefix ? entry.path.slice(prefixSlash.length) : entry.path;
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash >= 0) {
            const name = rest.slice(0, slash);
            if (!name) continue;
            let d = dirs.get(name);
            if (!d) {
                d = {fileCount: 0, size: 0, issueCount: 0, flags: new Set<string>()};
                dirs.set(name, d);
            }
            d.fileCount += 1;
            d.size += Math.max(0, Number(entry.size) || 0);
            if (entry.issueCount > 0) d.issueCount += 1;
            for (const f of entry.flags) d.flags.add(f);
        } else {
            files.push({
                name: rest,
                path: entry.path,
                type: "file",
                size: Math.max(0, Number(entry.size) || 0),
                fileCount: 1,
                issueCount: entry.issueCount || 0,
                flags: entry.flags.slice(),
            });
        }
    }
    const out: LanSyncBrowseEntry[] = [];
    for (const [name, d] of dirs) {
        out.push({
            name,
            path: `${prefixSlash}${name}`,
            type: "dir",
            size: d.size,
            fileCount: d.fileCount,
            issueCount: d.issueCount,
            flags: Array.from(d.flags),
        });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", {numeric: true}));
    files.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", {numeric: true}));
    return out.concat(files);
}

/** 按相对路径筛选文件索引（空格分词后所有词都需命中路径，忽略大小写）；返回总数与前 limit 条。 */
export function searchLanSyncFileIndex(entries: LanSyncFileIndexEntry[], query: string, limit = 300): {total: number; results: LanSyncFileIndexEntry[]} {
    const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    const all = entries || [];
    if (!tokens.length) return {total: all.length, results: all.slice(0, Math.max(0, limit))};
    const matched = all.filter(e => {
        const hay = `${e.path} ${e.parent}`.toLowerCase();
        return tokens.every(t => hay.includes(t));
    });
    return {total: matched.length, results: matched.slice(0, Math.max(0, limit))};
}

/** 生成单文件详情（参考 Syncthing /rest/db/file 的 global/local/availability 结构）。 */
export function buildLanSyncFileDetail(bundle: LanSyncFileIndexBundle, rawPath: string): LanSyncFileDetail | null {
    const path = normalizeLanSyncIndexPath(rawPath);
    if (!path) return null;
    const entry = (bundle?.entries || []).find(e => e.path === path);
    if (!entry) return null;
    const taskId = bundle.taskId || "";
    const taskName = bundle.taskName || taskId;

    let availability: LanSyncFileDetail["availability"] = "unknown";
    let availabilityLabel = "索引信息不足";
    if (entry.baseline) {
        availability = "both";
        availabilityLabel = "本机 + 对端（上次同步基线）";
    } else if (entry.need) {
        if (entry.need.action === "upload" || entry.need.action === "deleteRemote") {
            availability = "local-only";
            availabilityLabel = entry.need.action === "upload" ? "仅本机（待上传）" : "仅本机（待删除对端）";
        } else if (entry.need.action === "download" || entry.need.action === "remoteDeleted") {
            availability = "remote-only";
            availabilityLabel = entry.need.action === "download" ? "仅对端（待下载）" : "仅对端（对端已删除）";
        } else if (entry.need.action === "conflict") {
            availability = "both";
            availabilityLabel = "两侧均有（冲突待处理）";
        } else if (entry.need.action === "skip") {
            availability = "unknown";
            availabilityLabel = "两侧状态待确认（已跳过）";
        }
    } else if (entry.remoteNeed) {
        availability = "remote-only";
        availabilityLabel = "仅对端还要（对端需拉取/删除）";
    } else if (entry.localChange === "added" || entry.localChange === "modified") {
        availability = "local-only";
        availabilityLabel = "仅本机（仅拉取保护未回传）";
    } else if (entry.localChange === "deleted") {
        availability = "remote-only";
        availabilityLabel = "仅对端（本机已删除，未回传）";
    }

    const parts: string[] = [];
    if (entry.baseline) parts.push("已同步基线");
    if (entry.need) parts.push(`待处理：${lanSyncNeedActionLabel(entry.need.action)}`);
    if (entry.remoteNeed) parts.push("对端还需");
    if (entry.localChange) parts.push(lanSyncLocalChangeLabel(entry.localChange));
    if (entry.failed) parts.push(lanSyncFailedKindLabel(entry.failed.kind));
    if (entry.versionCount > 0) parts.push(`历史版本 ${entry.versionCount} 个`);
    if (entry.recent.length > 0) parts.push(`最近变更 ${entry.recent.length} 条`);
    if (entry.baseline && entry.issueCount === 0 && !entry.versionCount && !entry.recent.length) parts.push("无待处理");
    const summary = parts.length ? parts.join(" · ") : "仅索引";

    let onDisk = {checked: false, exists: false, size: 0, mtime: 0};
    const localRoot = String(bundle.localRoot || "");
    if (localRoot && isNativeFsAvailable()) {
        try {
            const st = nativeStat(joinPath(localRoot, path));
            onDisk = {
                checked: true,
                exists: !!st,
                size: st ? Math.max(0, Number(st.size) || 0) : 0,
                mtime: st ? Number(st.mtimeMs) || 0 : 0,
            };
        } catch {
            onDisk = {checked: false, exists: false, size: 0, mtime: 0};
        }
    }

    const versions = (bundle.versions || [])
        .filter(v => normalizeLanSyncIndexPath(v?.rel) === path)
        .slice()
        .sort((a, b) => (Number(b.archivedAt) || 0) - (Number(a.archivedAt) || 0))
        .map(v => ({
            archivedAt: Number(v.archivedAt) || 0,
            size: Math.max(0, Number(v.size) || 0),
            kind: String(v.kind || ""),
            archiveRel: String(v.archiveRel || ""),
        }));
    const recent = entry.recent.slice().sort((a, b) => b.time - a.time).map(rc => ({
        time: rc.time,
        action: rc.action,
        actionLabel: lanRecentActionLabel(rc.action as any),
        type: rc.type,
        typeLabel: lanRecentTypeLabel(rc.type as any),
        source: rc.source,
        sourceLabel: rc.source === "remote" ? "对端" : "本机",
        modifiedBy: rc.modifiedBy,
    }));

    const detail: LanSyncFileDetail = {
        taskId,
        taskName,
        path,
        name: entry.name,
        parent: entry.parent,
        generatedAt: Number(bundle.generatedAt) || Date.now(),
        flags: entry.flags.slice(),
        availability,
        availabilityLabel,
        summary,
        baseline: entry.baseline ? {...entry.baseline} : null,
        plan: entry.need ? {
            action: entry.need.action,
            actionLabel: lanSyncNeedActionLabel(entry.need.action),
            size: entry.need.size,
            reason: entry.need.reason || "",
            choice: entry.need.choice || "",
        } : null,
        remoteNeed: entry.remoteNeed,
        localChange: entry.localChange ? {
            kind: entry.localChange,
            label: lanSyncLocalChangeLabel(entry.localChange),
            size: entry.localChangeSize,
        } : null,
        failed: entry.failed ? {
            kind: entry.failed.kind,
            kindLabel: lanSyncFailedKindLabel(entry.failed.kind),
            reason: entry.failed.reason,
            firstAt: entry.failed.firstAt,
            lastAt: entry.failed.lastAt,
            attempts: entry.failed.attempts,
        } : null,
        versions,
        recent,
        onDisk,
        report: [],
    };
    detail.report = formatLanSyncFileDetailReport(detail);
    return detail;
}

/** 单文件详情可复制文本（不含令牌等凭据）。 */
export function formatLanSyncFileDetailReport(d: LanSyncFileDetail): string[] {
    const lines: string[] = [
        "文件详情（参考 Syncthing /rest/db/file）",
        `- 任务:${d.taskName || d.taskId}`,
        `- 路径:${d.path}`,
        `- 可用性:${d.availabilityLabel}`,
        `- 摘要:${d.summary}`,
    ];
    if (d.onDisk.checked) {
        lines.push(d.onDisk.exists
            ? `- 本机文件(实时):存在 · ${formatLanSyncFileBytes(d.onDisk.size)} · 修改时间 ${formatLanSyncFileTime(d.onDisk.mtime)}`
            : "- 本机文件(实时):未找到（可能已删除或尚未下载）");
    } else {
        lines.push("- 本机文件(实时):未检测（当前环境无法 stat 或未配置本机根目录）");
    }
    if (d.baseline) {
        lines.push(`- 上次同步本机:${formatLanSyncFileBytes(d.baseline.size)} · 修改时间 ${formatLanSyncFileTime(d.baseline.localMtime)}${d.baseline.localHash ? ` · 哈希 ${d.baseline.localHash}` : ""}`);
        lines.push(`- 上次同步对端:${formatLanSyncFileBytes(d.baseline.remoteSize)} · 修改时间 ${formatLanSyncFileTime(d.baseline.remoteMtime)}${d.baseline.remoteHash ? ` · 哈希 ${d.baseline.remoteHash}` : ""}`);
    } else {
        lines.push("- 上次同步基线:无（尚未成功同步过或未建立基线）");
    }
    if (d.plan) {
        lines.push(`- 待处理:${d.plan.actionLabel}${d.plan.reason ? `（原因：${d.plan.reason}）` : ""}${d.plan.choice ? `（选择：${d.plan.choice}）` : ""}`);
    }
    if (d.remoteNeed) lines.push("- 对端还需:是（对端仍需从本端拉取或删除）");
    if (d.localChange) lines.push(`- 仅拉取本机变更:${d.localChange.label} · ${formatLanSyncFileBytes(d.localChange.size)}`);
    if (d.failed) {
        lines.push(`- 失败项:${d.failed.kindLabel} · 尝试 ${d.failed.attempts} 次 · 最近 ${formatLanSyncFileTime(d.failed.lastAt)}${d.failed.reason ? ` · ${d.failed.reason}` : ""}`);
    }
    if (d.versions.length) {
        lines.push(`- 历史版本(${d.versions.length}):`);
        for (const v of d.versions.slice(0, 10)) {
            lines.push(`  - ${formatLanSyncFileTime(v.archivedAt)} · ${formatLanSyncFileBytes(v.size)} · ${lanSyncVersionKindLabel(v.kind)}`);
        }
    }
    if (d.recent.length) {
        lines.push(`- 最近变更(${d.recent.length}):`);
        for (const r of d.recent.slice(0, 10)) {
            lines.push(`  - ${formatLanSyncFileTime(r.time)} · ${r.sourceLabel}${r.modifiedBy ? `(${r.modifiedBy})` : ""} · ${r.actionLabel}${r.typeLabel}`);
        }
    }
    return lines;
}