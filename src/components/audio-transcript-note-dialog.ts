// 笔记内转写行拆分/合并对话框（参考 audio-recorder TranscriptSplitModal / TranscriptMergeModal）。
import {Dialog, showMessage} from "siyuan";
import {readBinaryFile} from "../api/file";
import {
    applyNoteTranscriptMerge,
    applyNoteTranscriptSplit,
    describeNoteTranscriptEditOutcome,
    formatNoteTimecodeInput,
    noteTranscriptMergeSummary,
    noteTranscriptSplitSummary,
    parseNoteTimecode,
    prepareNoteTranscriptMerge,
    prepareNoteTranscriptSplit,
    type NoteTranscriptMergePlan,
    type NoteTranscriptSplitPlan,
} from "../utils/audio-transcript-note-edit";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function audioMimeOf(path: string): string {
    const ext = String(path || "").split(".").pop()?.toLowerCase() || "";
    const map: Record<string, string> = {
        wav: "audio/wav",
        mp3: "audio/mpeg",
        m4a: "audio/mp4",
        aac: "audio/aac",
        flac: "audio/flac",
        ogg: "audio/ogg",
        opus: "audio/ogg",
        webm: "audio/webm",
        mp4: "audio/mp4",
        mov: "audio/mp4",
        mkv: "audio/webm",
    };
    return map[ext] || "application/octet-stream";
}

function createPreviewPlayer() {
    let audio: HTMLAudioElement | null = null;
    let objectUrl = "";
    let stopAt: number | null = null;
    const ensure = async (path: string): Promise<HTMLAudioElement> => {
        if (audio) return audio;
        const data = await readBinaryFile(path);
        const blob = new Blob([data], {type: audioMimeOf(path)});
        objectUrl = URL.createObjectURL(blob);
        const el = new Audio(objectUrl);
        el.addEventListener("timeupdate", () => {
            if (stopAt !== null && el.currentTime >= stopAt) {
                el.pause();
                stopAt = null;
            }
        });
        audio = el;
        return el;
    };
    return {
        async play(path: string, from: number, to: number): Promise<void> {
            const el = await ensure(path);
            el.currentTime = Math.max(0, from);
            stopAt = Math.max(from, to);
            await el.play();
        },
        dispose(): void {
            stopAt = null;
            if (audio) {
                try {
                    audio.pause();
                    audio.removeAttribute("src");
                    audio.load();
                } catch {
                    // ignore
                }
                audio = null;
            }
            if (objectUrl) {
                try {
                    URL.revokeObjectURL(objectUrl);
                } catch {
                    // ignore
                }
                objectUrl = "";
            }
        },
    };
}

function speakerOptionsHtml(speakers: string[], selected: string, allowNone: boolean): string {
    const options: string[] = [];
    if (allowNone) options.push(`<option value="__none__"${selected === "__none__" ? " selected" : ""}>无说话人</option>`);
    for (const name of speakers) {
        options.push(`<option value="${esc(name)}"${selected === name ? " selected" : ""}>${esc(name)}</option>`);
    }
    options.push(`<option value="__new__"${selected === "__new__" ? " selected" : ""}>新说话人…</option>`);
    return options.join("");
}

