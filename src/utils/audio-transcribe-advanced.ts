// 音频转写高级偏置工具（参考 audio-recorder 的 dictionary / dictionaryBias / advancedBias / contextPipeline）
// 提供：自定义词典解析与按引擎限额规划（Whisper prompt 224 token 窗口、Deepgram Nova-3 keyterm / 旧模型 keywords、
// Gemini 指令上下文）；两遍转写的上下文提取解析、初稿模糊校验、偏置句生成与长度/语言保护。
// 全部为纯函数，便于单元测试与在现有 audio-transcribe 管线中复用。

export type TranscribeEngineId = "openai" | "deepgram" | "gemini" | "voxtral" | "local";
export type DictionaryBiasMechanismId = "prompt" | "keyterm" | "keywords" | "context_bias";
export type DeepgramBiasMechanism = "keyterm" | "keywords" | null;

export const WHISPER_PROMPT_TOKEN_LIMIT = 224;
export const DEEPGRAM_KEYTERM_LIMIT = 100;
export const DEEPGRAM_KEYTERM_TOKEN_LIMIT = 500;
export const DEEPGRAM_KEYWORDS_LIMIT = 100;
export const VOXTRAL_CONTEXT_BIAS_LIMIT = 100;
export const DICTIONARY_JOIN_SEPARATOR = ", ";

export const DEFAULT_ADVANCED_SECOND_PASS_MIN_RATIO = 0.8;
export const MIN_ADVANCED_SECOND_PASS_MIN_RATIO = 0.5;
export const MAX_ADVANCED_SECOND_PASS_MIN_RATIO = 1;

export const NAME_MATCH_THRESHOLD = 0.85;
export const JARGON_MATCH_THRESHOLD = 0.9;
export const CONTEXT_SAMPLE_MAX_CHARS = 12000;
export const CONTEXT_MAX_TERMS_PER_CATEGORY = 25;
const MAX_TERM_CHARS = 80;
const EMPTY_ANSWER_PATTERN = /^(none|nothing|empty|n\/a|没有|无|-|\u2013|\u2014)\.?$/i;

export type DictionaryOmissionReason =
    | "model-unsupported"
    | "keyterm-limit"
    | "keywords-limit"
    | "keyterm-token-budget"
    | "context-bias-limit"
    | "prompt-window";

export interface DictionaryRequestBias {
    prompt?: string;
    keyterms?: string[];
    mechanism?: DictionaryBiasMechanismId;
}

export interface DictionaryBiasPlan {
    applied: string[];
    omitted: string[];
    reason?: DictionaryOmissionReason;
    request: DictionaryRequestBias;
    mechanism?: DictionaryBiasMechanismId;
}

export interface GeneratedContext {
    topic: string;
    names: string[];
    jargon: string[];
    acronyms: string[];
    promptSentence: string;
    keyterms: string[];
}

export interface AdvancedBiasPlan {
    prompt?: string;
    keyterms?: string[];
}

const UTF8_ENCODER = new TextEncoder();

