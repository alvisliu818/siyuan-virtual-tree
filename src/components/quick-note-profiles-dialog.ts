// 快速口述 AI 润色档案管理对话框（名称 + 整理要求提示词）。
import {Dialog, showMessage} from "siyuan";
import {
    DEFAULT_QUICKNOTE_REWRITE_PROMPT,
    deleteQuickNoteProfile,
    normalizeQuickNoteConfig,
    saveQuickNoteConfig,
    selectQuickNoteProfile,
    setQuickNoteProfileSource,
    upsertQuickNoteProfile,
    type QuickNoteConfig,
} from "../utils/audio-quicknote";
import {normalizeProfileSourcePath, readProfileNoteBody} from "../utils/audio-profile-notes";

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
    let editorToken = 0;

    const dialog = new Dialog({
        title: "快速口述润色档案",
        content: `<div class="b3-dialog__content syfe-quicknote-profiles">
            <div class="syfe-quicknote-profiles__hint">档案由「名称」和「整理要求」组成。快速口述转写完成后，会用默认 AI 对话模型按所选档案的要求整理文字；不选档案则直接插入原转写。整理要求可手填，也可绑定到一篇 .md 笔记（每次润色前读取笔记正文并忽略 frontmatter）。</div>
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
                <label class="syfe-quicknote-profiles__label">纯文本整理要求（提示词）
                    <textarea class="b3-text-field" id="syfe-qnp-prompt" rows="7" maxlength="4000" placeholder="例如：整理为要点清单，保留所有数字和决定事项"></textarea>
                </label>
            </div>
            <div class="syfe-quicknote-profiles__row">
                <label class="syfe-quicknote-profiles__label">来源笔记（可选）
                    <input class="b3-text-field" id="syfe-qnp-source" type="text" placeholder="留空为手填正文；或填 .md 笔记路径，正文读取自笔记并忽略 frontmatter">
                </label>
                <button class="b3-button b3-button--outline" id="syfe-qnp-source-read" title="读取上方来源笔记正文到提示词框（保存后生效）">从笔记读取</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-source-open">打开笔记</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-source-clear">清除来源</button>
            </div>
            <div class="syfe-orphan__status" id="syfe-qnp-status"></div>
            <div class="syfe-quicknote-profiles__actions">
                <button class="b3-button" id="syfe-qnp-save">保存档案</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-delete" disabled>删除档案</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-default">填入默认要求</button>
                <button class="b3-button b3-button--outline" id="syfe-qnp-close">关闭</button>
            </div>
        </div>`,
        width: "660px",
        height: "640px",
    });
    const root = dialog.element as HTMLElement;
    const listSelect = root.querySelector<HTMLSelectElement>("#syfe-qnp-list")!;
    const nameInput = root.querySelector<HTMLInputElement>("#syfe-qnp-name")!;
    const promptInput = root.querySelector<HTMLTextAreaElement>("#syfe-qnp-prompt")!;
    const sourceInput = root.querySelector<HTMLInputElement>("#syfe-qnp-source")!;
    const sourceReadBtn = root.querySelector<HTMLButtonElement>("#syfe-qnp-source-read")!;
    const sourceOpenBtn = root.querySelector<HTMLButtonElement>("#syfe-qnp-source-open")!;
    const sourceClearBtn = root.querySelector<HTMLButtonElement>("#syfe-qnp-source-clear")!;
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

    const updateSourceUi = () => {
        const path = normalizeProfileSourcePath(sourceInput.value);
        const hasSource = !!sourceInput.value.trim();
        promptInput.disabled = hasSource;
        sourceReadBtn.disabled = !hasSource;
        sourceOpenBtn.disabled = !path;
        sourceClearBtn.disabled = !hasSource;
        promptInput.title = hasSource ? "已绑定来源笔记，正文来自笔记；清除来源后可手动编辑" : "";
    };

    const loadEditor = (id: string) => {
        editingId = id;
        const token = ++editorToken;
        const profile = config.profiles.find(p => p.id === id);
        nameInput.value = profile?.name || "";
        promptInput.value = profile?.prompt || "";
        sourceInput.value = profile?.sourcePath || "";
        updateSourceUi();
        resetDeleteConfirm();
        useBtn.disabled = !profile || profile.id === config.selectedProfileId;
        deleteBtn.disabled = !profile;
        statusEl.textContent = profile
            ? (profile.sourcePath
                ? `已绑定来源笔记 ${profile.sourcePath}；每次润色前读取笔记正文（忽略 frontmatter）`
                : (profile.id === config.selectedProfileId ? "当前档案会在快速口述完成后自动润色" : "可点击「设为当前」在快速口述中使用"))
            : "填写名称与整理要求后点击「保存档案」";
        if (profile?.sourcePath) {
            void readProfileNoteBody(profile.sourcePath).then(body => {
                if (token !== editorToken) return;
                promptInput.value = body.trim();
                statusEl.textContent = `已从来源笔记读取正文：${profile.sourcePath}`;
            }).catch(() => {
                if (token !== editorToken) return;
                statusEl.textContent = `无法读取来源笔记，暂用上次正文：${profile.sourcePath}`;
            });
        }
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
    sourceInput.addEventListener("input", updateSourceUi);
    sourceInput.addEventListener("change", () => {
        const raw = sourceInput.value.trim();
        if (raw && !normalizeProfileSourcePath(raw)) {
            statusEl.textContent = "来源必须是 .md 笔记路径";
            sourceInput.value = "";
            updateSourceUi();
            return;
        }
        if (raw) {
            sourceInput.value = normalizeProfileSourcePath(raw);
            updateSourceUi();
            if (editingId) {
                const result = setQuickNoteProfileSource(config, editingId, sourceInput.value);
                if (result.ok) emitChange(result.config);
            }
        }
        updateSourceUi();
    });
    sourceReadBtn.addEventListener("click", async () => {
        const path = normalizeProfileSourcePath(sourceInput.value);
        if (!path) {
            statusEl.textContent = "请先填写有效的 .md 来源笔记路径";
            return;
        }
        try {
            const body = await readProfileNoteBody(path);
            promptInput.value = body.trim();
            statusEl.textContent = `已从来源笔记读取正文：${path}（保存后生效）`;
        } catch (e: any) {
            statusEl.textContent = `读取来源笔记失败：${e?.message || e}`;
        }
    });
    sourceOpenBtn.addEventListener("click", () => {
        const path = normalizeProfileSourcePath(sourceInput.value);
        if (!path) return;
        try {
            (plugin as any).openMarkdown?.(path, "live");
        } catch (e: any) {
            statusEl.textContent = `打开笔记失败：${e?.message || e}`;
        }
    });
    sourceClearBtn.addEventListener("click", () => {
        sourceInput.value = "";
        if (editingId) {
            const result = setQuickNoteProfileSource(config, editingId, "");
            if (result.ok) emitChange(result.config);
        }
        updateSourceUi();
        statusEl.textContent = "已清除来源笔记，正文改为手填（不会删除原笔记）";
    });
    saveBtn.addEventListener("click", async () => {
        try {
            const rawSource = sourceInput.value.trim();
            const sourcePath = rawSource ? normalizeProfileSourcePath(rawSource) : "";
            if (rawSource && !sourcePath) throw new Error("来源必须是 .md 笔记路径");
            let prompt = promptInput.value;
            if (sourcePath) {
                try {
                    const body = await readProfileNoteBody(sourcePath);
                    prompt = body.trim();
                    promptInput.value = prompt;
                } catch {
                    // 保留上次缓存正文保存
                }
            }
            const result = upsertQuickNoteProfile(config, {
                id: editingId || undefined,
                name: nameInput.value,
                prompt,
                sourcePath: sourcePath || (rawSource ? "" : undefined),
            });
            emitChange(result.config);
            renderList(result.profileId);
            loadEditor(result.profileId);
            statusEl.textContent = sourcePath ? `已保存润色档案（正文来自笔记 ${sourcePath}）` : "已保存润色档案";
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