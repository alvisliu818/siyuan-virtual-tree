// 音频转写费用估算与会话成本累计（参考 audio-recorder 的 costs / SessionCostTracker）
// 内置近似按量计费单价：Whisper 兼容（按分钟）、Deepgram（按分钟）、Gemini（按音频/文本/输出 token）、
// LLM 文本模型（按 token）。未知模型返回未定价而不是错误数字；供应商上报用量时按实际用量计价，否则按时长估算。

import {advancedTwoPassWillRun, matchRate} from "./audio-transcribe-advanced";
import {
    effectivePostProcessTask,
    normalizeTranslateTargetLanguage,
    postProcessTaskLabel,
} from "./audio-transcribe-postprocess";
import type {
    AudioTranscribeEngine,
    AudioTranscribeSettings,
    AudioTranscriptResult,
} from "./audio-transcribe";

export type EnginePricing =
    | {kind: "free"}
    | {kind: "perMinute"; usdPerMinute: number}
    | {
        kind: "perToken";
        usdPerMillionAudioInput: number;
        usdPerMillionTextInput: number;
        usdPerMillionOutput: number;
    };

export interface TranscribeUsage {
    audioSeconds?: number;
    inputTokens?: number;
    audioInputTokens?: number;
    outputTokens?: number;
}

export const GEMINI_AUDIO_TOKENS_PER_SECOND = 32;
export const ESTIMATED_OUTPUT_TOKENS_PER_SECOND = 8;
export const CONTEXT_AGENT_CALL_ESTIMATE = 2;
export const CONTEXT_AGENT_INPUT_TOKENS = 3000;
export const CONTEXT_AGENT_OUTPUT_TOKENS = 200;

const WHISPER_API_RATES: readonly [string, number][] = [
    ["whisper-large-v3-turbo", 0.04 / 60],
    ["whisper-large-v3", 0.111 / 60],
    ["whisper-1", 0.006],
];

const DEEPGRAM_RATES: readonly [string, number][] = [
    ["enhanced", 0.0165],
    ["whisper", 0.0048],
    ["nova-3", 0.0043],
    ["nova-2", 0.0043],
    ["nova", 0.0043],
    ["base", 0.0145],
];

// Mistral Voxtral Transcribe 公开价目（USD/分钟）：voxtral-mini-transcribe-realtime $0.006，voxtral-mini $0.003
const VOXTRAL_RATES: readonly [string, number][] = [
    ["voxtral-mini-transcribe-realtime", 0.006],
    ["voxtral-mini", 0.003],
];

const GEMINI_TOKEN_RATES: readonly [string, {
    audioInput: number;
    textInput: number;
    output: number;
}][] = [
    ["gemini-4-argon", {audioInput: 2, textInput: 2, output: 10}],
    ["gemini-3.8-flash", {audioInput: 0.75, textInput: 0.75, output: 3.75}],
    ["gemini-3.6-flash", {audioInput: 0.75, textInput: 0.75, output: 3.75}],
    ["gemini-3.5-flash", {audioInput: 0.75, textInput: 0.75, output: 3.75}],
    ["gemini-3.5-flash-lite", {audioInput: 0.3, textInput: 0.3, output: 2.5}],
    ["gemini-2.5-flash-lite", {audioInput: 0.3, textInput: 0.1, output: 0.4}],
    ["gemini-2.5-flash", {audioInput: 1.0, textInput: 0.3, output: 2.5}],
    ["gemini-2.5-pro", {audioInput: 1.25, textInput: 1.25, output: 10}],
];

