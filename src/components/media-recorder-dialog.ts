// 媒体录制(media-journal / audio-recorder 的合并实现)
// 麦克风 / 摄像头 / 屏幕 三种来源,MediaRecorder 录制后写入思源 assets。
// 参考 audio-recorder 补充分块崩溃恢复、多轨录音（最多 8 路）、系统音频混录与快速口述到笔记。
// 不依赖第三方库;屏幕/系统音频会走系统选择器,取消或权限被拒时只提示,不产生文件。
import {Dialog, showMessage} from "siyuan";
import {uploadAsset} from "../api/file";
import {insertMarkdownIntoVisibleTab, insertMarkdownIntoVisibleEditableTab, replaceRecordingPlaceholdersInMarkdown} from "../tabs/markdown-tab";
import {getAttachmentAssetsDirPath, normalizeAttachmentDir} from "../utils/attachment-location";
import {
    AUDIO_TRANSCRIBE_ENGINE_DEFAULTS,
    audioTranscribeReady,
    describeQuickNoteTranscriptionSettings,
    loadAudioTranscribeSettings,
    quickNoteTranscribeSettings,
    rewriteTranscriptText,
    saveAudioTranscribeSettings,
    transcribeAudioBlob,
    type AudioTranscribeEngine,
    type AudioTranscribeSettings,
} from "../utils/audio-transcribe";
import {
    ChannelMode,
    WavSampleFormat,
    clampTrackGainDb,
    clampTrackPan,
    decodeAudioBuffer,
    detectSilentChannelInBlob,
    downmixAudioBuffer,
    encodeWav,
    isMonoChannelMode,
    monoPickIndex,
    normalizeChannelMode,
    normalizeTrackProcessingMode,
    normalizeWavSampleFormat,
    panGains,
    trackGainFactor,
    trackProcessingConstraints,
    type AudioProcessingConstraints,
    type SilentChannelResult,
    type TrackProcessingMode,
} from "../utils/audio-tools";
import {
    PcmCaptureRecorder,
    buildPcmWavBlob,
    normalizePcmCaptureMeta,
    type PcmWavMeta,
} from "../utils/audio-pcm-capture";
import {
    buildQuickNoteRewriteInstruction,
    loadQuickNoteConfig,
    migrateLegacyQuickNoteRewrite,
    normalizeQuickNoteConfig,
    resolveQuickNoteProfile,
    resolveQuickNoteProfileForRun,
    saveQuickNoteConfig,
    selectQuickNoteProfile,
    type QuickNoteConfig,
} from "../utils/audio-quicknote";
import {openQuickNoteProfilesDialog} from "./quick-note-profiles-dialog";
import {updateMarks} from "../utils/media-marks";
import {loadMediaPrefs} from "../utils/media-prefs";
import {videoEmbedMarkdown} from "../utils/media-video-embed";
import {
    formatMediaClock,
    recordingPlaceholder,
    renderTimestampTemplate,
    resolveRecordingPlaceholderLink,
} from "../utils/media-note-templates";
import {
    clampSplitMinutes,
    formatInputLevelDb,
    formatRecordedBytes,
    inputLevelPercent,
    locateMarkerInParts,
    planRecordedAudioAutoSplit,
    resolveAutoSplitConfig,
    rmsOfSamples,
    sanitizeSplitPartSuffix,
} from "../utils/audio-recording-extras";
import {
    appendRecoveryChunk,
    createRecoverySession,
    deleteRecoverySession,
    findLatestRecoverableSession,
    formatRecoveryTime,
    pruneRecoverySessions,
    recoveryModeLabel,
    type RecordingMode,
    type RecoverySessionData,
    type RecoveryTrackBlob,
} from "../utils/media-recording-recovery";

type MediaMode = RecordingMode;
type Quality = "low" | "normal" | "high";
type MultiTrackOutput = "single" | "separate";
type RecordFormat = "webm" | "wav";

const MEDIA_CONFIG_KEY = "media-journal.json";
const MAX_MULTI_TRACKS = 8;

interface MediaJournalConfig {
    version: 2;
    saveDir: string;
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
    audioDeviceId: string;
    recordingChannels: ChannelMode;
    detectSilentChannelOnSave: boolean;
    multiTrack: boolean;
    multiTrackDevices: string[];
    multiTrackOutput: MultiTrackOutput;
    captureSystemAudio: boolean;
    quickNoteRewrite: boolean;
    inputGainDb: number;
    systemGainDb: number;
    trackGains: Record<string, number>;
    inputPan: number;
    systemPan: number;
    trackPans: Record<string, number>;
    trackChannels: Record<string, ChannelMode>;
    trackProcessing: Record<string, TrackProcessingMode>;
    /** 录音保存时按固定时长自动分片为 WAV（参考 audio-recorder AudioSplitter）。 */
    autoSplitEnabled: boolean;
    splitChunkMinutes: number;
    splitPartSuffix: string;
    /** 录音输出格式：webm 压缩（默认）或 wav 原始 PCM 直录（桌面）。 */
    recordFormat: RecordFormat;
    /** 原始 PCM 直录 WAV 的采样位深（16/24 位整数或 32 位浮点）。 */
    recordWavFormat: WavSampleFormat;
}

const DEFAULT_MEDIA_CONFIG: MediaJournalConfig = {
    version: 2,
    saveDir: "",
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    audioDeviceId: "",
    recordingChannels: ChannelMode.Source,
    detectSilentChannelOnSave: true,
    multiTrack: false,
    multiTrackDevices: [],
    multiTrackOutput: "single",
    captureSystemAudio: false,
    quickNoteRewrite: false,
    inputGainDb: 0,
    systemGainDb: 0,
    trackGains: {},
    inputPan: 0,
    systemPan: 0,
    trackPans: {},
    trackChannels: {},
    trackProcessing: {},
    autoSplitEnabled: false,
    splitChunkMinutes: 15,
    splitPartSuffix: "part",
    recordFormat: "webm",
    recordWavFormat: WavSampleFormat.Int16,
};

const QUALITY: Record<Quality, {
    label: string;
    width: number;
    height: number;
    fps: number;
    videoBitsPerSecond: number;
    audioBitsPerSecond: number;
}> = {
    low: {label: "低", width: 640, height: 360, fps: 15, videoBitsPerSecond: 500_000, audioBitsPerSecond: 64_000},
    normal: {label: "标准", width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2_000_000, audioBitsPerSecond: 128_000},
    high: {label: "高", width: 1920, height: 1080, fps: 30, videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 192_000},
};

