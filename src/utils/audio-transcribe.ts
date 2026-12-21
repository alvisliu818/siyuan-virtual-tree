// 音频转写（参考 audio-recorder 的转写能力，按功能并入现有媒体工具）
// 支持 OpenAI 兼容 Whisper / Mistral Voxtral、Deepgram、Google Gemini，
// 输出 Markdown / TXT / SRT / WebVTT / JSON，并可选用默认 AI 对话模型生成摘要。
// 不新增独立模块目录，也不依赖第三方库。
import {chatCompletion} from "../api/ai";
import {mkdir, readBinaryFile, readTextFile, writeFile} from "../api/file";
import {httpRequest} from "../api/http";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {basename, dirname, extname} from "./path";
import {decodeAudioToBuffer, encodeDecodedRangeToWav, TRANSCRIBE_SAMPLE_RATE} from "./audio-pcm";
import {normalizeLocalWhisperTimeoutMinutes, transcribeLocalWhisperBlob} from "./audio-local-whisper";
import {recordTranscriptOutputs, writeSidecarFailedParts, type SidecarTranscriptNoteOutput, type SidecarTranscriptOutput} from "./media-sidecar";
import {applyStoredSpeakerNamesToTranscript} from "./audio-speaker-rename";
import {loadAudioParticipantSettings, resolveRunParticipants} from "./audio-participants";
import {normalizeProfileSourcePath, readProfileNoteBody} from "./audio-profile-notes";
import {
    getVisibleMarkdownContent,
    insertMarkdownIntoVisibleEditableTab,
    saveMarkdownTabInstance,
} from "../tabs/markdown-tab";
import {buildFileRefMd} from "./file-ref";
import {
    buildTranscriptNoteBlock,
    effectiveTranscriptDestination,
    noteTemplatesFromOptions,
    normalizeTranscriptDestination,
    normalizeTranscriptHeading,
    normalizeTranscriptMarkdownOptions,
    wrapTranscriptNoteInsertion,
    type AudioTranscriptDestination,
    type TranscriptMarkdownOptions,
} from "./audio-transcribe-note";
import {
    normalizeTranscribeChunkMb,
    transcribeDecodedAudioInParts,
    type TranscribePartFailure,
} from "./audio-transcribe-parts";
import {
    advancedBiasUnsupportedReason,
    advancedSkipNotice,
    buildAdvancedSentencePrompt,
    buildContextExtractionPrompt,
    buildContextFromExtractionReply,
    dedupeTerms,
    deepgramBiasMechanism,
    describeDictionaryOmission,
    finalizeContextSentence,
    keepsDetectedLanguage,
    meetsLengthSafeguard,
    normalizeAdvancedMinRatio,
    parseDictionary,
    planAdvancedBias,
    planDictionaryBias,
    type DictionaryBiasPlan,
    type GeneratedContext,
} from "./audio-transcribe-advanced";
import {
    costFromTranscriptResults,
    sharedTranscriptionCostTracker,
    trackLlmTokenEstimate,
    type TranscribeRunCost,
} from "./audio-transcribe-costs";
import {
    applyTranslationToSegments,
    buildPostProcessPrompt,
    DEFAULT_LLM_MAX_TOKENS,
    DEFAULT_LLM_CUSTOM_INSTRUCTION,
    DEFAULT_LLM_SUMMARY_PROMPT,
    DEFAULT_LLM_TRANSLATE_PROMPT,
    DEFAULT_TRANSLATE_TARGET_LANGUAGE,
    effectivePostProcessTask,
    estimatePostProcessTokens,
    missingTranslationIndexes,
    normalizeLlmMaxTokens,
    normalizeLlmPostProcessTask,
    normalizeTranslateTargetLanguage,
    parseTranslationReply,
    planTranslationChunks,
    postProcessTaskLabel,
    translationOutputFileName,
    type LlmPostProcessTask,
} from "./audio-transcribe-postprocess";

import {
    resolvePostProcessPromptForTask,
    type ResolvedPostProcessPrompt,
} from "./audio-postprocess-profiles";

export type AudioTranscribeEngine = "openai" | "deepgram" | "gemini" | "voxtral" | "local";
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
    /** 转写输出去向：仅文件 / 插入当前笔记 / 文件+笔记 / 文件+笔记内链接（默认 file 兼容旧行为） */
    transcriptDestination: AudioTranscriptDestination;
    /** 插入笔记时转写正文上方的标题（空字符串=不插入标题） */
    transcriptHeading: string;
    /** 笔记内转写行是否包含时间戳 */
    transcriptIncludeTimestamps: boolean;
    /** 笔记内时间戳是否渲染为可点击的音频时间链接 */
    transcriptTimestampLinks: boolean;
    /** 笔记内转写行是否包含说话人标签 */
    transcriptIncludeSpeakers: boolean;
    /** 合并连续同一说话人的段落为一行 */
    transcriptMergeConsecutiveSpeaker: boolean;
    /** 时间戳片段模板（{time} 为时间码或链接） */
    transcriptTimestampFormat: string;
    /** 说话人片段模板（{speaker} 为名称） */
    transcriptSpeakerFormat: string;
    /** 行模板（{timestamp} {speaker} {text}） */
    transcriptLineFormat: string;
    /** 快速口述独立转写引擎；空串表示沿用上方转写引擎（参考 audio-recorder 2.3.4 Quick note transcription engine） */
    quickNoteEngine: AudioTranscribeEngine | "";
    /** 快速口述独立接口地址（留空使用所选引擎默认值） */
    quickNoteBaseUrl: string;
    /** 快速口述独立 API Key（留空时仅在与转写引擎相同时沿用 apiKey） */
    quickNoteApiKey: string;
    /** 快速口述独立模型（留空使用所选引擎默认模型） */
    quickNoteModel: string;
    /** 本地 whisper.cpp 可执行文件路径（whisper-cli / whisper-cli.exe，仅桌面端） */
    localWhisperBinaryPath: string;
    /** 本地 whisper.cpp ggml 模型文件路径 */
    localWhisperModelPath: string;
    /** 传给 whisper-cli 的额外参数（可选，按空格/引号解析） */
    localWhisperExtraArgs: string;
    /** 本地单次转写超时（分钟，1–720，默认 120） */
    localWhisperTimeoutMinutes: number;
    /** 实时转写：是否允许在面板中截取所选窗口（参考 audio-recorder liveMarkerScreenshotEnabled） */
    liveMarkerScreenshotEnabled: boolean;
    /** 实时转写：截图目标窗口标题（参考 audio-recorder liveMarkerWindowName） */
    liveMarkerWindowName: string;
    llmSummary: boolean;
    /** 转写完成后是否自动生成 AI 章节（沿用 audio-chapters.json 的指引配置与章节模型） */
    autoChapters: boolean;
    /** 分片大小上限（MB，1–24，默认 24）；音频超过该大小时解码分片转写并把失败分片记入 sidecar.failedParts */
    chunkMb: number;
    /** 自定义词典（多行/Markdown 列表；每行一个专有名词或术语），按引擎限额注入偏置 */
    dictionary: string;
    /** 自定义词典的来源笔记（可选 .md）；设置后每次转写前读取笔记正文替换 dictionary，失败沿用已保存词典 */
    dictionaryNotePath: string;
    /** 是否启用两遍转写：先提取上下文，再用上下文偏置重转一次，并用长度/语言保护决定是否采纳 */
    advancedEnabled: boolean;
    /** 两遍转写长度保护阈值（0.5–1，默认 0.8） */
    advancedMinRatio: number;
    /** 是否显示费用估算并累计会话花费 */
    showCostEstimates: boolean;
    /** 是否启用转写完成后的 LLM 后处理（cleanup/summary/custom/translate） */
    postProcessEnabled: boolean;
    /** LLM 后处理任务（postProcessEnabled=true 时生效；llmSummary=true 仍兼容为 summary） */
    postProcessTask: LlmPostProcessTask;
    /** 翻译任务的目标语言（默认 English） */
    postProcessTargetLanguage: string;
    /** 自定义 cleanup 提示词（留空使用默认） */
    llmCleanupPrompt: string;
    /** 自定义 summary 提示词（留空使用默认） */
    llmSummaryPrompt: string;
    /** 自定义 translate 提示词（留空使用默认） */
    llmTranslatePrompt: string;
    /** 自定义 custom 后处理指令（留空使用默认） */
    llmCustomPrompt: string;
    /** LLM 输出 token 上限（512–200000，默认 4096；翻译分块预算为其 40%） */
    llmMaxTokens: number;
}

