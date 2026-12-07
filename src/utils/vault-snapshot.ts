// 全库快照（Obsidian time-machine 的核心子集）。
//
// 上游是「整个库的时间机器」：定时快照 + 任意两点对比 + 回滚。这里的范围：
//  - 只记文件清单元信息（路径 / 大小 / 修改时间），不复制文件内容 —— 内容级
//    历史仍由「版本控制」负责（打开文件时按需记录），两套东西互补；
//  - 快照存插件数据（data/storage/petal/<plugin>/vault-snapshots.json），
//    最多保留 12 份，超出按时间淘汰最旧的；
//  - 对比支持「快照 vs 当前」和「任意两份快照 A→B」：多出来的 = 新增，
//    少掉的 = 删除，大小/时间变了的 = 修改。
//  - 「找回」不复制内容：删除项交给回收站，修改项交给版本历史，都没有就如实说明。
import type {Plugin} from "siyuan";
import {collectScanRoots, walkFiles} from "./wikilink";
import {basename} from "./path";
import {snapshotSignature} from "./snapshot-plan";

const STORAGE_KEY = "vault-snapshots.json";
const MAX_SNAPSHOTS = 12;
const MAX_FILES = 40000;
const MAX_DIRS = 20000;

/** 单个文件在快照里的最小记录：[路径, 字节数, 修改时间] */
type SnapshotFile = [string, number, string];

export interface VaultSnapshot {
    id: string;
    name: string;
    ts: number;
    note?: string;
    truncated: boolean;
    fileCount: number;
    totalBytes: number;
    files: SnapshotFile[];
    /** 由定时器自动拍的（界面上标注出来，手动快照没有这个字段） */
    auto?: boolean;
}

interface SnapshotStore {
    version: 1;
    items: VaultSnapshot[];
}

export interface SnapshotDiff {
    added: string[];
    removed: string[];
    modified: string[];
    truncated: boolean;
    scanned: number;
    totalBytes: number;
}

function newId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function loadStore(plugin: Plugin): Promise<SnapshotStore> {
    try {
        const data = await plugin.loadData(STORAGE_KEY);
        const parsed = typeof data === "string" ? JSON.parse(data) : data;
        if (parsed && Array.isArray(parsed.items)) {
            return {version: 1, items: parsed.items as VaultSnapshot[]};
        }
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 读取快照失败:", e);
    }
    return {version: 1, items: []};
}

async function saveStore(plugin: Plugin, store: SnapshotStore): Promise<void> {
    await plugin.saveData(STORAGE_KEY, store);
}

/** 扫描当前挂载根，返回 [路径, 大小, 修改时间] 列表。 */
async function scanCurrent(): Promise<{files: SnapshotFile[]; truncated: boolean}> {
    const roots = collectScanRoots();
    const out: {path: string; name: string; size: number; updated: string}[] = [];
    for (const root of roots) {
        await walkFiles(root, out, {maxFiles: MAX_FILES, maxDirs: MAX_DIRS});
    }
    return {
        files: out.map(f => [f.path, Number(f.size) || 0, String(f.updated || "")] as SnapshotFile),
        truncated: out.length >= MAX_FILES,
    };
}

/** 新建快照（name 留空自动用时间）。返回写入后的快照。 */
export async function createSnapshot(plugin: Plugin, name?: string, note?: string): Promise<VaultSnapshot> {
    const {files, truncated} = await scanCurrent();
    const store = await loadStore(plugin);
    const snapshot: VaultSnapshot = {
        id: newId(),
        name: (name || "").trim() || new Date().toLocaleString("zh-CN", {hour12: false}),
        ts: Date.now(),
        note: note?.trim() || undefined,
        truncated,
        fileCount: files.length,
        totalBytes: files.reduce((sum, f) => sum + (Number(f[1]) || 0), 0),
        files,
    };
    store.items.unshift(snapshot);
    // 超出上限按时间淘汰最旧的：快照只是元信息，但 12 份之外价值有限
    if (store.items.length > MAX_SNAPSHOTS) store.items.length = MAX_SNAPSHOTS;
    await saveStore(plugin, store);
    return snapshot;
}

export async function listSnapshots(plugin: Plugin): Promise<VaultSnapshot[]> {
    const store = await loadStore(plugin);
    return store.items.slice().sort((a, b) => b.ts - a.ts);
}

export async function deleteSnapshot(plugin: Plugin, id: string): Promise<void> {
    const store = await loadStore(plugin);
    store.items = store.items.filter(s => s.id !== id);
    await saveStore(plugin, store);
}

// ==== 自动快照(定时) ====
//
// 判定规则在 utils/snapshot-plan.ts(纯函数,可单测);这里只负责真正扫描与落盘。

