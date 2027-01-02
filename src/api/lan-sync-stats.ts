// 局域网同步传输统计（参考 Syncthing Android StatusFragment 的
// onReceiveSystemStatus / getTotalConnectionStatistic：展示下载/上传速率与累计流量）。
//
// 只做「本机进程本次运行会话」的内存统计：不落盘、不记录文件名或令牌，
// 由 lanHttpRequest 在每次 HTTP 往返完成后汇总请求体/响应体字节数。
// 速率按 2 秒滑动桶估算，界面 3 秒刷新一次也不会因为刚结束一个分片就瞬间归零。
//
// 0.6.515 参考 Syncthing `/rest/system/status`（uptime/sys）与 Android StatusFragment
// 的 mUptime/mRamUsage：额外提供只读运行态快照（会话运行时长、进程内存占用），
// 以及本机设备发现通道活跃数（对应 mAnnounceServer 的 connected/total 语义）。
import {getNativeRequire} from "../utils/native-require";
import {recordLanSystemLog} from "./lan-sync-events";

export interface LanTransferStatsSnapshot {
    /** 统计起点（进程/插件加载后首次使用该模块的时间） */
    startedAt: number;
    updatedAt: number;
    /** 上传：本机发出的请求体字节（推送/写入/查询） */
    upBytes: number;
    /** 下载：本机收到的响应体字节（拉取/读取） */
    downBytes: number;
    /** 估算的当前上传/下载速率（字节/秒） */
    upRateBps: number;
    downRateBps: number;
    peakUpRateBps: number;
    peakDownRateBps: number;
    requests: number;
    errors: number;
}

const RATE_WINDOW_SEC = 2;

/**
 * 0.6.1163：传输统计共享运行时。插件热更新/一键局域网更新后新 bundle 继续沿用旧 bundle 的会话起点、
 * 累计上传/下载字节、峰值速率、请求/失败计数与速率滑窗桶，避免监控摘要与诊断面板在热更新后突然归零、
 * 运行时长从零重算；记录上行/下行、成功/失败请求、重置与读取均按阶段门控。
 */
