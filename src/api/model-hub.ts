// AI 模型管理 v2:一个 Provider(接口地址 + Key + 系统提示词)下挂多个模型。
//
// 对齐 Obsidian llm-hub 的「provider + availableModels/enabledModels」结构,
// 并补上本插件需要的「哪些模型支持识图」。存储仍是插件数据 ai-models.json:
// - 旧 v1(profiles 里一份配置只对应一个模型)首次读取时在内存中迁移;
// - 旧 ai-hub.json 单配置迁移成一个 Provider + 一个模型。
// AI 请求本身仍走 api/ai.ts,这里只负责目录、选择与测活。
import type {Plugin} from "siyuan";
import {DEFAULT_AI_CONFIG, chatCompletion, normalizeAiProtocol, type AiConfig, type AiProtocol} from "./ai";
import {httpRequest, type HttpRequestOptions} from "./http";
import {normalizeProxyBypass, normalizeProxyUrl, normalizeProxyTlsOptions} from "./http-proxy";
import {fetchCliModels, isCliProtocol} from "./cli-provider";
import {getKnownModels} from "../utils/model-pricing";

export const STORAGE_MODEL_HUB = "ai-models.json";

export interface ModelProvider {
    id: string;
    name: string;
    /** 接口协议：openai=OpenAI 兼容，anthropic=Claude Messages，gemini=Google Gemini，claude-cli/codex-cli/antigravity-cli=本地 CLI */
    protocol: AiProtocol;
    /** 本地 CLI 可执行文件/脚本绝对路径；留空自动从 PATH 与常见安装位置查找 */
    cliPath: string;
    /** Codex CLI 推理强度 */
    cliReasoningEffort: string;
    baseUrl: string;
    apiKey: string;
    /** Provider 级系统提示词,该 Provider 下所有模型共用 */
    systemPrompt: string;
    /** 按模型覆盖的系统提示词;模型名 -> 提示词,空/缺省则继承 systemPrompt */
    modelPrompts: Record<string, string>;
    /** 从接口拉到的模型目录 */
    availableModels: string[];
    /** 手工添加、接口目录里没有的模型 */
    manualModels: string[];
    /** 勾选启用的模型(会出现在对话/识图的选择器里) */
    enabledModels: string[];
    /** 勾选「支持识图」的模型 */
    visionModels: string[];
    /** 最近一次拉取/测试是否成功 */
    verified: boolean;
    /** Provider 总开关;关闭后其下所有模型不参与选择 */
    enabled: boolean;
}

export interface ModelRef {
    providerId: string;
    model: string;
}

export interface ModelHubState {
    version: 2;
    providers: ModelProvider[];
    /** 默认对话模型 */
    chat: ModelRef | null;
    /** 默认识图模型 */
    vision: ModelRef | null;
    /** 全局 HTTP(S) 代理 URL（桌面端生效；留空直连） */
    proxyUrl: string;
    /** 逗号分隔的代理排除主机列表 */
    proxyBypass: string;
    /** 代理 TLS 自定义 CA 证书文件路径（PEM） */
    proxyCaPath: string;
    /** 代理 TLS 客户端证书/私钥文件路径（PEM，需成对配置） */
    proxyClientCertPath: string;
    proxyClientKeyPath: string;
}

export interface ResolvedModel {
    provider: ModelProvider;
    model: string;
    vision: boolean;
    proxyUrl?: string;
    proxyBypass?: string;
    proxyCaPath?: string;
    proxyClientCertPath?: string;
    proxyClientKeyPath?: string;
}

function str(v: unknown, fallback = ""): string {
    return typeof v === "string" ? v.trim() : fallback;
}

function uniq(list: string[]): string[] {
    return Array.from(new Set(list.map(s => s.trim()).filter(Boolean)));
}

function strArray(v: unknown): string[] {
    if (!Array.isArray(v)) return [];
    return uniq(v.map(x => str(x)).filter(Boolean));
}