export {planAutoSnapshot, snapshotSignature, AUTO_SNAPSHOT_MIN_HOURS, AUTO_SNAPSHOT_MAX_HOURS} from "./snapshot-plan";
export type {AutoSnapshotPlan} from "./snapshot-plan";

/**
 * 只在库确实变了时才拍快照(自动快照用)。没变返回 null。
 * 判据和「对比」一致:文件数 / 总大小 / 最大修改时间都没动,就认为没有变化。
 */
export async function createSnapshotIfChanged(plugin: Plugin, note?: string): Promise<VaultSnapshot | null> {
    const {files, truncated} = await scanCurrent();
    if (!files.length) return null;                 // 工作空间没挂载时不要留下空快照
    const store = await loadStore(plugin);
    const latest = store.items.slice().sort((a, b) => b.ts - a.ts)[0];
    if (latest && snapshotSignature(latest.files || []) === snapshotSignature(files)) return null;

    const snapshot: VaultSnapshot = {
        id: newId(),
        name: `自动 ${new Date().toLocaleString("zh-CN", {hour12: false})}`,
        ts: Date.now(),
        note: note?.trim() || "自动快照",
        truncated,
        fileCount: files.length,
        totalBytes: files.reduce((sum, f) => sum + (Number(f[1]) || 0), 0),
        files,
        auto: true,
    };
    store.items.unshift(snapshot);
    if (store.items.length > MAX_SNAPSHOTS) store.items.length = MAX_SNAPSHOTS;
    await saveStore(plugin, store);
    return snapshot;
}

/** 对比：快照 vs 当前。 */
export async function diffSnapshot(snapshot: VaultSnapshot): Promise<SnapshotDiff> {
    const {files, truncated} = await scanCurrent();
    const before = new Map<string, SnapshotFile>();
    for (const f of snapshot.files || []) before.set(f[0], f);
    const after = new Set<string>();
    const diff: SnapshotDiff = {added: [], removed: [], modified: [], truncated, scanned: files.length, totalBytes: 0};
    for (const f of files) {
        after.add(f[0]);
        diff.totalBytes += Number(f[1]) || 0;
        const old = before.get(f[0]);
        if (!old) {
            diff.added.push(f[0]);
            continue;
        }
        // 大小或修改时间任一变化就算「修改」：与 sync 引擎的判据保持一致
        if (Number(old[1]) !== Number(f[1]) || String(old[2]) !== String(f[2])) diff.modified.push(f[0]);
    }
    for (const path of before.keys()) {
        if (!after.has(path)) diff.removed.push(path);
    }
    diff.added.sort();
    diff.removed.sort();
    diff.modified.sort();
    return diff;
}

/**
 * 对比两份快照：from → to。
 * 只比较清单元信息，不读取当前库；方向决定新增/删除，A→B 的「新增」= B 有、A 没有。
 */
export function diffSnapshots(from: VaultSnapshot, to: VaultSnapshot): SnapshotDiff {
    const before = new Map<string, SnapshotFile>();
    for (const f of from.files || []) before.set(f[0], f);
    const after = new Map<string, SnapshotFile>();
    for (const f of to.files || []) after.set(f[0], f);
    const diff: SnapshotDiff = {
        added: [],
        removed: [],
        modified: [],
        truncated: Boolean(from.truncated || to.truncated),
        scanned: after.size,
        totalBytes: to.totalBytes || 0,
    };
    for (const [path, f] of after) {
        const old = before.get(path);
        if (!old) {
            diff.added.push(path);
            continue;
        }
        if (Number(old[1]) !== Number(f[1]) || String(old[2]) !== String(f[2])) diff.modified.push(path);
    }
    for (const path of before.keys()) {
        if (!after.has(path)) diff.removed.push(path);
    }
    diff.added.sort();
    diff.removed.sort();
    diff.modified.sort();
    return diff;
}

/** 快照里该路径的记录（用于在对比面板显示「快照时的大小」）。 */
export function snapshotFileOf(snapshot: VaultSnapshot, path: string): SnapshotFile | undefined {
    return (snapshot.files || []).find(f => f[0] === path);
}

/** 快照列表里的一行标题：名称 + 文件名统计。 */
export function snapshotTitle(snapshot: VaultSnapshot): string {
    const when = new Date(snapshot.ts).toLocaleString("zh-CN", {hour12: false});
    return `${snapshot.name} · ${when} · ${snapshot.fileCount} 个文件`;
}

export function snapshotShortName(snapshot: VaultSnapshot): string {
    return snapshot.note || snapshot.name || basename(String(snapshot.ts));
}
