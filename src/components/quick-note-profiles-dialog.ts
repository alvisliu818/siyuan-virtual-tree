// 快速口述 AI 润色档案管理对话框（名称 + 整理要求提示词）。
import {Dialog, showMessage} from "siyuan";
import {
    DEFAULT_QUICKNOTE_REWRITE_PROMPT,
    deleteQuickNoteProfile,
    normalizeQuickNoteConfig,
    saveQuickNoteConfig,
    selectQuickNoteProfile,
    upsertQuickNoteProfile,
    type QuickNoteConfig,
} from "../utils/audio-quicknote";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface QuickNoteProfilesDialogOptions {
    getConfig: () => QuickNoteConfig;
    onChange?: (config: QuickNoteConfig) => void;
}

export function openQuickNoteProfilesDialog(plugin: any, options: QuickNoteProfilesDialogOptions): Dialog {
    let config = normalizeQuickNoteConfig(options.getConfig());
    let editingId = config.selectedProfileId || "";
    let deleteArmed = false;

    const dialog = new Dialog({
        title: "快速口述润色档案",
        content: `<div class="b3-dialog__content syfe-quicknote-profiles">
            <div class="syfe-quicknote-profiles__hint">档案由「名称」和「整理要求」组成。快速口述转写完成后，会用默认 AI 对话模型按所选档案的要求整理文字；不选档案则直接插入原转写。</div>
            <div class="syfe-quicknote-profiles__row">
                <label class="syfe-quicknote-profiles__label">档案
                    <select class="b3-select" id="syfe-qnp-list"></select>
                </label>
                <button class="b3-button b3-button--outline" id="syfe-qnp-new">新建档案</button>
                <button class="b3-button b3-button--text" id="syfe-qnp-use" title="设为快速口述当前使用的润色档案">设为当前</button>
            </div>
            <div class="syfe-quicknote-profiles__row">
                <label class="syfe-quicknote-profiles__label">名称
                    <input class="b3-text-field" id="syfe-qnp-name" type="text" maxlength="60" placeholder="例如：会议纪要 / 简洁摘要">
                </label>
            </div>
            <div class="syfe-quicknote-profiles__row syfe-quicknote-profiles__row--column">
                <label class="syfe-quicknote-profiles__label">整理要求（提示词）
                    <textarea class="b3-text-field" id="syfe-qnp-prompt" rows="7" maxlength="4000" placeholder="例如：整理为要点清单，保留所有数字和决定事项"></textarea>
                </label>
            </div>
            <div class="syfe-orphan__status" id="syfe-qnp-status"></div>
            <div class="syfe-quicknote-profiles__actions">
                <button class="b3-button" id="syfe-qnp-save">保存档案</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-delete" disabled>删除档案</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-default">填入默认要求</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-close">关闭</button>
            </div>
        </div>`,
        width: "620px",
        height: "560px",
    });
    const root = dialog.element as HTMLElement;
    const listSelect = root.querySelector<HTMLSelectElement>("#syfe-qnp-list")!;
    const nameInput = root.querySelector<HTMLInputElement>("#syfe-qnp-name")!;
    const promptInput = root.querySelector<HTMLTextAreaElement>("#syfe-qnp-prompt")!;
    const statusEl = root.querySelector<HTMLElement>("#syfe-qnp-status")!;
    const saveBtn = root.querySelector<HTMLButtonElement>("#syfe-qnp-save")!;
    const deleteBtn = root.querySelector<HTMLButtonElement>("#syfe-qnp-delete")!;
    const useBtn = root.querySelector<HTMLButtonElement>("#syfe-qnp-use")!;

    const emitChange = (next: QuickNoteConfig) => {
        config = normalizeQuickNoteConfig(next);
        options.onChange?.(config);
        void saveQuickNoteConfig(plugin, config).catch(e => {
            statusEl.textContent = `保存配置失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 3000, "error");
        });
    };

    const resetDeleteConfirm = () => {
        deleteArmed = false;
        deleteBtn.textContent = "删除档案";
    };

    const renderList = (preferredId?: string) => {
        const current = preferredId !== undefined ? preferredId : editingId;
        const optionsHtml = [`<option value="">＋ 新建档案（未保存）</option>`]
            .concat(config.profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.id === config.selectedProfileId ? "（当前使用）" : ""}</option>`))
            .join("");
        listSelect.innerHTML = optionsHtml;
        listSelect.value = config.profiles.some(p => p.id === current) ? current : "";
        editingId = listSelect.value;
        useBtn.disabled = !editingId || editingId === config.selectedProfileId;
        deleteBtn.disabled = !editingId;
        resetDeleteConfirm();
    };

    const loadEditor = (id: string) => {
        editingId = id;
        const profile = config.profiles.find(p => p.id === id);
        nameInput.value = profile?.name || "";
        promptInput.value = profile?.prompt || "";
        resetDeleteConfirm();
        useBtn.disabled = !profile || profile.id === config.selectedProfileId;
        deleteBtn.disabled = !profile;
        statusEl.textContent = profile
            ? (profile.id === config.selectedProfileId ? "当前档案会在快速口述完成后自动润色" : "可点击「设为当前」在快速口述中使用")
            : "填写名称与整理要求后点击「保存档案」";
    };

    listSelect.addEventListener("change", () => {
        loadEditor(listSelect.value);
    });
    root.querySelector("#syfe-qnp-new")?.addEventListener("click", () => {
        listSelect.value = "";
        loadEditor("");
        nameInput.focus();
    });
    useBtn.addEventListener("click", () => {
        if (!editingId) return;
        emitChange(selectQuickNoteProfile(config, editingId));
        renderList(editingId);
        loadEditor(editingId);
        statusEl.textContent = "已设为当前润色档案";
        showMessage("已设为当前润色档案", 1800, "info");
    });
    saveBtn.addEventListener("click", () => {
        try {
            const result = upsertQuickNoteProfile(config, {
                id: editingId || undefined,
                name: nameInput.value,
                prompt: promptInput.value,
            });
            emitChange(result.config);
            renderList(result.profileId);
            loadEditor(result.profileId);
            statusEl.textContent = "已保存润色档案";
            showMessage("已保存润色档案", 1800, "info");
        } catch (e: any) {
            statusEl.textContent = String(e?.message || e);
            showMessage(statusEl.textContent, 2600, "error");
        }
    });
    deleteBtn.addEventListener("click", () => {
        if (!editingId) return;
        if (!deleteArmed) {
            deleteArmed = true;
            deleteBtn.textContent = "再次点击确认删除";
            statusEl.textContent = "再次点击「确认删除」将删除该档案（快速口述会切回不润色）";
            return;
        }
        const removedId = editingId;
        const next = deleteQuickNoteProfile(config, removedId);
        emitChange(next);
        const nextId = next.selectedProfileId || next.profiles[0]?.id || "";
        renderList(nextId);
        loadEditor(nextId);
        statusEl.textContent = "已删除润色档案";
        showMessage("已删除润色档案", 1800, "info");
    });
    root.querySelector("#syfe-qnp-default")?.addEventListener("click", () => {
        promptInput.value = DEFAULT_QUICKNOTE_REWRITE_PROMPT;
        promptInput.focus();
        statusEl.textContent = "已填入默认整理要求（保存后生效）";
    });
    root.querySelector("#syfe-qnp-close")?.addEventListener("click", () => dialog.destroy());

    renderList(editingId);
    loadEditor(editingId);
    return dialog;
}