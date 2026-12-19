// 库变更日志(vault-log 的按功能整合版)
//
// 每次打点扫描 /data 与挂载根下的文件签名(size + mtime),和上一次快照对比,
// 记录新增/修改/删除/重命名。只保留「最新完整快照 + 历史变更列表」,
// 避免每天一份全库签名表把数据文件撑到几十 MB。
//
// 本轮补齐参考仓库的剩余能力：
//   - 设置：0 点/退出/每日时间/固定周期/每日提醒/Office 锁文件/差异基线/差异开关
//   - 自动调度：30 秒 tick，每日/零点/周期自动打点，启动补打，退出打点
//   - 行级差异：每次记录保存文本文件变更前后内容，支持对比弹窗与还原
//   - 触发方式：manual/startup/daily/midnight/period/quit
import {readDir, readTextFile, writeFile} from "../api/file";
import {isNativeFsAvailable, nativeReadTextFile} from "../api/native-fs";
import {findRepoRoot, gitLocalFileAt} from "../api/git-local";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {normPath} from "./wikilink";
import {dirname, extname, joinPath} from "./path";

export const VAULT_LOG_KEY = "vault-log.json";
export const VAULT_LOG_CONTENT_KEY = "vault-log-content.json";
export const VAULT_LOG_EVENT = "syfe:vault-log-changed";

const SKIP_NAMES = new Set([
    ".git", ".siyuan", "node_modules", "plugins", "storage", "temp", "trash",
    "__pycache__", ".venv", "venv", "dist", "build",
]);
const MAX_DIRS = 12000;
const MAX_FILES = 6000;
const MAX_DEPTH = 24;
const MAX_RECORDS = 180;
const TEXT_EXTENSIONS = new Set([
    ".md", ".markdown", ".txt", ".json", ".jsonl", ".csv", ".tsv", ".yml", ".yaml",
    ".js", ".jsx", ".ts", ".tsx", ".css", ".scss", ".html", ".xml", ".py", ".sh",
    ".log", ".toml", ".ini", ".sql", ".vue", ".svelte",
]);
const BASELINE_MAX_FILES = 180;
const BASELINE_MAX_BYTES = 160 * 1024;
const DIFF_MAX_FILES = 30;
const DIFF_MAX_CHARS_PER_FILE = 240 * 1024;
const DIFF_MAX_CHARS_PER_RECORD = 900 * 1024;

export interface VaultFileSig {
    size: number;
    mtime: number;
}

export interface VaultLogRename {
    from: string;
    to: string;
}

export type VaultLogTrigger = "manual" | "startup" | "daily" | "midnight" | "period" | "quit";

export interface VaultLogDiffEntry {
    kind: "added" | "modified" | "deleted";
    before: string;
    after: string;
}

export interface VaultLogRecord {
    id: string;
    at: number;
    trigger: VaultLogTrigger;
    total: number;
    added: string[];
    modified: string[];
    deleted: string[];
    renamed: VaultLogRename[];
    /** 首次记录 = 只建立基线 */
    first?: boolean;
    /** 自动触发零变化未写入历史 */
    skipped?: boolean;
    /** 文本文件变更前后的内容（供行级差异对比与还原） */
    diffs?: Record<string, VaultLogDiffEntry>;
}

export interface VaultLogSettings {
    enabled: boolean;
    midnightRecord: boolean;
    quitRecord: boolean;
    dailyTime: string;
    periodMin: number;
    remind: boolean;
    remindTime: string;
    ignoreOfficeLocks: boolean;
    diffEnabled: boolean;
    diffBaseline: "record" | "git";
    diffOpenWith: "dialog" | "vscode" | "file";
}

export interface VaultLogWatermarks {
    lastDailyDate: string;
    lastMidnightDate: string;
    lastPeriodAt: number;
    lastRemindDate: string;
}

export interface VaultLogData {
    version: 1;
    settings: VaultLogSettings;
    records: VaultLogRecord[];
    latest?: {at: number; files: Record<string, VaultFileSig>};
    watermarks: VaultLogWatermarks;
}

export interface VaultLogHost {
    loadData(key?: string): Promise<any>;
    saveData(key: string, data: any): Promise<void>;
}

export interface LineDiff {
    added: number[];
    modified: number[];
    deleted: Array<{line: number; text: string}>;
    beforeLines: number;
    afterLines: number;
    rows: Array<{beforeLine: number | null; afterLine: number | null; kind: "ctx" | "add" | "mod" | "del"; text: string}>;
}

export interface ContentBaselineFile {
    at: number;
    content: string;
}

export interface VaultLogContentStore {
    at: number;
    files: Record<string, ContentBaselineFile>;
}

