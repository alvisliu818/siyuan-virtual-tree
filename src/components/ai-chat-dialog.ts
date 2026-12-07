// AI 对话对话框(llm-hub 的最小可用版)
// OpenAI 兼容 Chat Completions;请求走 api/http 的 Node/内核代理,避免渲染进程 CORS。
// 模型来自「AI 模型管理」v2:一个 Provider 下挂多个模型,顶部下拉按 Provider 分组。
import {Dialog} from "siyuan";
import type {Plugin} from "siyuan";
import {DEFAULT_AI_CONFIG, chatCompletion, type AiConfig, type AiMessage} from "../api/ai";
import {
    allModels,
    loadModelHub,
    parseRefKey,
    refKey,
    resolveModel,
    saveModelHub,
    toAiConfig,
    type ModelHubState,
    type ResolvedModel,
} from "../api/model-hub";
import {openModelManagerDialog} from "./model-manager-dialog";
import {buildContextMessage, collectActiveTabContext} from "../utils/ai-context";
import {buildRagContext, retrieveRelevantNotes, type RagHit} from "../utils/ai-rag";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function bubbleHTML(role: "user" | "assistant" | "error", content: string): string {
    const label = role === "user" ? "你" : (role === "assistant" ? "AI" : "错误");
    return `<div class="syfe-ai__msg syfe-ai__msg--${role}">
        <div class="syfe-ai__role">${label}</div>
        <div class="syfe-ai__bubble">${escapeHTML(content)}</div>
    </div>`;
}

