// 把朗读文本按句切段、逐段用 Edge TTS 合成并导出为一个 MP3 文件。
import {prepareSpeakText, splitSpeakChunks, type VoiceSettings} from "./tts-engine";
import {edgeVoiceFor, synthesizeEdgeChunk} from "./edge-client";

function safeFileName(title: string): string {
    const clean = String(title || "朗读").replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 80);
    return clean || "朗读";
}

export async function exportEdgeMp3(
    rawText: string,
    title: string,
    settings: VoiceSettings,
    opts: {prepared?: boolean; onProgress?: (done: number, total: number) => void; signal?: AbortSignal} = {},
): Promise<void> {
    const text = opts.prepared ? String(rawText || "") : prepareSpeakText(rawText, settings, title);
    const chunks = splitSpeakChunks(text, 900);
    if (!chunks.length) throw new Error("没有可导出的文本");
    const parts: Uint8Array[] = [];
    const voice = edgeVoiceFor(settings.edgeVoice || "", text);
    for (let i = 0; i < chunks.length; i++) {
        if (opts.signal?.aborted) throw new Error("导出已取消");
        opts.onProgress?.(i, chunks.length);
        const bytes = await synthesizeEdgeChunk({
            text: chunks[i],
            voice,
            rate: settings.rate,
            pitch: settings.pitch,
        });
        if (bytes.length) parts.push(bytes);
    }
    opts.onProgress?.(chunks.length, chunks.length);
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        merged.set(part, offset);
        offset += part.length;
    }
    const blob = new Blob([merged as unknown as BlobPart], {type: "audio/mpeg"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeFileName(title)}.mp3`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}