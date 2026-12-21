// AI 对话对话框（llm-hub 按功能并入现有对话面板）。
// OpenAI 兼容 Chat Completions：流式输出/停止、会话历史、提示词回放、保存为 Markdown 笔记；
// 并集成 Slash 提示模板、@ 笔记引用、Vault 工具调用（只读/读写确认）、AI 工作流入口。
// 请求走 api/http 的 Node/内核代理，模型来自「AI 模型管理」v2。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {DEFAULT_AI_CONFIG, chatCompletionStreamDetailed, normalizeAiProtocol, resolveNativeWebSearchProvider, type AiConfig, type AiMessage, type AiToolDef} from "../api/ai";
import {isCliProtocol} from "../api/cli-provider";
import {AI_CHAT_STYLE_OPTIONS, aiChatStylePrompt, normalizeAiChatStyle, type AiChatStyle} from "../api/ai-chat-styles";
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
import {openAiWorkflowDialog} from "./ai-workflow-dialog";
import {openAiSlashManagerDialog} from "./ai-slash-manager-dialog";
import {openAiAgentSkillsDialog} from "./ai-agent-skills-dialog";
import {openAiLogSecurityDialog, promptAiLogPassword} from "./ai-log-security-dialog";
import {unlockAiLogSecurity, isAiLogUnlocked} from "../utils/ai-log-security";
import {
    buildAgentSkillsPrompt,
    createAgentSkillToolset,
    listAgentSkills,
    loadActiveAgentSkills,
    loadActiveSkillIds,
    saveActiveSkillIds,
    type AgentSkill,
    type AgentSkillToolset,
} from "../utils/ai-agent-skills";
import {speakText} from "../voice/tts-actions";
import {openMcpServersDialog, confirmMcpApproval} from "./mcp-servers-dialog";
import {renderMcpApp} from "./mcp-app";
import {aiConfirm, aiSelectItems} from "./ai-ui";
import {buildContextMessage, collectActiveSelection, collectActiveTabContext} from "../utils/ai-context";
import {buildRagContext, createRagSearchRunner, getAiRagStatus, RAG_SEARCH_TOOL_NAME, retrieveRelevantNotes, searchLocalRag, type RagHit} from "../utils/ai-rag";
import {openAiRagSearchDialog} from "./ai-rag-search-dialog";
import {openAiWebSearchDialog} from "./ai-web-search-dialog";
import {
    buildReadAloudSystemPrompt,
    insertDictationAtCaret,
    resolveConversationPaste,
    resolveVoiceSubmitPaste,
    resolveVoiceSubmitText,
    speechRecognitionCtor,
    VOICE_CHAT_MARKER,
} from "../utils/ai-voice-chat";
import {formatAiUsageLabel, mergeAiUsage, type AiUsage} from "../utils/model-pricing";
import {
    buildReferencesContext,
    emptyAiSlashStore,
    expandPromptVariables,
    extractWikiRefs,
    filterSlashCommands,
    findMentionTrigger,
    findSlashTrigger,
    loadAiSlashStore,
    matchingMentionNotes,
    readReferencedNotes,
    vaultRelative,
    type AiSlashCommand,
    type AiSlashStore,
    type TriggerMatch,
} from "../utils/ai-slash";
import {executeVaultTool, vaultToolDefinitions, type VaultToolMode} from "../utils/ai-vault-tools";
import {
    createMcpToolset,
    loadMcpServers,
    rememberMcpToolApproval,
    type McpAppUiResource,
    type McpApprovalHandler,
    type McpServerConfig,
    type McpToolset,
} from "../utils/mcp-client";
import {buildSearchQuery, formatSearchContext, loadAiWebSearchConfig, resolveAiWebSearchMode, searchWebConfigured, webSearchSourceLabel, type WebSearchResult} from "../planner/web-search";
import {loadAiEditStore, recordAiEdit} from "../utils/ai-edit-history";
import {openAiEditHistoryDialog} from "./ai-edit-history-dialog";
import {
    createAiChatSession,
    deleteAiChatSession,
    emptyAiChatStore,
    getLastAiChatStoreError,
    isAiChatStoreLocked,
    loadAiChatStore,
    limitConversationHistory,
    MAX_PREVIOUS_MESSAGES_LIMIT,
    rememberAiPrompt,
    saveAiChatStore,
    sortedSessions,
    titleFromPrompt,
    upsertAiChatSession,
    type AiChatEntry,
    type AiChatMcpApp,
    type AiChatSession,
    type AiChatStore,
} from "../utils/ai-chat-history";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function bubbleHTML(role: "user" | "assistant" | "error", content: string, idx = -1, mcpApps?: AiChatMcpApp[], usage?: AiUsage): string {
    const label = role === "user" ? "你" : (role === "assistant" ? "AI" : "错误");
    const appsHtml = role === "assistant" && idx >= 0 && mcpApps?.length
        ? mcpApps.map((app, appIdx) => `<div class="syfe-ai__mcp-appslot" data-mcp-ref="${idx}:${appIdx}"></div>`).join("")
        : "";
    const speakHtml = role === "assistant" && idx >= 0 && content.trim()
        ? `<button class="syfe-ai__speak" data-speak-idx="${idx}" type="button" title="朗读这条回答">朗读</button>`
        : "";
    const usageLabel = role === "assistant" ? formatAiUsageLabel(usage) : "";
    const usageHtml = usageLabel
        ? `<div class="syfe-ai__usage" title="按模型定价表估算，仅供参考">${escapeHTML(usageLabel)}</div>`
        : "";
    return `<div class="syfe-ai__msg syfe-ai__msg--${role}${idx >= 0 ? ` syfe-ai__msg--live` : ""}"${idx >= 0 ? ` data-idx="${idx}"` : ""}>
        <div class="syfe-ai__role">${label}${speakHtml}</div>
        <div class="syfe-ai__bubble">${escapeHTML(content)}</div>
        ${usageHtml}
        ${appsHtml}
    </div>`;
}

