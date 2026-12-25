// 局域网同步实时事件流(内存环形缓冲,不落盘)。
//
// 与 lan-diagnostics.ts 的「运行记录」互补:
//   - 运行记录:每次同步结束后的结果,持久化;
//   - 事件流:连接/断开、收到 revision、本机变化、实时触发、失败原因,
//     用来回答“实时同步到底有没有在工作、卡在哪一步”。
// 只保留最近 500 条,令牌不写入事件。
import {getNativeRequire} from "../utils/native-require";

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
        .replace(/([?&](?:token|tempToken|remoteToken|access_token)=)[^&#\s"'<>]*/gi, "$1***")
        .replace(/(\bauthorization["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',&}<>]+/gi, "$1***")
        .replace(/(\b(?:token|tempToken|remoteToken|access_token|password|passwd|x-lansync-token|x-lansync-temp-token)["']?\s*[:=]\s*["']?)[^\s"',&}<>]+/gi, "$1***");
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
    verboseLogs.push({
        ts: Date.now(),
        tag: String(tag || "debug"),
        message: scrubVerboseText(String(message || "")).slice(0, 1000),
        detail: detailText,
    });
    if (verboseLogs.length > MAX_VERBOSE_LOGS) verboseLogs.splice(0, verboseLogs.length - MAX_VERBOSE_LOGS);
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

/** 解析审计日志路径：留空 = 工作空间/external/siyuan-virtual-tree/lan-sync-audit.jsonl；相对路径基于工作空间。 */
export function resolveLanSyncAuditFilePath(configured: string, workspaceDir?: string): string | null {
    try {
        const req = getNativeRequire();
        if (!req) return null;
        const pathMod = req("path");
        const raw = String(configured || "").trim();
        const ws = String(workspaceDir || (globalThis as any)?.siyuan?.config?.system?.workspaceDir || "").trim();
        if (!raw) {
            return ws ? pathMod.join(ws, "external", "siyuan-virtual-tree", "lan-sync-audit.jsonl") : null;
        }
        if (pathMod.isAbsolute(raw)) return raw;
        return ws ? pathMod.resolve(ws, raw) : null;
    } catch {
        return null;
    }
}

export function configureLanSyncAudit(opts: {enabled?: boolean; file?: string; workspaceDir?: string}): string | null {
    auditFilePath = opts.enabled === true
        ? resolveLanSyncAuditFilePath(String(opts.file || ""), opts.workspaceDir)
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
