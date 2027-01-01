// 局域网同步持久化统计：参考 Syncthing /rest/stats/device、/rest/stats/folder
// 与 Syncthing Android RestApi 对 /rest/stats/device lastSeen 的本地缓存。
// - 设备统计：最近访问 lastSeen、最近连接会话时长 lastConnectionDurationS（间隔超过 60 秒视为新会话）、
//   累计连接次数、认证通过的请求次数、设备名与地址。
// - 文件夹（任务）统计：最近扫描 lastScan、最近成功同步 lastSync、最近处理的文件 lastFile（含删除标记）、
//   成功次数、失败次数与最近错误。
// 数据保存在 localStorage，使用内存缓存 + 短延迟合并写入，避免每个 HTTP 请求都同步落盘；
// 诊断报告与支持包（stats.json）读取同一份数据。读写的只是统计元数据，不包含令牌或文件内容。

import {lanLocalDeviceId} from "./lan-sync-discovery";

const STORAGE_KEY = "syfe-lan-sync-peer-stats";
export const LAN_PEER_STATS_EVENT = "syfe-lan-sync-peer-stats";
export const LAN_PEER_STATS_MAX_DEVICES = 100;
export const LAN_PEER_STATS_MAX_FOLDERS = 100;
/** 两次访问间隔超过该值视为新的连接会话（参考 Syncthing 连接会话语义）。 */
export const LAN_PEER_STATS_SESSION_GAP_MS = 60_000;
/** 对齐 Go time.Time 零值序列化（Syncthing 未发生时返回 0001-01-01T00:00:00Z）。 */
export const LAN_PEER_STATS_ZERO_TIME = "0001-01-01T00:00:00Z";
const FLUSH_DELAY_MS = 600;

export interface LanDeviceStatsEntry {
    deviceId: string;
    deviceName: string;
    address: string;
    firstSeen: number;
    lastSeen: number;
    /** 当前（或最近一次）连接会话开始时间；会话结束时由 lastSeen - sessionStartedAt 冻结时长。 */
    sessionStartedAt: number;
    /** 已结束会话的时长；活动会话在读取快照时按 now - sessionStartedAt 动态计算。 */
    lastConnectionDurationMs: number;
    connections: number;
    requestCount: number;
}

export interface LanFolderStatsEntry {
    folderId: string;
    folderName: string;
    firstAt: number;
    lastScan: number;
    lastSync: number;
    lastAttempt: number;
    lastDurationMs: number;
    lastFileAt: number;
    lastFileName: string;
    lastFileDeleted: boolean;
    syncCount: number;
    errorCount: number;
    lastError: string;
}

interface LanPeerStatsStore {
    version: 1;
    devices: Record<string, LanDeviceStatsEntry>;
    folders: Record<string, LanFolderStatsEntry>;
}

export interface LanDeviceStatsSnapshot extends LanDeviceStatsEntry {
    lastSeenIso: string;
    lastConnectionDurationS: number;
    active: boolean;
}

export interface LanFolderStatsSnapshot {
    folderId: string;
    folderName: string;
    firstAt: number;
    lastScan: number;
    lastSync: number;
    lastAttempt: number;
    lastDurationMs: number;
    lastFile: {at: number; filename: string; deleted: boolean} | null;
    syncCount: number;
    errorCount: number;
    lastError: string;
}

export interface LanPersistentStatsSummary {
    deviceCount: number;
    activeDevices: number;
    folderCount: number;
    syncedFolders: number;
    errorFolders: number;
    lastDeviceSeen: number;
    lastFolderSync: number;
}

export interface LanDeviceStatsRestEntry {
    lastSeen: string;
    lastConnectionDurationS: number;
    deviceName: string;
    address: string;
    firstSeen: string;
    connections: number;
    requestCount: number;
    active: boolean;
}

export interface LanFolderStatsRestEntry {
    lastScan: string;
    lastSync: string;
    lastAttempt: string;
    lastFile: {at: string; filename: string; deleted: boolean};
    folderName: string;
    syncCount: number;
    errorCount: number;
    lastError: string;
}

export interface LanPersistentStatsRecord {
    generatedAt: string;
    devices: Record<string, LanDeviceStatsRestEntry>;
    folders: Record<string, LanFolderStatsRestEntry>;
}

export interface LanDeviceSeenInput {
    deviceId?: string;
    deviceName?: string;
    address?: string;
}

export interface LanFolderStatsTaskLike {
    id?: string;
    name?: string;
}

export interface LanFolderStatsReportLike {
    pushed?: string[];
    pulled?: string[];
    deletedRemote?: string[];
    deletedLocal?: string[];
    remoteDeleted?: string[];
    autoMerged?: string[];
    conflictCopies?: string[];
    revertedLocal?: string[];
    localAdditions?: string[];
    localDeletions?: string[];
}

export interface LanFolderStatsRunInput {
    startedAt?: number;
    finishedAt?: number;
    phase?: string;
    error?: string;
    trigger?: string;
}

/**
 * 0.6.1112：持久统计缓存、脏标记与延迟落盘定时器的共享运行时生命周期计划。
 * 缓存、脏标记、定时器句柄与共享代次放进全局运行时，热更新后新旧 bundle 合并同一份统计并共用同一延迟落盘定时器；重置/恢复推进代次，旧 bundle 已排队的回调因句柄不匹配或旧代次静默，不会把旧缓存写回覆盖新数据。
 */