/** 模型名 -> 自定义提示词；空字符串视为继承 Provider，不写入 */
function promptMap(v: unknown): Record<string, string> {
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [model, prompt] of Object.entries(v as Record<string, unknown>)) {
        const key = str(model);
        const value = typeof prompt === "string" ? prompt : "";
        if (key && value.trim()) out[key] = value;
    }
    return out;
}

function newId(prefix: string): string {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function createProvider(): ModelProvider {
    return {
        id: newId("pv"),
        name: "新 Provider",
        protocol: "openai",
        cliPath: "",
        cliReasoningEffort: "low",
        baseUrl: "",
        apiKey: "",
        systemPrompt: DEFAULT_AI_CONFIG.systemPrompt,
        modelPrompts: {},
        availableModels: [],
        manualModels: [],
        enabledModels: [],
        visionModels: [],
        verified: false,
        enabled: true,
    };
}

/** Provider 下所有已知模型:接口目录 + 定价表已知模型（拉取成功后）+ 手工 + 已启用 + 已标记识图 */
export function catalogModels(p: ModelProvider): string[] {
    const known = p.availableModels.length > 0 ? getKnownModels(p.protocol) : [];
    return uniq([...p.availableModels, ...known, ...p.manualModels, ...p.enabledModels, ...p.visionModels]);
}

export function normalizeProvider(raw: any): ModelProvider | null {
    if (!raw || typeof raw !== "object") return null;
    const baseUrl = str(raw.baseUrl);
    const name = str(raw.name);
    if (!baseUrl && !name) return null;
    let availableModels = strArray(raw.availableModels);
    const manualModels = strArray(raw.manualModels);
    let enabledModels = strArray(raw.enabledModels);
    let visionModels = strArray(raw.visionModels);

    // 兼容可能存在的中间结构:models: string[] 或 models: {id, vision, enabled}[]
    if (Array.isArray(raw.models)) {
        for (const item of raw.models) {
            if (typeof item === "string") {
                const id = str(item);
                if (id) {
                    availableModels.push(id);
                    enabledModels.push(id);
                }
                continue;
            }
            const id = str(item?.id || item?.model);
            if (!id) continue;
            availableModels.push(id);
            if (item?.enabled !== false) enabledModels.push(id);
            if (item?.vision) visionModels.push(id);
        }
    }
    // 兼容旧的单模型 Provider 字段
    const single = str(raw.model);
    if (single) {
        availableModels.push(single);
        enabledModels.push(single);
        if (raw.vision) visionModels.push(single);
    }

    availableModels = uniq(availableModels);
    enabledModels = uniq(enabledModels);
    return {
        id: str(raw.id) || newId("pv"),
        name: name || baseUrl || "Provider",
        protocol: normalizeAiProtocol(raw.protocol),
        cliPath: str(raw.cliPath),
        cliReasoningEffort: str(raw.cliReasoningEffort) || "low",
        baseUrl,
        apiKey: str(raw.apiKey),
        systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : DEFAULT_AI_CONFIG.systemPrompt,
        modelPrompts: promptMap(raw.modelPrompts),
        availableModels,
        manualModels,
        enabledModels,
        visionModels: uniq(visionModels),
        verified: !!raw.verified,
        enabled: raw.enabled !== false,
    };
}

function normalizeRef(raw: any): ModelRef | null {
    if (!raw || typeof raw !== "object") return null;
    const providerId = str(raw.providerId);
    const model = str(raw.model);
    if (!providerId || !model) return null;
    return {providerId, model};
}

function emptyState(): ModelHubState {
    return {
        version: 2, providers: [], chat: null, vision: null,
        proxyUrl: "", proxyBypass: "",
        proxyCaPath: "", proxyClientCertPath: "", proxyClientKeyPath: "",
    };
}

/** v1: profiles[] 每份配置只对应一个模型 */
function migrateV1(raw: any): ModelHubState {
    const state = emptyState();
    const list = Array.isArray(raw?.profiles) ? raw.profiles : [];
    const mapped = new Map<string, ModelRef>();
    for (const item of list) {
        const model = str(item?.model);
        if (!model) continue;
        const provider: ModelProvider = {
            id: newId("pv"),
            name: str(item?.name) || model,
            protocol: "openai",
            cliPath: "",
            cliReasoningEffort: "low",
            baseUrl: str(item?.baseUrl),
            apiKey: str(item?.apiKey),
            systemPrompt: typeof item?.systemPrompt === "string"
                ? item.systemPrompt
                : DEFAULT_AI_CONFIG.systemPrompt,
            modelPrompts: {},
            availableModels: [model],
            manualModels: [],
            enabledModels: [model],
            visionModels: item?.vision ? [model] : [],
            verified: false,
            enabled: true,
        };
        state.providers.push(provider);
        const oldId = str(item?.id);
        if (oldId) mapped.set(oldId, {providerId: provider.id, model});
    }
    state.chat = mapped.get(str(raw?.chatId)) || null;
    state.vision = mapped.get(str(raw?.visionId)) || null;
    return state;
}

function normalizeState(raw: any): ModelHubState {
    if (raw && typeof raw === "object" && (raw.version === 2 || Array.isArray(raw.providers))) {
        const tls = normalizeProxyTlsOptions(raw);
        return {
            version: 2,
            providers: Array.isArray(raw.providers)
                ? raw.providers.map(normalizeProvider).filter(Boolean) as ModelProvider[]
                : [],
            chat: normalizeRef(raw.chat),
            vision: normalizeRef(raw.vision),
            proxyUrl: normalizeProxyUrl(raw.proxyUrl),
            proxyBypass: normalizeProxyBypass(raw.proxyBypass),
            proxyCaPath: tls.proxyCaPath,
            proxyClientCertPath: tls.proxyClientCertPath,
            proxyClientKeyPath: tls.proxyClientKeyPath,
        };
    }
    return migrateV1(raw);
}

async function loadLegacyProvider(plugin: Plugin): Promise<ModelProvider | null> {
    try {
        const raw = await plugin.loadData("ai-hub.json");
        if (!raw) return null;
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        const cfg = (src && typeof src === "object" ? (src.config || src) : null) as any;
        if (!cfg || typeof cfg !== "object") return null;
        const baseUrl = str(cfg.baseUrl) || DEFAULT_AI_CONFIG.baseUrl;
        const model = str(cfg.model) || DEFAULT_AI_CONFIG.model;
        return {
            id: "pv-legacy",
            name: "默认模型",
            protocol: "openai",
            cliPath: "",
            cliReasoningEffort: "low",
            baseUrl,
            apiKey: str(cfg.apiKey),
            systemPrompt: typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : DEFAULT_AI_CONFIG.systemPrompt,
            modelPrompts: {},
            availableModels: [model],
            manualModels: [],
            enabledModels: [model],
            // 旧配置只有一份,识图也用它;迁移后可在模型管理里取消勾选
            visionModels: [model],
            verified: false,
            enabled: true,
        };
    } catch {
        return null;
    }
}

function firstRef(state: ModelHubState): ModelRef | null {
    for (const p of state.providers) {
        if (!p.enabled) continue;
        const model = p.enabledModels[0];
        if (model) return {providerId: p.id, model};
    }
    return null;
}

function firstVisionRef(state: ModelHubState): ModelRef | null {
    for (const p of state.providers) {
        if (!p.enabled) continue;
        const model = p.enabledModels.find(m => p.visionModels.includes(m));
        if (model) return {providerId: p.id, model};
    }
    return null;
}

function fixRefs(state: ModelHubState): void {
    if (!resolveModel(state, state.chat)) state.chat = firstRef(state);
    const vision = resolveModel(state, state.vision);
    if (!vision || !vision.vision) state.vision = firstVisionRef(state);
}

export async function loadModelHub(plugin: Plugin): Promise<ModelHubState> {
    let state = emptyState();
    try {
        const raw = await plugin.loadData(STORAGE_MODEL_HUB);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            state = normalizeState(parsed);
        }
    } catch {
        state = emptyState();
    }
    if (state.providers.length === 0) {
        const legacy = await loadLegacyProvider(plugin);
        if (legacy) state.providers = [legacy];
    }
    fixRefs(state);
    return state;
}

