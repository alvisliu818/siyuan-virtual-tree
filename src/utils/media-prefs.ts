// 媒体页签播放偏好（audio-player Playback Settings 按功能并入）
// 播放结束处理（暂停/循环）、画面比例（自动/4:3/16:9）与方向（横屏/竖屏）。
export type MediaEndMode = "pause" | "loop";
export type MediaVideoRatio = "auto" | "4:3" | "16:9";
export type MediaOrientation = "landscape" | "portrait";

export interface MediaPrefs {
    endMode: MediaEndMode;
    videoRatio: MediaVideoRatio;
    orientation: MediaOrientation;
}

const STORAGE_KEY = "syfe-media-prefs-v1";

const DEFAULT_PREFS: MediaPrefs = {
    endMode: "pause",
    videoRatio: "auto",
    orientation: "landscape",
};

export function normalizeMediaPrefs(raw: any): MediaPrefs {
    const out: MediaPrefs = {...DEFAULT_PREFS};
    if (!raw || typeof raw !== "object") return out;
    if (raw.endMode === "loop" || raw.endMode === "pause") out.endMode = raw.endMode;
    if (raw.videoRatio === "auto" || raw.videoRatio === "4:3" || raw.videoRatio === "16:9") out.videoRatio = raw.videoRatio;
    if (raw.orientation === "landscape" || raw.orientation === "portrait") out.orientation = raw.orientation;
    return out;
}

export function loadMediaPrefs(): MediaPrefs {
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
        return normalizeMediaPrefs(raw);
    } catch {
        return {...DEFAULT_PREFS};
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