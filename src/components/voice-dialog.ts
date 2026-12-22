// 语音功能面板：TTS 朗读（选区/当前笔记/AI 概括后朗读）+ 语音听写（Web Speech Recognition）+ 语音笔记录制入口。
// 参考 Obsidian 插件 obsidian-tts / obsidian-voice-notes / apkcore-tts-plugin / advanced-audio-recorder。
import {Dialog, showMessage} from "siyuan";
import {
    tts, ttsSupported, loadVoiceSettings, saveVoiceSettings,
    listVoices, normalizeVoiceSettings, VOICE_SUMMARY_RATIOS, createTtsQueueItem,
    type VoiceSettings, type TtsSnapshot, type TtsQueueItem, type TtsItemKind,
} from "../voice/tts-engine";
import {
    getCurrentNoteText, getCurrentNoteTextFromCursor, getSelectedText, speakText, enqueueText, summarizeTextForSpeech, stopVoice,
} from "../voice/tts-actions";
import {EDGE_VOICES} from "../voice/edge-client";
import {exportEdgeMp3} from "../voice/edge-export";
import {ensureVoiceFloatingBar} from "../voice/voice-floating";
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";
import {openMediaRecorderDialog} from "./media-recorder-dialog";

let activeDialog: Dialog | null = null;

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function fmtRate(n: number): string {
    return `${Number(n).toFixed(2)}×`;
}

function ttsKindLabel(kind: TtsItemKind): string {
    const labels: Record<TtsItemKind, string> = {
        note: "笔记",
        selection: "选区",
        summary: "摘要",
        cursor: "从光标",
        text: "文本",
    };
    return labels[kind] || "文本";
}

function countTtsChars(text: string): string {
    return `${String(text || "").length} 字`;
}

function clampNum(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, n));
}

