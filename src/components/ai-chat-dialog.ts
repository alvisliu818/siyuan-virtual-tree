// AI 对话对话框(llm-hub 的最小可用版)
// OpenAI 兼容 Chat Completions;请求走 api/http 的 Node/内核代理,避免渲染进程 CORS。
// 模型来自「AI 模型管理」(ai-models.json,多份配置);旧 ai-hub.json 自动迁移。
import {Dialog} from "siyuan";
import type {Plugin} from "siyuan";
import {DEFAULT_AI_CONFIG, chatCompletion, type AiConfig, type AiMessage} from "../api/ai";
import {loadModelHub, saveModelHub, toAiConfig, type ModelHubState, type ModelProfile} from "../api/model-hub";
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
                <div class="syfe-ai__empty">在「模型管理」里配置 OpenAI 兼容接口后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>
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
    let profiles: ModelProfile[] = [];
    let cfg: AiConfig = {...DEFAULT_AI_CONFIG};
    let history: Array<{role: "user" | "assistant"; content: string}> = [];
    let busy = false;

    const applyProfile = (id: string) => {
        const p = profiles.find(x => x.id === id) || profiles[0] || null;
        if (p) cfg = toAiConfig(p);
    };

    const renderModels = () => {
        if (!profiles.length) {
            modelSelect.innerHTML = `<option value="">未配置模型</option>`;
            modelSelect.disabled = true;
            return;
        }
        modelSelect.disabled = false;
        const activeId = hub?.chatId || profiles[0].id;
        modelSelect.innerHTML = profiles
            .map(p => `<option value="${escapeHTML(p.id)}"${p.id === activeId ? " selected" : ""}>${escapeHTML(p.name || p.model || "未命名")} · ${escapeHTML(p.model)}</option>`)
            .join("");
        applyProfile(activeId);
    };

    const reloadModels = async () => {
        hub = await loadModelHub(plugin);
        profiles = hub.profiles;
        renderModels();
    };

    const renderMessages = () => {
        if (!history.length) {
            messagesEl.innerHTML = profiles.length
                ? `<div class="syfe-ai__empty">当前模型：${escapeHTML(cfg.model || "未配置")}。输入问题开始对话。</div>`
                : `<div class="syfe-ai__empty">在「模型管理」里配置 OpenAI 兼容接口后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>`;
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
        if (!cfg.baseUrl || !cfg.model) {
            statusEl.textContent = "先打开「模型管理」配置接口地址和模型";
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
        hub.chatId = modelSelect.value;
        applyProfile(modelSelect.value);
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