export const DEFAULT_VAULT_LOG_SETTINGS: VaultLogSettings = {
    enabled: true,
    midnightRecord: true,
    quitRecord: true,
    dailyTime: "21:00",
    periodMin: 0,
    remind: true,
    remindTime: "",
    ignoreOfficeLocks: true,
    diffEnabled: true,
    diffBaseline: "record",
    diffOpenWith: "dialog",
};

export const DEFAULT_VAULT_LOG_DATA: VaultLogData = {
    version: 1,
    settings: {...DEFAULT_VAULT_LOG_SETTINGS},
    records: [],
    watermarks: {lastDailyDate: "", lastMidnightDate: "", lastPeriodAt: 0, lastRemindDate: ""},
};

function toMs(value: any): number {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (/^\d{10,13}$/.test(trimmed)) {
            const num = Number(trimmed);
            return num < 1e12 ? num * 1000 : num;
        }
        const n = Date.parse(trimmed);
        return Number.isFinite(n) ? n : 0;
    }
    return 0;
}

function shouldSkip(name: string): boolean {
    return !name || name.startsWith(".") || SKIP_NAMES.has(name.toLowerCase());
}

export function isOfficeLockPath(path: string): boolean {
    const base = String(path || "").replace(/\\/g, "/").split("/").pop() || "";
    if (!base) return false;
    return base.startsWith("~$") || base.startsWith("~") || base.startsWith(".~lock") || /\.(tmp|temp)$/i.test(base);
}

function shouldIgnorePath(path: string, ignoreOfficeLocks: boolean): boolean {
    if (!ignoreOfficeLocks) return false;
    return isOfficeLockPath(path);
}

