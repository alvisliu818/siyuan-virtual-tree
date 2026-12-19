// MCP（Model Context Protocol）客户端：接入外部工具的 Streamable HTTP 与 stdio 传输，
// 对齐 my obsidian（Obsidian LLM Hub）的服务器配置、工具审批、工具缓存与 MCP Apps 宿主协议。
import {httpRequest} from "../api/http";
import {loadLocalStateJson, saveLocalStateJson} from "./local-state";
import {getNativeRequire} from "./native-require";

export type McpTransport = "http" | "stdio";
export type McpFraming = "content-length" | "newline";

export interface McpServerConfig {
    id: string;
    name: string;
    transport: McpTransport;
    url?: string;
    headers?: Record<string, string>;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    framing?: McpFraming;
    cwd?: string;
    enabled: boolean;
    autoApprove?: boolean;
    allowedTools?: string[];
    toolHints?: string[];
    updatedAt?: number;
}

export interface McpToolInfo {
    name: string;
    description?: string;
    inputSchema?: Record<string, any>;
    _meta?: {
        ui?: {resourceUri?: string};
        "ui/resourceUri"?: string;
        [key: string]: any;
    };
}

export interface McpResourceContent {
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
    uri?: string;
    name?: string;
    resource?: {uri: string; mimeType?: string; text?: string; blob?: string};
}

export interface McpToolCallResult {
    content?: McpResourceContent[];
    isError?: boolean;
    structuredContent?: Record<string, any>;
    _meta?: {
        ui?: {resourceUri?: string};
        "ui/resourceUri"?: string;
        [key: string]: any;
    };
}

export interface McpAppResult {
    content: McpResourceContent[];
    isError?: boolean;
    structuredContent?: Record<string, any>;
    _meta?: McpToolCallResult["_meta"];
}

export interface McpAppUiResource {
    uri: string;
    mimeType: string;
    text?: string;
    blob?: string;
    _meta?: {
        ui?: {
            csp?: {
                connectDomains?: string[];
                resourceDomains?: string[];
                resource_domains?: string[];
                connect_domains?: string[];
                frameDomains?: string[];
                frame_domains?: string[];
                baseUriDomains?: string[];
                base_uri_domains?: string[];
            };
        };
    };
}

export interface McpAppInfo {
    serverConfig: McpServerConfig;
    usedToolName?: string;
    toolResult: McpAppResult;
    uiResource?: McpAppUiResource | null;
}

export interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, any>;
    server: McpServerConfig;
    serverName: string;
    toolName: string;
    appResourceUri?: string;
}

export type McpApprovalDecision = "once" | "always" | "deny";

export interface McpApprovalRequest {
    server: McpServerConfig;
    tool: string;
    args: Record<string, any>;
    canRemember: boolean;
}

export interface McpApprovalHandler {
    request: (req: McpApprovalRequest) => Promise<McpApprovalDecision>;
    remember?: (server: McpServerConfig, tool: string) => Promise<void> | void;
}

export interface McpExecuteOptions {
    skipApproval?: boolean;
    approvalHandler?: McpApprovalHandler;
}

export interface McpToolExecutionResult {
    result?: string;
    error?: string;
    mcpApp?: McpAppInfo;
}

export interface McpToolset {
    tools: McpToolDefinition[];
    has: (name: string) => boolean;
    execute: (name: string, args: Record<string, any>) => Promise<McpToolExecutionResult>;
    cleanup: () => Promise<void>;
}

export const MCP_SERVERS_FILE = "mcp-servers.json";
const CLIENT_NAME = "siyuan-virtual-tree";
const CLIENT_VERSION = "1.0.0";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_LEGACY_VERSIONS = new Set([
    LEGACY_PROTOCOL_VERSION,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
]);
const MCP_APPS_CLIENT_CAPABILITIES = {
    extensions: {
        "io.modelcontextprotocol/ui": {
            mimeTypes: ["text/html;profile=mcp-app"],
        },
    },
};

// ---------------------------------------------------------------- 配置存储

function sanitizeId(raw: any): string {
    const s = String(raw ?? "").trim();
    return /^[a-zA-Z0-9_-]{1,80}$/.test(s) ? s : "";
}