function stripListMarker(line: string): string {
    let term = line.trim();
    term = term.replace(/^[-*+]\s+\[[ xX]\]\s+/, "");
    term = term.replace(/^[-*+•]+\s+/, "").replace(/^\(?\d+[.)]\s+/, "");
    term = term.replace(/^["'`«]+/, "").replace(/["'`»]+$/, "");
    term = term.replace(/[,;]+$/, "").trim();
    return term;
}

/** 把多行（或 Markdown 列表）词典文本解析为去重词条，保持首次出现顺序。 */
export function parseDictionary(raw: string): string[] {
    const lines = String(raw || "").split(/\r?\n/);
    const terms: string[] = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // Markdown 标题不是词条（词库可维护在笔记中）
        if (/^#{1,6}\s+/.test(trimmed)) continue;
        const term = stripListMarker(trimmed);
        if (term) terms.push(term);
    }
    return dedupeTerms(terms);
}

/** 去空白、去大小写不敏感重复，保留首次拼写。 */
export function dedupeTerms(terms: readonly string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of terms) {
        const term = String(raw || "").trim();
        if (!term) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(term);
    }
    return result;
}

/** UTF-8 字节数：字节级 BPE 分词器 token 数的安全上界。 */
export function tokenUpperBound(text: string): number {
    return UTF8_ENCODER.encode(String(text || "")).length;
}

/** 最长片段优先匹配模型名（与参考 matchRate 一致）。 */
export function matchRate<T>(
    rates: readonly [string, T][],
    model: string,
): T | undefined {
    const normalized = String(model || "").trim().toLowerCase();
    let best: {length: number; value: T} | undefined;
    for (const [fragment, value] of rates) {
        if (normalized.includes(fragment) && (!best || fragment.length > best.length)) {
            best = {length: fragment.length, value};
        }
    }
    return best?.value;
}

export function deepgramBiasMechanism(model: string): DeepgramBiasMechanism {
    const normalized = String(model || "").trim().toLowerCase();
    if (normalized.startsWith("nova-3")) return "keyterm";
    if (normalized.startsWith("whisper")) return null;
    return "keywords";
}

function termsWithinBudget(
    terms: string[],
    tokenBudget: number,
    withSeparators: boolean,
    maxCount = Number.POSITIVE_INFINITY,
): string[] {
    const sep = withSeparators ? tokenUpperBound(DICTIONARY_JOIN_SEPARATOR) : 0;
    const applied: string[] = [];
    let tokens = 0;
    for (const term of terms) {
        if (applied.length >= maxCount) break;
        const next = tokens + (applied.length ? sep : 0) + tokenUpperBound(term);
        if (next > tokenBudget) break;
        applied.push(term);
        tokens = next;
    }
    return applied;
}

export function termsWithinWhisperPrompt(terms: string[]): string[] {
    return termsWithinBudget(terms, WHISPER_PROMPT_TOKEN_LIMIT, true);
}

export function termsWithinDeepgramKeyterm(terms: string[]): string[] {
    return termsWithinBudget(terms, DEEPGRAM_KEYTERM_TOKEN_LIMIT, false, DEEPGRAM_KEYTERM_LIMIT);
}

/** 单条词典词条编码为 Voxtral context_bias 形式：空白/逗号替换为下划线，纯下划线丢弃。 */
function voxtralContextBiasEntry(term: string): string {
    const encoded = String(term || "").trim().replace(/[,\s]+/g, "_");
    return encoded && !/^_+$/.test(encoded) ? encoded : "";
}

/** Voxtral context_bias 最终发送的词条（编码、去重并截断到 100 条）。 */
export function voxtralContextBiasTerms(terms: readonly string[]): string[] {
    const encoded = (terms || []).map(voxtralContextBiasEntry).filter(entry => entry.length > 0);
    return dedupeTerms(encoded).slice(0, VOXTRAL_CONTEXT_BIAS_LIMIT);
}

/** 取编码后不超过 Voxtral context_bias 100 条上限的前缀（返回用户原始拼写，供提示）。 */
export function termsWithinVoxtralContextBias(terms: readonly string[]): string[] {
    const entries = new Set<string>();
    const applied: string[] = [];
    for (const term of terms || []) {
        const entry = voxtralContextBiasEntry(term).toLowerCase();
        if (entry && !entries.has(entry)) {
            if (entries.size === VOXTRAL_CONTEXT_BIAS_LIMIT) break;
            entries.add(entry);
        }
        applied.push(term);
    }
    return applied;
}

/** 按引擎机制与限额规划词典偏置请求；被丢弃词条会带原因，供界面提示。 */
export function planDictionaryBias(
    engine: TranscribeEngineId,
    model: string,
    rawTerms: readonly string[],
): DictionaryBiasPlan {
    const terms = dedupeTerms(rawTerms || []);
    if (!terms.length) {
        return {applied: [], omitted: [], request: {}};
    }
    if (engine === "openai" || engine === "local") {
        const applied = termsWithinWhisperPrompt(terms);
        const omitted = terms.slice(applied.length);
        const request: DictionaryRequestBias = applied.length
            ? {prompt: applied.join(DICTIONARY_JOIN_SEPARATOR), mechanism: "prompt"}
            : {};
        return {
            applied,
            omitted,
            ...(omitted.length ? {reason: "prompt-window" as const} : {}),
            request,
            mechanism: "prompt",
        };
    }
    if (engine === "gemini") {
        const applied = [...terms];
        // Gemini 将词条折入指令上下文，没有硬性条数上限
        return {
            applied,
            omitted: [],
            request: {
                prompt: `请优先使用以下专有名词、术语与缩写的正确拼写：${applied.join(DICTIONARY_JOIN_SEPARATOR)}。`,
                mechanism: "prompt",
            },
            mechanism: "prompt",
        };
    }
    if (engine === "voxtral") {
        const applied = termsWithinVoxtralContextBias(terms);
        const omitted = terms.slice(applied.length);
        const entries = voxtralContextBiasTerms(applied);
        return {
            applied,
            omitted,
            ...(omitted.length ? {reason: "context-bias-limit" as const} : {}),
            request: entries.length
                ? {keyterms: entries, mechanism: "context_bias"}
                : {},
            mechanism: "context_bias",
        };
    }
    const mechanism = deepgramBiasMechanism(model);
    if (mechanism === null) {
        return {
            applied: [],
            omitted: [...terms],
            reason: "model-unsupported",
            request: {},
        };
    }
    if (mechanism === "keyterm") {
        const applied = termsWithinDeepgramKeyterm(terms);
        const omitted = terms.slice(applied.length);
        let reason: DictionaryOmissionReason | undefined;
        if (omitted.length) {
            const countSlice = terms.slice(0, DEEPGRAM_KEYTERM_LIMIT);
            const tokenSlice = termsWithinBudget(terms, DEEPGRAM_KEYTERM_TOKEN_LIMIT, false);
            reason = tokenSlice.length < countSlice.length ? "keyterm-token-budget" : "keyterm-limit";
        }
        return {
            applied,
            omitted,
            ...(reason ? {reason} : {}),
            request: applied.length
                ? {keyterms: applied, mechanism: "keyterm"}
                : {},
            mechanism: "keyterm",
        };
    }
    const applied = terms.slice(0, DEEPGRAM_KEYWORDS_LIMIT);
    const omitted = terms.slice(applied.length);
    return {
        applied,
        omitted,
        ...(omitted.length ? {reason: "keywords-limit" as const} : {}),
        request: applied.length
            ? {keyterms: applied, mechanism: "keywords"}
            : {},
        mechanism: "keywords",
    };
}

/** 把被丢弃词条的原因转成中文提示；全部应用时返回 null。 */
export function describeDictionaryOmission(plan: DictionaryBiasPlan): string | null {
    if (!plan.omitted.length || !plan.reason) return null;
    const total = plan.applied.length + plan.omitted.length;
    switch (plan.reason) {
        case "model-unsupported":
            return "自定义词典未生效：当前 Deepgram 模型不支持偏置，请选择 Nova 系列模型。";
        case "keyterm-limit":
            return `自定义词典：仅发送前 ${plan.applied.length}/${total} 个词（Deepgram 单次最多 ${DEEPGRAM_KEYTERM_LIMIT} 个 keyterm）。`;
        case "keywords-limit":
            return `自定义词典：仅发送前 ${plan.applied.length}/${total} 个词（当前 Deepgram 模型单次最多 ${DEEPGRAM_KEYWORDS_LIMIT} 个 keywords）。`;
        case "keyterm-token-budget":
            return `自定义词典：仅发送前 ${plan.applied.length}/${total} 个词（Deepgram keyterm 总 token 上限 ${DEEPGRAM_KEYTERM_TOKEN_LIMIT}，请缩短长词）。`;
        case "context-bias-limit":
            return `自定义词典：仅发送前 ${plan.applied.length}/${total} 个词（单次上下文偏置最多 ${VOXTRAL_CONTEXT_BIAS_LIMIT} 个词）。`;
        case "prompt-window":
            return `自定义词典：仅 ${plan.applied.length}/${total} 个词能放入 Whisper 提示窗口，其余未发送，请精简词典。`;
    }
}

/** 归一化两遍转写长度保护阈值（0.5–1，非法回退 0.8）。 */
export function normalizeAdvancedMinRatio(raw: unknown): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < MIN_ADVANCED_SECOND_PASS_MIN_RATIO || n > MAX_ADVANCED_SECOND_PASS_MIN_RATIO) {
        return DEFAULT_ADVANCED_SECOND_PASS_MIN_RATIO;
    }
    return Math.round(n * 100) / 100;
}