export type LanTransferStatsSharedPhase = "init-existing" | "init-new" | "record-up" | "record-down" | "note-ok" | "note-error" | "reset" | "read-snapshot";
export interface LanTransferStatsSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    writeBytes: boolean;
    writeUp: boolean;
    writeDown: boolean;
    writeUpdatedAt: boolean;
    updatePeaks: boolean;
    writeRequests: boolean;
    countError: boolean;
    resetCounters: boolean;
    clearBuckets: boolean;
    readSnapshot: boolean;
}
export function lanTransferStatsSharedPlan(sharedValid: boolean, phase: LanTransferStatsSharedPhase): LanTransferStatsSharedPlan {
    const off: LanTransferStatsSharedPlan = {proceed: false, reuseShared: false, createShared: false, writeBytes: false, writeUp: false, writeDown: false, writeUpdatedAt: false, updatePeaks: false, writeRequests: false, countError: false, resetCounters: false, clearBuckets: false, readSnapshot: false};
    const known: LanTransferStatsSharedPhase[] = ["init-existing", "init-new", "record-up", "record-down", "note-ok", "note-error", "reset", "read-snapshot"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "record-up") return {...off, proceed: true, writeBytes: true, writeUp: true, writeUpdatedAt: true, updatePeaks: true};
    if (phase === "record-down") return {...off, proceed: true, writeBytes: true, writeDown: true, writeUpdatedAt: true, updatePeaks: true};
    if (phase === "note-ok") return {...off, proceed: true, writeRequests: true, writeUpdatedAt: true};
    if (phase === "note-error") return {...off, proceed: true, writeRequests: true, countError: true, writeUpdatedAt: true};
    if (phase === "reset") return {...off, proceed: true, resetCounters: true, clearBuckets: true};
    return {...off, proceed: true, readSnapshot: true};
}
export function lanTransferStatsShared1163ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanTransferStatsSharedPlan;
    const off = (x: LanTransferStatsSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.writeBytes === false && x.writeUp === false && x.writeDown === false && x.writeUpdatedAt === false && x.updatePeaks === false && x.writeRequests === false && x.countError === false && x.resetCounters === false && x.clearBuckets === false && x.readSnapshot === false;
    const initOld = p(true, "init-existing");
    const initNew = p(false, "init-new");
    const up = p(true, "record-up");
    const down = p(true, "record-down");
    const noteOk = p(true, "note-ok");
    const noteError = p(true, "note-error");
    const reset = p(true, "reset");
    const read = p(true, "read-snapshot");
    const unknown = p(true, "unknown" as LanTransferStatsSharedPhase);
    const checks = [
        {name: "初始化统计已有有效共享运行时直接复用，缺失时拒绝复用且不触发任何写入", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && initOld.writeBytes === false && initOld.readSnapshot === false && off(p(false, "init-existing"))},
        {name: "初始化无有效共享运行时创建统计与速率桶槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && initNew.writeBytes === false && initNew.writeRequests === false && off(p(true, "init-new"))},
        {name: "记录上行与下行仅写对应方向字节与速率桶，并更新活动时间与峰速不触碰请求计数", pass: up.proceed === true && up.writeBytes === true && up.writeUp === true && up.writeDown === false && up.writeUpdatedAt === true && up.updatePeaks === true && up.writeRequests === false && up.countError === false && down.proceed === true && down.writeBytes === true && down.writeDown === true && down.writeUp === false && down.writeUpdatedAt === true && down.updatePeaks === true && down.writeRequests === false && down.resetCounters === false},
        {name: "记录成功请求仅增加请求数并更新活动时间，不计失败不改字节峰值不重置不读取", pass: noteOk.proceed === true && noteOk.writeRequests === true && noteOk.writeUpdatedAt === true && noteOk.countError === false && noteOk.writeBytes === false && noteOk.updatePeaks === false && noteOk.resetCounters === false && noteOk.readSnapshot === false},
        {name: "记录失败请求增加请求数并计一次失败且更新活动时间，不改字节峰值不重置不读取", pass: noteError.proceed === true && noteError.writeRequests === true && noteError.countError === true && noteError.writeUpdatedAt === true && noteError.writeBytes === false && noteError.updatePeaks === false && noteError.resetCounters === false && noteError.readSnapshot === false},
        {name: "重置统计仅清零计数并清空上下行速率桶，不写入不记录请求不读取", pass: reset.proceed === true && reset.resetCounters === true && reset.clearBuckets === true && reset.writeBytes === false && reset.writeRequests === false && reset.updatePeaks === false && reset.readSnapshot === false && reset.reuseShared === false},
        {name: "读取统计快照仅允许读取共享统计，不修改计数速率桶或初始化槽位", pass: read.proceed === true && read.readSnapshot === true && read.writeBytes === false && read.writeRequests === false && read.updatePeaks === false && read.resetCounters === false && read.clearBuckets === false && read.reuseShared === false},
        {name: "无效共享拒绝统计记录重置与读取全部阶段，未知阶段即使共享有效也拒绝全部动作", pass: off(p(false, "record-up")) && off(p(false, "record-down")) && off(p(false, "note-ok")) && off(p(false, "note-error")) && off(p(false, "reset")) && off(p(false, "read-snapshot")) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanTransferStatsSharedState {
    startedAt: number;
    updatedAt: number;
    upBytes: number;
    downBytes: number;
    peakUpRateBps: number;
    peakDownRateBps: number;
    requests: number;
    errors: number;
    upBuckets: Map<number, number>;
    downBuckets: Map<number, number>;
}
const lanTransferStatsSharedFallback: LanTransferStatsSharedState = {
    startedAt: Date.now(), updatedAt: 0, upBytes: 0, downBytes: 0, peakUpRateBps: 0, peakDownRateBps: 0, requests: 0, errors: 0,
    upBuckets: new Map(), downBuckets: new Map(),
};
export function sharedLanTransferStatsState(): LanTransferStatsSharedState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanTransferStatsSharedRuntime;
        const valid = !!(existing && typeof existing === "object"
            && typeof existing.startedAt === "number" && existing.startedAt > 0
            && typeof existing.updatedAt === "number" && typeof existing.upBytes === "number" && typeof existing.downBytes === "number"
            && typeof existing.peakUpRateBps === "number" && typeof existing.peakDownRateBps === "number"
            && typeof existing.requests === "number" && typeof existing.errors === "number"
            && existing.upBuckets instanceof Map && existing.downBuckets instanceof Map);
        const init = lanTransferStatsSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanTransferStatsSharedState;
        if (init.createShared) {
            const created: LanTransferStatsSharedState = {
                startedAt: Date.now(), updatedAt: 0, upBytes: 0, downBytes: 0, peakUpRateBps: 0, peakDownRateBps: 0, requests: 0, errors: 0,
                upBuckets: new Map(), downBuckets: new Map(),
            };
            g.__syfeLanTransferStatsSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanTransferStatsSharedFallback;
}
const transferStatsShared = sharedLanTransferStatsState();
const startedAt = transferStatsShared.startedAt;
const upBuckets = transferStatsShared.upBuckets;
const downBuckets = transferStatsShared.downBuckets;
function isLanTransferStatsSharedValid(): boolean {
    return transferStatsShared.upBuckets instanceof Map && transferStatsShared.downBuckets instanceof Map && typeof transferStatsShared.upBytes === "number" && typeof transferStatsShared.startedAt === "number" && transferStatsShared.startedAt > 0;
}

function finiteNonNegative(n: unknown): number {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function addBucket(buckets: Map<number, number>, sec: number, bytes: number): void {
    if (bytes <= 0) return;
    buckets.set(sec, (buckets.get(sec) || 0) + bytes);
    // 只保留速率窗口内的桶；顺带清掉长时间不活跃后遗留的旧桶
    for (const key of buckets.keys()) {
        if (key < sec - RATE_WINDOW_SEC - 1) buckets.delete(key);
    }
}

function rateOf(buckets: Map<number, number>, nowSec: number): number {
    let sum = 0;
    for (let s = nowSec - RATE_WINDOW_SEC + 1; s <= nowSec; s++) {
        sum += buckets.get(s) || 0;
    }
    return Math.round(sum / RATE_WINDOW_SEC);
}

/** 记录一次 HTTP 往返/服务端已读写的传输字节；bytes ≤ 0 时忽略。 */
export function recordLanTransfer(direction: "up" | "down", bytes: number, at = Date.now()): void {
    const n = finiteNonNegative(bytes);
    if (n <= 0) return;
    const isUp = direction === "up";
    const plan = lanTransferStatsSharedPlan(isLanTransferStatsSharedValid(), isUp ? "record-up" : "record-down");
    if (!plan.proceed) return;
    const S = transferStatsShared;
    const sec = Math.floor(at / 1000);
    if (plan.writeBytes) {
        if (isUp && plan.writeUp) {
            S.upBytes += n;
            addBucket(upBuckets, sec, n);
        } else if (!isUp && plan.writeDown) {
            S.downBytes += n;
            addBucket(downBuckets, sec, n);
        }
    }
    if (plan.writeUpdatedAt) S.updatedAt = Math.max(S.updatedAt, at);
    if (plan.updatePeaks) {
        const upRate = rateOf(upBuckets, sec);
        const downRate = rateOf(downBuckets, sec);
        if (upRate > S.peakUpRateBps) S.peakUpRateBps = upRate;
        if (downRate > S.peakDownRateBps) S.peakDownRateBps = downRate;
    }
}

/** 记录一次请求成功/失败计数，用于诊断判断链路是否稳定。 */
export function noteLanTransferRequest(ok = true): void {
    const plan = lanTransferStatsSharedPlan(isLanTransferStatsSharedValid(), ok ? "note-ok" : "note-error");
    if (!plan.proceed) return;
    const S = transferStatsShared;
    if (plan.writeRequests) S.requests += 1;
    if (plan.countError && !ok) S.errors += 1;
    if (plan.writeUpdatedAt) S.updatedAt = Date.now();
}

export function resetLanTransferStats(): void {
    const plan = lanTransferStatsSharedPlan(isLanTransferStatsSharedValid(), "reset");
    if (!plan.proceed) return;
    const S = transferStatsShared;
    if (plan.resetCounters) {
        S.updatedAt = 0;
        S.upBytes = 0;
        S.downBytes = 0;
        S.peakUpRateBps = 0;
        S.peakDownRateBps = 0;
        S.requests = 0;
        S.errors = 0;
    }
    if (plan.clearBuckets) {
        upBuckets.clear();
        downBuckets.clear();
    }
}

export function getLanTransferStatsSnapshot(now = Date.now()): LanTransferStatsSnapshot {
    const plan = lanTransferStatsSharedPlan(isLanTransferStatsSharedValid(), "read-snapshot");
    const S = transferStatsShared;
    if (!plan.proceed || !plan.readSnapshot) {
        return {startedAt, updatedAt: startedAt, upBytes: 0, downBytes: 0, upRateBps: 0, downRateBps: 0, peakUpRateBps: 0, peakDownRateBps: 0, requests: 0, errors: 0};
    }
    const sec = Math.floor(now / 1000);
    return {
        startedAt,
        updatedAt: S.updatedAt || startedAt,
        upBytes: S.upBytes,
        downBytes: S.downBytes,
        upRateBps: rateOf(upBuckets, sec),
        downRateBps: rateOf(downBuckets, sec),
        peakUpRateBps: S.peakUpRateBps,
        peakDownRateBps: S.peakDownRateBps,
        requests: S.requests,
        errors: S.errors,
    };
}

/** 字节数转人类可读（B/KB/MB/GB/TB，1024 进制；参考 Android Util.readableFileSize）。 */
export function formatLanByteSize(bytes: number): string {
    const n = finiteNonNegative(bytes);
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toFixed(digits)} ${units[unit]}`;
}

/** 速率转文本（字节/秒 → B/s、KB/s、MB/s；参考 Android Util.readableTransferRate）。 */
export function formatLanTransferRate(bps: number): string {
    return `${formatLanByteSize(finiteNonNegative(bps))}/s`;
}

/** 顶部摘要栏的紧凑流量文本：活跃时显示速率，空闲时只显示累计；无流量返回空串。 */
export function formatLanTransferSummary(s: LanTransferStatsSnapshot): string {
    if (!s || (s.requests === 0 && s.upBytes === 0 && s.downBytes === 0)) return "";
    const active = s.upRateBps > 0 || s.downRateBps > 0;
    if (active) {
        return `↑ ${formatLanTransferRate(s.upRateBps)}（${formatLanByteSize(s.upBytes)}） · ↓ ${formatLanTransferRate(s.downRateBps)}（${formatLanByteSize(s.downBytes)}）`;
    }
    return `↑ ${formatLanByteSize(s.upBytes)} · ↓ ${formatLanByteSize(s.downBytes)}`;
}

/** 展开详情/诊断用的完整流量行。 */
export function formatLanTransferStatsDetail(s: LanTransferStatsSnapshot, exactTimes = false): string {
    const when = (at: number): string => {
        const d = new Date(at);
        return exactTimes ? d.toLocaleString() : d.toLocaleTimeString();
    };
    return `↑ ${formatLanTransferRate(s.upRateBps)}（共 ${formatLanByteSize(s.upBytes)}，峰值 ${formatLanTransferRate(s.peakUpRateBps)}）`
        + ` · ↓ ${formatLanTransferRate(s.downRateBps)}（共 ${formatLanByteSize(s.downBytes)}，峰值 ${formatLanTransferRate(s.peakDownRateBps)}）`
        + ` · 请求 ${s.requests} 次${s.errors ? `（失败 ${s.errors} 次）` : ""}`
        + ` · 自 ${when(s.startedAt)} 起${s.updatedAt ? `，最近活动 ${when(s.updatedAt)}` : ""}`;
}

// ===== 运行态快照（参考 Syncthing /rest/system/status 与 Android StatusFragment） =====

export type LanRuntimeMemorySource = "process" | "performance" | "none";

export interface LanRuntimeMemorySnapshot {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    memorySource: LanRuntimeMemorySource;
}

export interface LanRuntimeStatusSnapshot extends LanRuntimeMemorySnapshot {
    /** 当前插件/页面会话起点（模块加载时间） */
    startedAt: number;
    /** 会话运行时长（秒，向下取整） */
    uptimeSec: number;
    capturedAt: number;
}

function memBytes(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function readLanRuntimeMemory(): LanRuntimeMemorySnapshot {
    const readProcess = (proc: any): LanRuntimeMemorySnapshot | null => {
        try {
            if (!proc || typeof proc.memoryUsage !== "function") return null;
            const usage = proc.memoryUsage();
            if (!usage || typeof usage !== "object") return null;
            const rssBytes = memBytes(usage.rss);
            const heapUsedBytes = memBytes(usage.heapUsed);
            const heapTotalBytes = memBytes(usage.heapTotal);
            if (!rssBytes && !heapUsedBytes && !heapTotalBytes) return null;
            return {rssBytes, heapUsedBytes, heapTotalBytes, memorySource: "process"};
        } catch {
            return null;
        }
    };
    let proc: any = null;
    try { proc = (globalThis as any).process; } catch { /* 忽略 */ }
    const processSnapshot = readProcess(proc);
    if (processSnapshot) return processSnapshot;
    try {
        const req = getNativeRequire();
        if (req) {
            const nativeProcess = readProcess(req("process"));
            if (nativeProcess) return nativeProcess;
        }
    } catch { /* 忽略 */ }
    try {
        const perf: any = (globalThis as any).performance;
        const mem = perf?.memory;
        if (mem) {
            const heapUsedBytes = memBytes(mem.usedJSHeapSize);
            const heapTotalBytes = memBytes(mem.totalJSHeapSize);
            if (heapUsedBytes || heapTotalBytes) {
                return {rssBytes: 0, heapUsedBytes, heapTotalBytes, memorySource: "performance"};
            }
        }
    } catch { /* 忽略 */ }
    return {rssBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0, memorySource: "none"};
}

/** 当前运行态快照（只读、不落盘；测试可传 now/startedAt/memory 覆盖）。 */
export function getLanRuntimeStatusSnapshot(
    now = Date.now(),
    opts?: {startedAt?: number; memory?: Partial<LanRuntimeMemorySnapshot>},
): LanRuntimeStatusSnapshot {
    const sessionStart = Number.isFinite(Number(opts?.startedAt)) && Number(opts?.startedAt) > 0
        ? Math.floor(Number(opts?.startedAt))
        : startedAt;
    const memory = readLanRuntimeMemory();
    if (opts?.memory) {
        const m = opts.memory;
        if (m.rssBytes !== undefined) memory.rssBytes = memBytes(m.rssBytes);
        if (m.heapUsedBytes !== undefined) memory.heapUsedBytes = memBytes(m.heapUsedBytes);
        if (m.heapTotalBytes !== undefined) memory.heapTotalBytes = memBytes(m.heapTotalBytes);
        if (m.memorySource) memory.memorySource = m.memorySource;
    }
    return {
        ...memory,
        startedAt: sessionStart,
        uptimeSec: Math.max(0, Math.floor((Math.max(0, Number(now) || 0) - sessionStart) / 1000)),
        capturedAt: Math.max(0, Number(now) || 0),
    };
}

/** 运行时长文本，对齐 Android StatusFragment 的 uptime 格式（3d 04h 12m / 2h 05m / 12m）。 */
export function formatLanRuntimeUptime(seconds: number): string {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days > 0) return `${days}d ${String(hours).padStart(2, "0")}h ${String(minutes).padStart(2, "0")}m`;
    if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
    return `${minutes}m`;
}

/** 单行运行态说明：运行时长 + 内存占用 + 发现通道活跃数（channels 可省）。 */
export function formatLanRuntimeStatusDetail(
    s: LanRuntimeStatusSnapshot,
    channels?: {active: number; total: number} | null,
): string {
    const parts: string[] = [`运行时长 ${formatLanRuntimeUptime(s.uptimeSec)}`];
    if (s.memorySource === "process" && s.rssBytes > 0) {
        parts.push(`内存 常驻 ${formatLanByteSize(s.rssBytes)}${s.heapUsedBytes > 0 ? `（JS 堆 ${formatLanByteSize(s.heapUsedBytes)}）` : ""}`);
    } else if (s.heapUsedBytes > 0) {
        parts.push(`内存 JS 堆 ${formatLanByteSize(s.heapUsedBytes)}`);
    } else {
        parts.push("内存 不可用");
    }
    if (channels) {
        const total = Math.max(0, Math.floor(Number(channels.total) || 0));
        const active = Math.max(0, Math.floor(Number(channels.active) || 0));
        parts.push(total > 0 ? `发现通道 ${Math.min(active, total)}/${total}` : "发现通道 未启用");
    }
    return parts.join(" · ");
}

// ===== 服务监听状态与最近连接尝试（参考 Syncthing /rest/system/status 的
// connectionServiceStatus / lastDialStatus 与 Android SystemStatus 模型） =====

export interface LanConnectionServiceStatus {
    id: string;
    running: boolean;
    starting: boolean;
    configuredHost: string;
    configuredPort: number;
    boundHost: string;
    boundPort: number;
    startedAt: number;
    lastError: string;
    lastErrorAt: number;
}

export interface LanDialStatusEntry {
    /** 规范化后的目标地址（protocol//host:port） */
    target: string;
    ok: boolean;
    status: number;
    error: string;
    via: "direct" | "proxy";
    at: number;
    ms: number;
}

const MAX_DIAL_STATUS_ENTRIES = 32;

/**
 * 0.6.1162：服务监听状态与最近连接尝试共享运行时。插件热更新/一键局域网更新后新 bundle 继续沿用旧 bundle 的服务监听运行态、
 * 配置/绑定地址、启动时间、最近错误与最近连接尝试表，避免实际监听仍在共享运行时中却误报未运行、错误与连接诊断丢失；
 * 开始启动、监听成功、停止、失败、运行期错误、测试恢复/重置与连接尝试写入/读取/清空均按阶段门控。
 */
export type LanServiceStatusSharedPhase = "init-existing" | "init-new" | "server-starting" | "server-listening" | "server-stopped" | "server-failed" | "server-error" | "server-restore" | "server-reset" | "dial-note" | "dial-read" | "dial-reset";
export interface LanServiceStatusSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    setServerState: boolean;
    clearLastError: boolean;
    setLastError: boolean;
    writeDial: boolean;
    readDial: boolean;
    clearDial: boolean;
}
export function lanServiceStatusSharedPlan(sharedValid: boolean, phase: LanServiceStatusSharedPhase): LanServiceStatusSharedPlan {
    const off: LanServiceStatusSharedPlan = {proceed: false, reuseShared: false, createShared: false, setServerState: false, clearLastError: false, setLastError: false, writeDial: false, readDial: false, clearDial: false};
    const known: LanServiceStatusSharedPhase[] = ["init-existing", "init-new", "server-starting", "server-listening", "server-stopped", "server-failed", "server-error", "server-restore", "server-reset", "dial-note", "dial-read", "dial-reset"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "server-starting" || phase === "server-listening") return {...off, proceed: true, setServerState: true, clearLastError: true};
    if (phase === "server-stopped") return {...off, proceed: true, setServerState: true};
    if (phase === "server-failed" || phase === "server-restore") return {...off, proceed: true, setServerState: true, setLastError: true};
    if (phase === "server-error") return {...off, proceed: true, setLastError: true};
    if (phase === "server-reset") return {...off, proceed: true, setServerState: true, clearLastError: true};
    if (phase === "dial-note") return {...off, proceed: true, writeDial: true};
    if (phase === "dial-read") return {...off, proceed: true, readDial: true};
    return {...off, proceed: true, clearDial: true};
}
export function lanServiceStatusShared1162ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanServiceStatusSharedPlan;
    const off = (x: LanServiceStatusSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.setServerState === false && x.clearLastError === false && x.setLastError === false && x.writeDial === false && x.readDial === false && x.clearDial === false;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const starting = p(true, "server-starting");
    const listening = p(true, "server-listening");
    const stopped = p(true, "server-stopped");
    const failed = p(true, "server-failed");
    const error = p(true, "server-error");
    const restore = p(true, "server-restore");
    const reset = p(true, "server-reset");
    const dialNote = p(true, "dial-note");
    const dialRead = p(true, "dial-read");
    const dialReset = p(true, "dial-reset");
    const unknown = p(true, "unknown" as LanServiceStatusSharedPhase);
    const checks = [
        {name: "初始化服务状态已有有效共享运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && initOld.setServerState === false && off(initOldMissing)},
        {name: "初始化无有效共享运行时创建服务与连接尝试状态槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && initNew.setServerState === false && initNew.writeDial === false && off(initNewExisting)},
        {name: "开始启动与监听成功允许写入服务状态并清理旧错误，不写错误不触碰连接表", pass: starting.proceed === true && starting.setServerState === true && starting.clearLastError === true && starting.setLastError === false && starting.writeDial === false && listening.proceed === true && listening.setServerState === true && listening.clearLastError === true && listening.setLastError === false && listening.readDial === false},
        {name: "服务停止仅允许写入服务状态，不清理错误不记录新错误不触碰连接表", pass: stopped.proceed === true && stopped.setServerState === true && stopped.clearLastError === false && stopped.setLastError === false && stopped.writeDial === false && stopped.readDial === false && stopped.clearDial === false},
        {name: "启动失败允许写入服务状态与最近错误，运行期错误只写错误不改运行态", pass: failed.proceed === true && failed.setServerState === true && failed.setLastError === true && failed.clearLastError === false && error.proceed === true && error.setLastError === true && error.setServerState === false && error.clearLastError === false},
        {name: "测试恢复写入完整服务状态与最近错误，测试重置写入服务状态并清空错误", pass: restore.proceed === true && restore.setServerState === true && restore.setLastError === true && restore.clearLastError === false && reset.proceed === true && reset.setServerState === true && reset.clearLastError === true && reset.setLastError === false},
        {name: "连接尝试写入、读取与清空各自只允许对应操作，不影响服务状态与其他连接操作", pass: dialNote.proceed === true && dialNote.writeDial === true && dialNote.readDial === false && dialNote.clearDial === false && dialNote.setServerState === false && dialRead.proceed === true && dialRead.readDial === true && dialRead.writeDial === false && dialRead.clearDial === false && dialReset.proceed === true && dialReset.clearDial === true && dialReset.writeDial === false && dialReset.readDial === false && dialReset.setServerState === false},
        {name: "无效共享拒绝服务与连接尝试全部阶段，未知阶段即使共享有效也拒绝全部动作", pass: off(p(false, "server-starting")) && off(p(false, "server-failed")) && off(p(false, "server-reset")) && off(p(false, "dial-note")) && off(p(false, "dial-read")) && off(p(false, "dial-reset")) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanServiceStatusSharedState {
    serverStarting: boolean;
    serverRunning: boolean;
    serverConfiguredHost: string;
    serverConfiguredPort: number;
    serverBoundHost: string;
    serverBoundPort: number;
    serverStartedAt: number;
    serverLastError: string;
    serverLastErrorAt: number;
    dialStatuses: Map<string, LanDialStatusEntry>;
}
const lanServiceStatusSharedFallback: LanServiceStatusSharedState = {
    serverStarting: false, serverRunning: false, serverConfiguredHost: "", serverConfiguredPort: 0, serverBoundHost: "", serverBoundPort: 0,
    serverStartedAt: 0, serverLastError: "", serverLastErrorAt: 0, dialStatuses: new Map(),
};
export function sharedLanServiceStatusState(): LanServiceStatusSharedState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanServiceStatusSharedRuntime;
        const valid = !!(existing && typeof existing === "object"
            && typeof existing.serverStarting === "boolean" && typeof existing.serverRunning === "boolean"
            && typeof existing.serverConfiguredHost === "string" && typeof existing.serverConfiguredPort === "number"
            && typeof existing.serverBoundHost === "string" && typeof existing.serverBoundPort === "number"
            && typeof existing.serverStartedAt === "number" && typeof existing.serverLastError === "string"
            && typeof existing.serverLastErrorAt === "number" && existing.dialStatuses instanceof Map);
        const init = lanServiceStatusSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanServiceStatusSharedState;
        if (init.createShared) {
            const created: LanServiceStatusSharedState = {
                serverStarting: false, serverRunning: false, serverConfiguredHost: "", serverConfiguredPort: 0, serverBoundHost: "", serverBoundPort: 0,
                serverStartedAt: 0, serverLastError: "", serverLastErrorAt: 0, dialStatuses: new Map(),
            };
            g.__syfeLanServiceStatusSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanServiceStatusSharedFallback;
}
const serviceStatusShared = sharedLanServiceStatusState();
function isLanServiceStatusSharedValid(): boolean {
    return serviceStatusShared.dialStatuses instanceof Map && typeof serviceStatusShared.serverRunning === "boolean";
}
const dialStatuses = serviceStatusShared.dialStatuses;

function cleanStatusText(value: unknown, max = 240): string {
    return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** 规范化连接目标：同一协议/主机/端口只保留最近一次尝试，不记录 URL 路径或查询串。 */
export function normalizeLanDialTarget(url: string): string {
    const raw = String(url || "").trim();
    if (!raw) return "";
    try {
        const u = new URL(raw);
        if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "ws:" || u.protocol === "wss:") {
            return `${u.protocol}//${u.host}`;
        }
        return cleanStatusText(raw, 200);
    } catch {
        return cleanStatusText(raw, 200);
    }
}

export function noteLanServerStarting(host: string, port: number, at = Date.now()): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-starting");
    if (!plan.proceed) return;
    const S = serviceStatusShared;
    if (plan.setServerState) {
        S.serverStarting = true;
        S.serverRunning = false;
        S.serverConfiguredHost = cleanStatusText(host, 120);
        S.serverConfiguredPort = Math.max(0, Math.floor(Number(port) || 0));
        S.serverBoundHost = "";
        S.serverBoundPort = 0;
        S.serverStartedAt = 0;
    }
    if (plan.clearLastError) {
        S.serverLastError = "";
        S.serverLastErrorAt = Math.max(0, Number(at) || 0);
    }
}

export function noteLanServerListening(host: string, port: number, at = Date.now()): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-listening");
    if (!plan.proceed) return;
    const S = serviceStatusShared;
    if (plan.setServerState) {
        S.serverStarting = false;
        S.serverRunning = true;
        S.serverConfiguredHost = cleanStatusText(host, 120) || S.serverConfiguredHost;
        S.serverConfiguredPort = Math.max(0, Math.floor(Number(port) || S.serverConfiguredPort || 0));
        S.serverBoundHost = cleanStatusText(host, 120);
        S.serverBoundPort = Math.max(0, Math.floor(Number(port) || 0));
        S.serverStartedAt = Math.max(0, Number(at) || 0);
    }
    if (plan.clearLastError) {
        S.serverLastError = "";
        S.serverLastErrorAt = 0;
    }
}