export interface AudioTranscribeBias {
    prompt?: string;
    keyterms?: string[];
    mechanism?: "prompt" | "keyterm" | "keywords" | "context_bias";
}

export interface DictionaryRunInfo {
    terms: string[];
    applied: string[];
    omitted: string[];
    reason?: DictionaryBiasPlan["reason"];
    warning: string | null;
}

export interface AdvancedTranscriptionOutcome {
    enabled: boolean;
    status: "improved" | "skipped";
    reason?: "engine-unsupported" | "no-context" | "incomplete-second-pass" | "too-short" | "language-drift" | "failed";
    detail?: string;
    message: string;
    passes: number;
    passesRun: number;
    context?: GeneratedContext;
    bias?: {prompt?: string; keyterms?: string[]};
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
    /** cleanup/custom 后处理结果（Markdown/TXT/JSON 写入，原始转写仍保留对照） */
    postProcessedText?: string;
    postProcessTask?: "cleanup" | "custom";
    postProcessError?: string;
    /** 译文文件标题中标注目标语言 */
    translatedLanguage?: string;
}

export interface PostProcessOutcome {
    task: LlmPostProcessTask;
    status: "applied" | "failed" | "skipped";
    message: string;
    detail?: string;
    model?: string;
    chunks?: number;
    totalSegments?: number;
    translatedSegments?: number;
    missingSegments?: number;
}

export interface TranslationRunInfo {
    language: string;
    outputPath: string;
    content: string;
    text: string;
    segments: AudioTranscriptSegment[];
    chunks: number;
    totalSegments: number;
    translatedSegments: number;
    missingSegments: number;
    model: string;
}

export const AUDIO_TRANSCRIBE_KEY = "audio-transcribe.json";

