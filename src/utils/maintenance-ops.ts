// 维护中心 · 运维能力（对齐 my obsidian modules/maintenance，按功能并入现有单插件）。
//
// 上游「维护中心」不是普通巡检，而是四件偏运维的事：
//  1. 配置快照（更新保险）：把工作空间配置/外观/插件配置存到库外 ops-backups，
//     可校验、演练、回滚；回滚前自动再拍一份当前状态，支持自动基线；
//  2. 空间体检：统计笔记/附件/插件数据/回收站/快照占用与重复附件；
//  3. 重复文件去重：按大小 + SHA-256 分组，保留指定副本，其余移入插件回收站或换硬链接；
//  4. 挂载/同步体检 + 定期保养计划（备份、修剪、过期回收站、巡检、演练、空间、报告）。
//
// 所有文件操作走桌面端原生 fs；移动端/浏览器只做只读提示，不假装成功。
import type {Plugin} from "siyuan";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {workspaceRuntimeFolder, EXTERNAL_FOLDER_MAINTENANCE} from "./external-storage";
import {deleteToTrash, listTrashItems, pluginTrashRoot, purgeTrashItem} from "./trash";
import {parseStoredData} from "./stored-data";
import {getRoots as getMountTreeRoots} from "../mount-tree";
import {parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {parseOdSyncTasks, type OdSyncTask} from "../api/onedrive-sync";
import {getLanSyncStates} from "../api/lan-sync-runtime";
import {getOdSyncStates} from "../api/onedrive-sync";
import {DEFAULT_LINT_OPTIONS, scanVaultLint} from "./vault-lint";

export const MAINTENANCE_OPS_STORAGE = "maintenance-ops.json";

// ---------------------------------------------------------------- 纯模型 / 小工具

export interface PlanTasks {
    backup: boolean;
    prune: boolean;
    trash: boolean;
    lint: boolean;
    drill: boolean;
    space: boolean;
    report: boolean;
}

export interface MaintenancePlan {
    enabled: boolean;
    frequency: "weekly" | "monthly";
    /** 0 = 周日，6 = 周六 */
    weekday: number;
    /** 1–28 */
    day: number;
    /** 0–23 */
    hour: number;
    tasks: PlanTasks;
}

export const DEFAULT_PLAN: MaintenancePlan = {
    enabled: false,
    frequency: "weekly",
    weekday: 0,
    day: 1,
    hour: 3,
    tasks: {backup: true, prune: true, trash: true, lint: true, drill: true, space: true, report: true},
};

export function sanitizePlan(raw: unknown): MaintenancePlan {
    const src = (raw && typeof raw === "object" ? raw : {}) as Partial<MaintenancePlan>;
    const tasks = (src.tasks && typeof src.tasks === "object" ? src.tasks : {}) as Partial<PlanTasks>;
    const weekday = Number(src.weekday);
    const day = Number(src.day);
    const hour = Number(src.hour);
    return {
        enabled: src.enabled === true,
        frequency: src.frequency === "monthly" ? "monthly" : "weekly",
        weekday: Number.isFinite(weekday) ? Math.min(6, Math.max(0, Math.round(weekday))) : 0,
        day: Number.isFinite(day) ? Math.min(28, Math.max(1, Math.round(day))) : 1,
        hour: Number.isFinite(hour) ? Math.min(23, Math.max(0, Math.round(hour))) : 3,
        tasks: {
            backup: tasks.backup !== false,
            prune: tasks.prune !== false,
            trash: tasks.trash !== false,
            lint: tasks.lint !== false,
            drill: tasks.drill !== false,
            space: tasks.space !== false,
            report: tasks.report !== false,
        },
    };
}

/** 从 from 之后的下一次执行时间（本地时区整点）。 */
export function nextPlanRun(plan: MaintenancePlan, from = Date.now()): number {
    const start = new Date(from);
    start.setSeconds(0, 0);
    if (plan.frequency === "monthly") {
        for (let offset = 0; offset < 14; offset++) {
            const d = new Date(start.getFullYear(), start.getMonth() + offset, plan.day, plan.hour, 0, 0, 0);
            if (d.getDate() !== plan.day) continue;
            if (d.getTime() > from) return d.getTime();
        }
        return new Date(start.getFullYear(), start.getMonth() + 1, plan.day, plan.hour, 0, 0, 0).getTime();
    }
    for (let offset = 0; offset < 8; offset++) {
        const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, plan.hour, 0, 0, 0);
        if (d.getDay() !== plan.weekday) continue;
        if (d.getTime() > from) return d.getTime();
    }
    return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, plan.hour, 0, 0, 0).getTime();
}

export function planLabel(plan: MaintenancePlan): string {
    const when = plan.frequency === "monthly"
        ? `每月 ${plan.day} 日 ${String(plan.hour).padStart(2, "0")}:00`
        : `每周${["日", "一", "二", "三", "四", "五", "六"][plan.weekday]} ${String(plan.hour).padStart(2, "0")}:00`;
    return plan.enabled ? when : `${when}（未启用）`;
}

export type DedupeScope = "attachments" | "all";

export interface DedupeOptions {
    minBytes: number;
    maxBytes: number;
    scope: DedupeScope;
    sameName: boolean;
    folders: string[];
    include: string;
    exclude: string;
}

export const DEFAULT_DEDUPE: DedupeOptions = {
    minBytes: 1024,
    maxBytes: 0,
    scope: "attachments",
    sameName: false,
    folders: [],
    include: "",
    exclude: "",
};

function dedupeBytes(raw: unknown, fallback: number): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(4 * 1024 * 1024 * 1024, Math.round(n)));
}

