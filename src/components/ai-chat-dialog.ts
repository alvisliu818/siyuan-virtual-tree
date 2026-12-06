// AI 对话对话框(llm-hub 的最小可用版)
// OpenAI 兼容 Chat Completions;请求走 api/http 的 Node/内核代理,避免渲染进程 CORS。
// 只保存在本机插件数据里,不上传到第三方(除了用户配置的 API 服务本身)。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    DEFAULT_AI_CONFIG,
    chatCompletion,
    normalizeAiConfig,
    type AiConfig,
    type AiMessage,
} from "../api/ai";
import {buildContextMessage, collectActiveTabContext} from "../utils/ai-context";
import {buildRagContext, retrieveRelevantNotes, type RagHit} from "../utils/ai-rag";

const STORAGE_KEY = "ai-hub.json";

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
                <span class="syfe-ai__model" id="syfe-ai-model"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-ai-settings">接口设置</button>
                <button class="b3-button b3-button--text" id="syfe-ai-clear">清空对话</button>
            </div>
            <div class="syfe-ai__config" id="syfe-ai-config" style="display:none;">
                <div class="syfe-ai__grid">
                    <label>API 地址<input class="b3-text-field" id="syfe-ai-base" placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1"></label>
                    <label>模型<input class="b3-text-field" id="syfe-ai-model-input" placeholder="gpt-4o-mini"></label>
                    <label>API Key<input class="b3-text-field" id="syfe-ai-key" type="password" placeholder="本地模型可留空"></label>
                    <label>系统提示词<textarea class="b3-text-field fn__block" id="syfe-ai-system" rows="3"></textarea></label>
                </div>
                <div class="syfe-ai__config-actions">
                    <button class="b3-button b3-button--outline" id="syfe-ai-save">保存设置</button>
                    <span class="syfe-orphan__status" id="syfe-ai-config-status">Key 只保存在本机插件数据中</span>
                </div>
            </div>
            <div class="syfe-ai__messages" id="syfe-ai-messages">
                <div class="syfe-ai__empty">配置接口后开始对话。支持 OpenAI 兼容服务，例如 OpenAI、Ollama、LM Studio、vLLM。</div>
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

    const modelEl = dialog.element.querySelector("#syfe-ai-model") as HTMLElement;
    const configEl = dialog.element.querySelector("#syfe-ai-config") as HTMLElement;
    const messagesEl = dialog.element.querySelector("#syfe-ai-messages") as HTMLElement;
    const inputEl = dialog.element.querySelector("#syfe-ai-input") as HTMLTextAreaElement;
    const sendBtn = dialog.element.querySelector("#syfe-ai-send") as HTMLButtonElement;
    const contextEl = dialog.element.querySelector("#syfe-ai-context") as HTMLInputElement;
    const ragEl = dialog.element.querySelector("#syfe-ai-rag") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-status") as HTMLElement;
    const baseInput = dialog.element.querySelector("#syfe-ai-base") as HTMLInputElement;
    const modelInput = dialog.element.querySelector("#syfe-ai-model-input") as HTMLInputElement;
    const keyInput = dialog.element.querySelector("#syfe-ai-key") as HTMLInputElement;
    const systemInput = dialog.element.querySelector("#syfe-ai-system") as HTMLTextAreaElement;
    const configStatus = dialog.element.querySelector("#syfe-ai-config-status") as HTMLElement;

    let cfg: AiConfig = {...DEFAULT_AI_CONFIG};
    let history: Array<{role: "user" | "assistant"; content: string}> = [];
    let busy = false;

    const renderConfig = () => {
        baseInput.value = cfg.baseUrl;
        modelInput.value = cfg.model;
        keyInput.value = cfg.apiKey;
        systemInput.value = cfg.systemPrompt;
        modelEl.textContent = cfg.model || "未配置模型";
    };

    const renderMessages = () => {
        if (!history.length) {
            messagesEl.innerHTML = `<div class="syfe-ai__empty">配置接口后开始对话。支持 OpenAI 兼容服务，例如 OpenAI、Ollama、LM Studio、vLLM。</div>`;
            return;
        }
        messagesEl.innerHTML = history.map(m => bubbleHTML(m.role === "user" ? "user" : "assistant", m.content)).join("");
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const appendError = (message: string) => {
        messagesEl.insertAdjacentHTML("beforeend", bubbleHTML("error", message));
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const saveConfig = async () => {
        cfg = normalizeAiConfig({
            baseUrl: baseInput.value,
            apiKey: keyInput.value,
            model: modelInput.value,
            systemPrompt: systemInput.value,
        });
        if (!cfg.baseUrl || !cfg.model) {
            configStatus.textContent = "API 地址和模型不能为空";
            return;
        }
        try {
            await plugin.saveData(STORAGE_KEY, {version: 1, config: cfg});
            renderConfig();
            configStatus.textContent = "已保存";
            showMessage("AI 接口设置已保存", 2000, "info");
        } catch (e) {
            configStatus.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    };

    const send = async () => {
        if (busy) return;
        const text = inputEl.value.trim();
        if (!text) return;
        if (!cfg.baseUrl || !cfg.model) {
            statusEl.textContent = "先点「接口设置」配置 API 地址和模型";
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

    dialog.element.querySelector("#syfe-ai-settings")?.addEventListener("click", () => {
        configEl.style.display = configEl.style.display === "none" ? "" : "none";
    });
    dialog.element.querySelector("#syfe-ai-save")?.addEventListener("click", () => void saveConfig());
    dialog.element.querySelector("#syfe-ai-clear")?.addEventListener("click", () => {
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

    void (async () => {
        try {
            const raw = await plugin.loadData(STORAGE_KEY);
            const src = typeof raw === "string" ? JSON.parse(raw) : raw;
            cfg = normalizeAiConfig(src?.config || src || DEFAULT_AI_CONFIG);
        } catch {
            cfg = {...DEFAULT_AI_CONFIG};
        }
        renderConfig();
    })();
}
