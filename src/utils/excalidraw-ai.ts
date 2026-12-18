// Excalidraw 脚本 AI 能力的宿主端实现：
// 把上游 ExcalidrawAutomate 的 AI API（generateAIText / analyzeAIImage /
// generateAIImage / transformAIImage / maskEditAIImage / createAIChatSession /
// getAIUsage 等）按功能接到本插件的模型管理（ai-models.json）与 api/ai.ts 上。
// iframe 里的脚本运行时通过 postMessage 调用这里，密钥不会进入 iframe。
import {Dialog, showMessage, type Plugin} from "siyuan";
import {
    chatCompletion,
    normalizeAiProtocol,
    type AiConfig,
    type AiContentPart,
    type AiMessage,
    type AiProtocol,
} from "../api/ai";
import {httpRequest} from "../api/http";
import {loadModelHub, allModels, chatModel, visionModel, type ModelProvider, type ResolvedModel} from "../api/model-hub";
import {imageToDataUrl} from "../api/ai-vision";
import {readBinaryFile} from "../api/file";
import {getImageMime} from "../constants";

export type ExcalidrawAiProvider = "openai" | "anthropic" | "google" | "xai" | "openai-compatible";

export interface ExcalidrawAiModelConfig {
    providerId: string;
    model: string;
    endpoint?: string;
    multimodalSupport?: boolean;
}

export interface ExcalidrawAISettings {
    enabled: boolean;
    providerProfiles: Record<string, {provider: ExcalidrawAiProvider; baseURL: string; hasApiKey: boolean}>;
    textModels: Record<string, ExcalidrawAiModelConfig>;
    imageModels: Record<string, ExcalidrawAiModelConfig & {supportedSizes: string[]; supportsPromptImageTransforms: boolean; supportsMaskImageEdits: boolean}>;
    defaultTextModel: string;
    defaultMultimodalTextModel: string;
    defaultImageModel: string;
    defaultMaxOutgoingTokens: number;
    defaultMaxResponseTokens: number;
}

export interface ExcalidrawAiUsage {
    textModels: Record<string, {inputTokens: number; outputTokens: number}>;
    imageModels: Record<string, {generations: number}>;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalImageGenerations: number;
}

export interface ExcalidrawAiResponse {
    status: number;
    headers: Record<string, string>;
    text: string | null;
    json: any;
    arrayBuffer: null;
}

export interface ExcalidrawAiRequest {
    provider?: string;
    baseURL?: string;
    apiKey?: string;
    model?: string;
    textModelId?: string;
    imageModelId?: string;
    image?: any;
    text?: string;
    instruction?: string;
    systemPrompt?: string;
    messages?: Array<{role?: string; content?: any}>;
    temperature?: number;
    reasoningEffort?: string | null;
    maxOutgoingTokens?: number;
    maxTokens?: number;
    imageGenerationProperties?: {size?: string; quality?: string; n?: number; mask?: any};
}

function modelRefId(providerId: string, model: string): string {
    return `${providerId}:${model}`;
}

function exProviderOfProtocol(protocol: string): ExcalidrawAiProvider {
    const p = normalizeAiProtocol(protocol);
    return p === "anthropic" ? "anthropic" : p === "gemini" ? "google" : "openai";
}

function protocolOfExProvider(provider?: string): AiProtocol {
    const p = String(provider || "").trim().toLowerCase();
    if (p === "anthropic" || p === "claude") return "anthropic";
    if (p === "google" || p === "gemini") return "gemini";
    return "openai";
}

/** 把本插件模型管理里的 Provider/模型转成上游 getAISettings() 的脱敏结构（不含 apiKey）。 */
export async function buildExcalidrawAiSettings(plugin: Plugin): Promise<ExcalidrawAISettings> {
    const state = await loadModelHub(plugin);
    const providerProfiles: ExcalidrawAISettings["providerProfiles"] = {};
    for (const provider of state.providers) {
        providerProfiles[provider.id] = {
            provider: exProviderOfProtocol(provider.protocol),
            baseURL: String(provider.baseUrl || "").trim(),
            hasApiKey: Boolean(provider.apiKey?.trim()),
        };
    }
    const textModels: ExcalidrawAISettings["textModels"] = {};
    const imageModels: ExcalidrawAISettings["imageModels"] = {};
    for (const resolved of allModels(state)) {
        const id = modelRefId(resolved.provider.id, resolved.model);
        textModels[id] = {
            providerId: resolved.provider.id,
            model: resolved.model,
            endpoint: "",
            multimodalSupport: Boolean(resolved.vision),
        };
    }
    const chat = chatModel(state);
    const vision = visionModel(state);
    return {
        enabled: true,
        providerProfiles,
        textModels,
        imageModels,
        defaultTextModel: chat ? modelRefId(chat.provider.id, chat.model) : "",
        defaultMultimodalTextModel: vision ? modelRefId(vision.provider.id, vision.model) : (chat ? modelRefId(chat.provider.id, chat.model) : ""),
        defaultImageModel: "",
        defaultMaxOutgoingTokens: 0,
        defaultMaxResponseTokens: 0,
    };
}

