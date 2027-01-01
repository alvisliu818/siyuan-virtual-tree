// 局域网同步运行记录:每次实际同步结束(完成/暂停/取消/失败)落一条,
// 供侧边栏「同步记录…」查看。记录只含任务配置与文件相对路径,
// 不写访问令牌。预览(计划生成)不写入,避免把只读扫描混进同步历史。
import type {Plugin} from "siyuan";
import type {LanSyncReport, LanSyncSummaryStats, LanSyncTask} from "./lan-sync";
import {lanSyncCompletionPercent, listLanFailedItems, resolveLanTaskPeerIdentity} from "./lan-sync";
import {recordLanRecentChangesFromReport} from "./lan-sync-recent-changes";
import {recordLanFolderScan, recordLanFolderStatsFromReport} from "./lan-sync-peer-stats";
import {recordLanTaskCompletion} from "./lan-sync-completion";
import {recordLanFolderStatusForRun} from "./lan-sync-folder-status";
import {recordLanSyncNeedForRun} from "./lan-sync-need";
import {deviceLocalRoot} from "../utils/sync-root";
import {loadLocalStateJsonMigrated, saveLocalStateJson} from "../utils/local-state";
import {removeLanHistoryDocLocal} from "../utils/lan-history";
import {lanSkipCategory, lanSkipCategoryLabel, normalizeSkipDetails} from "../utils/lan-skip-reason";

const STORAGE_KEY = "lan-sync-runs.json";
const MAX_RUNS = 100;
const MAX_DETAIL = 100;

export type LanSyncRunTrigger = "manual" | "plan" | "auto" | "live" | "unsynced";
export type LanSyncRunPhase = "done" | "error" | "cancelled" | "paused";

export interface LanSyncRunDetails {
    pushed: string[];
    pulled: string[];
    deletedRemote: string[];
    deletedLocal: string[];
    remoteDeleted: string[];
    ignoredRemoteDeletes: string[];
    conflicts: string[];
    conflictCopies: string[];
    autoMerged: string[];
    /** 仅拉取(Receive Only)保护的本机修改/新增/删除，以及还原本地更改明细 */
    localChanges?: string[];
    localAdditions?: string[];
    localDeletions?: string[];
    revertedLocal?: string[];
    skipped: string[];
    /** 跳过项的路径与原因分开存:历史里能按原因分组,长路径也不会被截断 */
    skippedDetail: Array<{rel: string; reason: string}>;
    /** 收尾校验结果:本轮实际回查了多少、哪些没落地 */
    verify?: {checked: number; failed: string[]};
    /** 有大文件只下载了一部分，断点已保留、尚待续传 */
    incomplete?: boolean;
    /** 时间片用完提前结束，仍待自动续跑 */
    partial?: boolean;
    /** 文件夹摘要统计（参考 Syncthing FolderSummary） */
    stats?: LanSyncSummaryStats;
    planItems: number;
}

export interface LanSyncRunRecord {
    id: string;
    taskId: string;
    taskName: string;
    startedAt: number;
    finishedAt: number;
    durationMs: number;
    trigger: LanSyncRunTrigger;
    phase: LanSyncRunPhase;
    message: string;
    error?: string;
    direction: string;
    localRoot: string;
    remoteUrl: string;
    remoteRootId: string;
    details: LanSyncRunDetails;
}

interface LanSyncRunStore {
    version: 1;
    runs: LanSyncRunRecord[];
}

let cache: LanSyncRunRecord[] | null = null;
let cachePlugin: Plugin | null = null;
let runsLoadPromise: Promise<LanSyncRunRecord[]> | null = null;
let runsLoadPlugin: Plugin | null = null;
let runsMutationChain: Promise<void> = Promise.resolve();

/**
 * 0.6.1072：同步记录历史异步加载单飞与写队列计划。多个同步任务/预览同时收尾记录或面板清空历史时，
 * 历史存储必须先单飞加载，记录前置插入与按任务/全部清空都要排队读改写，避免后完成者用旧数组覆盖新记录；
 * 加载 finally 仅在仍持有当前插件加载 Promise 所有权时清空引用。
 */
