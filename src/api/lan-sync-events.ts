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

interface LanSyncAuditWriteDeps {
    fs?: any;
    pathMod?: any;
    maxBytes?: number;
}

// 0.6.696：审计写入改为单队列异步串行，避免每次同步事件/本机 fs.watch 回调都在渲染进程同步写盘。
// 0.6.1110：队列尾 Promise 提升为跨 bundle 共享运行时，热更新后新旧 bundle 的审计写入继续共用同一条串行队列，失败后仍续链且保留调用方原始结果或错误。
export type LanSyncAuditQueuePhase = "init-existing" | "init-new" | "enqueue-new" | "enqueue-after-pending" | "previous-ok" | "previous-error" | "task-ok" | "task-error";
export interface LanSyncAuditQueuePlan {
    reuseShared: boolean;
    createShared: boolean;
    waitPrevious: boolean;
    runTask: boolean;
    replaceTail: boolean;
    continueAfterPreviousError: boolean;
    resolveCaller: boolean;
    preserveCallerError: boolean;
    keepQueueAlive: boolean;
}
export function lanSyncAuditQueueLifecyclePlan(phase: LanSyncAuditQueuePhase): LanSyncAuditQueuePlan {
    const off: LanSyncAuditQueuePlan = {reuseShared: false, createShared: false, waitPrevious: false, runTask: false, replaceTail: false, continueAfterPreviousError: false, resolveCaller: false, preserveCallerError: false, keepQueueAlive: false};
    if (phase === "init-existing") return {...off, reuseShared: true};
    if (phase === "init-new") return {...off, createShared: true};
    if (phase === "enqueue-new") return {...off, runTask: true, replaceTail: true};
    if (phase === "enqueue-after-pending") return {...off, waitPrevious: true, runTask: true, replaceTail: true};
    if (phase === "previous-ok") return {...off, runTask: true};
    if (phase === "previous-error") return {...off, runTask: true, continueAfterPreviousError: true};
    if (phase === "task-ok") return {...off, resolveCaller: true, keepQueueAlive: true};
    if (phase === "task-error") return {...off, preserveCallerError: true, keepQueueAlive: true};
    return off;
}
export function lanSyncAuditQueueLifecycle1110ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const initOld = lanSyncAuditQueueLifecyclePlan("init-existing");
    const initNew = lanSyncAuditQueueLifecyclePlan("init-new");
    const enqNew = lanSyncAuditQueueLifecyclePlan("enqueue-new");
    const enqAfter = lanSyncAuditQueueLifecyclePlan("enqueue-after-pending");
    const prevOk = lanSyncAuditQueueLifecyclePlan("previous-ok");
    const prevErr = lanSyncAuditQueueLifecyclePlan("previous-error");
    const taskOk = lanSyncAuditQueueLifecyclePlan("task-ok");
    const taskErr = lanSyncAuditQueueLifecyclePlan("task-error");
    const unknown = lanSyncAuditQueueLifecyclePlan("unknown" as LanSyncAuditQueuePhase);
    const off = (p: LanSyncAuditQueuePlan): boolean => p.reuseShared === false && p.createShared === false && p.waitPrevious === false && p.runTask === false && p.replaceTail === false && p.continueAfterPreviousError === false && p.resolveCaller === false && p.preserveCallerError === false && p.keepQueueAlive === false;
    const checks = [
        {name: "初始化发现已有有效共享审计写队列运行时时直接复用", pass: initOld.reuseShared === true && initOld.createShared === false && initOld.waitPrevious === false},
        {name: "初始化无有效共享审计写队列运行时时创建新的已解决队列尾", pass: initNew.createShared === true && initNew.reuseShared === false && initNew.runTask === false},
        {name: "无前序等待时允许直接入队执行审计写入并替换共享队列尾", pass: enqNew.runTask === true && enqNew.replaceTail === true && enqNew.waitPrevious === false},
        {name: "已有共享队列尾时新审计写入等待前序后再执行并替换共享队列尾，热更新后不并发写同一文件", pass: enqAfter.waitPrevious === true && enqAfter.runTask === true && enqAfter.replaceTail === true && enqAfter.continueAfterPreviousError === false},
        {name: "前序审计写入成功时继续执行后续写入", pass: prevOk.runTask === true && prevOk.continueAfterPreviousError === false && prevOk.replaceTail === false},
        {name: "前序审计写入失败时仍继续执行后续写入，不阻塞队列", pass: prevErr.runTask === true && prevErr.continueAfterPreviousError === true && prevErr.replaceTail === false},
        {name: "写入任务成功时向调用方保留成功结果并保持共享队列尾存活", pass: taskOk.resolveCaller === true && taskOk.keepQueueAlive === true && taskOk.preserveCallerError === false},
        {name: "写入任务失败时向调用方保留错误并保持共享队列尾存活可续链，未知阶段全部拒绝", pass: taskErr.preserveCallerError === true && taskErr.keepQueueAlive === true && taskErr.resolveCaller === false && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export interface LanSyncAuditQueueRuntimeState {
    tail: Promise<void>;
}
const lanSyncAuditQueueFallback: LanSyncAuditQueueRuntimeState = {tail: Promise.resolve()};
export function lanSyncAuditQueueRuntime(): LanSyncAuditQueueRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanSyncAuditQueueRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.tail && typeof existing.tail.then === "function");
        const init = lanSyncAuditQueueLifecyclePlan(valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanSyncAuditQueueRuntimeState;
        if (init.createShared) {
            const created: LanSyncAuditQueueRuntimeState = {tail: Promise.resolve()};
            g.__syfeLanSyncAuditQueueRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanSyncAuditQueueFallback;
}

function enqueueSharedLanSyncAuditTask<T>(task: () => Promise<T>): Promise<T> {
    const rt = lanSyncAuditQueueRuntime();
    const hasPending = (rt as any).tail != null && typeof (rt as any).tail.then === "function";
    const enqueuePlan = lanSyncAuditQueueLifecyclePlan(hasPending ? "enqueue-after-pending" : "enqueue-new");
    if (!enqueuePlan.runTask || !enqueuePlan.replaceTail) return task();
    const previous = rt.tail;
    const run = previous.then(() => {
        const okPlan = lanSyncAuditQueueLifecyclePlan("previous-ok");
        if (!okPlan.runTask) throw new Error("audit queue plan denied");
        return task();
    }, () => {
        const errPlan = lanSyncAuditQueueLifecyclePlan("previous-error");
        if (!errPlan.runTask || !errPlan.continueAfterPreviousError) throw new Error("audit queue plan denied");
        return task();
    });
    rt.tail = run.then(() => {
        const okPlan = lanSyncAuditQueueLifecyclePlan("task-ok");
        if (!okPlan.keepQueueAlive || !okPlan.resolveCaller) throw new Error("audit queue plan denied");
        return undefined;
    }, () => {
        const errPlan = lanSyncAuditQueueLifecyclePlan("task-error");
        if (!errPlan.keepQueueAlive || !errPlan.preserveCallerError) throw new Error("audit queue plan denied");
        return undefined;
    });
    return run;
}

function resolveAuditWriteDeps(deps?: LanSyncAuditWriteDeps): {fs: any; pathMod: any} | null {
    if (deps && ("fs" in deps || "pathMod" in deps)) {
        return deps.fs && deps.pathMod ? {fs: deps.fs, pathMod: deps.pathMod} : null;
    }
    try {
        const req = getNativeRequire();
        if (!req) return null;
        return {fs: req("fs"), pathMod: req("path")};
    } catch {
        return null;
    }
}

/** 0.6.696：异步写入单条审计日志（优先 fs.promises，缺失时同步回退；超过上限先轮转为 `.1`）。 */
async function writeLanSyncAuditLineAsync(filePath: string, line: string, deps?: LanSyncAuditWriteDeps): Promise<boolean> {
    const resolved = resolveAuditWriteDeps(deps);
    if (!resolved) return false;
    const {fs, pathMod} = resolved;
    const maxBytes = Math.max(1, Number(deps?.maxBytes) || AUDIT_MAX_BYTES);
    const lineBytes = new TextEncoder().encode(line).length;
    const p = fs?.promises;
    if (p && typeof p.mkdir === "function" && typeof p.stat === "function"
        && typeof p.rename === "function" && typeof p.appendFile === "function") {
        try {
            await p.mkdir(pathMod.dirname(filePath), {recursive: true});
            let size = 0;
            try {
                const st = await p.stat(filePath);
                size = Number(st?.size) || 0;
            } catch {
                size = 0;
            }
            if (size > 0 && size + lineBytes > maxBytes) {
                try { await p.rename(filePath, `${filePath}.1`); } catch { /* 旧备份占用时直接追加 */ }
            }
            await p.appendFile(filePath, line, "utf8");
            return true;
        } catch {
            return false;
        }
    }
    try {
        fs.mkdirSync(pathMod.dirname(filePath), {recursive: true});
        let size = 0;
        try { size = Number(fs.statSync(filePath)?.size) || 0; } catch { size = 0; }
        if (size > 0 && size + lineBytes > maxBytes) {
            try { fs.renameSync(filePath, `${filePath}.1`); } catch { /* 旧备份占用时直接追加 */ }
        }
        fs.appendFileSync(filePath, line, "utf8");
        return true;
    } catch {
        return false;
    }
}

/** 0.6.696：把事件追加到异步审计队列（路径与内容在入队时快照，串行保序；失败静默不影响同步）。 */
function enqueueLanSyncAudit(event: LanSyncEvent): void {
    const target = auditFilePath;
    if (!target) return;
    try {
        const resolved = resolveAuditWriteDeps();
        if (!resolved) return;
        const line = JSON.stringify(event) + "\n";
        const write = (): Promise<boolean> => writeLanSyncAuditLineAsync(target, line, resolved);
        void enqueueSharedLanSyncAuditTask(write).catch(() => undefined);
    } catch {
        // 审计日志失败不能影响同步主流程
    }
}

/** 等待当前已入队的审计写入全部完成（用于测试与退出前收尾）。 */
export async function flushLanSyncAudit(): Promise<void> {
    const rt = lanSyncAuditQueueRuntime();
    for (;;) {
        const current = rt.tail;
        try { await current; } catch { /* 忽略 */ }
        if (current === lanSyncAuditQueueRuntime().tail) return;
    }
}

export const LAN_DAEMON_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const LAN_DAEMON_LOG_KEEP_BYTES = 1024 * 1024;
export const LAN_DAEMON_LOG_CHUNK_BYTES = 64 * 1024;

export interface LanLogTailTrimResult {
    trimmed: boolean;
    beforeBytes: number;
    afterBytes: number;
    droppedBytes: number;
    keepFrom: number;
    chunksRead: number;
    maxChunkBytes: number;
}

/**
 * 常量内存按尾部裁剪日志（参考 Syncthing Android b29ca0e3：Truncate log file in constant memory）：
 * 超限时只保留文件尾部最近的完整行，从尾部向前/向后分块扫描换行并分块复制到临时文件后原子替换，
 * 内存占用始终只有单个 chunk，不把整个日志读入内存，也不像整文件清空那样丢失近期日志。
 */
export function trimLogFileTailConstantMemory(filePath: string, opts: {maxBytes?: number; keepBytes?: number; chunkBytes?: number; fs?: any} = {}): LanLogTailTrimResult {
    const empty = (beforeBytes = 0): LanLogTailTrimResult => ({trimmed: false, beforeBytes, afterBytes: beforeBytes, droppedBytes: 0, keepFrom: 0, chunksRead: 0, maxChunkBytes: 0});
    let fs = opts.fs;
    if (!fs) {
        try { fs = getNativeRequire()?.("fs"); } catch { fs = null; }
    }
    if (!fs || !filePath) return empty();
    let size = 0;
    try {
        const st = fs.statSync(filePath);
        if (!st || (typeof st.isFile === "function" && !st.isFile())) return empty();
        size = Number(st.size) || 0;
    } catch {
        return empty();
    }
    const rawMax = Math.floor(Number(opts.maxBytes));
    const maxBytes = Math.max(2, Number.isFinite(rawMax) && rawMax > 0 ? rawMax : LAN_DAEMON_LOG_MAX_BYTES);
    if (size <= maxBytes) return empty(size);
    const rawKeep = Math.floor(Number(opts.keepBytes));
    const keepBytes = Math.max(1, Math.min(maxBytes - 1, Number.isFinite(rawKeep) && rawKeep > 0 ? rawKeep : LAN_DAEMON_LOG_KEEP_BYTES));
    const rawChunk = Math.floor(Number(opts.chunkBytes));
    const chunkBytes = Math.max(1, Number.isFinite(rawChunk) && rawChunk > 0 ? rawChunk : LAN_DAEMON_LOG_CHUNK_BYTES);

    let fd = -1;
    let outFd = -1;
    let tmp = "";
    let chunksRead = 0;
    let maxChunkBytes = 0;
    try {
        fd = fs.openSync(filePath, "r");
        const buf = new Uint8Array(chunkBytes);
        const readChunk = (pos: number, len: number): number => {
            const want = Math.max(0, Math.min(chunkBytes, len));
            if (!want) return 0;
            const n = Number(fs.readSync(fd, buf, 0, want, pos)) || 0;
            if (n > 0) {
                chunksRead++;
                if (n > maxChunkBytes) maxChunkBytes = n;
            }
            return n;
        };
        const start = Math.max(0, size - keepBytes);
        // 从候选起点向后找第一个换行，丢掉被截断的半行；保留其后的完整行。
        let keepFrom = start;
        let newlineFound = false;
        let scanPos = start;
        while (scanPos < size) {
            const n = readChunk(scanPos, size - scanPos);
            if (n <= 0) break;
            let idx = -1;
            for (let i = 0; i < n; i++) {
                if (buf[i] === 0x0A) { idx = i; break; }
            }
            if (idx >= 0) {
                keepFrom = scanPos + idx + 1;
                newlineFound = true;
                break;
            }
            scanPos += n;
        }
        // 极端情况：整个尾部没有任何换行（单条超长行），保留最后 keepBytes 原始字节，避免裁成空文件。
        if (!newlineFound) keepFrom = start;
        const afterBytes = Math.max(0, size - keepFrom);
        tmp = `${filePath}.trim-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}.tmp`;
        outFd = fs.openSync(tmp, "wx", 0o666);
        let pos = keepFrom;
        let remain = afterBytes;
        while (remain > 0) {
            const n = readChunk(pos, remain);
            if (n <= 0) throw new Error("日志尾部读取提前结束");
            let written = 0;
            while (written < n) {
                const w = Number(fs.writeSync(outFd, buf, written, n - written)) || 0;
                if (w <= 0) throw new Error("日志尾部写入失败");
                written += w;
            }
            pos += n;
            remain -= n;
        }
        fs.closeSync(outFd);
        outFd = -1;
        fs.closeSync(fd);
        fd = -1;
        fs.renameSync(tmp, filePath);
        tmp = "";
        return {trimmed: true, beforeBytes: size, afterBytes, droppedBytes: keepFrom, keepFrom, chunksRead, maxChunkBytes};
    } finally {
        try { if (outFd >= 0) fs.closeSync(outFd); } catch { /* 忽略 */ }
        try { if (fd >= 0) fs.closeSync(fd); } catch { /* 忽略 */ }
        if (tmp) {
            try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
        }
    }
}

function canUseAsyncFs(fs: any): boolean {
    const p = fs?.promises;
    return !!(p && typeof p.stat === "function" && typeof p.open === "function" && typeof p.rename === "function");
}

/**
 * 0.6.698：常量内存日志尾部裁剪的异步版本。
 * 与同步版保持相同的分块扫描、完整行保留与原子替换语义；优先使用 fs.promises，
 * 缺少异步 API 时同步回退，避免后台守护进程写日志/裁剪时阻塞事件循环。
 */
export async function trimLogFileTailConstantMemoryAsync(filePath: string, opts: {maxBytes?: number; keepBytes?: number; chunkBytes?: number; fs?: any} = {}): Promise<LanLogTailTrimResult> {
    const empty = (beforeBytes = 0): LanLogTailTrimResult => ({trimmed: false, beforeBytes, afterBytes: beforeBytes, droppedBytes: 0, keepFrom: 0, chunksRead: 0, maxChunkBytes: 0});
    let fs = opts.fs;
    if (!fs) {
        try { fs = getNativeRequire()?.("fs"); } catch { fs = null; }
    }
    if (!fs || !filePath) return empty();
    if (!canUseAsyncFs(fs)) return trimLogFileTailConstantMemory(filePath, opts);
    const p = fs.promises;
    let size = 0;
    try {
        const st = await p.stat(filePath);
        if (!st || (typeof st.isFile === "function" && !st.isFile())) return empty();
        size = Number(st.size) || 0;
    } catch {
        return empty();
    }
    const rawMax = Math.floor(Number(opts.maxBytes));
    const maxBytes = Math.max(2, Number.isFinite(rawMax) && rawMax > 0 ? rawMax : LAN_DAEMON_LOG_MAX_BYTES);
    if (size <= maxBytes) return empty(size);
    const rawKeep = Math.floor(Number(opts.keepBytes));
    const keepBytes = Math.max(1, Math.min(maxBytes - 1, Number.isFinite(rawKeep) && rawKeep > 0 ? rawKeep : LAN_DAEMON_LOG_KEEP_BYTES));
    const rawChunk = Math.floor(Number(opts.chunkBytes));
    const chunkBytes = Math.max(1, Number.isFinite(rawChunk) && rawChunk > 0 ? rawChunk : LAN_DAEMON_LOG_CHUNK_BYTES);

    let fh: any = null;
    let outFh: any = null;
    let tmp = "";
    let chunksRead = 0;
    let maxChunkBytes = 0;
    try {
        fh = await p.open(filePath, "r");
        const buf = new Uint8Array(chunkBytes);
        const readChunk = async (pos: number, len: number): Promise<number> => {
            const want = Math.max(0, Math.min(chunkBytes, len));
            if (!want) return 0;
            const r = await fh.read(buf, 0, want, pos);
            const n = Number(r?.bytesRead ?? r) || 0;
            if (n > 0) {
                chunksRead++;
                if (n > maxChunkBytes) maxChunkBytes = n;
            }
            return n;
        };
        const start = Math.max(0, size - keepBytes);
        let keepFrom = start;
        let newlineFound = false;
        let scanPos = start;
        while (scanPos < size) {
            const n = await readChunk(scanPos, size - scanPos);
            if (n <= 0) break;
            let idx = -1;
            for (let i = 0; i < n; i++) {
                if (buf[i] === 0x0A) { idx = i; break; }
            }
            if (idx >= 0) {
                keepFrom = scanPos + idx + 1;
                newlineFound = true;
                break;
            }
            scanPos += n;
        }
        if (!newlineFound) keepFrom = start;
        const afterBytes = Math.max(0, size - keepFrom);
        tmp = `${filePath}.trim-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}.tmp`;
        outFh = await p.open(tmp, "wx", 0o666);
        let pos = keepFrom;
        let remain = afterBytes;
        while (remain > 0) {
            const n = await readChunk(pos, remain);
            if (n <= 0) throw new Error("日志尾部读取提前结束");
            let written = 0;
            while (written < n) {
                const r = await outFh.write(buf, written, n - written, null);
                const w = Number(r?.bytesWritten ?? r) || 0;
                if (w <= 0) throw new Error("日志尾部写入失败");
                written += w;
            }
            pos += n;
            remain -= n;
        }
        await outFh.close();
        outFh = null;
        await fh.close();
        fh = null;
        await p.rename(tmp, filePath);
        tmp = "";
        return {trimmed: true, beforeBytes: size, afterBytes, droppedBytes: keepFrom, keepFrom, chunksRead, maxChunkBytes};
    } finally {
        try { if (outFh) await outFh.close(); } catch { /* 忽略 */ }
        try { if (fh) await fh.close(); } catch { /* 忽略 */ }
        if (tmp) {
            try {
                if (typeof p.unlink === "function") await p.unlink(tmp);
                else if (typeof fs.unlinkSync === "function") fs.unlinkSync(tmp);
            } catch { /* 忽略 */ }
        }
    }
}

export interface LanDaemonLogWriter {
    log(line: string): void;
    flush(): Promise<void>;
    pending(): number;
}

/**
 * 0.6.698：后台守护进程的异步日志写入队列。
 * 串行写入、按已写入字节数判断是否超过阈值并异步按尾部裁剪；缺少 fs.promises 时同步回退。
 * 写入与裁剪失败静默并重置尺寸缓存，不阻塞、不抛出、不影响后台服务主流程。
 */
export function createLanDaemonLogWriter(opts: {filePath: string; maxBytes?: number; keepBytes?: number; chunkBytes?: number; fs?: any}): LanDaemonLogWriter {
    const filePath = String(opts?.filePath || "");
    let fs = opts?.fs;
    if (!fs) {
        try { fs = getNativeRequire()?.("fs"); } catch { fs = null; }
    }
    const rawMax = Math.floor(Number(opts?.maxBytes));
    const maxBytes = Math.max(2, Number.isFinite(rawMax) && rawMax > 0 ? rawMax : LAN_DAEMON_LOG_MAX_BYTES);
    const rawKeep = Math.floor(Number(opts?.keepBytes));
    const keepBytes = Math.max(1, Math.min(maxBytes - 1, Number.isFinite(rawKeep) && rawKeep > 0 ? rawKeep : LAN_DAEMON_LOG_KEEP_BYTES));
    const rawChunk = Math.floor(Number(opts?.chunkBytes));
    const chunkBytes = Math.max(1, Number.isFinite(rawChunk) && rawChunk > 0 ? rawChunk : LAN_DAEMON_LOG_CHUNK_BYTES);
    const p = fs?.promises;
    const asyncReady = canUseAsyncFs(fs);
    const encoder = new TextEncoder();
    let chain: Promise<void> = Promise.resolve();
    let pendingCount = 0;
    let knownSize: number | null = null;

    const readSize = async (): Promise<number> => {
        if (asyncReady && typeof p.stat === "function") {
            try { return Number((await p.stat(filePath))?.size) || 0; } catch { return 0; }
        }
        try { return Number(fs.statSync(filePath)?.size) || 0; } catch { return 0; }
    };

    const writeLine = async (line: string): Promise<void> => {
        try {
            if (!fs || !filePath) return;
            let nextSize = knownSize === null ? await readSize() : knownSize;
            if (nextSize > maxBytes) {
                try {
                    const res = asyncReady
                        ? await trimLogFileTailConstantMemoryAsync(filePath, {maxBytes, keepBytes, chunkBytes, fs})
                        : trimLogFileTailConstantMemory(filePath, {maxBytes, keepBytes, chunkBytes, fs});
                    nextSize = res.afterBytes;
                } catch {
                    try {
                        if (asyncReady && typeof p.writeFile === "function") await p.writeFile(filePath, "", "utf8");
                        else fs.writeFileSync(filePath, "", {encoding: "utf8"});
                    } catch { /* 忽略 */ }
                    nextSize = 0;
                }
            }
            if (asyncReady && typeof p.appendFile === "function") await p.appendFile(filePath, line, "utf8");
            else fs.appendFileSync(filePath, line, {encoding: "utf8"});
            knownSize = nextSize + encoder.encode(line).length;
        } catch {
            knownSize = null;
        }
    };

    return {
        log(line: string): void {
            pendingCount++;
            const run = async (): Promise<void> => {
                try { await writeLine(line); } finally { pendingCount--; }
            };
            chain = chain.then(run, run);
        },
        async flush(): Promise<void> {
            for (;;) {
                const current = chain;
                try { await current; } catch { /* 忽略 */ }
                if (current === chain && pendingCount === 0) return;
            }
        },
        pending(): number { return pendingCount; },
    };
}

/** 0.6.698 自检：异步日志尾部裁剪与守护进程日志写入队列（供桌面 CDP 调用）。 */
export async function lanDaemonLogAsync0698ForTest(): Promise<{ok: boolean; skipped?: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const apiReady = typeof trimLogFileTailConstantMemoryAsync === "function" && typeof createLanDaemonLogWriter === "function";
    checks.push({name: "daemon_log_async_api_ready", pass: apiReady, detail: "trimLogFileTailConstantMemoryAsync/createLanDaemonLogWriter 已导出"});
    if (!apiReady) return {ok: false, checks};
    const req = getNativeRequire();
    if (!req) return {ok: true, skipped: true, checks};
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-daemonlog-0698-"));
    const join = (name: string): string => pathMod.join(dir, name);
    const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const wrapSlowFs = (base: any, ms: number, extra?: {failRename?: boolean}): any => {
        const out: any = Object.create(base);
        const realP = base.promises;
        const promises: any = {};
        for (const key of ["stat", "open", "rename", "unlink", "writeFile", "appendFile"]) {
            promises[key] = async (...args: any[]): Promise<any> => {
                await delay(ms);
                if (key === "rename" && extra?.failRename) throw new Error("simulated rename failure");
                return (realP as any)[key](...args);
            };
        }
        Object.defineProperty(out, "promises", {value: promises, configurable: true, enumerable: true, writable: true});
        return out;
    };
    const runTimed = async <T>(fn: () => Promise<T>): Promise<{value?: T; error?: any; ticks: number}> => {
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 1);
        try {
            return {value: await fn(), ticks};
        } catch (error) {
            return {error, ticks};
        } finally {
            clearInterval(timer);
        }
    };
    try {
        // 1) 与同步版裁剪结果逐项一致且执行期间事件循环有让出
        const srcLines: string[] = [];
        for (let i = 0; i < 360; i++) srcLines.push(`2026-12-28T00:00:00.000Z line-${String(i).padStart(4, "0")} payload-${"y".repeat(23)}\n`);
        const original = srcLines.join("");
        const asyncFile = join("async-big.log");
        const syncFile = join("sync-big.log");
        fs.writeFileSync(asyncFile, original, "utf8");
        fs.writeFileSync(syncFile, original, "utf8");
        const opts = {maxBytes: 3600, keepBytes: 1800, chunkBytes: 257};
        const syncRes = trimLogFileTailConstantMemory(syncFile, opts);
        const timed = await runTimed(() => trimLogFileTailConstantMemoryAsync(asyncFile, {...opts, fs: wrapSlowFs(fs, 10)}));
        const asyncRes = timed.value;
        const tempLeft = fs.readdirSync(dir).filter((n: string) => n.includes(".trim-"));
        checks.push({
            name: "log_tail_trim_async_matches_sync",
            pass: !!asyncRes && asyncRes.trimmed && syncRes.trimmed
                && asyncRes.beforeBytes === syncRes.beforeBytes && asyncRes.afterBytes === syncRes.afterBytes
                && asyncRes.droppedBytes === syncRes.droppedBytes && asyncRes.keepFrom === syncRes.keepFrom
                && asyncRes.chunksRead === syncRes.chunksRead && asyncRes.maxChunkBytes === syncRes.maxChunkBytes
                && fs.readFileSync(asyncFile, "utf8") === fs.readFileSync(syncFile, "utf8")
                && asyncRes.droppedBytes > 0 && asyncRes.afterBytes > 0
                && timed.ticks >= 1 && tempLeft.length === 0,
            detail: {syncRes, asyncRes, ticks: timed.ticks, tempLeft},
        });

        // 2) 边界与失败清理：低于/等于阈值不动、单条超长行保留尾部、文件不存在、rename 失败不破坏原文件且清掉临时文件
        const small = join("small.log");
        fs.writeFileSync(small, "line1\nline2\n", "utf8");
        const smallRes = await trimLogFileTailConstantMemoryAsync(small, {maxBytes: 100, keepBytes: 50, chunkBytes: 16});
        const exact = join("exact.log");
        fs.writeFileSync(exact, "0123456789", "utf8");
        const exactRes = await trimLogFileTailConstantMemoryAsync(exact, {maxBytes: 10, keepBytes: 5, chunkBytes: 4});
        const huge = join("huge.log");
        fs.writeFileSync(huge, "x".repeat(500), "utf8");
        const hugeRes = await trimLogFileTailConstantMemoryAsync(huge, {maxBytes: 200, keepBytes: 50, chunkBytes: 32});
        const missingRes = await trimLogFileTailConstantMemoryAsync(join("missing.log"), {maxBytes: 10, keepBytes: 5, chunkBytes: 4});
        const failFile = join("rename-fail.log");
        const failContent = srcLines.slice(0, 80).join("");
        fs.writeFileSync(failFile, failContent, "utf8");
        const failed = await runTimed(() => trimLogFileTailConstantMemoryAsync(failFile, {maxBytes: 500, keepBytes: 200, chunkBytes: 33, fs: wrapSlowFs(fs, 5, {failRename: true})}));
        const failTempLeft = fs.readdirSync(dir).filter((n: string) => n.includes(".trim-"));
        checks.push({
            name: "log_tail_trim_async_edges_cleanup",
            pass: !smallRes.trimmed && smallRes.beforeBytes === 12 && smallRes.chunksRead === 0 && fs.readFileSync(small, "utf8") === "line1\nline2\n"
                && !exactRes.trimmed && fs.readFileSync(exact, "utf8") === "0123456789"
                && hugeRes.trimmed && hugeRes.keepFrom === 450 && hugeRes.droppedBytes === 450 && hugeRes.afterBytes === 50
                && fs.readFileSync(huge, "utf8") === "x".repeat(50)
                && !missingRes.trimmed && missingRes.beforeBytes === 0 && missingRes.chunksRead === 0
                && !!failed.error && fs.readFileSync(failFile, "utf8") === failContent && failTempLeft.length === 0,
            detail: {smallRes, exactRes, hugeRes, missingRes, failed: {error: failed.error?.message || String(failed.error)}, failTempLeft},
        });

        // 3) 写入队列串行保序、阈值触发异步裁剪、flush 后无待写入且无临时文件
        const writerFile = join("writer.log");
        const writerOpts = {filePath: writerFile, maxBytes: 330, keepBytes: 160, chunkBytes: 32};
        const writer = createLanDaemonLogWriter({...writerOpts, fs: wrapSlowFs(fs, 4)});
        const writerLines: string[] = [];
        for (let i = 0; i < 20; i++) writerLines.push(`L${String(i).padStart(2, "0")}-${"z".repeat(50)}\n`);
        const pendingBeforeFlush: number[] = [];
        const writerTimed = await runTimed(async () => {
            for (const line of writerLines) writer.log(line);
            pendingBeforeFlush.push(writer.pending());
            await writer.flush();
            return {pendingAfter: writer.pending(), content: fs.readFileSync(writerFile, "utf8")};
        });
        const writerContent = writerTimed.value?.content || "";
        const finalLines = writerContent.split("\n").filter((x: string) => x.length > 0);
        const idxs = finalLines.map((x: string) => Number(x.slice(1, 3)));
        const ordered = idxs.every((n: number, i: number) => Number.isFinite(n) && (i === 0 || n > idxs[i - 1]));
        const lastLineBytes = new TextEncoder().encode(writerLines[writerLines.length - 1]).length;
        const writerTempLeft = fs.readdirSync(dir).filter((n: string) => n.includes(".trim-"));
        checks.push({
            name: "daemon_log_writer_serializes_rotates_flushes",
            pass: !!writerTimed.value && pendingBeforeFlush[0] > 0 && writerTimed.value.pendingAfter === 0
                && ordered && idxs.length >= 2 && idxs[idxs.length - 1] === 19 && idxs[0] > 0
                && writerContent.endsWith(writerLines[writerLines.length - 1])
                && fs.statSync(writerFile).size <= 330 + lastLineBytes && writerTempLeft.length === 0,
            detail: {pendingBeforeFlush: pendingBeforeFlush[0], pendingAfter: writerTimed.value?.pendingAfter, idxs, size: fs.statSync(writerFile).size, lastLineBytes, ticks: writerTimed.ticks},
        });

        // 4) 缺少 fs.promises 时同步回退可写可裁剪；写入/读取异常静默并清零 pending
        const syncOnly: any = {};
        for (const key of ["statSync", "openSync", "readSync", "writeSync", "closeSync", "renameSync", "unlinkSync", "appendFileSync", "writeFileSync"]) {
            syncOnly[key] = (...args: any[]): any => (fs as any)[key](...args);
        }
        const fallbackFile = join("writer-sync-fallback.log");
        const fallbackWriter = createLanDaemonLogWriter({filePath: fallbackFile, maxBytes: 260, keepBytes: 120, chunkBytes: 32, fs: syncOnly});
        const fallbackLines: string[] = [];
        for (let i = 0; i < 10; i++) fallbackLines.push(`S${String(i).padStart(2, "0")}-${"q".repeat(46)}\n`);
        for (const line of fallbackLines) fallbackWriter.log(line);
        await fallbackWriter.flush();
        const fallbackContent = fs.readFileSync(fallbackFile, "utf8");
        const fallbackFinal = fallbackContent.split("\n").filter((x: string) => x.length > 0);
        const badWriterFile = join("writer-bad.log");
        const badFs: any = Object.create(fs);
        Object.defineProperty(badFs, "promises", {
            value: {
                stat: async () => { throw new Error("stat fail"); },
                open: async () => { throw new Error("open fail"); },
                rename: async () => { throw new Error("rename fail"); },
                appendFile: async () => { throw new Error("append fail"); },
                unlink: async () => { throw new Error("unlink fail"); },
            },
            configurable: true,
            enumerable: true,
            writable: true,
        });
        const badWriter = createLanDaemonLogWriter({filePath: badWriterFile, fs: badFs});
        badWriter.log("oops\n");
        await badWriter.flush();
        const badSyncFs = {
            statSync: () => 0,
            appendFileSync: () => { throw new Error("sync append fail"); },
            writeFileSync: () => { throw new Error("sync write fail"); },
            openSync: () => { throw new Error("sync open fail"); },
            unlinkSync: () => { /* ignore */ },
        };
        const badSyncWriter = createLanDaemonLogWriter({filePath: join("writer-bad-sync.log"), fs: badSyncFs});
        badSyncWriter.log("oops-sync\n");
        await badSyncWriter.flush();
        checks.push({
            name: "daemon_log_writer_sync_fallback_silences_errors",
            pass: fallbackWriter.pending() === 0 && fallbackContent.endsWith(fallbackLines[fallbackLines.length - 1])
                && fallbackContent.split("\n").filter((x: string) => x.length > 0).length >= 2
                && fallbackFinal.length < fallbackLines.length
                && badWriter.pending() === 0 && badSyncWriter.pending() === 0,
            detail: {fallbackLines: fallbackFinal.length, badPending: badWriter.pending(), badSyncPending: badSyncWriter.pending()},
        });
    } finally {
        try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {ok: checks.every((c) => c.pass), checks};
}

/** 0.6.626 自检：常量内存日志尾部裁剪（供桌面 CDP 调用）。 */
export async function lanDaemonLogTail0626ForTest(): Promise<{ok: boolean; skipped?: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const req = getNativeRequire();
    if (!req) return {ok: true, skipped: true, checks: [{name: "desktop_native_require", pass: true, detail: "移动端跳过原生日志文件裁剪实测"}]};
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-logtail-0626-"));
    const join = (name: string): string => pathMod.join(dir, name);
    try {
        // 1) 未超限完全不动，chunksRead 为 0（不读内容）
        const small = join("small.log");
        fs.writeFileSync(small, "line1\nline2\n", "utf8");
        const smallRes = trimLogFileTailConstantMemory(small, {maxBytes: 100, keepBytes: 50, chunkBytes: 16});
        checks.push({name: "below_threshold_untouched", pass: !smallRes.trimmed && smallRes.beforeBytes === 12 && smallRes.afterBytes === 12 && smallRes.chunksRead === 0
            && fs.readFileSync(small, "utf8") === "line1\nline2\n", detail: smallRes});

        // 2) 等于上限不动
        const exact = join("exact.log");
        fs.writeFileSync(exact, "0123456789", "utf8");
        const exactRes = trimLogFileTailConstantMemory(exact, {maxBytes: 10, keepBytes: 5, chunkBytes: 4});
        checks.push({name: "exactly_max_untouched", pass: !exactRes.trimmed && fs.readFileSync(exact, "utf8") === "0123456789", detail: exactRes});

        // 3) 超限只保留尾部完整行：首行为完整行、末行保留、体积 <= keepBytes
        const log = join("big.log");
        const lines: string[] = [];
        for (let i = 0; i < 1200; i++) lines.push(`2026-12-27T00:00:00.000Z line-${String(i).padStart(5, "0")} payload-${"x".repeat(24)}\n`);
        const full = lines.join("");
        fs.writeFileSync(log, full, "utf8");
        const r = trimLogFileTailConstantMemory(log, {maxBytes: 8000, keepBytes: 3000, chunkBytes: 257});
        const kept = fs.readFileSync(log, "utf8");
        const keptLines = kept.split("\n").filter((x: string) => x.length > 0);
        const expectedFirst = lines.filter((_, i) => i >= 1200 - keptLines.length).join("");
        checks.push({name: "keeps_tail_full_lines", pass: r.trimmed && r.afterBytes <= 3000 && r.afterBytes === kept.length
            && kept.endsWith(lines[lines.length - 1]) && kept === expectedFirst && keptLines[0].startsWith("2026-12-27T00:00:00.000Z line-")
            && r.droppedBytes > 0 && r.keepFrom === r.droppedBytes, detail: {before: r.beforeBytes, after: r.afterBytes, lines: keptLines.length, first: keptLines[0]?.slice(0, 52), chunksRead: r.chunksRead, maxChunkBytes: r.maxChunkBytes}});

        // 4) 常量内存：所有 read/write 的 buffer 长度均 <= chunkBytes，且不会整文件一次读取
        let maxBufferLen = 0;
        let fullLengthReads = 0;
        const countingFs = Object.create(fs);
        countingFs.readSync = function (fd: number, buffer: any, offset: number, length: number, position: any): number {
            maxBufferLen = Math.max(maxBufferLen, length);
            if (length >= r.beforeBytes) fullLengthReads++;
            return fs.readSync(fd, buffer, offset, length, position);
        };
        countingFs.writeSync = function (fd: number, buffer: any, offset: number, length: number, position?: any): number {
            maxBufferLen = Math.max(maxBufferLen, length);
            return fs.writeSync(fd, buffer, offset, length, position);
        };
        const log2 = join("big2.log");
        fs.writeFileSync(log2, full, "utf8");
        const r2 = trimLogFileTailConstantMemory(log2, {maxBytes: 8000, keepBytes: 3000, chunkBytes: 257, fs: countingFs});
        checks.push({name: "constant_memory_chunks", pass: r2.trimmed && maxBufferLen <= 257 && r2.maxChunkBytes <= 257 && fullLengthReads === 0 && r2.chunksRead >= 4 && r2.chunksRead <= 20,
            detail: {maxBufferLen, chunksRead: r2.chunksRead, maxChunkBytes: r2.maxChunkBytes, fullLengthReads}});

        // 5) 幂等：裁剪后再次调用不重复裁剪
        const again = trimLogFileTailConstantMemory(log, {maxBytes: 8000, keepBytes: 3000, chunkBytes: 257});
        checks.push({name: "idempotent_second_call", pass: !again.trimmed && again.beforeBytes === fs.statSync(log).size && again.chunksRead === 0, detail: again});

        // 6) 无换行超长行：保留最后 keepBytes 原始字节，不产生空文件
        const giant = join("giant.log");
        const giantRaw = "A".repeat(1000) + "B".repeat(1000) + "C".repeat(500);
        fs.writeFileSync(giant, giantRaw, "utf8");
        const gr = trimLogFileTailConstantMemory(giant, {maxBytes: 1200, keepBytes: 800, chunkBytes: 97});
        checks.push({name: "giant_single_line_keeps_tail_bytes", pass: gr.trimmed && gr.afterBytes === 800 && fs.readFileSync(giant, "utf8") === giantRaw.slice(-800), detail: gr});

        // 7) 不存在的文件安全返回未裁剪，不产生临时文件或异常
        const missingRes = trimLogFileTailConstantMemory(join("missing.log"), {maxBytes: 1200, keepBytes: 800, chunkBytes: 97});
        checks.push({name: "missing_file_safe", pass: !missingRes.trimmed && missingRes.beforeBytes === 0 && missingRes.chunksRead === 0 && !fs.existsSync(join("missing.log")), detail: missingRes});

        // 7) 临时文件清理，目录仅保留日志文件
        const names = fs.readdirSync(dir).sort();
        checks.push({name: "no_temp_left", pass: names.every((n: string) => !n.endsWith(".tmp")), detail: names});

        return {ok: checks.every(c => c.pass), skipped: false, checks};
    } catch (e: any) {
        checks.push({name: "exception", pass: false, detail: String(e?.stack || e)});
        return {ok: false, skipped: false, checks};
    } finally {
        try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* 忽略 */ }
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
    enqueueLanSyncAudit(event);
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

/** 0.6.696 自检：事件审计异步写入、轮转、错误分支、同步回退与全局队列往返（桌面 4 项、移动端 1 项）。 */
export async function lanSyncAuditAsync0696ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any): void => {
        checks.push({name, ok: !!ok, detail});
    };
    rec("audit_async_api_ready",
        typeof writeLanSyncAuditLineAsync === "function"
        && typeof enqueueLanSyncAudit === "function"
        && typeof flushLanSyncAudit === "function"
        && getLanSyncAuditFilePath() !== undefined);
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, skippedReason: "移动端无 Node fs，同步事件审计异步化用例跳过", checks};
    }
    const yieldTask = (): Promise<void> => new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => { try { ch.port1.close(); } catch { /* 忽略 */ } resolve(); };
        ch.port2.postMessage(0);
    });
    const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const runTimed = async (fn: () => Promise<any>): Promise<{value: any; ticks: number}> => {
        let ticks = 0;
        let running = true;
        const pump = (async () => {
            while (running) {
                await yieldTask();
                if (running) ticks++;
            }
        })();
        try {
            return {value: await fn(), ticks};
        } finally {
            running = false;
            await pump;
        }
    };
    let tmpDir = "";
    let fsNative: any = null;
    try {
        fsNative = req("fs");
        const pathNative = req("path");
        const osNative = req("os");
        const pathMod = {dirname: (p: string) => pathNative.dirname(p)};

        // 1) 异步写入 + 超限轮转 + 让出事件循环；rename 失败仍继续追加。
        const ops: string[] = [];
        const appended: string[] = [];
        const line = "0123456789\n";
        const basePromises = {
            mkdir: async (_p: string, _o: any) => { ops.push("mkdir"); await delay(25); },
            stat: async (_p: string) => { ops.push("stat"); await delay(25); return {size: 90}; },
            rename: async (_p: string, _to: string) => { ops.push("rename"); await delay(25); },
            appendFile: async (_p: string, text: string, _e: string) => { ops.push("append"); await delay(25); appended.push(String(text)); },
        };
        const syncThrows = {
            mkdirSync: () => { throw new Error("sync mkdir called"); },
            statSync: () => { throw new Error("sync stat called"); },
            renameSync: () => { throw new Error("sync rename called"); },
            appendFileSync: () => { throw new Error("sync append called"); },
        };
        const fakeFs = {promises: basePromises, ...syncThrows};
        const timed = await runTimed(() => writeLanSyncAuditLineAsync("/d/a.jsonl", line, {fs: fakeFs, pathMod, maxBytes: 100}));
        const firstOps = ops.join(",");
        const firstAppended = appended.length === 1 && appended[0] === line;
        ops.length = 0;
        const renameFailFs = {
            promises: {
                ...basePromises,
                rename: async (_p: string, _to: string) => { ops.push("rename"); await delay(10); throw new Error("busy"); },
            },
            ...syncThrows,
        };
        const renameFail = await writeLanSyncAuditLineAsync("/d/a.jsonl", line, {fs: renameFailFs, pathMod, maxBytes: 100});
        rec("audit_async_write_rotates_and_yields",
            timed.value === true && timed.ticks >= 1 && firstOps === "mkdir,stat,rename,append"
            && firstAppended && renameFail === true && ops.join(",") === "mkdir,stat,rename,append",
            {value: timed.value, ticks: timed.ticks, firstOps, firstAppended, renameFail, renameFailOps: ops.slice()});

        // 2) 错误分支与 promises 缺失时的同步回退。
        let syncFallbackCalls = 0;
        const failMkdirFs = {
            promises: {
                mkdir: async () => { throw new Error("mkdir failed"); },
                stat: basePromises.stat, rename: basePromises.rename, appendFile: basePromises.appendFile,
            },
            ...syncThrows,
            mkdirSync: () => { syncFallbackCalls++; },
        };
        const failMkdir = await writeLanSyncAuditLineAsync("/d/a.jsonl", line, {fs: failMkdirFs, pathMod, maxBytes: 100});
        const failAppendFs = {
            promises: {
                mkdir: async () => undefined, stat: async () => ({size: 0}), rename: async () => undefined,
                appendFile: async () => { throw new Error("append failed"); },
            },
            ...syncThrows,
        };
        const failAppend = await writeLanSyncAuditLineAsync("/d/a.jsonl", line, {fs: failAppendFs, pathMod, maxBytes: 100});
        const syncOps: string[] = [];
        const syncFallbackFs = {
            promises: {},
            mkdirSync: () => { syncOps.push("mkdir"); },
            statSync: () => ({size: 200}),
            renameSync: () => { syncOps.push("rename"); },
            appendFileSync: () => { syncOps.push("append"); },
        };
        const syncFallback = await writeLanSyncAuditLineAsync("/d/b.jsonl", line, {fs: syncFallbackFs, pathMod, maxBytes: 100});
        const nullDeps = await writeLanSyncAuditLineAsync("/d/b.jsonl", line, {fs: null, pathMod: null});
        rec("audit_async_error_branches_and_sync_fallback",
            failMkdir === false && syncFallbackCalls === 0 && failAppend === false
            && syncFallback === true && syncOps.join(",") === "mkdir,rename,append" && nullDeps === false,
            {failMkdir, syncFallbackCalls, failAppend, syncFallback, syncOps, nullDeps});

        // 3) 全局审计队列：启用后按调用顺序逐行落盘、自动建目录；关闭后不再写入；恢复原配置。
        tmpDir = fsNative.mkdtempSync(pathNative.join(osNative.tmpdir(), "syfe-audit0696-"));
        const prevAuditPath = getLanSyncAuditFilePath();
        try {
            const target = pathNative.join(tmpDir, "nested", "lan-sync-audit.jsonl");
            configureLanSyncAudit({enabled: true, file: target});
            recordLanSyncEvent({source: "client", kind: "local", taskId: "t0696", message: "审计异步一", detail: "d1"});
            recordLanSyncEvent({source: "client", kind: "run", taskId: "t0696", message: "审计异步二", detail: {x: 1}});
            recordLanSyncEvent({source: "client", kind: "error", taskId: "t0696", message: "审计异步三"});
            await flushLanSyncAudit();
            const text1 = fsNative.readFileSync(target, "utf8");
            const lines = String(text1 || "").trim().split(/\r?\n/).filter(Boolean).map((s: string) => JSON.parse(s));
            const orderOk = lines.length === 3
                && lines[0].message === "审计异步一" && lines[1].message === "审计异步二" && lines[2].message === "审计异步三"
                && lines.every((e: any) => e.taskId === "t0696") && lines[1].detail === "{\"x\":1}";
            configureLanSyncAudit({enabled: false});
            recordLanSyncEvent({source: "client", kind: "local", taskId: "t0696", message: "关闭后不应写入"});
            await flushLanSyncAudit();
            const text2 = fsNative.readFileSync(target, "utf8");
            rec("audit_queue_roundtrip_and_disable", orderOk && text2 === text1,
                {orderOk, lineCount: lines.length, unchangedAfterDisable: text2 === text1, messages: lines.map((e: any) => e.message)});
        } finally {
            if (prevAuditPath) configureLanSyncAudit({enabled: true, file: prevAuditPath});
            else configureLanSyncAudit({enabled: false});
        }
        return {ok: checks.every(c => c.ok), skipped: false, skippedReason: "", checks};
    } catch (e: any) {
        checks.push({name: "audit_async_0696_unexpected_error", ok: false, detail: String(e?.stack || e?.message || e)});
        return {ok: false, skipped: false, skippedReason: "", checks};
    } finally {
        try { if (tmpDir && fsNative) fsNative.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
}
