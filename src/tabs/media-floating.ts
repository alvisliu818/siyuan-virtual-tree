// 悬浮播放器（audio-player Floating Player 按功能并入媒体页签）
//
// 两种使用方式：
//  1. 控制器模式：播放器页签切到后台但仍处于播放状态时，在页面右上角显示迷你
//     控制条，控制原页签里的 media 元素，回到页签自动隐藏，播放不中断。
//  2. 独占模式：点击媒体页签「悬浮」或播放中关闭页签时，把正在播放的
//     <video>/<audio> 节点移动到悬浮窗里继续播放；可返回原页签、在新页签续播或关闭。
import {showMessage} from "siyuan";
import type {MediaKind} from "../constants";
import {clampFloatVideoHeight, clampFloatVideoWidth, loadMediaPrefs, MIN_FLOAT_VIDEO_WIDTH, saveMediaPrefs} from "../utils/media-prefs";

export interface FloatingOwner {
    /** 媒体页签实例（可选；关闭页签后被移出文档时仍会保留引用） */
    tab?: any;
    /** 插件实例（重新打开媒体页签用） */
    plugin?: any;
    path: string;
    kind: MediaKind;
    title?: string;
    /** 悬浮时原页签里展示占位内容的容器 */
    placeholderHost?: HTMLElement;
    /** 恢复回原页签时调用（清除占位、恢复工具栏态） */
    onRestored?: () => void;
    /** 悬浮窗被关闭/彻底停止播放时调用（释放 blob URL） */
    onStop?: () => void;
    /** 页签已关闭，从悬浮窗点「返回页签」时重新打开媒体页签 */
    reopen?: () => void;
}

export interface FloatingResumeState {
    time: number;
    rate: number;
    volume: number;
    muted: boolean;
    paused: boolean;
}

interface FloatingEntry {
    mode: "owned" | "controller";
    media: HTMLMediaElement;
    owner: FloatingOwner;
    root: HTMLElement;
    stage: HTMLElement;
    titleEl: HTMLElement;
    toggleBtn: HTMLButtonElement;
    backBtn: HTMLButtonElement;
    fwdBtn: HTMLButtonElement;
    seek: HTMLInputElement;
    timeEl: HTMLElement;
    rateBtn: HTMLButtonElement;
    muteBtn: HTMLButtonElement;
    returnBtn: HTMLButtonElement;
    closeBtn: HTMLButtonElement;
    originalParent: Node | null;
    originalNextSibling: Node | null;
    originalControls: boolean;
    placeholder: HTMLElement | null;
    cleanups: Array<() => void>;
    seeking: boolean;
}

const resumeMap = new Map<string, FloatingResumeState>();

/** 记录「关闭悬浮窗后点返回页签」需要恢复的播放状态（按文件路径） */
export function setFloatingResume(path: string, state: FloatingResumeState): void {
    resumeMap.set(path, {...state});
}

/** 新媒体页签加载时取出并清除待恢复状态 */
export function consumeFloatingResume(path: string): FloatingResumeState | null {
    const state = resumeMap.get(path) || null;
    if (state) resumeMap.delete(path);
    return state;
}

let current: FloatingEntry | null = null;
// 防止多个隐藏页签同时弹控制条时的轮询抖动
let lastControllerKey = "";