export type LanRunStorePhase = "load-begin" | "load-finish" | "enqueue" | "execute" | "settle-ok" | "settle-error" | "record" | "clear-task" | "clear-all";
export interface LanRunStorePlan {
    proceed: boolean;
    useCache: boolean;
    joinPending: boolean;
    readDisk: boolean;
    clearLoadOwner: boolean;
    waitPrevious: boolean;
    execute: boolean;
    keepQueueAlive: boolean;
    preserveCallerError: boolean;
    prependRecord: boolean;
    removeTask: boolean;
    removeAll: boolean;
}
export function lanRunStoreLifecyclePlan(cached: boolean, loading: boolean, current: boolean, phase: LanRunStorePhase): LanRunStorePlan {
    const off: LanRunStorePlan = {proceed: false, useCache: false, joinPending: false, readDisk: false, clearLoadOwner: false, waitPrevious: false, execute: false, keepQueueAlive: false, preserveCallerError: false, prependRecord: false, removeTask: false, removeAll: false};
    const known: LanRunStorePhase[] = ["load-begin", "load-finish", "enqueue", "execute", "settle-ok", "settle-error", "record", "clear-task", "clear-all"];
    if (!known.includes(phase)) return off;
    if (phase === "load-begin") {
        if (cached === true) return {...off, useCache: true};
        if (loading === true) return {...off, joinPending: true};
        return {...off, proceed: true, readDisk: true};
    }
    if (phase === "load-finish") return current === true ? {...off, proceed: true, clearLoadOwner: true} : off;
    if (phase === "enqueue") return {...off, proceed: true, waitPrevious: true};
    if (phase === "execute") return {...off, proceed: true, execute: true};
    if (phase === "settle-ok") return {...off, proceed: true, keepQueueAlive: true};
    if (phase === "settle-error") return {...off, proceed: true, keepQueueAlive: true, preserveCallerError: true};
    if (phase === "record") return {...off, proceed: true, prependRecord: true};
    if (phase === "clear-task") return {...off, proceed: true, removeTask: true};
    return {...off, proceed: true, removeAll: true};
}

/** 测试用：0.6.1072 同步记录历史加载单飞与写队列门控（8 项）。 */
export function lanRunStoreLifecycle1072ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const hit = lanRunStoreLifecyclePlan(true, false, false, "load-begin");
    const join = lanRunStoreLifecyclePlan(false, true, false, "load-begin");
    const fresh = lanRunStoreLifecyclePlan(false, false, false, "load-begin");
    const finOwn = lanRunStoreLifecyclePlan(false, false, true, "load-finish");
    const finOld = lanRunStoreLifecyclePlan(false, false, false, "load-finish");
    const enqueue = lanRunStoreLifecyclePlan(false, false, true, "enqueue");
    const execute = lanRunStoreLifecyclePlan(false, false, true, "execute");
    const ok = lanRunStoreLifecyclePlan(false, false, true, "settle-ok");
    const err = lanRunStoreLifecyclePlan(false, false, true, "settle-error");
    const record = lanRunStoreLifecyclePlan(false, false, true, "record");
    const clearTask = lanRunStoreLifecyclePlan(false, false, true, "clear-task");
    const clearAll = lanRunStoreLifecyclePlan(false, false, true, "clear-all");
    const unknown = lanRunStoreLifecyclePlan(false, false, true, "unknown" as LanRunStorePhase);
    const off = (p: LanRunStorePlan): boolean => !p.proceed && !p.useCache && !p.joinPending && !p.readDisk && !p.clearLoadOwner && !p.waitPrevious && !p.execute && !p.keepQueueAlive && !p.preserveCallerError && !p.prependRecord && !p.removeTask && !p.removeAll;
    const checks = [
        {name: "已有当前插件历史缓存时直接复用不读盘", pass: hit.useCache === true && hit.proceed === false && hit.readDisk === false && hit.joinPending === false},
        {name: "历史首次加载在途时并发调用加入同一加载 Promise 不重复读盘", pass: join.joinPending === true && join.readDisk === false && join.proceed === false && join.useCache === false},
        {name: "无缓存且无在途加载时允许读取历史存储", pass: fresh.proceed === true && fresh.readDisk === true && fresh.useCache === false && fresh.joinPending === false},
        {name: "加载 finally 仅仍持有当前加载 Promise 所有权时清空引用，旧加载不得清新加载", pass: finOwn.proceed === true && finOwn.clearLoadOwner === true && off(finOld)},
        {name: "记录或清空历史入队等待前序保存结束，轮到时才执行", pass: enqueue.proceed === true && enqueue.waitPrevious === true && execute.proceed === true && execute.execute === true},
        {name: "历史写操作成功后队列继续存活", pass: ok.proceed === true && ok.keepQueueAlive === true && ok.preserveCallerError === false},
        {name: "历史写操作失败保留原始调用拒绝且队列继续存活", pass: err.proceed === true && err.keepQueueAlive === true && err.preserveCallerError === true && err.execute === false},
        {name: "记录前置插入与清空单任务/全部模式区分且未知阶段全部拒绝", pass: record.prependRecord === true && record.removeTask === false && record.removeAll === false && clearTask.removeTask === true && clearTask.removeAll === false && clearTask.prependRecord === false && clearAll.removeAll === true && clearAll.removeTask === false && clearAll.prependRecord === false && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

function cap(list: string[] | undefined): string[] {
    return Array.isArray(list) ? list.slice(0, MAX_DETAIL) : [];
}

function capSkipDetail(list: unknown): Array<{rel: string; reason: string}> {
    if (!Array.isArray(list)) return [];
    const out: Array<{rel: string; reason: string}> = [];
    for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const rel = String((item as any).rel || "");
        if (!rel) continue;
        out.push({rel, reason: String((item as any).reason || "")});
        if (out.length >= MAX_DETAIL * 3) break;
    }
    return out;
}

function capVerify(raw: unknown): {checked: number; failed: string[]} | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const checked = Number((raw as any).checked) || 0;
    const failed = cap((raw as any).failed);
    if (checked <= 0 && !failed.length) return undefined;
    return {checked, failed};
}

