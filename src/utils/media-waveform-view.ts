// 音频波形画布：显示峰值柱、播放进度、A-B 区间、选区与书签/章节位置。
// 参考 audio-recorder 波形交互补齐：滚轮/按钮缩放视图、Shift+拖动选区、聚焦选区、适应/重置缩放。
// 点击或拖动任意位置定位播放进度；不修改任何音频文件。
import {downsamplePeaks} from "./audio-waveform";

export interface WaveformMarkOverlay {
    t: number;
    kind: "bookmark" | "chapter";
    color?: string;
}

export interface MediaWaveformViewOptions {
    onSeek: (fraction: number) => void;
    /** 选区变化（全文件比例 [0,1]）；选区被清除时 start=end=0 */
    onSelectionChange?: (start: number, end: number) => void;
    /** 缩放视图变化（全文件比例） */
    onViewChange?: (start: number, end: number) => void;
}

const MARK_COLORS: Record<string, string> = {
    red: "#e06c75",
    orange: "#d19a66",
    yellow: "#e5c07b",
    green: "#98c379",
    blue: "#61afef",
    purple: "#c678dd",
};

const MIN_VIEW_SPAN = 0.02;
const ZOOM_STEP = 1.25;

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

function formatTime(sec: number): string {
    const s = Math.max(0, sec);
    const m = Math.floor(s / 60);
    const rest = s - m * 60;
    return `${m}:${rest < 10 ? "0" : ""}${rest.toFixed(1)}`;
}

export class MediaWaveformView {
    readonly element: HTMLElement;
    private canvas: HTMLCanvasElement;
    private statusEl: HTMLElement;
    private zoomEl: HTMLElement;
    private peaks: number[] = [];
    private progress = 0;
    private marks: WaveformMarkOverlay[] = [];
    private duration = 0;
    private rangeA: number | null = null;
    private rangeB: number | null = null;
    private state: "idle" | "loading" | "ready" | "error" = "idle";
    private observer: ResizeObserver | null = null;
    private dragging = false;
    private selecting = false;
    private selectionAnchor = 0;
    private viewStart = 0;
    private viewEnd = 1;
    private selectionStart: number | null = null;
    private selectionEnd: number | null = null;
    private disposed = false;

    constructor(private readonly options: MediaWaveformViewOptions) {
        this.element = document.createElement("div");
        this.element.className = "syfe-media__waveform";
        this.element.dataset.waveState = "idle";
        this.element.dataset.viewStart = "0";
        this.element.dataset.viewEnd = "1";
        this.element.tabIndex = 0;
        this.element.setAttribute("role", "slider");
        this.element.setAttribute("aria-label", "音频波形：点击或拖动定位播放位置，Shift+拖动选择片段，滚轮缩放，+/- 缩放，0 重置，F 聚焦选区，Esc 清除选区");
        this.element.title = "点击/拖动定位 · Shift+拖动选区 · 滚轮或 +/- 缩放 · F 聚焦选区 · 0 重置缩放 · Esc 清除选区";
        this.canvas = document.createElement("canvas");
        this.canvas.className = "syfe-media__wavecanvas";
        this.statusEl = document.createElement("div");
        this.statusEl.className = "syfe-media__wavestatus";
        this.zoomEl = document.createElement("div");
        this.zoomEl.className = "syfe-media__wavezoom";
        this.zoomEl.textContent = "1.0×";
        this.element.append(this.canvas, this.zoomEl, this.statusEl);
        this.element.addEventListener("pointerdown", this.onPointerDown);
        this.element.addEventListener("pointermove", this.onPointerMove);
        this.element.addEventListener("pointerup", this.onPointerUp);
        this.element.addEventListener("pointercancel", this.onPointerUp);
        this.element.addEventListener("keydown", this.onKeyDown);
        this.element.addEventListener("wheel", this.onWheel, {passive: false});
        if (typeof ResizeObserver !== "undefined") {
            this.observer = new ResizeObserver(() => this.draw());
            this.observer.observe(this.element);
        }
    }

    private fractionAt(clientX: number): number {
        const rect = this.element.getBoundingClientRect();
        if (rect.width <= 0) return this.viewStart;
        const ratio = clamp01((clientX - rect.left) / rect.width);
        return clamp01(this.viewStart + ratio * (this.viewEnd - this.viewStart));
    }

