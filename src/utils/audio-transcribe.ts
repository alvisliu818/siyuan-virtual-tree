// 音频转写（参考 audio-recorder 的转写能力，按功能并入现有媒体工具）
// 支持 OpenAI 兼容 Whisper / Mistral Voxtral、Deepgram、Google Gemini，
// 输出 Markdown / TXT / SRT / WebVTT / JSON，并可选用默认 AI 对话模型生成摘要。
// 不新增独立模块目录，也不依赖第三方库。
import {chatCompletion} from "../api/ai";
import {mkdir, readBinaryFile, readTextFile, writeFile} from "../api/file";
import {httpRequest} from "../api/http";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {basename, dirname, extname} from "./path";
import {decodeAudioToBuffer} from "./audio-pcm";
import {writeSidecarFailedParts} from "./media-sidecar";
import {
    normalizeTranscribeChunkMb,
    transcribeDecodedAudioInParts,
    type TranscribePartFailure,
} from "./audio-transcribe-parts";

export type AudioTranscribeEngine = "openai" | "deepgram" | "gemini";
export type AudioTranscriptFormat = "md" | "txt" | "srt" | "vtt" | "json";

export interface AudioTranscribeSettings {
    version: 1;
    engine: AudioTranscribeEngine;
    baseUrl: string;
    apiKey: string;
    model: string;
    language: string;
    diarize: boolean;
    outputFormat: AudioTranscriptFormat;
    outputDir: string;
    llmSummary: boolean;
    /** 转写完成后是否自动生成 AI 章节（沿用 audio-chapters.json 的指引配置与章节模型） */
    autoChapters: boolean;
    /** 分片大小上限（MB，1–24，默认 24）；音频超过该大小时解码分片转写并把失败分片记入 sidecar.failedParts */
    chunkMb: number;
}

export interface AudioTranscriptSegment {
    start: number;
    end: number;
    text: string;
    speaker?: string;
}

export interface AudioTranscriptResult {
    engine: AudioTranscribeEngine;
    model: string;
    language: string;
    text: string;
    segments: AudioTranscriptSegment[];
    duration?: number;
    raw?: any;
}

export interface AudioTranscriptMeta {
    audioPath: string;
    summary?: string;
    summaryError?: string;
    created?: string;
    missingParts?: readonly TranscribePartFailure[];
}

export const AUDIO_TRANSCRIBE_KEY = "audio-transcribe.json";