function formatClock(sec: number): string {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function clampTime(media: HTMLMediaElement, t: number): number {
    if (!Number.isFinite(t)) return 0;
    if (Number.isFinite(media.duration) && media.duration > 0) {
        return Math.max(0, Math.min(t, media.duration));
    }
    return Math.max(0, t);
}

function snapshotMedia(media: HTMLMediaElement): FloatingResumeState & {currentTimeSaved: number} {
    return {
        currentTimeSaved: Number.isFinite(media.currentTime) ? media.currentTime : 0,
        time: Number.isFinite(media.currentTime) ? media.currentTime : 0,
        rate: media.playbackRate || 1,
        volume: media.volume,
        muted: media.muted,
        paused: media.paused,
    };
}

/** 把 media 移动到新父节点；记录并恢复播放进度/倍速/音量/播放态 */
function reparentMedia(media: HTMLMediaElement, parent: Node, opts?: {controls?: boolean}): void {
    const snap = snapshotMedia(media);
    parent.appendChild(media);
    if (opts?.controls !== undefined) media.controls = opts.controls;
    const apply = () => {
        try {
            if (snap.time > 0) media.currentTime = clampTime(media, snap.time);
        } catch {
            // 元数据未就绪时忽略，后续 loadedmetadata 会再试
        }
        try {
            media.playbackRate = snap.rate;
            media.volume = snap.volume;
            media.muted = snap.muted;
        } catch {
            // 忽略
        }
        if (!snap.paused) {
            void media.play().catch(() => {
                // 浏览器可能因自动播放策略拒绝，保留用户手动播放
            });
        }
    };
    if (media.readyState >= 1) apply();
    else media.addEventListener("loadedmetadata", apply, {once: true});
}

function isTabAlive(owner: FloatingOwner): boolean {
    const el = owner.tab?.element as HTMLElement | undefined;
    return !!(el && el.isConnected);
}

function restoreOwnedMedia(entry: FloatingEntry, opts?: {pause?: boolean}): void {
    if (entry.mode !== "owned") return;
    const media = entry.media;
    const parent = entry.originalParent;
    if (opts?.pause) {
        try {
            media.pause();
        } catch {
            // 忽略
        }
    }
    if (parent && (parent as Node).isConnected !== false) {
        const snap = snapshotMedia(media);
        const wasPaused = opts?.pause ? true : snap.paused;
        // 如果父容器已被清空（例如页签已销毁），不再强行插回
        try {
            if (entry.originalNextSibling && entry.originalNextSibling.parentNode === parent) {
                (parent as Node).insertBefore(media, entry.originalNextSibling);
            } else {
                parent.appendChild(media);
            }
            media.controls = entry.originalControls;
            const apply = () => {
                try {
                    if (snap.time > 0) media.currentTime = clampTime(media, snap.time);
                    media.playbackRate = snap.rate;
                    media.volume = snap.volume;
                    media.muted = snap.muted;
                } catch {
                    // 忽略
                }
                if (!wasPaused) void media.play().catch(() => {});
            };
            if (media.readyState >= 1) apply();
            else media.addEventListener("loadedmetadata", apply, {once: true});
        } catch {
            // 忽略
        }
    }
    if (entry.placeholder) {
        try {
            entry.placeholder.remove();
        } catch {
            // 忽略
        }
        entry.placeholder = null;
    }
    entry.owner.onRestored?.();
}

function destroyEntry(entry: FloatingEntry, opts?: {stopMedia?: boolean; revoke?: boolean; restore?: boolean}): void {
    if (opts?.restore) restoreOwnedMedia(entry, {pause: opts.stopMedia});
    for (const off of entry.cleanups) {
        try {
            off();
        } catch {
            // 忽略
        }
    }
    entry.cleanups = [];
    if (entry.mode === "owned") {
        if (opts?.stopMedia) {
            try {
                entry.media.pause();
            } catch {
                // 忽略
            }
        }
        // 如果节点仍在悬浮窗里且不再恢复，移出 DOM
        if (!opts?.restore && entry.media.parentNode === entry.stage) {
            try {
                entry.stage.removeChild(entry.media);
            } catch {
                // 忽略
            }
        }
        if (opts?.revoke) {
            try {
                entry.media.removeAttribute("src");
                entry.media.load();
            } catch {
                // 忽略
            }
            entry.owner.onStop?.();
        }
    }
    if (entry.placeholder) {
        try {
            entry.placeholder.remove();
        } catch {
            // 忽略
        }
        entry.placeholder = null;
    }
    try {
        entry.root.remove();
    } catch {
        // 忽略
    }
    if (current === entry) {
        current = null;
        lastControllerKey = "";
    }
}

/** 隐藏控制器模式（回到页签/暂停时调用） */
export function hideFloatingController(tab?: any): void {
    if (!current || current.mode !== "controller") return;
    if (tab && current.owner.tab !== tab) return;
    destroyEntry(current, {stopMedia: false, revoke: false});
}

/** 停止并清理指定媒体页签的悬浮窗（切换文件或卸载时） */
export function releaseFloatingForTab(tab: any, opts?: {revoke?: boolean}): boolean {
    if (!current) return false;
    if (current.owner.tab !== tab) return false;
    const wasOwned = current.mode === "owned";
    destroyEntry(current, {stopMedia: wasOwned, revoke: opts?.revoke ?? wasOwned, restore: false});
    return wasOwned;
}

/** 当前 media 是否正被悬浮窗独占持有 */
export function isMediaFloated(media: HTMLElement | null): boolean {
    return !!(current && current.mode === "owned" && current.media === media);
}

/** 从页签内的占位按钮把悬浮播放器唤回页签 */
export function returnFloatingForTab(tab: any): boolean {
    if (!current || current.owner.tab !== tab) return false;
    handleReturn(current);
    return true;
}

/** 当前页签是否已有它的悬浮窗（任意模式） */
export function hasFloatingForTab(tab: any): boolean {
    return !!(current && current.owner.tab === tab);
}

function applyFloatingVideoGeometry(root: HTMLElement, stage: HTMLElement): void {
    const prefs = loadMediaPrefs();
    const width = clampFloatVideoWidth(prefs.floatVideoWidth);
    const maxWidth = Math.max(MIN_FLOAT_VIDEO_WIDTH, window.innerWidth - 16);
    root.style.width = `${Math.min(width, maxWidth)}px`;
    stage.style.height = `${clampFloatVideoHeight(prefs.floatVideoHeight)}px`;
    stage.style.maxHeight = "none";
}

/** 媒体设置保存后即时应用到当前独占悬浮视频（尺寸与右下角缩放开关，参考 audio-player refreshPresentation）。 */
export function applyFloatingMediaPrefs(): void {
    if (!current || current.mode !== "owned" || current.owner.kind !== "video") return;
    applyFloatingVideoGeometry(current.root, current.stage);
    const handle = current.root.querySelector<HTMLElement>(".syfe-media-float__resize");
    if (handle) handle.hidden = !loadMediaPrefs().videoResizeEnabled;
}

function buildOverlay(mode: "owned" | "controller", owner: FloatingOwner): FloatingEntry {
    const root = document.createElement("div");
    root.className = `syfe-media-float syfe-media-float--${mode}`;
    root.dataset.mode = mode;
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "悬浮播放器");
    root.innerHTML = `
        <div class="syfe-media-float__head" data-float-drag>
            <span class="syfe-media-float__icon">${owner.kind === "audio" ? "♪" : "▶"}</span>
            <span class="syfe-media-float__title"></span>
            <button type="button" class="syfe-media-float__hbtn" data-fact="return" title="回到媒体页签">↗</button>
            <button type="button" class="syfe-media-float__hbtn" data-fact="close" title="关闭悬浮播放器">×</button>
        </div>
        <div class="syfe-media-float__stage"></div>
        <div class="syfe-media-float__controls">
            <button type="button" class="syfe-media-float__btn" data-fact="back" title="后退 5 秒">«</button>
            <button type="button" class="syfe-media-float__btn syfe-media-float__toggle" data-fact="toggle" title="播放/暂停">▶</button>
            <button type="button" class="syfe-media-float__btn" data-fact="fwd" title="前进 5 秒">»</button>
            <input class="syfe-media-float__seek" data-fact="seek" type="range" min="0" max="1000" step="1" value="0" aria-label="播放进度">
            <span class="syfe-media-float__time">00:00 / 00:00</span>
            <button type="button" class="syfe-media-float__btn" data-fact="rate" title="切换倍速">1x</button>
            <button type="button" class="syfe-media-float__btn" data-fact="mute" title="静音">🔊</button>
        </div>`;
    const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
    const entry: FloatingEntry = {
        mode,
        media: null as unknown as HTMLMediaElement,
        owner,
        root,
        stage: q(".syfe-media-float__stage"),
        titleEl: q(".syfe-media-float__title"),
        toggleBtn: q('[data-fact="toggle"]'),
        backBtn: q('[data-fact="back"]'),
        fwdBtn: q('[data-fact="fwd"]'),
        seek: q('[data-fact="seek"]'),
        timeEl: q(".syfe-media-float__time"),
        rateBtn: q('[data-fact="rate"]'),
        muteBtn: q('[data-fact="mute"]'),
        returnBtn: q('[data-fact="return"]'),
        closeBtn: q('[data-fact="close"]'),
        originalParent: null,
        originalNextSibling: null,
        originalControls: true,
        placeholder: null,
        cleanups: [],
        seeking: false,
    };
    entry.titleEl.textContent = owner.title || owner.path.split(/[\\/]/).pop() || owner.path;
    entry.titleEl.title = owner.path;
    // 简单拖动：按住标题栏可移动悬浮窗
    let dragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const dragHandle = q<HTMLElement>("[data-float-drag]");
    const onPointerDown = (e: PointerEvent) => {
        if ((e.target as HTMLElement).closest("button")) return;
        dragging = true;
        const rect = root.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        startLeft = rect.left;
        startTop = rect.top;
        root.style.right = "auto";
        root.style.bottom = "auto";
        root.style.left = `${rect.left}px`;
        root.style.top = `${rect.top}px`;
        dragHandle.setPointerCapture?.(e.pointerId);
        e.preventDefault();
    };
    const onPointerMove = (e: PointerEvent) => {
        if (!dragging) return;
        const nx = Math.max(4, Math.min(window.innerWidth - 120, startLeft + e.clientX - startX));
        const ny = Math.max(4, Math.min(window.innerHeight - 60, startTop + e.clientY - startY));
        root.style.left = `${nx}px`;
        root.style.top = `${ny}px`;
    };
    const onPointerUp = () => {
        dragging = false;
    };
    dragHandle.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    entry.cleanups.push(() => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
    });

    // 独占视频悬浮窗支持拖动右下角缩放，并记住尺寸（audio-player Floating Player）
    if (mode === "owned" && owner.kind === "video") {
        root.classList.add("syfe-media-float--resizable");
        const savedPrefs = loadMediaPrefs();
        applyFloatingVideoGeometry(root, entry.stage);
        const resizeHandle = document.createElement("div");
        resizeHandle.className = "syfe-media-float__resize";
        resizeHandle.dataset.floatResize = "1";
        resizeHandle.title = "拖动调整悬浮视频大小";
        resizeHandle.hidden = !savedPrefs.videoResizeEnabled;
        root.appendChild(resizeHandle);
        let resizing = false;
        let rx = 0, ry = 0, startW = 0, startH = 0;
        const onResizeDown = (e: PointerEvent) => {
            if (!loadMediaPrefs().videoResizeEnabled) return;
            resizing = true;
            rx = e.clientX;
            ry = e.clientY;
            const rect = root.getBoundingClientRect();
            const stageRect = entry.stage.getBoundingClientRect();
            startW = rect.width;
            startH = stageRect.height || loadMediaPrefs().floatVideoHeight;
            resizeHandle.setPointerCapture?.(e.pointerId);
            e.preventDefault();
            e.stopPropagation();
        };
        const onResizeMove = (e: PointerEvent) => {
            if (!resizing) return;
            const w = Math.max(200, Math.min(window.innerWidth - 16, startW + e.clientX - rx));
            const h = Math.max(100, Math.min(window.innerHeight - 140, startH + e.clientY - ry));
            root.style.width = `${Math.round(w)}px`;
            entry.stage.style.height = `${Math.round(h)}px`;
            entry.stage.style.maxHeight = "none";
        };
        const onResizeUp = () => {
            if (!resizing) return;
            resizing = false;
            try {
                // 优先保存写回的样式尺寸：getBoundingClientRect 会受缩放/边框影响，
                // 若存回会导致每次重新打开或再缩放时尺寸累积漂移。
                const rect = root.getBoundingClientRect();
                const stageRect = entry.stage.getBoundingClientRect();
                const styledW = parseFloat(root.style.width);
                const styledH = parseFloat(entry.stage.style.height);
                saveMediaPrefs({
                    ...loadMediaPrefs(),
                    floatVideoWidth: Math.round(Number.isFinite(styledW) ? styledW : rect.width),
                    floatVideoHeight: Math.round(Number.isFinite(styledH) ? styledH : stageRect.height),
                });
            } catch {
                // 忽略存储失败
            }
        };
        resizeHandle.addEventListener("pointerdown", onResizeDown);
        window.addEventListener("pointermove", onResizeMove);
        window.addEventListener("pointerup", onResizeUp);
        window.addEventListener("pointercancel", onResizeUp);
        entry.cleanups.push(() => {
            resizeHandle.removeEventListener("pointerdown", onResizeDown);
            window.removeEventListener("pointermove", onResizeMove);
            window.removeEventListener("pointerup", onResizeUp);
            window.removeEventListener("pointercancel", onResizeUp);
        });
    }
    return entry;
}