const LLM_RATES: readonly [string, {input: number; output: number}][] = [
    ["gpt-6-astra", {input: 10, output: 50}],
    ["gpt-6.1-sol", {input: 2, output: 10}],
    ["gpt-6-sol", {input: 2, output: 10}],
    ["gpt-5.6-sol", {input: 4, output: 20}],
    ["gpt-5.6-terra", {input: 2, output: 12}],
    ["gpt-5.6-luna", {input: 0.2, output: 1.2}],
    ["gpt-5.4-mini", {input: 0.75, output: 4.5}],
    ["gpt-5.4-nano", {input: 0.2, output: 1.25}],
    ["gpt-5.4", {input: 2.5, output: 15}],
    ["gpt-4o-mini", {input: 0.15, output: 0.6}],
    ["gpt-4.1-mini", {input: 0.4, output: 1.6}],
    ["gpt-4.1", {input: 2.0, output: 8.0}],
    ["gpt-4o", {input: 2.5, output: 10}],
    ["o4-mini", {input: 1.1, output: 4.4}],
    ["o3", {input: 2.0, output: 8.0}],
    ["claude-fable-5", {input: 10, output: 50}],
    ["claude-opus-5-5", {input: 4, output: 20}],
    ["claude-opus-5", {input: 5, output: 25}],
    ["claude-sonnet-5", {input: 2, output: 10}],
    ["claude-haiku-5", {input: 0.1, output: 0.5}],
    ["claude-opus-4-1", {input: 15, output: 75}],
    ["claude-opus-4-0", {input: 15, output: 75}],
    ["claude-opus-4", {input: 5, output: 25}],
    ["claude-sonnet-4", {input: 3, output: 15}],
    ["claude-haiku-4", {input: 1, output: 5}],
    ["gemini-2.5-flash-lite", {input: 0.1, output: 0.4}],
    ["gemini-2.5-flash", {input: 0.3, output: 2.5}],
    ["gemini-2.5-pro", {input: 1.25, output: 10}],
    ["gemini-3.5-flash-lite", {input: 0.3, output: 2.5}],
    ["gemini-3.5-flash", {input: 0.75, output: 3.75}],
    ["gemini-3.6-flash", {input: 0.75, output: 3.75}],
    ["gemini-3.8-flash", {input: 0.75, output: 3.75}],
    ["gemini-4-argon", {input: 2, output: 10}],
    ["mistral-medium", {input: 1.5, output: 7.5}],
    ["mistral-small", {input: 0.15, output: 0.6}],
    ["mistral-large", {input: 0.5, output: 1.5}],
    ["deepseek-flash", {input: 0.3, output: 1.2}],
    ["deepseek-v4-pro", {input: 1.32, output: 3.96}],
];

const TASK_OUTPUT_RATIO: Record<string, number> = {
    cleanup: 1,
    summary: 0.25,
    custom: 1,
    translate: 1,
    chapters: 0.1,
};

export function resolveTranscriptionPricing(engine: AudioTranscribeEngine, model: string): EnginePricing | null {
    if (engine === "local") return {kind: "free"};
    if (engine === "openai") {
        const rate = matchRate(WHISPER_API_RATES, model);
        return rate === undefined ? null : {kind: "perMinute", usdPerMinute: rate};
    }
    if (engine === "deepgram") {
        const rate = matchRate(DEEPGRAM_RATES, model);
        return rate === undefined ? null : {kind: "perMinute", usdPerMinute: rate};
    }
    if (engine === "voxtral") {
        const rate = matchRate(VOXTRAL_RATES, model);
        return rate === undefined ? null : {kind: "perMinute", usdPerMinute: rate};
    }
    const rate = matchRate(GEMINI_TOKEN_RATES, model);
    return rate === undefined
        ? null
        : {
            kind: "perToken",
            usdPerMillionAudioInput: rate.audioInput,
            usdPerMillionTextInput: rate.textInput,
            usdPerMillionOutput: rate.output,
        };
}

export function resolveLlmPricing(model: string): EnginePricing | null {
    const rate = matchRate(LLM_RATES, model);
    if (!rate) return null;
    return {
        kind: "perToken",
        usdPerMillionAudioInput: rate.input,
        usdPerMillionTextInput: rate.input,
        usdPerMillionOutput: rate.output,
    };
}