function capStats(raw: unknown): LanSyncSummaryStats | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const s = raw as any;
    const num = (v: unknown): number => Math.max(0, Math.floor(Number(v) || 0));
    const inSyncBytes = num(s.inSyncBytes);
    const needBytes = num(s.needBytes);
    const needFiles = num(s.needFiles);
    const completionRaw = Number(s.completion);
    const completion = Number.isFinite(completionRaw) && s.completion !== undefined && s.completion !== null
        ? Math.max(0, Math.min(100, Math.floor(completionRaw)))
        : lanSyncCompletionPercent(inSyncBytes + needBytes, needBytes, needFiles);
    const hasRemote = s.remoteCompletion !== undefined && s.remoteCompletion !== null && Number.isFinite(Number(s.remoteCompletion));
    const remoteNeedFiles = num(s.remoteNeedFiles);
    const remoteNeedBytes = num(s.remoteNeedBytes);
    const remoteCompletion = hasRemote
        ? Math.max(0, Math.min(100, Math.floor(Number(s.remoteCompletion))))
        : undefined;
    return {
        localFiles: num(s.localFiles),
        localBytes: num(s.localBytes),
        remoteFiles: num(s.remoteFiles),
        remoteBytes: num(s.remoteBytes),
        needFiles,
        needBytes,
        inSyncFiles: num(s.inSyncFiles),
        inSyncBytes,
        conflictCopies: num(s.conflictCopies),
        ignoreRules: num(s.ignoreRules),
        invalidFiles: num(s.invalidFiles),
        invalidBytes: num(s.invalidBytes),
        receiveOnlyChangedFiles: num(s.receiveOnlyChangedFiles),
        receiveOnlyChangedDeletes: num(s.receiveOnlyChangedDeletes),
        receiveOnlyChangedBytes: num(s.receiveOnlyChangedBytes),
        completion,
        ...(hasRemote ? {remoteNeedFiles, remoteNeedBytes, remoteCompletion} : {}),
    };
}