function bindMediaEvents(entry: FloatingEntry): void {
    const media = entry.media;
    const syncPlayState = () => {
        entry.toggleBtn.textContent = media.paused ? "▶" : "⏸";
        entry.toggleBtn.title = media.paused ? "播放" : "暂停";
        entry.root.classList.toggle("is-playing", !media.paused);
    };
    const syncTime = () => {
        const dur = Number.isFinite(media.duration) ? media.duration : 0;
        const cur = Number.isFinite(media.currentTime) ? media.currentTime : 0;
        if (!entry.seeking) {
            entry.seek.value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : "0";
        }
        entry.timeEl.textContent = `${formatClock(cur)} / ${formatClock(dur)}`;
    };
    const syncVolume = () => {
        entry.muteBtn.textContent = media.muted || media.volume === 0 ? "🔇" : "🔊";
        entry.muteBtn.title = media.muted ? "取消静音" : "静音";
    };
    const syncRate = () => {
        const rate = media.playbackRate || 1;
        entry.rateBtn.textContent = `${rate.toFixed(2).replace(/0$/, "").replace(/\.$/, "")}x`;
    };
    const handlers: Array<[string, EventListener]> = [
        ["play", syncPlayState],
        ["playing", syncPlayState],
        ["pause", syncPlayState],
        ["ended", syncPlayState],
        ["timeupdate", syncTime],
        ["durationchange", syncTime],
        ["loadedmetadata", syncTime],
        ["volumechange", syncVolume],
        ["ratechange", syncRate],
    ];
    for (const [evt, fn] of handlers) {
        media.addEventListener(evt, fn);
        entry.cleanups.push(() => media.removeEventListener(evt, fn));
    }
    if (entry.mode === "controller") {
        // 控制器模式下暂停媒体时自动收起悬浮条
        const hideOnPause = () => {
            if (current === entry && media.paused) {
                window.setTimeout(() => {
                    if (current === entry && entry.media.paused) hideFloatingController(entry.owner.tab);
                }, 100);
            }
        };
        media.addEventListener("pause", hideOnPause);
        entry.cleanups.push(() => media.removeEventListener("pause", hideOnPause));
    }
    syncPlayState();
    syncTime();
    syncVolume();
    syncRate();
}

