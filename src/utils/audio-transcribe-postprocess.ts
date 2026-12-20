// 音频转写 LLM 后处理（参考 audio-recorder 的 llmPostProcess / TranscriptTranslator）
// 纯函数：任务/设置归一化、默认提示词、提示词拼装、翻译逐段分块、编号行协议解析与译文映射、语言文件名标签。
// 不依赖 Obsidian 或网络，便于对话框、转写管线与独立测试复用。

export type LlmPostProcessTask = "cleanup" | "summary" | "custom" | "translate";
export type EffectiveLlmPostProcessTask = LlmPostProcessTask | null;

export const DEFAULT_LLM_MAX_TOKENS = 4096;
export const MIN_LLM_MAX_TOKENS = 512;
export const MAX_LLM_MAX_TOKENS = 200000;
export const TRANSLATION_CHUNK_TOKEN_SHARE = 0.4;
export const DEFAULT_TRANSLATE_TARGET_LANGUAGE = "English";

export const DEFAULT_LLM_CLEANUP_PROMPT =
    "You are an expert transcription editor. You are given a raw, machine-generated transcript. " +
    "Correct punctuation, capitalization, and obvious speech-to-text errors; insert sensible paragraph breaks; " +
    "and remove filler artifacts only when they add no meaning. Do NOT summarize, translate, paraphrase, add, " +
    "or omit content - preserve the speaker's exact wording and meaning. Preserve any speaker labels and " +
    "timestamps exactly as they appear, keeping each on its original line. Return only the corrected transcript " +
    "with no preamble.";

export const DEFAULT_LLM_SUMMARY_PROMPT =
    "You are an expert analyst. Summarize the following transcript into a concise set of key points and any " +
    "action items, as Markdown bullet lists under short headings. Be faithful to the content and do not invent " +
    "details. Return only the summary with no preamble.";

export const DEFAULT_LLM_TRANSLATE_PROMPT =
    "You are an expert translator. You are given a machine-generated transcript, one line per spoken segment, in " +
    "the form number|speaker|text. Translate the text field of every line faithfully, keeping the register and " +
    "meaning of the original; do NOT summarize, merge, split, reorder, or omit lines. Return exactly one line per " +
    "input line, in the same order and the same form, with the number and the speaker label copied over unchanged " +
    "and only the text translated. Add no timestamps and no commentary, and return only the lines with no preamble.";

export const DEFAULT_LLM_CUSTOM_INSTRUCTION =
    "Rewrite the following transcript as clean, well-structured Markdown notes. Preserve the original language " +
    "and meaning, and return only the result with no preamble.";

export const LLM_POST_PROCESS_TASK_LABELS: Record<LlmPostProcessTask, string> = {
    cleanup: "AI 整理",
    summary: "AI 摘要",
    custom: "AI 自定义后处理",
    translate: "AI 翻译",
};

export function normalizeLlmPostProcessTask(raw: unknown): LlmPostProcessTask {
    const value = String(raw ?? "").trim().toLowerCase();
    if (value === "cleanup" || value === "summary" || value === "custom" || value === "translate") return value;
    return "cleanup";
}

export function normalizeLlmMaxTokens(raw: unknown): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_LLM_MAX_TOKENS;
    return Math.min(MAX_LLM_MAX_TOKENS, Math.max(MIN_LLM_MAX_TOKENS, Math.round(value)));
}

export function normalizeTranslateTargetLanguage(raw: unknown): string {
    const value = typeof raw === "string" ? raw.trim() : "";
    return value || DEFAULT_TRANSLATE_TARGET_LANGUAGE;
}

export function effectivePostProcessTask(settings: {
    llmSummary?: boolean;
    postProcessEnabled?: boolean;
    postProcessTask?: unknown;
}): EffectiveLlmPostProcessTask {
    if (settings.postProcessEnabled === true) return normalizeLlmPostProcessTask(settings.postProcessTask);
    if (settings.llmSummary === true) return "summary";
    return null;
}

export function postProcessTaskLabel(task: LlmPostProcessTask): string {
    return LLM_POST_PROCESS_TASK_LABELS[task] || task;
}

export interface PostProcessPromptOptions {
    task: LlmPostProcessTask;
    /** Transcript/result language, used by cleanup and summary prompts. */
    language?: string;
    /** Target language for translation. */
    targetLanguage?: string;
    glossary?: readonly string[];
    cleanupPrompt?: string;
    summaryPrompt?: string;
    translatePrompt?: string;
    customInstruction?: string;
}

export interface LlmPrompt {
    system: string;
    user: string;
}

function cleanupLanguageClause(language?: string): string {
    return language
        ? ` The transcript language is ${language}; respond in that same language.`
        : " Respond in the same language as the transcript.";
}

function cleanupGlossaryClause(glossary?: readonly string[]): string {
    if (!glossary?.length) return "";
    return (
        " Where the transcript garbles one of these names, terms, or " +
        `acronyms, prefer this canonical spelling: ${glossary.join(", ")}. ` +
        "Do not insert terms that were not spoken."
    );
}

function summaryLanguageClause(language?: string): string {
    return language
        ? ` Write the summary in ${language}.`
        : " Write the summary in the same language as the transcript.";
}

function translateLanguageClause(language?: string): string {
    return language
        ? ` Translate into ${language}.`
        : " Translate into English.";
}

