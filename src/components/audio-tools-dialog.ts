// 音频工具对话框：离线格式转换（MP3/FLAC/Opus/AAC）、转换为 WAV、按秒切分、清理（高通/噪声门/响度归一化）。
import {Dialog, showMessage} from "siyuan";
import {
    AUDIO_ENCODE_BITRATES_KBPS,
    AUDIO_ENCODING_FORMATS,
    ChannelMode,
    convertAudioFileToFormat,
    convertAudioFileToWav,
    getAudioEncodeBitrateFloorKbps,
    getAudioEncodingDescriptor,
    listWavSampleFormats,
    mergeAudioFiles,
    normalizeChannelMode,
    splitAudioFileByCuts,
    chapterCutsFromMarks,
    type AudioSplitCut,
    WavSampleFormat,
    probeAudioEncodingSupport,
    splitAudioFile,
    takesAudioEncodeBitrate,
} from "../utils/audio-tools";
import {
    finalizeAudioOutputLinks,
    normalizeAudioLinkAction,
    type FinalizeAudioOutputResult,
} from "../utils/audio-vault-links";
import {loadMarks} from "../utils/media-marks";
import {
    CLEANUP_GATE_STEP_DB,
    CLEANUP_HIGHPASS_STEP_HZ,
    CLEANUP_LEVELING_STEP_DB,
    MAX_CLEANUP_GATE_THRESHOLD_DB,
    MAX_CLEANUP_HIGHPASS_HZ,
    MAX_CLEANUP_LEVELING_MAKEUP_DB,
    MIN_CLEANUP_GATE_THRESHOLD_DB,
    MIN_CLEANUP_HIGHPASS_HZ,
    MIN_CLEANUP_LEVELING_MAKEUP_DB,
    describeAudioCleanupResult,
    hasActiveChange,
    normalizeAudioDspConfig,
    resolveAudioDspConfig,
    runAudioCleanupFlow,
} from "../utils/audio-cleanup";
import {copyText} from "./file-tree";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openAudioToolsDialog(plugin: any, audioPath: string): Dialog {
    const cleanupDefaults = resolveAudioDspConfig(plugin?.config || {});
    const encodeFormats = AUDIO_ENCODING_FORMATS.filter(item => item.id !== "wav");
    const encodeFormatOptions = encodeFormats
        .map(item => `<option value="${esc(item.id)}">${esc(item.label)}</option>`)
        .join("");
    const bitrateOptions = AUDIO_ENCODE_BITRATES_KBPS
        .map(kbps => `<option value="${kbps}"${kbps === 128 ? " selected" : ""}>${kbps} kbps</option>`)
        .join("");
    const wavFormatOptions = listWavSampleFormats()
        .map(item => `<option value="${esc(item.id)}"${item.id === WavSampleFormat.Int16 ? " selected" : ""}>${esc(item.label)}</option>`)
        .join("");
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
                        <option value="${ChannelMode.Source}"${cleanupDefaults.channelMode === ChannelMode.Source ? " selected" : ""}>保留原声道</option>
                        <option value="${ChannelMode.MonoMix}"${cleanupDefaults.channelMode === ChannelMode.MonoMix ? " selected" : ""}>混合为单声道（全部声道平均）</option>
                        <option value="${ChannelMode.MonoLeft}"${cleanupDefaults.channelMode === ChannelMode.MonoLeft ? " selected" : ""}>仅左声道（保留第 1 声道）</option>
                        <option value="${ChannelMode.MonoRight}"${cleanupDefaults.channelMode === ChannelMode.MonoRight ? " selected" : ""}>仅右声道（保留第 2 声道，单声道输入自动退化）</option>
                    </select>
                </label>
                <label>WAV 输出位深（转换/切分/合并/清理）
                    <select class="b3-select" id="syfe-audiotools-wavfmt">${wavFormatOptions}</select>
                </label>
                <label>笔记链接处理（转换/切分/清理）
                    <select class="b3-select" id="syfe-audiotools-linkaction">
                        <option value="replace" selected>替换源链接</option>
                        <option value="after">保留源链接，并在其后追加新链接</option>
                        <option value="none">不改动笔记链接</option>
                    </select>
                </label>
            </div>
            <div class="syfe-audio-tools__row">
                <label style="display:flex;flex-direction:row;align-items:center;gap:6px;"><input type="checkbox" id="syfe-audiotools-delete-source"> 处理后删除源文件（转换/切分/清理共用；仅“替换源链接”且笔记链接全部更新时删除）</label>
            </div>
            <div class="syfe-audio-tools__hint">链接处理会扫描工作空间下所有 .md 文件（不读写 .sy 文档），覆盖未打开的笔记；frontmatter 属性链接只计数不改写。</div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">转换音频格式（离线编码）</div>
                <div class="syfe-audio-tools__row">
                    <label>目标格式
                        <select class="b3-select" id="syfe-audiotools-format">${encodeFormatOptions}</select>
                    </label>
                    <label id="syfe-audiotools-bitrate-wrap">码率
                        <select class="b3-select" id="syfe-audiotools-bitrate">${bitrateOptions}</select>
                    </label>
                    <button class="b3-button b3-button--outline" id="syfe-audiotools-encode" disabled>转换格式</button>
                </div>
                <div class="syfe-audio-tools__hint" id="syfe-audiotools-encode-cap">正在探测编码能力…</div>
                <div class="syfe-audio-tools__hint">离线使用 Mediabunny + WebCodecs 编码，不依赖 ffmpeg；MP3/FLAC 使用内置扩展编码器，Opus/AAC 需要当前内核支持 WebCodecs AudioEncoder。WAV 请使用下方专用按钮；默认不修改原文件，勾选上方删除源文件时按笔记链接动作收尾。</div>
            </div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">转换为 WAV</div>
                <div class="syfe-audio-tools__hint">将当前音频解码后另存为标准 PCM WAV（可按上方声道处理降混），默认不改原文件。</div>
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
                <div class="syfe-audio-tools__row">
                    <button class="b3-button b3-button--outline" id="syfe-audiotools-split-chapters" disabled>按章节切分为 WAV</button>
                </div>
                <div class="syfe-audio-tools__hint" id="syfe-audiotools-chapter-hint">正在读取章节…</div>
            </div>
            <div class="syfe-audio-tools__card">
                <div class="syfe-audio-tools__title">清理音频（另存处理后 WAV 副本）</div>
                <div class="syfe-audio-tools__row syfe-audio-tools__stages">
                    <label class="syfe-audio-tools__stage">
                        <span><input type="checkbox" id="syfe-audiotools-hp-enabled"${cleanupDefaults.highPass.enabled ? " checked" : ""}> 高通滤波</span>
                        <input class="b3-text-field" id="syfe-audiotools-hp" type="number" min="${MIN_CLEANUP_HIGHPASS_HZ}" max="${MAX_CLEANUP_HIGHPASS_HZ}" step="${CLEANUP_HIGHPASS_STEP_HZ}" value="${cleanupDefaults.highPass.hz}" title="截止频率 Hz">
                    </label>
                    <label class="syfe-audio-tools__stage">
                        <span><input type="checkbox" id="syfe-audiotools-gate-enabled"${cleanupDefaults.gate.enabled ? " checked" : ""}> 噪声门</span>
                        <input class="b3-text-field" id="syfe-audiotools-gate" type="number" min="${MIN_CLEANUP_GATE_THRESHOLD_DB}" max="${MAX_CLEANUP_GATE_THRESHOLD_DB}" step="${CLEANUP_GATE_STEP_DB}" value="${cleanupDefaults.gate.thresholdDb}" title="阈值 dBFS">
                    </label>
                    <label class="syfe-audio-tools__stage">
                        <span><input type="checkbox" id="syfe-audiotools-level-enabled"${cleanupDefaults.leveling.enabled ? " checked" : ""}> 响度电平</span>
                        <input class="b3-text-field" id="syfe-audiotools-norm" type="number" min="${MIN_CLEANUP_LEVELING_MAKEUP_DB}" max="${MAX_CLEANUP_LEVELING_MAKEUP_DB}" step="${CLEANUP_LEVELING_STEP_DB}" value="${cleanupDefaults.leveling.makeupDb}" title="补偿增益 dB">
                    </label>
                </div>
                <div class="syfe-audio-tools__row">
                    <span class="syfe-audio-tools__hint">删源时替换全库 .md 源链接；不删源时可替换或追加，具体由上方“笔记链接处理”决定。</span>
                </div>
                <button class="b3-button b3-button--outline" id="syfe-audiotools-clean">清理并另存处理后 WAV</button>
                <div class="syfe-audio-tools__hint">高通滤波去除低频轰鸣（20–300 Hz）；噪声门压低阈值以下底噪（-80–-20 dBFS，带滞回和平滑）；响度电平使用动态压缩并加补偿增益（0–24 dB）；至少启用一个阶段或选择单声道选项。处理后按上方链接动作更新工作空间 .md 笔记中的源音频链接。</div>
            </div>
            <div class="syfe-audio-tools__status" id="syfe-audiotools-status">准备就绪</div>
            <div class="syfe-audio-tools__outputs" id="syfe-audiotools-outputs"></div>
        </div>`,
        width: "760px",
        height: "800px",
    });
    const el = dialog.element;
    const outDirInput = el.querySelector("#syfe-audiotools-outdir") as HTMLInputElement;
    const channelSelect = el.querySelector("#syfe-audiotools-channel") as HTMLSelectElement;
    const wavFormatSelect = el.querySelector("#syfe-audiotools-wavfmt") as HTMLSelectElement;
    const formatSelect = el.querySelector("#syfe-audiotools-format") as HTMLSelectElement;
    const bitrateSelect = el.querySelector("#syfe-audiotools-bitrate") as HTMLSelectElement;
    const bitrateWrap = el.querySelector("#syfe-audiotools-bitrate-wrap") as HTMLElement;
    const encodeCapEl = el.querySelector("#syfe-audiotools-encode-cap") as HTMLElement;
    const encodeBtn = el.querySelector("#syfe-audiotools-encode") as HTMLButtonElement;
    const partInput = el.querySelector("#syfe-audiotools-part") as HTMLInputElement;
    const hpInput = el.querySelector("#syfe-audiotools-hp") as HTMLInputElement;
    const hpEnabledInput = el.querySelector("#syfe-audiotools-hp-enabled") as HTMLInputElement;
    const gateInput = el.querySelector("#syfe-audiotools-gate") as HTMLInputElement;
    const gateEnabledInput = el.querySelector("#syfe-audiotools-gate-enabled") as HTMLInputElement;
    const levelInput = el.querySelector("#syfe-audiotools-norm") as HTMLInputElement;
    const levelEnabledInput = el.querySelector("#syfe-audiotools-level-enabled") as HTMLInputElement;
    const deleteSourceInput = el.querySelector("#syfe-audiotools-delete-source") as HTMLInputElement;
    const linkActionSelect = el.querySelector("#syfe-audiotools-linkaction") as HTMLSelectElement;
    const splitChaptersBtn = el.querySelector("#syfe-audiotools-split-chapters") as HTMLButtonElement;
    const chapterHintEl = el.querySelector("#syfe-audiotools-chapter-hint") as HTMLElement;
    const mergePathsInput = el.querySelector("#syfe-audiotools-merge-paths") as HTMLTextAreaElement;
    const mergeNormInput = el.querySelector("#syfe-audiotools-merge-norm") as HTMLInputElement;
    const convertBtn = el.querySelector("#syfe-audiotools-convert") as HTMLButtonElement;
    const splitBtn = el.querySelector("#syfe-audiotools-split") as HTMLButtonElement;
    const cleanBtn = el.querySelector("#syfe-audiotools-clean") as HTMLButtonElement;
    const mergeBtn = el.querySelector("#syfe-audiotools-merge") as HTMLButtonElement;
    const statusEl = el.querySelector("#syfe-audiotools-status") as HTMLElement;
    const outputsEl = el.querySelector("#syfe-audiotools-outputs") as HTMLElement;
    const buttons = [convertBtn, splitBtn, cleanBtn, mergeBtn, encodeBtn];

    let busy = false;
    let encodeCapSupported = false;
    let probeSeq = 0;
    let chapterCuts: AudioSplitCut[] = [];

    const linkAction = () => normalizeAudioLinkAction(linkActionSelect?.value);
    const deleteSource = () => deleteSourceInput?.checked === true;
    const refreshChapterButton = () => {
        if (!splitChaptersBtn) return;
        splitChaptersBtn.disabled = busy || chapterCuts.length === 0;
    };
    const collectLinkNotes = (fin: FinalizeAudioOutputResult, requestedDelete: boolean): string[] => {
        const notes: string[] = [];
        if (fin.linkAction !== "none" && fin.updatedPaths.length > 0) {
            notes.push(`已更新 ${fin.updatedPaths.length} 篇笔记链接`);
        }
        const frontmatter = fin.vaultLink?.frontmatterReferences || 0;
        if (frontmatter > 0) notes.push(`${frontmatter} 个属性链接未改写`);
        const failed = fin.vaultLink?.failedNotes || 0;
        if (failed > 0) notes.push(`${failed} 篇笔记更新失败`);
        if (fin.linkError) notes.push(`链接更新失败：${fin.linkError}`);
        if (requestedDelete) {
            notes.push(fin.sourceKept ? (fin.sourceKeptReason || "源文件已保留") : "已删除源文件");
        }
        return notes;
    };
    const finalizeOutputs = async (paths: string[]): Promise<string[]> => {
        const requestedDelete = deleteSource();
        const fin = await finalizeAudioOutputLinks(plugin, audioPath, paths, {
            linkAction: linkAction(),
            deleteSource: requestedDelete,
        });
        return collectLinkNotes(fin, requestedDelete);
    };

    void (async () => {
        try {
            const marks = await loadMarks(plugin, audioPath);
            chapterCuts = chapterCutsFromMarks(marks as any);
            if (chapterCuts.length > 0) {
                const preview = chapterCuts.slice(0, 4).map(cut => `${cut.title || "未命名章节"} @ ${cut.startSeconds}s`).join("，");
                chapterHintEl.textContent = `已读取 ${chapterCuts.length} 个章节：${preview}${chapterCuts.length > 4 ? "…" : ""}`;
            } else {
                chapterHintEl.textContent = "当前音频尚无章节，请先在媒体页签的标记面板添加章节。";
            }
        } catch (e: any) {
            chapterCuts = [];
            chapterHintEl.textContent = `读取章节失败：${e?.message || e}`;
        }
        refreshChapterButton();
    })();
    refreshChapterButton();

    const refreshEncodeState = () => {
        const lossless = !takesAudioEncodeBitrate(formatSelect.value);
        bitrateWrap.style.display = lossless ? "none" : "";
        bitrateSelect.disabled = busy || lossless;
        encodeBtn.disabled = busy || !encodeCapSupported;
    };
    const setBusy = (value: boolean) => {
        busy = value;
        buttons.forEach(btn => {
            btn.disabled = value;
        });
        refreshEncodeState();
        refreshChapterButton();
    };

    const runEncodeProbe = async () => {
        const seq = ++probeSeq;
        const fmt = formatSelect.value;
        encodeCapSupported = false;
        encodeCapEl.textContent = "正在探测编码能力…";
        refreshEncodeState();
        try {
            const res = await probeAudioEncodingSupport(fmt, {
                numberOfChannels: channelMode() === ChannelMode.Source ? 2 : 1,
                bitrate: Number(bitrateSelect.value) * 1000,
            });
            if (seq !== probeSeq) return;
            encodeCapSupported = res.supported;
            encodeCapEl.textContent = res.supported
                ? `编码器可用：${res.encoder}`
                : `当前环境不可用：${res.reason || "该格式无法编码"}`;
        } catch (e: any) {
            if (seq !== probeSeq) return;
            encodeCapEl.textContent = `当前环境不可用：${e?.message || e}`;
        }
        refreshEncodeState();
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
    const wavFormat = () => wavFormatSelect?.value || WavSampleFormat.Int16;
    const syncBitrateFloor = (fmt: string) => {
        const floor = getAudioEncodeBitrateFloorKbps(fmt);
        const previous = Number(bitrateSelect.value) || 128;
        const allowed = AUDIO_ENCODE_BITRATES_KBPS.filter(kbps => kbps >= floor);
        bitrateSelect.innerHTML = allowed.map(kbps => `<option value="${kbps}">${kbps} kbps</option>`).join("");
        const wanted = Math.max(floor, previous);
        const chosen = allowed.includes(wanted) ? wanted : (allowed.find(kbps => kbps === 128) || allowed[0] || 128);
        bitrateSelect.value = String(chosen);
    };

    formatSelect?.addEventListener("change", () => {
        syncBitrateFloor(formatSelect.value);
        refreshEncodeState();
        void runEncodeProbe();
    });
    bitrateSelect?.addEventListener("change", () => {
        void runEncodeProbe();
    });
    channelSelect?.addEventListener("change", () => {
        void runEncodeProbe();
    });
    syncBitrateFloor(formatSelect.value);
    refreshEncodeState();
    void runEncodeProbe();

    encodeBtn.addEventListener("click", async () => {
        const fmt = formatSelect.value;
        const desc = getAudioEncodingDescriptor(fmt);
        const label = desc ? desc.id.toUpperCase() : fmt.toUpperCase();
        setBusy(true);
        statusEl.textContent = `正在解码并编码为 ${label}…`;
        try {
            const res = await convertAudioFileToFormat(audioPath, fmt, outDir(), {
                bitrate: Number(bitrateSelect.value) * 1000,
                channelMode: channelMode(),
                onProgress: percent => {
                    statusEl.textContent = `正在编码为 ${label}… ${Math.round(percent)}%`;
                },
            });
            const notes = await finalizeOutputs([res.path]);
            statusEl.textContent = `转换完成：${res.path}（${label}，${res.bytes.length} 字节）${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
            addOutputs([res.path]);
            showMessage(`已转换为 ${label}`, 2500, "info");
        } catch (e: any) {
            statusEl.textContent = `转换失败：${e?.message || e}`;
            showMessage(`转换失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });

    convertBtn.addEventListener("click", async () => {
        setBusy(true);
        statusEl.textContent = "正在解码并转换为 WAV…";
        try {
            const res = await convertAudioFileToWav(audioPath, outDir(), channelMode(), wavFormat());
            const fmtDesc = listWavSampleFormats().find(item => item.id === wavFormat());
            const notes = await finalizeOutputs([res.path]);
            statusEl.textContent = `转换完成：${res.path}（${fmtDesc?.shortLabel || wavFormat()}）${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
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
            const paths = await splitAudioFile(audioPath, seconds, outDir(), wavFormat());
            const notes = await finalizeOutputs(paths);
            statusEl.textContent = `切分完成：共 ${paths.length} 段 -> ${paths.join("，")}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
            addOutputs(paths);
            showMessage(`已切分为 ${paths.length} 个 WAV 文件`, 2500, "info");
        } catch (e: any) {
            statusEl.textContent = `切分失败：${e?.message || e}`;
            showMessage(`切分失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });

    splitChaptersBtn.addEventListener("click", async () => {
        if (!chapterCuts.length) {
            statusEl.textContent = "当前音频没有章节，无法按章节切分";
            showMessage("当前音频没有章节，请先在媒体页签添加章节", 3000, "info");
            return;
        }
        setBusy(true);
        statusEl.textContent = `正在按 ${chapterCuts.length} 个章节切分…`;
        try {
            const paths = await splitAudioFileByCuts(audioPath, chapterCuts, outDir(), wavFormat());
            const notes = await finalizeOutputs(paths);
            statusEl.textContent = `按章节切分完成：共 ${paths.length} 段 -> ${paths.join("，")}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
            addOutputs(paths);
            showMessage(`已按章节切分为 ${paths.length} 个 WAV 文件`, 2500, "info");
        } catch (e: any) {
            statusEl.textContent = `按章节切分失败：${e?.message || e}`;
            showMessage(`按章节切分失败：${e?.message || e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    });

    cleanBtn.addEventListener("click", async () => {
        const config = normalizeAudioDspConfig({
            highPass: {enabled: hpEnabledInput.checked, hz: Number(hpInput.value)},
            gate: {enabled: gateEnabledInput.checked, thresholdDb: Number(gateInput.value)},
            leveling: {enabled: levelEnabledInput.checked, makeupDb: Number(levelInput.value)},
            channelMode: channelMode(),
        });
        if (!hasActiveChange(config)) {
            statusEl.textContent = "请至少启用一个处理阶段，或选择单声道声道选项";
            showMessage("请至少启用一个处理阶段，或选择单声道选项", 3000, "info");
            return;
        }
        setBusy(true);
        statusEl.textContent = "正在应用高通滤波、噪声门与响度电平…";
        try {
            const deleteRequested = deleteSource();
            const res = await runAudioCleanupFlow(plugin, audioPath, config, {
                outDir: outDir(),
                deleteSource: deleteRequested,
                linkNote: true,
                linkAction: linkAction(),
                wavFormat: wavFormat(),
            });
            const notes: string[] = [];
            if (res.linkedNotePaths.length > 0) notes.push(`已更新 ${res.linkedNotePaths.length} 篇笔记链接`);
            const frontmatter = res.vaultLink?.frontmatterReferences || 0;
            if (frontmatter > 0) notes.push(`${frontmatter} 个属性链接未改写`);
            if (deleteRequested) notes.push(res.sourceKept ? (res.sourceKeptReason || "源文件已保留") : "已删除源文件");
            statusEl.textContent = `清理完成：${res.outputPath}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
            addOutputs([res.outputPath]);
            showMessage(describeAudioCleanupResult(res), 3000, res.sourceKept ? "error" : "info");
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
                wavFormat: wavFormat(),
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