export function noteLanServerStopped(): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-stopped");
    if (!plan.proceed || !plan.setServerState) return;
    const S = serviceStatusShared;
    S.serverStarting = false;
    S.serverRunning = false;
    S.serverBoundHost = "";
    S.serverBoundPort = 0;
    S.serverStartedAt = 0;
}

export function noteLanServerFailed(host: string, port: number, error: string, at = Date.now()): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-failed");
    if (!plan.proceed) return;
    const S = serviceStatusShared;
    const nextError = cleanStatusText(error, 300);
    if (plan.setServerState) {
        S.serverStarting = false;
        S.serverRunning = false;
        S.serverConfiguredHost = cleanStatusText(host, 120) || S.serverConfiguredHost;
        S.serverConfiguredPort = Math.max(0, Math.floor(Number(port) || S.serverConfiguredPort || 0));
        S.serverBoundHost = "";
        S.serverBoundPort = 0;
        S.serverStartedAt = 0;
    }
    if (plan.setLastError) {
        S.serverLastError = nextError;
        S.serverLastErrorAt = Math.max(0, Number(at) || 0);
        noteLanSystemError("服务监听", S.serverLastError, at);
    }
}

/** 监听运行期错误：保留 running 状态（由调用方决定是否停止服务），仅记录最近错误。 */
export function noteLanServerError(error: string, at = Date.now()): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-error");
    if (!plan.proceed || !plan.setLastError) return;
    const S = serviceStatusShared;
    S.serverLastError = cleanStatusText(error, 300);
    S.serverLastErrorAt = Math.max(0, Number(at) || 0);
    noteLanSystemError("服务监听", S.serverLastError, at);
}