export async function saveModelHub(plugin: Plugin, state: ModelHubState): Promise<void> {
    fixRefs(state);
    const tls = normalizeProxyTlsOptions(state);
    await plugin.saveData(STORAGE_MODEL_HUB, {
        version: 2,
        providers: state.providers.map(p => ({
            id: p.id,
            name: p.name,
            protocol: normalizeAiProtocol(p.protocol),
            cliPath: p.cliPath || "",
            cliReasoningEffort: p.cliReasoningEffort || "low",
            baseUrl: p.baseUrl,
            apiKey: p.apiKey,
            systemPrompt: p.systemPrompt,
            modelPrompts: p.modelPrompts,
            availableModels: p.availableModels,
            manualModels: p.manualModels,
            enabledModels: p.enabledModels,
            visionModels: p.visionModels,
            verified: p.verified,
            enabled: p.enabled,
        })),
        chat: state.chat,
        vision: state.vision,
        proxyUrl: normalizeProxyUrl(state.proxyUrl),
        proxyBypass: normalizeProxyBypass(state.proxyBypass),
        proxyCaPath: tls.proxyCaPath,
        proxyClientCertPath: tls.proxyClientCertPath,
        proxyClientKeyPath: tls.proxyClientKeyPath,
    });
}

export function providerById(state: ModelHubState, id: string): ModelProvider | null {
    return state.providers.find(p => p.id === id) || null;
}

