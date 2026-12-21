// OpenAI 兼容 Chat Completions 客户端(llm-hub 的最小可用版)
// 支持普通与流式对话；模型配置由 api/model-hub.ts 提供。
import {httpRequest, httpStreamRequest} from "./http";
import {normalizeProxyBypass, normalizeProxyUrl, normalizeProxyTlsOptions} from "./http-proxy";
import {cliChatStream, isCliProtocol, type CliProtocol} from "./cli-provider";
import {makeAiUsage, type AiUsage} from "../utils/model-pricing";

export type AiProtocol = "openai" | "anthropic" | "gemini" | CliProtocol;

export interface AiConfig {
    baseUrl: string;
    apiKey: string;
    model: string;
    systemPrompt: string;
    /** 接口协议：openai=OpenAI 兼容 Chat Completions（默认），anthropic=Messages API，gemini=generateContent，claude-cli/codex-cli/antigravity-cli=本地 CLI 模型 */
    protocol?: AiProtocol | string;
    /** 本地 CLI 可执行文件/脚本绝对路径；留空自动从 PATH 与常见安装位置查找 */
    cliPath?: string;
    /** Codex CLI 推理强度：low / medium / high / xhigh */
    cliReasoningEffort?: string;
    /** 全局 HTTP(S) 代理 URL（桌面端生效，如 http://127.0.0.1:7890）；留空直连 */
    proxyUrl?: string;
    /** 逗号分隔的代理排除主机列表（如 api.openai.com, localhost） */
    proxyBypass?: string;
    /** 代理 TLS 自定义 CA 证书文件路径（PEM） */
    proxyCaPath?: string;
    /** 代理 TLS 客户端证书/私钥文件路径（PEM，需成对配置） */
    proxyClientCertPath?: string;
    proxyClientKeyPath?: string;
}

export function normalizeAiProtocol(raw: unknown): AiProtocol {
    const value = String(raw || "").trim().toLowerCase();
    if (value === "claude-cli" || value === "claude-code" || value === "claudecli") return "claude-cli";
    if (value === "codex-cli" || value === "codexcli" || value === "codex") return "codex-cli";
    if (value === "antigravity-cli" || value === "antigravity" || value === "gemini-cli" || value === "agy") return "antigravity-cli";
    if (value === "anthropic" || value === "claude" || value === "messages") return "anthropic";
    if (value === "gemini" || value === "google") return "gemini";
    return "openai";
}

export interface AiTextPart {
    type: "text";
    text: string;
}

export interface AiImagePart {
    type: "image_url";
    image_url: {url: string};
}

export type AiContentPart = AiTextPart | AiImagePart;

export interface AiToolCall {
    id: string;
    type: "function";
    function: {
        name: string;
        arguments: string;
    };
}

export interface AiToolDef {
    type: "function";
    function: {
        name: string;
        description: string;
        parameters: Record<string, any>;
    };
}

export interface AiMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string | AiContentPart[] | null;
    /** assistant 消息携带的工具调用 */
    tool_calls?: AiToolCall[];
    /** role=tool 时对应的调用 ID */
    tool_call_id?: string;
    name?: string;
}

export const DEFAULT_AI_CONFIG: AiConfig = {
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-4o-mini",
    systemPrompt: "你是思源笔记里的助手。回答简洁、准确；不确定时直接说明，不要编造。",
};

export function normalizeAiConfig(raw: any): AiConfig {
    const tls = normalizeProxyTlsOptions(raw || {});
    return {
        baseUrl: String(raw?.baseUrl || DEFAULT_AI_CONFIG.baseUrl).trim(),
        apiKey: String(raw?.apiKey || "").trim(),
        model: String(raw?.model || DEFAULT_AI_CONFIG.model).trim(),
        systemPrompt: typeof raw?.systemPrompt === "string" ? raw.systemPrompt : DEFAULT_AI_CONFIG.systemPrompt,
        protocol: normalizeAiProtocol(raw?.protocol),
        cliPath: String(raw?.cliPath || "").trim(),
        cliReasoningEffort: String(raw?.cliReasoningEffort || "low").trim() || "low",
        proxyUrl: normalizeProxyUrl(raw?.proxyUrl),
        proxyBypass: normalizeProxyBypass(raw?.proxyBypass),
        proxyCaPath: tls.proxyCaPath,
        proxyClientCertPath: tls.proxyClientCertPath,
        proxyClientKeyPath: tls.proxyClientKeyPath,
    };
}

/** 仅当配置了合法代理 URL 时才附带代理参数，避免无意义字段干扰请求选项。 */
function httpProxyOptions(cfg: AiConfig): {proxyUrl?: string; proxyBypass?: string; proxyCaPath?: string; proxyClientCertPath?: string; proxyClientKeyPath?: string} {
    const proxyUrl = normalizeProxyUrl(cfg.proxyUrl);
    if (!proxyUrl) return {};
    const tls = normalizeProxyTlsOptions(cfg);
    return {
        proxyUrl,
        proxyBypass: normalizeProxyBypass(cfg.proxyBypass),
        proxyCaPath: tls.proxyCaPath,
        proxyClientCertPath: tls.proxyClientCertPath,
        proxyClientKeyPath: tls.proxyClientKeyPath,
    };
}

function endpointOf(baseUrl: string): string {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (!base) throw new Error("请填写 API 地址");
    if (/\/chat\/completions$/i.test(base)) return base;
    return `${base}/chat/completions`;
}

function contentOf(json: any): string {
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
        return content.map((p: any) => typeof p?.text === "string" ? p.text : "").join("").trim();
    }
    return "";
}

export async function chatCompletion(
    cfg: AiConfig,
    messages: AiMessage[],
    options: {temperature?: number; maxTokens?: number} = {},
): Promise<string> {
    const protocol = normalizeAiProtocol(cfg.protocol);
    if (protocol !== "openai") {
        const result = await chatCompletionStreamDetailed(cfg, messages, {
            temperature: options.temperature,
            ...(options.maxTokens ? {maxTokens: options.maxTokens} : {}),
        });
        if (!result.content.trim()) throw new Error("接口没有返回 content");
        return result.content.trim();
    }
    const url = endpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const body = JSON.stringify({
        model: cfg.model,
        messages,
        temperature: options.temperature ?? 0.7,
        ...(options.maxTokens && options.maxTokens > 0 ? {max_tokens: Math.round(options.maxTokens)} : {}),
        stream: false,
    });
    const resp = await httpRequest(url, {method: "POST", headers, body, ...httpProxyOptions(cfg)});
    const text = new TextDecoder().decode(resp.bytes);
    let json: any = null;
    try {
        json = JSON.parse(text);
    } catch {
        // 非 JSON:交给下面统一报错
    }
    if (resp.status < 200 || resp.status >= 300) {
        const msg = json?.error?.message || json?.message || text.slice(0, 300) || `HTTP ${resp.status}`;
        throw new Error(`HTTP ${resp.status}: ${msg}`);
    }
    if (!json) throw new Error(`接口返回非 JSON: ${text.slice(0, 300)}`);
    const content = contentOf(json);
    if (!content) throw new Error("接口没有返回 content");
    return content;
}

