// 局域网同步删除墓碑。
//
// 对端离线时被删除的文件，如果只靠基线，离线设备重新上线后可能把旧文件
// 当成「本地新增」再推回来。墓碑记录「某任务某路径在什么时候被删除」，
// 在保留期内拒绝旧内容复活；用户在删除后重新创建同名文件（mtime 更新）时，
// 墓碑自动失效，不会阻止正常编辑。
//
// 保留期参考 Syncthing DBDeleteRetentionInterval（7a76685d7：默认由 6 个月
// 提高到 15 个月 = 10920 小时 = 455 天；正数最短 24 小时；0 或负数表示永不过期）。
import type {Plugin} from "siyuan";
import {loadLocalStateTextMigrated, saveLocalStateJson} from "../utils/local-state";

export const LAN_TOMBSTONES_STORE = "lan-sync-tombstones.json";
/** 参考 Syncthing 7a76685d7：默认保留 15 个月（10920 小时 = 455 天）。 */
export const LAN_TOMBSTONE_DEFAULT_RETENTION_DAYS = 455;
/** 正数保留期下限 24 小时（1 天）；小于等于 0 表示永久保留。 */
export const LAN_TOMBSTONE_MIN_RETENTION_DAYS = 1;
export const LAN_TOMBSTONE_DEFAULT_TTL_MS = LAN_TOMBSTONE_DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/** 兼容旧引用：未配置时使用的默认 TTL（不再固定为 30 天）。 */
export const LAN_TOMBSTONE_TTL_MS = LAN_TOMBSTONE_DEFAULT_TTL_MS;
const STORE_VERSION = 1;
const MAX_PER_TASK = 5000;

interface StoredTombstone {
    deletedAt: number;
    by?: string;
}

interface TombstoneStore {
    version: number;
    /** taskId → 相对路径 → 删除时间 */
    tasks: Record<string, Record<string, StoredTombstone>>;
}

let cache: TombstoneStore | null = null;
let loadPromise: Promise<TombstoneStore> | null = null;
let storeEpoch = 0;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savePlugin: Plugin | null = null;
let saveChain: Promise<void> = Promise.resolve();

/** 0.6.1069：删除墓碑异步加载单飞与清空代次门控。首次加载并发调用复用同一 Promise，避免各自构造独立存储导致后写覆盖先写；清空墓碑时递增存储代次、取消防抖保存定时器并立即重置缓存，在途磁盘加载返回后若代次已变或缓存已被建立则不得覆盖当前缓存；加载 finally 仅在仍持有 loadPromise 所有权时清空。 */
export type LanTombstoneAsyncPhase = "load-begin" | "load-commit" | "load-finish" | "clear-begin" | "clear-write";
export interface LanTombstoneAsyncPlan {
    proceed: boolean;
    useCache: boolean;
    joinPending: boolean;
    readDisk: boolean;
    commitCache: boolean;
    clearPendingOwner: boolean;
    invalidateLoad: boolean;
    clearTimer: boolean;
    resetCache: boolean;
    writeEmpty: boolean;
}
export function lanTombstoneAsyncPlan(cached: boolean, loading: boolean, current: boolean, phase: LanTombstoneAsyncPhase): LanTombstoneAsyncPlan {
    const off: LanTombstoneAsyncPlan = {proceed: false, useCache: false, joinPending: false, readDisk: false, commitCache: false, clearPendingOwner: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: false};
    const known: LanTombstoneAsyncPhase[] = ["load-begin", "load-commit", "load-finish", "clear-begin", "clear-write"];
    if (!known.includes(phase)) return off;
    if (phase === "load-begin") {
        if (cached === true) return {proceed: false, useCache: true, joinPending: false, readDisk: false, commitCache: false, clearPendingOwner: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: false};
        if (loading === true) return {proceed: false, useCache: false, joinPending: true, readDisk: false, commitCache: false, clearPendingOwner: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: false};
        return {proceed: true, useCache: false, joinPending: false, readDisk: true, commitCache: false, clearPendingOwner: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: false};
    }
    if (phase === "load-commit") {
        return current === true ? {proceed: true, useCache: false, joinPending: false, readDisk: false, commitCache: true, clearPendingOwner: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: false} : off;
    }
    if (phase === "load-finish") {
        return current === true ? {proceed: true, useCache: false, joinPending: false, readDisk: false, commitCache: false, clearPendingOwner: true, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: false} : off;
    }
    if (phase === "clear-begin") {
        return {proceed: true, useCache: false, joinPending: false, readDisk: false, commitCache: false, clearPendingOwner: false, invalidateLoad: true, clearTimer: true, resetCache: true, writeEmpty: false};
    }
    return current === true ? {proceed: true, useCache: false, joinPending: false, readDisk: false, commitCache: false, clearPendingOwner: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeEmpty: true} : off;
}

