// CM6 函数图块（LMath 的最小 _graph/_system/_derivate 子集）
//
// 只做显式 y=f(x)：解析表达式、画笛卡尔坐标、拖动平移、滚轮缩放、
// 鼠标十字线读数。解析器在 utils/math-expr.ts，不使用 eval。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {compileMathExpression, compileMathExpression2, derivativeOf, type MathFunction} from "../utils/math-expr";

const OPEN_FENCE = /^\s*```\s*(_graph|_system|_derivate)\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;
const COLORS = ["#4a90d9", "#d64545", "#2e9e5b", "#9b59b6", "#d99528"];

interface PlotSpec {
    label: string;
    /** 显式 y=f(x) */
    fn?: MathFunction;
    /** 参数/极坐标曲线：t → [x,y] */
    curve?: (t: number) => [number, number];
    /** 隐式方程 f(x,y)=0，用 marching squares 绘制 */
    implicit?: (x: number, y: number) => number;
    tMin?: number;
    tMax?: number;
    color: string;
}

interface PlotBlock {
    from: number;
    to: number;
    lang: string;
    source: string;
}

function scanBlocks(state: EditorState): PlotBlock[] {
    const out: PlotBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.exec(doc.line(n).text);
        if (!open) {
            // 跳过普通围栏（包括 MyST 的 ```{note}），避免把代码示例里的 _graph 当成真正的图块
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
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            if (CLOSE_FENCE.test(text)) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;
        out.push({
            from: doc.line(n).from,
            to: doc.line(end).to,
            lang: open[1]!.toLowerCase(),
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function formatNumber(value: number): string {
    if (!Number.isFinite(value)) return "—";
    const abs = Math.abs(value);
    if ((abs >= 1e5 || (abs > 0 && abs < 1e-3))) return value.toExponential(2);
    const rounded = Math.round(value * 1000) / 1000;
    return String(rounded);
}

function niceStep(scale: number): number {
    const raw = 80 / Math.max(1e-6, scale);
    const power = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / power;
    const factor = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
    return factor * power;
}

function extractExpression(line: string): string {
    const text = line.trim();
    const explicit = /^(?:y|f\s*\(\s*x\s*\))\s*=\s*([\s\S]+)$/i.exec(text);
    if (explicit) return explicit[1]!.trim();
    if (text.includes("=")) throw new Error("只支持显式 y=f(x)，暂不支持隐式方程");
    return text;
}

function buildSpecs(lang: string, source: string): PlotSpec[] {
    const lines = source.replace(/\r\n?/g, "\n").split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    if (!lines.length) throw new Error("图块内容为空");
    if (lang === "_graph") {
        // 参数方程：x(t) / y(t) 各一行
        const xLine = lines.find((line) => /^x\s*\(\s*t\s*\)\s*=/i.test(line));
        const yLine = lines.find((line) => /^y\s*\(\s*t\s*\)\s*=/i.test(line));
        if (xLine && yLine) {
            const xExpr = /^x\s*\(\s*t\s*\)\s*=\s*(.+)$/i.exec(xLine)![1]!.trim();
            const yExpr = /^y\s*\(\s*t\s*\)\s*=\s*(.+)$/i.exec(yLine)![1]!.trim();
            const fx = compileMathExpression(xExpr, "t");
            const fy = compileMathExpression(yExpr, "t");
            const tMinLine = lines.find((line) => /^t\s*min\s*[:=]/i.test(line));
            const tMaxLine = lines.find((line) => /^t\s*max\s*[:=]/i.test(line));
            const parseBound = (line: string | undefined, fallback: number): number => {
                if (!line) return fallback;
                const raw = line.replace(/^t\s*(?:min|max)\s*[:=]\s*/i, "").trim();
                const value = compileMathExpression(raw) (0);
                return Number.isFinite(value) ? value : fallback;
            };
            return [{
                label: `参数曲线 x(t)=${xExpr}, y(t)=${yExpr}`,
                curve: (t) => [fx(t), fy(t)],
                tMin: parseBound(tMinLine, 0),
                tMax: parseBound(tMaxLine, Math.PI * 2),
                color: COLORS[0]!,
            }];
        }
        // 极坐标：r = f(theta) / r(θ) = ...
        const rLine = lines.find((line) => /^r\s*(?:\(\s*(?:theta|θ)\s*\))?\s*=/i.test(line));
        if (rLine) {
            const rExpr = rLine.replace(/^r\s*(?:\(\s*(?:theta|θ)\s*\))?\s*=\s*/i, "").trim();
            const fr = compileMathExpression(rExpr, "theta");
            return [{
                label: `r(θ) = ${rExpr}`,
                curve: (theta) => {
                    const r = fr(theta);
                    return [r * Math.cos(theta), r * Math.sin(theta)];
                },
                tMin: 0,
                tMax: Math.PI * 2,
                color: COLORS[0]!,
            }];
        }
        // 隐式方程：x^2 + y^2 = 4（只取第一个含 = 的表达式）
        const first = lines[0]!;
        const explicitForm = /^(?:y|f\s*\(\s*x\s*\))\s*=\s*([\s\S]+)$/i.exec(first);
        const implicitForm = first.includes("=") && (!explicitForm || /\by\b/i.test(explicitForm[1]!));
        if (implicitForm) {
            const eq = first.indexOf("=");
            const lhs = first.slice(0, eq).trim();
            const rhs = first.slice(eq + 1).trim();
            if (!lhs || !rhs) throw new Error("隐式方程缺少等号左侧或右侧");
            if (!/[xy]/i.test(first)) throw new Error("隐式方程需要包含 x 或 y");
            const fn = compileMathExpression2(`(${lhs})-(${rhs})`, ["x", "y"]);
            return [{
                label: `隐式曲线 ${first}`,
                implicit: (x, y) => fn({x, y}),
                color: COLORS[0]!,
            }];
        }
        const expr = extractExpression(first);
        return [{label: `y = ${expr}`, fn: compileMathExpression(expr), color: COLORS[0]!}];
    }
    if (lang === "_derivate") {
        const expr = extractExpression(lines[0]!);
        return [{label: `f'(x), f(x) = ${expr}`, fn: derivativeOf(compileMathExpression(expr)), color: COLORS[1]!}];
    }
    return lines.map((line, index) => {
        const expr = extractExpression(line);
        return {
            label: `y = ${expr}`,
            fn: compileMathExpression(expr),
            color: COLORS[index % COLORS.length]!,
        };
    });
}

class PlotRenderer {
    private width = 0;
    private height = 0;
    private scale = 40;
    private cx = 0;
    private cy = 0;
    private dragging = false;
    private lastX = 0;
    private lastY = 0;
    private hover: {x: number; y: number} | null = null;
    private hasLayout = false;
    private observer: ResizeObserver;
    private readonly canvas: HTMLCanvasElement;
    private readonly hud: HTMLElement;
    private readonly specs: PlotSpec[];

    constructor(canvas: HTMLCanvasElement, hud: HTMLElement, specs: PlotSpec[]) {
        this.canvas = canvas;
        this.hud = hud;
        this.specs = specs;
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(canvas);
        canvas.addEventListener("pointerdown", this.onPointerDown);
        canvas.addEventListener("pointermove", this.onPointerMove);
        canvas.addEventListener("pointerup", this.onPointerUp);
        canvas.addEventListener("pointercancel", this.onPointerUp);
        canvas.addEventListener("pointerleave", this.onPointerLeave);
        canvas.addEventListener("wheel", this.onWheel, {passive: false});
        this.resize();
    }

    destroy(): void {
        this.observer.disconnect();
        this.canvas.removeEventListener("pointerdown", this.onPointerDown);
        this.canvas.removeEventListener("pointermove", this.onPointerMove);
        this.canvas.removeEventListener("pointerup", this.onPointerUp);
        this.canvas.removeEventListener("pointercancel", this.onPointerUp);
        this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
        this.canvas.removeEventListener("wheel", this.onWheel);
    }

    reset(): void {
        this.cx = 0;
        this.cy = 0;
        this.scale = Math.max(4, Math.min(this.width / 20, this.height / 12));
        this.draw();
    }

    private resize(): void {
        const width = Math.max(1, Math.round(this.canvas.clientWidth));
        const height = Math.max(1, Math.round(this.canvas.clientHeight || 320));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        this.width = width;
        this.height = height;
        this.canvas.width = Math.round(width * dpr);
        this.canvas.height = Math.round(height * dpr);
        const ctx = this.canvas.getContext("2d");
        if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        // 首次拿到真实布局宽度时再定初值；构造期 clientWidth 往往还是 1
        if (!this.hasLayout && width > 4) {
            this.hasLayout = true;
            this.reset();
        } else if (this.hasLayout) {
            this.draw();
        }
    }

    private xToPx(x: number): number {
        return this.width / 2 + (x - this.cx) * this.scale;
    }

    private yToPx(y: number): number {
        return this.height / 2 - (y - this.cy) * this.scale;
    }

    private pxToX(px: number): number {
        return this.cx + (px - this.width / 2) / this.scale;
    }

    private pxToY(py: number): number {
        return this.cy - (py - this.height / 2) / this.scale;
    }

    /** 用 marching squares 在屏幕网格上追踪 f(x,y)=0。 */
    private traceImplicit(
        ctx: CanvasRenderingContext2D,
        fn: (x: number, y: number) => number,
        bounds: {xMin: number; xMax: number; yMin: number; yMax: number},
    ): void {
        const w = this.width;
        const h = this.height;
        const cols = Math.max(60, Math.min(240, Math.round(w / 4)));
        const rows = Math.max(40, Math.min(180, Math.round(h / 4)));
        const stepX = (bounds.xMax - bounds.xMin) / cols;
        const stepY = (bounds.yMax - bounds.yMin) / rows;
        const cellW = w / cols;
        const cellH = h / rows;
        const values = new Float64Array((cols + 1) * (rows + 1));
        for (let row = 0; row <= rows; row++) {
            const y = bounds.yMax - row * stepY;
            for (let col = 0; col <= cols; col++) {
                values[row * (cols + 1) + col] = fn(bounds.xMin + col * stepX, y);
            }
        }
        const point = (
            x1: number, y1: number, v1: number,
            x2: number, y2: number, v2: number,
        ): [number, number] | null => {
            if (!Number.isFinite(v1) || !Number.isFinite(v2)) return null;
            if ((v1 >= 0) === (v2 >= 0)) return null;
            const t = v1 / (v1 - v2);
            return [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
        };
        const segment = (a: [number, number], b: [number, number]): void => {
            ctx.moveTo(a[0], a[1]);
            ctx.lineTo(b[0], b[1]);
        };
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
                const i = row * (cols + 1) + col;
                const a = values[i]!;
                const b = values[i + 1]!;
                const c = values[i + cols + 2]!;
                const d = values[i + cols + 1]!;
                if (![a, b, c, d].every(Number.isFinite)) continue;
                const x0 = col * cellW;
                const x1 = (col + 1) * cellW;
                const y0 = row * cellH;
                const y1 = (row + 1) * cellH;
                const edges: Array<[number, number] | null> = [
                    point(x0, y0, a, x1, y0, b),
                    point(x1, y0, b, x1, y1, c),
                    point(x1, y1, c, x0, y1, d),
                    point(x0, y1, d, x0, y0, a),
                ];
                const hits = edges
                    .map((p, index) => p ? {p, index} : null)
                    .filter((item): item is {p: [number, number]; index: number} => !!item);
                if (hits.length === 2) {
                    segment(hits[0]!.p, hits[1]!.p);
                } else if (hits.length === 4) {
                    const at = (index: number) => hits.find((item) => item.index === index)!.p;
                    const center = (a + b + c + d) / 4;
                    const pairs = (center >= 0) === (a >= 0)
                        ? [[0, 3], [1, 2]]
                        : [[0, 1], [2, 3]];
                    for (const [p, q] of pairs) segment(at(p!), at(q!));
                }
            }
        }
    }

    private draw(): void {
        const ctx = this.canvas.getContext("2d");
        if (!ctx || !this.width || !this.height) return;
        const w = this.width;
        const h = this.height;
        ctx.clearRect(0, 0, w, h);
        const dark = document.documentElement.classList.contains("theme-dark");
        const grid = dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
        const axis = dark ? "rgba(255,255,255,0.38)" : "rgba(0,0,0,0.32)";
        const text = dark ? "rgba(255,255,255,0.62)" : "rgba(0,0,0,0.52)";
        const step = niceStep(this.scale);
        const xMin = this.pxToX(0);
        const xMax = this.pxToX(w);
        const yMin = this.pxToY(h);
        const yMax = this.pxToY(0);

        ctx.lineWidth = 1;
        ctx.strokeStyle = grid;
        ctx.beginPath();
        const startX = Math.ceil(xMin / step) * step;
        for (let x = startX; x <= xMax; x += step) {
            const px = Math.round(this.xToPx(x)) + 0.5;
            ctx.moveTo(px, 0);
            ctx.lineTo(px, h);
        }
        const startY = Math.ceil(yMin / step) * step;
        for (let y = startY; y <= yMax; y += step) {
            const py = Math.round(this.yToPx(y)) + 0.5;
            ctx.moveTo(0, py);
            ctx.lineTo(w, py);
        }
        ctx.stroke();

        // 坐标轴
        ctx.strokeStyle = axis;
        ctx.beginPath();
        const originX = Math.round(this.xToPx(0)) + 0.5;
        const originY = Math.round(this.yToPx(0)) + 0.5;
        if (originX >= 0 && originX <= w) {
            ctx.moveTo(originX, 0);
            ctx.lineTo(originX, h);
        }
        if (originY >= 0 && originY <= h) {
            ctx.moveTo(0, originY);
            ctx.lineTo(w, originY);
        }
        ctx.stroke();

        // 刻度文字
        ctx.fillStyle = text;
        ctx.font = "10px ui-monospace, SFMono-Regular, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        for (let x = startX; x <= xMax; x += step) {
            if (Math.abs(x) < step / 2) continue;
            const px = this.xToPx(x);
            ctx.fillText(formatNumber(x), px, Math.min(h - 13, Math.max(2, originY + 2)));
        }
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        for (let y = startY; y <= yMax; y += step) {
            if (Math.abs(y) < step / 2) continue;
            const py = this.yToPx(y);
            ctx.fillText(formatNumber(y), Math.max(2, originX - 3), py);
        }

        // 函数/曲线
        for (const spec of this.specs) {
            ctx.strokeStyle = spec.color;
            ctx.lineWidth = 2;
            ctx.beginPath();
            let started = false;
            let lastPy = 0;
            if (spec.curve) {
                const steps = 1200;                const t0 = spec.tMin ?? 0;
                const t1 = spec.tMax ?? Math.PI * 2;
                let lastPx = 0;
                for (let i = 0; i <= steps; i++) {
                    const t = t0 + ((t1 - t0) * i) / steps;
                    const [x, y] = spec.curve(t);
                    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e9 || Math.abs(y) > 1e9) {
                        started = false;
                        continue;
                    }
                    const px = this.xToPx(x);
                    const py = this.yToPx(y);
                    if (!started || Math.abs(px - lastPx) > w * 1.5 || Math.abs(py - lastPy) > h * 1.5) {
                        ctx.moveTo(px, py);
                        started = true;
                    } else {
                        ctx.lineTo(px, py);
                    }
                    lastPx = px;
                    lastPy = py;
                }
            } else if (spec.implicit) {
                this.traceImplicit(ctx, spec.implicit, {xMin, xMax, yMin, yMax});
            } else if (spec.fn) {
                for (let px = 0; px <= w; px++) {
                    const y = spec.fn(this.pxToX(px));
                    if (!Number.isFinite(y) || Math.abs(y) > 1e9) {
                        started = false;
                        continue;
                    }
                    const py = this.yToPx(y);
                    if (!started || Math.abs(py - lastPy) > h * 1.5) {
                        ctx.moveTo(px, py);
                        started = true;
                    } else {
                        ctx.lineTo(px, py);
                    }
                    lastPy = py;
                }
            }
            ctx.stroke();
        }

        if (this.hover) {
            const px = this.xToPx(this.hover.x);
            const py = this.yToPx(this.hover.y);
            ctx.save();
            ctx.setLineDash([4, 4]);
            ctx.strokeStyle = dark ? "rgba(255,255,255,0.35)" : "rgba(0,0,0,0.28)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(px, 0);
            ctx.lineTo(px, h);
            ctx.moveTo(0, py);
            ctx.lineTo(w, py);
            ctx.stroke();
            ctx.restore();
        }
    }

    private onPointerDown = (e: PointerEvent): void => {
        this.dragging = true;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        this.canvas.setPointerCapture?.(e.pointerId);
    };

    private onPointerMove = (e: PointerEvent): void => {
        const rect = this.canvas.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        if (this.dragging) {
            const dx = e.clientX - this.lastX;
            const dy = e.clientY - this.lastY;
            this.lastX = e.clientX;
            this.lastY = e.clientY;
            this.cx -= dx / this.scale;
            this.cy += dy / this.scale;
        }
        this.hover = {x: this.pxToX(px), y: this.pxToY(py)};
        this.draw();
        this.hud.textContent = `x = ${formatNumber(this.hover.x)}    y = ${formatNumber(this.hover.y)}`;
    };

    private onPointerUp = (e: PointerEvent): void => {
        this.dragging = false;
        this.canvas.releasePointerCapture?.(e.pointerId);
    };

    private onPointerLeave = (): void => {
        this.hover = null;
        this.hud.textContent = "拖动平移 · 滚轮缩放";
        this.draw();
    };

    private onWheel = (e: WheelEvent): void => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const wx = this.pxToX(mx);
        const wy = this.pxToY(my);
        const factor = Math.exp(-e.deltaY * 0.0015);
        const next = Math.max(1e-2, Math.min(1e6, this.scale * factor));
        if (next === this.scale) return;
        this.scale = next;
        this.cx = wx - (mx - this.width / 2) / this.scale;
        this.cy = wy + (my - this.height / 2) / this.scale;
        this.draw();
    };
}

