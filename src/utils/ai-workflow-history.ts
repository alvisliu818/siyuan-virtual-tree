// AI 工作流执行日志（参考 LLM Hub Workflow history）：保存在本机库外运行态 ai-workflow-history.json。
// 与 AI 对话历史共享可选的日志加密设置（ai-log-security.json），默认最多保留最近 40 次执行。
import {loadLocalStateText, saveLocalStateText} from "./local-state";
import {decryptAiLogFileText, encryptAiLogFileText} from "./ai-log-security";

export const AI_WORKFLOW_HISTORY_FILE = "ai-workflow-history.json";
export const MAX_WORKFLOW_RUNS = 40;
export const MAX_WORKFLOW_RUN_LOGS = 260;

export interface AiWorkflowRunEntry {
    id: string;
    name: string;
    path?: string;
    startedAt: number;
    durationMs: number;
    ok: boolean;
    error?: string;
    logs: string[];
    vars?: Record<string, any>;
}

export interface AiWorkflowHistoryStore {
    version: 1;
    entries: AiWorkflowRunEntry[];
}

let historyLocked = false;
let lastHistoryError = "";

export function isAiWorkflowHistoryLocked(): boolean {
    return historyLocked;
}

export function getLastAiWorkflowHistoryError(): string {
    return lastHistoryError;
}

export function emptyAiWorkflowHistoryStore(): AiWorkflowHistoryStore {
    return {version: 1, entries: []};
}

function sanitizeVars(raw: any): Record<string, any> | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw).slice(0, 30)) {
        if (typeof v === "string") out[k] = v.length > 6000 ? `${v.slice(0, 6000)}…（共 ${v.length} 字）` : v;
        else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
        else {
            try {
                const text = JSON.stringify(v);
                out[k] = text.length > 4000 ? `${text.slice(0, 4000)}…` : JSON.parse(text);
            } catch {
                out[k] = String(v).slice(0, 1000);
            }
        }
    }
    return Object.keys(out).length ? out : undefined;
}

function sanitizeEntry(raw: any): AiWorkflowRunEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id || "").trim() || `wfrun-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const startedAt = Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : Date.now();
    const logs: string[] = [];
    for (const line of Array.isArray(raw.logs) ? raw.logs : []) {
        logs.push(String(line ?? "").slice(0, 1500));
        if (logs.length >= MAX_WORKFLOW_RUN_LOGS) break;
    }
    return {
        id,
        name: String(raw.name || "未命名工作流").replace(/\s+/g, " ").trim().slice(0, 100),
        ...(typeof raw.path === "string" && raw.path.trim() ? {path: raw.path.trim().slice(0, 300)} : {}),
        startedAt,
        durationMs: Math.max(0, Number(raw.durationMs) || 0),
        ok: !!raw.ok,
        ...(raw.error ? {error: String(raw.error).slice(0, 1000)} : {}),
        logs,
        ...(sanitizeVars(raw.vars) ? {vars: sanitizeVars(raw.vars)} : {}),
    };
}

export function sanitizeAiWorkflowHistoryStore(raw: any): AiWorkflowHistoryStore {
    const entries: AiWorkflowRunEntry[] = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(raw?.entries) ? raw.entries : []) {
        const entry = sanitizeEntry(item);
        if (!entry || seen.has(entry.id)) continue;
        seen.add(entry.id);
        entries.push(entry);
        if (entries.length >= MAX_WORKFLOW_RUNS) break;
    }
    return {version: 1, entries};
}

export async function loadAiWorkflowHistory(): Promise<AiWorkflowHistoryStore> {
    try {
        const text = await loadLocalStateText(AI_WORKFLOW_HISTORY_FILE);
        if (!text) {
            historyLocked = false;
            return emptyAiWorkflowHistoryStore();
        }
        let plain: string;
        try {
            plain = await decryptAiLogFileText(text);
        } catch (e) {
            if ((e as any)?.code === "AI_LOG_LOCKED") {
                historyLocked = true;
                lastHistoryError = "工作流历史已加密，请先输入密码解锁";
                return emptyAiWorkflowHistoryStore();
            }
            throw e;
        }
        historyLocked = false;
        try {
            return sanitizeAiWorkflowHistoryStore(JSON.parse(plain));
        } catch {
            return emptyAiWorkflowHistoryStore();
        }
    } catch {
        return emptyAiWorkflowHistoryStore();
    }
}

export async function saveAiWorkflowHistory(store: AiWorkflowHistoryStore): Promise<boolean> {
    const sanitized = sanitizeAiWorkflowHistoryStore(store);
    try {
        const data = await encryptAiLogFileText(JSON.stringify(sanitized), "workflow");
        await saveLocalStateText(AI_WORKFLOW_HISTORY_FILE, data);
        historyLocked = false;
        lastHistoryError = "";
        return true;
    } catch (e) {
        lastHistoryError = (e as Error)?.message || String(e);
        if ((e as any)?.code === "AI_LOG_LOCKED") historyLocked = true;
        return false;
    }
}

export async function appendAiWorkflowRun(input: Omit<AiWorkflowRunEntry, "id">): Promise<AiWorkflowRunEntry | null> {
    const store = await loadAiWorkflowHistory();
    if (historyLocked) {
        lastHistoryError = lastHistoryError || "工作流历史已加密，请先输入密码解锁";
        return null;
    }
    const entry = sanitizeEntry({
        ...input,
        id: `wfrun-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    });
    if (!entry) return null;
    store.entries = [entry, ...store.entries].slice(0, MAX_WORKFLOW_RUNS);
    const ok = await saveAiWorkflowHistory(store);
    return ok ? entry : null;
}

export async function clearAiWorkflowHistory(): Promise<boolean> {
    return saveAiWorkflowHistory(emptyAiWorkflowHistoryStore());
}