export type LanPeerStatsFlushPhase = "init-existing" | "init-new" | "clear-timer" | "schedule-new" | "schedule-existing" | "timer-fire" | "reset";
export interface LanPeerStatsFlushPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    advanceGeneration: boolean;
    clearTimer: boolean;
    scheduleTimer: boolean;
    runFlush: boolean;
    persist: boolean;
    dispatch: boolean;
    clearSlot: boolean;
    resetState: boolean;
}
export function lanPeerStatsFlushLifecyclePlan(
    sharedValid: boolean,
    handleCurrent: boolean,
    generationCurrent: boolean,
    phase: LanPeerStatsFlushPhase,
): LanPeerStatsFlushPlan {
    const off: LanPeerStatsFlushPlan = {proceed: false, reuseShared: false, createShared: false, advanceGeneration: false, clearTimer: false, scheduleTimer: false, runFlush: false, persist: false, dispatch: false, clearSlot: false, resetState: false};
    const known: LanPeerStatsFlushPhase[] = ["init-existing", "init-new", "clear-timer", "schedule-new", "schedule-existing", "timer-fire", "reset"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (phase === "reset") return {...off, proceed: true, advanceGeneration: true, clearTimer: true, resetState: true};
    if (phase === "clear-timer") return sharedValid === true ? {...off, proceed: true, clearTimer: true} : off;
    if (phase === "schedule-new") return sharedValid === true ? {...off, proceed: true, scheduleTimer: true} : off;
    if (phase === "schedule-existing") return off;
    if (sharedValid !== true || handleCurrent !== true || generationCurrent !== true) return off;
    return {...off, proceed: true, clearSlot: true, runFlush: true, persist: true, dispatch: true};
}
export function lanPeerStatsFlushLifecycle1112ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const initOld = lanPeerStatsFlushLifecyclePlan(true, true, true, "init-existing");
    const initOldMissing = lanPeerStatsFlushLifecyclePlan(false, true, true, "init-existing");
    const initNew = lanPeerStatsFlushLifecyclePlan(false, false, false, "init-new");
    const initNewExisting = lanPeerStatsFlushLifecyclePlan(true, true, true, "init-new");
    const scheduleNew = lanPeerStatsFlushLifecyclePlan(true, false, true, "schedule-new");
    const scheduleExisting = lanPeerStatsFlushLifecyclePlan(true, true, true, "schedule-existing");
    const timerLive = lanPeerStatsFlushLifecyclePlan(true, true, true, "timer-fire");
    const timerOldHandle = lanPeerStatsFlushLifecyclePlan(true, false, true, "timer-fire");
    const timerOldGen = lanPeerStatsFlushLifecyclePlan(true, true, false, "timer-fire");
    const clearNow = lanPeerStatsFlushLifecyclePlan(true, true, true, "clear-timer");
    const reset = lanPeerStatsFlushLifecyclePlan(false, false, false, "reset");
    const resetLive = lanPeerStatsFlushLifecyclePlan(true, true, true, "reset");
    const unknown = lanPeerStatsFlushLifecyclePlan(true, true, true, "unknown" as LanPeerStatsFlushPhase);
    const off = (p: LanPeerStatsFlushPlan): boolean => p.proceed === false && p.reuseShared === false && p.createShared === false && p.advanceGeneration === false && p.clearTimer === false && p.scheduleTimer === false && p.runFlush === false && p.persist === false && p.dispatch === false && p.clearSlot === false && p.resetState === false;
    const checks = [
        {name: "初始化发现已有有效共享统计运行时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享统计运行时创建缓存、脏标记与定时器状态", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "无待写定时器且数据脏时允许调度延迟落盘定时器", pass: scheduleNew.proceed === true && scheduleNew.scheduleTimer === true && scheduleNew.runFlush === false && scheduleNew.clearSlot === false},
        {name: "已有待写定时器时重复调度被抑制不重建定时器", pass: off(scheduleExisting)},
        {name: "当前代且句柄匹配的延迟落盘回调清槽并写入与通知", pass: timerLive.proceed === true && timerLive.clearSlot === true && timerLive.runFlush === true && timerLive.persist === true && timerLive.dispatch === true},
        {name: "旧句柄或旧代延迟落盘回调拒绝写入与通知", pass: off(timerOldHandle) && off(timerOldGen)},
        {name: "立即 flush 清理当前定时器而不重建", pass: clearNow.proceed === true && clearNow.clearTimer === true && clearNow.scheduleTimer === false && clearNow.runFlush === false && clearNow.persist === false},
        {name: "重置清理定时器推进代次清空缓存与脏标记，未知阶段全部拒绝", pass: reset.proceed === true && reset.advanceGeneration === true && reset.clearTimer === true && reset.resetState === true && resetLive.advanceGeneration === true && resetLive.clearTimer === true && resetLive.resetState === true && resetLive.runFlush === false && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export interface LanPeerStatsRuntimeState {
    cache: LanPeerStatsStore | null;
    dirty: boolean;
    flushTimer: any;
    generation: number;
}
const lanPeerStatsFallback: LanPeerStatsRuntimeState = {cache: null, dirty: false, flushTimer: null, generation: 0};
export function lanPeerStatsRuntime(): LanPeerStatsRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanPeerStatsRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing && typeof existing.dirty === "boolean"
            && "flushTimer" in existing && typeof existing.generation === "number" && Number.isFinite(existing.generation));
        const init = lanPeerStatsFlushLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanPeerStatsRuntimeState;
        if (init.createShared) {
            const created: LanPeerStatsRuntimeState = {cache: null, dirty: false, flushTimer: null, generation: 0};
            g.__syfeLanPeerStatsRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanPeerStatsFallback;
}

function emptyStore(): LanPeerStatsStore {
    return {version: 1, devices: {}, folders: {}};
}

function storage(): Storage | null {
    try {
        return typeof localStorage !== "undefined" ? localStorage : null;
    } catch {
        return null;
    }
}

function nonNegative(value: unknown, fallback = 0): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
}

function nonNegativeInt(value: unknown, fallback = 0): number {
    return Math.max(0, Math.floor(nonNegative(value, fallback)));
}

function sanitizeStore(raw: any): LanPeerStatsStore {
    const out = emptyStore();
    const rawDevices = raw && typeof raw.devices === "object" && raw.devices ? raw.devices as Record<string, any> : {};
    for (const [key, value] of Object.entries(rawDevices)) {
        if (!value || typeof value !== "object") continue;
        const deviceId = String(value.deviceId || (key.startsWith("dev:") ? key.slice(4) : "")).trim();
        const deviceName = String(value.deviceName || "").trim();
        if (!deviceId && !deviceName) continue;
        const firstSeen = nonNegative(value.firstSeen);
        const lastSeen = Math.max(firstSeen, nonNegative(value.lastSeen, firstSeen));
        if (!lastSeen) continue;
        const sessionStartedAt = Math.min(lastSeen, Math.max(firstSeen, nonNegative(value.sessionStartedAt, lastSeen)));
        const storeKey = key || (deviceId ? `dev:${deviceId}` : `name:${deviceName}`);
        out.devices[storeKey] = {
            deviceId,
            deviceName: deviceName || deviceId,
            address: String(value.address || "").trim(),
            firstSeen,
            lastSeen,
            sessionStartedAt,
            lastConnectionDurationMs: Math.max(0, nonNegative(value.lastConnectionDurationMs)),
            connections: Math.max(1, nonNegativeInt(value.connections, 1)),
            requestCount: nonNegativeInt(value.requestCount),
        };
    }
    const rawFolders = raw && typeof raw.folders === "object" && raw.folders ? raw.folders as Record<string, any> : {};
    for (const [key, value] of Object.entries(rawFolders)) {
        if (!value || typeof value !== "object") continue;
        const folderId = String(value.folderId || key).trim();
        if (!folderId) continue;
        const firstAt = nonNegative(value.firstAt);
        const rawScan = nonNegative(value.lastScan);
        const rawSync = nonNegative(value.lastSync);
        const lastScan = rawScan > 0 ? Math.max(firstAt, rawScan) : 0;
        const lastSync = rawSync > 0 ? Math.max(firstAt, rawSync) : 0;
        const lastAttempt = Math.max(firstAt, lastScan, lastSync, nonNegative(value.lastAttempt));
        const lastFileName = String(value.lastFileName || "").trim();
        const lastFileAt = lastFileName ? Math.max(firstAt, nonNegative(value.lastFileAt)) : 0;
        out.folders[folderId] = {
            folderId,
            folderName: String(value.folderName || folderId).trim() || folderId,
            firstAt,
            lastScan,
            lastSync,
            lastAttempt,
            lastDurationMs: nonNegative(value.lastDurationMs),
            lastFileAt,
            lastFileName,
            lastFileDeleted: lastFileName ? value.lastFileDeleted === true : false,
            syncCount: nonNegativeInt(value.syncCount),
            errorCount: nonNegativeInt(value.errorCount),
            lastError: String(value.lastError || "").trim().slice(0, 300),
        };
    }
    pruneDevices(out);
    pruneFolders(out);
    return out;
}

function pruneDevices(store: LanPeerStatsStore): void {
    const keys = Object.keys(store.devices);
    if (keys.length <= LAN_PEER_STATS_MAX_DEVICES) return;
    keys.sort((a, b) => store.devices[b].lastSeen - store.devices[a].lastSeen);
    for (const key of keys.slice(LAN_PEER_STATS_MAX_DEVICES)) delete store.devices[key];
}

function folderSortAt(entry: LanFolderStatsEntry): number {
    return Math.max(entry.lastAttempt, entry.lastSync, entry.lastScan);
}

function pruneFolders(store: LanPeerStatsStore): void {
    const keys = Object.keys(store.folders);
    if (keys.length <= LAN_PEER_STATS_MAX_FOLDERS) return;
    keys.sort((a, b) => folderSortAt(store.folders[b]) - folderSortAt(store.folders[a]));
    for (const key of keys.slice(LAN_PEER_STATS_MAX_FOLDERS)) delete store.folders[key];
}

function getStore(): LanPeerStatsStore {
    const rt = lanPeerStatsRuntime();
    if (rt.cache) return rt.cache;
    let parsed: any = null;
    try {
        const text = storage()?.getItem(STORAGE_KEY) || "";
        if (text) parsed = JSON.parse(text);
    } catch {
        parsed = null;
    }
    rt.cache = sanitizeStore(parsed);
    return rt.cache;
}

function dispatchStatsChanged(): void {
    try {
        if (typeof window !== "undefined" && typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent(LAN_PEER_STATS_EVENT));
        }
    } catch { /* 事件派发失败不影响统计 */ }
}

