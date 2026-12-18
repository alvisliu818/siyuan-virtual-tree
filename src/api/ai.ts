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

export interface AiMessage {
    role: "system" | "user" | "assistant";
    content: string | AiContentPart[];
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
 * 流式 Chat Completions（SSE）。
 * 兼容 OpenAI / Ollama / LM Studio / vLLM 等 data: {...} 增量格式；
 * 若服务端忽略 stream:true 直接返回普通 JSON，则退化为一次性返回。
 */
export async function chatCompletionStream(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
): Promise<string> {
    const url = endpointOf(cfg.baseUrl);
    const headers: Record<string, string> = {"Content-Type": "application/json", Accept: "text/event-stream, application/json"};
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const body = JSON.stringify({
        model: cfg.model,
        messages,
        temperature: options.temperature ?? 0.7,
        stream: true,
    });

    const decoder = new TextDecoder();
    let rawText = "";
    let lineBuf = "";
    let content = "";
    let sawSse = false;
    let streamError: any = null;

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
        const delta = deltaContentOf(json);
        if (delta) {
            content += delta;
            options.onDelta?.(delta, content);
        }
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
                options.onDelta?.(once, once);
                return once;
            }
        }
    }
    if (streamError) throw new Error(streamError.message || "接口返回错误");
    const finalText = content.trim();
    if (!finalText) throw new Error("接口没有返回 content");
    return finalText;
}
