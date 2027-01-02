// 侧栏「局域网收发」面板的文件监控与发送记录。
//
// 用户添加文件或文件夹后，面板会周期性扫描这些路径：
// - 用 mtimeMs + size 作为文件版本(revision)，与上次扫描结果比较可感知文件是否被修改；
// - 以文件绝对路径为键记录「是否发送过 / 发给了谁 / 发送时的版本」；
// - 发送后文件再次被修改，则状态变为「已修改·待重发」。
// 数据保存在插件数据文件 lan-transfer-watch.json 中（按工作空间隔离）。
import type {Plugin} from "siyuan";
import {formatLanFileSize} from "../utils/lan-links";
import {getNativeRequire} from "../utils/native-require";

export const LAN_TRANSFER_STATE_FILE = "lan-transfer-watch.json";
const MAX_SCAN_FILES = 5000;

export interface LanTransferSource {
    id: string;
    path: string;
    addedAt: number;
}

export interface LanTransferSeen {
    revision: string;
    size: number;
    mtimeMs: number;
    seenAt: number;
}

export interface LanTransferSentRecord {
    revision: string;
    size: number;
    mtimeMs: number;
    sentAt: number;
    deviceName: string;
    deviceUrl: string;
    transferId: string;
}

export interface LanTransferConnection {
    /** peer: 发现的附近设备（按 deviceId 匹配）；manual: 手动粘贴连接码 */
    kind: "peer" | "manual";
    peerId?: string;
    name: string;
    baseUrl: string;
    token: string;
    updatedAt: number;
}

export interface LanTransferTrackState {
    sources: LanTransferSource[];
    /** fileKey -> 发送记录（保留最近一次成功发送） */
    sent: Record<string, LanTransferSentRecord>;
    /** fileKey -> 上次扫描看到的版本 */
    seen: Record<string, LanTransferSeen>;
    /** fileKey -> 上次检测到修改的时间（发送成功后清除） */
    changed: Record<string, number>;
    /** 上一次选择/连接的发送目标，面板重开或插件重启后恢复 */
    connection: LanTransferConnection | null;
}

export type LanTransferFileStatus = "unsent" | "sent" | "modified";

export interface LanTransferFileView {
    /** 文件唯一标识：绝对路径（目录 + 文件名）；只要路径和文件名相同即视为同一个文件 */
    path: string;
    sourceId: string;
    sourcePath: string;
    /** 文件名（不含目录） */
    fileName: string;
    /** 所在目录 */
    dirPath: string;
    /** 文件类型标签，如 TXT 文件 */
    kind: string;
    rel: string;
    size: number;
    mtimeMs: number;
    revision: string;
    status: LanTransferFileStatus;
    /** 是否曾经发送成功过（用于区分「修改后待重发」和「未发送」） */
    sentBefore: boolean;
    sentAt: number;
    sentDeviceName: string;
    sentDeviceUrl: string;
    changedAt: number;
}

export interface LanTransferScanResult {
    files: LanTransferFileView[];
    errors: Array<{sourceId: string; path: string; error: string}>;
    /** 本轮新检测到修改的文件数 */
    changedCount: number;
    /** 是否有需要落盘的状态变化 */
    dirty: boolean;
}

export interface LanTransferSentMeta {
    deviceName: string;
    deviceUrl: string;
    transferId: string;
    sentAt?: number;
}

export function emptyLanTransferState(): LanTransferTrackState {
    return {sources: [], sent: {}, seen: {}, changed: {}, connection: null};
}

export function normalizeLanTransferConnection(raw: any): LanTransferConnection | null {
    if (!raw || typeof raw !== "object") return null;
    const baseUrl = String(raw.baseUrl || "").trim().replace(/\/+$/, "");
    const token = String(raw.token || "").trim();
    if (!baseUrl || !token) return null;
    const peerId = String(raw.peerId || "").trim();
    const kind: LanTransferConnection["kind"] = raw.kind === "peer" && peerId ? "peer" : "manual";
    const fallbackName = kind === "manual"
        ? `手动 ${baseUrl.replace(/^https?:\/\//, "")}`
        : "局域网设备";
    return {
        kind,
        peerId: kind === "peer" ? peerId : undefined,
        name: String(raw.name || "").trim() || fallbackName,
        baseUrl,
        token,
        updatedAt: Number(raw.updatedAt) || Date.now(),
    };
}

function asRecord<T>(value: any): Record<string, T> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, T>;
}

export async function loadLanTransferState(plugin: Plugin): Promise<LanTransferTrackState> {
    const state = emptyLanTransferState();
    try {
        const raw = await plugin.loadData(LAN_TRANSFER_STATE_FILE);
        if (!raw || typeof raw !== "object") return state;
        if (Array.isArray(raw.sources)) {
            for (const item of raw.sources) {
                if (!item || typeof item.path !== "string" || !item.path.trim()) continue;
                const id = String(item.id || "").trim() || `src${state.sources.length + 1}`;
                if (state.sources.some(s => s.path === item.path || s.id === id)) continue;
                state.sources.push({id, path: String(item.path), addedAt: Number(item.addedAt) || Date.now()});
            }
        }
        state.sent = asRecord<LanTransferSentRecord>(raw.sent);
        state.seen = asRecord<LanTransferSeen>(raw.seen);
        state.changed = asRecord<number>(raw.changed);
        state.connection = normalizeLanTransferConnection((raw as any).connection);
    } catch {
        // 数据文件不存在或损坏时从空状态开始
    }
    return state;
}

interface LanTransferStatePersistSnapshot {
    sources: LanTransferSource[];
    sent: Record<string, LanTransferSentRecord>;
    seen: Record<string, LanTransferSeen>;
    changed: Record<string, number>;
    connection: LanTransferConnection | null;
}

function snapshotLanTransferState(state: LanTransferTrackState): LanTransferStatePersistSnapshot {
    return {
        sources: (Array.isArray(state.sources) ? state.sources : []).map(s => ({...s})),
        sent: {...(state.sent || {})},
        seen: {...(state.seen || {})},
        changed: {...(state.changed || {})},
        connection: state.connection ? {...state.connection} : null,
    };
}

async function writeLanTransferStateSnapshotStrict(plugin: Plugin, snapshot: LanTransferStatePersistSnapshot): Promise<void> {
    await plugin.saveData(LAN_TRANSFER_STATE_FILE, {
        sources: snapshot.sources,
        sent: snapshot.sent,
        seen: snapshot.seen,
        changed: snapshot.changed,
        connection: snapshot.connection || null,
    });
}

/** 0.6.1087：收发状态写盘串行化与入队快照门控。周期保存、发送进度保存与来源新增/移除的严格写入共用同一写盘链，入队时冻结当前状态快照并按顺序写入，避免较早的慢写盘在较新写盘之后完成而覆盖新状态；严格写入失败保留向调用方抛错供来源操作回滚，普通保存失败仅记录日志；两类失败都由队列吸收且不阻断后续写入。 */
export type LanTransferPersistPhase = "enqueue" | "execute" | "settle-ok" | "settle-error";
export interface LanTransferPersistPlan {
    proceed: boolean;
    waitPrevious: boolean;
    snapshotNow: boolean;
    writeFrozen: boolean;
    keepQueueAlive: boolean;
    logError: boolean;
    absorbError: boolean;
    preserveCallerError: boolean;
}
export function lanTransferPersistLifecyclePlan(strict: boolean, phase: LanTransferPersistPhase): LanTransferPersistPlan {
    const off: LanTransferPersistPlan = {proceed: false, waitPrevious: false, snapshotNow: false, writeFrozen: false, keepQueueAlive: false, logError: false, absorbError: false, preserveCallerError: false};
    const known: LanTransferPersistPhase[] = ["enqueue", "execute", "settle-ok", "settle-error"];
    if (!known.includes(phase)) return off;
    if (phase === "enqueue") return {...off, proceed: true, waitPrevious: true, snapshotNow: true};
    if (phase === "execute") return {...off, proceed: true, writeFrozen: true};
    if (phase === "settle-ok") return {...off, proceed: true, keepQueueAlive: true};
    return {...off, proceed: true, keepQueueAlive: true, logError: true, absorbError: true, preserveCallerError: strict === true};
}