export interface ChatStreamOptions {
    temperature?: number;
    /** 可选输出 token 上限（OpenAI max_tokens / Anthropic max_tokens / Gemini maxOutputTokens） */
    maxTokens?: number;
    signal?: AbortSignal;
    /** 每次收到新的文本增量时回调；full 为截至目前的完整文本。 */
    onDelta?: (delta: string, full: string) => void;
    /** OpenAI 兼容 function calling 工具定义 */
    tools?: AiToolDef[];
    toolChoice?: "auto" | "none" | "required";
    /** 启用提供商原生联网搜索（OpenAI/xAI Responses web_search、Anthropic web_search_20250305） */
    webSearch?: boolean;
}

export interface WebSearchSource {
    title: string;
    url: string;
}

export interface WebSearchCitation extends WebSearchSource {
    startIndex?: number;
    endIndex?: number;
    citedText?: string;
}

export type NativeWebSearchProvider = "openai-responses" | "xai-responses" | "anthropic";

export interface ChatStreamResult {
    content: string;
    toolCalls: AiToolCall[];
    finishReason: string;
    /** 本次请求的 Token 用量与估算费用（部分 CLI/兼容接口可能不返回） */
    usage?: AiUsage;
    /** 本次回答是否使用了提供商原生联网搜索 */
    webSearchUsed?: boolean;
    /** 提供商返回的原生联网搜索请求次数 */
    webSearchRequests?: number;
    /** 原生联网搜索引用的来源（已去重） */
    webSearchSources?: WebSearchSource[];
}

let nativeWebSearchOverrideForTest: NativeWebSearchProvider | null = null;

/** 测试用:覆盖官方域名识别,便于指向本地 mock 服务验证请求/流解析 */
export function setNativeWebSearchProviderOverrideForTest(kind: NativeWebSearchProvider | null): void {
    nativeWebSearchOverrideForTest = kind === "openai-responses" || kind === "xai-responses" || kind === "anthropic" ? kind : null;
}

function hostnameOfUrl(raw: string): string {
    try {
        return new URL(String(raw || "").trim()).hostname.toLowerCase();
    } catch {
        return "";
    }
}

/** 判断配置是否命中支持原生联网搜索的官方端点(兼容旧 provider 配置) */
export function resolveNativeWebSearchProvider(cfg: AiConfig): NativeWebSearchProvider | null {
    if (nativeWebSearchOverrideForTest) return nativeWebSearchOverrideForTest;
    const protocol = normalizeAiProtocol(cfg.protocol);
    const host = hostnameOfUrl(cfg.baseUrl);
    const model = String(cfg.model || "").toLowerCase();
    if (protocol === "openai") {
        if (host === "api.openai.com") {
            if (/dall-e|gpt-image/.test(model)) return null;
            return "openai-responses";
        }
        if (host === "api.x.ai") {
            if (/grok-imagine-(image|video)/.test(model)) return null;
            return "xai-responses";
        }
        return null;
    }
    if (protocol === "anthropic") {
        return host === "api.anthropic.com" ? "anthropic" : null;
    }
    return null;
}

export function isSafeWebSearchUrl(raw: string): boolean {
    try {
        const url = new URL(String(raw || "").trim());
        return url.protocol === "http:" || url.protocol === "https:";
    } catch {
        return false;
    }
}

export function dedupeWebSearchSources(sources: Array<Partial<WebSearchSource>>): WebSearchSource[] {
    const out: WebSearchSource[] = [];
    const seen = new Set<string>();
    for (const s of sources || []) {
        const url = String(s?.url || "").trim();
        if (!url || !isSafeWebSearchUrl(url)) continue;
        const key = url.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({title: String(s?.title || "").trim() || url, url});
    }
    return out;
}

/** 按 OpenAI annotation 的 end_index 在正文中插入 [〔n〕](url) 引用标记并返回来源列表 */
export function formatWebSearchCitations(
    content: string,
    citations: WebSearchCitation[],
): {content: string; sources: WebSearchSource[]} {
    const text = String(content || "");
    const sources = dedupeWebSearchSources(citations || []);
    const sourceNo = new Map<string, number>();
    sources.forEach((s, i) => sourceNo.set(s.url.toLowerCase(), i + 1));
    const usable = (citations || [])
        .filter(c => isSafeWebSearchUrl(c.url) && Number.isFinite(c.endIndex) && Number(c.endIndex) > 0)
        .slice()
        .sort((a, b) => Number(b.endIndex) - Number(a.endIndex));
    let out = text;
    for (const c of usable) {
        const end = Math.min(out.length, Math.max(0, Math.round(Number(c.endIndex))));
        if (!end) continue;
        const no = sourceNo.get(String(c.url).trim().toLowerCase());
        if (!no) continue;
        // 正文该位置已是 markdown 链接（例如 xAI 自带引用）时不重复插入
        if (out.slice(end, end + 2) === "](" || /\]\([^)]+\)$/.test(out.slice(Math.max(0, end - 260), end))) {
            // 仅在紧邻位置已有链接时跳过;普通句子里的旧链接不影响这里
            if (out.slice(end, end + 2) === "](") continue;
        }
        out = `${out.slice(0, end)}[〔${no}〕](${c.url})${out.slice(end)}`;
    }
    return {content: out, sources};
}

export type OpenAiResponsesPayloadOptions = ChatStreamOptions;

function consumeOpenAIUsage(target: {input: number; output: number; seen: boolean}, usage: any): void {
    if (!usage || typeof usage !== "object") return;
    const inputRaw = usage.prompt_tokens ?? usage.input_tokens;
    const outputRaw = usage.completion_tokens ?? usage.output_tokens;
    const input = Number(inputRaw);
    const output = Number(outputRaw);
    if (Number.isFinite(input) && input >= 0 && inputRaw !== undefined) {
        target.input = input;
        target.seen = true;
    }
    if (Number.isFinite(output) && output >= 0 && outputRaw !== undefined) {
        target.output = output;
        target.seen = true;
    }
}

function deltaContentOf(json: any): string {
    const choice = json?.choices?.[0];
    const content = choice?.delta?.content ?? choice?.message?.content ?? choice?.text;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content.map((part: any) => typeof part?.text === "string" ? part.text : "").join("");
    }
    return "";
}

function errorMessageOfJson(json: any, rawText: string): string {
    return json?.error?.message || json?.message || rawText.trim().slice(0, 300) || "接口返回错误";
}

function openAiResponsesEndpointOf(baseUrl: string): string {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (!base) throw new Error("请填写 API 地址");
    if (/\/responses$/i.test(base)) return base;
    return `${base}/responses`;
}

