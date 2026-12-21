// 模型定价与 Token 用量（按功能参考 llm-hub core/modelPricing.ts）。
// 价格为美元/Token；用于对话气泡、历史记录与 Markdown 导出中的用量/成本估算。
export interface TokenPricing {
    input: number;
    output: number;
}

export interface AiUsage {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    totalCost?: number;
    webSearchRequests?: number;
    model?: string;
}

/**
 * Pricing per token (USD). Values are per-million-token rates divided by 1e6.
 */
export const MODEL_PRICING: Record<string, TokenPricing> = {
    // Gemini models
    // Introductory pricing through December 31, 2026.
    "gemini-3.8-flash": {input: 0.75 / 1e6, output: 3.75 / 1e6},
    "gemini-3.5-flash-lite": {input: 0.30 / 1e6, output: 2.50 / 1e6},
    "gemini-3.1-pro-preview": {input: 2.00 / 1e6, output: 12.00 / 1e6},
    "gemini-3.1-pro-preview-customtools": {input: 2.00 / 1e6, output: 12.00 / 1e6},
    "gemini-3-pro-image": {input: 2.00 / 1e6, output: 120.00 / 1e6},
    "gemini-3.1-flash-image": {input: 0.50 / 1e6, output: 60.00 / 1e6},
    "gemini-3.1-flash-lite-image": {input: 0.25 / 1e6, output: 30.00 / 1e6},

    // OpenAI models
    // Source: https://developers.openai.com/api/docs/models
    "gpt-6-astra": {input: 10.00 / 1e6, output: 50.00 / 1e6},
    "gpt-5.6-sol": {input: 4.00 / 1e6, output: 20.00 / 1e6},
    "gpt-5.6-terra": {input: 2.00 / 1e6, output: 12.00 / 1e6},
    "gpt-5.6-luna": {input: 0.20 / 1e6, output: 1.20 / 1e6},
    "gpt-5.4": {input: 2.50 / 1e6, output: 15.00 / 1e6},
    "gpt-5.4-mini": {input: 0.75 / 1e6, output: 4.50 / 1e6},
    "gpt-5.4-nano": {input: 0.20 / 1e6, output: 1.25 / 1e6},
    "o3": {input: 2.00 / 1e6, output: 8.00 / 1e6},

    // Anthropic models
    "claude-opus-5": {input: 5.00 / 1e6, output: 25.00 / 1e6},
    "claude-opus-4-6": {input: 5.00 / 1e6, output: 25.00 / 1e6},
    "claude-sonnet-4-6": {input: 3.00 / 1e6, output: 15.00 / 1e6},
    "claude-opus-4-5": {input: 5.00 / 1e6, output: 25.00 / 1e6},
    "claude-sonnet-4-5": {input: 3.00 / 1e6, output: 15.00 / 1e6},
    "claude-haiku-4-5": {input: 1.00 / 1e6, output: 5.00 / 1e6},

    // xAI models (used only as a fallback; xAI normally returns exact billed cost)
    "grok-4.5": {input: 2.00 / 1e6, output: 6.00 / 1e6},
    "grok-4.3": {input: 1.25 / 1e6, output: 2.50 / 1e6},
    "grok-4.20": {input: 1.25 / 1e6, output: 2.50 / 1e6},
};

const KNOWN_MODELS_BY_PROVIDER: Record<string, string[]> = {
    gemini: Object.keys(MODEL_PRICING).filter(k => k.startsWith("gemini-")),
    openai: Object.keys(MODEL_PRICING).filter(k => k.startsWith("gpt-") || /^o\d/.test(k)),
    anthropic: Object.keys(MODEL_PRICING).filter(k => k.startsWith("claude-")),
    grok: Object.keys(MODEL_PRICING).filter(k => k.startsWith("grok-")),
};

/** 按协议返回定价表中已知的模型名；未知/自定义协议返回空数组。 */
export function getKnownModels(providerType: string): string[] {
    return KNOWN_MODELS_BY_PROVIDER[String(providerType || "").trim().toLowerCase()] || [];
}

/** 提供商原生联网搜索每次请求的估算费用（USD），参考 llm-hub core/webSearch.ts */
export const WEB_SEARCH_COST_PER_REQUEST = 10 / 1000;
export const XAI_WEB_SEARCH_COST_PER_REQUEST = 5 / 1000;

export function webSearchCostOf(model: string, requests: number): number | undefined {
    const count = Number(requests);
    if (!Number.isFinite(count) || count <= 0) return undefined;
    const name = String(model || "").trim().toLowerCase();
    const unit = name.startsWith("grok") ? XAI_WEB_SEARCH_COST_PER_REQUEST : WEB_SEARCH_COST_PER_REQUEST;
    return count * unit;
}

/**
 * 估算模型调用成本（USD）。
 * 先精确匹配，再按最长前缀匹配，兼容带日期或后缀的模型名。
 */
export function calculateCost(model: string, inputTokens: number, outputTokens: number, webSearchRequests = 0): number | undefined {
    const name = String(model || "").trim();
    if (!name) return undefined;
    let pricing = MODEL_PRICING[name];
    if (!pricing) {
        let bestLen = 0;
        for (const key of Object.keys(MODEL_PRICING)) {
            if (name.startsWith(key) && key.length > bestLen) {
                pricing = MODEL_PRICING[key];
                bestLen = key.length;
            }
        }
    }
    const searchCost = webSearchCostOf(name, webSearchRequests);
    if (!pricing) return searchCost;
    const input = Number.isFinite(Number(inputTokens)) ? Math.max(0, Number(inputTokens)) : 0;
    const output = Number.isFinite(Number(outputTokens)) ? Math.max(0, Number(outputTokens)) : 0;
    return pricing.input * input + pricing.output * output + (searchCost || 0);
}

