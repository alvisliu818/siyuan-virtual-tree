// 移动端屏幕常亮。
//
// 思源移动端插件跑在 Android WebView 里，没有原生 Activity 权限，
// 只能走两条前端路径：
// 1. Screen Wake Lock API（Chromium 84+，最干净；页面隐藏时系统会自动释放，
//    回到前台需要重新申请）；
// 2. 兜底：一个不可见的循环视频，部分 WebView 会把它当作“正在播放的媒体”
//    从而不触发系统息屏（不是所有 ROM 都吃这一套）。
//
// 手动开关和同步任务持有是两套计数：同步开始自动 hold，结束 release；
// 手动开关打开时即使没有同步也一直保持。两者互不覆盖。

import {isMobileFrontend} from "./platform";

export type ScreenAwakeMode = "off" | "pending" | "wake-lock" | "video" | "unsupported";

let manual = false;
let holds = 0;
let active = false;
let mode: ScreenAwakeMode = "off";
let wakeLock: any = null;
let fallbackVideo: HTMLVideoElement | null = null;
let fallbackStream: MediaStream | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let visibilityBound = false;
let gestureBound = false;

function want(): boolean {
    return manual || holds > 0;
}

function setMode(next: ScreenAwakeMode): void {
    mode = next;
    try {
        window.dispatchEvent(new CustomEvent("syfe:screen-awake-changed", {detail: {mode: next, manual, holds}}));
    } catch {
        // ignore
    }
}

export function getScreenAwakeMode(): ScreenAwakeMode {
    return mode;
}

export function isManualScreenAwake(): boolean {
    return manual;
}

export function screenAwakeHoldCount(): number {
    return holds;
}

function clearRetry(): void {
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
}

function scheduleRetry(): void {
    clearRetry();
    if (!active || document.visibilityState !== "visible") return;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        if (active && !wakeLock && !fallbackVideo) void acquire();
    }, 1200);
}

function stopFallback(): void {
    if (fallbackVideo) {
        try {
            fallbackVideo.pause();
            fallbackVideo.srcObject = null;
            fallbackVideo.remove();
        } catch {
            // ignore
        }
        fallbackVideo = null;
    }
    if (fallbackStream) {
        try {
            fallbackStream.getTracks().forEach(t => t.stop());
        } catch {
            // ignore
        }
        fallbackStream = null;
    }
}

async function startFallback(): Promise<boolean> {
    if (typeof document === "undefined" || !document.body) return false;
    if (!fallbackVideo) {
        const video = document.createElement("video");
        video.className = "syfe-screen-awake-video";
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.setAttribute("aria-hidden", "true");
        video.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;z-index:-1;";
        document.body.appendChild(video);
        fallbackVideo = video;
    }
    try {
        const canvas = document.createElement("canvas");
        canvas.width = 2;
        canvas.height = 2;
        const ctx = canvas.getContext("2d");
        if (ctx) {
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, 2, 2);
        }
        const anyCanvas = canvas as any;
        if (typeof anyCanvas.captureStream !== "function") {
            stopFallback();
            return false;
        }
        fallbackStream = anyCanvas.captureStream(1) as MediaStream;
        fallbackVideo.srcObject = fallbackStream;
        await fallbackVideo.play();
        setMode("video");
        return true;
    } catch {
        stopFallback();
        return false;
    }
}

async function acquire(): Promise<void> {
    if (!active || document.visibilityState !== "visible") return;
    if (wakeLock || fallbackVideo) return;
    setMode("pending");
    try {
        const anyNavigator = navigator as any;
        if (anyNavigator.wakeLock && typeof anyNavigator.wakeLock.request === "function") {
            const sentinel = await anyNavigator.wakeLock.request("screen");
            if (!active) {
                void sentinel.release?.();
                return;
            }
            wakeLock = sentinel;
            setMode("wake-lock");
            sentinel.addEventListener?.("release", () => {
                wakeLock = null;
                if (active) {
                    setMode("pending");
                    scheduleRetry();
                }
            });
            return;
        }
        if (await startFallback()) return;
        setMode("unsupported");
    } catch {
        // Wake Lock 被拒绝/不支持时先试兜底视频
        if (await startFallback()) return;
        setMode("unsupported");
    }
}

function release(): void {
    clearRetry();
    stopFallback();
    if (wakeLock) {
        try {
            void wakeLock.release?.();
        } catch {
            // ignore
        }
        wakeLock = null;
    }
    setMode("off");
}

function apply(): void {
    if (!isMobileFrontend()) {
        active = false;
        manual = false;
        holds = 0;
        release();
        return;
    }
    bindListeners();
    if (!want()) {
        active = false;
        release();
        return;
    }
    if (active) return;
    active = true;
    void acquire();
}

function onVisibility(): void {
    if (!active) return;
    if (document.visibilityState === "visible") {
        void acquire();
    } else {
        // 页面不可见时 Wake Lock 会被系统释放；视频也停掉，回前台再拉起。
        stopFallback();
        if (wakeLock) {
            try {
                void wakeLock.release?.();
            } catch {
                // ignore
            }
            wakeLock = null;
        }
        setMode("pending");
    }
}

function bindListeners(): void {
    if (!visibilityBound && typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibility);
        visibilityBound = true;
    }
    if (!gestureBound && typeof window !== "undefined") {
        // 个别 WebView 要求用户手势后才允许申请 Wake Lock；首次触摸时补一次。
        const onGesture = (): void => {
            if (active && !wakeLock && !fallbackVideo) void acquire();
        };
        window.addEventListener("pointerdown", onGesture, {once: true, passive: true});
        window.addEventListener("keydown", onGesture, {once: true});
        gestureBound = true;
    }
}

/** 手动开关（独立于同步任务）。 */
export function setManualScreenAwake(enabled: boolean): void {
    manual = enabled;
    apply();
}

/** 启动时从配置恢复手动开关。 */
export function initScreenAwake(enabled: boolean): void {
    manual = enabled;
    apply();
}

/** 同步任务持有的临时常亮；返回释放函数，可重复调用。 */
export function holdScreenAwake(): () => void {
    if (!isMobileFrontend()) return () => undefined;
    holds += 1;
    apply();
    let released = false;
    return () => {
        if (released) return;
        released = true;
        holds = Math.max(0, holds - 1);
        apply();
    };
}

/** 插件卸载/关闭开关时彻底释放。 */
export function disposeScreenAwake(): void {
    manual = false;
    holds = 0;
    active = false;
    release();
}