function clearFlushTimer(): void {
    const rt = lanPeerStatsRuntime();
    const plan = lanPeerStatsFlushLifecyclePlan(true, true, true, "clear-timer");
    if (!plan.proceed || !plan.clearTimer) return;
    if (rt.flushTimer !== null && rt.flushTimer !== undefined) {
        try { clearTimeout(rt.flushTimer); } catch { /* 忽略 */ }
    }
    rt.flushTimer = null;
}

function writePersistedNow(dispatch: boolean): void {
    const rt = lanPeerStatsRuntime();
    if (!rt.cache) return;
    rt.dirty = false;
    try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify(rt.cache));
    } catch { /* 存储不可用或配额不足时保留内存统计 */ }
    if (dispatch) dispatchStatsChanged();
}

function scheduleFlush(): void {
    const rt = lanPeerStatsRuntime();
    rt.dirty = true;
    if (rt.flushTimer !== null && rt.flushTimer !== undefined) {
        const existingPlan = lanPeerStatsFlushLifecyclePlan(true, true, true, "schedule-existing");
        if (!existingPlan.scheduleTimer) return;
    }
    const schedulePlan = lanPeerStatsFlushLifecyclePlan(true, true, true, "schedule-new");
    if (!schedulePlan.proceed || !schedulePlan.scheduleTimer) return;
    const gen = rt.generation;
    let flushHandle: any = null;
    flushHandle = setTimeout(() => {
        const crt = lanPeerStatsRuntime();
        const firePlan = lanPeerStatsFlushLifecyclePlan(true, crt.flushTimer === flushHandle, crt.generation === gen, "timer-fire");
        if (!firePlan.proceed || !firePlan.runFlush) return;
        if (firePlan.clearSlot && crt.flushTimer === flushHandle) crt.flushTimer = null;
        if (crt.dirty && firePlan.persist) writePersistedNow(firePlan.dispatch);
    }, FLUSH_DELAY_MS);
    rt.flushTimer = flushHandle;
}

