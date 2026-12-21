// AI 章节生成弹窗：读取同名转写（或手工粘贴带时间戳文本）→ 选择章节指引配置与模型 →
// 调用模型生成 → 预览章节 → 应用后替换旧的 AI 章节并保留书签/手工章节。
// 参考 obsidian-my-obsidian audio-recorder 的 ChapterGenerationModal / chapterRunSettings。
// 指引配置、记住的模型保存在 audio-chapters.json，转写后自动生成也沿用它们。

import {Dialog, showMessage} from "siyuan";
import {
    chatModel,
    loadModelHub,
} from "../api/model-hub";
import {formatMarkerTime, type MediaMark} from "../utils/media-marks";
import {
    DEFAULT_AUDIO_CHAPTER_SETTINGS,
    chapterModelRefOf,
    formatLineTime,
    formatTimedLinesText,
    generateAudioChapters,
    listChapterModelOptions,
    loadAudioChapterSettings,
    loadTranscriptForMedia,
    parseTimedTranscript,
    removeChapterProfile,
    saveAudioChapterSettings,
    selectedChapterProfile,
    setChapterProfileSource,
    syncChapterProfileNotes,
    upsertChapterProfile,
    type AudioChapterSettings,
    type ChapterGuidanceProfile,
    type ChapterModelOption,
    type GeneratedChapter,
    type TimedLine,
} from "../utils/audio-chapters";
import {normalizeProfileSourcePath, readProfileNoteBody} from "../utils/audio-profile-notes";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface AudioChapterDialogOptions {
    plugin: any;
    path: string;
    /** 媒体总时长（秒），未知传 null */
    duration: number | null;
    /** 应用生成章节（返回最新标记列表或任意值） */
    applyChapters: (chapters: GeneratedChapter[]) => Promise<MediaMark[] | void> | MediaMark[] | void;
}

