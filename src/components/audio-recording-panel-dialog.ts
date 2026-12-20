// 录音面板对话框：只读展示当前笔记/音频引用的录音侧车摘要（参考 audio-recorder RecordingPanelView）
//
// 参考侧栏 ItemView 在思源里以弹窗承载（不新增独立插件/模块目录）：
// - 跟随当前可见笔记（解析其中引用的本地录音）或当前音频页签；显式传入路径优先；
// - 多条录音时提供下拉选择并记住用户选择；
// - 顶部工具栏：打开 / 转写或编辑转写 / 音频工具，以及录音、刷新、设置；
// - 录音区：文件名链接、时长、大小、格式、创建时间、转写信息（模型/语言/时间）、未转写片段；
// - 参与者区：sidecar.transcript.participants + 已命名 speaker；本插件转写文档另列说话人；
// - sidecar 损坏时保留文件信息与工具栏，仅提示侧车不可解析且不被修改；
// - 2 秒轮询刷新（与参考的 workspace/侧车事件刷新等价），数据未变不重绘。

import {Dialog, showMessage} from "siyuan";
import {readBinaryFile, readDir, readTextFile} from "../api/file";
import {formatFileSize, getMediaMime} from "../constants";
import {openAudioToolsDialog} from "./audio-tools-dialog";
import {openAudioTranscribeDialog} from "./audio-transcribe-dialog";
import {openMediaRecorderDialog} from "./media-recorder-dialog";
import {openAudioTranscribeQueueDialog} from "./audio-transcribe-queue-dialog";
import {
    formatPanelDate,
    recordingsInNote,
    summarizeRecordingPanel,
    type RecordingPanelDocumentLike,
    type RecordingPanelFailedPartsSection,
    type RecordingPanelSummary,
    type RecordingPanelTranscriptSection,
} from "../utils/audio-recording-panel";
import {isAudioTrackPath} from "../utils/audio-library";
import {formatMarkerTime} from "../utils/media-marks";
import {readSidecarSections, SIDECAR_SUFFIX, type SidecarSections} from "../utils/media-sidecar";
import {basename, dirname, extname} from "../utils/path";
import {loadAudioTranscribeSettings, resolveTranscriptOutputPath} from "../utils/audio-transcribe";
import {parseTranscriptDocument} from "../utils/audio-transcript-edit";
import {formatRetryFailedPartsMessage, retryFailedAudioParts} from "../utils/audio-retry-failed-parts";
import {findActiveEditorPath} from "../version-control/version-actions";
import {getActiveMediaPath} from "../tabs/media-tab";

export interface AudioFileInfo {
    size: number | null;
    duration: number | null;
    created: string | null;
}

const audioFileInfoCache = new Map<string, Promise<AudioFileInfo>>();