function decodeMcpBlob(blob: string): string {
    try {
        const binary = atob(blob);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder("utf-8").decode(bytes);
    } catch {
        return "";
    }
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
        const usageLabel = entry.role === "assistant" ? formatAiUsageLabel(entry.usage) : "";
        if (usageLabel) lines.push(`> 用量：${usageLabel}`, "");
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

interface SuggestionItem {
    label: string;
    hint: string;
    insert: string;
    command?: AiSlashCommand;
    skillId?: string;
}

const VAULT_MODE_KEY = "syfe-ai-vault-mode";

function readVaultMode(): VaultToolMode {
    try {
        const saved = window.localStorage.getItem(VAULT_MODE_KEY);
        if (saved === "read" || saved === "no-search" || saved === "all" || saved === "off") return saved;
    } catch {
        // 忽略本地存储不可用
    }
    return "off";
}

function writeVaultMode(mode: VaultToolMode): void {
    try {
        window.localStorage.setItem(VAULT_MODE_KEY, mode);
    } catch {
        // 忽略
    }
}

const MAX_PREVIOUS_KEY = "syfe-ai-max-previous";

function readMaxPreviousMessages(): number {
    try {
        const saved = window.localStorage.getItem(MAX_PREVIOUS_KEY);
        if (saved !== null && saved !== "") {
            const n = Number(saved);
            if (Number.isFinite(n)) return Math.max(0, Math.min(MAX_PREVIOUS_MESSAGES_LIMIT, Math.trunc(n)));
        }
    } catch {
        // 忽略
    }
    return MAX_PREVIOUS_MESSAGES_LIMIT;
}

function writeMaxPreviousMessages(count: number): void {
    try {
        window.localStorage.setItem(MAX_PREVIOUS_KEY, String(count));
    } catch {
        // 忽略
    }
}

const MCP_SELECTION_KEY = "syfe-ai-mcp-servers";

/** null 表示默认选中全部已启用服务器。 */
function readMcpSelection(): string[] | null {
    try {
        const raw = window.localStorage.getItem(MCP_SELECTION_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(x => String(x)).filter(Boolean);
    } catch { /* 忽略 */ }
    return null;
}

function writeMcpSelection(ids: string[] | null): void {
    try {
        if (ids === null) window.localStorage.removeItem(MCP_SELECTION_KEY);
        else window.localStorage.setItem(MCP_SELECTION_KEY, JSON.stringify(ids));
    } catch { /* 忽略 */ }
}

export function openAiChatDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "AI 对话",
        content: `<div class="b3-dialog__content syfe-ai">
            <div class="syfe-ai__bar">
                <select class="b3-select syfe-ai__model-select" id="syfe-ai-model-select"></select>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-ai-mcp-btn" title="选择本次对话可用的 MCP 工具服务器">MCP</button>
                <button class="b3-button b3-button--text" id="syfe-ai-skills-btn" title="选择本次对话启用的 Agent Skills">技能</button>
                <button class="b3-button b3-button--text" id="syfe-ai-rag-btn" title="打开本地 RAG 知识库：同步索引、配置分块与混合检索、编辑分块并插入当前对话">知识库</button>
                <button class="b3-button b3-button--text" id="syfe-ai-workflow-btn">工作流</button>
                <button class="b3-button b3-button--text" id="syfe-ai-slash-btn">指令</button>
                <button class="b3-button b3-button--text" id="syfe-ai-security-btn" title="设置 AI 对话历史与工作流日志加密">安全</button>
                <button class="b3-button b3-button--text" id="syfe-ai-edits-btn" title="查看 AI 写入笔记的修改历史、差异并撤销/重做">编辑历史 (0)</button>
                <button class="b3-button b3-button--text" id="syfe-ai-history-btn">历史 (0)</button>
                <button class="b3-button b3-button--text" id="syfe-ai-new">新对话</button>
                <button class="b3-button b3-button--text" id="syfe-ai-save-note">保存为笔记</button>
                <button class="b3-button b3-button--text" id="syfe-ai-settings">模型管理</button>
            </div>
            <div class="syfe-ai__mcp-pop" id="syfe-ai-mcp-pop" hidden>
                <div class="syfe-ai__mcp-pop-head">
                    <span>本次对话可用的 MCP 服务器</span>
                    <button class="b3-button b3-button--outline" id="syfe-ai-mcp-manage" type="button">管理 MCP 服务器…</button>
                </div>
                <div class="syfe-ai__mcp-list" id="syfe-ai-mcp-list"></div>
                <div class="syfe-ai__mcp-pop-tip">未配置或需要新增 HTTP / stdio 服务器？点击「管理 MCP 服务器…」。</div>
            </div>
            <div class="syfe-ai__skills-pop" id="syfe-ai-skills-pop" hidden>
                <div class="syfe-ai__mcp-pop-head">
                    <span>本次对话启用的 Agent Skills</span>
                    <button class="b3-button b3-button--outline" id="syfe-ai-skills-manage" type="button">管理技能…</button>
                </div>
                <div class="syfe-ai__skills-list" id="syfe-ai-skills-list"></div>
                <div class="syfe-ai__mcp-pop-tip">内置写作/白板/检索技能默认启用；可用 /技能id 临时调用；自定义技能保存在 /data/ai-skills/。</div>
            </div>
            <div class="syfe-ai__history" id="syfe-ai-history" hidden></div>
            <div class="syfe-ai__messages" id="syfe-ai-messages">
                <div class="syfe-ai__empty">在「模型管理」里建立一个 Provider、拉取并勾选模型后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>
            </div>
            <div class="syfe-ai__compose">
                <div class="syfe-ai__suggest" id="syfe-ai-suggest" hidden></div>
                <textarea class="b3-text-field" id="syfe-ai-input" rows="3" placeholder="输入问题，Enter 发送，Shift+Enter 换行；/ 选择提示模板，@ 引用笔记或变量，↑↓ 回放历史提问"></textarea>
                <div class="syfe-ai__sendrow">
                    <label class="syfe-ai__context" title="只读取当前可见的插件 Markdown/代码页签，不读取思源原生文档">
                        <input type="checkbox" id="syfe-ai-context"> 附带当前页签正文
                    </label>
                    <label class="syfe-ai__context" title="本地持久化 RAG 索引（不存在时回退实时扫描）：向量/混合检索并把最相关片段发给模型，同时提供 rag_search 工具；勾选后才会读取并发送">
                        <input type="checkbox" id="syfe-ai-rag"> 引用相关笔记
                    </label>
                    <label class="syfe-ai__context" title="回答前用 DuckDuckGo / Wikipedia 或已配置的 Tavily / Brave 实时联网搜索，把结果作为当前事实来源发给模型，并在回答末尾附上参考来源">
                        <input type="checkbox" id="syfe-ai-web"> 联网搜索
                    </label>
                    <button class="b3-button b3-button--text" id="syfe-ai-web-settings" type="button" title="选择联网搜索服务（内置免 Key / Tavily / Brave）并配置 API Key">搜索设置</button>
                    <select class="b3-select syfe-ai__vault-select" id="syfe-ai-vault-mode" title="允许 AI 使用 Vault 工具读写笔记；写操作每次都会先弹出确认">
                        <option value="off">Vault：关闭</option>
                        <option value="read">Vault：只读</option>
                        <option value="no-search">Vault：只读不搜索</option>
                        <option value="all">Vault：可读写</option>
                    </select>
                    <label class="syfe-ai__limit" title="每次发给模型的历史消息条数（不含本条，0-99）；只影响上下文，不会删除本地会话记录">
                        历史
                        <input class="b3-text-field syfe-ai__limit-input" id="syfe-ai-history-limit" type="number" min="0" max="${MAX_PREVIOUS_MESSAGES_LIMIT}" step="1" value="${MAX_PREVIOUS_MESSAGES_LIMIT}">
                    </label>
                    <select class="b3-select syfe-ai__style-select" id="syfe-ai-style" title="对话风格（参考 Momentum AiAskChat）">
                        ${AI_CHAT_STYLE_OPTIONS.map(o => `<option value="${o.value}">风格：${o.label}</option>`).join("")}
                    </select>
                    <label class="syfe-ai__context" title="回答完成后自动用语音面板的朗读引擎读出来">
                        <input type="checkbox" id="syfe-ai-readaloud"> 朗读回答
                    </label>
                    <button class="b3-button b3-button--outline syfe-ai__voice-btn" id="syfe-ai-voice-btn" type="button" title="连续语音听写：开启后自动朗读回答，说话停顿后再说话，末尾说发送口令即可发送（需浏览器支持语音识别）">语音对话</button>
                    <label class="syfe-ai__context" title="粘贴或语音听写文本末尾出现发送口令时自动发送">
                        <input type="checkbox" id="syfe-ai-voice-submit"> 口令发送
                    </label>
                    <input class="b3-text-field syfe-ai__voice-phrase" id="syfe-ai-voice-phrase" type="text" placeholder="口令：发送" title="粘贴/语音听写自动发送口令；留空使用默认「发送」">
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
    const webEl = dialog.element.querySelector("#syfe-ai-web") as HTMLInputElement;
    dialog.element.querySelector("#syfe-ai-rag-btn")?.addEventListener("click", () => {
        openAiRagSearchDialog(plugin, {
            onInsert: text => {
                const current = inputEl.value.trimEnd();
                inputEl.value = current ? `${current}\n\n${text}` : text;
                inputEl.focus();
                inputEl.scrollTop = inputEl.scrollHeight;
            },
        });
    });
    dialog.element.querySelector("#syfe-ai-web-settings")?.addEventListener("click", () => {
        openAiWebSearchDialog();
    });
    const editsBtn = dialog.element.querySelector("#syfe-ai-edits-btn") as HTMLButtonElement;
    const WEB_SEARCH_KEY = "syfe-ai-websearch";
    try {
        const savedWeb = window.localStorage.getItem(WEB_SEARCH_KEY);
        if (savedWeb === "1" || savedWeb === "0") webEl.checked = savedWeb === "1";
    } catch {
        // ignore
    }
    webEl.addEventListener("change", () => {
        try { window.localStorage.setItem(WEB_SEARCH_KEY, webEl.checked ? "1" : "0"); } catch { /* ignore */ }
    });
    const refreshEditCount = async () => {
        try {
            const editStore = await loadAiEditStore(plugin);
            editsBtn.textContent = `编辑历史 (${editStore.entries.length})`;
        } catch {
            // ignore
        }
    };
    void refreshEditCount();
    editsBtn.addEventListener("click", () => openAiEditHistoryDialog(plugin, () => void refreshEditCount()));
    const vaultSelect = dialog.element.querySelector("#syfe-ai-vault-mode") as HTMLSelectElement;
    const styleEl = dialog.element.querySelector("#syfe-ai-style") as HTMLSelectElement;
    const CHAT_STYLE_KEY = "syfe-ai-chat-style";
    try {
        styleEl.value = normalizeAiChatStyle(window.localStorage.getItem(CHAT_STYLE_KEY));
        styleEl.addEventListener("change", () => {
            try {
                window.localStorage.setItem(CHAT_STYLE_KEY, normalizeAiChatStyle(styleEl.value));
            } catch {
                // ignore
            }
        });
    } catch {
        // ignore
    }
    const statusEl = dialog.element.querySelector("#syfe-ai-status") as HTMLElement;
    const historyBtn = dialog.element.querySelector("#syfe-ai-history-btn") as HTMLButtonElement;
    const historyEl = dialog.element.querySelector("#syfe-ai-history") as HTMLElement;
    const newBtn = dialog.element.querySelector("#syfe-ai-new") as HTMLButtonElement;
    const saveNoteBtn = dialog.element.querySelector("#syfe-ai-save-note") as HTMLButtonElement;
    const suggestEl = dialog.element.querySelector("#syfe-ai-suggest") as HTMLElement;
    const mcpBtn = dialog.element.querySelector("#syfe-ai-mcp-btn") as HTMLButtonElement;
    const mcpPop = dialog.element.querySelector("#syfe-ai-mcp-pop") as HTMLElement;
    const mcpListEl = dialog.element.querySelector("#syfe-ai-mcp-list") as HTMLElement;
    const mcpManageBtn = dialog.element.querySelector("#syfe-ai-mcp-manage") as HTMLButtonElement;
    const skillsBtn = dialog.element.querySelector("#syfe-ai-skills-btn") as HTMLButtonElement;
    const skillsPop = dialog.element.querySelector("#syfe-ai-skills-pop") as HTMLElement;
    const skillsListEl = dialog.element.querySelector("#syfe-ai-skills-list") as HTMLElement;
    const skillsManageBtn = dialog.element.querySelector("#syfe-ai-skills-manage") as HTMLButtonElement;
    const readAloudEl = dialog.element.querySelector("#syfe-ai-readaloud") as HTMLInputElement;
    const READ_ALOUD_KEY = "syfe-ai-readaloud";
    try {
        readAloudEl.checked = window.localStorage.getItem(READ_ALOUD_KEY) === "1";
    } catch { /* ignore */ }
    readAloudEl.addEventListener("change", () => {
        try { window.localStorage.setItem(READ_ALOUD_KEY, readAloudEl.checked ? "1" : "0"); } catch { /* ignore */ }
    });
    const voiceBtn = dialog.element.querySelector("#syfe-ai-voice-btn") as HTMLButtonElement;
    const voiceSubmitEl = dialog.element.querySelector("#syfe-ai-voice-submit") as HTMLInputElement;
    const voicePhraseEl = dialog.element.querySelector("#syfe-ai-voice-phrase") as HTMLInputElement;
    const VOICE_SUBMIT_KEY = "syfe-ai-voice-submit";
    const VOICE_PHRASE_KEY = "syfe-ai-voice-phrase";
    try {
        voiceSubmitEl.checked = window.localStorage.getItem(VOICE_SUBMIT_KEY) === "1";
        voicePhraseEl.value = window.localStorage.getItem(VOICE_PHRASE_KEY) || "";
    } catch { /* ignore */ }
    voiceSubmitEl.addEventListener("change", () => {
        try { window.localStorage.setItem(VOICE_SUBMIT_KEY, voiceSubmitEl.checked ? "1" : "0"); } catch { /* ignore */ }
    });
    voicePhraseEl.addEventListener("input", () => {
        try { window.localStorage.setItem(VOICE_PHRASE_KEY, voicePhraseEl.value); } catch { /* ignore */ }
    });

    const voiceSR = speechRecognitionCtor();
    let voiceActive = false;
    let voicePaused = false;
    let voiceDisposed = false;
    let voiceRecognition: any = null;
    let voiceRestartTimer: number | null = null;
    let voicePrefix = "";
    let voiceTranscript = "";

    const updateVoiceButton = () => {
        voiceBtn.disabled = !voiceSR;
        voiceBtn.textContent = voiceActive ? "结束语音" : "语音对话";
        voiceBtn.classList.toggle("syfe-ai__voice-btn--active", voiceActive);
        voiceBtn.title = voiceSR
            ? "连续语音听写：开启后自动朗读回答，说话停顿后再说话，末尾说发送口令即可发送"
            : "当前环境不支持 Web Speech 语音识别；可用系统听写粘贴配合「口令发送」";
    };
    const clearVoiceRestartTimer = () => {
        if (voiceRestartTimer !== null) {
            window.clearTimeout(voiceRestartTimer);
            voiceRestartTimer = null;
        }
    };
    const resetVoiceDictationBuffer = () => {
        voicePrefix = "";
        voiceTranscript = "";
    };
    const composeVoiceInput = (prefix: string, transcript: string): string => {
        if (!transcript) return prefix;
        return insertDictationAtCaret(prefix, transcript, prefix.length, prefix.length).value;
    };
    const pauseVoiceRecognition = () => {
        if (!voiceActive) return;
        voicePaused = true;
        clearVoiceRestartTimer();
        const rec = voiceRecognition;
        voiceRecognition = null;
        if (rec) {
            try { rec.onresult = null; rec.onerror = null; rec.onend = null; } catch { /* ignore */ }
            try { rec.abort ? rec.abort() : rec.stop(); } catch { /* ignore */ }
        }
    };
    function endVoiceSession(notice = false) {
        if (!voiceActive && !voiceRecognition) return;
        voiceActive = false;
        voicePaused = true;
        clearVoiceRestartTimer();
        const rec = voiceRecognition;
        voiceRecognition = null;
        if (rec) {
            try { rec.onresult = null; rec.onerror = null; rec.onend = null; } catch { /* ignore */ }
            try { rec.stop ? rec.stop() : rec.abort(); } catch { /* ignore */ }
        }
        resetVoiceDictationBuffer();
        updateVoiceButton();
        if (notice) statusEl.textContent = "语音对话已结束";
    }
    const voiceErrorLabel = (err: string): string => {
        const labels: Record<string, string> = {
            "not-allowed": "麦克风权限被拒绝",
            "service-not-allowed": "系统语音识别服务不可用",
            "network": "语音识别需要网络连接",
            "audio-capture": "没有检测到麦克风",
            "aborted": "听写被中断",
        };
        return labels[err] || err;
    };
    const scheduleVoiceRestart = (delay = 250) => {
        clearVoiceRestartTimer();
        if (!voiceActive || voiceDisposed || busy) return;
        voiceRestartTimer = window.setTimeout(() => {
            voiceRestartTimer = null;
            if (!voiceActive || voiceDisposed || busy) return;
            startVoiceRecognition();
        }, delay);
    };
    function startVoiceRecognition() {
        if (!voiceSR || !voiceActive || voiceDisposed || busy || voiceRecognition) return;
        let rec: any;
        try {
            rec = new voiceSR();
        } catch (e) {
            showMessage(`无法开始语音对话：${(e as Error)?.message || e}`, 4000, "error");
            endVoiceSession();
            return;
        }
        rec.lang = "zh-CN";
        rec.continuous = true;
        rec.interimResults = true;
        voiceRecognition = rec;
        let instanceFinal = "";
        let interim = "";
        rec.onresult = (ev: any) => {
            if (voiceRecognition !== rec || !voiceActive || busy) return;
            let finalPart = "";
            let interimPart = "";
            for (let i = ev.resultIndex || 0; i < ev.results.length; i++) {
                const res = ev.results[i];
                const text = res?.[0]?.transcript || "";
                if (res?.isFinal) finalPart += text;
                else interimPart += text;
            }
            if (finalPart) instanceFinal += finalPart;
            interim = interimPart;
            const full = composeVoiceInput(voicePrefix, voiceTranscript + instanceFinal + interim);
            inputEl.value = full;
            updateSuggest();
            if (finalPart && voiceSubmitEl.checked) {
                const resolved = resolveVoiceSubmitText(full, voicePhraseEl.value);
                if (resolved && resolved.text.trim()) {
                    inputEl.value = resolved.text;
                    updateSuggest();
                    void send();
                }
            }
        };
        rec.onerror = (ev: any) => {
            if (voiceRecognition !== rec) return;
            const err = String(ev?.error || "unknown");
            if (err === "no-speech" || err === "aborted") return;
            const label = voiceErrorLabel(err);
            statusEl.textContent = `语音识别错误：${label}`;
            if (err === "not-allowed" || err === "service-not-allowed" || err === "audio-capture") {
                showMessage(`语音对话失败：${label}`, 4500, "error");
                endVoiceSession();
            }
        };
        rec.onend = () => {
            if (voiceRecognition !== rec) return;
            voiceRecognition = null;
            if (instanceFinal) voiceTranscript += instanceFinal;
            if (voiceActive && !busy && !voicePaused && !voiceDisposed) scheduleVoiceRestart(250);
        };
        try {
            rec.start();
        } catch (e) {
            voiceRecognition = null;
            showMessage(`无法开始语音听写：${(e as Error)?.message || e}`, 4000, "error");
            endVoiceSession();
        }
    }
    function startVoiceSession() {
        if (!voiceSR) return;
        voiceActive = true;
        voicePaused = false;
        resetVoiceDictationBuffer();
        voicePrefix = inputEl.value;
        // 与参考语音会话一致：开启连续语音时自动打开回答朗读。
        if (!readAloudEl.checked) {
            readAloudEl.checked = true;
            try { window.localStorage.setItem(READ_ALOUD_KEY, "1"); } catch { /* ignore */ }
        }
        updateVoiceButton();
        statusEl.textContent = "语音对话已开启：说完停顿，末尾说发送口令即可发送";
        startVoiceRecognition();
    }
    updateVoiceButton();
    voiceBtn.addEventListener("click", () => {
        if (voiceActive) endVoiceSession(true);
        else startVoiceSession();
    });
    const pauseVoiceForSend = () => {
        if (!voiceActive) return;
        pauseVoiceRecognition();
        resetVoiceDictationBuffer();
    };
    const originalDialogDestroy = dialog.destroy.bind(dialog);
    (dialog as any).destroy = () => {
        voiceDisposed = true;
        try { endVoiceSession(); } catch { /* ignore */ }
        originalDialogDestroy();
    };

    let skillCatalog: AgentSkill[] = [];
    let activeSkillIds: string[] = [];
    let pendingSkill: string | null = null;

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
    let slashStore: AiSlashStore = emptyAiSlashStore();
    let pendingSlash: AiSlashCommand | null = null;
    let vaultMode: VaultToolMode = readVaultMode();
    vaultSelect.value = vaultMode;
    const historyLimitEl = dialog.element.querySelector("#syfe-ai-history-limit") as HTMLInputElement | null;
    let maxPreviousMessages = readMaxPreviousMessages();
    if (historyLimitEl) historyLimitEl.value = String(maxPreviousMessages);
    let mcpServers: McpServerConfig[] = [];
    let mcpSelection: string[] | null = readMcpSelection();
    const mcpApprovalHandler: McpApprovalHandler = {
        request: confirmMcpApproval,
        remember: (server, tool) => rememberMcpToolApproval(server, tool),
    };

    const activeMcpServers = (): McpServerConfig[] => {
        const enabled = mcpServers.filter(s => s.enabled !== false);
        if (mcpSelection === null) return enabled;
        const picked = new Set(mcpSelection);
        return enabled.filter(s => picked.has(s.id));
    };

    const renderMcpList = () => {
        const enabled = mcpServers.filter(s => s.enabled !== false);
        const active = activeMcpServers();
        mcpBtn.textContent = active.length ? `MCP (${active.length})` : "MCP";
        mcpBtn.classList.toggle("syfe-ai__mcp-on", active.length > 0);
        if (!enabled.length) {
            mcpListEl.innerHTML = `<div class="syfe-ai__mcp-empty">暂无已启用的 MCP 服务器</div>`;
            return;
        }
        const picked = new Set(active.map(s => s.id));
        mcpListEl.innerHTML = enabled.map(server => `<label class="syfe-ai__mcp-item">
            <input type="checkbox" data-mcp-id="${escapeHTML(server.id)}" ${picked.has(server.id) ? "checked" : ""}>
            <span class="syfe-ai__mcp-name">${escapeHTML(server.name)}</span>
            <span class="syfe-ai__mcp-badge">${server.transport === "stdio" ? "stdio" : "HTTP"}</span>
            ${server.toolHints?.length ? `<span class="syfe-ai__mcp-count">${server.toolHints.length} 工具</span>` : ""}
        </label>`).join("");
        mcpListEl.querySelectorAll("input[data-mcp-id]").forEach(input => {
            input.addEventListener("change", () => {
                const currentActive = new Set(activeMcpServers().map(s => s.id));
                const id = (input as HTMLInputElement).dataset.mcpId || "";
                if ((input as HTMLInputElement).checked) currentActive.add(id);
                else currentActive.delete(id);
                mcpSelection = enabled.filter(s => currentActive.has(s.id)).map(s => s.id);
                writeMcpSelection(mcpSelection);
                renderMcpList();
            });
        });
    };

    const reloadMcpServers = async () => {
        try {
            mcpServers = await loadMcpServers();
        } catch {
            mcpServers = [];
        }
        renderMcpList();
    };
    renderMcpList();
    void reloadMcpServers();
    mcpBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        mcpPop.hidden = !mcpPop.hidden;
        if (!mcpPop.hidden) void reloadMcpServers();
    });
    mcpManageBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        mcpPop.hidden = true;
        openMcpServersDialog(plugin, {onChanged: () => void reloadMcpServers()});
    });
    dialog.element.addEventListener("click", (e) => {
        if (mcpPop.hidden) return;
        const target = e.target as Node | null;
        if (target && (mcpPop.contains(target) || mcpBtn.contains(target))) return;
        mcpPop.hidden = true;
    });

    const renderSkillButton = () => {
        const count = activeSkillIds.filter(id => skillCatalog.some(s => s.id === id)).length;
        skillsBtn.textContent = count ? `技能 (${count})` : "技能";
        skillsBtn.classList.toggle("syfe-ai__mcp-on", count > 0);
        skillsBtn.title = count ? `已启用 ${count} 个 Agent Skills` : "选择本次对话启用的 Agent Skills";
    };

    const renderSkillList = () => {
        const active = new Set(activeSkillIds);
        if (!skillCatalog.length) {
            skillsListEl.innerHTML = `<div class="syfe-ai__mcp-empty">暂无可用技能</div>`;
            return;
        }
        skillsListEl.innerHTML = skillCatalog.map(skill => `<label class="syfe-ai__mcp-item syfe-ai__skill-item">
            <input type="checkbox" data-skill-id="${escapeHTML(skill.id)}" ${active.has(skill.id) ? "checked" : ""}>
            <span class="syfe-ai__mcp-name">${escapeHTML(skill.name)}</span>
            <span class="syfe-ai__mcp-badge">${skill.builtin ? "内置" : "自定义"}</span>
            ${skill.references.length || skill.scripts.length || skill.workflows.length
                ? `<span class="syfe-ai__mcp-count">${skill.references.length + skill.scripts.length + skill.workflows.length} 附件</span>` : ""}
        </label>`).join("");
        skillsListEl.querySelectorAll("input[data-skill-id]").forEach(input => {
            input.addEventListener("change", () => {
                const next = new Set(activeSkillIds);
                const id = (input as HTMLInputElement).dataset.skillId || "";
                if ((input as HTMLInputElement).checked) next.add(id);
                else next.delete(id);
                activeSkillIds = skillCatalog.filter(s => next.has(s.id)).map(s => s.id);
                saveActiveSkillIds(activeSkillIds);
                renderSkillButton();
            });
        });
    };

    const reloadSkills = async () => {
        try {
            skillCatalog = await listAgentSkills();
        } catch {
            skillCatalog = [];
        }
        activeSkillIds = loadActiveSkillIds(skillCatalog.map(s => s.id));
        if (pendingSkill && !skillCatalog.some(s => s.id === pendingSkill)) pendingSkill = null;
        renderSkillList();
        renderSkillButton();
    };
    renderSkillList();
    renderSkillButton();
    void reloadSkills();
    skillsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        mcpPop.hidden = true;
        skillsPop.hidden = !skillsPop.hidden;
        if (!skillsPop.hidden) void reloadSkills();
    });
    skillsManageBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        skillsPop.hidden = true;
        openAiAgentSkillsDialog(updated => {
            skillCatalog = updated;
            activeSkillIds = loadActiveSkillIds(skillCatalog.map(s => s.id));
            renderSkillList();
            renderSkillButton();
        });
    });
    dialog.element.addEventListener("click", (e) => {
        if (skillsPop.hidden) return;
        const target = e.target as Node | null;
        if (target && (skillsPop.contains(target) || skillsBtn.contains(target))) return;
        skillsPop.hidden = true;
    });

    // ---- 输入框 / @ 提示 ----
    let suggestOpen = false;
    let suggestMode: "slash" | "mention" | null = null;
    let suggestTrigger: TriggerMatch | null = null;
    let suggestItems: SuggestionItem[] = [];
    let suggestIndex = 0;
    let mentionSeq = 0;

    const hideSuggest = () => {
        suggestOpen = false;
        suggestMode = null;
        suggestTrigger = null;
        suggestItems = [];
        suggestIndex = 0;
        suggestEl.hidden = true;
        suggestEl.innerHTML = "";
        mentionSeq++;
    };

    const renderSuggest = () => {
        if (!suggestOpen || !suggestItems.length) {
            suggestEl.hidden = true;
            suggestEl.innerHTML = "";
            return;
        }
        suggestEl.hidden = false;
        suggestEl.innerHTML = "";
        suggestItems.forEach((item, idx) => {
            const row = document.createElement("div");
            row.className = `syfe-ai__suggest-row${idx === suggestIndex ? " is-active" : ""}`;
            row.dataset.idx = String(idx);
            const label = document.createElement("div");
            label.className = "syfe-ai__suggest-label";
            label.textContent = item.label;
            const hint = document.createElement("div");
            hint.className = "syfe-ai__suggest-hint";
            hint.textContent = item.hint;
            row.append(label, hint);
            row.addEventListener("mousedown", e => {
                e.preventDefault();
                applySuggestion(item);
            });
            suggestEl.appendChild(row);
        });
    };

    const openSuggest = (mode: "slash" | "mention", trigger: TriggerMatch, items: SuggestionItem[]) => {
        suggestMode = mode;
        suggestTrigger = trigger;
        suggestItems = items;
        suggestIndex = Math.min(suggestIndex, Math.max(0, items.length - 1));
        suggestOpen = items.length > 0;
        renderSuggest();
    };

    const applySuggestion = (item: SuggestionItem) => {
        const trigger = suggestTrigger;
        if (!trigger) return;
        const value = inputEl.value;
        let insert = item.insert;
        let caretInInsert = insert.length;
        if (item.command) {
            const idx = insert.indexOf("{input}");
            if (idx >= 0) {
                insert = insert.slice(0, idx) + insert.slice(idx + "{input}".length);
                caretInInsert = idx;
            }
            pendingSlash = item.command;
            pendingSkill = null;
        } else if (item.skillId) {
            pendingSkill = item.skillId;
        }
        const before = value.slice(0, trigger.start);
        const after = value.slice(trigger.end);
        inputEl.value = before + insert + after;
        const caret = before.length + caretInInsert;
        try {
            inputEl.focus();
            inputEl.setSelectionRange(caret, caret);
        } catch { /* ignore */ }
        hideSuggest();
        statusEl.textContent = "";
    };

    const updateSuggest = () => {
        if (busy) {
            hideSuggest();
            return;
        }
        const caret = inputEl.selectionStart ?? inputEl.value.length;
        const slash = findSlashTrigger(inputEl.value, caret);
        if (slash) {
            const matched = filterSlashCommands(slashStore.commands, slash.query);
            const commandItems: SuggestionItem[] = matched.map(cmd => ({
                label: `/${cmd.name}`,
                hint: [cmd.description || "（无说明）", cmd.model ? `模型：${cmd.model}` : "", cmd.rag === "off" ? "不检索" : (cmd.rag === "on" ? "强制检索" : "")].filter(Boolean).join(" · "),
                insert: cmd.template,
                command: cmd,
            }));
            const q = slash.query.trim().toLowerCase();
            const usedLabels = new Set(commandItems.map(x => x.label.toLowerCase()));
            const skillItems: SuggestionItem[] = skillCatalog
                .filter(s => !q || s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
                .filter(s => !usedLabels.has(`/${s.id}`.toLowerCase()))
                .slice(0, 8)
                .map(s => ({
                    label: `/${s.id}`,
                    hint: `技能：${s.description || s.name}${activeSkillIds.includes(s.id) ? " · 已启用" : " · 临时调用"}`,
                    insert: `请使用技能「${s.name}」：`,
                    skillId: s.id,
                }));
            suggestIndex = 0;
            openSuggest("slash", slash, [...commandItems, ...skillItems].slice(0, 14));
            return;
        }
        const mention = findMentionTrigger(inputEl.value, caret);
        if (mention) {
            const seq = ++mentionSeq;
            const q = mention.query.toLowerCase();
            const items: SuggestionItem[] = [];
            if (!q || "content".includes(q)) {
                items.push({
                    label: "{content}",
                    hint: "当前页签正文（发送时展开）",
                    insert: "{content}",
                });
            }
            const selection = collectActiveSelection(plugin as any);
            if (selection && (!q || "selection".includes(q))) {
                items.push({
                    label: "{selection}",
                    hint: `当前选中文本（${selection.length} 字，发送时展开）`,
                    insert: "{selection}",
                });
            }
            suggestIndex = 0;
            openSuggest("mention", mention, items);
            void matchingMentionNotes(mention.query, 10).then(notes => {
                if (seq !== mentionSeq || busy) return;
                const still = findMentionTrigger(inputEl.value, inputEl.selectionStart ?? inputEl.value.length);
                if (!still || still.query !== mention.query) return;
                const merged = items.concat(notes.map(rel => ({
                    label: `[[${rel}]]`,
                    hint: "引用笔记（发送时附带正文）",
                    insert: `[[${rel}]] `,
                })));
                openSuggest("mention", still, merged);
            }).catch(() => {
                // 列笔记失败时保留变量项
            });
            return;
        }
        hideSuggest();
    };

    // ---- 模型 / 会话 ----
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

    const hydrateMcpApps = async () => {
        const slots = Array.from(messagesEl.querySelectorAll(".syfe-ai__mcp-appslot")) as HTMLElement[];
        for (const slot of slots) {
            const ref = slot.dataset.mcpRef || "";
            const [idxText, appIdxText] = ref.split(":");
            const entry = history[Number(idxText)];
            const app = entry?.mcpApps?.[Number(appIdxText)];
            if (!entry || !app) continue;
            const server = mcpServers.find(s => s.id === app.serverId) || {
                id: app.serverId || `history-${app.serverName}`,
                name: app.serverName || "MCP App",
                transport: "http" as const,
                url: "",
                enabled: true,
                autoApprove: false,
                allowedTools: [],
            };
            const resource: McpAppUiResource = {
                uri: app.uri,
                mimeType: app.mimeType || "text/html;profile=mcp-app",
                text: app.html,
            };
            await renderMcpApp(slot, {
                server,
                serverName: app.serverName || server.name,
                toolName: app.toolName || "MCP App",
                uri: app.uri,
                resource,
            }, {approvalHandler: mcpApprovalHandler, compact: true});
        }
    };

    const renderMessages = (preserveToolLogs = false) => {
        const logsHtml = preserveToolLogs ? (messagesEl.querySelector(".syfe-ai__toollogs")?.outerHTML || "") : "";
        if (!history.length) {
            messagesEl.innerHTML = current
                ? `<div class="syfe-ai__empty">当前模型：${escapeHTML(current.provider.name)} / ${escapeHTML(current.model)}。输入问题开始对话，支持 / 提示模板、@ 引用笔记与 Vault 工具。</div>`
                : `<div class="syfe-ai__empty">在「模型管理」里建立一个 Provider、拉取并勾选模型后开始对话，支持 OpenAI、Ollama、LM Studio、vLLM 等。</div>`;
            return;
        }
        messagesEl.innerHTML = history.map((m, idx) => bubbleHTML(m.role, m.content, idx, m.mcpApps, m.usage)).join("");
        if (logsHtml) messagesEl.insertAdjacentHTML("beforeend", logsHtml);
        messagesEl.scrollTop = messagesEl.scrollHeight;
        if (history.some(m => m.mcpApps?.length)) void hydrateMcpApps();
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

    const toolLogEl = (): HTMLElement => {
        let el = messagesEl.querySelector(".syfe-ai__toollogs") as HTMLElement | null;
        if (!el) {
            el = document.createElement("div");
            el.className = "syfe-ai__toollogs";
            messagesEl.appendChild(el);
        }
        return el;
    };

    const appendToolLog = (name: string, text: string, level: "info" | "ok" | "error" = "info") => {
        const box = toolLogEl();
        const row = document.createElement("div");
        row.className = `syfe-ai__toolrow syfe-ai__toolrow--${level}`;
        row.textContent = `${name}：${text}`;
        box.appendChild(row);
        messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const persistStore = async () => {
        if (session) upsertAiChatSession(store, session);
        const ok = await saveAiChatStore(store);
        if (!ok) {
            const err = getLastAiChatStoreError();
            if (err) statusEl.textContent = `历史保存失败：${err}`;
        }
        return ok;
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
        endVoiceSession(true);
        session = target;
        history = target.messages;
        store.activeId = target.id;
        showHistory = false;
        pendingSlash = null;
        pendingSkill = null;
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
        endVoiceSession(true);
        session = null;
        history = [];
        store.activeId = "";
        showHistory = false;
        promptIdx = -1;
        promptDraft = "";
        pendingSlash = null;
        pendingSkill = null;
        hideSuggest();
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

    const resolveSlashModel = (command: AiSlashCommand | null): ResolvedModel | null => {
        if (!command?.model || !hub) return null;
        const spec = command.model.trim();
        if (!spec) return null;
        const ref = spec.includes("::") ? parseRefKey(spec) : null;
        if (ref) {
            const resolved = resolveModel(hub, ref);
            if (resolved) return resolved;
        }
        return models.find(m => m.model === spec || refKey({providerId: m.provider.id, model: m.model}) === spec) || null;
    };

    const send = async () => {
        if (busy) return;
        const rawText = inputEl.value.trim();
        if (!rawText) return;
        if (!current || !cfg.model || (!isCliProtocol(normalizeAiProtocol(cfg.protocol)) && !cfg.baseUrl)) {
            statusEl.textContent = "先打开「模型管理」建立 Provider 并勾选模型";
            return;
        }
        if (isAiChatStoreLocked()) {
            statusEl.textContent = "AI 对话历史已加密，请先点「安全」解锁后再发送";
            return;
        }
        hideSuggest();
        const activeSlash = pendingSlash;
        pendingSlash = null;
        const temporarySkillId = pendingSkill;
        pendingSkill = null;
        const pluginAny = plugin as any;

        // 展开 {content}/{selection} 变量：发送的消息里直接显示展开后的内容，历史更可读
        const activeCtx = collectActiveTabContext(pluginAny);
        const selectedText = collectActiveSelection(pluginAny);
        let displayText = expandPromptVariables(rawText, {
            content: activeCtx?.text || "",
            selection: selectedText || "",
        });
        if (!displayText) {
            displayText = rawText.replace(/\{selection\}|\{content\}|\{input\}/g, "").trim();
            if (!displayText) {
                statusEl.textContent = "模板变量没有可展开的内容：请先打开对应页签或选中文本";
                return;
            }
        }

        let requestModel = current;
        let requestCfg = cfg;
        let contextNote = "";
        if (activeSlash) {
            const override = resolveSlashModel(activeSlash);
            if (override) {
                requestModel = override;
                requestCfg = toAiConfig(override);
                contextNote = `模板 /${activeSlash.name} 使用模型 ${override.model}`;
            } else if (activeSlash.model) {
                contextNote = `模板指定模型不可用，沿用 ${current.model}`;
            }
        }

        busy = true;
        abortController = new AbortController();
        const controller = abortController;
        sendBtn.disabled = false;
        sendBtn.textContent = "停止";
        statusEl.textContent = "请求中…";
        inputEl.value = "";
        pauseVoiceForSend();
        promptIdx = -1;
        promptDraft = "";
        if (!session) {
            session = createAiChatSession(current ? refKey({providerId: current.provider.id, model: current.model}) : undefined);
            history = session.messages;
            store.sessions.unshift(session);
            store.activeId = session.id;
        }
        if (!history.some(m => m.role === "user")) session.title = titleFromPrompt(displayText);
        if (current) session.model = refKey({providerId: current.provider.id, model: current.model});
        session.messages = history;
        history.push({role: "user", content: displayText, at: Date.now()});
        rememberAiPrompt(store, rawText.length <= 800 ? rawText : displayText.slice(0, 800));
        await persistStore();
        renderHistoryCount();
        renderMessages();

        const request: AiMessage[] = [];
        let systemContent = requestCfg.systemPrompt.trim();
        if (contextEl.checked) {
            if (activeCtx) {
                const context = buildContextMessage(activeCtx);
                systemContent = systemContent ? `${systemContent}\n\n${context}` : context;
                contextNote = [contextNote, `已附带 ${activeCtx.path}`].filter(Boolean).join("，");
            } else {
                contextNote = [contextNote, "未找到可附带的页签"].filter(Boolean).join("，");
            }
        }
        // [[笔记路径]] 引用：发送时解析并附带正文
        const refs = extractWikiRefs(displayText);
        if (refs.length) {
            statusEl.textContent = "读取引用笔记…";
            try {
                const referenced = await readReferencedNotes(refs);
                const refCtx = buildReferencesContext(referenced);
                if (refCtx) {
                    systemContent = systemContent ? `${systemContent}\n\n${refCtx}` : refCtx;
                    contextNote = [contextNote, `引用 ${referenced.sections.length} 篇笔记`].filter(Boolean).join("，");
                }
                if (referenced.missing.length) {
                    contextNote = [contextNote, `未找到：${referenced.missing.slice(0, 3).join("、")}`].filter(Boolean).join("，");
                }
            } catch {
                contextNote = [contextNote, "引用笔记读取失败"].filter(Boolean).join("，");
            }
        }
        const useRag = activeSlash?.rag === "on" ? true : (activeSlash?.rag === "off" ? false : ragEl.checked);
        let ragHits: RagHit[] = [];
        let ragSearchRunner: ReturnType<typeof createRagSearchRunner> | null = null;
        const ragToolSources: string[] = [];
        if (useRag) {
            statusEl.textContent = "检索相关笔记…";
            try {
                ragHits = await retrieveRelevantNotes(displayText);
            } catch {
                ragHits = [];
            }
            if (ragHits.length) {
                const rag = buildRagContext(ragHits);
                systemContent = systemContent ? `${systemContent}\n\n${rag}` : rag;
                contextNote = [contextNote, `已引用 ${ragHits.length} 篇笔记`].filter(Boolean).join("，");
            } else {
                contextNote = [contextNote, "未找到相关笔记"].filter(Boolean).join("，");
            }
            try {
                const ragStatus = await getAiRagStatus();
                if (ragStatus.hasIndex) {
                    ragSearchRunner = createRagSearchRunner(
                        (q, topK) => searchLocalRag(q, {config: ragStatus.config, limit: topK, plugin}),
                        paths => {
                            for (const p of paths) if (!ragToolSources.includes(p)) ragToolSources.push(p);
                        },
                        ragStatus.config.topK,
                        {
                            decisionEnabled: ragStatus.config.decisionMode !== "off",
                            searchUntilFound: ragStatus.config.searchUntilFound,
                        },
                    );
                    systemContent = systemContent ? `${systemContent}\n\n${ragSearchRunner.systemPrompt}` : ragSearchRunner.systemPrompt;
                    contextNote = [contextNote, "rag_search 可用"].filter(Boolean).join("，");
                }
            } catch {
                ragSearchRunner = null;
            }
        }
        const stylePrompt = aiChatStylePrompt(normalizeAiChatStyle(styleEl?.value) as AiChatStyle);
        if (stylePrompt) systemContent = systemContent ? `${systemContent}\n\n${stylePrompt}` : stylePrompt;
        if (readAloudEl.checked) {
            const readPrompt = buildReadAloudSystemPrompt();
            systemContent = systemContent ? `${systemContent}\n\n${readPrompt}` : readPrompt;
        }
        let activeSkills: AgentSkill[] = [];
        try {
            const wantedSkills = new Set(activeSkillIds);
            if (temporarySkillId) wantedSkills.add(temporarySkillId);
            if (wantedSkills.size) {
                activeSkills = await loadActiveAgentSkills(Array.from(wantedSkills));
                const skillPrompt = buildAgentSkillsPrompt(activeSkills);
                if (skillPrompt) {
                    systemContent = systemContent ? `${systemContent}\n\n${skillPrompt}` : skillPrompt;
                    contextNote = [contextNote, `技能 ${activeSkills.map(s => s.name).join("、")}`].filter(Boolean).join("，");
                }
            }
        } catch {
            activeSkills = [];
        }
        let webSearchInfo: {query: string; results: WebSearchResult[]} | null = null;
        let nativeWebSearch = false;
        if (webEl.checked) {
            let wsConfig = null as Awaited<ReturnType<typeof loadAiWebSearchConfig>> | null;
            try { wsConfig = await loadAiWebSearchConfig(); } catch { wsConfig = null; }
            const wsMode = wsConfig ? resolveAiWebSearchMode(wsConfig) : "native";
            if (wsMode === "native" && resolveNativeWebSearchProvider(requestCfg)) {
                // 提供商原生联网搜索：OpenAI/xAI Responses web_search、Anthropic web_search_20250305
                nativeWebSearch = true;
                contextNote = [contextNote, "联网搜索：提供商原生"].filter(Boolean).join("，");
                statusEl.textContent = "等待模型联网搜索…";
            } else {
                statusEl.textContent = "联网搜索…";
                try {
                    const query = buildSearchQuery(displayText, activeCtx?.text?.slice(0, 500));
                    const response = await searchWebConfigured(query);
                    if (response.ok && response.results.length) {
                        const webCtx = formatSearchContext(response.results, query);
                        systemContent = systemContent ? `${systemContent}\n\n${webCtx}` : webCtx;
                        const fallbackNote = wsMode === "native" ? "（当前提供商不支持原生，回退内置搜索）" : "";
                        contextNote = [contextNote, `联网${fallbackNote} ${webSearchSourceLabel(response.source)} ${response.results.length} 条`].filter(Boolean).join("，");
                        webSearchInfo = {query, results: response.results};
                    } else {
                        contextNote = [contextNote, `联网搜索无结果${response.error ? `：${response.error.slice(0, 80)}` : ""}`].filter(Boolean).join("，");
                    }
                } catch (e) {
                    contextNote = [contextNote, `联网搜索失败：${(e as Error)?.message || e}`].filter(Boolean).join("，");
                }
            }
        }
        if (systemContent) request.push({role: "system", content: systemContent});
        for (const entry of limitConversationHistory(history, maxPreviousMessages)) {
            if (entry.content.trim()) request.push({role: entry.role, content: entry.content});
        }

        // MCP：连接本次对话选中的服务器并发现工具
        let mcpToolset: McpToolset | null = null;
        const mcpApps: AiChatMcpApp[] = [];
        const selectedMcpServers = activeMcpServers();
        if (selectedMcpServers.length) {
            statusEl.textContent = "连接 MCP 服务器…";
            try {
                mcpToolset = await createMcpToolset(selectedMcpServers, {approvalHandler: mcpApprovalHandler});
                if (mcpToolset) {
                    contextNote = [contextNote, `MCP ${mcpToolset.tools.length} 个工具`].filter(Boolean).join("，");
                } else if (!controller.signal.aborted) {
                    contextNote = [contextNote, "MCP 服务器未提供可用工具"].filter(Boolean).join("，");
                }
            } catch (e) {
                contextNote = [contextNote, `MCP 连接失败：${String((e as Error)?.message || e).slice(0, 80)}`].filter(Boolean).join("，");
            }
        }
        let skillToolset: AgentSkillToolset | null = null;
        if (activeSkills.length) {
            skillToolset = createAgentSkillToolset(activeSkills, {
                plugin: pluginAny,
                confirm: req => aiConfirm({
                    title: req.title,
                    path: req.path,
                    detail: req.detail,
                    okText: "运行脚本",
                }),
            });
            contextNote = [contextNote, `技能工具 ${skillToolset.tools.length} 个`].filter(Boolean).join("，");
        }

        // 流式占位气泡
        history.push({role: "assistant", content: "", at: Date.now()});
        const placeholderIdx = history.length - 1;
        renderMessages();
        statusEl.textContent = contextNote ? `生成中…（${contextNote}）` : "生成中…";
        let turnUsage: AiUsage | undefined;
        try {
            const vaultTools: AiToolDef[] = vaultMode === "off" ? [] : vaultToolDefinitions(vaultMode);
            const ragTools: AiToolDef[] = ragSearchRunner ? [{
                type: "function",
                function: {
                    name: RAG_SEARCH_TOOL_NAME,
                    description: "使用当前本地 RAG 索引做聚焦语义检索；仅搜索已配置索引，不会扫描整个库。",
                    parameters: {
                        type: "object",
                        properties: {
                            query: {type: "string", description: "聚焦、自包含的检索查询，可改写或收窄用户请求"},
                        },
                        required: ["query"],
                    },
                },
            }] : [];
            const mcpTools: AiToolDef[] = mcpToolset
                ? mcpToolset.tools.map(t => ({
                    type: "function" as const,
                    function: {name: t.name, description: t.description, parameters: t.inputSchema},
                }))
                : [];
            const skillTools: AiToolDef[] = skillToolset ? skillToolset.tools : [];
            const allTools: AiToolDef[] = [...ragTools, ...skillTools, ...vaultTools, ...mcpTools];
            const tools = allTools.length ? allTools : undefined;
            const conversation: AiMessage[] = [...request];
            let finalText = "";
            let nativeWebSearchUsed = false;
            const nativeWebSearchSources: Array<{title: string; url: string}> = [];
            const maxRounds = tools ? 6 : 1;
            for (let round = 0; round < maxRounds; round++) {
                const base = finalText;
                const result = await chatCompletionStreamDetailed(requestCfg, conversation, {
                    signal: controller.signal,
                    tools,
                    toolChoice: tools ? "auto" : undefined,
                    webSearch: nativeWebSearch || undefined,
                    onDelta: (_delta, full) => {
                        if (!history[placeholderIdx]) return;
                        history[placeholderIdx].content = base + full;
                        updateStreamingBubble(placeholderIdx, base + full);
                    },
                });
                if (result.webSearchUsed) nativeWebSearchUsed = true;
                for (const s of result.webSearchSources || []) {
                    if (!nativeWebSearchSources.some(x => x.url === s.url)) nativeWebSearchSources.push({title: s.title, url: s.url});
                }
                turnUsage = mergeAiUsage(turnUsage, result.usage);
                finalText = base + result.content;
                if (history[placeholderIdx]) history[placeholderIdx].content = finalText;
                if (!result.toolCalls.length) {
                    if (!finalText.trim()) throw new Error("接口没有返回 content");
                    break;
                }
                conversation.push({role: "assistant", content: result.content || null, tool_calls: result.toolCalls});
                for (const call of result.toolCalls) {
                    const toolName = call.function.name;
                    appendToolLog(toolName, "调用中…", "info");
                    let out = "";
                    if (ragSearchRunner && toolName === RAG_SEARCH_TOOL_NAME) {
                        let parsedArgs: Record<string, unknown> = {};
                        try {
                            const parsed = JSON.parse(call.function.arguments || "{}");
                            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedArgs = parsed;
                        } catch {
                            parsedArgs = {};
                        }
                        const res = await ragSearchRunner.run(parsedArgs) as any;
                        out = JSON.stringify(res);
                        appendToolLog(toolName, (res?.error ? `错误：${res.error}` : `命中 ${res?.results?.length || 0} 个分块`).slice(0, 260), res?.error ? "error" : "ok");
                        conversation.push({role: "tool", tool_call_id: call.id, content: out});
                        continue;
                    }
                    if (skillToolset?.has(toolName)) {
                        out = await skillToolset.execute(toolName, call.function.arguments || "{}");
                        const failed = /^错误/.test(out) || /^脚本执行失败/.test(out) || out.includes("已取消");
                        appendToolLog(toolName, out.slice(0, 260).replace(/\n/g, " "), failed ? "error" : "ok");
                        conversation.push({role: "tool", tool_call_id: call.id, content: out});
                        continue;
                    }
                    if (mcpToolset?.has(toolName)) {
                        let parsedArgs: Record<string, any> = {};
                        try {
                            const parsed = JSON.parse(call.function.arguments || "{}");
                            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedArgs = parsed;
                        } catch { parsedArgs = {}; }
                        const res = await mcpToolset.execute(toolName, parsedArgs);
                        if (res.mcpApp) {
                            const server = res.mcpApp.serverConfig;
                            const ui = res.mcpApp.uiResource;
                            const uri = ui?.uri || res.mcpApp.toolResult?._meta?.ui?.resourceUri || res.mcpApp.toolResult?._meta?.["ui/resourceUri"] || "";
                            const html = ui?.text || (ui?.blob ? decodeMcpBlob(ui.blob) : "");
                            if (uri) {
                                mcpApps.push({
                                    serverId: server.id,
                                    serverName: server.name,
                                    toolName: res.mcpApp.usedToolName || toolName,
                                    uri,
                                    ...(ui?.mimeType ? {mimeType: ui.mimeType} : {}),
                                    ...(html ? {html} : {}),
                                });
                                appendToolLog("MCP Apps", `${server.name} 返回交互界面`, "info");
                            }
                        }
                        out = res.error ? `错误：${res.error}` : (res.result || "");
                        appendToolLog(toolName, out.slice(0, 260).replace(/\n/g, " "), res.error ? "error" : "ok");
                    } else {
                        out = await executeVaultTool(toolName, call.function.arguments, {
                            plugin: pluginAny,
                            mode: vaultMode,
                            activeInfo: () => {
                                const ctx = collectActiveTabContext(pluginAny);
                                return ctx ? {path: ctx.path, text: ctx.text} : null;
                            },
                            confirm: req => aiConfirm({
                                title: req.title,
                                path: req.path,
                                detail: req.detail,
                                okText: /删除/.test(req.title) ? "确认删除" : "应用",
                                danger: /删除/.test(req.title),
                            }),
                            selectConfirm: req => aiSelectItems({
                                title: req.title,
                                message: req.message,
                                items: req.items,
                                okText: req.okText,
                                danger: req.danger,
                            }),
                            openPath: async (path: string) => {
                                if (typeof pluginAny.openMarkdown === "function") await pluginAny.openMarkdown(path);
                                else if (typeof pluginAny.openFile === "function") await pluginAny.openFile(path);
                            },
                            onEdit: async edit => {
                                try {
                                    await recordAiEdit(plugin, {
                                        ...edit,
                                        model: requestModel?.model,
                                        sessionTitle: session?.title,
                                    });
                                } catch {
                                    // 编辑历史记录失败不阻断工具调用结果返回
                                }
                                void refreshEditCount();
                            },
                        });
                        appendToolLog(toolName, out.slice(0, 260).replace(/\n/g, " "), out.startsWith("错误") || out.includes("取消了") ? "error" : "ok");
                    }
                    conversation.push({role: "tool", tool_call_id: call.id, content: out});
                }
                if (round === maxRounds - 1) {
                    if (!finalText.trim()) finalText = "（工具调用轮次已达到上限）";
                    break;
                }
                statusEl.textContent = `AI 调用工具中（第 ${round + 1} 轮）…`;
            }
            if (nativeWebSearch) {
                if (nativeWebSearchSources.length) {
                    webSearchInfo = {
                        query: displayText.slice(0, 80),
                        results: nativeWebSearchSources.map(s => ({title: s.title, url: s.url, snippet: ""})),
                    };
                    contextNote = [contextNote, `原生来源 ${nativeWebSearchSources.length} 条`].filter(Boolean).join("，");
                } else if (nativeWebSearchUsed) {
                    contextNote = [contextNote, "原生联网已执行，模型未返回来源列表"].filter(Boolean).join("，");
                } else {
                    contextNote = [contextNote, "模型本轮未触发联网搜索"].filter(Boolean).join("，");
                }
            }
            if (webSearchInfo?.results.length) {
                const footer = `\n\n参考来源\n${webSearchInfo.results.map((r, i) => `${i + 1}. [${r.title}](${r.url})`).join("\n")}`;
                if (!finalText.includes("参考来源")) finalText = `${finalText.trimEnd()}${footer}`;
            }
            if (ragToolSources.length) {
                contextNote = [contextNote, `RAG 工具来源 ${ragToolSources.length} 篇`].filter(Boolean).join("，");
            }
            history[placeholderIdx].content = finalText;
            if (mcpApps.length) history[placeholderIdx].mcpApps = mcpApps;
            if (turnUsage) history[placeholderIdx].usage = turnUsage;
            history[placeholderIdx].at = Date.now();
            session.messages = history;
            upsertAiChatSession(store, session);
            await persistStore();
            renderMessages(true);
            renderHistoryPanel();
            statusEl.textContent = contextNote ? `完成，${contextNote}` : "完成";
            if (readAloudEl.checked && finalText.trim()) {
                void speakText(pluginAny, finalText, "AI 回答", {kind: "text"});
            }
        } catch (e) {
            const err = e as Error;
            const aborted = err?.name === "AbortError" || controller.signal.aborted;
            if (aborted) {
                const partial = String(history[placeholderIdx]?.content || "").trim();
                if (partial) {
                    history[placeholderIdx].content = partial;
                    if (turnUsage) history[placeholderIdx].usage = turnUsage;
                    history[placeholderIdx].at = Date.now();
                } else if (mcpApps.length) {
                    history[placeholderIdx].content = "（MCP App 结果）";
                    history[placeholderIdx].mcpApps = mcpApps;
                } else {
                    history.splice(placeholderIdx, 1);
                }
                session.messages = history;
                await persistStore();
                renderMessages(true);
                renderHistoryPanel();
                statusEl.textContent = "已停止";
            } else {
                const partial = String(history[placeholderIdx]?.content || "").trim();
                if (partial) {
                    history[placeholderIdx].content = partial;
                    if (mcpApps.length) history[placeholderIdx].mcpApps = mcpApps;
                    if (turnUsage) history[placeholderIdx].usage = turnUsage;
                    history[placeholderIdx].at = Date.now();
                } else if (mcpApps.length) {
                    history[placeholderIdx].content = "（MCP App 结果）";
                    history[placeholderIdx].mcpApps = mcpApps;
                } else {
                    history.splice(placeholderIdx, 1);
                }
                session.messages = history;
                const msg = err?.message || String(e);
                await persistStore();
                renderMessages(true);
                renderHistoryPanel();
                statusEl.textContent = `失败：${msg}`;
                appendError(msg);
            }
        } finally {
            if (mcpToolset) await mcpToolset.cleanup().catch(() => undefined);
            busy = false;
            abortController = null;
            sendBtn.textContent = "发送";
            sendBtn.disabled = false;
            if (voiceActive && !voiceDisposed) {
                voicePaused = false;
                scheduleVoiceRestart(1500);
            }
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
            void reloadModels().then(() => renderMessages());
        });
    });
    dialog.element.querySelector("#syfe-ai-workflow-btn")?.addEventListener("click", () => {
        openAiWorkflowDialog(plugin);
    });
    dialog.element.querySelector("#syfe-ai-security-btn")?.addEventListener("click", () => {
        openAiLogSecurityDialog(() => {
            void (async () => {
                if (!isAiChatStoreLocked() || !isAiLogUnlocked()) return;
                store = await loadAiChatStore();
                if (isAiChatStoreLocked()) return;
                const initial = store.activeId
                    ? store.sessions.find(item => item.id === store.activeId)
                    : sortedSessions(store)[0];
                session = initial || null;
                history = initial?.messages || [];
                applySessionModel();
                renderHistoryPanel();
                renderMessages();
                statusEl.textContent = "已解锁对话历史";
            })();
        });
    });
    messagesEl.addEventListener("click", (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest("[data-speak-idx]") as HTMLElement | null;
        if (!btn) return;
        const idx = Number(btn.dataset.speakIdx);
        const entry = history[idx];
        if (!entry?.content.trim()) return;
        void speakText(plugin as any, entry.content, "AI 回答", {kind: "text"});
    });
    dialog.element.querySelector("#syfe-ai-slash-btn")?.addEventListener("click", () => {
        openAiSlashManagerDialog(updated => {
            slashStore = updated;
            updateSuggest();
        });
    });
    vaultSelect.addEventListener("change", () => {
        const val = vaultSelect.value;
        vaultMode = val === "read" || val === "no-search" || val === "all" ? val : "off";
        writeVaultMode(vaultMode);
        statusEl.textContent = vaultMode === "off"
            ? "Vault 工具已关闭"
            : (vaultMode === "read"
                ? "Vault 工具：只读"
                : (vaultMode === "no-search"
                    ? "Vault 工具：只读（不提供搜索/列笔记工具）"
                    : "Vault 工具：可读写（写操作需确认）"));
    });
    historyLimitEl?.addEventListener("change", () => {
        const n = Number(historyLimitEl.value);
        maxPreviousMessages = Number.isFinite(n)
            ? Math.max(0, Math.min(MAX_PREVIOUS_MESSAGES_LIMIT, Math.trunc(n)))
            : MAX_PREVIOUS_MESSAGES_LIMIT;
        historyLimitEl.value = String(maxPreviousMessages);
        writeMaxPreviousMessages(maxPreviousMessages);
        statusEl.textContent = `历史上下文：${maxPreviousMessages} 条`;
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
    inputEl.addEventListener("input", (event) => {
        if (voiceSubmitEl.checked && !busy && !(event as InputEvent).isComposing) {
            const resolved = resolveVoiceSubmitText(inputEl.value, voicePhraseEl.value);
            if (resolved && resolved.text.trim()) {
                inputEl.value = resolved.text;
                updateSuggest();
                void send();
                return;
            }
        }
        if (!inputEl.value.trim()) {
            pendingSlash = null;
            pendingSkill = null;
        }
        updateSuggest();
    });
    inputEl.addEventListener("paste", (event: ClipboardEvent) => {
        const pasted = event.clipboardData?.getData("text/plain") || "";
        if (!pasted) return;
        const start = inputEl.selectionStart ?? inputEl.value.length;
        const end = inputEl.selectionEnd ?? start;
        const conversation = resolveConversationPaste(inputEl.value, pasted, start, end);
        if (conversation) {
            event.preventDefault();
            if (!voiceActive || busy) {
                const transcript = pasted.split(VOICE_CHAT_MARKER).join("").trim();
                const inserted = insertDictationAtCaret(inputEl.value, transcript, start, end);
                inputEl.value = inserted.value;
                try { inputEl.setSelectionRange(inserted.caret, inserted.caret); } catch { /* ignore */ }
                updateSuggest();
            } else if (conversation.end) {
                endVoiceSession(true);
            } else if (conversation.text.trim()) {
                inputEl.value = conversation.text;
                updateSuggest();
                void send();
            }
            return;
        }
        if (voiceSubmitEl.checked) {
            const resolved = resolveVoiceSubmitPaste(inputEl.value, pasted, start, end, voicePhraseEl.value);
            if (resolved && resolved.text.trim()) {
                event.preventDefault();
                inputEl.value = resolved.text;
                updateSuggest();
                void send();
            }
        }
    });
    inputEl.addEventListener("click", () => updateSuggest());
    inputEl.addEventListener("keyup", e => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") updateSuggest();
    });
    inputEl.addEventListener("blur", () => {
        setTimeout(() => {
            if (document.activeElement !== inputEl) hideSuggest();
        }, 120);
    });
    inputEl.addEventListener("keydown", e => {
        if (suggestOpen && suggestItems.length) {
            if (e.key === "ArrowDown") {
                e.preventDefault();
                suggestIndex = (suggestIndex + 1) % suggestItems.length;
                renderSuggest();
                return;
            }
            if (e.key === "ArrowUp") {
                e.preventDefault();
                suggestIndex = (suggestIndex - 1 + suggestItems.length) % suggestItems.length;
                renderSuggest();
                return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                applySuggestion(suggestItems[suggestIndex] || suggestItems[0]);
                return;
            }
            if (e.key === "Escape") {
                e.preventDefault();
                hideSuggest();
                return;
            }
        }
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
            updateSuggest();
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
            updateSuggest();
        }
    });

    void (async () => {
        store = await loadAiChatStore();
        if (isAiChatStoreLocked()) {
            const pwd = await promptAiLogPassword("解锁 AI 对话历史", "AI 对话历史已加密，请输入日志加密密码。");
            if (pwd) {
                const ok = await unlockAiLogSecurity(pwd);
                if (ok) {
                    store = await loadAiChatStore();
                } else {
                    showMessage("密码错误，无法读取加密的 AI 对话历史", 3500, "error");
                }
            }
        }
        slashStore = await loadAiSlashStore();
        await reloadSkills();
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