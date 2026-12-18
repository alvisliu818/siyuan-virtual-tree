// AI 对话对话框（llm-hub 按功能并入现有对话面板）。
// OpenAI 兼容 Chat Completions：流式输出/停止、会话历史、提示词回放、保存为 Markdown 笔记。
// 请求走 api/http 的 Node/内核代理，模型来自「AI 模型管理」v2。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {DEFAULT_AI_CONFIG, chatCompletionStream, type AiConfig, type AiMessage} from "../api/ai";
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
import {mkdir, writeFile} from "../api/file";
import {openModelManagerDialog} from "./model-manager-dialog";
import {buildContextMessage, collectActiveTabContext} from "../utils/ai-context";
import {buildRagContext, retrieveRelevantNotes, type RagHit} from "../utils/ai-rag";
import {
    createAiChatSession,
    deleteAiChatSession,
    emptyAiChatStore,
    loadAiChatStore,
    rememberAiPrompt,
    saveAiChatStore,
    sortedSessions,
    titleFromPrompt,
    upsertAiChatSession,
    type AiChatEntry,
    type AiChatSession,
    type AiChatStore,
} from "../utils/ai-chat-history";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function bubbleHTML(role: "user" | "assistant" | "error", content: string, idx = -1): string {
    const label = role === "user" ? "你" : (role === "assistant" ? "AI" : "错误");
    return `<div class="syfe-ai__msg syfe-ai__msg--${role}${idx >= 0 ? ` syfe-ai__msg--live` : ""}"${idx >= 0 ? ` data-idx="${idx}"` : ""}>
        <div class="syfe-ai__role">${label}</div>
        <div class="syfe-ai__bubble">${escapeHTML(content)}</div>
    </div>`;
}

function timeLabel(ts: number): string {
    const d = new Date(ts);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function pathStamp(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function buildChatMarkdown(session: AiChatSession, modelLabel: string): string {
    const lines: string[] = [`# ${session.title}`, ""];
    lines.push(`- 模型：${modelLabel || "未知"}`);
    lines.push(`- 创建时间：${new Date(session.createdAt).toLocaleString()}`);
    lines.push(`- 更新时间：${new Date(session.updatedAt).toLocaleString()}`);
    lines.push("");
    for (const entry of session.messages) {
        if (!entry.content.trim()) continue;
        lines.push(entry.role === "user" ? "## 你" : "## AI", "", entry.content.trim(), "");
    }
    return `${lines.join("\n").trimEnd()}\n`;
}

function promptText(title: string, initial = "", placeholder = ""): Promise<string | null> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: string | null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const dlg = new Dialog({
            title,
            width: "520px",
            content: `<div class="b3-dialog__content syfe-ver-prompt">
    <input class="b3-text-field fn__flex-1 syfe-ver-prompt__input" id="syfe-ai-prompt-input" type="text" placeholder="${escapeHTML(placeholder)}" />
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-ai-prompt-cancel" type="button">取消</button>
    <button class="b3-button b3-button--text" id="syfe-ai-prompt-ok" type="button">确定</button>
</div>`,
        });
        const input = dlg.element.querySelector("#syfe-ai-prompt-input") as HTMLInputElement;
        input.value = initial;
        const ok = () => done(input.value);
        dlg.element.querySelector("#syfe-ai-prompt-ok")?.addEventListener("click", ok);
        dlg.element.querySelector("#syfe-ai-prompt-cancel")?.addEventListener("click", () => done(null));
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                e.preventDefault();
                ok();
            } else if (e.key === "Escape") {
                e.preventDefault();
                done(null);
            }
        });
        setTimeout(() => {
            try {
                input.focus();
                input.select();
            } catch { /* ignore */ }
        }, 0);
    });
}