export function getLanConnectionServiceStatus(): LanConnectionServiceStatus {
    const S = serviceStatusShared;
    return {
        id: "lan-sync",
        running: S.serverRunning,
        starting: S.serverStarting,
        configuredHost: S.serverConfiguredHost,
        configuredPort: S.serverConfiguredPort,
        boundHost: S.serverBoundHost,
        boundPort: S.serverBoundPort,
        startedAt: S.serverStartedAt,
        lastError: S.serverLastError,
        lastErrorAt: S.serverLastErrorAt,
    };
}

/** 测试恢复用：把服务监听状态还原为调用前快照。 */
export function restoreLanConnectionServiceStatusForTest(s: LanConnectionServiceStatus): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-restore");
    if (!plan.proceed || !s) return;
    const S = serviceStatusShared;
    if (plan.setServerState) {
        S.serverStarting = s.starting === true;
        S.serverRunning = s.running === true;
        S.serverConfiguredHost = cleanStatusText(s.configuredHost, 120);
        S.serverConfiguredPort = Math.max(0, Math.floor(Number(s.configuredPort) || 0));
        S.serverBoundHost = cleanStatusText(s.boundHost, 120);
        S.serverBoundPort = Math.max(0, Math.floor(Number(s.boundPort) || 0));
        S.serverStartedAt = Math.max(0, Number(s.startedAt) || 0);
    }
    if (plan.setLastError) {
        S.serverLastError = cleanStatusText(s.lastError, 300);
        S.serverLastErrorAt = Math.max(0, Number(s.lastErrorAt) || 0);
    }
}