export function openAiChatDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "AI 对话",
        content: `<div class="b3-dialog__content syfe-ai">
            <div class="syfe-ai__bar">
                <select class="b3-select syfe-ai__model-select" id="syfe-ai-model-select"></select>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-ai-settings">模型管理</button>
                <button class="b3-button b3-button--text" id="syfe-ai-clear">清空对话</button>
            </div>
            <div class="syfe-ai__messages" id="syfe-ai-messages">
                <div class="syfe-ai__empty">在「模型管理」里建立一个 Provider、拉取并勾选模型后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>
            </div>
            <div class="syfe-ai__compose">
                <textarea class="b3-text-field" id="syfe-ai-input" rows="3" placeholder="输入问题，Enter 发送，Shift+Enter 换行"></textarea>
                <div class="syfe-ai__sendrow">
                    <label class="syfe-ai__context" title="只读取当前可见的插件 Markdown/代码页签，不读取思源原生文档">
                        <input type="checkbox" id="syfe-ai-context"> 附带当前页签正文
                    </label>
                    <label class="syfe-ai__context" title="按关键词扫描 /data 下的 Markdown，把最相关的 3 篇片段发给模型；不是向量检索，勾选后才会读取并发送">
                        <input type="checkbox" id="syfe-ai-rag"> 引用相关笔记
                    </label>
                    <span class="syfe-orphan__status" id="syfe-ai-status"></span>
                    <button class="b3-button" id="syfe-ai-send">发送</button>
                </div>
            </div>
        </div>`,
        width: "820px",
        height: "680px",
    });

    const modelSelect = dialog.element.querySelector("#syfe-ai-model-select") as HTMLSelectElement;
    const messagesEl = dialog.element.querySelector("#syfe-ai-messages") as HTMLElement;
    const inputEl = dialog.element.querySelector("#syfe-ai-input") as HTMLTextAreaElement;
    const sendBtn = dialog.element.querySelector("#syfe-ai-send") as HTMLButtonElement;
    const contextEl = dialog.element.querySelector("#syfe-ai-context") as HTMLInputElement;
    const ragEl = dialog.element.querySelector("#syfe-ai-rag") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-status") as HTMLElement;

    let hub: ModelHubState | null = null;
    let models: ResolvedModel[] = [];
    let current: ResolvedModel | null = null;
    let cfg: AiConfig = {...DEFAULT_AI_CONFIG};
    let history: Array<{role: "user" | "assistant"; content: string}> = [];
    let busy = false;

    const setCurrent = (r: ResolvedModel | null) => {
        current = r;
        cfg = r ? toAiConfig(r) : {...DEFAULT_AI_CONFIG};
    };

    const renderModels = () => {
        if (!models.length) {
            modelSelect.innerHTML = `<option value="">未配置模型</option>`;
            modelSelect.disabled = true;
            setCurrent(null);
            return;
        }
        modelSelect.disabled = false;
        const groups = new Map<string, ResolvedModel[]>();
        for (const m of models) {
            const list = groups.get(m.provider.id) || [];
            list.push(m);
            groups.set(m.provider.id, list);
        }
        let html = "";
        for (const [providerId, list] of groups) {
            const provider = list[0].provider;
            html += `<optgroup label="${escapeHTML(provider.name || provider.baseUrl)}">`;
            for (const m of list) {
                const key = refKey({providerId, model: m.model});
                html += `<option value="${escapeHTML(key)}">${escapeHTML(m.model)}${m.vision ? " · 识图" : ""}</option>`;
            }
            html += `</optgroup>`;
        }
        modelSelect.innerHTML = html;
        const preferred = (hub && resolveModel(hub, hub.chat)) || models[0];
        setCurrent(preferred);
        if (preferred) modelSelect.value = refKey({providerId: preferred.provider.id, model: preferred.model});
    };

    const reloadModels = async () => {
        hub = await loadModelHub(plugin);
        models = allModels(hub);
        renderModels();
    };

    const renderMessages = () => {
        if (!history.length) {
            messagesEl.innerHTML = current
                ? `<div class="syfe-ai__empty">当前模型：${escapeHTML(current.provider.name)} / ${escapeHTML(current.model)}。输入问题开始对话。</div>`
                : `<div class="syfe-ai__empty">在「模型管理」里建立一个 Provider、拉取并勾选模型后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>`;
            return;
        }
        messagesEl.innerHTML = history.map(m => bubbleHTML(m.role === "user" ? "user" : "assistant", m.content)).join("");
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const appendError = (message: string) => {
        messagesEl.insertAdjacentHTML("beforeend", bubbleHTML("error", message));
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const send = async () => {
        if (busy) return;
        const text = inputEl.value.trim();
        if (!text) return;
        if (!current || !cfg.baseUrl || !cfg.model) {
            statusEl.textContent = "先打开「模型管理」建立 Provider 并勾选模型";
            return;
        }
        busy = true;
        sendBtn.disabled = true;
        statusEl.textContent = "请求中…";
        inputEl.value = "";
        history.push({role: "user", content: text});
        renderMessages();
        const request: AiMessage[] = [];
        let systemContent = cfg.systemPrompt.trim();
        let contextNote = "";
        if (contextEl.checked) {
            const ctx = collectActiveTabContext(plugin as any);
            if (ctx) {
                const context = buildContextMessage(ctx);
                systemContent = systemContent ? `${systemContent}\n\n${context}` : context;
                contextNote = `已附带 ${ctx.path}`;
            } else {
                contextNote = "未找到可附带的页签";
            }
        }
        if (ragEl.checked) {
            statusEl.textContent = "检索相关笔记…";
            let hits: RagHit[] = [];
            try {
                hits = await retrieveRelevantNotes(text);
            } catch {
                hits = [];
            }
            if (hits.length) {
                const rag = buildRagContext(hits);
                systemContent = systemContent ? `${systemContent}\n\n${rag}` : rag;
                contextNote = [contextNote, `已引用 ${hits.length} 篇笔记`].filter(Boolean).join("，");
            } else {
                contextNote = [contextNote, "未找到相关笔记"].filter(Boolean).join("，");
            }
        }
        if (systemContent) request.push({role: "system", content: systemContent});
        request.push(...history);
        statusEl.textContent = "请求中…";
        try {
            const reply = await chatCompletion(cfg, request);
            history.push({role: "assistant", content: reply});
            renderMessages();
            statusEl.textContent = contextNote ? `完成，${contextNote}` : "完成";
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            statusEl.textContent = `失败：${msg}`;
            appendError(msg);
        } finally {
            busy = false;
            sendBtn.disabled = false;
        }
    };

    modelSelect.addEventListener("change", () => {
        if (!hub) return;
        const ref = parseRefKey(modelSelect.value);
        const resolved = resolveModel(hub, ref);
        if (!ref || !resolved) return;
        hub.chat = ref;
        setCurrent(resolved);
        void saveModelHub(plugin, hub);
        renderMessages();
    });
    dialog.element.querySelector("#syfe-ai-settings")!.addEventListener("click", () => {
        void openModelManagerDialog(plugin, () => {
            void reloadModels().then(renderMessages);
        });
    });
    dialog.element.querySelector("#syfe-ai-clear")!.addEventListener("click", () => {
        history = [];
        renderMessages();
        statusEl.textContent = "";
    });
    sendBtn.addEventListener("click", () => void send());
    inputEl.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            void send();
        }
    });

    void reloadModels().then(renderMessages);
}