/** 立即把合并中的设备/文件夹统计写入 localStorage 并通知界面刷新。 */
export function flushLanPersistentStats(): void {
    clearFlushTimer();
    const rt = lanPeerStatsRuntime();
    if (!rt.cache || !rt.dirty) return;
    writePersistedNow(true);
}

function normalizeTime(value: unknown, fallback: number): number {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
    return fallback;
}

function toIso(ms: number): string {
    return ms > 0 ? new Date(ms).toISOString() : LAN_PEER_STATS_ZERO_TIME;
}

/**
 * 记录一次认证通过或客户端成功访问的对端设备活动（参考 Syncthing /rest/stats/device）。
 * 同一设备 60 秒内的连续访问属于同一连接会话；超过 60 秒后再次访问会冻结上一会话时长并开启新会话。
 * 返回是否记录（无 deviceId 且无 deviceName 的普通端口扫描不记录）。
 */
export function recordLanDeviceSeen(input: LanDeviceSeenInput, at = Date.now()): boolean {
    const deviceId = String(input?.deviceId || "").trim();
    const deviceName = String(input?.deviceName || "").trim();
    const address = String(input?.address || "").trim();
    // 0.6.823：参考 Syncthing 9cdff0487：不为本机自身登记设备连接统计（大小写不敏感，避免本机回环请求制造自身记录）。
    if (deviceId) {
        const localId = String(lanLocalDeviceId() || "").trim().toLowerCase();
        if (localId && deviceId.toLowerCase() === localId) return false;
    }
    if (!deviceId && !deviceName) return false;
    const key = deviceId ? `dev:${deviceId}` : `name:${deviceName}`;
    const now = normalizeTime(at, Date.now());
    const store = getStore();
    let entry = store.devices[key];
    if (!entry && deviceId && deviceName) {
        // 早期只有名称的记录在拿到设备 ID 后合并，避免同设备出现两条统计
        const legacyKey = Object.keys(store.devices).find(k => !store.devices[k].deviceId && store.devices[k].deviceName === deviceName);
        if (legacyKey) {
            entry = store.devices[legacyKey];
            delete store.devices[legacyKey];
            store.devices[key] = entry;
        }
    }
    if (!entry) {
        entry = {
            deviceId,
            deviceName: deviceName || deviceId,
            address,
            firstSeen: now,
            lastSeen: now,
            sessionStartedAt: now,
            lastConnectionDurationMs: 0,
            connections: 1,
            requestCount: 0,
        };
        store.devices[key] = entry;
    } else {
        if (now > entry.lastSeen) {
            if (now - entry.lastSeen > LAN_PEER_STATS_SESSION_GAP_MS) {
                entry.lastConnectionDurationMs = Math.max(0, entry.lastSeen - entry.sessionStartedAt);
                entry.sessionStartedAt = now;
                entry.connections += 1;
            }
            entry.lastSeen = now;
        }
        if (deviceId) entry.deviceId = deviceId;
        if (deviceName) entry.deviceName = deviceName;
        if (address) entry.address = address;
    }
    entry.requestCount += 1;
    pruneDevices(store);
    scheduleFlush();
    return true;
}