export const AUDIO_TRANSCRIBE_ENGINE_DEFAULTS: Record<AudioTranscribeEngine, {baseUrl: string; model: string; label: string}> = {
    openai: {baseUrl: "https://api.openai.com/v1", model: "whisper-1", label: "OpenAI 兼容 Whisper"},
    deepgram: {baseUrl: "https://api.deepgram.com/v1", model: "nova-3", label: "Deepgram"},
    gemini: {baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash", label: "Google Gemini"},
    voxtral: {baseUrl: "https://api.mistral.ai/v1", model: "voxtral-mini-latest", label: "Mistral Voxtral"},
    local: {baseUrl: "", model: "local", label: "本地 whisper.cpp（桌面）"},
};

export const VOXTRAL_DIRECT_EXTENSIONS: ReadonlySet<string> = new Set(["mp3", "wav", "m4a", "flac", "ogg"]);
export const VOXTRAL_MAX_REQUEST_BYTES = 1024 * 1024 * 1024;
export const VOXTRAL_MAX_REQUEST_SECONDS = 3 * 60 * 60;
export const VOXTRAL_TRANSCRIBE_MIN_TIMEOUT_MS = 20 * 60 * 1000;

export const DEFAULT_AUDIO_TRANSCRIBE_SETTINGS: AudioTranscribeSettings = {
    version: 1,
    engine: "openai",
    baseUrl: AUDIO_TRANSCRIBE_ENGINE_DEFAULTS.openai.baseUrl,
    apiKey: "",
    model: AUDIO_TRANSCRIBE_ENGINE_DEFAULTS.openai.model,
    quickNoteEngine: "",
    quickNoteBaseUrl: "",
    quickNoteApiKey: "",
    quickNoteModel: "",
    localWhisperBinaryPath: "",
    localWhisperModelPath: "",
    localWhisperExtraArgs: "",
    localWhisperTimeoutMinutes: 120,
    liveMarkerScreenshotEnabled: false,
    liveMarkerWindowName: "",
    language: "",
    diarize: false,
    outputFormat: "md",
    outputDir: "",
    transcriptDestination: "file",
    transcriptHeading: "## 转写",
    transcriptIncludeTimestamps: true,
    transcriptTimestampLinks: true,
    transcriptIncludeSpeakers: true,
    transcriptMergeConsecutiveSpeaker: true,
    transcriptTimestampFormat: "{time}",
    transcriptSpeakerFormat: "**{speaker}**",
    transcriptLineFormat: "{timestamp} {speaker} {text}",
    llmSummary: false,
    autoChapters: false,
    chunkMb: 24,
    dictionary: "",
    dictionaryNotePath: "",
    advancedEnabled: false,
    advancedMinRatio: 0.8,
    showCostEstimates: true,
    postProcessEnabled: false,
    postProcessTask: "cleanup",
    postProcessTargetLanguage: DEFAULT_TRANSLATE_TARGET_LANGUAGE,
    llmCleanupPrompt: "",
    llmSummaryPrompt: "",
    llmTranslatePrompt: "",
    llmCustomPrompt: "",
    llmMaxTokens: DEFAULT_LLM_MAX_TOKENS,
};

function normalizeEngine(raw: unknown): AudioTranscribeEngine {
    const v = String(raw || "").toLowerCase();
    if (v === "deepgram" || v === "gemini" || v === "openai" || v === "voxtral" || v === "local") return v;
    return "openai";
}

function normalizeOptionalEngine(raw: unknown): AudioTranscribeEngine | "" {
    const v = String(raw || "").toLowerCase();
    if (v === "deepgram" || v === "gemini" || v === "openai" || v === "voxtral" || v === "local") return v;
    return "";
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
    const noteOptions = normalizeTranscriptMarkdownOptions({
        includeTimestamps: raw?.transcriptIncludeTimestamps,
        timestampLinks: raw?.transcriptTimestampLinks,
        includeSpeakers: raw?.transcriptIncludeSpeakers,
        mergeConsecutiveSpeaker: raw?.transcriptMergeConsecutiveSpeaker,
        timestampFormat: raw?.transcriptTimestampFormat,
        speakerFormat: raw?.transcriptSpeakerFormat,
        lineFormat: raw?.transcriptLineFormat,
    });
    return {
        version: 1,
        engine,
        baseUrl: baseUrl.replace(/\/+$/, ""),
        apiKey: typeof raw?.apiKey === "string" ? raw.apiKey.trim() : "",
        model,
        quickNoteEngine: normalizeOptionalEngine(raw?.quickNoteEngine),
        quickNoteBaseUrl: typeof raw?.quickNoteBaseUrl === "string" ? raw.quickNoteBaseUrl.trim().replace(/\/+$/, "") : "",
        quickNoteApiKey: typeof raw?.quickNoteApiKey === "string" ? raw.quickNoteApiKey.trim() : "",
        quickNoteModel: typeof raw?.quickNoteModel === "string" ? raw.quickNoteModel.trim() : "",
        localWhisperBinaryPath: typeof raw?.localWhisperBinaryPath === "string" ? raw.localWhisperBinaryPath.trim() : "",
        localWhisperModelPath: typeof raw?.localWhisperModelPath === "string" ? raw.localWhisperModelPath.trim() : "",
        localWhisperExtraArgs: typeof raw?.localWhisperExtraArgs === "string" ? raw.localWhisperExtraArgs.trim() : "",
        localWhisperTimeoutMinutes: normalizeLocalWhisperTimeoutMinutes(raw?.localWhisperTimeoutMinutes),
        liveMarkerScreenshotEnabled: raw?.liveMarkerScreenshotEnabled === true,
        liveMarkerWindowName: typeof raw?.liveMarkerWindowName === "string" ? raw.liveMarkerWindowName.trim() : "",
        language: typeof raw?.language === "string" ? raw.language.trim() : "",
        diarize: raw?.diarize === true,
        outputFormat: normalizeFormat(raw?.outputFormat),
        outputDir: typeof raw?.outputDir === "string" ? raw.outputDir.trim() : "",
        transcriptDestination: normalizeTranscriptDestination(raw?.transcriptDestination),
        transcriptHeading: normalizeTranscriptHeading(raw?.transcriptHeading === undefined ? undefined : raw.transcriptHeading),
        transcriptIncludeTimestamps: noteOptions.includeTimestamps,
        transcriptTimestampLinks: noteOptions.timestampLinks,
        transcriptIncludeSpeakers: noteOptions.includeSpeakers,
        transcriptMergeConsecutiveSpeaker: noteOptions.mergeConsecutiveSpeaker,
        transcriptTimestampFormat: noteOptions.timestampFormat,
        transcriptSpeakerFormat: noteOptions.speakerFormat,
        transcriptLineFormat: noteOptions.lineFormat,
        llmSummary: raw?.llmSummary === true,
        autoChapters: raw?.autoChapters === true,
        chunkMb: normalizeTranscribeChunkMb(raw?.chunkMb),
        dictionary: typeof raw?.dictionary === "string" ? raw.dictionary : "",
        dictionaryNotePath: normalizeProfileSourcePath(raw?.dictionaryNotePath),
        advancedEnabled: raw?.advancedEnabled === true,
        advancedMinRatio: normalizeAdvancedMinRatio(raw?.advancedMinRatio),
        showCostEstimates: raw?.showCostEstimates !== false,
        postProcessEnabled: raw?.postProcessEnabled === true,
        postProcessTask: normalizeLlmPostProcessTask(raw?.postProcessTask),
        postProcessTargetLanguage: normalizeTranslateTargetLanguage(raw?.postProcessTargetLanguage),
        llmCleanupPrompt: typeof raw?.llmCleanupPrompt === "string" ? raw.llmCleanupPrompt.trim() : "",
        llmSummaryPrompt: typeof raw?.llmSummaryPrompt === "string" ? raw.llmSummaryPrompt.trim() : "",
        llmTranslatePrompt: typeof raw?.llmTranslatePrompt === "string" ? raw.llmTranslatePrompt.trim() : "",
        llmCustomPrompt: typeof raw?.llmCustomPrompt === "string" ? raw.llmCustomPrompt.trim() : "",
        llmMaxTokens: normalizeLlmMaxTokens(raw?.llmMaxTokens),
    };
}

export function transcriptMarkdownOptionsFromSettings(settings: AudioTranscribeSettings): TranscriptMarkdownOptions {
    return normalizeTranscriptMarkdownOptions({
        includeTimestamps: settings.transcriptIncludeTimestamps,
        timestampLinks: settings.transcriptTimestampLinks,
        includeSpeakers: settings.transcriptIncludeSpeakers,
        mergeConsecutiveSpeaker: settings.transcriptMergeConsecutiveSpeaker,
        timestampFormat: settings.transcriptTimestampFormat,
        speakerFormat: settings.transcriptSpeakerFormat,
        lineFormat: settings.transcriptLineFormat,
    });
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

/**
 * 快速口述实际使用的转写设置：配置了独立引擎时，用 quickNoteEngine/Model/BaseUrl/ApiKey 覆盖
 * 录音转写设置（参考 audio-recorder 2.3.4「a quick note can be transcribed by an engine of its own」）。
 */
export function quickNoteTranscribeSettings(settings: AudioTranscribeSettings): AudioTranscribeSettings {
    const normalized = normalizeAudioTranscribeSettings(settings);
    const quickEngine = normalized.quickNoteEngine;
    if (!quickEngine) return normalized;
    const defaults = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[quickEngine];
    const sameEngine = quickEngine === normalized.engine;
    return {
        ...normalized,
        engine: quickEngine,
        baseUrl: (normalized.quickNoteBaseUrl || defaults.baseUrl).replace(/\/+$/, ""),
        apiKey: normalized.quickNoteApiKey || (sameEngine ? normalized.apiKey : ""),
        model: normalized.quickNoteModel || defaults.model,
    };
}

/** 快速口述当前生效引擎说明（用于对话框显示）。 */
export function describeQuickNoteTranscriptionSettings(settings: AudioTranscribeSettings): {engine: AudioTranscribeEngine; label: string; model: string; independent: boolean} {
    const effective = quickNoteTranscribeSettings(settings);
    const defaults = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[effective.engine];
    return {
        engine: effective.engine,
        label: defaults.label,
        model: effective.model || defaults.model,
        independent: !!settings.quickNoteEngine,
    };
}

export interface ResolvedTranscriptionDictionary {
    settings: AudioTranscribeSettings;
    /** note=读取来源笔记成功；typed=未配置来源笔记；fallback=来源笔记读取失败沿用已保存词典 */
    source: "typed" | "note" | "fallback";
    notePath?: string;
    error?: string;
}

/** 刷新词典来源笔记到缓存：成功时更新 dictionary，失败保留缓存并返回 error。 */
export async function syncTranscriptionDictionaryNote(settingsInput: AudioTranscribeSettings): Promise<{
    settings: AudioTranscribeSettings;
    changed: boolean;
    unread?: string;
    error?: string;
}> {
    const settings = normalizeAudioTranscribeSettings(settingsInput);
    const notePath = settings.dictionaryNotePath;
    if (!notePath) return {settings, changed: false};
    try {
        const body = await readProfileNoteBody(notePath);
        if (body === settings.dictionary) return {settings, changed: false};
        return {settings: normalizeAudioTranscribeSettings({...settings, dictionary: body}), changed: true};
    } catch (e: any) {
        return {
            settings,
            changed: false,
            unread: notePath,
            error: String(e?.message || e || "无法读取词典来源笔记"),
        };
    }
}

/** 转写前刷新词典来源笔记：成功时用笔记正文（忽略 frontmatter）覆盖 dictionary，失败保留缓存词典。 */
export async function resolveTranscriptionDictionary(plugin: any, settings: AudioTranscribeSettings): Promise<ResolvedTranscriptionDictionary> {
    const normalized = normalizeAudioTranscribeSettings(settings);
    const notePath = normalized.dictionaryNotePath;
    if (!notePath) return {settings: normalized, source: "typed"};
    try {
        const body = await readProfileNoteBody(notePath);
        return {settings: {...normalized, dictionary: body}, source: "note", notePath};
    } catch (e: any) {
        return {
            settings: normalized,
            source: "fallback",
            notePath,
            error: String(e?.message || e || "无法读取词典来源笔记"),
        };
    }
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
        // Windows 盘符/UNC 绝对路径直接使用，不能补成 /data/E:/...（原生 fs 写入会报路径语法错误）
        else if (/^[A-Za-z]:[\\/]/.test(dirRaw) || dirRaw.startsWith("\\\\")) dir = dirRaw.replace(/[\\/]+$/, "");
        else if (dirRaw.startsWith("data/") || dirRaw.startsWith("data\\")) dir = `/${dirRaw.replace(/\\/g, "/")}`.replace(/\/+$/, "");
        else dir = `/data/${dirRaw.replace(/\\/g, "/")}`.replace(/\/+$/, "");
    }
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    return `${dir}/${base}.transcript.${transcriptFormatExt(settings.outputFormat)}`;
}

/** 译文另存为同目录的 `<base>.<语言>.transcript.<ext>`，与原转写及编辑候选区分。 */
export function resolveTranslatedTranscriptOutputPath(
    audioPath: string,
    settings: AudioTranscribeSettings,
    language: string,
): string {
    const primary = resolveTranscriptOutputPath(audioPath, settings);
    const dir = dirname(primary);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    return `${dir}/${translationOutputFileName(base, language, transcriptFormatExt(settings.outputFormat))}`;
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
    blob: Blob, filename: string, settings: AudioTranscribeSettings, bias?: AudioTranscribeBias,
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
        if (bias?.prompt?.trim()) fields.push(["prompt", bias.prompt.trim()]);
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

/** Voxtral 上传容器准备：Mistral 直接接受 mp3/m4a/ogg/flac/wav；webm 等容器先解码为 16 kHz 单声道 WAV。 */
export async function prepareVoxtralUpload(
    filename: string,
    data: Uint8Array,
): Promise<{filename: string; type: string; data: Uint8Array; converted: boolean}> {
    if (data.byteLength > VOXTRAL_MAX_REQUEST_BYTES) {
        throw new Error("音频文件超过 Voxtral 单次请求上限 1 GB");
    }
    const ext = extname(filename).toLowerCase().replace(/^\./, "");
    if (VOXTRAL_DIRECT_EXTENSIONS.has(ext)) {
        return {filename, type: audioMimeOf(filename), data, converted: false};
    }
    const decoded = await decodeAudioToBuffer(data);
    const duration = Number(decoded?.duration) || 0;
    if (duration > VOXTRAL_MAX_REQUEST_SECONDS) {
        throw new Error("音频时长超过 Voxtral 单次请求上限 3 小时，请先分片或裁剪后再转写");
    }
    const {wav} = await encodeDecodedRangeToWav(decoded, 0, duration, TRANSCRIBE_SAMPLE_RATE);
    if (wav.byteLength > VOXTRAL_MAX_REQUEST_BYTES) {
        throw new Error("转换后的 WAV 超过 Voxtral 单次请求上限 1 GB");
    }
    const base = basename(filename).replace(/\.[^.]+$/, "") || filename;
    return {filename: `${base}.wav`, type: "audio/wav", data: new Uint8Array(wav), converted: true};
}

async function transcribeVoxtral(
    blob: Blob, filename: string, settings: AudioTranscribeSettings, bias?: AudioTranscribeBias,
): Promise<AudioTranscriptResult> {
    const uploaded = await prepareVoxtralUpload(filename, new Uint8Array(await blob.arrayBuffer()));
    const base = settings.baseUrl.replace(/\/+$/, "");
    const url = /\/audio\/transcriptions$/i.test(base) ? base : `${base}/audio/transcriptions`;
    const boundary = `----syfeaudio${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    // 只发 segment 粒度（不能与 word 同时发送）；不发送 language，Mistral 文档说明其与 timestamp_granularities 不兼容
    const fields: Array<[string, string]> = [
        ["model", settings.model],
        ["timestamp_granularities", "segment"],
    ];
    if (settings.diarize) fields.push(["diarize", "true"]);
    for (const term of bias?.keyterms || []) {
        if (term.trim()) fields.push(["context_bias", term.trim()]);
    }
    const body = multipartBody(fields, {
        name: "file",
        filename: uploaded.filename,
        type: uploaded.type,
        data: uploaded.data,
    }, boundary);
    const headers: Record<string, string> = {"Content-Type": `multipart/form-data; boundary=${boundary}`};
    if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
    const resp = await httpRequest(url, {
        method: "POST",
        headers,
        body,
        timeoutMs: VOXTRAL_TRANSCRIBE_MIN_TIMEOUT_MS,
    });
    const text = utf8Of(resp);
    if (resp.status < 200 || resp.status >= 300) throw new Error(`转写失败 (${resp.status})：${errorSnippet(text)}`);
    let json: any = null;
    try {
        json = JSON.parse(text);
    } catch {
        return {
            engine: "voxtral",
            model: settings.model,
            language: "",
            text: text.trim(),
            segments: normalizeSegments([], text),
            raw: text,
        };
    }
    const parsed = parseOpenAiResponse(json, text);
    return {
        ...parsed,
        engine: "voxtral",
        model: parsed.model || settings.model,
        language: parsed.language || "",
        raw: json,
    };
}

async function transcribeDeepgram(
    blob: Blob, filename: string, settings: AudioTranscribeSettings, bias?: AudioTranscribeBias,
): Promise<AudioTranscriptResult> {
    const data = new Uint8Array(await blob.arrayBuffer());
    const base = settings.baseUrl.replace(/\/+$/, "");
    const url = /\/listen(\?|$)/i.test(base) ? base : `${base}/listen`;
    const params: string[] = [`model=${encodeURIComponent(settings.model)}`, "smart_format=true", "punctuate=true"];
    if (settings.language) params.push(`language=${encodeURIComponent(settings.language)}`);
    if (settings.diarize) params.push("diarize=true");
    if (bias?.keyterms?.length) {
        const mechanism = bias.mechanism === "keyterm" || bias.mechanism === "keywords"
            ? bias.mechanism
            : deepgramBiasMechanism(settings.model) === "keyterm" ? "keyterm" : "keywords";
        for (const term of bias.keyterms) {
            if (term.trim()) params.push(`${mechanism}=${encodeURIComponent(term.trim())}`);
        }
    }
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
    blob: Blob, filename: string, settings: AudioTranscribeSettings, bias?: AudioTranscribeBias,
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
        bias?.prompt?.trim()
            ? `偏置提示：${bias.prompt.trim()}`
            : bias?.keyterms?.length
                ? `请优先正确拼写以下专有名词与术语：${bias.keyterms.join(", ")}。`
                : "",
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

function dictionaryBiasRequest(settings: AudioTranscribeSettings): AudioTranscribeBias | undefined {
    const glossary = parseDictionary(settings.dictionary);
    if (!glossary.length) return undefined;
    const plan = planDictionaryBias(settings.engine, settings.model, glossary);
    if (!plan.request.prompt && !plan.request.keyterms?.length) return undefined;
    return {
        ...(plan.request.prompt ? {prompt: plan.request.prompt} : {}),
        ...(plan.request.keyterms?.length ? {keyterms: plan.request.keyterms} : {}),
        ...(plan.request.mechanism ? {mechanism: plan.request.mechanism} : {}),
    };
}

function buildAdvancedSecondPassBias(
    settings: AudioTranscribeSettings,
    context: GeneratedContext,
    glossary: readonly string[],
): AudioTranscribeBias | null {
    if (settings.engine === "deepgram") {
        const merged = dedupeTerms([...(context.keyterms || []), ...glossary]);
        const plan = planDictionaryBias("deepgram", settings.model, merged);
        if (!plan.request.keyterms?.length) return null;
        return {
            keyterms: plan.request.keyterms,
            mechanism: plan.request.mechanism === "keywords" ? "keywords" : "keyterm",
        };
    }
    if (settings.engine === "voxtral") {
        const merged = dedupeTerms([...(context.keyterms || []), ...glossary]);
        const plan = planDictionaryBias("voxtral", settings.model, merged);
        if (!plan.request.keyterms?.length) return null;
        return {keyterms: plan.request.keyterms, mechanism: "context_bias"};
    }
    const planned = planAdvancedBias(settings.engine, context);
    let prompt = String(planned.prompt || "").trim();
    if (!prompt) return null;
    // 词典里用户明确配置的词条在第二遍也应保留：追加到句尾（优先保留最有辨识度的尾部词条，超窗从头部裁剪）
    const missingGlossary = glossary.filter(term => !prompt.toLowerCase().includes(term.toLowerCase()));
    if (missingGlossary.length) {
        prompt = finalizeContextSentence(`${prompt} ${missingGlossary.join(", ")}`, context);
    }
    return prompt ? {prompt, mechanism: "prompt"} : null;
}

export async function transcribeAudioBlob(
    blob: Blob,
    filename: string,
    settings: AudioTranscribeSettings,
    onProgress?: (message: string) => void,
    biasOverride?: AudioTranscribeBias,
): Promise<AudioTranscriptResult> {
    const engine = settings.engine;
    const isLocal = engine === "local";
    if (!isLocal && !settings.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(settings.baseUrl)) {
        throw new Error("请先在转写设置中填写 API Key");
    }
    if (!isLocal && !settings.model.trim()) throw new Error("请填写转写模型");
    const bias = biasOverride ?? dictionaryBiasRequest(settings);
    onProgress?.(`正在调用 ${AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[engine].label} 转写…`);
    if (engine === "local") {
        return await transcribeLocalWhisperBlob(blob, settings, {prompt: bias?.prompt});
    }
    if (engine === "deepgram") return await transcribeDeepgram(blob, filename, settings, bias);
    if (engine === "gemini") return await transcribeGemini(blob, filename, settings, bias);
    if (engine === "voxtral") return await transcribeVoxtral(blob, filename, settings, bias);
    return await transcribeOpenAi(blob, filename, settings, bias);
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
            ...(meta.postProcessedText ? {
                postProcessedText: meta.postProcessedText,
                postProcessTask: meta.postProcessTask || "cleanup",
            } : {}),
            ...(meta.postProcessError ? {postProcessError: meta.postProcessError} : {}),
        }, null, 2);
    }
    const summaryBlock = meta.summary
        ? `\n## 摘要\n\n${meta.summary.trim()}\n`
        : meta.summaryError
            ? `\n> AI 摘要生成失败：${meta.summaryError}\n`
            : "";
    if (format === "txt") {
        const lines = segments.map(seg => `${formatClockTime(seg.start)} ${speakerPrefix(seg)}${seg.text}`).join("\n");
        const body = meta.postProcessedText
            ? meta.postProcessedText.trim()
            : settings.diarize || segments.some(s => s.speaker) || segments.some(s => s.start > 0)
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
    const postTitle = meta.postProcessTask === "custom" ? "自定义后处理" : "AI 整理";
    const postProcessBlock = meta.postProcessedText
        ? `\n## ${postTitle}\n\n${meta.postProcessedText.trim()}\n`
        : meta.postProcessError
            ? `\n> LLM 后处理失败：${meta.postProcessError}\n`
            : "";
    return [
        "---",
        `title: ${yamlQuote(`转写：${titleBase}${meta.translatedLanguage ? `（${meta.translatedLanguage}）` : ""}`)}`,
        `audio: ${yamlQuote(`[[${meta.audioPath}]]`)}`,
        `engine: ${result.engine}`,
        `model: ${yamlQuote(result.model || settings.model)}`,
        `language: ${yamlQuote(result.language || settings.language || "")}`,
        `created: ${yamlQuote(created)}`,
        "---",
        "",
        `# ${titleBase} 转写${meta.translatedLanguage ? `（${meta.translatedLanguage}）` : ""}`,
        "",
        `> 音频：[\`${audioName}\`](${meta.audioPath})`,
        ...(missingWarning ? ["", missingWarning] : []),
        summaryBlock,
        postProcessBlock,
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

interface PostProcessModelContext {
    cfg: any;
    modelName: string;
}

async function loadPostProcessModel(plugin: any): Promise<PostProcessModelContext> {
    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置默认对话模型，无法执行 LLM 后处理");
    return {
        cfg: toAiConfig(model),
        modelName: String((model as any)?.model || (model as any)?.name || "default"),
    };
}

interface PostProcessTextRun {
    kind: "text";
    task: "cleanup" | "summary" | "custom";
    text: string;
    model: string;
    calls: number;
}

interface PostProcessTranslationRun {
    kind: "translation";
    language: string;
    segments: AudioTranscriptSegment[];
    text: string;
    chunks: number;
    requests: number;
    retries: number;
    totalSegments: number;
    translatedSegments: number;
    missingSegments: number;
    model: string;
    calls: number;
}

type PostProcessRun = PostProcessTextRun | PostProcessTranslationRun;

async function postProcessChat(
    ctx: PostProcessModelContext,
    settings: AudioTranscribeSettings,
    system: string,
    user: string,
    temperature: number,
): Promise<string> {
    const reply = await chatCompletion(ctx.cfg, [
        {role: "system", content: system},
        {role: "user", content: user},
    ], {temperature, maxTokens: settings.llmMaxTokens});
    const text = String(reply || "").trim();
    if (!text) throw new Error("模型没有返回内容");
    if (settings.showCostEstimates && ctx.modelName) {
        trackLlmTokenEstimate(
            ctx.modelName,
            estimatePostProcessTokens(system) + estimatePostProcessTokens(user),
            estimatePostProcessTokens(text),
        );
    }
    return text;
}

/** 执行选定的 LLM 后处理任务：cleanup/summary/custom 单次调用，translate 按段分块+缺失重试。 */
async function runTranscriptPostProcess(
    plugin: any,
    result: AudioTranscriptResult,
    settings: AudioTranscribeSettings,
    task: LlmPostProcessTask,
    glossary: readonly string[],
    onProgress?: (message: string) => void,
): Promise<PostProcessRun> {
    const ctx = await loadPostProcessModel(plugin);
    const language = result.language || settings.language || "";
    const resolveTaskPrompt = async (typed: string): Promise<string> => {
        const resolved: ResolvedPostProcessPrompt = await resolvePostProcessPromptForTask(plugin, task, typed);
        if (resolved.source === "profile") {
            if (resolved.error) {
                onProgress?.(`提示词档案「${resolved.profileName}」来源笔记读取失败，沿用上次缓存正文：${resolved.error}`);
            } else if (resolved.noteSource === "note") {
                onProgress?.(`已读取提示词档案「${resolved.profileName}」来源笔记：${resolved.notePath}`);
            } else {
                onProgress?.(`使用提示词档案「${resolved.profileName}」`);
            }
        }
        return resolved.source === "profile" ? resolved.prompt : typed;
    };
    if (task !== "translate") {
        const resolvedPrompt = await resolveTaskPrompt(
            task === "cleanup"
                ? settings.llmCleanupPrompt
                : task === "summary"
                    ? settings.llmSummaryPrompt
                    : settings.llmCustomPrompt,
        );
        const prompt = buildPostProcessPrompt(result.text.trim(), {
            task,
            language,
            glossary,
            cleanupPrompt: task === "cleanup" ? resolvedPrompt : settings.llmCleanupPrompt,
            summaryPrompt: task === "summary"
                ? (resolvedPrompt || DEFAULT_LLM_SUMMARY_PROMPT)
                : (settings.llmSummaryPrompt || DEFAULT_LLM_SUMMARY_PROMPT),
            customInstruction: task === "custom"
                ? (resolvedPrompt || DEFAULT_LLM_CUSTOM_INSTRUCTION)
                : (settings.llmCustomPrompt || DEFAULT_LLM_CUSTOM_INSTRUCTION),
        });
        const text = await postProcessChat(ctx, settings, prompt.system, prompt.user, task === "summary" ? 0.2 : 0);
        return {kind: "text", task, text, model: ctx.modelName, calls: 1};
    }
    const targetLanguage = normalizeTranslateTargetLanguage(settings.postProcessTargetLanguage);
    const rawSegments = result.segments.length
        ? result.segments.map(seg => ({...seg}))
        : normalizeSegments([], result.text, result.duration);
    const resolvedTranslatePrompt = await resolveTaskPrompt(settings.llmTranslatePrompt);
    const systemPrompt = buildPostProcessPrompt("", {
        task: "translate",
        targetLanguage,
        translatePrompt: resolvedTranslatePrompt || DEFAULT_LLM_TRANSLATE_PROMPT,
    }).system;
    const chunks = planTranslationChunks(rawSegments, settings.llmMaxTokens);
    const translations: Record<number, string> = {};
    let requests = 0;
    let retries = 0;
    let successfulCalls = 0;
    let lastError = "";
    for (const chunk of chunks) {
        requests += 1;
        try {
            const reply = await postProcessChat(ctx, settings, systemPrompt, chunk.text, 0);
            successfulCalls += 1;
            Object.assign(translations, parseTranslationReply(reply, chunk.indexes));
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
        }
    }
    let missing = missingTranslationIndexes(rawSegments, translations);
    if (missing.length) {
        onProgress?.(`翻译有 ${missing.length} 段缺失，正在重试…`);
        for (const chunk of planTranslationChunks(rawSegments, settings.llmMaxTokens, missing)) {
            requests += 1;
            retries += 1;
            try {
                const reply = await postProcessChat(ctx, settings, systemPrompt, chunk.text, 0);
                successfulCalls += 1;
                Object.assign(translations, parseTranslationReply(reply, chunk.indexes));
            } catch (error) {
                lastError = error instanceof Error ? error.message : String(error);
            }
        }
        missing = missingTranslationIndexes(rawSegments, translations);
    }
    if (!Object.keys(translations).length) {
        throw new Error(lastError || "翻译没有返回可用内容");
    }
    const translatedSegments = applyTranslationToSegments(rawSegments, translations);
    const translatedText = translatedSegments.map(seg => seg.text.trim()).filter(Boolean).join(" ");
    return {
        kind: "translation",
        language: targetLanguage,
        segments: translatedSegments,
        text: translatedText,
        chunks: chunks.length,
        requests,
        retries,
        totalSegments: rawSegments.length,
        translatedSegments: rawSegments.length - missing.length,
        missingSegments: missing.length,
        model: ctx.modelName,
        calls: successfulCalls,
    };
}

interface AdvancedContextCall {
    inputTokens: number;
    outputTokens: number;
}

interface AdvancedContextResult {
    context: GeneratedContext | null;
    model: string;
    calls: AdvancedContextCall[];
}

/** 两遍转写的上下文管线：先提取专名/术语/关键词，再为 prompt 偏置引擎生成一句自然偏置语句。 */
async function generateAdvancedContext(
    plugin: any,
    draftText: string,
    options: {language?: string; glossary: readonly string[]; buildPromptSentence: boolean},
): Promise<AdvancedContextResult> {
    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置默认对话模型，无法生成两遍转写上下文");
    const cfg = toAiConfig(model);
    const modelName = String((model as any).model || (model as any).name || "default");
    const calls: AdvancedContextCall[] = [];
    const extractionPrompt = buildContextExtractionPrompt(draftText, {
        language: options.language,
        glossary: options.glossary,
    });
    const extraction = await chatCompletion(cfg, [
        {
            role: "system",
            content: "你是音频转写上下文分析助手。只输出严格 JSON，不要 Markdown 或解释。",
        },
        {role: "user", content: extractionPrompt},
    ], {temperature: 0});
    calls.push({
        inputTokens: Math.max(1, Math.ceil(extractionPrompt.length / 4)),
        outputTokens: 200,
    });
    const context = buildContextFromExtractionReply(extraction, draftText, options.glossary);
    if (!context) return {context: null, model: modelName, calls};
    if (options.buildPromptSentence) {
        const sentencePrompt = buildAdvancedSentencePrompt(context, options.language);
        let sentence = "";
        try {
            sentence = await chatCompletion(cfg, [
                {
                    role: "system",
                    content: "你是语音识别偏置句生成助手。只输出一句自然语句，不要解释或 Markdown。",
                },
                {role: "user", content: sentencePrompt},
            ], {temperature: 0});
            calls.push({
                inputTokens: Math.max(1, Math.ceil(sentencePrompt.length / 4)),
                outputTokens: 120,
            });
        } catch {
            sentence = "";
        }
        context.promptSentence = finalizeContextSentence(sentence, context);
        if (!context.promptSentence) return {context: null, model: modelName, calls};
    } else if (!context.keyterms.length) {
        return {context: null, model: modelName, calls};
    }
    return {context, model: modelName, calls};
}

/** 口述前检查：引擎配置是否足以发起转写（本地端点不强制 API Key）。 */
export function audioTranscribeReady(settings: AudioTranscribeSettings): {ok: boolean; reason?: string} {
    if (settings.engine === "local") {
        if (!String(settings.localWhisperBinaryPath || "").trim()) return {ok: false, reason: "请先在「音频转写」设置中填写 whisper-cli 可执行文件路径"};
        if (!String(settings.localWhisperModelPath || "").trim()) return {ok: false, reason: "请先在「音频转写」设置中填写 whisper.cpp 模型文件路径"};
        return {ok: true};
    }
    if (!settings.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(settings.baseUrl)) {
        return {ok: false, reason: "请先在「音频转写」设置中填写 API Key（或配置本地转写端点）"};
    }
    if (!settings.model.trim()) return {ok: false, reason: "请先在「音频转写」设置中填写转写模型"};
    return {ok: true};
}

/** 快速口述的可选 AI 润色：交给默认对话模型整理为通顺书面段落/按指定档案要求整理，不添加新信息。 */
export async function rewriteTranscriptText(plugin: any, transcript: string, instruction?: string): Promise<string> {
    const text = String(transcript || "").trim();
    if (!text) return "";
    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置默认对话模型，无法进行 AI 润色");
    const cfg = toAiConfig(model);
    const extra = String(instruction || "").trim();
    const basePrompt = extra
        ? `你是口述转写整理助手。请严格按以下整理要求处理用户的口述转写，保留原意和所有关键信息，修正口语重复和明显转写错误，不要添加转写中没有的内容，不要输出解释，只输出整理后的正文。\n\n整理要求：${extra}`
        : "你是口述转写整理助手。请把用户的语音转写整理为通顺、简洁的书面段落，保留原意和所有关键信息，修正口语重复和明显转写错误，不要添加转写中没有的内容，不要输出解释或 Markdown 标题，只输出整理后的正文。";
    const out = await chatCompletion(cfg, [
        {
            role: "system",
            content: basePrompt,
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
    /** 实际写出的转写文件路径；仅插入笔记且成功时为 ""（未落盘文件） */
    outputPath: string;
    content: string;
    /** 本次生效的输出目的地（无宿主笔记时 note 退化为 file） */
    destination: AudioTranscriptDestination;
    /** 插入转写/链接的宿主笔记路径 */
    notePath?: string;
    /** 是否已把转写正文插入当前笔记 */
    noteInserted?: boolean;
    /** link 目的地是否已把文件链接插入当前笔记 */
    linkInserted?: boolean;
    /** note 目的地无法插入时退化为保存文件 */
    savedAsFallback?: boolean;
    summary?: string;
    summaryError?: string;
    /** 分片转写后仍失败的片段（已写入录音 sidecar.failedParts，可用 retryFailedAudioParts 重试） */
    missingParts?: TranscribePartFailure[];
    /** 分片转写提示（片数/说话人编号可能重置） */
    splitWarning?: string;
    /** 自定义词典在本次引擎/模型上的实际应用情况与限额提示 */
    dictionary?: DictionaryRunInfo;
    /** 两遍转写结果（仅 advancedEnabled 时出现） */
    advanced?: AdvancedTranscriptionOutcome;
    /** 本次转写费用（上报用量或按估算），showCostEstimates=false 时不写入会话累计 */
    cost?: TranscribeRunCost;
    /** LLM 后处理结果（cleanup/summary/custom/translate 或跳过/失败说明） */
    postProcess?: PostProcessOutcome;
    /** 翻译任务写出译文文件后的信息（路径/内容/段落/缺失段数） */
    translation?: TranslationRunInfo;
    /** 重转写自动应用的侧车已存说话人名称 */
    speakerNamesApplied?: Array<{from: string; to: string}>;
    /** 自动应用说话人名称时的冲突/标签变化警告 */
    speakerWarnings?: string[];
}

interface SinglePassOutcome {
    result: AudioTranscriptResult;
    missingParts: TranscribePartFailure[];
    splitWarning: string;
    partCount: number;
}

async function recordAudioFailedPartsBestEffort(audioPath: string, parts: readonly Record<string, unknown>[]): Promise<void> {
    try {
        await writeSidecarFailedParts(audioPath, parts);
    } catch {
        // sidecar 写入失败不影响转写结果
    }
}

async function transcribeDataOnce(
    data: ArrayBuffer | Uint8Array,
    audioPath: string,
    settings: AudioTranscribeSettings,
    biasOverride: AudioTranscribeBias | undefined,
    onProgress: ((message: string) => void) | undefined,
    writeFailureSidecar: boolean,
): Promise<SinglePassOutcome> {
    const mime = audioMimeOf(audioPath);
    const source = data instanceof Uint8Array ? data : new Uint8Array(data);
    const bytes = new Uint8Array(source.byteLength);
    bytes.set(source);
    let result: AudioTranscriptResult;
    let missingParts: TranscribePartFailure[] = [];
    let splitWarning = "";
    let partCount = 1;
    const chunkBytes = settings.chunkMb * 1024 * 1024;
    if (bytes.byteLength > chunkBytes) {
        onProgress?.(`音频超过 ${settings.chunkMb} MB，正在解码并分片转写…`);
        let decoded: any;
        try {
            decoded = await decodeAudioToBuffer(bytes.buffer);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(`音频超过 ${settings.chunkMb} MB 且无法解码用于分片转写：${reason}`);
        }
        const outcome = await transcribeDecodedAudioInParts({
            decoded,
            audioName: audioPath,
            settings,
            transcribeBlob: (blob, filename, progress) =>
                transcribeAudioBlob(blob, filename, settings, progress, biasOverride),
            onProgress,
        });
        result = outcome.result;
        missingParts = outcome.missingParts;
        partCount = outcome.partCount;
        if (outcome.partCount > 1) {
            splitWarning = `音频已按 ${settings.chunkMb} MB 分为 ${outcome.partCount} 片转写${settings.diarize ? "，说话人编号可能在各片重新开始" : ""}`;
        }
        if (!result.text.trim() && result.segments.length === 0 && missingParts.length > 0) {
            if (writeFailureSidecar) {
                await recordAudioFailedPartsBestEffort(audioPath, missingParts as unknown as Record<string, unknown>[]);
            }
            throw new Error(`转写失败：${missingParts[0]?.message || "所有分片均失败"}`);
        }
    } else {
        try {
            const blob = new Blob([bytes.buffer], {type: mime});
            result = await transcribeAudioBlob(blob, basename(audioPath), settings, onProgress, biasOverride);
        } catch (error) {
            if (writeFailureSidecar) {
                const message = error instanceof Error ? error.message : String(error);
                await recordAudioFailedPartsBestEffort(audioPath, [{
                    label: "整段",
                    message,
                    startSeconds: 0,
                }]);
            }
            throw error;
        }
    }
    return {result, missingParts, splitWarning, partCount};
}

function copyBiasForOutcome(bias: AudioTranscribeBias): {prompt?: string; keyterms?: string[]} {
    return {
        ...(bias.prompt ? {prompt: bias.prompt} : {}),
        ...(bias.keyterms?.length ? {keyterms: [...bias.keyterms]} : {}),
    };
}

export async function transcribeAudioFile(
    plugin: any,
    audioPath: string,
    overrides?: Partial<AudioTranscribeSettings>,
    onProgress?: (message: string) => void,
): Promise<TranscribeFileResult> {
    let settings = normalizeAudioTranscribeSettings({...(await loadAudioTranscribeSettings(plugin)), ...(overrides || {})});
    const dictionaryResolved = await resolveTranscriptionDictionary(plugin, settings);
    settings = dictionaryResolved.settings;
    if (dictionaryResolved.error) onProgress?.("词典来源笔记无法读取，沿用已保存的自定义词典");
    onProgress?.("读取音频文件…");
    const data = await readBinaryFile(audioPath);
    const glossary = parseDictionary(settings.dictionary);
    const dictionaryPlan = planDictionaryBias(settings.engine, settings.model, glossary);
    const dictionary: DictionaryRunInfo = {
        terms: glossary,
        applied: dictionaryPlan.applied,
        omitted: dictionaryPlan.omitted,
        ...(dictionaryPlan.reason ? {reason: dictionaryPlan.reason} : {}),
        warning: describeDictionaryOmission(dictionaryPlan),
    };
    const first = await transcribeDataOnce(data, audioPath, settings, undefined, onProgress, true);
    let result = first.result;
    let missingParts = [...first.missingParts];
    let splitWarning = first.splitWarning;
    const passResults: AudioTranscriptResult[] = [first.result];
    let attemptedPasses = 1;
    let advanced: AdvancedTranscriptionOutcome | undefined;
    if (settings.advancedEnabled) {
        const unsupported = advancedBiasUnsupportedReason(settings.engine, settings.model);
        if (unsupported) {
            advanced = {
                enabled: true,
                status: "skipped",
                reason: "engine-unsupported",
                detail: unsupported,
                message: advancedSkipNotice({reason: "engine-unsupported", detail: unsupported}),
                passes: 1,
                passesRun: 1,
            };
            onProgress?.(advanced.message);
        } else if (!result.text.trim()) {
            advanced = {
                enabled: true,
                status: "skipped",
                reason: "no-context",
                message: advancedSkipNotice({reason: "no-context"}),
                passes: 1,
                passesRun: 1,
            };
            onProgress?.(advanced.message);
        } else {
            let context: GeneratedContext | null = null;
            let bias: AudioTranscribeBias | null = null;
            try {
                onProgress?.("正在分析转写初稿，生成两遍转写上下文…");
                const generated = await generateAdvancedContext(plugin, result.text, {
                    language: result.language || settings.language,
                    glossary,
                    buildPromptSentence: settings.engine !== "deepgram",
                });
                if (settings.showCostEstimates) {
                    for (const call of generated.calls) {
                        trackLlmTokenEstimate(generated.model, call.inputTokens, call.outputTokens);
                    }
                }
                context = generated.context;
                if (!context) {
                    advanced = {
                        enabled: true,
                        status: "skipped",
                        reason: "no-context",
                        message: advancedSkipNotice({reason: "no-context"}),
                        passes: 1,
                        passesRun: 1,
                    };
                    onProgress?.(advanced.message);
                } else {
                    bias = buildAdvancedSecondPassBias(settings, context, glossary);
                    if (!bias) {
                        advanced = {
                            enabled: true,
                            status: "skipped",
                            reason: "no-context",
                            message: advancedSkipNotice({reason: "no-context"}),
                            passes: 1,
                            passesRun: 1,
                            context,
                        };
                        onProgress?.(advanced.message);
                    } else {
                        onProgress?.("第二遍：使用上下文偏置重新转写…");
                        attemptedPasses = 2;
                        let second: SinglePassOutcome | null = null;
                        try {
                            second = await transcribeDataOnce(
                                data,
                                audioPath,
                                settings,
                                bias,
                                message => onProgress?.(`第二遍：${message}`),
                                false,
                            );
                        } catch (error) {
                            const detail = error instanceof Error ? error.message : String(error);
                            advanced = {
                                enabled: true,
                                status: "skipped",
                                reason: "failed",
                                detail,
                                message: `两遍转写失败：${detail}，保留第一遍转写结果。`,
                                passes: 1,
                                passesRun: 2,
                                context,
                                bias: copyBiasForOutcome(bias),
                            };
                            onProgress?.(advanced.message);
                        }
                        if (second) {
                            passResults.push(second.result);
                            let rejectReason: "incomplete-second-pass" | "too-short" | "language-drift" | null = null;
                            if (second.missingParts.length > 0 || second.partCount === 0) {
                                rejectReason = "incomplete-second-pass";
                            } else if (!meetsLengthSafeguard(result.text, second.result.text, settings.advancedMinRatio)) {
                                rejectReason = "too-short";
                            } else if (!keepsDetectedLanguage(result.language, second.result.language)) {
                                rejectReason = "language-drift";
                            }
                            if (rejectReason) {
                                advanced = {
                                    enabled: true,
                                    status: "skipped",
                                    reason: rejectReason,
                                    message: advancedSkipNotice({reason: rejectReason, minRatio: settings.advancedMinRatio}),
                                    passes: 1,
                                    passesRun: 2,
                                    context,
                                    bias: copyBiasForOutcome(bias),
                                };
                                onProgress?.(advanced.message);
                            } else {
                                result = second.result;
                                missingParts = [...second.missingParts];
                                splitWarning = second.splitWarning;
                                advanced = {
                                    enabled: true,
                                    status: "improved",
                                    message: "两遍转写已完成：已采用上下文偏置的第二遍结果。",
                                    passes: 2,
                                    passesRun: 2,
                                    context,
                                    bias: copyBiasForOutcome(bias),
                                };
                                onProgress?.(advanced.message);
                            }
                        }
                    }
                }
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                advanced = {
                    enabled: true,
                    status: "skipped",
                    reason: "failed",
                    detail,
                    message: `两遍转写失败：${detail}，保留第一遍转写结果。`,
                    passes: 1,
                    passesRun: attemptedPasses,
                    ...(context ? {context} : {}),
                    ...(bias ? {bias: copyBiasForOutcome(bias)} : {}),
                };
                onProgress?.(advanced.message);
            }
        }
    }
    // 参考 audio-recorder：重转写自动应用侧车已保存的说话人名称，并刷新名单与本次参与者名单。
    // 仅 diarize 且本次结果带说话人标签时生效；侧车损坏/读写失败不阻断转写交付。
    let speakerNamesApplied: Array<{from: string; to: string}> = [];
    let speakerWarnings: string[] = [];
    if (settings.diarize) {
        try {
            const participantSettings = await loadAudioParticipantSettings(plugin);
            const runParticipants = resolveRunParticipants(participantSettings);
            const speakerOutcome = await applyStoredSpeakerNamesToTranscript(audioPath, result.segments || [], {
                participants: runParticipants.names,
                profileId: runParticipants.profileId,
                wholeRecording: true,
            });
            if (speakerOutcome.applied.length) {
                speakerNamesApplied = speakerOutcome.applied;
                const nameMap = new Map(speakerOutcome.applied.map(r => [r.from, r.to]));
                result = {
                    ...result,
                    segments: (result.segments || []).map(seg => {
                        const from = String(seg.speaker || "").trim();
                        const to = from ? nameMap.get(from) : undefined;
                        return to && to !== from ? {...seg, speaker: to} : seg;
                    }),
                };
            }
            speakerWarnings = speakerOutcome.warnings;
            for (const warning of speakerWarnings) onProgress?.(warning);
        } catch {
            // 自动应用名称是尽力而为，失败时保留原始标签
        }
    }
    const postTask = effectivePostProcessTask(settings);
    let summary = "";
    let summaryError = "";
    let postProcessOutcome: PostProcessOutcome | undefined;
    let postProcessedText = "";
    let postProcessTaskUsed: "cleanup" | "custom" | undefined;
    let translationDraft: PostProcessTranslationRun | undefined;
    if (postTask) {
        if (!result.text.trim()) {
            postProcessOutcome = {task: postTask, status: "skipped", message: "转写结果为空，已跳过 LLM 后处理"};
        } else if ((postTask === "cleanup" || postTask === "custom") &&
            (settings.outputFormat === "srt" || settings.outputFormat === "vtt")) {
            postProcessOutcome = {
                task: postTask,
                status: "skipped",
                message: `当前输出格式 ${settings.outputFormat.toUpperCase()} 保留时间轴，已跳过 ${postProcessTaskLabel(postTask)}（仅 Markdown/TXT/JSON 应用）`,
            };
            onProgress?.(postProcessOutcome.message);
        } else {
            onProgress?.(`正在执行${postProcessTaskLabel(postTask)}…`);
            try {
                const run = await runTranscriptPostProcess(plugin, result, settings, postTask, glossary, onProgress);
                if (run.kind === "text") {
                    if (postTask === "summary") {
                        summary = run.text;
                        postProcessOutcome = {
                            task: postTask,
                            status: "applied",
                            message: "AI 摘要已生成",
                            model: run.model,
                        };
                    } else {
                        postProcessedText = run.text;
                        postProcessTaskUsed = postTask === "custom" ? "custom" : "cleanup";
                        const preserveNote = settings.outputFormat === "md" ? "（保留原始转写对照）" : "";
                        postProcessOutcome = {
                            task: postTask,
                            status: "applied",
                            message: `${postProcessTaskLabel(postTask)}已完成${preserveNote}`,
                            model: run.model,
                        };
                    }
                } else {
                    translationDraft = run;
                    const partial = run.missingSegments > 0 ? `，${run.missingSegments} 段保留原文` : "";
                    postProcessOutcome = {
                        task: postTask,
                        status: "applied",
                        message: `${postProcessTaskLabel(postTask)}已完成：${run.translatedSegments}/${run.totalSegments} 段（${run.language}${partial}）`,
                        model: run.model,
                        chunks: run.chunks,
                        totalSegments: run.totalSegments,
                        translatedSegments: run.translatedSegments,
                        missingSegments: run.missingSegments,
                    };
                }
            } catch (e: any) {
                const detail = String(e?.message || e);
                if (postTask === "summary") summaryError = detail;
                postProcessOutcome = {
                    task: postTask,
                    status: "failed",
                    message: `${postProcessTaskLabel(postTask)}失败：${detail}，已保留原始转写`,
                    detail,
                };
            }
            if (postProcessOutcome) onProgress?.(postProcessOutcome.message);
        }
    }
    const rawCost = costFromTranscriptResults(
        settings,
        passResults,
        result.duration ?? first.result.duration ?? null,
        advanced?.passesRun ?? attemptedPasses,
    );
    let cost: TranscribeRunCost = {...rawCost, recorded: false};
    if (settings.showCostEstimates) {
        sharedTranscriptionCostTracker.recordRun(rawCost);
        cost = {...rawCost, recorded: true};
    }
    const content = formatTranscript(result, settings, {
        audioPath,
        ...(summary ? {summary} : {}),
        ...(summaryError ? {summaryError} : {}),
        ...(postProcessedText ? {postProcessedText, postProcessTask: postProcessTaskUsed || "cleanup"} : {}),
        ...(postProcessOutcome?.status === "failed" && postTask && postTask !== "summary"
            ? {postProcessError: postProcessOutcome.detail || postProcessOutcome.message}
            : {}),
        ...(missingParts.length > 0 ? {missingParts} : {}),
    });
    const destination = normalizeTranscriptDestination(settings.transcriptDestination);
    const needsHostNote = destination === "note" || destination === "both" || destination === "link";
    const hostNote = needsHostNote ? getVisibleMarkdownContent(plugin) : null;
    const effectiveDestination = effectiveTranscriptDestination(destination, !!hostNote?.path);
    const wantsNote = effectiveDestination === "note" || effectiveDestination === "both";
    const wantsLink = effectiveDestination === "link";
    const wantsFileInitially = effectiveDestination === "file" || effectiveDestination === "both" || effectiveDestination === "link";
    const filePathCandidate = await uniquePath(resolveTranscriptOutputPath(audioPath, settings));
    const noteOptions = transcriptMarkdownOptionsFromSettings(settings);
    const heading = normalizeTranscriptHeading(settings.transcriptHeading);
    let noteBlock = "";
    if (wantsLink) {
        noteBlock = buildTranscriptNoteBlock({
            heading,
            templates: noteOptions,
            segments: [],
            linkMarkdown: buildFileRefMd({path: filePathCandidate, label: basename(filePathCandidate)}),
        });
    } else if (wantsNote) {
        noteBlock = buildTranscriptNoteBlock({
            heading,
            templates: noteOptions,
            segments: result.segments || [],
            linkBuilder: (seconds, label) => buildFileRefMd({path: audioPath, t: seconds, label}),
            ...(postProcessedText ? {postProcessedText} : {}),
            ...(translationDraft
                ? {translation: {language: translationDraft.language, segments: translationDraft.segments}}
                : {}),
        });
    }
    let outputPath = "";
    let translation: TranslationRunInfo | undefined;
    const writeOutputFiles = async () => {
        if (outputPath) return;
        outputPath = filePathCandidate;
        const dir = dirname(outputPath);
        if (dir) {
            try {
                await mkdir(dir);
            } catch {
                // 目录已存在
            }
        }
        await writeFile(outputPath, content);
        if (!translationDraft) return;
        const translatedResult: AudioTranscriptResult = {
            ...result,
            language: translationDraft.language,
            text: translationDraft.text,
            segments: translationDraft.segments,
        };
        const translatedContent = formatTranscript(translatedResult, settings, {
            audioPath,
            ...(missingParts.length > 0 ? {missingParts} : {}),
            translatedLanguage: translationDraft.language,
        });
        const translatedPath = await uniquePath(
            resolveTranslatedTranscriptOutputPath(audioPath, settings, translationDraft.language),
        );
        const translatedDir = dirname(translatedPath);
        if (translatedDir) {
            try {
                await mkdir(translatedDir);
            } catch {
                // 目录已存在
            }
        }
        await writeFile(translatedPath, translatedContent);
        translation = {
            language: translationDraft.language,
            outputPath: translatedPath,
            content: translatedContent,
            text: translationDraft.text,
            segments: translationDraft.segments,
            chunks: translationDraft.chunks,
            totalSegments: translationDraft.totalSegments,
            translatedSegments: translationDraft.translatedSegments,
            missingSegments: translationDraft.missingSegments,
            model: translationDraft.model,
        };
    };
    if (wantsFileInitially) await writeOutputFiles();
    let notePath = "";
    let noteInserted = false;
    let linkInserted = false;
    if ((wantsNote || wantsLink) && noteBlock && hostNote?.path) {
        const inserted = insertMarkdownIntoVisibleEditableTab(plugin, wrapTranscriptNoteInsertion(noteBlock));
        if (inserted) {
            notePath = inserted.path || hostNote.path;
            if (wantsLink) linkInserted = true;
            else noteInserted = true;
            await saveMarkdownTabInstance(inserted.tab);
        }
    }
    const savedAsFallback = effectiveDestination === "note" && !noteInserted;
    if (savedAsFallback) {
        onProgress?.(`无法插入当前笔记，已改存为文件：${basename(filePathCandidate)}`);
        await writeOutputFiles();
    }
    await recordAudioFailedPartsBestEffort(audioPath, missingParts as unknown as Record<string, unknown>[]);
    try {
        const writtenAt = new Date().toISOString();
        const outputs: SidecarTranscriptOutput[] = [];
        if (outputPath) {
            outputs.push({
                path: outputPath,
                format: settings.outputFormat,
                writtenAt,
            });
        }
        if (translation) {
            outputs.push({
                path: translation.outputPath,
                format: settings.outputFormat,
                writtenAt,
                language: translation.language,
            });
        }
        const notes: SidecarTranscriptNoteOutput[] = [];
        if ((noteInserted || linkInserted) && notePath) {
            notes.push({
                path: notePath,
                heading,
                writtenAt,
                templates: noteTemplatesFromOptions(noteOptions),
            });
        }
        const provenanceLanguage = result.language || settings.language || "";
        await recordTranscriptOutputs(audioPath, outputs, {
            ...(provenanceLanguage ? {language: provenanceLanguage} : {}),
            model: result.model || settings.model,
            createdAt: writtenAt,
        }, notes);
    } catch {
        // sidecar 输出记录失败不影响转写交付
    }
    return {
        result,
        settings,
        outputPath,
        content,
        destination: effectiveDestination,
        ...(notePath ? {notePath} : {}),
        ...(noteInserted ? {noteInserted: true} : {}),
        ...(linkInserted ? {linkInserted: true} : {}),
        ...(savedAsFallback ? {savedAsFallback: true} : {}),
        ...(summary ? {summary} : {}),
        ...(summaryError ? {summaryError} : {}),
        ...(missingParts.length > 0 ? {missingParts} : {}),
        ...(splitWarning ? {splitWarning} : {}),
        dictionary,
        ...(advanced ? {advanced} : {}),
        cost,
        ...(postProcessOutcome ? {postProcess: postProcessOutcome} : {}),
        ...(translation ? {translation} : {}),
        ...(speakerNamesApplied.length ? {speakerNamesApplied} : {}),
        ...(speakerWarnings.length ? {speakerWarnings} : {}),
    };
}