function wireControls(entry: FloatingEntry): void {
    const media = entry.media;
    const onClick = (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-fact]") as HTMLElement | null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        switch (btn.dataset.fact) {
            case "toggle":
                if (media.paused) void media.play().catch(() => showMessage("播放失败", 2000, "error"));
                else media.pause();
                break;
            case "back":
                try {
                    media.currentTime = clampTime(media, media.currentTime - 5);
                } catch {
                    // 忽略
                }
                break;
            case "fwd":
                try {
                    media.currentTime = clampTime(media, media.currentTime + 5);
                } catch {
                    // 忽略
                }
                break;
            case "rate": {
                const rates = [0.5, 0.75, 1, 1.25, 1.5, 2];
                const idx = rates.findIndex(r => Math.abs(r - media.playbackRate) < 0.01);
                media.playbackRate = rates[(idx + 1) % rates.length]!;
                break;
            }
            case "mute":
                media.muted = !media.muted;
                break;
            case "return":
                handleReturn(entry);
                break;
            case "close":
                handleClose(entry);
                break;
        }
    };
    entry.root.addEventListener("click", onClick);
    entry.cleanups.push(() => entry.root.removeEventListener("click", onClick));

    const onSeekInput = () => {
        entry.seeking = true;
        const dur = Number.isFinite(media.duration) ? media.duration : 0;
        if (dur > 0) {
            try {
                media.currentTime = clampTime(media, (Number(entry.seek.value) / 1000) * dur);
            } catch {
                // 忽略
            }
        }
        entry.timeEl.textContent = `${formatClock(media.currentTime)} / ${formatClock(dur)}`;
    };
    const onSeekCommit = () => {
        entry.seeking = false;
    };
    entry.seek.addEventListener("input", onSeekInput);
    entry.seek.addEventListener("change", onSeekCommit);
    entry.cleanups.push(() => {
        entry.seek.removeEventListener("input", onSeekInput);
        entry.seek.removeEventListener("change", onSeekCommit);
    });
}