/** 构造 OpenAI/xAI 官方 Responses API 请求体(含可选 web_search 服务端工具) */
export function buildOpenAiResponsesPayload(
    cfg: AiConfig,
    messages: AiMessage[],
    options: OpenAiResponsesPayloadOptions = {},
): Record<string, any> {
    const instructions: string[] = [];
    const input: any[] = [];
    for (const m of messages) {
        if (m.role === "system") {
            const text = contentText(m.content);
            if (text.trim()) instructions.push(text);
            continue;
        }
        if (m.role === "assistant") {
            const text = contentText(m.content);
            if (text) input.push({role: "assistant", content: text});
            for (const call of m.tool_calls || []) {
                input.push({
                    type: "function_call",
                    call_id: call.id || `call_${Math.random().toString(36).slice(2, 8)}`,
                    name: call.function?.name || "tool",
                    arguments: call.function?.arguments || "{}",
                });
            }
            continue;
        }
        if (m.role === "tool") {
            input.push({
                type: "function_call_output",
                call_id: m.tool_call_id || "",
                output: contentText(m.content),
            });
            continue;
        }
        if (Array.isArray(m.content)) {
            const parts: any[] = [];
            for (const part of m.content) {
                if (part.type === "text") parts.push({type: "input_text", text: part.text});
                else if (part.type === "image_url") parts.push({type: "input_image", image_url: String(part.image_url?.url || "")});
            }
            input.push({role: "user", content: parts});
        } else {
            input.push({role: "user", content: contentText(m.content)});
        }
    }
    const payload: Record<string, any> = {
        model: cfg.model,
        input,
        stream: true,
    };
    if (instructions.length) payload.instructions = instructions.join("\n\n");
    if (options.temperature !== undefined) payload.temperature = options.temperature;
    if (options.maxTokens && options.maxTokens > 0) payload.max_output_tokens = Math.round(options.maxTokens);
    const tools: any[] = [];
    for (const t of options.tools || []) {
        tools.push({
            type: "function",
            name: t.function.name,
            description: t.function.description || "",
            parameters: t.function.parameters || {type: "object", properties: {}},
        });
    }
    if (options.webSearch) tools.push({type: "web_search"});
    if (tools.length) {
        payload.tools = tools;
        payload.tool_choice = options.toolChoice || "auto";
    }
    return payload;
}