/** 测试用：0.6.1087 收发状态写盘串行化与入队快照门控（8 项）。 */
export function lanTransferPersistLifecycle1087ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanTransferPersistLifecyclePlan;
    const enq = p(true, "enqueue");
    const exec = p(true, "execute");
    const ok = p(true, "settle-ok");
    const errStrict = p(true, "settle-error");
    const errBest = p(false, "settle-error");
    const unk = p(true, "unknown" as LanTransferPersistPhase);
    const off = (x: LanTransferPersistPlan): boolean => !x.proceed && !x.waitPrevious && !x.snapshotNow && !x.writeFrozen && !x.keepQueueAlive && !x.logError && !x.absorbError && !x.preserveCallerError;
    const checks = [
        {name: "收发状态写盘入队时冻结当前状态快照并等待前序写盘", pass: enq.proceed === true && enq.waitPrevious === true && enq.snapshotNow === true && enq.writeFrozen === false},
        {name: "收发状态写盘轮到执行时才把已冻结快照写入磁盘", pass: exec.proceed === true && exec.writeFrozen === true && exec.snapshotNow === false && exec.waitPrevious === false},
        {name: "收发状态严格写入失败保留原始调用拒绝且仍记录日志", pass: errStrict.proceed === true && errStrict.preserveCallerError === true && errStrict.logError === true && errStrict.absorbError === true},
        {name: "收发状态严格写入失败后保存队列继续存活供后续写入", pass: errStrict.keepQueueAlive === true && errStrict.writeFrozen === false && ok.keepQueueAlive === true},
        {name: "收发状态普通保存失败仅记录日志不向调用方抛错", pass: errBest.proceed === true && errBest.logError === true && errBest.preserveCallerError === false && errBest.absorbError === true},
        {name: "收发状态写盘成功后队列继续存活", pass: ok.proceed === true && ok.keepQueueAlive === true && ok.preserveCallerError === false && ok.logError === false},
        {name: "收发状态写盘失败被队列吸收不阻断后续写入", pass: errStrict.absorbError === true && errBest.absorbError === true && errStrict.keepQueueAlive === true && errBest.keepQueueAlive === true},
        {name: "未知收发状态持久化阶段拒绝全部动作", pass: off(unk)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

/**
 * 0.6.1121：收发状态写盘链共享运行时生命周期计划。
 * 状态写盘队列尾 Promise 提升到全局运行时；热更新后新旧 bundle 共用同一条串行写盘链，周期保存、发送进度保存与来源新增/移除的严格写入按共享入队顺序依次写入各自冻结的快照，避免旧 bundle 较晚入队的旧快照与新 bundle 新状态并发写盘后覆盖新状态；失败保留严格调用方原始拒绝、普通保存仅记录日志由链吸收，两类失败都保持共享队列存活。
 */
export type LanTransferPersistSharedRuntimePhase = "init-existing" | "init-new" | "enqueue" | "execute" | "settle-ok" | "settle-error";
export interface LanTransferPersistSharedRuntimePlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    waitPrevious: boolean;
    linkSharedTail: boolean;
    execute: boolean;
    keepQueueAlive: boolean;
    logError: boolean;
    absorbError: boolean;
    preserveCallerError: boolean;
}
export function lanTransferPersistSharedRuntimeLifecyclePlan(sharedValid: boolean, strict: boolean, tailCurrent: boolean, phase: LanTransferPersistSharedRuntimePhase): LanTransferPersistSharedRuntimePlan {
    const off: LanTransferPersistSharedRuntimePlan = {proceed: false, reuseShared: false, createShared: false, waitPrevious: false, linkSharedTail: false, execute: false, keepQueueAlive: false, logError: false, absorbError: false, preserveCallerError: false};
    const known: LanTransferPersistSharedRuntimePhase[] = ["init-existing", "init-new", "enqueue", "execute", "settle-ok", "settle-error"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "enqueue") return {...off, proceed: true, waitPrevious: true, linkSharedTail: true};
    if (phase === "execute") return tailCurrent === true ? {...off, proceed: true, execute: true} : off;
    if (phase === "settle-ok") return {...off, proceed: true, keepQueueAlive: true};
    return {...off, proceed: true, keepQueueAlive: true, logError: true, absorbError: true, preserveCallerError: strict === true};
}
export function lanTransferPersistSharedRuntimeLifecycle1121ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanTransferPersistSharedRuntimeLifecyclePlan;
    const initOld = p(true, true, true, "init-existing");
    const initOldMissing = p(false, true, true, "init-existing");
    const initNew = p(false, true, false, "init-new");
    const initNewExisting = p(true, true, true, "init-new");
    const enqLive = p(true, true, true, "enqueue");
    const enqInvalid = p(false, true, true, "enqueue");
    const execLive = p(true, true, true, "execute");
    const execInvalid = p(true, true, false, "execute");
    const okLive = p(true, true, true, "settle-ok");
    const errStrict = p(true, true, true, "settle-error");
    const errBest = p(true, false, true, "settle-error");
    const settleInvalid = p(false, true, true, "settle-ok");
    const unknown = p(true, true, true, "unknown" as LanTransferPersistSharedRuntimePhase);
    const off = (x: LanTransferPersistSharedRuntimePlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.waitPrevious === false && x.linkSharedTail === false && x.execute === false && x.keepQueueAlive === false && x.logError === false && x.absorbError === false && x.preserveCallerError === false;
    const checks = [
        {name: "初始化发现已有有效共享收发状态写盘队列直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享收发状态写盘队列创建共享队尾 Promise", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "收发状态写盘入队等待共享队尾前序写入并链接新共享队尾，无效共享拒绝", pass: enqLive.proceed === true && enqLive.waitPrevious === true && enqLive.linkSharedTail === true && enqLive.execute === false && enqLive.keepQueueAlive === false && off(enqInvalid)},
        {name: "写盘轮到当前操作且共享队尾归属有效时才允许写入冻结快照", pass: execLive.proceed === true && execLive.execute === true && execLive.waitPrevious === false && off(execInvalid)},
        {name: "写盘成功后共享队列继续存活允许后续跨 bundle 写入继续", pass: okLive.proceed === true && okLive.keepQueueAlive === true && okLive.logError === false && okLive.absorbError === false && okLive.preserveCallerError === false},
        {name: "严格写入失败保留调用方原始拒绝且记录日志并吸收链侧错误保持共享队列存活", pass: errStrict.proceed === true && errStrict.preserveCallerError === true && errStrict.logError === true && errStrict.absorbError === true && errStrict.keepQueueAlive === true},
        {name: "普通保存失败仅记录日志不向调用方抛错并保持共享队列存活，无效共享拒绝结算", pass: errBest.proceed === true && errBest.logError === true && errBest.absorbError === true && errBest.keepQueueAlive === true && errBest.preserveCallerError === false && off(settleInvalid)},
        {name: "未知收发状态写盘共享运行时阶段一律拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanTransferStateWriteRuntimeState {
    tail: Promise<void>;
}
const lanTransferStateWriteFallback: LanTransferStateWriteRuntimeState = {tail: Promise.resolve()};
export function lanTransferStateWriteRuntime(): LanTransferStateWriteRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanTransferStateWriteRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.tail && typeof existing.tail.then === "function");
        const init = lanTransferPersistSharedRuntimeLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanTransferStateWriteRuntimeState;
        if (init.createShared) {
            const created: LanTransferStateWriteRuntimeState = {tail: Promise.resolve()};
            g.__syfeLanTransferStateWriteRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanTransferStateWriteFallback;
}

function enqueueLanTransferStatePersist(plugin: Plugin, snapshot: LanTransferStatePersistSnapshot, strict: boolean): Promise<void> {
    const rt = lanTransferStateWriteRuntime();
    const enq = lanTransferPersistLifecyclePlan(strict, "enqueue");
    const sharedEnq = lanTransferPersistSharedRuntimeLifecyclePlan(true, strict, true, "enqueue");
    if (!enq.proceed || !enq.waitPrevious || !enq.snapshotNow || !sharedEnq.proceed || !sharedEnq.waitPrevious || !sharedEnq.linkSharedTail) return Promise.resolve();
    let executed = false;
    const guardedWrite = async (): Promise<void> => {
        lanTransferStateWriteRuntime();
        const sharedEx = lanTransferPersistSharedRuntimeLifecyclePlan(true, strict, true, "execute");
        const ex = lanTransferPersistLifecyclePlan(strict, "execute");
        if (!sharedEx.proceed || !sharedEx.execute || !ex.proceed || !ex.writeFrozen) return;
        executed = true;
        await writeLanTransferStateSnapshotStrict(plugin, snapshot);
    };
    const run = rt.tail.then(guardedWrite);
    rt.tail = run.then(
        () => {
            const ok = lanTransferPersistLifecyclePlan(strict, "settle-ok");
            const sharedOk = lanTransferPersistSharedRuntimeLifecyclePlan(true, strict, executed, "settle-ok");
            if (!ok.keepQueueAlive || !sharedOk.proceed || !sharedOk.keepQueueAlive) throw new Error("局域网收发状态写盘共享队列未续链");
        },
        (e) => {
            const failed = lanTransferPersistLifecyclePlan(strict, "settle-error");
            const sharedFailed = lanTransferPersistSharedRuntimeLifecyclePlan(true, strict, executed, "settle-error");
            if (failed.logError && sharedFailed.logError) console.warn("[siyuan-virtual-tree] 保存局域网收发记录失败:", e);
            if (!failed.absorbError || !failed.keepQueueAlive || !sharedFailed.proceed || !sharedFailed.absorbError || !sharedFailed.keepQueueAlive) throw e;
        },
    );
    return run;
}

export async function saveLanTransferState(plugin: Plugin, state: LanTransferTrackState): Promise<void> {
    try {
        await enqueueLanTransferStatePersist(plugin, snapshotLanTransferState(state), false);
    } catch (e) {
        const failed = lanTransferPersistLifecyclePlan(false, "settle-error");
        // 普通周期保存失败已由写盘链记录日志并由队列吸收；不向调用方抛错。
        if (failed.preserveCallerError) throw e;
    }
}

async function writeLanTransferStateStrict(plugin: Plugin, state: LanTransferTrackState): Promise<void> {
    await enqueueLanTransferStatePersist(plugin, snapshotLanTransferState(state), true);
}

/** 0.6.1052：收发来源新增/移除落盘失败后的内存回滚与错误传播计划。写盘必须使用可抛错的严格写入，失败时按操作回滚内存并向上抛出，成功才保留变更；普通周期保存仍保持仅告警不打断界面。 */
export type LanTransferStateMutationOp = "add-source" | "remove-source";
export interface LanTransferStateMutationFinishPlan {
    commit: boolean;
    rollback: boolean;
    throwOnFailure: boolean;
}
export function lanTransferStateMutationFinishPlan(op: LanTransferStateMutationOp, saveOk: boolean): LanTransferStateMutationFinishPlan {
    const off: LanTransferStateMutationFinishPlan = {commit: false, rollback: false, throwOnFailure: false};
    const known: LanTransferStateMutationOp[] = ["add-source", "remove-source"];
    if (!known.includes(op)) return off;
    if (saveOk === true) return {commit: true, rollback: false, throwOnFailure: false};
    return {commit: false, rollback: true, throwOnFailure: true};
}

/** 测试用：0.6.1052 收发来源新增/移除严格落盘失败后的回滚与错误传播门控（8 项）。 */
export function lanTransferStateMutationFinish1052ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const addOk = lanTransferStateMutationFinishPlan("add-source", true);
    const removeOk = lanTransferStateMutationFinishPlan("remove-source", true);
    const addFail = lanTransferStateMutationFinishPlan("add-source", false);
    const removeFail = lanTransferStateMutationFinishPlan("remove-source", false);
    const unknownOk = lanTransferStateMutationFinishPlan("unknown" as LanTransferStateMutationOp, true);
    const unknownFail = lanTransferStateMutationFinishPlan("unknown" as LanTransferStateMutationOp, false);
    const all = [addOk, removeOk, addFail, removeFail, unknownOk, unknownFail];
    const off = (p: LanTransferStateMutationFinishPlan): boolean => p.commit === false && p.rollback === false && p.throwOnFailure === false;
    const checks = [
        {name: "收发来源新增写盘成功允许保留新来源且不回滚不抛错", pass: addOk.commit === true && addOk.rollback === false && addOk.throwOnFailure === false},
        {name: "收发来源移除写盘成功允许保留移除结果且不回滚不抛错", pass: removeOk.commit === true && removeOk.rollback === false && removeOk.throwOnFailure === false},
        {name: "收发来源新增写盘失败必须回滚内存中的新来源并向上抛错", pass: addFail.commit === false && addFail.rollback === true && addFail.throwOnFailure === true},
        {name: "收发来源移除写盘失败必须恢复来源与发送历史并向上抛错", pass: removeFail.commit === false && removeFail.rollback === true && removeFail.throwOnFailure === true},
        {name: "收发来源写盘成功时新增与移除操作均不触发回滚或失败抛错", pass: [addOk, removeOk].every(p => p.commit === true && p.rollback === false && p.throwOnFailure === false)},
        {name: "收发来源写盘失败时新增与移除操作均不提交且都要求回滚与抛错", pass: [addFail, removeFail].every(p => p.commit === false && p.rollback === true && p.throwOnFailure === true)},
        {name: "收发来源写盘完成计划提交与回滚互斥且未知操作写盘成功也拒绝", pass: all.every(p => !(p.commit && p.rollback)) && off(unknownOk)},
        {name: "收发来源未知操作写盘失败同样拒绝且不误触发回滚或抛错", pass: off(unknownFail) && off(unknownOk)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function readNodeFsPath(): {fs: any; path: any} {
    const req = getNativeRequire();
    if (!req) throw new Error("局域网收发面板的文件扫描需要思源桌面端");
    return {fs: req("fs"), path: req("path")};
}

export function normalizeSourcePath(raw: string): string {
    let s = String(raw || "").trim();
    if (!s) return "";
    if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1).trim();
    }
    const {path: pathMod} = readNodeFsPath();
    return pathMod.resolve(s);
}

function sourceBasename(p: string): string {
    try {
        const {path: pathMod} = readNodeFsPath();
        return pathMod.basename(p) || p;
    } catch {
        return p;
    }
}

function isUnderSource(filePath: string, sourcePath: string): boolean {
    if (filePath === sourcePath) return true;
    let sep = "\\";
    try {
        const {path: pathMod} = readNodeFsPath();
        sep = pathMod.sep || sep;
    } catch { /* 忽略 */ }
    return filePath.startsWith(sourcePath.endsWith(sep) ? sourcePath : sourcePath + sep);
}

async function statTransferPathAsync(fs: any, target: string): Promise<any> {
    if (fs?.promises?.stat) return await fs.promises.stat(target);
    return fs.statSync(target);
}

export async function addLanTransferSource(plugin: Plugin, state: LanTransferTrackState, rawPath: string, opts?: {fs?: any; isCancelled?: () => boolean}): Promise<LanTransferSource> {
    const path = normalizeSourcePath(rawPath);
    if (!path) throw new Error("请填写文件或文件夹路径");
    const fs = opts?.fs || readNodeFsPath().fs;
    let st: any;
    try {
        // 0.6.701：优先 fs.promises.stat，网络盘/慢磁盘添加来源时不阻塞界面；缺失 promises 时同步回退
        st = await statTransferPathAsync(fs, path);
    } catch {
        throw new Error(`路径不存在：${path}`);
    }
    if (opts?.isCancelled?.() === true) throw new Error("添加来源已取消");
    if (!st.isFile() && !st.isDirectory()) throw new Error(`不是文件或文件夹：${path}`);
    const existing = state.sources.find(s => s.path === path);
    if (existing) return existing;
    // 单文件若已包含在某个文件夹来源中，按「路径+文件名」视为同一个文件，不重复添加来源
    if (st.isFile()) {
        for (const s of state.sources) {
            if (!isUnderSource(path, s.path)) continue;
            try {
                const sst = await statTransferPathAsync(fs, s.path);
                if (sst.isDirectory()) return s;
            } catch { /* 忽略损坏来源 */ }
        }
    }
    const src: LanTransferSource = {
        id: "src" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        path,
        addedAt: Date.now(),
    };
    state.sources.push(src);
    try {
        await writeLanTransferStateStrict(plugin, state);
    } catch (e) {
        const finish = lanTransferStateMutationFinishPlan("add-source", false);
        if (finish.rollback) {
            const at = state.sources.indexOf(src);
            if (at >= 0) state.sources.splice(at, 1);
        }
        if (finish.throwOnFailure) throw e;
        return src;
    }
    return src;
}

export async function removeLanTransferSource(plugin: Plugin, state: LanTransferTrackState, id: string): Promise<boolean> {
    const idx = state.sources.findIndex(s => s.id === id);
    if (idx < 0) return false;
    const src = state.sources[idx];
    const prevSent = {...state.sent};
    const prevSeen = {...state.seen};
    const prevChanged = {...state.changed};
    state.sources.splice(idx, 1);
    // 文件身份是「路径+文件名」：同一文件若仍被其它来源（如上层文件夹）覆盖，保留它的发送记录与版本。
    const stillCovered = (key: string): boolean => state.sources.some(s => isUnderSource(key, s.path));
    for (const key of Object.keys(state.sent)) {
        if (isUnderSource(key, src.path) && !stillCovered(key)) delete state.sent[key];
    }
    for (const key of Object.keys(state.seen)) {
        if (isUnderSource(key, src.path) && !stillCovered(key)) delete state.seen[key];
    }
    for (const key of Object.keys(state.changed)) {
        if (isUnderSource(key, src.path) && !stillCovered(key)) delete state.changed[key];
    }
    try {
        await writeLanTransferStateStrict(plugin, state);
    } catch (e) {
        const finish = lanTransferStateMutationFinishPlan("remove-source", false);
        if (finish.rollback) {
            if (!state.sources.some(s => s.id === src.id)) {
                state.sources.splice(Math.min(idx, state.sources.length), 0, src);
            }
            state.sent = prevSent;
            state.seen = prevSeen;
            state.changed = prevChanged;
        }
        if (finish.throwOnFailure) throw e;
        return false;
    }
    return true;
}

type LanTransferFoundFile = {path: string; rel: string; size: number; mtimeMs: number};

export interface LanTransferScanProgress {
    sourcesDone: number;
    sourcesTotal: number;
    entries: number;
    files: number;
}

export interface LanTransferScanAsyncOptions {
    fs?: any;
    pathMod?: any;
    maxFiles?: number;
    /** 每扫描多少个目录项主动让出一次事件循环（默认 200），避免大目录长时间占用渲染线程 */
    yieldEvery?: number;
    yieldFn?: () => Promise<void>;
    /** 0.6.704：扫描进度回调（每让出一次及每个来源结束触发；回调异常不影响扫描） */
    onProgress?: (p: LanTransferScanProgress) => void;
    /** 0.6.704：取消信号（参考 LocalSend 导入文件时显示进度并可取消）；中止时抛出 name=AbortError */
    signal?: AbortSignal;
}

function makeLanTransferScanAbortError(): Error {
    const err: any = new Error("已取消扫描发送来源");
    err.name = "AbortError";
    return err;
}

function throwIfLanTransferScanAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw makeLanTransferScanAbortError();
}

function emitLanTransferScanProgress(onProgress: ((p: LanTransferScanProgress) => void) | undefined, p: LanTransferScanProgress): void {
    if (!onProgress) return;
    try { onProgress({...p}); } catch { /* 进度回调异常不影响扫描 */ }
}

function defaultTransferYield(): Promise<void> {
    return new Promise<void>(resolve => {
        const g: any = globalThis;
        if (typeof g.setTimeout === "function") g.setTimeout(resolve, 0);
        else resolve();
    });
}

function walkSourceDir(
    fs: any,
    pathMod: any,
    dir: string,
    root: string,
    out: LanTransferFoundFile[],
    depth: number,
): void {
    if (depth > 32) return;
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    for (const e of entries) {
        const name = String(e?.name || "");
        if (!name || name.includes(".syfe-temp-") || name.includes(".lansync-part-") || name.includes(".lansync-upload-")) continue;
        const abs = pathMod.join(dir, name);
        if (e.isDirectory()) {
            walkSourceDir(fs, pathMod, abs, root, out, depth + 1);
        } else if (e.isFile()) {
            const st = fs.statSync(abs);
            out.push({
                path: pathMod.resolve(abs),
                rel: pathMod.relative(root, abs).replace(/\\/g, "/") || name,
                size: Number(st.size) || 0,
                mtimeMs: Number(st.mtimeMs) || 0,
            });
            if (out.length > MAX_SCAN_FILES) throw new Error(`文件数超过上限 ${MAX_SCAN_FILES}`);
        }
    }
}

function scanOneSource(
    fs: any,
    pathMod: any,
    source: LanTransferSource,
): LanTransferFoundFile[] {
    const out: LanTransferFoundFile[] = [];
    const st = fs.statSync(source.path);
    if (st.isDirectory()) {
        walkSourceDir(fs, pathMod, source.path, source.path, out, 0);
    } else if (st.isFile()) {
        out.push({
            path: pathMod.resolve(source.path),
            rel: pathMod.basename(source.path),
            size: Number(st.size) || 0,
            mtimeMs: Number(st.mtimeMs) || 0,
        });
    }
    return out;
}

async function readdirTransferPathAsync(fs: any, dir: string): Promise<any[]> {
    if (fs?.promises?.readdir) return await fs.promises.readdir(dir, {withFileTypes: true});
    return fs.readdirSync(dir, {withFileTypes: true});
}

async function walkSourceDirAsync(
    fs: any,
    pathMod: any,
    dir: string,
    root: string,
    out: LanTransferFoundFile[],
    depth: number,
    budget: {entries: number; files: number},
    yieldEvery: number,
    maxFiles: number,
    yieldFn: () => Promise<void>,
    progress?: {sourcesDone: number; sourcesTotal: number; onProgress?: (p: LanTransferScanProgress) => void; signal?: AbortSignal},
): Promise<void> {
    if (depth > 32) return;
    throwIfLanTransferScanAborted(progress?.signal);
    const entries = await readdirTransferPathAsync(fs, dir);
    throwIfLanTransferScanAborted(progress?.signal);
    for (const e of entries) {
        budget.entries++;
        const name = String(e?.name || "");
        if (name && !name.includes(".syfe-temp-") && !name.includes(".lansync-part-") && !name.includes(".lansync-upload-")) {
            const abs = pathMod.join(dir, name);
            if (e.isDirectory()) {
                await walkSourceDirAsync(fs, pathMod, abs, root, out, depth + 1, budget, yieldEvery, maxFiles, yieldFn, progress);
            } else if (e.isFile()) {
                throwIfLanTransferScanAborted(progress?.signal);
                const st = await statTransferPathAsync(fs, abs);
                throwIfLanTransferScanAborted(progress?.signal);
                out.push({
                    path: pathMod.resolve(abs),
                    rel: pathMod.relative(root, abs).replace(/\\/g, "/") || name,
                    size: Number(st.size) || 0,
                    mtimeMs: Number(st.mtimeMs) || 0,
                });
                budget.files++;
                if (out.length > maxFiles) throw new Error(`文件数超过上限 ${maxFiles}`);
            }
        }
        if (yieldEvery > 0 && budget.entries % yieldEvery === 0) {
            emitLanTransferScanProgress(progress?.onProgress, {
                sourcesDone: progress?.sourcesDone ?? 0,
                sourcesTotal: progress?.sourcesTotal ?? 0,
                entries: budget.entries,
                files: budget.files,
            });
            await yieldFn();
            throwIfLanTransferScanAborted(progress?.signal);
        }
    }
}

async function scanOneSourceAsync(
    fs: any,
    pathMod: any,
    source: LanTransferSource,
    budget: {entries: number; files: number},
    yieldEvery: number,
    maxFiles: number,
    yieldFn: () => Promise<void>,
    progress?: {sourcesDone: number; sourcesTotal: number; onProgress?: (p: LanTransferScanProgress) => void; signal?: AbortSignal},
): Promise<LanTransferFoundFile[]> {
    throwIfLanTransferScanAborted(progress?.signal);
    const out: LanTransferFoundFile[] = [];
    const st = await statTransferPathAsync(fs, source.path);
    throwIfLanTransferScanAborted(progress?.signal);
    if (st.isDirectory()) {
        await walkSourceDirAsync(fs, pathMod, source.path, source.path, out, 0, budget, yieldEvery, maxFiles, yieldFn, progress);
    } else if (st.isFile()) {
        out.push({
            path: pathMod.resolve(source.path),
            rel: pathMod.basename(source.path),
            size: Number(st.size) || 0,
            mtimeMs: Number(st.mtimeMs) || 0,
        });
        budget.files++;
    }
    return out;
}

function revisionOf(size: number, mtimeMs: number): string {
    return `${size}:${Number(mtimeMs).toFixed(3)}`;
}

/** 将扫描得到文件列表合并进状态并生成视图（同步/异步扫描共用，保持原有去重与状态机语义）。 */
function applyLanTransferScan(
    state: LanTransferTrackState,
    perSource: Array<{source: LanTransferSource; found: LanTransferFoundFile[]}>,
    errors: Array<{sourceId: string; path: string; error: string}>,
    now: number,
    pathMod: any,
): LanTransferScanResult {
    const files: LanTransferFileView[] = [];
    let dirty = false;
    let changedCount = 0;
    const order = new Map<string, number>();
    state.sources.forEach((s, i) => order.set(s.id, i));
    // 同一文件可能同时被「文件夹来源」和「单文件来源」覆盖；按绝对路径（目录+文件名）去重，
    // 路径和文件名相同即视为同一个文件，只显示/发送一次、共用同一份发送记录。
    const emitted = new Set<string>();
    for (const {source, found} of perSource) {
        for (const f of found) {
            if (emitted.has(f.path)) continue;
            emitted.add(f.path);
            const revision = revisionOf(f.size, f.mtimeMs);
            const prev = state.seen[f.path];
            if (!prev) {
                state.seen[f.path] = {revision, size: f.size, mtimeMs: f.mtimeMs, seenAt: now};
                dirty = true;
            } else if (prev.revision !== revision) {
                state.seen[f.path] = {revision, size: f.size, mtimeMs: f.mtimeMs, seenAt: now};
                state.changed[f.path] = now;
                changedCount++;
                dirty = true;
            }
            const sent = state.sent[f.path];
            if (sent && sent.revision === revision && state.changed[f.path]) {
                delete state.changed[f.path];
                dirty = true;
            }
            let status: LanTransferFileStatus = "unsent";
            if (sent) status = sent.revision === revision ? "sent" : "modified";
            else if (state.changed[f.path]) status = "modified";
            const fileName = pathMod.basename(f.path) || f.rel;
            const ext = pathMod.extname(fileName).replace(/^\./, "").toUpperCase();
            files.push({
                path: f.path,
                sourceId: source.id,
                sourcePath: source.path,
                fileName,
                dirPath: pathMod.dirname(f.path),
                kind: ext ? `${ext} 文件` : "文件",
                rel: f.rel,
                size: f.size,
                mtimeMs: f.mtimeMs,
                revision,
                status,
                sentBefore: !!sent,
                sentAt: Number(sent?.sentAt) || 0,
                sentDeviceName: String(sent?.deviceName || ""),
                sentDeviceUrl: String(sent?.deviceUrl || ""),
                changedAt: Number(state.changed[f.path]) || 0,
            });
        }
    }
    files.sort((a, b) => {
        const d = (order.get(a.sourceId) ?? 0) - (order.get(b.sourceId) ?? 0);
        return d !== 0 ? d : a.rel.localeCompare(b.rel, "zh-CN");
    });
    return {files, errors, changedCount, dirty};
}

/**
 * 扫描全部已添加的文件/文件夹，更新「是否修改」与发送状态。
 * 同步扫描（保留兼容），单次最多 5000 个文件；桌面面板已改用 scanLanTransferFilesAsync。
 */
export function scanLanTransferFiles(state: LanTransferTrackState): LanTransferScanResult {
    const now = Date.now();
    const perSource: Array<{source: LanTransferSource; found: LanTransferFoundFile[]}> = [];
    const errors: Array<{sourceId: string; path: string; error: string}> = [];
    const {fs, path: pathMod} = readNodeFsPath();
    for (const source of state.sources) {
        try {
            perSource.push({source, found: scanOneSource(fs, pathMod, source)});
        } catch (e) {
            errors.push({sourceId: source.id, path: source.path, error: (e as Error)?.message || String(e)});
            perSource.push({source, found: []});
        }
    }
    return applyLanTransferScan(state, perSource, errors, now, pathMod);
}

/** 0.6.1051：局域网收发来源异步扫描结果提交计划。扫描期间来源被移除或扫描被取消时，旧来源的结果与错误不得写入状态、不得再刷新进度或出现在最终列表，避免并发删除来源后残留孤立 seen/sent 记录。 */
export type LanTransferScanApplyPhase = "source-complete" | "source-error" | "commit";
export interface LanTransferScanApplyPlan {
    keep: boolean;
    applyState: boolean;
    reportProgress: boolean;
}
export function lanTransferScanSourceApplyPlan(sourceStillPresent: boolean, aborted: boolean, phase: LanTransferScanApplyPhase): LanTransferScanApplyPlan {
    const off: LanTransferScanApplyPlan = {keep: false, applyState: false, reportProgress: false};
    const known: LanTransferScanApplyPhase[] = ["source-complete", "source-error", "commit"];
    if (!known.includes(phase)) return off;
    if (aborted === true || sourceStillPresent !== true) return off;
    if (phase === "commit") return {keep: true, applyState: true, reportProgress: false};
    return {keep: true, applyState: true, reportProgress: true};
}

/** 测试用：0.6.1051 局域网收发异步扫描期间来源移除/扫描取消时的结果提交与进度门控（8 项）。 */
export function lanTransferScanSourceApply1051ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const completeLive = lanTransferScanSourceApplyPlan(true, false, "source-complete");
    const errorLive = lanTransferScanSourceApplyPlan(true, false, "source-error");
    const commitLive = lanTransferScanSourceApplyPlan(true, false, "commit");
    const completeRemoved = lanTransferScanSourceApplyPlan(false, false, "source-complete");
    const errorRemoved = lanTransferScanSourceApplyPlan(false, false, "source-error");
    const commitRemoved = lanTransferScanSourceApplyPlan(false, false, "commit");
    const abortedLive = lanTransferScanSourceApplyPlan(true, true, "source-complete");
    const abortedCommit = lanTransferScanSourceApplyPlan(true, true, "commit");
    const unknownLive = lanTransferScanSourceApplyPlan(true, false, "unknown" as LanTransferScanApplyPhase);
    const off = (p: LanTransferScanApplyPlan): boolean => p.keep === false && p.applyState === false && p.reportProgress === false;
    const checks = [
        {name: "收发扫描来源完成且来源仍存在时保留结果并刷新进度", pass: completeLive.keep === true && completeLive.applyState === true && completeLive.reportProgress === true},
        {name: "收发扫描来源失败且来源仍存在时保留错误并刷新进度", pass: errorLive.keep === true && errorLive.applyState === true && errorLive.reportProgress === true},
        {name: "收发扫描提交阶段来源仍存在时允许写入扫描状态且不再发进度", pass: commitLive.keep === true && commitLive.applyState === true && commitLive.reportProgress === false},
        {name: "收发扫描完成前来源被移除时丢弃结果不再写状态不发进度", pass: off(completeRemoved)},
        {name: "收发扫描失败返回前来源被移除时丢弃错误不写孤立错误记录", pass: off(errorRemoved)},
        {name: "收发扫描提交前来源被移除时过滤结果避免写入孤立 seen 与文件视图", pass: off(commitRemoved)},
        {name: "收发扫描已取消时来源成功或提交阶段均不保留结果不写状态", pass: off(abortedLive) && off(abortedCommit)},
        {name: "收发扫描未知阶段一律拒绝且来源存在但取消时错误结果同样静默", pass: off(unknownLive) && off(lanTransferScanSourceApplyPlan(true, true, "source-error"))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

function lanTransferSourceStillListed(state: LanTransferTrackState, source: LanTransferSource): boolean {
    return state.sources.some(s => s.id === source.id && s.path === source.path);
}

/**
 * 0.6.701：异步扫描（优先 fs.promises.readdir/stat，每 200 个目录项主动让出一次事件循环，
 * 缺失 promises 时同步回退）；桌面侧栏面板周期扫描改用此入口，避免大目录/网络盘阻塞界面。
 */
export async function scanLanTransferFilesAsync(
    state: LanTransferTrackState,
    opts?: LanTransferScanAsyncOptions,
): Promise<LanTransferScanResult> {
    const now = Date.now();
    let fs = opts?.fs;
    let pathMod = opts?.pathMod;
    if (!fs || !pathMod) {
        const native = readNodeFsPath();
        if (!fs) fs = native.fs;
        if (!pathMod) pathMod = native.path;
    }
    const maxFiles = Number(opts?.maxFiles) > 0 ? Number(opts?.maxFiles) : MAX_SCAN_FILES;
    const yieldEvery = typeof opts?.yieldEvery === "number" ? Math.max(0, opts.yieldEvery) : 200;
    const yieldFn = opts?.yieldFn || defaultTransferYield;
    const budget = {entries: 0, files: 0};
    const perSource: Array<{source: LanTransferSource; found: LanTransferFoundFile[]}> = [];
    const errors: Array<{sourceId: string; path: string; error: string}> = [];
    const signal = opts?.signal;
    const onProgress = opts?.onProgress;
    const sourcesTotal = state.sources.length;
    emitLanTransferScanProgress(onProgress, {sourcesDone: 0, sourcesTotal, entries: 0, files: 0});
    for (let i = 0; i < state.sources.length; i++) {
        const source = state.sources[i];
        throwIfLanTransferScanAborted(signal);
        try {
            const found = await scanOneSourceAsync(fs, pathMod, source, budget, yieldEvery, maxFiles, yieldFn, {
                sourcesDone: i,
                sourcesTotal,
                onProgress,
                signal,
            });
            const donePlan = lanTransferScanSourceApplyPlan(lanTransferSourceStillListed(state, source), signal?.aborted === true, "source-complete");
            if (!donePlan.keep) {
                throwIfLanTransferScanAborted(signal);
                continue;
            }
            perSource.push({source, found});
            if (donePlan.reportProgress) emitLanTransferScanProgress(onProgress, {sourcesDone: i + 1, sourcesTotal, entries: budget.entries, files: budget.files});
        } catch (e) {
            if ((e as any)?.name === "AbortError" || signal?.aborted) {
                if ((e as any)?.name === "AbortError") throw e;
                throw makeLanTransferScanAbortError();
            }
            const failPlan = lanTransferScanSourceApplyPlan(lanTransferSourceStillListed(state, source), signal?.aborted === true, "source-error");
            if (!failPlan.keep) continue;
            if (failPlan.applyState) {
                errors.push({sourceId: source.id, path: source.path, error: (e as Error)?.message || String(e)});
                perSource.push({source, found: []});
            }
            if (failPlan.reportProgress) emitLanTransferScanProgress(onProgress, {sourcesDone: i + 1, sourcesTotal, entries: budget.entries, files: budget.files});
        }
    }
    throwIfLanTransferScanAborted(signal);
    const livePerSource = perSource.filter(item =>
        lanTransferScanSourceApplyPlan(lanTransferSourceStillListed(state, item.source), false, "commit").applyState);
    const liveErrors = errors.filter(item => state.sources.some(s => s.id === item.sourceId && s.path === item.path));
    return applyLanTransferScan(state, livePerSource, liveErrors, now, pathMod);
}

/** 记录若干本地文件已成功发送（按当前扫描到的版本落发送记录并清掉修改标记）。 */
export function recordLanTransferSent(state: LanTransferTrackState, rawPaths: string[], meta: LanTransferSentMeta): number {
    let count = 0;
    let pathMod: any = null;
    try {
        pathMod = readNodeFsPath().path;
    } catch { /* 忽略 */ }
    const sentAt = Number(meta.sentAt) || Date.now();
    for (const raw of rawPaths || []) {
        if (!String(raw || "").trim()) continue;
        let key = String(raw);
        try {
            if (pathMod) key = pathMod.resolve(key);
        } catch { /* 忽略 */ }
        const seen = state.seen[key];
        if (!seen) continue;
        state.sent[key] = {
            revision: seen.revision,
            size: seen.size,
            mtimeMs: seen.mtimeMs,
            sentAt,
            deviceName: String(meta.deviceName || ""),
            deviceUrl: String(meta.deviceUrl || ""),
            transferId: String(meta.transferId || ""),
        };
        delete state.changed[key];
        count++;
    }
    return count;
}

export function formatLanTransferSize(n: number): string {
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    return formatLanFileSize(n);
}

export function sourceDisplayName(p: string): string {
    return sourceBasename(p);
}

/** 0.6.701 自检：局域网收发面板来源添加与文件夹扫描异步化（桌面 5 项，移动端 1 项 skipped）。 */
export async function lanTransferScanAsync0701ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("transfer_scan_async_api_ready",
        typeof scanLanTransferFilesAsync === "function"
        && typeof scanLanTransferFiles === "function"
        && typeof addLanTransferSource === "function",
        {asyncScan: typeof scanLanTransferFilesAsync, syncScan: typeof scanLanTransferFiles});
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，局域网收发面板扫描异步用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
    const runTimed = async <T>(fn: () => Promise<T>): Promise<{value: T; ticks: number}> => {
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 2);
        try {
            const value = await fn();
            return {value, ticks};
        } finally {
            clearInterval(timer);
        }
    };
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-transfer0701-"));
        const rootDir = pathMod.join(tmpDir, "src");
        const subDir = pathMod.join(rootDir, "sub");
        fs.mkdirSync(subDir, {recursive: true});
        fs.writeFileSync(pathMod.join(rootDir, "a.txt"), "aaa", "utf8");
        fs.writeFileSync(pathMod.join(subDir, "b.txt"), "bbbb", "utf8");
        fs.writeFileSync(pathMod.join(rootDir, ".lansync-part-x"), "ignore", "utf8");
        fs.writeFileSync(pathMod.join(subDir, ".lansync-upload-x"), "ignore", "utf8");

        let saveCalls = 0;
        const plugin: any = {
            loadData: async () => null,
            saveData: async () => { saveCalls++; },
        };
        let syncCalls = 0;
        let statCalls = 0;
        let readdirCalls = 0;
        const slowFs = {
            statSync() { syncCalls++; throw new Error("sync statSync should not be called"); },
            readdirSync() { syncCalls++; throw new Error("sync readdirSync should not be called"); },
            promises: {
                stat: async (p: string) => { await delay(12); statCalls++; return fs.promises.stat(p); },
                readdir: async (p: string, o: any) => { await delay(8); readdirCalls++; return fs.promises.readdir(p, o); },
            },
        };

        // 1) 添加来源异步 stat 让出事件循环，文件夹内单文件去重不再 statSync
        const state = emptyLanTransferState();
        const timedAdd = await runTimed(() => addLanTransferSource(plugin, state, rootDir, {fs: slowFs as any}));
        const firstSource = timedAdd.value;
        const dup = await addLanTransferSource(plugin, state, pathMod.join(rootDir, "a.txt"), {fs: slowFs as any});
        let missingErr = "";
        try {
            await addLanTransferSource(plugin, state, pathMod.join(tmpDir, "no-such"), {fs: slowFs as any});
        } catch (e) {
            missingErr = String((e as Error)?.message || e);
        }
        rec("add_source_async_yields_and_dedupes",
            state.sources.length === 1
            && firstSource.id === state.sources[0].id
            && firstSource.path === pathMod.resolve(rootDir)
            && saveCalls === 1
            && timedAdd.ticks >= 1
            && statCalls >= 2
            && syncCalls === 0
            && dup.id === firstSource.id
            && missingErr.includes("路径不存在"),
            {sources: state.sources, saveCalls, ticks: timedAdd.ticks, statCalls, syncCalls, dupId: dup?.id, missingErr});

        // 2) 异步递归扫描：跳过临时上传分片、主动让出事件循环、maxFiles 上限返回来源错误
        let asyncStatCalls = 0;
        let asyncReaddirCalls = 0;
        let asyncSyncCalls = 0;
        let yields = 0;
        const walkFs = {
            statSync() { asyncSyncCalls++; throw new Error("sync statSync should not be called"); },
            readdirSync() { asyncSyncCalls++; throw new Error("sync readdirSync should not be called"); },
            promises: {
                stat: async (p: string) => { await delay(10); asyncStatCalls++; return fs.promises.stat(p); },
                readdir: async (p: string, o: any) => { await delay(6); asyncReaddirCalls++; return fs.promises.readdir(p, o); },
            },
        };
        const state2: LanTransferTrackState = {...emptyLanTransferState(), sources: [{id: "s1", path: rootDir, addedAt: 1}]};
        const timedScan = await runTimed(() => scanLanTransferFilesAsync(state2, {
            fs: walkFs as any,
            pathMod,
            yieldEvery: 1,
            yieldFn: async () => { yields++; await delay(0); },
        }));
        const scanResult = timedScan.value;
        const rels = scanResult.files.map(f => f.rel);
        const stateLimit: LanTransferTrackState = {...emptyLanTransferState(), sources: [{id: "s1", path: rootDir, addedAt: 1}]};
        const limitResult = await scanLanTransferFilesAsync(stateLimit, {fs: walkFs as any, pathMod, maxFiles: 1, yieldEvery: 100});
        rec("scan_async_walk_yields_and_limits",
            scanResult.files.length === 2
            && rels.includes("a.txt")
            && rels.includes("sub/b.txt")
            && scanResult.files.every(f => f.kind === "TXT 文件")
            && scanResult.errors.length === 0
            && scanResult.dirty === true
            && timedScan.ticks >= 1
            && yields >= 1
            && asyncSyncCalls === 0
            && asyncStatCalls >= 3
            && asyncReaddirCalls >= 2
            && limitResult.files.length === 0
            && limitResult.errors.length === 1
            && limitResult.errors[0].error.includes("文件数超过上限 1"),
            {files: scanResult.files, errors: scanResult.errors, ticks: timedScan.ticks, yields, asyncSyncCalls, asyncStatCalls, asyncReaddirCalls, limitResult});

        // 3) 版本变化/发送记录/缺失来源状态机与同步函数一致
        const state3: LanTransferTrackState = {
            ...emptyLanTransferState(),
            sources: [{id: "s1", path: rootDir, addedAt: 1}, {id: "missing", path: pathMod.join(tmpDir, "missing-dir"), addedAt: 2}],
        };
        const first = await scanLanTransferFilesAsync(state3);
        const pathA = pathMod.resolve(pathMod.join(rootDir, "a.txt"));
        await delay(15);
        fs.writeFileSync(pathA, "aaaaaa", "utf8");
        const second = await scanLanTransferFilesAsync(state3);
        const aChanged = second.files.find(f => f.path === pathA);
        const recorded = recordLanTransferSent(state3, [pathA], {deviceName: "测试电脑", deviceUrl: "http://127.0.0.1:1", transferId: "tf1"});
        const third = await scanLanTransferFilesAsync(state3);
        const aSent = third.files.find(f => f.path === pathA);
        rec("scan_async_revisions_and_errors",
            first.files.length === 2
            && first.errors.length === 1
            && first.errors[0].sourceId === "missing"
            && first.dirty === true
            && second.changedCount === 1
            && !!aChanged && aChanged.status === "modified" && aChanged.changedAt > 0
            && recorded === 1
            && !!aSent && aSent.status === "sent" && aSent.sentBefore === true
            && aSent.changedAt === 0 && aSent.sentDeviceName === "测试电脑"
            && third.changedCount === 0
            && third.dirty === false,
            {firstErrors: first.errors, secondChanged: second.changedCount, aChanged, recorded, aSent, thirdChanged: third.changedCount, thirdDirty: third.dirty});

        // 4) 缺少 fs.promises 时同步回退；异常 fs 扫描返回来源错误、添加来源抛出路径不存在
        let fallbackStat = 0;
        let fallbackReaddir = 0;
        const syncOnlyFs = {
            statSync(p: string) { fallbackStat++; return fs.statSync(p); },
            readdirSync(p: string, o: any) { fallbackReaddir++; return fs.readdirSync(p, o); },
        };
        const state4 = emptyLanTransferState();
        const savedSrc = await addLanTransferSource(plugin, state4, rootDir, {fs: syncOnlyFs as any});
        const syncFallbackResult = await scanLanTransferFilesAsync(state4, {fs: syncOnlyFs as any, pathMod});
        const brokenState: LanTransferTrackState = {...emptyLanTransferState(), sources: [{id: "broken", path: rootDir, addedAt: 1}]};
        const brokenResult = await scanLanTransferFilesAsync(brokenState, {fs: {} as any, pathMod});
        let addBrokenErr = "";
        try {
            await addLanTransferSource(plugin, emptyLanTransferState(), rootDir, {fs: {} as any});
        } catch (e) {
            addBrokenErr = String((e as Error)?.message || e);
        }
        rec("scan_async_sync_fallback_and_guards",
            !!savedSrc && state4.sources.length === 1
            && fallbackStat >= 3
            && fallbackReaddir >= 2
            && syncFallbackResult.files.length === 2
            && syncFallbackResult.errors.length === 0
            && brokenResult.files.length === 0
            && brokenResult.errors.length === 1
            && brokenResult.errors[0].sourceId === "broken"
            && addBrokenErr.includes("路径不存在"),
            {fallbackStat, fallbackReaddir, syncFallbackFiles: syncFallbackResult.files.length, brokenResult, addBrokenErr});
    } catch (e) {
        rec("transfer_scan_async_unexpected_error", false, {error: String(e), stack: (e as any)?.stack});
    } finally {
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 清理临时目录失败不影响结果 */ }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}