function idOf(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeTrigger(raw: unknown): LanSyncRunTrigger {
    return raw === "plan" || raw === "auto" || raw === "live" || raw === "unsynced" ? raw : "manual";
}

function sanitizeRuns(raw: unknown): LanSyncRunRecord[] {
    const src = raw && typeof raw === "object" ? (raw as any).runs : null;
    if (!Array.isArray(src)) return [];
    const out: LanSyncRunRecord[] = [];
    for (const item of src) {
        if (!item || typeof item !== "object") continue;
        const x = item as any;
        if (!x.taskId || !x.id) continue;
        const rawSkipped = cap(x.details?.skipped);
        const mergedSkip = normalizeSkipDetails({
            skipped: rawSkipped,
            skippedDetail: x.details?.skippedDetail,
        });
        out.push({
            id: String(x.id),
            taskId: String(x.taskId),
            taskName: String(x.taskName || ""),
            startedAt: Number(x.startedAt) || 0,
            finishedAt: Number(x.finishedAt) || 0,
            durationMs: Number(x.durationMs) || 0,
            trigger: normalizeTrigger(x.trigger),
            phase: x.phase === "error" ? "error"
                : x.phase === "cancelled" ? "cancelled"
                    : x.phase === "paused" ? "paused" : "done",
            message: String(x.message || ""),
            error: x.error ? String(x.error) : undefined,
            direction: String(x.direction || "both"),
            localRoot: String(x.localRoot || ""),
            remoteUrl: String(x.remoteUrl || ""),
            remoteRootId: String(x.remoteRootId || ""),
            details: {
                pushed: cap(x.details?.pushed),
                pulled: cap(x.details?.pulled),
                deletedRemote: cap(x.details?.deletedRemote),
                deletedLocal: cap(x.details?.deletedLocal),
                remoteDeleted: cap(x.details?.remoteDeleted),
                ignoredRemoteDeletes: cap(x.details?.ignoredRemoteDeletes),
                conflicts: cap(x.details?.conflicts),
                conflictCopies: cap(x.details?.conflictCopies),
                autoMerged: cap(x.details?.autoMerged),
                localChanges: cap(x.details?.localChanges),
                localAdditions: cap(x.details?.localAdditions),
                localDeletions: cap(x.details?.localDeletions),
                revertedLocal: cap(x.details?.revertedLocal),
                skipped: rawSkipped,
                skippedDetail: capSkipDetail(mergedSkip),
                verify: capVerify(x.details?.verify),
                stats: capStats(x.details?.stats),
                planItems: Number(x.details?.planItems) || 0,
            },
        });
    }
    return out
        .filter(r => r.startedAt > 0)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, MAX_RUNS);
}

async function loadRuns(plugin: Plugin): Promise<LanSyncRunRecord[]> {
    const begin = lanRunStoreLifecyclePlan(!!cache && cachePlugin === plugin, !!runsLoadPromise && runsLoadPlugin === plugin, true, "load-begin");
    if (begin.useCache && cache) return cache;
    if (begin.joinPending && runsLoadPromise) return runsLoadPromise;
    if (!begin.proceed) return cache && cachePlugin === plugin ? cache : [];
    const task = (async (): Promise<LanSyncRunRecord[]> => {
        let loaded: LanSyncRunRecord[] = [];
        try {
            loaded = sanitizeRuns(await loadLocalStateJsonMigrated<LanSyncRunStore>(plugin, STORAGE_KEY));
        } catch {
            loaded = [];
        }
        if (cachePlugin !== null && cachePlugin !== plugin) return loaded;
        cache = loaded;
        cachePlugin = plugin;
        return cache;
    })();
    runsLoadPromise = task;
    runsLoadPlugin = plugin;
    try {
        return await task;
    } finally {
        if (lanRunStoreLifecyclePlan(!!cache, !!runsLoadPromise, runsLoadPromise === task, "load-finish").clearLoadOwner) {
            runsLoadPromise = null;
            runsLoadPlugin = null;
        }
    }
}

function queueLanRunMutation<T>(task: () => Promise<T>): Promise<T> {
    const begin = lanRunStoreLifecyclePlan(false, false, true, "enqueue");
    if (!begin.proceed) return Promise.reject(new Error("同步记录写队列不可用"));
    const run = begin.waitPrevious ? runsMutationChain.then(task, task) : task();
    runsMutationChain = run.then(
        () => {
            const done = lanRunStoreLifecyclePlan(false, false, true, "settle-ok");
            if (!done.keepQueueAlive) throw new Error("同步记录写队列未续链");
        },
        () => {
            const failed = lanRunStoreLifecyclePlan(false, false, true, "settle-error");
            if (!failed.keepQueueAlive) throw new Error("同步记录写队列失败后未续链");
        },
    );
    return run;
}