class LmathWidget extends WidgetType {
    constructor(readonly lang: string, readonly source: string) {
        super();
    }

    eq(other: LmathWidget): boolean {
        return other.lang === this.lang && other.source === this.source;
    }

    toDOM(): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath";
        wrap.contentEditable = "false";
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = this.lang === "_system" ? "方程组" : this.lang === "_derivate" ? "导数图" : "函数图";
        head.appendChild(title);
        const hint = document.createElement("span");
        hint.className = "syfe-lmath__hint";
        hint.textContent = "拖动平移 · 滚轮缩放";
        head.appendChild(hint);
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "syfe-lmath__reset";
        reset.textContent = "重置";
        reset.addEventListener("mousedown", (e) => e.preventDefault());
        head.appendChild(reset);
        wrap.appendChild(head);

        let specs: PlotSpec[];
        try {
            specs = buildSpecs(this.lang, this.source);
        } catch (e) {
            const error = document.createElement("div");
            error.className = "syfe-lmath__error";
            error.textContent = `无法绘制：${(e as Error)?.message || e}`;
            wrap.appendChild(error);
            return wrap;
        }
        if (this.lang === "_graph") {
            if (specs[0]?.implicit) title.textContent = "隐式曲线";
            else if (specs[0]?.label.startsWith("r(")) title.textContent = "极坐标";
            else if (specs[0]?.curve) title.textContent = "参数曲线";
        }

        const stage = document.createElement("div");
        stage.className = "syfe-lmath__stage";
        const canvas = document.createElement("canvas");
        canvas.className = "syfe-lmath__canvas";
        stage.appendChild(canvas);
        const hud = document.createElement("div");
        hud.className = "syfe-lmath__hud";
        hud.textContent = "拖动平移 · 滚轮缩放";
        stage.appendChild(hud);
        wrap.appendChild(stage);

        const legend = document.createElement("div");
        legend.className = "syfe-lmath__legend";
        legend.innerHTML = specs.map((spec) =>
            `<span><i style="background:${spec.color}"></i>${escapeText(spec.label)}</span>`
        ).join("");
        wrap.appendChild(legend);

        const plot = new PlotRenderer(canvas, hud, specs);
        (wrap as any).__syfePlot = plot;
        reset.addEventListener("click", () => plot.reset());
        return wrap;
    }

    destroy(dom: HTMLElement): void {
        (dom as any).__syfePlot?.destroy?.();
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function escapeText(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildDecorations(state: EditorState): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new LmathWidget(block.lang, block.source),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6LmathPlots(): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state),
        update: (value, tr) => tr.docChanged ? buildDecorations(tr.state) : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}
