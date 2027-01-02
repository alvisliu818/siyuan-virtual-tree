// 文件夹状态快照（参考 Syncthing GET /rest/db/status 与 Syncthing Android FolderStatus /
// RestApi.getFolderStatus）。
//
// 每轮预览或同步结束时，把当轮扫描得到的本机/对端文件数、全局/已同步/需处理/删除项、
// 仅拉取保护、忽略规则、无效文件名、失败项、文件夹健康与监听异常汇总为一条任务状态，
// 持久化到 localStorage（每个任务保留最新一条，最多 200 个任务）。
//
// 本插件的局域网同步是文件级协议（按相对路径同步完整文件，没有块级版本序列与目录/符号链接条目），
// 因此 Syncthing FolderStatus 中的 directories / symlinks / sequence 等块存储字段不适用，
// 这里只记录本插件真实扫描和统计到的字段，不伪造未提供的数据。
import type {LanSyncSummaryStats, LanSyncTask} from "./lan-sync";
import {formatLanFileSize} from "../utils/lan-links";
import {getLanFolderHealth, lanFolderHealthLabel} from "./lan-sync-health";
import {deviceLocalRoot} from "../utils/sync-root";

export const LAN_FOLDER_STATUS_STORAGE_KEY = "syfe-lan-folder-status";
export const LAN_FOLDER_STATUS_EVENT = "syfe-lan-folder-status";
export const LAN_FOLDER_STATUS_MAX_ENTRIES = 200;

export type LanFolderStatusState = "idle" | "syncing" | "scanning" | "paused" | "error" | "unknown";
export type LanFolderStatusRunPhase = "done" | "error" | "cancelled" | "paused";

export interface LanFolderStatusSnapshot {
    taskId: string;
    taskName: string;
    /** 最近一次状态快照时间（毫秒） */
    recordedAt: number;
    /** 状态最近一次变化时间（毫秒） */
    stateChanged: number;
    /** 状态（对应 Syncthing FolderStatus.state，另含 paused） */
    state: LanFolderStatusState;
    /** 最近一轮运行阶段、触发方式、是否为预览及结果消息 */
    phase: LanFolderStatusRunPhase;
    trigger: string;
    preview: boolean;
    message: string;
    error: string;
    paused: boolean;
    direction: string;
    localRoot: string;
    remoteUrl: string;
    /** 是否已拿到至少一轮扫描统计（出错时可能沿用上一次统计） */
    hasStats: boolean;
    /** 本插件快照序号（每次记录递增；非 Syncthing 块级版本号） */
    revision: number;
    localFiles: number;
    localBytes: number;
    remoteFiles: number;
    remoteBytes: number;
    /** 全局文件数 = 已同步（非删除）文件 + 需新增/更新文件；全局字节 = 已同步字节 + 需处理字节 */
    globalFiles: number;
    globalBytes: number;
    globalTotalItems: number;
    /** 需在本端/对端新增或更新的文件数（不含删除项） */
    needFiles: number;
    /** 待删除项（本端删除传播到对端，或对端删除同步到本端） */
    needDeletes: number;
    /** 需处理条目总数 = 需新增/更新文件数 + 待删除项（与摘要统计 needFiles 同口径） */
    needTotalItems: number;
    needBytes: number;
    inSyncFiles: number;
    inSyncBytes: number;
    /** 本机扫描发现的历史冲突副本数量（中文与 .sync-conflict- 命名；目录副本按 1 项计） */
    conflictCopies: number;
    invalidFiles: number;
    invalidBytes: number;
    ignorePatterns: boolean;
    ignoreRuleCount: number;
    receiveOnlyChangedFiles: number;
    receiveOnlyChangedDeletes: number;
    receiveOnlyChangedBytes: number;
    receiveOnlyTotalItems: number;
    /** 失败项数量（参考 FolderStatus.pullErrors / errors） */
    pullErrors: number;
    errors: number;
    /** 文件夹完成度与对端完成度（0–100；无对端记录时 remoteCompletion 为 undefined） */
    completion: number;
    remoteCompletion?: number;
    remoteNeedFiles?: number;
    remoteNeedBytes?: number;
    /** 文件夹健康与实时监听异常（参考 FolderStatus.watchError） */
    healthState: string;
    healthOk: boolean;
    watchError: string;
}

export interface LanFolderStatusPlanEntry {
    path?: string;
    kind?: string;
}