function syntheticResponse(message: string, status = 400, extraJson: Record<string, any> = {}): ExcalidrawAiResponse {
    const json = {error: {message}, ...extraJson};
    return {status, headers: {}, text: JSON.stringify(json), json, arrayBuffer: null};
}

function responseFromHttp(resp: {status: number; bytes: ArrayBuffer; contentType: string; headers: Record<string, string>}): ExcalidrawAiResponse {
    let text = "";
    try {
        text = new TextDecoder().decode(resp.bytes);
    } catch {
        text = "";
    }
    let json: any = null;
    try {
        json = JSON.parse(text);
    } catch {
        if (resp.status >= 200 && resp.status < 300) {
            json = {error: {message: text.trim().slice(0, 500) || "接口返回非 JSON"}};
        } else {
            json = {error: {message: text.trim().slice(0, 500) || `HTTP ${resp.status}`}};
        }
    }
    return {
        status: resp.status,
        headers: lowerHeaders(resp.headers),
        text: text || null,
        json,
        arrayBuffer: null,
    };
}

function lowerHeaders(headers: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers || {})) out[String(k).toLowerCase()] = String(v);
    return out;
}

function stripChatEndpoint(baseUrl: string): string {
    return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
}

function openAiApiBase(baseUrl: string): string {
    const base = stripChatEndpoint(baseUrl);
    if (!base) return "https://api.openai.com/v1";
    if (/\/v1$/i.test(base)) return base;
    if (/\/v\d+(?:beta)?$/i.test(base)) return base;
    return `${base}/v1`;
}

function openAiImagesUrl(baseUrl: string, action: "generations" | "edits"): string {
    return `${openAiApiBase(baseUrl)}/images/${action}`;
}

function geminiBase(baseUrl: string): string {
    const base = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!base) return "https://generativelanguage.googleapis.com";
    return base.replace(/\/v1(?:beta)?$/i, "");
}