export function resetLanConnectionServiceStatusForTest(): void {
    const plan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "server-reset");
    if (!plan.proceed) return;
    const S = serviceStatusShared;
    if (plan.setServerState) {
        S.serverStarting = false;
        S.serverRunning = false;
        S.serverConfiguredHost = "";
        S.serverConfiguredPort = 0;
        S.serverBoundHost = "";
        S.serverBoundPort = 0;
        S.serverStartedAt = 0;
    }
    if (plan.clearLastError) {
        S.serverLastError = "";
        S.serverLastErrorAt = 0;
    }
}

/** 服务监听单行文本：运行中 · 监听 0.0.0.0:39099 · 已监听 2m；未运行时透出最近错误。 */
export function formatLanServerStatusDetail(s: LanConnectionServiceStatus, now = Date.now()): string {
    if (!s) return "未运行";
    if (s.running) {
        const host = s.boundHost || s.configuredHost || "0.0.0.0";
        const port = s.boundPort || s.configuredPort;
        const up = s.startedAt > 0 ? ` · 已监听 ${formatLanRuntimeUptime(Math.max(0, Math.floor((Math.max(0, Number(now) || 0) - s.startedAt) / 1000)))}` : "";
        const err = s.lastError ? ` · 最近错误 ${s.lastError}` : "";
        return `运行中 · 监听 ${host}:${port || "?"}${up}${err}`;
    }
    if (s.starting) {
        return `启动中 · 监听 ${s.configuredHost || "0.0.0.0"}:${s.configuredPort || "?"}`;
    }
    return s.lastError ? `未运行 · 最近错误 ${s.lastError}` : "未运行";
}

