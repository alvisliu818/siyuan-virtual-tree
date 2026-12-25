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
const startedAt = Date.now();
let updatedAt = 0;
let upBytes = 0;
let downBytes = 0;
let peakUpRateBps = 0;
let peakDownRateBps = 0;
let requests = 0;
let errors = 0;
const upBuckets = new Map<number, number>();
const downBuckets = new Map<number, number>();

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
    const sec = Math.floor(at / 1000);
    if (direction === "up") {
        upBytes += n;
        addBucket(upBuckets, sec, n);
    } else {
        downBytes += n;
        addBucket(downBuckets, sec, n);
    }
    updatedAt = Math.max(updatedAt, at);
    const upRate = rateOf(upBuckets, sec);
    const downRate = rateOf(downBuckets, sec);
    if (upRate > peakUpRateBps) peakUpRateBps = upRate;
    if (downRate > peakDownRateBps) peakDownRateBps = downRate;
}

/** 记录一次请求成功/失败计数，用于诊断判断链路是否稳定。 */
export function noteLanTransferRequest(ok = true): void {
    requests += 1;
    if (!ok) errors += 1;
    updatedAt = Date.now();
}

export function resetLanTransferStats(): void {
    updatedAt = 0;
    upBytes = 0;
    downBytes = 0;
    peakUpRateBps = 0;
    peakDownRateBps = 0;
    requests = 0;
    errors = 0;
    upBuckets.clear();
    downBuckets.clear();
}

export function getLanTransferStatsSnapshot(now = Date.now()): LanTransferStatsSnapshot {
    const sec = Math.floor(now / 1000);
    return {
        startedAt,
        updatedAt: updatedAt || startedAt,
        upBytes,
        downBytes,
        upRateBps: rateOf(upBuckets, sec),
        downRateBps: rateOf(downBuckets, sec),
        peakUpRateBps,
        peakDownRateBps,
        requests,
        errors,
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