// 局域网同步「已忽略的对端删除」标记。
//
// 任务开启「忽略其他端删除」后，对端删掉的文件不再跟随删除或覆盖本端，
// 而是在本机记一条标记：该路径已被对端删除。后续同步遇到带标记的路径时，
// 只保留本端文件、不自动传回对端（即使本端改过），直到：
//   1. 对端重新创建了这个文件 → 清除标记，恢复正常的三方比较/冲突流程；
//   2. 用户在「已忽略的对端删除」面板里强制同步过去/移除标记。
//
// 数据属于本机运行态（和基线/墓碑一样），放在库外 local-state，不参与官方同步；
// 这里不做跨进程常驻缓存：daemon 跑同步、渲染层管面板，每次读写都直接读盘，
// 避免两个进程各自缓存一份导致面板清了标记 daemon 还按旧标记跳过。
import type {Plugin} from "siyuan";
import {loadLocalStateTextMigrated, saveLocalStateJson} from "../utils/local-state";

export const LAN_IGNORED_DELETES_STORE = "lan-sync-ignored-deletes.json";
const STORE_VERSION = 1;
const MAX_PER_TASK = 20000;

export interface LanIgnoredRemoteDelete {
    taskId: string;
    /** 相对同步根的文件路径（/ 分隔） */
    path: string;
    /** 整目录被对端删除时记录所属目录，供管理面板按文件夹聚合展示 */
    dir?: string;
    markedAt: number;
    /** 标记时的对端标识（地址/共享根），换设备后仍能看出是哪个端删的 */
    remoteIdentity?: string;
    /** 对端展示名（如手机任务名或地址） */
    peerLabel?: string;
    /** 标记时本机目录 */
    localRoot?: string;
    /** 标记时的文件大小/修改时间，仅用于面板展示 */
    size?: number;
    localMtime?: number;
}

export interface LanIgnoredDeleteStore {
    version: number;
    /** taskId → 相对路径 → 标记 */
    tasks: Record<string, Record<string, LanIgnoredRemoteDelete>>;
}

function emptyStore(): LanIgnoredDeleteStore {
    return {version: STORE_VERSION, tasks: {}};
}

/** 0.6.1071：已忽略对端删除标记的异步写队列与增量合并计划。面板移除/清空与同步运行提交排队执行，避免多个读改写整文件互相覆盖；同步运行只提交本轮实际标记/清除的路径增量，在队列轮到后重新读取最新存储并合并，不能整文件覆盖其他任务或用户刚刚移除的标记；清空全部允许替换为空存储。 */
export type LanIgnoredDeleteMutationPhase = "enqueue" | "execute" | "settle-ok" | "settle-error" | "commit-changes" | "clear-store";
export interface LanIgnoredDeleteMutationPlan {
    proceed: boolean;
    waitPrevious: boolean;
    execute: boolean;
    keepQueueAlive: boolean;
    preserveCallerError: boolean;
    mergeIntoLatest: boolean;
    replaceWholeStore: boolean;
    deleteEmptyTask: boolean;
}
export function lanIgnoredDeleteMutationPlan(phase: LanIgnoredDeleteMutationPhase): LanIgnoredDeleteMutationPlan {
    const off: LanIgnoredDeleteMutationPlan = {proceed: false, waitPrevious: false, execute: false, keepQueueAlive: false, preserveCallerError: false, mergeIntoLatest: false, replaceWholeStore: false, deleteEmptyTask: false};
    const known: LanIgnoredDeleteMutationPhase[] = ["enqueue", "execute", "settle-ok", "settle-error", "commit-changes", "clear-store"];
    if (!known.includes(phase)) return off;
    if (phase === "enqueue") return {proceed: true, waitPrevious: true, execute: false, keepQueueAlive: false, preserveCallerError: false, mergeIntoLatest: false, replaceWholeStore: false, deleteEmptyTask: false};
    if (phase === "execute") return {proceed: true, waitPrevious: false, execute: true, keepQueueAlive: false, preserveCallerError: false, mergeIntoLatest: false, replaceWholeStore: false, deleteEmptyTask: false};
    if (phase === "settle-ok") return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: true, preserveCallerError: false, mergeIntoLatest: false, replaceWholeStore: false, deleteEmptyTask: false};
    if (phase === "settle-error") return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: true, preserveCallerError: true, mergeIntoLatest: false, replaceWholeStore: false, deleteEmptyTask: false};
    if (phase === "commit-changes") return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: false, preserveCallerError: false, mergeIntoLatest: true, replaceWholeStore: false, deleteEmptyTask: true};
    return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: false, preserveCallerError: false, mergeIntoLatest: false, replaceWholeStore: true, deleteEmptyTask: false};
}

