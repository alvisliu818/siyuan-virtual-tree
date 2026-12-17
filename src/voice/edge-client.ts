// Edge 在线语音客户端（渲染层 → daemon /tts/edge）。
// 合成放在 daemon 里用 node:tls 直连微软语音服务，渲染层只负责调用与播放。
export interface EdgeVoiceOption {
    id: string;
    label: string;
}

export const EDGE_VOICES: EdgeVoiceOption[] = [
    {id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 女声 · 活泼"},
    {id: "zh-CN-YunxiNeural", label: "云希 · 男声 · 年轻"},
    {id: "zh-CN-YunyangNeural", label: "云扬 · 男声 · 新闻"},
    {id: "zh-CN-XiaoyiNeural", label: "晓伊 · 女声 · 温柔"},
    {id: "zh-CN-YunjianNeural", label: "云健 · 男声 · 运动"},
    {id: "zh-CN-XiaochenNeural", label: "晓辰 · 女声 · 自然"},
    {id: "zh-CN-XiaohanNeural", label: "晓涵 · 女声 · 知性"},
    {id: "zh-CN-XiaomengNeural", label: "晓梦 · 女声 · 可爱"},
    {id: "zh-CN-XiaomoNeural", label: "晓墨 · 女声 · 冷静"},
    {id: "zh-CN-XiaoqiuNeural", label: "晓秋 · 女声 · 温和"},
    {id: "zh-CN-XiaoruiNeural", label: "晓睿 · 女声 · 成熟"},
    {id: "zh-CN-XiaoyanNeural", label: "晓颜 · 女声 · 甜美"},
    {id: "zh-CN-XiaozhenNeural", label: "晓臻 · 女声 · 端庄"},
    {id: "zh-CN-YunfengNeural", label: "云枫 · 男声 · 成熟"},
    {id: "zh-CN-YunhaoNeural", label: "云皓 · 男声 · 广告"},
    {id: "zh-CN-YunxiaNeural", label: "云夏 · 男声 · 活泼"},
    {id: "zh-CN-YunyeNeural", label: "云野 · 男声 · 稳重"},
    {id: "zh-CN-YunzeNeural", label: "云泽 · 男声 · 老年"},
    {id: "zh-TW-HsiaoChenNeural", label: "曉臻 · 女声 · 台湾"},
    {id: "zh-TW-HsiaoYuNeural", label: "曉雨 · 女声 · 台湾"},
    {id: "zh-TW-YunJheNeural", label: "雲哲 · 男声 · 台湾"},
    {id: "zh-HK-HiuMaanNeural", label: "曉曼 · 女声 · 粤语"},
    {id: "zh-HK-HiuGaaiNeural", label: "曉佳 · 女声 · 粤语"},
    {id: "zh-HK-WanLungNeural", label: "雲龍 · 男声 · 粤语"},
    {id: "en-US-AriaNeural", label: "Aria · Female · US"},
    {id: "en-US-GuyNeural", label: "Guy · Male · US"},
    {id: "en-US-JennyNeural", label: "Jenny · Female · US"},
    {id: "en-GB-SoniaNeural", label: "Sonia · Female · UK"},
];

export interface EdgeSynthesisRequest {
    text: string;
    voice?: string;
    /** Web Speech 风格的 0.5~2 倍速；内部换算为 Edge 的 -50%~+100% */
    rate?: number;
    /** 0~2 音调；内部换算为 -50~+50Hz */
    pitch?: number;
}

export function edgeVoiceFor(requested: string, text: string): string {
    if (requested) return requested;
    const cjk = (String(text || "").match(/[\u3400-\u9fff]/g) || []).length > 0;
    return cjk ? "zh-CN-XiaoxiaoNeural" : "en-US-AriaNeural";
}

export function toEdgeRate(rate: number): number {
    const r = Number.isFinite(Number(rate)) ? Number(rate) : 1;
    return Math.max(-50, Math.min(100, Math.round((r - 1) * 100)));
}

export function toEdgePitch(pitch: number): number {
    return Math.max(-50, Math.min(50, Math.round(((Number.isFinite(pitch) ? pitch : 1) - 1) * 50)));
}

function base64ToBytes(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/** 调 daemon 合成单个片段，返回 MP3 字节。 */
export async function synthesizeEdgeChunk(req: EdgeSynthesisRequest): Promise<Uint8Array> {
    const text = String(req.text || "").trim();
    if (!text) return new Uint8Array(0);
    const {daemonRpc} = await import("../utils/daemon-client");
    const voice = edgeVoiceFor(String(req.voice || ""), text);
    const res = await daemonRpc<{ok?: boolean; audioBase64?: string; error?: string}>(
        "/tts/edge",
        {
            text,
            voice,
            rate: toEdgeRate(req.rate ?? 1),
            pitch: toEdgePitch(req.pitch ?? 1),
        },
        {timeoutMs: 90000},
    );
    if (!res || res.ok === false || !res.audioBase64) {
        throw new Error(res?.error || "Edge 语音没有返回音频");
    }
    return base64ToBytes(res.audioBase64);
}

export function bytesToBlobUrl(bytes: Uint8Array, mime = "audio/mpeg"): string {
    return URL.createObjectURL(new Blob([bytes as unknown as BlobPart], {type: mime}));
}