/** 测试用：0.6.1069 删除墓碑异步加载单飞与清空代次门控（8 项）。 */
export function lanTombstoneAsyncLifecycle1069ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const hit = lanTombstoneAsyncPlan(true, false, false, "load-begin");
    const join = lanTombstoneAsyncPlan(false, true, false, "load-begin");
    const fresh = lanTombstoneAsyncPlan(false, false, false, "load-begin");
    const commit = lanTombstoneAsyncPlan(false, false, true, "load-commit");
    const stale = lanTombstoneAsyncPlan(false, false, false, "load-commit");
    const finOwn = lanTombstoneAsyncPlan(false, false, true, "load-finish");
    const finOld = lanTombstoneAsyncPlan(false, false, false, "load-finish");
    const clearBegin = lanTombstoneAsyncPlan(true, true, false, "clear-begin");
    const clearWrite = lanTombstoneAsyncPlan(false, false, true, "clear-write");
    const clearStale = lanTombstoneAsyncPlan(false, false, false, "clear-write");
    const unknown = lanTombstoneAsyncPlan(false, false, true, "unknown" as LanTombstoneAsyncPhase);
    const off = (p: LanTombstoneAsyncPlan): boolean => !p.proceed && !p.useCache && !p.joinPending && !p.readDisk && !p.commitCache && !p.clearPendingOwner && !p.invalidateLoad && !p.clearTimer && !p.resetCache && !p.writeEmpty;
    const checks = [
        {name: "已有墓碑缓存时直接复用不再读盘也不发起新加载", pass: hit.useCache === true && hit.readDisk === false && hit.proceed === false && hit.joinPending === false},
        {name: "首次加载在途时并发调用加入同一加载 Promise 不重复读盘", pass: join.joinPending === true && join.readDisk === false && join.proceed === false && join.useCache === false},
        {name: "无缓存且无在途加载时允许读取磁盘建立墓碑存储", pass: fresh.proceed === true && fresh.readDisk === true && fresh.useCache === false && fresh.joinPending === false},
        {name: "磁盘加载返回仅当前存储代次且缓存未建立时允许写入缓存，清空后旧加载不得覆盖", pass: commit.proceed === true && commit.commitCache === true && off(stale)},
        {name: "加载 finally 仅仍持有当前加载 Promise 所有权时清空在途引用，旧任务不得清新加载", pass: finOwn.proceed === true && finOwn.clearPendingOwner === true && off(finOld)},
        {name: "清空墓碑开始立即递增存储代次、取消防抖定时器并重置缓存", pass: clearBegin.proceed === true && clearBegin.invalidateLoad === true && clearBegin.clearTimer === true && clearBegin.resetCache === true && clearBegin.writeEmpty === false},
        {name: "清空墓碑写入仅当前存储代次允许写空存储，后续代次清空接管时旧清空静默", pass: clearWrite.proceed === true && clearWrite.writeEmpty === true && off(clearStale)},
        {name: "未知墓碑异步阶段一律拒绝且不读盘、不加入、不提交、不作废、不重置、不写空", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

function emptyStore(): TombstoneStore {
    return {version: STORE_VERSION, tasks: {}};
}

function configOf(pluginOrConfig: any): any {
    if (pluginOrConfig && typeof pluginOrConfig === "object" && pluginOrConfig.config && typeof pluginOrConfig.config === "object") {
        return pluginOrConfig.config;
    }
    return pluginOrConfig && typeof pluginOrConfig === "object" ? pluginOrConfig : {};
}

/** 规范化删除墓碑保留天数：缺省/非法回退默认 455 天；<=0 = 永久保留（0）；正数最低 1 天（24 小时）。 */
export function normalizeLanTombstoneRetentionDays(value: any): number {
    if (value === undefined || value === null || value === "") return LAN_TOMBSTONE_DEFAULT_RETENTION_DAYS;
    const n = Number(value);
    if (!Number.isFinite(n)) return LAN_TOMBSTONE_DEFAULT_RETENTION_DAYS;
    if (n <= 0) return 0;
    return Math.max(LAN_TOMBSTONE_MIN_RETENTION_DAYS, n);
}

/** 当前配置的删除墓碑保留天数（0 = 永久保留）。 */
export function lanTombstoneRetentionDays(pluginOrConfig: any): number {
    return normalizeLanTombstoneRetentionDays(configOf(pluginOrConfig).lanSyncTombstoneRetentionDays);
}

/** 当前配置的删除墓碑保留毫秒数；0 表示永不过期。 */
export function lanTombstoneRetentionMs(pluginOrConfig: any): number {
    const days = lanTombstoneRetentionDays(pluginOrConfig);
    return days > 0 ? days * 24 * 60 * 60 * 1000 : 0;
}

/** 诊断/界面展示用的保留期文本。 */
export function describeLanTombstoneRetention(pluginOrConfig: any): string {
    const days = lanTombstoneRetentionDays(pluginOrConfig);
    if (days === 0) return "永久保留";
    return `${Number.isInteger(days) ? days : Number(days.toFixed(3))} 天`;
}

/** 判断墓碑是否已超过保留期；ttlMs 为 0 时永不过期。 */
export function isLanTombstoneExpired(deletedAt: number, now: number, ttlMs: number): boolean {
    if (!Number.isFinite(deletedAt)) return true;
    if (!(Number(ttlMs) > 0)) return false;
    return deletedAt < now - ttlMs;
}

function prune(store: TombstoneStore, now = Date.now(), ttlMs = LAN_TOMBSTONE_DEFAULT_TTL_MS): void {
    for (const [taskId, paths] of Object.entries(store.tasks)) {
        let count = 0;
        for (const [rel, entry] of Object.entries(paths)) {
            if (!entry || isLanTombstoneExpired(entry.deletedAt, now, ttlMs)) {
                delete paths[rel];
                continue;
            }
            count++;
        }
        if (count === 0) delete store.tasks[taskId];
        else if (count > MAX_PER_TASK) {
            // 只保留最新的 MAX_PER_TASK 条，避免批量删除把配置文件撑爆
            const sorted = Object.entries(paths).sort((a, b) => b[1].deletedAt - a[1].deletedAt);
            store.tasks[taskId] = Object.fromEntries(sorted.slice(0, MAX_PER_TASK));
        }
    }
}

async function load(plugin: Plugin): Promise<TombstoneStore> {
    const begin = lanTombstoneAsyncPlan(!!cache, !!loadPromise, true, "load-begin");
    if (begin.useCache && cache) return cache;
    if (begin.joinPending && loadPromise) return loadPromise;
    if (!begin.proceed) return cache || emptyStore();
    const epoch = storeEpoch;
    const task = (async (): Promise<TombstoneStore> => {
        let next = emptyStore();
        try {
            const raw = await loadLocalStateTextMigrated(plugin, LAN_TOMBSTONES_STORE);
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            if (parsed && Number(parsed.version) === STORE_VERSION && parsed.tasks && typeof parsed.tasks === "object") {
                for (const [taskId, paths] of Object.entries(parsed.tasks as Record<string, any>)) {
                    if (!taskId || !paths || typeof paths !== "object") continue;
                    const out: Record<string, StoredTombstone> = {};
                    for (const [rel, entry] of Object.entries(paths as Record<string, any>)) {
                        const deletedAt = Number(entry?.deletedAt ?? entry);
                        if (!rel || !Number.isFinite(deletedAt)) continue;
                        out[rel] = {deletedAt, ...(entry?.by ? {by: String(entry.by)} : {})};
                    }
                    if (Object.keys(out).length) next.tasks[taskId] = out;
                }
                prune(next, Date.now(), lanTombstoneRetentionMs(plugin));
            }
        } catch {
            next = emptyStore();
        }
        if (!lanTombstoneAsyncPlan(!!cache, !!loadPromise, epoch === storeEpoch && !cache, "load-commit").commitCache) {
            return cache || emptyStore();
        }
        cache = next;
        return cache;
    })();
    loadPromise = task;
    try {
        return await task;
    } finally {
        if (lanTombstoneAsyncPlan(!!cache, !!loadPromise, loadPromise === task, "load-finish").clearPendingOwner) loadPromise = null;
    }
}

/** 0.6.1086：删除墓碑保存/清空持久化阶段。保存与清空写盘统一排入同一串行链，轮到执行时才按当前缓存生成快照；清空开始立即递增代次、取消防抖定时器并重置缓存，等待前序保存期间的新增墓碑不会被清空收尾再次重置缓存丢弃，也不会被固定的空存储快照覆盖。 */
export type LanTombstonePersistPhase = "flush-enqueue" | "flush-execute" | "clear-begin" | "clear-write" | "flush-settle-ok" | "flush-settle-error";
export interface LanTombstonePersistPlan {
    proceed: boolean;
    waitPrevious: boolean;
    snapshotLatest: boolean;
    invalidateLoad: boolean;
    clearTimer: boolean;
    resetCache: boolean;
    writeCurrent: boolean;
    keepQueueAlive: boolean;
    logError: boolean;
    absorbError: boolean;
}
export function lanTombstonePersistLifecyclePlan(isCurrent: boolean, phase: LanTombstonePersistPhase): LanTombstonePersistPlan {
    const off: LanTombstonePersistPlan = {proceed: false, waitPrevious: false, snapshotLatest: false, invalidateLoad: false, clearTimer: false, resetCache: false, writeCurrent: false, keepQueueAlive: false, logError: false, absorbError: false};
    const known: LanTombstonePersistPhase[] = ["flush-enqueue", "flush-execute", "clear-begin", "clear-write", "flush-settle-ok", "flush-settle-error"];
    if (!known.includes(phase)) return off;
    if (phase === "flush-enqueue") return {...off, proceed: true, waitPrevious: true};
    if (phase === "flush-execute") return {...off, proceed: true, snapshotLatest: true};
    if (phase === "clear-begin") return {...off, proceed: true, invalidateLoad: true, clearTimer: true, resetCache: true};
    if (phase === "clear-write") return isCurrent === true ? {...off, proceed: true, snapshotLatest: true, writeCurrent: true} : off;
    if (phase === "flush-settle-ok") return {...off, proceed: true, keepQueueAlive: true};
    return {...off, proceed: true, keepQueueAlive: true, logError: true, absorbError: true};
}

/** 测试用：0.6.1086 删除墓碑保存/清空持久化门控（8 项）。 */
export function lanTombstonePersistLifecycle1086ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanTombstonePersistLifecyclePlan;
    const enq = p(false, "flush-enqueue");
    const exec = p(false, "flush-execute");
    const begin = p(false, "clear-begin");
    const write = p(true, "clear-write");
    const stale = p(false, "clear-write");
    const ok = p(false, "flush-settle-ok");
    const err = p(false, "flush-settle-error");
    const unk = p(true, "unknown" as LanTombstonePersistPhase);
    const off = (x: LanTombstonePersistPlan): boolean => !x.proceed && !x.waitPrevious && !x.snapshotLatest && !x.invalidateLoad && !x.clearTimer && !x.resetCache && !x.writeCurrent && !x.keepQueueAlive && !x.logError && !x.absorbError;
    const checks = [
        {name: "删除墓碑保存与清空写盘共用串行保存链并等待前序保存", pass: enq.proceed === true && enq.waitPrevious === true && enq.snapshotLatest === false},
        {name: "删除墓碑保存轮到执行时才按当前缓存生成快照", pass: exec.proceed === true && exec.snapshotLatest === true && exec.waitPrevious === false},
        {name: "删除墓碑清空开始立即递增代次、取消防抖定时器并重置缓存", pass: begin.proceed === true && begin.invalidateLoad === true && begin.clearTimer === true && begin.resetCache === true && begin.writeCurrent === false},
        {name: "删除墓碑清空等待前序保存后仅在仍是当前代次时写盘", pass: write.proceed === true && write.writeCurrent === true && write.snapshotLatest === true && off(stale)},
        {name: "删除墓碑清空写盘按当前缓存快照保留清空期间新增墓碑", pass: write.writeCurrent === true && write.resetCache === false && write.clearTimer === false && write.invalidateLoad === false},
        {name: "删除墓碑保存成功后队列继续存活", pass: ok.proceed === true && ok.keepQueueAlive === true && ok.logError === false && ok.absorbError === false},
        {name: "删除墓碑保存失败记录日志且队列吸收错误继续存活", pass: err.proceed === true && err.keepQueueAlive === true && err.logError === true && err.absorbError === true},
        {name: "未知删除墓碑持久化阶段拒绝全部动作", pass: off(unk)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

function scheduleSave(plugin: Plugin): void {
    savePlugin = plugin;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void flushLanTombstones();
    }, 900);
}

function enqueueLanTombstonePersist(): Promise<void> {
    const enq = lanTombstonePersistLifecyclePlan(false, "flush-enqueue");
    if (!enq.proceed) return Promise.resolve();
    const task = async (): Promise<void> => {
        const ex = lanTombstonePersistLifecyclePlan(false, "flush-execute");
        if (!ex.proceed || !ex.snapshotLatest) return;
        const live = cache || emptyStore();
        await saveLocalStateJson(LAN_TOMBSTONES_STORE, JSON.stringify(live));
    };
    const run = enq.waitPrevious ? saveChain.then(task, task) : task();
    saveChain = run.then(
        () => {
            const ok = lanTombstonePersistLifecyclePlan(false, "flush-settle-ok");
            if (!ok.keepQueueAlive) throw new Error("删除墓碑保存队列未续链");
        },
        (e) => {
            const failed = lanTombstonePersistLifecyclePlan(false, "flush-settle-error");
            if (failed.logError) console.warn("[siyuan-file-editor] 保存删除墓碑失败:", e);
            if (!failed.absorbError || !failed.keepQueueAlive) throw e;
        },
    );
    return saveChain;
}

export async function flushLanTombstones(): Promise<void> {
    if (!savePlugin || !cache) return;
    await enqueueLanTombstonePersist();
}

/** 记录删除；同一路径只保留最新时间。 */
export async function addLanTombstone(
    plugin: Plugin,
    taskId: string,
    rel: string,
    deletedAt = Date.now(),
    by?: string,
): Promise<void> {
    if (!taskId || !rel) return;
    const store = await load(plugin);
    const paths = store.tasks[taskId] || (store.tasks[taskId] = {});
    const current = paths[rel];
    if (current && current.deletedAt >= deletedAt) return;
    paths[rel] = {deletedAt, ...(by ? {by} : {})};
    prune(store, Date.now(), lanTombstoneRetentionMs(plugin));
    scheduleSave(plugin);
}

/** 该路径的删除时间；不存在或已过期返回 undefined。 */
export async function getLanTombstone(plugin: Plugin, taskId: string, rel: string): Promise<number | undefined> {
    const store = await load(plugin);
    const entry = store.tasks[taskId]?.[rel];
    if (!entry) return undefined;
    if (isLanTombstoneExpired(entry.deletedAt, Date.now(), lanTombstoneRetentionMs(plugin))) {
        delete store.tasks[taskId][rel];
        scheduleSave(plugin);
        return undefined;
    }
    return entry.deletedAt;
}

/** 文件被重新创建/更新后撤销墓碑。 */
export async function clearLanTombstone(plugin: Plugin, taskId: string, rel: string): Promise<void> {
    const store = await load(plugin);
    const paths = store.tasks[taskId];
    if (!paths || !paths[rel]) return;
    delete paths[rel];
    if (Object.keys(paths).length === 0) delete store.tasks[taskId];
    scheduleSave(plugin);
}

export interface LanTombstoneEntry {
    taskId: string;
    rel: string;
    deletedAt: number;
    by?: string;
}

export async function listLanTombstones(plugin: Plugin, taskId?: string): Promise<LanTombstoneEntry[]> {
    const store = await load(plugin);
    prune(store, Date.now(), lanTombstoneRetentionMs(plugin));
    const out: LanTombstoneEntry[] = [];
    for (const [id, paths] of Object.entries(store.tasks)) {
        if (taskId && id !== taskId) continue;
        for (const [rel, entry] of Object.entries(paths)) {
            out.push({taskId: id, rel, deletedAt: entry.deletedAt, ...(entry.by ? {by: entry.by} : {})});
        }
    }
    return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

export async function clearLanTombstones(plugin: Plugin): Promise<void> {
    const begin = lanTombstoneAsyncPlan(!!cache, !!loadPromise, true, "clear-begin");
    const persistBegin = lanTombstonePersistLifecyclePlan(false, "clear-begin");
    const epoch = begin.invalidateLoad && persistBegin.invalidateLoad ? ++storeEpoch : storeEpoch;
    if (begin.clearTimer && persistBegin.clearTimer && saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    if (begin.resetCache && persistBegin.resetCache) cache = emptyStore();
    savePlugin = plugin;
    await saveChain;
    if (!lanTombstonePersistLifecyclePlan(epoch === storeEpoch, "clear-write").writeCurrent) return;
    await enqueueLanTombstonePersist();
}
