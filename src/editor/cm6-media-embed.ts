// CM6 媒体嵌入块与播放列表的媒体播放器（对齐 audio-player / media-extended）
//
// ```media
// https://www.youtube.com/watch?v=...
// title: 课程第一节
// start: 12:30
// end: 18:00
// ```
//
// YouTube / 哔哩哔哩 / Vimeo 走 iframe，直链/本地 mp4/webm/mp3 等走
// <video>/<audio> + 自定义控制条（播放暂停、可拖动进度条与悬停时间提示、
// 音量、0.5x–2x 倍速、字幕、画中画、全屏、循环/回到开头设置菜单）。
// 头部「📌 固定」把媒体块吸顶跟随长转写滚动，遇到下一个媒体块或标题自动释放。
// 其余 URL 显示可打开的链接卡片。不下载媒体，不解析平台元数据。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {showMessage} from "siyuan";
import {parseMediaEmbedBlock, type MediaEmbedSpec} from "../utils/media-embed";
import {attachMediaSubtitles, type MediaSubtitleHandle} from "../utils/media-subtitles";
import {loadMediaPrefs} from "../utils/media-prefs";
import {parseKeyframes} from "../utils/media-keyframes";
import {
    computeMediaStepTarget,
    cycleMediaStepMode,
    mediaStepLabel,
    type MediaStepMode,
} from "../utils/media-player-step";
import {planMediaQueueInsertion} from "../utils/media-timestamp-queue";