export const AUDIO_TRANSCRIBE_ENGINE_DEFAULTS: Record<AudioTranscribeEngine, {baseUrl: string; model: string; label: string}> = {
    openai: {baseUrl: "https://api.openai.com/v1", model: "whisper-1", label: "OpenAI 兼容 Whisper"},
    deepgram: {baseUrl: "https://api.deepgram.com/v1", model: "nova-3", label: "Deepgram"},
    gemini: {baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash", label: "Google Gemini"},
};

export const DEFAULT_AUDIO_TRANSCRIBE_SETTINGS: AudioTranscribeSettings = {
    version: 1,
    engine: "openai",
    baseUrl: AUDIO_TRANSCRIBE_ENGINE_DEFAULTS.openai.baseUrl,
    apiKey: "",
    model: AUDIO_TRANSCRIBE_ENGINE_DEFAULTS.openai.model,
    language: "",
    diarize: false,
    outputFormat: "md",
    outputDir: "",
    llmSummary: false,
    autoChapters: false,
    chunkMb: 24,
};

function normalizeEngine(raw: unknown): AudioTranscribeEngine {
    const v = String(raw || "").toLowerCase();
    if (v === "deepgram" || v === "gemini" || v === "openai") return v;
    return "openai";
}

function normalizeFormat(raw: unknown): AudioTranscriptFormat {
    const v = String(raw || "").toLowerCase();
    if (v === "md" || v === "markdown") return "md";
    if (v === "txt" || v === "text") return "txt";
    if (v === "srt") return "srt";
    if (v === "vtt" || v === "webvtt") return "vtt";
    if (v === "json") return "json";
    return "md";
}

export function normalizeAudioTranscribeSettings(raw: any): AudioTranscribeSettings {
    const engine = normalizeEngine(raw?.engine);
    const defaults = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[engine];
    const baseUrl = typeof raw?.baseUrl === "string" && raw.baseUrl.trim() ? raw.baseUrl.trim() : defaults.baseUrl;
    const model = typeof raw?.model === "string" && raw.model.trim() ? raw.model.trim() : defaults.model;
    return {
        version: 1,
        engine,
        baseUrl: baseUrl.replace(/\/+$/, ""),
        apiKey: typeof raw?.apiKey === "string" ? raw.apiKey.trim() : "",
        model,
        language: typeof raw?.language === "string" ? raw.language.trim() : "",
        diarize: raw?.diarize === true,
        outputFormat: normalizeFormat(raw?.outputFormat),
        outputDir: typeof raw?.outputDir === "string" ? raw.outputDir.trim() : "",
        llmSummary: raw?.llmSummary === true,
        autoChapters: raw?.autoChapters === true,
        chunkMb: normalizeTranscribeChunkMb(raw?.chunkMb),
    };
}

export async function loadAudioTranscribeSettings(plugin?: any): Promise<AudioTranscribeSettings> {
    if (!plugin?.loadData) return {...DEFAULT_AUDIO_TRANSCRIBE_SETTINGS};
    try {
        const raw = await plugin.loadData(AUDIO_TRANSCRIBE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        return normalizeAudioTranscribeSettings(src || {});
    } catch {
        return {...DEFAULT_AUDIO_TRANSCRIBE_SETTINGS};
    }
}

export async function saveAudioTranscribeSettings(plugin: any, settings: AudioTranscribeSettings): Promise<AudioTranscribeSettings> {
    const normalized = normalizeAudioTranscribeSettings(settings);
    if (plugin?.saveData) await plugin.saveData(AUDIO_TRANSCRIBE_KEY, normalized);
    return normalized;
}

export function audioMimeOf(path: string): string {
    const ext = extname(path).toLowerCase().replace(/^\./, "");
    switch (ext) {
        case "wav": return "audio/wav";
        case "mp3": return "audio/mpeg";
        case "m4a": return "audio/mp4";
        case "mp4": return "audio/mp4";
        case "aac": return "audio/aac";
        case "flac": return "audio/flac";
        case "ogg":
        case "oga":
        case "opus": return "audio/ogg";
        case "webm": return "audio/webm";
        default: return "application/octet-stream";
    }
}

export function transcriptFormatExt(format: AudioTranscriptFormat): string {
    return format === "md" ? "md" : format;
}

export function resolveTranscriptOutputPath(audioPath: string, settings: AudioTranscribeSettings): string {
    const dirRaw = settings.outputDir.trim();
    let dir = dirname(audioPath);
    if (dirRaw) {
        if (dirRaw.startsWith("/")) dir = dirRaw.replace(/\/+$/, "");
        else if (dirRaw.startsWith("data/")) dir = `/${dirRaw}`.replace(/\/+$/, "");
        else dir = `/data/${dirRaw}`.replace(/\/+$/, "");
    }
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    return `${dir}/${base}.transcript.${transcriptFormatExt(settings.outputFormat)}`;
}

function encoder(): TextEncoder {
    return new TextEncoder();
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + step)));
    }
    return btoa(binary);
}

function utf8Of(resp: {bytes: ArrayBuffer}): string {
    return new TextDecoder().decode(new Uint8Array(resp.bytes));
}

function errorSnippet(text: string): string {
    return (text || "").replace(/\s+/g, " ").trim().slice(0, 300);
}