function positiveToken(value: unknown): number | undefined {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** 构造一次请求的用量对象；没有任何 token/费用数据时返回 undefined。 */
export function makeAiUsage(
    model: string,
    inputTokens: number,
    outputTokens: number,
    options: {totalTokens?: number; webSearchRequests?: number} = {},
): AiUsage | undefined {
    const input = positiveToken(inputTokens);
    const output = positiveToken(outputTokens);
    const total = positiveToken(options.totalTokens) ?? positiveToken((input || 0) + (output || 0));
    const webSearchRequests = positiveToken(options.webSearchRequests);
    const cost = (input || output || webSearchRequests) ? calculateCost(model, input || 0, output || 0, webSearchRequests || 0) : undefined;
    if (!input && !output && !total && cost === undefined && !webSearchRequests) return undefined;
    return {
        ...(input ? {inputTokens: input} : {}),
        ...(output ? {outputTokens: output} : {}),
        ...(total ? {totalTokens: total} : {}),
        ...(cost !== undefined ? {totalCost: cost} : {}),
        ...(webSearchRequests ? {webSearchRequests} : {}),
        ...(model ? {model} : {}),
    };
}

/** 合并多轮工具调用/分段请求的用量。 */
export function mergeAiUsage(base: AiUsage | undefined, next: AiUsage | undefined): AiUsage | undefined {
    if (!base) return next ? {...next} : undefined;
    if (!next) return {...base};
    const sumOptional = (a?: number, b?: number): number | undefined => {
        if (a === undefined || b === undefined) return a ?? b;
        return a + b;
    };
    const inputTokens = sumOptional(base.inputTokens, next.inputTokens);
    const outputTokens = sumOptional(base.outputTokens, next.outputTokens);
    const totalTokens = sumOptional(base.totalTokens, next.totalTokens)
        ?? ((inputTokens || outputTokens) ? (inputTokens || 0) + (outputTokens || 0) : undefined);
    const totalCost = sumOptional(base.totalCost, next.totalCost);
    const webSearchRequests = sumOptional(base.webSearchRequests, next.webSearchRequests);
    return {
        ...(inputTokens ? {inputTokens} : {}),
        ...(outputTokens ? {outputTokens} : {}),
        ...(totalTokens ? {totalTokens} : {}),
        ...(totalCost !== undefined ? {totalCost} : {}),
        ...(webSearchRequests ? {webSearchRequests} : {}),
        ...(next.model || base.model ? {model: next.model || base.model} : {}),
    };
}

/** 从持久化数据里清洗用量字段，非法/负值忽略。 */
export function sanitizeAiUsage(raw: any): AiUsage | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const pick = (value: unknown): number | undefined => {
        const n = Number(value);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const inputTokens = pick(raw.inputTokens);
    const outputTokens = pick(raw.outputTokens);
    const totalTokens = pick(raw.totalTokens);
    const totalCost = pick(raw.totalCost);
    const webSearchRequests = pick(raw.webSearchRequests);
    const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim().slice(0, 200) : undefined;
    if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined
        && totalCost === undefined && webSearchRequests === undefined) {
        return undefined;
    }
    return {
        ...(inputTokens ? {inputTokens} : {}),
        ...(outputTokens ? {outputTokens} : {}),
        ...(totalTokens ? {totalTokens} : {}),
        ...(totalCost !== undefined ? {totalCost} : {}),
        ...(webSearchRequests ? {webSearchRequests} : {}),
        ...(model ? {model} : {}),
    };
}

export function formatTokenCount(n: number): string {
    const value = Number(n);
    if (!Number.isFinite(value)) return "0";
    return Math.max(0, Math.round(value)).toLocaleString("en-US");
}

export function formatUsdCost(cost: number | undefined): string {
    if (cost === undefined || !Number.isFinite(cost) || cost < 0) return "";
    if (cost === 0) return "$0";
    if (cost < 0.0001) return "<$0.0001";
    if (cost < 1) return `$${cost.toFixed(4)}`;
    return `$${cost.toFixed(2)}`;
}

/** 对话气泡/导出使用的中文用量摘要。 */
export function formatAiUsageLabel(usage: AiUsage | undefined): string {
    if (!usage) return "";
    const parts: string[] = [];
    const input = Number(usage.inputTokens || 0);
    const output = Number(usage.outputTokens || 0);
    const total = Number(usage.totalTokens || 0) || input + output;
    if (input > 0) parts.push(`输入 ${formatTokenCount(input)}`);
    if (output > 0) parts.push(`输出 ${formatTokenCount(output)}`);
    if (total > 0) parts.push(`共 ${formatTokenCount(total)} tokens`);
    const cost = formatUsdCost(usage.totalCost);
    if (cost) parts.push(cost === "<$0.0001" ? "费用 <$0.0001" : `费用 ${cost}`);
    if (Number(usage.webSearchRequests || 0) > 0) parts.push(`联网 ${formatTokenCount(Number(usage.webSearchRequests))} 次`);
    return parts.join(" · ");
}