export interface LanFolderStatusInput {
    task: Pick<LanSyncTask, "id" | "name" | "direction" | "remoteUrl" | "paused"> & {localRoot?: string};
    stats?: LanSyncSummaryStats;
    plan?: LanFolderStatusPlanEntry[];
    preview: boolean;
    phase: LanFolderStatusRunPhase;
    trigger?: string;
    message?: string;
    error?: string;
    failedCount?: number;
    health?: {state?: string; ok?: boolean; error?: string} | null;
    now?: number;
}

interface FolderStatusStore {
    version: 1;
    snapshots: Record<string, LanFolderStatusSnapshot>;
}

/**
 * 0.6.1131：文件夹状态本地存储缓存共享运行时生命周期计划。
 * 文件夹状态缓存对象提升到全局运行时；热更新后新旧 bundle 共用同一份状态缓存，读取命中直接复用共享对象、未命中才从本地存储加载并提交共享缓存，保存时更新共享缓存后整库落盘再派发事件，重置清空共享缓存并移除本地存储，避免跨 bundle 各自缓存旧快照后整库覆盖其他 bundle 刚记录的状态。
 */
export type LanFolderStatusCacheSharedPhase = "init-existing" | "init-new" | "cache-hit" | "cache-miss" | "load-commit" | "save-update" | "save-persist" | "reset-clear";
export interface LanFolderStatusCacheSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    useSharedCache: boolean;
    loadStorage: boolean;
    commitSharedCache: boolean;
    replaceSharedCache: boolean;
    writeStorage: boolean;
    clearSharedCache: boolean;
}
export function lanFolderStatusCacheSharedLifecyclePlan(sharedValid: boolean, phase: LanFolderStatusCacheSharedPhase): LanFolderStatusCacheSharedPlan {
    const off: LanFolderStatusCacheSharedPlan = {proceed: false, reuseShared: false, createShared: false, useSharedCache: false, loadStorage: false, commitSharedCache: false, replaceSharedCache: false, writeStorage: false, clearSharedCache: false};
    const known: LanFolderStatusCacheSharedPhase[] = ["init-existing", "init-new", "cache-hit", "cache-miss", "load-commit", "save-update", "save-persist", "reset-clear"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "cache-hit") return {...off, proceed: true, useSharedCache: true};
    if (phase === "cache-miss") return {...off, proceed: true, loadStorage: true};
    if (phase === "load-commit") return {...off, proceed: true, commitSharedCache: true};
    if (phase === "save-update") return {...off, proceed: true, replaceSharedCache: true};
    if (phase === "save-persist") return {...off, proceed: true, writeStorage: true};
    return {...off, proceed: true, clearSharedCache: true};
}
export function lanFolderStatusCacheSharedLifecycle1131ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanFolderStatusCacheSharedLifecyclePlan;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const hit = p(true, "cache-hit");
    const miss = p(true, "cache-miss");
    const commit = p(true, "load-commit");
    const update = p(true, "save-update");
    const persist = p(true, "save-persist");
    const reset = p(true, "reset-clear");
    const invalidHit = p(false, "cache-hit");
    const invalidReset = p(false, "reset-clear");
    const unknown = p(true, "unknown" as LanFolderStatusCacheSharedPhase);
    const off = (x: LanFolderStatusCacheSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.useSharedCache === false && x.loadStorage === false && x.commitSharedCache === false && x.replaceSharedCache === false && x.writeStorage === false && x.clearSharedCache === false;
    const checks = [
        {name: "初始化发现已有有效共享文件夹状态缓存运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享文件夹状态缓存运行时创建共享缓存槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "文件夹状态缓存命中直接复用共享缓存对象，不重复读取本地存储", pass: hit.proceed === true && hit.useSharedCache === true && hit.loadStorage === false && hit.commitSharedCache === false},
        {name: "文件夹状态缓存未命中轮到加载时读取本地存储并提交共享缓存", pass: miss.proceed === true && miss.loadStorage === true && miss.useSharedCache === false && commit.proceed === true && commit.commitSharedCache === true},
        {name: "文件夹状态保存更新共享缓存对象并写本地存储", pass: update.proceed === true && update.replaceSharedCache === true && update.writeStorage === false && persist.proceed === true && persist.writeStorage === true && persist.replaceSharedCache === false},
        {name: "文件夹状态保存后共享缓存保留最新快照供其他 bundle 读取", pass: persist.proceed === true && persist.writeStorage === true && persist.clearSharedCache === false && persist.commitSharedCache === false},
        {name: "文件夹状态测试重置清空共享缓存并移除本地存储，无效共享拒绝执行", pass: reset.proceed === true && reset.clearSharedCache === true && reset.writeStorage === false && off(invalidReset)},
        {name: "未知文件夹状态共享缓存阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalidHit)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanFolderStatusSharedRuntimeState {
    cache: FolderStatusStore | null;
}
const lanFolderStatusSharedFallback: LanFolderStatusSharedRuntimeState = {cache: null};
export function lanFolderStatusSharedRuntime(): LanFolderStatusSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanFolderStatusSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing);
        const init = lanFolderStatusCacheSharedLifecyclePlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanFolderStatusSharedRuntimeState;
        if (init.createShared) {
            const created: LanFolderStatusSharedRuntimeState = {cache: null};
            g.__syfeLanFolderStatusSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanFolderStatusSharedFallback;
}

function storage(): Storage | null {
    try {
        if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch { /* 访问受限 */ }
    return null;
}

function emptyStore(): FolderStatusStore {
    return {version: 1, snapshots: {}};
}

function num(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

function clampPercent(value: unknown, fallback = 0): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return Math.max(0, Math.min(100, Math.floor(fallback)));
    return Math.max(0, Math.min(100, Math.floor(n)));
}

function normalizeState(value: unknown): LanFolderStatusState {
    return value === "idle" || value === "syncing" || value === "scanning"
        || value === "paused" || value === "error" ? value : "unknown";
}

function normalizePhase(value: unknown): LanFolderStatusRunPhase {
    return value === "error" || value === "cancelled" || value === "paused" ? value : "done";
}

function sanitizeSnapshot(raw: any): LanFolderStatusSnapshot | null {
    if (!raw || typeof raw !== "object") return null;
    const taskId = String(raw.taskId || "").trim();
    if (!taskId) return null;
    const recordedAt = num(raw.recordedAt);
    if (recordedAt <= 0) return null;
    const receiveOnlyChangedFiles = num(raw.receiveOnlyChangedFiles);
    const receiveOnlyChangedDeletes = num(raw.receiveOnlyChangedDeletes);
    const hasRemote = raw.remoteCompletion !== undefined && raw.remoteCompletion !== null
        && Number.isFinite(Number(raw.remoteCompletion));
    const healthState = String(raw.healthState || "");
    return {
        taskId,
        taskName: String(raw.taskName || taskId),
        recordedAt,
        stateChanged: num(raw.stateChanged) || recordedAt,
        state: normalizeState(raw.state),
        phase: normalizePhase(raw.phase),
        trigger: String(raw.trigger || ""),
        preview: raw.preview === true,
        message: String(raw.message || ""),
        error: String(raw.error || ""),
        paused: raw.paused === true,
        direction: String(raw.direction || ""),
        localRoot: String(raw.localRoot || ""),
        remoteUrl: String(raw.remoteUrl || ""),
        hasStats: raw.hasStats === true,
        revision: num(raw.revision),
        localFiles: num(raw.localFiles),
        localBytes: num(raw.localBytes),
        remoteFiles: num(raw.remoteFiles),
        remoteBytes: num(raw.remoteBytes),
        globalFiles: num(raw.globalFiles),
        globalBytes: num(raw.globalBytes),
        globalTotalItems: num(raw.globalTotalItems),
        needFiles: num(raw.needFiles),
        needDeletes: num(raw.needDeletes),
        needTotalItems: num(raw.needTotalItems),
        needBytes: num(raw.needBytes),
        inSyncFiles: num(raw.inSyncFiles),
        inSyncBytes: num(raw.inSyncBytes),
        conflictCopies: num(raw.conflictCopies),
        invalidFiles: num(raw.invalidFiles),
        invalidBytes: num(raw.invalidBytes),
        ignorePatterns: raw.ignorePatterns === true,
        ignoreRuleCount: num(raw.ignoreRuleCount),
        receiveOnlyChangedFiles,
        receiveOnlyChangedDeletes,
        receiveOnlyChangedBytes: num(raw.receiveOnlyChangedBytes),
        receiveOnlyTotalItems: num(raw.receiveOnlyTotalItems) || (receiveOnlyChangedFiles + receiveOnlyChangedDeletes),
        pullErrors: num(raw.pullErrors),
        errors: num(raw.errors),
        completion: clampPercent(raw.completion, 100),
        ...(hasRemote ? {
            remoteCompletion: clampPercent(raw.remoteCompletion),
            remoteNeedFiles: num(raw.remoteNeedFiles),
            remoteNeedBytes: num(raw.remoteNeedBytes),
        } : {}),
        healthState,
        healthOk: raw.healthOk === true,
        watchError: String(raw.watchError || ""),
    };
}

function sanitizeStore(raw: any): FolderStatusStore {
    const out = emptyStore();
    const snapshots = raw && typeof raw === "object" ? raw.snapshots : null;
    if (!snapshots || typeof snapshots !== "object") return out;
    const entries: LanFolderStatusSnapshot[] = [];
    for (const key of Object.keys(snapshots)) {
        const snap = sanitizeSnapshot(snapshots[key]);
        if (snap) entries.push(snap);
    }
    entries.sort((a, b) => b.recordedAt - a.recordedAt);
    for (const snap of entries.slice(0, LAN_FOLDER_STATUS_MAX_ENTRIES)) out.snapshots[snap.taskId] = snap;
    return out;
}

function loadStore(): FolderStatusStore {
    const rt = lanFolderStatusSharedRuntime();
    const hit = lanFolderStatusCacheSharedLifecyclePlan(true, "cache-hit");
    if (hit.proceed && hit.useSharedCache && rt.cache) return rt.cache;
    const miss = lanFolderStatusCacheSharedLifecyclePlan(true, "cache-miss");
    let parsed: any = null;
    if (miss.proceed && miss.loadStorage) {
        try {
            const text = storage()?.getItem(LAN_FOLDER_STATUS_STORAGE_KEY) || "";
            if (text) parsed = JSON.parse(text);
        } catch { /* 损坏或不可用时退回空存储 */ }
    }
    const loaded = sanitizeStore(parsed);
    const commit = lanFolderStatusCacheSharedLifecyclePlan(true, "load-commit");
    if (commit.proceed && commit.commitSharedCache) rt.cache = loaded;
    return rt.cache || loaded;
}

function saveStore(store: FolderStatusStore): void {
    const rt = lanFolderStatusSharedRuntime();
    const update = lanFolderStatusCacheSharedLifecyclePlan(true, "save-update");
    if (update.proceed && update.replaceSharedCache) rt.cache = store;
    const persist = lanFolderStatusCacheSharedLifecyclePlan(true, "save-persist");
    if (persist.proceed && persist.writeStorage) {
        try {
            storage()?.setItem(LAN_FOLDER_STATUS_STORAGE_KEY, JSON.stringify(rt.cache || store));
        } catch { /* 存储满或不可用时只保留内存态 */ }
    }
    try {
        const current = rt.cache || store;
        if (typeof window !== "undefined" && typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent(LAN_FOLDER_STATUS_EVENT, {detail: {snapshots: {...current.snapshots}}}));
        }
    } catch { /* 非浏览器环境忽略 */ }
}

function healthyFromInput(health: LanFolderStatusInput["health"]): {healthState: string; healthOk: boolean; watchError: string} {
    if (!health || typeof health !== "object") return {healthState: "", healthOk: false, watchError: ""};
    const state = String(health.state || "");
    const ok = health.ok === true && state === "ok";
    const watchError = !ok
        ? (String(health.error || "") || (state ? lanFolderHealthLabel(state) : ""))
        : "";
    return {healthState: state, healthOk: ok, watchError};
}

/** 由一次预览/同步的结果构造文件夹状态快照（纯函数，便于诊断与测试复用）。
 *  stats 缺失（例如任务在扫描前报错）时沿用 previous 的扫描统计，只更新状态、消息与错误。 */
export function buildLanFolderStatusSnapshot(
    input: LanFolderStatusInput,
    previous?: LanFolderStatusSnapshot | null,
): LanFolderStatusSnapshot {
    const now = Math.max(1, num(input.now) || Date.now());
    const task = input.task || ({} as LanFolderStatusInput["task"]);
    const taskId = String(task.id || "").trim();
    const taskName = String(task.name || taskId);
    const paused = task.paused === true;
    let state: LanFolderStatusState;
    if (paused) state = "paused";
    else if (input.phase === "error") state = "error";
    else if (input.phase === "paused") state = "paused";
    else if (input.phase === "cancelled") state = "idle";
    else state = input.preview ? "idle" : "idle";
    const phase = normalizePhase(input.phase);
    const stats = input.stats && input.phase !== "error" ? input.stats : undefined;
    const base = stats
        ? {
            localFiles: num(stats.localFiles),
            localBytes: num(stats.localBytes),
            remoteFiles: num(stats.remoteFiles),
            remoteBytes: num(stats.remoteBytes),
            inSyncFiles: num(stats.inSyncFiles),
            inSyncBytes: num(stats.inSyncBytes),
            conflictCopies: num(stats.conflictCopies),
            needBytes: num(stats.needBytes),
            needRaw: num(stats.needFiles),
            invalidFiles: num(stats.invalidFiles),
            invalidBytes: num(stats.invalidBytes),
            ignoreRuleCount: num(stats.ignoreRules),
            receiveOnlyChangedFiles: num(stats.receiveOnlyChangedFiles),
            receiveOnlyChangedDeletes: num(stats.receiveOnlyChangedDeletes),
            receiveOnlyChangedBytes: num(stats.receiveOnlyChangedBytes),
            completion: clampPercent(stats.completion),
            remoteCompletion: stats.remoteCompletion !== undefined && stats.remoteCompletion !== null
                && Number.isFinite(Number(stats.remoteCompletion))
                ? clampPercent(stats.remoteCompletion)
                : undefined,
            remoteNeedFiles: num(stats.remoteNeedFiles),
            remoteNeedBytes: num(stats.remoteNeedBytes),
        }
        : previous
            ? {
                localFiles: num(previous.localFiles),
                localBytes: num(previous.localBytes),
                remoteFiles: num(previous.remoteFiles),
                remoteBytes: num(previous.remoteBytes),
                inSyncFiles: num(previous.inSyncFiles),
                inSyncBytes: num(previous.inSyncBytes),
                conflictCopies: num(previous.conflictCopies),
                needBytes: num(previous.needBytes),
                needRaw: num(previous.needTotalItems),
                invalidFiles: num(previous.invalidFiles),
                invalidBytes: num(previous.invalidBytes),
                ignoreRuleCount: num(previous.ignoreRuleCount),
                receiveOnlyChangedFiles: num(previous.receiveOnlyChangedFiles),
                receiveOnlyChangedDeletes: num(previous.receiveOnlyChangedDeletes),
                receiveOnlyChangedBytes: num(previous.receiveOnlyChangedBytes),
                completion: clampPercent(previous.completion),
                remoteCompletion: previous.remoteCompletion,
                remoteNeedFiles: previous.remoteNeedFiles,
                remoteNeedBytes: previous.remoteNeedBytes,
            }
            : {
                localFiles: 0, localBytes: 0, remoteFiles: 0, remoteBytes: 0,
                inSyncFiles: 0, inSyncBytes: 0, conflictCopies: 0, needBytes: 0, needRaw: 0,
                invalidFiles: 0, invalidBytes: 0, ignoreRuleCount: 0,
                receiveOnlyChangedFiles: 0, receiveOnlyChangedDeletes: 0, receiveOnlyChangedBytes: 0,
                completion: 100, remoteCompletion: undefined, remoteNeedFiles: 0, remoteNeedBytes: 0,
            };
    const plan = Array.isArray(input.plan) ? input.plan : [];
    const planDeletes = plan.filter(item => item && (item.kind === "deleteRemote" || item.kind === "remoteDeleted")).length;
    // 没有本轮计划时（错误沿用上次统计）保留上次的删除项拆分
    const needDeletes = stats ? Math.min(base.needRaw, planDeletes) : Math.min(base.needRaw, num(previous?.needDeletes));
    const needFiles = Math.max(0, base.needRaw - needDeletes);
    const needTotalItems = needFiles + needDeletes;
    const globalFiles = base.inSyncFiles + needFiles;
    const globalTotalItems = base.inSyncFiles + needTotalItems;
    const globalBytes = base.inSyncBytes + base.needBytes;
    const receiveOnlyTotalItems = base.receiveOnlyChangedFiles + base.receiveOnlyChangedDeletes;
    const health = input.health !== undefined ? healthyFromInput(input.health) : (previous
        ? {healthState: previous.healthState, healthOk: previous.healthOk, watchError: previous.watchError}
        : {healthState: "", healthOk: false, watchError: ""});
    const failedCount = num(input.failedCount);
    const stateChanged = previous && previous.state === state && num(previous.stateChanged) > 0
        ? num(previous.stateChanged)
        : now;
    return {
        taskId,
        taskName,
        recordedAt: now,
        stateChanged,
        state,
        phase,
        trigger: String(input.trigger || ""),
        preview: input.preview === true,
        message: String(input.message || ""),
        error: String(input.error || ""),
        paused,
        direction: String(task.direction || ""),
        localRoot: String(task.localRoot || ""),
        remoteUrl: String(task.remoteUrl || ""),
        hasStats: !!(stats || previous?.hasStats),
        revision: (num(previous?.revision) || 0) + 1,
        localFiles: base.localFiles,
        localBytes: base.localBytes,
        remoteFiles: base.remoteFiles,
        remoteBytes: base.remoteBytes,
        globalFiles,
        globalBytes,
        globalTotalItems,
        needFiles,
        needDeletes,
        needTotalItems,
        needBytes: base.needBytes,
        inSyncFiles: base.inSyncFiles,
        inSyncBytes: base.inSyncBytes,
        conflictCopies: base.conflictCopies,
        invalidFiles: base.invalidFiles,
        invalidBytes: base.invalidBytes,
        ignorePatterns: base.ignoreRuleCount > 0,
        ignoreRuleCount: base.ignoreRuleCount,
        receiveOnlyChangedFiles: base.receiveOnlyChangedFiles,
        receiveOnlyChangedDeletes: base.receiveOnlyChangedDeletes,
        receiveOnlyChangedBytes: base.receiveOnlyChangedBytes,
        receiveOnlyTotalItems,
        pullErrors: failedCount,
        errors: failedCount + (input.phase === "error" && !failedCount ? 1 : 0),
        completion: base.completion,
        ...(base.remoteCompletion !== undefined ? {
            remoteCompletion: base.remoteCompletion,
            remoteNeedFiles: base.remoteNeedFiles,
            remoteNeedBytes: base.remoteNeedBytes,
        } : {}),
        healthState: health.healthState,
        healthOk: health.healthOk,
        watchError: health.watchError,
    };
}

/** 记录一条文件夹状态快照（同一任务覆盖旧快照）。 */
export function recordLanFolderStatus(input: LanFolderStatusInput): LanFolderStatusSnapshot | null {
    try {
        if (!input?.task?.id) return null;
        const store = loadStore();
        const previous = store.snapshots[String(input.task.id)] || null;
        const snap = buildLanFolderStatusSnapshot(input, previous);
        store.snapshots[snap.taskId] = snap;
        const entries = Object.values(store.snapshots).sort((a, b) => b.recordedAt - a.recordedAt);
        if (entries.length > LAN_FOLDER_STATUS_MAX_ENTRIES) {
            const trimmed: Record<string, LanFolderStatusSnapshot> = {};
            for (const item of entries.slice(0, LAN_FOLDER_STATUS_MAX_ENTRIES)) trimmed[item.taskId] = item;
            saveStore({version: 1, snapshots: trimmed});
        } else {
            saveStore(store);
        }
        return snap;
    } catch {
        return null;
    }
}

/** 记录一轮运行后的状态：自动附加当前文件夹健康结果与失败项数量（失败不抛错）。 */
export function recordLanFolderStatusForRun(
    plugin: any,
    task: LanSyncTask,
    input: Omit<LanFolderStatusInput, "task" | "health"> & {failedCount?: number},
): LanFolderStatusSnapshot | null {
    let health: LanFolderStatusInput["health"] = null;
    try {
        health = getLanFolderHealth(task.id) || null;
    } catch { /* 健康状态读取失败不影响记录 */ }
    return recordLanFolderStatus({
        ...input,
        task: {
            id: task.id,
            name: task.name || task.id,
            direction: task.direction,
            remoteUrl: task.remoteUrl,
            paused: task.paused === true,
            localRoot: deviceLocalRoot(task),
        },
        health,
    });
}

export function getLanFolderStatusSnapshot(taskId: string): LanFolderStatusSnapshot | undefined {
    const snap = loadStore().snapshots[String(taskId || "")];
    return snap ? {...snap} : undefined;
}

export function getLanFolderStatusSnapshots(): LanFolderStatusSnapshot[] {
    return Object.values(loadStore().snapshots)
        .map(s => ({...s}))
        .sort((a, b) => b.recordedAt - a.recordedAt);
}

export function clearLanFolderStatusSnapshots(taskId?: string): void {
    const store = loadStore();
    if (taskId) delete store.snapshots[String(taskId)];
    else store.snapshots = {};
    saveStore(store);
}

/** 清空并重置缓存（测试清理用）。 */
export function resetLanFolderStatusStoreForTest(): void {
    const rt = lanFolderStatusSharedRuntime();
    const reset = lanFolderStatusCacheSharedLifecyclePlan(true, "reset-clear");
    if (reset.proceed && reset.clearSharedCache) rt.cache = null;
    try {
        storage()?.removeItem(LAN_FOLDER_STATUS_STORAGE_KEY);
    } catch { /* 忽略 */ }
}

export function lanFolderStatusStateLabel(state: string): string {
    switch (state) {
        case "idle": return "空闲";
        case "syncing": return "同步中";
        case "scanning": return "扫描中";
        case "paused": return "已暂停";
        case "error": return "错误";
        default: return "未知";
    }
}

export function lanFolderStatusTriggerLabel(trigger: string, preview: boolean): string {
    if (preview) return "预览/计划";
    switch (trigger) {
        case "manual": return "手动同步";
        case "auto": return "自动同步";
        case "live": return "实时同步";
        case "unsynced": return "未同步中心";
        default: return trigger || "同步";
    }
}

export function formatLanFolderStatusBytes(bytes: number): string {
    return formatLanFileSize(bytes);
}

export function formatLanFolderStatusTime(ms: number): string {
    const n = Number(ms) || 0;
    if (n <= 0) return "—";
    try {
        const d = new Date(n);
        const p = (v: number): string => String(v).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    } catch {
        return String(n);
    }
}

/** 本机文件数与字节是否与全局状态不一致（参考 Syncthing Android 5c156a91 folder_local_status）。 */
export function lanFolderStatusLocalDiffers(snap: Partial<LanFolderStatusSnapshot> | null | undefined): boolean {
    if (!snap || snap.hasStats === false) return false;
    return (Number(snap.localFiles) || 0) !== (Number(snap.globalFiles) || 0)
        || (Number(snap.localBytes) || 0) !== (Number(snap.globalBytes) || 0);
}

export function formatLanFolderStatusBrief(snap: LanFolderStatusSnapshot): string {
    if (!snap) return "暂无状态";
    const parts = [
        lanFolderStatusStateLabel(snap.state),
        `本机 ${snap.localFiles} 个/${formatLanFolderStatusBytes(snap.localBytes)}`,
        `全局 ${snap.globalFiles} 个/${formatLanFolderStatusBytes(snap.globalBytes)}`,
        `需处理 ${snap.needTotalItems} 项/${formatLanFolderStatusBytes(snap.needBytes)}${snap.needDeletes ? `（含删除 ${snap.needDeletes}）` : ""}`,
        `已同步 ${snap.inSyncFiles} 个/${formatLanFolderStatusBytes(snap.inSyncBytes)}`,
        `完成度 ${snap.completion}%`,
        `忽略规则 ${snap.ignoreRuleCount} 条`,
    ];
    if (lanFolderStatusLocalDiffers(snap)) {
        parts.push(`本机状态与全局不同（本机 ${snap.localFiles} 个/${formatLanFolderStatusBytes(snap.localBytes)}，全局 ${snap.globalFiles} 个/${formatLanFolderStatusBytes(snap.globalBytes)}）`);
    }
    if (snap.invalidFiles > 0) parts.push(`无效文件 ${snap.invalidFiles} 个`);
    if (snap.conflictCopies > 0) parts.push(`冲突副本 ${snap.conflictCopies} 个`);
    if (snap.receiveOnlyTotalItems > 0) parts.push(`仅拉取未回传 ${snap.receiveOnlyTotalItems} 项`);
    if (snap.pullErrors > 0) parts.push(`失败项 ${snap.pullErrors} 个`);
    if (snap.watchError) parts.push(`监听/健康: ${snap.watchError}`);
    return parts.join(" · ");
}

export interface LanFolderStatusSummary {
    total: number;
    idle: number;
    error: number;
    paused: number;
    withNeed: number;
    withFailed: number;
    withWatchError: number;
    withLocalDiffers: number;
    withConflictCopies: number;
    lastRecordedAt: number;
}

export function summarizeLanFolderStatus(snapshots: LanFolderStatusSnapshot[]): LanFolderStatusSummary {
    const out: LanFolderStatusSummary = {
        total: 0, idle: 0, error: 0, paused: 0, withNeed: 0, withFailed: 0, withWatchError: 0, withLocalDiffers: 0, withConflictCopies: 0, lastRecordedAt: 0,
    };
    for (const snap of snapshots || []) {
        if (!snap) continue;
        out.total++;
        if (snap.state === "idle") out.idle++;
        else if (snap.state === "error") out.error++;
        else if (snap.state === "paused") out.paused++;
        if (snap.needTotalItems > 0) out.withNeed++;
        if (snap.pullErrors > 0) out.withFailed++;
        if (snap.watchError) out.withWatchError++;
        if (lanFolderStatusLocalDiffers(snap)) out.withLocalDiffers++;
        if ((Number(snap.conflictCopies) || 0) > 0) out.withConflictCopies++;
        if (snap.recordedAt > out.lastRecordedAt) out.lastRecordedAt = snap.recordedAt;
    }
    return out;
}

export function formatLanFolderStatusSummaryDetail(summary: LanFolderStatusSummary): string {
    if (!summary || summary.total <= 0) return "暂无状态快照（运行一次计划同步或同步后生成）";
    return `${summary.total} 个任务 · 空闲 ${summary.idle} · 暂停 ${summary.paused} · 错误 ${summary.error}`
        + ` · 有待处理 ${summary.withNeed} · 有失败项 ${summary.withFailed} · 监听/健康异常 ${summary.withWatchError}`
        + ` · 本机与全局不同 ${summary.withLocalDiffers || 0}`
        + ((Number(summary.withConflictCopies) || 0) > 0 ? ` · 有冲突副本 ${summary.withConflictCopies}` : "")
        + ` · 最近记录 ${formatLanFolderStatusTime(summary.lastRecordedAt)}`;
}

export function formatLanFolderStatusReportLines(snapshots: LanFolderStatusSnapshot[]): string[] {
    if (!snapshots.length) return ["  - 暂无文件夹状态快照。"];
    const lines: string[] = [];
    for (const snap of snapshots.slice(0, 50)) {
        lines.push(`  - ${snap.taskName || snap.taskId}: 状态 ${lanFolderStatusStateLabel(snap.state)}（${snap.phase}${snap.preview ? "，预览" : ""}，触发 ${lanFolderStatusTriggerLabel(snap.trigger, snap.preview)}，记录 ${formatLanFolderStatusTime(snap.recordedAt)}，状态变化 ${formatLanFolderStatusTime(snap.stateChanged)}，第 ${snap.revision} 次快照）`);
        if (!snap.hasStats) lines.push("    - 尚无扫描统计（仅记录运行状态）");
        else {
            lines.push(`    - 本机 ${snap.localFiles} 个/${formatLanFolderStatusBytes(snap.localBytes)} · 对端清单 ${snap.remoteFiles} 个/${formatLanFolderStatusBytes(snap.remoteBytes)}`);
            lines.push(`    - 全局 ${snap.globalFiles} 个/${formatLanFolderStatusBytes(snap.globalBytes)} · 已同步 ${snap.inSyncFiles} 个/${formatLanFolderStatusBytes(snap.inSyncBytes)} · 需处理 ${snap.needTotalItems} 项/${formatLanFolderStatusBytes(snap.needBytes)}（文件 ${snap.needFiles} · 删除 ${snap.needDeletes}） · 完成度 ${snap.completion}%`);
            if (lanFolderStatusLocalDiffers(snap)) {
                lines.push(`    - 本机状态与全局不同：本机 ${snap.localFiles} 个/${formatLanFolderStatusBytes(snap.localBytes)}，全局 ${snap.globalFiles} 个/${formatLanFolderStatusBytes(snap.globalBytes)}（参考安卓端本地文件夹状态差异提示）`);
            }
            if (snap.remoteCompletion !== undefined) {
                lines.push(`    - 对端完成度 ${snap.remoteCompletion}% · 对端还需 ${snap.remoteNeedFiles || 0} 个/${formatLanFolderStatusBytes(snap.remoteNeedBytes || 0)}`);
            }
            lines.push(`    - 忽略规则 ${snap.ignoreRuleCount} 条（ignorePatterns=${snap.ignorePatterns}） · 无效文件 ${snap.invalidFiles} 个/${formatLanFolderStatusBytes(snap.invalidBytes)} · 冲突副本 ${snap.conflictCopies} 个 · 仅拉取未回传 ${snap.receiveOnlyChangedFiles} 个/删除 ${snap.receiveOnlyChangedDeletes} 项/${formatLanFolderStatusBytes(snap.receiveOnlyChangedBytes)}`);
        }
        lines.push(`    - 失败项 pullErrors=${snap.pullErrors} · errors=${snap.errors} · 健康 ${snap.healthState || "未检查"}${snap.healthOk ? "（正常）" : ""}${snap.watchError ? ` · 监听/健康异常: ${snap.watchError}` : ""}${snap.error ? ` · 最近错误: ${snap.error}` : ""}${snap.message ? ` · 消息: ${snap.message}` : ""}`);
    }
    return lines;
}