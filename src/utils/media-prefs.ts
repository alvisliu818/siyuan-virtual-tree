// 媒体页签播放偏好（audio-player Playback Settings 按功能并入）
// 播放结束处理（暂停/循环）、画面比例（自动/4:3/16:9）、方向（横屏/竖屏）、
// 切换新闻页签时的处理策略，以及可自定义的播放器快捷键。
import {normalizeHotkeyText} from "./hotkey";
import {DEFAULT_SCREENSHOT_EMBED_TEMPLATE, DEFAULT_SCREENSHOT_TEMPLATE, DEFAULT_TIMESTAMP_TEMPLATE, normalizeMediaTemplate, normalizeTimestampOffset} from "./media-note-templates";

export type MediaEndMode = "pause" | "loop";
export type MediaVideoRatio = "auto" | "4:3" | "16:9";
export type MediaOrientation = "landscape" | "portrait";
export type MediaLeaveBehavior = "keep" | "pause" | "stop";
export type MediaScreenshotFormat = "png" | "jpeg" | "webp";

export type MediaShortcutAction =
    | "togglePlay"
    | "seekBackward"
    | "seekForward"
    | "cycleStepBackward"
    | "cycleStepForward"
    | "volumeUp"
    | "volumeDown"
    | "toggleMute"
    | "toggleSubtitle"
    | "toggleFullscreen"
    | "togglePip"
    | "toggleFloat"
    | "prevSibling"
    | "nextSibling";

export interface MediaShortcutDef {
    id: MediaShortcutAction;
    label: string;
    defaultKey: string;
}

/** 与参考 audio-player 对齐的快捷键清单（另外补充静音/悬浮/同目录切换）。 */
export const MEDIA_SHORTCUT_DEFS: MediaShortcutDef[] = [
    {id: "togglePlay", label: "播放 / 暂停", defaultKey: "Space"},
    {id: "seekBackward", label: "后退一步（按当前步长）", defaultKey: "ArrowLeft"},
    {id: "seekForward", label: "前进一步（按当前步长）", defaultKey: "ArrowRight"},
    {id: "cycleStepBackward", label: "缩小跳转步长（5秒 → 关键帧 → 帧）", defaultKey: "Shift+ArrowLeft"},
    {id: "cycleStepForward", label: "放大跳转步长（帧 → 关键帧 → 5秒）", defaultKey: "Shift+ArrowRight"},
    {id: "volumeUp", label: "音量 +5%", defaultKey: "ArrowUp"},
    {id: "volumeDown", label: "音量 -5%", defaultKey: "ArrowDown"},
    {id: "toggleMute", label: "静音 / 取消静音", defaultKey: "m"},
    {id: "toggleSubtitle", label: "显示 / 隐藏字幕或歌词", defaultKey: "c"},
    {id: "toggleFullscreen", label: "进入 / 退出全屏", defaultKey: "f"},
    {id: "togglePip", label: "画中画", defaultKey: "p"},
    {id: "toggleFloat", label: "悬浮播放", defaultKey: "Shift+F"},
    {id: "prevSibling", label: "同目录上一个媒体", defaultKey: ","},
    {id: "nextSibling", label: "同目录下一个媒体", defaultKey: "."},
];

export function defaultMediaShortcuts(): Record<MediaShortcutAction, string> {
    const out = {} as Record<MediaShortcutAction, string>;
    for (const def of MEDIA_SHORTCUT_DEFS) out[def.id] = def.defaultKey;
    return out;
}