function stamp(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pickMime(mode: MediaMode): string {
    const candidates = mode === "audio"
        ? ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]
        : ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
    for (const m of candidates) {
        if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
}

function extOf(mime: string): string {
    if (mime.includes("wav")) return "wav";
    if (mime.includes("ogg")) return "ogg";
    if (mime.includes("mp4")) return "mp4";
    return "webm";
}

function normalizeStoredDir(raw: string): string {
    const n = normalizeAttachmentDir(raw);
    return n.error ? "" : n.path;
}

function normalizeConfig(src: any): MediaJournalConfig {
    const devices = Array.isArray(src?.multiTrackDevices)
        ? Array.from(new Set(src.multiTrackDevices.map((v: any) => String(v || "")).filter(Boolean))).slice(0, MAX_MULTI_TRACKS)
        : [];
    const trackGains: Record<string, number> = {};
    if (src?.trackGains && typeof src.trackGains === "object" && !Array.isArray(src.trackGains)) {
        for (const [id, raw] of Object.entries(src.trackGains)) {
            if (!id) continue;
            const db = clampTrackGainDb(raw);
            if (db !== 0) trackGains[id] = db;
        }
    }
    const trackPans: Record<string, number> = {};
    if (src?.trackPans && typeof src.trackPans === "object" && !Array.isArray(src.trackPans)) {
        for (const [id, raw] of Object.entries(src.trackPans)) {
            if (!id) continue;
            const pan = clampTrackPan(raw);
            if (pan !== 0) trackPans[id] = pan;
        }
    }
    const trackChannels: Record<string, ChannelMode> = {};
    if (src?.trackChannels && typeof src.trackChannels === "object" && !Array.isArray(src.trackChannels)) {
        for (const [id, raw] of Object.entries(src.trackChannels)) {
            if (!id) continue;
            const mode = normalizeChannelMode(raw);
            if (mode !== ChannelMode.Source) trackChannels[id] = mode;
        }
    }
    const trackProcessing: Record<string, TrackProcessingMode> = {};
    if (src?.trackProcessing && typeof src.trackProcessing === "object" && !Array.isArray(src.trackProcessing)) {
        for (const [id, raw] of Object.entries(src.trackProcessing)) {
            if (!id) continue;
            const profile = normalizeTrackProcessingMode(raw);
            if (profile !== "global") trackProcessing[id] = profile;
        }
    }
    const autoSplit = resolveAutoSplitConfig(src);
    return {
        version: 2,
        saveDir: normalizeStoredDir(typeof src?.saveDir === "string" ? src.saveDir : ""),
        echoCancellation: src?.echoCancellation !== false,
        noiseSuppression: src?.noiseSuppression !== false,
        autoGainControl: src?.autoGainControl !== false,
        audioDeviceId: typeof src?.audioDeviceId === "string" ? src.audioDeviceId : "",
        recordingChannels: normalizeChannelMode(src?.recordingChannels),
        detectSilentChannelOnSave: src?.detectSilentChannelOnSave !== false,
        multiTrack: src?.multiTrack === true,
        multiTrackDevices: devices as string[],
        multiTrackOutput: src?.multiTrackOutput === "separate" ? "separate" : "single",
        captureSystemAudio: src?.captureSystemAudio === true,
        quickNoteRewrite: src?.quickNoteRewrite === true,
        inputGainDb: clampTrackGainDb(src?.inputGainDb),
        systemGainDb: clampTrackGainDb(src?.systemGainDb),
        trackGains,
        inputPan: clampTrackPan(src?.inputPan),
        systemPan: clampTrackPan(src?.systemPan),
        trackPans,
        trackChannels,
        trackProcessing,
        autoSplitEnabled: autoSplit.enabled,
        splitChunkMinutes: autoSplit.chunkMinutes,
        splitPartSuffix: autoSplit.suffix,
        recordFormat: src?.recordFormat === "wav" ? "wav" : "webm",
        recordWavFormat: normalizeWavSampleFormat(src?.recordWavFormat),
    };
}

async function loadMediaConfig(plugin?: any): Promise<MediaJournalConfig> {
    if (!plugin?.loadData) return {...DEFAULT_MEDIA_CONFIG, multiTrackDevices: []};
    try {
        const raw = await plugin.loadData(MEDIA_CONFIG_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        return normalizeConfig(src || {});
    } catch {
        return {...DEFAULT_MEDIA_CONFIG, multiTrackDevices: []};
    }
}

function stopStreamTracks(stream: MediaStream | null | undefined): void {
    try {
        stream?.getTracks().forEach(t => {
            try { t.stop(); } catch { /* ignore */ }
        });
    } catch { /* ignore */ }
}

interface TrackCaptureRecorder {
    state: RecordingState;
    mimeType: string;
    addEventListener(type: string, listener: (event: any) => void): void;
    start(timeslice?: number): void | Promise<void>;
    stop(): void | Promise<void>;
    pause(): void;
    resume(): void;
}

interface CaptureTrack {
    label: string;
    recorder: TrackCaptureRecorder;
    mime: string;
    chunks: BlobPart[];
    recordedBytes: number;
    seq: number;
    stopped: boolean;
    ownedStreams: MediaStream[];
    wavMeta?: PcmWavMeta | null;
}

interface AudioSource {
    label: string;
    stream: MediaStream;
    owned: MediaStream[];
    gainDb: number;
    pan: number;
    channelMode: ChannelMode;
}

const CHANNEL_MODE_OPTIONS: Array<{value: ChannelMode; label: string}> = [
    {value: ChannelMode.Source, label: "保留设备声道"},
    {value: ChannelMode.MonoMix, label: "单声道（混合）"},
    {value: ChannelMode.MonoLeft, label: "单声道（仅左）"},
    {value: ChannelMode.MonoRight, label: "单声道（仅右）"},
];

const TRACK_PROCESSING_OPTIONS: Array<{value: TrackProcessingMode; label: string}> = [
    {value: "global", label: "处理：跟随全局"},
    {value: "voice", label: "处理：语音（全开）"},
    {value: "raw", label: "处理：原始（全关）"},
];

function channelModeLabel(mode: ChannelMode): string {
    return CHANNEL_MODE_OPTIONS.find(o => o.value === mode)?.label || "保留设备声道";
}

export function openMediaRecorderDialog(plugin?: any): void {
    const dialog = new Dialog({
        title: "媒体录制",
        content: `<div class="b3-dialog__content syfe-recorder">
            <div class="syfe-recorder__modes">
                <button class="b3-button b3-button--outline syfe-recorder__mode is-active" data-mode="audio">麦克风</button>
                <button class="b3-button b3-button--outline syfe-recorder__mode" data-mode="camera">摄像头</button>
                <button class="b3-button b3-button--outline syfe-recorder__mode" data-mode="screen">屏幕</button>
                <label class="syfe-recorder__quality">质量
                    <select class="b3-select" id="syfe-recorder-quality">
                        <option value="low">低 · 省空间</option>
                        <option value="normal" selected>标准</option>
                        <option value="high">高 · 大文件</option>
                    </select>
                </label>
            </div>
            <div class="syfe-recorder__recovery" id="syfe-recorder-recovery" style="display:none">
                <span class="syfe-recorder__recovery-text" id="syfe-recorder-recovery-text"></span>
                <button class="b3-button b3-button--outline" id="syfe-recorder-recover" type="button">恢复上次录制</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-discard" type="button">丢弃</button>
            </div>
            <div class="syfe-recorder__options">
                <label class="syfe-recorder__dir">保存目录
                    <input class="b3-text-field" id="syfe-recorder-dir" placeholder="留空=附件保存目录">
                </label>
                <label class="syfe-recorder__device">麦克风
                    <select class="b3-select" id="syfe-recorder-device">
                        <option value="">系统默认</option>
                    </select>
                </label>
                <label class="syfe-recorder__quality">麦克风增益 dB
                    <input class="b3-text-field syfe-recorder__gain" type="number" id="syfe-recorder-input-gain" min="-24" max="24" step="1" value="0" title="单轨麦克风增益（-24 ~ +24 dB）">
                </label>
                <label class="syfe-recorder__quality">麦克风声像
                    <input class="b3-text-field syfe-recorder__gain" type="number" id="syfe-recorder-input-pan" min="-1" max="1" step="0.05" value="0" title="单轨麦克风声像：-1 最左，0 居中，+1 最右（平衡法）">
                </label>
                <label class="syfe-recorder__quality">麦克风声道
                    <select class="b3-select" id="syfe-recorder-channels" title="单轨/系统配对混音时的麦克风声道处理：保留设备布局、混合平均为单声道或仅保留左/右声道">
                        <option value="source">保留设备声道</option>
                        <option value="mono-mix">混为单声道（平均）</option>
                        <option value="mono-left">仅左声道</option>
                        <option value="mono-right">仅右声道</option>
                    </select>
                </label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-echo" checked> 麦克风回声消除</label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-noise" checked> 噪声抑制</label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-agc" checked> 自动增益控制</label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-silent" checked title="保存录音后解码检查是否双声道中有一路静音，并提示一键转为单声道"> 保存后检测静音声道</label>
            </div>
            <div class="syfe-recorder__options syfe-recorder__audio-extra" id="syfe-recorder-audio-extra">
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-multi"> 多轨录音（最多 8 路）</label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-system"> 录制系统音频（Windows，与麦克风混合）</label>
                <label class="syfe-recorder__quality">系统音频增益 dB
                    <input class="b3-text-field syfe-recorder__gain" type="number" id="syfe-recorder-system-gain" min="-24" max="24" step="1" value="0" title="系统音频轨增益（-24 ~ +24 dB）">
                </label>
                <label class="syfe-recorder__quality">系统音频声像
                    <input class="b3-text-field syfe-recorder__gain" type="number" id="syfe-recorder-system-pan" min="-1" max="1" step="0.05" value="0" title="系统音频轨声像：-1 最左，0 居中，+1 最右（平衡法）">
                </label>
                <label class="syfe-recorder__quality">多轨输出
                    <select class="b3-select" id="syfe-recorder-mtout">
                        <option value="single">合并为一条</option>
                        <option value="separate">每轨单独保存</option>
                    </select>
                </label>
                <label class="syfe-recorder__quality">录音输出格式
                    <select class="b3-select" id="syfe-recorder-format" title="WebM 走 MediaRecorder 压缩录音；WAV 使用 AudioWorklet 原始 PCM 直录（桌面端，更占空间但无需结束后解码转换）">
                        <option value="webm">WebM（压缩）</option>
                        <option value="wav">WAV（原始 PCM 直录）</option>
                    </select>
                </label>
                <label class="syfe-recorder__quality">WAV 位深
                    <select class="b3-select" id="syfe-recorder-wavformat" title="原始 PCM 直录 WAV 的采样格式：16 位整数省空间、24 位整数高动态、32 位浮点保留过载余量">
                        <option value="int16">16 位整数（默认）</option>
                        <option value="int24">24 位整数</option>
                        <option value="float32">32 位浮点</option>
                    </select>
                </label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-autosplit"> 保存时按固定时长自动分片为 WAV</label>
                <label class="syfe-recorder__quality">分片时长（分钟）
                    <input class="b3-text-field syfe-recorder__gain" type="number" id="syfe-recorder-split-minutes" min="1" max="180" step="1" value="15" title="每片最长分钟数（1–180）">
                </label>
                <label class="syfe-recorder__quality">分片后缀
                    <input class="b3-text-field syfe-recorder__gain" type="text" id="syfe-recorder-split-suffix" value="part" maxlength="24" title="仅允许字母、数字、下划线和连字符，文件名形如 录音-part1.wav" pattern="[A-Za-z0-9_-]+">
                </label>
            </div>
            <div class="syfe-recorder__mt" id="syfe-recorder-mt-panel" style="display:none">
                <div class="syfe-recorder__mt-title">选择多轨麦克风（勾选 2–8 个）</div>
                <div class="syfe-recorder__mt-devices" id="syfe-recorder-mt-devices"><span class="syfe-recorder__hint">正在读取音频输入设备…</span></div>
                <div class="syfe-recorder__hint">未勾选 2 个以上时无法开始多轨录音；输出为「每轨单独保存」时会分别生成「录音-…-轨1」等文件。每轨可单独设置声道、浏览器音频处理档位、增益与声像。</div>
            </div>
            <div class="syfe-recorder__stage">
                <video id="syfe-recorder-video" class="syfe-recorder__video" playsinline muted style="display:none"></video>
                <audio id="syfe-recorder-audio" class="syfe-recorder__audio" controls style="display:none"></audio>
                <div class="syfe-recorder__tracks" id="syfe-recorder-tracks" style="display:none"></div>
            </div>
            <div class="syfe-recorder__head">
                <button class="b3-button b3-button--outline" id="syfe-recorder-toggle">开始录制</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-pause" disabled>暂停</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-mark" type="button" disabled title="在当前录音时间点打一个书签标记，保存后写入 media-marks.json，并镜像到录音同目录的 <录音>.markers.json">打点</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-timestamp" type="button" disabled title="向当前可见 Markdown 笔记插入时间戳占位符；保存录音后自动回填为录音时间链接">时间戳</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-pip" disabled>画中画</button>
                <span class="syfe-recorder__time" id="syfe-recorder-time">00:00</span>
                <span class="syfe-orphan__status" id="syfe-recorder-status">准备就绪</span>
            </div>
            <div class="syfe-recorder__meter" id="syfe-recorder-meter">
                <span class="syfe-recorder__meter-label">输入电平</span>
                <span class="syfe-recorder__levelbar"><span class="syfe-recorder__levelfill" id="syfe-recorder-level-fill"></span></span>
                <span class="syfe-recorder__metervalue" id="syfe-recorder-level-text">-∞ dB</span>
                <span class="syfe-recorder__meter-label">已录</span>
                <span class="syfe-recorder__metervalue" id="syfe-recorder-size-text">0 B</span>
            </div>
            <div class="syfe-recorder__markers" id="syfe-recorder-markers" style="display:none"></div>
            <div class="syfe-recorder__actions">
                <button class="b3-button b3-button--outline" id="syfe-recorder-save" disabled>保存到资源</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-copy" disabled>复制链接</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-quicknote" type="button">快速口述…</button>
                <button class="b3-button b3-button--outline" id="syfe-recorder-mono-fix" type="button" style="display:none"></button>
                <label class="syfe-recorder__auto"><input type="checkbox" id="syfe-recorder-auto"> 保存后插入当前笔记</label>
                <label class="syfe-recorder__embed-width" title="插入笔记的视频嵌入宽度（120–2000px，留空自适应）">嵌入宽度 <input class="b3-text-field" type="number" id="syfe-recorder-embed-width" min="120" max="2000" step="10" placeholder="自动"> px</label>
            </div>
            <div class="syfe-orphan__status">屏幕/系统音频录制会弹出系统选择器；录制分块持续写入本机 IndexedDB，异常关闭或未保存关闭后可在下次打开恢复；保存成功后清理恢复数据。保存目录留空时跟随附件保存目录。</div>
        </div>`,
        width: "800px",
        height: "700px",
        destroyCallback: () => {
            dialogAlive = false;
            teardown();
        },
    });

    const modeButtons = Array.from(dialog.element.querySelectorAll<HTMLButtonElement>(".syfe-recorder__mode"));
    const qualitySelect = dialog.element.querySelector("#syfe-recorder-quality") as HTMLSelectElement;
    const videoEl = dialog.element.querySelector("#syfe-recorder-video") as HTMLVideoElement;
    const audioEl = dialog.element.querySelector("#syfe-recorder-audio") as HTMLAudioElement;
    const tracksEl = dialog.element.querySelector("#syfe-recorder-tracks") as HTMLElement;
    const toggleBtn = dialog.element.querySelector("#syfe-recorder-toggle") as HTMLButtonElement;
    const pauseBtn = dialog.element.querySelector("#syfe-recorder-pause") as HTMLButtonElement;
    const markBtn = dialog.element.querySelector("#syfe-recorder-mark") as HTMLButtonElement;
    const tsBtn = dialog.element.querySelector("#syfe-recorder-timestamp") as HTMLButtonElement;
    const markersEl = dialog.element.querySelector("#syfe-recorder-markers") as HTMLElement;
    const inputGainInput = dialog.element.querySelector("#syfe-recorder-input-gain") as HTMLInputElement;
    const inputPanInput = dialog.element.querySelector("#syfe-recorder-input-pan") as HTMLInputElement;
    const systemGainInput = dialog.element.querySelector("#syfe-recorder-system-gain") as HTMLInputElement;
    const systemPanInput = dialog.element.querySelector("#syfe-recorder-system-pan") as HTMLInputElement;
    const pipBtn = dialog.element.querySelector("#syfe-recorder-pip") as HTMLButtonElement;
    const autoInsert = dialog.element.querySelector("#syfe-recorder-auto") as HTMLInputElement;
    const embedWidthInput = dialog.element.querySelector("#syfe-recorder-embed-width") as HTMLInputElement | null;
    const timeEl = dialog.element.querySelector("#syfe-recorder-time") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-recorder-status") as HTMLElement;
    const saveBtn = dialog.element.querySelector("#syfe-recorder-save") as HTMLButtonElement;
    const copyBtn = dialog.element.querySelector("#syfe-recorder-copy") as HTMLButtonElement;
    const quickNoteBtn = dialog.element.querySelector("#syfe-recorder-quicknote") as HTMLButtonElement;
    const dirInput = dialog.element.querySelector("#syfe-recorder-dir") as HTMLInputElement;
    const deviceSelect = dialog.element.querySelector("#syfe-recorder-device") as HTMLSelectElement;
    const echoInput = dialog.element.querySelector("#syfe-recorder-echo") as HTMLInputElement;
    const noiseInput = dialog.element.querySelector("#syfe-recorder-noise") as HTMLInputElement;
    const agcInput = dialog.element.querySelector("#syfe-recorder-agc") as HTMLInputElement;
    const channelsSelect = dialog.element.querySelector("#syfe-recorder-channels") as HTMLSelectElement;
    const silentCheck = dialog.element.querySelector("#syfe-recorder-silent") as HTMLInputElement;
    const monoFixBtn = dialog.element.querySelector("#syfe-recorder-mono-fix") as HTMLButtonElement;
    const audioExtraEl = dialog.element.querySelector("#syfe-recorder-audio-extra") as HTMLElement;
    const multiCheck = dialog.element.querySelector("#syfe-recorder-multi") as HTMLInputElement;
    const systemCheck = dialog.element.querySelector("#syfe-recorder-system") as HTMLInputElement;
    const mtoutSelect = dialog.element.querySelector("#syfe-recorder-mtout") as HTMLSelectElement;
    const autoSplitCheck = dialog.element.querySelector("#syfe-recorder-autosplit") as HTMLInputElement;
    const splitMinutesInput = dialog.element.querySelector("#syfe-recorder-split-minutes") as HTMLInputElement;
    const splitSuffixInput = dialog.element.querySelector("#syfe-recorder-split-suffix") as HTMLInputElement;
    const recordFormatSelect = dialog.element.querySelector("#syfe-recorder-format") as HTMLSelectElement;
    const recordWavFormatSelect = dialog.element.querySelector("#syfe-recorder-wavformat") as HTMLSelectElement;
    const levelFillEl = dialog.element.querySelector("#syfe-recorder-level-fill") as HTMLElement;
    const levelTextEl = dialog.element.querySelector("#syfe-recorder-level-text") as HTMLElement;
    const sizeTextEl = dialog.element.querySelector("#syfe-recorder-size-text") as HTMLElement;
    const mtPanelEl = dialog.element.querySelector("#syfe-recorder-mt-panel") as HTMLElement;
    const mtDevicesEl = dialog.element.querySelector("#syfe-recorder-mt-devices") as HTMLElement;
    const recoveryEl = dialog.element.querySelector("#syfe-recorder-recovery") as HTMLElement;
    const recoveryTextEl = dialog.element.querySelector("#syfe-recorder-recovery-text") as HTMLElement;
    const recoverBtn = dialog.element.querySelector("#syfe-recorder-recover") as HTMLButtonElement;
    const discardBtn = dialog.element.querySelector("#syfe-recorder-discard") as HTMLButtonElement;

    const hasPlugin = !!plugin?.loadData;
    let dialogAlive = true;
    let mode: MediaMode = "audio";
    let quality: Quality = "normal";
    let saveDir = "";
    let echoCancellation = true;
    let noiseSuppression = true;
    let autoGainControl = true;
    let audioDeviceId = "";
    let recordingChannels: ChannelMode = ChannelMode.Source;
    let detectSilentChannelOnSave = true;
    let multiTrack = false;
    let multiTrackDevices: string[] = [];
    let multiTrackOutput: MultiTrackOutput = "single";
    let captureSystemAudio = false;
    let quickNoteRewrite = false;
    let inputGainDb = 0;
    let systemGainDb = 0;
    let trackGains: Record<string, number> = {};
    let inputPan = 0;
    let systemPan = 0;
    let trackPans: Record<string, number> = {};
    let trackChannels: Record<string, ChannelMode> = {};
    let trackProcessing: Record<string, TrackProcessingMode> = {};
    let autoSplitEnabled = false;
    let splitChunkMinutes = 15;
    let splitPartSuffix = "part";
    let recordFormat: RecordFormat = "webm";
    let recordWavFormat: WavSampleFormat = WavSampleFormat.Int16;
    let activeAnalyser: AnalyserNode | null = null;
    let levelSamples: Uint8Array | null = null;
    let levelSamplesF: Float32Array | null = null;
    let recordedBytesTotal = 0;
    let silentFix: {blob: Blob; keepMode: ChannelMode; silentChannel: 0 | 1; label: string} | null = null;
    let liveMarkers: Array<{t: number; label: string}> = [];
    /** 本次录制唯一毫秒起点与写入占位符的笔记路径（保存时回填）。 */
    let sessionStartWall = 0;
    const recordingNotePaths = new Set<string>();

    let captureTracks: CaptureTrack[] = [];
    let previewTracks: RecoveryTrackBlob[] = [];
    let recoveryCandidate: RecoverySessionData | null = null;
    let activeSessionId = "";
    let captureGeneration = 0;
    let activeAudioCtx: AudioContext | null = null;
    let livePreviewStream: MediaStream | null = null;
    let timer: number | null = null;
    let startedAt = 0;
    let elapsed = 0;
    let busy = false;
    let previewObjectUrls: string[] = [];
    let savedPaths: string[] = [];
    let persistQueue: Promise<void> = Promise.resolve();

    const persistConfig = (): Promise<void> => {
        if (!plugin?.saveData) return persistQueue;
        // 串行化保存并在真正写入时读取最新状态，避免用户连续改多个选项时较早的请求后落盘覆盖新值。
        persistQueue = persistQueue.then(async () => {
            const cfg: MediaJournalConfig = {
                version: 2,
                saveDir,
                echoCancellation,
                noiseSuppression,
                autoGainControl,
                audioDeviceId,
                recordingChannels,
                detectSilentChannelOnSave,
                multiTrack,
                multiTrackDevices: [...multiTrackDevices],
                multiTrackOutput,
                captureSystemAudio,
                quickNoteRewrite,
                inputGainDb,
                systemGainDb,
                trackGains: {...trackGains},
                inputPan,
                systemPan,
                trackPans: {...trackPans},
                trackChannels: {...trackChannels},
                trackProcessing: {...trackProcessing},
                autoSplitEnabled,
                splitChunkMinutes,
                splitPartSuffix,
                recordFormat,
                recordWavFormat,
            };
            await plugin.saveData(MEDIA_CONFIG_KEY, cfg);
        }).catch(e => {
            showMessage(`保存录制设置失败：${(e as Error)?.message || e}`, 4000, "error");
        });
        return persistQueue;
    };

    const syncAudioExtra = () => {
        audioExtraEl.style.display = mode === "audio" ? "" : "none";
        mtPanelEl.style.display = mode === "audio" && multiTrack ? "" : "none";
        multiCheck.checked = multiTrack;
        systemCheck.checked = captureSystemAudio;
        mtoutSelect.value = multiTrackOutput;
        autoSplitCheck.checked = autoSplitEnabled;
        splitMinutesInput.value = String(splitChunkMinutes);
        splitSuffixInput.value = splitPartSuffix;
        splitMinutesInput.disabled = !hasPlugin || !autoSplitEnabled || captureTracks.length > 0;
        splitSuffixInput.disabled = !hasPlugin || !autoSplitEnabled || captureTracks.length > 0;
        recordFormatSelect.value = recordFormat;
        recordWavFormatSelect.value = recordWavFormat;
        recordWavFormatSelect.disabled = captureTracks.length > 0 || recordFormat !== "wav";
    };

    const lockControls = (locked: boolean) => {
        modeButtons.forEach(b => { b.disabled = locked; });
        qualitySelect.disabled = locked;
        dirInput.disabled = locked || !hasPlugin;
        echoInput.disabled = locked || !hasPlugin;
        noiseInput.disabled = locked || !hasPlugin;
        agcInput.disabled = locked || !hasPlugin;
        channelsSelect.disabled = locked || !hasPlugin;
        silentCheck.disabled = locked || !hasPlugin;
        deviceSelect.disabled = locked || !hasPlugin;
        multiCheck.disabled = locked || !hasPlugin;
        systemCheck.disabled = locked || !hasPlugin;
        mtoutSelect.disabled = locked || !hasPlugin;
        inputGainInput.disabled = locked || !hasPlugin;
        inputPanInput.disabled = locked || !hasPlugin;
        systemGainInput.disabled = locked || !hasPlugin;
        systemPanInput.disabled = locked || !hasPlugin;
        autoSplitCheck.disabled = locked || !hasPlugin;
        splitMinutesInput.disabled = locked || !hasPlugin || !autoSplitEnabled;
        splitSuffixInput.disabled = locked || !hasPlugin || !autoSplitEnabled;
        recordFormatSelect.disabled = locked || !hasPlugin;
        recordWavFormatSelect.disabled = locked || !hasPlugin || recordFormat !== "wav";
        mtDevicesEl.querySelectorAll<HTMLInputElement>("input").forEach(i => { i.disabled = locked || !hasPlugin; });
    };

    const labelForInput = (id: string): string => {
        const found = Array.from(mtDevicesEl.querySelectorAll<HTMLInputElement>("input[type=checkbox]"))
            .find(input => input.value === id);
        const row = found?.closest(".syfe-recorder__mt-device");
        const text = row?.querySelector(".syfe-recorder__mt-name")?.textContent?.trim();
        return text || "";
    };

    const renderMultiDevices = (inputs: MediaDeviceInfo[]) => {
        const chosen = new Set(multiTrackDevices);
        const seen = new Set(inputs.map(d => d.deviceId));
        const rows: Array<{id: string; label: string; missing?: boolean}> = inputs.map((d, i) => ({
            id: d.deviceId,
            label: String(d.label || `麦克风 ${i + 1}`),
        }));
        for (const id of multiTrackDevices) {
            if (!seen.has(id)) rows.push({id, label: "已保存的麦克风（当前不可用）", missing: true});
        }
        mtDevicesEl.innerHTML = "";
        if (!rows.length) {
            mtDevicesEl.innerHTML = `<span class="syfe-recorder__hint">未发现音频输入设备（授权后可刷新）</span>`;
            return;
        }
        for (const row of rows) {
            const rowEl = document.createElement("div");
            rowEl.className = "syfe-recorder__mt-device";
            const input = document.createElement("input");
            input.type = "checkbox";
            input.value = row.id;
            input.checked = chosen.has(row.id);
            input.disabled = !hasPlugin || captureTracks.length > 0;
            input.addEventListener("change", () => {
                if (input.checked) {
                    if (multiTrackDevices.length >= MAX_MULTI_TRACKS && !multiTrackDevices.includes(row.id)) {
                        input.checked = false;
                        showMessage(`最多选择 ${MAX_MULTI_TRACKS} 路麦克风`, 3000, "info");
                        return;
                    }
                    if (!multiTrackDevices.includes(row.id)) multiTrackDevices.push(row.id);
                } else {
                    multiTrackDevices = multiTrackDevices.filter(id => id !== row.id);
                }
                void persistConfig();
            });
            const span = document.createElement("span");
            span.className = "syfe-recorder__mt-name";
            span.textContent = row.label;
            const gainInput = document.createElement("input");
            gainInput.type = "number";
            gainInput.className = "b3-text-field syfe-recorder__gain syfe-recorder__mt-gain";
            gainInput.min = "-24";
            gainInput.max = "24";
            gainInput.step = "1";
            gainInput.value = String(trackGains[row.id] ?? 0);
            gainInput.title = "该轨增益（-24 ~ +24 dB）";
            gainInput.disabled = !hasPlugin || captureTracks.length > 0;
            gainInput.addEventListener("change", () => {
                const db = clampTrackGainDb(gainInput.value);
                gainInput.value = String(db);
                if (db === 0) delete trackGains[row.id];
                else trackGains[row.id] = db;
                void persistConfig();
            });
            const panInput = document.createElement("input");
            panInput.type = "number";
            panInput.className = "b3-text-field syfe-recorder__gain syfe-recorder__mt-pan";
            panInput.min = "-1";
            panInput.max = "1";
            panInput.step = "0.05";
            panInput.value = String(trackPans[row.id] ?? 0);
            panInput.title = "该轨声像（-1 最左 ~ +1 最右，平衡法）";
            panInput.disabled = !hasPlugin || captureTracks.length > 0;
            panInput.addEventListener("change", () => {
                const pan = clampTrackPan(panInput.value);
                panInput.value = String(pan);
                if (pan === 0) delete trackPans[row.id];
                else trackPans[row.id] = pan;
                void persistConfig();
            });
            const channelSelect = document.createElement("select");
            channelSelect.className = "b3-select syfe-recorder__mt-channel";
            channelSelect.title = "该轨声道处理";
            for (const opt of CHANNEL_MODE_OPTIONS) {
                const o = document.createElement("option");
                o.value = opt.value;
                o.textContent = opt.label;
                channelSelect.appendChild(o);
            }
            channelSelect.value = trackChannels[row.id] ?? ChannelMode.Source;
            channelSelect.disabled = !hasPlugin || captureTracks.length > 0;
            channelSelect.addEventListener("change", () => {
                const mode = normalizeChannelMode(channelSelect.value);
                if (mode === ChannelMode.Source) delete trackChannels[row.id];
                else trackChannels[row.id] = mode;
                void persistConfig();
            });
            const processingSelect = document.createElement("select");
            processingSelect.className = "b3-select syfe-recorder__mt-processing";
            processingSelect.title = "该轨采集时的浏览器音频处理：跟随全局开关、全部开启（语音）或全部关闭（原始）";
            for (const opt of TRACK_PROCESSING_OPTIONS) {
                const o = document.createElement("option");
                o.value = opt.value;
                o.textContent = opt.label;
                processingSelect.appendChild(o);
            }
            processingSelect.value = trackProcessing[row.id] ?? "global";
            processingSelect.disabled = !hasPlugin || captureTracks.length > 0;
            processingSelect.addEventListener("change", () => {
                const profile = normalizeTrackProcessingMode(processingSelect.value);
                if (profile === "global") delete trackProcessing[row.id];
                else trackProcessing[row.id] = profile;
                void persistConfig();
            });
            const unit = document.createElement("span");
            unit.className = "syfe-recorder__mt-unit";
            unit.textContent = "dB";
            const panUnit = document.createElement("span");
            panUnit.className = "syfe-recorder__mt-unit";
            panUnit.textContent = "声像";
            rowEl.append(input, span, channelSelect, processingSelect, gainInput, unit, panInput, panUnit);
            mtDevicesEl.appendChild(rowEl);
        }
    };

    const refreshAudioDevices = async () => {
        try {
            const devices = await navigator.mediaDevices?.enumerateDevices?.() || [];
            const inputs = devices.filter(d => d.kind === "audioinput");
            const current = audioDeviceId;
            deviceSelect.innerHTML = `<option value="">系统默认</option>` + inputs.map((d, i) =>
                `<option value="${String(d.deviceId).replace(/"/g, "&quot;")}">${String(d.label || `麦克风 ${i + 1}`).replace(/</g, "&lt;")}</option>`,
            ).join("");
            if (current && inputs.some(d => d.deviceId === current)) deviceSelect.value = current;
            else if (current) {
                const opt = document.createElement("option");
                opt.value = current;
                opt.textContent = "已保存的麦克风（当前不可用）";
                deviceSelect.appendChild(opt);
                deviceSelect.value = current;
            }
            renderMultiDevices(inputs);
        } catch {
            // 无媒体设备 API 或权限时保持「系统默认」
            renderMultiDevices([]);
        }
    };

    if (!hasPlugin) {
        dirInput.disabled = true;
        echoInput.disabled = true;
        noiseInput.disabled = true;
        agcInput.disabled = true;
        channelsSelect.disabled = true;
        silentCheck.disabled = true;
        deviceSelect.disabled = true;
        inputGainInput.disabled = true;
        inputPanInput.disabled = true;
        systemGainInput.disabled = true;
        systemPanInput.disabled = true;
        multiCheck.disabled = true;
        systemCheck.disabled = true;
        mtoutSelect.disabled = true;
        autoSplitCheck.disabled = true;
        splitMinutesInput.disabled = true;
        splitSuffixInput.disabled = true;
        recordFormatSelect.disabled = true;
        recordWavFormatSelect.disabled = true;
        dirInput.title = "当前入口没有插件实例，使用默认附件目录";
    } else {
        void loadMediaConfig(plugin).then(cfg => {
            saveDir = cfg.saveDir;
            echoCancellation = cfg.echoCancellation;
            noiseSuppression = cfg.noiseSuppression;
            autoGainControl = cfg.autoGainControl;
            audioDeviceId = cfg.audioDeviceId || "";
            recordingChannels = cfg.recordingChannels;
            detectSilentChannelOnSave = cfg.detectSilentChannelOnSave;
            multiTrack = cfg.multiTrack;
            multiTrackDevices = [...cfg.multiTrackDevices];
            multiTrackOutput = cfg.multiTrackOutput;
            captureSystemAudio = cfg.captureSystemAudio;
            quickNoteRewrite = cfg.quickNoteRewrite;
            inputGainDb = cfg.inputGainDb;
            systemGainDb = cfg.systemGainDb;
            trackGains = {...cfg.trackGains};
            inputPan = cfg.inputPan;
            systemPan = cfg.systemPan;
            trackPans = {...cfg.trackPans};
            trackChannels = {...cfg.trackChannels};
            trackProcessing = {...cfg.trackProcessing};
            autoSplitEnabled = cfg.autoSplitEnabled;
            splitChunkMinutes = cfg.splitChunkMinutes;
            splitPartSuffix = cfg.splitPartSuffix;
            recordFormat = cfg.recordFormat;
            recordWavFormat = cfg.recordWavFormat;
            dirInput.value = saveDir.replace(/^\/+|\/+$/g, "");
            echoInput.checked = echoCancellation;
            noiseInput.checked = noiseSuppression;
            agcInput.checked = autoGainControl;
            channelsSelect.value = recordingChannels;
            silentCheck.checked = detectSilentChannelOnSave;
            inputGainInput.value = String(inputGainDb);
            systemGainInput.value = String(systemGainDb);
            inputPanInput.value = String(inputPan);
            systemPanInput.value = String(systemPan);
            dirInput.title = `当前附件目录: ${getAttachmentAssetsDirPath() || "assets/"}`;
            syncAudioExtra();
            void refreshAudioDevices();
        });
    }
    syncAudioExtra();

    deviceSelect.addEventListener("change", () => {
        audioDeviceId = deviceSelect.value || "";
        void persistConfig();
    });
    dirInput.addEventListener("change", () => {
        const normalized = normalizeAttachmentDir(dirInput.value);
        if (normalized.error) {
            showMessage(normalized.error, 4000, "error");
            dirInput.value = saveDir.replace(/^\/+|\/+$/g, "");
            return;
        }
        saveDir = normalized.path;
        dirInput.value = saveDir.replace(/^\/+|\/+$/g, "");
        void persistConfig();
    });
    echoInput.addEventListener("change", () => {
        echoCancellation = echoInput.checked;
        void persistConfig();
    });
    noiseInput.addEventListener("change", () => {
        noiseSuppression = noiseInput.checked;
        void persistConfig();
    });
    agcInput.addEventListener("change", () => {
        autoGainControl = agcInput.checked;
        void persistConfig();
    });
    channelsSelect.addEventListener("change", () => {
        recordingChannels = normalizeChannelMode(channelsSelect.value);
        // 通过插件命令打开对话框时若插件对象未接入保存能力，也要保证本次录制使用最新选择。
        channelsSelect.value = recordingChannels;
        void persistConfig();
    });
    silentCheck.addEventListener("change", () => {
        detectSilentChannelOnSave = silentCheck.checked;
        void persistConfig();
    });
    inputGainInput.addEventListener("change", () => {
        inputGainDb = clampTrackGainDb(inputGainInput.value);
        inputGainInput.value = String(inputGainDb);
        void persistConfig();
    });
    systemGainInput.addEventListener("change", () => {
        systemGainDb = clampTrackGainDb(systemGainInput.value);
        systemGainInput.value = String(systemGainDb);
        void persistConfig();
    });
    inputPanInput.addEventListener("change", () => {
        inputPan = clampTrackPan(inputPanInput.value);
        inputPanInput.value = String(inputPan);
        void persistConfig();
    });
    systemPanInput.addEventListener("change", () => {
        systemPan = clampTrackPan(systemPanInput.value);
        systemPanInput.value = String(systemPan);
        void persistConfig();
    });
    multiCheck.addEventListener("change", () => {
        multiTrack = multiCheck.checked;
        syncAudioExtra();
        void persistConfig();
    });
    systemCheck.addEventListener("change", () => {
        captureSystemAudio = systemCheck.checked;
        void persistConfig();
    });
    mtoutSelect.addEventListener("change", () => {
        multiTrackOutput = mtoutSelect.value === "separate" ? "separate" : "single";
        void persistConfig();
    });
    autoSplitCheck.addEventListener("change", () => {
        autoSplitEnabled = autoSplitCheck.checked;
        syncAudioExtra();
        void persistConfig();
    });
    splitMinutesInput.addEventListener("change", () => {
        splitChunkMinutes = clampSplitMinutes(splitMinutesInput.value);
        splitMinutesInput.value = String(splitChunkMinutes);
        void persistConfig();
    });
    splitSuffixInput.addEventListener("change", () => {
        splitPartSuffix = sanitizeSplitPartSuffix(splitSuffixInput.value);
        splitSuffixInput.value = splitPartSuffix;
        void persistConfig();
    });
    recordFormatSelect.addEventListener("change", () => {
        recordFormat = recordFormatSelect.value === "wav" ? "wav" : "webm";
        recordFormatSelect.value = recordFormat;
        syncAudioExtra();
        void persistConfig();
    });
    recordWavFormatSelect.addEventListener("change", () => {
        recordWavFormat = normalizeWavSampleFormat(recordWavFormatSelect.value);
        recordWavFormatSelect.value = recordWavFormat;
        void persistConfig();
    });
    quickNoteBtn.addEventListener("click", () => openQuickNoteDialog(plugin));

    const resetSilentFix = () => {
        silentFix = null;
        monoFixBtn.style.display = "none";
        monoFixBtn.disabled = false;
        monoFixBtn.textContent = "";
    };

    const clearPreviewMedia = () => {
        resetSilentFix();
        previewObjectUrls.forEach(url => {
            try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        });
        previewObjectUrls = [];
        videoEl.srcObject = null;
        videoEl.removeAttribute("src");
        videoEl.style.display = "none";
        audioEl.removeAttribute("src");
        audioEl.style.display = "none";
        tracksEl.innerHTML = "";
        tracksEl.style.display = "none";
    };

    const formatMarkerTime = (seconds: number): string => {
        const sec = Math.max(0, Math.floor(seconds));
        return `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    };

    const renderLevelMeter = (rms: number) => {
        if (!levelFillEl || !levelTextEl) return;
        const pct = inputLevelPercent(rms);
        levelFillEl.style.width = `${pct}%`;
        levelFillEl.classList.toggle("is-hot", pct >= 85);
        levelTextEl.textContent = formatInputLevelDb(rms);
    };

    const renderRecordedSize = (bytes?: number) => {
        if (typeof bytes === "number") recordedBytesTotal = Math.max(0, bytes);
        if (sizeTextEl) sizeTextEl.textContent = formatRecordedBytes(recordedBytesTotal);
    };

    const resetMeter = () => {
        activeAnalyser = null;
        levelSamples = null;
        levelSamplesF = null;
        recordedBytesTotal = 0;
        renderLevelMeter(0);
        renderRecordedSize(0);
    };

    const renderLiveMarkers = () => {
        markersEl.innerHTML = "";
        if (!liveMarkers.length) {
            markersEl.style.display = "none";
            return;
        }
        markersEl.style.display = "flex";
        liveMarkers.forEach(m => {
            const chip = document.createElement("span");
            chip.className = "syfe-recorder__marker-chip";
            chip.textContent = `${formatMarkerTime(m.t)} · ${m.label}`;
            markersEl.appendChild(chip);
        });
    };

    const clearPreview = () => {
        clearPreviewMedia();
        previewTracks = [];
        savedPaths = [];
        saveBtn.disabled = true;
        copyBtn.disabled = true;
        elapsed = 0;
        startedAt = 0;
        timeEl.textContent = "00:00";
        liveMarkers = [];
        renderLiveMarkers();
        sessionStartWall = 0;
        recordingNotePaths.clear();
        resetMeter();
        markBtn.disabled = true;
        tsBtn.disabled = true;
        syncPip();
    };

    const syncPip = () => {
        const hasVideo = mode !== "audio" && (!!videoEl.srcObject || !!videoEl.getAttribute("src"));
        pipBtn.disabled = !hasVideo || !(document as any).pictureInPictureEnabled;
        pipBtn.title = (document as any).pictureInPictureEnabled
            ? "画中画预览"
            : "当前环境不支持画中画";
    };

    const hideRecoveryBanner = () => {
        recoveryEl.style.display = "none";
    };

    const teardown = () => {
        captureGeneration++;
        if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
        }
        for (const t of captureTracks) {
            if (t.recorder && t.recorder.state !== "inactive") {
                try { t.recorder.stop(); } catch { /* ignore */ }
            }
        }
        const streams = new Set<MediaStream>();
        captureTracks.forEach(t => t.ownedStreams.forEach(s => streams.add(s)));
        if (livePreviewStream) streams.add(livePreviewStream);
        streams.forEach(stopStreamTracks);
        livePreviewStream = null;
        try { activeAudioCtx?.close(); } catch { /* ignore */ }
        activeAudioCtx = null;
        activeAnalyser = null;
        captureTracks = [];
        markBtn.disabled = true;
        tsBtn.disabled = true;
        previewObjectUrls.forEach(url => {
            try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        });
        previewObjectUrls = [];
    };

    const tick = () => {
        const total = elapsed + (startedAt ? Date.now() - startedAt : 0);
        const sec = Math.max(0, Math.floor(total / 1000));
        timeEl.textContent = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
        if (captureTracks.length) {
            renderRecordedSize(captureTracks.reduce((sum, t) => sum + (t.recordedBytes || 0), 0));
        }
        if (activeAnalyser && levelSamples && levelSamplesF) {
            const recording = captureTracks.some(t => t.recorder.state === "recording");
            if (!recording) {
                renderLevelMeter(0);
            } else {
                try {
                    activeAnalyser.getByteTimeDomainData(levelSamples as Uint8Array<ArrayBuffer>);
                    for (let i = 0; i < levelSamples.length; i++) {
                        levelSamplesF[i] = (levelSamples[i] - 128) / 128;
                    }
                    renderLevelMeter(rmsOfSamples(levelSamplesF));
                } catch {
                    renderLevelMeter(0);
                }
            }
        }
    };

    const showLive = (s: MediaStream) => {
        if (mode === "audio") {
            audioEl.style.display = "none";
            videoEl.style.display = "none";
            return;
        }
        videoEl.srcObject = s;
        videoEl.style.display = "";
        syncPip();
        void videoEl.play().catch(() => undefined);
    };

    const showPlayback = (tracks: RecoveryTrackBlob[]) => {
        clearPreviewMedia();
        previewTracks = tracks;
        const first = tracks[0];
        if (!first) return;
        const firstUrl = URL.createObjectURL(first.blob);
        previewObjectUrls.push(firstUrl);
        if (mode === "audio") {
            videoEl.style.display = "none";
            if (tracks.length === 1) {
                audioEl.src = firstUrl;
                audioEl.style.display = "";
                tracksEl.style.display = "none";
            } else {
                audioEl.style.display = "none";
                tracksEl.innerHTML = "";
                tracksEl.style.display = "flex";
                tracks.forEach((track, i) => {
                    const row = document.createElement("div");
                    row.className = "syfe-recorder__track";
                    const label = document.createElement("span");
                    label.textContent = `${track.label || `轨${i + 1}`} · ${(track.blob.size / 1024 / 1024).toFixed(2)} MB`;
                    const audio = document.createElement("audio");
                    audio.controls = true;
                    audio.src = URL.createObjectURL(track.blob);
                    previewObjectUrls.push(audio.src);
                    row.append(label, audio);
                    tracksEl.appendChild(row);
                });
            }
        } else {
            videoEl.srcObject = null;
            videoEl.src = firstUrl;
            videoEl.style.display = "";
            videoEl.muted = false;
            videoEl.controls = true;
            tracksEl.style.display = "none";
        }
        syncPip();
    };

    const createTrackCapture = (
        gen: number,
        sessionId: string,
        label: string,
        recordStream: MediaStream,
        ownedStreams: MediaStream[],
        mime: string,
        options: MediaRecorderOptions,
    ): CaptureTrack => {
        const idx = captureTracks.length;
        const usePcm = mode === "audio" && recordFormat === "wav";
        const recorder: TrackCaptureRecorder = usePcm
            ? new PcmCaptureRecorder(recordStream, {
                sampleFormat: recordWavFormat,
                channelMode: ChannelMode.Source,
            })
            : new MediaRecorder(recordStream, options);
        const track: CaptureTrack = {
            label,
            recorder,
            mime: recorder.mimeType || mime || "application/octet-stream",
            chunks: [],
            recordedBytes: 0,
            seq: 0,
            stopped: false,
            ownedStreams,
            wavMeta: recorder instanceof PcmCaptureRecorder ? recorder.wavMeta : null,
        };
        recorder.addEventListener("dataavailable", (e: any) => {
            if (e.data && e.data.size) {
                track.chunks.push(e.data);
                track.recordedBytes += e.data.size;
                if (gen === captureGeneration) {
                    renderRecordedSize(captureTracks.reduce((sum, item) => sum + (item.recordedBytes || 0), 0));
                }
                const seq = track.seq++;
                if (sessionId) void appendRecoveryChunk(sessionId, idx, seq, e.data);
            }
        });
        recorder.addEventListener("stop", () => {
            track.stopped = true;
            if (gen !== captureGeneration) return;
            if (!captureTracks.length) return;
            if (!captureTracks.every(t => t.stopped || t.recorder.state === "inactive")) return;
            void finalizeCapture(gen);
        });
        captureTracks.push(track);
        return track;
    };

    const finalizeCapture = async (gen: number) => {
        if (gen !== captureGeneration) return;
        const tracks = captureTracks.slice();
        if (!tracks.length) return;
        const blobs: RecoveryTrackBlob[] = [];
        tracks.forEach((track, i) => {
            const mime = track.mime || track.recorder.mimeType || (mode === "audio" ? "audio/webm" : "video/webm");
            const wavMeta = track.wavMeta || (track.recorder instanceof PcmCaptureRecorder ? track.recorder.wavMeta : null);
            const blob = wavMeta
                ? buildPcmWavBlob(track.chunks, wavMeta, mime)
                : new Blob(track.chunks, {type: mime});
            if (blob.size > 0) blobs.push({label: track.label || `轨${i + 1}`, mime, blob});
        });
        if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
        }
        const streams = new Set<MediaStream>();
        tracks.forEach(t => t.ownedStreams.forEach(s => streams.add(s)));
        if (livePreviewStream) streams.add(livePreviewStream);
        streams.forEach(stopStreamTracks);
        livePreviewStream = null;
        try { activeAudioCtx?.close(); } catch { /* ignore */ }
        activeAudioCtx = null;
        activeAnalyser = null;
        levelSamples = null;
        levelSamplesF = null;
        captureTracks = [];
        busy = false;
        lockControls(false);
        pauseBtn.disabled = true;
        markBtn.disabled = true;
        tsBtn.disabled = true;
        qualitySelect.disabled = false;
        renderLevelMeter(0);
        renderRecordedSize(blobs.reduce((sum, t) => sum + t.blob.size, 0));
        if (!blobs.length) {
            clearPreview();
            statusEl.textContent = "没有录到内容";
            toggleBtn.textContent = "开始录制";
            return;
        }
        savedPaths = [];
        saveBtn.disabled = false;
        copyBtn.disabled = true;
        showPlayback(blobs);
        const total = blobs.reduce((sum, t) => sum + t.blob.size, 0);
        statusEl.textContent = `录制完成 · ${blobs.length} 轨 · ${(total / 1024 / 1024).toFixed(2)} MB`;
        toggleBtn.textContent = "重新录制";
        if (activeSessionId) void pruneRecoverySessions(activeSessionId, 5);
    };

    const start = async () => {
        if (busy || captureTracks.length) return;
        busy = true;
        const oldSession = activeSessionId;
        activeSessionId = "";
        if (oldSession) void deleteRecoverySession(oldSession);
        clearPreview();
        const gen = ++captureGeneration;
        const profile = QUALITY[quality];
        statusEl.textContent = mode === "screen"
            ? "选择要共享的屏幕/窗口…"
            : mode === "audio" && captureSystemAudio
                ? "请求麦克风与系统音频权限…"
                : "请求设备权限…";
        const acquired: AudioSource[] = [];
        let live: MediaStream | null = null;
        let sessionId = "";
        try {
            const sessionProcessing: AudioProcessingConstraints = {
                noiseSuppression,
                echoCancellation,
                autoGainControl,
            };
            const audioConstraints: MediaTrackConstraints = {
                ...sessionProcessing,
                ...(audioDeviceId ? {deviceId: {exact: audioDeviceId}} : {}),
            };
            if (mode === "audio") {
                if (multiTrack) {
                    const ids = multiTrackDevices.slice(0, MAX_MULTI_TRACKS);
                    if (ids.length < 2) {
                        throw new Error("多轨录音请至少勾选 2 个麦克风；不需要多轨可关闭该选项");
                    }
                    for (let i = 0; i < ids.length; i++) {
                        const id = ids[i];
                        const trackConstraints = trackProcessingConstraints(trackProcessing[id], sessionProcessing);
                        const st = await navigator.mediaDevices.getUserMedia({
                            audio: {
                                noiseSuppression: trackConstraints.noiseSuppression,
                                echoCancellation: trackConstraints.echoCancellation,
                                autoGainControl: trackConstraints.autoGainControl,
                                deviceId: {exact: id},
                            },
                        });
                        acquired.push({
                            label: labelForInput(id) || `麦克风 ${i + 1}`,
                            stream: st,
                            owned: [st],
                            gainDb: trackGains[id] ?? 0,
                            pan: trackPans[id] ?? 0,
                            channelMode: trackChannels[id] ?? ChannelMode.Source,
                        });
                    }
                } else {
                    const st = await navigator.mediaDevices.getUserMedia({audio: audioConstraints});
                    acquired.push({
                        label: "麦克风",
                        stream: st,
                        owned: [st],
                        gainDb: inputGainDb,
                        pan: inputPan,
                        channelMode: recordingChannels,
                    });
                }
                if (captureSystemAudio) {
                    if (!navigator.mediaDevices?.getDisplayMedia) {
                        throw new Error("当前环境不支持捕获系统音频");
                    }
                    const displayStream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: true});
                    const audioTracks = displayStream.getAudioTracks();
                    if (!audioTracks.length) {
                        stopStreamTracks(displayStream);
                        throw new Error("未获取到系统音频轨道（请在系统选择器勾选共享音频）");
                    }
                    acquired.push({
                        label: "系统音频",
                        stream: new MediaStream(audioTracks),
                        owned: [displayStream],
                        gainDb: systemGainDb,
                        pan: systemPan,
                        channelMode: ChannelMode.Source,
                    });
                }
            } else if (mode === "camera") {
                live = await navigator.mediaDevices.getUserMedia({
                    video: {
                        width: {ideal: profile.width},
                        height: {ideal: profile.height},
                        frameRate: {ideal: profile.fps},
                    },
                    audio: audioConstraints,
                });
                acquired.push({label: "摄像头", stream: live, owned: [live], gainDb: 0, pan: 0, channelMode: ChannelMode.Source});
            } else {
                live = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        width: {ideal: profile.width},
                        height: {ideal: profile.height},
                        frameRate: {ideal: profile.fps},
                    },
                    audio: true,
                });
                acquired.push({label: "屏幕", stream: live, owned: [live], gainDb: 0, pan: 0, channelMode: ChannelMode.Source});
            }
        } catch (e) {
            acquired.forEach(src => src.owned.forEach(stopStreamTracks));
            if (live) stopStreamTracks(live);
            busy = false;
            toggleBtn.textContent = "开始录制";
            statusEl.textContent = `无法录制：${(e as Error)?.message || e}`;
            showMessage("设备或权限不可用，检查系统设置后重试", 4000, "error");
            return;
        }

        sessionId = `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        activeSessionId = sessionId;
        if (recoveryCandidate) {
            const oldRecovery = recoveryCandidate.id;
            recoveryCandidate = null;
            hideRecoveryBanner();
            void deleteRecoverySession(oldRecovery);
        }
        const usePcmAudio = mode === "audio" && recordFormat === "wav";
        const recordMime = usePcmAudio ? "audio/wav" : pickMime(mode === "audio" ? "audio" : mode);
        const baseOptions: MediaRecorderOptions = {audioBitsPerSecond: profile.audioBitsPerSecond};
        if (mode !== "audio") baseOptions.videoBitsPerSecond = profile.videoBitsPerSecond;
        if (recordMime) baseOptions.mimeType = recordMime;
        const separateTracks = mode === "audio" && multiTrack && multiTrackOutput === "separate";
        try {
            const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
            const createCtx = (): AudioContext => {
                if (!Ctx) throw new Error("当前环境不支持音频处理（AudioContext 不可用）");
                if (activeAudioCtx) return activeAudioCtx;
                const ctx = new Ctx() as AudioContext;
                activeAudioCtx = ctx;
                void ctx.resume?.().catch(() => undefined);
                return ctx;
            };
            const resolveSourceChannels = (stream: MediaStream): number => {
                try {
                    const n = stream.getAudioTracks()[0]?.getSettings?.().channelCount;
                    if (typeof n === "number" && n > 0) return n;
                } catch { /* ignore */ }
                return 2;
            };
            const needsGraph = (src: AudioSource): boolean => {
                const db = clampTrackGainDb(src.gainDb);
                const pan = clampTrackPan(src.pan);
                return normalizeChannelMode(src.channelMode) !== ChannelMode.Source || db !== 0 || pan !== 0;
            };
            const outputChannelsFor = (src: AudioSource): 1 | 2 => {
                const mode = normalizeChannelMode(src.channelMode);
                const pan = clampTrackPan(src.pan);
                return isMonoChannelMode(mode) && pan === 0 ? 1 : 2;
            };
            const configureDestination = (dest: MediaStreamAudioDestinationNode, channels: 1 | 2) => {
                dest.channelCount = channels;
                dest.channelCountMode = "explicit";
                dest.channelInterpretation = "speakers";
            };
            const connectSource = (ctx: AudioContext, src: AudioSource, destination: MediaStreamAudioDestinationNode) => {
                const node = ctx.createMediaStreamSource(src.stream);
                const db = clampTrackGainDb(src.gainDb);
                const pan = clampTrackPan(src.pan);
                const mode = normalizeChannelMode(src.channelMode);
                const gain = trackGainFactor(db);

                // 单声道信号出口：未声像时直接进入目标（合并/单轨目标可为单声道）；有 pan 时先显式升到双声道，
                // 再按平衡法 panGains 拆左右分别乘增益后合并回立体声。
                const routeMono = (monoNode: AudioNode) => {
                    if (pan === 0) {
                        monoNode.connect(destination);
                        return;
                    }
                    const upmix = ctx.createGain();
                    upmix.channelCount = 2;
                    upmix.channelCountMode = "explicit";
                    upmix.channelInterpretation = "speakers";
                    const splitter = ctx.createChannelSplitter(2);
                    const merger = ctx.createChannelMerger(2);
                    const gains = panGains(pan);
                    const left = ctx.createGain();
                    const right = ctx.createGain();
                    left.gain.value = gains.left;
                    right.gain.value = gains.right;
                    monoNode.connect(upmix);
                    upmix.connect(splitter);
                    splitter.connect(left, 0);
                    splitter.connect(right, 1);
                    left.connect(merger, 0, 0);
                    right.connect(merger, 0, 1);
                    merger.connect(destination);
                };

                if (isMonoChannelMode(mode)) {
                    const channels = Math.max(1, resolveSourceChannels(src.stream));
                    const splitter = ctx.createChannelSplitter(Math.max(2, channels));
                    node.connect(splitter);
                    const pick = monoPickIndex(mode, channels);
                    if (pick !== null) {
                        const monoGain = ctx.createGain();
                        monoGain.gain.value = gain;
                        splitter.connect(monoGain, pick, 0);
                        routeMono(monoGain);
                        return;
                    }
                    // 混合模式：把各声道分拆后送入同一个单声道增益节点求和，再乘 1/N 与线性增益。
                    const mixGain = ctx.createGain();
                    if (channels <= 1) {
                        mixGain.gain.value = gain;
                        splitter.connect(mixGain, 0, 0);
                    } else {
                        mixGain.gain.value = gain / channels;
                        for (let c = 0; c < channels; c++) splitter.connect(mixGain, c, 0);
                    }
                    routeMono(mixGain);
                    return;
                }

                if (pan === 0) {
                    if (db === 0) {
                        node.connect(destination);
                        return;
                    }
                    const g = ctx.createGain();
                    g.gain.value = gain;
                    node.connect(g);
                    g.connect(destination);
                    return;
                }
                // 保留设备声道但有声像：先显式升混到双声道并乘增益，再左右分别乘 pan 增益。
                const input = ctx.createGain();
                input.channelCount = 2;
                input.channelCountMode = "explicit";
                input.channelInterpretation = "speakers";
                input.gain.value = gain;
                node.connect(input);
                const splitter = ctx.createChannelSplitter(2);
                const merger = ctx.createChannelMerger(2);
                const gains = panGains(pan);
                const left = ctx.createGain();
                const right = ctx.createGain();
                left.gain.value = gains.left;
                right.gain.value = gains.right;
                input.connect(splitter);
                splitter.connect(left, 0);
                splitter.connect(right, 1);
                left.connect(merger, 0, 0);
                right.connect(merger, 0, 1);
                merger.connect(destination);
            };
            const anyGain = acquired.some(needsGraph);
            if (separateTracks) {
                acquired.forEach(src => {
                    if (!needsGraph(src)) {
                        createTrackCapture(gen, sessionId, src.label, src.stream, src.owned, recordMime, baseOptions);
                        return;
                    }
                    const ctx = createCtx();
                    const destination = ctx.createMediaStreamDestination();
                    configureDestination(destination, outputChannelsFor(src));
                    connectSource(ctx, src, destination);
                    createTrackCapture(
                        gen,
                        sessionId,
                        src.label,
                        destination.stream,
                        [...src.owned, destination.stream],
                        recordMime,
                        baseOptions,
                    );
                });
            } else if (mode === "audio" && (acquired.length > 1 || anyGain)) {
                const ctx = createCtx();
                const destination = ctx.createMediaStreamDestination();
                const stereoOut = acquired.some(src =>
                    clampTrackPan(src.pan) !== 0 || normalizeChannelMode(src.channelMode) === ChannelMode.Source,
                );
                configureDestination(destination, stereoOut ? 2 : 1);
                for (const src of acquired) connectSource(ctx, src, destination);
                const owned = acquired.flatMap(src => src.owned);
                createTrackCapture(
                    gen,
                    sessionId,
                    acquired.length > 1 ? "混音" : acquired[0].label,
                    destination.stream,
                    [...owned, destination.stream],
                    recordMime,
                    baseOptions,
                );
            } else {
                const src = acquired[0];
                if (!src) throw new Error("没有可用的媒体输入");
                createTrackCapture(gen, sessionId, src.label, src.stream, src.owned, recordMime, baseOptions);
            }
            const meterSource = mode === "audio"
                ? acquired.find(src => src.stream.getAudioTracks().length > 0)
                : null;
            if (meterSource && Ctx) {
                const ctx = createCtx();
                const analyser = ctx.createAnalyser();
                analyser.fftSize = 1024;
                analyser.smoothingTimeConstant = 0.4;
                const meterNode = ctx.createMediaStreamSource(meterSource.stream);
                meterNode.connect(analyser);
                activeAnalyser = analyser;
                levelSamples = new Uint8Array(analyser.fftSize);
                levelSamplesF = new Float32Array(analyser.fftSize);
            }
        } catch (e) {
            acquired.forEach(src => src.owned.forEach(stopStreamTracks));
            if (live) stopStreamTracks(live);
            try { activeAudioCtx?.close(); } catch { /* ignore */ }
            activeAudioCtx = null;
            captureTracks = [];
            busy = false;
            lockControls(false);
            statusEl.textContent = `录制器初始化失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4500, "error");
            toggleBtn.textContent = "开始录制";
            if (sessionId) void deleteRecoverySession(sessionId);
            activeSessionId = "";
            return;
        }
        livePreviewStream = live;
        try {
            for (const t of captureTracks) await t.recorder.start(500);
        } catch (e) {
            teardown();
            activeAudioCtx = null;
            livePreviewStream = null;
            activeSessionId = "";
            void deleteRecoverySession(sessionId);
            busy = false;
            lockControls(false);
            toggleBtn.textContent = "开始录制";
            statusEl.textContent = `无法开始录制：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4500, "error");
            return;
        }
        for (const t of captureTracks) {
            if (t.recorder instanceof PcmCaptureRecorder) t.wavMeta = t.recorder.wavMeta;
        }
        await createRecoverySession({
            id: sessionId,
            createdAt: Date.now(),
            mode,
            mime: recordMime || (mode === "audio" ? "audio/webm" : "video/webm"),
            tracks: captureTracks.map(t => ({
                label: t.label,
                mime: t.mime,
                ...(t.wavMeta ? {wav: normalizePcmCaptureMeta(t.wavMeta)} : {}),
            })),
        });
        busy = false;
        lockControls(true);
        showLive(live || acquired[0].stream);
        sessionStartWall = Date.now();
        recordingNotePaths.clear();
        startedAt = sessionStartWall;
        elapsed = 0;
        tick();
        timer = window.setInterval(tick, 500);
        toggleBtn.textContent = "停止录制";
        pauseBtn.disabled = false;
        pauseBtn.textContent = "暂停";
        markBtn.disabled = false;
        tsBtn.disabled = false;
        statusEl.textContent = mode === "audio" && (multiTrack || captureSystemAudio)
            ? `正在录制…（${captureTracks.length} 轨）`
            : "正在录制…";
    };

    const stop = () => {
        const active = captureTracks.filter(t => t.recorder.state !== "inactive");
        if (!active.length) return;
        elapsed += startedAt ? Date.now() - startedAt : 0;
        startedAt = 0;
        statusEl.textContent = "正在结束…";
        for (const track of active) {
            try { track.recorder.stop(); } catch { /* ignore */ }
        }
        toggleBtn.textContent = "开始录制";
        pauseBtn.disabled = true;
        markBtn.disabled = true;
        tsBtn.disabled = true;
    };

    const applyModeVisual = (next: MediaMode) => {
        mode = next;
        modeButtons.forEach(b => b.classList.toggle("is-active", b.dataset.mode === mode));
        audioExtraEl.style.display = mode === "audio" ? "" : "none";
        if (mode !== "audio") mtPanelEl.style.display = "none";
        else mtPanelEl.style.display = multiTrack ? "" : "none";
    };

    const setMode = (next: MediaMode) => {
        if (next === mode) return;
        if (captureTracks.length) return;
        const oldSession = activeSessionId;
        activeSessionId = "";
        if (oldSession) void deleteRecoverySession(oldSession);
        clearPreview();
        applyModeVisual(next);
        syncAudioExtra();
        statusEl.textContent = "准备就绪";
        toggleBtn.textContent = "开始录制";
        pauseBtn.disabled = true;
    };

    modeButtons.forEach(btn => btn.addEventListener("click", () => setMode(btn.dataset.mode as MediaMode)));
    qualitySelect.addEventListener("change", () => {
        quality = (qualitySelect.value as Quality) || "normal";
        const p = QUALITY[quality];
        statusEl.textContent = `质量：${p.label} · ${p.width}×${p.height} / ${p.fps}fps（下次录制生效）`;
    });
    pipBtn.addEventListener("click", async () => {
        try {
            if ((document as any).pictureInPictureElement) {
                await (document as any).exitPictureInPicture();
            } else if (videoEl.requestPictureInPicture) {
                await videoEl.requestPictureInPicture();
            }
        } catch (e) {
            showMessage(`画中画失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });

    toggleBtn.addEventListener("click", () => {
        if (captureTracks.length) stop();
        else void start();
    });

    pauseBtn.addEventListener("click", () => {
        const tracks = captureTracks.filter(t => t.recorder.state !== "inactive");
        if (!tracks.length) return;
        const anyRecording = tracks.some(t => t.recorder.state === "recording");
        if (anyRecording) {
            tracks.forEach(t => { try { if (t.recorder.state === "recording") t.recorder.pause(); } catch { /* ignore */ } });
            elapsed += startedAt ? Date.now() - startedAt : 0;
            startedAt = 0;
            pauseBtn.textContent = "继续";
            statusEl.textContent = "已暂停";
        } else {
            tracks.forEach(t => { try { if (t.recorder.state === "paused") t.recorder.resume(); } catch { /* ignore */ } });
            startedAt = Date.now();
            pauseBtn.textContent = "暂停";
            statusEl.textContent = "正在录制…";
        }
    });

    markBtn.addEventListener("click", () => {
        if (!captureTracks.length) return;
        const t = Math.max(0, Math.round((elapsed + (startedAt ? Date.now() - startedAt : 0)) / 10) / 100);
        liveMarkers.push({t, label: `标记 ${liveMarkers.length + 1}`});
        renderLiveMarkers();
        statusEl.textContent = `正在录制… · 已打点 ${liveMarkers.length} 个（${formatMarkerTime(t)}）`;
    });

    tsBtn.addEventListener("click", () => {
        if (!captureTracks.length || !sessionStartWall) return;
        const offsetMs = Math.max(0, Math.round(elapsed + (startedAt ? Date.now() - startedAt : 0)));
        const placeholder = recordingPlaceholder(sessionStartWall, offsetMs);
        const prefs = loadMediaPrefs();
        const md = renderTimestampTemplate(prefs.timestampTemplate, placeholder);
        const target = insertMarkdownIntoVisibleEditableTab(plugin as any, md, {before: prefs.insertBefore});
        if (!target) {
            showMessage("请先分屏打开可编辑的 Markdown 笔记页签，再插入时间戳占位符", 3000, "info");
            return;
        }
        if (target.path) recordingNotePaths.add(target.path);
        statusEl.textContent = `正在录制… · 已插入时间戳占位符（${formatMediaClock(offsetMs / 1000)}），保存后回填`;
    });

    const mediaMarkdownFor = (path: string, videoMode = mode !== "audio"): string => {
        const name = path.split("/").pop() || "media";
        if (videoMode) return videoEmbedMarkdown(path, name, embedWidthInput?.value);
        return `[${name}](${path})`;
    };

    const detectAndOfferMonoFix = async (tracks: RecoveryTrackBlob[]) => {
        if (!detectSilentChannelOnSave || mode !== "audio") return;
        for (let i = 0; i < tracks.length; i++) {
            const track = tracks[i];
            if (!track?.blob || track.blob.size <= 0) continue;
            const detection: SilentChannelResult | null = await detectSilentChannelInBlob(track.blob);
            if (!dialogAlive || !detectSilentChannelOnSave || mode !== "audio") return;
            if (!detection) continue;
            silentFix = {
                blob: track.blob,
                keepMode: detection.keepMode,
                silentChannel: detection.silentChannel,
                label: track.label || `轨${i + 1}`,
            };
            const side = detection.silentChannel === 1 ? "右" : "左";
            const keep = detection.keepMode === ChannelMode.MonoLeft ? "左" : "右";
            monoFixBtn.textContent = `检测到${side}声道静音，转为单声道（保留${keep}声道）`;
            monoFixBtn.style.display = "";
            monoFixBtn.disabled = false;
            statusEl.textContent += ` · 检测到${side}声道静音`;
            showMessage(`检测到${side}声道静音，可点击「转为单声道」保留${keep}声道并另存 WAV`, 5000, "info");
            return;
        }
    };

    monoFixBtn.addEventListener("click", async () => {
        if (!silentFix || busy) return;
        const fix = silentFix;
        busy = true;
        monoFixBtn.disabled = true;
        statusEl.textContent = "正在转为单声道…";
        try {
            const buffer = await decodeAudioBuffer(await fix.blob.arrayBuffer());
            const mono = downmixAudioBuffer(buffer, fix.keepMode);
            const wav = encodeWav([mono.getChannelData(0)], mono.sampleRate);
            const ab = new ArrayBuffer(wav.byteLength);
            new Uint8Array(ab).set(wav);
            const path = await uploadAsset(
                `录音-${stamp()}-单声道.wav`,
                new Blob([ab], {type: "audio/wav"}),
                saveDir || undefined,
            );
            savedPaths.push(path);
            silentFix = null;
            monoFixBtn.style.display = "none";
            copyBtn.disabled = false;
            statusEl.textContent = `已转为单声道：${path} · 共 ${savedPaths.length} 个文件`;
            showMessage("已保存保留有声声道的单声道 WAV", 3000, "info");
        } catch (e) {
            statusEl.textContent = `转单声道失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
            monoFixBtn.disabled = false;
        } finally {
            busy = false;
        }
    });

    saveBtn.addEventListener("click", async () => {
        if (!previewTracks.length || busy) return;
        busy = true;
        saveBtn.disabled = true;
        statusEl.textContent = "正在保存到资源…";
        try {
            const prefix = mode === "audio" ? "录音" : "录像";
            const stampStr = stamp();
            const paths: string[] = [];
            const multiple = previewTracks.length > 1;
            interface SavedTarget {
                path: string;
                trackIndex: number;
                part?: {index: number; count: number; start: number; end: number; chunkSeconds: number};
            }
            const targets: SavedTarget[] = [];
            let splitWarning = "";
            let splitPartsCount = 0;
            const splitSeconds = Math.max(1, splitChunkMinutes) * 60;
            for (let i = 0; i < previewTracks.length; i++) {
                const track = previewTracks[i];
                const ext = extOf(track.blob.type || track.mime || "");
                const baseName = multiple
                    ? `${prefix}-${stampStr}-轨${i + 1}`
                    : `${prefix}-${stampStr}`;
                const name = `${baseName}.${ext}`;
                if (mode === "audio" && autoSplitEnabled) {
                    try {
                        const plan = await planRecordedAudioAutoSplit(track.blob, splitSeconds, baseName, splitPartSuffix);
                        if (plan.parts.length > 1) {
                            splitPartsCount += plan.parts.length;
                            for (const part of plan.parts) {
                                const asset = await uploadAsset(part.name, part.blob, saveDir || undefined);
                                paths.push(asset);
                                targets.push({
                                    path: asset,
                                    trackIndex: i,
                                    part: {
                                        index: part.index,
                                        count: plan.parts.length,
                                        start: part.start,
                                        end: part.end,
                                        chunkSeconds: splitSeconds,
                                    },
                                });
                            }
                            continue;
                        }
                    } catch (splitError) {
                        splitWarning = ` · 自动分片失败，已保存原文件：${(splitError as Error)?.message || splitError}`;
                    }
                }
                const asset = await uploadAsset(name, track.blob, saveDir || undefined);
                paths.push(asset);
                targets.push({path: asset, trackIndex: i});
            }
            savedPaths = paths;
            let marksWritten = 0;
            if (liveMarkers.length && plugin?.loadData && plugin?.saveData) {
                // uploadAsset 返回相对 data 的资源路径（如 attachments.assets/x.webm），标记库按 /data/... 规范键存储
                const markPathOf = (p: string): string => {
                    const s = String(p || "").replace(/\\/g, "/");
                    if (!s) return s;
                    if (s.startsWith("/data/") || /^[A-Za-z]:\//.test(s) || s.startsWith("//")) return s;
                    if (s.startsWith("/")) return `/data${s}`;
                    return `/data/${s.replace(/^\/+/, "")}`;
                };
                for (const target of targets) {
                    let marksForTarget: Array<{t: number; label: string}>;
                    if (target.part) {
                        const part = target.part;
                        marksForTarget = [];
                        for (const m of liveMarkers) {
                            const located = locateMarkerInParts(m.t, part.chunkSeconds, part.count);
                            if (!located || located.partIndex !== part.index - 1) continue;
                            marksForTarget.push({
                                t: Math.max(0, Math.round(located.localT * 100) / 100),
                                label: m.label,
                            });
                        }
                    } else {
                        marksForTarget = liveMarkers.map(m => ({
                            t: Math.max(0, Math.round(m.t * 100) / 100),
                            label: m.label,
                        }));
                    }
                    if (!marksForTarget.length) continue;
                    await updateMarks(plugin, markPathOf(target.path), existing => {
                        const merged = existing.slice();
                        for (const mark of marksForTarget) {
                            if (!merged.some(x => Math.abs(x.t - mark.t) < 0.05 && x.label === mark.label)) {
                                merged.push({t: mark.t, label: mark.label, kind: "bookmark"});
                            }
                        }
                        return merged;
                    });
                }
                marksWritten = liveMarkers.length;
            }
            copyBtn.disabled = false;
            statusEl.textContent = splitPartsCount
                ? `已自动分片并保存 ${paths.length} 个文件：${paths.join("、")}`
                : `已保存 ${paths.length} 轨：${paths.join("、")}`;
            if (splitWarning) statusEl.textContent += splitWarning;
            if (marksWritten) statusEl.textContent += ` · 已写入 ${marksWritten} 个打点`;
            if (autoInsert.checked) {
                const links = paths.map(p => mediaMarkdownFor(p)).join("\n");
                const inserted = insertMarkdownIntoVisibleTab(plugin, `\n${links}\n`);
                if (inserted) {
                    statusEl.textContent += " · 已插入当前笔记";
                } else {
                    statusEl.textContent += " · 当前没有可见 Markdown 笔记";
                    showMessage("未找到可见 Markdown 页签，链接未插入", 3500, "info");
                }
            }
            if (sessionStartWall && recordingNotePaths.size) {
                const mediaPrefs = loadMediaPrefs();
                const primaryTargets = targets.filter(t => t.trackIndex === 0);
                const candidates = primaryTargets.length ? primaryTargets : targets;
                const resolved = await replaceRecordingPlaceholdersInMarkdown(
                    plugin as any,
                    sessionStartWall,
                    (offsetMs) => {
                        const sec = offsetMs / 1000;
                        const target = candidates.find(t => !t.part || (sec >= t.part.start - 0.001 && sec < t.part.end + 0.001)) || candidates[0];
                        if (!target) return "";
                        const partStart = target.part ? target.part.start : 0;
                        const partDuration = target.part ? Math.max(0, target.part.end - target.part.start) : undefined;
                        return resolveRecordingPlaceholderLink(offsetMs, {
                            path: target.path,
                            timestampOffset: mediaPrefs.timestampOffset,
                            partStartSeconds: partStart,
                            duration: partDuration,
                        });
                    },
                    [...recordingNotePaths],
                );
                if (resolved.placeholders) statusEl.textContent += ` · 已回填 ${resolved.placeholders} 处时间戳`;
                else showMessage("录音已保存，但未能在已记录笔记中找到时间戳占位符（可能已手动删除）", 3200, "info");
                recordingNotePaths.clear();
                sessionStartWall = 0;
                tsBtn.disabled = true;
            }
            if (detectSilentChannelOnSave && mode === "audio" && !splitPartsCount) {
                void detectAndOfferMonoFix(previewTracks.slice());
            }
            const sessionToDelete = activeSessionId;
            activeSessionId = "";
            if (sessionToDelete) void deleteRecoverySession(sessionToDelete);
            void pruneRecoverySessions("", 5);
            if (splitPartsCount) showMessage(`已按 ${splitChunkMinutes} 分钟自动分片并保存 ${paths.length} 个 WAV 文件${marksWritten ? `，并写入 ${marksWritten} 个打点` : ""}`, 3500, "info");
            else if (liveMarkers.length) showMessage(`已保存 ${paths.length > 1 ? `${paths.length} 个媒体资源` : "媒体"}，并写入 ${liveMarkers.length} 个打点`, 2500, "info");
            else showMessage(paths.length > 1 ? `已保存 ${paths.length} 个媒体资源` : "媒体已保存到资源", 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            saveBtn.disabled = false;
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            busy = false;
        }
    });

    copyBtn.addEventListener("click", async () => {
        if (!savedPaths.length) return;
        const text = savedPaths.map(p => mediaMarkdownFor(p)).join("\n");
        try {
            await navigator.clipboard.writeText(text);
            showMessage("资源链接已复制", 2000, "info");
        } catch {
            showMessage(text, 5000, "info");
        }
    });

    recoverBtn.addEventListener("click", () => {
        const data = recoveryCandidate;
        if (!data) return;
        recoveryCandidate = null;
        hideRecoveryBanner();
        activeSessionId = data.id;
        clearPreview();
        applyModeVisual(data.mode);
        syncAudioExtra();
        savedPaths = [];
        saveBtn.disabled = false;
        copyBtn.disabled = true;
        showPlayback(data.trackBlobs);
        statusEl.textContent = `已恢复上次未保存的录制 · ${data.trackBlobs.length} 轨 · ${(data.totalBytes / 1024 / 1024).toFixed(2)} MB`;
        toggleBtn.textContent = "重新录制";
    });

    discardBtn.addEventListener("click", () => {
        if (!recoveryCandidate) return;
        const id = recoveryCandidate.id;
        recoveryCandidate = null;
        hideRecoveryBanner();
        void deleteRecoverySession(id);
        showMessage("已丢弃未保存的录制", 2000, "info");
    });

    if (hasPlugin) {
        void findLatestRecoverableSession().then(session => {
            if (!dialogAlive || !session || captureTracks.length || previewTracks.length) return;
            recoveryCandidate = session;
            recoveryTextEl.textContent = `发现未保存的录制：${formatRecoveryTime(session.createdAt)} · ${recoveryModeLabel(session.mode)} · ${session.trackBlobs.length} 轨 · ${(session.totalBytes / 1024).toFixed(1)} KB`;
            recoveryEl.style.display = "";
        });
    }
}

/** 快速口述到当前可见 Markdown 页签：音频只在内存中用于转写，不保存到资源。 */
export function openQuickNoteDialog(plugin?: any): void {
    let destroyed = false;
    let cfg: MediaJournalConfig = {...DEFAULT_MEDIA_CONFIG, multiTrackDevices: []};
    let transSettings: AudioTranscribeSettings | null = null;
    let recorder: MediaRecorder | null = null;
    let stream: MediaStream | null = null;
    let chunks: BlobPart[] = [];
    let mime = "";
    let timer: number | null = null;
    let startedAt = 0;
    let elapsed = 0;
    let busy = false;
    let audioDeviceId = "";
    let quickRewrite = false;
    let quickNoteCfg: QuickNoteConfig = normalizeQuickNoteConfig(null);
    let quickNoteCfgReady = false;

    const dialog = new Dialog({
        title: "快速口述到笔记",
        content: `<div class="b3-dialog__content syfe-quicknote">
            <div class="syfe-quicknote__row">
                <span class="syfe-orphan__status" id="syfe-quicknote-status">准备就绪</span>
                <span class="syfe-recorder__time" id="syfe-quicknote-time">00:00</span>
            </div>
            <div class="syfe-quicknote__options">
                <label class="syfe-recorder__device">麦克风
                    <select class="b3-select" id="syfe-quicknote-device"><option value="">系统默认</option></select>
                </label>
                <label class="syfe-recorder__device">AI 润色档案
                    <select class="b3-select" id="syfe-quicknote-profile"><option value="">不润色（直接插入转写）</option></select>
                </label>
                <button class="b3-button b3-button--outline" id="syfe-quicknote-manage" type="button">管理档案…</button>
            </div>
            <div class="syfe-quicknote__engine" id="syfe-quicknote-engine">转写引擎：等待设置…</div>
            <details class="syfe-quicknote__enginebox" id="syfe-quicknote-engine-box">
                <summary>快速口述转写引擎设置（可选，独立于录音转写）</summary>
                <div class="syfe-quicknote__enginegrid">
                    <label>转写引擎
                        <select class="b3-select" id="syfe-quicknote-engine-select">
                            <option value="">跟随录音转写引擎（默认）</option>
                            <option value="openai">OpenAI 兼容 Whisper</option>
                            <option value="voxtral">Mistral Voxtral</option>
                            <option value="deepgram">Deepgram</option>
                            <option value="gemini">Google Gemini</option>
                            <option value="local">本地 whisper.cpp（桌面，离线）</option>
                        </select>
                    </label>
                    <label>模型
                        <input class="b3-text-field" id="syfe-quicknote-engine-model" placeholder="留空使用所选引擎默认模型" autocomplete="off">
                    </label>
                    <label>接口地址 Base URL
                        <input class="b3-text-field" id="syfe-quicknote-engine-baseurl" placeholder="留空使用所选引擎默认地址" autocomplete="off">
                    </label>
                    <label>API Key
                        <input class="b3-text-field" id="syfe-quicknote-engine-apikey" type="password" placeholder="留空且同引擎时沿用录音转写 Key" autocomplete="off">
                    </label>
                    <button class="b3-button b3-button--outline" id="syfe-quicknote-engine-save" type="button">保存转写引擎</button>
                </div>
                <div class="syfe-quicknote__enginehint">快速口述可使用独立转写引擎，不影响音频面板的常规转写设置；选择「跟随」时沿用常规转写设置。</div>
            </details>
            <div class="syfe-quicknote__actions">
                <button class="b3-button b3-button--outline" id="syfe-quicknote-toggle">开始口述</button>
            </div>
            <textarea class="b3-text-field syfe-quicknote__output" id="syfe-quicknote-output" readonly rows="4" style="display:none"></textarea>
            <div class="syfe-orphan__status">音频只在内存中用于转写，不保存到思源资源；再次点击按钮结束并转写，文字插入当前可见 Markdown 页签的光标处。若没有可见笔记，会自动复制到剪贴板并显示在下方文本框。</div>
        </div>`,
        width: "560px",
        height: "520px",
        destroyCallback: () => {
            destroyed = true;
            if (timer !== null) {
                window.clearInterval(timer);
                timer = null;
            }
            if (recorder && recorder.state !== "inactive") {
                try { recorder.stop(); } catch { /* ignore */ }
            }
            recorder = null;
            stopStreamTracks(stream);
            stream = null;
            chunks = [];
        },
    });
    const statusEl = dialog.element.querySelector("#syfe-quicknote-status") as HTMLElement;
    const timeEl = dialog.element.querySelector("#syfe-quicknote-time") as HTMLElement;
    const deviceSelect = dialog.element.querySelector("#syfe-quicknote-device") as HTMLSelectElement;
    const profileSelect = dialog.element.querySelector("#syfe-quicknote-profile") as HTMLSelectElement;
    const manageBtn = dialog.element.querySelector("#syfe-quicknote-manage") as HTMLButtonElement;
    const engineEl = dialog.element.querySelector("#syfe-quicknote-engine") as HTMLElement;
    const engineSelect = dialog.element.querySelector("#syfe-quicknote-engine-select") as HTMLSelectElement;
    const engineModelInput = dialog.element.querySelector("#syfe-quicknote-engine-model") as HTMLInputElement;
    const engineBaseInput = dialog.element.querySelector("#syfe-quicknote-engine-baseurl") as HTMLInputElement;
    const engineKeyInput = dialog.element.querySelector("#syfe-quicknote-engine-apikey") as HTMLInputElement;
    const engineSaveBtn = dialog.element.querySelector("#syfe-quicknote-engine-save") as HTMLButtonElement;
    const toggleBtn = dialog.element.querySelector("#syfe-quicknote-toggle") as HTMLButtonElement;
    const outputEl = dialog.element.querySelector("#syfe-quicknote-output") as HTMLTextAreaElement;

    const hasPlugin = !!plugin?.loadData;
    const persistQuickConfig = () => {
        if (!plugin?.saveData) return;
        void plugin.saveData(MEDIA_CONFIG_KEY, {...cfg, version: 2, audioDeviceId, quickNoteRewrite: quickRewrite});
    };
    const renderQuickNoteProfiles = () => {
        const selected = quickNoteCfg.selectedProfileId;
        profileSelect.innerHTML = `<option value="">不润色（直接插入转写）</option>` + quickNoteCfg.profiles.map(p =>
            `<option value="${String(p.id).replace(/"/g, "&quot;")}">${String(p.name).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</option>`,
        ).join("");
        profileSelect.value = quickNoteCfg.profiles.some(p => p.id === selected) ? selected : "";
        profileSelect.disabled = !quickNoteCfgReady;
        manageBtn.disabled = !quickNoteCfgReady;
    };

    if (!hasPlugin) {
        deviceSelect.disabled = true;
        profileSelect.disabled = true;
        manageBtn.disabled = true;
        toggleBtn.disabled = true;
        statusEl.textContent = "当前入口没有插件实例，无法读取转写设置";
    } else {
        void loadMediaConfig(plugin).then(async loaded => {
            if (destroyed) return;
            cfg = loaded;
            audioDeviceId = loaded.audioDeviceId || "";
            quickRewrite = loaded.quickNoteRewrite;
            void persistQuickConfig();
            const loadedQuick = await loadQuickNoteConfig(plugin);
            if (destroyed) return;
            const migration = migrateLegacyQuickNoteRewrite(loadedQuick, quickRewrite);
            quickNoteCfg = migration.config;
            quickNoteCfgReady = true;
            if (migration.migrated) {
                quickRewrite = false;
                cfg.quickNoteRewrite = false;
                void persistQuickConfig();
            }
            if (migration.migrated || !loadedQuick.legacyMigrated) {
                void saveQuickNoteConfig(plugin, quickNoteCfg).catch(() => undefined);
            }
            renderQuickNoteProfiles();
            void (async () => {
                try {
                    const devices = await navigator.mediaDevices?.enumerateDevices?.() || [];
                    if (destroyed) return;
                    const inputs = devices.filter(d => d.kind === "audioinput");
                    deviceSelect.innerHTML = `<option value="">系统默认</option>` + inputs.map((d, i) =>
                        `<option value="${String(d.deviceId).replace(/"/g, "&quot;")}">${String(d.label || `麦克风 ${i + 1}`).replace(/</g, "&lt;")}</option>`,
                    ).join("");
                    if (audioDeviceId && inputs.some(d => d.deviceId === audioDeviceId)) deviceSelect.value = audioDeviceId;
                    else if (audioDeviceId) {
                        const opt = document.createElement("option");
                        opt.value = audioDeviceId;
                        opt.textContent = "已保存的麦克风（当前不可用）";
                        deviceSelect.appendChild(opt);
                        deviceSelect.value = audioDeviceId;
                    }
                } catch {
                    // 保持系统默认
                }
            })();
        });
        void loadAudioTranscribeSettings(plugin).then(settings => {
            if (destroyed) return;
            transSettings = settings;
            renderEngineSettings();
        });
    }
    const syncEngineInputs = () => {
        const independent = !!engineSelect.value;
        engineModelInput.disabled = !independent;
        engineBaseInput.disabled = !independent;
        engineKeyInput.disabled = !independent;
        engineSaveBtn.disabled = !hasPlugin;
    };
    const renderEngineSettings = () => {
        if (!transSettings) return;
        const effective = quickNoteTranscribeSettings(transSettings);
        const selectedEngine = transSettings.quickNoteEngine || "";
        engineSelect.value = selectedEngine;
        engineModelInput.value = transSettings.quickNoteModel || "";
        engineBaseInput.value = transSettings.quickNoteBaseUrl || "";
        engineKeyInput.value = transSettings.quickNoteApiKey || "";
        const defaults = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[effective.engine];
        engineModelInput.placeholder = `留空使用默认模型（${defaults.model}）`;
        engineBaseInput.placeholder = `留空使用默认地址（${defaults.baseUrl}）`;
        engineKeyInput.placeholder = selectedEngine && selectedEngine === transSettings.engine
            ? "留空沿用常规转写 API Key"
            : "已选独立引擎时请填写 API Key（本地端点可留空）";
        syncEngineInputs();
        const desc = describeQuickNoteTranscriptionSettings(transSettings);
        engineEl.textContent = `转写引擎：${desc.label} · ${desc.model}${desc.independent ? "（快速口述独立引擎）" : ""}`;
    };
    if (hasPlugin) {
        engineSelect.addEventListener("change", syncEngineInputs);
        engineSaveBtn.addEventListener("click", async () => {
            if (!hasPlugin || !plugin?.saveData) return;
            if (!transSettings) {
                statusEl.textContent = "转写设置尚未加载完成，请稍后再试";
                return;
            }
            const engine = engineSelect.value as AudioTranscribeEngine | "";
            const next: AudioTranscribeSettings = {
                ...transSettings,
                quickNoteEngine: engine || "",
                quickNoteModel: engineModelInput.value.trim(),
                quickNoteBaseUrl: engineBaseInput.value.trim(),
                quickNoteApiKey: engineKeyInput.value.trim(),
            };
            try {
                transSettings = await saveAudioTranscribeSettings(plugin, next);
                if (destroyed) return;
                renderEngineSettings();
                statusEl.textContent = transSettings.quickNoteEngine
                    ? "已保存快速口述独立转写引擎设置"
                    : "已保存：快速口述将跟随常规转写引擎";
                showMessage(statusEl.textContent, 2200, "info");
            } catch (e: any) {
                if (destroyed) return;
                statusEl.textContent = `保存转写引擎失败：${e?.message || e}`;
                showMessage(statusEl.textContent, 3200, "error");
            }
        });
    } else {
        engineSelect.disabled = true;
        engineModelInput.disabled = true;
        engineBaseInput.disabled = true;
        engineKeyInput.disabled = true;
        engineSaveBtn.disabled = true;
    }
    deviceSelect.addEventListener("change", () => {
        audioDeviceId = deviceSelect.value || "";
        persistQuickConfig();
    });
    profileSelect.addEventListener("change", () => {
        if (!quickNoteCfgReady) return;
        quickNoteCfg = selectQuickNoteProfile(quickNoteCfg, profileSelect.value);
        void saveQuickNoteConfig(plugin, quickNoteCfg).catch(() => undefined);
    });
    manageBtn.addEventListener("click", () => {
        if (!quickNoteCfgReady) return;
        openQuickNoteProfilesDialog(plugin, {
            getConfig: () => quickNoteCfg,
            onChange: next => {
                quickNoteCfg = normalizeQuickNoteConfig(next);
                renderQuickNoteProfiles();
            },
        });
    });

    const tick = () => {
        const total = elapsed + (startedAt ? Date.now() - startedAt : 0);
        const sec = Math.max(0, Math.floor(total / 1000));
        timeEl.textContent = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    };

    const finishStop = async () => {
        stopStreamTracks(stream);
        stream = null;
        if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
        }
        const blob = new Blob(chunks, {type: mime || recorder?.mimeType || "audio/webm"});
        chunks = [];
        recorder = null;
        if (destroyed) return;
        if (!blob.size) {
            statusEl.textContent = "没有录到内容";
            toggleBtn.disabled = false;
            toggleBtn.textContent = "开始口述";
            deviceSelect.disabled = false;
            return;
        }
        if (!transSettings) {
            statusEl.textContent = "转写设置尚未加载完成，请稍后再试";
            toggleBtn.disabled = false;
            toggleBtn.textContent = "重新口述";
            deviceSelect.disabled = false;
            return;
        }
        statusEl.textContent = "正在转写…";
        try {
            const effectiveTransSettings = quickNoteTranscribeSettings(transSettings);
            const result = await transcribeAudioBlob(
                blob,
                `quick-note.${extOf(blob.type)}`,
                effectiveTransSettings,
                msg => { if (!destroyed) statusEl.textContent = msg; },
            );
            if (destroyed) return;
            let text = String(result.text || "").trim();
            if (!text) throw new Error("转写结果为空");
            const profile = resolveQuickNoteProfile(quickNoteCfg, quickNoteCfg.selectedProfileId);
            if (profile) {
                statusEl.textContent = `正在按「${profile.name}」润色…`;
                try {
                    const runProfile = await resolveQuickNoteProfileForRun(profile);
                    if (runProfile.resolved.source === "note" && runProfile.profile.prompt !== profile.prompt) {
                        quickNoteCfg = normalizeQuickNoteConfig({
                            ...quickNoteCfg,
                            profiles: quickNoteCfg.profiles.map(p => p.id === profile.id ? {...p, prompt: runProfile.profile.prompt} : p),
                        });
                        void saveQuickNoteConfig(plugin, quickNoteCfg).catch(() => undefined);
                    } else if (runProfile.resolved.source === "fallback") {
                        showMessage("润色档案来源笔记无法读取，沿用上次正文", 3000, "info");
                    }
                    const rewritten = await rewriteTranscriptText(plugin, text, buildQuickNoteRewriteInstruction(runProfile.profile));
                    if (destroyed) return;
                    if (rewritten) text = rewritten;
                } catch (rewriteError) {
                    if (destroyed) return;
                    showMessage(`AI 润色失败，已插入原转写：${(rewriteError as Error)?.message || rewriteError}`, 4000, "info");
                }
            }
            outputEl.value = text;
            outputEl.style.display = "";
            const inserted = insertMarkdownIntoVisibleTab(plugin, `${text}\n`);
            if (inserted) {
                statusEl.textContent = `已插入当前笔记（${text.length} 字）`;
                showMessage("口述内容已插入当前笔记", 2500, "info");
            } else {
                let copied = false;
                try {
                    if (navigator.clipboard?.writeText) {
                        await navigator.clipboard.writeText(text);
                        copied = true;
                    }
                } catch {
                    copied = false;
                }
                if (destroyed) return;
                if (copied) {
                    statusEl.textContent = "未找到可见 Markdown 页签，转写结果已复制到剪贴板";
                    showMessage("未找到可见 Markdown 页签，已复制到剪贴板", 3000, "info");
                } else {
                    statusEl.textContent = "未找到可见 Markdown 页签，转写结果已显示在下方";
                    showMessage("未找到可见 Markdown 页签，请手动复制转写结果", 4000, "info");
                }
            }
        } catch (e) {
            if (destroyed) return;
            statusEl.textContent = `转写失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            busy = false;
            if (!destroyed) {
                toggleBtn.disabled = false;
                toggleBtn.textContent = "重新口述";
                deviceSelect.disabled = false;
            }
        }
    };

    const start = async () => {
        if (busy) return;
        busy = true;
        toggleBtn.disabled = true;
        outputEl.style.display = "none";
        if (!transSettings) transSettings = await loadAudioTranscribeSettings(plugin);
        const effectiveTransSettings = quickNoteTranscribeSettings(transSettings);
        const readiness = audioTranscribeReady(effectiveTransSettings);
        if (!readiness.ok) {
            busy = false;
            toggleBtn.disabled = false;
            const reason = readiness.reason || "请先配置转写引擎";
            statusEl.textContent = transSettings.quickNoteEngine ? `快速口述独立转写引擎未就绪：${reason}` : reason;
            showMessage(statusEl.textContent, 4000, "info");
            return;
        }
        statusEl.textContent = "请求麦克风权限…";
        try {
            const constraints: MediaTrackConstraints = {
                echoCancellation: cfg.echoCancellation,
                noiseSuppression: true,
                ...(audioDeviceId ? {deviceId: {exact: audioDeviceId}} : {}),
            };
            stream = await navigator.mediaDevices.getUserMedia({audio: constraints});
        } catch (e) {
            busy = false;
            toggleBtn.disabled = false;
            statusEl.textContent = `无法口述：${(e as Error)?.message || e}`;
            showMessage("麦克风或权限不可用，检查系统设置后重试", 4000, "error");
            return;
        }
        if (destroyed) {
            stopStreamTracks(stream);
            stream = null;
            busy = false;
            return;
        }
        const pickedMime = pickMime("audio");
        try {
            const options: MediaRecorderOptions = {};
            if (pickedMime) options.mimeType = pickedMime;
            mime = pickedMime || "audio/webm";
            recorder = new MediaRecorder(stream, options);
        } catch (e) {
            stopStreamTracks(stream);
            stream = null;
            busy = false;
            toggleBtn.disabled = false;
            statusEl.textContent = `录制器初始化失败：${(e as Error)?.message || e}`;
            return;
        }
        chunks = [];
        recorder.addEventListener("dataavailable", e => {
            if (e.data && e.data.size) chunks.push(e.data);
        });
        recorder.addEventListener("stop", () => {
            if (!destroyed) void finishStop();
        });
        try {
            recorder.start(500);
        } catch (e) {
            stopStreamTracks(stream);
            stream = null;
            recorder = null;
            busy = false;
            toggleBtn.disabled = false;
            statusEl.textContent = `无法开始口述：${(e as Error)?.message || e}`;
            return;
        }
        startedAt = Date.now();
        elapsed = 0;
        tick();
        timer = window.setInterval(tick, 500);
        busy = false;
        toggleBtn.disabled = false;
        toggleBtn.textContent = "停止并转写";
        deviceSelect.disabled = true;
        statusEl.textContent = "正在口述… 再次点击结束并转写";
    };

    toggleBtn.addEventListener("click", () => {
        if (recorder && recorder.state !== "inactive") {
            elapsed += startedAt ? Date.now() - startedAt : 0;
            startedAt = 0;
            busy = true;
            toggleBtn.disabled = true;
            statusEl.textContent = "正在结束…";
            try { recorder.stop(); } catch { /* ignore */ }
        } else {
            void start();
        }
    });
}

// 兼容旧入口名
export const openAudioRecorderDialog = openMediaRecorderDialog;