export function refKey(ref: ModelRef): string {
    return `${ref.providerId}::${ref.model}`;
}

export function parseRefKey(key: string): ModelRef | null {
    const idx = key.indexOf("::");
    if (idx <= 0) return null;
    const providerId = key.slice(0, idx);
    const model = key.slice(idx + 2);
    return providerId && model ? {providerId, model} : null;
}

export function resolveModel(state: ModelHubState, ref: ModelRef | null): ResolvedModel | null {
    if (!ref) return null;
    const provider = providerById(state, ref.providerId);
    if (!provider || !provider.enabled) return null;
    if (!provider.enabledModels.includes(ref.model)) return null;
    return {
        provider,
        model: ref.model,
        vision: provider.visionModels.includes(ref.model),
        proxyUrl: state.proxyUrl,
        proxyBypass: state.proxyBypass,
        proxyCaPath: state.proxyCaPath,
        proxyClientCertPath: state.proxyClientCertPath,
        proxyClientKeyPath: state.proxyClientKeyPath,
    };
}

/** 所有已启用 Provider 下的已勾选模型,按 Provider / 模型目录顺序 */
export function allModels(state: ModelHubState): ResolvedModel[] {
    const out: ResolvedModel[] = [];
    for (const provider of state.providers) {
        if (!provider.enabled) continue;
        for (const model of provider.enabledModels) {
            out.push({
                provider,
                model,
                vision: provider.visionModels.includes(model),
                proxyUrl: state.proxyUrl,
                proxyBypass: state.proxyBypass,
                proxyCaPath: state.proxyCaPath,
                proxyClientCertPath: state.proxyClientCertPath,
                proxyClientKeyPath: state.proxyClientKeyPath,
            });
        }
    }
    return out;
}

export function visionModelList(state: ModelHubState): ResolvedModel[] {
    return allModels(state).filter(m => m.vision);
}

export function chatModel(state: ModelHubState): ResolvedModel | null {
    return resolveModel(state, state.chat) || allModels(state)[0] || null;
}

export function visionModel(state: ModelHubState): ResolvedModel | null {
    const current = resolveModel(state, state.vision);
    if (current && current.vision) return current;
    return visionModelList(state)[0] || null;
}

