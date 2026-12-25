// 局域网同步传输统计（参考 Syncthing Android StatusFragment 的
// onReceiveSystemStatus / getTotalConnectionStatistic：展示下载/上传速率与累计流量）。
//
// 只做「本机进程本次运行会话」的内存统计：不落盘、不记录文件名或令牌，
// 由 lanHttpRequest 在每次 HTTP 往返完成后汇总请求体/响应体字节数。
// 速率按 2 秒滑动桶估算，界面 3 秒刷新一次也不会因为刚结束一个分片就瞬间归零。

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