export function costFromUsage(pricing: EnginePricing, usage: TranscribeUsage): number | null {
    switch (pricing.kind) {
        case "free":
            return 0;
        case "perMinute":
            return usage.audioSeconds === undefined ? null : (usage.audioSeconds / 60) * pricing.usdPerMinute;
        case "perToken": {
            if (usage.inputTokens === undefined && usage.outputTokens === undefined) return null;
            const audioInput = usage.audioInputTokens ?? 0;
            const textInput = Math.max(0, (usage.inputTokens ?? 0) - audioInput);
            return (
                (audioInput / 1_000_000) * pricing.usdPerMillionAudioInput +
                (textInput / 1_000_000) * pricing.usdPerMillionTextInput +
                ((usage.outputTokens ?? 0) / 1_000_000) * pricing.usdPerMillionOutput
            );
        }
    }
}

export function sumUsage(usages: readonly (TranscribeUsage | undefined)[]): TranscribeUsage {
    const total: TranscribeUsage = {};
    for (const usage of usages) {
        if (!usage) continue;
        if (usage.audioSeconds !== undefined) total.audioSeconds = (total.audioSeconds ?? 0) + usage.audioSeconds;
        if (usage.inputTokens !== undefined) total.inputTokens = (total.inputTokens ?? 0) + usage.inputTokens;
        if (usage.audioInputTokens !== undefined) total.audioInputTokens = (total.audioInputTokens ?? 0) + usage.audioInputTokens;
        if (usage.outputTokens !== undefined) total.outputTokens = (total.outputTokens ?? 0) + usage.outputTokens;
    }
    return total;
}

export function formatUsd(usd: number): string {
    if (usd === 0) return "$0.00";
    if (usd > 0 && usd < 0.005) return "<$0.01";
    return `$${usd.toFixed(2)}`;
}

export function transcriptTokens(durationSeconds: number): number {
    return Math.ceil(Math.max(0, Number(durationSeconds) || 0) * ESTIMATED_OUTPUT_TOKENS_PER_SECOND);
}

function estimatedTranscriptionUsage(pricing: EnginePricing, durationSeconds: number): TranscribeUsage {
    if (pricing.kind === "perToken") {
        const audioTokens = Math.ceil(durationSeconds * GEMINI_AUDIO_TOKENS_PER_SECOND);
        return {
            inputTokens: audioTokens,
            audioInputTokens: audioTokens,
            outputTokens: transcriptTokens(durationSeconds),
        };
    }
    return {audioSeconds: durationSeconds};
}

export function estimateTranscriptionCostLine(
    engine: AudioTranscribeEngine,
    model: string,
    durationSeconds: number | null,
    passes = 1,
): CostEstimateLine {
    const providerName = engineLabel(engine);
    const base = {step: "transcription" as const, label: passes > 1 ? `转写（${passes} 遍）` : "转写", providerName, model};
    const pricing = resolveTranscriptionPricing(engine, model);
    if (pricing?.kind === "free") return {...base, usd: 0, free: true};
    if (!pricing) return {...base, usd: null, reason: "no-rate"};
    if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        return {...base, usd: null, reason: "no-duration"};
    }
    const perPass = costFromUsage(pricing, estimatedTranscriptionUsage(pricing, durationSeconds));
    return {...base, usd: perPass === null ? null : perPass * Math.max(1, passes)};
}

export interface CostEstimateLine {
    step: "transcription" | "contextAgents" | "summary" | "postProcess" | "chapters";
    label: string;
    providerName: string;
    model: string;
    usd: number | null;
    free?: boolean;
    reason?: "no-rate" | "no-duration";
}

export interface CostEstimate {
    lines: CostEstimateLine[];
    totalUsd: number | null;
    hasUnpriced: boolean;
}

function llmEstimateLine(
    step: "contextAgents" | "summary" | "postProcess" | "chapters",
    label: string,
    model: string,
    durationSeconds: number | null,
    inputTokens: number,
    outputTokens: number,
): CostEstimateLine {
    const base = {step, label, providerName: model ? "默认对话模型" : "未配置对话模型", model: model || "—"};
    const pricing = resolveLlmPricing(model);
    if (!pricing) return {...base, usd: null, reason: "no-rate"};
    if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        return {...base, usd: null, reason: "no-duration"};
    }
    const usd = costFromUsage(pricing, {inputTokens, outputTokens});
    return {...base, usd};
}

