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
let serverStarting = false;
let serverRunning = false;
let serverConfiguredHost = "";
let serverConfiguredPort = 0;
let serverBoundHost = "";
let serverBoundPort = 0;
let serverStartedAt = 0;
let serverLastError = "";
let serverLastErrorAt = 0;
const dialStatuses = new Map<string, LanDialStatusEntry>();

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
    serverStarting = true;
    serverRunning = false;
    serverConfiguredHost = cleanStatusText(host, 120);
    serverConfiguredPort = Math.max(0, Math.floor(Number(port) || 0));
    serverBoundHost = "";
    serverBoundPort = 0;
    serverStartedAt = 0;
    serverLastError = "";
    serverLastErrorAt = Math.max(0, Number(at) || 0);
}

export function noteLanServerListening(host: string, port: number, at = Date.now()): void {
    serverStarting = false;
    serverRunning = true;
    serverConfiguredHost = cleanStatusText(host, 120) || serverConfiguredHost;
    serverConfiguredPort = Math.max(0, Math.floor(Number(port) || serverConfiguredPort || 0));
    serverBoundHost = cleanStatusText(host, 120);
    serverBoundPort = Math.max(0, Math.floor(Number(port) || 0));
    serverStartedAt = Math.max(0, Number(at) || 0);
    serverLastError = "";
    serverLastErrorAt = 0;
}

export function noteLanServerStopped(): void {
    serverStarting = false;
    serverRunning = false;
    serverBoundHost = "";
    serverBoundPort = 0;
    serverStartedAt = 0;
}

export function noteLanServerFailed(host: string, port: number, error: string, at = Date.now()): void {
    serverStarting = false;
    serverRunning = false;
    serverConfiguredHost = cleanStatusText(host, 120) || serverConfiguredHost;
    serverConfiguredPort = Math.max(0, Math.floor(Number(port) || serverConfiguredPort || 0));
    serverBoundHost = "";
    serverBoundPort = 0;
    serverStartedAt = 0;
    serverLastError = cleanStatusText(error, 300);
    serverLastErrorAt = Math.max(0, Number(at) || 0);
    noteLanSystemError("服务监听", serverLastError, at);
}

/** 监听运行期错误：保留 running 状态（由调用方决定是否停止服务），仅记录最近错误。 */
export function noteLanServerError(error: string, at = Date.now()): void {
    serverLastError = cleanStatusText(error, 300);
    serverLastErrorAt = Math.max(0, Number(at) || 0);
    noteLanSystemError("服务监听", serverLastError, at);
}

export function getLanConnectionServiceStatus(): LanConnectionServiceStatus {
    return {
        id: "lan-sync",
        running: serverRunning,
        starting: serverStarting,
        configuredHost: serverConfiguredHost,
        configuredPort: serverConfiguredPort,
        boundHost: serverBoundHost,
        boundPort: serverBoundPort,
        startedAt: serverStartedAt,
        lastError: serverLastError,
        lastErrorAt: serverLastErrorAt,
    };
}

/** 测试恢复用：把服务监听状态还原为调用前快照。 */
export function restoreLanConnectionServiceStatusForTest(s: LanConnectionServiceStatus): void {
    if (!s) return;
    serverStarting = s.starting === true;
    serverRunning = s.running === true;
    serverConfiguredHost = cleanStatusText(s.configuredHost, 120);
    serverConfiguredPort = Math.max(0, Math.floor(Number(s.configuredPort) || 0));
    serverBoundHost = cleanStatusText(s.boundHost, 120);
    serverBoundPort = Math.max(0, Math.floor(Number(s.boundPort) || 0));
    serverStartedAt = Math.max(0, Number(s.startedAt) || 0);
    serverLastError = cleanStatusText(s.lastError, 300);
    serverLastErrorAt = Math.max(0, Number(s.lastErrorAt) || 0);
}

export function resetLanConnectionServiceStatusForTest(): void {
    serverStarting = false;
    serverRunning = false;
    serverConfiguredHost = "";
    serverConfiguredPort = 0;
    serverBoundHost = "";
    serverBoundPort = 0;
    serverStartedAt = 0;
    serverLastError = "";
    serverLastErrorAt = 0;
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
    return Array.from(dialStatuses.values()).sort((a, b) => b.at - a.at || a.target.localeCompare(b.target));
}

export function resetLanDialStatuses(): void {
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
const systemErrors: LanSystemErrorEntry[] = [];

export function noteLanSystemError(source: string, message: unknown, at = Date.now()): void {
    const src = cleanStatusText(source, 20) || "同步";
    // 错误文本可能夹带请求 URL，把查询里的令牌/密码参数脱敏后再入缓冲
    const msg = cleanStatusText(message, 400).replace(/(^|[\s?&(])((?:token|password|passwd|pwd|secret)=)[^&\s"')]+/gi, "$1$2***");
    if (!msg) return;
    const when = Math.max(0, Number(at) || 0);
    recordLanSystemLog("ERROR", src, msg, undefined, when || Date.now());
    const last = systemErrors[systemErrors.length - 1];
    if (last && last.source === src && last.message === msg) {
        last.when = when;
        last.count = Math.max(1, Number(last.count) || 1) + 1;
        return;
    }
    systemErrors.push({when, source: src, message: msg, count: 1});
    if (systemErrors.length > MAX_SYSTEM_ERRORS) systemErrors.splice(0, systemErrors.length - MAX_SYSTEM_ERRORS);
}

export function getLanSystemErrors(): LanSystemErrorEntry[] {
    return systemErrors.map(e => ({...e}));
}

export function getLanSystemErrorCount(): number {
    return systemErrors.length;
}

export function clearLanSystemErrors(): number {
    const n = systemErrors.length;
    systemErrors.length = 0;
    return n;
}

/** 测试恢复用：把系统错误缓冲还原为调用前快照。 */
export function restoreLanSystemErrorsForTest(entries: LanSystemErrorEntry[]): void {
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