// 音频波形画布：显示峰值柱、播放进度、A-B 区间与书签/章节位置。
// 点击或拖动任意位置定位播放进度；不修改任何音频文件。
import {downsamplePeaks} from "./audio-waveform";

export interface WaveformMarkOverlay {
    t: number;
    kind: "bookmark" | "chapter";
    color?: string;
}

export interface MediaWaveformViewOptions {
    onSeek: (fraction: number) => void;
}

const MARK_COLORS: Record<string, string> = {
    red: "#e06c75",
    orange: "#d19a66",
    yellow: "#e5c07b",
    green: "#98c379",
    blue: "#61afef",
    purple: "#c678dd",
};

function cssVar(name: string, fallback: string): string {
    try {
        const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return v || fallback;
    } catch {
        return fallback;
    }
}

function clamp01(v: number): number {
    return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

export class MediaWaveformView {
    readonly element: HTMLElement;
    private canvas: HTMLCanvasElement;
    private statusEl: HTMLElement;
    private peaks: number[] = [];
    private progress = 0;
    private marks: WaveformMarkOverlay[] = [];
    private duration = 0;
    private rangeA: number | null = null;
    private rangeB: number | null = null;
    private state: "idle" | "loading" | "ready" | "error" = "idle";
    private observer: ResizeObserver | null = null;
    private dragging = false;
    private disposed = false;

    constructor(private readonly options: MediaWaveformViewOptions) {
        this.element = document.createElement("div");
        this.element.className = "syfe-media__waveform";
        this.element.dataset.waveState = "idle";
        this.element.tabIndex = 0;
        this.element.setAttribute("role", "slider");
        this.element.setAttribute("aria-label", "音频波形，点击或拖动定位播放位置");
        this.element.title = "点击或拖动波形定位播放位置";
        this.canvas = document.createElement("canvas");
        this.canvas.className = "syfe-media__wavecanvas";
        this.statusEl = document.createElement("div");
        this.statusEl.className = "syfe-media__wavestatus";
        this.element.append(this.canvas, this.statusEl);
        this.element.addEventListener("pointerdown", this.onPointerDown);
        this.element.addEventListener("pointermove", this.onPointerMove);
        this.element.addEventListener("pointerup", this.onPointerUp);
        this.element.addEventListener("pointercancel", this.onPointerUp);
        this.element.addEventListener("keydown", this.onKeyDown);
        if (typeof ResizeObserver !== "undefined") {
            this.observer = new ResizeObserver(() => this.draw());
            this.observer.observe(this.element);
        }
    }

    private onPointerDown = (e: PointerEvent): void => {
        if (e.button !== 0) return;
        this.dragging = true;
        try {
            this.element.setPointerCapture(e.pointerId);
        } catch {
            // 忽略
        }
        this.seekAt(e.clientX);
        e.preventDefault();
    };

    private onPointerMove = (e: PointerEvent): void => {
        if (!this.dragging) return;
        this.seekAt(e.clientX);
    };

    private onPointerUp = (e: PointerEvent): void => {
        if (!this.dragging) return;
        this.dragging = false;
        try {
            this.element.releasePointerCapture(e.pointerId);
        } catch {
            // 忽略
        }
    };

    private onKeyDown = (e: KeyboardEvent): void => {
        let next = this.progress;
        if (e.key === "ArrowLeft") next -= 0.02;
        else if (e.key === "ArrowRight") next += 0.02;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = 1;
        else return;
        e.preventDefault();
        e.stopPropagation();
        const frac = clamp01(next);
        this.setProgress(frac);
        this.options.onSeek(frac);
    };

    private seekAt(clientX: number): void {
        const rect = this.element.getBoundingClientRect();
        if (rect.width <= 0) return;
        const frac = clamp01((clientX - rect.left) / rect.width);
        this.setProgress(frac);
        this.options.onSeek(frac);
    }

    setState(state: "idle" | "loading" | "ready" | "error", message = ""): void {
        this.state = state;
        this.element.dataset.waveState = state;
        this.statusEl.textContent = state === "ready" ? "" : message;
        this.statusEl.style.display = state === "ready" ? "none" : "";
        this.canvas.style.opacity = state === "ready" ? "1" : "0.35";
        this.element.setAttribute("aria-valuemin", "0");
        this.element.setAttribute("aria-valuemax", "100");
    }

    setPeaks(peaks: number[], ready = true): void {
        this.peaks = peaks && peaks.length ? peaks : [];
        this.element.dataset.peaks = String(this.peaks.length);
        if (this.peaks.length && ready) this.setState("ready");
        this.draw();
    }

    setProgress(fraction: number): void {
        this.progress = clamp01(fraction);
        this.element.dataset.progress = this.progress.toFixed(4);
        this.element.setAttribute("aria-valuenow", String(Math.round(this.progress * 100)));
        this.draw();
    }

    setMarks(marks: WaveformMarkOverlay[], duration: number): void {
        this.marks = [...marks].sort((a, b) => a.t - b.t);
        this.duration = Number.isFinite(duration) && duration > 0 ? duration : 0;
        this.element.dataset.marks = String(this.marks.length);
        this.draw();
    }

    setRange(a: number | null, b: number | null, duration: number): void {
        this.rangeA = a !== null && Number.isFinite(a) ? a : null;
        this.rangeB = b !== null && Number.isFinite(b) ? b : null;
        if (Number.isFinite(duration) && duration > 0) this.duration = duration;
        this.draw();
    }

    draw(): void {
        if (this.disposed) return;
        const widthCss = Math.max(1, this.element.clientWidth);
        const heightCss = Math.max(48, this.element.clientHeight || 72);
        const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
        const width = Math.round(widthCss * dpr);
        const height = Math.round(heightCss * dpr);
        if (this.canvas.width !== width) this.canvas.width = width;
        if (this.canvas.height !== height) this.canvas.height = height;
        const ctx = this.canvas.getContext("2d");
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, widthCss, heightCss);

        const accent = cssVar("--b3-theme-primary", "#3b82f6");
        const muted = cssVar("--b3-theme-on-surface", "#888888");
        const border = cssVar("--b3-border-color", "rgba(128,128,128,0.25)");
        const surface = cssVar("--b3-theme-surface", "transparent");

        ctx.fillStyle = surface;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(0, 0, widthCss, heightCss);
        ctx.globalAlpha = 1;

        // A-B 循环区间高亮
        const rangeDur = this.duration || 0;
        if (rangeDur > 0 && this.rangeA !== null && this.rangeB !== null && this.rangeB > this.rangeA) {
            const x1 = clamp01(this.rangeA / rangeDur) * widthCss;
            const x2 = clamp01(this.rangeB / rangeDur) * widthCss;
            ctx.fillStyle = accent;
            ctx.globalAlpha = 0.12;
            ctx.fillRect(x1, 0, Math.max(1, x2 - x1), heightCss);
            ctx.globalAlpha = 1;
        }

        // 中线
        ctx.strokeStyle = border;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, heightCss / 2);
        ctx.lineTo(widthCss, heightCss / 2);
        ctx.stroke();

        // 峰值柱
        if (this.peaks.length) {
            const target = Math.max(1, Math.floor(widthCss / 3));
            const sampled = downsamplePeaks(this.peaks, target);
            const step = widthCss / sampled.length;
            const barW = Math.max(1, Math.min(3, step - 1));
            const halfH = heightCss / 2 - 8;
            for (let i = 0; i < sampled.length; i++) {
                const p = Math.max(0, Math.min(1, sampled[i] ?? 0));
                const h = Math.max(1.5, p * halfH);
                const x = i * step + (step - barW) / 2;
                const played = (i + 0.5) / sampled.length <= this.progress;
                ctx.globalAlpha = played ? 1 : 0.38;
                ctx.fillStyle = played ? accent : muted;
                ctx.fillRect(x, heightCss / 2 - h, barW, h * 2);
            }
            ctx.globalAlpha = 1;
        }

        // 标记竖线：书签虚线，章节实线并按颜色区分
        const markDur = this.duration || 0;
        if (markDur > 0 && this.marks.length) {
            for (const mark of this.marks) {
                const x = clamp01(mark.t / markDur) * widthCss;
                const color = mark.color && MARK_COLORS[mark.color]
                    ? MARK_COLORS[mark.color]
                    : mark.kind === "chapter" ? accent : muted;
                ctx.strokeStyle = color;
                ctx.fillStyle = color;
                ctx.lineWidth = mark.kind === "chapter" ? 2 : 1;
                ctx.setLineDash(mark.kind === "chapter" ? [] : [3, 3]);
                ctx.beginPath();
                ctx.moveTo(x, 2);
                ctx.lineTo(x, heightCss - 2);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.beginPath();
                ctx.moveTo(x, 0);
                ctx.lineTo(x + 4, 0);
                ctx.lineTo(x, 5);
                ctx.closePath();
                ctx.fill();
            }
        }

        // 播放进度指针
        const px = this.progress * widthCss;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, heightCss);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px, heightCss / 2, 4, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
    }

    destroy(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.observer?.disconnect();
        this.observer = null;
        this.element.removeEventListener("pointerdown", this.onPointerDown);
        this.element.removeEventListener("pointermove", this.onPointerMove);
        this.element.removeEventListener("pointerup", this.onPointerUp);
        this.element.removeEventListener("pointercancel", this.onPointerUp);
        this.element.removeEventListener("keydown", this.onKeyDown);
        this.element.remove();
    }
}