export interface MediaPrefs {
    endMode: MediaEndMode;
    videoRatio: MediaVideoRatio;
    orientation: MediaOrientation;
    /** 页签切到后台/被关闭时的处理: keep=继续播放并悬浮, pause=暂停, stop=停止并归零 */
    leaveAudio: MediaLeaveBehavior;
    leaveVideo: MediaLeaveBehavior;
    /** 动作 id → 规范化后的键位（空串 = 禁用该快捷键） */
    shortcuts: Record<MediaShortcutAction, string>;
    /** 悬浮视频窗口尺寸（与参考 audio-player videoPlayerWidth/Height 对齐，默认 480×320） */
    floatVideoWidth: number;
    floatVideoHeight: number;
    /** 是否允许拖拽悬浮视频右下角调整尺寸（参考 videoResizeEnabled） */
    videoResizeEnabled: boolean;
    /** 音频页签是否显示增强波形（参考 audio-recorder Waveform） */
    showWaveform: boolean;
    /** 音频页签是否开启实时语音增强（参考 audio-recorder LiveVoiceBoost） */
    voiceBoost: boolean;
    /** 记笔记时间戳模板：{{TIMESTAMP}} 指向当前媒体时间链接（参考 media-extended timestampTemplate） */
    timestampTemplate: string;
    /** 当前帧截图模板：{{SCREENSHOT}} 截图嵌入，{{TIMESTAMP}} 时间链接（参考 screenshotTemplate） */
    screenshotTemplate: string;
    /** 截图嵌入 alt 模板：{{TITLE}} 媒体名，{{DURATION}} 时间（参考 screenshotEmbedTemplate） */
    screenshotEmbedTemplate: string;
    /** 时间戳整体前后偏移秒数 [-10, 10]（参考 timestampOffset） */
    timestampOffset: number;
    /** 在选区前插入（默认选区后追加；参考 insertBefore） */
    insertBefore: boolean;
    /** 截图格式（参考 screenshotFormat；默认保持历史 PNG） */
    screenshotFormat: MediaScreenshotFormat;
    /** 有损截图质量 0.1–1（参考 screenshotQuality，仅 jpeg/webp 生效） */
    screenshotQuality: number;
    /** 截图保存目录（参考 screenshotFolderPath；空 = 沿用附件位置设置） */
    screenshotFolderPath: string;
}

const STORAGE_KEY = "syfe-media-prefs-v1";
const VALID_LEAVE: MediaLeaveBehavior[] = ["keep", "pause", "stop"];

export const DEFAULT_FLOAT_VIDEO_WIDTH = 480;
export const DEFAULT_FLOAT_VIDEO_HEIGHT = 320;
export const MIN_FLOAT_VIDEO_WIDTH = 120;
export const MAX_FLOAT_VIDEO_WIDTH = 1200;
export const MIN_FLOAT_VIDEO_HEIGHT = 192;
export const MAX_FLOAT_VIDEO_HEIGHT = 800;