export function noteLanDialAttempt(input: {
    url?: string;
    target?: string;
    ok: boolean;
    status?: number;
    error?: string;
    via?: "direct" | "proxy";
    at?: number;
    ms?: number;
}): void {
    if (!input) return;
    const target = input.target ? cleanStatusText(input.target, 200) : normalizeLanDialTarget(String(input.url || ""));
    if (!target) return;
    const at = Math.max(0, Number(input.at) || Date.now());
    const entry: LanDialStatusEntry = {
        target,
        ok: input.ok === true,
        status: Math.max(0, Math.floor(Number(input.status) || 0)),
        error: input.ok === true ? "" : cleanStatusText(input.error, 240),
        via: input.via === "proxy" ? "proxy" : "direct",
        at,
        ms: Math.max(0, Math.floor(Number(input.ms) || 0)),
    };
    // 先删后插：Map 迭代顺序保持最近一次尝试在最后，超限时淘汰最久未尝试的目标
    const dialPlan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "dial-note");
    if (!dialPlan.proceed || !dialPlan.writeDial) return;
    if (dialStatuses.has(target)) dialStatuses.delete(target);
    dialStatuses.set(target, entry);
    while (dialStatuses.size > MAX_DIAL_STATUS_ENTRIES) {
        const oldest = dialStatuses.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        dialStatuses.delete(oldest);
    }
}