/** OpenAI 官方 / xAI 官方 Responses API 流式请求;解析 web_search_call、citations 与函数调用 */
async function openAiResponsesStreamDetailed(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions,
    nativeKind: "openai-responses" | "xai-responses",
): Promise<ChatStreamResult> {
    const url = openAiResponsesEndpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {"Content-Type": "application/json", Accept: "text/event-stream, application/json"};
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const body = JSON.stringify(buildOpenAiResponsesPayload(cfg, messages, options));
    const decoder = new TextDecoder();
    let rawText = "";
    let lineBuf = "";
    let eventName = "";
    let sawSse = false;
    let content = "";
    let finishReason = "";
    let streamError: any = null;
    const usageAcc = {input: 0, output: 0, seen: false};
    let webSearchUsed = false;
    let webSearchRequests = 0;
    const countedSearches = new Set<string>();
    const citations: WebSearchCitation[] = [];
    const fallbackSources: WebSearchSource[] = [];
    const processedItems = new Set<string>();
    const fnAcc = new Map<string, {key: string; id: string; callId: string; name: string; args: string; order: number}>();
    let fnOrder = 0;
    let fallbackText = "";
    let finalResponseProcessed = false;

    const markWebSearch = (itemKey: string) => {
        webSearchUsed = true;
        if (!countedSearches.has(itemKey)) {
            countedSearches.add(itemKey);
            webSearchRequests += 1;
        }
    };

    const ensureFn = (key: string, id?: string, callId?: string, name?: string) => {
        const mapKey = key || callId || id || `fn_${fnOrder}`;
        let cur = fnAcc.get(mapKey);
        if (!cur) {
            cur = {key: mapKey, id: String(id || ""), callId: String(callId || ""), name: String(name || ""), args: "", order: fnOrder++};
            fnAcc.set(mapKey, cur);
        }
        if (id && !cur.id) cur.id = String(id);
        if (callId && !cur.callId) cur.callId = String(callId);
        if (name && !cur.name) cur.name = String(name);
        return cur;
    };

    const pushCitation = (c: any) => {
        if (!c || typeof c !== "object") return;
        const urlText = String(c.url || c.uri || "").trim();
        if (!urlText) return;
        citations.push({
            url: urlText,
            title: String(c.title || "").trim() || urlText,
            startIndex: Number.isFinite(Number(c.start_index ?? c.startIndex)) ? Number(c.start_index ?? c.startIndex) : undefined,
            endIndex: Number.isFinite(Number(c.end_index ?? c.endIndex)) ? Number(c.end_index ?? c.endIndex) : undefined,
            citedText: typeof c.cited_text === "string" ? c.cited_text : undefined,
        });
    };

    const processOutputItem = (item: any) => {
        if (!item || typeof item !== "object") return;
        const type = String(item.type || "");
        const id = String(item.id || "");
        const sig = `${type}:${id || JSON.stringify(item)}`;
        if (processedItems.has(sig)) return;
        processedItems.add(sig);
        if (type === "function_call") {
            const key = id || String(item.call_id || item.name || `fn_${fnOrder}`);
            const cur = ensureFn(key, id, String(item.call_id || ""), String(item.name || ""));
            if (typeof item.arguments === "string") cur.args = item.arguments;
            else if (item.arguments && typeof item.arguments === "object") cur.args = JSON.stringify(item.arguments);
            return;
        }
        if (type === "web_search_call") {
            const status = String(item.status || "");
            if (status !== "failed") markWebSearch(`ws:${id || sig}`);
            else webSearchUsed = true;
            return;
        }
        if (type === "message") {
            const parts = Array.isArray(item.content) ? item.content : [];
            for (const part of parts) {
                if (!part || typeof part !== "object") continue;
                const annotations = Array.isArray(part.annotations) ? part.annotations : [];
                for (const ann of annotations) {
                    const at = String(ann?.type || "");
                    if (at === "url_citation" || at === "citation" || ann?.url) pushCitation(ann);
                }
                if (typeof part.text === "string" && part.text && !content) fallbackText += part.text;
            }
        }
    };

    const consumeResponseObject = (resp: any) => {
        if (!resp || typeof resp !== "object") return;
        consumeOpenAIUsage(usageAcc, resp.usage);
        const searches = Number(
            resp.usage?.server_side_tool_usage_details?.web_search_requests
            ?? resp.usage?.web_search_requests
            ?? resp.usage?.web_search_call_requests,
        );
        if (Number.isFinite(searches) && searches > 0) {
            webSearchRequests = Math.max(webSearchRequests, searches);
            webSearchUsed = true;
        }
        if (Array.isArray(resp.output)) {
            for (const item of resp.output) processOutputItem(item);
        }
        const meta = resp.metadata || {};
        const metaCites = meta.citations ?? meta.sources;
        if (Array.isArray(metaCites)) {
            for (const c of metaCites) {
                if (typeof c === "string") fallbackSources.push({title: c, url: c});
                else pushCitation(c);
            }
        }
        const status = String(resp.status || "");
        if (status === "incomplete") {
            const reason = String(resp.incomplete_details?.reason || "");
            finishReason = reason === "max_output_tokens" ? "length" : "stop";
        } else if (status === "completed" && !finishReason) {
            finishReason = "stop";
        }
    };

    const handleEvent = (ev: any, fallbackType = "") => {
        if (!ev || typeof ev !== "object") return;
        if (ev.error) {
            streamError = ev.error;
            return;
        }
        const type = String(ev.type || fallbackType || "");
        if (type === "response.output_text.delta" || type === "response.text.delta") {
            const delta = String(ev.delta ?? "");
            if (delta) {
                content += delta;
                options.onDelta?.(delta, content);
            }
            return;
        }
        if (type === "response.output_text.done" || type === "response.text.done") {
            if (!content && typeof ev.text === "string" && ev.text) {
                content = ev.text;
                options.onDelta?.(ev.text, content);
            }
            return;
        }
        if (type === "response.function_call_arguments.delta") {
            const key = String(ev.item_id || ev.call_id || "");
            const cur = ensureFn(key, String(ev.item_id || ""), String(ev.call_id || ""), "");
            if (typeof ev.delta === "string") cur.args += ev.delta;
            return;
        }
        if (type === "response.function_call_arguments.done") {
            const key = String(ev.item_id || ev.call_id || "");
            const cur = ensureFn(key, String(ev.item_id || ""), String(ev.call_id || ""), "");
            if (typeof ev.arguments === "string" && ev.arguments) cur.args = ev.arguments;
            return;
        }
        if (type === "response.output_item.added") {
            const item = ev.item || {};
            if (item.type === "function_call") ensureFn(String(item.id || ""), String(item.id || ""), String(item.call_id || ""), String(item.name || ""));
            else if (item.type === "web_search_call") webSearchUsed = true;
            return;
        }
        if (type === "response.output_item.done") {
            processOutputItem(ev.item || {});
            return;
        }
        if (type.startsWith("response.web_search_call.")) {
            const stage = type.slice("response.web_search_call.".length);
            const key = String(ev.item_id || ev.id || `ws_event_${countedSearches.size}`);
            if (stage === "failed") {
                webSearchUsed = true;
            } else if (stage === "completed") {
                markWebSearch(`ws:${key}`);
            } else {
                webSearchUsed = true;
            }
            return;
        }
        if (type === "response.completed" || type === "response.incomplete" || type === "response.done") {
            const resp = ev.response || ev;
            consumeResponseObject(resp);
            finalResponseProcessed = true;
            return;
        }
        if (type === "response.failed") {
            streamError = ev.response?.error || ev.error || {message: "Responses API 请求失败"};
            return;
        }
        if (type === "response.output_text.annotation.added" || type === "response.output_text.annotation.done") {
            const ann = ev.annotation || ev;
            if (ann?.url) pushCitation(ann);
        }
    };

    const consumeLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith("event:")) {
            eventName = trimmed.slice(6).trim();
            return;
        }
        if (!trimmed.startsWith("data:")) return;
        sawSse = true;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try {
            handleEvent(JSON.parse(data), eventName);
        } catch {
            // 忽略无法解析的数据行
        }
    };

    const resp = await httpStreamRequest(url, {method: "POST", headers, body, signal: options.signal, ...httpProxyOptions(cfg)}, chunk => {
        const text = decoder.decode(chunk, {stream: true});
        if (!text) return;
        rawText += text;
        lineBuf += text;
        let nl = lineBuf.indexOf("\n");
        while (nl >= 0) {
            const line = lineBuf.slice(0, nl).replace(/\r$/, "");
            lineBuf = lineBuf.slice(nl + 1);
            consumeLine(line);
            nl = lineBuf.indexOf("\n");
        }
    });
    const tail = decoder.decode();
    if (tail) {
        rawText += tail;
        lineBuf += tail;
    }
    if (lineBuf.trim()) consumeLine(lineBuf.trim());

    if (resp.status < 200 || resp.status >= 300) {
        let json: any = null;
        try { json = JSON.parse(rawText); } catch { /* ignore */ }
        throw new Error(`HTTP ${resp.status}: ${errorMessageOfJson(json, rawText)}`);
    }
    if (!sawSse) {
        let json: any = null;
        try { json = JSON.parse(rawText); } catch { /* ignore */ }
        if (json?.error) throw new Error(errorMessageOfJson(json, rawText));
        if (json) {
            if (json.object === "response" || Array.isArray(json.output)) {
                consumeResponseObject(json);
                finalResponseProcessed = true;
            } else {
                handleEvent(json, "");
            }
        }
    }
    if (streamError) throw new Error(streamError.message || "接口返回错误");
    if (!content && fallbackText) {
        content = fallbackText;
        options.onDelta?.(content, content);
    }
    const formatted = formatWebSearchCitations(content, citations);
    const sources = dedupeWebSearchSources([...citations, ...fallbackSources]);
    const toolCalls: AiToolCall[] = [...fnAcc.values()]
        .sort((a, b) => a.order - b.order)
        .map(cur => ({
            id: cur.callId || cur.id || `call_${cur.order}`,
            type: "function" as const,
            function: {name: cur.name, arguments: cur.args || "{}"},
        }))
        .filter(call => !!call.function.name);
    if (webSearchUsed && webSearchRequests === 0) webSearchRequests = 1;
    const usage = usageAcc.seen
        ? makeAiUsage(cfg.model, usageAcc.input, usageAcc.output, {webSearchRequests: webSearchRequests || undefined})
        : undefined;
    void nativeKind;
    void finalResponseProcessed;
    return {
        content: formatted.content.trim(),
        toolCalls,
        finishReason: finishReason || "stop",
        ...(usage ? {usage} : {}),
        webSearchUsed,
        ...(webSearchRequests > 0 ? {webSearchRequests} : {}),
        ...(sources.length ? {webSearchSources: sources} : {}),
    };
}

/**
 * 流式 Chat Completions（SSE），同时收集 OpenAI 兼容的 tool_calls 增量。
 * 兼容 OpenAI / Ollama / LM Studio / vLLM 等 data: {...} 增量格式；
 * 若服务端忽略 stream:true 直接返回普通 JSON，则退化为一次性返回。
 */