export async function openTranscriptNoteSplitDialog(
    plugin: any,
    selection?: {from?: number; to?: number; start?: number; end?: number},
): Promise<Dialog | null> {
    const prepared = await prepareNoteTranscriptSplit(plugin, selection);
    if (!prepared.ok) {
        showMessage(prepared.error, 3500, "info");
        return null;
    }
    const plan: NoteTranscriptSplitPlan = prepared.plan;
    const firstOther = plan.speakers.find(name => name !== plan.originalSpeaker) || plan.speakers[0] || "__new__";
    const afterDefault = plan.originalSpeaker || (plan.speakers[0] || "__none__");
    const dialog = new Dialog({
        title: "拆分为另一位说话人",
        content: `<div class="b3-dialog__content syfe-note-transcript">
            <div class="syfe-note-transcript__file">笔记：<code>${esc(plan.notePath)}</code></div>
            <div class="syfe-note-transcript__summary" id="syfe-note-split-summary">${esc(noteTranscriptSplitSummary(plan))}</div>
            <div class="syfe-note-transcript__quote"><span>选中文字</span><strong>${esc(plan.texts.selected)}</strong></div>
            <div class="syfe-note-transcript__grid">
                <label>这段文字由谁说
                    <select class="b3-select" id="syfe-note-split-speaker">${speakerOptionsHtml(plan.speakers, firstOther, true)}</select>
                </label>
                <label id="syfe-note-split-new-wrap">新说话人姓名
                    <input class="b3-text-field" id="syfe-note-split-new" placeholder="例如：张三">
                </label>
                <label>本行其余部分由谁说
                    <select class="b3-select" id="syfe-note-split-after">${speakerOptionsHtml(plan.speakers, afterDefault, true)}</select>
                </label>
                <label>选中部分开始时间
                    <input class="b3-text-field" id="syfe-note-split-start" value="${esc(formatNoteTimecodeInput(plan.estimatedStart))}" placeholder="mm:ss">
                </label>
                <label>选中部分结束时间
                    <input class="b3-text-field" id="syfe-note-split-end" value="${esc(formatNoteTimecodeInput(plan.estimatedEnd))}" placeholder="mm:ss">
                </label>
            </div>
            <div class="syfe-note-transcript__row">
                <button class="b3-button b3-button--outline" id="syfe-note-split-play" title="试听选中部分">试听选区</button>
                <span class="syfe-note-transcript__hint">${plan.span ? "将同步重写转写文件并更新当前笔记" : "未找到可匹配的无损 JSON 分段，仅更新当前笔记"}</span>
            </div>
            <div class="syfe-note-transcript__error" id="syfe-note-split-error"></div>
            <div class="syfe-note-transcript__actions">
                <button class="b3-button b3-button--cancel" id="syfe-note-split-cancel">取消</button>
                <button class="b3-button" id="syfe-note-split-apply">拆分</button>
            </div>
        </div>`,
    });
    const root = dialog.element as HTMLElement;
    const q = <T extends HTMLElement = HTMLInputElement>(sel: string) => root.querySelector(sel) as T | null;
    const speakerSel = q<HTMLSelectElement>("#syfe-note-split-speaker")!;
    const afterSel = q<HTMLSelectElement>("#syfe-note-split-after")!;
    const newInput = q<HTMLInputElement>("#syfe-note-split-new")!;
    const newWrap = q<HTMLElement>("#syfe-note-split-new-wrap")!;
    const startInput = q<HTMLInputElement>("#syfe-note-split-start")!;
    const endInput = q<HTMLInputElement>("#syfe-note-split-end")!;
    const errorEl = q("#syfe-note-split-error")!;
    const applyBtn = q<HTMLButtonElement>("#syfe-note-split-apply")!;
    const playBtn = q<HTMLButtonElement>("#syfe-note-split-play")!;
    const preview = createPreviewPlayer();
    const syncNew = () => {
        const isNew = speakerSel.value === "__new__";
        newWrap.style.display = isNew ? "" : "none";
        if (isNew && !newInput.value.trim()) newInput.value = "新说话人";
    };
    syncNew();
    speakerSel.addEventListener("change", syncNew);
    q("#syfe-note-split-cancel")?.addEventListener("click", () => {
        preview.dispose();
        dialog.destroy();
    });
    playBtn.disabled = !plan.audioPath;
    playBtn.addEventListener("click", () => {
        const from = parseNoteTimecode(startInput.value);
        const to = parseNoteTimecode(endInput.value);
        if (from === null || to === null || to <= from) {
            errorEl.textContent = "请输入有效的试听起止时间";
            return;
        }
        errorEl.textContent = "";
        void preview.play(plan.audioPath, from, to).catch(e => {
            errorEl.textContent = `试听失败：${e?.message || e}`;
        });
    });
    applyBtn.addEventListener("click", () => {
        if (applyBtn.disabled) return;
        const speaker = speakerSel.value === "__new__"
            ? newInput.value.trim()
            : speakerSel.value === "__none__" ? "" : speakerSel.value;
        const afterSpeaker = afterSel.value === "__none__" ? "" : afterSel.value;
        if (speakerSel.value === "__new__" && !speaker) {
            errorEl.textContent = "请输入新说话人姓名";
            return;
        }
        errorEl.textContent = "";
        applyBtn.disabled = true;
        void applyNoteTranscriptSplit(plugin, plan, {
            selectedSpeaker: speaker,
            afterSpeaker,
            startText: startInput.value,
            endText: endInput.value,
        }).then(outcome => {
            preview.dispose();
            dialog.destroy();
            showMessage(describeNoteTranscriptEditOutcome("split", outcome, {
                pieces: (plan.texts.before ? 1 : 0) + 1 + (plan.texts.after ? 1 : 0),
            }), 5000, "info");
        }).catch(e => {
            applyBtn.disabled = false;
            errorEl.textContent = String(e?.message || e);
        });
    });
    return dialog;
}