export function resetAudioRecordingPanelInfoCacheForTest(): void {
    audioFileInfoCache.clear();
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function readDurationFromBlobUrl(url: string): Promise<number | null> {
    return new Promise(resolve => {
        const audio = new Audio();
        let done = false;
        let timer = 0;
        const cleanup = () => {
            if (timer) window.clearTimeout(timer);
            audio.onloadedmetadata = null;
            audio.onerror = null;
            try {
                audio.removeAttribute("src");
                audio.load();
            } catch {
                // 忽略清理异常
            }
        };
        const finish = (value: number | null) => {
            if (done) return;
            done = true;
            cleanup();
            resolve(value);
        };
        timer = window.setTimeout(() => finish(null), 5000);
        audio.preload = "metadata";
        audio.onloadedmetadata = () => {
            const d = audio.duration;
            finish(Number.isFinite(d) && d > 0 ? d : null);
        };
        audio.onerror = () => finish(null);
        audio.src = url;
    });
}

async function loadAudioFileInfo(path: string): Promise<AudioFileInfo> {
    let created: string | null = null;
    try {
        const entries = await readDir(dirname(path));
        const entry = (entries || []).find(item => !item.isDir && item.name === basename(path)) as any;
        if (entry) {
            const updated = String(entry.updated || "").trim();
            if (updated) created = updated;
        }
    } catch {
        // 目录元数据不可用时仍可读文件本身
    }
    let size: number | null = null;
    let duration: number | null = null;
    try {
        const buf = await readBinaryFile(path);
        size = buf.byteLength;
        if (size > 0) {
            const blob = new Blob([buf], {type: getMediaMime(path)});
            const url = URL.createObjectURL(blob);
            try {
                duration = await readDurationFromBlobUrl(url);
            } finally {
                URL.revokeObjectURL(url);
            }
        }
    } catch {
        // 文件不可读/远程时保留未知
    }
    return {size, duration, created};
}

function audioFileInfoFor(path: string): Promise<AudioFileInfo> {
    let pending = audioFileInfoCache.get(path);
    if (!pending) {
        pending = loadAudioFileInfo(path).catch(() => ({size: null, duration: null, created: null}));
        audioFileInfoCache.set(path, pending);
    }
    return pending;
}

interface PanelData {
    unreadable: boolean;
    summary: RecordingPanelSummary | null;
    documentFound: boolean;
    sidecar: SidecarSections;
}

async function readOptionalText(path: string): Promise<string | null> {
    try {
        const text = await readTextFile(path);
        return text && text.trim() ? text : null;
    } catch {
        return null;
    }
}

/** 快速探测同名转写文档（直接并行读 5 种格式，不走 reference 的 90 路顺序候选探测）。 */
async function loadQuickTranscriptDocument(plugin: any, audioPath: string): Promise<RecordingPanelDocumentLike | null> {
    const settings = await loadAudioTranscribeSettings(plugin);
    const dirs = new Set<string>([dirname(audioPath)]);
    try {
        const custom = dirname(resolveTranscriptOutputPath(audioPath, settings));
        if (custom) dirs.add(custom);
    } catch {
        // 忽略自定义目录解析失败
    }
    const stem = basename(audioPath).replace(/\.[^.]+$/, "");
    if (!stem) return null;
    const candidates: string[] = [];
    for (const dir of dirs) {
        const prefix = !dir || dir === "/" ? "" : dir.replace(/\/+$/, "");
        for (const ext of ["json", "md", "txt", "srt", "vtt"]) {
            candidates.push(`${prefix}/${stem}.transcript.${ext}`);
        }
    }
    const texts = await Promise.all(candidates.map(path => readOptionalText(path).then(text => ({path, text}))));
    for (const {path, text} of texts) {
        if (!text) continue;
        try {
            const doc = parseTranscriptDocument(text, path, audioPath);
            return {
                meta: {
                    engine: doc.meta.engine,
                    model: doc.meta.model,
                    language: doc.meta.language,
                    created: doc.meta.created,
                },
                segments: doc.segments,
            };
        } catch {
            // 继续尝试下一种候选
        }
    }
    return null;
}

async function loadPanelData(plugin: any, path: string): Promise<PanelData> {
    const sidecar = await readSidecarSections(path);
    if (sidecar.corrupt) {
        return {unreadable: true, summary: null, documentFound: false, sidecar};
    }
    let document: RecordingPanelDocumentLike | null = null;
    let documentFound = false;
    try {
        document = await loadQuickTranscriptDocument(plugin, path);
        documentFound = !!document;
    } catch {
        document = null;
    }
    const summary = summarizeRecordingPanel({
        transcript: sidecar.transcript as RecordingPanelTranscriptSection | null,
        failedParts: sidecar.failedParts as RecordingPanelFailedPartsSection | null,
        document,
    });
    return {unreadable: false, summary, documentFound, sidecar};
}

export interface AudioRecordingPanelOptions {
    /** 轮询间隔（毫秒），默认 2000；测试可调大或调小。 */
    pollMs?: number;
}

export function openAudioRecordingPanelDialog(plugin: any, explicitPath?: string, options: AudioRecordingPanelOptions = {}): Dialog {
    let destroyed = false;
    let generation = 0;
    let shownKey = "";
    let selectedPath: string | null = null;
    let currentRecordings: string[] = [];
    let currentSelected: string | null = null;
    let currentDocumentFound = false;
    let currentFailedParts = 0;
    let currentUnreadable = false;
    let retryingFailedParts = false;
    let pollTimer = 0;

    const dialog = new Dialog({
        title: "录音面板",
        width: "560px",
        height: "760px",
        content: `<div class="b3-dialog__content syfe-recording-panel" data-role="panel">
            <div class="syfe-recording-panel__context" data-role="context">正在读取当前文件…</div>
            <div class="syfe-recording-panel__toolbar">
                <div class="syfe-recording-panel__actions">
                    <button class="b3-button b3-button--outline" type="button" data-act="open" disabled>打开</button>
                    <button class="b3-button b3-button--outline" type="button" data-act="transcribe" disabled>转写</button>
                    <button class="b3-button b3-button--outline" type="button" data-act="retryfailed" hidden>重试失败片段</button>
                    <button class="b3-button b3-button--outline" type="button" data-act="tools" disabled>音频工具</button>
                </div>
                <div class="syfe-recording-panel__tools">
                    <button class="b3-button b3-button--text" type="button" data-act="queue" title="打开转写队列">队列</button>
                    <button class="b3-button b3-button--text" type="button" data-act="record" title="打开媒体录制">● 录音</button>
                    <button class="b3-button b3-button--text" type="button" data-act="refresh" title="立即刷新">↻ 刷新</button>
                    <button class="b3-button b3-button--text" type="button" data-act="settings" title="打开插件设置">⚙ 设置</button>
                </div>
            </div>
            <div class="syfe-recording-panel__body" data-role="body"></div>
        </div>`,
        destroyCallback: () => {
            destroyed = true;
            generation++;
            if (pollTimer) window.clearInterval(pollTimer);
        },
    });

    const root = dialog.element.querySelector(".syfe-recording-panel") as HTMLElement;
    const contextEl = root.querySelector('[data-role="context"]') as HTMLElement;
    const bodyEl = root.querySelector('[data-role="body"]') as HTMLElement;
    const openBtn = root.querySelector('[data-act="open"]') as HTMLButtonElement;
    const transcribeBtn = root.querySelector('[data-act="transcribe"]') as HTMLButtonElement;
    const retryFailedBtn = root.querySelector('[data-act="retryfailed"]') as HTMLButtonElement;
    const toolsBtn = root.querySelector('[data-act="tools"]') as HTMLButtonElement;
    const collapsed = new Set<string>();

    const updateToolbar = () => {
        const has = !!currentSelected;
        openBtn.disabled = !has;
        transcribeBtn.disabled = !has;
        toolsBtn.disabled = !has;
        transcribeBtn.textContent = currentDocumentFound ? "编辑转写" : "转写";
        const canRetry = has && !currentUnreadable && currentFailedParts > 0;
        retryFailedBtn.hidden = !canRetry;
        retryFailedBtn.disabled = !canRetry || retryingFailedParts;
        retryFailedBtn.textContent = retryingFailedParts ? "重试中…" : "重试失败片段";
        root.dataset.selectedPath = currentSelected || "";
        root.dataset.recordingCount = String(currentRecordings.length);
    };

    const rowOf = (list: HTMLElement, key: string, label: string, value = ""): HTMLElement => {
        const row = document.createElement("div");
        row.className = "syfe-recording-panel__row";
        row.dataset.key = key;
        const keyEl = document.createElement("span");
        keyEl.className = "syfe-recording-panel__key";
        keyEl.textContent = label;
        const valEl = document.createElement("span");
        valEl.className = "syfe-recording-panel__value";
        valEl.textContent = value;
        row.append(keyEl, valEl);
        list.appendChild(row);
        return valEl;
    };

    const sectionOf = (title: string, key: string): HTMLElement => {
        const sec = document.createElement("div");
        sec.className = "syfe-recording-panel__section";
        sec.dataset.section = key;
        const head = document.createElement("button");
        head.type = "button";
        head.className = "syfe-recording-panel__section-head";
        head.setAttribute("aria-expanded", String(!collapsed.has(key)));
        const arrow = document.createElement("span");
        arrow.className = "syfe-recording-panel__arrow";
        arrow.textContent = collapsed.has(key) ? "▸" : "▾";
        const titleEl = document.createElement("span");
        titleEl.textContent = title;
        head.append(arrow, titleEl);
        const list = document.createElement("div");
        list.className = "syfe-recording-panel__rows";
        list.style.display = collapsed.has(key) ? "none" : "";
        head.addEventListener("click", () => {
            if (collapsed.has(key)) collapsed.delete(key);
            else collapsed.add(key);
            const folded = collapsed.has(key);
            arrow.textContent = folded ? "▸" : "▾";
            list.style.display = folded ? "none" : "";
            head.setAttribute("aria-expanded", String(!folded));
        });
        sec.append(head, list);
        bodyEl.appendChild(sec);
        return list;
    };

    const resolveTarget = async (): Promise<{notePath: string; recordings: string[]}> => {
        if (explicitPath) {
            if (isAudioTrackPath(explicitPath)) return {notePath: "", recordings: [explicitPath]};
            return {notePath: explicitPath, recordings: await recordingsInNote(explicitPath)};
        }
        let active: string | null = null;
        try {
            active = findActiveEditorPath(plugin);
        } catch {
            active = null;
        }
        if (active && isAudioTrackPath(active)) return {notePath: "", recordings: [active]};
        if (active) return {notePath: active, recordings: await recordingsInNote(active)};
        try {
            const media = getActiveMediaPath(plugin, true);
            if (media) return {notePath: "", recordings: [media]};
        } catch {
            // ignore
        }
        return {notePath: "", recordings: []};
    };

    const render = (
        target: {notePath: string; recordings: string[]},
        selected: string | null,
        data: PanelData | null,
    ) => {
        contextEl.textContent = target.notePath
            ? `当前笔记：${target.notePath}`
            : (selected ? `当前音频：${basename(selected)}` : "未检测到当前笔记或音频");
        bodyEl.innerHTML = "";
        bodyEl.dataset.selectedPath = selected || "";
        bodyEl.dataset.summarySource = data?.summary?.source || "none";
        bodyEl.dataset.unreadable = data?.unreadable ? "1" : "0";
        if (!selected) {
            bodyEl.innerHTML = `<div class="syfe-recording-panel__empty">打开一条录音，或包含录音链接的笔记，即可在这里查看详情。</div>`;
            return;
        }
        if (target.recordings.length > 1) {
            const pickerWrap = document.createElement("label");
            pickerWrap.className = "syfe-recording-panel__picker";
            pickerWrap.textContent = "选择录音 ";
            const select = document.createElement("select");
            select.className = "b3-select";
            select.dataset.role = "picker";
            const names = target.recordings.map(path => basename(path));
            for (const path of target.recordings) {
                const option = document.createElement("option");
                option.value = path;
                const shared = names.indexOf(basename(path)) !== names.lastIndexOf(basename(path));
                option.textContent = shared ? path : basename(path);
                if (path === selected) option.selected = true;
                select.appendChild(option);
            }
            select.addEventListener("change", () => {
                selectedPath = select.value;
                void refresh(true);
            });
            pickerWrap.appendChild(select);
            bodyEl.appendChild(pickerWrap);
        }
        const recordingList = sectionOf("录音", "recording");
        const fileRow = document.createElement("div");
        fileRow.className = "syfe-recording-panel__row";
        fileRow.dataset.key = "file";
        const fileKey = document.createElement("span");
        fileKey.className = "syfe-recording-panel__key";
        fileKey.textContent = "文件";
        const fileVal = document.createElement("span");
        fileVal.className = "syfe-recording-panel__value";
        const fileLink = document.createElement("button");
        fileLink.type = "button";
        fileLink.className = "syfe-recording-panel__file-link";
        fileLink.dataset.path = selected;
        fileLink.textContent = basename(selected);
        fileLink.addEventListener("click", () => {
            if (typeof plugin.openMedia === "function") plugin.openMedia(selected);
        });
        fileVal.appendChild(fileLink);
        fileRow.append(fileKey, fileVal);
        recordingList.appendChild(fileRow);

        const durationVal = rowOf(recordingList, "duration", "时长", "读取中…");
        const sizeVal = rowOf(recordingList, "size", "大小", "读取中…");
        rowOf(recordingList, "format", "格式", (extname(selected).replace(/^\./, "") || "未知").toUpperCase());
        const createdVal = rowOf(recordingList, "created", "创建时间", "未知");
        void audioFileInfoFor(selected).then(info => {
            if (destroyed || !durationVal.isConnected || bodyEl.dataset.selectedPath !== selected) return;
            durationVal.textContent = info.duration === null ? "未知" : formatMarkerTime(info.duration);
            sizeVal.textContent = info.size === null ? "未知" : formatFileSize(info.size);
            if (info.created) {
                const date = new Date(info.created);
                createdVal.textContent = Number.isNaN(date.getTime()) ? info.created : formatPanelDate(date.toISOString());
            }
        });

        if (data?.unreadable) {
            const warning = document.createElement("div");
            warning.className = "syfe-recording-panel__warning";
            warning.dataset.role = "unreadable";
            warning.textContent = `无法解析该录音的侧车数据，请恢复或删除 ${basename(selected)}${SIDECAR_SUFFIX} 后查看转写信息（侧车文件未被修改）。`;
            bodyEl.appendChild(warning);
            return;
        }
        const summary = data?.summary;
        if (summary) {
            const parts = [
                summary.model,
                summary.language,
                summary.transcribedAt === null ? null : formatPanelDate(summary.transcribedAt),
            ].filter((part): part is string => part !== null);
            if (parts.length > 0) rowOf(recordingList, "transcribed", "转写", parts.join(" · "));
            if (summary.failedParts > 0) rowOf(recordingList, "failed", "未转写片段", `${summary.failedParts} 个`);
            if (summary.participants.length > 0) {
                const title = summary.participantProfile === null ? "参与者" : `参与者 · ${summary.participantProfile}`;
                const participantList = sectionOf(title, "participants");
                for (const {name, speaker} of summary.participants) {
                    const valueEl = rowOf(participantList, "participant", name, speaker ?? "");
                    valueEl.parentElement!.dataset.name = name;
                    if (speaker) valueEl.parentElement!.dataset.speaker = speaker;
                }
            }
            if (summary.speakers.length > 0) {
                const speakerList = sectionOf("说话人", "speakers");
                for (const label of summary.speakers) {
                    const valueEl = rowOf(speakerList, "speaker", "说话人", label);
                    valueEl.parentElement!.dataset.speaker = label;
                }
            }
        }
    };

    const refresh = async (force = false): Promise<void> => {
        if (destroyed) return;
        const gen = ++generation;
        let target: {notePath: string; recordings: string[]};
        try {
            target = await resolveTarget();
        } catch {
            target = {notePath: "", recordings: []};
        }
        if (destroyed || gen !== generation) return;
        const selected = target.recordings.find(path => path === selectedPath) || target.recordings[0] || null;
        let data: PanelData | null = null;
        if (selected) {
            try {
                data = await loadPanelData(plugin, selected);
            } catch {
                data = null;
            }
        }
        if (destroyed || gen !== generation) return;
        currentRecordings = target.recordings;
        currentSelected = selected;
        currentDocumentFound = !!data?.documentFound;
        currentUnreadable = !!data?.unreadable;
        currentFailedParts = Number(data?.summary?.failedParts) || 0;
        updateToolbar();
        const key = JSON.stringify([
            target.notePath,
            target.recordings,
            selected,
            data ? {unreadable: data.unreadable, documentFound: data.documentFound, sidecarExists: data.sidecar.exists, summary: data.summary} : null,
        ]);
        if (!force && key === shownKey) return;
        shownKey = key;
        render(target, selected, data);
    };

    openBtn.addEventListener("click", () => {
        if (currentSelected && typeof plugin.openMedia === "function") plugin.openMedia(currentSelected);
    });
    transcribeBtn.addEventListener("click", () => {
        if (currentSelected) openAudioTranscribeDialog(plugin, currentSelected, currentDocumentFound ? {focusEditor: true} : {});
    });
    retryFailedBtn.addEventListener("click", async () => {
        if (!currentSelected || retryingFailedParts) return;
        const target = currentSelected;
        retryingFailedParts = true;
        updateToolbar();
        try {
            const outcome = await retryFailedAudioParts(plugin, target);
            showMessage(formatRetryFailedPartsMessage(outcome), outcome.blocked ? 4200 : 3200, outcome.blocked ? "error" : "info");
        } catch (error) {
            showMessage(`重试失败片段失败：${(error as Error)?.message || error}`, 4200, "error");
        } finally {
            retryingFailedParts = false;
            if (!destroyed) {
                await refresh(true);
                updateToolbar();
            }
        }
    });
    toolsBtn.addEventListener("click", () => {
        if (currentSelected) openAudioToolsDialog(plugin, currentSelected);
    });
    root.querySelector('[data-act="queue"]')!.addEventListener("click", () => {
        if (typeof plugin.openAudioTranscribeQueue === "function") plugin.openAudioTranscribeQueue();
        else openAudioTranscribeQueueDialog(plugin);
    });
    root.querySelector('[data-act="record"]')!.addEventListener("click", () => openMediaRecorderDialog(plugin));
    root.querySelector('[data-act="refresh"]')!.addEventListener("click", () => {
        void refresh(true);
    });
    root.querySelector('[data-act="settings"]')!.addEventListener("click", () => {
        if (typeof plugin.openSetting === "function") plugin.openSetting();
    });

    void refresh(true);
    pollTimer = window.setInterval(() => {
        if (destroyed || !root.isConnected) return;
        void refresh(false);
    }, Math.max(200, Number(options.pollMs) || 2000));
    return dialog;
}

/** 兼容旧命名：打开录音面板（显式路径可为音频或笔记）。 */
export function openAudioRecordingPanel(plugin: any, path?: string): Dialog {
    return openAudioRecordingPanelDialog(plugin, path);
}