async function openaiStreamDetailed(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<ChatStreamResult> {
    if (options.webSearch) {
        const native = resolveNativeWebSearchProvider(cfg);
        if (native === "openai-responses" || native === "xai-responses") {
            return openAiResponsesStreamDetailed(cfg, messages, options, native);
        }
        throw new Error("当前提供商不支持原生联网搜索");
    }
    const url = endpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {"Content-Type": "application/json", Accept: "text/event-stream, application/json"};
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const payload: Record<string, any> = {
        model: cfg.model,
        messages,
        temperature: options.temperature ?? 0.7,
        ...(options.maxTokens && options.maxTokens > 0 ? {max_tokens: Math.round(options.maxTokens)} : {}),
        stream: true,
        stream_options: {include_usage: true},
    };
    if (options.tools?.length) {
        payload.tools = options.tools;
        payload.tool_choice = options.toolChoice || "auto";
    }
    const body = JSON.stringify(payload);

    const decoder = new TextDecoder();
    let rawText = "";
    let lineBuf = "";
    let content = "";
    let sawSse = false;
    let streamError: any = null;
    let finishReason = "";
    const usageAcc = {input: 0, output: 0, seen: false};
    const toolAcc = new Map<number, AiToolCall>();
    let jsonToolCalls: AiToolCall[] | null = null;

    const consumeToolCalls = (list: any[]): void => {
        for (let i = 0; i < list.length; i++) {
            const tc = list[i] || {};
            const idx = Number.isFinite(Number(tc.index)) ? Number(tc.index) : i;
            let cur = toolAcc.get(idx);
            if (!cur) {
                cur = {id: "", type: "function", function: {name: "", arguments: ""}};
                toolAcc.set(idx, cur);
            }
            if (typeof tc.id === "string" && tc.id) cur.id = tc.id;
            if (typeof tc.function?.name === "string") cur.function.name += tc.function.name;
            if (typeof tc.function?.arguments === "string") cur.function.arguments += tc.function.arguments;
            else if (tc.function?.arguments && typeof tc.function.arguments === "object") {
                cur.function.arguments += JSON.stringify(tc.function.arguments);
            }
        }
    };

    const readToolCalls = (): AiToolCall[] => {
        if (jsonToolCalls?.length) return jsonToolCalls;
        return [...toolAcc.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([idx, call]) => ({
                id: call.id || `call_${idx}`,
                type: "function" as const,
                function: {name: call.function.name, arguments: call.function.arguments || "{}"},
            }))
            .filter(call => !!call.function.name);
    };

    const consumeLine = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) return;
        sawSse = true;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return;
        let json: any;
        try {
            json = JSON.parse(data);
        } catch {
            return;
        }
        if (json?.error) {
            streamError = json.error;
            return;
        }
        consumeOpenAIUsage(usageAcc, json?.usage);
        const choice = json?.choices?.[0];
        if (choice?.finish_reason) finishReason = String(choice.finish_reason);
        const delta = deltaContentOf(json);
        if (delta) {
            content += delta;
            options.onDelta?.(delta, content);
        }
        if (Array.isArray(choice?.delta?.tool_calls)) consumeToolCalls(choice.delta.tool_calls);
        if (Array.isArray(choice?.message?.tool_calls)) consumeToolCalls(choice.message.tool_calls);
    };

    const resp = await httpStreamRequest(url, {
        method: "POST",
        headers,
        body,
        signal: options.signal,
        ...httpProxyOptions(cfg),
    }, chunk => {
        const text = decoder.decode(chunk, {stream: true});
        if (!text) return;
        rawText += text;
        lineBuf += text;
        let nl = lineBuf.indexOf("\n");
        while (nl >= 0) {
            const line = lineBuf.slice(0, nl).replace(/\r$/, "");
            lineBuf = lineBuf.slice(nl + 1);
            consumeLine(line);
            nl = lineBuf.indexOf("\n");
        }
    });

    const tail = decoder.decode();
    if (tail) {
        rawText += tail;
        lineBuf += tail;
    }
    if (lineBuf.trim()) consumeLine(lineBuf.trim());

    if (resp.status < 200 || resp.status >= 300) {
        let json: any = null;
        try {
            json = JSON.parse(rawText);
        } catch {
            // 非 JSON 错误体
        }
        throw new Error(`HTTP ${resp.status}: ${errorMessageOfJson(json, rawText)}`);
    }

    if (!sawSse) {
        let json: any = null;
        try {
            json = JSON.parse(rawText);
        } catch {
            // 下面统一报错
        }
        if (json?.error) throw new Error(errorMessageOfJson(json, rawText));
        if (json) {
            const once = contentOf(json);
            if (once) {
                content = once;
                options.onDelta?.(once, once);
            }
            const msg = json?.choices?.[0]?.message;
            if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) {
                jsonToolCalls = [];
                for (let i = 0; i < msg.tool_calls.length; i++) {
                    const tc = msg.tool_calls[i] || {};
                    const fn = tc.function || {};
                    let args = fn.arguments;
                    if (args && typeof args === "object") args = JSON.stringify(args);
                    jsonToolCalls.push({
                        id: String(tc.id || `call_${i}`),
                        type: "function",
                        function: {name: String(fn.name || ""), arguments: String(args ?? "{}")},
                    });
                }
                jsonToolCalls = jsonToolCalls.filter(call => !!call.function.name);
            }
            const fr = json?.choices?.[0]?.finish_reason;
            if (fr) finishReason = String(fr);
            consumeOpenAIUsage(usageAcc, json?.usage);
        }
    }
    if (streamError) throw new Error(streamError.message || "接口返回错误");
    const usage = usageAcc.seen ? makeAiUsage(cfg.model, usageAcc.input, usageAcc.output) : undefined;
    return {content: content.trim(), toolCalls: readToolCalls(), finishReason, ...(usage ? {usage} : {})};
}

/** 普通对话流式调用（不含工具时沿用返回字符串的接口）。 */
export async function chatCompletionStream(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<string> {
    const result = await chatCompletionStreamDetailed(cfg, messages, options);
    if (!result.content && !result.toolCalls.length) throw new Error("接口没有返回 content");
    return result.content;
}

// ==== Anthropic Messages API / Google Gemini generateContent 协议（llm-hub 多厂商按功能并入） ====

function contentText(content: AiMessage["content"]): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map(part => part?.type === "text" ? String(part.text || "") : "").join("");
}

function parseArgsObject(raw: string): Record<string, any> {
    const text = String(raw || "").trim();
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === "object" ? parsed : {value: parsed};
    } catch {
        return {raw: text};
    }
}

function parseImageDataUrl(url: string): {mimeType: string; data: string} | null {
    const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(String(url || ""));
    if (!m) return null;
    return {mimeType: m[1] || "image/jpeg", data: m[2]};
}

function anthropicEndpointOf(baseUrl: string): string {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (!base) throw new Error("请填写 API 地址");
    if (/\/messages$/i.test(base)) return base;
    if (/\/v1$/i.test(base)) return `${base}/messages`;
    return `${base}/v1/messages`;
}