export function toAiConfig(resolved: ResolvedModel): AiConfig {
    const custom = resolved.provider.modelPrompts?.[resolved.model];
    const tls = normalizeProxyTlsOptions(resolved);
    return {
        baseUrl: resolved.provider.baseUrl,
        apiKey: resolved.provider.apiKey,
        model: resolved.model,
        systemPrompt: custom && custom.trim() ? custom : resolved.provider.systemPrompt,
        protocol: normalizeAiProtocol(resolved.provider.protocol),
        cliPath: resolved.provider.cliPath || "",
        cliReasoningEffort: resolved.provider.cliReasoningEffort || "low",
        proxyUrl: normalizeProxyUrl(resolved.proxyUrl),
        proxyBypass: normalizeProxyBypass(resolved.proxyBypass),
        proxyCaPath: tls.proxyCaPath,
        proxyClientCertPath: tls.proxyClientCertPath,
        proxyClientKeyPath: tls.proxyClientKeyPath,
    };
}

function modelsEndpoint(baseUrl: string): {url: string; ollama: boolean} {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (/\/api$/i.test(base)) return {url: base.replace(/\/api$/i, "/api/tags"), ollama: true};
    if (/\/v1$/i.test(base)) return {url: `${base}/models`, ollama: false};
    return {url: `${base}/v1/models`, ollama: false};
}

