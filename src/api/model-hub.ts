// AI 模型管理:多份模型配置(名称 + OpenAI 兼容接口 + 模型 + 系统提示词),
// 分别指定默认对话模型与默认识图模型。替代 llm-hub / ai-image-analyzer 里
// 「provider 设置 + 模型列表」的最小可用版。
//
// 存储:插件数据 ai-models.json;首次使用把旧 ai-hub.json 的单份配置迁移成
// 「默认模型」,老对话/识图入口不断档。AI 请求本身仍走 api/ai.ts。
import type {Plugin} from "siyuan";
import {DEFAULT_AI_CONFIG, chatCompletion, type AiConfig} from "./ai";
import {httpRequest} from "./http";

export const STORAGE_MODEL_HUB = "ai-models.json";

export interface ModelProfile extends AiConfig {
    id: string;
    name: string;
    /** 是否可用于识图(视觉模型);只有勾选的配置会出现在 AI 识图的选择器里 */
    vision: boolean;
}

export interface ModelHubState {
    version: 1;
    profiles: ModelProfile[];
    /** 默认对话模型 id */
    chatId: string;
    /** 默认识图模型 id */
    visionId: string;
}

function newId(): string {
    return "mp" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function str(v: unknown, fallback = ""): string {
    return typeof v === "string" ? v.trim() : fallback;
}

export function normalizeProfile(raw: any): ModelProfile | null {
    if (!raw || typeof raw !== "object") return null;
    const baseUrl = str(raw.baseUrl);
    const model = str(raw.model);
    if (!baseUrl || !model) return null;
    return {
        id: str(raw.id) || newId(),
        name: str(raw.name) || model,
        baseUrl,
        apiKey: str(raw.apiKey),
        model,
        systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : DEFAULT_AI_CONFIG.systemPrompt,
        vision: !!raw.vision,
    };
}

export function toAiConfig(p: ModelProfile): AiConfig {
    return {baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, systemPrompt: p.systemPrompt};
}

export function profileById(state: ModelHubState, id: string): ModelProfile | null {
    return state.profiles.find(p => p.id === id) || null;
}

export function chatProfile(state: ModelHubState): ModelProfile | null {
    return profileById(state, state.chatId) || state.profiles[0] || null;
}

export function visionProfiles(state: ModelHubState): ModelProfile[] {
    return state.profiles.filter(p => p.vision);
}

export function visionProfile(state: ModelHubState): ModelProfile | null {
    return profileById(state, state.visionId) || visionProfiles(state)[0] || null;
}

function emptyState(): ModelHubState {
    return {version: 1, profiles: [], chatId: "", visionId: ""};
}

async function loadLegacyConfig(plugin: Plugin): Promise<ModelProfile | null> {
    try {
        const raw = await plugin.loadData("ai-hub.json");
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        const cfg = (src && typeof src === "object" ? (src.config || src) : null) as any;
        if (!cfg || typeof cfg !== "object") return null;
        return normalizeProfile({
            id: "mp-legacy",
            name: "默认模型",
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            model: cfg.model,
            systemPrompt: cfg.systemPrompt,
            // 旧配置只有一份,识图也用它;迁移后用户可在模型管理里取消勾选
            vision: true,
        });
    } catch {
        return null;
    }
}

export async function loadModelHub(plugin: Plugin): Promise<ModelHubState> {
    let state = emptyState();
    try {
        const raw = await plugin.loadData(STORAGE_MODEL_HUB);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === "object") {
            const list = Array.isArray(parsed.profiles) ? parsed.profiles : [];
            state.profiles = list.map(normalizeProfile).filter(Boolean) as ModelProfile[];
            state.chatId = str(parsed.chatId);
            state.visionId = str(parsed.visionId);
        }
    } catch {
        state = emptyState();
    }
    if (state.profiles.length === 0) {
        const legacy = await loadLegacyConfig(plugin);
        if (legacy) {
            state.profiles = [legacy];
            state.chatId = legacy.id;
            state.visionId = legacy.id;
        }
    }
    // 兜底:默认 id 失效时指向第一个可用配置
    if (!profileById(state, state.chatId)) state.chatId = state.profiles[0]?.id || "";
    if (!profileById(state, state.visionId)) state.visionId = (visionProfiles(state)[0] || state.profiles[0])?.id || "";
    return state;
}

export async function saveModelHub(plugin: Plugin, state: ModelHubState): Promise<void> {
    await plugin.saveData(STORAGE_MODEL_HUB, {
        version: 1,
        profiles: state.profiles,
        chatId: state.chatId,
        visionId: state.visionId,
    });
}

// 新建一个空配置(模型名留空,由用户填写或从接口拉取)
export function createProfile(): ModelProfile {
    return {
        id: newId(),
        name: "新模型",
        baseUrl: "",
        apiKey: "",
        model: "",
        systemPrompt: DEFAULT_AI_CONFIG.systemPrompt,
        vision: false,
    };
}

function modelsEndpoint(baseUrl: string): {url: string; ollama: boolean} {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (/\/api$/i.test(base)) return {url: base.replace(/\/api$/i, "/api/tags"), ollama: true};
    if (/\/v1$/i.test(base)) return {url: `${base}/models`, ollama: false};
    return {url: `${base}/v1/models`, ollama: false};
}

// 拉取模型列表:优先 OpenAI 兼容 /models;失败再试 Ollama /api/tags
// (本地服务常见 baseUrl 填 http://127.0.0.1:11434,没有 /v1)。
export async function fetchProfileModels(profile: Pick<ModelProfile, "baseUrl" | "apiKey">): Promise<string[]> {
    const baseUrl = str(profile.baseUrl);
    if (!baseUrl) throw new Error("请先填写 API 地址");
    const headers: Record<string, string> = {"Accept": "application/json"};
    if (profile.apiKey) headers.Authorization = `Bearer ${profile.apiKey}`;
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
            const resp = await httpRequest(url, {method: "GET", headers});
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
            if (list.length) return Array.from(new Set(list)).sort((a, b) => a.localeCompare(b));
            lastError = "接口返回的模型列表为空";
        } catch (e) {
            lastError = (e as Error)?.message || String(e);
        }
    }
    throw new Error(lastError || "拉取模型失败");
}

// 测试连接:拉模型列表 + 一次极短对话。对话失败但列表成功时仍算可用,
// 并在返回里说明(部分代理不开放 /models,或模型只支持特定端点)。
export async function testProfile(profile: ModelProfile): Promise<{ok: boolean; models: string[]; note: string}> {
    let models: string[] = [];
    let listError = "";
    try {
        models = await fetchProfileModels(profile);
    } catch (e) {
        listError = (e as Error)?.message || String(e);
    }
    if (!profile.model) {
        return {ok: false, models, note: listError || "请先填写模型名"};
    }
    try {
        await chatCompletion(toAiConfig(profile), [{role: "user", content: "回复 pong"}]);
        return {ok: true, models, note: models.length ? `连接正常,可用模型 ${models.length} 个` : "对话请求成功(/models 未开放)"};
    } catch (e) {
        const msg = (e as Error)?.message || String(e);
        return {ok: false, models, note: `对话请求失败:${msg}${listError ? `;模型列表:${listError}` : ""}`};
    }
}