const OPEN_FENCE = /^\s*```\s*media\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;

interface MediaBlock {
    from: number;
    to: number;
    source: string;
}

function scanBlocks(state: EditorState): MediaBlock[] {
    const out: MediaBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.test(doc.line(n).text);
        if (!open) {
            if (/^\s*```/.test(doc.line(n).text) && !CLOSE_FENCE.test(doc.line(n).text)) {
                for (let m = n + 1; m <= doc.lines; m++) {
                    if (CLOSE_FENCE.test(doc.line(m).text)) {
                        n = m;
                        break;
                    }
                }
            }
            continue;
        }
        const lines: string[] = [];
        let end = 0;
        for (let m = n + 1; m <= doc.lines; m++) {
            if (CLOSE_FENCE.test(doc.line(m).text)) {
                end = m;
                break;
            }
            lines.push(doc.line(m).text);
        }
        if (!end) continue;
        out.push({
            from: doc.line(n).from,
            to: doc.line(end).to,
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function formatTime(seconds: number | undefined): string {
    if (seconds === undefined || !isFinite(seconds)) return "0:00";
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${m}:${String(s).padStart(2, "0")}`;
}

// 播放设置实时作用到本页所有媒体块（参考 audio-player 的 playback settings）
let preferredEmbedRate = 1;
// 每个媒体块源码的吸顶开关；CM6 因编辑重建 widget 时仍保持固定状态
const pinnedMediaSources = new Set<string>();

function getPinHost(wrap: HTMLElement): HTMLElement {
    const parent = wrap.parentElement;
    if (parent && (parent.classList.contains("cm-line") || parent.classList.contains("cm-widgetBuffer"))) {
        return parent;
    }
    return wrap;
}

function setPinButtonIdle(btn: HTMLButtonElement): void {
    btn.classList.remove("is-on");
    btn.textContent = "📌 固定";
    btn.title = "固定到顶部：滚动长转写时吸顶跟随，遇到下一个媒体块或标题自动释放";
}

function clearPinnedMedia(wrap: HTMLElement): void {
    const cleanup = (wrap as any).__syfePinCleanup as (() => void) | undefined;
    if (cleanup) {
        try { cleanup(); } catch { /* 忽略 */ }
        (wrap as any).__syfePinCleanup = undefined;
    }
    getPinHost(wrap).classList.remove("syfe-media-pin-slot");
    wrap.classList.remove("is-pinned");
    const btn = (wrap as any).__syfePinBtn as HTMLButtonElement | undefined;
    if (btn) setPinButtonIdle(btn);
}

function pinMedia(wrap: HTMLElement, pinBtn: HTMLButtonElement, key: string): void {
    clearPinnedMedia(wrap);
    const host = getPinHost(wrap);
    wrap.classList.add("is-pinned");
    host.classList.add("syfe-media-pin-slot");
    pinBtn.classList.add("is-on");
    pinBtn.textContent = "📌 取消固定";
    pinBtn.title = "已固定：滚动长转写时吸顶跟随；再点取消，遇到下一个媒体块或标题自动释放";
    (wrap as any).__syfePinBtn = pinBtn;

    const scroller = wrap.closest(".cm-scroller") as HTMLElement | null;
    const content = wrap.closest(".cm-content") as HTMLElement | null;
    let released = false;

    const release = () => {
        if (released) return;
        released = true;
        pinnedMediaSources.delete(key);
        clearPinnedMedia(wrap);
    };
    const check = () => {
        if (released || !wrap.isConnected || !wrap.classList.contains("is-pinned")) return;
        const scope = content || document;
        const candidates = Array.from(scope.querySelectorAll<HTMLElement>(
            ".syfe-media-embed, .HyperMD-header, .cm-line.HyperMD-header, h1, h2, h3, h4, h5, h6",
        ));
        const pinnedRect = host.getBoundingClientRect();
        for (const el of candidates) {
            if (el === wrap || wrap.contains(el) || el.contains(wrap)) continue;
            if (!(wrap.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.height <= 0) continue;
            // 只检查最近的下一个媒体块/标题；它顶到吸顶播放器底部即自动释放固定
            if (rect.top <= pinnedRect.bottom + 2) release();
            break;
        }
    };
    const onScroll = () => check();
    scroller?.addEventListener("scroll", onScroll, {passive: true});
    window.addEventListener("resize", onScroll);
    const cleanup = () => {
        scroller?.removeEventListener("scroll", onScroll);
        window.removeEventListener("resize", onScroll);
        host.classList.remove("syfe-media-pin-slot");
        wrap.classList.remove("is-pinned");
        if ((wrap as any).__syfePinCleanup === cleanup) (wrap as any).__syfePinCleanup = undefined;
    };
    (wrap as any).__syfePinCleanup = cleanup;
    onScroll();
}

function makeControlButton(className: string, text: string, title: string): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `syfe-media-embed__btn ${className}`;
    btn.textContent = text;
    btn.title = title;
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    return btn;
}

interface MediaControlOptions {
    /** 惰性读取视频容器字节（用于解析关键帧时间表） */
    loadKeyframes?: () => Promise<ArrayBuffer | null>;
    /** 将当前播放时间插入笔记内媒体嵌入行下方的时间戳队列 */
    onInsertTimestamp?: () => void;
}

function readLocalBytes(path: string | null | undefined): Promise<ArrayBuffer | null> {
    if (!path) return Promise.resolve(null);
    try {
        const fs = (window as any).require?.("fs");
        if (!fs?.promises?.readFile) return Promise.resolve(null);
        return Promise.resolve(fs.promises.readFile(path)).then((buf: any) => {
            const bytes: Uint8Array = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        }).catch(() => null);
    } catch {
        return Promise.resolve(null);
    }
}

/** 找到当前媒体块在文档中对应的结束围栏行（0-based）；用块源码匹配并尽量靠近点击位置。 */
function findMediaBlockEndLine(view: EditorView, wrap: HTMLElement, source: string): number {
    const doc = view.state.doc;
    const sourceLines = String(source || "").split("\n");
    let pos = 0;
    try {
        pos = view.posAtDOM(wrap);
    } catch {
        pos = 0;
    }
    let best = -1;
    let bestDistance = Infinity;
    for (let n = 1; n <= doc.lines; n++) {
        if (!OPEN_FENCE.test(doc.line(n).text)) continue;
        const closeLine = n + sourceLines.length + 1;
        if (closeLine > doc.lines) continue;
        let matched = true;
        for (let j = 0; j < sourceLines.length; j++) {
            if (doc.line(n + 1 + j).text !== sourceLines[j]) {
                matched = false;
                break;
            }
        }
        if (!matched || !CLOSE_FENCE.test(doc.line(closeLine).text)) continue;
        const start = doc.line(n).from;
        const end = doc.line(closeLine).to;
        const distance = pos >= start && pos <= end ? 0 : Math.min(Math.abs(pos - start), Math.abs(pos - end));
        if (distance < bestDistance) {
            bestDistance = distance;
            best = closeLine - 1;
        }
    }
    return best;
}

function insertTimestampToQueue(view: EditorView, wrap: HTMLElement, media: HTMLMediaElement, source: string): void {
    if (!view || !view.state) return;
    const mediaLine = findMediaBlockEndLine(view, wrap, source);
    if (mediaLine < 0) {
        showMessage("无法定位媒体嵌入行，未插入时间戳", 2200, "error");
        return;
    }
    const seconds = Number.isFinite(media.currentTime) ? media.currentTime : 0;
    const plan = planMediaQueueInsertion(view.state.doc.toString(), mediaLine, seconds);
    if (!plan.foundMedia) {
        showMessage("无法定位媒体嵌入行，未插入时间戳", 2200, "error");
        return;
    }
    if (plan.duplicate) {
        showMessage(`${plan.timeText} 已在时间戳队列中`, 1800, "info");
        return;
    }
    if (!plan.changed) {
        showMessage("未插入时间戳", 1800, "info");
        return;
    }
    view.dispatch({
        changes: {from: plan.insertPos, insert: plan.insert},
        selection: {anchor: plan.insertPos + plan.insert.length},
    });
    showMessage(`已插入时间戳 ${plan.timeText}`, 1800, "info");
}

function buildMediaControls(
    media: HTMLMediaElement,
    spec: MediaEmbedSpec,
    kind: "video" | "audio",
    wrap: HTMLElement,
    rangeState: {loop: boolean},
    options: MediaControlOptions = {},
): {bar: HTMLElement; settingsBtn: HTMLButtonElement} {
    const bar = document.createElement("div");
    bar.className = "syfe-media-embed__controls";
    bar.dataset.kind = kind;

    const playBtn = makeControlButton("syfe-media-embed__play", "▶", "播放");
    let stepMode: MediaStepMode = "5s";
    let keyframes: number[] | null = null;
    let keyframesLoading = false;
    let measuredFrameDuration: number | null = null;
    let frameTrackingBound = false;
    const stepBackBtn = kind === "video" ? makeControlButton("syfe-media-embed__step-back", "«", "步进后退") : null;
    const stepModeBtn = kind === "video" ? makeControlButton("syfe-media-embed__step-mode", "5秒", "切换步进：5秒 → 帧 → 关键帧") : null;
    const stepFwdBtn = kind === "video" ? makeControlButton("syfe-media-embed__step-fwd", "»", "步进前进") : null;
    const curEl = document.createElement("span");
    curEl.className = "syfe-media-embed__time syfe-media-embed__time--cur";
    curEl.textContent = "0:00";
    const seekWrap = document.createElement("div");
    seekWrap.className = "syfe-media-embed__seek-wrap";
    const seek = document.createElement("input");
    seek.type = "range";
    seek.className = "syfe-media-embed__seek";
    seek.min = "0";
    seek.max = "1000";
    seek.step = "1";
    seek.value = "0";
    seek.title = "播放进度";
    seek.setAttribute("aria-label", "播放进度");
    const seekTip = document.createElement("span");
    seekTip.className = "syfe-media-embed__seek-tip";
    seekTip.hidden = true;
    seekWrap.appendChild(seek);
    seekWrap.appendChild(seekTip);
    const durEl = document.createElement("span");
    durEl.className = "syfe-media-embed__time syfe-media-embed__time--dur";
    durEl.textContent = "0:00";
    const muteBtn = makeControlButton("syfe-media-embed__mute", "🔊", "静音");
    const volume = document.createElement("input");
    volume.type = "range";
    volume.className = "syfe-media-embed__volume";
    volume.min = "0";
    volume.max = "1";
    volume.step = "0.05";
    volume.value = "1";
    volume.title = "音量";
    volume.setAttribute("aria-label", "音量");
    const rate = document.createElement("select");
    rate.className = "syfe-media-embed__rate";
    rate.title = "播放速度";
    rate.setAttribute("aria-label", "播放速度");
    for (const r of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
        const opt = document.createElement("option");
        opt.value = String(r);
        opt.textContent = `${r}x`;
        rate.appendChild(opt);
    }
    rate.value = String(preferredEmbedRate);

    const settingsBtn = makeControlButton("syfe-media-embed__settings-btn", "⚙", "播放设置");
    const panel = document.createElement("div");
    panel.className = "syfe-media-embed__settings";
    panel.hidden = true;

    const loopLabel = document.createElement("label");
    loopLabel.className = "syfe-media-embed__setting-row";
    const loopCb = document.createElement("input");
    loopCb.type = "checkbox";
    loopCb.className = "syfe-media-embed__loop";
    loopCb.checked = !!rangeState.loop;
    loopLabel.appendChild(loopCb);
    const loopText = document.createElement("span");
    loopText.textContent = spec.start !== undefined && spec.end !== undefined ? "循环当前区间" : "循环播放";
    loopLabel.appendChild(loopText);
    loopCb.addEventListener("change", () => {
        rangeState.loop = loopCb.checked;
        if (spec.start === undefined) media.loop = loopCb.checked;
    });
    panel.appendChild(loopLabel);

    const rewindBtn = document.createElement("button");
    rewindBtn.type = "button";
    rewindBtn.className = "syfe-media-embed__rewind";
    rewindBtn.textContent = "⏮ 回到开头";
    rewindBtn.addEventListener("mousedown", (e) => e.preventDefault());
    rewindBtn.addEventListener("click", (e) => {
        e.preventDefault();
        try { media.currentTime = spec.start ?? 0; } catch { /* 元数据未就绪 */ }
        syncTime();
    });
    panel.appendChild(rewindBtn);
    let insertTimestampBtn: HTMLButtonElement | null = null;
    if (options.onInsertTimestamp) {
        insertTimestampBtn = document.createElement("button");
        insertTimestampBtn.type = "button";
        insertTimestampBtn.className = "syfe-media-embed__insert-timestamp";
        insertTimestampBtn.textContent = "⏱ 插入当前时间戳";
        insertTimestampBtn.title = "把当前播放时间按顺序插入本媒体行下方的时间戳队列";
        insertTimestampBtn.addEventListener("mousedown", (e) => e.preventDefault());
        insertTimestampBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            options.onInsertTimestamp?.();
            panel.hidden = true;
            settingsBtn.classList.remove("is-on");
        });
        panel.appendChild(insertTimestampBtn);
    }

    const syncTime = () => {
        const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        const current = Math.max(0, Number.isFinite(media.currentTime) ? media.currentTime : 0);
        curEl.textContent = formatTime(current);
        durEl.textContent = formatTime(duration);
        if (duration > 0) seek.value = String(Math.max(0, Math.min(1000, Math.round(current / duration * 1000))));
        else seek.value = "0";
    };
    const syncPlay = () => {
        const playing = !media.paused && !media.ended;
        playBtn.textContent = playing ? "⏸" : "▶";
        playBtn.title = playing ? "暂停" : "播放";
        playBtn.classList.toggle("is-playing", playing);
    };
    const syncVolume = () => {
        const muted = media.muted || media.volume === 0;
        muteBtn.textContent = muted ? "🔇" : "🔊";
        muteBtn.title = muted ? "取消静音" : "静音";
        volume.value = String(media.muted ? 0 : media.volume);
    };
    const syncRate = () => {
        const curRate = media.playbackRate || 1;
        if (!Array.from(rate.options).some(o => Number(o.value) === curRate)) {
            const opt = document.createElement("option");
            opt.value = String(curRate);
            opt.textContent = `${curRate}x`;
            rate.appendChild(opt);
        }
        rate.value = String(curRate);
    };
    const syncStepMode = () => {
        if (!stepModeBtn) return;
        stepModeBtn.textContent = mediaStepLabel(stepMode);
        stepModeBtn.title = `当前步进：${mediaStepLabel(stepMode)}；点击切换（5秒 → 帧 → 关键帧）`;
        stepModeBtn.dataset.mode = stepMode;
    };
    const ensureKeyframes = () => {
        if (keyframes !== null || keyframesLoading || !options.loadKeyframes) return;
        keyframesLoading = true;
        void Promise.resolve(options.loadKeyframes()).then((bytes) => {
            keyframes = bytes ? parseKeyframes(bytes).sort((a, b) => a - b) : [];
        }).catch(() => {
            keyframes = [];
        }).finally(() => {
            keyframesLoading = false;
        });
    };
    const stepBy = (dir: 1 | -1) => {
        const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        if (duration <= 0) return;
        if (stepMode === "keyframe") ensureKeyframes();
        const target = computeMediaStepTarget({
            currentTime: media.currentTime,
            duration,
            mode: stepMode,
            dir,
            keyframes,
            frameDuration: measuredFrameDuration,
        });
        try { media.currentTime = target; } catch { /* 元数据未就绪 */ }
        syncTime();
    };
    const bindFrameTracking = () => {
        if (kind !== "video" || frameTrackingBound) return;
        const video = media as HTMLVideoElement & {
            requestVideoFrameCallback?: (cb: (now: number, metadata: {mediaTime?: number}) => void) => number;
        };
        if (typeof video.requestVideoFrameCallback !== "function") return;
        frameTrackingBound = true;
        let lastMediaTime: number | null = null;
        const onFrame = (_now: number, metadata: {mediaTime?: number}) => {
            if (!wrap.isConnected) return;
            const mt = Number(metadata?.mediaTime);
            if (Number.isFinite(mt)) {
                if (lastMediaTime !== null && mt > lastMediaTime) {
                    const delta = mt - lastMediaTime;
                    if (delta > 0.004 && delta < 0.2) measuredFrameDuration = delta;
                }
                lastMediaTime = mt;
            }
            try { video.requestVideoFrameCallback?.(onFrame); } catch { /* 忽略 */ }
        };
        try { video.requestVideoFrameCallback(onFrame); } catch { /* 忽略 */ }
    };

    playBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (media.paused) void media.play().catch(() => { /* 自动播放或解码失败 */ });
        else media.pause();
    });
    seek.addEventListener("input", () => {
        const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        if (duration > 0) {
            try { media.currentTime = duration * (Number(seek.value) / 1000); } catch { /* 忽略 */ }
        }
        syncTime();
    });
    seek.addEventListener("pointermove", (e) => {
        const rect = seekWrap.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        seekTip.textContent = formatTime(duration * ratio);
        seekTip.style.left = `${ratio * 100}%`;
        seekTip.hidden = false;
    });
    seek.addEventListener("pointerleave", () => { seekTip.hidden = true; });
    seek.addEventListener("pointerdown", () => { seekTip.hidden = true; });
    muteBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        media.muted = !media.muted;
        syncVolume();
    });
    volume.addEventListener("input", () => {
        const v = Math.max(0, Math.min(1, Number(volume.value) || 0));
        media.volume = v;
        if (v > 0) media.muted = false;
        syncVolume();
    });
    rate.addEventListener("change", () => {
        const next = Number(rate.value) || 1;
        preferredEmbedRate = next;
        // 播放设置实时应用到本页所有媒体块
        document.querySelectorAll<HTMLElement>(".syfe-media-embed").forEach((node) => {
            const m = node.querySelector<HTMLMediaElement>(".syfe-media-embed__media");
            if (m) {
                try { m.playbackRate = next; } catch { /* 忽略 */ }
            }
            const sel = node.querySelector<HTMLSelectElement>(".syfe-media-embed__rate");
            if (sel) sel.value = String(next);
        });
    });
    settingsBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        panel.hidden = !panel.hidden;
        settingsBtn.classList.toggle("is-on", !panel.hidden);
    });
    panel.addEventListener("click", (e) => e.stopPropagation());
    if (stepBackBtn) {
        stepBackBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            stepBy(-1);
        });
    }
    if (stepFwdBtn) {
        stepFwdBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            stepBy(1);
        });
    }
    if (stepModeBtn) {
        stepModeBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            stepMode = cycleMediaStepMode(stepMode, 1);
            if (stepMode === "keyframe") ensureKeyframes();
            syncStepMode();
        });
    }

    media.addEventListener("loadedmetadata", () => { syncTime(); syncRate(); });
    media.addEventListener("durationchange", syncTime);
    media.addEventListener("timeupdate", syncTime);
    media.addEventListener("seeked", syncTime);
    media.addEventListener("play", () => { syncPlay(); bindFrameTracking(); });
    media.addEventListener("pause", syncPlay);
    media.addEventListener("ended", syncPlay);
    media.addEventListener("playing", bindFrameTracking);
    media.addEventListener("volumechange", syncVolume);
    media.addEventListener("ratechange", syncRate);
    media.playbackRate = preferredEmbedRate;

    bar.appendChild(playBtn);
    if (stepBackBtn) bar.appendChild(stepBackBtn);
    if (stepModeBtn) bar.appendChild(stepModeBtn);
    if (stepFwdBtn) bar.appendChild(stepFwdBtn);
    bar.appendChild(curEl);
    bar.appendChild(seekWrap);
    bar.appendChild(durEl);
    bar.appendChild(muteBtn);
    bar.appendChild(volume);
    bar.appendChild(rate);
    if (kind === "video") {
        if (document.pictureInPictureEnabled) {
            const pipBtn = makeControlButton("syfe-media-embed__pip", "⧉", "画中画");
            pipBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const video = media as HTMLVideoElement;
                if (document.pictureInPictureElement === video) void document.exitPictureInPicture?.().catch(() => {});
                else void video.requestPictureInPicture?.().catch(() => {});
            });
            bar.appendChild(pipBtn);
        }
        const fullBtn = makeControlButton("syfe-media-embed__fullscreen", "⛶", "全屏");
        fullBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const video = media as HTMLVideoElement;
            if (document.fullscreenElement === video) void document.exitFullscreen?.().catch(() => {});
            else void video.requestFullscreen?.().catch(() => {});
        });
        bar.appendChild(fullBtn);
    }
    bar.appendChild(settingsBtn);
    bar.appendChild(panel);

    syncTime();
    syncPlay();
    syncVolume();
    syncRate();
    syncStepMode();
    (wrap as any).__syfeMediaControls = {
        bar,
        settingsBtn,
        playBtn,
        seek,
        volume,
        rate,
        stepBackBtn,
        stepModeBtn,
        stepFwdBtn,
        insertTimestampBtn,
        getStepMode: () => stepMode,
        getKeyframes: () => keyframes,
        getMeasuredFrameDuration: () => measuredFrameDuration,
        stepBy,
    };
    return {bar, settingsBtn};
}

interface MediaEmbedOptions {
    /** 本地媒体：把相对/绝对路径解析成可播放的 blob URL */
    resolveSrc?: (src: string) => Promise<string | null>;
    /** 本地媒体：解析成工作空间真实路径（用于查找同名 .lrc/.srt/.vtt 字幕/歌词） */
    resolvePath?: (src: string) => string | null;
}

class MediaEmbedWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly resolveSrc?: MediaEmbedOptions["resolveSrc"],
        readonly resolvePath?: MediaEmbedOptions["resolvePath"],
    ) {
        super();
    }

    eq(other: MediaEmbedWidget): boolean {
        return other.source === this.source;
    }

    get estimatedHeight(): number {
        return 380;
    }

    private applySource(media: HTMLMediaElement, spec: MediaEmbedSpec, stage: HTMLElement): void {
        if (!spec.local) {
            media.src = spec.embedUrl || spec.url;
            return;
        }
        if (!this.resolveSrc) {
            stage.textContent = "无法读取本地媒体：缺少资源解析器";
            return;
        }
        void this.resolveSrc(spec.url).then((url) => {
            if (!media.isConnected) return;
            if (!url) {
                stage.textContent = `无法读取本地媒体：${spec.url}`;
                return;
            }
            media.src = url;
        }).catch((e) => {
            if (!media.isConnected) return;
            stage.textContent = `无法读取本地媒体：${(e as Error)?.message || e}`;
        });
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-media-embed";
        wrap.contentEditable = "false";

        let spec: MediaEmbedSpec;
        try {
            spec = parseMediaEmbedBlock(this.source);
        } catch (e) {
            const error = document.createElement("div");
            error.className = "syfe-media-embed__error";
            error.textContent = `无法嵌入媒体：${(e as Error)?.message || e}`;
            wrap.appendChild(error);
            return wrap;
        }

        wrap.dataset.syfeMediaUrl = spec.url;
        wrap.dataset.syfeMediaKind = spec.kind;

        const head = document.createElement("div");
        head.className = "syfe-media-embed__head";
        const badge = document.createElement("span");
        badge.className = `syfe-media-embed__badge syfe-media-embed__badge--${spec.kind}`;
        badge.textContent = spec.label;
        head.appendChild(badge);
        const title = document.createElement("span");
        title.className = "syfe-media-embed__title";
        title.textContent = spec.title;
        title.title = spec.title;
        head.appendChild(title);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-media-embed__open";
        open.textContent = "在浏览器打开";
        open.addEventListener("mousedown", (e) => e.preventDefault());
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            window.open(spec.url, "_blank", "noopener");
        });
        if (spec.local) open.style.display = "none";
        head.appendChild(open);
        let pinBtn: HTMLButtonElement | null = null;
        if (spec.kind === "audio" || spec.kind === "video") {
            pinBtn = document.createElement("button");
            pinBtn.type = "button";
            pinBtn.className = "syfe-media-embed__pin";
            setPinButtonIdle(pinBtn);
            pinBtn.addEventListener("mousedown", (e) => e.preventDefault());
            pinBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const key = this.source;
                if (wrap.classList.contains("is-pinned")) {
                    pinnedMediaSources.delete(key);
                    clearPinnedMedia(wrap);
                } else {
                    pinnedMediaSources.add(key);
                    if (pinBtn) pinMedia(wrap, pinBtn, key);
                }
            });
            head.appendChild(pinBtn);
        }
        wrap.appendChild(head);

        let subtitleHandle: MediaSubtitleHandle | null = null;
        let subtitleBtn: HTMLButtonElement | null = null;
        let controlsBar: HTMLElement | null = null;
        let settingsBtn: HTMLButtonElement | null = null;
        const mountSubtitles = (media: HTMLMediaElement, target: string) => {
            void attachMediaSubtitles(media, target, {captionHost: wrap}).then((handle) => {
                if (!handle || !media.isConnected) return;
                subtitleHandle = handle;
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "syfe-media-embed__subs";
                btn.textContent = "字幕";
                btn.title = `${handle.format.toUpperCase()}${handle.source === "embedded" ? " · 内嵌" : ""}（点击显隐）`;
                btn.addEventListener("mousedown", (e) => e.preventDefault());
                btn.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const on = subtitleHandle?.toggle();
                    btn.classList.toggle("is-on", on !== false);
                });
                btn.classList.toggle("is-on", handle.isEnabled());
                subtitleBtn = btn;
                if (controlsBar) controlsBar.insertBefore(btn, settingsBtn);
                else head.insertBefore(btn, open);
            });
        };
        const rangeState = {loop: !!spec.loop};
        const rangeEnded = (media: HTMLMediaElement) => {
            if (spec.end === undefined || media.currentTime < spec.end) return;
            if (rangeState.loop && spec.start !== undefined) {
                try {
                    media.currentTime = Math.min(spec.start, Math.max(0, (Number.isFinite(media.duration) ? media.duration : spec.start) - 0.05));
                } catch {
                    // 忽略
                }
                if (media.paused) void media.play().catch(() => {});
            } else {
                media.pause();
            }
        };
        const stage = document.createElement("div");
        stage.className = "syfe-media-embed__stage";
        stage.style.height = `${spec.kind === "audio" ? 0 : spec.kind === "link" ? 72 : spec.height}px`;
        if (spec.kind === "audio") stage.classList.add("syfe-media-embed__stage--audio");

        const mountCustomMedia = (kind: "video" | "audio") => {
            const media = document.createElement(kind);
            media.className = "syfe-media-embed__media";
            media.controls = false;
            const mediaPrefs = loadMediaPrefs();
            media.preload = mediaPrefs.loadStrategy === "play" ? "none" : "auto";
            media.volume = Math.max(0, Math.min(1, mediaPrefs.defaultVolume / 100));
            if (media instanceof HTMLVideoElement) media.playsInline = true;
            this.applySource(media, spec, stage);
            media.addEventListener("loadedmetadata", () => {
                if (spec.start !== undefined && Number.isFinite(media.duration)) {
                    try {
                        media.currentTime = Math.min(spec.start, Math.max(0, media.duration - 0.1));
                    } catch {
                        // 忽略：元数据尚未可定位
                    }
                }
            });
            media.addEventListener("timeupdate", () => rangeEnded(media));
            stage.appendChild(media);
            const controls = buildMediaControls(media, spec, kind, wrap, rangeState, {
                loadKeyframes: spec.local
                    ? () => readLocalBytes(this.resolvePath?.(spec.url))
                    : undefined,
                onInsertTimestamp: () => insertTimestampToQueue(view, wrap, media, this.source),
            });
            controlsBar = controls.bar;
            settingsBtn = controls.settingsBtn;
            wrap.appendChild(stage);
            wrap.appendChild(controls.bar);
            if (spec.local) {
                const target = this.resolvePath?.(spec.url) || spec.url;
                mountSubtitles(media, target);
            }
            return media;
        };

        let customMedia: HTMLMediaElement | null = null;
        if (spec.kind === "youtube" || spec.kind === "bilibili" || spec.kind === "vimeo") {
            const iframe = document.createElement("iframe");
            iframe.className = "syfe-media-embed__iframe";
            iframe.src = spec.embedUrl || spec.url;
            iframe.title = spec.title;
            iframe.loading = "lazy";
            iframe.referrerPolicy = "strict-origin-when-cross-origin";
            iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen";
            iframe.allowFullscreen = true;
            stage.appendChild(iframe);
            wrap.appendChild(stage);
        } else if (spec.kind === "video") {
            customMedia = mountCustomMedia("video");
        } else if (spec.kind === "audio") {
            customMedia = mountCustomMedia("audio");
        } else {
            stage.classList.add("syfe-media-embed__stage--link");
            const link = document.createElement("a");
            link.className = "syfe-media-embed__link";
            link.href = spec.url;
            link.target = "_blank";
            link.rel = "noreferrer noopener";
            link.textContent = spec.url;
            link.addEventListener("click", (e) => {
                e.preventDefault();
                window.open(spec.url, "_blank", "noopener");
            });
            stage.appendChild(link);
            wrap.appendChild(stage);
        }
        const meta = document.createElement("div");
        meta.className = "syfe-media-embed__meta";
        const range = spec.start !== undefined
            ? `${formatTime(spec.start)}${spec.end !== undefined ? ` – ${formatTime(spec.end)}` : " 起"}`
            : "";
        meta.textContent = range ? `${range}  ·  ${spec.url}` : spec.url;
        wrap.appendChild(meta);
        (wrap as any).__syfeMediaEmbed = {
            video: customMedia,
            get subtitle() { return subtitleHandle; },
            get subtitleBtn() { return subtitleBtn; },
        };
        if (pinBtn && pinnedMediaSources.has(this.source)) {
            const btnRef = pinBtn;
            setTimeout(() => {
                if (wrap.isConnected && !wrap.classList.contains("is-pinned")) {
                    pinMedia(wrap, btnRef, this.source);
                }
            }, 0);
        }
        return wrap;
    }

    destroy(dom: HTMLElement): void {
        const info = (dom as any).__syfeMediaEmbed;
        try { (dom as any).__syfePinCleanup?.(); } catch { /* 忽略 */ }
        try {
            info?.subtitle?.dispose?.();
        } catch {
            // 忽略
        }
        try {
            info?.video?.pause?.();
        } catch {
            // 忽略
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, opts: MediaEmbedOptions = {}): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new MediaEmbedWidget(block.source, opts.resolveSrc, opts.resolvePath),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6MediaEmbed(opts: MediaEmbedOptions = {}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts),
        update: (value, tr) => tr.docChanged ? buildDecorations(tr.state, opts) : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}