/** 两遍转写是否真的会执行（引擎/模型支持偏置才执行，避免白花 LLM 费用）。 */
export function advancedBiasUnsupportedReason(engine: TranscribeEngineId, model: string): string | null {
    if (engine === "deepgram" && deepgramBiasMechanism(model) === null) {
        return "当前 Deepgram 模型不支持偏置";
    }
    return null;
}

export function advancedTwoPassWillRun(settings: {
    advancedEnabled?: boolean;
    engine: TranscribeEngineId;
    model: string;
}): boolean {
    return settings.advancedEnabled === true && advancedBiasUnsupportedReason(settings.engine, settings.model) === null;
}

/** 两遍转写长度保护：第二遍文本不得短于第一遍的 minRatio（非法阈值回退 0.8）。 */
export function meetsLengthSafeguard(baselineText: string, secondPassText: string, minRatio: number): boolean {
    const ratio = normalizeAdvancedMinRatio(minRatio);
    const baseline = String(baselineText || "");
    const second = String(secondPassText || "");
    return second.length >= baseline.length * ratio;
}

/** 两遍转写语言保护：两边都未知时不判定；任一侧未知不拦截；否则需一致。 */
export function keepsDetectedLanguage(baselineLanguage: string | undefined, secondPassLanguage: string | undefined): boolean {
    const a = String(baselineLanguage || "").trim().toLowerCase();
    const b = String(secondPassLanguage || "").trim().toLowerCase();
    if (!a || !b) return true;
    return a === b;
}