export function openAiChatDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "AI 对话",
        content: `<div class="b3-dialog__content syfe-ai">
            <div class="syfe-ai__bar">
                <select class="b3-select syfe-ai__model-select" id="syfe-ai-model-select"></select>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-ai-history-btn">历史 (0)</button>
                <button class="b3-button b3-button--text" id="syfe-ai-new">新对话</button>
                <button class="b3-button b3-button--text" id="syfe-ai-save-note">保存为笔记</button>
                <button class="b3-button b3-button--text" id="syfe-ai-settings">模型管理</button>
            </div>
            <div class="syfe-ai__history" id="syfe-ai-history" hidden></div>
            <div class="syfe-ai__messages" id="syfe-ai-messages">
                <div class="syfe-ai__empty">在「模型管理」里建立一个 Provider、拉取并勾选模型后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>
            </div>
            <div class="syfe-ai__compose">
                <textarea class="b3-text-field" id="syfe-ai-input" rows="3" placeholder="输入问题，Enter 发送，Shift+Enter 换行；↑↓ 可回放历史提问"></textarea>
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
        width: "900px",
        height: "700px",
    });

    const modelSelect = dialog.element.querySelector("#syfe-ai-model-select") as HTMLSelectElement;
    const messagesEl = dialog.element.querySelector("#syfe-ai-messages") as HTMLElement;
    const inputEl = dialog.element.querySelector("#syfe-ai-input") as HTMLTextAreaElement;
    const sendBtn = dialog.element.querySelector("#syfe-ai-send") as HTMLButtonElement;
    const contextEl = dialog.element.querySelector("#syfe-ai-context") as HTMLInputElement;
    const ragEl = dialog.element.querySelector("#syfe-ai-rag") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-status") as HTMLElement;
    const historyBtn = dialog.element.querySelector("#syfe-ai-history-btn") as HTMLButtonElement;
    const historyEl = dialog.element.querySelector("#syfe-ai-history") as HTMLElement;
    const newBtn = dialog.element.querySelector("#syfe-ai-new") as HTMLButtonElement;
    const saveNoteBtn = dialog.element.querySelector("#syfe-ai-save-note") as HTMLButtonElement;

    let hub: ModelHubState | null = null;
    let models: ResolvedModel[] = [];
    let current: ResolvedModel | null = null;
    let cfg: AiConfig = {...DEFAULT_AI_CONFIG};
    let store: AiChatStore = emptyAiChatStore();
    let session: AiChatSession | null = null;
    let history: AiChatEntry[] = [];
    let busy = false;
    let abortController: AbortController | null = null;
    let showHistory = false;
    let promptIdx = -1;
    let promptDraft = "";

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

    const applySessionModel = () => {
        if (!session?.model || !hub) return;
        const ref = parseRefKey(session.model);
        const resolved = resolveModel(hub, ref);
        if (!ref || !resolved) return;
        setCurrent(resolved);
        modelSelect.value = session.model;
    };

    const reloadModels = async () => {
        hub = await loadModelHub(plugin);
        models = allModels(hub);
        renderModels();
        applySessionModel();
    };

    const renderMessages = () => {
        if (!history.length) {
            messagesEl.innerHTML = current
                ? `<div class="syfe-ai__empty">当前模型：${escapeHTML(current.provider.name)} / ${escapeHTML(current.model)}。输入问题开始对话。</div>`
                : `<div class="syfe-ai__empty">在「模型管理」里建立一个 Provider、拉取并勾选模型后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>`;
            return;
        }
        messagesEl.innerHTML = history.map((m, idx) => bubbleHTML(m.role, m.content, idx)).join("");
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const updateStreamingBubble = (idx: number, content: string) => {
        const bubble = messagesEl.querySelector(`.syfe-ai__msg[data-idx="${idx}"] .syfe-ai__bubble`) as HTMLElement | null;
        if (!bubble) {
            renderMessages();
            return;
        }
        bubble.textContent = content || "…";
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const appendError = (message: string) => {
        messagesEl.insertAdjacentHTML("beforeend", bubbleHTML("error", message));
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const persistStore = async () => {
        if (session) upsertAiChatSession(store, session);
        await saveAiChatStore(store);
    };

    const renderHistoryCount = () => {
        historyBtn.textContent = `历史 (${store.sessions.length})`;
    };

    const renderHistoryPanel = () => {
        historyEl.hidden = !showHistory;
        renderHistoryCount();
        if (!showHistory) return;
        const sessions = sortedSessions(store);
        if (!sessions.length) {
            historyEl.innerHTML = `<div class="syfe-ai__hempty">还没有历史对话；发送第一条消息后会自动保存在本机。</div>`;
            return;
        }
        historyEl.innerHTML = sessions.map(item => {
            const active = session?.id === item.id;
            const modelName = item.model ? item.model.split("::").pop() : "";
            return `<div class="syfe-ai__hrow${active ? " is-active" : ""}" data-id="${escapeHTML(item.id)}">
                <div class="syfe-ai__hinfo">
                    <div class="syfe-ai__htitle">${escapeHTML(item.title)}</div>
                    <div class="syfe-ai__hmeta">${item.messages.length} 条 · ${timeLabel(item.updatedAt)}${modelName ? ` · ${escapeHTML(modelName)}` : ""}</div>
                </div>
                <button class="b3-button b3-button--text" type="button" data-act="rename">改名</button>
                <button class="b3-button b3-button--text" type="button" data-act="delete">删除</button>
            </div>`;
        }).join("");
    };

    const loadSession = async (target: AiChatSession) => {
        if (busy) return;
        session = target;
        history = target.messages;
        store.activeId = target.id;
        showHistory = false;
        applySessionModel();
        renderHistoryPanel();
        renderMessages();
        await saveAiChatStore(store);
        statusEl.textContent = "";
    };

    const resetToDraft = async () => {
        if (busy) {
            abortController?.abort();
            return;
        }
        session = null;
        history = [];
        store.activeId = "";
        showHistory = false;
        promptIdx = -1;
        promptDraft = "";
        renderHistoryPanel();
        renderMessages();
        statusEl.textContent = "";
        await saveAiChatStore(store);
    };

    const saveAsNote = async () => {
        if (!history.length) {
            showMessage("当前对话还没有内容可保存", 2500, "info");
            return;
        }
        const title = session?.title || titleFromPrompt(history.find(m => m.role === "user")?.content || "AI 对话");
        const defPath = `/data/ai-chat/ai-chat-${pathStamp()}.md`;
        const input = await promptText("保存为笔记", defPath, "目标 Markdown 路径（如 /data/ai-chat/对话.md）");
        if (!input) return;
        let path = input.trim().replace(/\\/g, "/");
        if (!path) return;
        if (!path.startsWith("/")) path = `/${path}`;
        if (!/\.md$/i.test(path)) path = `${path}.md`;
        const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
        const modelLabel = current ? `${current.provider.name} / ${current.model}` : "";
        const markdown = buildChatMarkdown({
            id: session?.id || "draft",
            title,
            createdAt: session?.createdAt || Date.now(),
            updatedAt: Date.now(),
            messages: history,
        }, modelLabel);
        try {
            await mkdir(dir).catch(() => undefined);
            await writeFile(path, markdown);
            showMessage(`已保存到 ${path}`, 3500, "info");
            statusEl.textContent = `已保存到 ${path}`;
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 3500, "error");
        }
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
        abortController = new AbortController();
        const controller = abortController;
        sendBtn.disabled = false;
        sendBtn.textContent = "停止";
        statusEl.textContent = "请求中…";
        inputEl.value = "";
        promptIdx = -1;
        promptDraft = "";
        if (!session) {
            session = createAiChatSession(current ? refKey({providerId: current.provider.id, model: current.model}) : undefined);
            history = session.messages;
            store.sessions.unshift(session);
            store.activeId = session.id;
        }
        if (!history.some(m => m.role === "user")) session.title = titleFromPrompt(text);
        if (current) session.model = refKey({providerId: current.provider.id, model: current.model});
        session.messages = history;
        history.push({role: "user", content: text, at: Date.now()});
        rememberAiPrompt(store, text);
        await persistStore();
        renderHistoryCount();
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
        for (const entry of history) {
            if (entry.content.trim()) request.push({role: entry.role, content: entry.content});
        }
        // 流式占位气泡
        history.push({role: "assistant", content: "", at: Date.now()});
        const placeholderIdx = history.length - 1;
        renderMessages();
        statusEl.textContent = "生成中…";
        try {
            const reply = await chatCompletionStream(cfg, request, {
                signal: controller.signal,
                onDelta: (_delta, full) => {
                    if (!history[placeholderIdx]) return;
                    history[placeholderIdx].content = full;
                    updateStreamingBubble(placeholderIdx, full);
                },
            });
            history[placeholderIdx].content = reply;
            history[placeholderIdx].at = Date.now();
            session.messages = history;
            await persistStore();
            renderMessages();
            renderHistoryPanel();
            statusEl.textContent = contextNote ? `完成，${contextNote}` : "完成";
        } catch (e) {
            const err = e as Error;
            const aborted = err?.name === "AbortError" || controller.signal.aborted;
            if (aborted) {
                const partial = String(history[placeholderIdx]?.content || "").trim();
                if (partial) {
                    history[placeholderIdx].content = partial;
                    history[placeholderIdx].at = Date.now();
                } else {
                    history.splice(placeholderIdx, 1);
                }
                session.messages = history;
                await persistStore();
                renderMessages();
                renderHistoryPanel();
                statusEl.textContent = "已停止";
            } else {
                const partial = String(history[placeholderIdx]?.content || "").trim();
                if (partial) {
                    history[placeholderIdx].content = partial;
                    history[placeholderIdx].at = Date.now();
                } else {
                    history.splice(placeholderIdx, 1);
                }
                session.messages = history;
                const msg = err?.message || String(e);
                await persistStore();
                renderMessages();
                renderHistoryPanel();
                statusEl.textContent = `失败：${msg}`;
                appendError(msg);
            }
        } finally {
            busy = false;
            abortController = null;
            sendBtn.textContent = "发送";
            sendBtn.disabled = false;
            try {
                inputEl.focus();
            } catch { /* ignore */ }
        }
    };

    modelSelect.addEventListener("change", () => {
        if (!hub) return;
        const ref = parseRefKey(modelSelect.value);
        const resolved = resolveModel(hub, ref);
        if (!ref || !resolved) return;
        hub.chat = ref;
        setCurrent(resolved);
        if (session) {
            session.model = modelSelect.value;
            void persistStore();
        }
        void saveModelHub(plugin, hub);
        if (!history.length) renderMessages();
    });
    dialog.element.querySelector("#syfe-ai-settings")!.addEventListener("click", () => {
        void openModelManagerDialog(plugin, () => {
            void reloadModels().then(renderMessages);
        });
    });
    historyBtn.addEventListener("click", () => {
        showHistory = !showHistory;
        renderHistoryPanel();
    });
    historyEl.addEventListener("click", (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        const row = target?.closest(".syfe-ai__hrow") as HTMLElement | null;
        if (!row) return;
        const id = String(row.dataset.id || "");
        const item = store.sessions.find(s => s.id === id);
        if (!item) return;
        const btn = target?.closest("[data-act]") as HTMLElement | null;
        if (btn) {
            e.preventDefault();
            e.stopPropagation();
            const act = btn.dataset.act;
            if (act === "delete") {
                if (busy) return;
                const wasActive = session?.id === id;
                deleteAiChatSession(store, id);
                if (wasActive) {
                    session = null;
                    history = [];
                }
                void saveAiChatStore(store).then(() => {
                    renderHistoryPanel();
                    if (wasActive) renderMessages();
                });
            } else if (act === "rename") {
                void promptText("重命名对话", item.title, "对话标题").then(name => {
                    if (name === null) return;
                    const clean = name.replace(/\s+/g, " ").trim().slice(0, 60);
                    if (!clean) return;
                    item.title = clean;
                    void saveAiChatStore(store).then(renderHistoryPanel);
                });
            }
            return;
        }
        void loadSession(item);
    });
    newBtn.addEventListener("click", () => void resetToDraft());
    saveNoteBtn.addEventListener("click", () => void saveAsNote());
    sendBtn.addEventListener("click", () => {
        if (busy) {
            abortController?.abort();
            return;
        }
        void send();
    });
    inputEl.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            void send();
            return;
        }
        if (e.isComposing || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
        const prompts = store.prompts;
        if (!prompts.length) return;
        const atStart = inputEl.selectionStart === 0 && inputEl.selectionEnd === 0;
        const atEnd = inputEl.selectionStart === inputEl.value.length && inputEl.selectionEnd === inputEl.value.length;
        if (e.key === "ArrowUp" && atStart) {
            e.preventDefault();
            if (promptIdx < 0) {
                promptDraft = inputEl.value;
                promptIdx = 0;
            } else if (promptIdx < prompts.length - 1) {
                promptIdx++;
            }
            inputEl.value = prompts[promptIdx] || "";
            inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
        } else if (e.key === "ArrowDown" && promptIdx >= 0 && atEnd) {
            e.preventDefault();
            if (promptIdx < prompts.length - 1) {
                promptIdx++;
                inputEl.value = prompts[promptIdx] || "";
            } else {
                promptIdx = -1;
                inputEl.value = promptDraft;
            }
            inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
        }
    });

    void (async () => {
        store = await loadAiChatStore();
        await reloadModels();
        const initial = store.activeId
            ? store.sessions.find(item => item.id === store.activeId)
            : sortedSessions(store)[0];
        if (initial) {
            session = initial;
            history = initial.messages;
        } else {
            session = null;
            history = [];
        }
        applySessionModel();
        renderHistoryPanel();
        renderMessages();
        setTimeout(() => {
            try { inputEl.focus(); } catch { /* ignore */ }
        }, 40);
    })();
}