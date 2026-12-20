// 音频转写对话框：设置转写引擎/模型/输出格式，执行转写并展示结果。
import {Dialog, showMessage} from "siyuan";
import {copyText} from "./file-tree";
import {
    AUDIO_TRANSCRIBE_ENGINE_DEFAULTS,
    DEFAULT_AUDIO_TRANSCRIBE_SETTINGS,
    loadAudioTranscribeSettings,
    saveAudioTranscribeSettings,
    transcribeAudioFile,
    type AudioTranscribeEngine,
    type AudioTranscribeSettings,
    type TranscribeFileResult,
} from "../utils/audio-transcribe";
import {enqueueAutoChapterGeneration} from "../utils/audio-chapters";
import {basename} from "../utils/path";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openAudioTranscribeDialog(plugin: any, audioPath: string): Dialog {
    const dialog = new Dialog({
        title: "音频转写",
        content: `<div class="b3-dialog__content syfe-audio-transcribe">
            <div class="syfe-audio-transcribe__file">当前音频：<code>${esc(audioPath)}</code></div>
            <div class="syfe-audio-transcribe__grid">
                <label>转写引擎
                    <select class="b3-select" id="syfe-transcribe-engine">
                        <option value="openai">OpenAI 兼容 Whisper / Mistral</option>
                        <option value="deepgram">Deepgram</option>
                        <option value="gemini">Google Gemini</option>
                    </select>
                </label>
                <label>模型
                    <input class="b3-text-field" id="syfe-transcribe-model" placeholder="whisper-1">
                </label>
                <label>接口地址 Base URL
                    <input class="b3-text-field" id="syfe-transcribe-baseurl" placeholder="https://api.openai.com/v1">
                </label>
                <label>API Key
                    <input class="b3-text-field" id="syfe-transcribe-apikey" type="password" placeholder="sk-…">
                </label>
                <label>语言（留空自动检测）
                    <input class="b3-text-field" id="syfe-transcribe-language" placeholder="zh / en / ja…">
                </label>
                <label>输出格式
                    <select class="b3-select" id="syfe-transcribe-format">
                        <option value="md">Markdown（含分段与链接）</option>
                        <option value="txt">纯文本 TXT</option>
                        <option value="srt">字幕 SRT</option>
                        <option value="vtt">字幕 WebVTT</option>
                        <option value="json">结构化 JSON</option>
                    </select>
                </label>
                <label>输出目录（留空=音频同目录）
                    <input class="b3-text-field" id="syfe-transcribe-outdir" placeholder="/data/transcripts">
                </label>
            </div>
            <div class="syfe-audio-transcribe__opts">
                <label><input type="checkbox" id="syfe-transcribe-diarize"> 区分说话人（Deepgram / Gemini 支持）</label>
                <label><input type="checkbox" id="syfe-transcribe-summary"> 使用默认 AI 对话模型生成摘要</label>
                <label title="转写完成后在后台调用章节模型，并把结果合并进媒体标记；沿用「AI 生成章节」弹窗中保存的指引配置与章节模型"><input type="checkbox" id="syfe-transcribe-autochapters"> 转写完成后自动生成 AI 章节（沿用章节指引配置与章节模型）</label>
            </div>
            <div class="syfe-audio-transcribe__actions">
                <button class="b3-button b3-button--outline" id="syfe-transcribe-save">保存设置</button>
                <button class="b3-button b3-button--cta" id="syfe-transcribe-start">开始转写</button>
                <button class="b3-button b3-button--text" id="syfe-transcribe-copy" disabled>复制文本</button>
            </div>
            <div class="syfe-audio-transcribe__status" id="syfe-transcribe-status">准备就绪；API Key 只保存在本插件数据中</div>
            <textarea class="b3-text-field syfe-audio-transcribe__result" id="syfe-transcribe-result" readonly placeholder="转写结果会显示在这里…"></textarea>
            <div class="syfe-audio-transcribe__hint">OpenAI 兼容：POST <code>/audio/transcriptions</code>（OpenAI / Groq / Mistral Voxtral 等）；Deepgram：<code>/listen</code>；Gemini：<code>:generateContent</code>。转写结果会另存为新文件，不修改原音频。</div>
        </div>`,
        width: "760px",
        height: "660px",
    });
    const el = dialog.element;
    const engineSel = el.querySelector("#syfe-transcribe-engine") as HTMLSelectElement;
    const modelInput = el.querySelector("#syfe-transcribe-model") as HTMLInputElement;
    const baseInput = el.querySelector("#syfe-transcribe-baseurl") as HTMLInputElement;
    const keyInput = el.querySelector("#syfe-transcribe-apikey") as HTMLInputElement;
    const langInput = el.querySelector("#syfe-transcribe-language") as HTMLInputElement;
    const formatSel = el.querySelector("#syfe-transcribe-format") as HTMLSelectElement;
    const outDirInput = el.querySelector("#syfe-transcribe-outdir") as HTMLInputElement;
    const diarizeInput = el.querySelector("#syfe-transcribe-diarize") as HTMLInputElement;
    const summaryInput = el.querySelector("#syfe-transcribe-summary") as HTMLInputElement;
    const autoChaptersInput = el.querySelector("#syfe-transcribe-autochapters") as HTMLInputElement;
    const saveBtn = el.querySelector("#syfe-transcribe-save") as HTMLButtonElement;
    const startBtn = el.querySelector("#syfe-transcribe-start") as HTMLButtonElement;
    const copyBtn = el.querySelector("#syfe-transcribe-copy") as HTMLButtonElement;
    const statusEl = el.querySelector("#syfe-transcribe-status") as HTMLElement;
    const resultEl = el.querySelector("#syfe-transcribe-result") as HTMLTextAreaElement;

    let loaded: AudioTranscribeSettings = {...DEFAULT_AUDIO_TRANSCRIBE_SETTINGS};
    let lastResult: TranscribeFileResult | null = null;

    const readForm = (): AudioTranscribeSettings => ({
        version: 1,
        engine: engineSel.value as AudioTranscribeEngine,
        baseUrl: baseInput.value.trim(),
        apiKey: keyInput.value.trim(),
        model: modelInput.value.trim(),
        language: langInput.value.trim(),
        diarize: diarizeInput.checked,
        outputFormat: formatSel.value as AudioTranscribeSettings["outputFormat"],
        outputDir: outDirInput.value.trim(),
        llmSummary: summaryInput.checked,
        autoChapters: autoChaptersInput.checked,
    });

    const fillForm = (s: AudioTranscribeSettings) => {
        engineSel.value = s.engine;
        baseInput.value = s.baseUrl;
        keyInput.value = s.apiKey;
        modelInput.value = s.model;
        langInput.value = s.language;
        formatSel.value = s.outputFormat;
        outDirInput.value = s.outputDir;
        diarizeInput.checked = s.diarize;
        summaryInput.checked = s.llmSummary;
        autoChaptersInput.checked = s.autoChapters;
    };

    void loadAudioTranscribeSettings(plugin).then(s => {
        loaded = s;
        fillForm(s);
    });

    engineSel.addEventListener("change", () => {
        const next = engineSel.value as AudioTranscribeEngine;
        const prev = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[loaded.engine];
        const nextDef = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[next];
        const baseNow = baseInput.value.trim();
        const modelNow = modelInput.value.trim();
        if (!baseNow || baseNow === prev.baseUrl) baseInput.value = nextDef.baseUrl;
        if (!modelNow || modelNow === prev.model) modelInput.value = nextDef.model;
        loaded = {...loaded, engine: next};
        statusEl.textContent = `已切换为 ${nextDef.label}`;
    });

    saveBtn.addEventListener("click", async () => {
        try {
            const saved = await saveAudioTranscribeSettings(plugin, readForm());
            loaded = saved;
            statusEl.textContent = "设置已保存到 audio-transcribe.json";
            showMessage("转写设置已保存", 2000, "info");
        } catch (e: any) {
            statusEl.textContent = `保存失败：${e?.message || e}`;
        }
    });

    startBtn.addEventListener("click", async () => {
        if (lastResult) {
            copyBtn.disabled = true;
            lastResult = null;
        }
        startBtn.disabled = true;
        resultEl.value = "";
        resultEl.placeholder = "转写中，请稍候…";
        try {
            const settings = await saveAudioTranscribeSettings(plugin, readForm());
            loaded = settings;
            statusEl.textContent = "准备调用转写服务…";
            const res = await transcribeAudioFile(plugin, audioPath, settings, message => {
                statusEl.textContent = message;
            });
            lastResult = res;
            resultEl.value = res.result.text;
            copyBtn.disabled = !res.result.text;
            const segInfo = res.result.segments.length ? ` · ${res.result.segments.length} 段` : "";
            const summaryInfo = res.summary ? " · 已生成摘要" : res.summaryError ? ` · 摘要失败：${res.summaryError}` : "";
            const baseStatus = `转写完成${segInfo}${summaryInfo} · 已保存：${res.outputPath}`;
            statusEl.textContent = baseStatus;
            showMessage(`转写已保存：${basename(res.outputPath)}`, 3000, "info");
            if (settings.autoChapters) {
                // 参考 audio-recorder：转写结束后用内存中的新转写 fire-and-forget 触发生成章节，
                // 章节使用 audio-chapters.json 里记住的指引配置与章节模型，串行队列避免并发覆盖标记。
                const lines = res.result.segments
                    .filter(seg => Number.isFinite(Number(seg.start)) && String(seg.text || "").trim())
                    .map(seg => ({
                        time: Number(seg.start),
                        text: String(seg.text).trim(),
                        ...(seg.speaker ? {speaker: seg.speaker} : {}),
                    }));
                statusEl.textContent = `${baseStatus} · 正在后台生成 AI 章节…`;
                showMessage("转写完成，已开始后台生成 AI 章节", 2600, "info");
                void enqueueAutoChapterGeneration(plugin, {
                    audioPath,
                    transcript: {
                        lines,
                        ...(res.result.language ? {language: res.result.language} : {}),
                        ...(res.result.duration !== undefined ? {duration: res.result.duration} : {}),
                    },
                    duration: res.result.duration ?? null,
                    notify: (message) => {
                        if (/^正在为 /.test(message)) {
                            if (statusEl.isConnected) statusEl.textContent = `${baseStatus} · ${message}`;
                            return;
                        }
                        showMessage(message, 3600, /失败|未找到|未能解析|没有可用|未返回/.test(message) ? "error" : "info");
                        if (statusEl.isConnected) statusEl.textContent = `${baseStatus} · ${message}`;
                    },
                }).then(outcome => {
                    if (outcome.ok && statusEl.isConnected) {
                        statusEl.textContent = `${baseStatus} · 已自动生成 ${outcome.chapters.length} 个 AI 章节`;
                    }
                });
            }
        } catch (e: any) {
            resultEl.placeholder = "转写失败";
            statusEl.textContent = `转写失败：${e?.message || e}`;
            showMessage(`转写失败：${e?.message || e}`, 5000, "error");
        } finally {
            startBtn.disabled = false;
        }
    });

    copyBtn.addEventListener("click", async () => {
        if (!lastResult) return;
        const ok = await copyText(lastResult.result.text);
        showMessage(ok ? "已复制转写文本" : "复制失败", 2000, ok ? "info" : "error");
    });

    return dialog;
}