function handleReturn(entry: FloatingEntry): void {
    const {owner, mode, media} = entry;
    if (mode === "controller") {
        // 控制器模式只需聚焦回原页签并收起悬浮条
        hideFloatingController(owner.tab);
        focusOwnerTab(owner);
        return;
    }
    // 独占模式
    if (isTabAlive(owner)) {
        restoreOwnedMedia(entry, {pause: false});
        destroyEntry(entry, {stopMedia: false, revoke: false, restore: false});
        focusOwnerTab(owner);
        return;
    }
    // 原页签已销毁：保存状态，打开新媒体页签续播
    const state = snapshotMedia(media);
    setFloatingResume(owner.path, {
        time: state.time,
        rate: state.rate,
        volume: state.volume,
        muted: state.muted,
        paused: state.paused,
    });
    destroyEntry(entry, {stopMedia: true, revoke: true, restore: false});
    try {
        if (owner.reopen) owner.reopen();
        else if (owner.plugin) {
            // 延迟到下一帧，避免在点击事件里同步拆 DOM
            window.setTimeout(() => openMediaAgain(owner.plugin, owner.path), 0);
        }
    } catch (e) {
        showMessage(`打开媒体页签失败：${(e as Error)?.message || e}`, 3000, "error");
    }
}

function openMediaAgain(plugin: any, path: string): void {
    try {
        // 避免在 util 层静态引入 tabs 循环依赖，运行时按需 require/动态 import 不可行；
        // 媒体页签会在 reopen 回调里直接调用 openMediaTab。
        if (typeof plugin?.openFile === "function") plugin.openFile(path);
    } catch {
        // 忽略
    }
}