export function isTextLogPath(path: string): boolean {
    return TEXT_EXTENSIONS.has(extname(path).toLowerCase());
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
async function scanDirTree(state: ScanState, files: Record<string, VaultFileSig>, ignoreOfficeLocks: boolean): Promise<void> {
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
                            if (shouldIgnorePath(full, ignoreOfficeLocks)) continue;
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

async function scanNativeFs(files: Record<string, VaultFileSig>, ignoreOfficeLocks: boolean): Promise<{truncated: boolean} | null> {
    if (!isNativeFsAvailable()) return null;
    const req = getNativeRequire();
    if (!req) return null;
    try {
        const fs: any = req("fs");
        const pathMod: any = req("path");
        const workspace = getWorkspacePath();
        if (!workspace) return null;
        const root = pathMod.join(workspace, "data");
        // 逐目录按名称排序、串行遍历，保证达到上限时纳入快照的文件集合稳定，
        // 不会因为并发返回顺序变化把边界文件误报成新增/删除。
        const queue: Array<{dir: string; rel: string; depth: number}> = [{dir: root, rel: "/data", depth: 0}];
        let dirs = 0;
        let count = 0;
        let truncated = false;
        while (queue.length && !truncated && dirs < MAX_DIRS) {
            const task = queue.shift() as {dir: string; rel: string; depth: number};
            if (task.depth > MAX_DEPTH) {
                truncated = true;
                continue;
            }
            dirs++;
            let entries: any[];
            try {
                entries = await fs.promises.readdir(task.dir, {withFileTypes: true});
            } catch {
                continue;
            }
            entries.sort((a: any, b: any) => String(a?.name || "").localeCompare(String(b?.name || "")));
            const subdirs: Array<{dir: string; rel: string; depth: number}> = [];
            const fileEntries: Array<{name: string; fullSys: string; rel: string; isDirLink?: boolean}> = [];
            for (const ent of entries) {
                const name = String(ent?.name || "");
                if (!name || shouldSkip(name)) continue;
                const fullSys = pathMod.join(task.dir, name);
                const rel = `${task.rel}/${name}`;
                if (ent.isDirectory()) {
                    if (task.depth + 1 <= MAX_DEPTH) subdirs.push({dir: fullSys, rel, depth: task.depth + 1});
                    continue;
                }
                if (extname(name).toLowerCase() === ".sy") continue;
                if (shouldIgnorePath(rel, ignoreOfficeLocks)) continue;
                fileEntries.push({name, fullSys, rel});
            }
            if (count >= MAX_FILES) {
                truncated = true;
                break;
            }
            const remain = MAX_FILES - count;
            const take = fileEntries.length > remain ? fileEntries.slice(0, remain) : fileEntries;
            if (fileEntries.length > remain) truncated = true;
            const stats = await Promise.all(take.map(async f => {
                try {
                    const st = await fs.promises.stat(f.fullSys);
                    if (st.isDirectory()) {
                        if (task.depth + 1 <= MAX_DEPTH) subdirs.push({dir: f.fullSys, rel: f.rel, depth: task.depth + 1});
                        return null;
                    }
                    if (!st.isFile()) return null;
                    return {size: Number(st.size) || 0, mtime: Number(st.mtimeMs) || 0, rel: f.rel};
                } catch {
                    return null;
                }
            }));
            for (const item of stats) {
                if (!item) continue;
                files[normPath(item.rel)] = {size: item.size, mtime: item.mtime};
                count++;
            }
            subdirs.sort((a, b) => a.rel.localeCompare(b.rel));
            queue.push(...subdirs);
        }
        return {truncated: truncated || count >= MAX_FILES};
    } catch {
        return null;
    }
}

async function readLogTextFile(path: string): Promise<string> {
    if (isNativeFsAvailable()) {
        try {
            return await nativeReadTextFile(toSystemPath(path, getWorkspacePath()));
        } catch {
            // 回退内核读取
        }
    }
    return await readTextFile(path);
}

export async function scanVaultSignatures(ignoreOfficeLocks = true): Promise<{files: Record<string, VaultFileSig>; truncated: boolean}> {
    const files: Record<string, VaultFileSig> = {};
    const nativeResult = await scanNativeFs(files, ignoreOfficeLocks);
    if (nativeResult) return {files, truncated: nativeResult.truncated};
    const state: ScanState = {dirs: 0, files: 0, truncated: false};
    // 只扫工作空间数据根 /data。挂载根可能是网盘/外部大目录,vault-log 不跟进去,
    // 否则一次打点会变成上万文件的长时间扫描,且记录混入非库内容。
    await scanDirTree(state, files, ignoreOfficeLocks);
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

function sanitizeSettings(raw: any): VaultLogSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const hhmm = (v: any, fallback: string) => {
        if (typeof v !== "string") return fallback;
        if (v.trim() === "") return "";
        return parseHHmm(v) !== null ? v.trim() : fallback;
    };
    return {
        enabled: src.enabled !== false,
        midnightRecord: src.midnightRecord !== false,
        quitRecord: src.quitRecord !== false,
        dailyTime: hhmm(src.dailyTime, DEFAULT_VAULT_LOG_SETTINGS.dailyTime),
        periodMin: Math.max(0, Math.round(Number(src.periodMin) || 0)),
        remind: src.remind !== false,
        remindTime: hhmm(src.remindTime, ""),
        ignoreOfficeLocks: src.ignoreOfficeLocks !== false,
        diffEnabled: src.diffEnabled !== false,
        diffBaseline: src.diffBaseline === "git" ? "git" : "record",
        diffOpenWith: src.diffOpenWith === "file" ? "file" : src.diffOpenWith === "vscode" ? "vscode" : "dialog",
    };
}

function sanitize(raw: any): VaultLogData {
    const src = typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
    if (!src || typeof src !== "object") return {...DEFAULT_VAULT_LOG_DATA, settings: {...DEFAULT_VAULT_LOG_SETTINGS}, records: [], watermarks: {lastDailyDate: "", lastMidnightDate: "", lastPeriodAt: 0, lastRemindDate: ""}};
    const triggers: VaultLogTrigger[] = ["manual", "startup", "daily", "midnight", "period", "quit"];
    const records: VaultLogRecord[] = Array.isArray(src.records) ? src.records.filter((r: any) =>
        r && typeof r.id === "string" && typeof r.at === "number"
    ).slice(0, MAX_RECORDS).map((r: any) => {
        let diffs: Record<string, VaultLogDiffEntry> | undefined;
        if (r.diffs && typeof r.diffs === "object") {
            diffs = {};
            for (const [p, d] of Object.entries(r.diffs)) {
                const e = d as any;
                if (e && typeof e.before === "string" && typeof e.after === "string" && ["added", "modified", "deleted"].includes(e.kind)) {
                    diffs[p] = {kind: e.kind, before: e.before, after: e.after};
                }
            }
            if (!Object.keys(diffs).length) diffs = undefined;
        }
        return {
            id: r.id,
            at: r.at,
            trigger: triggers.includes(r.trigger) ? r.trigger : "manual",
            total: Number(r.total) || 0,
            added: Array.isArray(r.added) ? r.added.filter((x: any) => typeof x === "string") : [],
            modified: Array.isArray(r.modified) ? r.modified.filter((x: any) => typeof x === "string") : [],
            deleted: Array.isArray(r.deleted) ? r.deleted.filter((x: any) => typeof x === "string") : [],
            renamed: Array.isArray(r.renamed) ? r.renamed.filter((x: any) => x && typeof x.from === "string" && typeof x.to === "string") : [],
            first: r.first === true || undefined,
            diffs,
        };
    }) : [];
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
    const wm = src.watermarks && typeof src.watermarks === "object" ? src.watermarks : {};
    return {
        version: 1,
        settings: sanitizeSettings(src.settings),
        records,
        latest,
        watermarks: {
            lastDailyDate: typeof wm.lastDailyDate === "string" ? wm.lastDailyDate : "",
            lastMidnightDate: typeof wm.lastMidnightDate === "string" ? wm.lastMidnightDate : "",
            lastPeriodAt: typeof wm.lastPeriodAt === "number" ? wm.lastPeriodAt : 0,
            lastRemindDate: typeof wm.lastRemindDate === "string" ? wm.lastRemindDate : "",
        },
    };
}

export async function loadVaultLog(host: VaultLogHost): Promise<VaultLogData> {
    try {
        return sanitize(await host.loadData(VAULT_LOG_KEY));
    } catch {
        return {...DEFAULT_VAULT_LOG_DATA, settings: {...DEFAULT_VAULT_LOG_SETTINGS}, records: [], watermarks: {lastDailyDate: "", lastMidnightDate: "", lastPeriodAt: 0, lastRemindDate: ""}};
    }
}

/** 通知已打开的界面（库日志面板、编辑器行装点）基线/记录已变化。 */
export function notifyVaultLogChanged(): void {
    if (typeof window === "undefined") return;
    try {
        window.dispatchEvent(new CustomEvent(VAULT_LOG_EVENT));
    } catch {
        // 忽略非浏览器环境
    }
}

export async function saveVaultLog(host: VaultLogHost, data: VaultLogData): Promise<void> {
    data.records = data.records.slice(0, MAX_RECORDS);
    await host.saveData(VAULT_LOG_KEY, data);
}

async function loadContentStore(host: VaultLogHost): Promise<VaultLogContentStore> {
    try {
        const raw = await host.loadData(VAULT_LOG_CONTENT_KEY);
        if (!raw || typeof raw !== "object" || !raw.files || typeof raw.files !== "object") return {at: 0, files: {}};
        const files: Record<string, ContentBaselineFile> = {};
        for (const [p, item] of Object.entries(raw.files)) {
            const f = item as any;
            if (f && typeof f.content === "string") files[p] = {at: Number(f.at) || 0, content: f.content};
        }
        return {at: Number(raw.at) || 0, files};
    } catch {
        return {at: 0, files: {}};
    }
}

async function saveContentStore(host: VaultLogHost, store: VaultLogContentStore): Promise<void> {
    try {
        await host.saveData(VAULT_LOG_CONTENT_KEY, store);
    } catch {
        // 内容基线写失败不阻断记录
    }
}

async function captureContentBaseline(host: VaultLogHost, files: Record<string, VaultFileSig>): Promise<void> {
    const candidates = Object.entries(files)
        .filter(([p, sig]) => isTextLogPath(p) && sig.size <= BASELINE_MAX_BYTES)
        .sort((a, b) => (b[1].mtime || 0) - (a[1].mtime || 0))
        .slice(0, BASELINE_MAX_FILES);
    const out: Record<string, ContentBaselineFile> = {};
    const now = Date.now();
    for (let i = 0; i < candidates.length; i += 6) {
        const chunk = candidates.slice(i, i + 6);
        await Promise.all(chunk.map(async ([p]) => {
            try {
                const content = await readLogTextFile(p);
                if (typeof content === "string" && content.length <= BASELINE_MAX_BYTES) {
                    out[p] = {at: now, content};
                }
            } catch {
                // 单个文件读失败忽略
            }
        }));
    }
    await saveContentStore(host, {at: now, files: out});
}

function relativePathInRepo(root: string, absPath: string): string | null {
    const normRoot = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const normFile = String(absPath || "").replace(/\\/g, "/");
    if (!normRoot || !normFile) return null;
    const prefix = `${normRoot.toLowerCase()}/`;
    if (!normFile.toLowerCase().startsWith(prefix)) return null;
    const rel = normFile.slice(normRoot.length + 1);
    return rel || null;
}

/** 读取文件在仓库 HEAD 的内容；非 Git 仓库、未跟踪或桌面端不可用时返回 null。 */
export async function readVaultLogGitHeadContent(path: string): Promise<{content: string; root: string; relPath: string} | null> {
    try {
        const sysPath = toSystemPath(path, getWorkspacePath());
        // findRepoRoot 的 cwd 必须是目录；直接传文件路径在 Windows 上会先失败并等待
        // git 超时，再回退父目录，导致编辑器差异刷新/点击对比明显卡顿。
        const root = await findRepoRoot(dirname(sysPath));
        if (!root) return null;
        const relPath = relativePathInRepo(root, sysPath);
        if (!relPath) return null;
        const content = await gitLocalFileAt(root, "HEAD", relPath);
        if (!content) return null;
        return {content, root, relPath};
    } catch {
        return null;
    }
}

/** 读取当前文件文本（不存在时抛出，由调用方判定删除）。 */
export async function readVaultLogText(path: string): Promise<string> {
    return await readLogTextFile(path);
}

export interface VaultLogBaseline {
    content: string;
    source: "git" | "record";
}

/** 按当前设置取某文件的对比基线：Git HEAD（可用时）或上次库记录内容基线。 */
export async function getVaultLogBaseline(
    host: VaultLogHost,
    path: string,
    options: {data?: VaultLogData; allowGit?: boolean} = {},
): Promise<VaultLogBaseline | null> {
    const data = options.data || await loadVaultLog(host);
    if (data.settings.diffEnabled === false) return null;
    if (options.allowGit !== false && data.settings.diffBaseline === "git") {
        const head = await readVaultLogGitHeadContent(path);
        if (head) return {content: head.content, source: "git"};
    }
    const store = await loadContentStore(host);
    const entry = store.files[path];
    if (!entry) return null;
    return {content: entry.content, source: "record"};
}

export interface VaultLogResolvedDiff {
    entry: VaultLogDiffEntry;
    baseline: "git" | "record";
}

/** 解析一条文件差异：Git HEAD 不可用或未跟踪时回退到该记录保存的内容。 */
export async function loadVaultLogDiff(
    host: VaultLogHost,
    path: string,
    record?: VaultLogRecord,
    data?: VaultLogData,
): Promise<VaultLogResolvedDiff | null> {
    const logData = data || await loadVaultLog(host);
    if (logData.settings.diffEnabled === false) return null;
    if (logData.settings.diffBaseline === "git") {
        const head = await readVaultLogGitHeadContent(path);
        if (head) {
            let after = "";
            let exists = true;
            try {
                after = await readLogTextFile(path);
            } catch {
                exists = false;
            }
            if (!exists) {
                return {entry: {kind: "deleted", before: head.content, after: ""}, baseline: "git"};
            }
            return {entry: {kind: "modified", before: head.content, after}, baseline: "git"};
        }
    }
    const entry = record?.diffs?.[path];
    if (!entry) return null;
    return {entry, baseline: "record"};
}

async function buildRecordDiffs(changes: {added: string[]; modified: string[]; deleted: string[]}, store: VaultLogContentStore): Promise<Record<string, VaultLogDiffEntry>> {
    const out: Record<string, VaultLogDiffEntry> = {};
    let totalChars = 0;
    const entries: Array<{path: string; kind: VaultLogDiffEntry["kind"]}> = [
        ...changes.modified.map(path => ({path, kind: "modified" as const})),
        ...changes.added.map(path => ({path, kind: "added" as const})),
        ...changes.deleted.map(path => ({path, kind: "deleted" as const})),
    ];
    let count = 0;
    for (const {path, kind} of entries) {
        if (count >= DIFF_MAX_FILES) break;
        if (!isTextLogPath(path)) continue;
        let before = kind === "added" ? "" : (store.files[path]?.content || "");
        let after = "";
        if (kind !== "deleted") {
            try {
                after = await readLogTextFile(path);
            } catch {
                continue;
            }
        }
        if (kind === "deleted" && !before) continue;
        if (before.length + after.length > DIFF_MAX_CHARS_PER_FILE) continue;
        if (totalChars + before.length + after.length > DIFF_MAX_CHARS_PER_RECORD) break;
        out[path] = {kind, before, after};
        totalChars += before.length + after.length;
        count++;
    }
    return out;
}

async function recordInternal(host: VaultLogHost, trigger: VaultLogTrigger, options: {force?: boolean} = {}): Promise<{record: VaultLogRecord; data: VaultLogData; truncated: boolean; reminder?: string}> {
    const data = await loadVaultLog(host);
    const scan = await scanVaultSignatures(data.settings.ignoreOfficeLocks !== false);
    const hasPrev = !!data.latest && Object.keys(data.latest.files).length > 0;
    const prev = data.latest?.files || {};
    const changes = hasPrev ? diffSnapshots(prev, scan.files) : {added: [], modified: [], deleted: [], renamed: []};
    const at = Date.now();
    const today = dayKeyOf(at);
    if (trigger === "daily") data.watermarks.lastDailyDate = today;
    if (trigger === "midnight") data.watermarks.lastMidnightDate = today;
    if (trigger === "period") data.watermarks.lastPeriodAt = at;
    let diffs: Record<string, VaultLogDiffEntry> | undefined;
    if (hasPrev && data.settings.diffEnabled !== false && (changes.added.length || changes.modified.length || changes.deleted.length)) {
        const store = await loadContentStore(host);
        const built = await buildRecordDiffs(changes, store);
        if (Object.keys(built).length) diffs = built;
    }
    const record: VaultLogRecord = {
        id: `${at}-${Math.random().toString(36).slice(2, 6)}`,
        at,
        trigger,
        total: Object.keys(scan.files).length,
        added: changes.added,
        modified: changes.modified,
        deleted: changes.deleted,
        renamed: changes.renamed,
        first: hasPrev ? undefined : true,
        diffs,
    };
    const isAuto = trigger !== "manual" && trigger !== "quit";
    const noChanges = hasPrev && changeCount(record) === 0;
    if (isAuto && noChanges && !options.force) {
        record.skipped = true;
        data.latest = {at, files: scan.files};
        await saveVaultLog(host, data);
        await captureContentBaseline(host, scan.files);
        notifyVaultLogChanged();
        return {record, data, truncated: scan.truncated};
    }
    data.records.unshift(record);
    data.latest = {at, files: scan.files};
    await saveVaultLog(host, data);
    await captureContentBaseline(host, scan.files);
    notifyVaultLogChanged();
    let reminder: string | undefined;
    if (data.settings.remind && hasPrev && changeCount(record) > 0) {
        const renamePart = record.renamed.length ? ` · 重命名 ${record.renamed.length}` : "";
        reminder = `库变更：新增 ${record.added.length} · 修改 ${record.modified.length} · 删除 ${record.deleted.length}${renamePart}`;
    }
    return {record, data, truncated: scan.truncated, reminder};
}

export async function recordVaultLog(host: VaultLogHost, trigger: VaultLogTrigger = "manual", options: {force?: boolean} = {}): Promise<{record: VaultLogRecord; data: VaultLogData; truncated: boolean; reminder?: string}> {
    return recordInternal(host, trigger, options);
}

function dateKeyOf(ms: number): string {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function dayKeyOf(now: Date | number = new Date()): string {
    const d = now instanceof Date ? now : new Date(now);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function parseHHmm(s: string): number | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
}

export function nowMinutes(now = new Date()): number {
    return now.getHours() * 60 + now.getMinutes();
}

export function dailyDue(now: Date, time: string, lastDate: string): boolean {
    const target = parseHHmm(time);
    if (target === null) return false;
    const today = dayKeyOf(now);
    if (today === lastDate) return false;
    return nowMinutes(now) >= target;
}

export function periodDue(now: Date, periodMin: number, lastPeriodAt: number): boolean {
    if (periodMin <= 0 || lastPeriodAt <= 0) return false;
    return now.getTime() - lastPeriodAt >= periodMin * 60000;
}

export function triggerLabel(t: VaultLogTrigger): string {
    switch (t) {
        case "manual": return "手动";
        case "startup": return "启动自动";
        case "daily": return "每日自动";
        case "midnight": return "零点自动";
        case "period": return "周期自动";
        case "quit": return "退出自动";
        default: return "自动";
    }
}

export interface VaultLogTickResult {
    recorded: boolean;
    skipped?: boolean;
    record?: VaultLogRecord;
    reminder?: string;
    truncated?: boolean;
}

/** 30 秒调度入口：0 点补打 / 每日时间 / 固定周期 / 每日提醒。 */
export async function tickVaultLog(host: VaultLogHost, now = new Date()): Promise<VaultLogTickResult> {
    const data = await loadVaultLog(host);
    const s = data.settings;
    if (!s.enabled) return {recorded: false};
    const today = dayKeyOf(now);
    if (s.midnightRecord && data.watermarks.lastMidnightDate !== today) {
        const res = await recordInternal(host, "midnight");
        return {recorded: !res.record.skipped, skipped: !!res.record.skipped, record: res.record, reminder: res.reminder, truncated: res.truncated};
    }
    if (dailyDue(now, s.dailyTime, data.watermarks.lastDailyDate)) {
        const res = await recordInternal(host, "daily");
        return {recorded: !res.record.skipped, skipped: !!res.record.skipped, record: res.record, reminder: res.reminder, truncated: res.truncated};
    }
    if (periodDue(now, s.periodMin, data.watermarks.lastPeriodAt)) {
        const res = await recordInternal(host, "period");
        return {recorded: !res.record.skipped, skipped: !!res.record.skipped, record: res.record, reminder: res.reminder, truncated: res.truncated};
    }
    if (s.remind && s.remindTime && dailyDue(now, s.remindTime, data.watermarks.lastRemindDate)) {
        const latest = data.records[0];
        data.watermarks.lastRemindDate = today;
        await saveVaultLog(host, data);
        if (latest) {
            const summary = changeCount(latest)
                ? `今日库变化：新增 ${latest.added.length} · 修改 ${latest.modified.length} · 删除 ${latest.deleted.length}`
                : "今日库暂无文件变化";
            return {recorded: false, reminder: summary, record: latest};
        }
    }
    return {recorded: false};
}

// 兼容旧入口：启动时立即 tick 一次，自动补打到期记录。
export async function maybeAutoRecordVaultLog(host: VaultLogHost): Promise<void> {
    await tickVaultLog(host);
}

let autoTimer: number | undefined;
let autoHost: VaultLogHost | null = null;

async function runTimedTick(): Promise<void> {
    if (!autoHost) return;
    const res = await tickVaultLog(autoHost);
    if (res.reminder) {
        try {
            const mod = await import("siyuan");
            mod.showMessage(res.reminder, 4000, "info");
        } catch {
            // 静默
        }
    }
}

export function startVaultLogTimer(host: VaultLogHost): void {
    stopVaultLogTimer();
    autoHost = host;
    autoTimer = window.setInterval(() => {
        void runTimedTick().catch(() => {});
    }, 30000);
}

export function stopVaultLogTimer(): void {
    if (autoTimer !== undefined) {
        window.clearInterval(autoTimer);
        autoTimer = undefined;
    }
    autoHost = null;
}

export async function initVaultLog(host: VaultLogHost): Promise<void> {
    startVaultLogTimer(host);
    await runTimedTick();
}

export async function quitVaultLog(host: VaultLogHost): Promise<void> {
    try {
        const data = await loadVaultLog(host);
        if (!data.settings.enabled || !data.settings.quitRecord) return;
        await recordInternal(host, "quit", {force: true});
    } catch {
        // 退出阶段不抛错
    }
}

export async function setVaultLogEnabled(host: VaultLogHost, enabled: boolean): Promise<void> {
    await updateVaultLogSettings(host, {enabled});
}

export async function updateVaultLogSettings(host: VaultLogHost, patch: Partial<VaultLogSettings>): Promise<VaultLogData> {
    const data = await loadVaultLog(host);
    data.settings = sanitizeSettings({...data.settings, ...patch});
    await saveVaultLog(host, data);
    notifyVaultLogChanged();
    return data;
}

export async function clearVaultLogRecords(host: VaultLogHost): Promise<void> {
    const data = await loadVaultLog(host);
    data.records = [];
    await saveVaultLog(host, data);
    notifyVaultLogChanged();
}

export function formatVaultLogTime(at: number): string {
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface VaultLogSummary {
    records: number;
    added: number;
    modified: number;
    deleted: number;
    renamed: number;
    lastAt: number;
}

// 汇总历史记录里的累计变化数,供库变更日志面板与维护运营中心共用
export function summarizeVaultLog(records: VaultLogRecord[]): VaultLogSummary {
    const out: VaultLogSummary = {records: records.length, added: 0, modified: 0, deleted: 0, renamed: 0, lastAt: 0};
    for (const r of records) {
        out.added += r.added?.length || 0;
        out.modified += r.modified?.length || 0;
        out.deleted += r.deleted?.length || 0;
        out.renamed += r.renamed?.length || 0;
        if (r.at > out.lastAt) out.lastAt = r.at;
    }
    return out;
}

// 把库日志记录导出为可读 Markdown（便于贴到日记/报告中）
export function formatVaultLogMarkdown(data: VaultLogData): string {
    const lines: string[] = [];
    lines.push("# 库变更日志");
    lines.push("");
    const latest = data.latest;
    lines.push(`- 生成时间：${formatVaultLogTime(Date.now())}`);
    lines.push(`- 快照文件数：${latest ? Object.keys(latest.files).length : 0}`);
    lines.push(`- 历史记录数：${data.records.length}`);
    lines.push("");
    for (const r of data.records) {
        lines.push(`## ${formatVaultLogTime(r.at)} · ${triggerLabel(r.trigger)} · ${r.total} 个文件`);
        lines.push("");
        if (r.first) lines.push("首次记录，建立基线。", "");
        if (r.added.length) {
            lines.push(`### 新增 (${r.added.length})`);
            for (const p of r.added) lines.push(`- \`${p}\``);
            lines.push("");
        }
        if (r.modified.length) {
            lines.push(`### 修改 (${r.modified.length})`);
            for (const p of r.modified) lines.push(`- \`${p}\``);
            lines.push("");
        }
        if (r.deleted.length) {
            lines.push(`### 删除 (${r.deleted.length})`);
            for (const p of r.deleted) lines.push(`- \`${p}\``);
            lines.push("");
        }
        if (r.renamed.length) {
            lines.push(`### 重命名 (${r.renamed.length})`);
            for (const x of r.renamed) lines.push(`- \`${x.from}\` → \`${x.to}\``);
            lines.push("");
        }
        if (!r.first && !changeCount(r)) lines.push("本次没有文件变化", "");
    }
    return lines.join("\n");
}

/** 行级 LCS diff（VSCode 语义）：返回增删改行与前后并排行序列。 */
export function diffLines(before: string, after: string): LineDiff {
    const a = before ? before.replace(/\r\n?/g, "\n").split("\n") : [];
    const b = after ? after.replace(/\r\n?/g, "\n").split("\n") : [];
    const n = a.length;
    const m = b.length;
    let pre = 0;
    while (pre < n && pre < m && a[pre] === b[pre]) pre++;
    let endA = n;
    let endB = m;
    while (endA > pre && endB > pre && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
    }
    const midA = a.slice(pre, endA);
    const midB = b.slice(pre, endB);
    const M = midA.length;
    const N = midB.length;
    type Op = [kind: 0 | 1 | 2, i: number, j: number];
    const ops: Op[] = [];
    if (M > 0 || N > 0) {
        if (M * N <= 4_000_000) {
            const width = N + 1;
            const dp = new Int32Array((M + 1) * width);
            for (let i = M - 1; i >= 0; i--) {
                const rowBase = i * width;
                const nextBase = (i + 1) * width;
                for (let j = N - 1; j >= 0; j--) {
                    dp[rowBase + j] = midA[i] === midB[j]
                        ? dp[nextBase + j + 1] + 1
                        : Math.max(dp[nextBase + j], dp[rowBase + j + 1]);
                }
            }
            let i = 0;
            let j = 0;
            while (i < M && j < N) {
                if (midA[i] === midB[j]) {
                    ops.push([0, i, j]);
                    i++;
                    j++;
                } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
                    ops.push([1, i, j]);
                    i++;
                } else {
                    ops.push([2, i, j]);
                    j++;
                }
            }
            while (i < M) ops.push([1, i, j++]);
            while (j < N) ops.push([2, i, j++]);
        } else {
            for (let i = 0; i < Math.max(M, N); i++) {
                if (i < M) ops.push([1, i, i]);
                if (i < N) ops.push([2, Math.min(i, M), i]);
            }
        }
    }
    const afterLineOf = (j: number): number => pre + j + 1;
    const added: number[] = [];
    const modified: number[] = [];
    const deleted: Array<{line: number; text: string}> = [];
    const rows: LineDiff["rows"] = [];
    for (let i = 0; i < pre; i++) rows.push({beforeLine: i + 1, afterLine: i + 1, kind: "ctx", text: a[i]});
    let ai = 0;
    let bj = 0;
    let k = 0;
    const ctxRow = (): void => {
        rows.push({beforeLine: pre + ai + 1, afterLine: pre + bj + 1, kind: "ctx", text: midA[ai] ?? ""});
        ai++;
        bj++;
    };
    while (k < ops.length) {
        if (ops[k][0] === 0) {
            ctxRow();
            k++;
            continue;
        }
        const dels: Array<{text: string; atB: number}> = [];
        const adds: Array<{atB: number}> = [];
        while (k < ops.length && ops[k][0] !== 0) {
            const [kind, i] = ops[k];
            if (kind === 1) {
                dels.push({text: midA[i], atB: bj});
                ai++;
            } else {
                adds.push({atB: bj});
                bj++;
            }
            k++;
        }
        const paired = Math.min(dels.length, adds.length);
        for (let t = 0; t < paired; t++) {
            const atB = adds[t].atB;
            modified.push(afterLineOf(atB));
            rows.push({beforeLine: pre + ai - dels.length + t + 1, afterLine: null, kind: "del", text: dels[t].text});
            rows.push({beforeLine: null, afterLine: pre + atB + 1, kind: "mod", text: midB[atB] ?? ""});
        }
        for (let t = paired; t < adds.length; t++) {
            const atB = adds[t].atB;
            added.push(afterLineOf(atB));
            rows.push({beforeLine: null, afterLine: pre + atB + 1, kind: "add", text: midB[atB] ?? ""});
        }
        for (let t = paired; t < dels.length; t++) {
            const d = dels[t];
            deleted.push({line: afterLineOf(d.atB), text: d.text});
            rows.push({beforeLine: pre + ai - dels.length + t + 1, afterLine: null, kind: "del", text: d.text});
        }
    }
    for (let i = endA; i < n; i++) {
        rows.push({beforeLine: i + 1, afterLine: endB + (i - endA) + 1, kind: "ctx", text: a[i]});
    }
    added.sort((x, y) => x - y);
    modified.sort((x, y) => x - y);
    deleted.sort((x, y) => x.line - y.line);
    return {added, modified, deleted, beforeLines: n, afterLines: m, rows};
}

/** 还原文件为变更前内容（由对比弹窗在用户确认后调用）。 */
export async function restoreVaultLogFile(path: string, content: string): Promise<void> {
    await writeFile(path, content);
    notifyVaultLogChanged();
}