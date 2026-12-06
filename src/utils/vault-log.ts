// 库变更日志(vault-log 的轻量版)
//
// 每次打点扫描 /data 与挂载根下的文件签名(size + mtime),和上一次快照对比,
// 记录新增/修改/删除/重命名。只保留「最新完整快照 + 历史变更列表」,
// 避免每天一份全库签名表把数据文件撑到几十 MB。
//
// 与版本控制的区别:版本控制是单文件内容历史;这里是全库层面的活动时间线。
import {readDir} from "../api/file";
import {normPath} from "./wikilink";
import {extname, joinPath} from "./path";

export const VAULT_LOG_KEY = "vault-log.json";

const SKIP_NAMES = new Set([
    ".git", ".siyuan", "node_modules", "plugins", "storage", "temp", "trash",
    "__pycache__", ".venv", "venv", "dist", "build",
]);
const MAX_DIRS = 12000;
const MAX_FILES = 6000;
const MAX_DEPTH = 24;
const MAX_RECORDS = 180;

export interface VaultFileSig {
    size: number;
    mtime: number;
}

export interface VaultLogRename {
    from: string;
    to: string;
}

export interface VaultLogRecord {
    id: string;
    at: number;
    trigger: "manual" | "startup" | "daily";
    total: number;
    added: string[];
    modified: string[];
    deleted: string[];
    renamed: VaultLogRename[];
}

export interface VaultLogData {
    version: 1;
    settings: {enabled: boolean};
    records: VaultLogRecord[];
    latest?: {at: number; files: Record<string, VaultFileSig>};
}

export interface VaultLogHost {
    loadData(key?: string): Promise<any>;
    saveData(key: string, data: any): Promise<void>;
}

export const DEFAULT_VAULT_LOG_DATA: VaultLogData = {
    version: 1,
    settings: {enabled: true},
    records: [],
};

function toMs(value: any): number {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === "string") {
        const n = Date.parse(value);
        return Number.isFinite(n) ? n : 0;
    }
    return 0;
}

function shouldSkip(name: string): boolean {
    return !name || name.startsWith(".") || SKIP_NAMES.has(name.toLowerCase());
}

interface ScanState {
    dirs: number;
    files: number;
    truncated: boolean;
}

interface ScanTask {
    dir: string;
    depth: number;
}

// 并发 6 个目录:内核 readDir 单次约几十到上百毫秒,串行会把全库扫描拖到数秒。
async function scanDirTree(state: ScanState, files: Record<string, VaultFileSig>): Promise<void> {
    const queue: ScanTask[] = [{dir: "/data", depth: 0}];
    let active = 0;
    await new Promise<void>(resolve => {
        const pump = () => {
            if (state.files >= MAX_FILES || (!queue.length && active === 0)) {
                if (state.files >= MAX_FILES) state.truncated = true;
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
                        if (state.files >= MAX_FILES) {
                            state.truncated = true;
                            break;
                        }
                        if (!entry?.name || shouldSkip(entry.name)) continue;
                        const full = joinPath(task.dir, entry.name);
                        if (entry.isDir) {
                            queue.push({dir: full, depth: task.depth + 1});
                        } else {
                            if (extname(entry.name).toLowerCase() === ".sy") continue;
                            files[normPath(full)] = {size: Number(entry.size) || 0, mtime: toMs(entry.updated)};
                            state.files++;
                        }
                    }
                }).catch(() => {
                    // 单目录读失败不阻塞其他目录
                }).finally(() => {
                    active--;
                    pump();
                });
            }
        };
        pump();
    });
}

export async function scanVaultSignatures(): Promise<{files: Record<string, VaultFileSig>; truncated: boolean}> {
    const files: Record<string, VaultFileSig> = {};
    const state: ScanState = {dirs: 0, files: 0, truncated: false};
    // 只扫工作空间数据根 /data。挂载根可能是网盘/外部大目录,vault-log 不跟进去,
    // 否则一次打点会变成上万文件的长时间扫描,且记录混入非库内容。
    await scanDirTree(state, files);
    return {files, truncated: state.truncated};
}

function renameKey(path: string, sig: VaultFileSig): string {
    // mtime 取 2 秒桶,兼容不同文件系统/复制工具的时间精度差异。
    return `${sig.size}:${Math.floor(sig.mtime / 2000)}:${extname(path).toLowerCase()}`;
}

export function diffSnapshots(prev: Record<string, VaultFileSig>, next: Record<string, VaultFileSig>): {
    added: string[];
    modified: string[];
    deleted: string[];
    renamed: VaultLogRename[];
} {
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    for (const [path, sig] of Object.entries(next)) {
        const old = prev[path];
        if (!old) added.push(path);
        else if (old.size !== sig.size || old.mtime !== sig.mtime) modified.push(path);
    }
    for (const path of Object.keys(prev)) {
        if (!next[path]) deleted.push(path);
    }

    // 重命名识别:删除项与新增项签名一致且候选唯一时配对;找不到就按删除+新增处理。
    const addedByKey = new Map<string, string[]>();
    for (const path of added) {
        const key = renameKey(path, next[path]);
        const list = addedByKey.get(key) || [];
        list.push(path);
        addedByKey.set(key, list);
    }
    const renamed: VaultLogRename[] = [];
    const usedAdded = new Set<string>();
    for (const from of [...deleted]) {
        const key = renameKey(from, prev[from]);
        const candidates = addedByKey.get(key) || [];
        const to = candidates.find(p => !usedAdded.has(p));
        if (!to || candidates.length !== 1) continue;
        usedAdded.add(to);
        renamed.push({from, to});
        deleted.splice(deleted.indexOf(from), 1);
        added.splice(added.indexOf(to), 1);
    }

    const cmp = (a: string, b: string) => a.localeCompare(b, "zh-CN");
    return {
        added: added.sort(cmp),
        modified: modified.sort(cmp),
        deleted: deleted.sort(cmp),
        renamed: renamed.sort((a, b) => a.to.localeCompare(b.to, "zh-CN")),
    };
}

