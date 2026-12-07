// CM6 函数图块（LMath 的最小 _graph/_system/_derivate 子集）
//
// 只做显式 y=f(x)：解析表达式、画笛卡尔坐标、拖动平移、滚轮缩放、
// 鼠标十字线读数。解析器在 utils/math-expr.ts，不使用 eval。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {compileMathExpression, compileMathExpression2, derivativeOf, type MathFunction} from "../utils/math-expr";

const OPEN_FENCE = /^\s*```\s*(_graph|_system|_derivate|_integral|_trig|_vector)\s*$/i;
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
    /** 定积分阴影区间 [a,b] */
    area?: {a: number; b: number};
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

function evalConstant(source: string): number {
    const value = compileMathExpression(source)(0);
    if (!Number.isFinite(value)) throw new Error(`积分上下限不是有限数：${source}`);
    return value;
}

function parseIntegral(source: string): {expr: string; variable: string; a: number; b: number} {
    const text = source.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
    const forms = [
        /\\int\s*_\s*\{([^{}]+)\}\s*\^\s*\{([^{}]+)\}\s*([\s\S]+?)(?:\\,|\\;)?\s*d\s*([a-zA-Z])/i,
        /\\int\s*_\s*([^\s^]+)\s*\^\s*([^\s]+)\s*([\s\S]+?)(?:\\,|\\;)?\s*d\s*([a-zA-Z])/i,
    ];
    for (const form of forms) {
        const match = form.exec(text);
        if (!match) continue;
        const expr = match[3]!.trim();
        if (!expr) throw new Error("积分缺少被积函数");
        const variable = match[4]!.toLowerCase();
        if (variable !== "x") {
            throw new Error("定积分目前只支持对 x 积分");
        }
        return {
            expr,
            variable,
            a: evalConstant(match[1]!.trim()),
            b: evalConstant(match[2]!.trim()),
        };
    }
    throw new Error("请写成 \\int_{a}^{b} f(x) \\, dx");
}

/** 复合 Simpson 积分：n 为偶数，非有限采样返回 NaN。 */
function integrate(fn: MathFunction, a: number, b: number, n = 2000): number {
    if (a === b) return 0;
    const sign = b < a ? -1 : 1;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const count = Math.max(2, n + (n % 2));
    const h = (hi - lo) / count;
    let sum = fn(lo) + fn(hi);
    if (!Number.isFinite(sum)) return NaN;
    for (let i = 1; i < count; i++) {
        const y = fn(lo + i * h);
        if (!Number.isFinite(y)) return NaN;
        sum += y * (i % 2 === 0 ? 2 : 4);
    }
    const value = (h / 3) * sum;
    return sign * (Number.isFinite(value) ? value : NaN);
}

interface TrigAngle {
    label: string;
    radians: number;
    color: string;
    /** 解析失败时的提示；此时不画点 */
    error?: string;
}

/** 常见 15° 倍数角的正弦精确值，下标 n 表示 n*15°。 */
const SIN_EXACT = [
    "0", "(√6−√2)/4", "1/2", "√2/2", "√3/2", "(√6+√2)/4",
    "1", "(√6+√2)/4", "√3/2", "√2/2", "1/2", "(√6−√2)/4",
    "0", "−(√6−√2)/4", "−1/2", "−√2/2", "−√3/2", "−(√6+√2)/4",
    "−1", "−(√6+√2)/4", "−√3/2", "−√2/2", "−1/2", "−(√6−√2)/4",
];

function exactUnitPoint(radians: number): {x: string; y: string} | null {
    const degrees = radians * 180 / Math.PI;
    const n = Math.round(degrees / 15);
    if (Math.abs(degrees - n * 15) > 1e-7) return null;
    const k = ((n % 24) + 24) % 24;
    return {x: SIN_EXACT[(k + 6) % 24]!, y: SIN_EXACT[k]!};
}

function formatAngle(radians: number): string {
    const degrees = radians * 180 / Math.PI;
    if (Math.abs(degrees - Math.round(degrees)) < 1e-7) return `${Math.round(degrees)}°`;
    return `${formatNumber(radians)} rad`;
}

function parseAngle(source: string): number {
    const text = source.trim().replace(/^[^=]*=\s*/, "").trim();
    const degrees = /^(-?\d+(?:\.\d+)?)\s*(?:°|deg(?:rees?)?)\s*$/i.exec(text);
    if (degrees) return Number(degrees[1]) * Math.PI / 180;
    const bare = text.replace(/\s*(?:rad|radians?)\s*$/i, "").trim();
    const value = compileMathExpression(bare)(0);
    if (!Number.isFinite(value)) throw new Error(`角度不是有限数：${text}`);
    return value;
}

function parseTrigAngles(source: string): TrigAngle[] {
    const lines = source.replace(/\r\n?/g, "\n").split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    if (!lines.length) return [{label: "θ", radians: Math.PI / 6, color: COLORS[0]!}];
    return lines.map((line, index) => {
        const name = /^([^=]{1,16})=\s*/.exec(line);
        const label = name ? name[1]!.trim() : "θ";
        try {
            return {label, radians: parseAngle(line), color: COLORS[index % COLORS.length]!};
        } catch (e) {
            return {
                label,
                radians: NaN,
                color: COLORS[index % COLORS.length]!,
                error: (e as Error)?.message || String(e),
            };
        }
    });
}

class TrigRenderer {
    private width = 0;
    private height = 0;
    private readonly canvas: HTMLCanvasElement;
    private readonly angles: TrigAngle[];
    private observer: ResizeObserver;

    constructor(canvas: HTMLCanvasElement, angles: TrigAngle[]) {
        this.canvas = canvas;
        this.angles = angles;
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(canvas);
        this.resize();
    }

    destroy(): void {
        this.observer.disconnect();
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
        this.draw();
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
        const cx = w / 2;
        const cy = h / 2;
        const radius = Math.max(40, Math.min(w, h) * 0.36);

        ctx.lineWidth = 1;
        ctx.strokeStyle = grid;
        ctx.beginPath();
        for (let i = -4; i <= 4; i++) {
            const y = cy + (i * radius) / 4;
            const x = cx + (i * radius) / 4;
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.moveTo(x, 0);
            ctx.lineTo(x, h);
        }
        ctx.stroke();

        ctx.strokeStyle = axis;
        ctx.beginPath();
        ctx.moveTo(cx - radius - 24, cy);
        ctx.lineTo(cx + radius + 24, cy);
        ctx.moveTo(cx, cy - radius - 24);
        ctx.lineTo(cx, cy + radius + 24);
        ctx.stroke();

        // 单位圆
        ctx.strokeStyle = dark ? "rgba(255,255,255,0.55)" : "rgba(0,0,0,0.45)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.stroke();

        // 角度刻度：0°/90°/180°/270°
        ctx.fillStyle = text;
        ctx.font = "10px ui-monospace, SFMono-Regular, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("1", cx + radius + 12, cy - 10);
        ctx.fillText("−1", cx - radius - 16, cy - 10);
        ctx.fillText("1", cx + 12, cy - radius - 12);
        ctx.fillText("−1", cx + 14, cy + radius + 12);

        const drawn = this.angles.filter((angle) => Number.isFinite(angle.radians));
        for (const angle of drawn) {
            const x = Math.cos(angle.radians);
            const y = Math.sin(angle.radians);
            const px = cx + x * radius;
            const py = cy - y * radius;
            ctx.strokeStyle = angle.color;
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(px, py);
            ctx.stroke();
            // 正弦/余弦投影
            ctx.save();
            ctx.setLineDash([3, 3]);
            ctx.globalAlpha = 0.55;
            ctx.strokeStyle = angle.color;
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(px, cy);
            ctx.moveTo(px, py);
            ctx.lineTo(cx, py);
            ctx.stroke();
            ctx.restore();
            ctx.fillStyle = angle.color;
            ctx.beginPath();
            ctx.arc(px, py, 4.5, 0, Math.PI * 2);
            ctx.fill();
            // 标签沿半径外移
            const labelX = cx + x * (radius + 16);
            const labelY = cy - y * (radius + 16);
            ctx.fillStyle = angle.color;
            ctx.font = "11px ui-monospace, SFMono-Regular, monospace";
            ctx.textAlign = x >= 0 ? "left" : "right";
            ctx.textBaseline = "middle";
            ctx.fillText(angle.label, labelX, labelY);
        }

        ctx.fillStyle = axis;
        ctx.beginPath();
        ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
        ctx.fill();
    }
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
    if (lang === "_integral") {
        const parsed = parseIntegral(lines.join(" "));
        const fn = compileMathExpression(parsed.expr, parsed.variable);
        const value = integrate(fn, parsed.a, parsed.b);
        const shown = Number.isFinite(value) ? formatNumber(value) : "数值积分失败";
        return [{
            label: `∫_[${formatNumber(parsed.a)}, ${formatNumber(parsed.b)}] ${parsed.expr} d${parsed.variable} = ${shown}`,
            fn,
            area: {a: parsed.a, b: parsed.b},
            color: COLORS[3]!,
        }];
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

    private fillArea(ctx: CanvasRenderingContext2D, spec: PlotSpec): void {
        if (!spec.area || !spec.fn) return;
        const left = Math.max(0, Math.min(this.width, this.xToPx(Math.min(spec.area.a, spec.area.b))));
        const right = Math.max(0, Math.min(this.width, this.xToPx(Math.max(spec.area.a, spec.area.b))));
        if (right <= left) return;
        const zero = this.yToPx(0);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(left, zero);
        for (let px = left; px <= right; px += 1) {
            const y = spec.fn(this.pxToX(px));
            if (!Number.isFinite(y) || Math.abs(y) > 1e9) continue;
            ctx.lineTo(px, this.yToPx(y));
        }
        ctx.lineTo(right, zero);
        ctx.closePath();
        ctx.globalAlpha = 0.16;
        ctx.fillStyle = spec.color;
        ctx.fill();
        ctx.restore();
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
            this.fillArea(ctx, spec);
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

interface VectorItem {
    kind: "vector" | "point" | "field" | "expr";
    label: string;
    text: string;
    x?: number;
    y?: number;
    from?: {x: number; y: number};
    to?: {x: number; y: number};
}

function evalPair(a: string, b: string): [number, number] | null {
    try {
        const x = compileMathExpression(a.trim())(0);
        const y = compileMathExpression(b.trim())(0);
        return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
    } catch {
        return null;
    }
}

function parseVectorItems(source: string): VectorItem[] {
    const lines = source.replace(/\r\n?/g, "\n").split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    const points = new Map<string, {x: number; y: number}>();
    for (const line of lines) {
        const match = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*\(\s*([^,]+)\s*,\s*([^)]+)\)\s*$/.exec(line);
        if (!match || !/^[A-Z]/.test(match[1]!)) continue;
        const pair = evalPair(match[2]!, match[3]!);
        if (pair) points.set(match[1]!, {x: pair[0], y: pair[1]});
    }
    return lines.map((line) => {
        // 显式箭头：\vec{v} = (3,2) / \overrightarrow{AB} = ...
        const explicit = /^\\(?:vec|overrightarrow)\{([^}]+)\}\s*=\s*\(\s*([^,]+)\s*,\s*([^)]+)\)\s*$/.exec(line);
        if (explicit) {
            const name = explicit[1]!.trim();
            const pair = evalPair(explicit[2]!, explicit[3]!);
            return {
                kind: "vector",
                label: name,
                text: `${name}⃗ = (${explicit[2]!.trim()}, ${explicit[3]!.trim()})`,
                x: pair?.[0],
                y: pair?.[1],
            };
        }
        // 向量场：F(x,y) = (-y,x)
        const field = /^([A-Za-z][A-Za-z0-9]*)\s*\(([^)]*)\)\s*=\s*\(\s*([^,]+)\s*,\s*([^)]+)\)\s*$/.exec(line);
        if (field) {
            return {
                kind: "field",
                label: field[1]!,
                text: `${field[1]}(${field[2]}) = (${field[3]!.trim()}, ${field[4]!.trim()})`,
            };
        }
        // 普通声明：小写向量 / 大写点
        const decl = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*\(\s*([^,]+)\s*,\s*([^)]+)\)\s*$/.exec(line);
        if (decl) {
            const name = decl[1]!;
            const pair = evalPair(decl[2]!, decl[3]!);
            const point = /^[A-Z]/.test(name);
            return {
                kind: point ? "point" : "vector",
                label: name,
                text: `${point ? name : name + "⃗"} = (${decl[2]!.trim()}, ${decl[3]!.trim()})`,
                x: pair?.[0],
                y: pair?.[1],
            };
        }
        // 两点之间的向量：AB / A->B / \vec{AB}
        const relation = /^(?:\\vec\{|\\overrightarrow\{)?([A-Za-z])\s*(?:->|→)?\s*([A-Za-z])\}?$/.exec(line);
        if (relation) {
            const a = relation[1]!;
            const b = relation[2]!;
            const from = points.get(a);
            const to = points.get(b);
            if (from && to) {
                return {
                    kind: "vector",
                    label: `${a}${b}`,
                    text: `${a}${b}⃗ = (${formatNumber(to.x - from.x)}, ${formatNumber(to.y - from.y)})`,
                    x: to.x - from.x,
                    y: to.y - from.y,
                    from,
                    to,
                };
            }
        }
        return {kind: "expr", label: line, text: line};
    });
}

class VectorRenderer {
    private width = 0;
    private height = 0;
    private readonly canvas: HTMLCanvasElement;
    private readonly items: VectorItem[];
    private observer: ResizeObserver;

    constructor(canvas: HTMLCanvasElement, items: VectorItem[]) {
        this.canvas = canvas;
        this.items = items;
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(canvas);
        this.resize();
    }

    destroy(): void {
        this.observer.disconnect();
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
        this.draw();
    }

    private arrow(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const head = 8;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 7), y2 - head * Math.sin(angle - Math.PI / 7));
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 7), y2 - head * Math.sin(angle + Math.PI / 7));
        ctx.stroke();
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
        const coords: number[] = [0];
        for (const item of this.items) {
            if (item.from && item.to) coords.push(item.from.x, item.from.y, item.to.x, item.to.y);
            else if (Number.isFinite(item.x) && Number.isFinite(item.y)) coords.push(item.x!, item.y!);
        }
        const max = Math.max(1, ...coords.map((v) => Math.abs(v)));
        const scale = Math.max(4, (Math.min(w, h) - 96) / (2 * max));
        const cx = w / 2;
        const cy = h / 2;
        const xToPx = (x: number) => cx + x * scale;
        const yToPx = (y: number) => cy - y * scale;

        ctx.lineWidth = 1;
        ctx.strokeStyle = grid;
        ctx.beginPath();
        const gridMax = Math.min(20, Math.ceil(max));
        for (let i = -gridMax; i <= gridMax; i++) {
            const px = xToPx(i);
            const py = yToPx(i);
            ctx.moveTo(px, 0);
            ctx.lineTo(px, h);
            ctx.moveTo(0, py);
            ctx.lineTo(w, py);
        }
        ctx.stroke();

        ctx.strokeStyle = axis;
        ctx.beginPath();
        ctx.moveTo(0, cy);
        ctx.lineTo(w, cy);
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, h);
        ctx.stroke();

        ctx.fillStyle = text;
        ctx.font = "10px ui-monospace, SFMono-Regular, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        for (let i = -gridMax; i <= gridMax; i++) {
            if (i === 0) continue;
            ctx.fillText(String(i), xToPx(i), Math.min(h - 12, cy + 3));
        }

        for (const item of this.items) {
            if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
            ctx.strokeStyle = COLORS[0]!;
            ctx.fillStyle = COLORS[0]!;
            ctx.lineWidth = 1.8;
            if (item.kind === "point") {
                ctx.beginPath();
                ctx.arc(xToPx(item.x!), yToPx(item.y!), 4, 0, Math.PI * 2);
                ctx.fill();
                ctx.fillText(item.label, xToPx(item.x!) + 9, yToPx(item.y!) - 14);
            } else if (item.kind === "vector") {
                const from = item.from ?? {x: 0, y: 0};
                const to = item.to ?? {x: item.x!, y: item.y!};
                this.arrow(ctx, xToPx(from.x), yToPx(from.y), xToPx(to.x), yToPx(to.y));
                ctx.fillText(item.label, xToPx(to.x) + 8, yToPx(to.y) - 14);
            }
        }
    }
}


class LmathWidget extends WidgetType {
    constructor(readonly lang: string, readonly source: string) {
        super();
    }

    eq(other: LmathWidget): boolean {
        return other.lang === this.lang && other.source === this.source;
    }

    toDOM(): HTMLElement {
        if (this.lang === "_trig") return this.renderTrig();
        if (this.lang === "_vector") return this.renderVector();
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath";
        wrap.contentEditable = "false";
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = this.lang === "_system" ? "方程组" : this.lang === "_derivate" ? "导数图" : this.lang === "_integral" ? "定积分" : "函数图";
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

    private renderVector(): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath syfe-lmath--vector";
        wrap.contentEditable = "false";
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = "向量";
        head.appendChild(title);
        const hint = document.createElement("span");
        hint.className = "syfe-lmath__hint";
        hint.textContent = "小写为向量 · 大写为点 · 数值自动绘制";
        head.appendChild(hint);
        wrap.appendChild(head);

        const items = parseVectorItems(this.source);
        const cards = document.createElement("div");
        cards.className = "syfe-vector__cards";
        const kindName = {vector: "向量", point: "点", field: "向量场", expr: "表达式"} as const;
        for (const item of items) {
            const card = document.createElement("div");
            card.className = `syfe-vector__card syfe-vector__card--${item.kind}`;
            const formula = document.createElement("div");
            formula.className = "syfe-vector__formula";
            formula.textContent = item.text;
            card.appendChild(formula);
            const meta = document.createElement("div");
            meta.className = "syfe-vector__meta";
            meta.textContent = kindName[item.kind];
            card.appendChild(meta);
            cards.appendChild(card);
        }
        wrap.appendChild(cards);

        const numeric = items.filter((item) => Number.isFinite(item.x) && Number.isFinite(item.y)
            && (item.kind === "vector" || item.kind === "point"));
        if (!numeric.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-vector__empty";
            empty.textContent = items.some((item) => item.kind === "field")
                ? "向量场不绘制单支箭头"
                : "没有可绘制的向量或点";
            wrap.appendChild(empty);
            return wrap;
        }

        const stage = document.createElement("div");
        stage.className = "syfe-lmath__stage";
        const canvas = document.createElement("canvas");
        canvas.className = "syfe-lmath__canvas syfe-lmath__canvas--vector";
        stage.appendChild(canvas);
        wrap.appendChild(stage);

        const vectors = numeric.filter((item) => item.kind === "vector" && !item.from && item.x !== undefined && item.y !== undefined);
        if (vectors.length === 2) {
            const [a, b] = vectors as Array<VectorItem & {x: number; y: number}>;
            const dot = a.x * b.x + a.y * b.y;
            const magA = Math.hypot(a.x, a.y);
            const magB = Math.hypot(b.x, b.y);
            const angle = magA && magB ? Math.acos(Math.max(-1, Math.min(1, dot / (magA * magB)))) * 180 / Math.PI : NaN;
            const summary = document.createElement("div");
            summary.className = "syfe-vector__summary";
            summary.textContent = `点积 ${formatNumber(dot)} · 模 ${formatNumber(magA)} / ${formatNumber(magB)} · 夹角 ${formatNumber(angle)}°`;
            wrap.appendChild(summary);
        }

        const renderer = new VectorRenderer(canvas, numeric);
        (wrap as any).__syfeVector = renderer;
        return wrap;
    }

    private renderTrig(): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath syfe-lmath--trig";
        wrap.contentEditable = "false";
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = "单位圆";
        head.appendChild(title);
        const hint = document.createElement("span");
        hint.className = "syfe-lmath__hint";
        hint.textContent = "固定视角 · 角度来自块内容";
        head.appendChild(hint);
        wrap.appendChild(head);

        const angles = parseTrigAngles(this.source);
        const stage = document.createElement("div");
        stage.className = "syfe-lmath__stage";
        const canvas = document.createElement("canvas");
        canvas.className = "syfe-lmath__canvas syfe-lmath__canvas--trig";
        stage.appendChild(canvas);
        wrap.appendChild(stage);

        const legend = document.createElement("div");
        legend.className = "syfe-lmath__legend";
        for (const angle of angles) {
            const span = document.createElement("span");
            const dot = document.createElement("i");
            dot.style.background = angle.color;
            span.appendChild(dot);
            if (angle.error) {
                span.append(`${angle.label}：${angle.error}`);
            } else {
                const exact = exactUnitPoint(angle.radians);
                const point = exact
                    ? `(${exact.x}, ${exact.y})`
                    : `(${formatNumber(Math.cos(angle.radians))}, ${formatNumber(Math.sin(angle.radians))})`;
                span.append(`${angle.label} = ${formatAngle(angle.radians)} · ${point}`);
            }
            legend.appendChild(span);
        }
        wrap.appendChild(legend);

        const renderer = new TrigRenderer(canvas, angles);
        (wrap as any).__syfeTrig = renderer;
        return wrap;
    }

    destroy(dom: HTMLElement): void {
        (dom as any).__syfePlot?.destroy?.();
        (dom as any).__syfeTrig?.destroy?.();
        (dom as any).__syfeVector?.destroy?.();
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
