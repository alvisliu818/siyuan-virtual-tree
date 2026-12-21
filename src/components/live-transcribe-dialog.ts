// 实时转写弹窗（参考 audio-recorder LiveTranscribeView 的本地 whisper-server 面板）：
// 配置本地 whisper.cpp → 开始监听麦克风 → 停顿分句逐行出字（稳定/预览两段）→
// 行尾标记 重点/问题/待办、复制或插入当前可见 Markdown 笔记。

import {Dialog} from "siyuan";
import {
    loadAudioTranscribeSettings,
    normalizeAudioTranscribeSettings,
    saveAudioTranscribeSettings,
} from "../utils/audio-transcribe";
import {
    LiveTranscribeController,
    type LiveSessionState,
    type LiveTranscribeSink,
} from "../utils/audio-live-transcribe";
import {insertMarkdownIntoVisibleEditableTab} from "../tabs/markdown-tab";

function esc(value: unknown): string {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\"": "&quot;",
        "'": "&#39;",
    })[ch] || ch);
}

const STATE_LABEL: Record<LiveSessionState, string> = {
    idle: "未开始",
    starting: "正在启动…",
    listening: "正在聆听",
    stopping: "正在停止…",
};

const MARKER_KINDS = ["重点", "问题", "待办"] as const;

