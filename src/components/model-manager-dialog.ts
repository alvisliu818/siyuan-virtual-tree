// AI 模型管理对话框:管理多份模型配置,指定默认对话 / 默认识图。
// 数据在 api/model-hub.ts(ai-models.json),AI 对话与 AI 识图都从这里取配置。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    chatProfile,
    createProfile,
    fetchProfileModels,
    loadModelHub,
    profileById,
    saveModelHub,
    testProfile,
    visionProfile,
    type ModelHubState,
    type ModelProfile,
} from "../api/model-hub";

function escapeHTML(s: string): string {
    return String(s || "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export async function openModelManagerDialog(plugin: Plugin, onSaved?: () => void): Promise<void> {
    let state: ModelHubState = await loadModelHub(plugin);
    let selectedId = state.chatId || state.profiles[0]?.id || "";
    let models: string[] = [];

    const dialog = new Dialog({
        title: "AI 模型管理",
        content: `<div class="b3-dialog__content syfe-mm">
            <div class="syfe-mm__side">
                <div class="syfe-mm__side-head">
                    <span>模型配置</span>
                    <button class="b3-button b3-button--text" id="syfe-mm-add">新增</button>
                </div>
                <div class="syfe-mm__list" id="syfe-mm-list"></div>
                <div class="syfe-mm__hint">「对话」「识图」标记表示当前默认项；识图只列出勾选「支持识图」的配置。</div>
            </div>
            <div class="syfe-mm__main" id="syfe-mm-main"></div>
        </div>`,
        width: "880px",
        height: "640px",
    });

    const listEl = dialog.element.querySelector("#syfe-mm-list") as HTMLElement;
    const mainEl = dialog.element.querySelector("#syfe-mm-main") as HTMLElement;

    const badge = (kind: "chat" | "vision") =>
        `<span class="syfe-mm__badge syfe-mm__badge--${kind}">${kind === "chat" ? "对话" : "识图"}</span>`;

    const renderList = () => {
        if (!state.profiles.length) {
            listEl.innerHTML = `<div class="syfe-mm__empty">还没有模型配置</div>`;
            return;
        }
        listEl.innerHTML = state.profiles.map(p => {
            const marks = `${state.chatId === p.id ? badge("chat") : ""}${state.visionId === p.id ? badge("vision") : ""}`;
            return `<div class="syfe-mm__item${p.id === selectedId ? " syfe-mm__item--active" : ""}" data-id="${escapeHTML(p.id)}">
                <div class="syfe-mm__item-name">${escapeHTML(p.name || p.model || "未命名")}${marks}</div>
                <div class="syfe-mm__item-sub">${escapeHTML(p.model || "未填写模型")} · ${escapeHTML(p.baseUrl || "未填写地址")}</div>
            </div>`;
        }).join("");
        listEl.querySelectorAll<HTMLElement>(".syfe-mm__item").forEach(el => {
            el.addEventListener("click", () => {
                if (el.dataset.id === selectedId) return;
                if (!commitForm(false)) return;
                selectedId = el.dataset.id || "";
                models = [];
                render();
            });
        });
    };

    const current = (): ModelProfile | null => profileById(state, selectedId);

    // 把表单写回内存;strict=true 时校验必填
    const commitForm = (strict: boolean): boolean => {
        const p = current();
        if (!p) return false;
        const name = (mainEl.querySelector("#syfe-mm-name") as HTMLInputElement)?.value.trim() ?? "";
        const baseUrl = (mainEl.querySelector("#syfe-mm-base") as HTMLInputElement)?.value.trim() ?? "";
        const apiKey = (mainEl.querySelector("#syfe-mm-key") as HTMLInputElement)?.value ?? "";
        const model = (mainEl.querySelector("#syfe-mm-model") as HTMLInputElement)?.value.trim() ?? "";
        const systemPrompt = (mainEl.querySelector("#syfe-mm-system") as HTMLTextAreaElement)?.value ?? "";
        const vision = !!(mainEl.querySelector("#syfe-mm-vision") as HTMLInputElement)?.checked;
        if (strict && (!baseUrl || !model)) {
            const status = mainEl.querySelector("#syfe-mm-status") as HTMLElement | null;
            if (status) status.textContent = "API 地址和模型不能为空";
            return false;
        }
        p.name = name || model || "未命名";
        p.baseUrl = baseUrl;
        p.apiKey = apiKey;
        p.model = model;
        p.systemPrompt = systemPrompt;
        p.vision = vision;
        return true;
    };

    const persist = async (note?: string) => {
        try {
            // 保存前兜底:默认对话/识图指向仍存在的配置,避免落盘出现空 id
            if (!profileById(state, state.chatId)) state.chatId = state.profiles[0]?.id || "";
            const visionList = state.profiles.filter(p => p.vision);
            if (!visionList.some(p => p.id === state.visionId)) {
                state.visionId = visionList[0]?.id || state.profiles[0]?.id || "";
            }
            await saveModelHub(plugin, state);
            if (note) showMessage(note, 1600, "info");
            onSaved?.();
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    };

    const renderMain = () => {
        const p = current();
        if (!p) {
            mainEl.innerHTML = `<div class="syfe-mm__empty">左侧「新增」一份模型配置，填写 API 地址、Key 和模型名。</div>`;
            return;
        }
        mainEl.innerHTML = `
            <div class="syfe-mm__form">
                <label class="syfe-mm__field">名称<input class="b3-text-field fn__block" id="syfe-mm-name" value="${escapeHTML(p.name)}" placeholder="例如:GPT-4o / 本地视觉模型" /></label>
                <label class="syfe-mm__field">API 地址<input class="b3-text-field fn__block" id="syfe-mm-base" value="${escapeHTML(p.baseUrl)}" placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1" /></label>
                <label class="syfe-mm__field">API Key<input class="b3-text-field fn__block" id="syfe-mm-key" type="password" value="${escapeHTML(p.apiKey)}" placeholder="本地模型可留空" /></label>
                <label class="syfe-mm__field">模型<input class="b3-text-field fn__block" id="syfe-mm-model" list="syfe-mm-models" value="${escapeHTML(p.model)}" placeholder="手动填写,或点「拉取模型」" />
                    <datalist id="syfe-mm-models">${models.map(m => `<option value="${escapeHTML(m)}"></option>`).join("")}</datalist>
                </label>
                <label class="syfe-mm__check"><input type="checkbox" id="syfe-mm-vision" ${p.vision ? "checked" : ""} /> 支持识图(视觉模型)</label>
                <label class="syfe-mm__field">系统提示词<textarea class="b3-text-field fn__block" id="syfe-mm-system" rows="4">${escapeHTML(p.systemPrompt)}</textarea></label>
                <div class="syfe-mm__actions">
                    <button class="b3-button b3-button--outline" id="syfe-mm-pull">拉取模型</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-test">测试连接</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-default-chat">设为默认对话</button>
                    <button class="b3-button b3-button--outline" id="syfe-mm-default-vision">设为默认识图</button>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--text" id="syfe-mm-delete">删除</button>
                    <button class="b3-button" id="syfe-mm-save">保存</button>
                </div>
                <div class="syfe-mm__status" id="syfe-mm-status"></div>
                <div class="syfe-mm__hint">对话/识图共用 OpenAI 兼容接口；Key 只保存在本机插件数据里，不会上传到其它地方。</div>
            </div>`;
        const statusEl = mainEl.querySelector("#syfe-mm-status") as HTMLElement;
        const pull = async (forTest: boolean) => {
            if (!commitForm(false)) return;
            const snapshot = current();
            if (!snapshot || !snapshot.baseUrl) {
                statusEl.textContent = "请先填写 API 地址";
                return;
            }
            statusEl.textContent = forTest ? "测试中…" : "拉取中…";
            try {
                if (forTest) {
                    const r = await testProfile(snapshot);
                    models = r.models;
                    statusEl.textContent = r.note;
                } else {
                    models = await fetchProfileModels(snapshot);
                    statusEl.textContent = `拉到 ${models.length} 个模型,已填入候选`;
                }
                renderMain();
                const st = mainEl.querySelector("#syfe-mm-status") as HTMLElement;
                if (st) st.textContent = forTest ? "测试完成" : `拉到 ${models.length} 个模型`;
            } catch (e) {
                statusEl.textContent = `失败：${(e as Error)?.message || e}`;
            }
        };
        mainEl.querySelector("#syfe-mm-pull")!.addEventListener("click", () => void pull(false));
        mainEl.querySelector("#syfe-mm-test")!.addEventListener("click", () => void pull(true));
        mainEl.querySelector("#syfe-mm-save")!.addEventListener("click", () => {
            if (!commitForm(true)) return;
            void persist("模型配置已保存").then(() => {
                renderList();
                renderMain();
                const st = mainEl.querySelector("#syfe-mm-status") as HTMLElement;
                if (st) st.textContent = "已保存";
            });
        });
        mainEl.querySelector("#syfe-mm-default-chat")!.addEventListener("click", () => {
            if (!commitForm(true)) return;
            state.chatId = selectedId;
            void persist("已设为默认对话模型").then(render);
        });
        mainEl.querySelector("#syfe-mm-default-vision")!.addEventListener("click", () => {
            if (!commitForm(false)) return;
            state.visionId = selectedId;
            void persist("已设为默认识图模型").then(render);
        });
        mainEl.querySelector("#syfe-mm-delete")!.addEventListener("click", () => {
            const p2 = current();
            if (!p2) return;
            confirm("删除模型配置", `确定删除「${p2.name || p2.model}」吗?`, () => {
                state.profiles = state.profiles.filter(x => x.id !== p2.id);
                if (state.chatId === p2.id) state.chatId = state.profiles[0]?.id || "";
                if (state.visionId === p2.id) state.visionId = state.profiles.find(x => x.vision)?.id || state.profiles[0]?.id || "";
                selectedId = state.profiles[0]?.id || "";
                models = [];
                void persist("已删除模型配置").then(render);
            }, () => {});
        });
    };

    const render = () => {
        renderList();
        renderMain();
    };

    dialog.element.querySelector("#syfe-mm-add")!.addEventListener("click", () => {
        // 已有选中项时先收集未保存的编辑;列表为空时 current() 为 null,不能因此拦住新增
        if (selectedId && !commitForm(false)) return;
        const p = createProfile();
        state.profiles.push(p);
        selectedId = p.id;
        models = [];
        render();
        (mainEl.querySelector("#syfe-mm-name") as HTMLInputElement | null)?.focus();
    });

    render();
}

// 供 AI 对话 / 识图对话框使用:当前默认配置为空时给出统一提示
export function aiConfigHint(state: ModelHubState): string {
    if (!state.profiles.length) return "还没有模型配置,请先打开「AI 模型管理」新增一份";
    const chat = chatProfile(state);
    const vision = visionProfile(state);
    return `对话:${chat?.name || "未配置"}${vision ? ` · 识图:${vision.name}` : " · 未配置识图模型"}`;
}
