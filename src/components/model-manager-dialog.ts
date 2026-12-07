// AI 模型管理 v2:Provider(接口地址 + Key + 系统提示词)下挂多个模型。
// 对齐 llm-hub:拉取模型目录、批量勾选启用、按模型批量测试;
// 另加「支持识图」勾选与默认对话/识图设置。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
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

function hostOf(baseUrl: string): string {
    try {
        return new URL(baseUrl).host || baseUrl;
    } catch {
        return baseUrl;
    }
}

type TestState = {kind: "pending" | "ok" | "fail"; note: string};

export async function openModelManagerDialog(plugin: Plugin, onSaved?: () => void): Promise<void> {
    const state: ModelHubState = await loadModelHub(plugin);
    let selectedProviderId = state.chat?.providerId || state.providers[0]?.id || "";
    let selectedModel = state.chat?.model || "";
    let statusText = "";
    let testing = false;
    const statuses = new Map<string, TestState>();

    const dialog = new Dialog({
        title: "AI 模型管理",
        content: `<div class="b3-dialog__content syfe-mm">
            <div class="syfe-mm__side">
                <div class="syfe-mm__side-head">
                    <span>Provider</span>
                    <button class="b3-button b3-button--text" id="syfe-mm-add">新增</button>
                </div>
                <div class="syfe-mm__list" id="syfe-mm-list"></div>
                <div class="syfe-mm__hint">一个 Provider 下可挂多个模型；勾选启用的模型会出现在 AI 对话/识图里。识图只显示勾选了「识图」的模型。</div>
            </div>
            <div class="syfe-mm__main" id="syfe-mm-main"></div>
        </div>`,
        width: "980px",
        height: "700px",
    });

    const listEl = dialog.element.querySelector("#syfe-mm-list") as HTMLElement;
    const mainEl = dialog.element.querySelector("#syfe-mm-main") as HTMLElement;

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
                <div class="syfe-mm__item-sub">${p.enabledModels.length} 个模型 · ${escapeHTML(p.baseUrl || "未填写地址")}</div>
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
        if (strict && !baseUrl) {
            statusText = "API 地址不能为空";
            return false;
        }
        p.name = name || hostOf(baseUrl) || "Provider";
        p.baseUrl = baseUrl;
        p.apiKey = apiKey;
        p.systemPrompt = systemPrompt;
        p.enabled = enabled;
        return true;
    };

    const persist = async (note?: string) => {
        try {
            await saveModelHub(plugin, state);
            if (note) showMessage(note, 1600, "info");
            onSaved?.();
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 3000, "error");
        }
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
            const marks = `${state.chat?.providerId === p.id && state.chat.model === model ? badge("chat") : ""}${state.vision?.providerId === p.id && state.vision.model === model ? badge("vision") : ""}`;
            return `<div class="syfe-mm__model-row${active ? " syfe-mm__model-row--active" : ""}${enabled ? "" : " syfe-mm__model-row--off"}" data-model-row="${escapeHTML(model)}" data-name="${escapeHTML(model.toLowerCase())}">
                <input type="checkbox" class="syfe-mm__model-enable" data-model-enable="${escapeHTML(model)}" ${enabled ? "checked" : ""} title="启用该模型" />
                <span class="syfe-mm__model-name">${escapeHTML(model)}${marks}</span>
                <label class="syfe-mm__model-vision" title="只有视觉模型才应勾选">
                    <input type="checkbox" data-model-vision="${escapeHTML(model)}" ${vision ? "checked" : ""} ${enabled ? "" : "disabled"} /> 识图
                </label>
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
        mainEl.innerHTML = `
            <div class="syfe-mm__form">
                <label class="syfe-mm__field">Provider 名称<input class="b3-text-field fn__block" id="syfe-mm-name" value="${escapeHTML(p.name)}" placeholder="例如:OpenAI / Ollama / 公司网关" /></label>
                <label class="syfe-mm__field">API 地址<input class="b3-text-field fn__block" id="syfe-mm-base" value="${escapeHTML(p.baseUrl)}" placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1" /></label>
                <label class="syfe-mm__field">API Key<input class="b3-text-field fn__block" id="syfe-mm-key" type="password" value="${escapeHTML(p.apiKey)}" placeholder="本地模型可留空" /></label>
                <label class="syfe-mm__check"><input type="checkbox" id="syfe-mm-enabled" ${p.enabled ? "checked" : ""} /> 启用该 Provider</label>
                <label class="syfe-mm__field">系统提示词(该 Provider 下所有模型共用)<textarea class="b3-text-field fn__block" id="syfe-mm-system" rows="3">${escapeHTML(p.systemPrompt)}</textarea></label>

                <div class="syfe-mm__model-head">
                    <span>模型 <b id="syfe-mm-model-count">${enabledCount}</b>/${cat.length}</span>
                    <span class="fn__flex-1"></span>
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
                    <button class="b3-button b3-button--text" id="syfe-mm-delete">删除 Provider</button>
                    <button class="b3-button" id="syfe-mm-save">保存</button>
                </div>
                <div class="syfe-mm__status" id="syfe-mm-status">${escapeHTML(statusText)}</div>
                <div class="syfe-mm__hint">对话和识图共用 OpenAI 兼容接口；Key 只保存在本机插件数据里，不会上传到其它地方。当前对话：${escapeHTML(chatModel(state)?.model || "未配置")}${visionModel(state) ? ` · 识图：${escapeHTML(visionModel(state)!.model)}` : " · 未配置识图"}。</div>
            </div>`;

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

        // 筛选
        const filterEl = mainEl.querySelector("#syfe-mm-filter") as HTMLInputElement | null;
        filterEl?.addEventListener("input", () => {
            const q = filterEl.value.trim().toLowerCase();
            mainEl.querySelectorAll<HTMLElement>("[data-model-row]").forEach(row => {
                row.style.display = !q || (row.dataset.name || "").includes(q) ? "" : "none";
            });
        });

        mainEl.querySelector("#syfe-mm-pull")!.addEventListener("click", async () => {
            if (!commitForm(true)) {
                setStatus(statusText);
                return;
            }
            const snapshot = currentProvider();
            if (!snapshot) return;
            const btn = mainEl.querySelector("#syfe-mm-pull") as HTMLButtonElement;
            btn.disabled = true;
            setStatus("拉取模型目录中…");
            try {
                const list = await fetchProviderModels(snapshot);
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
                const result = await testModel(p, model);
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

        mainEl.querySelector("#syfe-mm-save")!.addEventListener("click", () => {
            if (!commitForm(true)) {
                setStatus(statusText);
                return;
            }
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