/** 将上下文路由到引擎的偏置通道：Deepgram 用词条表，其余用自然语句。 */
export function planAdvancedBias(engine: TranscribeEngineId, context: GeneratedContext): AdvancedBiasPlan {
    if (engine === "deepgram") {
        const keyterms = dedupeTerms(context.keyterms || []);
        return keyterms.length ? {keyterms} : {};
    }
    if (engine === "voxtral") {
        const keyterms = dedupeTerms(context.keyterms || []);
        return keyterms.length ? {keyterms} : {};
    }
    const prompt = String(context.promptSentence || "").trim();
    return prompt ? {prompt} : {};
}

export function advancedSkipNotice(outcome: {
    reason: "engine-unsupported" | "no-context" | "incomplete-second-pass" | "too-short" | "language-drift" | "failed";
    detail?: string;
    minRatio?: number;
}): string {
    switch (outcome.reason) {
        case "engine-unsupported":
            return `已跳过两遍转写：${outcome.detail || "当前引擎/模型不支持偏置"}，保留第一遍转写结果。`;
        case "no-context":
            return "两遍转写未找到可用上下文，保留第一遍转写结果。";
        case "incomplete-second-pass":
            return "第二遍转写不完整，保留第一遍转写结果。";
        case "too-short": {
            const pct = Math.round(normalizeAdvancedMinRatio(outcome.minRatio) * 100);
            return `第二遍转写文本过短（未达到第一遍的 ${pct}%），保留第一遍转写结果。`;
        }
        case "language-drift":
            return "第二遍转写语言发生变化，保留第一遍转写结果。";
        case "failed":
            return "两遍转写失败，保留第一遍转写结果。";
    }
}