async function saveRuns(plugin: Plugin, runs: LanSyncRunRecord[]): Promise<void> {
    cache = runs.slice(0, MAX_RUNS);
    cachePlugin = plugin;
    const data: LanSyncRunStore = {version: 1, runs: cache};
    await saveLocalStateJson(STORAGE_KEY, data);
    for (const evicted of runs.slice(MAX_RUNS)) {
        void removeLanHistoryDocLocal(evicted.id).catch(() => undefined);
    }
}

export async function recordLanSyncRun(
    plugin: Plugin,
    task: LanSyncTask,
    input: {
        /** 与内容快照文件对应的运行 ID;缺省自动生成 */
        id?: string;
        startedAt: number;
        preview: boolean;
        trigger?: LanSyncRunTrigger;
        report?: LanSyncReport;
        phase: LanSyncRunPhase;
        message: string;
        error?: string;
    },
): Promise<void> {
    // 预览只读扫描不写入历史,避免与真正的同步运行混在一起；但预览完成仍算一次任务扫描，
    // 更新持久化的文件夹统计 lastScan（参考 Syncthing /rest/stats/folder 的 lastScan）。
    if (input.preview) {
        if (input.phase === "done" && input.report?.cancelled !== true) {
            try {
                recordLanFolderScan(task, Date.now());
            } catch { /* 统计写入失败不影响预览 */ }
            recordLanRunRemoteCompletion(task, input.report, true, Date.now());
        }
        try {
            let failedCount = 0;
            try { failedCount = (await listLanFailedItems(plugin as any, task.id)).length; } catch { /* 读取失败项失败按 0 */ }
            recordLanFolderStatusForRun(plugin, task, {
                stats: input.report?.stats,
                plan: input.report?.plan,
                preview: true,
                phase: input.phase,
                trigger: input.trigger,
                message: input.message,
                error: input.error,
                failedCount,
                now: Date.now(),
            });
        } catch { /* 状态快照写入失败不影响预览 */ }
        try {
            await recordLanSyncNeedForRun(plugin, task, {
                report: input.report,
                preview: true,
                phase: input.phase,
                trigger: input.trigger,
                message: input.message,
                error: input.error,
                now: Date.now(),
            });
        } catch { /* 待处理清单写入失败不影响预览 */ }
        return;
    }
    const report = input.report;
    const finishedAt = Date.now();
    const skippedDetail = normalizeSkipDetails({
        skipped: report?.skipped,
        skippedDetail: report?.skippedDetail,
    });
    const record: LanSyncRunRecord = {
        id: input.id || idOf(),
        taskId: task.id,
        taskName: task.name || task.id,
        startedAt: input.startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - input.startedAt),
        trigger: normalizeTrigger(input.trigger),
        phase: input.phase,
        message: input.message,
        error: input.error,
        direction: task.direction,
        localRoot: deviceLocalRoot(task),
        remoteUrl: task.remoteUrl,
        remoteRootId: task.remoteRootId,
        details: {
            pushed: cap(report?.pushed),
            pulled: cap(report?.pulled),
            deletedRemote: cap(report?.deletedRemote),
            deletedLocal: cap(report?.deletedLocal),
            remoteDeleted: cap(report?.remoteDeleted),
            ignoredRemoteDeletes: cap(report?.ignoredRemoteDeletes),
            conflicts: cap(report?.conflicts),
            conflictCopies: cap(report?.conflictCopies),
            autoMerged: cap(report?.autoMerged),
            localChanges: cap(report?.localChanges),
            localAdditions: cap(report?.localAdditions),
            localDeletions: cap(report?.localDeletions),
            revertedLocal: cap(report?.revertedLocal),
            skipped: cap(report?.skipped),
            skippedDetail: capSkipDetail(skippedDetail),
            verify: capVerify(report?.verify),
            incomplete: report?.incomplete === true || undefined,
            partial: report?.partial === true || undefined,
            stats: capStats(report?.stats),
            planItems: report?.plan?.length || 0,
        },
    };
    await queueLanRunMutation(async () => {
        if (!lanRunStoreLifecyclePlan(false, false, true, "execute").execute) return;
        const recordPlan = lanRunStoreLifecyclePlan(false, false, true, "record");
        if (!recordPlan.prependRecord) return;
        const runs = await loadRuns(plugin);
        await saveRuns(plugin, [record, ...runs]);
    });
    if (report && input.phase !== "error") {
        try {
            recordLanRecentChangesFromReport(plugin, task, report, {now: finishedAt});
        } catch {
            /* 最近变更写入失败不影响同步记录 */
        }
    }
    try {
        recordLanFolderStatsFromReport(task, report, {
            startedAt: input.startedAt,
            finishedAt,
            phase: input.phase,
            error: input.error,
            trigger: input.trigger,
        });
    } catch {
        /* 持久化文件夹统计写入失败不影响同步记录 */
    }
    recordLanRunRemoteCompletion(task, report, false, finishedAt);
    try {
        let failedCount = 0;
        try { failedCount = (await listLanFailedItems(plugin as any, task.id)).length; } catch { /* 读取失败项失败按 0 */ }
        recordLanFolderStatusForRun(plugin, task, {
            stats: report?.stats,
            plan: report?.plan,
            preview: false,
            phase: input.phase,
            trigger: input.trigger,
            message: input.message,
            error: input.error,
            failedCount,
            now: finishedAt,
        });
    } catch { /* 状态快照写入失败不影响同步记录 */ }
    try {
        await recordLanSyncNeedForRun(plugin, task, {
            report,
            preview: false,
            phase: input.phase,
            trigger: input.trigger,
            message: input.message,
            error: input.error,
            now: finishedAt,
        });
    } catch { /* 待处理清单写入失败不影响同步记录 */ }
}