function anthropicPayload(cfg: AiConfig, messages: AiMessage[], options: ChatStreamOptions): Record<string, any> {
    const systemParts: string[] = [];
    const converted: Array<{role: "user" | "assistant"; content: any[]}> = [];
    const pushBlocks = (role: "user" | "assistant", blocks: any[]) => {
        if (!blocks.length) return;
        const last = converted[converted.length - 1];
        if (last && last.role === role) last.content.push(...blocks);
        else converted.push({role, content: [...blocks]});
    };
    for (const m of messages) {
        if (m.role === "system") {
            const text = contentText(m.content);
            if (text.trim()) systemParts.push(text);
            continue;
        }
        if (m.role === "assistant") {
            const blocks: any[] = [];
            const text = contentText(m.content);
            if (text) blocks.push({type: "text", text});
            for (const call of m.tool_calls || []) {
                blocks.push({
                    type: "tool_use",
                    id: call.id || `toolu_${Math.random().toString(36).slice(2, 8)}`,
                    name: call.function?.name || "tool",
                    input: parseArgsObject(call.function?.arguments || "{}"),
                });
            }
            pushBlocks("assistant", blocks);
            continue;
        }
        if (m.role === "tool") {
            pushBlocks("user", [{
                type: "tool_result",
                tool_use_id: m.tool_call_id || "",
                content: contentText(m.content),
            }]);
            continue;
        }
        if (Array.isArray(m.content)) {
            const blocks: any[] = [];
            for (const part of m.content) {
                if (part.type === "text") {
                    blocks.push({type: "text", text: part.text});
                } else if (part.type === "image_url") {
                    const url = String(part.image_url?.url || "");
                    const data = parseImageDataUrl(url);
                    if (data) {
                        blocks.push({
                            type: "image",
                            source: {type: "base64", media_type: data.mimeType, data: data.data},
                        });
                    } else if (/^https?:\/\//i.test(url)) {
                        blocks.push({type: "image", source: {type: "url", url}});
                    }
                }
            }
            pushBlocks("user", blocks);
        } else {
            pushBlocks("user", [{type: "text", text: contentText(m.content)}]);
        }
    }
    const payload: Record<string, any> = {
        model: cfg.model,
        max_tokens: options.maxTokens && options.maxTokens > 0 ? Math.round(options.maxTokens) : 4096,
        ...(systemParts.length ? {system: systemParts.join("\n\n")} : {}),
        messages: converted,
        stream: true,
    };
    if (options.temperature !== undefined) payload.temperature = options.temperature;
    const tools: any[] = [];
    if (options.webSearch) tools.push({type: "web_search_20250305", name: "web_search"});
    if (options.tools?.length) {
        tools.push(...options.tools.map(t => ({
            name: t.function.name,
            description: t.function.description || "",
            input_schema: t.function.parameters || {type: "object", properties: {}},
        })));
    }
    if (tools.length) payload.tools = tools;
    if (options.tools?.length) {
        const mode = options.toolChoice === "none" ? "none" : (options.toolChoice === "required" ? "any" : "auto");
        payload.tool_choice = {type: mode};
    }
    return payload;
}

export function buildAnthropicPayload(cfg: AiConfig, messages: AiMessage[], options: ChatStreamOptions = {}): Record<string, any> {
    return anthropicPayload(cfg, messages, options);
}

function anthropicStopReason(reason: string): string {
    if (reason === "tool_use") return "tool_calls";
    if (reason === "max_tokens") return "length";
    if (reason === "end_turn" || reason === "stop_sequence") return "stop";
    return reason || "";
}

