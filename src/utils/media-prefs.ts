// 媒体页签播放偏好（audio-player Playback Settings 按功能并入）
// 播放结束处理（暂停/循环）、画面比例（自动/4:3/16:9）、方向（横屏/竖屏）、
// 切换新闻页签时的处理策略，以及可自定义的播放器快捷键。
import {normalizeHotkeyText} from "./hotkey";

export type MediaEndMode = "pause" | "loop";
export type MediaVideoRatio = "auto" | "4:3" | "16:9";
export type MediaOrientation = "landscape" | "portrait";
export type MediaLeaveBehavior = "keep" | "pause" | "stop";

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
    /** 悬浮视频窗口尺寸（拖动缩放手柄后记忆） */
    floatVideoWidth?: number;
    floatVideoHeight?: number;
    /** 音频页签是否显示增强波形（参考 audio-recorder Waveform） */
    showWaveform: boolean;
    /** 音频页签是否开启实时语音增强（参考 audio-recorder LiveVoiceBoost） */
    voiceBoost: boolean;
}

const STORAGE_KEY = "syfe-media-prefs-v1";
const VALID_LEAVE: MediaLeaveBehavior[] = ["keep", "pause", "stop"];

export const DEFAULT_MEDIA_PREFS: MediaPrefs = {
    endMode: "pause",
    videoRatio: "auto",
    orientation: "landscape",
    leaveAudio: "keep",
    leaveVideo: "keep",
    shortcuts: defaultMediaShortcuts(),
    showWaveform: true,
    voiceBoost: false,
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
    if (typeof raw.floatVideoWidth === "number" && isFinite(raw.floatVideoWidth) && raw.floatVideoWidth > 0) {
        out.floatVideoWidth = Math.max(160, Math.round(raw.floatVideoWidth));
    }
    if (typeof raw.floatVideoHeight === "number" && isFinite(raw.floatVideoHeight) && raw.floatVideoHeight > 0) {
        out.floatVideoHeight = Math.max(80, Math.round(raw.floatVideoHeight));
    }
    if (typeof raw.showWaveform === "boolean") out.showWaveform = raw.showWaveform;
    if (typeof raw.voiceBoost === "boolean") out.voiceBoost = raw.voiceBoost;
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