/**
 * 记录一轮预览/同步后的对端完成度快照（参考 Syncthing /rest/db/completion?device= 与
 * Syncthing Android RemoteCompletionInfo）。对端身份解析复用设备统计的 resolveLanTaskPeerIdentity。
 */
function recordLanRunRemoteCompletion(task: LanSyncTask, report: LanSyncReport | undefined, preview: boolean, finishedAt: number): void {
    try {
        const stats = report?.stats;
        if (!stats || stats.remoteCompletion === undefined || stats.remoteCompletion === null) return;
        if (!Number.isFinite(Number(stats.remoteCompletion))) return;
        const peer = resolveLanTaskPeerIdentity(task);
        if (!peer) return;
        const globalFiles = Math.max(0, Math.floor(Number(stats.inSyncFiles) || 0)) + Math.max(0, Math.floor(Number(stats.needFiles) || 0));
        const globalBytes = Math.max(0, Math.floor(Number(stats.inSyncBytes) || 0)) + Math.max(0, Math.floor(Number(stats.needBytes) || 0));
        recordLanTaskCompletion({
            taskId: task.id,
            taskName: task.name || task.id,
            deviceId: peer.deviceId,
            deviceName: peer.deviceName || peer.address,
            completion: Number(stats.remoteCompletion),
            needFiles: Number(stats.remoteNeedFiles) || 0,
            needBytes: Number(stats.remoteNeedBytes) || 0,
            localCompletion: Number(stats.completion) || 0,
            globalFiles,
            globalBytes,
            paused: (task as any).paused === true,
            preview,
            updatedAt: finishedAt,
        });
    } catch {
        /* 持久化对端完成度失败不影响同步记录 */
    }
}

export async function listLanSyncRuns(plugin: Plugin, taskId?: string): Promise<LanSyncRunRecord[]> {
    const runs = await loadRuns(plugin);
    return (taskId ? runs.filter(r => r.taskId === taskId) : runs).slice();
}

export async function clearLanSyncRuns(plugin: Plugin, taskId?: string): Promise<void> {
    let removed: LanSyncRunRecord[] = [];
    await queueLanRunMutation(async () => {
        if (!lanRunStoreLifecyclePlan(false, false, true, "execute").execute) return;
        const mode = lanRunStoreLifecyclePlan(false, false, true, taskId ? "clear-task" : "clear-all");
        const runs = await loadRuns(plugin);
        removed = taskId ? runs.filter(r => r.taskId === taskId) : runs.slice();
        const next = mode.removeTask ? runs.filter(r => r.taskId !== taskId) : mode.removeAll ? [] : runs.slice();
        await saveRuns(plugin, next);
    });
    for (const run of removed) {
        try {
            await removeLanHistoryDocLocal(run.id);
        } catch {
            /* 快照清理失败不阻断清空记录 */
        }
    }
}

