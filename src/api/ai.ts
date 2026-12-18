// OpenAI 兼容 Chat Completions 客户端(llm-hub 的最小可用版)
// 支持普通与流式对话；模型配置由 api/model-hub.ts 提供。
import {httpRequest, httpStreamRequest} from "./http";

export interface AiConfig {
    baseUrl: string;
    apiKey: string;
    model: string;
    systemPrompt: string;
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
    return {
        baseUrl: String(raw?.baseUrl || DEFAULT_AI_CONFIG.baseUrl).trim(),
        apiKey: String(raw?.apiKey || "").trim(),
        model: String(raw?.model || DEFAULT_AI_CONFIG.model).trim(),
        systemPrompt: typeof raw?.systemPrompt === "string" ? raw.systemPrompt : DEFAULT_AI_CONFIG.systemPrompt,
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

export async function chatCompletion(cfg: AiConfig, messages: AiMessage[], options: {temperature?: number} = {}): Promise<string> {
    const url = endpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const body = JSON.stringify({
        model: cfg.model,
        messages,
        temperature: options.temperature ?? 0.7,
        stream: false,
    });
    const resp = await httpRequest(url, {method: "POST", headers, body});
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
    signal?: AbortSignal;
    /** 每次收到新的文本增量时回调；full 为截至目前的完整文本。 */
    onDelta?: (delta: string, full: string) => void;
    /** OpenAI 兼容 function calling 工具定义 */
    tools?: AiToolDef[];
    toolChoice?: "auto" | "none" | "required";
}

export interface ChatStreamResult {
    content: string;
    toolCalls: AiToolCall[];
    finishReason: string;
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

/**
 * 流式 Chat Completions（SSE），同时收集 OpenAI 兼容的 tool_calls 增量。
 * 兼容 OpenAI / Ollama / LM Studio / vLLM 等 data: {...} 增量格式；
 * 若服务端忽略 stream:true 直接返回普通 JSON，则退化为一次性返回。
 */
export async function chatCompletionStreamDetailed(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<ChatStreamResult> {
    const url = endpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {"Content-Type": "application/json", Accept: "text/event-stream, application/json"};
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const payload: Record<string, any> = {
        model: cfg.model,
        messages,
        temperature: options.temperature ?? 0.7,
        stream: true,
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
        }
    }
    if (streamError) throw new Error(streamError.message || "接口返回错误");
    return {content: content.trim(), toolCalls: readToolCalls(), finishReason};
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