export function openLiveTranscribeDialog(plugin: any): Dialog {
    const dialog = new Dialog({
        title: "实时转写（本地 whisper.cpp）",
        content: `<div class="b3-dialog__content syfe-live-transcribe">
            <div class="syfe-live-transcribe__bar">
                <span class="syfe-live-transcribe__state" id="syfe-live-state">未开始</span>
                <div class="syfe-live-transcribe__buttons">
                    <button class="b3-button" id="syfe-live-start" type="button">开始实时转写</button>
                    <button class="b3-button b3-button--outline" id="syfe-live-copy" type="button">复制全部</button>
                    <button class="b3-button b3-button--outline" id="syfe-live-insert" type="button">插入当前笔记</button>
                </div>
            </div>
            <details class="syfe-live-transcribe__config" id="syfe-live-config">
                <summary>本地 whisper.cpp 配置（与音频转写设置共用；实时转写需要同目录下的 whisper-server）</summary>
                <div class="syfe-live-transcribe__grid">
                    <label>whisper-cli 路径
                        <input class="b3-text-field" id="syfe-live-bin" placeholder="D:\\tools\\whisper.cpp\\whisper-cli.exe" autocomplete="off">
                    </label>
                    <label>模型文件路径（ggml）
                        <input class="b3-text-field" id="syfe-live-model" placeholder="D:\\models\\ggml-base.bin" autocomplete="off">
                    </label>
                    <label>识别语言（留空自动）
                        <input class="b3-text-field" id="syfe-live-language" placeholder="zh / en / auto" autocomplete="off">
                    </label>
                    <label>运行超时（分钟，1–720）
                        <input class="b3-text-field" id="syfe-live-timeout" type="number" min="1" max="720" step="1" value="120">
                    </label>
                </div>
                <div class="syfe-live-transcribe__confighint">实时转写只在本机运行：自动启动 <code>whisper-server.exe</code>（约 10 秒加载模型），按停顿把麦克风语音切成句子上屏；不会上传任何音频。</div>
            </details>
            <div class="syfe-live-transcribe__transcript" id="syfe-live-transcript">
                <div class="syfe-live-transcribe__empty" id="syfe-live-empty">点击「开始实时转写」，开始说话；说完一句稍停，文字会出现在这里。</div>
                <div class="syfe-live-transcribe__lines" id="syfe-live-lines"></div>
                <div class="syfe-live-transcribe__preview" id="syfe-live-preview"><span class="syfe-live-transcribe__stable" id="syfe-live-stable"></span><span class="syfe-live-transcribe__unstable" id="syfe-live-unstable"></span></div>
            </div>
            <div class="syfe-live-transcribe__status" id="syfe-live-log">等待配置…</div>
        </div>`,
        width: "760px",
        height: "82vh",
    });
    const el = dialog.element;
    const stateEl = el.querySelector("#syfe-live-state") as HTMLElement;
    const startBtn = el.querySelector("#syfe-live-start") as HTMLButtonElement;
    const copyBtn = el.querySelector("#syfe-live-copy") as HTMLButtonElement;
    const insertBtn = el.querySelector("#syfe-live-insert") as HTMLButtonElement;
    const configEl = el.querySelector("#syfe-live-config") as HTMLDetailsElement;
    const binInput = el.querySelector("#syfe-live-bin") as HTMLInputElement;
    const modelInput = el.querySelector("#syfe-live-model") as HTMLInputElement;
    const langInput = el.querySelector("#syfe-live-language") as HTMLInputElement;
    const timeoutInput = el.querySelector("#syfe-live-timeout") as HTMLInputElement;
    const transcriptEl = el.querySelector("#syfe-live-transcript") as HTMLElement;
    const emptyEl = el.querySelector("#syfe-live-empty") as HTMLElement;
    const linesEl = el.querySelector("#syfe-live-lines") as HTMLElement;
    const stableEl = el.querySelector("#syfe-live-stable") as HTMLElement;
    const unstableEl = el.querySelector("#syfe-live-unstable") as HTMLElement;
    const logEl = el.querySelector("#syfe-live-log") as HTMLElement;

    let activeSettings = normalizeAudioTranscribeSettings({});
    let controller: LiveTranscribeController | null = null;
    let state: LiveSessionState = "idle";
    let logLines: string[] = [];

    const appendLog = (message: string) => {
        logLines.push(String(message || ""));
        if (logLines.length > 6) logLines = logLines.slice(-6);
        logEl.textContent = logLines.join(" · ");
    };

    const renderLines = () => {
        const lines = controller?.getTranscript() || [];
        emptyEl.hidden = lines.length > 0;
        linesEl.innerHTML = lines.map((line, index) => `
            <div class="syfe-live-line" data-index="${index}">
                <span class="syfe-live-line__text">${esc(line)}</span>
                <span class="syfe-live-line__markers">
                    ${MARKER_KINDS.map(kind => `<button class="syfe-live-line__marker" type="button" data-kind="${kind}" data-index="${index}" title="给此行加「${kind}」标记">${kind}</button>`).join("")}
                </span>
            </div>`).join("");
    };

    const sink: LiveTranscribeSink = {
        onLog: message => {
            appendLog(message);
        },
        onLine: () => {
            renderLines();
        },
        onPreview: (stable, unstable) => {
            stableEl.textContent = stable;
            unstableEl.textContent = unstable;
        },
        onState: next => {
            state = next;
            stateEl.textContent = STATE_LABEL[next] || next;
            stateEl.dataset.state = next;
            startBtn.textContent = next === "listening" || next === "starting" || next === "stopping"
                ? (next === "stopping" ? "正在停止…" : "停止并输出")
                : "开始实时转写";
            startBtn.disabled = next === "starting";
        },
    };

    const readConfig = (): void => {
        activeSettings = normalizeAudioTranscribeSettings({
            ...activeSettings,
            localWhisperBinaryPath: binInput.value.trim(),
            localWhisperModelPath: modelInput.value.trim(),
            localWhisperTimeoutMinutes: Number(timeoutInput.value),
            language: langInput.value.trim(),
        });
    };

    const persistConfig = async (): Promise<boolean> => {
        readConfig();
        if (!activeSettings.localWhisperBinaryPath) {
            appendLog("请填写 whisper-cli 路径");
            configEl.open = true;
            return false;
        }
        if (!activeSettings.localWhisperModelPath) {
            appendLog("请填写模型文件路径");
            configEl.open = true;
            return false;
        }
        activeSettings = await saveAudioTranscribeSettings(plugin, activeSettings);
        binInput.value = activeSettings.localWhisperBinaryPath;
        modelInput.value = activeSettings.localWhisperModelPath;
        langInput.value = activeSettings.language;
        timeoutInput.value = String(activeSettings.localWhisperTimeoutMinutes);
        return true;
    };

    const transcriptText = (): string => (controller?.getTranscript() || []).join("\n");

    linesEl.addEventListener("click", event => {
        const target = event.target as HTMLElement | null;
        if (!target || !target.classList.contains("syfe-live-line__marker")) return;
        const index = Number(target.dataset.index);
        const kind = target.dataset.kind || "";
        if (!Number.isFinite(index) || !kind || !controller) return;
        controller.addMarker(kind, index);
    });

    startBtn.addEventListener("click", async () => {
        if (state === "listening" || state === "starting" || state === "stopping") {
            if (controller && state === "listening") {
                await controller.stop();
                renderLines();
            }
            return;
        }
        if (!(await persistConfig())) return;
        logLines = [];
        appendLog("准备实时转写…");
        if (!controller) {
            controller = new LiveTranscribeController(() => ({
                localWhisperBinaryPath: activeSettings.localWhisperBinaryPath,
                localWhisperModelPath: activeSettings.localWhisperModelPath,
                localWhisperTimeoutMinutes: activeSettings.localWhisperTimeoutMinutes,
                language: activeSettings.language,
            }));
        }
        controller.setSink(sink);
        try {
            await controller.start();
        } catch (error) {
            appendLog(error instanceof Error ? error.message : String(error));
            stateEl.textContent = "启动失败";
        }
    });

    copyBtn.addEventListener("click", async () => {
        const text = transcriptText();
        if (!text.trim()) {
            appendLog("暂无转写内容");
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            appendLog(`已复制 ${controller?.getTranscript().length || 0} 行到剪贴板`);
        } catch {
            appendLog("复制失败：剪贴板不可用");
        }
    });

    insertBtn.addEventListener("click", async () => {
        const lines = controller?.getTranscript() || [];
        if (!lines.length) {
            appendLog("暂无转写内容");
            return;
        }
        const block = `## 实时转写\n\n${lines.join("\n")}\n`;
        const inserted = insertMarkdownIntoVisibleEditableTab(plugin, block);
        if (inserted) {
            appendLog(`已插入当前笔记：${inserted.path || "Markdown 页签"}`);
            return;
        }
        try {
            await navigator.clipboard.writeText(lines.join("\n"));
            appendLog("没有可见的可编辑 Markdown 笔记，已复制到剪贴板");
        } catch {
            appendLog("没有可见的可编辑 Markdown 笔记，且剪贴板不可用");
        }
    });

    void loadAudioTranscribeSettings(plugin).then(settings => {
        activeSettings = normalizeAudioTranscribeSettings(settings);
        binInput.value = activeSettings.localWhisperBinaryPath;
        modelInput.value = activeSettings.localWhisperModelPath;
        langInput.value = activeSettings.language;
        timeoutInput.value = String(activeSettings.localWhisperTimeoutMinutes);
        if (!activeSettings.localWhisperBinaryPath || !activeSettings.localWhisperModelPath) {
            configEl.open = true;
            appendLog("尚未配置本地 whisper.cpp：请填写 whisper-cli 与模型路径后开始");
        } else {
            configEl.open = false;
            appendLog("本地 whisper.cpp 已配置，可开始实时转写");
        }
    }).catch(error => {
        appendLog(`读取设置失败：${error instanceof Error ? error.message : String(error)}`);
    });

    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const current = controller;
        controller = null;
        void current?.dispose();
        originalDestroy();
    };
    return dialog;
}