/** 最近连接尝试（按最近一次尝试时间倒序）。 */
export function getLanDialStatuses(): LanDialStatusEntry[] {
    const dialPlan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "dial-read");
    if (!dialPlan.proceed || !dialPlan.readDial) return [];
    return Array.from(dialStatuses.values()).sort((a, b) => b.at - a.at || a.target.localeCompare(b.target));
}

export function resetLanDialStatuses(): void {
    const dialPlan = lanServiceStatusSharedPlan(isLanServiceStatusSharedValid(), "dial-reset");
    if (!dialPlan.proceed || !dialPlan.clearDial) return;
    dialStatuses.clear();
}

export function formatLanDialStatusSummary(e: LanDialStatusEntry): string {
    if (!e) return "";
    const via = e.via === "proxy" ? "经内核代理" : "直连";
    if (e.ok) {
        const code = e.status > 0 ? `HTTP ${e.status}，` : "";
        return `${e.target} · ${via}成功（${code}${e.ms} ms）`;
    }
    const status = e.status > 0 ? `HTTP ${e.status}` : "";
    const detail = [status, e.error].filter(Boolean).join(" ");
    return `${e.target} · ${via}失败${detail ? `（${detail}）` : ""}`;
}

export function formatLanDialStatusDetail(entries: LanDialStatusEntry[], exactTimes = false): string {
    const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
    if (!list.length) return "无连接记录";
    const fmtTime = (at: number): string => {
        if (!at) return "";
        const d = new Date(at);
        return exactTimes ? d.toLocaleString() : d.toLocaleTimeString();
    };
    return list.slice(0, 8).map(e => {
        const when = fmtTime(e.at);
        return `${formatLanDialStatusSummary(e)}${when ? ` · ${when}` : ""}`;
    }).join("；");
}

// ===== 系统错误日志（参考 Syncthing /rest/system/error、/rest/system/error/clear 与
// 支持包 errors.json：收集服务监听/设备发现/同步失败等运行期错误，内存环形缓冲，
// 连续相同错误合并计数，需手动清除；不落盘、不包含文件内容或令牌） =====

export interface LanSystemErrorEntry {
    when: number;
    source: string;
    message: string;
    /** 连续相同错误合并次数（默认 1） */
    count: number;
}

const MAX_SYSTEM_ERRORS = 100;

/**
 * 0.6.1164：系统错误缓冲共享运行时。插件热更新/一键局域网更新后新 bundle 继续沿用旧 bundle 收集的
 * 服务监听/设备发现/同步失败等运行期错误与连续合并计数，避免诊断与支持包错误列表在热更新后清空、
 * 旧 bundle 异步回调写入旧缓冲造成两套错误记录；连续错误合并、新错误追加与超限淘汰、读取、手动清空、
 * 测试恢复与测试重置均按阶段门控。
 */
