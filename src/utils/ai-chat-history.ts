// AI 对话的本地会话历史与提示词回放记录。
// 存到本机库外运行态目录的 ai-chat-history.json（经 local-state 统一管理），
// 只在用户发送消息后才写入磁盘，不自动上传。
import {loadLocalStateText, saveLocalStateText} from "./local-state";
import {decryptAiLogFileText, encryptAiLogFileText} from "./ai-log-security";
import {sanitizeAiUsage, type AiUsage} from "./model-pricing";

export interface AiChatMcpApp {
    serverId: string;
    serverName: string;
    toolName: string;
    uri: string;
    mimeType?: string;
    html?: string;
}

export interface AiChatEntry {
    role: "user" | "assistant";
    content: string;
    at: number;
    /** 本条回复附带的 MCP Apps 界面（持久化资源 HTML，便于重开会话后继续展示） */
    mcpApps?: AiChatMcpApp[];
    /** 本条回复消耗的 Token 用量与费用估算 */
    usage?: AiUsage;
}

export interface AiChatSession {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    /** 模型引用（providerId|model），用于重新打开会话时恢复下拉选择 */
    model?: string;
    messages: AiChatEntry[];
}

export interface AiChatStore {
    version: 1;
    activeId: string;
    sessions: AiChatSession[];
    prompts: string[];
}

export const AI_CHAT_HISTORY_FILE = "ai-chat-history.json";
export const MAX_AI_SESSIONS = 40;
export const MAX_AI_MESSAGES = 200;
export const MAX_AI_PROMPTS = 100;
export const MAX_PREVIOUS_MESSAGES_LIMIT = 99;

/** 仅保留当前消息及之前最多 maxPreviousMessages 条历史（对齐参考 limitConversationHistory）。 */
export function limitConversationHistory<T>(messages: T[], maxPreviousMessages: number): T[] {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const limit = Math.max(0, Math.min(MAX_PREVIOUS_MESSAGES_LIMIT, Math.trunc(Number(maxPreviousMessages)) || 0));
    return messages.slice(-(limit + 1));
}

let chatStoreLocked = false;
let lastChatStoreError = "";

export function isAiChatStoreLocked(): boolean {
    return chatStoreLocked;
}

export function getLastAiChatStoreError(): string {
    return lastChatStoreError;
}

export function emptyAiChatStore(): AiChatStore {
    return {version: 1, activeId: "", sessions: [], prompts: []};
}

