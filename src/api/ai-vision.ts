// OpenAI 兼容视觉请求:把本地图片转成 data URL,按 Chat Completions 的
// image_url 内容块发送。只在用户主动点「AI 识图」时调用。
import {readBinaryFile} from "./file";
import {getImageMime} from "../constants";
import {chatCompletion, type AiConfig, type AiMessage} from "./ai";
import {IMAGE_INDEX_PROMPT, parseImageIndexContent, type ImageIndexContent} from "./image-index";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const ANALYZE_SYSTEM_PROMPT = "你是思源笔记里的图片分析助手。只根据图片中可见内容回答；看不清或不确定时明确说明，不要编造。";
const INDEX_SYSTEM_PROMPT = "你是思源笔记里的图片索引器。只根据图片中可见内容输出结构化 JSON；看不清或不确定时留空，不要编造。";

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

export async function imageToDataUrl(path: string): Promise<string> {
    const buffer = await readBinaryFile(path);
    if (buffer.byteLength > MAX_IMAGE_BYTES) {
        throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB，视觉接口可能拒绝，已停止发送`);
    }
    const mime = getImageMime(path);
    if (!mime.startsWith("image/")) throw new Error(`不是可识别的图片格式：${mime}`);
    return `data:${mime};base64,${bytesToBase64(new Uint8Array(buffer))}`;
}

async function requestVision(cfg: AiConfig, path: string, systemPrompt: string, userText: string, temperature: number): Promise<string> {
    const dataUrl = await imageToDataUrl(path);
    const messages: AiMessage[] = [
        {role: "system", content: systemPrompt},
        {
            role: "user",
            content: [
                {type: "text", text: userText},
                {type: "image_url", image_url: {url: dataUrl}},
            ],
        },
    ];
    return chatCompletion(cfg, messages, {temperature});
}

export async function analyzeImage(cfg: AiConfig, path: string, prompt: string): Promise<string> {
    return requestVision(
        cfg,
        path,
        ANALYZE_SYSTEM_PROMPT,
        prompt.trim() || "描述这张图片的内容，并指出关键信息。",
        0.7,
    );
}

/**
 * 结构化识图：让模型直接返回索引 JSON，再归一化成固定字段。
 * content 为 null 表示模型输出不是可解析的 JSON（raw 里保留原始输出供 UI 展示）。
 */
export async function analyzeImageStructured(
    cfg: AiConfig,
    path: string,
    extraPrompt = "",
): Promise<{raw: string; content: ImageIndexContent | null}> {
    const extra = extraPrompt.trim();
    const prompt = extra
        ? `${IMAGE_INDEX_PROMPT}\n\n补充要求：${extra}`
        : IMAGE_INDEX_PROMPT;
    const raw = await requestVision(cfg, path, INDEX_SYSTEM_PROMPT, prompt, 0.2);
    return {raw, content: parseImageIndexContent(raw)};
}

