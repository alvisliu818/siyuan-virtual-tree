// 局域网同步实时事件流(内存环形缓冲,不落盘)。
//
// 与 lan-diagnostics.ts 的「运行记录」互补:
//   - 运行记录:每次同步结束后的结果,持久化;
//   - 事件流:连接/断开、收到 revision、本机变化、实时触发、失败原因,
//     用来回答“实时同步到底有没有在工作、卡在哪一步”。
// 只保留最近 500 条,令牌不写入事件。
import {getNativeRequire} from "../utils/native-require";
import {lanSyncDataFolderPath} from "../utils/external-storage";

const MAX_EVENTS = 500;
const AUDIT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_VERBOSE_LOGS = 400;

// 详细调试日志（参考 Syncthing Android PREF_VERBOSE_LOG / PREF_DEBUG_FACILITIES_ENABLED）：
// 默认关闭；开启后在内存环形缓冲里记录发现广播、HTTP 请求、复制方式回退、网段校验等底层细节，
// 供诊断报告与支持包排查使用；不落盘、不影响同步主流程。
let verboseEnabled = false;
// 调试设施筛选（参考 Syncthing Android PREF_DEBUG_FACILITIES_ENABLED / STTRACE）：空 = 全部设施
export const LAN_DEBUG_FACILITIES = ["http", "connections", "discovery", "fs", "versioner", "dialer", "copy"] as const;
let debugFacilities: string[] = [];
export interface LanSyncVerboseEntry {
    ts: number;
    tag: string;
    message: string;
    detail?: string;
}
const verboseLogs: LanSyncVerboseEntry[] = [];

const DEBUG_TAG_FACILITY: Record<string, string> = {
    http: "http",
    server: "connections",
    discovery: "discovery",
    fs: "fs",
    version: "versioner",
    "allowed-net": "dialer",
    copy: "copy",
};

/** 归一化调试设施列表：支持逗号/空格/换行分隔，大小写不敏感，仅保留已知设施（空 = 全部）。 */
export function normalizeLanDebugFacilities(raw: unknown): string[] {
    const parts = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,，;；]+/);
    const out: string[] = [];
    for (const part of parts) {
        const key = String(part || "").trim().toLowerCase();
        if (!key || !(LAN_DEBUG_FACILITIES as readonly string[]).includes(key)) continue;
        if (!out.includes(key)) out.push(key);
    }
    return out;
}

export function normalizeLanDebugFacilitiesText(raw: unknown): string {
    return normalizeLanDebugFacilities(raw).join(", ");
}

export function getLanDebugFacilities(): string[] {
    return debugFacilities.slice();
}

export function configureLanSyncVerboseLog(enabled: boolean, facilities?: unknown): void {
    verboseEnabled = enabled === true;
    if (facilities !== undefined) debugFacilities = normalizeLanDebugFacilities(facilities);
}

/** 重配详细调试日志；关闭时同时清空旧缓冲，避免诊断里残留过期细节。 */
export function resetLanSyncVerboseLog(enabled: boolean, facilities?: unknown): void {
    configureLanSyncVerboseLog(enabled, facilities);
    if (!verboseEnabled) verboseLogs.length = 0;
}

function verboseTagEnabled(tag: string): boolean {
    if (!debugFacilities.length) return true;
    const key = String(tag || "").toLowerCase();
    const facility = DEBUG_TAG_FACILITY[key] || key;
    return debugFacilities.includes(facility) || debugFacilities.includes(key);
}

export function isLanSyncVerboseLogEnabled(): boolean {
    return verboseEnabled;
}