/** 预览（计划同步）也属于一次扫描：只更新任务的最近扫描时间，不计入同步次数。 */
export function recordLanFolderScan(task: LanFolderStatsTaskLike, at = Date.now()): boolean {
    const folderId = String(task?.id || "").trim();
    if (!folderId) return false;
    const now = normalizeTime(at, Date.now());
    const name = String(task?.name || "").trim();
    const store = getStore();
    let entry = store.folders[folderId];
    if (!entry) {
        entry = {
            folderId,
            folderName: name || folderId,
            firstAt: now,
            lastScan: now,
            lastSync: 0,
            lastAttempt: now,
            lastDurationMs: 0,
            lastFileAt: 0,
            lastFileName: "",
            lastFileDeleted: false,
            syncCount: 0,
            errorCount: 0,
            lastError: "",
        };
        store.folders[folderId] = entry;
    } else {
        if (name) entry.folderName = name;
        entry.lastScan = Math.max(entry.lastScan, now);
        entry.lastAttempt = Math.max(entry.lastAttempt, entry.lastScan, now);
    }
    pruneFolders(store);
    scheduleFlush();
    return true;
}

function latestReportFile(report?: LanFolderStatsReportLike | null): {filename: string; deleted: boolean} | null {
    if (!report) return null;
    const sources: Array<{paths?: string[]; deleted: boolean}> = [
        {paths: report.pulled, deleted: false},
        {paths: report.deletedLocal, deleted: true},
        {paths: report.pushed, deleted: false},
        {paths: report.deletedRemote, deleted: true},
        {paths: report.remoteDeleted, deleted: true},
        {paths: report.autoMerged, deleted: false},
        {paths: report.conflictCopies, deleted: false},
        {paths: report.revertedLocal, deleted: false},
        {paths: report.localAdditions, deleted: false},
        {paths: report.localDeletions, deleted: true},
    ];
    for (const source of sources) {
        const paths = Array.isArray(source.paths)
            ? source.paths.filter(p => typeof p === "string" && p.trim())
            : [];
        if (paths.length) {
            return {filename: paths[paths.length - 1].trim(), deleted: source.deleted};
        }
    }
    return null;
}

/**
 * 在每轮非预览同步结束后更新任务（文件夹）统计（参考 Syncthing /rest/stats/folder）：
 * - 完成：更新 lastScan / lastSync / 成功次数 / 最近处理的文件（优先本机拉取，其次本机删除、推送等）；
 * - 失败：累计失败次数与最近错误，仍记录本轮已处理的文件（若有）；
 * - 取消/暂停：只更新最近尝试与耗时。
 */
export function recordLanFolderStatsFromReport(
    task: LanFolderStatsTaskLike,
    report: LanFolderStatsReportLike | null | undefined,
    input: LanFolderStatsRunInput = {},
): boolean {
    const folderId = String(task?.id || "").trim();
    if (!folderId) return false;
    const finishedAt = normalizeTime(input.finishedAt, Date.now());
    const startedAt = Math.min(finishedAt, normalizeTime(input.startedAt, finishedAt));
    const phase = String(input.phase || "done").trim() || "done";
    const name = String(task?.name || "").trim();
    const store = getStore();
    let entry = store.folders[folderId];
    if (!entry) {
        entry = {
            folderId,
            folderName: name || folderId,
            firstAt: startedAt,
            lastScan: 0,
            lastSync: 0,
            lastAttempt: finishedAt,
            lastDurationMs: Math.max(0, finishedAt - startedAt),
            lastFileAt: 0,
            lastFileName: "",
            lastFileDeleted: false,
            syncCount: 0,
            errorCount: 0,
            lastError: "",
        };
        store.folders[folderId] = entry;
    } else if (name) {
        entry.folderName = name;
    }
    if (startedAt > 0 && !entry.firstAt) entry.firstAt = startedAt;
    entry.lastAttempt = Math.max(entry.lastAttempt, finishedAt);
    entry.lastDurationMs = Math.max(0, finishedAt - startedAt);
    const file = latestReportFile(report);
    if (phase === "done") {
        entry.lastScan = Math.max(entry.lastScan, finishedAt);
        entry.lastSync = Math.max(entry.lastSync, finishedAt);
        entry.syncCount += 1;
        entry.lastError = "";
        if (file) {
            entry.lastFileAt = Math.max(entry.lastFileAt, finishedAt);
            entry.lastFileName = file.filename;
            entry.lastFileDeleted = file.deleted;
        }
    } else if (phase === "error") {
        entry.errorCount += 1;
        entry.lastError = String(input.error || "同步失败").trim().slice(0, 300) || "同步失败";
        if (file) {
            entry.lastFileAt = Math.max(entry.lastFileAt, finishedAt);
            entry.lastFileName = file.filename;
            entry.lastFileDeleted = file.deleted;
        }
    }
    pruneFolders(store);
    scheduleFlush();
    return true;
}

