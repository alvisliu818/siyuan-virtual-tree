// AI 模型管理 v2:Provider(接口地址 + Key + 系统提示词)下挂多个模型。
// 对齐 llm-hub:拉取模型目录、批量勾选启用、按模型批量测试;
// 另加「支持识图」勾选与默认对话/识图设置。
import {Dialog, confirm, openTab, openWindow, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {isDetachedSiYuanWindow} from "../utils/window-role";
import {normalizeAiProtocol, type AiProtocol} from "../api/ai";
import {normalizeProxyBypass, normalizeProxyUrl, normalizeProxyTlsPath, validateProxyTlsOptions} from "../api/http-proxy";
import {cliProtocolLabel, isCliProtocol, verifyCliProvider, type CliProtocol} from "../api/cli-provider";
import {
    catalogModels,
    chatModel,
    createProvider,
    fetchProviderModels,
    loadModelHub,
    providerById,
    saveModelHub,
    testModel,
    visionModel,
    type ModelHubState,
    type ModelProvider,
} from "../api/model-hub";

function escapeHTML(s: string): string {
    return String(s || "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

const PROTOCOL_LABELS: Record<AiProtocol, string> = {
    openai: "OpenAI 兼容",
    anthropic: "Anthropic (Claude)",
    gemini: "Google Gemini",
    "claude-cli": "Claude CLI（本地命令）",
    "codex-cli": "Codex CLI（本地命令）",
    "antigravity-cli": "Antigravity CLI（本地命令）",
};

const PROTOCOL_PLACEHOLDERS: Record<AiProtocol, string> = {
    openai: "https://api.openai.com/v1 或 http://127.0.0.1:11434/v1",
    anthropic: "https://api.anthropic.com/v1（Messages API）",
    gemini: "https://generativelanguage.googleapis.com/v1beta",
    "claude-cli": "CLI 模式无需 API 地址",
    "codex-cli": "CLI 模式无需 API 地址",
    "antigravity-cli": "CLI 模式无需 API 地址",
};

const PROTOCOL_ORDER: AiProtocol[] = ["openai", "anthropic", "gemini", "claude-cli", "codex-cli", "antigravity-cli"];

const CLI_INSTALL_HINTS: Record<CliProtocol, string> = {
    "claude-cli": "安装：npm install -g @anthropic-ai/claude-code；先在终端运行一次 claude 完成登录。路径可填 claude.cmd 或 cli.js 的绝对路径，留空自动从 PATH / npm 全局目录查找。",
    "codex-cli": "安装：npm install -g @openai/codex；先在终端运行一次 codex 完成登录。支持填写 codex.cmd / codex.js 的绝对路径与推理强度。",
    "antigravity-cli": "安装 Google Antigravity CLI（agy）并完成登录；路径可填 agy.exe / agy.cmd 的绝对路径，留空自动从 PATH 查找。",
};

const REASONING_EFFORTS: Array<[string, string]> = [
    ["low", "low（快）"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh（最深）"],
];

function hostOf(baseUrl: string): string {
    try {
        return new URL(baseUrl).host || baseUrl;
    } catch {
        return baseUrl;
    }
}

/** 无 Dialog 的嵌入式外壳：结构对齐 b3-dialog，页面内的选择器无需改动。 */
function createEmbeddedDialog(title: string, content: string, host: HTMLElement): {element: HTMLElement; destroy(): void} {
    const root = document.createElement("div");
    root.className = "b3-dialog syfe-embedded-dialog";
    root.innerHTML = `<div class="b3-dialog__container">
        <div class="b3-dialog__header"><div class="b3-dialog__title">${escapeHTML(title)}</div></div>
        ${content}
    </div>`;
    host.appendChild(root);
    return {
        element: root,
        destroy() {
            root.remove();
        },
    };
}

export const MODEL_MANAGER_TAB_TYPE = "modelManager";

function focusTab(tab: any): void {
    try {
        (tab?.headElement || tab?.tab?.headElement || tab?.parent?.headElement)?.click();
    } catch {
        // ignore
    }
}

function closeSourceTab(tab: any): void {
    try {
        const model = tab?.tab || tab;
        if (model?.parent?.removeTab && model.id) model.parent.removeTab(model.id);
        else model?.close?.();
    } catch {
        // ignore
    }
}

export async function openModelManagerTab(plugin: Plugin): Promise<any> {
    const opened: any[] = (plugin as any).getOpenedTab?.()[MODEL_MANAGER_TAB_TYPE] || [];
    const exist = opened.find((tab) => String(tab.data?.key || "") === "main");
    if (exist) {
        const tab = exist.tab || exist.parent;
        focusTab(tab);
        return tab;
    }
    return openTab({
        app: plugin.app,
        custom: {
            id: plugin.name + MODEL_MANAGER_TAB_TYPE,
            icon: "iconSparkles",
            title: "AI 模型管理",
            data: {key: "main"},
        },
        keepCursor: true,
    } as any).then((tab) => {
        focusTab(tab);
        return tab;
    });
}

export async function openModelManagerWindow(plugin: Plugin): Promise<void> {
    const tab = await openModelManagerTab(plugin);
    if (!tab) return;
    // 打标：openWindow 会重建主窗口，源页签会随布局恢复；init 里据此在主窗口自删
    const custom = (tab as any)?.model || (tab as any)?.tab?.model || tab;
    const data = custom?.data || (tab as any)?.tab?.data;
    if (data) data.detached = true;
    try {
        openWindow({tab, width: 1000, height: 760});
    } finally {
        // 源页签在 openWindow 完成序列化后立即收掉；主窗口若重建，布局里也不会再恢复它
        closeSourceTab(tab);
    }
}

/** 页签初始化：新窗口/当前窗口都用当前插件实例重新加载模型配置。 */
export function createModelManagerTabConfig() {
    return {
        type: MODEL_MANAGER_TAB_TYPE,
        init(this: any) {
            this.element.classList.add("syfe-model-tab", "fn__flex-column");
            const detached = isDetachedSiYuanWindow();
            // 主窗口里恢复出的源页签：openWindow 已把它复制到分离窗口，这里自删。
            // 直接按插件当前所有本类型页签筛 detached，避免 this.data 时序问题。
            if (!detached) {
                let tries = 0;
                const dropDetached = () => {
                    const plugin = (window as any).syfePlugin;
                    if (!plugin?.getOpenedTab) {
                        if (tries++ < 50) window.setTimeout(dropDetached, 200);
                        return;
                    }
                    const tabs = plugin.getOpenedTab()[MODEL_MANAGER_TAB_TYPE] || [];
                    const targets = tabs.filter((item: any) => item?.data?.detached);
                    if (!targets.length) {
                        if (tries++ < 25) window.setTimeout(dropDetached, 200);
                        return;
                    }
                    for (const item of targets) {
                        const model = item.tab || item;
                        try {
                            model?.parent?.removeTab?.(model.id);
                        } catch {
                            // ignore
                        }
                    }
                };
                window.setTimeout(dropDetached, 300);
            }
            const bar = document.createElement("div");
            bar.className = "syfe-model-tab__bar";
            bar.innerHTML = `<button class="b3-button b3-button--text" data-syfe-model-act="window" title="在思源新窗口打开">窗口</button>`;
            const host = document.createElement("div");
            host.className = "syfe-model-tab__host";
            if (!detached) this.element.append(bar);
            this.element.append(host);
            this._syfeTab = this.tab || this.parent;

            const plugin = (window as any).syfePlugin as Plugin | undefined;
            if (plugin) void openModelManagerDialog(plugin, undefined, host);

            bar.querySelector('[data-syfe-model-act="window"]')?.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                const tab = this._syfeTab || this.tab || this.parent || this;
                if (tab && plugin) void openModelManagerWindow(plugin);
            });
        },
    } as any;
}

type TestState = {kind: "pending" | "ok" | "fail"; note: string};

export async function openModelManagerDialog(plugin: Plugin, onSaved?: () => void, host?: HTMLElement): Promise<void> {
    const state: ModelHubState = await loadModelHub(plugin);
    let selectedProviderId = state.chat?.providerId || state.providers[0]?.id || "";
    let selectedModel = state.chat?.model || "";
    let statusText = "";
    let testing = false;
    const statuses = new Map<string, TestState>();

    const content = `<div class="b3-dialog__content syfe-mm">
            <div class="syfe-mm__side">
                <div class="syfe-mm__side-head">
                    <span>Provider</span>
                    <button class="b3-button b3-button--text" id="syfe-mm-add">新增</button>
                </div>
                <div class="syfe-mm__list" id="syfe-mm-list"></div>
                <div class="syfe-mm__proxy">
                    <div class="syfe-mm__proxy-title"><span>网络代理</span><span class="syfe-mm__proxy-tag">全局</span></div>
                    <input class="b3-text-field fn__block" id="syfe-mm-proxy-url" value="${escapeHTML(state.proxyUrl)}" placeholder="http://127.0.0.1:7890" title="桌面端 AI 请求走此 HTTP(S) 代理；留空直连" />
                    <input class="b3-text-field fn__block" id="syfe-mm-proxy-bypass" value="${escapeHTML(state.proxyBypass)}" placeholder="排除主机：api.openai.com, localhost" title="逗号分隔；支持 .example.com / *.example.com 后缀匹配" />
                    <input class="b3-text-field fn__block" id="syfe-mm-proxy-ca" value="${escapeHTML(state.proxyCaPath)}" placeholder="TLS 自定义 CA 文件路径（PEM，可选）" title="补充信任的 CA 证书文件路径（PEM）；与系统内置根证书合并" />
                    <input class="b3-text-field fn__block" id="syfe-mm-proxy-cert" value="${escapeHTML(state.proxyClientCertPath)}" placeholder="TLS 客户端证书文件路径（PEM，可选）" title="客户端证书文件路径（PEM）；需与客户端私钥同时配置" />
                    <input class="b3-text-field fn__block" id="syfe-mm-proxy-key" value="${escapeHTML(state.proxyClientKeyPath)}" placeholder="TLS 客户端私钥文件路径（PEM，可选）" title="客户端私钥文件路径（PEM）；需与客户端证书同时配置" />
                    <button class="b3-button b3-button--outline syfe-mm__proxy-save" id="syfe-mm-proxy-save">保存代理</button>
                    <div class="syfe-mm__proxy-status" id="syfe-mm-proxy-status">仅桌面端生效；留空直连</div>
                </div>
                <div class="syfe-mm__hint">一个 Provider 下可挂多个模型；勾选启用的模型会出现在 AI 对话/识图里。识图只显示勾选了「识图」的模型。</div>
            </div>
            <div class="syfe-mm__main" id="syfe-mm-main"></div>
        </div>`;
    const dialog = host
        ? createEmbeddedDialog("AI 模型管理", content, host)
        : new Dialog({
            title: "AI 模型管理",
            content,
            width: "980px",
            height: "700px",
        });

    const listEl = dialog.element.querySelector("#syfe-mm-list") as HTMLElement;
    const mainEl = dialog.element.querySelector("#syfe-mm-main") as HTMLElement;
    const proxyUrlInput = dialog.element.querySelector("#syfe-mm-proxy-url") as HTMLInputElement | null;
    const proxyBypassInput = dialog.element.querySelector("#syfe-mm-proxy-bypass") as HTMLInputElement | null;
    const proxyCaInput = dialog.element.querySelector("#syfe-mm-proxy-ca") as HTMLInputElement | null;
    const proxyCertInput = dialog.element.querySelector("#syfe-mm-proxy-cert") as HTMLInputElement | null;
    const proxyKeyInput = dialog.element.querySelector("#syfe-mm-proxy-key") as HTMLInputElement | null;
    const proxyStatusEl = dialog.element.querySelector("#syfe-mm-proxy-status") as HTMLElement | null;

    const setProxyStatus = (text: string, isError = false): void => {
        if (!proxyStatusEl) return;
        proxyStatusEl.textContent = text;
        proxyStatusEl.classList.toggle("syfe-mm__proxy-status--error", isError);
    };

    // 把侧栏代理输入写回 state；strict=true 时拒绝非法代理 URL / 不完整客户端证书配置
    const commitProxyInputs = (strict: boolean): boolean => {
        if (!proxyUrlInput && !proxyBypassInput && !proxyCaInput && !proxyCertInput && !proxyKeyInput) return true;
        const rawUrl = (proxyUrlInput?.value ?? state.proxyUrl).trim();
        const rawBypass = (proxyBypassInput?.value ?? state.proxyBypass).trim();
        const url = rawUrl ? normalizeProxyUrl(rawUrl) : "";
        if (strict && rawUrl && !url) {
            setProxyStatus("代理 URL 无效，请填写 http://主机:端口", true);
            return false;
        }
        const nextTls = {
            proxyCaPath: normalizeProxyTlsPath(proxyCaInput?.value ?? state.proxyCaPath),
            proxyClientCertPath: normalizeProxyTlsPath(proxyCertInput?.value ?? state.proxyClientCertPath),
            proxyClientKeyPath: normalizeProxyTlsPath(proxyKeyInput?.value ?? state.proxyClientKeyPath),
        };
        const tlsError = validateProxyTlsOptions(nextTls);
        if (strict && tlsError) {
            setProxyStatus(tlsError, true);
            return false;
        }
        state.proxyUrl = url;
        state.proxyBypass = normalizeProxyBypass(rawBypass);
        state.proxyCaPath = nextTls.proxyCaPath;
        state.proxyClientCertPath = nextTls.proxyClientCertPath;
        state.proxyClientKeyPath = nextTls.proxyClientKeyPath;
        if (proxyUrlInput) proxyUrlInput.value = url;
        if (proxyBypassInput) proxyBypassInput.value = state.proxyBypass;
        if (proxyCaInput) proxyCaInput.value = state.proxyCaPath;
        if (proxyCertInput) proxyCertInput.value = state.proxyClientCertPath;
        if (proxyKeyInput) proxyKeyInput.value = state.proxyClientKeyPath;
        return true;
    };

    const currentProvider = (): ModelProvider | null => providerById(state, selectedProviderId);
    const keyOf = (providerId: string, model: string): string => `${providerId}::${model}`;
    const badge = (kind: "chat" | "vision") =>
        `<span class="syfe-mm__badge syfe-mm__badge--${kind}">${kind === "chat" ? "对话" : "识图"}</span>`;

    const ensureSelectedModel = (p?: ModelProvider | null) => {
        if (!p) {
            selectedModel = "";
            return;
        }
        const cat = catalogModels(p);
        if (selectedModel && cat.includes(selectedModel)) {
            if (!p.enabledModels.includes(selectedModel) && p.enabledModels[0]) selectedModel = p.enabledModels[0];
            return;
        }
        selectedModel = p.enabledModels[0] || cat[0] || "";
    };

    const renderList = () => {
        if (!state.providers.length) {
            listEl.innerHTML = `<div class="syfe-mm__empty">还没有 Provider</div>`;
            return;
        }
        listEl.innerHTML = state.providers.map(p => {
            const marks = `${state.chat?.providerId === p.id ? badge("chat") : ""}${state.vision?.providerId === p.id ? badge("vision") : ""}`;
            return `<div class="syfe-mm__item${p.id === selectedProviderId ? " syfe-mm__item--active" : ""}${p.enabled ? "" : " syfe-mm__item--disabled"}" data-id="${escapeHTML(p.id)}">
                <div class="syfe-mm__item-name">${escapeHTML(p.name || hostOf(p.baseUrl) || "Provider")}${marks}</div>
                <div class="syfe-mm__item-sub">${p.enabledModels.length} 个模型 · ${escapeHTML(PROTOCOL_LABELS[normalizeAiProtocol(p.protocol)])} · ${escapeHTML(isCliProtocol(normalizeAiProtocol(p.protocol)) ? (p.cliPath || "PATH 自动查找") : (p.baseUrl || "未填写地址"))}</div>
            </div>`;
        }).join("");
        listEl.querySelectorAll<HTMLElement>(".syfe-mm__item").forEach(el => {
            el.addEventListener("click", () => {
                const id = el.dataset.id || "";
                if (id === selectedProviderId) return;
                if (!commitForm(false)) return;
                selectedProviderId = id;
                selectedModel = "";
                statusText = "";
                ensureSelectedModel(currentProvider());
                render();
            });
        });
    };

    // 把表单写回内存;strict=true 时校验必填
    const commitForm = (strict: boolean): boolean => {
        const p = currentProvider();
        if (!p) return false;
        const name = (mainEl.querySelector("#syfe-mm-name") as HTMLInputElement)?.value.trim() ?? p.name;
        const baseUrl = (mainEl.querySelector("#syfe-mm-base") as HTMLInputElement)?.value.trim() ?? p.baseUrl;
        const apiKey = (mainEl.querySelector("#syfe-mm-key") as HTMLInputElement)?.value ?? p.apiKey;
        const systemPrompt = (mainEl.querySelector("#syfe-mm-system") as HTMLTextAreaElement)?.value ?? p.systemPrompt;
        const enabled = (mainEl.querySelector("#syfe-mm-enabled") as HTMLInputElement)?.checked ?? p.enabled;
        const cliPath = (mainEl.querySelector("#syfe-mm-cli-path") as HTMLInputElement)?.value.trim() ?? p.cliPath ?? "";
        const cliEffort = (mainEl.querySelector("#syfe-mm-cli-effort") as HTMLSelectElement)?.value || p.cliReasoningEffort || "low";
        const protocolEl = mainEl.querySelector("#syfe-mm-protocol") as HTMLSelectElement | null;
        const protocol = normalizeAiProtocol(protocolEl?.value || p.protocol);
        if (strict && !isCliProtocol(protocol) && !baseUrl) {
            statusText = "API 地址不能为空";
            return false;
        }
        p.name = name || (isCliProtocol(protocol) ? cliProtocolLabel(protocol) : hostOf(baseUrl) || "Provider");
        p.protocol = protocol;
        p.cliPath = cliPath;
        p.cliReasoningEffort = cliEffort;
        p.baseUrl = baseUrl;
        p.apiKey = apiKey;
        p.systemPrompt = systemPrompt;
        p.enabled = enabled;
        return true;
    };

    const persist = async (note?: string): Promise<boolean> => {
        if (!commitProxyInputs(true)) return false;
        try {
            await saveModelHub(plugin, state);
            if (note) showMessage(note, 1600, "info");
            onSaved?.();
            return true;
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 3000, "error");
            return false;
        }
    };

    // 单个模型的提示词覆盖：留空/清空则继承 Provider 默认提示词
    const openPromptDialog = (p: ModelProvider, model: string): void => {
        if (!p.modelPrompts) p.modelPrompts = {};
        const current = p.modelPrompts[model] || "";
        const promptDialog = new Dialog({
            title: `模型提示词 · ${model}`,
            content: `<div class="b3-dialog__content syfe-mm-prompt">
                <div class="syfe-mm-prompt__meta">只影响模型 <code>${escapeHTML(model)}</code>；留空则继承 Provider 的默认系统提示词。</div>
                <textarea class="b3-text-field fn__block" id="syfe-mm-prompt-text" rows="10" placeholder="留空继承 Provider 默认提示词">${escapeHTML(current)}</textarea>
                <details class="syfe-mm-prompt__inherit">
                    <summary>查看 Provider 默认提示词</summary>
                    <pre>${escapeHTML(p.systemPrompt || "（空）")}</pre>
                </details>
                <div class="syfe-mm-prompt__actions">
                    <button class="b3-button b3-button--text" id="syfe-mm-prompt-reset">恢复继承</button>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--cancel" id="syfe-mm-prompt-cancel">取消</button>
                    <button class="b3-button" id="syfe-mm-prompt-save">保存</button>
                </div>
            </div>`,
            width: "640px",
        });
        const textarea = promptDialog.element.querySelector("#syfe-mm-prompt-text") as HTMLTextAreaElement;
        promptDialog.element.querySelector("#syfe-mm-prompt-reset")?.addEventListener("click", () => {
            textarea.value = "";
            textarea.focus();
        });
        promptDialog.element.querySelector("#syfe-mm-prompt-cancel")?.addEventListener("click", () => promptDialog.destroy());
        promptDialog.element.querySelector("#syfe-mm-prompt-save")?.addEventListener("click", async () => {
            if (!commitForm(false)) return;
            const value = textarea.value.trim();
            if (value) p.modelPrompts[model] = value;
            else delete p.modelPrompts[model];
            const saved = await persist(value ? "模型提示词已保存" : "已恢复继承 Provider 提示词");
            if (!saved) return;
            promptDialog.destroy();
            render();
        });
    };

    const updateRowStatus = (p: ModelProvider, model: string) => {
        const row = Array.from(mainEl.querySelectorAll<HTMLElement>("[data-model-row]"))
            .find(el => el.dataset.modelRow === model);
        if (!row) return;
        let el = row.querySelector<HTMLElement>("[data-status-for]");
        if (!el) {
            el = document.createElement("span");
            el.dataset.statusFor = model;
            row.appendChild(el);
        }
        const st = statuses.get(keyOf(p.id, model));
        el.className = `syfe-mm__model-status${st ? ` syfe-mm__model-status--${st.kind}` : ""}`;
        el.textContent = st?.note || "";
        el.title = st?.note || "";
    };

    const renderModels = (p: ModelProvider): string => {
        const cat = catalogModels(p);
        if (!cat.length) {
            return `<div class="syfe-mm__empty">先点「拉取模型」，或在下面手工添加模型名。</div>`;
        }
        return cat.map(model => {
            const enabled = p.enabledModels.includes(model);
            const vision = p.visionModels.includes(model);
            const st = statuses.get(keyOf(p.id, model));
            const active = model === selectedModel;
            const hasPrompt = !!p.modelPrompts?.[model]?.trim();
            const marks = `${state.chat?.providerId === p.id && state.chat.model === model ? badge("chat") : ""}${state.vision?.providerId === p.id && state.vision.model === model ? badge("vision") : ""}`;
            return `<div class="syfe-mm__model-row${active ? " syfe-mm__model-row--active" : ""}${enabled ? "" : " syfe-mm__model-row--off"}" data-model-row="${escapeHTML(model)}" data-name="${escapeHTML(model.toLowerCase())}">
                <input type="checkbox" class="syfe-mm__model-enable" data-model-enable="${escapeHTML(model)}" ${enabled ? "checked" : ""} title="启用该模型" />
                <span class="syfe-mm__model-name">${escapeHTML(model)}${marks}</span>
                <label class="syfe-mm__model-vision" title="只有视觉模型才应勾选">
                    <input type="checkbox" data-model-vision="${escapeHTML(model)}" ${vision ? "checked" : ""} ${enabled ? "" : "disabled"} /> 识图
                </label>
                <button class="syfe-mm__prompt-btn${hasPrompt ? " syfe-mm__prompt-btn--set" : ""}" data-model-prompt="${escapeHTML(model)}" title="${hasPrompt ? "已单独设置提示词，点击编辑" : "未单独设置，继承 Provider 提示词；点击编辑"}">提示词</button>
                <span class="syfe-mm__model-status${st ? ` syfe-mm__model-status--${st.kind}` : ""}" data-status-for="${escapeHTML(model)}" title="${escapeHTML(st?.note || "")}">${escapeHTML(st?.note || "")}</span>
            </div>`;
        }).join("");
    };

    const renderMain = () => {
        const p = currentProvider();
        if (!p) {
            mainEl.innerHTML = `<div class="syfe-mm__empty">左侧「新增」一个 Provider，填写 API 地址、Key，再拉取或添加模型。</div>`;
            return;
        }
        ensureSelectedModel(p);
        const cat = catalogModels(p);
        const enabledCount = p.enabledModels.length;
        const protocol = normalizeAiProtocol(p.protocol);
        const isCli = isCliProtocol(protocol);
        const cliHint = isCli ? CLI_INSTALL_HINTS[protocol] : "";
        mainEl.innerHTML = `
            <div class="syfe-mm__form">
                <label class="syfe-mm__field">Provider 名称<input class="b3-text-field fn__block" id="syfe-mm-name" value="${escapeHTML(p.name)}" placeholder="例如:OpenAI / Anthropic / Gemini / Claude CLI / Codex CLI" /></label>
                <label class="syfe-mm__field">接口协议
                    <select class="b3-select fn__block" id="syfe-mm-protocol" title="选择上游协议；对话、识图、工具调用与模型目录都会按该协议适配">
                        ${PROTOCOL_ORDER.map(k => `<option value="${k}"${protocol === k ? " selected" : ""}>${PROTOCOL_LABELS[k]}</option>`).join("")}
                    </select>
                </label>
                <label class="syfe-mm__field" id="syfe-mm-base-field" style="${isCli ? "display:none" : ""}">API 地址<input class="b3-text-field fn__block" id="syfe-mm-base" value="${escapeHTML(p.baseUrl)}" placeholder="${escapeHTML(PROTOCOL_PLACEHOLDERS[protocol])}" /></label>
                <label class="syfe-mm__field" id="syfe-mm-key-field" style="${isCli ? "display:none" : ""}">API Key<input class="b3-text-field fn__block" id="syfe-mm-key" type="password" value="${escapeHTML(p.apiKey)}" placeholder="本地模型可留空" /></label>
                <div id="syfe-mm-cli-fields" style="${isCli ? "" : "display:none"}">
                    <label class="syfe-mm__field">CLI 可执行文件 / 脚本路径<input class="b3-text-field fn__block" id="syfe-mm-cli-path" value="${escapeHTML(p.cliPath || "")}" placeholder="留空自动从 PATH / npm 全局目录查找；支持填 .js / .exe / .cmd 绝对路径" /></label>
                    <label class="syfe-mm__field" id="syfe-mm-cli-effort-field" style="${protocol === "codex-cli" ? "" : "display:none"}">Codex 推理强度
                        <select class="b3-select fn__block" id="syfe-mm-cli-effort">
                            ${REASONING_EFFORTS.map(([val, label]) => `<option value="${val}"${(p.cliReasoningEffort || "low") === val ? " selected" : ""}>${label}</option>`).join("")}
                        </select>
                    </label>
                    <div class="syfe-mm__hint" id="syfe-mm-cli-hint">${escapeHTML(cliHint)}</div>
                </div>
                <label class="syfe-mm__check"><input type="checkbox" id="syfe-mm-enabled" ${p.enabled ? "checked" : ""} /> 启用该 Provider</label>
                <label class="syfe-mm__field">默认系统提示词(模型未单独设置时使用)<textarea class="b3-text-field fn__block" id="syfe-mm-system" rows="3">${escapeHTML(p.systemPrompt)}</textarea></label>

                <div class="syfe-mm__model-head">
                    <span>模型 <b id="syfe-mm-model-count">${enabledCount}</b>/${cat.length}</span>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--outline" id="syfe-mm-cli-verify" style="${isCli ? "" : "display:none"}" title="先检查 --version，再实际发一条短消息验证登录与额度">检测 CLI</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-pull">拉取模型</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-select-all">全选</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-select-none">全不选</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-test">批量测试${enabledCount ? ` (${enabledCount})` : ""}</button>
                </div>
                ${cat.length > 8 ? `<input class="b3-text-field syfe-mm__model-filter" id="syfe-mm-filter" placeholder="筛选模型名…" />` : ""}
                <div class="syfe-mm__model-list" id="syfe-mm-model-list">${renderModels(p)}</div>
                <div class="syfe-mm__manual">
                    <input class="b3-text-field fn__flex-1" id="syfe-mm-manual" placeholder="手工添加模型名(接口目录里没有时用)" />
                    <button class="b3-button b3-button--outline" id="syfe-mm-manual-add">添加</button>
                </div>
                <div class="syfe-mm__actions">
                    <button class="b3-button b3-button--outline" id="syfe-mm-default-chat">设为默认对话</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-default-vision">设为默认识图</button>
                    <span class="fn__flex-1"></span>
                    ${host ? "" : `<button class="b3-button b3-button--outline" id="syfe-mm-tab">在页签打开</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-window">在窗口打开</button>`}
                    <button class="b3-button b3-button--text" id="syfe-mm-delete">删除 Provider</button>
                    <button class="b3-button" id="syfe-mm-save">保存</button>
                </div>
                <div class="syfe-mm__status" id="syfe-mm-status">${escapeHTML(statusText)}</div>
                <div class="syfe-mm__hint">每个模型可点「提示词」单独覆盖；留空继承 Provider 默认提示词。对话、识图与 Vault 工具调用共用所选协议（OpenAI 兼容 / Anthropic Messages / Google Gemini / Claude CLI / Codex CLI / Antigravity CLI）；Key 与 CLI 路径只保存在本机插件数据里，不会上传到其它地方。当前对话：${escapeHTML(chatModel(state)?.model || "未配置")}${visionModel(state) ? ` · 识图：${escapeHTML(visionModel(state)!.model)}` : " · 未配置识图"}。</div>
            </div>`;

        // 切换协议时更新地址占位符与 CLI 专属字段；CLI 协议不需要 API 地址/Key
        const protocolSelect = mainEl.querySelector("#syfe-mm-protocol") as HTMLSelectElement | null;
        protocolSelect?.addEventListener("change", () => {
            const next = normalizeAiProtocol(protocolSelect.value);
            p.protocol = next;
            const isNextCli = isCliProtocol(next);
            const baseField = mainEl.querySelector("#syfe-mm-base-field") as HTMLElement | null;
            const keyField = mainEl.querySelector("#syfe-mm-key-field") as HTMLElement | null;
            const cliFields = mainEl.querySelector("#syfe-mm-cli-fields") as HTMLElement | null;
            const verifyBtn = mainEl.querySelector("#syfe-mm-cli-verify") as HTMLElement | null;
            const effortField = mainEl.querySelector("#syfe-mm-cli-effort-field") as HTMLElement | null;
            const cliHintEl = mainEl.querySelector("#syfe-mm-cli-hint") as HTMLElement | null;
            if (baseField) baseField.style.display = isNextCli ? "none" : "";
            if (keyField) keyField.style.display = isNextCli ? "none" : "";
            if (cliFields) cliFields.style.display = isNextCli ? "" : "none";
            if (verifyBtn) verifyBtn.style.display = isNextCli ? "" : "none";
            if (effortField) effortField.style.display = next === "codex-cli" ? "" : "none";
            if (cliHintEl) cliHintEl.textContent = isNextCli ? CLI_INSTALL_HINTS[next as CliProtocol] : "";
            const baseInput = mainEl.querySelector("#syfe-mm-base") as HTMLInputElement | null;
            if (baseInput) {
                baseInput.placeholder = PROTOCOL_PLACEHOLDERS[next];
                if (!isNextCli && !baseInput.value.trim()) {
                    baseInput.value = next === "anthropic" ? "https://api.anthropic.com/v1"
                        : next === "gemini" ? "https://generativelanguage.googleapis.com/v1beta"
                        : "https://api.openai.com/v1";
                }
            }
            renderList();
        });

        const setStatus = (text: string) => {
            statusText = text;
            // renderMain() 会重建表单,这里每次重新取节点,避免写到已脱离文档的旧元素
            const current = mainEl.querySelector("#syfe-mm-status") as HTMLElement | null;
            if (current) current.textContent = text;
        };

        const updateCounts = () => {
            const countEl = mainEl.querySelector("#syfe-mm-model-count") as HTMLElement | null;
            if (countEl) countEl.textContent = String(p.enabledModels.length);
            const testEl = mainEl.querySelector("#syfe-mm-test") as HTMLButtonElement | null;
            if (testEl) testEl.textContent = `批量测试${p.enabledModels.length ? ` (${p.enabledModels.length})` : ""}`;
            renderList();
        };

        // 勾选启用
        mainEl.querySelectorAll<HTMLInputElement>("[data-model-enable]").forEach(cb => {
            cb.addEventListener("change", () => {
                const model = cb.dataset.modelEnable || "";
                if (!model) return;
                if (cb.checked) {
                    if (!p.enabledModels.includes(model)) p.enabledModels.push(model);
                } else {
                    p.enabledModels = p.enabledModels.filter(x => x !== model);
                    // 保留识图标记,重新启用时不用再勾一次
                }
                const row = cb.closest<HTMLElement>(".syfe-mm__model-row");
                row?.classList.toggle("syfe-mm__model-row--off", !cb.checked);
                const vision = row?.querySelector<HTMLInputElement>("[data-model-vision]");
                if (vision) vision.disabled = !cb.checked;
                if (!cb.checked && selectedModel === model) selectedModel = p.enabledModels[0] || "";
                updateCounts();
            });
        });

        // 勾选识图(勾选时自动启用该模型)
        mainEl.querySelectorAll<HTMLInputElement>("[data-model-vision]").forEach(cb => {
            cb.addEventListener("change", () => {
                const model = cb.dataset.modelVision || "";
                if (!model) return;
                if (cb.checked) {
                    if (!p.enabledModels.includes(model)) p.enabledModels.push(model);
                    if (!p.visionModels.includes(model)) p.visionModels.push(model);
                    const enable = cb.closest<HTMLElement>(".syfe-mm__model-row")?.querySelector<HTMLInputElement>("[data-model-enable]");
                    if (enable) enable.checked = true;
                    cb.closest<HTMLElement>(".syfe-mm__model-row")?.classList.remove("syfe-mm__model-row--off");
                } else {
                    p.visionModels = p.visionModels.filter(x => x !== model);
                }
                updateCounts();
            });
        });

        // 点选行,作为「设为默认」的目标
        mainEl.querySelectorAll<HTMLElement>("[data-model-row]").forEach(row => {
            row.addEventListener("click", e => {
                if ((e.target as HTMLElement).closest("input,label,button")) return;
                selectedModel = row.dataset.modelRow || "";
                mainEl.querySelectorAll(".syfe-mm__model-row").forEach(x => x.classList.toggle("syfe-mm__model-row--active", x === row));
            });
        });

        // 单模型提示词
        mainEl.querySelectorAll<HTMLButtonElement>("[data-model-prompt]").forEach(btn => {
            btn.addEventListener("click", e => {
                e.preventDefault();
                e.stopPropagation();
                const model = btn.dataset.modelPrompt || "";
                if (!model) return;
                openPromptDialog(p, model);
            });
        });

        // 筛选
        const filterEl = mainEl.querySelector("#syfe-mm-filter") as HTMLInputElement | null;
        filterEl?.addEventListener("input", () => {
            const q = filterEl.value.trim().toLowerCase();
            mainEl.querySelectorAll<HTMLElement>("[data-model-row]").forEach(row => {
                row.style.display = !q || (row.dataset.name || "").includes(q) ? "" : "none";
            });
        });

        mainEl.querySelector("#syfe-mm-cli-verify")?.addEventListener("click", async () => {
            if (!commitForm(false)) return;
            const snapshot = currentProvider();
            if (!snapshot || !isCliProtocol(snapshot.protocol)) return;
            const btn = mainEl.querySelector("#syfe-mm-cli-verify") as HTMLButtonElement | null;
            if (btn) btn.disabled = true;
            setStatus("检测 CLI 安装与登录状态中…");
            try {
                const result = await verifyCliProvider(snapshot.protocol, snapshot.cliPath || undefined);
                if (result.ok) {
                    snapshot.verified = true;
                    setStatus(`${PROTOCOL_LABELS[snapshot.protocol]} 可用：${result.note}`);
                } else {
                    snapshot.verified = false;
                    setStatus(`检测失败（${result.stage === "version" ? "未安装" : "未登录/调用失败"}）：${result.note}`);
                }
            } catch (e) {
                setStatus(`检测失败：${(e as Error)?.message || e}`);
            } finally {
                if (btn) btn.disabled = false;
            }
        });

        mainEl.querySelector("#syfe-mm-pull")!.addEventListener("click", async () => {
            if (!commitForm(true)) {
                setStatus(statusText);
                return;
            }
            if (!commitProxyInputs(true)) return;
            const snapshot = currentProvider();
            if (!snapshot) return;
            const btn = mainEl.querySelector("#syfe-mm-pull") as HTMLButtonElement;
            btn.disabled = true;
            setStatus("拉取模型目录中…");
            setProxyStatus(state.proxyUrl ? (state.proxyBypass ? `代理 ${state.proxyUrl} · 排除 ${state.proxyBypass}` : `经代理 ${state.proxyUrl}`) : "直连（未配置代理）");
            try {
                const list = await fetchProviderModels(snapshot, {
                    proxyUrl: state.proxyUrl,
                    proxyBypass: state.proxyBypass,
                    proxyCaPath: state.proxyCaPath,
                    proxyClientCertPath: state.proxyClientCertPath,
                    proxyClientKeyPath: state.proxyClientKeyPath,
                });
                snapshot.availableModels = list;
                snapshot.verified = true;
                renderMain();
                setStatus(`拉到 ${list.length} 个模型，勾选需要的模型后保存`);
                renderList();
            } catch (e) {
                setStatus(`拉取失败：${(e as Error)?.message || e}`);
            } finally {
                btn.disabled = false;
            }
        });

        mainEl.querySelector("#syfe-mm-select-all")!.addEventListener("click", () => {
            if (!commitForm(false)) return;
            p.enabledModels = catalogModels(p);
            renderMain();
            setStatus("已全选，保存后生效");
            renderList();
        });
        mainEl.querySelector("#syfe-mm-select-none")!.addEventListener("click", () => {
            if (!commitForm(false)) return;
            p.enabledModels = [];
            selectedModel = "";
            renderMain();
            setStatus("已全不选，保存后生效");
            renderList();
        });

        mainEl.querySelector("#syfe-mm-test")!.addEventListener("click", async () => {
            if (!commitForm(false) || testing) return;
            if (!commitProxyInputs(true)) return;
            const models = [...p.enabledModels];
            if (!models.length) {
                setStatus("先勾选要测试的模型");
                return;
            }
            testing = true;
            const btn = mainEl.querySelector("#syfe-mm-test") as HTMLButtonElement;
            btn.disabled = true;
            for (const model of models) {
                statuses.set(keyOf(p.id, model), {kind: "pending", note: "测试中…"});
                updateRowStatus(p, model);
            }
            setStatus(`批量测试 ${models.length} 个模型…`);
            let ok = 0;
            for (const model of models) {
                const result = await testModel(p, model, {
                    proxyUrl: state.proxyUrl,
                    proxyBypass: state.proxyBypass,
                    proxyCaPath: state.proxyCaPath,
                    proxyClientCertPath: state.proxyClientCertPath,
                    proxyClientKeyPath: state.proxyClientKeyPath,
                });
                if (result.ok) ok++;
                statuses.set(keyOf(p.id, model), {
                    kind: result.ok ? "ok" : "fail",
                    note: result.ok ? `通过 ${result.latencyMs}ms` : result.note,
                });
                updateRowStatus(p, model);
            }
            testing = false;
            btn.disabled = false;
            setStatus(`测试完成：${ok}/${models.length} 通过`);
        });

        const addManual = () => {
            if (!commitForm(false)) return;
            const input = mainEl.querySelector("#syfe-mm-manual") as HTMLInputElement | null;
            const model = input?.value.trim() || "";
            if (!model) return;
            p.manualModels = Array.from(new Set([...p.manualModels, model]));
            if (!p.enabledModels.includes(model)) p.enabledModels.push(model);
            selectedModel = model;
            renderMain();
            setStatus(`已添加 ${model}，保存后生效`);
            renderList();
        };
        mainEl.querySelector("#syfe-mm-manual-add")!.addEventListener("click", addManual);
        (mainEl.querySelector("#syfe-mm-manual") as HTMLInputElement | null)?.addEventListener("keydown", e => {
            if (e.key === "Enter" && !e.isComposing) {
                e.preventDefault();
                addManual();
            }
        });

        mainEl.querySelector("#syfe-mm-default-chat")!.addEventListener("click", () => {
            if (!commitForm(false)) return;
            const model = p.enabledModels.includes(selectedModel) ? selectedModel : "";
            if (!model) {
                setStatus("先选中一个已勾选的模型");
                return;
            }
            state.chat = {providerId: p.id, model};
            setStatus(`已设为默认对话：${model}`);
            void persist("已设为默认对话模型").then(render);
        });
        mainEl.querySelector("#syfe-mm-default-vision")!.addEventListener("click", () => {
            if (!commitForm(false)) return;
            const model = p.enabledModels.includes(selectedModel) && p.visionModels.includes(selectedModel)
                ? selectedModel
                : "";
            if (!model) {
                setStatus("先选中一个已勾选且勾了「识图」的模型");
                return;
            }
            state.vision = {providerId: p.id, model};
            setStatus(`已设为默认识图：${model}`);
            void persist("已设为默认识图模型").then(render);
        });

        mainEl.querySelector("#syfe-mm-delete")!.addEventListener("click", () => {
            const p2 = currentProvider();
            if (!p2) return;
            confirm("删除 Provider", `确定删除「${p2.name || p2.baseUrl}」及其下所有模型选择吗?`, () => {
                state.providers = state.providers.filter(x => x.id !== p2.id);
                if (state.chat?.providerId === p2.id) state.chat = null;
                if (state.vision?.providerId === p2.id) state.vision = null;
                selectedProviderId = state.providers[0]?.id || "";
                selectedModel = "";
                statusText = "";
                statuses.clear();
                void persist("已删除 Provider").then(render);
            }, () => {});
        });

        const openAs = async (kind: "tab" | "window") => {
            if (!commitForm(true)) {
                setStatus(statusText);
                return;
            }
            if (!await persist()) return;
            if (kind === "tab") await openModelManagerTab(plugin);
            else await openModelManagerWindow(plugin);
            dialog.destroy();
        };
        mainEl.querySelector("#syfe-mm-tab")?.addEventListener("click", () => void openAs("tab"));
        mainEl.querySelector("#syfe-mm-window")?.addEventListener("click", () => void openAs("window"));

        mainEl.querySelector("#syfe-mm-save")!.addEventListener("click", () => {
            if (!commitForm(true)) {
                setStatus(statusText);
                return;
            }
            if (!commitProxyInputs(true)) return;
            void persist("模型配置已保存").then(() => {
                render();
                const st = mainEl.querySelector("#syfe-mm-status") as HTMLElement | null;
                if (st) st.textContent = "已保存";
            });
        });
    };

    const render = () => {
        renderList();
        renderMain();
    };

    dialog.element.querySelector("#syfe-mm-proxy-save")?.addEventListener("click", () => {
        if (!commitProxyInputs(true)) return;
        const note = state.proxyUrl ? `代理已保存：${state.proxyUrl}` : "已关闭代理，恢复直连";
        void persist(note).then(ok => {
            if (ok) {
                const tlsNote = state.proxyCaPath || state.proxyClientCertPath ? " · 自定义 TLS" : "";
                setProxyStatus(state.proxyUrl ? (state.proxyBypass ? `已保存 · 代理 ${state.proxyUrl}（排除 ${state.proxyBypass}）${tlsNote}` : `已保存 · 经代理 ${state.proxyUrl}${tlsNote}`) : "已保存 · 直连");
            }
        });
    });

    dialog.element.querySelector("#syfe-mm-add")!.addEventListener("click", () => {
        // 已有选中项时先收集未保存的编辑;列表为空时 current() 为 null,不能因此拦住新增
        if (selectedProviderId && !commitForm(false)) return;
        const p = createProvider();
        state.providers.push(p);
        selectedProviderId = p.id;
        selectedModel = "";
        statusText = "";
        render();
        (mainEl.querySelector("#syfe-mm-name") as HTMLInputElement | null)?.focus();
    });

    render();
}