function scrubVerboseText(text: string): string {
    return String(text || "")
        .replace(/([?&](?:token|tempToken|remoteToken|access_token|password|passwd|pwd|secret)=)[^&#\s"'<>]*/gi, "$1***")
        .replace(/(\bauthorization["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',&}<>]+/gi, "$1***")
        .replace(/(\b(?:token|tempToken|remoteToken|access_token|password|passwd|pwd|secret|x-lansync-token|x-lansync-temp-token)["']?\s*[:=]\s*["']?)[^\s"',&}<>]+/gi, "$1***");
}

// ===== 系统运行日志（参考 Syncthing /rest/system/log、/rest/system/log.txt 与
// Syncthing Android LogActivity：会话内内存环形缓冲，默认最多 1000 条；记录事件流、
// 详细调试日志与系统错误，供日志窗口按级别/关键词筛选、复制与导出 log.txt，不落盘） =====

export type LanSystemLogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export interface LanSystemLogEntry {
    when: number;
    level: LanSystemLogLevel;
    facility: string;
    message: string;
    detail?: string;
}

export const LAN_SYSTEM_LOG_MAX = 1000;
const systemLogs: LanSystemLogEntry[] = [];

export function normalizeLanSystemLogLevel(raw: unknown, fallback: LanSystemLogLevel | "" = ""): LanSystemLogLevel | "" {
    const key = String(raw ?? "").trim().toLowerCase();
    if (!key || key === "all" || key === "全部") return fallback;
    if (key === "debug" || key === "trace") return "DEBUG";
    if (key === "info") return "INFO";
    if (key === "warn" || key === "warning") return "WARN";
    if (key === "error" || key === "err") return "ERROR";
    return fallback;
}

export function scrubLanSystemLogText(text: string): string {
    return String(text || "")
        .replace(/([?&](?:token|tempToken|remoteToken|access_token|password|passwd|pwd|secret|x-lansync-token|x-lansync-temp-token)=)[^&#\s"'<>]*/gi, "$1***")
        .replace(/(\bauthorization["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',&}<>]+/gi, "$1***")
        .replace(/(^|[\s(,{;:"'])((?:token|tempToken|remoteToken|access_token|password|passwd|pwd|secret|x-lansync-token|x-lansync-temp-token)["']?\s*[:=]\s*["']?)[^\s"',&}<>)]+/gi, "$1$2***");
}

export function recordLanSystemLog(level: unknown, facility: string, message: string, detail?: unknown, when?: number): LanSystemLogEntry {
    let detailText: string | undefined;
    if (detail !== undefined && detail !== null) {
        try {
            detailText = typeof detail === "string" ? detail : JSON.stringify(detail);
        } catch {
            detailText = String(detail);
        }
        if (detailText) detailText = scrubLanSystemLogText(detailText).slice(0, 2000);
    }
    const ts = Number(when);
    const entry: LanSystemLogEntry = {
        when: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
        level: normalizeLanSystemLogLevel(level, "INFO") || "INFO",
        facility: String(facility || "system").trim().slice(0, 80) || "system",
        message: scrubLanSystemLogText(String(message || "")).slice(0, 1000),
        detail: detailText,
    };
    systemLogs.push(entry);
    if (systemLogs.length > LAN_SYSTEM_LOG_MAX) systemLogs.splice(0, systemLogs.length - LAN_SYSTEM_LOG_MAX);
    return entry;
}

export interface LanSystemLogQuery {
    /** 仅返回该时间点之后的记录（毫秒时间戳或可解析日期字符串，对应 /rest/system/log?since=） */
    since?: number | string;
    /** 日志级别过滤（留空 = 全部级别） */
    level?: unknown;
    /** 设施精确过滤（不区分大小写） */
    facility?: string;
    /** 关键字过滤（时间、级别、设施、消息、详情） */
    keyword?: string;
    limit?: number;
}

function parseLanLogSince(since: unknown): number {
    if (since === undefined || since === null || since === "") return 0;
    if (typeof since === "number") return Number.isFinite(since) && since > 0 ? since : 0;
    const raw = String(since).trim();
    if (!raw) return 0;
    const num = Number(raw);
    if (Number.isFinite(num)) return num > 0 ? num : 0;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function listLanSystemLogs(opts: LanSystemLogQuery = {}): LanSystemLogEntry[] {
    const sinceMs = parseLanLogSince(opts.since);
    const level = normalizeLanSystemLogLevel(opts.level, "");
    const facility = String(opts.facility || "").trim().toLowerCase();
    const keyword = String(opts.keyword || "").trim().toLowerCase();
    let list = systemLogs.filter(e => {
        if (sinceMs && e.when <= sinceMs) return false;
        if (level && e.level !== level) return false;
        if (facility && e.facility.toLowerCase() !== facility) return false;
        return true;
    });
    if (keyword) {
        list = list.filter(e => `${e.facility} ${e.level} ${e.message} ${e.detail || ""}`.toLowerCase().includes(keyword));
    }
    const hasLimit = opts.limit !== undefined && opts.limit !== null;
    const rawLimit = hasLimit ? Math.floor(Number(opts.limit)) : LAN_SYSTEM_LOG_MAX;
    if (hasLimit && rawLimit <= 0) return [];
    const n = Math.max(1, Math.min(LAN_SYSTEM_LOG_MAX, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : LAN_SYSTEM_LOG_MAX));
    return list.slice(-n).map(e => ({...e}));
}

export function getLanSystemLogCount(): number {
    return systemLogs.length;
}

export function clearLanSystemLogs(): number {
    const n = systemLogs.length;
    systemLogs.length = 0;
    return n;
}

/** 测试恢复用：把系统日志缓冲还原为调用前快照。 */
export function restoreLanSystemLogsForTest(entries: LanSystemLogEntry[]): void {
    systemLogs.length = 0;
    if (!Array.isArray(entries)) return;
    for (const e of entries.slice(-LAN_SYSTEM_LOG_MAX)) {
        if (!e) continue;
        const msg = scrubLanSystemLogText(String(e.message || "")).slice(0, 1000);
        if (!msg) continue;
        const detail = e.detail ? scrubLanSystemLogText(String(e.detail)).slice(0, 2000) : undefined;
        systemLogs.push({
            when: Number.isFinite(Number(e.when)) && Number(e.when) > 0 ? Number(e.when) : Date.now(),
            level: normalizeLanSystemLogLevel(e.level, "INFO") || "INFO",
            facility: String(e.facility || "system").trim().slice(0, 80) || "system",
            message: msg,
            detail,
        });
    }
}

export function resetLanSystemLogsForTest(): void {
    systemLogs.length = 0;
}

export function formatLanSystemLogTime(ts: number): string {
    const d = new Date(Number(ts) || 0);
    const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** 单条系统日志：`YYYY-MM-DD HH:mm:ss.SSS [LEVEL] [facility] message (detail)`（对齐 log.txt 行格式）。 */
export function formatLanSystemLogLine(e: LanSystemLogEntry): string {
    if (!e) return "";
    const detail = e.detail ? ` (${e.detail})` : "";
    return `${formatLanSystemLogTime(e.when)} [${e.level}] [${e.facility}] ${e.message}${detail}`;
}

/** 输出 log.txt 文本（默认全部缓冲，按时间正序）；无记录时返回空串。 */
export function formatLanSystemLogTxt(entries?: LanSystemLogEntry[]): string {
    const list = entries || listLanSystemLogs({limit: LAN_SYSTEM_LOG_MAX});
    return list.map(e => formatLanSystemLogLine(e)).join("\n");
}

/** 记录一条详细调试日志；未开启时直接丢弃，避免常驻开销。 */
export function recordLanVerbose(tag: string, message: string, detail?: unknown): void {
    if (!verboseEnabled) return;
    if (!verboseTagEnabled(tag)) return;
    let detailText: string | undefined;
    if (detail !== undefined && detail !== null) {
        try {
            detailText = typeof detail === "string" ? detail : JSON.stringify(detail);
        } catch {
            detailText = String(detail);
        }
        if (detailText) detailText = scrubVerboseText(detailText).slice(0, 1000);
    }
    const cleanMessage = scrubVerboseText(String(message || "")).slice(0, 1000);
    verboseLogs.push({
        ts: Date.now(),
        tag: String(tag || "debug"),
        message: cleanMessage,
        detail: detailText,
    });
    if (verboseLogs.length > MAX_VERBOSE_LOGS) verboseLogs.splice(0, verboseLogs.length - MAX_VERBOSE_LOGS);
    recordLanSystemLog("DEBUG", String(tag || "debug"), cleanMessage, detailText);
}

export function listLanVerboseLogs(limit = 200): LanSyncVerboseEntry[] {
    const n = Math.max(1, Math.min(MAX_VERBOSE_LOGS, Number(limit) || 200));
    return verboseLogs.slice(-n);
}

export function clearLanVerboseLogs(): void {
    verboseLogs.length = 0;
}

export function formatLanVerboseLogs(limit = 200): string {
    const list = listLanVerboseLogs(limit);
    if (!list.length) return verboseEnabled ? "（暂无详细调试记录）" : "（详细调试日志未开启）";
    return list.map(e => {
        const time = new Date(e.ts).toLocaleString();
        const detail = e.detail ? ` (${e.detail})` : "";
        return `${time} [${e.tag}] ${e.message}${detail}`;
    }).join("\n");
}

// 事件审计日志（参考 Syncthing Options.AuditEnabled / AuditFile）：
// 把事件流按 JSONL 追加到文件，超过 16MB 轮转为 `<file>.1`；仅桌面端可用，写入失败不影响同步。
let auditFilePath: string | null = null;

/** 解析审计日志路径：留空 = <局域网同步数据目录>/lan-sync-audit.jsonl（默认 <工作空间>/external/siyuan-virtual-tree/lan-sync/）；相对路径基于工作空间。 */
export function resolveLanSyncAuditFilePath(configured: string, workspaceDir?: string, externalStorageRoot?: string, lanSyncDataDir?: string): string | null {
    try {
        const req = getNativeRequire();
        if (!req) return null;
        const pathMod = req("path");
        const raw = String(configured || "").trim();
        const ws = String(workspaceDir || (globalThis as any)?.siyuan?.config?.system?.workspaceDir || "").trim();
        if (!raw) {
            if (!ws) return null;
            return pathMod.join(lanSyncDataFolderPath(externalStorageRoot, lanSyncDataDir, ws), "lan-sync-audit.jsonl");
        }
        if (pathMod.isAbsolute(raw)) return raw;
        return ws ? pathMod.resolve(ws, raw) : null;
    } catch {
        return null;
    }
}

export function configureLanSyncAudit(opts: {enabled?: boolean; file?: string; workspaceDir?: string; externalStorageRoot?: string; lanSyncDataDir?: string}): string | null {
    auditFilePath = opts.enabled === true
        ? resolveLanSyncAuditFilePath(String(opts.file || ""), opts.workspaceDir, opts.externalStorageRoot, opts.lanSyncDataDir)
        : null;
    return auditFilePath;
}

export function getLanSyncAuditFilePath(): string | null {
    return auditFilePath;
}

function appendLanSyncAudit(event: LanSyncEvent): void {
    if (!auditFilePath) return;
    try {
        const req = getNativeRequire();
        if (!req) return;
        const fs = req("fs");
        const pathMod = req("path");
        const line = JSON.stringify(event) + "\n";
        const lineBytes = new TextEncoder().encode(line).length;
        fs.mkdirSync(pathMod.dirname(auditFilePath), {recursive: true});
        let size = 0;
        try { size = fs.statSync(auditFilePath).size; } catch { size = 0; }
        if (size > 0 && size + lineBytes > AUDIT_MAX_BYTES) {
            try { fs.renameSync(auditFilePath, `${auditFilePath}.1`); } catch { /* 旧备份占用时直接追加 */ }
            size = 0;
        }
        fs.appendFileSync(auditFilePath, line, "utf8");
    } catch {
        // 审计日志失败不能影响同步主流程
    }
}

export type LanSyncEventSource = "server" | "client" | "agent";
export type LanSyncEventKind = "server" | "ws" | "revision" | "local" | "run" | "error";

export interface LanSyncEvent {
    id: string;
    ts: number;
    source: LanSyncEventSource;
    kind: LanSyncEventKind;
    taskId?: string;
    taskName?: string;
    message: string;
    detail?: string;
}

const events: LanSyncEvent[] = [];
const listeners = new Set<(event: LanSyncEvent) => void>();
let seq = 0;

function escapeDetail(value: unknown): string {
    try {
        if (typeof value === "string") return value;
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

export function recordLanSyncEvent(input: {
    source: LanSyncEventSource;
    kind: LanSyncEventKind;
    message: string;
    taskId?: string;
    taskName?: string;
    detail?: unknown;
}): LanSyncEvent {
    const event: LanSyncEvent = {
        id: `${Date.now().toString(36)}-${++seq}`,
        ts: Date.now(),
        source: input.source,
        kind: input.kind,
        taskId: input.taskId,
        taskName: input.taskName,
        message: String(input.message || ""),
        detail: input.detail === undefined || input.detail === null ? undefined : escapeDetail(input.detail),
    };
    events.push(event);
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    appendLanSyncAudit(event);
    try {
        const taskLabel = event.taskName || event.taskId ? `[${event.taskName || event.taskId}] ` : "";
        const level: LanSystemLogLevel = event.kind === "error" ? "ERROR" : event.kind === "run" || event.kind === "server" || event.kind === "ws" || event.kind === "revision" ? "INFO" : "DEBUG";
        const facility = event.source === "server" ? "服务端" : event.source === "agent" ? "设备" : "客户端";
        recordLanSystemLog(level, facility, `${taskLabel}${event.message}`, event.detail, event.ts);
    } catch {
        // 系统日志异常不能影响同步主流程
    }
    for (const listener of Array.from(listeners)) {
        try {
            listener(event);
        } catch {
            // 监听器异常不能影响同步主流程
        }
    }
    return event;
}

export function listLanSyncEvents(limit = 200): LanSyncEvent[] {
    const n = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || 200));
    return events.slice(-n);
}

export function subscribeLanSyncEvents(listener: (event: LanSyncEvent) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function clearLanSyncEvents(): void {
    events.length = 0;
}

export function lanEventKindLabel(kind: LanSyncEventKind): string {
    if (kind === "server") return "服务端";
    if (kind === "ws") return "连接";
    if (kind === "revision") return "版本";
    if (kind === "local") return "本机";
    if (kind === "run") return "同步";
    return "错误";
}

export function lanEventSourceLabel(source: LanSyncEventSource): string {
    if (source === "server") return "服务端";
    if (source === "agent") return "设备";
    return "客户端";
}

export function formatLanSyncEvents(list: LanSyncEvent[]): string {
    const lines = ["# 局域网同步实时事件", ""];
    if (!list.length) {
        lines.push("暂无事件。");
        return lines.join("\n");
    }
    lines.push("| 时间 | 来源 | 类型 | 任务 | 事件 |", "| --- | --- | --- | --- | --- |");
    for (const event of list) {
        const time = new Date(event.ts).toLocaleString();
        const task = event.taskName || event.taskId || "—";
        const message = event.detail ? `${event.message} (${event.detail})` : event.message;
        lines.push(`| ${time} | ${lanEventSourceLabel(event.source)} | ${lanEventKindLabel(event.kind)} | ${task} | ${message.replace(/\|/g, "\\|")} |`);
    }
    return lines.join("\n");
}

// ===== 局域网收发 HTTP 请求日志（参考 LocalSend HTTP Logs 调试页） =====
// 仅记录局域网临时收发 / LocalSend 兼容 / 网页互传相关的 HTTP 请求，内存环形缓冲不落盘。
// 令牌、PIN、密码、密钥等查询参数一律脱敏，避免日志泄露凭据。

export const LAN_HTTP_LOG_MAX = 400;
export type LanHttpLogDirection = "in" | "out";

export interface LanHttpLogEntry {
    id: string;
    ts: number;
    direction: LanHttpLogDirection;
    method: string;
    path: string;
    status: number;
    ms: number;
    bytes: number;
    peer: string;
    tls: boolean;
    source: string;
    aborted?: boolean;
}

export interface LanHttpLogInput {
    ts?: number;
    direction?: LanHttpLogDirection;
    method?: string;
    path?: string;
    status?: number;
    ms?: number;
    bytes?: number;
    peer?: string;
    tls?: boolean;
    source?: string;
    aborted?: boolean;
    when?: number;
}

const httpLogs: LanHttpLogEntry[] = [];
let httpLogSeq = 0;

const HTTP_LOG_SENSITIVE_KEYS = new Set([
    "pin",
    "token",
    "temptoken",
    "remotetoken",
    "access_token",
    "password",
    "passwd",
    "pwd",
    "secret",
    "key",
    "authorization",
]);

/** 规范化并脱敏 HTTP 日志路径：去掉协议/主机，仅保留 path + query，敏感参数值替换为 ***。 */
export function redactLanHttpLogPath(raw: unknown): string {
    let text = String(raw ?? "").trim();
    if (!text) return "/";
    try {
        if (/^https?:\/\//i.test(text)) {
            const u = new URL(text);
            text = u.pathname + u.search;
        }
    } catch { /* 按原字符串处理 */ }
    if (!text.startsWith("/")) text = "/" + text;
    const qIndex = text.indexOf("?");
    if (qIndex < 0) return text.slice(0, 500);
    const pathname = text.slice(0, qIndex) || "/";
    const query = text.slice(qIndex + 1);
    if (!query) return pathname.slice(0, 500);
    const parts: string[] = [];
    for (const pair of query.split("&")) {
        if (!pair) continue;
        const eq = pair.indexOf("=");
        const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
        const rawVal = eq >= 0 ? pair.slice(eq + 1) : "";
        let key = rawKey;
        try { key = decodeURIComponent(rawKey); } catch { /* 原文 */ }
        const masked = HTTP_LOG_SENSITIVE_KEYS.has(key.trim().toLowerCase());
        parts.push(masked ? `${rawKey}=***` : (eq >= 0 ? `${rawKey}=${rawVal}` : rawKey));
    }
    const out = parts.length ? `${pathname}?${parts.join("&")}` : pathname;
    return out.slice(0, 500);
}

function clampHttpLogInt(value: unknown, min: number, max: number, fallback = 0): number {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function normalizeHttpLogDirection(raw: unknown): LanHttpLogDirection {
    return String(raw || "").trim().toLowerCase() === "out" ? "out" : "in";
}

function sanitizeLanHttpLogEntry(input: LanHttpLogInput, seqId?: string): LanHttpLogEntry {
    const rawPeer = String(input.peer || "").replace(/^::ffff:/i, "").trim();
    const tsRaw = Number(input.ts ?? input.when);
    const ts = Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : Date.now();
    return {
        id: seqId || `h${ts.toString(36)}-${++httpLogSeq}`,
        ts,
        direction: normalizeHttpLogDirection(input.direction),
        method: String(input.method || "GET").trim().toUpperCase().slice(0, 12) || "GET",
        path: redactLanHttpLogPath(input.path || "/"),
        status: clampHttpLogInt(input.status, 0, 999, 0),
        ms: clampHttpLogInt(input.ms, 0, 24 * 60 * 60 * 1000, 0),
        bytes: clampHttpLogInt(input.bytes, 0, 16 * 1024 * 1024 * 1024, 0),
        peer: rawPeer.slice(0, 120),
        tls: input.tls === true,
        source: String(input.source || "lan").trim().slice(0, 40) || "lan",
        ...(input.aborted === true ? {aborted: true} : {}),
    };
}

export function recordLanHttpLog(input: LanHttpLogInput): LanHttpLogEntry {
    const entry = sanitizeLanHttpLogEntry(input);
    httpLogs.push(entry);
    if (httpLogs.length > LAN_HTTP_LOG_MAX) httpLogs.splice(0, httpLogs.length - LAN_HTTP_LOG_MAX);
    try {
        recordLanVerbose("http", `${entry.direction === "out" ? "→" : "←"} ${entry.method} ${entry.path} · ${entry.status || "中止"} · ${entry.ms}ms · ${entry.bytes}B`, {
            peer: entry.peer,
            tls: entry.tls,
            source: entry.source,
        });
    } catch { /* 日志异常不影响请求 */ }
    return {...entry};
}

export interface LanHttpLogQuery {
    limit?: number;
    direction?: LanHttpLogDirection | "all";
    onlyErrors?: boolean;
    keyword?: string;
}

/** 查询 HTTP 请求日志（按时间正序，limit 取末尾若干条）。 */
export function listLanHttpLogs(query: LanHttpLogQuery = {}): LanHttpLogEntry[] {
    const direction = String(query.direction || "all").toLowerCase();
    const onlyErrors = query.onlyErrors === true;
    const keyword = String(query.keyword || "").trim().toLowerCase();
    let list = httpLogs.filter(entry => {
        if (direction === "in" || direction === "out") {
            if (entry.direction !== direction) return false;
        }
        if (onlyErrors && entry.status > 0 && entry.status < 400 && !entry.aborted) return false;
        if (keyword) {
            const hay = `${entry.method} ${entry.path} ${entry.status} ${entry.peer} ${entry.source} ${entry.direction === "in" ? "入站" : "出站"}`.toLowerCase();
            if (!hay.includes(keyword)) return false;
        }
        return true;
    });
    const hasLimit = query.limit !== undefined && query.limit !== null;
    if (hasLimit) {
        const n = clampHttpLogInt(query.limit, 0, LAN_HTTP_LOG_MAX, LAN_HTTP_LOG_MAX);
        if (n <= 0) return [];
        list = list.slice(-n);
    }
    return list.map(entry => ({...entry}));
}

export function getLanHttpLogCount(): number {
    return httpLogs.length;
}

export function clearLanHttpLogs(): number {
    const n = httpLogs.length;
    httpLogs.length = 0;
    return n;
}

/** 测试恢复用：将 HTTP 日志缓冲还原为给定快照。 */
export function restoreLanHttpLogsForTest(entries: LanHttpLogInput[]): void {
    httpLogs.length = 0;
    if (!Array.isArray(entries)) return;
    for (const item of entries.slice(-LAN_HTTP_LOG_MAX)) {
        if (!item) continue;
        httpLogs.push(sanitizeLanHttpLogEntry(item, String((item as any)?.id || "") || undefined));
    }
}

export function resetLanHttpLogsForTest(): void {
    httpLogs.length = 0;
}

export function formatLanHttpLogTime(ts: number): string {
    const d = new Date(Number(ts) || 0);
    const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** 单条 HTTP 日志文本（时间 HH:mm:ss.SSS，方向/方法/路径/状态/耗时/大小/对端）。 */
export function formatLanHttpLogLine(entry: LanHttpLogEntry): string {
    if (!entry) return "";
    const dir = entry.direction === "out" ? "出站" : "入站";
    const status = entry.aborted ? (entry.status ? `${entry.status}(中止)` : "中止") : String(entry.status || "—");
    const meta = [status, `${entry.ms} ms`, `${entry.bytes} B`];
    if (entry.tls) meta.push("TLS");
    if (entry.peer) meta.push(entry.peer);
    return `[${formatLanHttpLogTime(entry.ts)}] [${dir}] ${entry.method} ${entry.path} → ${meta.join(" · ")}`;
}

/** 供「复制全部日志」使用的多行文本；无记录返回空串。 */
export function formatLanHttpLogsForCopy(entries?: LanHttpLogEntry[]): string {
    const list = entries || listLanHttpLogs({limit: LAN_HTTP_LOG_MAX});
    return list.map(entry => formatLanHttpLogLine(entry)).join("\n");
}

function lanHttpChunkBytes(chunk: any): number {
    if (!chunk) return 0;
    if (typeof chunk === "string") {
        try { return new TextEncoder().encode(chunk).length; } catch { return chunk.length; }
    }
    const len = Number(chunk.byteLength ?? chunk.length);
    return Number.isFinite(len) && len > 0 ? len : 0;
}

/** 给 Node/http(s) 响应挂上 HTTP 日志埋点（包装 writeHead/write/end 并监听 close）。 */
export function traceLanHttpResponse(req: any, res: any, meta: {direction?: LanHttpLogDirection; source?: string; tls?: boolean; peer?: string} = {}): void {
    try {
        if (!req || !res || res.__syfeLanHttpTraced) return;
        res.__syfeLanHttpTraced = true;
        const started = Date.now();
        const method = String(req.method || "GET").trim().toUpperCase().slice(0, 12) || "GET";
        const path = redactLanHttpLogPath(String(req.url || "/"));
        const peerRaw = meta.peer || String(req.socket?.remoteAddress || "");
        const peer = String(peerRaw || "").replace(/^::ffff:/i, "").slice(0, 120);
        const tls = meta.tls === true || req.socket?.encrypted === true || req.socket?.__syfeTlsVerified === true;
        const direction = meta.direction === "out" ? "out" : "in";
        const source = String(meta.source || (path.startsWith("/api/localsend/") ? "localsend" : path.startsWith("/api/lan-sync/temp/") ? "temp" : "web-share")).slice(0, 40);
        let status = 0;
        let bytes = 0;
        let completed = false;
        const emit = (aborted: boolean): void => {
            if (completed) return;
            completed = true;
            recordLanHttpLog({
                ts: started,
                direction,
                method,
                path,
                status: status || Number(res.statusCode) || 0,
                ms: Date.now() - started,
                bytes,
                peer,
                tls,
                source,
                aborted,
            });
        };
        const origWriteHead = typeof res.writeHead === "function" ? res.writeHead : null;
        if (origWriteHead) {
            res.writeHead = function (...args: any[]): any {
                if (typeof args[0] === "number") status = args[0];
                return origWriteHead.apply(this, args);
            };
        }
        const origWrite = typeof res.write === "function" ? res.write : null;
        if (origWrite) {
            res.write = function (chunk: any, ...args: any[]): any {
                bytes += lanHttpChunkBytes(chunk);
                return origWrite.call(this, chunk, ...args);
            };
        }
        const origEnd = typeof res.end === "function" ? res.end : null;
        if (origEnd) {
            res.end = function (chunk?: any, ...args: any[]): any {
                bytes += lanHttpChunkBytes(chunk);
                if (!status) status = Number(res.statusCode) || 0;
                emit(false);
                return origEnd.call(this, chunk, ...args);
            };
        }
        res.once?.("close", () => {
            if (!completed) {
                if (!status) status = Number(res.statusCode) || 0;
                emit(true);
            }
        });
    } catch { /* HTTP 日志埋点失败不能影响请求 */ }
}