export type LanSystemErrorsSharedPhase = "init-existing" | "init-new" | "note-duplicate" | "note-append" | "read" | "clear-manual" | "restore" | "reset";
export interface LanSystemErrorsSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    appendEntry: boolean;
    mergeDuplicate: boolean;
    evictOldest: boolean;
    readEntries: boolean;
    clearBuffer: boolean;
    restoreEntries: boolean;
}
export function lanSystemErrorsSharedPlan(sharedValid: boolean, phase: LanSystemErrorsSharedPhase): LanSystemErrorsSharedPlan {
    const off: LanSystemErrorsSharedPlan = {proceed: false, reuseShared: false, createShared: false, appendEntry: false, mergeDuplicate: false, evictOldest: false, readEntries: false, clearBuffer: false, restoreEntries: false};
    const known: LanSystemErrorsSharedPhase[] = ["init-existing", "init-new", "note-duplicate", "note-append", "read", "clear-manual", "restore", "reset"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "note-duplicate") return {...off, proceed: true, mergeDuplicate: true};
    if (phase === "note-append") return {...off, proceed: true, appendEntry: true, evictOldest: true};
    if (phase === "read") return {...off, proceed: true, readEntries: true};
    if (phase === "clear-manual" || phase === "reset") return {...off, proceed: true, clearBuffer: true};
    return {...off, proceed: true, restoreEntries: true};
}
export function lanSystemErrorsShared1164ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanSystemErrorsSharedPlan;
    const off = (x: LanSystemErrorsSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.appendEntry === false && x.mergeDuplicate === false && x.evictOldest === false && x.readEntries === false && x.clearBuffer === false && x.restoreEntries === false;
    const initOld = p(true, "init-existing");
    const initNew = p(false, "init-new");
    const dup = p(true, "note-duplicate");
    const append = p(true, "note-append");
    const read = p(true, "read");
    const clear = p(true, "clear-manual");
    const restore = p(true, "restore");
    const reset = p(true, "reset");
    const unknown = p(true, "unknown" as LanSystemErrorsSharedPhase);
    const checks = [
        {name: "初始化错误缓冲已有有效共享运行时直接复用，缺失时拒绝复用且不触发任何错误操作", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && initOld.appendEntry === false && initOld.readEntries === false && initOld.clearBuffer === false && off(p(false, "init-existing"))},
        {name: "初始化无有效共享运行时创建错误缓冲槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && initNew.appendEntry === false && initNew.clearBuffer === false && off(p(true, "init-new"))},
        {name: "记录连续相同错误仅允许合并末条计数并更新时间，不追加不淘汰不清空不读取", pass: dup.proceed === true && dup.mergeDuplicate === true && dup.appendEntry === false && dup.evictOldest === false && dup.readEntries === false && dup.clearBuffer === false && dup.restoreEntries === false},
        {name: "记录新错误仅允许追加并超限淘汰最早记录，不合并不清空不读取", pass: append.proceed === true && append.appendEntry === true && append.evictOldest === true && append.mergeDuplicate === false && append.readEntries === false && append.clearBuffer === false && append.restoreEntries === false},
        {name: "读取错误列表与错误数量仅允许读取共享缓冲，不写入不合并不淘汰不清空", pass: read.proceed === true && read.readEntries === true && read.appendEntry === false && read.mergeDuplicate === false && read.evictOldest === false && read.clearBuffer === false && read.restoreEntries === false},
        {name: "手动清空与测试重置均只允许清空共享错误缓冲，不追加不合并不读取不恢复", pass: clear.proceed === true && clear.clearBuffer === true && clear.appendEntry === false && clear.mergeDuplicate === false && clear.readEntries === false && clear.restoreEntries === false && reset.proceed === true && reset.clearBuffer === true && reset.appendEntry === false && reset.readEntries === false && reset.restoreEntries === false},
        {name: "测试恢复仅允许清空后回填快照，不追加不合并不读取不影响其他操作", pass: restore.proceed === true && restore.restoreEntries === true && restore.appendEntry === false && restore.mergeDuplicate === false && restore.evictOldest === false && restore.readEntries === false && restore.clearBuffer === false},
        {name: "无效共享拒绝错误合并追加读取清空恢复重置全部阶段，未知阶段即使共享有效也拒绝全部动作", pass: off(p(false, "note-duplicate")) && off(p(false, "note-append")) && off(p(false, "read")) && off(p(false, "clear-manual")) && off(p(false, "restore")) && off(p(false, "reset")) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanSystemErrorsSharedState {
    errors: LanSystemErrorEntry[];
}
const lanSystemErrorsSharedFallback: LanSystemErrorsSharedState = {errors: []};
export function sharedLanSystemErrorsState(): LanSystemErrorsSharedState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanSystemErrorsSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && Array.isArray(existing.errors));
        const init = lanSystemErrorsSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanSystemErrorsSharedState;
        if (init.createShared) {
            const created: LanSystemErrorsSharedState = {errors: []};
            g.__syfeLanSystemErrorsSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanSystemErrorsSharedFallback;
}
const systemErrorsShared = sharedLanSystemErrorsState();
const systemErrors = systemErrorsShared.errors;
function isLanSystemErrorsSharedValid(): boolean {
    return Array.isArray(systemErrorsShared.errors);
}

export function noteLanSystemError(source: string, message: unknown, at = Date.now()): void {
    const src = cleanStatusText(source, 20) || "同步";
    // 错误文本可能夹带请求 URL，把查询里的令牌/密码参数脱敏后再入缓冲
    const msg = cleanStatusText(message, 400).replace(/(^|[\s?&(])((?:token|password|passwd|pwd|secret)=)[^&\s"')]+/gi, "$1$2***");
    if (!msg) return;
    const when = Math.max(0, Number(at) || 0);
    const last = systemErrors[systemErrors.length - 1];
    const duplicate = !!(last && last.source === src && last.message === msg);
    const plan = lanSystemErrorsSharedPlan(isLanSystemErrorsSharedValid(), duplicate ? "note-duplicate" : "note-append");
    if (!plan.proceed) return;
    recordLanSystemLog("ERROR", src, msg, undefined, when || Date.now());
    if (duplicate && plan.mergeDuplicate && last) {
        last.when = when;
        last.count = Math.max(1, Number(last.count) || 1) + 1;
        return;
    }
    if (plan.appendEntry) {
        systemErrors.push({when, source: src, message: msg, count: 1});
        if (plan.evictOldest && systemErrors.length > MAX_SYSTEM_ERRORS) systemErrors.splice(0, systemErrors.length - MAX_SYSTEM_ERRORS);
    }
}

export function getLanSystemErrors(): LanSystemErrorEntry[] {
    const plan = lanSystemErrorsSharedPlan(isLanSystemErrorsSharedValid(), "read");
    if (!plan.proceed || !plan.readEntries) return [];
    return systemErrors.map(e => ({...e}));
}

export function getLanSystemErrorCount(): number {
    const plan = lanSystemErrorsSharedPlan(isLanSystemErrorsSharedValid(), "read");
    if (!plan.proceed || !plan.readEntries) return 0;
    return systemErrors.length;
}

export function clearLanSystemErrors(): number {
    const plan = lanSystemErrorsSharedPlan(isLanSystemErrorsSharedValid(), "clear-manual");
    if (!plan.proceed || !plan.clearBuffer) return 0;
    const n = systemErrors.length;
    systemErrors.length = 0;
    return n;
}

/** 测试恢复用：把系统错误缓冲还原为调用前快照。 */
export function restoreLanSystemErrorsForTest(entries: LanSystemErrorEntry[]): void {
    const plan = lanSystemErrorsSharedPlan(isLanSystemErrorsSharedValid(), "restore");
    if (!plan.proceed || !plan.restoreEntries) return;
    systemErrors.length = 0;
    if (!Array.isArray(entries)) return;
    for (const e of entries.slice(-MAX_SYSTEM_ERRORS)) {
        const msg = cleanStatusText(e?.message, 400);
        if (!msg) continue;
        systemErrors.push({
            when: Math.max(0, Number(e?.when) || 0),
            source: cleanStatusText(e?.source, 20) || "同步",
            message: msg,
            count: Math.max(1, Math.floor(Number(e?.count) || 1)),
        });
    }
}

export function resetLanSystemErrorsForTest(): void {
    const plan = lanSystemErrorsSharedPlan(isLanSystemErrorsSharedValid(), "reset");
    if (!plan.proceed || !plan.clearBuffer) return;
    systemErrors.length = 0;
}

/** 单条系统错误：时间 · 来源：消息（连续相同错误 ×N） */
export function formatLanSystemErrorLine(e: LanSystemErrorEntry, exactTimes = false): string {
    if (!e) return "";
    const when = e.when > 0 ? (exactTimes ? new Date(e.when).toLocaleString() : new Date(e.when).toLocaleTimeString()) : "";
    const count = e.count > 1 ? `（×${e.count}）` : "";
    return `${when ? `${when} · ` : ""}${e.source || "同步"}：${e.message}${count}`;
}

/** 多条系统错误单行摘要（最多最近 8 条，按时间倒序之外保持追加顺序） */
export function formatLanSystemErrorDetail(entries: LanSystemErrorEntry[], exactTimes = false): string {
    const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
    if (!list.length) return "无系统错误";
    return list.slice(-8).map(e => formatLanSystemErrorLine(e, exactTimes)).join("；");
}