export function tokenizeWords(text: string): string[] {
    return String(text || "").match(/[\p{L}\p{N}]+(?:['./-][\p{L}\p{N}]+)*/gu) ?? [];
}

/** 归一化 Levenshtein 相似度 [0,1]。 */
export function similarity(a: string, b: string): number {
    const left = String(a || "").toLowerCase();
    const right = String(b || "").toLowerCase();
    if (left === right) return 1;
    const maxLength = Math.max(left.length, right.length);
    if (maxLength === 0) return 1;
    let previous = Array.from({length: right.length + 1}, (_, i) => i);
    for (let i = 1; i <= left.length; i++) {
        const current = [i];
        for (let j = 1; j <= right.length; j++) {
            current[j] = Math.min(
                (previous[j] ?? 0) + 1,
                (current[j - 1] ?? 0) + 1,
                (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1),
            );
        }
        previous = current;
    }
    return 1 - (previous[right.length] ?? 0) / maxLength;
}

export function countFuzzyOccurrences(term: string, textWords: readonly string[], threshold: number): number {
    const termWords = tokenizeWords(term);
    if (!termWords.length) return 0;
    const joined = termWords.join(" ");
    let count = 0;
    for (let i = 0; i + termWords.length <= textWords.length; i++) {
        const window = textWords.slice(i, i + termWords.length).join(" ");
        if (similarity(joined, window) >= threshold) count++;
    }
    return count;
}

export function filterHeardTerms(
    terms: readonly string[],
    textWords: readonly string[],
    threshold: number,
): string[] {
    const seen = new Set<string>();
    const scored: Array<{term: string; count: number; order: number}> = [];
    terms.forEach((raw, order) => {
        const term = stripListMarker(String(raw || ""));
        if (!term || term.length > MAX_TERM_CHARS) return;
        const key = term.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        const count = countFuzzyOccurrences(term, textWords, threshold);
        if (count > 0) scored.push({term, count, order});
    });
    scored.sort((a, b) => b.count - a.count || a.order - b.order);
    return scored.slice(0, CONTEXT_MAX_TERMS_PER_CATEGORY).map(item => item.term);
}

function cleanTermList(raw: unknown): string[] {
    const values: string[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (item === null || item === undefined) continue;
            values.push(String(item));
        }
    } else if (typeof raw === "string") {
        for (const line of raw.split(/\r?\n|[,，;；]/)) values.push(line);
    }
    const terms: string[] = [];
    for (const value of values) {
        const term = stripListMarker(value);
        if (!term || term.length > MAX_TERM_CHARS || EMPTY_ANSWER_PATTERN.test(term)) continue;
        terms.push(term);
    }
    return dedupeTerms(terms);
}

export interface ParsedExtractionReply {
    topic: string;
    names: string[];
    jargon: string[];
    acronyms: string[];
    keyterms: string[];
}

/** 容错解析上下文提取模型回复（支持 JSON、代码围栏、花括号片段）。 */
export function parseExtractionReply(raw: string): ParsedExtractionReply {
    const text = String(raw || "").trim();
    let parsed: any = null;
    if (text) {
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        const candidate = fenced ? fenced[1].trim() : text;
        const start = candidate.indexOf("{");
        const end = candidate.lastIndexOf("}");
        if (start >= 0 && end > start) {
            try {
                parsed = JSON.parse(candidate.slice(start, end + 1));
            } catch {
                parsed = null;
            }
        }
    }
    if (!parsed || typeof parsed !== "object") {
        return {topic: "", names: [], jargon: [], acronyms: [], keyterms: []};
    }
    return {
        topic: String(parsed.topic ?? parsed.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
        names: cleanTermList(parsed.names),
        jargon: cleanTermList(parsed.jargon),
        acronyms: cleanTermList(parsed.acronyms),
        keyterms: cleanTermList(parsed.keyterms),
    };
}

/** 从模型提取回复构造上下文：专名/术语需在初稿中模糊命中，用户词典项始终保留。 */
export function buildContextFromExtractionReply(
    replyText: string,
    draftText: string,
    glossary: readonly string[] = [],
): GeneratedContext | null {
    const parsed = parseExtractionReply(replyText);
    const words = tokenizeWords(draftText);
    const draftLower = String(draftText || "").toLowerCase();
    const glossaryTerms = dedupeTerms(glossary || []);
    const glossaryKeys = new Set(glossaryTerms.map(term => term.toLowerCase()));
    const names = filterHeardTerms(parsed.names, words, NAME_MATCH_THRESHOLD);
    const jargon = filterHeardTerms(parsed.jargon, words, JARGON_MATCH_THRESHOLD);
    const acronyms = filterHeardTerms(parsed.acronyms, words, NAME_MATCH_THRESHOLD)
        .filter(term => draftLower.includes(term.toLowerCase()) || glossaryKeys.has(term.toLowerCase()));
    // 其它 keyterms 同样做初稿命中校验，避免模型凭空加入未说过的词
    const extras = filterHeardTerms(parsed.keyterms, words, NAME_MATCH_THRESHOLD);
    const keyterms = dedupeTerms([
        ...acronyms,
        ...names,
        ...jargon,
        ...glossaryTerms,
        ...extras,
    ]).slice(0, CONTEXT_MAX_TERMS_PER_CATEGORY * 2);
    if (!parsed.topic && !keyterms.length) return null;
    return {
        topic: parsed.topic,
        names,
        jargon,
        acronyms,
        promptSentence: "",
        keyterms,
    };
}

export function sampleTranscriptForContext(draft: string, maxChars = CONTEXT_SAMPLE_MAX_CHARS): string {
    const text = String(draft || "");
    if (text.length <= maxChars) return text;
    const part = Math.floor(maxChars / 3);
    const middleStart = Math.max(part, Math.floor((text.length - part) / 2));
    return [
        text.slice(0, part),
        text.slice(middleStart, middleStart + part),
        text.slice(-part),
    ].join("\n…\n");
}

export function buildContextExtractionPrompt(
    draftText: string,
    options: {language?: string; glossary?: readonly string[]} = {},
): string {
    const glossary = dedupeTerms(options.glossary || []);
    const sample = sampleTranscriptForContext(draftText);
    return [
        "请从下面的音频转写初稿中提取有助于第二遍识别的内容：",
        "- names：初稿中出现的专有名词、人名、产品名（尽量用原形）",
        "- jargon：领域术语",
        "- acronyms：英文技术术语或缩写",
        "- keyterms：其它值得偏置的关键词（若初稿转写有误，可给出正确拼写）",
        "- topic：一句话概括主题",
        `语言：${options.language || "自动"}`,
        `用户词典（可据此校准转写错误，保留拼写）：${glossary.length ? glossary.join(", ") : "（无）"}`,
        "初稿：",
        sample,
        '只输出严格 JSON，不要 Markdown：{"topic":"","names":[],"jargon":[],"acronyms":[],"keyterms":[]}',
    ].join("\n");
}

export function buildAdvancedSentencePrompt(context: GeneratedContext, language?: string): string {
    return [
        "请根据以下主题与关键词，写一句与录音同语言的自然语句，用作第二遍语音识别的解码偏置。",
        "要求：只输出这一句自然语句，不要解释或 Markdown；把最有辨识度的专有名词/术语放在句子末尾；不要编造初稿中没有出现的词。",
        `语言：${language || "自动"}`,
        `主题：${context.topic || "（未知）"}`,
        `专名：${context.names.join(", ") || "（无）"}`,
        `术语：${context.jargon.join(", ") || "（无）"}`,
        `缩写：${context.acronyms.join(", ") || "（无）"}`,
        `关键词：${context.keyterms.join(", ") || "（无）"}`,
    ].join("\n");
}

/** 将模型回复/回退文本压成一行，并裁剪到 Whisper 224 token 窗口（保留尾部关键词）。 */
export function finalizeContextSentence(reply: string, context: GeneratedContext): string {
    let text = String(reply || "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean) || "";
    text = text
        .replace(/^```[a-z]*\s*/i, "")
        .replace(/```$/i, "")
        .replace(/^["'`«\s]+|["'`»\s]+$/g, "")
        .trim();
    if (!text) {
        const terms = context.keyterms.slice(0, 12);
        if (context.topic && terms.length) {
            text = `主题：${context.topic}。关键词：${terms.join(", ")}。`;
        } else if (terms.length) {
            text = `关键词：${terms.join(", ")}。`;
        } else {
            text = context.topic;
        }
    }
    while (tokenUpperBound(text) > WHISPER_PROMPT_TOKEN_LIMIT && text.length > 1) {
        text = text.slice(1).trimStart();
    }
    return text.trim();
}