function normalizeFloatDimension(value: unknown, min: number, max: number, fallback: number): number {
    let n: number;
    if (typeof value === "number") n = value;
    else if (typeof value === "string" && value.trim()) n = Number(value);
    else return fallback;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

export function clampFloatVideoWidth(value: unknown): number {
    return normalizeFloatDimension(value, MIN_FLOAT_VIDEO_WIDTH, MAX_FLOAT_VIDEO_WIDTH, DEFAULT_FLOAT_VIDEO_WIDTH);
}

export function clampFloatVideoHeight(value: unknown): number {
    return normalizeFloatDimension(value, MIN_FLOAT_VIDEO_HEIGHT, MAX_FLOAT_VIDEO_HEIGHT, DEFAULT_FLOAT_VIDEO_HEIGHT);
}

export const DEFAULT_MEDIA_PREFS: MediaPrefs = {
    endMode: "pause",
    videoRatio: "auto",
    orientation: "landscape",
    leaveAudio: "keep",
    leaveVideo: "keep",
    shortcuts: defaultMediaShortcuts(),
    floatVideoWidth: DEFAULT_FLOAT_VIDEO_WIDTH,
    floatVideoHeight: DEFAULT_FLOAT_VIDEO_HEIGHT,
    videoResizeEnabled: true,
    showWaveform: true,
    voiceBoost: false,
    timestampTemplate: DEFAULT_TIMESTAMP_TEMPLATE,
    screenshotTemplate: DEFAULT_SCREENSHOT_TEMPLATE,
    screenshotEmbedTemplate: DEFAULT_SCREENSHOT_EMBED_TEMPLATE,
    timestampOffset: 0,
    insertBefore: false,
    screenshotFormat: "png",
    screenshotQuality: 0.92,
    screenshotFolderPath: "",
};

export function normalizeMediaPrefs(raw: any): MediaPrefs {
    const out: MediaPrefs = {
        ...DEFAULT_MEDIA_PREFS,
        shortcuts: {...DEFAULT_MEDIA_PREFS.shortcuts},
    };
    if (!raw || typeof raw !== "object") return out;
    if (raw.endMode === "loop" || raw.endMode === "pause") out.endMode = raw.endMode;
    if (raw.videoRatio === "auto" || raw.videoRatio === "4:3" || raw.videoRatio === "16:9") out.videoRatio = raw.videoRatio;
    if (raw.orientation === "landscape" || raw.orientation === "portrait") out.orientation = raw.orientation;
    if (VALID_LEAVE.includes(raw.leaveAudio)) out.leaveAudio = raw.leaveAudio;
    if (VALID_LEAVE.includes(raw.leaveVideo)) out.leaveVideo = raw.leaveVideo;
    if (raw.shortcuts && typeof raw.shortcuts === "object") {
        for (const def of MEDIA_SHORTCUT_DEFS) {
            if (!(def.id in raw.shortcuts)) continue;
            const saved = raw.shortcuts[def.id];
            out.shortcuts[def.id] = typeof saved === "string" ? normalizeHotkeyText(saved) : def.defaultKey;
        }
    }
    out.floatVideoWidth = clampFloatVideoWidth(raw.floatVideoWidth);
    out.floatVideoHeight = clampFloatVideoHeight(raw.floatVideoHeight);
    if (typeof raw.videoResizeEnabled === "boolean") out.videoResizeEnabled = raw.videoResizeEnabled;
    if (typeof raw.showWaveform === "boolean") out.showWaveform = raw.showWaveform;
    if (typeof raw.voiceBoost === "boolean") out.voiceBoost = raw.voiceBoost;
    out.timestampTemplate = normalizeMediaTemplate(raw.timestampTemplate, DEFAULT_TIMESTAMP_TEMPLATE);
    out.screenshotTemplate = normalizeMediaTemplate(raw.screenshotTemplate, DEFAULT_SCREENSHOT_TEMPLATE);
    out.screenshotEmbedTemplate = normalizeMediaTemplate(raw.screenshotEmbedTemplate, DEFAULT_SCREENSHOT_EMBED_TEMPLATE);
    out.timestampOffset = normalizeTimestampOffset(raw.timestampOffset);
    if (typeof raw.insertBefore === "boolean") out.insertBefore = raw.insertBefore;
    if (raw.screenshotFormat === "png" || raw.screenshotFormat === "jpeg" || raw.screenshotFormat === "webp") {
        out.screenshotFormat = raw.screenshotFormat;
    }
    const q = Number(raw.screenshotQuality);
    if (Number.isFinite(q)) out.screenshotQuality = Math.max(0.1, Math.min(1, Math.round(q * 100) / 100));
    if (typeof raw.screenshotFolderPath === "string") out.screenshotFolderPath = raw.screenshotFolderPath.trim().slice(0, 300);
    return out;
}

export function loadMediaPrefs(): MediaPrefs {
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
        return normalizeMediaPrefs(raw);
    } catch {
        return normalizeMediaPrefs(null);
    }
}

export function saveMediaPrefs(prefs: MediaPrefs): MediaPrefs {
    const normalized = normalizeMediaPrefs(prefs);
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
        // localStorage 不可用时仅本次会话生效
    }
    return normalized;
}

export function nextVideoRatio(current: MediaVideoRatio): MediaVideoRatio {
    return current === "auto" ? "4:3" : current === "4:3" ? "16:9" : "auto";
}

export function nextOrientation(current: MediaOrientation): MediaOrientation {
    return current === "landscape" ? "portrait" : "landscape";
}