/** 拼装与参考插件一致的 provider 无关 system/user 提示词。 */
export function buildPostProcessPrompt(text: string, options: PostProcessPromptOptions): LlmPrompt {
    switch (options.task) {
        case "cleanup":
            return {
                system: (options.cleanupPrompt?.trim() || DEFAULT_LLM_CLEANUP_PROMPT) +
                    cleanupGlossaryClause(options.glossary) +
                    cleanupLanguageClause(options.language),
                user: text,
            };
        case "summary":
            return {
                system: (options.summaryPrompt?.trim() || DEFAULT_LLM_SUMMARY_PROMPT) +
                    summaryLanguageClause(options.language),
                user: text,
            };
        case "custom":
            return {
                system: (options.customInstruction ?? "").trim() || "Process the following transcript as instructed.",
                user: text,
            };
        case "translate":
            return {
                system: (options.translatePrompt?.trim() || DEFAULT_LLM_TRANSLATE_PROMPT) +
                    translateLanguageClause(options.targetLanguage),
                user: text,
            };
        default:
            return {
                system: DEFAULT_LLM_SUMMARY_PROMPT,
                user: text,
            };
    }
}

export interface PostProcessSegment {
    start: number;
    end: number;
    text: string;
    speaker?: string;
}

export interface TranslationChunk {
    indexes: number[];
    text: string;
    tokens: number;
}

/** 粗略 token 估算（与上游按 4 字符/token 的保守估算一致，用于翻译分块与费用估算）。 */
export function estimatePostProcessTokens(text: string): number {
    return Math.max(1, Math.ceil(String(text || "").length / 4));
}

/** 将段落文本压成单行，避免编号行协议被换行破坏。 */
export function sanitizeTranslationText(text: string): string {
    return String(text || "").replace(/\s*\r?\n+\s*/g, " ").trim();
}

function sanitizeTranslationSpeaker(speaker?: string): string {
    return String(speaker || "").replace(/[\r\n|]+/g, " ").trim();
}

/** 逐段编号行：`number|speaker|text`（number 为 1 起原始段号，重试缺失段时保持原编号）。 */
export function translationLineForSegment(index: number, segment: PostProcessSegment): string {
    return `${index + 1}|${sanitizeTranslationSpeaker(segment.speaker)}|${sanitizeTranslationText(segment.text)}`;
}

/** 把待翻译段号集合按输出 token 预算分块；单条超长行独占一块，避免无限循环或截断。 */
export function planTranslationChunks(
    segments: readonly PostProcessSegment[],
    maxTokens: number,
    indexes?: readonly number[],
): TranslationChunk[] {
    const budget = Math.max(1, Math.floor(normalizeLlmMaxTokens(maxTokens) * TRANSLATION_CHUNK_TOKEN_SHARE));
    const sourceIndexes = indexes && indexes.length
        ? indexes.filter(i => Number.isInteger(i) && i >= 0 && i < segments.length)
        : segments.map((_, i) => i);
    const chunks: TranslationChunk[] = [];
    let currentIndexes: number[] = [];
    let currentLines: string[] = [];
    let currentTokens = 0;
    const flush = () => {
        if (!currentIndexes.length) return;
        chunks.push({
            indexes: [...currentIndexes],
            text: currentLines.join("\n"),
            tokens: currentTokens,
        });
        currentIndexes = [];
        currentLines = [];
        currentTokens = 0;
    };
    for (const index of sourceIndexes) {
        const line = translationLineForSegment(index, segments[index]);
        const lineTokens = estimatePostProcessTokens(line);
        if (currentIndexes.length && currentTokens + lineTokens > budget) flush();
        currentIndexes.push(index);
        currentLines.push(line);
        currentTokens += lineTokens;
    }
    flush();
    return chunks;
}

/**
 * 解析模型返回的 `number|speaker|text` 编号行；只接受期望范围内段号，
 * 同一段号出现多次保留第一次，缺少文本的行忽略。模型加 Markdown 围栏也能容错。
 */
export function parseTranslationReply(reply: string, expectedIndexes?: readonly number[]): Record<number, string> {
    const allowed = expectedIndexes && expectedIndexes.length ? new Set(expectedIndexes) : null;
    const out: Record<number, string> = {};
    const lines = String(reply || "").replace(/\r\n?/g, "\n").split("\n");
    for (const rawLine of lines) {
        const line = rawLine.trim().replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/```$/, "").trim();
        if (!line) continue;
        const match = /^(\d+)\s*\|\s*([^|]*?)\s*\|\s*(.*)$/.exec(line);
        if (!match) continue;
        const index = Number(match[1]) - 1;
        if (!Number.isInteger(index) || index < 0) continue;
        if (allowed && !allowed.has(index)) continue;
        const text = match[3].trim();
        if (!text) continue;
        if (out[index] === undefined) out[index] = text;
    }
    return out;
}

export function missingTranslationIndexes(
    segments: readonly PostProcessSegment[],
    translations: Record<number, string>,
): number[] {
    const missing: number[] = [];
    for (let i = 0; i < segments.length; i++) {
        if (translations[i] === undefined) missing.push(i);
    }
    return missing;
}

/** 按解析出的译文映射段落：缺失段保留原文与时间轴。 */
export function applyTranslationToSegments(
    segments: readonly PostProcessSegment[],
    translations: Record<number, string>,
): PostProcessSegment[] {
    return segments.map((seg, index) => ({
        start: seg.start,
        end: seg.end,
        ...(seg.speaker ? {speaker: seg.speaker} : {}),
        text: translations[index] !== undefined ? translations[index] : seg.text,
    }));
}

/** 把语言名压成文件名安全的标签（如 `简体中文`、`English`、`pt-BR`）。 */
export function translationLanguageLabel(language: string): string {
    const label = String(language || "")
        .trim()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-+|-+$/g, "");
    return label || "translation";
}

export function translationOutputFileName(
    audioBase: string,
    language: string,
    formatExt: string,
): string {
    return `${audioBase}.${translationLanguageLabel(language)}.transcript.${formatExt}`;
}