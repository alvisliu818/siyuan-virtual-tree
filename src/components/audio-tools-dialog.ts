// 音频工具对话框：转换为 WAV、按秒切分、清理（高通/噪声门/响度归一化）。
import {Dialog, showMessage} from "siyuan";
import {
    DEFAULT_AUDIO_CLEANUP,
    ChannelMode,
    cleanupAudioFile,
    convertAudioFileToWav,
    mergeAudioFiles,
    normalizeChannelMode,
    splitAudioFile,
} from "../utils/audio-tools";
import {copyText} from "./file-tree";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openAudioToolsDialog(plugin: any, audioPath: string): Dialog {
    const dialog = new Dialog({
        title: "音频工具",
        content: `<div class="b3-dialog__content syfe-audio-tools">
            <div class="syfe-audio-tools__file">当前音频：<code>${esc(audioPath)}</code></div>
            <div class="syfe-audio-tools__grid">
                <label>输出目录（留空=音频同目录）
                    <input class="b3-text-field" id="syfe-audiotools-outdir" placeholder="/data/audio-out">
                </label>
                <label>声道处理（转换/清理/合并）
                    <select class="b3-select" id="syfe-audiotools-channel">
                        <option value="${ChannelMode.Source}">保留原声道</option>
                        <option value="${ChannelMode.MonoMix}">混合为单声道（全部声道平均）</option>
                        <option value="${ChannelMode.MonoLeft}">仅左声道（保留第 1 声道）</option>
                        <option value="${ChannelMode.MonoRight}">仅右声道（保留第 2 声道，单声道输入自动退化）</option>
                    </select>
                </label>
            </div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">转换为 WAV</div>
                <div class="syfe-audio-tools__hint">将当前音频解码后另存为标准 PCM WAV（可按上方声道处理降混），不修改原文件。</div>
                <button class="b3-button b3-button--outline" id="syfe-audiotools-convert">转换为 WAV</button>
            </div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">合并多轨音频</div>
                <div class="syfe-audio-tools__hint">把当前音频与下列其他音频从 0 秒对齐叠加为一个多声道 WAV（不同采样率自动重采样）；峰值超过 0.98 时默认整体缩放防削波。</div>
                <textarea class="b3-text-field" id="syfe-audiotools-merge-paths" rows="2" style="width:100%;box-sizing:border-box;" placeholder="每行一个其他音频路径（可留空，仅合并当前音频）"></textarea>
                <div class="syfe-audio-tools__row">
                    <label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="syfe-audiotools-merge-norm" checked> 峰值防削波</label>
                    <button class="b3-button b3-button--outline" id="syfe-audiotools-merge">合并为多轨 WAV</button>
                </div>
            </div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">切分音频</div>
                <div class="syfe-audio-tools__row">
                    <label>每段时长（秒）
                        <input class="b3-text-field" id="syfe-audiotools-part" type="number" min="1" step="1" value="60">
                    </label>
                    <button class="b3-button b3-button--outline" id="syfe-audiotools-split">按段切分为 WAV</button>
                </div>
                <div class="syfe-audio-tools__hint">按固定秒数切成 <code>原名-part1.wav</code>、<code>原名-part2.wav</code>…，适合长录音、会议与课程录音。</div>
            </div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">清理音频（另存 WAV 副本）</div>
                <div class="syfe-audio-tools__row">
                    <label>高通滤波 Hz
                        <input class="b3-text-field" id="syfe-audiotools-hp" type="number" step="10" value="${DEFAULT_AUDIO_CLEANUP.highPassHz}">
                    </label>
                    <label>噪声门 dBFS
                        <input class="b3-text-field" id="syfe-audiotools-gate" type="number" step="1" value="${DEFAULT_AUDIO_CLEANUP.noiseGateDb}">
                    </label>
                    <label>响度归一化 dBFS
                        <input class="b3-text-field" id="syfe-audiotools-norm" type="number" step="1" value="${DEFAULT_AUDIO_CLEANUP.normalizeDb}">
                    </label>
                </div>
                <button class="b3-button b3-button--outline" id="syfe-audiotools-clean">清理并另存 WAV</button>
                <div class="syfe-audio-tools__hint">高通滤除低频轰鸣（设 0 关闭），噪声门压低静音段底噪（设 0 关闭），响度归一化统一音量（设 -100 关闭）。</div>
            </div>
            <div class="syfe-audio-tools__status" id="syfe-audiotools-status">准备就绪</div>
            <div class="syfe-audio-tools__outputs" id="syfe-audiotools-outputs"></div>
        </div>`,
        width: "760px",
        height: "720px",
    });
    const el = dialog.element;
    const outDirInput = el.querySelector("#syfe-audiotools-outdir") as HTMLInputElement;
    const channelSelect = el.querySelector("#syfe-audiotools-channel") as HTMLSelectElement;
    const partInput = el.querySelector("#syfe-audiotools-part") as HTMLInputElement;
    const hpInput = el.querySelector("#syfe-audiotools-hp") as HTMLInputElement;
    const gateInput = el.querySelector("#syfe-audiotools-gate") as HTMLInputElement;
    const normInput = el.querySelector("#syfe-audiotools-norm") as HTMLInputElement;
    const mergePathsInput = el.querySelector("#syfe-audiotools-merge-paths") as HTMLTextAreaElement;
    const mergeNormInput = el.querySelector("#syfe-audiotools-merge-norm") as HTMLInputElement;
    const convertBtn = el.querySelector("#syfe-audiotools-convert") as HTMLButtonElement;
    const splitBtn = el.querySelector("#syfe-audiotools-split") as HTMLButtonElement;
    const cleanBtn = el.querySelector("#syfe-audiotools-clean") as HTMLButtonElement;
    const mergeBtn = el.querySelector("#syfe-audiotools-merge") as HTMLButtonElement;
    const statusEl = el.querySelector("#syfe-audiotools-status") as HTMLElement;
    const outputsEl = el.querySelector("#syfe-audiotools-outputs") as HTMLElement;
    const buttons = [convertBtn, splitBtn, cleanBtn, mergeBtn];

    const setBusy = (busy: boolean) => {
        buttons.forEach(btn => {
            btn.disabled = busy;
        });
    };
    const addOutputs = (paths: string[]) => {
        for (const path of paths) {
            const row = document.createElement("div");
            row.className = "syfe-audio-tools__output";
            row.dataset.path = path;
            const span = document.createElement("code");
            span.textContent = path;
            const copy = document.createElement("button");
            copy.className = "b3-button b3-button--text";
            copy.textContent = "复制路径";
            copy.addEventListener("click", async () => {
                await copyText(path);
                showMessage("已复制路径", 1800, "info");
            });
            const open = document.createElement("button");
            open.className = "b3-button b3-button--text";
            open.textContent = "打开";
            open.addEventListener("click", () => {
                try {
                    if (typeof plugin?.openFile === "function") plugin.openFile(path);
                    else showMessage("当前入口不支持直接打开", 2200, "info");
                } catch (e: any) {
                    showMessage(`打开失败：${e?.message || e}`, 3000, "error");
                }
            });
            row.append(span, open, copy);
            outputsEl.prepend(row);
        }
    };
    const outDir = () => outDirInput.value.trim();
    const channelMode = () => normalizeChannelMode(channelSelect?.value);

    convertBtn.addEventListener("click", async () => {
        setBusy(true);
        statusEl.textContent = "正在解码并转换为 WAV…";
        try {
            const res = await convertAudioFileToWav(audioPath, outDir(), channelMode());
            statusEl.textContent = `转换完成：${res.path}`;
            addOutputs([res.path]);
        } catch (e: any) {
            statusEl.textContent = `转换失败：${e?.message || e}`;
            showMessage(`转换失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });

    splitBtn.addEventListener("click", async () => {
        const seconds = Number(partInput.value);
        if (!isFinite(seconds) || seconds <= 0) {
            statusEl.textContent = "每段时长必须大于 0 秒";
            return;
        }
        setBusy(true);
        statusEl.textContent = `正在按每段 ${seconds} 秒切分…`;
        try {
            const paths = await splitAudioFile(audioPath, seconds, outDir());
            statusEl.textContent = `切分完成：共 ${paths.length} 段 -> ${paths.join("，")}`;
            addOutputs(paths);
            showMessage(`已切分为 ${paths.length} 个 WAV 文件`, 2500, "info");
        } catch (e: any) {
            statusEl.textContent = `切分失败：${e?.message || e}`;
            showMessage(`切分失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });

    cleanBtn.addEventListener("click", async () => {
        const hp = Number(hpInput.value);
        const gate = Number(gateInput.value);
        const norm = Number(normInput.value);
        setBusy(true);
        statusEl.textContent = "正在应用高通滤波、噪声门与响度归一化…";
        try {
            const res = await cleanupAudioFile(audioPath, {
                highPassHz: isFinite(hp) ? hp : DEFAULT_AUDIO_CLEANUP.highPassHz,
                noiseGateDb: isFinite(gate) ? gate : DEFAULT_AUDIO_CLEANUP.noiseGateDb,
                normalizeDb: isFinite(norm) ? norm : DEFAULT_AUDIO_CLEANUP.normalizeDb,
                channelMode: channelMode(),
            }, outDir());
            statusEl.textContent = `清理完成：${res.path}`;
            addOutputs([res.path]);
            showMessage("已生成清理后的 WAV 副本", 2500, "info");
        } catch (e: any) {
            statusEl.textContent = `清理失败：${e?.message || e}`;
            showMessage(`清理失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });
    mergeBtn.addEventListener("click", async () => {
        const extra = mergePathsInput.value
            .split(/\r?\n|,|，/)
            .map(s => s.trim())
            .filter(Boolean);
        const paths = [audioPath, ...extra];
        setBusy(true);
        statusEl.textContent = `正在合并 ${paths.length} 条音轨…`;
        try {
            const res = await mergeAudioFiles(paths, outDir(), {
                channelMode: channelMode(),
                normalize: mergeNormInput.checked,
            });
            statusEl.textContent = `合并完成：${res.tracks} 轨 · ${res.channels} 声道 · ${res.sampleRate} Hz -> ${res.path}`;
            addOutputs([res.path]);
            showMessage(`已合并 ${res.tracks} 条音轨`, 2500, "info");
        } catch (e: any) {
            statusEl.textContent = `合并失败：${e?.message || e}`;
            showMessage(`合并失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });

    return dialog;
}