/** 拉取模型目录：OpenAI 兼容 /models、Ollama /api/tags、Anthropic /models 或 Gemini /models。 */
export async function fetchProviderModels(
    provider: Pick<ModelProvider, "baseUrl" | "apiKey"> & {protocol?: AiProtocol | string; cliPath?: string; cliReasoningEffort?: string},
    proxy?: Pick<HttpRequestOptions, "proxyUrl" | "proxyBypass" | "proxyCaPath" | "proxyClientCertPath" | "proxyClientKeyPath">,
): Promise<string[]> {
    const protocol = normalizeAiProtocol(provider.protocol);
    if (isCliProtocol(protocol)) return fetchCliModels(protocol, provider.cliPath);
    const tls = normalizeProxyTlsOptions(proxy);
    const proxyOpts: Pick<HttpRequestOptions, "proxyUrl" | "proxyBypass" | "proxyCaPath" | "proxyClientCertPath" | "proxyClientKeyPath"> = {
        proxyUrl: normalizeProxyUrl(proxy?.proxyUrl),
        proxyBypass: normalizeProxyBypass(proxy?.proxyBypass),
        proxyCaPath: tls.proxyCaPath,
        proxyClientCertPath: tls.proxyClientCertPath,
        proxyClientKeyPath: tls.proxyClientKeyPath,
    };
    const baseUrl = str(provider.baseUrl);
    if (!baseUrl) throw new Error("请先填写 API 地址");
    if (protocol === "anthropic") {
        const base = baseUrl.replace(/\/+$/, "").replace(/\/messages$/i, "");
        const url = /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
        const headers: Record<string, string> = {"Accept": "application/json", "anthropic-version": "2023-06-01"};
        if (provider.apiKey) headers["x-api-key"] = provider.apiKey;
        const resp = await httpRequest(url, {method: "GET", headers, ...proxyOpts});
        const text = new TextDecoder().decode(resp.bytes);
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        if (resp.status < 200 || resp.status >= 300) {
            throw new Error(json?.error?.message || json?.message || `HTTP ${resp.status}`);
        }
        const list = Array.isArray(json?.data) ? json.data.map((x: any) => str(x?.id)).filter(Boolean) : [];
        if (!list.length) throw new Error("接口返回的模型列表为空");
        return uniq(list).sort((a, b) => a.localeCompare(b));
    }
    if (protocol === "gemini") {
        const base = /\/v1(beta)?$/i.test(baseUrl.trim()) ? baseUrl.trim().replace(/\/+$/, "") : `${baseUrl.trim().replace(/\/+$/, "")}/v1beta`;
        const url = `${base}/models?pageSize=1000` + (provider.apiKey ? `&key=${encodeURIComponent(provider.apiKey)}` : "");
        const headers: Record<string, string> = {"Accept": "application/json"};
        if (provider.apiKey) headers["x-goog-api-key"] = provider.apiKey;
        const resp = await httpRequest(url, {method: "GET", headers, ...proxyOpts});
        const text = new TextDecoder().decode(resp.bytes);
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        if (resp.status < 200 || resp.status >= 300) {
            throw new Error(json?.error?.message || json?.message || `HTTP ${resp.status}`);
        }
        const list = Array.isArray(json?.models)
            ? json.models
                .map((x: any) => {
                    const id = str(x?.name || x?.model).replace(/^models\//, "");
                    const methods = Array.isArray(x?.supportedGenerationMethods) ? x.supportedGenerationMethods.join(" ") : "";
                    if (!id) return "";
                    if (methods && !/generateContent/i.test(methods)) return "";
                    if (!methods && !/gemini/i.test(id)) return "";
                    return id;
                })
                .filter((id: string) => !!id)
            : [];
        if (!list.length) throw new Error("接口返回的模型列表为空");
        return uniq(list).sort((a, b) => a.localeCompare(b));
    }
    const headers: Record<string, string> = {"Accept": "application/json"};
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    const attempts: string[] = [];
    const first = modelsEndpoint(baseUrl);
    attempts.push(first.url);
    const root = baseUrl.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
    if (first.ollama) {
        attempts.push(`${root}/v1/models`);
    } else if (!/\/v1$/i.test(baseUrl.trim())) {
        attempts.push(`${root}/api/tags`);
    }
    let lastError = "";
    for (const url of attempts) {
        try {
            const resp = await httpRequest(url, {method: "GET", headers, ...proxyOpts});
            const text = new TextDecoder().decode(resp.bytes);
            let json: any = null;
            try { json = JSON.parse(text); } catch { /* 非 JSON */ }
            if (resp.status < 200 || resp.status >= 300) {
                lastError = json?.error?.message || json?.message || `HTTP ${resp.status}`;
                continue;
            }
            const list: string[] = Array.isArray(json?.data)
                ? json.data.map((x: any) => str(x?.id)).filter(Boolean)
                : Array.isArray(json?.models)
                    ? json.models.map((x: any) => str(x?.name || x?.model)).filter(Boolean)
                    : [];
            if (list.length) return uniq(list).sort((a, b) => a.localeCompare(b));
            lastError = "接口返回的模型列表为空";
        } catch (e) {
            lastError = (e as Error)?.message || String(e);
        }
    }
    throw new Error(lastError || "拉取模型失败");
}

/** 对单个模型做一次极短对话,用于批量测试 */
export async function testModel(
    provider: ModelProvider,
    model: string,
    proxy?: Pick<HttpRequestOptions, "proxyUrl" | "proxyBypass" | "proxyCaPath" | "proxyClientCertPath" | "proxyClientKeyPath">,
): Promise<{ok: boolean; note: string; latencyMs: number}> {
    if (!model) return {ok: false, note: "模型名为空", latencyMs: 0};
    const started = Date.now();
    try {
        const tls = normalizeProxyTlsOptions(proxy);
        await chatCompletion(toAiConfig({
            provider,
            model,
            vision: provider.visionModels.includes(model),
            proxyUrl: normalizeProxyUrl(proxy?.proxyUrl),
            proxyBypass: normalizeProxyBypass(proxy?.proxyBypass),
            proxyCaPath: tls.proxyCaPath,
            proxyClientCertPath: tls.proxyClientCertPath,
            proxyClientKeyPath: tls.proxyClientKeyPath,
        }), [
            {role: "user", content: "回复 pong"},
        ]);
        return {ok: true, note: `连接正常 (${Date.now() - started}ms)`, latencyMs: Date.now() - started};
    } catch (e) {
        return {ok: false, note: (e as Error)?.message || String(e), latencyMs: Date.now() - started};
    }
}