    private onPointerDown = (e: PointerEvent): void => {
        if (e.button !== 0) return;
        // 点击波形后取得焦点，否则 +/=/−/0/F/Esc 与方向键快捷键无处接收。
        try {
            this.element.focus({preventScroll: true});
        } catch {
            // 忽略
        }
        try {
            this.element.setPointerCapture(e.pointerId);
        } catch {
            // 忽略
        }
        if (e.shiftKey) {
            const at = this.fractionAt(e.clientX);
            this.selecting = true;
            this.selectionAnchor = at;
            this.setSelection(at, at);
            e.preventDefault();
            return;
        }
        this.dragging = true;
        this.seekAt(e.clientX);
        e.preventDefault();
    };

    private onPointerMove = (e: PointerEvent): void => {
        if (this.selecting) {
            const at = this.fractionAt(e.clientX);
            this.applySelectionRange(this.selectionAnchor, at);
            return;
        }
        if (!this.dragging) return;
        this.seekAt(e.clientX);
    };

    private onPointerUp = (e: PointerEvent): void => {
        if (!this.dragging && !this.selecting) return;
        const wasSelecting = this.selecting;
        this.dragging = false;
        this.selecting = false;
        try {
            this.element.releasePointerCapture(e.pointerId);
        } catch {
            // 忽略
        }
        if (wasSelecting) {
            if (this.selectionStart !== null && this.selectionEnd !== null && this.selectionEnd - this.selectionStart < 0.001) {
                this.clearSelection();
            } else {
                this.notifySelection();
            }
        }
    };

    private onWheel = (e: WheelEvent): void => {
        if (!e.deltaY) return;
        e.preventDefault();
        e.stopPropagation();
        const anchor = this.fractionAt(e.clientX);
        this.zoomBy(e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, anchor);
    };

    private onKeyDown = (e: KeyboardEvent): void => {
        const span = this.viewEnd - this.viewStart;
        let next = this.progress;
        if (e.key === "ArrowLeft") next -= 0.02 * span;
        else if (e.key === "ArrowRight") next += 0.02 * span;
        else if (e.key === "Home") next = this.viewStart;
        else if (e.key === "End") next = this.viewEnd;
        else if (e.key === "+" || e.key === "=") { e.preventDefault(); e.stopPropagation(); this.zoomBy(ZOOM_STEP); return; }
        else if (e.key === "-" || e.key === "_") { e.preventDefault(); e.stopPropagation(); this.zoomBy(1 / ZOOM_STEP); return; }
        else if (e.key === "0") { e.preventDefault(); e.stopPropagation(); this.resetZoom(); return; }
        else if (e.key === "f" || e.key === "F") { e.preventDefault(); e.stopPropagation(); this.focusSelection(); return; }
        else if (e.key === "Escape" && this.hasSelection()) { e.preventDefault(); e.stopPropagation(); this.clearSelection(); return; }
        else return;
        e.preventDefault();
        e.stopPropagation();
        const frac = clamp01(next);
        this.setProgress(frac);
        this.options.onSeek(frac);
    };

    private seekAt(clientX: number): void {
        const frac = this.fractionAt(clientX);
        this.setProgress(frac);
        this.options.onSeek(frac);
    }

    private applySelectionRange(a: number, b: number): void {
        const lo = clamp01(Math.min(a, b));
        const hi = clamp01(Math.max(a, b));
        this.selectionStart = lo;
        this.selectionEnd = hi;
        this.element.dataset.selectionStart = lo.toFixed(4);
        this.element.dataset.selectionEnd = hi.toFixed(4);
        this.draw();
    }

    private notifySelection(): void {
        if (this.selectionStart === null || this.selectionEnd === null) this.options.onSelectionChange?.(0, 0);
        else this.options.onSelectionChange?.(this.selectionStart, this.selectionEnd);
    }

    private notifyView(): void {
        this.element.dataset.viewStart = this.viewStart.toFixed(4);
        this.element.dataset.viewEnd = this.viewEnd.toFixed(4);
        this.element.dataset.zoom = (1 / (this.viewEnd - this.viewStart)).toFixed(2);
        this.options.onViewChange?.(this.viewStart, this.viewEnd);
    }

