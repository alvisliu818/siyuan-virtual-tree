// 相关笔记（Obsidian smart-connections 的本地轻量版）。
// 不调用远程模型、不建向量库：用当前笔记或手动关键词在全库 Markdown 中按 TF-IDF 找相似笔记。
import {Dialog, showMessage} from "siyuan";
import {getVisibleMarkdownContent, openMarkdownTab} from "../tabs/markdown-tab";
import {setPendingRef} from "../utils/file-ref";
import {findRelatedNotes, searchRelatedNotesByQuery, type RelatedNoteHit} from "../utils/related-notes";
import {basename} from "../utils/path";
import {copyText} from "./file-tree";
import {readTextFile} from "../api/file";
import {loadModelHub, chatModel, toAiConfig} from "../api/model-hub";
import {chatCompletion} from "../api/ai";
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openRelatedNotesDialog(plugin: any): void {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    let mode: "note" | "query" = visiblePath ? "note" : "query";
    let hits: RelatedNoteHit[] = [];
    let scanned = 0;
    let truncated = false;
    let busy = false;
    let lastLabel = "";
    let aiText = "";

    const dialog = new Dialog({
        title: "相关笔记（本地关键词 + 语义混合相似度）",
        width: "760px",
        height: "760px",
        content: `<div class="b3-dialog__content syfe-related">
            <div class="syfe-related__hint">按当前笔记正文或手动输入的关键词，用全库 Markdown 的 TF-IDF 词项重合度排序；勾选「语义混合排序」后叠加本地 512 维特征哈希向量余弦相似度（可召回没有相同词但主题相近的笔记）；不联网、不上传内容。</div>
            <div class="syfe-related__bar">
                <button class="b3-button b3-button--outline" data-act="use-note">用当前笔记</button>
                <input class="b3-text-field fn__flex-1" data-role="query" placeholder="输入关键词，例如：读书笔记 复盘" />
                <button class="b3-button" data-act="run-query">按关键词找</button>
                <button class="b3-button b3-button--text" data-act="refresh">刷新</button>
            </div>
            <label class="syfe-related__semantic" style="display:flex;align-items:center;gap:6px;font-size:12px;margin:4px 0 2px;">
                <input type="checkbox" data-role="semantic" /> 语义混合排序（本地向量特征哈希，无需联网或模型）
            </label>
            <div class="syfe-related__status" data-role="status"></div>
            <div class="syfe-related__list" data-role="list"></div>
            <div class="syfe-related__actions">
                <button class="b3-button b3-button--text" data-act="copy">复制为 Markdown 列表</button>
                <button class="b3-button b3-button--outline" data-act="ai-analyze">AI 关联分析</button>
                <button class="b3-button b3-button--text" data-act="insert-ai" disabled>插入当前笔记</button>
            </div>
            <div class="syfe-related__ai" data-role="ai" style="display:none;"></div>
            <div class="syfe-related__chat" data-role="chat">
                <div class="syfe-related__chat-head">
                    <span class="syfe-related__chat-title">与笔记对话</span>
                    <span class="syfe-related__chat-tip">基于当前笔记与上方相关笔记回答</span>
                    <button class="b3-button b3-button--text" data-act="chat-insert" disabled>插入回答</button>
                    <button class="b3-button b3-button--text" data-act="chat-clear">清空</button>
                </div>
                <div class="syfe-related__chat-log" data-role="chat-log"><div class="syfe-related__chat-empty">先找出相关笔记，或直接在当前笔记下提问。</div></div>
                <div class="syfe-related__chat-input">
                    <textarea class="b3-text-field" data-role="chat-input" rows="2" placeholder="问一个关于当前笔记/相关笔记的问题，Ctrl+Enter 发送…"></textarea>
                    <button class="b3-button" data-act="chat-send">发送</button>
                </div>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const queryEl = q<HTMLInputElement>('[data-role="query"]');
    const semanticEl = q<HTMLInputElement>('[data-role="semantic"]');
    const useNoteBtn = q<HTMLButtonElement>('[data-act="use-note"]');
    if (!visiblePath) useNoteBtn.disabled = true;
    if (visible?.text) {
        queryEl.placeholder = `当前笔记：${basename(visiblePath)}（或直接输入关键词）`;
    }

    const render = () => {
        statusEl.textContent = busy
            ? statusEl.textContent
            : `${lastLabel}${semanticEl.checked ? " · 语义混合" : ""} · 扫描 ${scanned} 篇${truncated ? "（达到上限）" : ""} · 找到 ${hits.length} 篇`;
        listEl.innerHTML = "";
        if (!hits.length) {
            if (!busy) listEl.innerHTML = `<div class="syfe-related__empty">没有找到足够相关的笔记；可以打开一篇内容更丰富的笔记，或换几个关键词。</div>`;
            return;
        }
        const maxScore = Math.max(1, ...hits.map(h => h.score));
        for (const hit of hits) {
            const row = document.createElement("button");
            row.className = "syfe-related__item";
            row.innerHTML = `<span class="syfe-related__head">
                    <span class="syfe-related__title">${esc(hit.title)}</span>
                    <span class="syfe-related__score">${hit.score.toFixed(2)}</span>
                </span>
                <span class="syfe-related__bar">
                    <span class="syfe-related__barfill" style="width:${Math.max(4, Math.round((hit.score / maxScore) * 100))}%"></span>
                </span>
                <span class="syfe-related__snippet">${esc(hit.snippet)}</span>
                <span class="syfe-related__meta">${esc(hit.path)}${hit.sharedTerms.length ? ` · 共同词：${esc(hit.sharedTerms.join("、"))}` : ""}${hit.semanticScore !== undefined ? ` · 语义 ${hit.semanticScore.toFixed(3)}` : ""}</span>`;
            row.title = hit.path;
            row.addEventListener("click", () => {
                setPendingRef(hit.path, {path: hit.path, line: 1});
                openMarkdownTab(plugin, hit.path);
            });
            listEl.appendChild(row);
        }
    };

    const run = async (which: "note" | "query", force = false) => {
        if (busy) return;
        busy = true;
        hits = [];
        statusEl.textContent = "正在扫描 Markdown 并计算相似度…";
        listEl.innerHTML = `<div class="syfe-related__empty">正在扫描 Markdown 并计算相似度…</div>`;
        try {
            let result;
            const semantic = semanticEl.checked;
            if (which === "note") {
                const latest = getVisibleMarkdownContent(plugin);
                if (!latest?.path || !latest.text.trim()) {
                    busy = false;
                    showMessage("当前没有可见的 Markdown 笔记内容", 3000, "info");
                    render();
                    return;
                }
                lastLabel = `来源：${basename(latest.path)}`;
                result = await findRelatedNotes(latest.path, latest.text, {semantic, force});
            } else {
                const query = queryEl.value.trim() || visible?.text || "";
                if (!query) {
                    busy = false;
                    showMessage("先打开笔记或输入关键词", 3000, "info");
                    render();
                    return;
                }
                lastLabel = `关键词：${query.slice(0, 40)}`;
                result = await searchRelatedNotesByQuery(query, {semantic, force});
            }
            hits = result.hits;
            scanned = result.scanned;
            truncated = result.truncated;
        } catch (e) {
            showMessage(`查找相关笔记失败：${(e as Error)?.message || e}`, 5000, "error");
            statusEl.textContent = `查找失败：${(e as Error)?.message || e}`;
        } finally {
            busy = false;
            render();
        }
    };

    useNoteBtn.addEventListener("click", () => {
        mode = "note";
        void run("note");
    });
    q<HTMLButtonElement>('[data-act="run-query"]').addEventListener("click", () => {
        mode = "query";
        void run("query");
    });
    q<HTMLButtonElement>('[data-act="refresh"]').addEventListener("click", () => void run(mode, true));
    semanticEl.addEventListener("change", () => {
        void run(mode, false);
    });
    queryEl.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            event.preventDefault();
            mode = "query";
            void run("query");
        }
    });
    q<HTMLButtonElement>('[data-act="copy"]').addEventListener("click", async () => {
        if (!hits.length) {
            showMessage("没有可复制的结果", 2500, "info");
            return;
        }
        const md = hits.map((hit, i) => `${i + 1}. [[${hit.path}|${hit.title}]] — 相关度 ${hit.score.toFixed(2)}`).join("\n");
        await copyText(md);
        showMessage(`已复制 ${hits.length} 条相关笔记`, 2500, "info");
    });

    const aiEl = q<HTMLElement>('[data-role="ai"]');
    const aiBtn = q<HTMLButtonElement>('[data-act="ai-analyze"]');
    const insertAiBtn = q<HTMLButtonElement>('[data-act="insert-ai"]');

    aiBtn.addEventListener("click", async () => {
        if (busy) return;
        if (!hits.length) { showMessage("先找出相关笔记，再做 AI 关联分析", 2500, "info"); return; }
        const latest = getVisibleMarkdownContent(plugin);
        const baseText = (latest?.text || visible?.text || queryEl.value || "").trim();
        if (!baseText) { showMessage("没有可分析的当前笔记内容或关键词", 2500, "info"); return; }
        aiBtn.disabled = true;
        const oldLabel = aiBtn.textContent || "AI 关联分析";
        aiBtn.textContent = "AI 分析中…";
        aiEl.style.display = "";
        aiEl.textContent = "正在读取相关笔记并请求 AI…";
        try {
            const hub = await loadModelHub(plugin);
            const model = chatModel(hub);
            if (!model) throw new Error("还没有配置默认对话模型，请先在「AI 模型管理」里设置");
            const cfg = toAiConfig(model);
            const contextParts: string[] = [];
            for (const hit of hits.slice(0, 5)) {
                let content = "";
                try { content = await readTextFile(hit.path); } catch { content = hit.snippet || ""; }
                contextParts.push(`【相关笔记：${hit.title}（${hit.path}）】\n${content.slice(0, 2200)}`);
            }
            const reply = await chatCompletion(cfg, [
                {
                    role: "system",
                    content: "你是知识管理助手。根据当前笔记和相关笔记，用中文输出：1) 核心关联（这些笔记与当前笔记的共同主题/互补关系）；2) 可以补充到当前笔记的要点；3) 建议建立的双链清单（Markdown 列表，用 [[路径|标题]]）。控制在 500 字内，只输出正文。",
                },
                {
                    role: "user",
                    content: `【当前笔记${latest?.path ? "：" + basename(latest.path) : ""}】\n${baseText.slice(0, 6000)}\n\n${contextParts.join("\n\n")}`,
                },
            ], {temperature: 0.3});
            aiText = String(reply || "").trim();
            if (!aiText) throw new Error("AI 没有返回内容");
            aiEl.textContent = aiText;
            insertAiBtn.disabled = false;
        } catch (e) {
            aiText = "";
            insertAiBtn.disabled = true;
            aiEl.textContent = `AI 关联分析失败：${(e as Error)?.message || e}`;
            showMessage(`AI 关联分析失败：${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            aiBtn.disabled = false;
            aiBtn.textContent = oldLabel;
        }
    });
    insertAiBtn.addEventListener("click", () => {
        if (!aiText) return;
        if (insertMarkdownIntoVisibleTab(plugin, `\n## 相关笔记关联\n\n${aiText}\n`)) {
            showMessage("已插入当前笔记", 2500, "info");
        } else {
            void copyText(aiText);
            showMessage("未找到可见 Markdown 页签，已复制到剪贴板", 3000, "info");
        }
    });

    render();
    if (visiblePath && visible?.text.trim()) {
        void run("note");
    }

    // ===== 与笔记对话（smart-connections 笔记对话按功能实现） =====
    const chatLogEl = q<HTMLElement>('[data-role="chat-log"]');
    const chatInputEl = q<HTMLTextAreaElement>('[data-role="chat-input"]');
    const chatSendBtn = q<HTMLButtonElement>('[data-act="chat-send"]');
    const chatInsertBtn = q<HTMLButtonElement>('[data-act="chat-insert"]');
    const chatClearBtn = q<HTMLButtonElement>('[data-act="chat-clear"]');
    type ChatMsg = {role: "user" | "assistant"; content: string};
    let chatHistory: ChatMsg[] = [];
    let chatBusy = false;
    let lastAnswer = "";

    const renderChat = (pendingText = "") => {
        chatLogEl.innerHTML = "";
        if (!chatHistory.length && !pendingText) {
            chatLogEl.innerHTML = `<div class="syfe-related__chat-empty">先找出相关笔记，或直接在当前笔记下提问。</div>`;
            return;
        }
        for (const msg of chatHistory) {
            const item = document.createElement("div");
            item.className = `syfe-related__chat-msg syfe-related__chat-msg--${msg.role}`;
            item.innerHTML = `<span class="syfe-related__chat-role">${msg.role === "user" ? "你" : "AI"}</span><div class="syfe-related__chat-text">${esc(msg.content).replace(/\n/g, "<br>")}</div>`;
            chatLogEl.appendChild(item);
        }
        if (pendingText) {
            const item = document.createElement("div");
            item.className = "syfe-related__chat-msg syfe-related__chat-msg--assistant is-pending";
            item.innerHTML = `<span class="syfe-related__chat-role">AI</span><div class="syfe-related__chat-text">${esc(pendingText)}</div>`;
            chatLogEl.appendChild(item);
        }
        chatLogEl.scrollTop = chatLogEl.scrollHeight;
    };

    const sendChat = async () => {
        if (chatBusy) return;
        const question = chatInputEl.value.trim();
        if (!question) { showMessage("请先输入问题", 2000, "info"); return; }
        chatBusy = true;
        chatSendBtn.disabled = true;
        chatInsertBtn.disabled = true;
        chatInputEl.value = "";
        chatHistory.push({role: "user", content: question});
        renderChat("思考中…");
        try {
            const hub = await loadModelHub(plugin);
            const model = chatModel(hub);
            if (!model) throw new Error("还没有配置默认对话模型，请先在「AI 模型管理」里设置");
            const cfg = toAiConfig(model);
            const latest = getVisibleMarkdownContent(plugin);
            const baseText = (latest?.text || visible?.text || "").trim();
            const contextParts: string[] = [];
            if (baseText) contextParts.push(`【当前笔记${latest?.path ? "：" + basename(latest.path) : ""}】\n${baseText.slice(0, 6000)}`);
            if (hits.length) {
                for (const hit of hits.slice(0, 5)) {
                    let content = "";
                    try { content = await readTextFile(hit.path); } catch { content = hit.snippet || ""; }
                    contextParts.push(`【相关笔记：${hit.title}（${hit.path}）】\n${content.slice(0, 2200)}`);
                }
            }
            const sys = `你是知识管理助手。请基于提供的当前笔记与相关笔记回答用户问题，尽量给出可执行的结论；引用笔记时用 [[路径|标题]] 标记来源；资料不足时明确说明。\n\n${contextParts.join("\n\n").slice(0, 26000)}`;
            const messages: any[] = [{role: "system", content: sys}, ...chatHistory.slice(-10)];
            const reply = await chatCompletion(cfg, messages, {temperature: 0.4});
            const answer = String(reply || "").trim();
            if (!answer) throw new Error("AI 没有返回内容");
            chatHistory.push({role: "assistant", content: answer});
            lastAnswer = answer;
            chatInsertBtn.disabled = false;
        } catch (e) {
            const errText = `回答失败：${(e as Error)?.message || e}`;
            chatHistory.push({role: "assistant", content: errText});
            showMessage(errText, 5000, "error");
        } finally {
            chatBusy = false;
            chatSendBtn.disabled = false;
            renderChat();
            chatInputEl.focus();
        }
    };

    chatSendBtn.addEventListener("click", () => void sendChat());
    chatInputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
            ev.preventDefault();
            void sendChat();
        }
    });
    chatClearBtn.addEventListener("click", () => {
        chatHistory = [];
        lastAnswer = "";
        chatInsertBtn.disabled = true;
        renderChat();
    });
    chatInsertBtn.addEventListener("click", () => {
        if (!lastAnswer) return;
        if (insertMarkdownIntoVisibleTab(plugin, `\n## 与笔记对话\n\n${lastAnswer}\n`)) {
            showMessage("已插入当前笔记", 2200, "info");
        } else {
            void copyText(lastAnswer);
            showMessage("未找到可见 Markdown 页签，已复制到剪贴板", 3000, "info");
        }
    });
    renderChat();
}

/** smart-connections「Open random connection」按功能实现：随机打开一条当前笔记的关联笔记。 */
export async function openRandomRelatedNote(plugin: any): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const path = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    if (!path || !visible?.text?.trim()) {
        showMessage("请先打开一篇有内容的 Markdown 笔记", 3200, "info");
        return;
    }
    try {
        const result = await findRelatedNotes(path, visible.text);
        const pool = result.hits.slice(0, 10).filter(hit => hit.path !== path);
        if (!pool.length) {
            showMessage("没有找到可跳转的相关笔记", 3000, "info");
            return;
        }
        const choice = pool[Math.floor(Math.random() * pool.length)];
        openMarkdownTab(plugin, choice.path);
        showMessage(`随机打开相关笔记：${choice.title}（相关度 ${choice.score.toFixed(2)}）`, 3200, "info");
    } catch (e) {
        showMessage(`打开随机相关笔记失败：${(e as Error)?.message || e}`, 4500, "error");
    }
}