export function changeCount(r: VaultLogRecord): number {
    return r.added.length + r.modified.length + r.deleted.length + r.renamed.length;
}

function sanitize(raw: any): VaultLogData {
    const src = typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
    if (!src || typeof src !== "object") return {...DEFAULT_VAULT_LOG_DATA, records: []};
    const records: VaultLogRecord[] = Array.isArray(src.records) ? src.records.filter((r: any) =>
        r && typeof r.id === "string" && typeof r.at === "number"
    ).slice(0, MAX_RECORDS).map((r: any) => ({
        id: r.id,
        at: r.at,
        trigger: ["manual", "startup", "daily"].includes(r.trigger) ? r.trigger : "manual",
        total: Number(r.total) || 0,
        added: Array.isArray(r.added) ? r.added.filter((x: any) => typeof x === "string") : [],
        modified: Array.isArray(r.modified) ? r.modified.filter((x: any) => typeof x === "string") : [],
        deleted: Array.isArray(r.deleted) ? r.deleted.filter((x: any) => typeof x === "string") : [],
        renamed: Array.isArray(r.renamed) ? r.renamed.filter((x: any) => x && typeof x.from === "string" && typeof x.to === "string") : [],
    })) : [];
    const latestSrc = src.latest;
    let latest: VaultLogData["latest"];
    if (latestSrc && typeof latestSrc.at === "number" && latestSrc.files && typeof latestSrc.files === "object") {
        const files: Record<string, VaultFileSig> = {};
        for (const [path, sig] of Object.entries(latestSrc.files)) {
            const s = sig as any;
            if (typeof s?.size === "number" && typeof s?.mtime === "number") files[path] = {size: s.size, mtime: s.mtime};
        }
        latest = {at: latestSrc.at, files};
    }
    return {
        version: 1,
        settings: {enabled: src.settings?.enabled !== false},
        records,
        latest,
    };
}

export async function loadVaultLog(host: VaultLogHost): Promise<VaultLogData> {
    try {
        return sanitize(await host.loadData(VAULT_LOG_KEY));
    } catch {
        return {...DEFAULT_VAULT_LOG_DATA, records: []};
    }
}

export async function saveVaultLog(host: VaultLogHost, data: VaultLogData): Promise<void> {
    data.records = data.records.slice(0, MAX_RECORDS);
    await host.saveData(VAULT_LOG_KEY, data);
}

export async function recordVaultLog(host: VaultLogHost, trigger: VaultLogRecord["trigger"]): Promise<{record: VaultLogRecord; data: VaultLogData; truncated: boolean}> {
    const data = await loadVaultLog(host);
    const scan = await scanVaultSignatures();
    const prev = data.latest?.files || {};
    const changes = diffSnapshots(prev, scan.files);
    const at = Date.now();
    const record: VaultLogRecord = {
        id: `${at}`,
        at,
        trigger,
        total: Object.keys(scan.files).length,
        ...changes,
    };
    data.records.unshift(record);
    data.latest = {at, files: scan.files};
    await saveVaultLog(host, data);
    return {record, data, truncated: scan.truncated};
}

// 启动/每小时检查一次:距上次打点超过 20 小时才自动记,避免频繁打开思源就刷记录。
export async function maybeAutoRecordVaultLog(host: VaultLogHost): Promise<void> {
    const data = await loadVaultLog(host);
    if (!data.settings.enabled) return;
    if (data.latest && Date.now() - data.latest.at < 20 * 3600 * 1000) return;
    await recordVaultLog(host, "startup");
}

let autoTimer: number | undefined;

export function startVaultLogTimer(host: VaultLogHost): void {
    stopVaultLogTimer();
    autoTimer = window.setInterval(() => {
        void maybeAutoRecordVaultLog(host).catch(() => {});
    }, 3600 * 1000);
}

export function stopVaultLogTimer(): void {
    if (autoTimer !== undefined) {
        window.clearInterval(autoTimer);
        autoTimer = undefined;
    }
}

export async function initVaultLog(host: VaultLogHost): Promise<void> {
    startVaultLogTimer(host);
    await maybeAutoRecordVaultLog(host);
}

export async function setVaultLogEnabled(host: VaultLogHost, enabled: boolean): Promise<void> {
    const data = await loadVaultLog(host);
    data.settings.enabled = enabled;
    await saveVaultLog(host, data);
}

export async function clearVaultLogRecords(host: VaultLogHost): Promise<void> {
    const data = await loadVaultLog(host);
    data.records = [];
    await saveVaultLog(host, data);
}

export function formatVaultLogTime(at: number): string {
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