function multipartBody(
    fields: Array<[string, string]>,
    file: {name: string; filename: string; type: string; data: Uint8Array},
    boundary: string,
): Uint8Array {
    const enc = encoder();
    const parts: Uint8Array[] = [];
    for (const [name, value] of fields) {
        parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    const safeName = file.filename.replace(/["\r\n]/g, "_");
    parts.push(enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${safeName}"\r\n` +
        `Content-Type: ${file.type || "application/octet-stream"}\r\n\r\n`,
    ));
    parts.push(file.data);
    parts.push(enc.encode(`\r\n--${boundary}--\r\n`));
    return concatBytes(parts);
}

function normalizeSegments(raw: any, text: string, duration?: number): AudioTranscriptSegment[] {
    const list: AudioTranscriptSegment[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (!item || typeof item !== "object") continue;
            const t = String(item.text ?? item.transcript ?? "").trim();
            if (!t) continue;
            const start = Number(item.start ?? item.startTime ?? 0) || 0;
            const end = Number(item.end ?? item.endTime ?? start) || start;
            const speakerRaw = item.speaker ?? item.speakerLabel ?? item.speaker_label;
            let speaker: string | undefined;
            if (speakerRaw !== undefined && speakerRaw !== null && String(speakerRaw).trim()) {
                const rawSpeaker = String(speakerRaw).trim();
                speaker = /^\d+$/.test(rawSpeaker) ? `说话人 ${Number(rawSpeaker) + 1}` : rawSpeaker;
            }
            list.push({start: Math.max(0, start), end: Math.max(start, end), text: t, ...(speaker ? {speaker} : {})});
        }
    }
    if (!list.length && text.trim()) {
        list.push({start: 0, end: Math.max(0, duration || 0), text: text.trim()});
    }
    return list;
}

function parseOpenAiResponse(json: any, fallbackText: string): AudioTranscriptResult {
    const text = String(json?.text ?? fallbackText ?? "").trim();
    const duration = typeof json?.duration === "number" ? json.duration : undefined;
    const segments = normalizeSegments(json?.segments, text, duration);
    // Whisper 分段有时不含末尾空白，统一补全 speaker 无
    return {
        engine: "openai",
        model: String(json?.model || ""),
        language: String(json?.language || ""),
        text,
        segments,
        duration,
        raw: json,
    };
}

async function transcribeOpenAi(
    blob: Blob, filename: string, settings: AudioTranscribeSettings,
): Promise<AudioTranscriptResult> {
    const data = new Uint8Array(await blob.arrayBuffer());
    const base = settings.baseUrl.replace(/\/+$/, "");
    const url = /\/audio\/transcriptions$/i.test(base) ? base : `${base}/audio/transcriptions`;
    const types: string[] = ["verbose_json", "json"];
    let lastStatus = 0;
    let lastText = "";
    for (const responseFormat of types) {
        const boundary = `----syfeaudio${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
        const fields: Array<[string, string]> = [["model", settings.model], ["response_format", responseFormat]];
        if (settings.language) fields.push(["language", settings.language]);
        const body = multipartBody(fields, {
            name: "file",
            filename,
            type: blob.type || audioMimeOf(filename),
            data,
        }, boundary);
        const headers: Record<string, string> = {"Content-Type": `multipart/form-data; boundary=${boundary}`};
        if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
        const resp = await httpRequest(url, {method: "POST", headers, body, timeoutMs: 300_000});
        const text = utf8Of(resp);
        lastStatus = resp.status;
        lastText = text;
        if (resp.status >= 200 && resp.status < 300) {
            let json: any = null;
            try {
                json = JSON.parse(text);
            } catch {
                return {
                    engine: "openai",
                    model: settings.model,
                    language: settings.language,
                    text: text.trim(),
                    segments: normalizeSegments([], text),
                    raw: text,
                };
            }
            const result = parseOpenAiResponse(json, text);
            if (!result.model) result.model = settings.model;
            if (!result.language) result.language = settings.language;
            return result;
        }
        // 某些 OpenAI 兼容端点不支持 verbose_json，退回普通 json 再试一次
        if (responseFormat === "verbose_json" && (resp.status === 400 || resp.status === 404 || resp.status === 422)) continue;
        break;
    }
    throw new Error(`转写失败 (${lastStatus})：${errorSnippet(lastText)}`);
}

async function transcribeDeepgram(
    blob: Blob, filename: string, settings: AudioTranscribeSettings,
): Promise<AudioTranscriptResult> {
    const data = new Uint8Array(await blob.arrayBuffer());
    const base = settings.baseUrl.replace(/\/+$/, "");
    const url = /\/listen(\?|$)/i.test(base) ? base : `${base}/listen`;
    const params: string[] = [`model=${encodeURIComponent(settings.model)}`, "smart_format=true", "punctuate=true"];
    if (settings.language) params.push(`language=${encodeURIComponent(settings.language)}`);
    if (settings.diarize) params.push("diarize=true");
    const fullUrl = `${url}?${params.join("&")}`;
    const headers: Record<string, string> = {
        "Content-Type": blob.type || audioMimeOf(filename),
        Authorization: `Token ${settings.apiKey}`,
    };
    const resp = await httpRequest(fullUrl, {method: "POST", headers, body: data, timeoutMs: 300_000});
    const text = utf8Of(resp);
    if (resp.status < 200 || resp.status >= 300) throw new Error(`转写失败 (${resp.status})：${errorSnippet(text)}`);
    let json: any;
    try {
        json = JSON.parse(text);
    } catch {
        throw new Error("Deepgram 返回的不是有效 JSON");
    }
    const alt = json?.results?.channels?.[0]?.alternatives?.[0] || {};
    const plain = String(alt.transcript || "").trim();
    const utterances = Array.isArray(json?.results?.utterances) ? json.results.utterances : null;
    let segments: AudioTranscriptSegment[] = [];
    if (utterances && utterances.length) {
        segments = normalizeSegments(utterances.map((u: any) => ({
            start: u.start,
            end: u.end,
            text: u.transcript,
            speaker: settings.diarize ? u.speaker : undefined,
        })), plain);
    } else if (plain) {
        segments = normalizeSegments([], plain);
    }
    // 无 utterances 但开启分离时，根据 words 的 speaker 合并连续片段
    if (!utterances?.length && settings.diarize && Array.isArray(alt.words)) {
        let current: AudioTranscriptSegment | null = null;
        const merged: AudioTranscriptSegment[] = [];
        for (const w of alt.words) {
            const word = String(w?.punctuated_word ?? w?.word ?? "").trim();
            if (!word) continue;
            const sp = w?.speaker !== undefined ? `说话人 ${Number(w.speaker) + 1}` : undefined;
            if (!current || current.speaker !== sp) {
                if (current) merged.push(current);
                current = {start: Number(w.start) || 0, end: Number(w.end) || Number(w.start) || 0, text: word, ...(sp ? {speaker: sp} : {})};
            } else {
                current.text += `${current.text.match(/[A-Za-z0-9]$/) && /^[A-Za-z0-9]/.test(word) ? " " : ""}${word}`;
                current.end = Number(w.end) || current.end;
            }
        }
        if (current) merged.push(current);
        if (merged.length) segments = merged;
    }
    return {
        engine: "deepgram",
        model: settings.model,
        language: String(json?.results?.channels?.[0]?.detected_language || settings.language || ""),
        text: plain || segments.map(s => s.text).join(" ").trim(),
        segments,
        duration: typeof json?.metadata?.duration === "number" ? json.metadata.duration : undefined,
        raw: json,
    };
}

function parseJsonLoose(text: string): any | null {
    const trimmed = String(text || "").trim();
    if (!trimmed) return null;
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    if (candidate.startsWith("{")) {
        try {
            return JSON.parse(candidate);
        } catch {
            // ignore
        }
    }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
        try {
            return JSON.parse(candidate.slice(start, end + 1));
        } catch {
            // ignore
        }
    }
    return null;
}

async function transcribeGemini(
    blob: Blob, filename: string, settings: AudioTranscribeSettings,
): Promise<AudioTranscriptResult> {
    const data = new Uint8Array(await blob.arrayBuffer());
    const base = settings.baseUrl.replace(/\/+$/, "");
    const url = /:generateContent$/i.test(base)
        ? base
        : `${base}/models/${encodeURIComponent(settings.model)}:generateContent`;
    const mime = blob.type || audioMimeOf(filename);
    const prompt = [
        "你是一个音频转写引擎。请转写下面的音频内容。",
        "只输出 JSON，不要 Markdown 代码块，格式：",
        '{"text":"完整转写文本","language":"检测到的语言代码","segments":[{"start":0,"end":1.2,"text":"片段文本","speaker":"说话人 1"}]}',
        settings.language ? `优先使用语言：${settings.language}。` : "",
        settings.diarize ? "请区分说话人，并在每个 segment 的 speaker 字段标注「说话人 1」「说话人 2」等。" : "不需要区分说话人，不要输出 speaker 字段。",
        "时间单位为秒，尽量按自然句切分。",
    ].filter(Boolean).join("\n");
    const body = JSON.stringify({
        contents: [{
            role: "user",
            parts: [
                {text: prompt},
                {inline_data: {mime_type: mime, data: bytesToBase64(data)}},
            ],
        }],
        generationConfig: {temperature: 0, responseMimeType: "application/json"},
    });
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (settings.apiKey) headers["x-goog-api-key"] = settings.apiKey;
    const resp = await httpRequest(url, {method: "POST", headers, body, timeoutMs: 300_000});
    const text = utf8Of(resp);
    if (resp.status < 200 || resp.status >= 300) throw new Error(`转写失败 (${resp.status})：${errorSnippet(text)}`);
    let envelope: any;
    try {
        envelope = JSON.parse(text);
    } catch {
        throw new Error("Gemini 返回的不是有效 JSON");
    }
    const partTexts = (envelope?.candidates?.[0]?.content?.parts || [])
        .map((p: any) => String(p?.text || ""))
        .join("")
        .trim();
    const loose = parseJsonLoose(partTexts);
    const plain = loose && typeof loose === "object" ? String(loose.text || "").trim() : partTexts;
    const segments = normalizeSegments(loose?.segments, plain);
    return {
        engine: "gemini",
        model: settings.model,
        language: String(loose?.language || settings.language || ""),
        text: plain,
        segments,
        duration: segments.length ? Math.max(...segments.map(s => s.end)) : undefined,
        raw: envelope,
    };
}

export async function transcribeAudioBlob(
    blob: Blob,
    filename: string,
    settings: AudioTranscribeSettings,
    onProgress?: (message: string) => void,
): Promise<AudioTranscriptResult> {
    const engine = settings.engine;
    if (!settings.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(settings.baseUrl)) {
        throw new Error("请先在转写设置中填写 API Key");
    }
    if (!settings.model.trim()) throw new Error("请填写转写模型");
    onProgress?.(`正在调用 ${AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[engine].label} 转写…`);
    if (engine === "deepgram") return await transcribeDeepgram(blob, filename, settings);
    if (engine === "gemini") return await transcribeGemini(blob, filename, settings);
    return await transcribeOpenAi(blob, filename, settings);
}

function pad2(n: number): string {
    return String(Math.floor(n)).padStart(2, "0");
}

export function formatSrtTime(sec: number): string {
    const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    const milli = ms % 1000;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(milli).padStart(3, "0")}`;
}

function formatVttTime(sec: number): string {
    return formatSrtTime(sec).replace(",", ".");
}

export function formatClockTime(sec: number): string {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

function speakerPrefix(seg: AudioTranscriptSegment): string {
    return seg.speaker ? `[${seg.speaker}] ` : "";
}

function yamlQuote(value: string): string {
    return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

export function formatTranscript(
    result: AudioTranscriptResult,
    settings: AudioTranscribeSettings,
    meta: AudioTranscriptMeta,
): string {
    const segments = result.segments.length ? result.segments : normalizeSegments([], result.text, result.duration);
    const format = settings.outputFormat;
    if (format === "srt") {
        return segments.map((seg, i) =>
            `${i + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${speakerPrefix(seg)}${seg.text}\n`,
        ).join("\n");
    }
    if (format === "vtt") {
        return `WEBVTT\n\n${segments.map(seg =>
            `${formatVttTime(seg.start)} --> ${formatVttTime(seg.end)}\n${speakerPrefix(seg)}${seg.text}\n`,
        ).join("\n")}`;
    }
    if (format === "json") {
        return JSON.stringify({
            audio: meta.audioPath,
            engine: result.engine,
            model: result.model || settings.model,
            language: result.language || settings.language,
            duration: result.duration ?? null,
            text: result.text,
            segments,
            ...(meta.summary ? {summary: meta.summary} : {}),
            ...(meta.summaryError ? {summaryError: meta.summaryError} : {}),
        }, null, 2);
    }
    const summaryBlock = meta.summary
        ? `\n## 摘要\n\n${meta.summary.trim()}\n`
        : meta.summaryError
            ? `\n> AI 摘要生成失败：${meta.summaryError}\n`
            : "";
    if (format === "txt") {
        const lines = segments.map(seg => `${formatClockTime(seg.start)} ${speakerPrefix(seg)}${seg.text}`).join("\n");
        const body = settings.diarize || segments.some(s => s.speaker) || segments.some(s => s.start > 0)
            ? lines || result.text
            : result.text;
        const summary = meta.summary ? `\n\n摘要\n${meta.summary.trim()}\n` : "";
        return `${body}${summary}`;
    }
    // md
    const audioName = basename(meta.audioPath);
    const titleBase = audioName.replace(/\.[^.]+$/, "");
    const created = meta.created || new Date().toISOString().slice(0, 16).replace("T", " ");
    const segmentLines = segments.map(seg =>
        `- **${formatClockTime(seg.start)}**${seg.speaker ? ` **${seg.speaker}**` : ""}：${seg.text.replace(/\n+/g, " ")}`,
    ).join("\n");
    const missingLabels = (meta.missingParts || []).map(part => part.label).join(", ");
    const missingWarning = meta.missingParts && meta.missingParts.length > 0
        ? `> [!warning] 转写不完整：${missingLabels} 未能转写，以下内容缺少这些片段；可在录音面板点击「重试失败片段」补齐。`
        : "";
    return [
        "---",
        `title: ${yamlQuote(`转写：${titleBase}`)}`,
        `audio: ${yamlQuote(`[[${meta.audioPath}]]`)}`,
        `engine: ${result.engine}`,
        `model: ${yamlQuote(result.model || settings.model)}`,
        `language: ${yamlQuote(result.language || settings.language || "")}`,
        `created: ${yamlQuote(created)}`,
        "---",
        "",
        `# ${titleBase} 转写`,
        "",
        `> 音频：[\`${audioName}\`](${meta.audioPath})`,
        ...(missingWarning ? ["", missingWarning] : []),
        summaryBlock,
        "## 转写全文",
        "",
        result.text.trim(),
        "",
        "## 分段转写",
        "",
        segmentLines,
        "",
    ].join("\n");
}

export async function summarizeTranscriptText(plugin: any, transcript: string): Promise<string> {
    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置默认对话模型，无法生成 AI 摘要");
    const cfg = toAiConfig(model);
    const text = await chatCompletion(cfg, [
        {
            role: "system",
            content: "你是会议纪要与音频转写整理助手。请用中文简洁准确地总结，不要编造转写中没有的内容。",
        },
        {
            role: "user",
            content: `请总结以下音频转写内容，输出要点列表（含关键决定、待办事项与重要时间点，如有）。\n\n${transcript.slice(0, 60_000)}`,
        },
    ], {temperature: 0.2});
    return String(text || "").trim();
}

/** 口述前检查：引擎配置是否足以发起转写（本地端点不强制 API Key）。 */
export function audioTranscribeReady(settings: AudioTranscribeSettings): {ok: boolean; reason?: string} {
    if (!settings.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(settings.baseUrl)) {
        return {ok: false, reason: "请先在「音频转写」设置中填写 API Key（或配置本地转写端点）"};
    }
    if (!settings.model.trim()) return {ok: false, reason: "请先在「音频转写」设置中填写转写模型"};
    return {ok: true};
}

/** 快速口述的可选 AI 润色：交给默认对话模型整理为通顺书面段落，不添加新信息。 */
export async function rewriteTranscriptText(plugin: any, transcript: string): Promise<string> {
    const text = String(transcript || "").trim();
    if (!text) return "";
    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置默认对话模型，无法进行 AI 润色");
    const cfg = toAiConfig(model);
    const out = await chatCompletion(cfg, [
        {
            role: "system",
            content: "你是口述转写整理助手。请把用户的语音转写整理为通顺、简洁的书面段落，保留原意和所有关键信息，修正口语重复和明显转写错误，不要添加转写中没有的内容，不要输出解释或 Markdown 标题，只输出整理后的正文。",
        },
        {
            role: "user",
            content: text.slice(0, 60_000),
        },
    ], {temperature: 0.2});
    return String(out || "").trim();
}

async function uniquePath(path: string): Promise<string> {
    try {
        await readTextFile(path);
    } catch {
        return path;
    }
    const ext = extname(path);
    const stem = path.slice(0, path.length - ext.length);
    for (let i = 2; i < 1000; i++) {
        const next = `${stem}-${i}${ext}`;
        try {
            await readTextFile(next);
        } catch {
            return next;
        }
    }
    return `${stem}-${Date.now()}${ext}`;
}

export interface TranscribeFileResult {
    result: AudioTranscriptResult;
    settings: AudioTranscribeSettings;
    outputPath: string;
    content: string;
    summary?: string;
    summaryError?: string;
    /** 分片转写后仍失败的片段（已写入录音 sidecar.failedParts，可用 retryFailedAudioParts 重试） */
    missingParts?: TranscribePartFailure[];
    /** 分片转写提示（片数/说话人编号可能重置） */
    splitWarning?: string;
}

async function recordAudioFailedPartsBestEffort(audioPath: string, parts: readonly Record<string, unknown>[]): Promise<void> {
    try {
        await writeSidecarFailedParts(audioPath, parts);
    } catch {
        // sidecar 写入失败不影响转写结果
    }
}

export async function transcribeAudioFile(
    plugin: any,
    audioPath: string,
    overrides?: Partial<AudioTranscribeSettings>,
    onProgress?: (message: string) => void,
): Promise<TranscribeFileResult> {
    const settings = normalizeAudioTranscribeSettings({...(await loadAudioTranscribeSettings(plugin)), ...(overrides || {})});
    onProgress?.("读取音频文件…");
    const data = await readBinaryFile(audioPath);
    const mime = audioMimeOf(audioPath);
    let result: AudioTranscriptResult;
    let missingParts: TranscribePartFailure[] = [];
    let splitWarning = "";
    const chunkBytes = settings.chunkMb * 1024 * 1024;
    if (data.byteLength > chunkBytes) {
        onProgress?.(`音频超过 ${settings.chunkMb} MB，正在解码并分片转写…`);
        let decoded: any;
        try {
            decoded = await decodeAudioToBuffer(data);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(`音频超过 ${settings.chunkMb} MB 且无法解码用于分片转写：${reason}`);
        }
        const outcome = await transcribeDecodedAudioInParts({
            decoded,
            audioName: audioPath,
            settings,
            transcribeBlob: (blob, filename, progress) =>
                transcribeAudioBlob(blob, filename, settings, progress),
            onProgress,
        });
        result = outcome.result;
        missingParts = outcome.missingParts;
        if (outcome.partCount > 1) {
            splitWarning = `音频已按 ${settings.chunkMb} MB 分为 ${outcome.partCount} 片转写${settings.diarize ? "，说话人编号可能在各片重新开始" : ""}`;
        }
        if (!result.text.trim() && result.segments.length === 0 && missingParts.length > 0) {
            await recordAudioFailedPartsBestEffort(audioPath, missingParts as unknown as Record<string, unknown>[]);
            throw new Error(`转写失败：${missingParts[0]?.message || "所有分片均失败"}`);
        }
    } else {
        try {
            const blob = new Blob([data], {type: mime});
            result = await transcribeAudioBlob(blob, basename(audioPath), settings, onProgress);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await recordAudioFailedPartsBestEffort(audioPath, [{
                label: "整段",
                message,
                startSeconds: 0,
            }]);
            throw error;
        }
    }
    let summary = "";
    let summaryError = "";
    if (settings.llmSummary && result.text.trim()) {
        onProgress?.("正在生成 AI 摘要…");
        try {
            summary = await summarizeTranscriptText(plugin, result.text);
        } catch (e: any) {
            summaryError = String(e?.message || e);
        }
    }
    const content = formatTranscript(result, settings, {
        audioPath,
        ...(summary ? {summary} : {}),
        ...(summaryError ? {summaryError} : {}),
        ...(missingParts.length > 0 ? {missingParts} : {}),
    });
    const outputPath = await uniquePath(resolveTranscriptOutputPath(audioPath, settings));
    const dir = dirname(outputPath);
    if (dir) {
        try {
            await mkdir(dir);
        } catch {
            // 目录已存在
        }
    }
    await writeFile(outputPath, content);
    await recordAudioFailedPartsBestEffort(audioPath, missingParts as unknown as Record<string, unknown>[]);
    return {
        result,
        settings,
        outputPath,
        content,
        ...(summary ? {summary} : {}),
        ...(summaryError ? {summaryError} : {}),
        ...(missingParts.length > 0 ? {missingParts} : {}),
        ...(splitWarning ? {splitWarning} : {}),
    };
}