/** 0.6.704 自检：局域网收发来源异步扫描进度回调、取消与错误来源区分（纯内存，桌面与移动端均运行）。 */
export async function lanTransferWatchProgress0704ForTest(): Promise<{ok: boolean; skipped?: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    const pathMod: any = {
        sep: "/",
        join: (...parts: string[]): string => parts.filter(Boolean).join("/").replace(/\/+/g, "/"),
        resolve: (p: string): string => p,
        relative: (from: string, to: string): string => to.startsWith(from + "/") ? to.slice(from.length + 1) : to,
        basename: (p: string): string => p.split("/").pop() || p,
        dirname: (p: string): string => p.split("/").slice(0, -1).join("/") || "/",
        extname: (p: string): string => {
            const b = p.split("/").pop() || "";
            const i = b.lastIndexOf(".");
            return i > 0 ? b.slice(i) : "";
        },
    };
    const ent = (name: string, dir = false): any => ({name, isDirectory: () => dir, isFile: () => !dir});
    const makeSt = (size: number, mtimeMs: number, dir = false): any => ({size, mtimeMs, isDirectory: () => dir, isFile: () => !dir, isSymbolicLink: () => false});
    const makeFs = (opts?: {broken?: string; count?: {stat: number; readdir: number}}) => ({
        statSync: () => { throw new Error("sync stat must not be used"); },
        readdirSync: () => { throw new Error("sync readdir must not be used"); },
        promises: {
            stat: async (p: string) => {
                if (opts?.count) opts.count.stat++;
                await Promise.resolve();
                if (p === "/broken") throw new Error("ENOENT");
                if (p === "/root") return makeSt(0, 0, true);
                if (p === "/root/a.txt") return makeSt(10, 100);
                if (p === "/root/sub") return makeSt(0, 0, true);
                if (p === "/root/sub/b.txt") return makeSt(20, 200);
                if (p === "/other/d.txt") return makeSt(30, 300);
                throw new Error("ENOENT " + p);
            },
            readdir: async (p: string) => {
                if (opts?.count) opts.count.readdir++;
                await Promise.resolve();
                if (p === "/root") return [ent("a.txt"), ent("sub", true)];
                if (p === "/root/sub") return [ent("b.txt")];
                throw new Error("ENOENT " + p);
            },
        },
    });
    const apiReady = typeof scanLanTransferFilesAsync === "function" && typeof emptyLanTransferState === "function";
    add("transfer_progress_api_ready", apiReady);
    if (!apiReady) return {ok: false, checks};

    {
        const state = emptyLanTransferState();
        state.sources = [{id: "s1", path: "/root", addedAt: 1}, {id: "s2", path: "/other/d.txt", addedAt: 2}];
        const progress: LanTransferScanProgress[] = [];
        let yields = 0;
        const result = await scanLanTransferFilesAsync(state, {
            fs: makeFs() as any,
            pathMod,
            yieldEvery: 1,
            yieldFn: async () => { yields++; await Promise.resolve(); },
            onProgress: p => progress.push(p),
        });
        const monotonic = progress.every((p, i) => i === 0 || (p.entries >= progress[i - 1].entries && p.files >= progress[i - 1].files && p.sourcesDone >= progress[i - 1].sourcesDone));
        const first = progress[0];
        const last = progress[progress.length - 1];
        add("transfer_progress_sequence",
            result.files.length === 3 && result.errors.length === 0 && yields === 3
            && !!first && first.sourcesDone === 0 && first.sourcesTotal === 2 && first.entries === 0 && first.files === 0
            && !!last && last.sourcesDone === 2 && last.sourcesTotal === 2 && last.entries === 3 && last.files === 3
            && progress.some(p => p.sourcesDone === 1 && p.entries === 3 && p.files === 2)
            && monotonic,
            {files: result.files.length, yields, progress, monotonic});
    }

    {
        const state = emptyLanTransferState();
        state.sources = [{id: "s1", path: "/root", addedAt: 1}];
        let cbCalls = 0;
        const result = await scanLanTransferFilesAsync(state, {
            fs: makeFs() as any,
            pathMod,
            yieldEvery: 1,
            yieldFn: async () => undefined,
            onProgress: () => { cbCalls++; throw new Error("listener boom"); },
        });
        add("transfer_progress_listener_error_ignored",
            result.files.length === 2 && result.errors.length === 0 && cbCalls >= 3,
            {files: result.files.length, errors: result.errors.length, cbCalls});
    }

    {
        const state = emptyLanTransferState();
        state.sources = [{id: "s1", path: "/root", addedAt: 1}];
        const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        const count = {stat: 0, readdir: 0};
        let errName = "";
        let progressCalls = 0;
        if (ctrl) ctrl.abort();
        try {
            await scanLanTransferFilesAsync(state, {
                fs: makeFs({count}) as any,
                pathMod,
                yieldEvery: 1,
                yieldFn: async () => undefined,
                signal: ctrl ? ctrl.signal : ({aborted: true} as any),
                onProgress: () => { progressCalls++; },
            });
            add("transfer_progress_pre_abort", false, {unexpected: "resolved"});
        } catch (e: any) {
            errName = String(e?.name || "");
            add("transfer_progress_pre_abort",
                errName === "AbortError" && count.stat === 0 && count.readdir === 0 && progressCalls === 1,
                {errName, count, progressCalls});
        }
    }

    {
        const state = emptyLanTransferState();
        state.sources = [{id: "s1", path: "/root", addedAt: 1}, {id: "s2", path: "/other/d.txt", addedAt: 2}];
        const ctrl: any = {aborted: false};
        const seen: LanTransferScanProgress[] = [];
        let errName = "";
        try {
            await scanLanTransferFilesAsync(state, {
                fs: makeFs() as any,
                pathMod,
                yieldEvery: 1,
                yieldFn: async () => undefined,
                signal: ctrl as any,
                onProgress: p => {
                    seen.push(p);
                    if (p.entries >= 1) ctrl.aborted = true;
                },
            });
        } catch (e: any) {
            errName = String(e?.name || "");
        }
        add("transfer_progress_abort_mid_scan",
            errName === "AbortError" && seen.length >= 2 && seen[seen.length - 1].sourcesDone === 0 && !seen.some(p => p.sourcesDone > 0),
            {errName, seen});
    }

    {
        const state = emptyLanTransferState();
        state.sources = [{id: "bad", path: "/broken", addedAt: 1}, {id: "good", path: "/other/d.txt", addedAt: 2}];
        const progress: LanTransferScanProgress[] = [];
        const result = await scanLanTransferFilesAsync(state, {
            fs: makeFs() as any,
            pathMod,
            yieldEvery: 1,
            yieldFn: async () => undefined,
            onProgress: p => progress.push(p),
        });
        const badDone = progress.some(p => p.sourcesDone === 1 && p.sourcesTotal === 2 && p.files === 0);
        const last = progress[progress.length - 1];
        add("transfer_progress_errors_keep_scanning",
            result.files.length === 1 && result.errors.length === 1 && result.errors[0].sourceId === "bad" && badDone
            && !!last && last.sourcesDone === 2 && last.files === 1,
            {files: result.files.length, errors: result.errors, progress});
    }
    return {ok: checks.every(c => c.pass), checks};
}