function defaultBaseUrl(protocol: AiProtocol): string {
    if (protocol === "anthropic") return "https://api.anthropic.com";
    if (protocol === "gemini") return "https://generativelanguage.googleapis.com";
    return "https://api.openai.com/v1";
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
    const bin = atob(String(b64 || "").replace(/\s+/g, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function parseDataUrl(value: string): {mimeType: string; bytes: Uint8Array} | null {
    const m = /^data:([^;,]+)?(?:;base64)?,([\s\S]+)$/i.exec(String(value || ""));
    if (!m) return null;
    try {
        return {mimeType: m[1] || "application/octet-stream", bytes: base64ToBytes(m[2])};
    } catch {
        return null;
    }
}

function imageUrlOf(input: any): string {
    if (!input) return "";
    if (typeof input === "string") return input.trim();
    if (typeof input === "object") {
        return String(input.dataURL || input.url || input.path || input.image || "").trim();
    }
    return "";
}

function imageMimeOf(input: any): string {
    if (input && typeof input === "object" && typeof input.mimeType === "string" && input.mimeType) return input.mimeType;
    const url = imageUrlOf(input);
    const m = /^data:([^;,]+)[;,]/.exec(url);
    if (m) return m[1];
    return "image/png";
}

/** 把远程 URL / dataURL / 本地路径统一转成 dataURL；失败时保留原字符串。 */
async function resolveImageToDataUrl(input: any): Promise<string> {
    const raw = imageUrlOf(input);
    if (!raw) return "";
    if (/^data:/i.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) {
        try {
            const resp = await httpRequest(raw, {method: "GET", timeoutMs: 30000});
            if (resp.status >= 200 && resp.status < 300 && resp.bytes.byteLength > 0) {
                const mime = resp.contentType || (input && typeof input === "object" && input.mimeType) || guessMimeFromUrl(raw);
                return `data:${mime || "image/png"};base64,${bytesToBase64(new Uint8Array(resp.bytes))}`;
            }
        } catch {
            // 远程图片取不到时保留 URL（OpenAI 兼容接口仍可直接消费）
        }
        return raw;
    }
    try {
        return await imageToDataUrl(raw);
    } catch {
        try {
            const buffer = await readBinaryFile(raw);
            const mime = (input && typeof input === "object" && input.mimeType) || getImageMime(raw) || "image/png";
            return `data:${mime};base64,${bytesToBase64(new Uint8Array(buffer))}`;
        } catch {
            return raw;
        }
    }
}


function guessMimeFromUrl(url: string): string {
    const clean = String(url || "").split(/[?#]/)[0].toLowerCase();
    if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
    if (clean.endsWith(".webp")) return "image/webp";
    if (clean.endsWith(".gif")) return "image/gif";
    if (clean.endsWith(".bmp")) return "image/bmp";
    if (clean.endsWith(".svg")) return "image/svg+xml";
    return "image/png";
}

function requestHasImageInput(request: ExcalidrawAiRequest): boolean {
    if (request.image) return true;
    return Boolean(request.messages?.some(m => Array.isArray(m?.content) && m.content.some((p: any) => p?.type === "image")));
}

async function resolveMessageParts(parts: any[]): Promise<AiContentPart[] | string> {
    const out: AiContentPart[] = [];
    const extraText: string[] = [];
    for (const part of parts || []) {
        if (!part) continue;
        if (part.type === "text") {
            const text = String(part.text ?? "");
            if (text.trim()) out.push({type: "text", text});
        } else if (part.type === "image") {
            const url = await resolveImageToDataUrl(part.image);
            if (url) out.push({type: "image_url", image_url: {url}});
        } else {
            const binary = part.file ?? part.audio;
            const name = typeof binary === "object" && binary ? String(binary.filename || binary.mimeType || "") : "";
            const url = binary ? await resolveImageToDataUrl(binary) : "";
            if (/^data:image\//i.test(url)) {
                out.push({type: "image_url", image_url: {url}});
            } else if (name) {
                extraText.push(`[附件: ${name}]`);
            }
        }
    }
    if (extraText.length) out.push({type: "text", text: extraText.join("\n")});
    if (out.length === 1 && out[0].type === "text") return out[0].text;
    return out.length ? out : "";
}

async function buildChatMessages(request: ExcalidrawAiRequest): Promise<AiMessage[]> {
    const messages: AiMessage[] = [];
    for (const raw of request.messages || []) {
        if (!raw) continue;
        const role = raw.role === "system" || raw.role === "assistant" ? raw.role : "user";
        if (typeof raw.content === "string") {
            if (raw.content.trim()) messages.push({role, content: raw.content});
            continue;
        }
        if (Array.isArray(raw.content)) {
            const content = await resolveMessageParts(raw.content);
            if (content !== "") messages.push({role, content});
        }
    }
    if (messages.length > 0) {
        if (String(request.systemPrompt || "").trim()) {
            messages.unshift({role: "system", content: String(request.systemPrompt).trim()});
        }
        if (String(request.text || "").trim()) messages.push({role: "user", content: String(request.text).trim()});
        if (String(request.instruction || "").trim()) messages.push({role: "user", content: String(request.instruction).trim()});
        return messages;
    }
    if (String(request.systemPrompt || "").trim()) messages.push({role: "system", content: String(request.systemPrompt).trim()});
    if (request.image) {
        const url = await resolveImageToDataUrl(request.image);
        const parts: AiContentPart[] = [];
        if (url) parts.push({type: "image_url", image_url: {url}});
        if (String(request.text || "").trim()) parts.push({type: "text", text: String(request.text).trim()});
        if (String(request.instruction || "").trim()) parts.push({type: "text", text: String(request.instruction).trim()});
        if (parts.length) messages.push({role: "user", content: parts});
        return messages;
    }
    if (String(request.text || "").trim()) messages.push({role: "user", content: String(request.text).trim()});
    if (String(request.instruction || "").trim()) messages.push({role: "user", content: String(request.instruction).trim()});
    return messages;
}

function pickTextModel(state: Awaited<ReturnType<typeof loadModelHub>>, request: ExcalidrawAiRequest, needVision: boolean): ResolvedModel | null {
    const list = allModels(state);
    if (request.textModelId) {
        const id = String(request.textModelId);
        const byId = list.find(m => modelRefId(m.provider.id, m.model) === id)
            || list.find(m => m.model === id)
            || list.find(m => id.endsWith(`:${m.model}`));
        if (byId) return byId;
    }
    if (request.model) {
        const model = String(request.model);
        const match = list.find(m => m.model === model);
        if (match) return match;
    }
    if (!request.baseURL && !request.apiKey) {
        if (needVision) return visionModel(state) || chatModel(state);
        return chatModel(state);
    }
    return null;
}

interface ResolvedConn {
    protocol: AiProtocol;
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
}

function resolveTextConnection(state: Awaited<ReturnType<typeof loadModelHub>>, request: ExcalidrawAiRequest, needVision: boolean): ResolvedConn | null {
    const resolved = pickTextModel(state, request, needVision);
    const explicitProvider = String(request.provider || "").trim();
    const explicitBase = String(request.baseURL || "").trim();
    const explicitKey = String(request.apiKey || "").trim();
    const firstProvider = state.providers.find(p => p.enabled && p.apiKey?.trim()) || state.providers.find(p => p.enabled) || state.providers[0] || null;
    const provider: ModelProvider | null = resolved?.provider || (explicitBase || explicitKey || explicitProvider ? null : firstProvider);
    if (!resolved && !provider && !explicitBase && !explicitKey && !explicitProvider && !request.model) return null;
    if (!resolved && !provider && !explicitBase && !explicitKey) return null;
    const protocol = explicitProvider
        ? protocolOfExProvider(explicitProvider)
        : provider
            ? normalizeAiProtocol(provider.protocol)
            : protocolOfExProvider(request.provider || "openai");
    const baseUrl = explicitBase || (provider ? String(provider.baseUrl || "").trim() : "") || defaultBaseUrl(protocol);
    const apiKey = explicitKey || (provider ? String(provider.apiKey || "").trim() : "");
    const model = String(request.model || resolved?.model || (explicitProvider || explicitBase ? "gpt-4o-mini" : "")).trim();
    if (!model) return null;
    return {protocol, baseUrl, apiKey, model, providerId: provider?.id || resolved?.provider.id || "custom"};
}

function extractContent(json: any): string {
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content.map((p: any) => typeof p?.text === "string" ? p.text : "").join("");
    }
    return "";
}

function estimateTokenCount(text: string): number {
    return Math.ceil(String(text || "").length / 4);
}

async function requestTextRaw(plugin: Plugin, request: ExcalidrawAiRequest): Promise<ExcalidrawAiResponse> {
    const state = await loadModelHub(plugin);
    const needVision = requestHasImageInput(request);
    const conn = resolveTextConnection(state, request, needVision);
    if (!conn) {
        return syntheticResponse("Excalidraw AI 未配置可用文本模型，请先在「AI 模型管理」中启用模型并设为默认对话模型。", 400);
    }
    const messages = await buildChatMessages(request);
    if (!messages.length) return syntheticResponse("AI request contains no messages.", 400);
    const cfg: AiConfig = {
        baseUrl: conn.baseUrl,
        apiKey: conn.apiKey,
        model: conn.model,
        systemPrompt: "",
        protocol: conn.protocol,
    };
    try {
        const content = await chatCompletion(cfg, messages, {temperature: typeof request.temperature === "number" ? request.temperature : undefined});
        const inputText = messages.map(m => typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content) ? m.content.map(p => p.type === "text" ? p.text : " [image] ").join("") : "").join("\n");
        const promptTokens = estimateTokenCount(inputText);
        const completionTokens = estimateTokenCount(content);
        const json = {
            id: `chatcmpl-${Date.now().toString(36)}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: conn.model,
            choices: [{index: 0, message: {role: "assistant", content}, finish_reason: "stop"}],
            usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens,
            },
        };
        return {status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: null};
    } catch (e) {
        return syntheticResponse(String((e as Error)?.message || e || "AI 请求失败"), 500);
    }
}

function textResultOf(response: ExcalidrawAiResponse) {
    const content = response.status >= 200 && response.status < 300 ? extractContent(response.json) : "";
    const rateLimitRaw = response.headers?.["x-ratelimit-limit"];
    const rateRemainRaw = response.headers?.["x-ratelimit-remaining"];
    return {
        response,
        json: response.json || {},
        content,
        rateLimit: rateLimitRaw && !Number.isNaN(Number(rateLimitRaw)) ? Number(rateLimitRaw) : null,
        rateLimitRemaining: rateRemainRaw && !Number.isNaN(Number(rateRemainRaw)) ? Number(rateRemainRaw) : null,
    };
}

async function generateTextResult(plugin: Plugin, request: ExcalidrawAiRequest) {
    return textResultOf(await requestTextRaw(plugin, request || {}));
}

function buildGenerateAIImageResult(response: ExcalidrawAiResponse) {
    const json = response?.json;
    const images: Array<{url?: string; b64_json?: string; dataURL?: string; mimeType?: string; revisedPrompt?: string}> = [];
    if (Array.isArray(json?.data)) {
        for (const item of json.data) {
            if (!item || typeof item !== "object") continue;
            const mimeType = String(item.mimeType || item.mime_type || "image/png");
            const b64 = typeof item.b64_json === "string" ? item.b64_json : "";
            const url = typeof item.url === "string" ? item.url : "";
            const dataURL = b64 ? `data:${mimeType};base64,${b64}` : (typeof item.dataURL === "string" ? item.dataURL : undefined);
            if (!url && !b64 && !dataURL) continue;
            images.push({
                url: url || undefined,
                b64_json: b64 || undefined,
                dataURL,
                mimeType,
                revisedPrompt: item.revised_prompt || item.revisedPrompt || undefined,
            });
        }
    }
    const revised = images.find(img => img.revisedPrompt)?.revisedPrompt || "";
    return {
        response,
        json: json || {},
        images,
        firstImage: images[0] || null,
        revisedPrompt: revised,
    };
}

function promptOfImageRequest(request: ExcalidrawAiRequest): string {
    if (String(request.instruction || "").trim()) return String(request.instruction).trim();
    if (String(request.text || "").trim()) return String(request.text).trim();
    for (let i = (request.messages || []).length - 1; i >= 0; i--) {
        const msg = request.messages![i];
        if (!msg) continue;
        if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
        if (Array.isArray(msg.content)) {
            const texts = msg.content
                .filter((p: any) => p?.type === "text" && String(p.text || "").trim())
                .map((p: any) => String(p.text).trim());
            if (texts.length) return texts.join("\n");
        }
    }
    return "";
}

interface ResolvedImageConn extends ResolvedConn {}

function resolveImageConnection(state: Awaited<ReturnType<typeof loadModelHub>>, request: ExcalidrawAiRequest): ResolvedImageConn {
    const explicitProvider = String(request.provider || "").trim();
    const explicitBase = String(request.baseURL || "").trim();
    const explicitKey = String(request.apiKey || "").trim();
    const wanted = String(request.imageModelId || request.model || "").trim();
    let chosen: ResolvedModel | null = null;
    if (wanted) {
        const list = allModels(state);
        chosen = list.find(m => modelRefId(m.provider.id, m.model) === wanted) || list.find(m => m.model === wanted) || null;
    }
    const provider: ModelProvider | null = chosen?.provider
        || (explicitBase || explicitKey || explicitProvider ? null : (state.providers.find(p => p.enabled && p.apiKey?.trim()) || state.providers.find(p => p.enabled) || state.providers[0] || null));
    const protocol = explicitProvider
        ? protocolOfExProvider(explicitProvider)
        : provider ? normalizeAiProtocol(provider.protocol) : "openai";
    const baseUrl = explicitBase || (provider ? String(provider.baseUrl || "").trim() : "") || defaultBaseUrl(protocol);
    const apiKey = explicitKey || (provider ? String(provider.apiKey || "").trim() : "");
    const model = wanted || (protocol === "gemini" ? "gemini-2.5-flash-image" : "gpt-image-1");
    return {protocol, baseUrl, apiKey, model, providerId: provider?.id || "custom"};
}

function multipartBody(fields: Array<{name: string; value?: string; filename?: string; mimeType?: string; bytes?: Uint8Array}>): {body: Uint8Array; contentType: string} {
    const boundary = `----syfeExAI${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const enc = new TextEncoder();
    const chunks: Uint8Array[] = [];
    const pushText = (s: string) => chunks.push(enc.encode(s));
    for (const f of fields) {
        pushText(`--${boundary}\r\n`);
        if (f.filename || f.bytes) {
            pushText(`Content-Disposition: form-data; name="${f.name}"; filename="${(f.filename || f.name).replace(/"/g, "")}"\r\n`);
            pushText(`Content-Type: ${f.mimeType || "application/octet-stream"}\r\n\r\n`);
            chunks.push(f.bytes || new Uint8Array(0));
            pushText("\r\n");
        } else {
            pushText(`Content-Disposition: form-data; name="${f.name}"\r\n\r\n`);
            pushText(String(f.value ?? ""));
            pushText("\r\n");
        }
    }
    pushText(`--${boundary}--\r\n`);
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        body.set(c, offset);
        offset += c.length;
    }
    return {body, contentType: `multipart/form-data; boundary=${boundary}`};
}

async function binaryFieldOf(input: any, fallbackName: string): Promise<{bytes: Uint8Array; mimeType: string; filename: string} | null> {
    const url = imageUrlOf(input);
    if (!url) return null;
    if (/^data:/i.test(url)) {
        const parsed = parseDataUrl(url);
        if (!parsed) return null;
        return {bytes: parsed.bytes, mimeType: parsed.mimeType || imageMimeOf(input), filename: `${fallbackName}.png`};
    }
    const dataUrl = await resolveImageToDataUrl(input);
    if (/^data:/i.test(dataUrl)) {
        const parsed = parseDataUrl(dataUrl);
        if (parsed) return {bytes: parsed.bytes, mimeType: parsed.mimeType || imageMimeOf(input), filename: `${fallbackName}.png`};
    }
    try {
        const bytes = new Uint8Array(await readBinaryFile(url));
        return {bytes, mimeType: imageMimeOf(input) || guessMimeFromUrl(url), filename: url.split("/").pop() || `${fallbackName}.png`};
    } catch {
        return null;
    }
}

async function geminiImageRaw(conn: ResolvedImageConn, request: ExcalidrawAiRequest, prompt: string, mode: "generate" | "transform" | "mask"): Promise<ExcalidrawAiResponse> {
    const parts: any[] = [];
    const imageUrl = request.image ? await resolveImageToDataUrl(request.image) : "";
    const maskUrl = request.imageGenerationProperties?.mask ? await resolveImageToDataUrl(request.imageGenerationProperties.mask) : "";
    if (mode !== "generate" && imageUrl) {
        const img = parseDataUrl(imageUrl);
        if (img) parts.push({inlineData: {mimeType: img.mimeType, data: bytesToBase64(img.bytes)}});
    }
    if (mode === "mask" && maskUrl) {
        const mask = parseDataUrl(maskUrl);
        if (mask) {
            parts.push({text: "Mask image (only edit areas marked white in the mask, keep the rest unchanged):"});
            parts.push({inlineData: {mimeType: mask.mimeType, data: bytesToBase64(mask.bytes)}});
        }
    }
    parts.push({text: prompt || "Generate an image."});
    const url = `${geminiBase(conn.baseUrl)}/v1beta/models/${encodeURIComponent(conn.model)}:generateContent`;
    try {
        const resp = await httpRequest(url, {
            method: "POST",
            headers: {"Content-Type": "application/json", "x-goog-api-key": conn.apiKey},
            body: JSON.stringify({
                contents: [{role: "user", parts}],
                generationConfig: {responseModalities: ["TEXT", "IMAGE"]},
            }),
            timeoutMs: 120000,
        });
        const raw = responseFromHttp(resp);
        if (raw.status < 200 || raw.status >= 300) return raw;
        const outParts = raw.json?.candidates?.[0]?.content?.parts || [];
        const data: any[] = [];
        const texts: string[] = [];
        for (const p of outParts) {
            if (p?.inlineData?.data) {
                data.push({b64_json: p.inlineData.data, mimeType: p.inlineData.mimeType || "image/png"});
            } else if (typeof p?.text === "string" && p.text.trim()) {
                texts.push(p.text.trim());
            }
        }
        const json: any = {data, model: conn.model, output_text: texts.join("\n")};
        return {status: raw.status, headers: raw.headers, text: JSON.stringify(json), json, arrayBuffer: null};
    } catch (e) {
        return syntheticResponse(String((e as Error)?.message || e || "Gemini 图像请求失败"), 500);
    }
}

async function imageRaw(plugin: Plugin, request: ExcalidrawAiRequest, mode: "generate" | "transform" | "mask", forceImages = false): Promise<ExcalidrawAiResponse> {
    const state = await loadModelHub(plugin);
    const conn = resolveImageConnection(state, request);
    const prompt = promptOfImageRequest(request);
    if (conn.protocol === "anthropic") {
        return syntheticResponse("Anthropic 协议不支持图像生成。", 400);
    }
    if (conn.protocol === "gemini") {
        return await geminiImageRaw(conn, request, prompt, mode);
    }
    const props = request.imageGenerationProperties || {};
    const n = Math.max(1, Math.min(10, Number(props.n) || 1));
    if (mode !== "generate" || forceImages) {
        const imageField = await binaryFieldOf(request.image, "image");
        if (!imageField) return syntheticResponse(mode === "mask" ? "Mask edits require an input image." : "Image transforms require an input image.", 400);
        const fields: Array<{name: string; value?: string; filename?: string; mimeType?: string; bytes?: Uint8Array}> = [
            {name: "model", value: conn.model},
            {name: "prompt", value: prompt},
            {name: "n", value: String(n)},
            {name: "image", filename: imageField.filename, mimeType: imageField.mimeType, bytes: imageField.bytes},
        ];
        if (props.size) fields.push({name: "size", value: String(props.size)});
        if (props.quality) fields.push({name: "quality", value: String(props.quality)});
        if (mode === "mask" || props.mask) {
            const maskField = await binaryFieldOf(props.mask, "mask");
            if (!maskField) return syntheticResponse("Mask edits require a mask image.", 400);
            fields.push({name: "mask", filename: maskField.filename, mimeType: maskField.mimeType, bytes: maskField.bytes});
        }
        const {body, contentType} = multipartBody(fields);
        const headers: Record<string, string> = {"Content-Type": contentType};
        if (conn.apiKey) headers.Authorization = `Bearer ${conn.apiKey}`;
        try {
            const resp = await httpRequest(openAiImagesUrl(conn.baseUrl, "edits"), {method: "POST", headers, body, timeoutMs: 120000});
            const out = responseFromHttp(resp);
            if (out.json && typeof out.json === "object") out.json.model = conn.model;
            return out;
        } catch (e) {
            return syntheticResponse(String((e as Error)?.message || e || "图像编辑请求失败"), 500);
        }
    }
    const payload: Record<string, any> = {model: conn.model, prompt, n};
    if (props.size) payload.size = String(props.size);
    if (props.quality) payload.quality = String(props.quality);
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (conn.apiKey) headers.Authorization = `Bearer ${conn.apiKey}`;
    try {
        const resp = await httpRequest(openAiImagesUrl(conn.baseUrl, "generations"), {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            timeoutMs: 120000,
        });
        const out = responseFromHttp(resp);
        if (out.json && typeof out.json === "object") out.json.model = conn.model;
        return out;
    } catch (e) {
        return syntheticResponse(String((e as Error)?.message || e || "图像生成请求失败"), 500);
    }
}

/** iframe 脚本运行时通过 postMessage 发来的 AI 请求总入口。 */
export async function handleExcalidrawAiRequest(plugin: Plugin, action: string, request: ExcalidrawAiRequest = {}): Promise<any> {
    switch (action) {
        case "postAI":
        case "postOpenAI": {
            if (request.imageGenerationProperties) {
                const hasImage = Boolean(request.image);
                return await imageRaw(plugin, request, hasImage ? "transform" : "generate", hasImage);
            }
            return await requestTextRaw(plugin, request);
        }
        case "generateAIText":
            return await generateTextResult(plugin, request);
        case "analyzeAIImage": {
            if (!requestHasImageInput(request)) {
                return {response: syntheticResponse("Image analysis requires an input image.", 400), json: {error: {message: "Image analysis requires an input image."}}, content: "", rateLimit: null, rateLimitRemaining: null};
            }
            return await generateTextResult(plugin, request);
        }
        case "generateAIImage":
            return buildGenerateAIImageResult(await imageRaw(plugin, request, "generate"));
        case "transformAIImage":
            if (!request.image) {
                const response = syntheticResponse("Image transforms require an input image.", 400);
                return buildGenerateAIImageResult(response);
            }
            return buildGenerateAIImageResult(await imageRaw(plugin, request, "transform", true));
        case "maskEditAIImage":
            if (!request.image) {
                return buildGenerateAIImageResult(syntheticResponse("Mask edits require an input image.", 400));
            }
            if (!request.imageGenerationProperties?.mask) {
                return buildGenerateAIImageResult(syntheticResponse("Mask edits require a mask image.", 400));
            }
            return buildGenerateAIImageResult(await imageRaw(plugin, request, "mask", true));
        default:
            throw new Error(`未知的 Excalidraw AI 操作：${action}`);
    }
}

function fmtUsageTokens(n: number): string {
    if (!n) return "0";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
    return String(n);
}

export function buildExcalidrawAiUsageMarkdown(usage: ExcalidrawAiUsage): string {
    const textEntries = Object.entries(usage.textModels || {});
    const imageEntries = Object.entries(usage.imageModels || {});
    const lines: string[] = ["# Excalidraw AI Usage", ""];
    if (textEntries.length) {
        lines.push("| Model | Input | Output |", "|---|---:|---:|");
        for (const [model, entry] of textEntries) {
            lines.push(`| ${model} | ${Number(entry.inputTokens || 0).toLocaleString()} | ${Number(entry.outputTokens || 0).toLocaleString()} |`);
        }
        lines.push(`| **Total** | **${Number(usage.totalInputTokens || 0).toLocaleString()}** | **${Number(usage.totalOutputTokens || 0).toLocaleString()}** |`);
    }
    if (imageEntries.length) {
        if (textEntries.length) lines.push("");
        lines.push("| Image Model | Generations |", "|---|---:|");
        for (const [model, entry] of imageEntries) lines.push(`| ${model} | ${Number(entry.generations || 0)} |`);
        lines.push(`| **Total** | **${Number(usage.totalImageGenerations || 0)}** |`);
    }
    if (!textEntries.length && !imageEntries.length) lines.push("No AI usage recorded in this session.");
    return lines.join("\n");
}

/** 打开「Excalidraw AI 用量」对话框（showAIUsageModal 的宿主动作）。 */
export function openExcalidrawAiUsageDialog(usage: ExcalidrawAiUsage): void {
    const textEntries = Object.entries(usage?.textModels || {});
    const imageEntries = Object.entries(usage?.imageModels || {});
    const textRows = textEntries.map(([model, entry]) => `<tr><td>${escapeHtml(model)}</td><td class="syfe-exaiusage__num">${escapeHtml(fmtUsageTokens(entry.inputTokens))}</td><td class="syfe-exaiusage__num">${escapeHtml(fmtUsageTokens(entry.outputTokens))}</td></tr>`).join("");
    const imageRows = imageEntries.map(([model, entry]) => `<tr><td>${escapeHtml(model)}</td><td class="syfe-exaiusage__num">${Number(entry.generations || 0)}</td></tr>`).join("");
    const textTable = textEntries.length
        ? `<h3>文本模型</h3><table class="syfe-exaiusage__table"><thead><tr><th>模型</th><th>输入</th><th>输出</th></tr></thead><tbody>${textRows}<tr class="syfe-exaiusage__total"><td>合计</td><td class="syfe-exaiusage__num">${escapeHtml(fmtUsageTokens(usage.totalInputTokens))}</td><td class="syfe-exaiusage__num">${escapeHtml(fmtUsageTokens(usage.totalOutputTokens))}</td></tr></tbody></table>`
        : "";
    const imageTable = imageEntries.length
        ? `<h3>图像模型</h3><table class="syfe-exaiusage__table"><thead><tr><th>模型</th><th>生成次数</th></tr></thead><tbody>${imageRows}<tr class="syfe-exaiusage__total"><td>合计</td><td class="syfe-exaiusage__num">${Number(usage.totalImageGenerations || 0)}</td></tr></tbody></table>`
        : "";
    const empty = !textEntries.length && !imageEntries.length ? `<p class="syfe-exaiusage__empty">本次会话还没有 AI 用量记录。</p>` : "";
    const label = `AI Usage: ${fmtUsageTokens(usage?.totalInputTokens || 0)}/${fmtUsageTokens(usage?.totalOutputTokens || 0)}${usage?.totalImageGenerations ? ` + ${usage.totalImageGenerations} img${usage.totalImageGenerations > 1 ? "s" : ""}` : ""}`;
    const dialog = new Dialog({
        title: "Excalidraw AI 用量",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-exaiusage" data-exaiusage-ready="1">
            <div class="syfe-exaiusage__summary" data-role="summary">${escapeHtml(label)}</div>
            ${textTable}${imageTable}${empty}
            <p class="syfe-exaiusage__note">用量按当前 Excalidraw 会话统计，不持久化，会话结束自动清零。</p>
            <div class="syfe-exaiusage__actions">
                <button class="b3-button b3-button--outline" data-act="copy">复制为 Markdown</button>
                <button class="b3-button" data-act="ok">确定</button>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const status = root.querySelector("[data-role=\"summary\"]") as HTMLElement | null;
    root.querySelector('[data-act="copy"]')?.addEventListener("click", () => {
        const md = buildExcalidrawAiUsageMarkdown(usage);
        const done = () => {
            showMessage("已复制 AI 用量 Markdown", 1800, "info");
            if (status) status.textContent = "已复制用量 Markdown";
        };
        const fail = () => {
            showMessage("复制失败", 2400, "error");
            if (status) status.textContent = "复制失败";
        };
        try {
            if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(md).then(done, fail);
            } else {
                fail();
            }
        } catch {
            fail();
        }
    });
    root.querySelector('[data-act="ok"]')?.addEventListener("click", () => dialog.destroy());
}

function escapeHtml(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}