export function newAiChatSessionId(): string {
    return `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createAiChatSession(model?: string): AiChatSession {
    const now = Date.now();
    return {
        id: newAiChatSessionId(),
        title: "新对话",
        createdAt: now,
        updatedAt: now,
        ...(model ? {model} : {}),
        messages: [],
    };
}

export function titleFromPrompt(text: string): string {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return "新对话";
    return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean;
}

function sanitizeMcpApps(raw: any): AiChatMcpApp[] {
    if (!Array.isArray(raw)) return [];
    const out: AiChatMcpApp[] = [];
    for (const item of raw.slice(0, 6)) {
        if (!item || typeof item !== "object") continue;
        const serverId = String(item.serverId || "").trim().slice(0, 80);
        const serverName = String(item.serverName || item.serverId || "").trim().slice(0, 80);
        const toolName = String(item.toolName || "").trim().slice(0, 120);
        const uri = String(item.uri || "").trim().slice(0, 500);
        if (!uri) continue;
        const html = typeof item.html === "string" ? item.html.slice(0, 600000) : undefined;
        const mimeType = typeof item.mimeType === "string" ? item.mimeType.slice(0, 100) : undefined;
        out.push({serverId, serverName, toolName, uri, ...(mimeType ? {mimeType} : {}), ...(html ? {html} : {})});
    }
    return out;
}

function sanitizeEntry(raw: any): AiChatEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const role = raw.role === "user" || raw.role === "assistant" ? raw.role : null;
    if (!role) return null;
    const content = typeof raw.content === "string" ? raw.content : "";
    const mcpApps = sanitizeMcpApps(raw.mcpApps);
    const usage = sanitizeAiUsage(raw.usage);
    if (!content.trim() && !mcpApps.length) return null;
    return {
        role,
        content,
        at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
        ...(mcpApps.length ? {mcpApps} : {}),
        ...(usage ? {usage} : {}),
    };
}

function sanitizeSession(raw: any): AiChatSession | null {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id || "").trim();
    if (!id) return null;
    const messages: AiChatEntry[] = [];
    for (const item of Array.isArray(raw.messages) ? raw.messages : []) {
        const entry = sanitizeEntry(item);
        if (entry) messages.push(entry);
        if (messages.length >= MAX_AI_MESSAGES) break;
    }
    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
    const title = String(raw.title || "").replace(/\s+/g, " ").trim().slice(0, 60)
        || (messages.find(m => m.role === "user") ? titleFromPrompt(messages.find(m => m.role === "user")!.content) : "新对话");
    const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim().slice(0, 200) : undefined;
    return {id, title, createdAt, updatedAt, ...(model ? {model} : {}), messages};
}

export function sanitizeAiChatStore(raw: any): AiChatStore {
    const sessions: AiChatSession[] = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(raw?.sessions) ? raw.sessions : []) {
        const session = sanitizeSession(item);
        if (!session || seen.has(session.id)) continue;
        seen.add(session.id);
        sessions.push(session);
        if (sessions.length >= MAX_AI_SESSIONS) break;
    }
    const prompts: string[] = [];
    for (const item of Array.isArray(raw?.prompts) ? raw.prompts : []) {
        if (typeof item !== "string") continue;
        const p = item.trim();
        if (!p || prompts.includes(p)) continue;
        prompts.push(p);
        if (prompts.length >= MAX_AI_PROMPTS) break;
    }
    const activeId = typeof raw?.activeId === "string" && seen.has(raw.activeId) ? raw.activeId : "";
    return {version: 1, activeId, sessions, prompts};
}

export async function loadAiChatStore(): Promise<AiChatStore> {
    try {
        const text = await loadLocalStateText(AI_CHAT_HISTORY_FILE);
        if (!text) {
            chatStoreLocked = false;
            return emptyAiChatStore();
        }
        let plain: string;
        try {
            plain = await decryptAiLogFileText(text);
        } catch (e) {
            if ((e as any)?.code === "AI_LOG_LOCKED") {
                chatStoreLocked = true;
                lastChatStoreError = "AI 对话历史已加密，请先输入密码解锁";
                return emptyAiChatStore();
            }
            throw e;
        }
        chatStoreLocked = false;
        try {
            return sanitizeAiChatStore(JSON.parse(plain));
        } catch {
            return emptyAiChatStore();
        }
    } catch {
        return emptyAiChatStore();
    }
}

export async function saveAiChatStore(store: AiChatStore): Promise<boolean> {
    const sanitized = sanitizeAiChatStore(store);
    try {
        const json = JSON.stringify(sanitized);
        const data = await encryptAiLogFileText(json, "chat");
        await saveLocalStateText(AI_CHAT_HISTORY_FILE, data);
        chatStoreLocked = false;
        lastChatStoreError = "";
        return true;
    } catch (e) {
        lastChatStoreError = (e as Error)?.message || String(e);
        if ((e as any)?.code === "AI_LOG_LOCKED") chatStoreLocked = true;
        return false;
    }
}

export function sortedSessions(store: AiChatStore): AiChatSession[] {
    return store.sessions.slice().sort((a, b) => b.updatedAt - a.updatedAt);
}

export function upsertAiChatSession(store: AiChatStore, session: AiChatSession): void {
    session.updatedAt = Date.now();
    const idx = store.sessions.findIndex(item => item.id === session.id);
    if (idx >= 0) store.sessions[idx] = session;
    else store.sessions.unshift(session);
    store.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    if (store.sessions.length > MAX_AI_SESSIONS) {
        store.sessions = store.sessions.slice(0, MAX_AI_SESSIONS);
    }
    if (session.messages.length > MAX_AI_MESSAGES) {
        session.messages = session.messages.slice(-MAX_AI_MESSAGES);
    }
    store.activeId = session.id;
}

export function deleteAiChatSession(store: AiChatStore, id: string): void {
    store.sessions = store.sessions.filter(item => item.id !== id);
    if (store.activeId === id) store.activeId = "";
}

export function rememberAiPrompt(store: AiChatStore, prompt: string): void {
    const text = prompt.trim();
    if (!text) return;
    store.prompts = [text, ...store.prompts.filter(item => item !== text)].slice(0, MAX_AI_PROMPTS);
}