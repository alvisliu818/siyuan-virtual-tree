// 转写 LLM 后处理提示词档案管理对话框（按 cleanup/summary/translate/custom 任务分组，支持 note-backed 来源）。
import {Dialog, showMessage} from "siyuan";
import {
    DEFAULT_AUDIO_POSTPROCESS_PROFILE_CONFIG,
    POSTPROCESS_PROMPT_TASKS,
    defaultPostProcessPrompt,
    deletePostProcessProfile,
    isPostProcessPromptTask,
    loadPostProcessProfileConfig,
    normalizePostProcessProfileConfig,
    postProcessPromptTaskLabel,
    savePostProcessProfileConfig,
    selectPostProcessProfile,
    setPostProcessProfileSource,
    upsertPostProcessProfile,
    type AudioPostProcessProfileConfig,
} from "../utils/audio-postprocess-profiles";
import {normalizeProfileSourcePath, readProfileNoteBody} from "../utils/audio-profile-notes";
import type {LlmPostProcessTask} from "../utils/audio-transcribe-postprocess";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface PostProcessProfilesDialogOptions {
    task?: LlmPostProcessTask;
    onChange?: (config: AudioPostProcessProfileConfig) => void;
}

export function openPostProcessProfilesDialog(plugin: any, options: PostProcessProfilesDialogOptions = {}): Dialog {
    let config: AudioPostProcessProfileConfig = {version: 1, profiles: [], selected: {}};
    let currentTask: LlmPostProcessTask = isPostProcessPromptTask(options.task) ? options.task : "cleanup";
    let editingId = "";
    let deleteArmed = false;
    let editorToken = 0;
    let loaded = false;

    const dialog = new Dialog({
        title: "LLM 后处理提示词档案",
        content: `<div class="b3-dialog__content syfe-postprocess-profiles">
            <div class="syfe-postprocess-profiles__hint">归档转写完成后的 LLM 后处理提示词（cleanup / summary / translate / custom 各自维护多个命名档案，可分别设为当前使用）。提示词可手填，也可绑定到一篇 .md 笔记（每次后处理前读取笔记正文并忽略 frontmatter；读取失败沿用上次缓存正文）。未选择档案时沿用转写设置中的手填提示词或内置默认。</div>
            <div class="syfe-postprocess-profiles__row">
                <label class="syfe-postprocess-profiles__label">任务
                    <select class="b3-select" id="syfe-ppp-task">
                        ${POSTPROCESS_PROMPT_TASKS.map(task => `<option value="${task}">${esc(postProcessPromptTaskLabel(task))}</option>`).join("")}
                    </select>
                </label>
                <label class="syfe-postprocess-profiles__label">档案
                    <select class="b3-select" id="syfe-ppp-list"></select>
                </label>
                <button class="b3-button b3-button--outline" id="syfe-ppp-new">新建档案</button>
                <button class="b3-button b3-button--text" id="syfe-ppp-use" title="设为该任务当前使用的提示词档案">设为当前</button>
            </div>
            <div class="syfe-postprocess-profiles__row">
                <label class="syfe-postprocess-profiles__label">名称
                    <input class="b3-text-field" id="syfe-ppp-name" type="text" maxlength="80" placeholder="例如：会议逐字整理 / 要点摘要 / 双语翻译">
                </label>
            </div>
            <div class="syfe-postprocess-profiles__row syfe-postprocess-profiles__row--column">
                <label class="syfe-postprocess-profiles__label">提示词正文
                    <textarea class="b3-text-field" id="syfe-ppp-prompt" rows="8" maxlength="12000"></textarea>
                </label>
            </div>
            <div class="syfe-postprocess-profiles__row">
                <label class="syfe-postprocess-profiles__label">来源笔记（可选）
                    <input class="b3-text-field" id="syfe-ppp-source" type="text" placeholder="留空为手填正文；或填 .md 笔记路径，正文读取自笔记并忽略 frontmatter">
                </label>
                <button class="b3-button b3-button--outline" id="syfe-ppp-source-read" title="读取上方来源笔记正文到提示词框（保存后生效）">从笔记读取</button>
                <button class="b3-button b3-button--outline" id="syfe-ppp-source-open">打开笔记</button>
                <button class="b3-button b3-button--outline" id="syfe-ppp-source-clear">清除来源</button>
            </div>
            <div class="syfe-orphan__status" id="syfe-ppp-status">正在加载档案…</div>
            <div class="syfe-postprocess-profiles__actions">
                <button class="b3-button" id="syfe-ppp-save">保存档案</button>
                <button class="b3-button b3-button--outline" id="syfe-ppp-delete" disabled>删除档案</button>
                <button class="b3-button b3-button--outline" id="syfe-ppp-default">填入默认提示词</button>
                <button class="b3-button b3-button--outline" id="syfe-ppp-close">关闭</button>
            </div>
        </div>`,
        width: "720px",
        height: "720px",
    });
    const root = dialog.element as HTMLElement;
    const taskSelect = root.querySelector<HTMLSelectElement>("#syfe-ppp-task")!;
    const listSelect = root.querySelector<HTMLSelectElement>("#syfe-ppp-list")!;
    const nameInput = root.querySelector<HTMLInputElement>("#syfe-ppp-name")!;
    const promptInput = root.querySelector<HTMLTextAreaElement>("#syfe-ppp-prompt")!;
    const sourceInput = root.querySelector<HTMLInputElement>("#syfe-ppp-source")!;
    const sourceReadBtn = root.querySelector<HTMLButtonElement>("#syfe-ppp-source-read")!;
    const sourceOpenBtn = root.querySelector<HTMLButtonElement>("#syfe-ppp-source-open")!;
    const sourceClearBtn = root.querySelector<HTMLButtonElement>("#syfe-ppp-source-clear")!;
    const statusEl = root.querySelector<HTMLElement>("#syfe-ppp-status")!;
    const saveBtn = root.querySelector<HTMLButtonElement>("#syfe-ppp-save")!;
    const deleteBtn = root.querySelector<HTMLButtonElement>("#syfe-ppp-delete")!;
    const useBtn = root.querySelector<HTMLButtonElement>("#syfe-ppp-use")!;
    taskSelect.value = currentTask;

    const emitChange = (next: AudioPostProcessProfileConfig) => {
        config = normalizePostProcessProfileConfig(next);
        options.onChange?.(config);
        void savePostProcessProfileConfig(plugin, config).catch(e => {
            statusEl.textContent = `保存配置失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 3000, "error");
        });
    };

    const selectedIdForTask = (task: LlmPostProcessTask) => String(config.selected[task] || "").trim();

    const resetDeleteConfirm = () => {
        deleteArmed = false;
        deleteBtn.textContent = "删除档案";
    };

    const renderList = (preferredId?: string) => {
        const taskProfiles = config.profiles.filter(p => p.task === currentTask);
        const selectedId = selectedIdForTask(currentTask);
        const current = preferredId !== undefined ? preferredId : editingId;
        const optionsHtml = [`<option value="">＋ 新建档案（未保存）</option>`]
            .concat(taskProfiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.id === selectedId ? "（当前使用）" : ""}</option>`))
            .join("");
        listSelect.innerHTML = optionsHtml;
        listSelect.value = taskProfiles.some(p => p.id === current) ? current : "";
        editingId = listSelect.value;
        useBtn.disabled = !editingId || editingId === selectedId;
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
        const profile = config.profiles.find(p => p.id === id && p.task === currentTask);
        nameInput.value = profile?.name || "";
        promptInput.value = profile?.prompt || "";
        sourceInput.value = profile?.sourcePath || "";
        updateSourceUi();
        resetDeleteConfirm();
        const selectedId = selectedIdForTask(currentTask);
        useBtn.disabled = !profile || profile.id === selectedId;
        deleteBtn.disabled = !profile;
        statusEl.textContent = profile
            ? (profile.sourcePath
                ? `已绑定来源笔记 ${profile.sourcePath}；每次 ${postProcessPromptTaskLabel(currentTask)} 前读取笔记正文（忽略 frontmatter）`
                : (profile.id === selectedId
                    ? `${postProcessPromptTaskLabel(currentTask)} 当前使用该档案`
                    : "可点击「设为当前」在转写后处理中使用"))
            : `填写名称与提示词后点击「保存档案」（当前任务：${postProcessPromptTaskLabel(currentTask)}）`;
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

    taskSelect.addEventListener("change", () => {
        const task = taskSelect.value as LlmPostProcessTask;
        if (!isPostProcessPromptTask(task)) return;
        currentTask = task;
        renderList(selectedIdForTask(currentTask));
        loadEditor(editingId || selectedIdForTask(currentTask));
    });
    listSelect.addEventListener("change", () => {
        loadEditor(listSelect.value);
    });
    root.querySelector("#syfe-ppp-new")?.addEventListener("click", () => {
        listSelect.value = "";
        loadEditor("");
        nameInput.focus();
    });
    useBtn.addEventListener("click", () => {
        if (!editingId) return;
        emitChange(selectPostProcessProfile(config, currentTask, editingId));
        renderList(editingId);
        loadEditor(editingId);
        statusEl.textContent = `已设为 ${postProcessPromptTaskLabel(currentTask)} 当前提示词档案`;
        showMessage("已设为当前提示词档案", 1800, "info");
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
                const result = setPostProcessProfileSource(config, editingId, sourceInput.value);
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
            const result = setPostProcessProfileSource(config, editingId, "");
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
            const result = upsertPostProcessProfile(config, {
                id: editingId || undefined,
                task: currentTask,
                name: nameInput.value,
                prompt,
                sourcePath: sourcePath || (rawSource ? "" : undefined),
            });
            emitChange(result.config);
            renderList(result.profileId);
            loadEditor(result.profileId);
            statusEl.textContent = sourcePath
                ? `已保存提示词档案（正文来自笔记 ${sourcePath}）`
                : `已保存 ${postProcessPromptTaskLabel(currentTask)} 提示词档案`;
            showMessage("已保存提示词档案", 1800, "info");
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
            statusEl.textContent = "再次点击「确认删除」将删除该档案（该任务会切回手填提示词/内置默认）";
            return;
        }
        const next = deletePostProcessProfile(config, editingId);
        emitChange(next);
        const nextId = selectedIdForTask(currentTask) || config.profiles.find(p => p.task === currentTask)?.id || "";
        renderList(nextId);
        loadEditor(nextId);
        statusEl.textContent = "已删除提示词档案";
        showMessage("已删除提示词档案", 1800, "info");
    });
    root.querySelector("#syfe-ppp-default")?.addEventListener("click", () => {
        promptInput.value = defaultPostProcessPrompt(currentTask);
        promptInput.focus();
        statusEl.textContent = "已填入默认提示词（保存后生效）";
    });
    root.querySelector("#syfe-ppp-close")?.addEventListener("click", () => dialog.destroy());

    void loadPostProcessProfileConfig(plugin).then(next => {
        config = normalizePostProcessProfileConfig(next || DEFAULT_AUDIO_POSTPROCESS_PROFILE_CONFIG);
        loaded = true;
        renderList(selectedIdForTask(currentTask));
        loadEditor(editingId || selectedIdForTask(currentTask));
    });

    return dialog;
}