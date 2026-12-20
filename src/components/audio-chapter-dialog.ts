// AI 章节生成弹窗：读取同名转写（或手工粘贴带时间戳文本）→ 调用默认对话模型 →
// 预览章节 → 应用后替换旧的 AI 章节并保留书签/手工章节。
// 参考 obsidian-my-obsidian audio-recorder 的 ChapterGenerationModal。

import {Dialog, showMessage} from "siyuan";
import {chatModel, loadModelHub} from "../api/model-hub";
import {formatMarkerTime, type MediaMark} from "../utils/media-marks";
import {
    formatLineTime,
    formatTimedLinesText,
    generateAudioChapters,
    loadTranscriptForMedia,
    parseTimedTranscript,
    type GeneratedChapter,
    type TimedLine,
} from "../utils/audio-chapters";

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
        width: "720px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-audio-chapters">
            <div class="syfe-audio-chapters__head">
                <div class="syfe-audio-chapters__media" data-role="media"></div>
                <div class="syfe-audio-chapters__model" data-role="model">正在读取默认对话模型…</div>
            </div>
            <div class="syfe-audio-chapters__source" data-role="source">正在查找同名转写文件…</div>
            <label class="syfe-audio-chapters__label" for="syfe-audio-chapters-transcript">转写文本（带时间戳）</label>
            <textarea id="syfe-audio-chapters-transcript" class="b3-text-field syfe-audio-chapters__transcript" data-role="transcript" rows="9" spellcheck="false" placeholder="[0:00] 开场白…&#10;[0:32] 第一个话题…&#10;（可直接粘贴带 [m:ss] / [h:mm:ss] 时间戳的文本，或 .transcript.json / .srt / .vtt / .md / .txt 内容）"></textarea>
            <div class="syfe-audio-chapters__hint">自动读取同名 <code>.transcript.json</code> / <code>.srt</code> / <code>.vtt</code> / <code>.md</code> / <code>.txt</code>；也可以直接编辑或粘贴带时间戳的文本。</div>
            <label class="syfe-audio-chapters__label" for="syfe-audio-chapters-guidance">章节划分提示（可选）</label>
            <input id="syfe-audio-chapters-guidance" class="b3-text-field syfe-audio-chapters__guidance" data-role="guidance" placeholder="例如：按主题划分，每章 2–5 分钟；突出操作步骤" autocomplete="off">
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
    const sourceEl = el.querySelector("[data-role='source']") as HTMLElement;
    const transcriptEl = el.querySelector("[data-role='transcript']") as HTMLTextAreaElement;
    const guidanceEl = el.querySelector("[data-role='guidance']") as HTMLInputElement;
    const statusEl = el.querySelector("[data-role='status']") as HTMLElement;
    const previewEl = el.querySelector("[data-role='preview']") as HTMLElement;
    const generateBtn = el.querySelector("[data-act='generate']") as HTMLButtonElement;
    const applyBtn = el.querySelector("[data-act='apply']") as HTMLButtonElement;

    let modelReady = false;
    let busy = false;
    let userEdited = false;
    let sourceLanguage = "";
    let loadedLines: TimedLine[] | null = null;
    let pending: GeneratedChapter[] = [];
    const baseName = String(path || "").split(/[\\/]/).pop() || path;
    mediaEl.textContent = `当前媒体：${baseName}`;

    const setStatus = (text: string, tone: "info" | "ok" | "error" = "info") => {
        statusEl.textContent = text;
        statusEl.dataset.tone = tone;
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
        const ref = Math.max(duration || 0, ...pending.map(c => c.time), 0);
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
        setStatus(`正在调用默认对话模型生成章节（转写 ${parsed.lines.length} 行）…`, "info");
        updateButtons();
        try {
            const res = await generateAudioChapters(plugin, {
                lines: parsed.lines,
                language: parsed.language || sourceLanguage || undefined,
                guidance: guidanceEl.value.trim() || undefined,
                duration,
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

    el.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "close") dialog.destroy();
        else if (act === "generate") void onGenerate();
        else if (act === "apply") void onApply();
    });

    renderPreview();
    updateButtons();

    void loadModelHub(plugin).then(state => {
        const model = chatModel(state);
        modelReady = !!model;
        if (model) {
            modelEl.textContent = `默认对话模型：${model.provider.name || model.provider.id} / ${model.model}`;
            modelEl.dataset.ready = "true";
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