export interface CostEstimateOptions {
    summaryModel?: string;
    chapterModel?: string;
    passes?: number;
}

/** 汇总一次转写运行的预估算：转写（含两遍）+ 两遍上下文分析 + AI 摘要 + AI 章节。 */
export function buildCostEstimate(
    settings: Pick<
        AudioTranscribeSettings,
        "engine" | "model" | "llmSummary" | "autoChapters" | "advancedEnabled" |
        "postProcessEnabled" | "postProcessTask" | "postProcessTargetLanguage" | "outputFormat"
    >,
    durationSeconds: number | null,
    options: CostEstimateOptions = {},
): CostEstimate {
    const passes = options.passes ?? (advancedTwoPassWillRun(settings) ? 2 : 1);
    const lines: CostEstimateLine[] = [
        estimateTranscriptionCostLine(settings.engine, settings.model, durationSeconds, passes),
    ];
    const summaryModel = String(options.summaryModel || "").trim();
    const chapterModel = String(options.chapterModel || "").trim() || summaryModel;
    const tokens = durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > 0
        ? transcriptTokens(durationSeconds)
        : 0;
    if (advancedTwoPassWillRun(settings)) {
        const perCallInput = Math.min(tokens, CONTEXT_AGENT_INPUT_TOKENS);
        lines.push(llmEstimateLine(
            "contextAgents",
            "两遍上下文分析",
            summaryModel,
            durationSeconds,
            perCallInput * CONTEXT_AGENT_CALL_ESTIMATE,
            CONTEXT_AGENT_OUTPUT_TOKENS * CONTEXT_AGENT_CALL_ESTIMATE,
        ));
    }
    const postTask = effectivePostProcessTask(settings);
    const postSkippedForSubtitle = (postTask === "cleanup" || postTask === "custom") &&
        (settings.outputFormat === "srt" || settings.outputFormat === "vtt");
    if (postTask && !postSkippedForSubtitle) {
        if (postTask === "summary") {
            lines.push(llmEstimateLine(
                "summary",
                "AI 摘要",
                summaryModel,
                durationSeconds,
                tokens,
                Math.ceil(tokens * TASK_OUTPUT_RATIO.summary),
            ));
        } else {
            const label = postTask === "translate"
                ? `${postProcessTaskLabel(postTask)}（${normalizeTranslateTargetLanguage(settings.postProcessTargetLanguage)}）`
                : postProcessTaskLabel(postTask);
            lines.push(llmEstimateLine(
                "postProcess",
                label,
                summaryModel,
                durationSeconds,
                tokens,
                Math.ceil(tokens * (TASK_OUTPUT_RATIO[postTask] ?? 1)),
            ));
        }
    }
    if (settings.autoChapters) {
        lines.push(llmEstimateLine(
            "chapters",
            "AI 章节",
            chapterModel,
            durationSeconds,
            tokens,
            Math.ceil(tokens * TASK_OUTPUT_RATIO.chapters),
        ));
    }
    let total = 0;
    let anyPriced = false;
    let hasUnpriced = false;
    for (const line of lines) {
        if (line.usd === null) hasUnpriced = true;
        else {
            total += line.usd;
            anyPriced = true;
        }
    }
    return {lines, totalUsd: anyPriced ? total : null, hasUnpriced};
}

function lineCostText(line: CostEstimateLine): string {
    if (line.usd === null) {
        return line.reason === "no-duration" ? "待探测时长" : "未定价（未知模型）";
    }
    return line.free ? "免费" : `≈ ${formatUsd(line.usd)}`;
}

/** 估算文本，供对话框费用栏与测试直接展示/断言。 */
export function formatCostEstimate(estimate: CostEstimate): string {
    if (!estimate.lines.length) return "费用估算：无计费步骤";
    const totalText = estimate.totalUsd === null ? "未定价" : `≈ ${formatUsd(estimate.totalUsd)}`;
    const parts = estimate.lines.map(line => `${line.label} ${lineCostText(line)}`);
    return `费用估算：合计 ${totalText}（${parts.join(" · ")}${estimate.hasUnpriced ? " · 含未定价项" : ""}）`;
}

