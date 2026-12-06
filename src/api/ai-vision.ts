// OpenAI 兼容视觉请求:把本地图片转成 data URL,按 Chat Completions 的
// image_url 内容块发送。只在用户主动点「AI 识图」时调用。
import {readBinaryFile} from "./file";
import {getImageMime} from "../constants";
import {chatCompletion, type AiConfig, type AiMessage} from "./ai";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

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

export async function analyzeImage(cfg: AiConfig, path: string, prompt: string): Promise<string> {
    const dataUrl = await imageToDataUrl(path);
    const messages: AiMessage[] = [
        {
            role: "system",
            content: "你是思源笔记里的图片分析助手。只根据图片中可见内容回答；看不清或不确定时明确说明，不要编造。",
        },
        {
            role: "user",
            content: [
                {type: "text", text: prompt.trim() || "描述这张图片的内容，并指出关键信息。"},
                {type: "image_url", image_url: {url: dataUrl}},
            ],
        },
    ];
    return chatCompletion(cfg, messages);
}