export function getLanDeviceStatsSnapshot(now = Date.now()): LanDeviceStatsSnapshot[] {
    const store = getStore();
    const current = normalizeTime(now, Date.now());
    return Object.values(store.devices)
        .map(entry => {
            const active = current >= entry.lastSeen && current - entry.lastSeen <= LAN_PEER_STATS_SESSION_GAP_MS;
            const durationMs = active
                ? Math.max(0, current - entry.sessionStartedAt)
                : Math.max(0, entry.lastSeen - entry.sessionStartedAt);
            return {
                ...entry,
                lastConnectionDurationMs: durationMs,
                lastConnectionDurationS: Math.round(durationMs) / 1000,
                lastSeenIso: toIso(entry.lastSeen),
                active,
            };
        })
        .sort((a, b) => b.lastSeen - a.lastSeen);
}

export function getLanFolderStatsSnapshot(): LanFolderStatsSnapshot[] {
    const store = getStore();
    return Object.values(store.folders)
        .map(entry => ({
            folderId: entry.folderId,
            folderName: entry.folderName,
            firstAt: entry.firstAt,
            lastScan: entry.lastScan,
            lastSync: entry.lastSync,
            lastAttempt: entry.lastAttempt,
            lastDurationMs: entry.lastDurationMs,
            lastFile: entry.lastFileName
                ? {at: entry.lastFileAt, filename: entry.lastFileName, deleted: entry.lastFileDeleted}
                : null,
            syncCount: entry.syncCount,
            errorCount: entry.errorCount,
            lastError: entry.lastError,
        }))
        .sort((a, b) => Math.max(b.lastAttempt, b.lastSync, b.lastScan) - Math.max(a.lastAttempt, a.lastSync, a.lastScan));
}

export function getLanFolderStatsForTask(folderId: string): LanFolderStatsSnapshot | undefined {
    const id = String(folderId || "").trim();
    if (!id) return undefined;
    return getLanFolderStatsSnapshot().find(entry => entry.folderId === id);
}

export function getLanDeviceStatsForDevice(deviceId: string, now = Date.now()): LanDeviceStatsSnapshot | undefined {
    const id = String(deviceId || "").trim();
    if (!id) return undefined;
    const all = getLanDeviceStatsSnapshot(now);
    return all.find(entry => entry.deviceId === id)
        || all.find(entry => entry.deviceName === id)
        || undefined;
}

export function summarizeLanPersistentStats(now = Date.now()): LanPersistentStatsSummary {
    const devices = getLanDeviceStatsSnapshot(now);
    const folders = getLanFolderStatsSnapshot();
    return {
        deviceCount: devices.length,
        activeDevices: devices.filter(d => d.active).length,
        folderCount: folders.length,
        syncedFolders: folders.filter(f => f.syncCount > 0).length,
        errorFolders: folders.filter(f => f.errorCount > 0).length,
        lastDeviceSeen: devices.reduce((max, d) => Math.max(max, d.lastSeen), 0),
        lastFolderSync: folders.reduce((max, f) => Math.max(max, f.lastSync), 0),
    };
}

/** 机器可读统计（对齐 Syncthing /rest/stats/device 与 /rest/stats/folder 的字段结构，并附带设备名/地址/请求数等扩展字段）。 */
export function buildLanPersistentStatsRecord(now = Date.now()): LanPersistentStatsRecord {
    const current = normalizeTime(now, Date.now());
    const devices: Record<string, LanDeviceStatsRestEntry> = {};
    for (const entry of getLanDeviceStatsSnapshot(current)) {
        const key = entry.deviceId || `name:${entry.deviceName}`;
        devices[key] = {
            lastSeen: toIso(entry.lastSeen),
            lastConnectionDurationS: entry.lastConnectionDurationS,
            deviceName: entry.deviceName,
            address: entry.address,
            firstSeen: toIso(entry.firstSeen),
            connections: entry.connections,
            requestCount: entry.requestCount,
            active: entry.active,
        };
    }
    const folders: Record<string, LanFolderStatsRestEntry> = {};
    for (const entry of getLanFolderStatsSnapshot()) {
        folders[entry.folderId] = {
            lastScan: toIso(entry.lastScan),
            lastSync: toIso(entry.lastSync),
            lastAttempt: toIso(entry.lastAttempt),
            lastFile: entry.lastFile
                ? {at: toIso(entry.lastFile.at), filename: entry.lastFile.filename, deleted: entry.lastFile.deleted}
                : {at: LAN_PEER_STATS_ZERO_TIME, filename: "", deleted: false},
            folderName: entry.folderName,
            syncCount: entry.syncCount,
            errorCount: entry.errorCount,
            lastError: entry.lastError,
        };
    }
    return {generatedAt: toIso(current), devices, folders};
}

// ===== 展示格式化 =====