/** 测试用：0.6.1071 已忽略对端删除标记写队列与增量合并门控（8 项）。 */
export function lanIgnoredDeleteQueueLifecycle1071ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const enqueue = lanIgnoredDeleteMutationPlan("enqueue");
    const execute = lanIgnoredDeleteMutationPlan("execute");
    const ok = lanIgnoredDeleteMutationPlan("settle-ok");
    const err = lanIgnoredDeleteMutationPlan("settle-error");
    const commit = lanIgnoredDeleteMutationPlan("commit-changes");
    const clear = lanIgnoredDeleteMutationPlan("clear-store");
    const unknown = lanIgnoredDeleteMutationPlan("unknown" as LanIgnoredDeleteMutationPhase);
    const off = (p: LanIgnoredDeleteMutationPlan): boolean => !p.proceed && !p.waitPrevious && !p.execute && !p.keepQueueAlive && !p.preserveCallerError && !p.mergeIntoLatest && !p.replaceWholeStore && !p.deleteEmptyTask;
    const checks = [
        {name: "忽略删除标记写操作入队时等待前一操作结束保持读改写顺序", pass: enqueue.proceed === true && enqueue.waitPrevious === true && enqueue.execute === false},
        {name: "队列轮到当前操作时才允许真正执行读改写", pass: execute.proceed === true && execute.execute === true && execute.waitPrevious === false},
        {name: "操作成功后标记队列存活允许后续操作继续", pass: ok.proceed === true && ok.keepQueueAlive === true && ok.preserveCallerError === false},
        {name: "操作失败时原始调用仍保留拒绝错误", pass: err.proceed === true && err.preserveCallerError === true},
        {name: "操作失败后队列仍继续存活不阻断后续排队的移除或清空", pass: err.keepQueueAlive === true && err.execute === false},
        {name: "同步运行提交标记增量时重新读取最新存储按路径合并并清理空任务，禁止整文件替换", pass: commit.proceed === true && commit.mergeIntoLatest === true && commit.replaceWholeStore === false && commit.deleteEmptyTask === true},
        {name: "清空全部忽略删除标记允许替换为空存储且不按路径合并", pass: clear.proceed === true && clear.replaceWholeStore === true && clear.mergeIntoLatest === false && clear.deleteEmptyTask === false},
        {name: "未知写队列阶段一律拒绝且不等待、不执行、不续链、不保留错误、不合并、不替换、不删空任务", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export function normalizeIgnoredDeleteRel(raw: unknown): string {
    return String(raw || "")
        .replace(/\\/g, "/")
        .replace(/^\.?\//, "")
        .replace(/\/{2,}/g, "/")
        .replace(/\/$/, "")
        .trim();
}

function normalizeEntry(taskId: string, rel: string, raw: any): LanIgnoredRemoteDelete | null {
    if (!taskId || !rel || !raw || typeof raw !== "object") return null;
    const markedAt = Number(raw.markedAt ?? raw.at ?? raw.deletedAt);
    if (!Number.isFinite(markedAt) || markedAt <= 0) return null;
    const dir = normalizeIgnoredDeleteRel(raw.dir);
    const size = Number(raw.size);
    const localMtime = Number(raw.localMtime);
    return {
        taskId,
        path: rel,
        ...(dir && rel.startsWith(dir + "/") ? {dir} : {}),
        markedAt,
        ...(raw.remoteIdentity ? {remoteIdentity: String(raw.remoteIdentity)} : {}),
        ...(raw.peerLabel ? {peerLabel: String(raw.peerLabel)} : {}),
        ...(raw.localRoot ? {localRoot: String(raw.localRoot)} : {}),
        ...(Number.isFinite(size) && size >= 0 ? {size} : {}),
        ...(Number.isFinite(localMtime) && localMtime > 0 ? {localMtime} : {}),
    };
}

function prune(store: LanIgnoredDeleteStore): void {
    for (const [taskId, paths] of Object.entries(store.tasks)) {
        const entries = Object.entries(paths);
        if (!entries.length) {
            delete store.tasks[taskId];
            continue;
        }
        if (entries.length <= MAX_PER_TASK) continue;
        entries.sort((a, b) => (b[1]?.markedAt || 0) - (a[1]?.markedAt || 0));
        store.tasks[taskId] = Object.fromEntries(entries.slice(0, MAX_PER_TASK));
    }
}

export async function loadLanIgnoredDeleteStore(plugin: Plugin): Promise<LanIgnoredDeleteStore> {
    const store = emptyStore();
    try {
        const raw = await loadLocalStateTextMigrated(plugin, LAN_IGNORED_DELETES_STORE);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!parsed || typeof parsed !== "object" || !parsed.tasks || typeof parsed.tasks !== "object") {
            return store;
        }
        for (const [taskId, paths] of Object.entries(parsed.tasks as Record<string, any>)) {
            if (!taskId || !paths || typeof paths !== "object") continue;
            const out: Record<string, LanIgnoredRemoteDelete> = {};
            for (const [rawRel, rawEntry] of Object.entries(paths as Record<string, any>)) {
                const rel = normalizeIgnoredDeleteRel(rawRel);
                const entry = normalizeEntry(taskId, rel, rawEntry);
                if (entry) out[rel] = entry;
            }
            if (Object.keys(out).length) store.tasks[taskId] = out;
        }
        prune(store);
    } catch {
        // 损坏/不存在都当空存储，不阻断同步
    }
    return store;
}

export async function saveLanIgnoredDeleteStore(plugin: Plugin, store: LanIgnoredDeleteStore): Promise<void> {
    prune(store);
    await saveLocalStateJson(LAN_IGNORED_DELETES_STORE, JSON.stringify({
        version: STORE_VERSION,
        tasks: store.tasks,
    }));
}

/**
 * 0.6.1118：忽略对端删除标记写队列共享运行时生命周期计划。
 * 写队列尾 Promise 提升到全局运行时；热更新后新旧 bundle 共用同一条串行写队列，双方提交的标记增量与面板移除/清空操作严格按共享队列顺序读改写，任一操作在队列轮到后都重新读取磁盘最新存储并合并，不因两条私有队列并发整文件写回互相覆盖；失败保留调用方原始拒绝并吸收链侧错误保持共享队列存活。
 */
export type LanIgnoredDeleteQueueSharedPhase = "init-existing" | "init-new" | "enqueue" | "execute" | "settle-ok" | "settle-error";
export interface LanIgnoredDeleteQueueSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    waitPrevious: boolean;
    execute: boolean;
    linkSharedTail: boolean;
    keepQueueAlive: boolean;
    preserveCallerError: boolean;
    absorbChainError: boolean;
}
export function lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan(sharedValid: boolean, tailCurrent: boolean, phase: LanIgnoredDeleteQueueSharedPhase): LanIgnoredDeleteQueueSharedPlan {
    const off: LanIgnoredDeleteQueueSharedPlan = {proceed: false, reuseShared: false, createShared: false, waitPrevious: false, execute: false, linkSharedTail: false, keepQueueAlive: false, preserveCallerError: false, absorbChainError: false};
    const known: LanIgnoredDeleteQueueSharedPhase[] = ["init-existing", "init-new", "enqueue", "execute", "settle-ok", "settle-error"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "enqueue") return {...off, proceed: true, waitPrevious: true, linkSharedTail: true};
    if (phase === "execute") return tailCurrent === true ? {...off, proceed: true, execute: true} : off;
    if (phase === "settle-ok") return {...off, proceed: true, keepQueueAlive: true};
    return {...off, proceed: true, keepQueueAlive: true, preserveCallerError: true, absorbChainError: true};
}
export function lanIgnoredDeleteQueueSharedRuntimeLifecycle1118ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, true, "init-new");
    const enqLive = p(true, true, "enqueue");
    const enqInvalid = p(false, true, "enqueue");
    const execLive = p(true, true, "execute");
    const execInvalid = p(true, false, "execute");
    const okLive = p(true, true, "settle-ok");
    const errLive = p(true, true, "settle-error");
    const settleInvalid = p(false, true, "settle-ok");
    const unknown = p(true, true, "unknown" as LanIgnoredDeleteQueueSharedPhase);
    const off = (x: LanIgnoredDeleteQueueSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.waitPrevious === false && x.execute === false && x.linkSharedTail === false && x.keepQueueAlive === false && x.preserveCallerError === false && x.absorbChainError === false;
    const checks = [
        {name: "初始化发现已有有效共享忽略删除标记写队列直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享忽略删除标记写队列创建共享队尾 Promise", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "忽略删除标记写操作入队等待共享队尾前序操作并链接新共享队尾，无效共享拒绝", pass: enqLive.proceed === true && enqLive.waitPrevious === true && enqLive.linkSharedTail === true && enqLive.execute === false && enqLive.keepQueueAlive === false && off(enqInvalid)},
        {name: "写队列轮到当前操作且共享队尾归属有效时才允许执行读改写", pass: execLive.proceed === true && execLive.execute === true && execLive.waitPrevious === false && off(execInvalid)},
        {name: "写操作成功后共享队列继续存活允许后续跨 bundle 操作继续", pass: okLive.proceed === true && okLive.keepQueueAlive === true && okLive.preserveCallerError === false && okLive.absorbChainError === false},
        {name: "写操作失败保留调用方原始拒绝", pass: errLive.proceed === true && errLive.preserveCallerError === true},
        {name: "写操作失败吸收链侧错误以保持共享写队列存活且无效共享拒绝结算", pass: errLive.keepQueueAlive === true && errLive.absorbChainError === true && errLive.execute === false && off(settleInvalid)},
        {name: "未知忽略删除标记共享写队列阶段一律拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanIgnoredDeleteQueueRuntimeState {
    tail: Promise<void>;
}
const lanIgnoredDeleteQueueFallback: LanIgnoredDeleteQueueRuntimeState = {tail: Promise.resolve()};
export function lanIgnoredDeleteQueueRuntime(): LanIgnoredDeleteQueueRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanIgnoredDeleteQueueRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.tail && typeof existing.tail.then === "function");
        const init = lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan(valid, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanIgnoredDeleteQueueRuntimeState;
        if (init.createShared) {
            const created: LanIgnoredDeleteQueueRuntimeState = {tail: Promise.resolve()};
            g.__syfeLanIgnoredDeleteQueueRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanIgnoredDeleteQueueFallback;
}

function queueLanIgnoredDeleteMutation<T>(task: () => Promise<T>): Promise<T> {
    const rt = lanIgnoredDeleteQueueRuntime();
    const begin = lanIgnoredDeleteMutationPlan("enqueue");
    const sharedBegin = lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan(true, true, "enqueue");
    if (!begin.proceed || !sharedBegin.proceed || !sharedBegin.waitPrevious || !sharedBegin.linkSharedTail) return Promise.reject(new Error("忽略删除标记写队列不可用"));
    const previous = rt.tail;
    let executed = false;
    const guardedTask = async (): Promise<T> => {
        lanIgnoredDeleteQueueRuntime();
        const sharedExec = lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan(true, true, "execute");
        if (!sharedExec.proceed || !sharedExec.execute) throw new Error("忽略删除标记共享写队列不可执行");
        executed = true;
        return await task();
    };
    const run = begin.waitPrevious ? previous.then(guardedTask, guardedTask) : guardedTask();
    rt.tail = run.then(
        () => {
            const done = lanIgnoredDeleteMutationPlan("settle-ok");
            const sharedDone = lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan(true, executed, "settle-ok");
            if (!done.keepQueueAlive || !sharedDone.proceed || !sharedDone.keepQueueAlive) throw new Error("忽略删除标记写队列未续链");
        },
        () => {
            const failed = lanIgnoredDeleteMutationPlan("settle-error");
            const sharedFailed = lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan(true, executed, "settle-error");
            if (!failed.keepQueueAlive || !failed.preserveCallerError || !sharedFailed.proceed || !sharedFailed.keepQueueAlive || !sharedFailed.preserveCallerError || !sharedFailed.absorbChainError) throw new Error("忽略删除标记写队列失败后未续链");
        },
    );
    return run;
}

/** 同步运行收尾提交增量：在写队列轮到后重新读取最新存储，只合并本轮实际标记/清除的路径，避免覆盖其他任务或面板操作。 */
export async function commitLanIgnoredDeleteChanges(
    plugin: Plugin,
    taskId: string,
    changes: Map<string, LanIgnoredRemoteDelete | null>,
): Promise<void> {
    await queueLanIgnoredDeleteMutation(async () => {
        if (!lanIgnoredDeleteMutationPlan("execute").execute) return;
        const plan = lanIgnoredDeleteMutationPlan("commit-changes");
        if (!plan.proceed || !plan.mergeIntoLatest || changes.size === 0) return;
        const store = await loadLanIgnoredDeleteStore(plugin);
        const paths = store.tasks[taskId] || {};
        for (const [rel, entry] of changes) {
            if (entry) paths[rel] = entry;
            else delete paths[rel];
        }
        if (Object.keys(paths).length) store.tasks[taskId] = paths;
        else if (plan.deleteEmptyTask) delete store.tasks[taskId];
        await saveLanIgnoredDeleteStore(plugin, store);
    });
}

export async function listLanIgnoredDeletes(plugin: Plugin, taskId?: string): Promise<LanIgnoredRemoteDelete[]> {
    const store = await loadLanIgnoredDeleteStore(plugin);
    const out: LanIgnoredRemoteDelete[] = [];
    for (const [id, paths] of Object.entries(store.tasks)) {
        if (taskId && id !== taskId) continue;
        for (const entry of Object.values(paths)) out.push(entry);
    }
    return out.sort((a, b) => {
        const da = a.dir || "";
        const db = b.dir || "";
        if (da !== db) return da.localeCompare(db, "zh-CN");
        if (a.path !== b.path) return a.path.localeCompare(b.path, "zh-CN");
        return b.markedAt - a.markedAt;
    });
}

/** 移除指定标记；传 dir 时连同该文件夹分组下的全部路径一起移除。 */
export async function removeLanIgnoredDelete(
    plugin: Plugin,
    taskId: string,
    path: string,
    options?: {includeDir?: string},
): Promise<number> {
    return await queueLanIgnoredDeleteMutation(async () => {
        if (!lanIgnoredDeleteMutationPlan("execute").execute) return 0;
        const store = await loadLanIgnoredDeleteStore(plugin);
        const paths = store.tasks[taskId];
        if (!paths) return 0;
        let removed = 0;
        const rel = normalizeIgnoredDeleteRel(path);
        const dir = normalizeIgnoredDeleteRel(options?.includeDir);
        for (const key of Object.keys(paths)) {
            const hit = (rel && key === rel) || (dir && (key === dir || key.startsWith(dir + "/")));
            if (!hit) continue;
            delete paths[key];
            removed++;
        }
        if (!Object.keys(paths).length) delete store.tasks[taskId];
        if (removed > 0) await saveLanIgnoredDeleteStore(plugin, store);
        return removed;
    });
}

export async function clearLanIgnoredDeletesForTask(plugin: Plugin, taskId: string): Promise<number> {
    return await queueLanIgnoredDeleteMutation(async () => {
        if (!lanIgnoredDeleteMutationPlan("execute").execute) return 0;
        const store = await loadLanIgnoredDeleteStore(plugin);
        const count = Object.keys(store.tasks[taskId] || {}).length;
        if (count > 0) {
            delete store.tasks[taskId];
            await saveLanIgnoredDeleteStore(plugin, store);
        }
        return count;
    });
}

export async function clearAllLanIgnoredDeletes(plugin: Plugin): Promise<number> {
    return await queueLanIgnoredDeleteMutation(async () => {
        if (!lanIgnoredDeleteMutationPlan("execute").execute) return 0;
        const store = await loadLanIgnoredDeleteStore(plugin);
        let count = 0;
        for (const paths of Object.values(store.tasks)) count += Object.keys(paths).length;
        if (count > 0) {
            const clearPlan = lanIgnoredDeleteMutationPlan("clear-store");
            if (clearPlan.replaceWholeStore) await saveLanIgnoredDeleteStore(plugin, emptyStore());
        }
        return count;
    });
}