export function openAudioChapterDialog(options: AudioChapterDialogOptions): Dialog {
    const {plugin, path, duration} = options;
    const dialog = new Dialog({
        title: "AI 生成章节",
        width: "760px",
        height: "780px",
        content: `<div class="b3-dialog__content syfe-audio-chapters">
            <div class="syfe-audio-chapters__head">
                <div class="syfe-audio-chapters__media" data-role="media"></div>
                <div class="syfe-audio-chapters__model" data-role="model">正在读取默认对话模型…</div>
            </div>
            <div class="syfe-audio-chapters__source" data-role="source">正在查找同名转写文件…</div>
            <div class="syfe-audio-chapters__fieldrow">
                <label class="syfe-audio-chapters__label" for="syfe-audio-chapters-model">章节模型</label>
                <select id="syfe-audio-chapters-model" class="b3-select" data-role="model-select" disabled></select>
            </div>
            <label class="syfe-audio-chapters__label" for="syfe-audio-chapters-transcript">转写文本（带时间戳）</label>
            <textarea id="syfe-audio-chapters-transcript" class="b3-text-field syfe-audio-chapters__transcript" data-role="transcript" rows="8" spellcheck="false" placeholder="[0:00] 开场白…&#10;[0:32] 第一个话题…&#10;（可直接粘贴带 [m:ss] / [h:mm:ss] 时间戳的文本，或 .transcript.json / .srt / .vtt / .md / .txt 内容）"></textarea>
            <div class="syfe-audio-chapters__hint">自动读取同名 <code>.transcript.json</code> / <code>.srt</code> / <code>.vtt</code> / <code>.md</code> / <code>.txt</code>；也可以直接编辑或粘贴带时间戳的文本。</div>
            <div class="syfe-audio-chapters__fieldrow">
                <label class="syfe-audio-chapters__label" for="syfe-audio-chapters-profile">章节指引配置（可选）</label>
                <select id="syfe-audio-chapters-profile" class="b3-select" data-role="profile-select">
                    <option value="">不使用配置（使用下方提示）</option>
                </select>
            </div>
            <div class="syfe-audio-chapters__profileedit">
                <input class="b3-text-field" data-role="profile-name" placeholder="配置名称（如：访谈 / 课程）" autocomplete="off">
                <button class="b3-button b3-button--outline" data-act="save-profile">保存配置</button>
                <button class="b3-button b3-button--text" data-act="delete-profile" disabled>删除配置</button>
            </div>
            <div class="syfe-audio-chapters__profilesource">
                <label>来源笔记（可选）
                    <input class="b3-text-field" data-role="profile-source" placeholder="留空为手填指引；或填 .md 笔记路径，正文读取自笔记并忽略 frontmatter" autocomplete="off">
                </label>
                <button class="b3-button b3-button--outline" data-act="source-read">从笔记读取</button>
                <button class="b3-button b3-button--outline" data-act="source-open">打开笔记</button>
                <button class="b3-button b3-button--outline" data-act="source-clear">清除来源</button>
            </div>
            <label class="syfe-audio-chapters__label" for="syfe-audio-chapters-guidance">章节划分提示（可选）</label>
            <textarea id="syfe-audio-chapters-guidance" class="b3-text-field syfe-audio-chapters__guidance" data-role="guidance" rows="2" placeholder="例如：按主题划分，每章 2–5 分钟；突出操作步骤"></textarea>
            <div class="syfe-audio-chapters__hint">选择「不使用配置」并填写名称可新建配置；选中已有配置时保存会更新它。指引正文可绑定到 .md 来源笔记，每次生成前读取最新正文（缺失时沿用上次正文）。选中的指引配置与章节模型会被记住，在转写弹窗勾选「转写完成后自动生成 AI 章节」后，后台自动生成也会沿用这套配置。</div>
            <div class="syfe-audio-chapters__status" data-role="status"></div>
            <div class="syfe-audio-chapters__preview" data-role="preview"></div>
            <div class="syfe-audio-chapters__actions">
                <button class="b3-button b3-button--outline" data-act="close">关闭</button>
                <button class="b3-button b3-button--outline" data-act="generate" disabled>生成章节</button>
                <button class="b3-button b3-button--text" data-act="apply" disabled>应用章节</button>
            </div>
        </div>`,
    });
    const el = dialog.element;
    const mediaEl = el.querySelector("[data-role='media']") as HTMLElement;
    const modelEl = el.querySelector("[data-role='model']") as HTMLElement;
    const modelSelectEl = el.querySelector("[data-role='model-select']") as HTMLSelectElement;
    const sourceEl = el.querySelector("[data-role='source']") as HTMLElement;
    const transcriptEl = el.querySelector("[data-role='transcript']") as HTMLTextAreaElement;
    const profileSelectEl = el.querySelector("[data-role='profile-select']") as HTMLSelectElement;
    const profileNameEl = el.querySelector("[data-role='profile-name']") as HTMLInputElement;
    const profileSourceEl = el.querySelector("[data-role='profile-source']") as HTMLInputElement;
    const deleteProfileBtn = el.querySelector("[data-act='delete-profile']") as HTMLButtonElement;
    const sourceReadBtn = el.querySelector("[data-act='source-read']") as HTMLButtonElement;
    const sourceOpenBtn = el.querySelector("[data-act='source-open']") as HTMLButtonElement;
    const sourceClearBtn = el.querySelector("[data-act='source-clear']") as HTMLButtonElement;
    const guidanceEl = el.querySelector("[data-role='guidance']") as HTMLTextAreaElement;
    const statusEl = el.querySelector("[data-role='status']") as HTMLElement;
    const previewEl = el.querySelector("[data-role='preview']") as HTMLElement;
    const generateBtn = el.querySelector("[data-act='generate']") as HTMLButtonElement;
    const applyBtn = el.querySelector("[data-act='apply']") as HTMLButtonElement;

    let chapterSettings: AudioChapterSettings = {...DEFAULT_AUDIO_CHAPTER_SETTINGS, profiles: []};
    let modelOptions: ChapterModelOption[] = [];
    let selectedModelKey = "";
    let modelReady = false;
    let busy = false;
    let userEdited = false;
    let sourceLanguage = "";
    let loadedLines: TimedLine[] | null = null;
    let pending: GeneratedChapter[] = [];
    let mediaDuration: number | null = duration;
    const profileUnread = new Set<string>();
    let profileToken = 0;
    const baseName = String(path || "").split(/[\\/]/).pop() || path;
    mediaEl.textContent = `当前媒体：${baseName}`;

    const setStatus = (text: string, tone: "info" | "ok" | "error" = "info") => {
        statusEl.textContent = text;
        statusEl.dataset.tone = tone;
    };

    const profileById = (id: string): ChapterGuidanceProfile | null => {
        if (!id) return null;
        return chapterSettings.profiles.find(p => p.id === id) || null;
    };

    const updateProfileSourceUi = () => {
        const profile = profileById(profileSelectEl.value);
        profileSourceEl.value = profile?.sourcePath || "";
        profileSourceEl.disabled = !profile;
        sourceReadBtn.disabled = !profile;
        sourceOpenBtn.disabled = !profile?.sourcePath;
        sourceClearBtn.disabled = !profile?.sourcePath;
        guidanceEl.disabled = !!profile?.sourcePath;
    };

    const refreshProfileOptions = (preferredId?: string) => {
        const current = preferredId !== undefined ? preferredId : (profileSelectEl.value || chapterSettings.selectedProfileId);
        profileSelectEl.innerHTML = `<option value="">不使用配置（使用下方提示）</option>` +
            chapterSettings.profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
        const selected = chapterSettings.profiles.some(p => p.id === current) ? current : "";
        profileSelectEl.value = selected;
        const profile = profileById(selected);
        deleteProfileBtn.disabled = !profile;
        profileNameEl.value = profile ? profile.name : "";
        updateProfileSourceUi();
    };

    const loadProfileGuidance = (profile: ChapterGuidanceProfile | null, token = ++profileToken) => {
        if (!profile) {
            guidanceEl.value = "";
            guidanceEl.disabled = false;
            return;
        }
        guidanceEl.value = profile.guidance;
        guidanceEl.disabled = !!profile.sourcePath;
        if (!profile.sourcePath) return;
        const sourcePath = profile.sourcePath;
        void readProfileNoteBody(sourcePath).then(body => {
            if (token !== profileToken) return;
            const guidance = body.trim();
            if (guidance) guidanceEl.value = guidance;
            profileUnread.delete(profile.id);
            if (guidance && guidance !== profile.guidance) {
                chapterSettings = {
                    ...chapterSettings,
                    profiles: chapterSettings.profiles.map(p => p.id === profile.id ? {...p, guidance} : p),
                };
            }
        }).catch(() => {
            if (token !== profileToken) return;
            profileUnread.add(profile.id);
            setStatus(`无法读取来源笔记 ${sourcePath}，暂用上次正文`, "info");
        });
    };

    const updateModelCaption = () => {
        if (!modelReady) return;
        const option = modelOptions.find(o => o.key === selectedModelKey);
        modelEl.textContent = `章节模型：${option?.label || selectedModelKey}`;
        modelEl.dataset.ready = "true";
    };

    const updateButtons = () => {
        generateBtn.disabled = busy || !modelReady;
        applyBtn.disabled = busy || pending.length === 0;
    };

    const renderPreview = () => {
        if (pending.length === 0) {
            previewEl.innerHTML = `<div class="syfe-audio-chapters__empty">生成结果预览会显示在这里。</div>`;
            return;
        }
        const ref = Math.max(mediaDuration || 0, ...pending.map(c => c.time), 0);
        const rows = pending.map((chapter, index) => {
            const time = ref >= 3600 ? formatLineTime(chapter.time, ref) : formatMarkerTime(chapter.time);
            return `<div class="syfe-audio-chapters__row" data-idx="${index}">
                <span class="syfe-audio-chapters__time">${esc(time)}</span>
                <span class="syfe-audio-chapters__badge">AI 章节</span>
                <span class="syfe-audio-chapters__title">${esc(chapter.title || "(未命名)")}</span>
            </div>`;
        }).join("");
        previewEl.innerHTML = `<div class="syfe-audio-chapters__previewhead">共 ${pending.length} 个章节 · 应用后将替换之前由 AI 生成的章节，保留书签与手工章节</div>${rows}`;
    };

    transcriptEl.addEventListener("input", () => {
        userEdited = true;
        pending = [];
        renderPreview();
        setStatus("");
        updateButtons();
    });
    guidanceEl.addEventListener("input", () => {
        if (pending.length > 0) setStatus("提示词已修改，点击「生成章节」可重新生成。", "info");
    });
    modelSelectEl.addEventListener("change", () => {
        selectedModelKey = modelSelectEl.value;
        updateModelCaption();
        if (pending.length > 0) setStatus("章节模型已修改，点击「生成章节」可重新生成。", "info");
    });
    profileSelectEl.addEventListener("change", () => {
        const profile = profileById(profileSelectEl.value);
        profileNameEl.value = profile ? profile.name : "";
        deleteProfileBtn.disabled = !profile;
        profileSourceEl.value = profile?.sourcePath || "";
        updateProfileSourceUi();
        loadProfileGuidance(profile);
        pending = [];
        renderPreview();
        updateButtons();
        setStatus(profile
            ? (profile.sourcePath ? `已加载指引配置「${profile.name}」（正文来自笔记 ${profile.sourcePath}）。` : `已加载指引配置「${profile.name}」。`)
            : "", "info");
    });
    profileSourceEl.addEventListener("change", async () => {
        const profile = profileById(profileSelectEl.value);
        if (!profile) return;
        const raw = profileSourceEl.value.trim();
        if (raw && !normalizeProfileSourcePath(raw)) {
            setStatus("来源必须是 .md 笔记路径", "error");
            profileSourceEl.value = profile.sourcePath || "";
            return;
        }
        try {
            const result = setChapterProfileSource(chapterSettings, profile.id, raw);
            if (!result.ok) {
                setStatus(result.error || "设置来源失败", "error");
                return;
            }
            chapterSettings = await saveAudioChapterSettings(plugin, result.settings);
            const updated = profileById(profile.id);
            updateProfileSourceUi();
            loadProfileGuidance(updated);
            setStatus(raw ? `已绑定章节指引来源笔记：${updated?.sourcePath || raw}` : "已清除来源笔记，正文改为手填（不会删除原笔记）", "info");
        } catch (e: any) {
            setStatus(`保存来源失败：${e?.message || e}`, "error");
        }
    });

    const onSaveProfile = async () => {
        if (busy) return;
        const name = profileNameEl.value.trim();
        if (!name) {
            setStatus("请先填写指引配置名称。", "error");
            return;
        }
        try {
            const currentId = profileSelectEl.value || undefined;
            const existing = currentId ? profileById(currentId) : null;
            const rawSource = profileSourceEl.value.trim();
            const sourcePath = rawSource ? normalizeProfileSourcePath(rawSource) : "";
            if (rawSource && !sourcePath) throw new Error("来源必须是 .md 笔记路径");
            let guidance = guidanceEl.value.trim();
            if (sourcePath) {
                try {
                    const body = await readProfileNoteBody(sourcePath);
                    guidance = body.trim() || guidance;
                    guidanceEl.value = guidance;
                    profileUnread.delete(currentId || "");
                } catch {
                    // 保留上次缓存正文
                }
            }
            const sourceArg = sourcePath || (existing?.sourcePath ? "" : undefined);
            const result = upsertChapterProfile(chapterSettings, {
                ...(currentId ? {id: currentId} : {}),
                name,
                guidance,
                sourcePath: sourceArg,
            });
            const next: AudioChapterSettings = {...result.settings, selectedProfileId: result.profile.id};
            chapterSettings = await saveAudioChapterSettings(plugin, next);
            refreshProfileOptions(result.profile.id);
            profileSelectEl.value = result.profile.id;
            deleteProfileBtn.disabled = false;
            profileNameEl.value = result.profile.name;
            guidanceEl.value = result.profile.guidance;
            updateProfileSourceUi();
            setStatus(sourcePath
                ? `已保存指引配置「${result.profile.name}」（正文来自笔记 ${sourcePath}）。`
                : `已保存指引配置「${result.profile.name}」。`, "ok");
            updateButtons();
        } catch (e: any) {
            setStatus(`保存配置失败：${e?.message || e}`, "error");
        }
    };

    const onDeleteProfile = async () => {
        if (busy) return;
        const profile = profileById(profileSelectEl.value);
        if (!profile) return;
        try {
            const next = removeChapterProfile(chapterSettings, profile.id);
            chapterSettings = await saveAudioChapterSettings(plugin, next);
            refreshProfileOptions("");
            profileSelectEl.value = "";
            deleteProfileBtn.disabled = true;
            profileNameEl.value = "";
            guidanceEl.value = "";
            updateProfileSourceUi();
            pending = [];
            renderPreview();
            setStatus(`已删除指引配置「${profile.name}」。`, "info");
            updateButtons();
        } catch (e: any) {
            setStatus(`删除配置失败：${e?.message || e}`, "error");
        }
    };

    const onGenerate = async () => {
        if (busy || !modelReady) return;
        // 刚自动读取的转写直接使用原始行，避免文本框展示取整丢失小数秒；用户编辑过才重新解析
        const useOriginal = !userEdited && !!loadedLines && loadedLines.length > 0;
        const parsed = useOriginal
            ? {lines: loadedLines as TimedLine[], language: sourceLanguage || undefined}
            : parseTimedTranscript(transcriptEl.value.trim());
        if (!parsed.lines.length) {
            setStatus("请提供带时间戳的转写文本（例如 [0:00] 开场白），或先为当前媒体生成转写文件。", "error");
            return;
        }
        busy = true;
        pending = [];
        renderPreview();
        setStatus(`正在调用章节模型生成章节（转写 ${parsed.lines.length} 行）…`, "info");
        updateButtons();
        try {
            // 记住本次运行的选择（默认指引配置 + 章节模型）；若改写了当前配置的提示词，一并保存
            const selectedProfile = profileById(profileSelectEl.value);
            let runGuidance = guidanceEl.value.trim();
            if (selectedProfile?.sourcePath) {
                try {
                    const body = await readProfileNoteBody(selectedProfile.sourcePath);
                    const latest = body.trim();
                    if (latest) {
                        runGuidance = latest;
                        guidanceEl.value = latest;
                        profileUnread.delete(selectedProfile.id);
                    }
                } catch {
                    profileUnread.add(selectedProfile.id);
                    setStatus(`无法读取来源笔记 ${selectedProfile.sourcePath}，暂用上次正文`, "info");
                }
            }
            let nextSettings: AudioChapterSettings = {
                ...chapterSettings,
                selectedProfileId: selectedProfile ? selectedProfile.id : "",
                modelRef: selectedModelKey || "",
            };
            if (selectedProfile && (selectedProfile.guidance !== runGuidance || selectedProfile.guidance !== guidanceEl.value.trim())) {
                try {
                    nextSettings = upsertChapterProfile(nextSettings, {
                        id: selectedProfile.id,
                        name: selectedProfile.name,
                        guidance: runGuidance,
                        ...(selectedProfile.sourcePath ? {sourcePath: selectedProfile.sourcePath} : {}),
                    }).settings;
                    nextSettings.selectedProfileId = selectedProfile.id;
                    nextSettings.modelRef = selectedModelKey || "";
                } catch {
                    // 名称冲突等异常不阻塞本次生成
                }
            }
            try {
                chapterSettings = await saveAudioChapterSettings(plugin, nextSettings);
            } catch {
                // 设置保存失败不阻塞本次生成
            }
            const res = await generateAudioChapters(plugin, {
                lines: parsed.lines,
                language: parsed.language || sourceLanguage || undefined,
                guidance: runGuidance || undefined,
                duration: mediaDuration,
                modelRef: selectedModelKey || undefined,
            });
            pending = res.chapters;
            if (pending.length === 0) {
                setStatus("模型返回的内容未能解析为章节数组（需要 JSON 数组：[{\"time\": 0, \"title\": \"...\"}]）。", "error");
            } else {
                setStatus(`已生成 ${pending.length} 个章节（模型：${res.model}），确认后点击「应用章节」。`, "ok");
            }
            renderPreview();
        } catch (e: any) {
            pending = [];
            setStatus(`生成失败：${e?.message || e}`, "error");
            renderPreview();
        } finally {
            busy = false;
            updateButtons();
        }
    };

    const onApply = async () => {
        if (busy || pending.length === 0) return;
        busy = true;
        updateButtons();
        try {
            await options.applyChapters(pending.slice());
            showMessage(`已应用 ${pending.length} 个 AI 章节`, 2600, "info");
            dialog.destroy();
        } catch (e: any) {
            setStatus(`应用失败：${e?.message || e}`, "error");
            busy = false;
            updateButtons();
        }
    };

    const onSourceRead = async () => {
        if (busy) return;
        const profile = profileById(profileSelectEl.value);
        if (!profile) return;
        const raw = profileSourceEl.value.trim();
        const path = normalizeProfileSourcePath(raw);
        if (!path) {
            setStatus("请先填写有效的 .md 来源笔记路径", "error");
            return;
        }
        try {
            if (profile.sourcePath !== path) {
                const applied = setChapterProfileSource(chapterSettings, profile.id, path);
                if (!applied.ok) {
                    setStatus(applied.error || "设置来源失败", "error");
                    return;
                }
                chapterSettings = await saveAudioChapterSettings(plugin, applied.settings);
            }
            const body = await readProfileNoteBody(path);
            const guidance = body.trim();
            guidanceEl.value = guidance;
            profileUnread.delete(profile.id);
            chapterSettings = {
                ...chapterSettings,
                profiles: chapterSettings.profiles.map(p => p.id === profile.id
                    ? {...p, sourcePath: path, guidance: guidance || p.guidance}
                    : p),
            };
            chapterSettings = await saveAudioChapterSettings(plugin, chapterSettings);
            updateProfileSourceUi();
            setStatus(`已从来源笔记刷新章节指引正文：${path}`, "ok");
        } catch (e: any) {
            setStatus(`读取来源笔记失败：${e?.message || e}`, "error");
        }
    };

    const onSourceOpen = () => {
        const profile = profileById(profileSelectEl.value);
        const raw = profileSourceEl.value.trim() || profile?.sourcePath || "";
        const path = normalizeProfileSourcePath(raw);
        if (!path) return;
        try {
            (plugin as any).openMarkdown?.(path, "live");
        } catch (e: any) {
            setStatus(`打开笔记失败：${e?.message || e}`, "error");
        }
    };

    const onSourceClear = async () => {
        if (busy) return;
        const profile = profileById(profileSelectEl.value);
        if (!profile) return;
        if (!profile.sourcePath) {
            profileSourceEl.value = "";
            return;
        }
        try {
            const result = setChapterProfileSource(chapterSettings, profile.id, "");
            if (!result.ok) {
                setStatus(result.error || "清除来源失败", "error");
                return;
            }
            chapterSettings = await saveAudioChapterSettings(plugin, result.settings);
            updateProfileSourceUi();
            guidanceEl.disabled = false;
            setStatus("已清除来源笔记，正文改为手填（不会删除原笔记）", "info");
        } catch (e: any) {
            setStatus(`清除来源失败：${e?.message || e}`, "error");
        }
    };

    el.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "close") dialog.destroy();
        else if (act === "generate") void onGenerate();
        else if (act === "apply") void onApply();
        else if (act === "save-profile") void onSaveProfile();
        else if (act === "delete-profile") void onDeleteProfile();
        else if (act === "source-read") void onSourceRead();
        else if (act === "source-open") onSourceOpen();
        else if (act === "source-clear") void onSourceClear();
    });

    renderPreview();
    updateButtons();

    void loadAudioChapterSettings(plugin).then(async settings => {
        let synced = await syncChapterProfileNotes(settings);
        chapterSettings = synced.settings;
        if (synced.changed) {
            try {
                chapterSettings = await saveAudioChapterSettings(plugin, chapterSettings);
            } catch {
                // 刷新失败仍使用内存中的最新正文
            }
        }
        for (const id of synced.unread) profileUnread.add(id);
        refreshProfileOptions();
        const profile = selectedChapterProfile(chapterSettings);
        if (profile) {
            guidanceEl.value = profile.guidance;
            guidanceEl.disabled = !!profile.sourcePath;
        }
        profileNameEl.value = profile ? profile.name : "";
        deleteProfileBtn.disabled = !profile;
        updateProfileSourceUi();
        if (synced.unread.length) setStatus("部分章节指引来源笔记无法读取，暂用上次正文", "info");
        return loadModelHub(plugin);
    }).then(state => {
        modelOptions = listChapterModelOptions(state);
        const chat = chatModel(state);
        const defaultKey = chapterModelRefOf(chat);
        const storedKey = chapterSettings.modelRef;
        if (modelOptions.some(o => o.key === storedKey)) selectedModelKey = storedKey;
        else if (modelOptions.some(o => o.key === defaultKey)) selectedModelKey = defaultKey;
        else selectedModelKey = modelOptions[0]?.key || "";
        modelSelectEl.innerHTML = modelOptions.map(o => `<option value="${esc(o.key)}">${esc(o.label)}</option>`).join("");
        modelSelectEl.value = selectedModelKey;
        modelSelectEl.disabled = modelOptions.length === 0;
        modelReady = modelOptions.length > 0;
        if (modelReady) {
            modelEl.dataset.ready = "true";
            updateModelCaption();
        } else {
            modelEl.textContent = "未配置默认对话模型，请先在模型管理中配置并设为默认对话模型。";
            modelEl.dataset.ready = "false";
        }
    }).catch(e => {
        modelReady = false;
        modelEl.textContent = `读取模型配置失败：${e?.message || e}`;
        modelEl.dataset.ready = "false";
    }).finally(() => {
        updateButtons();
    });

    void loadTranscriptForMedia(plugin, path).then(found => {
        if (!found) {
            sourceEl.textContent = "未找到同名转写文件（.transcript.json / .srt / .vtt / .md / .txt）。可以先在媒体页签点击「转写」，或把带时间戳的文本粘贴到下方。";
            sourceEl.dataset.found = "false";
            return;
        }
        sourceEl.dataset.found = "true";
        sourceEl.textContent = `已读取转写文件：${found.path}（${found.lines.length} 行${found.language ? `，语言 ${found.language}` : ""}）`;
        sourceLanguage = found.language || "";
        loadedLines = found.lines;
        if (found.duration && (!mediaDuration || mediaDuration <= 0)) {
            mediaDuration = found.duration;
            renderPreview();
        }
        if (!userEdited && !transcriptEl.value.trim()) {
            transcriptEl.value = formatTimedLinesText(found.lines);
        }
    }).catch(e => {
        sourceEl.textContent = `读取转写文件失败：${e?.message || e}（仍可在下方粘贴带时间戳文本）`;
        sourceEl.dataset.found = "false";
    }).finally(() => {
        updateButtons();
    });

    setTimeout(() => {
        if (!transcriptEl.value.trim()) transcriptEl.focus();
    }, 40);
    return dialog;
}