async function anthropicStreamDetailed(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<ChatStreamResult> {
    const url = anthropicEndpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream, application/json",
        "anthropic-version": "2023-06-01",
    };
    if (cfg.apiKey) headers["x-api-key"] = cfg.apiKey;
    const body = JSON.stringify(anthropicPayload(cfg, messages, options));
    const decoder = new TextDecoder();
    let rawText = "";
    let lineBuf = "";
    let eventName = "";
    let sawSse = false;
    let content = "";
    let finishReason = "";
    let streamError: any = null;
    let usageInput = 0;
    let usageOutput = 0;
    let usageSeen = false;
    let webSearchRequests = 0;
    let webSearchUsed = false;
    let webSearchError = "";
    const citations: WebSearchCitation[] = [];
    const fallbackSources: WebSearchSource[] = [];
    const consumeAnthropicSearchBlock = (block: any): void => {
        if (!block || typeof block !== "object") return;
        if (block.type === "server_tool_use" && block.name === "web_search") {
            webSearchUsed = true;
            return;
        }
        if (block.type !== "web_search_tool_result") return;
        webSearchUsed = true;
        const c = block.content;
        if (c && !Array.isArray(c)) {
            webSearchError = String(c.error_code || c.error || c.type || "web_search_tool_result error");
            return;
        }
        if (Array.isArray(c)) {
            for (const item of c) {
                if (item && typeof item === "object" && item.url) {
                    fallbackSources.push({title: String(item.title || item.url), url: String(item.url)});
                }
            }
        }
    };
    const pushAnthropicCitation = (c: any): void => {
        if (!c || typeof c !== "object") return;
        if (c.type === "web_search_result_location" || c.url) {
            citations.push({
                title: String(c.title || "").trim() || String(c.url || ""),
                url: String(c.url || ""),
                citedText: typeof c.cited_text === "string" ? c.cited_text : undefined,
            });
        }
    };
    const consumeAnthropicUsage = (usage: any) => {
        if (!usage || typeof usage !== "object") return;
        const inputRaw = usage.input_tokens ?? usage.inputTokens;
        const outputRaw = usage.output_tokens ?? usage.outputTokens;
        const input = Number(inputRaw);
        const output = Number(outputRaw);
        if (Number.isFinite(input) && input >= 0 && inputRaw !== undefined) {
            usageInput = Math.max(usageInput, input);
            usageSeen = true;
        }
        if (Number.isFinite(output) && output >= 0 && outputRaw !== undefined) {
            // Anthropic 的 output_tokens 在 message_delta 中是累计值；message_start 的值是初始值
            usageOutput = Math.max(usageOutput, output);
            usageSeen = true;
        }
        const searches = Number(usage.server_tool_use?.web_search_requests ?? usage.serverToolUse?.webSearchRequests);
        if (Number.isFinite(searches) && searches > 0) {
            webSearchRequests = Math.max(webSearchRequests, searches);
            usageSeen = true;
        }
    };
    const toolAcc = new Map<number, {id: string; name: string; args: string}>();
    let jsonResult: {content: string; toolCalls: AiToolCall[]; finishReason: string} | null = null;

    const handleEvent = (json: any, eventType: string) => {
        if (!json || typeof json !== "object") return;
        if (json.error) {
            streamError = json.error;
            return;
        }
        const type = json.type || eventType;
        if (type === "message_start") {
            consumeAnthropicUsage(json.message?.usage);
        } else if (type === "content_block_start") {
            const idx = Number.isFinite(Number(json.index)) ? Number(json.index) : toolAcc.size;
            const block = json.content_block || {};
            if (block.type === "tool_use") {
                toolAcc.set(idx, {id: String(block.id || `toolu_${idx}`), name: String(block.name || ""), args: ""});
            } else if (block.type === "server_tool_use" || block.type === "web_search_tool_result") {
                consumeAnthropicSearchBlock(block);
            } else if (block.type === "text") {
                if (Array.isArray(block.citations)) {
                    for (const c of block.citations) pushAnthropicCitation(c);
                }
                if (typeof block.text === "string" && block.text) {
                    content += block.text;
                    options.onDelta?.(block.text, content);
                }
            }
        } else if (type === "content_block_delta") {
            const idx = Number.isFinite(Number(json.index)) ? Number(json.index) : 0;
            const delta = json.delta || {};
            if (delta.type === "text_delta" && typeof delta.text === "string") {
                content += delta.text;
                options.onDelta?.(delta.text, content);
            } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
                const cur = toolAcc.get(idx) || {id: `toolu_${idx}`, name: "", args: ""};
                cur.args += delta.partial_json;
                toolAcc.set(idx, cur);
            } else if (delta.type === "citations_delta") {
                pushAnthropicCitation(delta.citation);
            }
        } else if (type === "message_delta") {
            const reason = json.delta?.stop_reason;
            if (reason) finishReason = anthropicStopReason(String(reason));
            consumeAnthropicUsage(json.usage);
        }
    };

    const consumeLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith("event:")) {
            eventName = trimmed.slice(6).trim();
            return;
        }
        if (!trimmed.startsWith("data:")) return;
        sawSse = true;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try {
            handleEvent(JSON.parse(data), eventName);
        } catch {
            // 忽略无法解析的数据行
        }
    };

    const resp = await httpStreamRequest(url, {method: "POST", headers, body, signal: options.signal, ...httpProxyOptions(cfg)}, chunk => {
        const text = decoder.decode(chunk, {stream: true});
        if (!text) return;
        rawText += text;
        lineBuf += text;
        let nl = lineBuf.indexOf("\n");
        while (nl >= 0) {
            const line = lineBuf.slice(0, nl).replace(/\r$/, "");
            lineBuf = lineBuf.slice(nl + 1);
            consumeLine(line);
            nl = lineBuf.indexOf("\n");
        }
    });
    const tail = decoder.decode();
    if (tail) {
        rawText += tail;
        lineBuf += tail;
    }
    if (lineBuf.trim()) consumeLine(lineBuf.trim());

    if (resp.status < 200 || resp.status >= 300) {
        let json: any = null;
        try { json = JSON.parse(rawText); } catch { /* ignore */ }
        throw new Error(`HTTP ${resp.status}: ${errorMessageOfJson(json, rawText)}`);
    }
    if (!sawSse) {
        let json: any = null;
        try { json = JSON.parse(rawText); } catch { /* ignore */ }
        if (json?.error) throw new Error(errorMessageOfJson(json, rawText));
        if (json) {
            const blocks: any[] = Array.isArray(json.content) ? json.content : [];
            let text = "";
            const calls: AiToolCall[] = [];
            for (let i = 0; i < blocks.length; i++) {
                const block = blocks[i] || {};
                if (block.type === "text" && typeof block.text === "string") {
                    text += block.text;
                    if (Array.isArray(block.citations)) for (const c of block.citations) pushAnthropicCitation(c);
                } else if (block.type === "server_tool_use" || block.type === "web_search_tool_result") {
                    consumeAnthropicSearchBlock(block);
                } else if (block.type === "tool_use") {
                    calls.push({
                        id: String(block.id || `toolu_${i}`),
                        type: "function",
                        function: {name: String(block.name || ""), arguments: JSON.stringify(block.input ?? {})},
                    });
                }
            }
            jsonResult = {content: text, toolCalls: calls.filter(c => !!c.function.name), finishReason: anthropicStopReason(String(json.stop_reason || ""))};
            consumeAnthropicUsage(json.usage);
        }
    }
    if (streamError) throw new Error(streamError.message || "接口返回错误");
    if (webSearchUsed || citations.length || fallbackSources.length || webSearchRequests > 0) webSearchUsed = true;
    if (webSearchError && !content && !jsonResult?.content) throw new Error(`联网搜索失败: ${webSearchError}`);
    if (webSearchUsed && webSearchRequests === 0) webSearchRequests = 1;
    const webSearchFields: Pick<ChatStreamResult, "webSearchUsed" | "webSearchRequests" | "webSearchSources"> = {
        ...(webSearchUsed ? {webSearchUsed: true} : {}),
        ...(webSearchRequests > 0 ? {webSearchRequests} : {}),
    };
    const webSearchSources = dedupeWebSearchSources([...citations, ...fallbackSources]);
    if (webSearchSources.length) webSearchFields.webSearchSources = webSearchSources;
    const usage = usageSeen
        ? makeAiUsage(cfg.model, usageInput, usageOutput, {webSearchRequests: webSearchRequests || undefined})
        : undefined;
    if (jsonResult) {
        if (jsonResult.content) options.onDelta?.(jsonResult.content, jsonResult.content);
        return {
            content: jsonResult.content.trim(),
            toolCalls: jsonResult.toolCalls,
            finishReason: jsonResult.finishReason,
            ...(usage ? {usage} : {}),
            ...webSearchFields,
        };
    }
    const toolCalls: AiToolCall[] = [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([idx, cur]) => ({
            id: cur.id || `toolu_${idx}`,
            type: "function" as const,
            function: {name: cur.name, arguments: cur.args || "{}"},
        }))
        .filter(call => !!call.function.name);
    return {
        content: content.trim(),
        toolCalls,
        finishReason,
        ...(usage ? {usage} : {}),
        ...webSearchFields,
    };
}

function geminiBaseOf(baseUrl: string): string {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (!base) throw new Error("请填写 API 地址");
    if (/\/v1(beta)?$/i.test(base)) return base;
    return `${base}/v1beta`;
}

