// 待处理项 / 对端还需 / 仅拉取本机变更清单（参考 Syncthing /rest/db/need、/rest/db/remoteneed、
// /rest/db/localchanged 与 Web GUI 的 Needed / Out of Sync Items / Local Changed Files 弹窗）。
//
// 每轮预览或同步结束时，把最终计划里的待处理动作（上传/下载/删除对端/对端已删除/冲突/跳过）、
// 对端仍需拉取或删除的路径，以及仅拉取模式下本机未回传的修改/新增/删除保存为任务最新清单。
// 清单可能包含成千上万条路径，放在库外 local-state JSON 文件（lan-sync-need.json），
// 不写入官方同步范围；每任务保留最新一份，最多 200 个任务、每清单最多 20000 项。
//
// 本插件局域网同步是文件级协议，没有 Syncthing 的块级队列与 progress/queued/rest 运行态，
// 因此只记录真实存在的路径与计划动作，不伪造进度或块级字段。
import type {Plugin} from "siyuan";
import {formatLanFileSize} from "../utils/lan-links";
import type {LanSyncReport, LanSyncTask, SyncPlanItem} from "./lan-sync";
import {deviceLocalRoot} from "../utils/sync-root";
import {
    loadLocalStateText,
    removeLocalState,
    saveLocalStateJson,
    saveLocalStateText,
} from "../utils/local-state";

export const LAN_SYNC_NEED_STORE = "lan-sync-need.json";
export const LAN_SYNC_NEED_EVENT = "syfe-lan-sync-need";
export const LAN_SYNC_NEED_MAX_TASKS = 200;
export const LAN_SYNC_NEED_MAX_ITEMS = 20000;

export type LanSyncNeedAction = "upload" | "download" | "deleteRemote" | "remoteDeleted" | "conflict" | "skip" | "other";
export type LanSyncLocalChangeKind = "modified" | "added" | "deleted";

export interface LanSyncNeedItem {
    /** 相对同步根路径（/ 分隔） */
    path: string;
    action: LanSyncNeedAction;
    size: number;
    reason?: string;
    choice?: string;
}

export interface LanSyncLocalChangeItem {
    path: string;
    change: LanSyncLocalChangeKind;
    size: number;
}

export interface LanSyncNeedSnapshot {
    taskId: string;
    taskName: string;
    /** 最近一次记录时间（毫秒） */
    updatedAt: number;
    /** 本插件快照序号（每次记录递增） */
    revision: number;
    preview: boolean;
    phase: string;
    trigger: string;
    message: string;
    error: string;
    direction: string;
    localRoot: string;
    remoteUrl: string;
    /** 是否曾有有效计划（错误且无历史计划时为 false） */
    hasData: boolean;
    /** 本轮出错且没有新计划时沿用上一次清单 */
    stale: boolean;
    /** 任一清单超过上限被截断 */
    truncated: boolean;
    /** 本端待处理项（按最终同步计划：上传/下载/删除对端/对端已删除/冲突/跳过） */
    need: LanSyncNeedItem[];
    /** 对端还需从本端拉取或删除的路径（/rest/db/remoteneed 语义） */
    remoteNeed: LanSyncNeedItem[];
    /** 仅拉取模式本机未回传的修改/新增/删除（/rest/db/localchanged 语义） */
    localChanged: LanSyncLocalChangeItem[];
}

export interface LanSyncNeedInput {
    task: Pick<LanSyncTask, "id" | "name" | "direction" | "remoteUrl"> & {localRoot?: string};
    report?: LanSyncReport;
    preview: boolean;
    phase?: string;
    trigger?: string;
    message?: string;
    error?: string;
    now?: number;
}

export interface LanSyncNeedStore {
    version: number;
    tasks: Record<string, LanSyncNeedSnapshot>;
}

export interface LanSyncNeedSummary {
    taskId: string;
    taskName: string;
    updatedAt: number;
    preview: boolean;
    phase: string;
    stale: boolean;
    hasData: boolean;
    truncated: boolean;
    needCount: number;
    remoteNeedCount: number;
    localChangedCount: number;
    uploadCount: number;
    downloadCount: number;
    deleteRemoteCount: number;
    remoteDeletedCount: number;
    conflictCount: number;
    skipCount: number;
    otherCount: number;
    modifiedCount: number;
    addedCount: number;
    deletedCount: number;
}