export function sanitizeDedupeOptions(raw: unknown): DedupeOptions {
    const src = (raw && typeof raw === "object" ? raw : {}) as Partial<DedupeOptions>;
    const folders = Array.isArray(src.folders) ? src.folders : [];
    return {
        minBytes: dedupeBytes(src.minBytes, DEFAULT_DEDUPE.minBytes),
        maxBytes: dedupeBytes(src.maxBytes, DEFAULT_DEDUPE.maxBytes),
        scope: src.scope === "all" ? "all" : "attachments",
        sameName: src.sameName === true,
        folders: folders
            .map((f) => String(f || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
            .filter((f, i, arr) => !!f && arr.indexOf(f) === i)
            .slice(0, 30),
        include: String(src.include || ""),
        exclude: String(src.exclude || ""),
    };
}

export interface MaintenanceOpsData {
    autoSnapshot: boolean;
    backupRoot: string;
    maxSnapshots: number;
    knownAppVersion: string;
    knownFingerprint: string;
    lastCheckAt?: number;
    lastDrillAt?: number;
    lastHealthAt?: number;
    lastSyncAt?: number;
    lastSyncState?: string;
    lastHealthWarn?: number;
    plan: MaintenancePlan;
    planNextAt?: number;
    planLastAt?: number;
    planLastResult?: string;
    planLastReport?: string;
    dedupe: DedupeOptions;
}

export const DEFAULT_MAINTENANCE_OPS: MaintenanceOpsData = {
    autoSnapshot: false,
    backupRoot: "",
    maxSnapshots: 3,
    knownAppVersion: "",
    knownFingerprint: "",
    plan: DEFAULT_PLAN,
    dedupe: DEFAULT_DEDUPE,
};

function clampKeep(n: unknown): number {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? Math.min(20, Math.max(1, Math.round(v))) : 3;
}

export async function loadMaintenanceOps(plugin: Plugin | any): Promise<MaintenanceOpsData> {
    let raw: any = null;
    try {
        raw = parseStoredData(await plugin?.loadData?.(MAINTENANCE_OPS_STORAGE));
    } catch {
        raw = null;
    }
    raw = raw && typeof raw === "object" ? raw : {};
    return {
        autoSnapshot: raw.autoSnapshot === true,
        backupRoot: typeof raw.backupRoot === "string" ? raw.backupRoot.trim() : "",
        maxSnapshots: clampKeep(raw.maxSnapshots),
        knownAppVersion: typeof raw.knownAppVersion === "string" ? raw.knownAppVersion : "",
        knownFingerprint: typeof raw.knownFingerprint === "string" ? raw.knownFingerprint : "",
        lastCheckAt: typeof raw.lastCheckAt === "number" ? raw.lastCheckAt : undefined,
        lastDrillAt: typeof raw.lastDrillAt === "number" ? raw.lastDrillAt : undefined,
        lastHealthAt: typeof raw.lastHealthAt === "number" ? raw.lastHealthAt : undefined,
        lastSyncAt: typeof raw.lastSyncAt === "number" ? raw.lastSyncAt : undefined,
        lastSyncState: typeof raw.lastSyncState === "string" ? raw.lastSyncState : undefined,
        lastHealthWarn: typeof raw.lastHealthWarn === "number" ? raw.lastHealthWarn : undefined,
        plan: sanitizePlan(raw.plan),
        planNextAt: typeof raw.planNextAt === "number" ? raw.planNextAt : undefined,
        planLastAt: typeof raw.planLastAt === "number" ? raw.planLastAt : undefined,
        planLastResult: typeof raw.planLastResult === "string" ? raw.planLastResult : undefined,
        planLastReport: typeof raw.planLastReport === "string" ? raw.planLastReport : undefined,
        dedupe: sanitizeDedupeOptions(raw.dedupe),
    };
}

export async function saveMaintenanceOps(plugin: Plugin | any, data: MaintenanceOpsData): Promise<void> {
    await plugin.saveData(MAINTENANCE_OPS_STORAGE, data);
}

export async function updateMaintenanceOps(
    plugin: Plugin | any,
    patch: Partial<MaintenanceOpsData>,
): Promise<MaintenanceOpsData> {
    const current = await loadMaintenanceOps(plugin);
    const next = {...current, ...patch};
    await saveMaintenanceOps(plugin, next);
    return next;
}

export function formatBytes(n: number): string {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let x = v / 1024;
    let i = 0;
    while (x >= 1024 && i < units.length - 1) {
        x /= 1024;
        i++;
    }
    return `${x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)} ${units[i]}`;
}

export function formatTime(ms?: number): string {
    if (!ms) return "从未";
    const d = new Date(ms);
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function snapshotStamp(at = new Date()): string {
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}

function isAbsolutePath(p: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
}

function forward(p: string): string {
    return String(p || "").replace(/\\/g, "/");
}

function safeRelPath(rel: string): string | null {
    const norm = forward(rel).replace(/^\/+/, "");
    const parts = norm.split("/");
    if (!norm || parts.some((p) => !p || p === "." || p === "..")) return null;
    return parts.join("/");
}

// ---------------------------------------------------------------- 原生 fs 封装

interface NodeBundle {
    fs: any;
    fsp: any;
    path: any;
    crypto: any;
    os: any;
}

function getNode(): NodeBundle {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境不支持维护快照/空间扫描/去重（需要思源桌面端）");
    return {
        fs: req("fs"),
        fsp: req("fs").promises,
        path: req("path"),
        crypto: req("crypto"),
        os: req("os"),
    };
}

export function isMaintenanceNativeAvailable(): boolean {
    try {
        getNode();
        return true;
    } catch {
        return false;
    }
}

function getWorkspace(): string {
    const ws = getWorkspacePath();
    if (!ws) throw new Error("无法获取思源工作空间路径");
    return forward(ws).replace(/\/+$/, "");
}

export function appVersionOf(plugin?: any): string {
    const sys = (window as any)?.siyuan?.config?.system;
    return String(sys?.kernelVersion || sys?.version || plugin?.version || plugin?.app?.version || "");
}

/** 备份根：用户填绝对路径则用之；否则 <外部存储根>/<工作空间>/maintenance-backups。 */
export function maintenanceBackupRoot(plugin: any, data?: MaintenanceOpsData): string {
    const d = data || (plugin?.__maintOpsCache as MaintenanceOpsData | undefined);
    const configured = forward(d?.backupRoot || "").trim();
    if (configured && isAbsolutePath(configured)) return configured.replace(/\/+$/, "");
    const ws = getWorkspacePath();
    const root = plugin?.config?.externalStorageRoot || "";
    return forward(workspaceRuntimeFolder(EXTERNAL_FOLDER_MAINTENANCE, root, ws));
}

export function defaultMaintenanceBackupRoot(plugin: any): string {
    return forward(workspaceRuntimeFolder(EXTERNAL_FOLDER_MAINTENANCE, plugin?.config?.externalStorageRoot || "", getWorkspacePath()));
}

function isInsideOrEqual(child: string, parent: string): boolean {
    const c = forward(child).replace(/\/+$/, "");
    const p = forward(parent).replace(/\/+$/, "");
    if (!c || !p) return false;
    const ci = c.toLowerCase();
    const pi = p.toLowerCase();
    return ci === pi || ci.startsWith(pi + "/");
}

async function hashFile(node: NodeBundle, abs: string, size?: number): Promise<string> {
    const SMALL = 4 * 1024 * 1024;
    if (size !== undefined && size <= SMALL) {
        const buf = await node.fsp.readFile(abs);
        return node.crypto.createHash("sha256").update(buf).digest("hex");
    }
    return new Promise((resolve, reject) => {
        const h = node.crypto.createHash("sha256");
        const stream = node.fs.createReadStream(abs, {highWaterMark: 1024 * 1024});
        stream.on("data", (chunk: any) => h.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(h.digest("hex")));
    });
}

async function dirSizeBytes(abs: string, maxFiles = 40000): Promise<number> {
    if (!isMaintenanceNativeAvailable()) return 0;
    const node = getNode();
    let total = 0;
    let files = 0;
    const stack = [abs];
    while (stack.length && files < maxFiles) {
        const cur = stack.pop() as string;
        let ents: any[];
        try {
            ents = await node.fsp.readdir(cur, {withFileTypes: true});
        } catch {
            continue;
        }
        for (const ent of ents) {
            const child = node.path.join(cur, ent.name);
            if (ent.isDirectory()) stack.push(child);
            else {
                files++;
                try {
                    total += Number((await node.fsp.stat(child)).size) || 0;
                } catch {
                    // 忽略读不到的条目
                }
            }
        }
    }
    return total;
}

// ---------------------------------------------------------------- 快照

export interface MaintenanceSnapshotEntry {
    path: string;
    size: number;
    sha256: string;
}

export interface MaintenanceSnapshotInfo {
    format: 1;
    name: string;
    reason: string;
    createdAt: number;
    appVersion: string;
    entries: MaintenanceSnapshotEntry[];
    bytes: number;
    skipped?: number;
    snapshotDir: string;
}

const MAX_SNAPSHOT_FILES = 5000;
const MAX_SNAPSHOT_TOTAL = 300 * 1024 * 1024;
const MAX_SNAPSHOT_FILE = 30 * 1024 * 1024;
const PLUGIN_CONFIG_SKIP = /^(index-cache|lan-sync-baseline|od-sync-index|od-versions|od-sync-runs|lan-sync-runs|file-versions|vault-log|history|message-center|siyuan-bazaar-catalog|obsidian-community-catalog|daemon\.log|.*\.bak.*)/i;

let snapshotBusy = false;

async function uniqueSnapshotName(backupRoot: string, node: NodeBundle): Promise<string> {
    const base = snapshotStamp();
    for (let i = 0; i < 100; i++) {
        const name = i ? `${base}-${i}` : base;
        try {
            await node.fsp.access(node.path.join(backupRoot, name));
        } catch {
            return name;
        }
    }
    return `${base}-${Date.now()}`;
}

export async function listMaintenanceSnapshots(
    plugin: any,
    data?: MaintenanceOpsData,
): Promise<MaintenanceSnapshotInfo[]> {
    if (!isMaintenanceNativeAvailable()) return [];
    const node = getNode();
    const d = data || await loadMaintenanceOps(plugin);
    const root = maintenanceBackupRoot(plugin, d);
    let ents: any[];
    try {
        ents = await node.fsp.readdir(root, {withFileTypes: true});
    } catch {
        return [];
    }
    const out: MaintenanceSnapshotInfo[] = [];
    for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        const snapDir = node.path.join(root, ent.name);
        try {
            const meta = JSON.parse(await node.fsp.readFile(node.path.join(snapDir, "meta.json"), "utf8"));
            if (!meta || meta.format !== 1 || !Array.isArray(meta.entries)) continue;
            out.push({...meta, name: ent.name, snapshotDir: snapDir});
        } catch {
            // 未写完/手工目录忽略
        }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
}

export async function createMaintenanceSnapshot(
    plugin: any,
    reason: string,
    opts: {prune?: boolean; data?: MaintenanceOpsData} = {},
): Promise<MaintenanceSnapshotInfo> {
    const node = getNode();
    if (snapshotBusy) throw new Error("已有快照任务正在进行");
    snapshotBusy = true;
    const data = opts.data || await loadMaintenanceOps(plugin);
    const root = maintenanceBackupRoot(plugin, data);
    let snapDir = "";
    const entries: MaintenanceSnapshotEntry[] = [];
    let totalBytes = 0;
    let skipped = 0;
    const ws = getWorkspace();
    const name = await uniqueSnapshotName(root, node);
    snapDir = node.path.join(root, name);
    const filesRoot = node.path.join(snapDir, "files");
    let stop = false;

    const copyOne = async (rel: string, opts2: {maxFile?: number} = {}) => {
        if (stop) return;
        if (entries.length >= MAX_SNAPSHOT_FILES || totalBytes >= MAX_SNAPSHOT_TOTAL) {
            stop = true;
            skipped++;
            return;
        }
        const safe = safeRelPath(rel);
        if (!safe) return;
        const src = node.path.join(ws, ...safe.split("/"));
        let st: any;
        try {
            st = await node.fsp.stat(src);
        } catch {
            return;
        }
        if (!st.isFile()) return;
        if (st.size > (opts2.maxFile || MAX_SNAPSHOT_FILE) || totalBytes + st.size > MAX_SNAPSHOT_TOTAL) {
            skipped++;
            return;
        }
        if (isInsideOrEqual(src, root)) return;
        const dest = node.path.join(filesRoot, ...safe.split("/"));
        await node.fsp.mkdir(node.path.dirname(dest), {recursive: true});
        await node.fsp.copyFile(src, dest);
        const sha256 = await hashFile(node, dest, st.size);
        entries.push({path: safe, size: st.size, sha256});
        totalBytes += st.size;
    };

    const copyTree = async (relDir: string, opts2: {maxFiles?: number; maxFile?: number} = {}) => {
        const safe = safeRelPath(relDir);
        if (!safe) return;
        const startAbs = node.path.join(ws, ...safe.split("/"));
        let count = 0;
        const maxFiles = opts2.maxFiles ?? 3000;
        const walk = async (absDir: string, rel: string) => {
            if (stop || count >= maxFiles) return;
            let list: any[];
            try {
                list = await node.fsp.readdir(absDir, {withFileTypes: true});
            } catch {
                return;
            }
            list.sort((a, b) => a.name.localeCompare(b.name));
            for (const ent of list) {
                if (stop || count >= maxFiles) return;
                if (ent.name === ".git" || ent.name === "node_modules" || ent.name.startsWith(".")) continue;
                const childAbs = node.path.join(absDir, ent.name);
                if (isInsideOrEqual(childAbs, root)) continue;
                const childRel = `${rel}/${ent.name}`;
                if (ent.isDirectory()) await walk(childAbs, childRel);
                else {
                    count++;
                    await copyOne(childRel, opts2);
                }
            }
        };
        await walk(startAbs, safe);
    };

    try {
        await node.fsp.mkdir(filesRoot, {recursive: true});
        // 1) 思源工作空间配置与外观、主题、代码片段
        await copyOne("conf/conf.json", {maxFile: 50 * 1024 * 1024});
        await copyTree("conf/appearance", {maxFiles: 3000, maxFile: 30 * 1024 * 1024});
        await copyTree("data/snippets", {maxFiles: 500, maxFile: 10 * 1024 * 1024});

        // 2) 插件配置：本插件顶层配置 JSON（排除大体积运行态）+ 其他插件的 config/settings/conf
        const petalRoot = node.path.join(ws, "data", "storage", "petal");
        let petalDirs: any[] = [];
        try {
            petalDirs = await node.fsp.readdir(petalRoot, {withFileTypes: true});
        } catch {
            petalDirs = [];
        }
        for (const pd of petalDirs) {
            if (!pd.isDirectory()) continue;
            const pluginDir = node.path.join(petalRoot, pd.name);
            let files: string[] = [];
            try {
                files = await node.fsp.readdir(pluginDir);
            } catch {
                continue;
            }
            const isOwn = pd.name === "siyuan-virtual-tree";
            for (const file of files) {
                if (!file.toLowerCase().endsWith(".json")) continue;
                if (!isOwn && !/^(config|settings|conf)\.json$/i.test(file)) continue;
                if (isOwn && PLUGIN_CONFIG_SKIP.test(file)) continue;
                await copyOne(`data/storage/petal/${pd.name}/${file}`, {maxFile: isOwn ? 3 * 1024 * 1024 : 1024 * 1024});
            }
        }

        const meta = {
            format: 1 as const,
            reason: String(reason || "手动快照"),
            createdAt: Date.now(),
            appVersion: appVersionOf(plugin),
            entries,
            bytes: totalBytes,
            skipped,
        };
        await node.fsp.writeFile(node.path.join(snapDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
        if (opts.prune !== false) await pruneMaintenanceSnapshots(plugin, data);
        return {...meta, name, snapshotDir: snapDir};
    } catch (err) {
        await node.fsp.rm(snapDir, {recursive: true, force: true}).catch(() => undefined);
        throw err;
    } finally {
        snapshotBusy = false;
    }
}

export async function pruneMaintenanceSnapshots(
    plugin: any,
    data?: MaintenanceOpsData,
): Promise<{removed: number; kept: number}> {
    const node = getNode();
    const d = data || await loadMaintenanceOps(plugin);
    const snaps = await listMaintenanceSnapshots(plugin, d);
    if (!snaps.length) return {removed: 0, kept: 0};
    const protectedSnap = snaps.find((s) => s.reason.includes("更新前"));
    const protectedName = protectedSnap?.name;
    const candidates = snaps.filter((s) => s.name !== protectedName);
    const budget = Math.max(1, d.maxSnapshots - (protectedName ? 1 : 0));
    let removed = 0;
    for (const snap of candidates.slice(budget)) {
        await node.fsp.rm(snap.snapshotDir, {recursive: true, force: true}).catch(() => undefined);
        removed++;
    }
    return {removed, kept: snaps.length - removed};
}

export async function deleteMaintenanceSnapshot(plugin: any, snap: MaintenanceSnapshotInfo): Promise<void> {
    const node = getNode();
    await node.fsp.rm(snap.snapshotDir, {recursive: true, force: true});
}

export async function verifyMaintenanceSnapshot(
    snap: MaintenanceSnapshotInfo,
): Promise<{checked: number; missing: number; mismatch: number}> {
    const node = getNode();
    const filesRoot = node.path.join(snap.snapshotDir, "files");
    let checked = 0;
    let missing = 0;
    let mismatch = 0;
    for (const entry of snap.entries || []) {
        const safe = safeRelPath(entry.path);
        if (!safe) {
            missing++;
            continue;
        }
        const abs = node.path.join(filesRoot, ...safe.split("/"));
        if (!isInsideOrEqual(abs, filesRoot)) {
            missing++;
            continue;
        }
        checked++;
        try {
            const st = await node.fsp.stat(abs);
            if (Number(st.size) !== Number(entry.size)) {
                mismatch++;
                continue;
            }
            if ((await hashFile(node, abs, st.size)) !== entry.sha256) mismatch++;
        } catch {
            missing++;
        }
    }
    return {checked, missing, mismatch};
}

async function copyTreeAbs(node: NodeBundle, src: string, dest: string): Promise<void> {
    let ents: any[];
    try {
        ents = await node.fsp.readdir(src, {withFileTypes: true});
    } catch {
        return;
    }
    await node.fsp.mkdir(dest, {recursive: true});
    for (const ent of ents) {
        const from = node.path.join(src, ent.name);
        const to = node.path.join(dest, ent.name);
        if (ent.isDirectory()) await copyTreeAbs(node, from, to);
        else await node.fsp.copyFile(from, to);
    }
}

/** 恢复演练：复制到系统临时目录，再按同一份 manifest 校验。 */
export async function drillMaintenanceSnapshot(
    plugin: any,
    snap: MaintenanceSnapshotInfo,
): Promise<{checked: number; missing: number; mismatch: number}> {
    const node = getNode();
    const temp = await node.fsp.mkdtemp(node.path.join(node.os.tmpdir(), "syfe-maint-drill-"));
    try {
        await copyTreeAbs(node, snap.snapshotDir, temp);
        const res = await verifyMaintenanceSnapshot({...snap, snapshotDir: temp});
        if (!res.missing && !res.mismatch) {
            await updateMaintenanceOps(plugin, {lastDrillAt: Date.now()});
        }
        return res;
    } finally {
        await node.fsp.rm(temp, {recursive: true, force: true}).catch(() => undefined);
    }
}

export async function restoreMaintenanceSnapshot(
    plugin: any,
    snap: MaintenanceSnapshotInfo,
): Promise<{restored: number; skipped: number}> {
    const node = getNode();
    // 先给当前状态留一份，误点还能退回
    await createMaintenanceSnapshot(plugin, "回滚前自动备份", {prune: false}).catch((err) => {
        console.warn("[siyuan-virtual-tree] pre-restore maintenance snapshot failed:", err);
    });
    const ws = getWorkspace();
    const filesRoot = node.path.join(snap.snapshotDir, "files");
    let restored = 0;
    let skipped = 0;
    for (const entry of snap.entries || []) {
        const safe = safeRelPath(entry.path);
        if (!safe) {
            skipped++;
            continue;
        }
        const first = safe.split("/")[0];
        if (first !== "conf" && first !== "data") {
            skipped++;
            continue;
        }
        const src = node.path.join(filesRoot, ...safe.split("/"));
        if (!isInsideOrEqual(src, filesRoot)) {
            skipped++;
            continue;
        }
        const dest = node.path.join(ws, ...safe.split("/"));
        if (!isInsideOrEqual(dest, ws)) {
            skipped++;
            continue;
        }
        try {
            const st = await node.fsp.stat(src);
            if (!st.isFile()) {
                skipped++;
                continue;
            }
            await node.fsp.mkdir(node.path.dirname(dest), {recursive: true});
            await node.fsp.copyFile(src, dest);
            restored++;
        } catch {
            skipped++;
        }
    }
    return {restored, skipped};
}

export async function rollbackLatestMaintenanceSnapshot(plugin: any): Promise<MaintenanceSnapshotInfo | null> {
    const snaps = await listMaintenanceSnapshots(plugin);
    if (!snaps.length) return null;
    await restoreMaintenanceSnapshot(plugin, snaps[0]);
    return snaps[0];
}

/** 读取当前配置指纹：conf.json + 本插件 config.json + 版本。 */
export async function currentConfigFingerprint(plugin: any): Promise<string> {
    const node = getNode();
    const ws = getWorkspace();
    const parts: string[] = [appVersionOf(plugin)];
    for (const rel of ["conf/conf.json", "data/storage/petal/siyuan-virtual-tree/config.json"]) {
        try {
            const buf = await node.fsp.readFile(node.path.join(ws, ...rel.split("/")));
            parts.push(node.crypto.createHash("sha256").update(buf).digest("hex"));
        } catch {
            parts.push(rel + ":missing");
        }
    }
    return node.crypto.createHash("sha256").update(parts.join("|")).digest("hex");
}

export async function autoCheckMaintenanceSnapshot(
    plugin: any,
): Promise<MaintenanceSnapshotInfo | null> {
    const data = await loadMaintenanceOps(plugin);
    data.lastCheckAt = Date.now();
    if (!data.autoSnapshot) {
        await saveMaintenanceOps(plugin, data);
        return null;
    }
    let fingerprint = "";
    try {
        fingerprint = await currentConfigFingerprint(plugin);
    } catch {
        fingerprint = "";
    }
    const snaps = await listMaintenanceSnapshots(plugin, data);
    const appChanged = !!data.knownAppVersion && data.knownAppVersion !== appVersionOf(plugin);
    const configChanged = !!data.knownFingerprint && !!fingerprint && data.knownFingerprint !== fingerprint;
    const needsBaseline = snaps.length === 0;
    if (!needsBaseline && !appChanged && !configChanged) {
        await saveMaintenanceOps(plugin, data);
        return null;
    }
    const reason = needsBaseline
        ? "初始可用基线"
        : appChanged ? "版本更新后的可用基线" : "配置变更后的可用基线";
    try {
        const snap = await createMaintenanceSnapshot(plugin, reason, {data});
        data.knownAppVersion = appVersionOf(plugin);
        data.knownFingerprint = fingerprint;
        await saveMaintenanceOps(plugin, data);
        return snap;
    } catch (err) {
        console.warn("[siyuan-virtual-tree] maintenance auto snapshot failed:", err);
        await saveMaintenanceOps(plugin, data);
        return null;
    }
}

// ---------------------------------------------------------------- 空间体检 / 重复文件

export interface VaultFileEntry {
    path: string;
    abs: string;
    size: number;
    mtime: number;
    ext: string;
}

export interface DuplicateGroup {
    hash: string;
    size: number;
    entries: VaultFileEntry[];
    keeper: string;
    wasted: number;
}

export interface SameNameGroup {
    name: string;
    entries: VaultFileEntry[];
}

export interface DedupeReport {
    scannedAt: number;
    options: DedupeOptions;
    candidates: number;
    hashed: number;
    skippedLarge: number;
    unreadable: number;
    cancelled: boolean;
    patternError: string;
    groups: DuplicateGroup[];
    sameName: SameNameGroup[];
}

export interface MaintenanceSpaceReport {
    scannedAt: number;
    files: number;
    notes: number;
    noteBytes: number;
    attachments: number;
    attachmentBytes: number;
    totalBytes: number;
    freeBytes: number | null;
    trashBytes: number;
    backupBytes: number;
    pluginDataBytes: number;
    duplicateCount: number;
    duplicateWasted: number;
    duplicatesTruncated: boolean;
    folders: Array<{name: string; files: number; bytes: number}>;
    exts: Array<{ext: string; files: number; bytes: number}>;
    largest: VaultFileEntry[];
    zero: VaultFileEntry[];
}

const DATA_SKIP_DIRS = new Set(["storage", "temp", "trash", "plugins", ".siyuan", ".git", "node_modules"]);
const NOTE_EXTS = new Set(["sy", "md", "markdown"]);
const SAME_NAME_NOISE = new Set(["readme.md", "license", "license.md", "notice", "notice.md", "index.md", "package.json", ".gitkeep"]);

async function walkDataFiles(maxFiles = 60000): Promise<VaultFileEntry[]> {
    const node = getNode();
    const ws = getWorkspace();
    const dataRoot = node.path.join(ws, "data");
    const out: VaultFileEntry[] = [];
    const stack: Array<{abs: string; rel: string; depth: number}> = [{abs: dataRoot, rel: "", depth: 0}];
    while (stack.length && out.length < maxFiles) {
        const cur = stack.pop() as {abs: string; rel: string; depth: number};
        let ents: any[];
        try {
            ents = await node.fsp.readdir(cur.abs, {withFileTypes: true});
        } catch {
            continue;
        }
        for (const ent of ents) {
            if (out.length >= maxFiles) break;
            if (ent.name.startsWith(".") && ent.isDirectory()) continue;
            const childAbs = node.path.join(cur.abs, ent.name);
            const childRel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
                if (cur.depth === 0 && DATA_SKIP_DIRS.has(ent.name)) continue;
                if (ent.name === ".git" || ent.name === "node_modules") continue;
                if (cur.depth < 32) stack.push({abs: childAbs, rel: childRel, depth: cur.depth + 1});
            } else if (ent.isFile()) {
                try {
                    const st = await node.fsp.stat(childAbs);
                    const ext = ent.name.includes(".") ? ent.name.split(".").pop()!.toLowerCase() : "";
                    out.push({
                        path: childRel,
                        abs: childAbs,
                        size: Number(st.size) || 0,
                        mtime: Number(st.mtimeMs) || 0,
                        ext,
                    });
                } catch {
                    // 忽略瞬时文件
                }
            }
        }
    }
    return out;
}

export function isNoteLike(file: {ext?: string; path: string}): boolean {
    const ext = String(file.ext ?? file.path.split(".").pop() ?? "").toLowerCase();
    return NOTE_EXTS.has(ext);
}

export function sameSizeGroups<T extends {size: number}>(files: T[]): T[][] {
    const map = new Map<number, T[]>();
    for (const f of files) {
        if (!(f.size > 0)) continue;
        const row = map.get(f.size) || [];
        row.push(f);
        map.set(f.size, row);
    }
    return [...map.values()].filter((g) => g.length > 1);
}

export function pickKeeper(entries: Array<{path: string; mtime: number}>): string {
    if (!entries.length) return "";
    return [...entries].sort((a, b) => {
        if (a.mtime !== b.mtime) return a.mtime - b.mtime;
        const da = a.path.split("/").length;
        const db = b.path.split("/").length;
        if (da !== db) return da - db;
        if (a.path.length !== b.path.length) return a.path.length - b.path.length;
        return a.path.localeCompare(b.path);
    })[0].path;
}

export function sameNameGroups(files: VaultFileEntry[]): SameNameGroup[] {
    const map = new Map<string, VaultFileEntry[]>();
    for (const file of files) {
        const name = file.path.split("/").pop() || file.path;
        const key = name.toLowerCase();
        if (!name || SAME_NAME_NOISE.has(key)) continue;
        const row = map.get(key) || [];
        row.push(file);
        map.set(key, row);
    }
    return [...map.entries()]
        .filter(([, rows]) => rows.length > 1)
        .map(([, entries]) => ({name: entries[0].path.split("/").pop() || entries[0].path, entries}))
        .sort((a, b) => b.entries.length - a.entries.length || a.name.localeCompare(b.name));
}

export function summarizeFolders(files: Array<{path: string; size: number}>): Array<{name: string; files: number; bytes: number}> {
    const map = new Map<string, {files: number; bytes: number}>();
    for (const f of files) {
        const name = f.path.includes("/") ? f.path.split("/")[0] : "（根目录）";
        const row = map.get(name) || {files: 0, bytes: 0};
        row.files++;
        row.bytes += f.size || 0;
        map.set(name, row);
    }
    return [...map.entries()]
        .map(([name, row]) => ({name, ...row}))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 12);
}

export function summarizeExtensions(files: Array<{ext: string; size: number}>): Array<{ext: string; files: number; bytes: number}> {
    const map = new Map<string, {files: number; bytes: number}>();
    for (const f of files) {
        const ext = f.ext ? `.${f.ext}` : "（无扩展名）";
        const row = map.get(ext) || {files: 0, bytes: 0};
        row.files++;
        row.bytes += f.size || 0;
        map.set(ext, row);
    }
    return [...map.entries()]
        .map(([ext, row]) => ({ext, ...row}))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 14);
}

export async function scanMaintenanceSpace(plugin: any): Promise<MaintenanceSpaceReport> {
    const node = getNode();
    const files = await walkDataFiles();
    let notes = 0;
    let noteBytes = 0;
    let attachments = 0;
    let attachmentBytes = 0;
    for (const f of files) {
        if (f.ext === "sy") {
            notes++;
            noteBytes += f.size;
        } else {
            attachments++;
            attachmentBytes += f.size;
        }
    }
    const totalBytes = noteBytes + attachmentBytes;

    // 重复附件（同大小再比对 SHA-256；最多哈希 800 个 / 200MB，避免体检本身卡住）
    const dupGroups: Array<{hash: string; size: number; paths: string[]; wasted: number}> = [];
    let duplicatesTruncated = false;
    let hashBudget = 800;
    let byteBudget = 200 * 1024 * 1024;
    const byHash = new Map<string, VaultFileEntry[]>();
    for (const group of sameSizeGroups(files.filter((f) => f.size >= 1024))) {
        if (hashBudget <= 0 || group[0].size > 50 * 1024 * 1024) {
            duplicatesTruncated = true;
            continue;
        }
        if (hashBudget < group.length || byteBudget < group.length * group[0].size) {
            duplicatesTruncated = true;
            continue;
        }
        hashBudget -= group.length;
        byteBudget -= group.length * group[0].size;
        for (const file of group) {
            try {
                const h = await hashFile(node, file.abs, file.size);
                const row = byHash.get(h) || [];
                row.push(file);
                byHash.set(h, row);
            } catch {
                // 不可读跳过
            }
        }
    }
    for (const [hash, rows] of byHash) {
        if (rows.length < 2) continue;
        dupGroups.push({
            hash,
            size: rows[0].size,
            paths: rows.map((r) => r.path),
            wasted: rows[0].size * (rows.length - 1),
        });
    }
    dupGroups.sort((a, b) => b.wasted - a.wasted);

    let freeBytes: number | null = null;
    try {
        const st: any = await node.fsp.statfs(getWorkspace());
        const avail = typeof st.bavail === "bigint" ? Number(st.bavail) : Number(st.bavail ?? st.bfree);
        const bsize = typeof st.bsize === "bigint" ? Number(st.bsize) : Number(st.bsize);
        const v = avail * bsize;
        if (Number.isFinite(v) && v >= 0) freeBytes = v;
    } catch {
        freeBytes = null;
    }

    let trashBytes = 0;
    let backupBytes = 0;
    let pluginDataBytes = 0;
    try { trashBytes = await dirSizeBytes(pluginTrashRoot()); } catch { /* ignore */ }
    const opsData = await loadMaintenanceOps(plugin);
    try { backupBytes = await dirSizeBytes(maintenanceBackupRoot(plugin, opsData)); } catch { /* ignore */ }
    try {
        pluginDataBytes = await dirSizeBytes(node.path.join(getWorkspace(), "data", "storage", "petal"));
    } catch { /* ignore */ }

    const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 15);
    const zero = files.filter((f) => f.size === 0).slice(0, 50).sort((a, b) => a.path.localeCompare(b.path));
    return {
        scannedAt: Date.now(),
        files: files.length,
        notes,
        noteBytes,
        attachments,
        attachmentBytes,
        totalBytes,
        freeBytes,
        trashBytes,
        backupBytes,
        pluginDataBytes,
        duplicateCount: dupGroups.length,
        duplicateWasted: dupGroups.reduce((n, g) => n + g.wasted, 0),
        duplicatesTruncated,
        folders: summarizeFolders(files),
        exts: summarizeExtensions(files),
        largest,
        zero,
    };
}

export interface DedupeCancelToken {
    cancelled: boolean;
}

export function dedupePatternError(options: Pick<DedupeOptions, "include" | "exclude">): string {
    for (const [label, raw] of [["白名单", options.include], ["黑名单", options.exclude]] as const) {
        if (!raw.trim()) continue;
        try {
            new RegExp(raw);
        } catch (err) {
            return `${label}正则不合法：${err instanceof Error ? err.message : String(err)}`;
        }
    }
    return "";
}

function inDedupeFolders(path: string, folders: string[]): boolean {
    if (!folders.length) return true;
    const lower = path.toLowerCase();
    return folders.some((folder) => {
        const prefix = forward(folder).toLowerCase();
        return lower === prefix || lower.startsWith(prefix + "/");
    });
}

export function dedupeScopeFiles(files: VaultFileEntry[], options: DedupeOptions): VaultFileEntry[] {
    let include: RegExp | null = null;
    let exclude: RegExp | null = null;
    if (options.include.trim()) {
        try { include = new RegExp(options.include); } catch { include = null; }
    }
    if (options.exclude.trim()) {
        try { exclude = new RegExp(options.exclude); } catch { exclude = null; }
    }
    return files.filter((file) => {
        if (!inDedupeFolders(file.path, options.folders)) return false;
        if (include && !include.test(file.path)) return false;
        if (exclude && exclude.test(file.path)) return false;
        if (options.scope !== "all" && isNoteLike(file)) return false;
        return true;
    });
}

export function dedupeCandidates(files: VaultFileEntry[], options: DedupeOptions): VaultFileEntry[] {
    return dedupeScopeFiles(files, options).filter((f) =>
        f.size > 0 && f.size >= options.minBytes && (options.maxBytes === 0 || f.size <= options.maxBytes),
    );
}

export async function scanMaintenanceDedupe(
    plugin: any,
    rawOptions: unknown,
    opts: {token?: DedupeCancelToken; onProgress?: (done: number, total: number) => void} = {},
): Promise<DedupeReport> {
    const options = sanitizeDedupeOptions(rawOptions);
    const patternError = dedupePatternError(options);
    const node = getNode();
    const files = await walkDataFiles();
    const scopeFiles = dedupeScopeFiles(files, options);
    const candidates = dedupeCandidates(files, options);
    const sizeGroups = sameSizeGroups(candidates);
    const total = sizeGroups.reduce((n, g) => n + g.length, 0);
    const byHash = new Map<string, VaultFileEntry[]>();
    let done = 0;
    let skippedLarge = 0;
    let unreadable = 0;
    for (const group of sizeGroups) {
        if (opts.token?.cancelled) break;
        if (group[0].size > 4 * 1024 * 1024 * 1024) {
            skippedLarge += group.length;
            done += group.length;
            opts.onProgress?.(done, total);
            continue;
        }
        for (const file of group) {
            if (opts.token?.cancelled) break;
            try {
                const hash = await hashFile(node, file.abs, file.size);
                const rows = byHash.get(hash) || [];
                rows.push(file);
                byHash.set(hash, rows);
            } catch {
                unreadable++;
            }
            done++;
            if (done % 5 === 0 || done === total) opts.onProgress?.(done, total);
        }
    }
    opts.onProgress?.(done, total);
    const groups: DuplicateGroup[] = [];
    for (const [hash, rows] of byHash) {
        if (rows.length < 2) continue;
        const keeper = pickKeeper(rows);
        const ordered = [...rows].sort((a, b) =>
            a.path === keeper ? -1 : b.path === keeper ? 1 : a.path.localeCompare(b.path),
        );
        groups.push({
            hash,
            size: rows[0].size,
            entries: ordered,
            keeper,
            wasted: rows[0].size * (rows.length - 1),
        });
    }
    groups.sort((a, b) => b.wasted - a.wasted || a.entries[0].path.localeCompare(b.entries[0].path));
    return {
        scannedAt: Date.now(),
        options,
        candidates: candidates.length,
        hashed: done,
        skippedLarge,
        unreadable,
        cancelled: opts.token?.cancelled === true,
        patternError,
        groups,
        sameName: options.sameName ? sameNameGroups(scopeFiles) : [],
    };
}

export async function trashMaintenanceFiles(
    plugin: any,
    relPaths: string[],
): Promise<{done: number; skipped: number}> {
    const node = getNode();
    const ws = getWorkspace();
    const dataRoot = node.path.join(ws, "data");
    let done = 0;
    let skipped = 0;
    for (const rel of relPaths) {
        const safe = safeRelPath(rel);
        const abs = safe ? node.path.join(dataRoot, ...safe.split("/")) : "";
        if (!safe || !isInsideOrEqual(abs, dataRoot)) {
            skipped++;
            continue;
        }
        try {
            await deleteToTrash(abs, false, {forcePluginTrash: true});
            done++;
        } catch {
            skipped++;
        }
    }
    return {done, skipped};
}

export async function keepMaintenanceDuplicates(
    plugin: any,
    group: DuplicateGroup,
    keepPath: string,
): Promise<{done: number; skipped: number}> {
    const others = group.entries.filter((e) => e.path !== keepPath).map((e) => e.path);
    if (!others.length) return {done: 0, skipped: 0};
    return trashMaintenanceFiles(plugin, others);
}

export async function linkMaintenanceDuplicates(
    plugin: any,
    group: DuplicateGroup,
    keepPath: string,
): Promise<{done: number; same: number; cross: number; failed: number}> {
    const node = getNode();
    const dataRoot = node.path.join(getWorkspace(), "data");
    const keeperAbs = node.path.join(dataRoot, ...keepPath.split("/"));
    let keeper: any;
    try {
        keeper = await node.fsp.stat(keeperAbs);
    } catch {
        return {done: 0, same: 0, cross: 0, failed: Math.max(0, group.entries.length - 1)};
    }
    const result = {done: 0, same: 0, cross: 0, failed: 0};
    for (const entry of group.entries) {
        if (entry.path === keepPath) continue;
        const targetAbs = node.path.join(dataRoot, ...entry.path.split("/"));
        try {
            const target = await node.fsp.stat(targetAbs);
            if (Number(target.dev) !== Number(keeper.dev)) {
                result.cross++;
                continue;
            }
            if (Number(target.ino) === Number(keeper.ino)) {
                result.same++;
                continue;
            }
            const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const backup = `${targetAbs}.syfe-hl-${stamp}`;
            await node.fsp.rename(targetAbs, backup);
            try {
                await node.fsp.link(keeperAbs, targetAbs);
            } catch (err) {
                await node.fsp.rename(backup, targetAbs).catch(() => undefined);
                throw err;
            }
            await node.fsp.rm(backup, {force: true}).catch(() => undefined);
            result.done++;
        } catch {
            result.failed++;
        }
    }
    return result;
}

// ---------------------------------------------------------------- 挂载 / 同步体检

export type MountState = "ok" | "missing" | "partial" | "remote" | "disabled" | "unknown";
type SyncState = "ok" | "warn" | "unknown" | "off";

export interface MountHealth {
    id: string;
    label: string;
    kind: string;
    path: string;
    sources: number;
    state: MountState;
    detail: string;
}

export interface SyncHealth {
    id: string;
    name: string;
    state: SyncState;
    detail: string;
    lastSync?: number;
}

function pathExistsSync(absOrKernel: string): boolean {
    try {
        const node = getNode();
        const sys = toSystemPath(absOrKernel, getWorkspacePath());
        return !!sys && node.fs.existsSync(sys);
    } catch {
        return false;
    }
}

function checkMountPath(path: string): "ok" | "missing" | "remote" {
    const p = String(path || "").trim();
    if (!p) return "missing";
    if (/^(merge|weblink|bmarks|action):\/\//i.test(p)) return "remote";
    if (/^[A-Za-z][\w+.-]*:\/\//.test(p)) return "remote";
    return pathExistsSync(p) ? "ok" : "missing";
}

export async function scanMaintenanceHealth(plugin: any): Promise<{mounts: MountHealth[]; sync: SyncHealth[]}> {
    const mounts: MountHealth[] = [];
    let roots: any[] = [];
    try {
        const getter = (window as any).__syfeMountTreeGetRoots;
        roots = typeof getter === "function" ? getter() : getMountTreeRoots();
        if (!Array.isArray(roots) || (!roots.length && typeof getter !== "function")) {
            const fallback = getMountTreeRoots();
            if (Array.isArray(fallback) && fallback.length) roots = fallback;
        }
    } catch {
        roots = [];
    }
    const walk = (items: any[]) => {
        for (const it of items || []) {
            if (!it || typeof it !== "object") continue;
            if (it.kind === "file") {
                const merge = Array.isArray(it.merge) ? it.merge.filter((s: any) => typeof s === "string" && s.trim()) : [];
                if (merge.length >= 2) {
                    const checks: Array<"ok" | "missing" | "remote"> = merge.map((p: string) => checkMountPath(p));
                    const missing = checks.filter((c) => c === "missing").length;
                    const remote = checks.filter((c) => c === "remote").length;
                    const state: MountState = missing === 0 ? "ok" : missing === merge.length ? "missing" : "partial";
                    const detail = `${merge.length} 个来源：${checks.filter((c) => c === "ok").length} 可用` +
                        (remote ? ` · ${remote} 远程` : "") + (missing ? ` · ${missing} 不可用` : "");
                    mounts.push({
                        id: String(it.uid || it.path || ""),
                        label: String(it.name || it.path || "合并挂载"),
                        kind: "file",
                        path: `merge://${merge.length}`,
                        sources: merge.length,
                        state,
                        detail,
                    });
                } else {
                    const path = String(it.path || "");
                    const chk = checkMountPath(path);
                    mounts.push({
                        id: String(it.uid || path),
                        label: String(it.name || path),
                        kind: "file",
                        path,
                        sources: 1,
                        state: chk === "remote" ? "remote" : chk,
                        detail: chk === "ok" ? "路径可访问" : chk === "remote" ? "远程挂载（不检查本地路径）" : "路径不存在或无法访问",
                    });
                }
            } else if (it.kind === "doc" || it.kind === "notebook" || it.kind === "block") {
                const hasTarget = typeof it.targetId === "string" && !!it.targetId;
                mounts.push({
                    id: String(it.uid || it.targetId || it.name || ""),
                    label: String(it.name || it.targetId || ""),
                    kind: String(it.kind),
                    path: String(it.targetId || ""),
                    sources: 1,
                    state: hasTarget ? "ok" : "missing",
                    detail: hasTarget ? "思源内置挂载" : "缺少目标 ID",
                });
            }
            if (Array.isArray(it.children) && it.children.length) walk(it.children);
        }
    };
    walk(roots);

    const sync: SyncHealth[] = [];
    let lanTasks: LanSyncTask[] = [];
    try {
        lanTasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks);
    } catch {
        lanTasks = [];
    }
    let lanStates: Record<string, any> = {};
    try {
        lanStates = getLanSyncStates();
    } catch {
        lanStates = {};
    }
    for (const task of lanTasks) {
        const st = lanStates[task.id];
        const conflicts = Number(st?.summary?.conflicts) || 0;
        const state: SyncState = st?.error ? "warn" : conflicts > 0 ? "warn" : st ? "ok" : "off";
        const detail = !st ? "尚未运行过同步"
            : st.error ? String(st.error)
                : conflicts > 0 ? `上次同步有 ${conflicts} 个冲突待处理`
                    : st.paused ? "已暂停，可继续同步"
                        : st.cancelled ? "上次同步已取消"
                            : st.summary
                                ? `推送 ${st.summary.pushed} · 拉取 ${st.summary.pulled} · 跳过 ${st.summary.skipped}`
                                : String(st.message || st.phase || "已运行");
        sync.push({
            id: `lan:${task.id}`,
            name: `局域网同步 · ${task.name || task.localRoot || task.id}`,
            state,
            detail,
            lastSync: st ? Number(st.finishedAt || st.startedAt) || undefined : undefined,
        });
    }
    let odTasks: OdSyncTask[] = [];
    try {
        odTasks = parseOdSyncTasks(plugin?.config?.odSyncTasks);
    } catch {
        odTasks = [];
    }
    let odStates: Record<string, any> = {};
    try {
        odStates = getOdSyncStates();
    } catch {
        odStates = {};
    }
    for (const task of odTasks) {
        const st = odStates[task.id];
        const conflicts = Number(st?.summary?.conflicts) || 0;
        const state: SyncState = st?.error ? "warn" : conflicts > 0 ? "warn" : st ? "ok" : "off";
        const detail = !st ? "尚未运行过同步"
            : st.error ? String(st.error)
                : conflicts > 0 ? `上次同步有 ${conflicts} 个冲突待处理`
                    : st.paused ? "已暂停，可继续同步"
                        : st.cancelled ? "上次同步已取消"
                            : st.summary
                                ? `推送 ${st.summary.pushed} · 拉取 ${st.summary.pulled} · 跳过 ${st.summary.skipped}`
                                : String(st.message || st.phase || "已运行");
        sync.push({
            id: `od:${task.id}`,
            name: `OneDrive 同步 · ${task.name || task.localRoot || task.id}`,
            state,
            detail,
            lastSync: st ? Number(st.finishedAt || st.startedAt) || undefined : undefined,
        });
    }
    const data = await loadMaintenanceOps(plugin);
    data.lastHealthAt = Date.now();
    data.lastHealthWarn = mounts.filter((m) => m.state === "missing" || m.state === "partial").length +
        sync.filter((s) => s.state === "warn").length;
    const latest = sync.map((s) => s.lastSync || 0).filter((n) => n > 0).sort((a, b) => b - a)[0];
    if (latest) data.lastSyncAt = latest;
    data.lastSyncState = sync.some((s) => s.state === "warn") ? "warn" : sync.length ? "ok" : "off";
    await saveMaintenanceOps(plugin, data);
    return {mounts, sync};
}

// ---------------------------------------------------------------- 保养计划

let planBusy = false;

export interface MaintenancePlanResult {
    startedAt: number;
    lines: string[];
    failures: string[];
    result: string;
    reportPath?: string;
}

async function writePlanReport(plugin: any, lines: string[]): Promise<string> {
    const node = getNode();
    const data = await loadMaintenanceOps(plugin);
    const root = maintenanceBackupRoot(plugin, data);
    const dir = node.path.join(root, "reports");
    await node.fsp.mkdir(dir, {recursive: true});
    const file = node.path.join(dir, `maintenance-${snapshotStamp()}.md`);
    await node.fsp.writeFile(file, lines.join("\n") + "\n", "utf8");
    return file;
}

export async function runMaintenancePlan(plugin: any, manual = false): Promise<MaintenancePlanResult> {
    if (planBusy) {
        return {startedAt: Date.now(), lines: [], failures: [], result: "保养计划正在运行"};
    }
    planBusy = true;
    const data = await loadMaintenanceOps(plugin);
    const plan = data.plan;
    const tasks = plan.tasks;
    const startedAt = Date.now();
    const lines: string[] = [];
    const failures: string[] = [];
    let reportPath: string | undefined;
    const result = (label: string, value: string) => lines.push(`- ${label}：${value}`);
    try {
        lines.push("# 维护中心保养报告", "", `- 时间：${new Date(startedAt).toLocaleString()}`, `- 计划：${planLabel(plan)}`, "");
        if (tasks.backup) {
            try {
                const snap = await createMaintenanceSnapshot(plugin, "定期保养", {prune: false, data});
                result("配置快照", `${snap.name}（${formatBytes(snap.bytes)}，${snap.entries.length} 文件）`);
            } catch (err) {
                failures.push(`配置快照失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (tasks.prune) {
            try {
                const res = await pruneMaintenanceSnapshots(plugin, data);
                result("修剪快照", `移除 ${res.removed} 份，保留 ${res.kept} 份（上限 ${data.maxSnapshots}）`);
            } catch (err) {
                failures.push(`修剪快照失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (tasks.trash) {
            try {
                const items = await listTrashItems();
                const expired = items.filter((it) => it.time > 0 && startedAt - it.time > 30 * 86_400_000);
                let purged = 0;
                for (const it of expired) {
                    try {
                        await purgeTrashItem(it.id);
                        purged++;
                    } catch {
                        // 单条失败不影响其他条目
                    }
                }
                result("插件回收站", expired.length ? `清理 ${purged}/${expired.length} 个 30 天前条目` : "没有超过 30 天的条目");
            } catch (err) {
                failures.push(`清理回收站失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (tasks.lint) {
            try {
                const lintRes = await scanVaultLint({...DEFAULT_LINT_OPTIONS, maxNotes: 500});
                result("库巡检", `${lintRes.issues.length} 条问题（扫描笔记 ${lintRes.scannedNotes} · 附件 ${lintRes.scannedAttachments}）`);
            } catch (err) {
                failures.push(`库巡检失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (tasks.drill) {
            try {
                if (data.lastDrillAt && startedAt - data.lastDrillAt < 25 * 86_400_000) {
                    result("恢复演练", "未满 25 天，跳过");
                } else {
                    const snaps = await listMaintenanceSnapshots(plugin, data);
                    const targetSnap = snaps.find((s) => s.reason.includes("更新前")) ?? snaps[0];
                    if (!targetSnap) result("恢复演练", "没有可校验快照");
                    else {
                        const check = await drillMaintenanceSnapshot(plugin, targetSnap);
                        if (check.missing || check.mismatch) {
                            failures.push(`恢复演练失败：${targetSnap.name} 缺失 ${check.missing}、哈希不符 ${check.mismatch}`);
                        } else {
                            result("恢复演练", `${targetSnap.name} · ${check.checked} 文件通过`);
                        }
                    }
                }
            } catch (err) {
                failures.push(`恢复演练失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (tasks.space) {
            try {
                const space = await scanMaintenanceSpace(plugin);
                result("空间", `${formatBytes(space.totalBytes)} · 附件 ${formatBytes(space.attachmentBytes)} · 可清理重复 ${formatBytes(space.duplicateWasted)}`);
            } catch (err) {
                failures.push(`空间扫描失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (failures.length) {
            lines.push("", "## 失败", "");
            for (const f of failures) lines.push(`- ${f}`);
        }
        if (tasks.report) {
            try {
                reportPath = await writePlanReport(plugin, lines);
                lines.push(`- 报告：${reportPath}`);
            } catch (err) {
                failures.push(`写报告失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        const latestData = await loadMaintenanceOps(plugin);
        latestData.planLastAt = startedAt;
        latestData.planLastResult = failures.length ? `失败：${failures.join("；")}` : "全部完成";
        latestData.planNextAt = nextPlanRun(plan, Date.now());
        if (reportPath) latestData.planLastReport = reportPath;
        await saveMaintenanceOps(plugin, latestData);
        return {
            startedAt,
            lines,
            failures,
            result: latestData.planLastResult,
            reportPath,
        };
    } finally {
        planBusy = false;
        void manual;
    }
}

// ---------------------------------------------------------------- 自动调度

let autoTimer = 0;
let planTimer = 0;
let lastActivityAt = Date.now();
let schedulerPlugin: any = null;
let schedulerDispose: (() => void) | null = null;

function bindActivityListeners(): () => void {
    const onActivity = () => { lastActivityAt = Date.now(); };
    window.addEventListener("pointerdown", onActivity, true);
    window.addEventListener("keydown", onActivity, true);
    window.addEventListener("wheel", onActivity, true);
    return () => {
        window.removeEventListener("pointerdown", onActivity, true);
        window.removeEventListener("keydown", onActivity, true);
        window.removeEventListener("wheel", onActivity, true);
    };
}

async function checkMaintenancePlan(plugin: any): Promise<void> {
    if (!isMaintenanceNativeAvailable()) return;
    const data = await loadMaintenanceOps(plugin);
    if (!data.plan.enabled || planBusy) return;
    const now = Date.now();
    if (!data.planNextAt) {
        data.planNextAt = nextPlanRun(data.plan, now);
        await saveMaintenanceOps(plugin, data);
        return;
    }
    if (now < data.planNextAt) return;
    if (now - lastActivityAt < 120_000) return;
    await runMaintenancePlan(plugin, false).catch((err) => {
        console.warn("[siyuan-virtual-tree] maintenance plan failed:", err);
    });
}

/** 启动维护中心后台调度（启动 8 秒后自动基线；每分钟检查保养计划）。 */
export function startMaintenanceOpsScheduler(plugin: any): void {
    stopMaintenanceOpsScheduler();
    if (!isMaintenanceNativeAvailable()) return;
    schedulerPlugin = plugin;
    lastActivityAt = Date.now();
    const offActivity = bindActivityListeners();
    autoTimer = window.setTimeout(() => {
        void autoCheckMaintenanceSnapshot(plugin).catch((err) => {
            console.warn("[siyuan-virtual-tree] maintenance auto check failed:", err);
        });
    }, 8000);
    planTimer = window.setInterval(() => {
        void checkMaintenancePlan(plugin).catch(() => undefined);
    }, 60_000);
    window.setTimeout(() => {
        void checkMaintenancePlan(plugin).catch(() => undefined);
    }, 12_000);
    schedulerDispose = () => {
        offActivity();
        window.clearTimeout(autoTimer);
        window.clearInterval(planTimer);
        autoTimer = 0;
        planTimer = 0;
        schedulerPlugin = null;
    };
}

export function stopMaintenanceOpsScheduler(): void {
    if (schedulerDispose) {
        try { schedulerDispose(); } catch { /* ignore */ }
        schedulerDispose = null;
    } else {
        if (autoTimer) window.clearTimeout(autoTimer);
        if (planTimer) window.clearInterval(planTimer);
        autoTimer = 0;
        planTimer = 0;
        schedulerPlugin = null;
    }
}

export function maintenanceSchedulerActive(): boolean {
    return !!schedulerPlugin;
}