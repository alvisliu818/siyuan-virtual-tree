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
