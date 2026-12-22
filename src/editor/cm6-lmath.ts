// CM6 函数图块（LMath：_graph/_system/_derivate/_integral/_trig/_vector 按功能整合）。
//
// 支持显式/隐式/参数/极坐标曲线、方程组交点、符号导数与不定积分展示、
// 定义域约束、参数滑块、零点/极值/渐近线标记，以及定积分与单位圆/向量块。
// 解析器在 utils/math-expr.ts，不使用 eval。
import {EditorState, StateEffect, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet} from "@codemirror/view";
import {
    compileMathExpression,
    compileMathExpression2,
    derivativeOf,
    differentiateMathExpression,
    integrateMathExpression,
    type MathFunction,
} from "../utils/math-expr";
import {
    DEFAULT_LMATH_RUNTIME_SETTINGS,
    formatLmathAngle,
    lmathSettingsSignature,
    lmathText,
    snapLmathAngle,
    type LmathLanguage,
    type LmathRuntimeSettings,
} from "../utils/lmath-settings";

const LMATH_REFRESH_EVENT = "syfe:lmath-refresh";
const lmathRefreshEffect = StateEffect.define<null>();

const OPEN_FENCE = /^\s*```\s*(_graph|_system|_derivate|_integral|_trig|_vector)\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;
const COLORS = ["#4a90d9", "#d64545", "#2e9e5b", "#9b59b6", "#d99528"];

interface PlotMarker {
    x: number;
    y: number;
    label?: string;
    color?: string;
    kind?: "root" | "vertex" | "intercept" | "solution";
}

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
    /** 零点/极值/交点等标记 */
    markers?: PlotMarker[];
    /** 垂直渐近线 x 坐标 */
    asymptotes?: number[];
    /** 显式函数定义域约束 */
    domain?: DomainConstraint;
    color: string;
}

interface ParamDeclaration {
    name: string;
    value: number;
}

interface DomainConstraint {
    min: number;
    max: number;
    label: string;
}

interface ParsedDomain {
    expr: string;
    domain?: DomainConstraint;
}

interface SystemSolution {
    x: number;
    y: number;
    colors: string[];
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
        if (!/^[a-zA-Z]$/.test(variable)) {
            throw new Error("定积分变量需要是单个字母");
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

const PARAM_RESERVED = new Set(["x", "y", "t", "theta", "r", "f", "e", "pi", "tau", "infinity"]);

function extractParamDeclarations(source: string): {params: ParamDeclaration[]; lines: string[]} {
    const params: ParamDeclaration[] = [];
    const lines: string[] = [];
    for (const raw of source.replace(/\r\n?/g, "\n").split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const match = /^([A-Za-z][A-Za-z0-9_]*)\s*=\s*(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*$/.exec(line);
        if (match && !PARAM_RESERVED.has(match[1]!.toLowerCase())) {
            const value = Number(match[2]);
            if (Number.isFinite(value)) {
                params.push({name: match[1]!, value});
                continue;
            }
        }
        lines.push(raw);
    }
    return {params, lines};
}

function escapeRegExpText(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyParamsToText(text: string, params: ParamDeclaration[]): string {
    let out = text;
    for (const param of params) {
        const re = new RegExp(`\\b${escapeRegExpText(param.name)}\\b`, "g");
        out = out.replace(re, `(${param.value})`);
    }
    return out;
}

function parseDomainConstraint(source: string, variable: string): ParsedDomain {
    const text = source.trim();
    const match = /^(.*?)\s*\{([^{}]+)\}\s*$/.exec(text);
    if (!match) return {expr: text};
    const raw = match[2]!.trim();
    if (!/(<=|>=|<|>|≤|≥|\\le|\\ge|\\lt|\\gt)/i.test(raw)) return {expr: text};
    const expr = match[1]!.trim();
    const cleaned = raw
        .replace(/\\leq?/gi, "<=")
        .replace(/\\geq?/gi, ">=")
        .replace(/\\lt/gi, "<")
        .replace(/\\gt/gi, ">")
        .replace(/≤/g, "<=")
        .replace(/≥/g, ">=")
        .replace(/[−–]/g, "-")
        .replace(/\s+/g, "");
    const parts = cleaned.split(/(<=|>=|<|>)/).filter(part => part.length > 0);
    const name = variable.toLowerCase();
    const evalBound = (bound: string): number => {
        try {
            const value = compileMathExpression(bound)(0);
            return Number.isFinite(value) ? value : NaN;
        } catch {
            return NaN;
        }
    };
    let min = -Infinity;
    let max = Infinity;
    if (parts.length === 5 && parts[2]?.toLowerCase() === name) {
        const left = evalBound(parts[0]!);
        const op1 = parts[1]!;
        const right = evalBound(parts[4]!);
        const op2 = parts[3]!;
        if (Number.isFinite(left)) {
            if (op1 === "<=" || op1 === "<") min = left;
            else max = left;
        }
        if (Number.isFinite(right)) {
            if (op2 === "<=" || op2 === "<") max = right;
            else min = right;
        }
    } else if (parts.length === 3) {
        const [left, op, right] = parts as [string, string, string];
        if (left.toLowerCase() === name) {
            const value = evalBound(right);
            if (Number.isFinite(value)) {
                if (op === "<=" || op === "<") max = value;
                else min = value;
            }
        } else if (right.toLowerCase() === name) {
            const value = evalBound(left);
            if (Number.isFinite(value)) {
                if (op === "<=" || op === "<") min = value;
                else max = value;
            }
        }
    }
    if (min > max || (min === -Infinity && max === Infinity)) return {expr};
    const label = Number.isFinite(min) && Number.isFinite(max)
        ? `${variable} ∈ [${formatNumber(min)}, ${formatNumber(max)}]`
        : Number.isFinite(min)
            ? `${variable} ≥ ${formatNumber(min)}`
            : `${variable} ≤ ${formatNumber(max)}`;
    return {expr, domain: {min, max, label}};
}

function withDomain(fn: MathFunction, domain?: DomainConstraint): MathFunction {
    if (!domain) return fn;
    return (x: number) => {
        if (x < domain.min - 1e-9 || x > domain.max + 1e-9) return NaN;
        return fn(x);
    };
}

function domainRange(domain?: DomainConstraint): [number, number] {
    const hasMin = domain && Number.isFinite(domain.min);
    const hasMax = domain && Number.isFinite(domain.max);
    if (hasMin && hasMax) return [domain!.min, domain!.max];
    if (hasMin) return [domain!.min, domain!.min + 20];
    if (hasMax) return [domain!.max - 20, domain!.max];
    return [-10, 10];
}

function bisectZero(fn: MathFunction, lo: number, hi: number, fLo: number, fHi: number): number | null {
    let left = lo;
    let right = hi;
    let leftVal = fLo;
    let rightVal = fHi;
    for (let i = 0; i < 56; i++) {
        const mid = (left + right) / 2;
        const value = fn(mid);
        if (!Number.isFinite(value)) return null;
        if (Math.abs(value) < 1e-12 || Math.abs(right - left) < 1e-10) return mid;
        if ((leftVal >= 0) === (value >= 0)) {
            left = mid;
            leftVal = value;
        } else {
            right = mid;
            rightVal = value;
        }
    }
    return Math.abs(leftVal) <= Math.abs(rightVal) ? left : right;
}

function findFunctionRoots(fn: MathFunction, domain?: DomainConstraint): number[] {
    const [lo, hi] = domainRange(domain);
    const span = hi - lo;
    if (!(span > 0)) return [];
    const steps = Math.min(800, Math.max(160, Math.floor(span * 30)));
    const roots: number[] = [];
    const pushRoot = (x: number) => {
        if (!Number.isFinite(x) || x < lo - 1e-7 || x > hi + 1e-7) return;
        if (Math.abs(x) < 1e-7) x = 0;
        if (!roots.some(existing => Math.abs(existing - x) < 1e-3)) roots.push(x);
    };
    let prevX = lo;
    let prevF = fn(prevX);
    if (Number.isFinite(prevF) && Math.abs(prevF) < 1e-9) pushRoot(prevX);
    for (let i = 1; i <= steps; i++) {
        const x = lo + (span * i) / steps;
        const value = fn(x);
        if (Number.isFinite(prevF) && Number.isFinite(value)) {
            if (Math.abs(value) < 1e-9) pushRoot(x);
            else if ((prevF >= 0) !== (value >= 0)) {
                const root = bisectZero(fn, prevX, x, prevF, value);
                if (root !== null) pushRoot(root);
            }
        }
        prevX = x;
        prevF = value;
        if (roots.length >= 12) break;
    }
    return roots.slice(0, 12);
}

function findFunctionExtrema(fn: MathFunction, domain?: DomainConstraint): Array<{x: number; y: number; max: boolean}> {
    const [lo, hi] = domainRange(domain);
    const span = hi - lo;
    if (!(span > 0)) return [];
    const steps = Math.min(600, Math.max(120, Math.floor(span * 20)));
    const values: number[] = [];
    for (let i = 0; i <= steps; i++) values.push(fn(lo + (span * i) / steps));
    const out: Array<{x: number; y: number; max: boolean}> = [];
    const push = (x: number, y: number, max: boolean) => {
        if (out.length >= 6) return;
        if (out.some(item => Math.abs(item.x - x) < 0.08)) return;
        out.push({x, y, max});
    };
    for (let i = 1; i < steps; i++) {
        const a = values[i - 1]!;
        const b = values[i]!;
        const c = values[i + 1]!;
        if (![a, b, c].every(Number.isFinite)) continue;
        const max = b > a && b >= c;
        const min = b < a && b <= c;
        if (!max && !min) continue;
        const x = lo + (span * i) / steps;
        const step = span / steps;
        let left = Math.max(lo, x - step);
        let right = Math.min(hi, x + step);
        for (let k = 0; k < 28; k++) {
            const m1 = left + (right - left) / 3;
            const m2 = right - (right - left) / 3;
            const v1 = fn(m1);
            const v2 = fn(m2);
            if (!Number.isFinite(v1) || !Number.isFinite(v2)) break;
            if (max ? v1 < v2 : v1 > v2) left = m1;
            else right = m2;
        }
        const bestX = (left + right) / 2;
        const bestY = fn(bestX);
        if (Number.isFinite(bestY) && Math.abs(bestX - x) < step * 1.5) push(bestX, bestY, max);
    }
    return out;
}

function findVerticalAsymptotes(fn: MathFunction, domain?: DomainConstraint): number[] {
    const [lo, hi] = domainRange(domain);
    const span = hi - lo;
    if (!(span > 0)) return [];
    const steps = 360;
    const out: number[] = [];
    const push = (x: number) => {
        if (!out.some(existing => Math.abs(existing - x) < 0.08)) out.push(x);
    };
    let prevX = lo;
    let prev = fn(prevX);
    for (let i = 1; i <= steps; i++) {
        const x = lo + (span * i) / steps;
        const value = fn(x);
        if (Number.isFinite(prev) && Number.isFinite(value)) {
            if (Math.abs(prev) > 500 && Math.abs(value) > 500 && prev * value < 0) {
                push((prevX + x) / 2);
            } else if (Math.abs(value - prev) > 1e5 && Math.abs(value - prev) / Math.max(1e-6, Math.abs(value) + Math.abs(prev)) > 0.5) {
                push(x);
            }
        }
        prevX = x;
        prev = value;
        if (out.length >= 8) break;
    }
    return out.slice(0, 8);
}

function annotateSpec(spec: PlotSpec, showNotable = true, language: LmathLanguage = "zh"): PlotSpec {
    if (!spec.fn) return spec;
    const isZh = language === "zh";
    if (!showNotable) {
        spec.markers = [];
        const asymptotesOnly = findVerticalAsymptotes(spec.fn, spec.domain);
        if (asymptotesOnly.length) spec.asymptotes = asymptotesOnly;
        return spec;
    }
    const markers: PlotMarker[] = spec.markers ? spec.markers.slice() : [];
    const seen = (x: number, kind?: string) => markers.some(m => Math.abs(m.x - x) < 0.04 && (!kind || m.kind === kind));
    const roots = findFunctionRoots(spec.fn, spec.domain);
    for (const root of roots) {
        if (!seen(root, "root")) markers.push({x: root, y: 0, label: `x≈${formatNumber(root)}`, kind: "root"});
    }
    const extrema = findFunctionExtrema(spec.fn, spec.domain);
    for (const item of extrema) {
        if (!seen(item.x, "vertex")) markers.push({x: item.x, y: item.y, label: item.max ? (isZh ? "极大" : "max") : (isZh ? "极小" : "min"), kind: "vertex"});
    }
    const inDomain = !spec.domain || (0 >= spec.domain.min - 1e-9 && 0 <= spec.domain.max + 1e-9);
    const zero = inDomain ? spec.fn(0) : NaN;
    if (Number.isFinite(zero) && !seen(0, "intercept") && !markers.some(m => Math.abs(m.x) < 0.05 && Math.abs(m.y) < 0.05)) {
        markers.push({x: 0, y: zero, label: `(0, ${formatNumber(zero)})`, kind: "intercept"});
    }
    spec.markers = markers.slice(0, 16);
    const asymptotes = findVerticalAsymptotes(spec.fn, spec.domain);
    if (asymptotes.length) spec.asymptotes = asymptotes;
    return spec;
}

function computeSystemSolutions(specs: PlotSpec[]): SystemSolution[] {
    const curves = specs.filter(spec => spec.fn && !spec.implicit && !spec.curve);
    const solutions: SystemSolution[] = [];
    const push = (x: number, y: number, colors: string[]) => {
        if (!Number.isFinite(x) || !Number.isFinite(y) || y > 1e6 || y < -1e6) return;
        if (solutions.some(s => Math.abs(s.x - x) < 0.03 && Math.abs(s.y - y) < 0.03)) return;
        if (solutions.length < 24) solutions.push({x, y, colors});
    };
    for (let i = 0; i < curves.length; i++) {
        for (let j = i + 1; j < curves.length; j++) {
            const a = curves[i]!;
            const b = curves[j]!;
            const rangeA = domainRange(a.domain);
            const rangeB = domainRange(b.domain);
            const lo = Math.max(rangeA[0], rangeB[0]);
            const hi = Math.min(rangeA[1], rangeB[1]);
            if (!(hi > lo)) continue;
            const diff: MathFunction = (x) => {
                const av = a.fn!(x);
                const bv = b.fn!(x);
                return Number.isFinite(av) && Number.isFinite(bv) ? av - bv : NaN;
            };
            const steps = Math.min(500, Math.max(160, Math.floor((hi - lo) * 30)));
            const values: number[] = [];
            let finiteCount = 0;
            let nearZeroCount = 0;
            for (let k = 0; k <= steps; k++) {
                const v = diff(lo + ((hi - lo) * k) / steps);
                values.push(v);
                if (Number.isFinite(v)) {
                    finiteCount++;
                    if (Math.abs(v) < 1e-4) nearZeroCount++;
                }
            }
            // 两条曲线完全重合时没有离散交点，避免输出成百上千个伪解
            if (finiteCount > 20 && nearZeroCount > finiteCount * 0.8) continue;
            for (let k = 1; k <= steps; k++) {
                const x0 = lo + ((hi - lo) * (k - 1)) / steps;
                const x1 = lo + ((hi - lo) * k) / steps;
                const v0 = values[k - 1]!;
                const v1 = values[k]!;
                if (!Number.isFinite(v0) || !Number.isFinite(v1)) continue;
                if (Math.abs(v1) < 1e-9) {
                    push(x1, a.fn!(x1), [a.color, b.color]);
                } else if ((v0 >= 0) !== (v1 >= 0)) {
                    const root = bisectZero(diff, x0, x1, v0, v1);
                    if (root !== null) push(root, a.fn!(root), [a.color, b.color]);
                }
            }
            // 相切型交点（如 x² 与 0 在原点）：抓 |diff| 局部极小值
            for (let k = 1; k < steps; k++) {
                const absPrev = Math.abs(values[k - 1]!);
                const absCur = Math.abs(values[k]!);
                const absNext = Math.abs(values[k + 1]!);
                if (!(absCur <= absPrev && absCur <= absNext && absCur < 0.15)) continue;
                let left = lo + ((hi - lo) * (k - 1)) / steps;
                let right = lo + ((hi - lo) * (k + 1)) / steps;
                for (let it = 0; it < 36; it++) {
                    const m1 = left + (right - left) / 3;
                    const m2 = right - (right - left) / 3;
                    const a1 = Math.abs(diff(m1));
                    const a2 = Math.abs(diff(m2));
                    if (!Number.isFinite(a1) || !Number.isFinite(a2)) break;
                    if (a1 < a2) right = m2;
                    else left = m1;
                }
                const candidate = (left + right) / 2;
                if (Math.abs(diff(candidate)) < 1e-4) push(candidate, a.fn!(candidate), [a.color, b.color]);
            }
        }
    }
    return solutions;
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
    private radius = 40;
    private dragging = false;
    private activeIndex = 0;
    private readonly canvas: HTMLCanvasElement;
    private readonly angles: TrigAngle[];
    private readonly snap: boolean;
    private readonly onChange?: () => void;
    private observer: ResizeObserver;
    private retryTimer: number | null = null;

    constructor(canvas: HTMLCanvasElement, angles: TrigAngle[], snap = true, onChange?: () => void) {
        this.canvas = canvas;
        this.angles = angles;
        this.snap = snap;
        this.onChange = onChange;
        canvas.style.touchAction = "none";
        canvas.style.cursor = "grab";
        canvas.addEventListener("pointerdown", this.onPointerDown);
        canvas.addEventListener("pointermove", this.onPointerMove);
        canvas.addEventListener("pointerup", this.onPointerUp);
        canvas.addEventListener("pointercancel", this.onPointerUp);
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(canvas);
        this.resize();
    }

    destroy(): void {
        this.observer.disconnect();
        if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.canvas.removeEventListener("pointerdown", this.onPointerDown);
        this.canvas.removeEventListener("pointermove", this.onPointerMove);
        this.canvas.removeEventListener("pointerup", this.onPointerUp);
        this.canvas.removeEventListener("pointercancel", this.onPointerUp);
    }

    private geometry(): {cx: number; cy: number; radius: number} {
        const cx = this.width / 2;
        const cy = this.height / 2;
        const radius = Math.max(40, Math.min(this.width, this.height) * 0.36);
        return {cx, cy, radius};
    }

    private localPoint(ev: PointerEvent): {x: number; y: number} {
        const rect = this.canvas.getBoundingClientRect();
        return {x: ev.clientX - rect.left, y: ev.clientY - rect.top};
    }

    private nearestAngle(x: number, y: number): number {
        const {cx, cy, radius} = this.geometry();
        let best = -1;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < this.angles.length; i++) {
            const angle = this.angles[i]!;
            if (!Number.isFinite(angle.radians)) continue;
            const px = cx + Math.cos(angle.radians) * radius;
            const py = cy - Math.sin(angle.radians) * radius;
            const dist = Math.hypot(px - x, py - y);
            if (dist < bestDist) {
                bestDist = dist;
                best = i;
            }
        }
        return best;
    }

    private updateFromPointer(ev: PointerEvent): void {
        if (!this.angles.length) return;
        const {cx, cy} = this.geometry();
        const pt = this.localPoint(ev);
        const raw = Math.atan2(cy - pt.y, pt.x - cx);
        const angle = this.angles[this.activeIndex];
        if (!angle) return;
        angle.radians = snapLmathAngle(raw, this.snap);
        angle.error = undefined;
        this.draw();
        this.onChange?.();
    }

    private onPointerDown = (ev: PointerEvent): void => {
        if (!this.angles.length) return;
        ev.preventDefault();
        const pt = this.localPoint(ev);
        const {cx, cy, radius} = this.geometry();
        const nearest = this.nearestAngle(pt.x, pt.y);
        if (nearest >= 0) {
            this.activeIndex = nearest;
        } else {
            const distCenter = Math.hypot(pt.x - cx, pt.y - cy);
            if (Math.abs(distCenter - radius) > 42) return;
            const finite = this.angles.findIndex(a => Number.isFinite(a.radians));
            this.activeIndex = finite >= 0 ? finite : 0;
        }
        this.dragging = true;
        this.canvas.style.cursor = "grabbing";
        try {
            this.canvas.setPointerCapture(ev.pointerId);
        } catch { /* 部分环境不支持捕获 */ }
        this.updateFromPointer(ev);
    };

    private onPointerMove = (ev: PointerEvent): void => {
        if (!this.dragging) return;
        ev.preventDefault();
        this.updateFromPointer(ev);
    };

    private onPointerUp = (): void => {
        if (!this.dragging) return;
        this.dragging = false;
        this.canvas.style.cursor = "grab";
    };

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
        if (width <= 4 && this.retryTimer === null) {
            this.retryTimer = window.setTimeout(() => {
                this.retryTimer = null;
                if (this.canvas.isConnected) this.resize();
            }, 50);
        }
    }

    draw(): void {
        const ctx = this.canvas.getContext("2d");
        if (!ctx || !this.width || !this.height) return;
        const w = this.width;
        const h = this.height;
        ctx.clearRect(0, 0, w, h);
        const dark = document.documentElement.classList.contains("theme-dark");
        const grid = dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
        const axis = dark ? "rgba(255,255,255,0.38)" : "rgba(0,0,0,0.32)";
        const text = dark ? "rgba(255,255,255,0.62)" : "rgba(0,0,0,0.52)";
        const {cx, cy, radius} = this.geometry();
        this.radius = radius;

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

interface SolvedYBranch {
    branch: string;
    fn: MathFunction;
}

/**
 * 自动解出 y=f(x)：在样本点上把 F(x,y) 拟合为关于 y 的至多二次多项式，
 * 验证线性/二次恒等式后返回显式函数（圆、椭圆、抛物线的 ± 分支等）。
 * 仅依赖数值采样与 MathFunction2，不引入符号 CAS。
 */
function solveEquationForY(lhs: string, rhs: string): SolvedYBranch[] | null {
    const f = compileMathExpression2(`(${lhs})-(${rhs})`, ["x", "y"]);
    const samplesX = [-3.1, -1.3, -0.4, 0.7, 2.2];
    const verifyYs = [0.5, 2, -2];
    type Coeff = {a: number; b: number; c: number};
    const coeffAt = (x: number): Coeff | null => {
        const c = f({x, y: 0});
        const p1 = f({x, y: 1});
        const m1 = f({x, y: -1});
        if (![c, p1, m1].every(Number.isFinite)) return null;
        const a = (p1 + m1) / 2 - c;
        const b = (p1 - m1) / 2;
        for (const y of verifyYs) {
            const actual = f({x, y});
            const expected = a * y * y + b * y + c;
            if (!Number.isFinite(actual) || Math.abs(actual - expected) > 1e-5 * (1 + Math.abs(actual))) return null;
        }
        return {a, b, c};
    };
    const coeffs = samplesX.map(coeffAt);
    if (coeffs.some(c => !c)) return null;
    const cs = coeffs as Coeff[];
    const tol = 1e-6;
    const isLinear = cs.every(c => Math.abs(c.a) <= tol) && cs.some(c => Math.abs(c.b) > tol);
    const isQuadratic = cs.some(c => Math.abs(c.a) > tol);
    if (!isLinear && !isQuadratic) return null;
    if (isLinear) {
        return [{
            branch: "",
            fn: (x: number) => {
                const c = coeffAt(x);
                if (!c || Math.abs(c.b) < 1e-12) return NaN;
                return -c.c / c.b;
            },
        }];
    }
    const makeBranch = (sign: 1 | -1): MathFunction => (x: number) => {
        const c = coeffAt(x);
        if (!c) return NaN;
        if (Math.abs(c.a) > 1e-9) {
            const disc = c.b * c.b - 4 * c.a * c.c;
            if (disc < -1e-7) return NaN;
            return (-c.b + sign * Math.sqrt(Math.max(0, disc))) / (2 * c.a);
        }
        if (Math.abs(c.b) > 1e-9) return -c.c / c.b;
        return NaN;
    };
    return [
        {branch: "⁺", fn: makeBranch(1)},
        {branch: "⁻", fn: makeBranch(-1)},
    ];
}

function buildSpecs(
    lang: string,
    source: string,
    paramOverrides: Record<string, number> = {},
    settings: LmathRuntimeSettings = DEFAULT_LMATH_RUNTIME_SETTINGS,
): PlotSpec[] {
    const T = lmathText(settings.language);
    const extracted = extractParamDeclarations(source);
    const params: ParamDeclaration[] = extracted.params.map(param => ({
        name: param.name,
        value: Object.prototype.hasOwnProperty.call(paramOverrides, param.name) ? paramOverrides[param.name]! : param.value,
    }));
    const lines = extracted.lines
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    if (!lines.length) throw new Error("图块内容为空");
    const substitute = (text: string): string => applyParamsToText(text, params);
    if (lang === "_graph") {
        // 参数方程：x(t) / y(t) 各一行
        const xLine = lines.find((line) => /^x\s*\(\s*t\s*\)\s*=/i.test(line));
        const yLine = lines.find((line) => /^y\s*\(\s*t\s*\)\s*=/i.test(line));
        if (xLine && yLine) {
            const rawX = /^x\s*\(\s*t\s*\)\s*=\s*(.+)$/i.exec(xLine)![1]!.trim();
            const rawY = /^y\s*\(\s*t\s*\)\s*=\s*(.+)$/i.exec(yLine)![1]!.trim();
            const parsedX = parseDomainConstraint(rawX, "t");
            const xExpr = parsedX.expr;
            const yExpr = rawY;
            const fx = compileMathExpression(substitute(xExpr), "t");
            const fy = compileMathExpression(substitute(yExpr), "t");
            const tMinLine = lines.find((line) => /^t\s*min\s*[:=]/i.test(line));
            const tMaxLine = lines.find((line) => /^t\s*max\s*[:=]/i.test(line));
            const parseBound = (line: string | undefined, fallback: number): number => {
                if (!line) return fallback;
                const raw = substitute(line.replace(/^t\s*(?:min|max)\s*[:=]\s*/i, "").trim());
                const value = compileMathExpression(raw)(0);
                return Number.isFinite(value) ? value : fallback;
            };
            const domain = parsedX.domain;
            const baseTMin = domain && Number.isFinite(domain.min) ? domain.min : parseBound(tMinLine, 0);
            const baseTMax = domain && Number.isFinite(domain.max) ? domain.max : parseBound(tMaxLine, Math.PI * 2);
            return [{
                label: T.paramLabel(xExpr, yExpr, domain?.label),
                curve: (t) => [fx(t), fy(t)],
                tMin: baseTMin,
                tMax: baseTMax,
                color: COLORS[0]!,
            }];
        }
        // 极坐标：r = f(theta) / r(θ) = ...
        const rLine = lines.find((line) => /^r\s*(?:\(\s*(?:theta|θ)\s*\))?\s*=/i.test(line));
        if (rLine) {
            const rawR = rLine.replace(/^r\s*(?:\(\s*(?:theta|θ)\s*\))?\s*=\s*/i, "").trim();
            const parsedR = parseDomainConstraint(rawR, "theta");
            const rExpr = parsedR.expr;
            const fr = compileMathExpression(substitute(rExpr), "theta");
            const domain = parsedR.domain;
            return [{
                label: T.polarLabel(rExpr, domain?.label),
                curve: (theta) => {
                    if (domain && (theta < domain.min - 1e-9 || theta > domain.max + 1e-9)) return [NaN, NaN];
                    const r = fr(theta);
                    return [r * Math.cos(theta), r * Math.sin(theta)];
                },
                tMin: domain && Number.isFinite(domain.min) ? domain.min : 0,
                tMax: domain && Number.isFinite(domain.max) ? domain.max : Math.PI * 2,
                color: COLORS[0]!,
            }];
        }
        // 隐式方程：x^2 + y^2 = 4（排除 <= / >= / == / != 等比较符号）
        const first = substitute(lines[0]!);
        const explicitForm = /^(?:y|f\s*\(\s*x\s*\))\s*=\s*([\s\S]+)$/i.exec(first);
        const hasEquation = /(?<![<>!])=(?!=)/.test(first);
        const implicitForm = hasEquation && (!explicitForm || /\by\b/i.test(explicitForm[1]!));
        if (implicitForm) {
            const eq = first.indexOf("=");
            const lhs = first.slice(0, eq).trim();
            const rhs = first.slice(eq + 1).trim();
            if (!lhs || !rhs) throw new Error("隐式方程缺少等号左侧或右侧");
            if (!/[xy]/i.test(first)) throw new Error("隐式方程需要包含 x 或 y");
            if (settings.autoSolve) {
                const solved = solveEquationForY(lhs, rhs);
                if (solved) {
                    return solved.map((branch, index) => annotateSpec({
                        label: T.autoSolvedLabel(branch.branch, lines[0]!),
                        fn: branch.fn,
                        color: COLORS[index % COLORS.length]!,
                    }, settings.showNotablePoints, settings.language));
                }
            }
            const fn = compileMathExpression2(`(${lhs})-(${rhs})`, ["x", "y"]);
            return [{
                label: T.implicitLabel(lines[0]!),
                implicit: (x, y) => fn({x, y}),
                color: COLORS[0]!,
            }];
        }
        const parsed = parseDomainConstraint(lines[0]!, "x");
        const expr = extractExpression(parsed.expr);
        const fn = withDomain(compileMathExpression(substitute(expr)), parsed.domain);
        const isF = /^f\s*\(\s*x\s*\)/i.test(parsed.expr.trim());
        const baseLabel = `${isF ? "f(x)" : "y"} = ${expr}`;
        const spec: PlotSpec = {
            label: parsed.domain ? `${baseLabel}（${parsed.domain.label}）` : baseLabel,
            fn,
            domain: parsed.domain,
            color: COLORS[0]!,
        };
        return [annotateSpec(spec, settings.showNotablePoints, settings.language)];
    }
    if (lang === "_integral") {
        const joined = substitute(lines.join(" "));
        const parsed = parseIntegral(joined);
        const fn = compileMathExpression(parsed.expr, parsed.variable);
        const value = integrate(fn, parsed.a, parsed.b);
        const shown = Number.isFinite(value) ? formatNumber(value) : "数值积分失败";
        const antiderivative = integrateMathExpression(parsed.expr, parsed.variable);
        const prefix = antiderivative ? `F(${parsed.variable}) = ${antiderivative} · ` : "";
        return [{
            label: T.integralLabel(prefix, formatNumber(parsed.a), formatNumber(parsed.b), parsed.expr, parsed.variable, shown),
            fn,
            area: {a: parsed.a, b: parsed.b},
            color: COLORS[3]!,
        }];
    }
    if (lang === "_derivate") {
        const parsed = parseDomainConstraint(lines[0]!, "x");
        const expr = extractExpression(parsed.expr);
        const subExpr = substitute(expr);
        const symbolic = differentiateMathExpression(subExpr, "x");
        const spec: PlotSpec = {
            label: T.derivativeLabel(expr, symbolic),
            fn: withDomain(derivativeOf(compileMathExpression(subExpr)), parsed.domain),
            domain: parsed.domain,
            color: COLORS[1]!,
        };
        return [annotateSpec(spec, settings.showNotablePoints, settings.language)];
    }
    if (lang === "_system") {
        const equations: string[] = [];
        for (const raw of lines) {
            const cleaned = raw
                .replace(/\\begin\{cases\}/gi, "")
                .replace(/\\end\{cases\}/gi, "")
                .trim();
            for (const part of cleaned.split(/\\\\|\\cr/)) {
                const eq = part.replace(/&/g, "").trim().replace(/^,|,$/g, "").trim();
                if (eq) equations.push(eq);
            }
        }
        if (!equations.length) throw new Error("方程组内容为空");
        return equations.flatMap((rawEq, index): PlotSpec[] => {
            const eq = substitute(rawEq).trim();
            const explicit = /^(?:y|f\s*\(\s*x\s*\))\s*=\s*([\s\S]+)$/i.exec(eq);
            if (explicit) {
                const rhs = explicit[1]!.trim();
                const parsed = parseDomainConstraint(rhs, "x");
                return [{
                    label: rawEq,
                    fn: withDomain(compileMathExpression(parsed.expr), parsed.domain),
                    domain: parsed.domain,
                    color: COLORS[index % COLORS.length]!,
                }];
            }
            if (eq.includes("=")) {
                const at = eq.indexOf("=");
                const lhs = eq.slice(0, at).trim();
                const rhs = eq.slice(at + 1).trim();
                if (!lhs || !rhs) throw new Error(`方程组方程不完整：${rawEq}`);
                if (settings.autoSolve) {
                    const solved = solveEquationForY(lhs, rhs);
                    if (solved) {
                        return solved.map((branch, branchIndex) => ({
                            label: solved.length > 1 ? T.autoSolvedLabel(branch.branch, rawEq) : rawEq,
                            fn: branch.fn,
                            color: COLORS[(index + branchIndex) % COLORS.length]!,
                        }));
                    }
                }
                const fn = compileMathExpression2(`(${lhs})-(${rhs})`, ["x", "y"]);
                return [{
                    label: rawEq,
                    implicit: (x: number, y: number) => fn({x, y}),
                    color: COLORS[index % COLORS.length]!,
                }];
            }
            throw new Error(`无法识别的方程：${rawEq}`);
        });
    }
    return lines.map((line, index) => {
        const parsed = parseDomainConstraint(line, "x");
        const expr = extractExpression(parsed.expr);
        const spec: PlotSpec = {
            label: `y = ${expr}`,
            fn: withDomain(compileMathExpression(substitute(expr)), parsed.domain),
            domain: parsed.domain,
            color: COLORS[index % COLORS.length]!,
        };
        return annotateSpec(spec, settings.showNotablePoints, settings.language);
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
    private retryTimer: number | null = null;
    private readonly canvas: HTMLCanvasElement;
    private readonly hud: HTMLElement;
    private specs: PlotSpec[];
    private readonly autoFrame: boolean;

    constructor(canvas: HTMLCanvasElement, hud: HTMLElement, specs: PlotSpec[], autoFrame = true) {
        this.canvas = canvas;
        this.hud = hud;
        this.specs = specs;
        this.autoFrame = autoFrame;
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
        if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
        this.retryTimer = null;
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
        if (this.autoFrame && this.fitToBoundedSpecs()) {
            // fitToBoundedSpecs 已写入 cx/cy/scale
        }
        this.draw();
    }

    /** 自动取景：把视图收紧到显式函数/参数/极坐标曲线的有限取值包围盒内，四周留白并保留原点。 */
    private fitToBoundedSpecs(): boolean {
        let xMin = Number.POSITIVE_INFINITY;
        let xMax = Number.NEGATIVE_INFINITY;
        let yMin = Number.POSITIVE_INFINITY;
        let yMax = Number.NEGATIVE_INFINITY;
        let count = 0;
        const addPoint = (x: number, y: number): void => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            if (Math.abs(x) > 1e5 || Math.abs(y) > 1e5) return;
            xMin = Math.min(xMin, x);
            xMax = Math.max(xMax, x);
            yMin = Math.min(yMin, y);
            yMax = Math.max(yMax, y);
            count++;
        };
        for (const spec of this.specs) {
            if (spec.fn) {
                let lo = -10;
                let hi = 10;
                if (spec.domain && Number.isFinite(spec.domain.min) && Number.isFinite(spec.domain.max) && spec.domain.max > spec.domain.min) {
                    lo = spec.domain.min;
                    hi = spec.domain.max;
                } else if (spec.area) {
                    const left = Math.min(spec.area.a, spec.area.b);
                    const right = Math.max(spec.area.a, spec.area.b);
                    const pad = Math.max(1, (right - left) * 0.35);
                    lo = left - pad;
                    hi = right + pad;
                }
                const steps = 180;
                for (let i = 0; i <= steps; i++) {
                    const x = lo + (hi - lo) * i / steps;
                    addPoint(x, spec.fn(x));
                }
            }
            if (spec.curve) {
                const t0 = Number.isFinite(spec.tMin) ? spec.tMin! : 0;
                const t1 = Number.isFinite(spec.tMax) ? spec.tMax! : Math.PI * 2;
                const steps = 200;
                for (let i = 0; i <= steps; i++) {
                    const t = t0 + (t1 - t0) * i / steps;
                    const point = spec.curve(t);
                    if (point) addPoint(point[0], point[1]);
                }
            }
        }
        if (count < 2) return false;
        // 把原点纳入取景，保留坐标轴参考（当曲线范围不含原点时仍能看到原点）。
        addPoint(0, 0);
        let spanX = xMax - xMin;
        let spanY = yMax - yMin;
        if (!(spanX > 0) || !(spanY > 0)) return false;
        const padX = Math.max(0.5, spanX * 0.12);
        const padY = Math.max(0.5, spanY * 0.12);
        spanX += padX * 2;
        spanY += padY * 2;
        this.cx = (xMin + xMax) / 2;
        this.cy = (yMin + yMax) / 2;
        const fit = Math.min(this.width / spanX, this.height / spanY);
        if (!Number.isFinite(fit) || fit <= 0) return false;
        this.scale = Math.max(4, Math.min(1e5, fit));
        return true;
    }

    updateSpecs(specs: PlotSpec[]): void {
        this.specs = specs;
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
        } else if (this.retryTimer === null) {
            this.retryTimer = window.setTimeout(() => {
                this.retryTimer = null;
                if (this.canvas.isConnected) this.resize();
            }, 50);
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

        // 垂直渐近线
        for (const spec of this.specs) {
            if (!spec.asymptotes?.length) continue;
            ctx.save();
            ctx.setLineDash([5, 4]);
            ctx.strokeStyle = spec.color;
            ctx.globalAlpha = 0.5;
            ctx.lineWidth = 1.2;
            for (const x of spec.asymptotes) {
                const px = this.xToPx(x);
                if (!Number.isFinite(px) || px < -10 || px > w + 10) continue;
                ctx.beginPath();
                ctx.moveTo(px, 0);
                ctx.lineTo(px, h);
                ctx.stroke();
            }
            ctx.restore();
        }

        // 零点 / 极值 / 交点标记
        for (const spec of this.specs) {
            if (!spec.markers?.length) continue;
            for (const marker of spec.markers) {
                if (!Number.isFinite(marker.x) || !Number.isFinite(marker.y)) continue;
                const px = this.xToPx(marker.x);
                const py = this.yToPx(marker.y);
                if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
                const color = marker.color || spec.color;
                ctx.fillStyle = color;
                ctx.strokeStyle = dark ? "#1b1d21" : "#ffffff";
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.arc(px, py, marker.kind === "solution" ? 4.5 : 3.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
                if (marker.label) {
                    ctx.fillStyle = text;
                    ctx.font = "10px ui-monospace, SFMono-Regular, monospace";
                    ctx.textAlign = "left";
                    ctx.textBaseline = "middle";
                    ctx.fillText(marker.label, px + 6, py - 9);
                }
            }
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
    private retryTimer: number | null = null;

    constructor(canvas: HTMLCanvasElement, items: VectorItem[]) {
        this.canvas = canvas;
        this.items = items;
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(canvas);
        this.resize();
    }

    destroy(): void {
        this.observer.disconnect();
        if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
        this.retryTimer = null;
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
        if (width <= 4 && this.retryTimer === null) {
            this.retryTimer = window.setTimeout(() => {
                this.retryTimer = null;
                if (this.canvas.isConnected) this.resize();
            }, 50);
        }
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
    constructor(
        readonly lang: string,
        readonly source: string,
        readonly settings: LmathRuntimeSettings = DEFAULT_LMATH_RUNTIME_SETTINGS,
    ) {
        super();
    }

    eq(other: LmathWidget): boolean {
        return other.lang === this.lang && other.source === this.source
            && lmathSettingsSignature(other.settings) === lmathSettingsSignature(this.settings);
    }

    toDOM(): HTMLElement {
        if (this.lang === "_trig") return this.renderTrig();
        if (this.lang === "_vector") return this.renderVector();
        const T = lmathText(this.settings.language);
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath";
        wrap.contentEditable = "false";
        wrap.dataset.lmathLang = this.settings.language;
        wrap.dataset.lmathUnit = this.settings.angleUnit;
        wrap.dataset.lmathAutoFrame = this.settings.autoFrame ? "1" : "0";
        wrap.dataset.lmathNotable = this.settings.showNotablePoints ? "1" : "0";
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = this.lang === "_system" ? T.titleSystem : this.lang === "_derivate" ? T.titleDerivate : this.lang === "_integral" ? T.titleIntegral : T.titleGraph;
        head.appendChild(title);
        const hint = document.createElement("span");
        hint.className = "syfe-lmath__hint";
        hint.textContent = T.hintPlot;
        head.appendChild(hint);
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "syfe-lmath__reset";
        reset.textContent = T.reset;
        reset.addEventListener("mousedown", (e) => e.preventDefault());
        head.appendChild(reset);
        wrap.appendChild(head);

        const declarations = extractParamDeclarations(this.source).params;
        const paramState: Record<string, number> = {};
        for (const declaration of declarations) paramState[declaration.name] = declaration.value;
        let specs: PlotSpec[];
        try {
            specs = buildSpecs(this.lang, this.source, paramState, this.settings);
        } catch (e) {
            const error = document.createElement("div");
            error.className = "syfe-lmath__error";
            error.textContent = `${T.errorPrefix}${(e as Error)?.message || e}`;
            wrap.appendChild(error);
            return wrap;
        }
        if (this.lang === "_graph") {
            if (specs[0]?.implicit) title.textContent = T.titleImplicit;
            else if (specs[0]?.label.startsWith("r(")) title.textContent = T.titlePolar;
            else if (specs[0]?.curve) title.textContent = T.titleParam;
        }

        const stage = document.createElement("div");
        stage.className = "syfe-lmath__stage";
        const canvas = document.createElement("canvas");
        canvas.className = "syfe-lmath__canvas";
        stage.appendChild(canvas);
        const hud = document.createElement("div");
        hud.className = "syfe-lmath__hud";
        hud.textContent = T.hintPlot;
        stage.appendChild(hud);

        const legend = document.createElement("div");
        legend.className = "syfe-lmath__legend";
        const solutionsEl = document.createElement("div");
        solutionsEl.className = "syfe-lmath__solutions";
        solutionsEl.hidden = true;
        const paramsEl = document.createElement("div");
        paramsEl.className = "syfe-lmath__params";

        let plot: PlotRenderer | null = null;
        const renderLegend = () => {
            legend.innerHTML = specs.map((spec) =>
                `<span><i style="background:${spec.color}"></i>${escapeText(spec.label)}</span>`
            ).join("");
        };
        const refreshSolutions = () => {
            if (this.lang !== "_system") {
                solutionsEl.hidden = true;
                return;
            }
            const solutions = computeSystemSolutions(specs);
            if (solutions.length && specs[0]) {
                const baseMarkers = (specs[0]!.markers || []).filter(m => m.kind !== "solution");
                specs[0]!.markers = this.settings.showNotablePoints
                    ? [
                        ...baseMarkers,
                        ...solutions.map(solution => ({
                            x: solution.x,
                            y: solution.y,
                            label: `(${formatNumber(solution.x)}, ${formatNumber(solution.y)})`,
                            color: solution.colors[0],
                            kind: "solution" as const,
                        })),
                    ]
                    : baseMarkers;
            }
            const hasImplicit = specs.some(spec => spec.implicit);
            solutionsEl.hidden = false;
            if (solutions.length) {
                solutionsEl.innerHTML = `<span class="syfe-lmath__solutions-title">${escapeText(T.solutionsTitle(solutions.length))}</span>` +
                    solutions.map(solution => `<span>(${escapeText(formatNumber(solution.x))}, ${escapeText(formatNumber(solution.y))})</span>`).join("");
            } else {
                solutionsEl.innerHTML = `<span class="syfe-lmath__solutions-empty">${escapeText(hasImplicit ? T.solutionsEmptyImplicit : T.solutionsEmptyExplicit)}</span>`;
            }
        };
        renderLegend();
        refreshSolutions();

        const updateAfterParams = (failed?: string) => {
            if (failed) {
                hud.textContent = failed;
                return;
            }
            renderLegend();
            refreshSolutions();
            plot?.updateSpecs(specs);
        };
        if (declarations.length) {
            for (const declaration of declarations) {
                const row = document.createElement("label");
                row.className = "syfe-lmath__param";
                const name = document.createElement("span");
                name.textContent = `${declaration.name} = `;
                const input = document.createElement("input");
                input.type = "range";
                const base = declaration.value;
                const pad = Math.max(1, Math.abs(base) * 2 || 2);
                const min = base >= 0 ? Math.min(0, base - pad) : base - pad;
                const max = base >= 0 ? base + pad : Math.max(0, base + pad);
                input.min = String(min);
                input.max = String(max);
                input.step = String(Math.max(0.01, (max - min) / 200));
                input.value = String(base);
                const value = document.createElement("code");
                value.textContent = formatNumber(base);
                input.addEventListener("input", () => {
                    const next = Number(input.value);
                    if (!Number.isFinite(next)) return;
                    paramState[declaration.name] = next;
                    value.textContent = formatNumber(next);
                    try {
                        specs = buildSpecs(this.lang, this.source, paramState, this.settings);
                        updateAfterParams();
                    } catch (e) {
                        updateAfterParams(`${T.paramUpdateFailed}${(e as Error)?.message || e}`);
                    }
                });
                row.append(name, input, value);
                paramsEl.appendChild(row);
            }
            wrap.appendChild(paramsEl);
        }
        wrap.appendChild(stage);
        wrap.appendChild(legend);
        wrap.appendChild(solutionsEl);

        plot = new PlotRenderer(canvas, hud, specs, this.settings.autoFrame);
        (wrap as any).__syfePlot = plot;
        reset.addEventListener("click", () => plot?.reset());
        return wrap;
    }

    private renderVector(): HTMLElement {
        const T = lmathText(this.settings.language);
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath syfe-lmath--vector";
        wrap.contentEditable = "false";
        wrap.dataset.lmathLang = this.settings.language;
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = T.titleVector;
        head.appendChild(title);
        const hint = document.createElement("span");
        hint.className = "syfe-lmath__hint";
        hint.textContent = T.vectorHint;
        head.appendChild(hint);
        wrap.appendChild(head);

        const items = parseVectorItems(this.source);
        const cards = document.createElement("div");
        cards.className = "syfe-vector__cards";
        const kindName = {
            vector: T.vectorKindVector,
            point: T.vectorKindPoint,
            field: T.vectorKindField,
            expr: T.vectorKindExpr,
        } as const;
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
                ? T.vectorEmptyField
                : T.vectorEmptyNumeric;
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
            summary.textContent = `${T.vectorDot} ${formatNumber(dot)} · ${T.vectorNorm} ${formatNumber(magA)} / ${formatNumber(magB)} · ${T.vectorAngle} ${formatNumber(angle)}°`;
            wrap.appendChild(summary);
        }

        const renderer = new VectorRenderer(canvas, numeric);
        (wrap as any).__syfeVector = renderer;
        return wrap;
    }

    private renderTrig(): HTMLElement {
        const T = lmathText(this.settings.language);
        const wrap = document.createElement("div");
        wrap.className = "syfe-lmath syfe-lmath--trig";
        wrap.contentEditable = "false";
        wrap.dataset.lmathLang = this.settings.language;
        wrap.dataset.lmathUnit = this.settings.angleUnit;
        wrap.dataset.lmathSnap = this.settings.snapAngles ? "1" : "0";
        const head = document.createElement("div");
        head.className = "syfe-lmath__head";
        const title = document.createElement("span");
        title.className = "syfe-lmath__title";
        title.textContent = T.titleTrig;
        head.appendChild(title);
        const hint = document.createElement("span");
        hint.className = "syfe-lmath__hint";
        hint.textContent = `${T.trigHint} · ${T.trigDragHint}`;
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
        const renderLegend = () => {
            legend.innerHTML = "";
            for (const angle of angles) {
                const span = document.createElement("span");
                const dot = document.createElement("i");
                dot.style.background = angle.color;
                span.appendChild(dot);
                if (angle.error) {
                    span.append(T.trigError(angle.label, angle.error));
                } else {
                    const exact = exactUnitPoint(angle.radians);
                    const point = exact
                        ? `(${exact.x}, ${exact.y})`
                        : `(${formatNumber(Math.cos(angle.radians))}, ${formatNumber(Math.sin(angle.radians))})`;
                    span.append(T.trigValue(angle.label, formatLmathAngle(angle.radians, this.settings.angleUnit), point));
                }
                legend.appendChild(span);
            }
        };
        renderLegend();
        wrap.appendChild(legend);

        const renderer = new TrigRenderer(canvas, angles, this.settings.snapAngles, renderLegend);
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

export interface Cm6LmathOptions {
    getSettings?: () => LmathRuntimeSettings;
}

function buildDecorations(state: EditorState, opts: Cm6LmathOptions): DecorationSet {
    const settings = opts.getSettings?.() || DEFAULT_LMATH_RUNTIME_SETTINGS;
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new LmathWidget(block.lang, block.source, settings),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

class LmathRefreshListener {
    private readonly onRefresh: () => void;

    constructor(private readonly view: EditorView) {
        this.onRefresh = () => {
            try {
                this.view.dispatch({effects: [lmathRefreshEffect.of(null)]});
            } catch { /* 视图销毁中忽略 */ }
        };
        window.addEventListener(LMATH_REFRESH_EVENT, this.onRefresh);
    }

    destroy(): void {
        window.removeEventListener(LMATH_REFRESH_EVENT, this.onRefresh);
    }
}

export function cm6LmathPlots(opts: Cm6LmathOptions = {}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts),
        update: (value, tr) => tr.docChanged || tr.effects.some(e => e.is(lmathRefreshEffect))
            ? buildDecorations(tr.state, opts)
            : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    const listener = ViewPlugin.define(view => new LmathRefreshListener(view));
    return [field, listener];
}