function focusOwnerTab(owner: FloatingOwner): void {
    try {
        const head = owner.tab?.parent?.headElement as HTMLElement | undefined;
        if (head?.click) head.click();
    } catch {
        // 忽略
    }
}

function handleClose(entry: FloatingEntry): void {
    const {owner, mode, media} = entry;
    if (mode === "controller") {
        try {
            media.pause();
        } catch {
            // 忽略
        }
        destroyEntry(entry, {stopMedia: true, revoke: false});
        return;
    }
    if (isTabAlive(owner)) {
        // 页签还在：还原回原位置并暂停（保留当前进度）
        restoreOwnedMedia(entry, {pause: true});
        destroyEntry(entry, {stopMedia: true, revoke: false, restore: false});
        return;
    }
    destroyEntry(entry, {stopMedia: true, revoke: true, restore: false});
}

function showEntry(entry: FloatingEntry): void {
    if (!entry.root.isConnected) document.body.appendChild(entry.root);
    entry.root.classList.add("is-visible");
}

/**
 * 独占模式悬浮：把 media 节点移入悬浮窗继续播放。
 * 调用方负责准备占位内容，并可在 owner.onRestored 中清理占位。
 */
export function floatMediaElement(
    media: HTMLMediaElement,
    owner: FloatingOwner,
    opts?: {placeholder?: HTMLElement | null},
): boolean {
    if (!media) return false;
    if (current) {
        if (current.mode === "owned" && current.media === media) return true;
        // 已有控制器模式且是同一个 media：转为独占
        if (current.mode === "controller" && current.media === media) {
            destroyEntry(current, {stopMedia: false, revoke: false});
        } else if (current.mode === "controller") {
            // 另一个页签的隐藏媒体正在播放：停止它，避免两个声音同时响
            try {
                current.media.pause();
            } catch {
                // 忽略
            }
            destroyEntry(current, {stopMedia: false, revoke: false});
        } else {
            // 另一个独占媒体：先停止并释放，避免同时响
            destroyEntry(current, {stopMedia: true, revoke: true, restore: false});
        }
    }
    const entry = buildOverlay("owned", owner);
    entry.media = media;
    entry.originalParent = media.parentNode;
    entry.originalNextSibling = media.nextSibling;
    entry.originalControls = media.controls;
    entry.placeholder = opts?.placeholder ?? null;
    bindMediaEvents(entry);
    wireControls(entry);
    // 移动到悬浮窗（隐藏原生 controls，使用统一控制条）
    reparentMedia(media, entry.stage, {controls: false});
    if (owner.kind === "audio") {
        // 音频没有画面，保留隐藏的 media 节点并显示图标占位
        media.style.display = "none";
        const badge = document.createElement("div");
        badge.className = "syfe-media-float__badge";
        badge.textContent = "♪ 音频";
        entry.stage.insertBefore(badge, media);
    } else {
        media.classList.add("syfe-media-float__media");
        media.style.display = "";
    }
    media.classList.add("syfe-media-float__media");
    showEntry(entry);
    current = entry;
    lastControllerKey = "";
    return true;
}