export function lanTriggerLabel(trigger: LanSyncRunTrigger): string {
    if (trigger === "plan") return "计划";
    if (trigger === "auto") return "自动";
    if (trigger === "live") return "实时";
    if (trigger === "unsynced") return "未同步中心";
    return "手动";
}

export function lanPhaseLabel(run: LanSyncRunRecord): string {
    if (run.phase === "error") return "失败";
    if (run.phase === "cancelled") return "已取消";
    if (run.phase === "paused") return "已暂停";
    return "完成";
}

export function fmtLanTime(ts: number): string {
    if (!ts) return "—";
    return new Date(ts).toLocaleString();
}

export function fmtLanDuration(ms: number): string {
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    const m = Math.floor(ms / 60_000);
    const s = Math.round((ms % 60_000) / 1000);
    return `${m}m ${s}s`;
}

export function buildLanSyncHistoryReport(runs: LanSyncRunRecord[], task?: LanSyncTask): string {
    const first = runs[0];
    const title = task?.name || task?.id || first?.taskName || "全部任务";
    const localRoot = task ? deviceLocalRoot(task) : (first?.localRoot || "");
    const remoteUrl = task?.remoteUrl || first?.remoteUrl || "";
    const remoteRootId = task?.remoteRootId || first?.remoteRootId || "";
    const direction = task?.direction || first?.direction || "both";
    const lines: string[] = [
        `# 局域网同步记录`,
        "",
        `- 任务:${title}`,
        `- 本端:${localRoot || "—"}`,
        `- 对端:${remoteUrl || "—"} · ${remoteRootId || "—"}`,
        `- 方向:${direction === "push" ? "仅推送" : direction === "pull" ? "仅拉取" : "拉取推送"}`,
        `- 记录数:${runs.length}`,
        "",
    ];
    if (!runs.length) {
        lines.push("暂无同步记录。运行一次「开始同步」或「执行计划」后会在这里生成记录。");
        return lines.join("\n");
    }
    lines.push(
        "| 时间 | 任务 | 方式 | 结果 | 耗时 | 推送 | 拉取 | 删除 | 冲突 | 跳过 | 校验 |",
        "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    );
    for (const run of runs) {
        const d = run.details;
        const verify = d.verify
            ? `${d.verify.checked - d.verify.failed.length}/${d.verify.checked}${d.verify.failed.length ? `(${d.verify.failed.length} 未落地)` : ""}`
            : "—";
        lines.push(`| ${fmtLanTime(run.startedAt)} | ${run.taskName || run.taskId} | ${lanTriggerLabel(run.trigger)} | ${lanPhaseLabel(run)} | ${fmtLanDuration(run.durationMs)} | ${d.pushed.length} | ${d.pulled.length} | ${d.deletedRemote.length + d.deletedLocal.length} | ${d.conflicts.length + d.conflictCopies.length} | ${d.skipped.length} | ${verify} |`);
    }

    const skipped = runs.filter(r => r.details.skippedDetail?.length).slice(0, 10);
    if (skipped.length) {
        lines.push("", "## 跳过明细", "");
        for (const run of skipped) {
            lines.push(`### ${fmtLanTime(run.startedAt)} · ${run.taskName || run.taskId}`, "");
            const groups = new Map<string, string[]>();
            for (const item of run.details.skippedDetail) {
                const cat = lanSkipCategoryLabel(lanSkipCategory(item.reason));
                const list = groups.get(cat) || [];
                list.push(`${item.rel}${item.reason ? `（${item.reason}）` : ""}`);
                groups.set(cat, list);
            }
            for (const [cat, list] of groups) {
                lines.push(`${cat}（${list.length}）:`);
                for (const item of list) lines.push("  " + item);
            }
            lines.push("");
        }
    }

    const errors = runs.filter(r => r.phase === "error" || r.error).slice(0, 10);
    if (errors.length) {
        lines.push("", "## 最近错误", "");
        for (const run of errors) lines.push(`- ${fmtLanTime(run.startedAt)}:${run.error || run.message || "未知错误"}`);
    }
    return lines.join("\n");
}