function geminiEndpointOf(cfg: AiConfig): string {
    const base = geminiBaseOf(cfg.baseUrl);
    const model = cfg.model.trim().replace(/^models\//, "");
    const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    return cfg.apiKey ? `${url}&key=${encodeURIComponent(cfg.apiKey)}` : url;
}

function geminiPayload(cfg: AiConfig, messages: AiMessage[], options: ChatStreamOptions): Record<string, any> {
    const systemParts: string[] = [];
    const contents: Array<{role: "user" | "model"; parts: any[]}> = [];
    const toolNames = new Map<string, string>();
    const pushParts = (role: "user" | "model", parts: any[]) => {
        if (!parts.length) return;
        const last = contents[contents.length - 1];
        if (last && last.role === role) last.parts.push(...parts);
        else contents.push({role, parts: [...parts]});
    };
    const imagePart = (url: string): any => {
        const data = parseImageDataUrl(url);
        if (data) return {inlineData: {mimeType: data.mimeType, data: data.data}};
        const mime = /\.png(\?|$)/i.test(url) ? "image/png" : (/\.webp(\?|$)/i.test(url) ? "image/webp" : "image/jpeg");
        return {fileData: {mimeType: mime, fileUri: url}};
    };
    for (const m of messages) {
        if (m.role === "system") {
            const text = contentText(m.content);
            if (text.trim()) systemParts.push(text);
            continue;
        }
        if (m.role === "assistant") {
            const parts: any[] = [];
            const text = contentText(m.content);
            if (text) parts.push({text});
            for (const call of m.tool_calls || []) {
                const name = call.function?.name || "tool";
                if (call.id) toolNames.set(call.id, name);
                parts.push({functionCall: {name, args: parseArgsObject(call.function?.arguments || "{}")}});
            }
            pushParts("model", parts);
            continue;
        }
        if (m.role === "tool") {
            const name = (m.tool_call_id && toolNames.get(m.tool_call_id)) || m.name || "tool";
            pushParts("user", [{
                functionResponse: {name, response: {result: contentText(m.content)}},
            }]);
            continue;
        }
        if (Array.isArray(m.content)) {
            const parts: any[] = [];
            for (const part of m.content) {
                if (part.type === "text") parts.push({text: part.text});
                else if (part.type === "image_url") parts.push(imagePart(String(part.image_url?.url || "")));
            }
            pushParts("user", parts);
        } else {
            pushParts("user", [{text: contentText(m.content)}]);
        }
    }
    const payload: Record<string, any> = {contents};
    if (systemParts.length) payload.systemInstruction = {parts: [{text: systemParts.join("\n\n")}]};
    if (options.temperature !== undefined || options.maxTokens !== undefined) {
        payload.generationConfig = {
            ...(options.temperature !== undefined ? {temperature: options.temperature} : {}),
            ...(options.maxTokens !== undefined ? {maxOutputTokens: Math.round(options.maxTokens)} : {}),
        };
    }
    if (options.tools?.length) {
        payload.tools = [{
            functionDeclarations: options.tools.map(t => ({
                name: t.function.name,
                description: t.function.description || "",
                parameters: t.function.parameters || {type: "object", properties: {}},
            })),
        }];
        const mode = options.toolChoice === "none" ? "NONE" : (options.toolChoice === "required" ? "ANY" : "AUTO");
        payload.toolConfig = {functionCallingConfig: {mode}};
    }
    return payload;
}

function geminiFinishReason(reason: string): string {
    if (reason === "STOP") return "stop";
    if (reason === "MAX_TOKENS") return "length";
    return reason ? reason.toLowerCase() : "";
}

async function geminiStreamDetailed(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<ChatStreamResult> {
    const url = geminiEndpointOf(cfg);
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream, application/json",
    };
    if (cfg.apiKey) headers["x-goog-api-key"] = cfg.apiKey;
    const body = JSON.stringify(geminiPayload(cfg, messages, options));
    const decoder = new TextDecoder();
    let rawText = "";
    let lineBuf = "";
    let sawSse = false;
    let content = "";
    let finishReason = "";
    let streamError: any = null;
    let usageMeta: any = null;
    const toolAcc: AiToolCall[] = [];
    let nonStreamHandled = false;

    const handleJson = (json: any) => {
        if (!json || typeof json !== "object") return;
        if (json.error) {
            streamError = json.error;
            return;
        }
        if (json.promptFeedback?.blockReason) {
            streamError = {message: `内容被拦截：${json.promptFeedback.blockReason}`};
            return;
        }
        if (json.usageMetadata && typeof json.usageMetadata === "object") usageMeta = json.usageMetadata;
        const candidate = Array.isArray(json.candidates) ? json.candidates[0] : null;
        if (!candidate) return;
        if (candidate.finishReason) finishReason = geminiFinishReason(String(candidate.finishReason));
        const parts = candidate.content?.parts;
        if (Array.isArray(parts)) {
            for (const part of parts) {
                if (typeof part?.text === "string" && part.text) {
                    content += part.text;
                    options.onDelta?.(part.text, content);
                }
                if (part?.functionCall && typeof part.functionCall.name === "string") {
                    toolAcc.push({
                        id: `call_${toolAcc.length}`,
                        type: "function",
                        function: {
                            name: part.functionCall.name,
                            arguments: JSON.stringify(part.functionCall.args ?? {}),
                        },
                    });
                }
            }
        }
    };

    const consumeLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return;
        sawSse = true;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try { handleJson(JSON.parse(data)); } catch { /* ignore */ }
    };

    const resp = await httpStreamRequest(url, {method: "POST", headers, body, signal: options.signal, ...httpProxyOptions(cfg)}, chunk => {
        const text = decoder.decode(chunk, {stream: true});
        if (!text) return;
        rawText += text;
        lineBuf += text;
        let nl = lineBuf.indexOf("\n");
        while (nl >= 0) {
            const line = lineBuf.slice(0, nl).replace(/\r$/, "");
            lineBuf = lineBuf.slice(nl + 1);
            consumeLine(line);
            nl = lineBuf.indexOf("\n");
        }
    });
    const tail = decoder.decode();
    if (tail) {
        rawText += tail;
        lineBuf += tail;
    }
    if (lineBuf.trim()) consumeLine(lineBuf.trim());

    if (resp.status < 200 || resp.status >= 300) {
        let json: any = null;
        try { json = JSON.parse(rawText); } catch { /* ignore */ }
        throw new Error(`HTTP ${resp.status}: ${errorMessageOfJson(json, rawText)}`);
    }
    if (!sawSse) {
        let json: any = null;
        try { json = JSON.parse(rawText); } catch { /* ignore */ }
        if (Array.isArray(json)) {
            for (const item of json) handleJson(item);
        } else {
            if (json?.error) throw new Error(errorMessageOfJson(json, rawText));
            handleJson(json);
        }
        nonStreamHandled = true;
    }
    void nonStreamHandled;
    if (streamError) throw new Error(streamError.message || "接口返回错误");
    let usage: AiUsage | undefined;
    if (usageMeta) {
        const input = Number(usageMeta.promptTokenCount) || 0;
        const candidates = Number(usageMeta.candidatesTokenCount) || 0;
        const thoughts = Number(usageMeta.thoughtsTokenCount) || 0;
        const output = candidates + thoughts;
        const total = Number(usageMeta.totalTokenCount) || 0;
        usage = makeAiUsage(cfg.model, input, output, {totalTokens: total || undefined});
    }
    return {content: content.trim(), toolCalls: toolAcc, finishReason, ...(usage ? {usage} : {})};
}

export async function chatCompletionStreamDetailed(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<ChatStreamResult> {
    const protocol = normalizeAiProtocol(cfg.protocol);
    if (options.webSearch) {
        const native = resolveNativeWebSearchProvider(cfg);
        if (!native || isCliProtocol(protocol) || protocol === "gemini") {
            throw new Error("当前提供商不支持原生联网搜索");
        }
        if (protocol === "anthropic" && native !== "anthropic") {
            throw new Error("当前提供商不支持原生联网搜索");
        }
        if (protocol === "openai" && native === "anthropic") {
            throw new Error("当前提供商不支持原生联网搜索");
        }
    }
    if (isCliProtocol(protocol)) return cliChatStream(cfg, messages, options);
    if (protocol === "anthropic") return anthropicStreamDetailed(cfg, messages, options);
    if (protocol === "gemini") return geminiStreamDetailed(cfg, messages, options);
    return openaiStreamDetailed(cfg, messages, options);
}