export function formatLanPeerDuration(ms: number): string {
    const total = Math.max(0, Math.round(Number(ms) || 0));
    if (total <= 0) return "0 秒";
    const sec = total / 1000;
    if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} 秒`;
    const totalSec = Math.round(sec);
    const min = Math.floor(totalSec / 60);
    const rem = totalSec % 60;
    if (min < 60) return rem ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
    const hours = Math.floor(min / 60);
    const mins = min % 60;
    return mins ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
}

export function formatLanStatsAgo(ms: number, now = Date.now()): string {
    if (!ms) return "从未";
    const diff = Math.max(0, now - ms);
    if (diff < 5000) return "刚刚";
    if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function formatLanStatsTime(ms: number, exactTimes = false, now = Date.now()): string {
    if (!ms) return "从未";
    return exactTimes ? new Date(ms).toLocaleString() : formatLanStatsAgo(ms, now);
}

function baseNameOf(path: string): string {
    const parts = String(path || "").split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : String(path || "");
}

export function formatLanStatsSummaryDetail(summary: LanPersistentStatsSummary, now = Date.now()): string {
    const parts = [
        `设备 ${summary.deviceCount} 台（活跃 ${summary.activeDevices} 台）`,
        `任务 ${summary.folderCount} 个（成功 ${summary.syncedFolders} 个${summary.errorFolders ? `，有失败记录 ${summary.errorFolders} 个` : ""}）`,
        `最近设备访问 ${formatLanStatsTime(summary.lastDeviceSeen, false, now)}`,
        `最近任务同步 ${formatLanStatsTime(summary.lastFolderSync, false, now)}`,
    ];
    return parts.join(" · ");
}

export function formatLanDeviceStatsBrief(entry: LanDeviceStatsSnapshot | undefined | null, opts: {now?: number; exactTimes?: boolean} = {}): string {
    if (!entry) return "";
    const now = opts.now ?? Date.now();
    const parts = [`最近访问 ${formatLanStatsTime(entry.lastSeen, opts.exactTimes === true, now)}`];
    if (entry.active) parts.push(`当前连接 ${formatLanPeerDuration(entry.lastConnectionDurationMs)}`);
    else if (entry.lastConnectionDurationMs > 0) parts.push(`上次连接 ${formatLanPeerDuration(entry.lastConnectionDurationMs)}`);
    parts.push(`请求 ${entry.requestCount} 次`);
    return parts.join(" · ");
}

export function formatLanDeviceStatsLine(entry: LanDeviceStatsSnapshot, exactTimes = true, now = Date.now()): string {
    const label = entry.deviceName && entry.deviceName !== entry.deviceId
        ? `${entry.deviceName}（${entry.deviceId || "无设备 ID"}）`
        : (entry.deviceName || entry.deviceId || "未知设备");
    const parts = [`最近访问 ${formatLanStatsTime(entry.lastSeen, exactTimes, now)}`];
    parts.push(entry.active
        ? `当前连接 ${formatLanPeerDuration(entry.lastConnectionDurationMs)}`
        : `上次连接 ${formatLanPeerDuration(entry.lastConnectionDurationMs)}`);
    parts.push(`累计连接 ${entry.connections} 次`);
    parts.push(`请求 ${entry.requestCount} 次`);
    if (entry.address) parts.push(`地址 ${entry.address}`);
    return `${label}: ${parts.join(" · ")}`;
}

export function formatLanFolderStatsBrief(entry: LanFolderStatsSnapshot | undefined | null, opts: {now?: number; exactTimes?: boolean} = {}): string {
    if (!entry) return "尚未扫描/同步";
    const now = opts.now ?? Date.now();
    const exact = opts.exactTimes === true;
    const parts: string[] = [];
    parts.push(entry.lastScan ? `扫描 ${formatLanStatsTime(entry.lastScan, exact, now)}` : "未扫描");
    if (entry.lastSync) parts.push(`同步 ${formatLanStatsTime(entry.lastSync, exact, now)}`);
    if (entry.lastFile?.filename) parts.push(`文件 ${baseNameOf(entry.lastFile.filename)}${entry.lastFile.deleted ? "（删）" : ""}`);
    if (entry.errorCount > 0) parts.push(`失败 ${entry.errorCount} 次`);
    return parts.join(" · ");
}

export function formatLanFolderStatsLine(entry: LanFolderStatsSnapshot, exactTimes = true, now = Date.now()): string {
    const label = entry.folderName && entry.folderName !== entry.folderId
        ? `${entry.folderName}（${entry.folderId}）`
        : entry.folderId;
    const parts: string[] = [
        `最近扫描 ${formatLanStatsTime(entry.lastScan, exactTimes, now)}`,
        `最近同步 ${formatLanStatsTime(entry.lastSync, exactTimes, now)}`,
    ];
    if (entry.lastFile?.filename) {
        parts.push(`最近文件 ${entry.lastFile.filename}${entry.lastFile.deleted ? "（已删除）" : ""}（${formatLanStatsTime(entry.lastFile.at, exactTimes, now)}）`);
    } else {
        parts.push("最近文件 无");
    }
    parts.push(`成功 ${entry.syncCount} 次`);
    if (entry.errorCount > 0) {
        parts.push(`失败 ${entry.errorCount} 次`);
        if (entry.lastError) parts.push(`最近错误 ${entry.lastError}`);
    }
    return `${label}: ${parts.join(" · ")}`;
}

export function formatLanDeviceStatsReportLines(devices: LanDeviceStatsSnapshot[], exactTimes = true, limit = 20, now = Date.now()): string[] {
    const lines: string[] = [`- 设备(${devices.length} 台):`];
    if (!devices.length) {
        lines.push("  - 暂无设备访问记录。");
        return lines;
    }
    const max = Math.max(1, Math.floor(limit));
    for (const entry of devices.slice(0, max)) lines.push(`  - ${formatLanDeviceStatsLine(entry, exactTimes, now)}`);
    if (devices.length > max) lines.push(`  - 其余 ${devices.length - max} 台设备见支持包 stats.json`);
    return lines;
}

export function formatLanFolderStatsReportLines(folders: LanFolderStatsSnapshot[], exactTimes = true, limit = 20, now = Date.now()): string[] {
    const lines: string[] = [`- 任务（文件夹）(${folders.length} 个):`];
    if (!folders.length) {
        lines.push("  - 暂无任务同步统计。");
        return lines;
    }
    const max = Math.max(1, Math.floor(limit));
    for (const entry of folders.slice(0, max)) lines.push(`  - ${formatLanFolderStatsLine(entry, exactTimes, now)}`);
    if (folders.length > max) lines.push(`  - 其余 ${folders.length - max} 个任务见支持包 stats.json`);
    return lines;
}

// ===== 测试辅助 =====

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

export function getLanPeerStatsStoreForTest(): LanPeerStatsStore {
    return cloneStore(getStore());
}

export function restoreLanPersistentStatsForTest(raw: any): void {
    const rt = lanPeerStatsRuntime();
    const resetPlan = lanPeerStatsFlushLifecyclePlan(true, true, true, "reset");
    if (resetPlan.clearTimer && rt.flushTimer !== null && rt.flushTimer !== undefined) {
        try { clearTimeout(rt.flushTimer); } catch { /* 忽略 */ }
        rt.flushTimer = null;
    }
    if (resetPlan.advanceGeneration) rt.generation++;
    rt.cache = sanitizeStore(raw);
    rt.dirty = false;
    writePersistedNow(true);
}

export function resetLanPersistentStatsForTest(): void {
    const rt = lanPeerStatsRuntime();
    const resetPlan = lanPeerStatsFlushLifecyclePlan(true, true, true, "reset");
    if (resetPlan.clearTimer && rt.flushTimer !== null && rt.flushTimer !== undefined) {
        try { clearTimeout(rt.flushTimer); } catch { /* 忽略 */ }
        rt.flushTimer = null;
    }
    if (resetPlan.advanceGeneration) rt.generation++;
    if (resetPlan.resetState) {
        rt.cache = emptyStore();
        rt.dirty = false;
    }
    try { storage()?.removeItem(STORAGE_KEY); } catch { /* 忽略 */ }
    dispatchStatsChanged();
}

/** 测试用：0.6.823 参考 Syncthing 9cdff0487 设备统计不为本机自身登记连接记录。 */
export function lanSelfStatsSkip0823ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const prev = getLanPeerStatsStoreForTest();
    try {
        resetLanPersistentStatsForTest();
        const selfId = lanLocalDeviceId();
        const selfRecorded = recordLanDeviceSeen({deviceId: selfId, deviceName: "本机", address: "127.0.0.1"}, 1000000);
        rec("self_device_id_rejected", selfRecorded === false, {selfId, selfRecorded});
        let snap = getLanDeviceStatsSnapshot(1000000);
        rec("self_not_persisted", !snap.some(d => String(d.deviceId || "").toLowerCase() === selfId.toLowerCase()), snap);
        rec("self_name_fallback_not_created", !snap.some(d => d.deviceName === "本机"), snap);
        const otherRecorded = recordLanDeviceSeen({deviceId: "dev-other-0823", deviceName: "手机", address: "192.168.1.9"}, 1000000);
        rec("other_device_accepted", otherRecorded === true);
        snap = getLanDeviceStatsSnapshot(1000000);
        rec("other_listed", snap.length === 1 && snap[0].deviceId === "dev-other-0823", snap);
        rec("other_request_count", snap.length === 1 && snap[0].requestCount === 1, snap);
        const upperRecorded = recordLanDeviceSeen({deviceId: selfId.toUpperCase(), deviceName: "本机大写"}, 1001000);
        rec("self_id_case_insensitive_rejected", upperRecorded === false);
        snap = getLanDeviceStatsSnapshot(1001000);
        rec("uppercase_self_not_persisted", snap.length === 1 && snap[0].deviceId === "dev-other-0823", snap);
        const nameOnly = recordLanDeviceSeen({deviceName: "仅名称设备"}, 1002000);
        rec("name_only_still_accepted", nameOnly === true);
        const emptyRejected = recordLanDeviceSeen({}, 1003000) === false;
        rec("empty_identity_rejected", emptyRejected);
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    } finally {
        try { restoreLanPersistentStatsForTest(prev); } catch { /* 忽略 */ }
    }
    return {ok: checks.length === 10 && checks.every(c => c.ok), checks};
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    try {
        window.addEventListener("beforeunload", () => {
            flushLanPersistentStats();
        });
    } catch { /* 忽略 */ }
}