export interface LanSyncNeedAggregateSummary {
    totalTasks: number;
    tasksWithNeed: number;
    tasksWithRemoteNeed: number;
    tasksWithLocalChanged: number;
    needTotal: number;
    remoteNeedTotal: number;
    localChangedTotal: number;
    staleTasks: number;
    lastUpdatedAt: number;
}

function num(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

export function normalizeLanSyncNeedPath(raw: unknown): string {
    return String(raw || "")
        .replace(/\\/g, "/")
        .replace(/^\.?\//, "")
        .replace(/\/{2,}/g, "/")
        .replace(/\/$/, "")
        .trim();
}

function normalizeNeedAction(value: unknown): LanSyncNeedAction {
    return value === "upload" || value === "download" || value === "deleteRemote" || value === "remoteDeleted"
        || value === "conflict" || value === "skip" ? value : "other";
}

function actionOfPlanKind(kind: unknown): LanSyncNeedAction {
    switch (kind) {
        case "push": return "upload";
        case "pull": return "download";
        case "deleteRemote": return "deleteRemote";
        case "remoteDeleted": return "remoteDeleted";
        case "conflict": return "conflict";
        case "skip": return "skip";
        default: return "other";
    }
}

function normalizeLocalChange(value: unknown): LanSyncLocalChangeKind {
    return value === "added" || value === "deleted" ? value : "modified";
}

function emptyStore(): LanSyncNeedStore {
    return {version: 1, tasks: {}};
}

function normalizeNeedItem(raw: any): LanSyncNeedItem | null {
    if (!raw || typeof raw !== "object") return null;
    const path = normalizeLanSyncNeedPath(raw.path ?? raw.name);
    if (!path) return null;
    const item: LanSyncNeedItem = {
        path,
        action: normalizeNeedAction(raw.action),
        size: num(raw.size),
    };
    const reason = String(raw.reason || "").trim();
    if (reason) item.reason = reason;
    const choice = String(raw.choice || "").trim();
    if (choice) item.choice = choice;
    return item;
}

function normalizeLocalChangeItem(raw: any): LanSyncLocalChangeItem | null {
    if (!raw || typeof raw !== "object") return null;
    const path = normalizeLanSyncNeedPath(raw.path ?? raw.name);
    if (!path) return null;
    return {path, change: normalizeLocalChange(raw.change), size: num(raw.size)};
}

function sortAndCapNeedItems(items: LanSyncNeedItem[]): {items: LanSyncNeedItem[]; truncated: boolean} {
    const map = new Map<string, LanSyncNeedItem>();
    for (const item of items) {
        if (!item?.path) continue;
        map.set(item.path, item);
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    if (sorted.length <= LAN_SYNC_NEED_MAX_ITEMS) return {items: sorted, truncated: false};
    return {items: sorted.slice(0, LAN_SYNC_NEED_MAX_ITEMS), truncated: true};
}

function sortAndCapLocalChanges(items: LanSyncLocalChangeItem[]): {items: LanSyncLocalChangeItem[]; truncated: boolean} {
    const map = new Map<string, LanSyncLocalChangeItem>();
    for (const item of items) {
        if (!item?.path) continue;
        map.set(`${item.change}\u0000${item.path}`, item);
    }
    const sorted = Array.from(map.values()).sort((a, b) => {
        if (a.path !== b.path) return a.path.localeCompare(b.path, "zh-CN");
        return a.change.localeCompare(b.change);
    });
    if (sorted.length <= LAN_SYNC_NEED_MAX_ITEMS) return {items: sorted, truncated: false};
    return {items: sorted.slice(0, LAN_SYNC_NEED_MAX_ITEMS), truncated: true};
}

function sanitizeSnapshot(raw: any): LanSyncNeedSnapshot | null {
    if (!raw || typeof raw !== "object") return null;
    const taskId = String(raw.taskId || "").trim();
    if (!taskId) return null;
    const updatedAt = num(raw.updatedAt);
    if (updatedAt <= 0) return null;
    const need = sortAndCapNeedItems(Array.isArray(raw.need) ? raw.need.map(normalizeNeedItem).filter(Boolean) as LanSyncNeedItem[] : []);
    const remoteNeed = sortAndCapNeedItems(Array.isArray(raw.remoteNeed) ? raw.remoteNeed.map(normalizeNeedItem).filter(Boolean) as LanSyncNeedItem[] : []);
    const localChanged = sortAndCapLocalChanges(Array.isArray(raw.localChanged) ? raw.localChanged.map(normalizeLocalChangeItem).filter(Boolean) as LanSyncLocalChangeItem[] : []);
    return {
        taskId,
        taskName: String(raw.taskName || taskId),
        updatedAt,
        revision: Math.max(1, num(raw.revision)),
        preview: raw.preview === true,
        phase: String(raw.phase || "done"),
        trigger: String(raw.trigger || ""),
        message: String(raw.message || ""),
        error: String(raw.error || ""),
        direction: String(raw.direction || ""),
        localRoot: String(raw.localRoot || ""),
        remoteUrl: String(raw.remoteUrl || ""),
        hasData: raw.hasData === true,
        stale: raw.stale === true,
        truncated: raw.truncated === true || need.truncated || remoteNeed.truncated || localChanged.truncated,
        need: need.items,
        remoteNeed: remoteNeed.items,
        localChanged: localChanged.items,
    };
}

function sanitizeStore(raw: any): LanSyncNeedStore {
    const out = emptyStore();
    const tasks = raw && typeof raw === "object" ? raw.tasks : null;
    if (!tasks || typeof tasks !== "object") return out;
    const entries: LanSyncNeedSnapshot[] = [];
    for (const key of Object.keys(tasks)) {
        const snap = sanitizeSnapshot(tasks[key]);
        if (snap) entries.push(snap);
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    for (const snap of entries.slice(0, LAN_SYNC_NEED_MAX_TASKS)) out.tasks[snap.taskId] = snap;
    return out;
}

function pruneStore(store: LanSyncNeedStore): void {
    const entries = Object.values(store.tasks).sort((a, b) => b.updatedAt - a.updatedAt);
    if (entries.length > LAN_SYNC_NEED_MAX_TASKS) {
        const trimmed: Record<string, LanSyncNeedSnapshot> = {};
        for (const item of entries.slice(0, LAN_SYNC_NEED_MAX_TASKS)) trimmed[item.taskId] = item;
        store.tasks = trimmed;
    }
}

/** 0.6.1070：待处理清单读改写串行队列生命周期计划。记录运行快照、清空单任务、清空全部与测试恢复都排队依次执行，后一个操作在前一个保存结束后重新从磁盘读取；单个操作失败时原始调用仍收到拒绝，但队列必须续链让后续操作继续；恢复原始存储前等待队列排空。 */
export type LanNeedMutationPhase = "enqueue" | "execute" | "settle-ok" | "settle-error" | "restore";
export interface LanNeedMutationPlan {
    proceed: boolean;
    waitPrevious: boolean;
    execute: boolean;
    keepQueueAlive: boolean;
    preserveCallerError: boolean;
    waitBeforeRestore: boolean;
}
export function lanNeedMutationLifecyclePlan(phase: LanNeedMutationPhase): LanNeedMutationPlan {
    const off: LanNeedMutationPlan = {proceed: false, waitPrevious: false, execute: false, keepQueueAlive: false, preserveCallerError: false, waitBeforeRestore: false};
    const known: LanNeedMutationPhase[] = ["enqueue", "execute", "settle-ok", "settle-error", "restore"];
    if (!known.includes(phase)) return off;
    if (phase === "enqueue") return {proceed: true, waitPrevious: true, execute: false, keepQueueAlive: false, preserveCallerError: false, waitBeforeRestore: false};
    if (phase === "execute") return {proceed: true, waitPrevious: false, execute: true, keepQueueAlive: false, preserveCallerError: false, waitBeforeRestore: false};
    if (phase === "settle-ok") return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: true, preserveCallerError: false, waitBeforeRestore: false};
    if (phase === "settle-error") return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: true, preserveCallerError: true, waitBeforeRestore: false};
    return {proceed: true, waitPrevious: false, execute: false, keepQueueAlive: false, preserveCallerError: false, waitBeforeRestore: true};
}

/** 测试用：0.6.1070 待处理清单读改写串行队列与失败续链门控（8 项）。 */
export function lanNeedMutationLifecycle1070ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const enqueue = lanNeedMutationLifecyclePlan("enqueue");
    const execute = lanNeedMutationLifecyclePlan("execute");
    const ok = lanNeedMutationLifecyclePlan("settle-ok");
    const err = lanNeedMutationLifecyclePlan("settle-error");
    const restore = lanNeedMutationLifecyclePlan("restore");
    const unknown = lanNeedMutationLifecyclePlan("unknown" as LanNeedMutationPhase);
    const off = (p: LanNeedMutationPlan): boolean => !p.proceed && !p.waitPrevious && !p.execute && !p.keepQueueAlive && !p.preserveCallerError && !p.waitBeforeRestore;
    const checks = [
        {name: "待处理清单变更入队时等待前一操作结束保持读改写顺序", pass: enqueue.proceed === true && enqueue.waitPrevious === true && enqueue.execute === false},
        {name: "队列轮到当前操作时才允许真正执行读改写", pass: execute.proceed === true && execute.execute === true && execute.waitPrevious === false},
        {name: "操作成功后标记队列存活允许后续操作继续", pass: ok.proceed === true && ok.keepQueueAlive === true && ok.preserveCallerError === false},
        {name: "操作失败时原始调用仍保留拒绝错误", pass: err.proceed === true && err.preserveCallerError === true},
        {name: "操作失败后队列仍继续存活不阻断后续排队的记录或清空", pass: err.keepQueueAlive === true && err.execute === false},
        {name: "测试恢复原始存储前等待队列排空", pass: restore.proceed === true && restore.waitBeforeRestore === true && restore.execute === false},
        {name: "恢复阶段不重新执行操作、不清空前序队列且不改变调用错误语义", pass: restore.keepQueueAlive === false && restore.preserveCallerError === false && restore.waitPrevious === false},
        {name: "未知队列阶段一律拒绝且不等待、不执行、不续链、不保留错误、不等恢复", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

let needMutationChain: Promise<void> = Promise.resolve();

function queueLanSyncNeedMutation<T>(task: () => Promise<T>): Promise<T> {
    const begin = lanNeedMutationLifecyclePlan("enqueue");
    if (!begin.proceed) return Promise.reject(new Error("待处理清单写队列不可用"));
    const run = begin.waitPrevious ? needMutationChain.then(task, task) : task();
    needMutationChain = run.then(
        () => {
            const done = lanNeedMutationLifecyclePlan("settle-ok");
            if (!done.keepQueueAlive) throw new Error("待处理清单写队列未续链");
        },
        () => {
            const failed = lanNeedMutationLifecyclePlan("settle-error");
            if (!failed.keepQueueAlive) throw new Error("待处理清单写队列失败后未续链");
        },
    );
    return run;
}

export async function loadLanSyncNeedStore(plugin?: Plugin): Promise<LanSyncNeedStore> {
    try {
        const raw = await loadLocalStateText(LAN_SYNC_NEED_STORE);
        if (!raw) return emptyStore();
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        return sanitizeStore(parsed);
    } catch {
        return emptyStore();
    }
}

export async function saveLanSyncNeedStore(store: LanSyncNeedStore): Promise<void> {
    pruneStore(store);
    await saveLocalStateJson(LAN_SYNC_NEED_STORE, JSON.stringify({
        version: 1,
        tasks: store.tasks,
    }));
    try {
        if (typeof window !== "undefined" && typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent(LAN_SYNC_NEED_EVENT, {
                detail: {count: Object.keys(store.tasks).length},
            }));
        }
    } catch { /* 非浏览器环境忽略 */ }
}

function planSize(item: SyncPlanItem | undefined): number {
    if (!item) return 0;
    return Math.max(num(item.size), num(item.remoteSize));
}

function planNeedItem(rel: string, item: SyncPlanItem | undefined, action?: LanSyncNeedAction): LanSyncNeedItem {
    const out: LanSyncNeedItem = {
        path: rel,
        action: action || actionOfPlanKind(item?.kind),
        size: planSize(item),
    };
    const reason = String(item?.reason || "").trim();
    if (reason) out.reason = reason;
    const choice = String(item?.choice || "").trim();
    if (choice) out.choice = choice;
    return out;
}

/** 旧报告/手工构造报告没有 remoteNeedPaths 时，按最终计划的完成情况推导对端还需路径（近似）。 */
function deriveRemoteNeedPaths(report: LanSyncReport | undefined, plan: SyncPlanItem[], preview: boolean): string[] {
    if (!Array.isArray(plan)) return [];
    const explicit = report?.remoteNeedPaths;
    if (Array.isArray(explicit)) return explicit.map(normalizeLanSyncNeedPath).filter(Boolean);
    const done = new Set<string>();
    if (!preview && report) {
        for (const rel of report.pushed || []) done.add(normalizeLanSyncNeedPath(rel));
        for (const rel of report.deletedRemote || []) done.add(normalizeLanSyncNeedPath(rel));
        for (const rel of report.autoMerged || []) done.add(normalizeLanSyncNeedPath(rel));
        for (const pair of report.renamedRemote || []) {
            for (const part of String(pair || "").split("→")) {
                const rel = normalizeLanSyncNeedPath(part);
                if (rel) done.add(rel);
            }
        }
    }
    const out: string[] = [];
    for (const item of plan) {
        const rel = normalizeLanSyncNeedPath(item?.path);
        if (!rel || done.has(rel)) continue;
        if (item.kind === "push" || item.kind === "deleteRemote") out.push(rel);
        else if (item.kind === "conflict" && item.choice !== "keepRemote" && item.choice !== "deleteLocal") out.push(rel);
        else if (item.kind === "skip" && item.choice !== "keepRemote" && item.choice !== "deleteLocal") out.push(rel);
    }
    return out;
}

/** 由一轮预览/同步报告构造待处理清单（纯函数，便于诊断与测试复用）。
 *  report 没有可用计划（例如扫描前出错）时沿用 previous 的清单并标记 stale。 */
export function buildLanSyncNeedSnapshot(
    input: LanSyncNeedInput,
    previous?: LanSyncNeedSnapshot | null,
): LanSyncNeedSnapshot {
    const now = Math.max(1, num(input.now) || Date.now());
    const task = input.task || ({} as LanSyncNeedInput["task"]);
    const taskId = String(task.id || "").trim();
    const taskName = String(task.name || taskId);
    const report = input.report;
    const plan = Array.isArray(report?.plan) ? report!.plan : [];
    const hasPlanArrays = !!report && (
        plan.length > 0
        || report.stats !== undefined
        || (report.localChanges?.length || 0) > 0
        || (report.localAdditions?.length || 0) > 0
        || (report.localDeletions?.length || 0) > 0
        || Array.isArray(report.remoteNeedPaths)
    );
    const fresh = hasPlanArrays;
    const prev = previous || null;

    let need: LanSyncNeedItem[] = [];
    let remoteNeed: LanSyncNeedItem[] = [];
    let localChanged: LanSyncLocalChangeItem[] = [];
    let truncated = false;
    const hasData = fresh || prev?.hasData === true;

    if (fresh) {
        const planByPath = new Map<string, SyncPlanItem>();
        const needMap = new Map<string, LanSyncNeedItem>();
        for (const item of plan) {
            const rel = normalizeLanSyncNeedPath(item?.path);
            if (!rel) continue;
            planByPath.set(rel, item);
            needMap.set(rel, planNeedItem(rel, item));
        }
        const needCapped = sortAndCapNeedItems(Array.from(needMap.values()));
        need = needCapped.items;
        truncated = truncated || needCapped.truncated;

        const remoteMap = new Map<string, LanSyncNeedItem>();
        for (const rel of deriveRemoteNeedPaths(report, plan, input.preview === true)) {
            if (!rel) continue;
            remoteMap.set(rel, planNeedItem(rel, planByPath.get(rel)));
        }
        const remoteCapped = sortAndCapNeedItems(Array.from(remoteMap.values()));
        remoteNeed = remoteCapped.items;
        truncated = truncated || remoteCapped.truncated;

        const changeMap = new Map<string, LanSyncLocalChangeItem>();
        const addChanges = (paths: string[] | undefined, change: LanSyncLocalChangeKind): void => {
            for (const raw of paths || []) {
                const rel = normalizeLanSyncNeedPath(raw);
                if (!rel) continue;
                changeMap.set(rel, {path: rel, change, size: planSize(planByPath.get(rel))});
            }
        };
        addChanges(report?.localChanges, "modified");
        addChanges(report?.localAdditions, "added");
        addChanges(report?.localDeletions, "deleted");
        const localCapped = sortAndCapLocalChanges(Array.from(changeMap.values()));
        localChanged = localCapped.items;
        truncated = truncated || localCapped.truncated;
    } else if (prev) {
        need = prev.need.map(item => ({...item}));
        remoteNeed = prev.remoteNeed.map(item => ({...item}));
        localChanged = prev.localChanged.map(item => ({...item}));
        truncated = prev.truncated;
    }

    return {
        taskId,
        taskName,
        updatedAt: now,
        revision: (num(prev?.revision) || 0) + 1,
        preview: input.preview === true,
        phase: String(input.phase || "done"),
        trigger: String(input.trigger || ""),
        message: String(input.message || ""),
        error: String(input.error || ""),
        direction: String(task.direction || ""),
        localRoot: String(task.localRoot || ""),
        remoteUrl: String(task.remoteUrl || ""),
        hasData,
        stale: !fresh && !!prev,
        truncated,
        need,
        remoteNeed,
        localChanged,
    };
}

/** 记录一轮运行后的待处理清单（写库外 local-state 文件，失败抛错由调用方吞掉）。 */
export async function recordLanSyncNeedForRun(
    plugin: Plugin | undefined,
    task: LanSyncTask,
    input: Omit<LanSyncNeedInput, "task">,
): Promise<LanSyncNeedSnapshot | null> {
    if (!task?.id) return null;
    return await queueLanSyncNeedMutation(async (): Promise<LanSyncNeedSnapshot | null> => {
        if (!lanNeedMutationLifecyclePlan("execute").execute) return null;
        const store = await loadLanSyncNeedStore(plugin);
        const previous = store.tasks[task.id] || null;
        const snap = buildLanSyncNeedSnapshot({
            ...input,
            task: {
                id: task.id,
                name: task.name || task.id,
                direction: task.direction,
                remoteUrl: task.remoteUrl,
                localRoot: deviceLocalRoot(task),
            },
        }, previous);
        store.tasks[snap.taskId] = snap;
        await saveLanSyncNeedStore(store);
        return snap;
    });
}

export async function getLanSyncNeedSnapshot(plugin: Plugin | undefined, taskId: string): Promise<LanSyncNeedSnapshot | undefined> {
    const store = await loadLanSyncNeedStore(plugin);
    const snap = store.tasks[String(taskId || "")];
    return snap ? {...snap, need: snap.need.map(i => ({...i})), remoteNeed: snap.remoteNeed.map(i => ({...i})), localChanged: snap.localChanged.map(i => ({...i}))} : undefined;
}

export async function listLanSyncNeedSnapshots(plugin?: Plugin): Promise<LanSyncNeedSnapshot[]> {
    const store = await loadLanSyncNeedStore(plugin);
    return Object.values(store.tasks)
        .map(s => ({...s, need: s.need.map(i => ({...i})), remoteNeed: s.remoteNeed.map(i => ({...i})), localChanged: s.localChanged.map(i => ({...i}))}))
        .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function clearLanSyncNeedSnapshot(plugin: Plugin | undefined, taskId: string): Promise<void> {
    await queueLanSyncNeedMutation(async () => {
        if (!lanNeedMutationLifecyclePlan("execute").execute) return;
        const store = await loadLanSyncNeedStore(plugin);
        if (!store.tasks[String(taskId || "")]) return;
        delete store.tasks[String(taskId || "")];
        await saveLanSyncNeedStore(store);
    });
}

export async function clearAllLanSyncNeedSnapshots(plugin?: Plugin): Promise<void> {
    await queueLanSyncNeedMutation(async () => {
        if (!lanNeedMutationLifecyclePlan("execute").execute) return;
        const store = await loadLanSyncNeedStore(plugin);
        if (!Object.keys(store.tasks).length) return;
        await saveLanSyncNeedStore(emptyStore());
    });
}

/** 读取原始存储文本（测试备份/恢复用）。 */
export async function readLanSyncNeedStoreRawForTest(): Promise<string | null> {
    try {
        return await loadLocalStateText(LAN_SYNC_NEED_STORE);
    } catch {
        return null;
    }
}

/** 恢复原始存储文本（测试备份/恢复用）；raw 为 null 时删除文件。 */
export async function restoreLanSyncNeedStoreRawForTest(raw: string | null): Promise<void> {
    if (lanNeedMutationLifecyclePlan("restore").waitBeforeRestore) {
        await needMutationChain.catch(() => undefined);
    }
    try {
        if (raw === null) await removeLocalState(LAN_SYNC_NEED_STORE);
        else await saveLocalStateText(LAN_SYNC_NEED_STORE, raw);
    } catch { /* 忽略 */ }
}

export function summarizeLanSyncNeed(snap: LanSyncNeedSnapshot): LanSyncNeedSummary {
    const out: LanSyncNeedSummary = {
        taskId: snap.taskId,
        taskName: snap.taskName,
        updatedAt: snap.updatedAt,
        preview: snap.preview,
        phase: snap.phase,
        stale: snap.stale,
        hasData: snap.hasData,
        truncated: snap.truncated,
        needCount: snap.need.length,
        remoteNeedCount: snap.remoteNeed.length,
        localChangedCount: snap.localChanged.length,
        uploadCount: 0,
        downloadCount: 0,
        deleteRemoteCount: 0,
        remoteDeletedCount: 0,
        conflictCount: 0,
        skipCount: 0,
        otherCount: 0,
        modifiedCount: 0,
        addedCount: 0,
        deletedCount: 0,
    };
    for (const item of snap.need) {
        if (item.action === "upload") out.uploadCount++;
        else if (item.action === "download") out.downloadCount++;
        else if (item.action === "deleteRemote") out.deleteRemoteCount++;
        else if (item.action === "remoteDeleted") out.remoteDeletedCount++;
        else if (item.action === "conflict") out.conflictCount++;
        else if (item.action === "skip") out.skipCount++;
        else out.otherCount++;
    }
    for (const item of snap.localChanged) {
        if (item.change === "modified") out.modifiedCount++;
        else if (item.change === "added") out.addedCount++;
        else out.deletedCount++;
    }
    return out;
}

export async function getLanSyncNeedSummaries(plugin?: Plugin): Promise<Record<string, LanSyncNeedSummary>> {
    const out: Record<string, LanSyncNeedSummary> = {};
    for (const snap of await listLanSyncNeedSnapshots(plugin)) out[snap.taskId] = summarizeLanSyncNeed(snap);
    return out;
}

export function summarizeLanSyncNeedSnapshots(snapshots: LanSyncNeedSnapshot[]): LanSyncNeedAggregateSummary {
    const out: LanSyncNeedAggregateSummary = {
        totalTasks: 0,
        tasksWithNeed: 0,
        tasksWithRemoteNeed: 0,
        tasksWithLocalChanged: 0,
        needTotal: 0,
        remoteNeedTotal: 0,
        localChangedTotal: 0,
        staleTasks: 0,
        lastUpdatedAt: 0,
    };
    for (const snap of snapshots || []) {
        if (!snap) continue;
        const s = summarizeLanSyncNeed(snap);
        out.totalTasks++;
        if (s.needCount > 0) out.tasksWithNeed++;
        if (s.remoteNeedCount > 0) out.tasksWithRemoteNeed++;
        if (s.localChangedCount > 0) out.tasksWithLocalChanged++;
        out.needTotal += s.needCount;
        out.remoteNeedTotal += s.remoteNeedCount;
        out.localChangedTotal += s.localChangedCount;
        if (snap.stale) out.staleTasks++;
        if (snap.updatedAt > out.lastUpdatedAt) out.lastUpdatedAt = snap.updatedAt;
    }
    return out;
}

export function lanSyncNeedActionLabel(action: string): string {
    switch (action) {
        case "upload": return "上传到对端";
        case "download": return "从对端下载";
        case "deleteRemote": return "删除对端文件";
        case "remoteDeleted": return "对端已删除（本机保留）";
        case "conflict": return "冲突待处理";
        case "skip": return "跳过";
        default: return "其它";
    }
}

export function lanSyncLocalChangeLabel(change: string): string {
    switch (change) {
        case "added": return "本机新增";
        case "deleted": return "本机删除";
        case "modified": return "本机修改";
        default: return change || "变更";
    }
}

export function lanSyncNeedTriggerLabel(trigger: string, preview: boolean): string {
    if (preview) return "预览/计划";
    switch (trigger) {
        case "manual": return "手动同步";
        case "auto": return "自动同步";
        case "live": return "实时同步";
        case "unsynced": return "未同步中心";
        default: return trigger || "同步";
    }
}

export function formatLanSyncNeedBytes(bytes: number): string {
    return formatLanFileSize(bytes);
}

export function formatLanSyncNeedTime(ms: number): string {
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

export function formatLanSyncNeedBrief(summary: LanSyncNeedSummary): string {
    if (!summary || !summary.hasData) return "尚无待处理清单";
    let needPart = `待处理 ${summary.needCount} 项`;
    if (summary.needCount > 0) {
        const detail: string[] = [
            `上传 ${summary.uploadCount}`,
            `下载 ${summary.downloadCount}`,
            `删除对端 ${summary.deleteRemoteCount}`,
        ];
        if (summary.remoteDeletedCount > 0) detail.push(`对端已删 ${summary.remoteDeletedCount}`);
        if (summary.conflictCount > 0) detail.push(`冲突 ${summary.conflictCount}`);
        if (summary.skipCount > 0) detail.push(`跳过 ${summary.skipCount}`);
        if (summary.otherCount > 0) detail.push(`其它 ${summary.otherCount}`);
        needPart += `（${detail.join(" / ")}）`;
    }
    const parts: string[] = [needPart];
    parts.push(`对端还需 ${summary.remoteNeedCount} 项`);
    parts.push(`仅拉取本机变更 ${summary.localChangedCount} 项`);
    if (summary.stale) parts.push("沿用上次清单");
    if (summary.truncated) parts.push("已截断");
    return parts.join(" · ");
}

export function formatLanSyncNeedSummaryDetail(summary: LanSyncNeedAggregateSummary): string {
    if (!summary || summary.totalTasks <= 0) return "暂无待处理清单（运行一次计划同步或同步后生成）";
    return `${summary.totalTasks} 个任务 · 有本端待处理 ${summary.tasksWithNeed} · 有对端还需 ${summary.tasksWithRemoteNeed}`
        + ` · 有仅拉取变更 ${summary.tasksWithLocalChanged} · 待处理合计 ${summary.needTotal} 项`
        + ` · 对端还需合计 ${summary.remoteNeedTotal} 项 · 仅拉取变更合计 ${summary.localChangedTotal} 项`
        + (summary.staleTasks ? ` · 沿用上次清单 ${summary.staleTasks}` : "")
        + ` · 最近更新 ${formatLanSyncNeedTime(summary.lastUpdatedAt)}`;
}

export function formatLanSyncNeedReportLines(snapshots: LanSyncNeedSnapshot[]): string[] {
    if (!snapshots.length) return ["  - 暂无待处理清单。"];
    const lines: string[] = [];
    for (const snap of snapshots.slice(0, 50)) {
        const s = summarizeLanSyncNeed(snap);
        lines.push(`  - ${snap.taskName || snap.taskId}: ${snap.preview ? "预览/计划" : "同步"} · 触发 ${lanSyncNeedTriggerLabel(snap.trigger, snap.preview)} · 更新 ${formatLanSyncNeedTime(snap.updatedAt)} · 第 ${snap.revision} 次${snap.stale ? " · 沿用上次清单" : ""}${snap.truncated ? " · 已截断" : ""}`);
        if (!snap.hasData) {
            lines.push("    - 尚无待处理清单（任务在扫描前结束或出错）");
            continue;
        }
        lines.push(`    - 机制:本端待处理 ${s.needCount} 项（上传 ${s.uploadCount} · 下载 ${s.downloadCount} · 删除对端 ${s.deleteRemoteCount} · 对端已删 ${s.remoteDeletedCount} · 冲突 ${s.conflictCount} · 跳过 ${s.skipCount}${s.otherCount ? ` · 其它 ${s.otherCount}` : ""}） · 对端还需 ${s.remoteNeedCount} 项 · 仅拉取本机变更 ${s.localChangedCount} 项（修改 ${s.modifiedCount} · 新增 ${s.addedCount} · 删除 ${s.deletedCount}）`);
        const appendSamples = (label: string, list: Array<{path: string; detail: string}>): void => {
            if (!list.length) return;
            const sample = list.slice(0, 8);
            lines.push(`    - ${label}:`);
            for (const item of sample) lines.push(`      - ${item.path}（${item.detail}）`);
            if (list.length > sample.length) lines.push(`      - …另 ${list.length - sample.length} 项`);
        };
        appendSamples("本端待处理项", snap.need.map(item => ({
            path: item.path,
            detail: [lanSyncNeedActionLabel(item.action), formatLanSyncNeedBytes(item.size), item.reason || "", item.choice ? `选择=${item.choice}` : ""].filter(Boolean).join("，"),
        })));
        appendSamples("对端还需", snap.remoteNeed.map(item => ({
            path: item.path,
            detail: [lanSyncNeedActionLabel(item.action), formatLanSyncNeedBytes(item.size), item.reason || ""].filter(Boolean).join("，"),
        })));
        appendSamples("仅拉取本机变更", snap.localChanged.map(item => ({
            path: item.path,
            detail: [lanSyncLocalChangeLabel(item.change), formatLanSyncNeedBytes(item.size)].join("，"),
        })));
        if (snap.error) lines.push(`    - 最近错误: ${snap.error}`);
    }
    return lines;
}