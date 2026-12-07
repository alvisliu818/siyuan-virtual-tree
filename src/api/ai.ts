// OpenAI 兼容 Chat Completions 客户端(llm-hub 的最小可用版)
// 只做单轮/多轮对话,不接工具、RAG、图片生成;模型配置由 api/model-hub.ts 提供。
import {httpRequest} from "./http";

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