export function engineLabel(engine: AudioTranscribeEngine): string {
    if (engine === "local") return "本地 whisper.cpp";
    if (engine === "deepgram") return "Deepgram";
    if (engine === "gemini") return "Google Gemini";
    if (engine === "voxtral") return "Mistral Voxtral";
    return "OpenAI 兼容 Whisper";
}

/** 从供应商响应提取上报用量（缺失字段表示未上报，走时长估算回退）。 */
export function usageFromTranscriptResult(result: AudioTranscriptResult): TranscribeUsage {
    const raw: any = result.raw || {};
    if (result.engine === "openai") {
        const seconds = raw?.usage?.seconds ?? raw?.usage?.duration;
        return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
            ? {audioSeconds: seconds}
            : {};
    }
    if (result.engine === "deepgram") {
        const duration = raw?.metadata?.duration;
        return typeof duration === "number" && Number.isFinite(duration) && duration >= 0
            ? {audioSeconds: duration}
            : {};
    }
    if (result.engine === "voxtral") {
        const seconds = raw?.usage?.seconds ?? raw?.usage?.duration;
        return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
            ? {audioSeconds: seconds}
            : {};
    }
    if (result.engine === "gemini") {
        const meta = raw?.usageMetadata;
        const input = Number(meta?.promptTokenCount);
        const output = Number(meta?.candidatesTokenCount ?? 0) + Number(meta?.thoughtsTokenCount ?? 0);
        if (!Number.isFinite(input) && !Number.isFinite(output)) return {};
        const usage: TranscribeUsage = {};
        if (Number.isFinite(input)) {
            usage.inputTokens = input;
            usage.audioInputTokens = input;
        }
        if (Number.isFinite(output)) usage.outputTokens = output;
        return usage;
    }
    return {};
}

export interface TranscribeRunCost {
    engineId: AudioTranscribeEngine;
    usd: number | null;
    estimated: boolean;
    source: "reported" | "estimated" | "unpriced" | "free";
    passes: number;
    recorded: boolean;
}

/** 汇总一遍或两遍转写结果费用：优先供应商上报 usage，其次时长估算。 */
export function costFromTranscriptResults(
    settings: Pick<AudioTranscribeSettings, "engine" | "model">,
    results: readonly AudioTranscriptResult[],
    durationSeconds: number | null,
    attemptedPasses?: number,
): Omit<TranscribeRunCost, "recorded"> {
    const passes = Math.max(1, attemptedPasses ?? results.length);
    const pricing = resolveTranscriptionPricing(settings.engine, settings.model);
    if (!pricing) {
        return {engineId: settings.engine, usd: null, estimated: false, source: "unpriced", passes};
    }
    if (pricing.kind === "free") {
        return {engineId: settings.engine, usd: 0, estimated: false, source: "free", passes};
    }
    const total = sumUsage(results.map(usageFromTranscriptResult));
    const reported = costFromUsage(pricing, total);
    if (reported !== null) {
        return {engineId: settings.engine, usd: reported, estimated: false, source: "reported", passes};
    }
    const inferredDuration = durationSeconds ?? inferDurationFromResults(results);
    const line = estimateTranscriptionCostLine(settings.engine, settings.model, inferredDuration, passes);
    if (line.usd === null) {
        return {engineId: settings.engine, usd: null, estimated: false, source: "unpriced", passes};
    }
    return {engineId: settings.engine, usd: line.usd, estimated: true, source: "estimated", passes};
}

function inferDurationFromResults(results: readonly AudioTranscriptResult[]): number | null {
    for (const result of results) {
        if (typeof result.duration === "number" && Number.isFinite(result.duration) && result.duration > 0) {
            return result.duration;
        }
    }
    let end = 0;
    for (const result of results) {
        for (const seg of result.segments || []) {
            if (Number.isFinite(seg.end)) end = Math.max(end, seg.end);
        }
    }
    return end > 0 ? end : null;
}