export function newMcpServerId(): string {
    return `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function sanitizeStringRecord(raw: any, maxEntries = 80): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    let n = 0;
    for (const [k, v] of Object.entries(raw)) {
        if (n >= maxEntries) break;
        const key = String(k || "").trim();
        if (!key || v === null || v === undefined) continue;
        out[key] = String(v);
        n++;
    }
    return out;
}

export function normalizeMcpServer(raw: any): McpServerConfig | null {
    if (!raw || typeof raw !== "object") return null;
    const name = String(raw.name ?? "").trim().slice(0, 80);
    if (!name) return null;
    let transport: McpTransport;
    if (raw.transport === "stdio") transport = "stdio";
    else if (raw.transport === "http") transport = "http";
    else transport = raw.command && !raw.url ? "stdio" : "http";
    const url = String(raw.url ?? "").trim().slice(0, 2000);
    const command = String(raw.command ?? "").trim().slice(0, 1000);
    if (transport === "http" && !url) return null;
    if (transport === "stdio" && !command) return null;
    const args = Array.isArray(raw.args)
        ? raw.args.map((x: any) => String(x)).filter((x: string) => x.length > 0).slice(0, 80)
        : [];
    const allowedTools = Array.isArray(raw.allowedTools)
        ? Array.from(new Set(raw.allowedTools.map((x: any) => String(x || "").trim()).filter(Boolean))).slice(0, 200)
        : [];
    const toolHints = Array.isArray(raw.toolHints)
        ? Array.from(new Set(raw.toolHints.map((x: any) => String(x || "").trim()).filter(Boolean))).slice(0, 60)
        : [];
    return {
        id: sanitizeId(raw.id) || newMcpServerId(),
        name,
        transport,
        url: transport === "http" ? url : undefined,
        headers: transport === "http" ? sanitizeStringRecord(raw.headers) : undefined,
        command: transport === "stdio" ? command : undefined,
        args: transport === "stdio" ? args : undefined,
        env: transport === "stdio" ? sanitizeStringRecord(raw.env) : undefined,
        framing: transport === "stdio" ? (raw.framing === "content-length" ? "content-length" : "newline") : undefined,
        cwd: transport === "stdio" ? (String(raw.cwd ?? "").trim().slice(0, 1000) || undefined) : undefined,
        enabled: raw.enabled !== false,
        autoApprove: raw.autoApprove === true,
        allowedTools,
        toolHints,
        updatedAt: Number(raw.updatedAt) || undefined,
    } as McpServerConfig;
}

export function sanitizeMcpServers(raw: any): McpServerConfig[] {
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.servers) ? raw.servers : [];
    const out: McpServerConfig[] = [];
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const item of list.slice(0, 50)) {
        const server = normalizeMcpServer(item);
        if (!server) continue;
        if (ids.has(server.id)) server.id = newMcpServerId();
        if (names.has(server.name.toLowerCase())) {
            let n = 2;
            while (names.has(`${server.name} (${n})`.toLowerCase())) n++;
            server.name = `${server.name} (${n})`;
        }
        ids.add(server.id);
        names.add(server.name.toLowerCase());
        out.push(server);
    }
    return out;
}

export async function loadMcpServers(): Promise<McpServerConfig[]> {
    try {
        const data = await loadLocalStateJson<any>(MCP_SERVERS_FILE);
        return sanitizeMcpServers(data);
    } catch (e) {
        console.warn("[mcp] 读取服务器配置失败", e);
        return [];
    }
}

export async function saveMcpServers(servers: McpServerConfig[]): Promise<McpServerConfig[]> {
    const clean = sanitizeMcpServers(servers);
    await saveLocalStateJson(MCP_SERVERS_FILE, {version: 1, servers: clean});
    clearMcpToolsCache();
    return clean;
}

export async function rememberMcpToolApproval(server: McpServerConfig, tool: string): Promise<void> {
    const servers = await loadMcpServers();
    const target = servers.find(s => s.id === server.id);
    if (!target) return;
    target.allowedTools = Array.from(new Set([...(target.allowedTools || []), tool]));
    target.updatedAt = Date.now();
    await saveMcpServers(servers);
}

export function serverConnectionKey(server: McpServerConfig): string {
    if (server.transport === "stdio") {
        return `stdio:${server.id}:${server.command}:${JSON.stringify(server.args || [])}:${server.framing || "newline"}:${JSON.stringify(server.env || {})}:${server.cwd || ""}`;
    }
    return `http:${server.id}:${server.url}:${JSON.stringify(server.headers || {})}`;
}

export function serverDisplayName(server: McpServerConfig): string {
    return server.name || server.url || server.command || server.id;
}

export function validateMcpServer(server: Partial<McpServerConfig>): string | null {
    if (!String(server.name ?? "").trim()) return "请填写服务器名称";
    const transport = server.transport || "http";
    if (transport === "http") {
        const url = String(server.url ?? "").trim();
        if (!url) return "请填写 Streamable HTTP 地址";
        if (!/^https?:\/\//i.test(url)) return "HTTP 地址需以 http:// 或 https:// 开头";
    } else {
        if (!String(server.command ?? "").trim()) return "请填写 stdio 启动命令";
        if (!getNativeRequire()) return "当前环境无法启动本地进程（仅桌面端支持 stdio）";
    }
    return null;
}

// ---------------------------------------------------------------- 审批

let globalApprovalHandler: McpApprovalHandler | undefined;
let approvalQueue: Promise<void> = Promise.resolve();

export function setMcpApprovalHandler(handler: McpApprovalHandler | undefined): void {
    globalApprovalHandler = handler;
}

export async function requireMcpApproval(
    server: McpServerConfig,
    tool: string,
    args: Record<string, any>,
    overrideHandler?: McpApprovalHandler,
): Promise<void> {
    if (server.autoApprove || (server.allowedTools || []).includes(tool)) return;
    const run = async () => {
        const handler = overrideHandler || globalApprovalHandler;
        if (!handler) throw new Error("MCP 工具审批不可用：请在 AI 对话、工作流或管理面板中调用");
        const decision = await handler.request({server, tool, args, canRemember: true});
        if (decision === "deny") throw new Error(`用户拒绝了 MCP 工具调用：${tool}`);
        if (decision === "always") {
            if (handler.remember) await handler.remember(server, tool);
            else await rememberMcpToolApproval(server, tool);
        }
    };
    const result = approvalQueue.then(run);
    approvalQueue = result.catch(() => undefined);
    return result;
}

// ---------------------------------------------------------------- 命令行解析

export interface CommandToken {
    value: string;
    quoted: boolean;
}

export function tokenizeCommandLine(line: string): CommandToken[] {
    const tokens: CommandToken[] = [];
    let current = "";
    let quoted = false;
    let quote: string | null = null;
    let inToken = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === quote && line[i + 1] === quote) {
                current += ch;
                i++;
            } else if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            quoted = true;
            inToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push({value: current, quoted});
                current = "";
                quoted = false;
                inToken = false;
            }
            continue;
        }
        current += ch;
        inToken = true;
    }
    if (inToken) tokens.push({value: current, quoted});
    return tokens;
}

export function splitCommandLine(line: string): string[] {
    return tokenizeCommandLine(line).map(t => t.value);
}

function fileExists(path: string): boolean {
    try {
        const req = getNativeRequire();
        if (!req) return false;
        return !!req("fs")?.existsSync?.(path);
    } catch {
        return false;
    }
}

export function normalizeSpawnCommand(command: string, args: string[]): {command: string; args: string[]} {
    const tokens = tokenizeCommandLine(String(command || "").trim());
    if (tokens.length === 0) return {command: "", args};
    if (tokens.length === 1) return {command: tokens[0].value, args};
    const first = tokens[0];
    const binaryExt = /\.(exe|cmd|bat|com)$/i;
    const pathLike = /^([a-zA-Z]:[\\/]|[\\/]|\.{1,2}[\\/]|~[\\/])/;
    let count = 1;
    if (!first.quoted && pathLike.test(first.value) && !binaryExt.test(first.value)) {
        let joined = first.value;
        for (let i = 1; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok.quoted || tok.value.startsWith("-")) break;
            joined += " " + tok.value;
            if (binaryExt.test(tok.value) || fileExists(joined)) {
                count = i + 1;
                break;
            }
        }
    }
    return {
        command: tokens.slice(0, count).map(t => t.value).join(" "),
        args: [...tokens.slice(count).map(t => t.value), ...args],
    };
}

// ---------------------------------------------------------------- JSON-RPC 类型

interface JsonRpcResponse {
    jsonrpc?: string;
    id?: number | string | null;
    result?: any;
    error?: {code?: number; message?: string; data?: any};
    method?: string;
    params?: any;
}

interface McpClient {
    initialize(): Promise<any>;
    listTools(): Promise<McpToolInfo[]>;
    getToolsCacheTtlMs(): number | null;
    callToolRaw(toolName: string, args?: Record<string, any>, options?: McpExecuteOptions): Promise<McpToolCallResult>;
    readResource(uri: string): Promise<McpAppUiResource | null>;
    close(): Promise<void>;
}

function decodeBody(body: ArrayBuffer, contentType = ""): string {
    return new TextDecoder("utf-8").decode(new Uint8Array(body));
}

function mcpError(message: string, status?: number): Error & {status?: number} {
    const err = new Error(message) as Error & {status?: number};
    if (status !== undefined) err.status = status;
    return err;
}

function isFallbackStatus(status?: number): boolean {
    return status === 400 || status === 404 || status === 405 || status === 406;
}

function shouldFallbackToLegacy(error: any): boolean {
    const status = typeof error?.status === "number" ? error.status : undefined;
    if (status === 400 || status === 404 || status === 405 || status === 406) return true;
    if (status === 401 || status === 403 || (status !== undefined && status >= 500)) return false;
    const message = String(error?.message || error || "");
    return message.includes("-32601") || message.includes("-32022") || /Unsupported protocol version/i.test(message);
}

function withModernMeta(params: Record<string, any> = {}): Record<string, any> {
    const existing = params._meta && typeof params._meta === "object" ? params._meta : {};
    return {
        ...params,
        _meta: {
            ...existing,
            "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {name: CLIENT_NAME, version: CLIENT_VERSION},
            "io.modelcontextprotocol/clientCapabilities": {},
        },
    };
}

function modernRequestName(method: string, params?: Record<string, any>): string | null {
    if (method === "tools/call" || method === "prompts/get") return typeof params?.name === "string" ? params.name : null;
    if (method === "resources/read") return typeof params?.uri === "string" ? params.uri : null;
    return null;
}

function mapToolCallToAppResult(result: McpToolCallResult | undefined | null): McpAppResult {
    return {
        content: (result?.content || []).map(c => ({
            type: c.type,
            text: c.text,
            data: c.data,
            mimeType: c.mimeType,
            uri: c.uri,
            name: c.name,
            resource: c.resource,
        })),
        isError: result?.isError,
        structuredContent: result?.structuredContent,
        _meta: result?._meta,
    };
}

function mapResourceReadResult(result: any): McpAppUiResource | null {
    if (result?.contents && result.contents.length > 0) {
        const content = result.contents[0];
        return {
            uri: content.uri,
            mimeType: content.mimeType || "text/html",
            text: content.text,
            blob: content.blob,
            _meta: content._meta,
        };
    }
    return null;
}

// ---------------------------------------------------------------- Streamable HTTP 客户端

class HttpMcpClient implements McpClient {
    private sessionId: string | null = null;
    private requestId = 0;
    private initialized = false;
    private cachedInitResult: any = null;
    private protocolEra: "modern" | "legacy" | null = null;
    private negotiatedProtocolVersion: string | null = null;
    private toolsCacheTtlMs: number | null = null;

    constructor(private config: McpServerConfig) {
        if (!config.url) throw new Error(`MCP 服务器「${config.name}」缺少地址`);
    }

    private async sendRequest(method: string, params?: Record<string, any>, allowSessionRetry = true): Promise<any> {
        const modern = this.protocolEra === "modern" || method === "server/discover";
        const requestParams = modern ? withModernMeta(params || {}) : params;
        const request = {jsonrpc: "2.0", id: ++this.requestId, method, params: requestParams};
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            ...(this.config.headers || {}),
        };
        if (modern) {
            headers["MCP-Protocol-Version"] = MODERN_PROTOCOL_VERSION;
            headers["Mcp-Method"] = method;
            const name = modernRequestName(method, requestParams);
            if (name) headers["Mcp-Name"] = name;
        } else if (this.negotiatedProtocolVersion && method !== "initialize") {
            headers["MCP-Protocol-Version"] = this.negotiatedProtocolVersion;
        }
        if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
        try {
            const response = await httpRequest(this.config.url!, {
                method: "POST",
                headers,
                body: JSON.stringify(request),
                timeoutMs: 35000,
            });
            const newSessionId = response.headers["mcp-session-id"];
            if (newSessionId) this.sessionId = newSessionId;
            const contentType = response.headers["content-type"] || response.contentType || "";
            const text = decodeBody(response.bytes, contentType);
            if (response.status < 200 || response.status >= 300) {
                let detail = text.trim().slice(0, 400);
                try {
                    const parsed = JSON.parse(text);
                    if (parsed?.error?.message) detail = parsed.error.message;
                } catch { /* 保留文本 */ }
                throw mcpError(`MCP HTTP ${response.status}${detail ? `: ${detail}` : ""}`, response.status);
            }
            if (contentType.includes("text/event-stream")) {
                return this.parseSSEResponse(text, request.id, modern);
            }
            if (!text.trim()) return undefined;
            let jsonResponse: JsonRpcResponse | JsonRpcResponse[];
            try {
                jsonResponse = JSON.parse(text);
            } catch {
                throw mcpError("MCP 服务器返回了无效 JSON", response.status);
            }
            const message = Array.isArray(jsonResponse)
                ? jsonResponse.find(m => m.id === request.id) || jsonResponse[0]
                : jsonResponse;
            if (message?.error) throw mcpError(`MCP Error ${message.error.code ?? ""}: ${message.error.message || "未知错误"}`);
            return this.unwrapResult(message?.result, modern);
        } catch (error: any) {
            const status = typeof error?.status === "number" ? error.status : undefined;
            if (allowSessionRetry && this.protocolEra === "legacy" && this.sessionId && status === 404 && method !== "initialize") {
                this.sessionId = null;
                this.initialized = false;
                await this.initializeLegacy();
                return this.sendRequest(method, params, false);
            }
            if (error instanceof Error && !error.message.startsWith("MCP ")) {
                throw mcpError(`MCP 请求失败：${error.message}`, status);
            }
            throw error;
        }
    }

    private unwrapResult(result: any, modern: boolean): any {
        if (!modern || !result || typeof result !== "object") return result;
        if (result.resultType !== "complete") {
            const label = typeof result.resultType === "string" ? result.resultType : result.resultType === undefined ? "missing" : "invalid";
            throw mcpError(`不支持的 MCP 结果类型：${label}`);
        }
        return result;
    }

    private parseSSEResponse(sseText: string, expectedId: number, modern: boolean): any {
        for (const event of sseText.split(/\r?\n\r?\n/)) {
            const data = event
                .split(/\r?\n/)
                .filter(line => line.startsWith("data:"))
                .map(line => line.slice(5).replace(/^ /, ""))
                .join("\n");
            if (!data) continue;
            let jsonResponse: JsonRpcResponse;
            try {
                jsonResponse = JSON.parse(data);
            } catch {
                continue;
            }
            if (jsonResponse.id !== expectedId) continue;
            if (jsonResponse.error) {
                throw mcpError(`MCP Error ${jsonResponse.error.code ?? ""}: ${jsonResponse.error.message || "未知错误"}`);
            }
            return this.unwrapResult(jsonResponse.result, modern);
        }
        throw mcpError("SSE 响应中没有找到匹配的 JSON-RPC 结果");
    }

    async initialize(): Promise<any> {
        if (this.initialized && this.cachedInitResult) return this.cachedInitResult;
        this.protocolEra = "modern";
        this.negotiatedProtocolVersion = MODERN_PROTOCOL_VERSION;
        try {
            const discover = await this.sendRequest("server/discover", {});
            if (!Array.isArray(discover?.supportedVersions) || !discover.supportedVersions.includes(MODERN_PROTOCOL_VERSION)) {
                throw mcpError("服务器不支持现代协议版本");
            }
            const result = {
                protocolVersion: MODERN_PROTOCOL_VERSION,
                capabilities: discover.capabilities || {},
                serverInfo: discover._meta?.["io.modelcontextprotocol/serverInfo"] || {name: this.config.name, version: "unknown"},
            };
            this.initialized = true;
            this.cachedInitResult = result;
            return result;
        } catch (error) {
            if (!shouldFallbackToLegacy(error)) throw error;
        }
        return this.initializeLegacy();
    }

    private async initializeLegacy(): Promise<any> {
        this.protocolEra = "legacy";
        this.negotiatedProtocolVersion = LEGACY_PROTOCOL_VERSION;
        const result = await this.sendRequest("initialize", {
            protocolVersion: LEGACY_PROTOCOL_VERSION,
            capabilities: MCP_APPS_CLIENT_CAPABILITIES,
            clientInfo: {name: CLIENT_NAME, version: CLIENT_VERSION},
        });
        if (!result || typeof result !== "object") throw mcpError("MCP initialize 返回为空");
        if (result.protocolVersion && !SUPPORTED_LEGACY_VERSIONS.has(result.protocolVersion)) {
            throw mcpError(`MCP 服务器协商了不支持的协议版本：${result.protocolVersion}`);
        }
        this.negotiatedProtocolVersion = result.protocolVersion || LEGACY_PROTOCOL_VERSION;
        await this.sendNotification("notifications/initialized");
        this.initialized = true;
        this.cachedInitResult = result;
        return result;
    }

    private async sendNotification(method: string, params?: Record<string, any>): Promise<void> {
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            ...(this.config.headers || {}),
        };
        if (this.negotiatedProtocolVersion) headers["MCP-Protocol-Version"] = this.negotiatedProtocolVersion;
        if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
        try {
            await httpRequest(this.config.url!, {
                method: "POST",
                headers,
                body: JSON.stringify({jsonrpc: "2.0", method, params}),
                timeoutMs: 15000,
            });
        } catch {
            /* 通知无需响应，忽略错误 */
        }
    }

    async listTools(): Promise<McpToolInfo[]> {
        if (!this.initialized) await this.initialize();
        const all: McpToolInfo[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
            const result = await this.sendRequest("tools/list", cursor ? {cursor} : undefined);
            if (this.protocolEra === "modern") this.toolsCacheTtlMs = Math.max(0, Number(result?.ttlMs) || 0);
            if (Array.isArray(result?.tools)) all.push(...result.tools);
            cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
            if (!cursor) break;
        }
        return all;
    }

    getToolsCacheTtlMs(): number | null {
        return this.toolsCacheTtlMs;
    }

    async callToolRaw(toolName: string, args?: Record<string, any>, options?: McpExecuteOptions): Promise<McpToolCallResult> {
        if (!options?.skipApproval) await requireMcpApproval(this.config, toolName, args || {}, options?.approvalHandler);
        if (!this.initialized) await this.initialize();
        return (await this.sendRequest("tools/call", {name: toolName, arguments: args || {}})) || {};
    }

    async readResource(uri: string): Promise<McpAppUiResource | null> {
        if (!this.initialized) await this.initialize();
        try {
            const result = await this.sendRequest("resources/read", {uri});
            return mapResourceReadResult(result);
        } catch (e) {
            console.warn(`[mcp] 读取资源失败 ${uri}`, e);
            return null;
        }
    }

    async close(): Promise<void> {
        if (this.sessionId) {
            try {
                const headers: Record<string, string> = {...(this.config.headers || {}), "Mcp-Session-Id": this.sessionId};
                await httpRequest(this.config.url!, {method: "DELETE", headers, timeoutMs: 8000});
            } catch { /* 忽略关闭错误 */ }
            this.sessionId = null;
        }
        this.initialized = false;
        this.cachedInitResult = null;
        this.protocolEra = null;
        this.negotiatedProtocolVersion = null;
        this.toolsCacheTtlMs = null;
    }
}

// ---------------------------------------------------------------- stdio 客户端

class StdioMcpClient implements McpClient {
    private proc: any = null;
    private nextId = 1;
    private pending = new Map<number, {resolve: (v: any) => void; reject: (e: Error) => void; timer: any}>();
    private readBuffer: any = null;
    private BufferCtor: any = null;
    private initialized = false;
    private stderrLog: string[] = [];
    private processFailure: Error | null = null;
    private protocolEra: "modern" | "legacy" | null = null;
    private cachedInitResult: any = null;
    private toolsCacheTtlMs: number | null = null;

    constructor(private config: McpServerConfig) {
        if (!config.command) throw new Error(`MCP 服务器「${config.name}」缺少启动命令`);
        const req = getNativeRequire();
        if (!req) throw new Error("stdio MCP 仅支持桌面端（缺少 Node 进程能力）");
        this.BufferCtor = req("buffer")?.Buffer;
        if (!this.BufferCtor) throw new Error("无法加载 Buffer 模块");
        this.readBuffer = this.BufferCtor.alloc(0);
    }

    private get framing(): McpFraming {
        return this.config.framing === "content-length" ? "content-length" : "newline";
    }

    private startProcess(): void {
        const req = getNativeRequire();
        if (!req) throw new Error("stdio MCP 仅支持桌面端");
        const cp = req("child_process");
        if (!cp?.spawn) throw new Error("无法加载 child_process 模块");
        this.processFailure = null;
        this.stderrLog = [];
        this.readBuffer = this.BufferCtor.alloc(0);
        const {command, args} = normalizeSpawnCommand(this.config.command || "", this.config.args || []);
        if (!command) throw new Error("stdio MCP 启动命令为空");
        const env = {...(typeof process !== "undefined" ? process.env : {}), ...(this.config.env || {})};
        try {
            this.proc = cp.spawn(command, args, {
                stdio: ["pipe", "pipe", "pipe"],
                shell: false,
                env,
                cwd: this.config.cwd || undefined,
                windowsHide: true,
            });
        } catch (e: any) {
            throw new Error(`启动 MCP 进程失败：${e?.message || e}`);
        }
        const proc = this.proc;
        proc.stdout?.on("data", (data: any) => {
            if (this.proc === proc) this.handleData(data);
        });
        proc.stderr?.on("data", (data: any) => {
            if (this.proc !== proc) return;
            const msg = String(data).trim();
            if (msg) {
                this.stderrLog.push(msg);
                if (this.stderrLog.length > 20) this.stderrLog.shift();
            }
        });
        proc.stdin?.on("error", () => { /* 进程关闭时忽略 */ });
        proc.on("error", (err: any) => {
            if (this.proc !== proc) return;
            this.initialized = false;
            this.processFailure = new Error(`MCP 进程错误：${err?.message || err}`);
            this.rejectAll(this.processFailure);
        });
        proc.on("close", (code: number | null) => {
            if (this.proc !== proc) return;
            this.initialized = false;
            const stderrMsg = this.stderrLog.join("\n");
            this.processFailure = this.processFailure || new Error(`MCP 进程已退出 (code=${code})${stderrMsg ? `：${stderrMsg}` : ""}`);
            this.rejectAll(this.processFailure);
        });
    }

    private rejectAll(err: Error): void {
        for (const [, h] of this.pending) {
            clearTimeout(h.timer);
            h.reject(err);
        }
        this.pending.clear();
    }

    private serializeMessage(message: any): string {
        const json = JSON.stringify(message);
        if (this.framing === "newline") return json + "\n";
        const length = this.BufferCtor.byteLength(json, "utf8");
        return `Content-Length: ${length}\r\n\r\n${json}`;
    }

    private writeToStdin(data: string): void {
        const stdin = this.proc?.stdin;
        if (!stdin || stdin.destroyed) return;
        try {
            stdin.write(data);
        } catch { /* 进程可能正在关闭 */ }
    }

    private sendRequest(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<any> {
        return new Promise((resolve, reject) => {
            if (this.processFailure) {
                reject(this.processFailure);
                return;
            }
            if (!this.proc || this.proc.killed) {
                reject(new Error("MCP 进程未运行"));
                return;
            }
            const id = this.nextId++;
            const modern = this.protocolEra === "modern" || method === "server/discover";
            const request = {jsonrpc: "2.0", id, method, params: modern ? withModernMeta(params || {}) : params};
            const effectiveTimeout = timeoutMs ?? (method === "initialize" ? 60000 : 30000);
            const timer = setTimeout(() => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                const stderrMsg = this.stderrLog.join("\n");
                reject(new Error(`MCP 请求超时：${method}${stderrMsg ? `（${stderrMsg.slice(0, 400)}）` : ""}`));
            }, effectiveTimeout);
            this.pending.set(id, {
                resolve: (value: any) => {
                    clearTimeout(timer);
                    if (modern) {
                        if (!value || typeof value !== "object" || value.resultType !== "complete") {
                            const label = typeof value?.resultType === "string" ? value.resultType : value?.resultType === undefined ? "missing" : "invalid";
                            reject(new Error(`不支持的 MCP 结果类型：${label}`));
                            return;
                        }
                    }
                    resolve(value);
                },
                reject: (reason: Error) => {
                    clearTimeout(timer);
                    reject(reason);
                },
                timer,
            });
            this.writeToStdin(this.serializeMessage(request));
        });
    }

    private sendNotification(method: string, params?: Record<string, any>): void {
        if (!this.proc || this.proc.killed) return;
        this.writeToStdin(this.serializeMessage({jsonrpc: "2.0", method, ...(params ? {params} : {})}));
    }

    private handleData(data: any): void {
        try {
            this.readBuffer = this.BufferCtor.concat([this.readBuffer, this.BufferCtor.isBuffer(data) ? data : this.BufferCtor.from(data)]);
        } catch {
            this.readBuffer = this.BufferCtor.concat([this.readBuffer, this.BufferCtor.from(String(data))]);
        }
        if (this.framing === "newline") this.parseNewlineDelimited();
        else this.parseContentLength();
    }

    private parseNewlineDelimited(): void {
        while (true) {
            const idx = this.readBuffer.indexOf(0x0a);
            if (idx === -1) break;
            const line = this.readBuffer.subarray(0, idx).toString("utf8").trim();
            this.readBuffer = this.readBuffer.subarray(idx + 1);
            if (!line) continue;
            try {
                this.dispatchMessage(JSON.parse(line));
            } catch { /* 跳过不可解析的行 */ }
        }
    }

    private parseContentLength(): void {
        while (true) {
            const separator = "\r\n\r\n";
            const sepIdx = this.readBuffer.indexOf(separator);
            if (sepIdx === -1) break;
            const header = this.readBuffer.subarray(0, sepIdx).toString("utf8");
            const match = header.match(/Content-Length:\s*(\d+)/i);
            if (!match) {
                this.readBuffer = this.readBuffer.subarray(sepIdx + separator.length);
                continue;
            }
            const length = parseInt(match[1], 10);
            const bodyStart = sepIdx + separator.length;
            if (this.readBuffer.length < bodyStart + length) break;
            const body = this.readBuffer.subarray(bodyStart, bodyStart + length).toString("utf8");
            this.readBuffer = this.readBuffer.subarray(bodyStart + length);
            try {
                this.dispatchMessage(JSON.parse(body));
            } catch { /* 跳过不可解析的消息 */ }
        }
    }

    private dispatchMessage(message: JsonRpcResponse): void {
        if (message?.id != null && this.pending.has(Number(message.id))) {
            const handler = this.pending.get(Number(message.id))!;
            this.pending.delete(Number(message.id));
            if (message.error) handler.reject(new Error(`MCP 错误 (${message.error.code ?? ""}): ${message.error.message || "未知错误"}`));
            else handler.resolve(message.result);
        }
    }

    async initialize(): Promise<any> {
        if (this.initialized && this.cachedInitResult) return this.cachedInitResult;
        try {
            return await this.initializeSession();
        } catch (e) {
            await this.close().catch(() => undefined);
            throw e;
        }
    }

    private async initializeSession(): Promise<any> {
        this.startProcess();
        this.protocolEra = "modern";
        try {
            const discover = await this.sendRequest("server/discover", {}, 5000);
            if (Array.isArray(discover?.supportedVersions) && discover.supportedVersions.includes(MODERN_PROTOCOL_VERSION)) {
                const result = {
                    protocolVersion: MODERN_PROTOCOL_VERSION,
                    capabilities: discover.capabilities || {},
                    serverInfo: discover._meta?.["io.modelcontextprotocol/serverInfo"] || {name: this.config.name, version: "unknown"},
                };
                this.initialized = true;
                this.cachedInitResult = result;
                return result;
            }
        } catch (e) {
            if (this.processFailure) throw this.processFailure;
        }
        this.protocolEra = "legacy";
        const result = await this.sendRequest("initialize", {
            protocolVersion: LEGACY_PROTOCOL_VERSION,
            capabilities: MCP_APPS_CLIENT_CAPABILITIES,
            clientInfo: {name: CLIENT_NAME, version: CLIENT_VERSION},
        }, 60000);
        if (!result || typeof result !== "object") throw new Error("MCP initialize 返回为空");
        if (result.protocolVersion && !SUPPORTED_LEGACY_VERSIONS.has(result.protocolVersion)) {
            throw new Error(`MCP 服务器协商了不支持的协议版本：${result.protocolVersion}`);
        }
        this.sendNotification("notifications/initialized");
        this.initialized = true;
        this.cachedInitResult = result;
        return result;
    }

    async listTools(): Promise<McpToolInfo[]> {
        if (!this.initialized) await this.initialize();
        const all: McpToolInfo[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
            const result = await this.sendRequest("tools/list", cursor ? {cursor} : undefined);
            if (this.protocolEra === "modern") this.toolsCacheTtlMs = Math.max(0, Number(result?.ttlMs) || 0);
            if (Array.isArray(result?.tools)) all.push(...result.tools);
            cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
            if (!cursor) break;
        }
        return all;
    }

    getToolsCacheTtlMs(): number | null {
        return this.toolsCacheTtlMs;
    }

    async callToolRaw(toolName: string, args?: Record<string, any>, options?: McpExecuteOptions): Promise<McpToolCallResult> {
        if (!options?.skipApproval) await requireMcpApproval(this.config, toolName, args || {}, options?.approvalHandler);
        if (!this.initialized) await this.initialize();
        return (await this.sendRequest("tools/call", {name: toolName, arguments: args || {}})) || {};
    }

    async readResource(uri: string): Promise<McpAppUiResource | null> {
        if (!this.initialized) await this.initialize();
        try {
            return mapResourceReadResult(await this.sendRequest("resources/read", {uri}));
        } catch (e) {
            console.warn(`[mcp] 读取资源失败 ${uri}`, e);
            return null;
        }
    }

    async close(): Promise<void> {
        this.initialized = false;
        this.cachedInitResult = null;
        this.protocolEra = null;
        this.toolsCacheTtlMs = null;
        const proc = this.proc;
        this.proc = null;
        this.processFailure = null;
        this.rejectAll(new Error("MCP 客户端已停止"));
        if (!proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null) return;
        await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                try { proc.kill("SIGKILL"); } catch { /* 忽略 */ }
                finish();
            }, 2500);
            try { proc.once("close", finish); } catch { /* 忽略 */ }
            try { proc.kill("SIGTERM"); } catch { finish(); }
        });
    }
}

function createMcpClient(config: McpServerConfig): McpClient {
    const transport = config.transport || (config.command && !config.url ? "stdio" : "http");
    if (transport === "stdio") return new StdioMcpClient(config);
    return new HttpMcpClient(config);
}

// ---------------------------------------------------------------- 工具缓存与执行

const toolsCache = new Map<string, {expiresAt: number; tools: McpToolDefinition[]}>();
const DEFAULT_CACHE_TTL_MS = 60000;

function sanitizeMcpName(name: string): string {
    return String(name || "")
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "") || "tool";
}

export function getMcpAppResourceUri(meta?: McpToolInfo["_meta"]): string | undefined {
    const uri = meta?.ui?.resourceUri ?? meta?.["ui/resourceUri"];
    return typeof uri === "string" && uri.startsWith("ui://") ? uri : undefined;
}

function convertSchemaValue(prop: any): any {
    if (!prop || typeof prop !== "object") return {type: "string"};
    const out: any = {...prop};
    if (!out.type) out.type = "string";
    if (out.type === "array") {
        out.items = convertSchemaValue(out.items || {type: "string"});
    } else if (out.type === "object" && out.properties && typeof out.properties === "object") {
        const props: Record<string, any> = {};
        for (const [k, v] of Object.entries(out.properties)) props[k] = convertSchemaValue(v);
        out.properties = props;
    }
    return out;
}

function normalizeInputSchema(schema: any): Record<string, any> {
    if (!schema || typeof schema !== "object") return {type: "object", properties: {}};
    const properties: Record<string, any> = {};
    if (schema.properties && typeof schema.properties === "object") {
        for (const [k, v] of Object.entries(schema.properties)) properties[k] = convertSchemaValue(v);
    }
    const out: Record<string, any> = {type: "object", properties};
    if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required.map(String);
    if (Array.isArray(schema.anyOf)) out.anyOf = schema.anyOf;
    if (Array.isArray(schema.oneOf)) out.oneOf = schema.oneOf;
    if (schema.additionalProperties !== undefined) out.additionalProperties = schema.additionalProperties;
    return out;
}

function convertTool(tool: McpToolInfo, server: McpServerConfig, index: number): McpToolDefinition {
    return {
        name: `mcp_${sanitizeMcpName(server.name)}_${sanitizeMcpName(tool.name)}${index > 0 ? `_${index + 1}` : ""}`.slice(0, 64),
        description: String(tool.description || `MCP 工具：${tool.name}（${server.name}）`).slice(0, 2000),
        inputSchema: normalizeInputSchema(tool.inputSchema),
        server,
        serverName: server.name,
        toolName: tool.name,
        appResourceUri: getMcpAppResourceUri(tool._meta),
    };
}

export function clearMcpToolsCache(serverId?: string): void {
    if (!serverId) {
        toolsCache.clear();
        return;
    }
    for (const key of Array.from(toolsCache.keys())) {
        if (key.includes(`:${serverId}:`)) toolsCache.delete(key);
    }
}

async function fetchToolsFromServer(server: McpServerConfig): Promise<{tools: McpToolDefinition[]; ttlMs: number}> {
    const client = createMcpClient(server);
    try {
        await client.initialize();
        const rawTools = await client.listTools();
        const ttlMs = client.getToolsCacheTtlMs();
        await client.close().catch(() => undefined);
        const usedNames = new Set<string>();
        const defs: McpToolDefinition[] = [];
        rawTools.forEach((tool, idx) => {
            if (!tool?.name) return;
            let def = convertTool(tool, server, 0);
            if (usedNames.has(def.name)) def = convertTool(tool, server, idx);
            let suffix = 2;
            const base = def.name;
            while (usedNames.has(def.name)) {
                def = {...def, name: `${base.slice(0, 60)}_${suffix++}`};
            }
            usedNames.add(def.name);
            defs.push(def);
        });
        return {tools: defs, ttlMs: ttlMs ?? DEFAULT_CACHE_TTL_MS};
    } catch (e) {
        console.warn(`[mcp] 获取服务器「${server.name}」工具失败`, e);
        await client.close().catch(() => undefined);
        return {tools: [], ttlMs: 0};
    }
}

export async function fetchMcpTools(servers: McpServerConfig[], forceRefresh = false, timeoutMs = 12000): Promise<McpToolDefinition[]> {
    if (!servers || servers.length === 0) return [];
    const now = Date.now();
    const cached: McpToolDefinition[] = [];
    const pending: McpServerConfig[] = [];
    for (const server of servers) {
        if (server.enabled === false) continue;
        const key = serverConnectionKey(server);
        const hit = toolsCache.get(key);
        if (!forceRefresh && hit && now < hit.expiresAt) {
            // 使用最新服务器配置快照，避免审批/名称变化仍走旧对象
            cached.push(...hit.tools.map(t => ({...t, server})));
        } else {
            pending.push(server);
        }
    }
    const fetched = await Promise.all(pending.map(async (server) => {
        const result = await Promise.race([
            fetchToolsFromServer(server),
            new Promise<{tools: McpToolDefinition[]; ttlMs: number}>(resolve => {
                setTimeout(() => resolve({tools: [], ttlMs: 0}), Math.max(1000, timeoutMs));
            }),
        ]);
        if (result.tools.length > 0 || result.ttlMs > 0) {
            toolsCache.set(serverConnectionKey(server), {
                tools: result.tools,
                expiresAt: Date.now() + Math.max(1000, result.ttlMs || DEFAULT_CACHE_TTL_MS),
            });
        }
        return result.tools;
    }));
    return [...cached, ...fetched.flat()];
}

export async function listServerTools(server: McpServerConfig, forceRefresh = false): Promise<McpToolInfo[]> {
    if (!forceRefresh) {
        const hit = toolsCache.get(serverConnectionKey(server));
        if (hit && Date.now() < hit.expiresAt) {
            return hit.tools.map(t => ({name: t.toolName, description: t.description, inputSchema: t.inputSchema, _meta: t.appResourceUri ? {ui: {resourceUri: t.appResourceUri}} : undefined}));
        }
    }
    const client = createMcpClient(server);
    try {
        await client.initialize();
        return await client.listTools();
    } finally {
        await client.close().catch(() => undefined);
    }
}

export async function testMcpServer(server: McpServerConfig): Promise<{ok: boolean; tools: McpToolInfo[]; serverInfo?: any; error?: string}> {
    const client = createMcpClient(server);
    try {
        const init = await client.initialize();
        const tools = await client.listTools();
        return {ok: true, tools, serverInfo: init?.serverInfo};
    } catch (e: any) {
        return {ok: false, tools: [], error: String(e?.message || e || "连接失败")};
    } finally {
        await client.close().catch(() => undefined);
    }
}

function extractAppResourceUri(result: McpToolCallResult, fallback?: string): string | undefined {
    const fromMeta = result?._meta?.ui?.resourceUri ?? result?._meta?.["ui/resourceUri"];
    if (typeof fromMeta === "string" && fromMeta.startsWith("ui://")) return fromMeta;
    for (const item of result?.content || []) {
        if (item?.type === "resource" && item.resource?.uri?.startsWith("ui://")) return item.resource.uri;
        if (item?.resource?.uri?.startsWith("ui://")) return item.resource.uri;
    }
    if (fallback?.startsWith("ui://")) return fallback;
    return undefined;
}

function textFromResult(result: McpToolCallResult): string {
    return (result?.content || [])
        .filter(c => c?.type === "text" && typeof c.text === "string")
        .map(c => c.text as string)
        .join("\n");
}

async function runClientTool(
    client: McpClient,
    server: McpServerConfig,
    toolName: string,
    args: Record<string, any>,
    options: McpExecuteOptions | undefined,
    appResourceUri?: string,
): Promise<McpToolExecutionResult> {
    const raw = await client.callToolRaw(toolName, args, options);
    const appResult = mapToolCallToAppResult(raw);
    const text = textFromResult(raw);
    if (raw.isError) return {error: `MCP 工具执行失败：${text || "服务器返回错误"}`};
    const result: McpToolExecutionResult = {result: text};
    const uri = extractAppResourceUri(raw, appResourceUri);
    if (uri) {
        const uiResource = await client.readResource(uri);
        result.mcpApp = {
            serverConfig: server,
            usedToolName: toolName,
            toolResult: raw._meta?.ui?.resourceUri === uri || raw._meta?.["ui/resourceUri"] === uri
                ? appResult
                : {...appResult, _meta: {...(appResult._meta || {}), ui: {resourceUri: uri}}},
            uiResource,
        };
    }
    return result;
}

export async function executeMcpToolDirect(
    server: McpServerConfig,
    toolName: string,
    args: Record<string, any> = {},
    options?: McpExecuteOptions,
    appResourceUri?: string,
): Promise<McpToolExecutionResult> {
    const client = createMcpClient(server);
    try {
        await client.initialize();
        return await runClientTool(client, server, toolName, args, options, appResourceUri);
    } catch (e: any) {
        return {error: `MCP 工具执行失败：${String(e?.message || e)}`};
    } finally {
        await client.close().catch(() => undefined);
    }
}

export async function callMcpToolRawDirect(
    server: McpServerConfig,
    toolName: string,
    args: Record<string, any> = {},
    options?: McpExecuteOptions,
): Promise<McpToolCallResult> {
    const client = createMcpClient(server);
    try {
        await client.initialize();
        return await client.callToolRaw(toolName, args, options);
    } finally {
        await client.close().catch(() => undefined);
    }
}

export async function readMcpResource(server: McpServerConfig, uri: string): Promise<McpAppUiResource | null> {
    const client = createMcpClient(server);
    try {
        await client.initialize();
        return await client.readResource(uri);
    } catch (e) {
        console.warn(`[mcp] 读取资源失败 ${uri}`, e);
        return null;
    } finally {
        await client.close().catch(() => undefined);
    }
}

export async function createMcpToolset(servers: McpServerConfig[], options?: McpExecuteOptions): Promise<McpToolset | null> {
    const enabled = (servers || []).filter(s => s && s.enabled !== false);
    if (enabled.length === 0) return null;
    const tools = await fetchMcpTools(enabled);
    if (tools.length === 0) return null;
    const toolMap = new Map<string, McpToolDefinition>();
    tools.forEach(t => toolMap.set(t.name, t));
    const clientPool = new Map<string, McpClient>();
    const getClient = async (server: McpServerConfig): Promise<McpClient> => {
        const key = serverConnectionKey(server);
        let client = clientPool.get(key);
        if (!client) {
            client = createMcpClient(server);
            await client.initialize();
            clientPool.set(key, client);
        }
        return client;
    };
    return {
        tools,
        has: (name: string) => toolMap.has(name),
        execute: async (name: string, args: Record<string, any>): Promise<McpToolExecutionResult> => {
            const tool = toolMap.get(name);
            if (!tool) return {error: `未知的 MCP 工具：${name}`};
            try {
                const client = await getClient(tool.server);
                return await runClientTool(client, tool.server, tool.toolName, args || {}, options, tool.appResourceUri);
            } catch (e: any) {
                const key = serverConnectionKey(tool.server);
                const client = clientPool.get(key);
                if (client) {
                    await client.close().catch(() => undefined);
                    clientPool.delete(key);
                }
                return {error: `MCP 工具执行失败：${String(e?.message || e)}`};
            }
        },
        cleanup: async () => {
            await Promise.all(Array.from(clientPool.values()).map(c => c.close().catch(() => undefined)));
            clientPool.clear();
        },
    };
}

// ---------------------------------------------------------------- MCP Apps CSP 与资源准备

function safeOrigins(values: any): string[] {
    if (!Array.isArray(values)) return [];
    return values.filter(value =>
        typeof value === "string" &&
        (/^https:\/\/(?:\*\.)?[a-z0-9.-]+(?::\d+)?$/i.test(value) || /^wss?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(value)),
    );
}

export function buildMcpAppCsp(resource: McpAppUiResource, inferredResourceDomains: string[] = []): string {
    const declared = resource._meta?.ui?.csp;
    const assets = [...new Set([
        ...safeOrigins(declared?.resourceDomains ?? declared?.resource_domains),
        ...safeOrigins(inferredResourceDomains),
    ])];
    const connections = safeOrigins(declared?.connectDomains ?? declared?.connect_domains);
    const frames = safeOrigins(declared?.frameDomains ?? declared?.frame_domains);
    const bases = safeOrigins(declared?.baseUriDomains ?? declared?.base_uri_domains);
    const assetSources = ["'self'", "data:", "blob:", ...assets].join(" ");
    return [
        "default-src 'none'",
        `script-src 'unsafe-inline' 'unsafe-eval' ${assetSources}`,
        `style-src 'unsafe-inline' ${assetSources}`,
        `img-src ${assetSources}`,
        `font-src ${assetSources}`,
        `media-src ${assetSources}`,
        "worker-src 'self' blob:",
        `connect-src ${connections.length ? connections.join(" ") : "'none'"}`,
        `frame-src ${frames.length ? frames.join(" ") : "'none'"}`,
        `base-uri ${bases.length ? ["'self'", ...bases].join(" ") : "'self'"}`,
        "form-action 'none'",
    ].join("; ");
}

export function applyMcpAppCsp(html: string, resource: McpAppUiResource): string {
    const inferredOrigins: string[] = [];
    const externalAsset = /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["'](https:\/\/[^"']+)["'][^>]*>/gi;
    for (const match of String(html || "").matchAll(externalAsset)) {
        try {
            inferredOrigins.push(new URL(match[1]).origin);
        } catch { /* 保持拦截 */ }
    }
    let withoutCsp = String(html || "").replace(/<meta\b[\s\S]*?>/gi, tag => /content-security-policy/i.test(tag) ? "" : tag);
    withoutCsp = withoutCsp.replace(/&lt;meta\b[\s\S]*?&gt;/gi, tag => /content-security-policy/i.test(tag) ? "" : tag);
    const policy = buildMcpAppCsp(resource, inferredOrigins).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
    if (/<head\b[^>]*>/i.test(withoutCsp)) return withoutCsp.replace(/<head\b[^>]*>/i, match => `${match}${meta}`);
    return `<!doctype html><html><head>${meta}</head><body>${withoutCsp}</body></html>`;
}

async function downloadMcpAsset(url: string): Promise<string> {
    const response = await httpRequest(url, {method: "GET", timeoutMs: 20000});
    if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
    return decodeBody(response.bytes, response.contentType || "");
}

export async function inlineMcpAppAssets(html: string, loader: (url: string) => Promise<string> = downloadMcpAsset): Promise<string> {
    let out = String(html || "");
    const styles = [...out.matchAll(/<link\b([^>]*\brel\s*=\s*["']stylesheet["'][^>]*)>/gi)];
    for (const match of styles) {
        const href = match[1].match(/\bhref\s*=\s*["'](https:\/\/[^"']+)["']/i)?.[1];
        if (!href) continue;
        try {
            const css = await loader(href);
            out = out.replace(match[0], `<style data-mcp-app-source="${href.replace(/"/g, "&quot;")}">\n${css}\n</style>`);
        } catch (e) {
            console.warn(`[mcp] 内联样式失败 ${href}`, e);
        }
    }
    const scripts = [...out.matchAll(/<script\b([^>]*\bsrc\s*=\s*["'](https:\/\/[^"']+)["'][^>]*)>\s*<\/script>/gi)];
    for (const match of scripts) {
        const url = match[2];
        try {
            const javascript = (await loader(url)).replace(/<\/script/gi, "<\\/script");
            out = out.replace(match[0], `<script data-mcp-app-source="${url.replace(/"/g, "&quot;")}">\n${javascript}\n</script>`);
        } catch (e) {
            console.warn(`[mcp] 内联脚本失败 ${url}`, e);
        }
    }
    return out;
}

export async function prepareMcpAppHtml(html: string, resource: McpAppUiResource): Promise<string> {
    return applyMcpAppCsp(await inlineMcpAppAssets(html), resource);
}