/**
 * 控制器模式：原页签仍保留 media（只是被隐藏），在页面角落显示控制条驱动同一元素。
 */
export function showFloatingController(media: HTMLMediaElement, owner: FloatingOwner): void {
    if (!media || media.paused) return;
    if (current) {
        if (current.media === media) {
            current.owner = owner;
            return;
        }
        // 别的页签正在悬浮：不抢占；由各自可见性/播放态决定
        return;
    }
    const key = `${owner.path}|${owner.title || ""}`;
    if (lastControllerKey === key && current) return;
    const entry = buildOverlay("controller", owner);
    entry.media = media;
    entry.stage.innerHTML = `<div class="syfe-media-float__badge">${owner.kind === "audio" ? "♪ 音频" : "▶ 视频"}</div>`;
    bindMediaEvents(entry);
    wireControls(entry);
    showEntry(entry);
    current = entry;
    lastControllerKey = key;
}

/**
 * 页签关闭时调用：如果媒体正在播放，把它移入悬浮窗继续播放。
 * 返回 true 表示节点已被接走，调用方不要释放 blob URL / 暂停媒体。
 */
export function adoptMediaOnClose(media: HTMLMediaElement, owner: FloatingOwner): boolean {
    if (!media || media.paused) return false;
    if (current && current.mode === "owned" && current.media === media) return true;
    return floatMediaElement(media, owner, {placeholder: null});
}

/** 页签销毁时检查是否允许跳过 releaseObjectUrl（节点已被悬浮窗接管） */
export function isOwnedByFloating(media: HTMLMediaElement | null): boolean {
    return !!(current && current.mode === "owned" && current.media === media);
}

/** 供测试/宿主查询当前悬浮窗状态 */
export function getFloatingMediaState(): {
    mode: "owned" | "controller";
    path: string;
    paused: boolean;
    currentTime: number;
    rate: number;
    volume: number;
    muted: boolean;
    connected: boolean;
} | null {
    if (!current) return null;
    const media = current.media;
    return {
        mode: current.mode,
        path: current.owner.path,
        paused: media.paused,
        currentTime: Number.isFinite(media.currentTime) ? media.currentTime : 0,
        rate: media.playbackRate || 1,
        volume: media.volume,
        muted: media.muted,
        connected: media.isConnected,
    };
}