export async function openTranscriptNoteMergeDialog(
    plugin: any,
    selection?: {from?: number; to?: number; start?: number; end?: number},
): Promise<Dialog | null> {
    const prepared = await prepareNoteTranscriptMerge(plugin, selection);
    if (!prepared.ok) {
        showMessage(prepared.error, 3500, "info");
        return null;
    }
    const plan: NoteTranscriptMergePlan = prepared.plan;
    const defaultSpeaker = plan.rows[0].speaker || "__none__";
    const needsConfirm = plan.rows.length > 2;
    const dialog = new Dialog({
        title: "合并所选转写行为一行",
        content: `<div class="b3-dialog__content syfe-note-transcript">
            <div class="syfe-note-transcript__file">笔记：<code>${esc(plan.notePath)}</code></div>
            <div class="syfe-note-transcript__summary" id="syfe-note-merge-summary">${esc(noteTranscriptMergeSummary(plan))}</div>
            ${needsConfirm ? `<div class="syfe-note-transcript__warning" id="syfe-note-merge-warning">将把 ${plan.rows.length} 行合并为 1 行，其余行的说话人与时间会被丢弃；转写文件重写后无法自动撤销。</div>` : ""}
            <div class="syfe-note-transcript__quote"><span>合并后文字</span><strong>${esc(plan.mergedText)}</strong></div>
            <div class="syfe-note-transcript__grid">
                <label>合并后的说话人
                    <select class="b3-select" id="syfe-note-merge-speaker">${speakerOptionsHtml(plan.speakers, defaultSpeaker, true)}</select>
                </label>
                <label id="syfe-note-merge-new-wrap">新说话人姓名
                    <input class="b3-text-field" id="syfe-note-merge-new" placeholder="例如：张三">
                </label>
            </div>
            <div class="syfe-note-transcript__row">
                <button class="b3-button b3-button--outline" id="syfe-note-merge-play" title="试听整个合并区间">试听合并区间</button>
                <span class="syfe-note-transcript__hint">${plan.span ? "将同步重写转写文件并更新当前笔记" : "未找到可匹配的无损 JSON 分段，仅更新当前笔记"}</span>
            </div>
            <div class="syfe-note-transcript__error" id="syfe-note-merge-error"></div>
            <div class="syfe-note-transcript__actions">
                <button class="b3-button b3-button--cancel" id="syfe-note-merge-cancel">取消</button>
                <button class="b3-button" id="syfe-note-merge-apply" data-confirm="${needsConfirm ? "1" : "0"}">${needsConfirm ? `确认合并 ${plan.rows.length} 行` : "合并"}</button>
            </div>
        </div>`,
    });
    const root = dialog.element as HTMLElement;
    const q = <T extends HTMLElement = HTMLInputElement>(sel: string) => root.querySelector(sel) as T | null;
    const speakerSel = q<HTMLSelectElement>("#syfe-note-merge-speaker")!;
    const newInput = q<HTMLInputElement>("#syfe-note-merge-new")!;
    const newWrap = q<HTMLElement>("#syfe-note-merge-new-wrap")!;
    const errorEl = q("#syfe-note-merge-error")!;
    const applyBtn = q<HTMLButtonElement>("#syfe-note-merge-apply")!;
    const playBtn = q<HTMLButtonElement>("#syfe-note-merge-play")!;
    const preview = createPreviewPlayer();
    const syncNew = () => {
        const isNew = speakerSel.value === "__new__";
        newWrap.style.display = isNew ? "" : "none";
        if (isNew && !newInput.value.trim()) newInput.value = "新说话人";
    };
    syncNew();
    speakerSel.addEventListener("change", syncNew);
    q("#syfe-note-merge-cancel")?.addEventListener("click", () => {
        preview.dispose();
        dialog.destroy();
    });
    playBtn.disabled = !plan.audioPath;
    playBtn.addEventListener("click", () => {
        errorEl.textContent = "";
        void preview.play(plan.audioPath, plan.start, plan.end).catch(e => {
            errorEl.textContent = `试听失败：${e?.message || e}`;
        });
    });
    applyBtn.addEventListener("click", () => {
        if (applyBtn.disabled) return;
        const speaker = speakerSel.value === "__new__"
            ? newInput.value.trim()
            : speakerSel.value === "__none__" ? "" : speakerSel.value;
        if (speakerSel.value === "__new__" && !speaker) {
            errorEl.textContent = "请输入新说话人姓名";
            return;
        }
        errorEl.textContent = "";
        applyBtn.disabled = true;
        void applyNoteTranscriptMerge(plugin, plan, {speaker}).then(outcome => {
            preview.dispose();
            dialog.destroy();
            showMessage(describeNoteTranscriptEditOutcome("merge", outcome, {lines: plan.rows.length}), 5000, "info");
        }).catch(e => {
            applyBtn.disabled = false;
            errorEl.textContent = String(e?.message || e);
        });
    });
    return dialog;
}