    private setView(start: number, end: number, notify = true): void {
        let span = clamp01(end) - clamp01(start);
        if (!(span > 0)) span = 1;
        span = Math.max(MIN_VIEW_SPAN, Math.min(1, span));
        const nextStart = Math.max(0, Math.min(1 - span, clamp01(start)));
        const nextEnd = nextStart + span;
        if (Math.abs(nextStart - this.viewStart) < 1e-6 && Math.abs(nextEnd - this.viewEnd) < 1e-6) {
            if (notify) this.notifyView();
            return;
        }
        this.viewStart = nextStart;
        this.viewEnd = nextEnd;
        if (notify) this.notifyView();
        this.draw();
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
        // 缩放且跟随播放：进度离开可见窗口时把视窗平移到以进度为中心（并保持缩放跨度）
        const span = this.viewEnd - this.viewStart;
        if (span < 0.999 && (this.progress < this.viewStart || this.progress > this.viewEnd)) {
            const start = Math.max(0, Math.min(1 - span, this.progress - span / 2));
            this.setView(start, start + span);
        }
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

    getViewRange(): {start: number; end: number} {
        return {start: this.viewStart, end: this.viewEnd};
    }

    getZoom(): number {
        return 1 / (this.viewEnd - this.viewStart);
    }

    setViewRange(start: number, end: number): void {
        this.setView(start, end, true);
    }

    /** factor > 1 放大（视窗跨度缩小），factor < 1 缩小；anchor 为全文件比例，缺省为视窗中心。 */
    zoomBy(factor: number, anchorFraction?: number): void {
        const f = Number(factor);
        if (!Number.isFinite(f) || f <= 0) return;
        const span = this.viewEnd - this.viewStart;
        const anchor = anchorFraction !== undefined && Number.isFinite(anchorFraction)
            ? clamp01(anchorFraction)
            : this.viewStart + span / 2;
        const newSpan = Math.max(MIN_VIEW_SPAN, Math.min(1, span / f));
        if (Math.abs(newSpan - span) < 1e-6) return;
        const ratio = span > 0 ? (anchor - this.viewStart) / span : 0.5;
        const start = anchor - ratio * newSpan;
        this.setView(start, start + newSpan);
    }

    zoomIn(): void {
        this.zoomBy(ZOOM_STEP);
    }

    zoomOut(): void {
        this.zoomBy(1 / ZOOM_STEP);
    }

    resetZoom(): void {
        this.setView(0, 1);
    }

    hasSelection(): boolean {
        return this.selectionStart !== null && this.selectionEnd !== null && this.selectionEnd - this.selectionStart > 0.0005;
    }

    getSelection(): {start: number; end: number} | null {
        if (!this.hasSelection()) return null;
        return {start: this.selectionStart!, end: this.selectionEnd!};
    }

    setSelection(start: number, end: number, notify = true): void {
        const lo = clamp01(Math.min(start, end));
        const hi = clamp01(Math.max(start, end));
        this.applySelectionRange(lo, hi);
        if (notify) this.notifySelection();
    }

    clearSelection(notify = true): void {
        if (this.selectionStart === null && this.selectionEnd === null) return;
        this.selectionStart = null;
        this.selectionEnd = null;
        delete this.element.dataset.selectionStart;
        delete this.element.dataset.selectionEnd;
        this.draw();
        if (notify) this.notifySelection();
    }

    /** 缩放并平移视窗以适配当前选区（留 8% 左右边距，至少 MIN_VIEW_SPAN）。 */
    focusSelection(): boolean {
        const sel = this.getSelection();
        if (!sel) return false;
        const length = sel.end - sel.start;
        const pad = length * 0.08;
        const start = Math.max(0, sel.start - pad);
        const end = Math.min(1, sel.end + pad);
        const span = Math.max(MIN_VIEW_SPAN, end - start);
        const mid = (sel.start + sel.end) / 2;
        this.setView(mid - span / 2, mid + span / 2);
        return true;
    }

    private updateZoomBadge(): void {
        const zoom = this.getZoom();
        let text = `${zoom.toFixed(1)}×`;
        if (this.hasSelection()) {
            const sel = this.getSelection()!;
            if (this.duration > 0) {
                text += ` · 选区 ${formatTime(sel.start * this.duration)}–${formatTime(sel.end * this.duration)}`;
            } else {
                text += ` · 选区 ${(sel.start * 100).toFixed(1)}%–${(sel.end * 100).toFixed(1)}%`;
            }
        }
        this.zoomEl.textContent = text;
        this.zoomEl.dataset.zoom = zoom.toFixed(2);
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

        const viewStart = this.viewStart;
        const viewEnd = this.viewEnd;
        const viewSpan = viewEnd - viewStart;
        const xOfFraction = (frac: number): number => ((frac - viewStart) / viewSpan) * widthCss;

        ctx.fillStyle = surface;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(0, 0, widthCss, heightCss);
        ctx.globalAlpha = 1;

        // A-B 循环区间高亮（裁剪到当前视窗）
        const rangeDur = this.duration || 0;
        if (rangeDur > 0 && this.rangeA !== null && this.rangeB !== null && this.rangeB > this.rangeA) {
            const aFrac = clamp01(this.rangeA / rangeDur);
            const bFrac = clamp01(this.rangeB / rangeDur);
            const x1 = Math.max(0, xOfFraction(aFrac));
            const x2 = Math.min(widthCss, xOfFraction(bFrac));
            if (x2 > x1) {
                ctx.fillStyle = accent;
                ctx.globalAlpha = 0.12;
                ctx.fillRect(x1, 0, Math.max(1, x2 - x1), heightCss);
                ctx.globalAlpha = 1;
            }
        }

        // 选区高亮（青色半透明 + 边界线与手柄）
        if (this.hasSelection()) {
            const sel = this.getSelection()!;
            const x1 = Math.max(0, xOfFraction(sel.start));
            const x2 = Math.min(widthCss, xOfFraction(sel.end));
            if (x2 > x1) {
                ctx.fillStyle = accent;
                ctx.globalAlpha = 0.22;
                ctx.fillRect(x1, 0, Math.max(1, x2 - x1), heightCss);
                ctx.globalAlpha = 1;
                ctx.strokeStyle = accent;
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(x1 + 0.5, 0);
                ctx.lineTo(x1 + 0.5, heightCss);
                ctx.moveTo(x2 - 0.5, 0);
                ctx.lineTo(x2 - 0.5, heightCss);
                ctx.stroke();
                ctx.fillStyle = accent;
                ctx.fillRect(x1, 0, 2, 8);
                ctx.fillRect(Math.max(0, x2 - 2), 0, 2, 8);
            }
        }

        // 中线
        ctx.strokeStyle = border;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, heightCss / 2);
        ctx.lineTo(widthCss, heightCss / 2);
        ctx.stroke();

        // 峰值柱（只取当前视窗内的峰值区间，再降采样到画布宽度）
        if (this.peaks.length) {
            const total = this.peaks.length;
            const fromIdx = Math.max(0, Math.floor(viewStart * total));
            const toIdx = Math.min(total, Math.max(fromIdx + 1, Math.ceil(viewEnd * total)));
            const visible = this.peaks.slice(fromIdx, toIdx);
            const target = Math.max(1, Math.floor(widthCss / 3));
            const sampled = downsamplePeaks(visible, target);
            const step = widthCss / Math.max(1, sampled.length);
            const barW = Math.max(1, Math.min(3, step - 1));
            const halfH = heightCss / 2 - 8;
            for (let i = 0; i < sampled.length; i++) {
                const p = Math.max(0, Math.min(1, sampled[i] ?? 0));
                const h = Math.max(1.5, p * halfH);
                const x = i * step + (step - barW) / 2;
                const sampleFrac = viewStart + ((i + 0.5) / Math.max(1, sampled.length)) * viewSpan;
                const played = sampleFrac <= this.progress;
                ctx.globalAlpha = played ? 1 : 0.38;
                ctx.fillStyle = played ? accent : muted;
                ctx.fillRect(x, heightCss / 2 - h, barW, h * 2);
            }
            ctx.globalAlpha = 1;
        }

        // 标记竖线：书签虚线，章节实线并按颜色区分（仅视窗内）
        const markDur = this.duration || 0;
        if (markDur > 0 && this.marks.length) {
            for (const mark of this.marks) {
                const frac = mark.t / markDur;
                if (frac < viewStart || frac > viewEnd) continue;
                const x = xOfFraction(frac);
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

        // 播放进度指针（仅当位于当前视窗内时绘制）
        if (this.progress >= viewStart && this.progress <= viewEnd) {
            const px = xOfFraction(this.progress);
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
        this.updateZoomBadge();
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
        this.element.removeEventListener("wheel", this.onWheel);
        this.element.remove();
    }
}