function speechRecognitionCtor(): any {
    return (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition || null;
}

export function openVoiceDialog(plugin: any): void {
    if (activeDialog) {
        try { activeDialog.destroy(); } catch { /* ignore */ }
        activeDialog = null;
    }
    let settings: VoiceSettings = {...normalizeVoiceSettings({})};
    let summaryText = "";
    let recognition: any = null;
    let wantListen = false;
    let finalTranscript = "";
    let previewTimer: number | null = null;
    let previewItem: TtsQueueItem | null = null;
    let previewRaw: {text: string; title: string; kind: TtsItemKind; path?: string} | null = null;
    const supported = ttsSupported();
    const SR = speechRecognitionCtor();

    const dialog = new Dialog({
        title: "语音功能 · 朗读与听写",
        content: `<div class="b3-dialog__content syfe-voice">
            <div class="syfe-voice__tabs">
                <button class="syfe-voice__tab is-active" data-tab="tts">朗读（TTS）</button>
                <button class="syfe-voice__tab" data-tab="dictate">语音听写</button>
                <button class="syfe-voice__tab" data-tab="record">语音笔记</button>
                <span class="fn__flex-1"></span>
                <span class="syfe-voice__status" id="voice-global-status"></span>
            </div>

            <div class="syfe-voice__pane" data-pane="tts">
                <div class="syfe-voice__hint">${supported ? "支持系统语音（Web Speech）与 Edge 在线语音（更自然，可导出 MP3）；按句子自动分段避免长文被截断。关闭面板后可用右下角悬浮条继续控制播放。" : "系统 Web Speech 不可用，但可切换到 Edge 在线语音（由后台服务合成，可导出 MP3）；也可使用「语音笔记」录音。"}</div>
                <textarea class="b3-text-field syfe-voice__text" id="voice-text" rows="7" placeholder="输入或粘贴要朗读的文本；留空点「朗读」会自动读取当前笔记 / 选中文本"></textarea>
                <div class="syfe-voice__actions">
                    <button class="b3-button b3-button--outline" id="voice-read-current">读取当前笔记</button>
                    <button class="b3-button b3-button--outline" id="voice-read-cursor">从光标</button>
                    <button class="b3-button b3-button--outline" id="voice-read-selection">读取选中文本</button>
                    <button class="b3-button" id="voice-speak">朗读</button>
                    <button class="b3-button b3-button--outline" id="voice-enqueue">加入队列</button>
                    <button class="b3-button b3-button--outline" id="voice-ai-speak">AI 概括并朗读</button>
                    <button class="b3-button b3-button--outline" id="voice-export">导出 MP3</button>
                    <button class="b3-button b3-button--outline" id="voice-stop">停止</button>
                </div>
                <div class="syfe-voice__playbar">
                    <button class="b3-button b3-button--outline" id="voice-prev-item">上一项</button>
                    <button class="b3-button b3-button--outline" id="voice-next-item">下一项</button>
                    <button class="b3-button b3-button--outline" id="voice-prev">上一段</button>
                    <button class="b3-button b3-button--outline" id="voice-toggle">暂停/继续</button>
                    <button class="b3-button b3-button--outline" id="voice-next">下一段</button>
                    <div class="syfe-voice__bar"><div class="syfe-voice__bar-fill" id="voice-bar-fill"></div></div>
                    <span class="syfe-voice__progress" id="voice-progress">未播放</span>
                    <span class="syfe-voice__queue" id="voice-queue"></span>
                </div>
                <div class="syfe-voice__chunk" id="voice-chunk"></div>
                <div class="syfe-voice__deck">
                    <aside class="syfe-voice__panel syfe-voice__queue-panel">
                        <div class="syfe-voice__panel-head">
                            <b>播放队列</b>
                            <span class="syfe-voice__count" id="voice-queue-count">0</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--text" id="voice-queue-clear">清空</button>
                        </div>
                        <div class="syfe-voice__panel-scroll syfe-voice__queue-list" id="voice-queue-list"></div>
                    </aside>
                    <section class="syfe-voice__panel syfe-voice__transcript-panel">
                        <div class="syfe-voice__panel-head">
                            <b id="voice-transcript-title">朗读文本</b>
                            <span class="syfe-voice__badge" id="voice-transcript-badge">预览</span>
                            <span class="fn__flex-1"></span>
                            <span class="syfe-voice__meta" id="voice-transcript-meta">0 段</span>
                        </div>
                        <div class="syfe-voice__panel-scroll syfe-voice__segments" id="voice-segment-list"></div>
                    </section>
                </div>

                <div class="syfe-voice__settings">
                    <label class="syfe-voice__field"><span>语音引擎</span>
                        <select class="b3-select" id="voice-engine">
                            <option value="system">系统语音（Web Speech）</option>
                            <option value="edge">Edge 在线语音（可导出 MP3）</option>
                        </select></label>
                    <label class="syfe-voice__field"><span>语速 <b id="voice-rate-val">${fmtRate(settings.rate)}</b></span>
                        <input type="range" id="voice-rate" min="0.5" max="2" step="0.05" value="${settings.rate}"></label>
                    <label class="syfe-voice__field"><span>音调 <b id="voice-pitch-val">${Number(settings.pitch).toFixed(1)}</b></span>
                        <input type="range" id="voice-pitch" min="0" max="2" step="0.1" value="${settings.pitch}"></label>
                    <label class="syfe-voice__field"><span>音量 <b id="voice-volume-val">${Math.round(settings.volume * 100)}%</b></span>
                        <input type="range" id="voice-volume" min="0" max="1" step="0.05" value="${settings.volume}"></label>
                    <label class="syfe-voice__field"><span>单段最大字数</span>
                        <input type="number" class="b3-text-field" id="voice-maxchars" min="120" max="1200" step="10" value="${settings.maxSegmentChars}"></label>
                    <label class="syfe-voice__field"><span>AI 摘要比例</span>
                        <select class="b3-select" id="voice-summary-ratio">
                            ${VOICE_SUMMARY_RATIOS.map(r => `<option value="${r}" ${r === settings.summaryRatio ? "selected" : ""}>原文的 ${r}%（${r <= 10 ? "极简" : r <= 20 ? "要点" : "较完整"}）</option>`).join("")}
                        </select></label>
                    <label class="syfe-voice__field"><span>摘要 API Base URL（可选）</span>
                        <input class="b3-text-field" id="voice-summary-api-base" placeholder="留空使用 AI 模型管理默认" value="${esc(settings.summaryApiBaseUrl)}"></label>
                    <label class="syfe-voice__field"><span>摘要 API Key（可选）</span>
                        <input class="b3-text-field" id="voice-summary-api-key" type="password" placeholder="本地接口可留空" value="${esc(settings.summaryApiKey)}"></label>
                    <label class="syfe-voice__field"><span>摘要模型（可选）</span>
                        <input class="b3-text-field" id="voice-summary-model" placeholder="默认 gpt-4o-mini" value="${esc(settings.summaryModel)}"></label>
                    <label class="syfe-voice__field"><span>朗读语言</span>
                        <select class="b3-select" id="voice-lang">
                            <option value="auto">自动检测（中/英）</option>
                            <option value="zh-CN">中文（zh-CN）</option>
                            <option value="en-US">English (en-US)</option>
                        </select></label>
                    <label class="syfe-voice__field" id="voice-name-wrap"><span>系统音色</span>
                        <select class="b3-select" id="voice-name"><option value="">自动（按语言选择）</option></select></label>
                    <label class="syfe-voice__field" id="voice-edge-wrap" style="display:none;"><span>Edge 音色</span>
                        <select class="b3-select" id="voice-edge-voice"><option value="">自动（按语言选择）</option>${EDGE_VOICES.map(v => `<option value="${esc(v.id)}">${esc(v.label)}</option>`).join("")}</select></label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-speak-title"> 朗读开头念标题</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-strip-syntax"> 清洗 Markdown 标记/链接/代码块</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-loop"> 循环朗读当前内容</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-autonext"> 播完自动继续队列下一项</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-include-code"> 朗读代码块</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-include-tables"> 朗读表格</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-include-links"> 朗读链接地址</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-include-fm"> 朗读 frontmatter</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-include-comments"> 朗读注释</label>
                </div>
                <div class="syfe-voice__summary-wrap" id="voice-summary-wrap" style="display:none;">
                    <div class="syfe-voice__summary-head"><b>AI 摘要</b>
                        <button class="b3-button b3-button--text" id="voice-summary-copy">复制</button>
                        <button class="b3-button b3-button--text" id="voice-summary-insert">插入当前笔记</button>
                    </div>
                    <div class="syfe-voice__summary" id="voice-summary"></div>
                </div>
            </div>

            <div class="syfe-voice__pane" data-pane="dictate" style="display:none;">
                <div class="syfe-voice__hint">${SR ? "使用浏览器语音识别（Web Speech Recognition）把说话转成文字；识别由系统/浏览器服务提供，部分 Electron 内核可能不可用。" : "当前环境不支持 Web Speech 语音识别（缺少 SpeechRecognition）。可以到「语音笔记」里录音保存；或使用系统输入法的语音输入。"}</div>
                <div class="syfe-voice__actions">
                    <button class="b3-button" id="voice-dict-start" ${SR ? "" : "disabled"}>开始听写</button>
                    <button class="b3-button b3-button--outline" id="voice-dict-stop" disabled>停止听写</button>
                    <select class="b3-select" id="voice-dict-lang" style="max-width:160px;">
                        <option value="zh-CN">中文（zh-CN）</option>
                        <option value="en-US">English (en-US)</option>
                    </select>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-dict-continuous" checked> 连续听写</label>
                    <label class="syfe-voice__check"><input type="checkbox" id="voice-dict-interim" checked> 显示临时结果</label>
                </div>
                <textarea class="b3-text-field syfe-voice__text" id="voice-dict-text" rows="11" placeholder="听写结果会出现在这里，可编辑后插入当前笔记"></textarea>
                <div class="syfe-voice__actions">
                    <button class="b3-button" id="voice-dict-insert">插入当前笔记</button>
                    <button class="b3-button b3-button--outline" id="voice-dict-copy">复制文本</button>
                    <button class="b3-button b3-button--outline" id="voice-dict-clear">清空</button>
                    <span class="syfe-voice__status" id="voice-dict-status"></span>
                </div>
            </div>

            <div class="syfe-voice__pane" data-pane="record" style="display:none;">
                <div class="syfe-voice__hint">语音笔记：录制麦克风/摄像头/屏幕音频，自动上传为思源资源并插入当前笔记；也可用「AI 概括并朗读」把长笔记转成口语摘要。</div>
                <div class="syfe-voice__actions">
                    <button class="b3-button" id="voice-record-open">打开媒体录制…</button>
                    <button class="b3-button b3-button--outline" id="voice-record-read">朗读当前笔记</button>
                    <button class="b3-button b3-button--outline" id="voice-record-summary">AI 概括并朗读当前笔记</button>
                </div>
                <div class="syfe-voice__hint">提示：录音文件默认存放在思源 assets 目录，可在媒体录制面板里选择保存目录、启用回声消除与画中画。</div>
            </div>
        </div>`,
        width: "780px",
        height: "82vh",
        destroyCallback: () => {
            if (previewTimer) { try { window.clearTimeout(previewTimer); } catch { /* ignore */ } previewTimer = null; }
            if (unsub) { try { unsub(); } catch { /* ignore */ } unsub = null; }
            if (recognition) { try { wantListen = false; recognition.stop(); } catch { /* ignore */ } recognition = null; }
            if (activeDialog === dialog) activeDialog = null;
        },
    });
    activeDialog = dialog;
    const $ = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const $btn = (sel: string) => dialog.element.querySelector(sel) as HTMLButtonElement;
    const $input = (sel: string) => dialog.element.querySelector(sel) as HTMLInputElement;
    const $select = (sel: string) => dialog.element.querySelector(sel) as HTMLSelectElement;
    const $textarea = (sel: string) => dialog.element.querySelector(sel) as HTMLTextAreaElement;
    const globalStatus = $(".syfe-voice__status") as HTMLElement;
    const textEl = $textarea("#voice-text");
    const summaryWrap = $(".syfe-voice__summary-wrap") as HTMLElement;
    const summaryEl = $(".syfe-voice__summary") as HTMLElement;
    const chunkEl = $(".syfe-voice__chunk") as HTMLElement;
    const progressEl = $(".syfe-voice__progress") as HTMLElement;
    const queueEl = $(".syfe-voice__queue") as HTMLElement;
    const barFill = $(".syfe-voice__bar-fill") as HTMLElement;
    const toggleBtn = $btn("#voice-toggle");
    const prevItemBtn = $btn("#voice-prev-item");
    const nextItemBtn = $btn("#voice-next-item");
    const prevSegBtn = $btn("#voice-prev");
    const nextSegBtn = $btn("#voice-next");
    const queueCountEl = $("#voice-queue-count");
    const queueListEl = $("#voice-queue-list");
    const transcriptTitleEl = $("#voice-transcript-title");
    const transcriptBadgeEl = $("#voice-transcript-badge");
    const transcriptMetaEl = $("#voice-transcript-meta");
    const segmentListEl = $("#voice-segment-list");
    let lastQueueKey = "";
    let lastTranscriptKey = "";

    // ===== 标签切换 =====
    dialog.element.querySelectorAll(".syfe-voice__tab").forEach(tab => {
        tab.addEventListener("click", () => {
            const name = (tab as HTMLElement).dataset.tab;
            dialog.element.querySelectorAll(".syfe-voice__tab").forEach(t => t.classList.toggle("is-active", t === tab));
            dialog.element.querySelectorAll(".syfe-voice__pane").forEach(p => {
                (p as HTMLElement).style.display = (p as HTMLElement).dataset.pane === name ? "" : "none";
            });
        });
    });

    // ===== TTS 状态 =====
    const renderQueue = (snap: TtsSnapshot) => {
        queueCountEl.textContent = String(snap.queue.length);
        const key = `${snap.itemIndex}|${snap.queue.map(item => `${item.id}:${item.title}`).join("|")}`;
        if (key === lastQueueKey) return;
        lastQueueKey = key;
        queueListEl.innerHTML = "";
        if (!snap.queue.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-voice__empty";
            empty.textContent = "队列为空。把当前笔记加入队列后，可以连续朗读多篇。";
            queueListEl.appendChild(empty);
            return;
        }
        snap.queue.forEach((item, index) => {
            const row = document.createElement("div");
            row.className = `syfe-voice__queue-item${index === snap.itemIndex ? " is-current" : ""}`;
            row.dataset.index = String(index);
            const icon = document.createElement("div");
            icon.className = "syfe-voice__queue-icon";
            icon.textContent = item.kind === "summary" ? "✨" : item.kind === "cursor" ? "↪" : "📄";
            const body = document.createElement("div");
            body.className = "syfe-voice__queue-body";
            const title = document.createElement("div");
            title.className = "syfe-voice__queue-title";
            title.textContent = item.title || ttsKindLabel(item.kind);
            const meta = document.createElement("div");
            meta.className = "syfe-voice__queue-meta";
            meta.textContent = `${ttsKindLabel(item.kind)} · ${item.segments.length} 段 · ${countTtsChars(item.text)}`;
            body.append(title, meta);
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "b3-button b3-button--text syfe-voice__queue-remove";
            remove.textContent = "×";
            remove.title = "移出队列";
            remove.setAttribute("aria-label", "移出队列");
            remove.addEventListener("click", (ev) => {
                ev.stopPropagation();
                tts.removeFromQueue(item.id);
            });
            row.append(icon, body, remove);
            row.addEventListener("click", () => { void tts.playItem(index); });
            queueListEl.appendChild(row);
        });
    };

    const renderTranscript = (item: TtsQueueItem | null, snap: TtsSnapshot, isPreview: boolean) => {
        const key = item ? `${item.id}:${item.segments.length}:${item.title}:${isPreview ? "preview" : "queue"}` : "empty";
        if (key !== lastTranscriptKey) {
            lastTranscriptKey = key;
            segmentListEl.innerHTML = "";
            if (!item) {
                transcriptTitleEl.textContent = "朗读文本";
                transcriptBadgeEl.textContent = "预览";
                transcriptMetaEl.textContent = "0 段";
                const empty = document.createElement("div");
                empty.className = "syfe-voice__empty";
                empty.textContent = "打开一篇 Markdown 笔记或输入文本后，这里会显示分段文本。";
                segmentListEl.appendChild(empty);
            } else {
                transcriptTitleEl.textContent = item.title || ttsKindLabel(item.kind);
                transcriptBadgeEl.textContent = isPreview ? "预览" : ttsKindLabel(item.kind);
                transcriptMetaEl.textContent = `${item.segments.length} 段 · ${countTtsChars(item.text)}`;
                item.segments.forEach((segment, index) => {
                    const row = document.createElement("div");
                    row.className = "syfe-voice__segment";
                    row.dataset.index = String(index);
                    const idx = document.createElement("span");
                    idx.className = "syfe-voice__segment-index";
                    idx.textContent = String(index + 1);
                    const text = document.createElement("span");
                    text.className = "syfe-voice__segment-text";
                    text.textContent = segment;
                    row.append(idx, text);
                    row.addEventListener("click", () => {
                        if (isPreview) {
                            ensureVoiceFloatingBar(plugin, () => plugin?.openVoicePanel?.());
                            void speakText(plugin, item.text, item.title || ttsKindLabel(item.kind), {
                                settings, prepared: true, kind: item.kind, path: item.path, startSegment: index,
                            });
                            globalStatus.textContent = `从第 ${index + 1} 段开始朗读`;
                            return;
                        }
                        tts.seekSegment(index);
                    });
                    segmentListEl.appendChild(row);
                });
            }
        }
        if (!item) return;
        const activeIndex = isPreview ? -1 : snap.segmentIndex;
        const rows = segmentListEl.querySelectorAll(".syfe-voice__segment");
        rows.forEach((row, index) => {
            const el = row as HTMLElement;
            const active = index === activeIndex;
            el.classList.toggle("is-active", active);
            if (active && typeof el.scrollIntoView === "function") {
                try { el.scrollIntoView({block: "nearest"}); } catch { /* ignore */ }
            }
        });
    };

    const paintTts = (snap: TtsSnapshot) => {
        const active = snap.state !== "idle";
        const item = snap.queue.length > 0 ? (snap.queue[snap.itemIndex] || null) : null;
        const displayItem = item || previewItem;
        const isPreview = !item && !!displayItem;
        const segTotal = item ? snap.segmentCount : (displayItem?.segments.length || 0);
        const segIndex = item ? snap.segmentIndex : 0;
        progressEl.textContent = active && item
            ? `${snap.engine === "edge" ? "Edge · " : ""}${snap.state === "paused" ? "已暂停" : "播放中"} · 第 ${Math.min(segIndex + 1, segTotal)} / ${segTotal} 段`
            : isPreview ? `预览 · ${segTotal} 段` : "未播放";
        queueEl.textContent = snap.queueCount > 0 ? `队列 ${snap.itemIndex + 1}/${snap.itemCount}` : "";
        const totalSegments = displayItem?.segments.length || 0;
        const overall = totalSegments > 0
            ? ((item ? segIndex + (snap.state === "playing" ? 0.5 : 0) : 0) / totalSegments) * 100
            : 0;
        barFill.style.width = `${Math.max(0, Math.min(100, overall))}%`;
        chunkEl.textContent = snap.error || (item
            ? (snap.chunk || item.text.slice(0, 240))
            : displayItem
                ? `预览：${displayItem.text.slice(0, 200)}${displayItem.text.length > 200 ? "…" : ""}`
                : "");
        chunkEl.classList.toggle("is-error", !!snap.error);
        toggleBtn.textContent = snap.state === "paused" ? "继续" : "暂停";
        toggleBtn.disabled = !active;
        prevItemBtn.disabled = !snap.queue.length || snap.itemIndex <= 0;
        nextItemBtn.disabled = !snap.queue.length || snap.itemIndex >= snap.queue.length - 1;
        prevSegBtn.disabled = !item;
        nextSegBtn.disabled = !item;
        renderQueue(snap);
        renderTranscript(displayItem, snap, isPreview);
    };
    let unsub: (() => void) | null = tts.subscribe(paintTts);

    // 预览项：未入队时展示当前笔记/输入文本的分段，点击分段即可从该段开始朗读。
    const setPreviewFromRaw = (rawText: string, title: string, kind: TtsItemKind, path?: string) => {
        const raw = String(rawText || "").trim();
        if (!raw) {
            previewItem = null;
            previewRaw = null;
        } else {
            previewRaw = {text: raw, title, kind, path};
            previewItem = createTtsQueueItem(raw, settings, {title, kind, path});
        }
        paintTts(tts.snapshot());
    };

    const refreshPreviewFromCurrent = () => {
        const typed = textEl.value.trim();
        if (typed) {
            const info = getCurrentNoteText(plugin);
            const same = !!(info && info.text.trim() === typed);
            setPreviewFromRaw(typed, same ? info!.title : "朗读内容", same ? "note" : "text", same ? info!.path : undefined);
            return;
        }
        const info = getCurrentNoteText(plugin);
        if (info) setPreviewFromRaw(info.text, info.title, "note", info.path);
        else setPreviewFromRaw("", "", "text");
    };

    const schedulePreviewRefresh = () => {
        if (previewTimer) { try { window.clearTimeout(previewTimer); } catch { /* ignore */ } }
        previewTimer = window.setTimeout(() => {
            previewTimer = null;
            refreshPreviewFromCurrent();
        }, 180);
    };

    // ===== 设置加载 =====
    const persistSettings = () => {
        settings = normalizeVoiceSettings(settings);
        tts.configure(settings);
        void saveVoiceSettings(plugin, settings);
        globalStatus.textContent = "设置已保存";
        schedulePreviewRefresh();
    };

    const applySettingsToUi = () => {
        $select("#voice-engine").value = settings.engine;
        $input("#voice-rate").value = String(settings.rate);
        $input("#voice-pitch").value = String(settings.pitch);
        $input("#voice-volume").value = String(settings.volume);
        $input("#voice-maxchars").value = String(settings.maxSegmentChars);
        const rateVal = dialog.element.querySelector("#voice-rate-val");
        if (rateVal) rateVal.textContent = fmtRate(settings.rate);
        const pitchVal = dialog.element.querySelector("#voice-pitch-val");
        if (pitchVal) pitchVal.textContent = Number(settings.pitch).toFixed(1);
        const volumeVal = dialog.element.querySelector("#voice-volume-val");
        if (volumeVal) volumeVal.textContent = `${Math.round(settings.volume * 100)}%`;
        $select("#voice-lang").value = settings.lang;
        $select("#voice-summary-ratio").value = String(settings.summaryRatio);
        $input("#voice-summary-api-base").value = settings.summaryApiBaseUrl;
        $input("#voice-summary-api-key").value = settings.summaryApiKey;
        $input("#voice-summary-model").value = settings.summaryModel;
        $select("#voice-edge-voice").value = settings.edgeVoice || "";
        $input("#voice-speak-title").checked = settings.speakTitle;
        $input("#voice-strip-syntax").checked = settings.stripSyntax;
        $input("#voice-loop").checked = settings.loopItem;
        $input("#voice-autonext").checked = settings.autoNext;
        $input("#voice-include-code").checked = settings.includeCode;
        $input("#voice-include-tables").checked = settings.includeTables;
        $input("#voice-include-links").checked = settings.includeLinks;
        $input("#voice-include-fm").checked = settings.includeFrontmatter;
        $input("#voice-include-comments").checked = settings.includeComments;
        const nameWrap = dialog.element.querySelector("#voice-name-wrap") as HTMLElement | null;
        const edgeWrap = dialog.element.querySelector("#voice-edge-wrap") as HTMLElement | null;
        if (nameWrap) nameWrap.style.display = settings.engine === "edge" ? "none" : "";
        if (edgeWrap) edgeWrap.style.display = settings.engine === "edge" ? "" : "none";
    };

    const fillVoices = async () => {
        const voices = await listVoices();
        const sel = $select("#voice-name");
        const current = settings.voiceName;
        sel.innerHTML = `<option value="">自动（按语言选择）</option>` + voices.map(v =>
            `<option value="${esc(v.name)}">${esc(v.name)} (${esc(v.lang)})</option>`).join("");
        if (current && !voices.some(v => v.name === current)) {
            const opt = document.createElement("option");
            opt.value = current;
            opt.textContent = `${current}（当前已保存）`;
            sel.appendChild(opt);
        }
        sel.value = current;
    };

    $input("#voice-rate").addEventListener("input", () => {
        const v = clampNum(Number($input("#voice-rate").value) || 1, 0.5, 2);
        const rateVal = dialog.element.querySelector("#voice-rate-val");
        if (rateVal) rateVal.textContent = fmtRate(v);
    });
    $input("#voice-rate").addEventListener("change", () => {
        settings.rate = clampNum(Number($input("#voice-rate").value) || 1, 0.5, 2);
        persistSettings();
    });
    $input("#voice-pitch").addEventListener("input", () => {
        const v = clampNum(Number($input("#voice-pitch").value) || 1, 0, 2);
        const pitchVal = dialog.element.querySelector("#voice-pitch-val");
        if (pitchVal) pitchVal.textContent = v.toFixed(1);
    });
    $input("#voice-pitch").addEventListener("change", () => {
        settings.pitch = clampNum(Number($input("#voice-pitch").value) || 1, 0, 2);
        persistSettings();
    });
    $input("#voice-volume").addEventListener("input", () => {
        const v = clampNum(Number($input("#voice-volume").value) || 0, 0, 1);
        const volumeVal = dialog.element.querySelector("#voice-volume-val");
        if (volumeVal) volumeVal.textContent = `${Math.round(v * 100)}%`;
    });
    $input("#voice-volume").addEventListener("change", () => {
        settings.volume = clampNum(Number($input("#voice-volume").value) || 0, 0, 1);
        persistSettings();
    });
    $input("#voice-maxchars").addEventListener("change", () => {
        settings.maxSegmentChars = clampNum(Math.round(Number($input("#voice-maxchars").value) || 420), 120, 1200);
        $input("#voice-maxchars").value = String(settings.maxSegmentChars);
        persistSettings();
    });
    $select("#voice-engine").addEventListener("change", () => {
        settings.engine = ($select("#voice-engine").value as VoiceSettings["engine"]) || "system";
        applySettingsToUi();
        persistSettings();
    });
    $select("#voice-edge-voice").addEventListener("change", () => {
        settings.edgeVoice = $select("#voice-edge-voice").value;
        persistSettings();
    });
    $select("#voice-lang").addEventListener("change", () => {
        settings.lang = ($select("#voice-lang").value as VoiceSettings["lang"]) || "auto";
        persistSettings();
    });
    $select("#voice-summary-ratio").addEventListener("change", () => {
        settings.summaryRatio = Number($select("#voice-summary-ratio").value) || 20;
        settings = normalizeVoiceSettings(settings);
        $select("#voice-summary-ratio").value = String(settings.summaryRatio);
        persistSettings();
    });
    $input("#voice-summary-api-base").addEventListener("change", () => {
        settings.summaryApiBaseUrl = $input("#voice-summary-api-base").value.trim().replace(/\/+$/, "");
        $input("#voice-summary-api-base").value = settings.summaryApiBaseUrl;
        persistSettings();
    });
    $input("#voice-summary-api-key").addEventListener("change", () => {
        settings.summaryApiKey = $input("#voice-summary-api-key").value.trim();
        persistSettings();
    });
    $input("#voice-summary-model").addEventListener("change", () => {
        settings.summaryModel = $input("#voice-summary-model").value.trim();
        persistSettings();
    });
    $select("#voice-name").addEventListener("change", () => {
        settings.voiceName = $select("#voice-name").value;
        persistSettings();
    });
    $input("#voice-speak-title").addEventListener("change", () => {
        settings.speakTitle = $input("#voice-speak-title").checked;
        persistSettings();
    });
    $input("#voice-strip-syntax").addEventListener("change", () => {
        settings.stripSyntax = $input("#voice-strip-syntax").checked;
        persistSettings();
    });
    const bindVoiceCheck = (sel: string, key: "loopItem" | "autoNext" | "includeCode" | "includeTables" | "includeLinks" | "includeFrontmatter" | "includeComments") => {
        $input(sel).addEventListener("change", () => {
            settings[key] = $input(sel).checked;
            persistSettings();
        });
    };
    bindVoiceCheck("#voice-loop", "loopItem");
    bindVoiceCheck("#voice-autonext", "autoNext");
    bindVoiceCheck("#voice-include-code", "includeCode");
    bindVoiceCheck("#voice-include-tables", "includeTables");
    bindVoiceCheck("#voice-include-links", "includeLinks");
    bindVoiceCheck("#voice-include-fm", "includeFrontmatter");
    bindVoiceCheck("#voice-include-comments", "includeComments");

    // ===== 读取文本 / 朗读 =====
    textEl.addEventListener("input", schedulePreviewRefresh);

    const loadCurrentIntoTextarea = (): string => {
        const info = getCurrentNoteText(plugin);
        if (!info) {
            showMessage("没有找到可读取的当前笔记或选区", 3500, "info");
            return "";
        }
        textEl.value = info.text;
        setPreviewFromRaw(info.text, info.title, "note", info.path);
        globalStatus.textContent = `已读取：${info.title}（${info.text.length} 字）`;
        return info.text;
    };

    $btn("#voice-read-current").addEventListener("click", () => {
        const text = loadCurrentIntoTextarea();
        if (text) showMessage(`已读取 ${text.length} 字`, 2000, "info");
    });
    $btn("#voice-read-cursor").addEventListener("click", async () => {
        if (settings.engine !== "edge" && !supported) {
            showMessage("当前环境不支持系统语音朗读（Web Speech API 不可用），请切换到 Edge 在线语音", 4000, "error");
            return;
        }
        const full = getCurrentNoteText(plugin);
        if (!full) {
            showMessage("没有找到可朗读的当前笔记（请先打开 Markdown 文件或思源文档）", 3500, "info");
            return;
        }
        const from = getCurrentNoteTextFromCursor(plugin);
        if (!from) {
            showMessage("光标之后没有可朗读的文本", 3000, "info");
            return;
        }
        textEl.value = from.text;
        setPreviewFromRaw(from.text, from.title, "cursor", from.path);
        ensureVoiceFloatingBar(plugin, () => plugin?.openVoicePanel?.());
        tts.configure(settings);
        globalStatus.textContent = "从光标位置开始朗读";
        const ok = await speakText(plugin, from.text, from.title, {settings, kind: "cursor", path: from.path});
        if (ok) globalStatus.textContent = `从光标开始朗读（${from.text.length} 字）`;
    });
    $btn("#voice-read-selection").addEventListener("click", () => {
        const sel = getSelectedText();
        if (!sel) { showMessage("当前没有选中的文本", 3000, "info"); return; }
        textEl.value = sel;
        setPreviewFromRaw(sel, "选中内容", "selection");
        globalStatus.textContent = `已读取选区（${sel.length} 字）`;
    });

    const resolveTextInfo = (): {text: string; title: string; kind: TtsItemKind; path?: string} => {
        const typed = textEl.value.trim();
        if (typed) {
            const info = getCurrentNoteText(plugin);
            if (info && info.text.trim() === typed) {
                return {text: typed, title: info.title, kind: "note", path: info.path};
            }
            if (previewRaw && previewRaw.text.trim() === typed) {
                return {text: typed, title: previewRaw.title, kind: previewRaw.kind, path: previewRaw.path};
            }
            return {text: typed, title: "朗读内容", kind: "text"};
        }
        const info = getCurrentNoteText(plugin);
        if (!info) return {text: "", title: "", kind: "text"};
        textEl.value = info.text;
        setPreviewFromRaw(info.text, info.title, "note", info.path);
        return {text: info.text.trim(), title: info.title, kind: "note", path: info.path};
    };

    const resolveText = (): string => resolveTextInfo().text;

    $btn("#voice-speak").addEventListener("click", async () => {
        if (settings.engine !== "edge" && !supported) {
            showMessage("当前环境不支持系统语音朗读（Web Speech API 不可用），请切换到 Edge 在线语音", 4000, "error");
            return;
        }
        const info = resolveTextInfo();
        const text = info.text;
        if (!text) { showMessage("没有可朗读的文本：请先打开笔记或输入内容", 3500, "info"); return; }
        ensureVoiceFloatingBar(plugin, () => plugin?.openVoicePanel?.());
        tts.configure(settings);
        await speakText(plugin, text, info.title, {settings, kind: info.kind, path: info.path});
    });

    $btn("#voice-enqueue").addEventListener("click", async () => {
        const info = resolveTextInfo();
        const text = info.text;
        if (!text) { showMessage("没有可加入队列的文本", 3500, "info"); return; }
        ensureVoiceFloatingBar(plugin, () => plugin?.openVoicePanel?.());
        tts.configure(settings);
        const ok = await enqueueText(plugin, text, info.title, {settings, kind: info.kind, path: info.path});
        if (ok) {
            const snap = tts.snapshot();
            globalStatus.textContent = `已加入队列（共 ${snap.queueCount} 项）`;
        } else {
            globalStatus.textContent = "该项已在队列中";
            showMessage("该项已在朗读队列中", 2200, "info");
        }
    });

    $btn("#voice-export").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement;
        const text = resolveText();
        if (!text) { showMessage("没有可导出的文本", 3000, "info"); return; }
        const info = getCurrentNoteText(plugin);
        const title = info && info.text.trim() === text ? info.title : "朗读内容";
        const old = btn.textContent || "导出 MP3";
        btn.disabled = true;
        btn.textContent = "合成中…";
        globalStatus.textContent = "正在用 Edge 语音合成 MP3…";
        try {
            await exportEdgeMp3(text, title, settings, {
                onProgress: (done, total) => {
                    btn.textContent = total > 1 ? `合成 ${done + 1}/${total}…` : "合成中…";
                    globalStatus.textContent = `正在合成 MP3（${Math.min(done + 1, total)}/${total}）`;
                },
            });
            globalStatus.textContent = "MP3 已导出";
            showMessage(`已导出 ${title}.mp3`, 3000, "info");
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            globalStatus.textContent = `导出失败：${msg}`;
            showMessage(`导出 MP3 失败：${msg}`, 6000, "error");
        } finally {
            btn.disabled = false;
            btn.textContent = old;
        }
    });

    $btn("#voice-ai-speak").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement;
        let text = resolveText();
        if (!text) {
            const info = getCurrentNoteText(plugin);
            if (info) { text = info.text; textEl.value = text; }
        }
        if (!text) { showMessage("没有可概括的文本", 3000, "info"); return; }
        btn.disabled = true;
        const old = btn.textContent;
        btn.textContent = "AI 概括中…";
        globalStatus.textContent = "正在请求 AI 摘要…";
        try {
            summaryText = await summarizeTextForSpeech(plugin, text);
            summaryEl.textContent = summaryText;
            summaryWrap.style.display = "";
            globalStatus.textContent = "AI 摘要生成完成，开始朗读";
            const info = resolveTextInfo();
            const title = info.kind === "note" ? info.title : "AI 摘要";
            ensureVoiceFloatingBar(plugin, () => plugin?.openVoicePanel?.());
            await speakText(plugin, summaryText, `${title}（摘要）`, {settings, prepared: true, kind: "summary", path: info.path});
            setPreviewFromRaw(summaryText, `${title}（摘要）`, "summary", info.path);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            globalStatus.textContent = `AI 概括失败：${msg}`;
            showMessage(`AI 概括失败：${msg}`, 6000, "error");
        } finally {
            btn.disabled = false;
            btn.textContent = old || "AI 概括并朗读";
        }
    });

    $btn("#voice-stop").addEventListener("click", () => {
        stopVoice();
        globalStatus.textContent = "已停止朗读";
    });
    $btn("#voice-prev").addEventListener("click", () => tts.prev());
    $btn("#voice-next").addEventListener("click", () => tts.next());
    prevItemBtn.addEventListener("click", () => tts.previousItem());
    nextItemBtn.addEventListener("click", () => tts.nextItem());
    toggleBtn.addEventListener("click", () => tts.toggle());
    $btn("#voice-queue-clear").addEventListener("click", () => {
        tts.clearQueue();
        globalStatus.textContent = "播放队列已清空";
    });

    $btn("#voice-summary-copy").addEventListener("click", () => {
        if (!summaryText) return;
        void navigator.clipboard.writeText(summaryText).then(() => showMessage("摘要已复制", 2000, "info")).catch(() => {});
    });
    $btn("#voice-summary-insert").addEventListener("click", () => {
        if (!summaryText) return;
        if (insertMarkdownIntoVisibleTab(plugin, `\n> **AI 摘要**：${summaryText}\n`)) {
            showMessage("摘要已插入当前笔记", 2500, "info");
        } else {
            void navigator.clipboard.writeText(summaryText).catch(() => {});
            showMessage("未找到可见 Markdown 页签，摘要已复制到剪贴板", 3500, "info");
        }
    });

    // ===== 语音听写 =====
    const dictText = $textarea("#voice-dict-text");
    const dictStatusEl = dialog.element.querySelector("#voice-dict-status") as HTMLElement;
    const dictStart = $btn("#voice-dict-start");
    const dictStop = $btn("#voice-dict-stop");

    const setDictStatus = (text: string) => {
        dictStatusEl.textContent = text;
    };
    const stopRecognition = () => {
        wantListen = false;
        if (recognition) {
            try { recognition.stop(); } catch { /* ignore */ }
        }
        dictStart.disabled = !SR;
        dictStop.disabled = true;
    };
    const startRecognition = () => {
        if (!SR) return;
        try {
            recognition = new SR();
            recognition.lang = $select("#voice-dict-lang").value || "zh-CN";
            recognition.continuous = $input("#voice-dict-continuous").checked;
            recognition.interimResults = $input("#voice-dict-interim").checked;
            recognition.onstart = () => {
                setDictStatus("正在听写…说话内容会实时出现在下方");
                dictStart.disabled = true;
                dictStop.disabled = false;
            };
            recognition.onresult = (ev: any) => {
                let interim = "";
                let finalPart = "";
                for (let i = ev.resultIndex || 0; i < ev.results.length; i++) {
                    const res = ev.results[i];
                    const t = res[0]?.transcript || "";
                    if (res.isFinal) finalPart += t;
                    else interim += t;
                }
                if (finalPart) finalTranscript += finalPart;
                dictText.value = finalTranscript + interim;
                dictText.scrollTop = dictText.scrollHeight;
            };
            recognition.onerror = (ev: any) => {
                const err = String(ev?.error || "unknown");
                if (err === "no-speech") return;
                const label: Record<string, string> = {
                    "not-allowed": "麦克风权限被拒绝",
                    "service-not-allowed": "系统语音识别服务不可用",
                    "network": "语音识别需要网络连接",
                    "audio-capture": "没有检测到麦克风",
                    "aborted": "听写被中断",
                };
                showMessage(`语音听写失败：${label[err] || err}`, 5000, "error");
                setDictStatus(`听写错误：${label[err] || err}`);
                if (err === "not-allowed" || err === "service-not-allowed" || err === "audio-capture") wantListen = false;
            };
            recognition.onend = () => {
                if (wantListen && $input("#voice-dict-continuous").checked) {
                    // 连续听写时浏览器会自动结束一轮，这里自动续上
                    setTimeout(() => {
                        if (wantListen) {
                            try { recognition.start(); } catch { /* ignore */ }
                        }
                    }, 150);
                } else {
                    setDictStatus(finalTranscript ? "听写结束" : "听写已停止");
                    dictStart.disabled = !SR;
                    dictStop.disabled = true;
                }
            };
            recognition.start();
        } catch (e) {
            setDictStatus(`无法开始听写：${e instanceof Error ? e.message : String(e)}`);
            dictStart.disabled = !SR;
            dictStop.disabled = true;
        }
    };

    dictStart.addEventListener("click", () => {
        if (!SR) return;
        wantListen = true;
        startRecognition();
    });
    dictStop.addEventListener("click", stopRecognition);
    $btn("#voice-dict-clear").addEventListener("click", () => {
        dictText.value = "";
        finalTranscript = "";
        setDictStatus("");
    });
    $btn("#voice-dict-copy").addEventListener("click", () => {
        const text = dictText.value.trim();
        if (!text) { showMessage("没有可复制的文本", 2000, "info"); return; }
        void navigator.clipboard.writeText(text).then(() => showMessage("听写文本已复制", 2000, "info")).catch(() => {});
    });
    $btn("#voice-dict-insert").addEventListener("click", () => {
        const text = dictText.value.trim();
        if (!text) { showMessage("没有可插入的听写文本", 2000, "info"); return; }
        if (insertMarkdownIntoVisibleTab(plugin, `${text}\n`)) {
            showMessage("听写文本已插入当前笔记", 2500, "info");
        } else {
            void navigator.clipboard.writeText(text).catch(() => {});
            showMessage("未找到可见 Markdown 页签，文本已复制到剪贴板", 3500, "info");
        }
    });

    // ===== 语音笔记 =====
    $btn("#voice-record-open").addEventListener("click", () => {
        openMediaRecorderDialog(plugin);
    });
    $btn("#voice-record-read").addEventListener("click", async () => {
        if (settings.engine !== "edge" && !supported) { showMessage("当前环境不支持系统语音朗读，请切换到 Edge 在线语音", 3500, "error"); return; }
        ensureVoiceFloatingBar(plugin, () => plugin?.openVoicePanel?.());
        const info = resolveTextInfo();
        await speakText(plugin, info.text || getCurrentNoteText(plugin)?.text || "", info.title || "当前笔记", {settings, kind: "note"});
    });
    $btn("#voice-record-summary").addEventListener("click", async () => {
        if (settings.engine !== "edge" && !supported) { showMessage("当前环境不支持系统语音朗读，请切换到 Edge 在线语音", 3500, "error"); return; }
        const info = getCurrentNoteText(plugin);
        if (!info) { showMessage("没有找到可概括的当前笔记", 3000, "info"); return; }
        try {
            summaryText = await summarizeTextForSpeech(plugin, info.text);
            summaryEl.textContent = summaryText;
            summaryWrap.style.display = "";
            dialog.element.querySelectorAll(".syfe-voice__tab").forEach(t => t.classList.toggle("is-active", (t as HTMLElement).dataset.tab === "tts"));
            dialog.element.querySelectorAll(".syfe-voice__pane").forEach(p => {
                (p as HTMLElement).style.display = (p as HTMLElement).dataset.pane === "tts" ? "" : "none";
            });
            await speakText(plugin, summaryText, `${info.title}（摘要）`, {settings, prepared: true, kind: "summary", path: info.path});
            setPreviewFromRaw(summaryText, `${info.title}（摘要）`, "summary", info.path);
        } catch (e) {
            showMessage(`AI 概括失败：${e instanceof Error ? e.message : String(e)}`, 6000, "error");
        }
    });

    // ===== 初始化 =====
    void (async () => {
        settings = await loadVoiceSettings(plugin);
        applySettingsToUi();
        tts.configure(settings);
        refreshPreviewFromCurrent();
        await fillVoices();
        globalStatus.textContent = supported ? "就绪（系统语音 / Edge 在线语音）" : "系统 TTS 不可用，可切换 Edge 在线语音或使用录音";
    })();
}