/** 估算一次 LLM 调用（按模型单价）；未知模型返回 null。 */
export function llmCostFromTokens(model: string, inputTokens: number, outputTokens: number): number | null {
    const pricing = resolveLlmPricing(model);
    if (!pricing) return null;
    return costFromUsage(pricing, {
        inputTokens: Math.max(0, Math.round(inputTokens || 0)),
        outputTokens: Math.max(0, Math.round(outputTokens || 0)),
    });
}

export interface SessionEngineCost {
    engineId: string;
    usd: number;
    runs: number;
    unpricedRuns: number;
    estimatedRuns: number;
}

export interface SessionCostSummary {
    totalUsd: number;
    runs: number;
    unpricedRuns: number;
    estimatedRuns: number;
    engines: SessionEngineCost[];
    hasEntries: boolean;
}

/** 会话级成本累计器，按引擎/模型分别记录实际与估算花费。 */
export class TranscriptionCostTracker {
    private readonly totals = new Map<string, SessionEngineCost>();

    add(engineId: string, usd: number | null, estimated = false): void {
        const entry = this.totals.get(engineId) ?? {
            engineId,
            usd: 0,
            runs: 0,
            unpricedRuns: 0,
            estimatedRuns: 0,
        };
        if (usd === null) {
            entry.unpricedRuns++;
        } else {
            entry.usd += usd;
            entry.runs++;
            if (estimated) entry.estimatedRuns++;
        }
        this.totals.set(engineId, entry);
    }

    recordRun(cost: {engineId: string; usd: number | null; estimated?: boolean}): void {
        this.add(cost.engineId, cost.usd, cost.estimated === true);
    }

    recordLlmCall(providerOrModel: string, usd: number | null, estimated = true): void {
        this.add(providerOrModel, usd, estimated);
    }

    engineTotals(): SessionEngineCost[] {
        return [...this.totals.values()].map(entry => ({...entry}));
    }

    totalUsd(): number {
        let total = 0;
        for (const entry of this.totals.values()) total += entry.usd;
        return total;
    }

    hasEntries(): boolean {
        return this.totals.size > 0;
    }

    unpricedRuns(): number {
        let count = 0;
        for (const entry of this.totals.values()) count += entry.unpricedRuns;
        return count;
    }

    estimatedRuns(): number {
        let count = 0;
        for (const entry of this.totals.values()) count += entry.estimatedRuns;
        return count;
    }

    summary(): SessionCostSummary {
        const engines = this.engineTotals();
        let runs = 0;
        for (const entry of engines) runs += entry.runs;
        return {
            totalUsd: this.totalUsd(),
            runs,
            unpricedRuns: this.unpricedRuns(),
            estimatedRuns: this.estimatedRuns(),
            engines,
            hasEntries: this.hasEntries(),
        };
    }

    clear(): void {
        this.totals.clear();
    }
}

export const sharedTranscriptionCostTracker = new TranscriptionCostTracker();

export function resetSharedTranscriptionCostTracker(): void {
    sharedTranscriptionCostTracker.clear();
}

export function formatSessionCostSummary(summary: SessionCostSummary): string {
    if (!summary.hasEntries) return "本次会话累计：暂无已计费记录";
    const parts = [`${summary.runs} 次计价`];
    if (summary.estimatedRuns > 0) parts.push(`${summary.estimatedRuns} 次估算`);
    if (summary.unpricedRuns > 0) parts.push(`${summary.unpricedRuns} 次未定价`);
    return `本次会话累计：≈ ${formatUsd(summary.totalUsd)}（${parts.join("，")}）`;
}

/** 记录一次默认对话模型估算费用（chatCompletion 不返回 usage 时按 token 估算）。 */
export function trackLlmTokenEstimate(model: string, inputTokens: number, outputTokens: number): void {
    const name = String(model || "").trim();
    if (!name) return;
    const cost = llmCostFromTokens(name, inputTokens, outputTokens);
    sharedTranscriptionCostTracker.recordLlmCall(`llm:${name}`, cost, true);
}