// 轻量 SVG 图表库：折线/面积/柱状/横向条/环形/饼图/雷达/迷你趋势/热力网格。
// 不引入第三方图表依赖，输出字符串，便于在规划器统计页、每日记录与今日概览中复用。

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface ChartPoint {
    label: string;
    value: number | null;
}

export interface LineChartOptions {
    width?: number;
    height?: number;
    color?: string;
    area?: boolean;
    smooth?: boolean;
    gradient?: boolean;
    unit?: string;
    goal?: number;
    goalLabel?: string;
    valueFormat?: (value: number) => string;
}

let chartUid = 0;
function nextChartId(prefix: string): string {
    chartUid = (chartUid + 1) % 1000000;
    return `${prefix}-${chartUid}`;
}

function fmtNumber(n: number, opts?: LineChartOptions): string {
    if (opts?.valueFormat) return opts.valueFormat(n);
    const rounded = Math.round(n * 10) / 10;
    return `${rounded}${opts?.unit || ""}`;
}

interface XYPoint {x: number; y: number}

/** 用 Catmull-Rom 转三次贝塞尔生成平滑折线路径（与 Momentum 面积图一致的手感）。 */
function smoothSvgPath(pts: XYPoint[]): string {
    if (!pts.length) return "";
    if (pts.length === 1) return `M ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    let d = `M ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[Math.max(0, i - 1)];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[Math.min(pts.length - 1, i + 2)];
        const c1x = p1.x + (p2.x - p0.x) / 6;
        const c1y = p1.y + (p2.y - p0.y) / 6;
        const c2x = p2.x - (p3.x - p1.x) / 6;
        const c2y = p2.y - (p3.y - p1.y) / 6;
        d += ` C ${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
    }
    return d;
}

export function lineChartSVG(points: ChartPoint[], opts: LineChartOptions = {}): string {
    const width = opts.width || 360;
    const height = opts.height || 140;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const vals = points.map(p => p.value).filter((v): v is number => v !== null && Number.isFinite(v));
    if (vals.length < 2) {
        return `<div class="syfe-chart-empty">至少需要 2 个数据点</div>`;
    }
    const padL = 34;
    const padR = 12;
    const padT = 12;
    const padB = 22;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    let min = Math.min(...vals);
    let max = Math.max(...vals);
    if (opts.goal !== undefined && Number.isFinite(opts.goal)) {
        min = Math.min(min, opts.goal);
        max = Math.max(max, opts.goal);
    }
    if (min === max) { min -= 1; max += 1; }
    const padSpan = (max - min) * 0.08;
    const yMin = min - padSpan;
    const yMax = max + padSpan;
    const span = yMax - yMin || 1;
    const y = (v: number) => padT + innerH - ((v - yMin) / span) * innerH;
    const x = (i: number) => padL + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
    const valid = points.map((p, i) => ({...p, i})).filter((p): p is ChartPoint & {i: number; value: number} => p.value !== null && Number.isFinite(p.value));
    const xy = valid.map(p => ({x: x(p.i), y: y(p.value)}));
    const line = xy.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const smooth = !!opts.smooth;
    const baseline = (padT + innerH).toFixed(1);
    const linePath = smooth ? smoothSvgPath(xy) : "";
    const area = smooth && xy.length
        ? `${linePath} L ${xy[xy.length - 1].x.toFixed(1)},${baseline} L ${xy[0].x.toFixed(1)},${baseline} Z`
        : xy.length
            ? `M ${xy[0].x.toFixed(1)},${baseline} ` + xy.map(p => `L ${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") + ` L ${xy[xy.length - 1].x.toFixed(1)},${baseline} Z`
            : "";
    const grid = [0, 0.5, 1].map(r => {
        const gy = padT + innerH * r;
        return `<line class="syfe-chart-grid" x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}"></line>`;
    }).join("");
    const dots = valid.map(p => `<circle class="syfe-chart-dot" cx="${x(p.i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"><title>${esc(p.label)} ${esc(fmtNumber(p.value, opts))}</title></circle>`).join("");
    const labels = points.length
        ? `<text class="syfe-chart-axis" x="${padL}" y="${height - 5}">${esc(points[0].label)}</text>
           <text class="syfe-chart-axis syfe-chart-axis--end" x="${width - padR}" y="${height - 5}" text-anchor="end">${esc(points[points.length - 1].label)}</text>`
        : "";
    const minLabel = `<text class="syfe-chart-axis" x="2" y="${(padT + innerH).toFixed(1)}">${esc(fmtNumber(min, opts))}</text>`;
    const maxLabel = `<text class="syfe-chart-axis" x="2" y="${(padT + 9).toFixed(1)}">${esc(fmtNumber(max, opts))}</text>`;
    const gradId = nextChartId("syfe-line-grad");
    const useGradient = !!opts.gradient;
    const areaFill = useGradient ? `url(#${gradId})` : color;
    const defs = useGradient ? `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${esc(color)}" stop-opacity="0.34"></stop><stop offset="60%" stop-color="${esc(color)}" stop-opacity="0.12"></stop><stop offset="100%" stop-color="${esc(color)}" stop-opacity="0.01"></stop></linearGradient></defs>` : "";
    const goalLine = opts.goal !== undefined && Number.isFinite(opts.goal)
        ? `<line class="syfe-chart-goal" x1="${padL}" y1="${y(opts.goal).toFixed(1)}" x2="${width - padR}" y2="${y(opts.goal).toFixed(1)}" stroke-dasharray="4 3" stroke="#e8590c" stroke-width="1.2" opacity="0.75"><title>${esc(opts.goalLabel || `目标 ${fmtNumber(opts.goal, opts)}`)}</title></line>`
        : "";
    const stroke = smooth
        ? `<path class="syfe-chart-line" d="${linePath}" fill="none" stroke="${esc(color)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path>`
        : `<polyline class="syfe-chart-line" points="${line}" fill="none" stroke="${esc(color)}" stroke-width="2"></polyline>`;
    return `<svg class="syfe-chart syfe-chart--line${smooth ? " syfe-chart--smooth" : ""}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">
        ${defs}${grid}${minLabel}${maxLabel}${goalLine}
        ${opts.area !== false ? `<path class="syfe-chart-area" d="${area}" fill="${esc(areaFill)}" ${useGradient ? "" : `opacity="0.14"`}></path>` : ""}
        ${stroke}
        ${dots}${labels}
    </svg>`;
}

export function areaChartSVG(points: ChartPoint[], opts: LineChartOptions = {}): string {
    return lineChartSVG(points, {smooth: true, gradient: true, area: true, ...opts});
}

export interface BarChartOptions {
    width?: number;
    height?: number;
    color?: string;
    unit?: string;
    negativeColor?: string;
    showValues?: boolean;
    valueFormat?: (value: number) => string;
    colorFor?: (point: ChartPoint, index: number) => string | undefined;
}

export function barChartSVG(points: ChartPoint[], opts: BarChartOptions = {}): string {
    const width = opts.width || 360;
    const height = opts.height || 150;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const vals = points.map(p => Number.isFinite(p.value as number) ? Number(p.value) : 0);
    const max = Math.max(0, ...vals);
    const min = Math.min(0, ...vals);
    const span = (max - min) || 1;
    const padL = 8;
    const padR = 8;
    const padT = opts.showValues ? 18 : 14;
    const padB = 22;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const gap = points.length > 16 ? 2 : 5;
    const bw = Math.max(3, (innerW - gap * Math.max(0, points.length - 1)) / Math.max(1, points.length));
    const zeroY = padT + innerH - ((0 - min) / span) * innerH;
    const scale = (v: number) => (Math.abs(v) / span) * innerH;
    const bars = points.map((p, i) => {
        const v = Number.isFinite(p.value as number) ? Number(p.value) : 0;
        const h = v !== 0 ? Math.max(2, scale(v)) : 0;
        const x = padL + i * (bw + gap);
        const y = v >= 0 ? zeroY - h : zeroY;
        const fill = opts.colorFor?.(p, i) || (v < 0 ? (opts.negativeColor || "#e03131") : color);
        const labelEvery = points.length > 14 ? Math.ceil(points.length / 7) : 1;
        const label = i % labelEvery === 0 ? `<text class="syfe-chart-axis" x="${(x + bw / 2).toFixed(1)}" y="${height - 5}" text-anchor="middle">${esc(p.label)}</text>` : "";
        const valueText = opts.valueFormat ? opts.valueFormat(v) : `${Math.round(v * 10) / 10}${opts.unit || ""}`;
        const valueLabel = opts.showValues
            ? `<text class="syfe-chart-value" x="${(x + bw / 2).toFixed(1)}" y="${(v >= 0 ? y - 4 : y + h + 11).toFixed(1)}" text-anchor="middle">${esc(valueText)}</text>`
            : "";
        return `<g><rect class="syfe-chart-bar${v < 0 ? " is-negative" : ""}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${esc(fill)}"><title>${esc(p.label)} ${esc(valueText)}</title></rect>${valueLabel}${label}</g>`;
    }).join("");
    const zeroLine = min < 0 ? `<line class="syfe-chart-zero" x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${width - padR}" y2="${zeroY.toFixed(1)}"></line>` : "";
    return `<svg class="syfe-chart syfe-chart--bar" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">
        <line class="syfe-chart-grid" x1="${padL}" y1="${padT + innerH}" x2="${width - padR}" y2="${padT + innerH}"></line>${zeroLine}${bars}</svg>`;
}

export interface MultiLineSeries {
    name: string;
    color: string;
    points: ChartPoint[];
    /** 单条序列是否填充面积（默认继承 opts.area） */
    area?: boolean;
}

export interface MultiLineOptions {
    width?: number;
    height?: number;
    area?: boolean;
    smooth?: boolean;
    unit?: string;
    showLegend?: boolean;
    valueFormat?: (value: number) => string;
}

/** 多条折线共享坐标轴（对齐 Momentum 的净值趋势：结余 / 收入 / 支出 / 储蓄多线）。 */
export function multiLineChartSVG(series: MultiLineSeries[], opts: MultiLineOptions = {}): string {
    const width = opts.width || 560;
    const height = opts.height || 160;
    const list = series.filter(s => s.points && s.points.length);
    if (!list.length) return `<div class="syfe-chart-empty">暂无数据</div>`;
    const allVals = list.flatMap(s => s.points.map(p => p.value)).filter((v): v is number => v !== null && Number.isFinite(v));
    if (!allVals.length) return `<div class="syfe-chart-empty">暂无数据</div>`;
    const padL = 38, padR = 12, padT = 12, padB = 22;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    let min = Math.min(...allVals), max = Math.max(...allVals);
    if (min === max) { min -= 1; max += 1; }
    const pad = (max - min) * 0.08;
    const yMin = min - pad, yMax = max + pad;
    const span = yMax - yMin || 1;
    const len = Math.max(...list.map(s => s.points.length));
    const x = (i: number) => padL + (len <= 1 ? innerW / 2 : (i / (len - 1)) * innerW);
    const y = (v: number) => padT + innerH - ((v - yMin) / span) * innerH;
    const grid = [0, 0.5, 1].map(r => {
        const gy = padT + innerH * r;
        return `<line class="syfe-chart-grid" x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}"></line>`;
    }).join("");
    const fmt = (n: number) => opts.valueFormat ? opts.valueFormat(n) : `${Math.round(n * 10) / 10}${opts.unit || ""}`;
    const paths = list.map(s => {
        const valid = s.points.map((p, i) => ({...p, i})).filter((p): p is ChartPoint & {i: number; value: number} => p.value !== null && Number.isFinite(p.value));
        const xy = valid.map(p => ({x: x(p.i), y: y(p.value)}));
        if (!xy.length) return "";
        const useArea = s.area !== undefined ? s.area : !!opts.area;
        const linePath = opts.smooth || useArea ? smoothSvgPath(xy) : "";
        const poly = xy.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        const stroke = opts.smooth || useArea
            ? `<path class="syfe-chart-line" d="${linePath}" fill="none" stroke="${esc(s.color)}" stroke-width="2" stroke-linecap="round"></path>`
            : `<polyline class="syfe-chart-line" points="${poly}" fill="none" stroke="${esc(s.color)}" stroke-width="2"></polyline>`;
        const baseY = (padT + innerH).toFixed(1);
        const lineD = linePath || `M ${xy[0].x.toFixed(1)},${baseY} ${xy.map(p => `L ${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}`;
        const areaD = linePath
            ? `${linePath} L ${xy[xy.length - 1].x.toFixed(1)},${baseY} L ${xy[0].x.toFixed(1)},${baseY} Z`
            : `${lineD} L ${xy[xy.length - 1].x.toFixed(1)},${baseY} Z`;
        const gradId = nextChartId("syfe-mline-grad");
        const area = useArea && xy.length
            ? `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${esc(s.color)}" stop-opacity="0.20"></stop><stop offset="100%" stop-color="${esc(s.color)}" stop-opacity="0.01"></stop></linearGradient></defs><path class="syfe-chart-area" d="${areaD}" fill="url(#${gradId})"></path>`
            : "";
        const dots = valid.map(p => `<circle class="syfe-chart-dot" cx="${x(p.i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="2.5" fill="${esc(s.color)}"><title>${esc(s.name)} · ${esc(p.label)} ${esc(fmt(p.value))}</title></circle>`).join("");
        return `${area}${stroke}${dots}`;
    }).join("");
    const labels = list[0].points.length
        ? `<text class="syfe-chart-axis" x="${padL}" y="${height - 5}">${esc(list[0].points[0].label)}</text>
           <text class="syfe-chart-axis" x="${width - padR}" y="${height - 5}" text-anchor="end">${esc(list[0].points[list[0].points.length - 1].label)}</text>`
        : "";
    const legend = (opts.showLegend !== false)
        ? `<div class="syfe-chart-legend">${list.map(s => `<span class="syfe-chart-legend__item"><i style="background:${esc(s.color)}"></i>${esc(s.name)}</span>`).join("")}</div>`
        : "";
    return `<div class="syfe-chart-multi">
        <svg class="syfe-chart syfe-chart--line" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">
            ${grid}<text class="syfe-chart-axis" x="2" y="${(padT + innerH).toFixed(1)}">${esc(fmt(min))}</text><text class="syfe-chart-axis" x="2" y="${(padT + 9).toFixed(1)}">${esc(fmt(max))}</text>${paths}${labels}
        </svg>${legend}</div>`;
}

export interface StackedBarSeries {
    name: string;
    color: string;
    values: number[];
}

/** 堆叠柱状图：用于多月收入/支出构成对比。 */
export function stackedBarChartSVG(labels: string[], series: StackedBarSeries[], opts: {width?: number; height?: number; showLegend?: boolean; unit?: string} = {}): string {
    const width = opts.width || 420;
    const height = opts.height || 160;
    const list = series.filter(s => s.values?.length);
    if (!list.length || !labels.length) return `<div class="syfe-chart-empty">暂无数据</div>`;
    const totals = labels.map((_, i) => list.reduce((sum, s) => sum + Math.max(0, Number(s.values[i]) || 0), 0));
    const max = Math.max(1, ...totals);
    const padL = 8, padR = 8, padT = 12, padB = 22;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const gap = labels.length > 12 ? 2 : 6;
    const bw = Math.max(4, (innerW - gap * Math.max(0, labels.length - 1)) / Math.max(1, labels.length));
    const labelEvery = labels.length > 12 ? Math.ceil(labels.length / 7) : 1;
    const groups = labels.map((label, i) => {
        let acc = 0;
        const x = padL + i * (bw + gap);
        const rects = list.map(s => {
            const v = Math.max(0, Number(s.values[i]) || 0);
            if (!v) return "";
            const h = (v / max) * innerH;
            const y = padT + innerH - acc - h;
            acc += h;
            return `<rect class="syfe-chart-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${esc(s.color)}"><title>${esc(label)} · ${esc(s.name)} ${esc(Math.round(v * 10) / 10)}${esc(opts.unit || "")}</title></rect>`;
        }).join("");
        const axis = i % labelEvery === 0 ? `<text class="syfe-chart-axis" x="${(x + bw / 2).toFixed(1)}" y="${height - 5}" text-anchor="middle">${esc(label)}</text>` : "";
        return `<g>${rects}${axis}</g>`;
    }).join("");
    const legend = opts.showLegend !== false ? `<div class="syfe-chart-legend">${list.map(s => `<span class="syfe-chart-legend__item"><i style="background:${esc(s.color)}"></i>${esc(s.name)}</span>`).join("")}</div>` : "";
    return `<div class="syfe-chart-stacked"><svg class="syfe-chart syfe-chart--bar" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img"><line class="syfe-chart-grid" x1="${padL}" y1="${padT + innerH}" x2="${width - padR}" y2="${padT + innerH}"></line>${groups}</svg>${legend}</div>`;
}

export interface HorizontalBarRow {
    label: string;
    value: number;
    color?: string;
    note?: string;
}

export function horizontalBarsSVG(rows: HorizontalBarRow[], opts: {max?: number; unit?: string} = {}): string {
    if (!rows.length) return `<div class="syfe-chart-empty">暂无数据</div>`;
    const max = Math.max(1, opts.max || 0, ...rows.map(r => r.value));
    const colors = ["var(--b3-theme-primary, #4c8bff)", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599", "#e8590c"];
    return `<div class="syfe-chart__hbars">${rows.map((r, i) => {
        const width = Math.max(0, Math.min(100, (r.value / max) * 100));
        const color = r.color || colors[i % colors.length];
        return `<div class="syfe-chart__hbar">
            <span class="syfe-chart__hbarlabel" title="${esc(r.label)}">${esc(r.label)}</span>
            <span class="syfe-chart__hbartrack"><span class="syfe-chart__hbarfill" style="width:${width.toFixed(1)}%;background:${esc(color)}"></span></span>
            <span class="syfe-chart__hbarval">${esc(r.note ?? `${Math.round(r.value * 10) / 10}${opts.unit || ""}`)}</span>
        </div>`;
    }).join("")}</div>`;
}

export interface DonutSegment {
    label: string;
    value: number;
    color?: string;
}

export function donutChartSVG(segments: DonutSegment[], opts: {size?: number; thickness?: number; centerLabel?: string; centerSub?: string; pie?: boolean} = {}): string {
    const size = opts.size || 132;
    const thickness = opts.pie ? size / 2 : (opts.thickness || 18);
    const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
    const r = (size - thickness) / 2;
    const cx = size / 2;
    const cy = size / 2;
    const colors = ["var(--b3-theme-primary, #4c8bff)", "#2f9e44", "#f08c00", "#e03131", "#9c36b5", "#0c8599", "#868e96"];
    if (total <= 0) {
        return `<div class="syfe-chart-donutwrap"><svg class="syfe-chart syfe-chart--donut" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--b3-border-color)" stroke-width="${thickness}"></circle></svg><div class="syfe-chart-donutcenter"><b>—</b></div></div>`;
    }
    let acc = 0;
    const circ = 2 * Math.PI * r;
    const arcs = segments.filter(s => s.value > 0).map((seg, i) => {
        const frac = seg.value / total;
        const dash = Math.max(0, frac * circ);
        const offset = -acc * circ;
        acc += frac;
        const color = seg.color || colors[i % colors.length];
        return `<circle class="syfe-chart-donutseg" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${esc(color)}" stroke-width="${thickness}" stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"><title>${esc(seg.label)} ${esc(Math.round(seg.value * 10) / 10)} (${Math.round(frac * 100)}%)</title></circle>`;
    }).join("");
    const center = opts.centerLabel !== undefined
        ? `<div class="syfe-chart-donutcenter"><b>${esc(opts.centerLabel)}</b>${opts.centerSub ? `<span>${esc(opts.centerSub)}</span>` : ""}</div>`
        : "";
    return `<div class="syfe-chart-donutwrap"><svg class="syfe-chart syfe-chart--donut" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${arcs}</svg>${center}</div>`;
}

export function donutLegendHTML(segments: DonutSegment[]): string {
    const colors = ["var(--b3-theme-primary, #4c8bff)", "#2f9e44", "#f08c00", "#e03131", "#9c36b5", "#0c8599", "#868e96"];
    const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0) || 1;
    return `<div class="syfe-chart__legend">${segments.map((s, i) => `<span class="syfe-chart__legenditem"><i style="background:${esc(s.color || colors[i % colors.length])}"></i>${esc(s.label)} ${Math.round((s.value / total) * 100)}%</span>`).join("")}</div>`;
}

export interface RadarAxis {
    label: string;
    /** 0..1 */
    value: number;
}

export function radarChartSVG(axes: RadarAxis[], opts: {size?: number; color?: string} = {}): string {
    const size = opts.size || 210;
    const n = Math.max(3, axes.length);
    const cx = size / 2;
    const cy = size / 2 + 4;
    const radius = size * 0.34;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const angle = (i: number) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
    const pt = (i: number, ratio: number) => {
        const a = angle(i);
        return [cx + Math.cos(a) * radius * ratio, cy + Math.sin(a) * radius * ratio];
    };
    const rings = [0.25, 0.5, 0.75, 1].map(r => `<polygon class="syfe-chart-radarring" points="${Array.from({length: n}, (_, i) => pt(i, r).map(v => v.toFixed(1)).join(",")).join(" ")}" fill="none"></polygon>`).join("");
    const spokes = Array.from({length: n}, (_, i) => {
        const [x, y] = pt(i, 1);
        return `<line class="syfe-chart-grid" x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"></line>`;
    }).join("");
    const values = axes.length
        ? axes.map((ax, i) => pt(i, Math.max(0, Math.min(1, ax.value || 0))).map(v => v.toFixed(1)).join(",")).join(" ")
        : "";
    const polygon = axes.length ? `<polygon class="syfe-chart-radarpoly" points="${values}" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="2"></polygon>` : "";
    const dots = axes.map((ax, i) => {
        const [x, y] = pt(i, Math.max(0, Math.min(1, ax.value || 0)));
        return `<circle class="syfe-chart-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3"><title>${esc(ax.label)} ${Math.round(ax.value * 100)}%</title></circle>`;
    }).join("");
    const labels = axes.map((ax, i) => {
        const a = angle(i);
        const lx = cx + Math.cos(a) * (radius + 22);
        const ly = cy + Math.sin(a) * (radius + 18);
        const anchor = Math.abs(Math.cos(a)) < 0.25 ? "middle" : Math.cos(a) > 0 ? "start" : "end";
        return `<text class="syfe-chart-radarlabel" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}">${esc(ax.label)}</text>`;
    }).join("");
    return `<svg class="syfe-chart syfe-chart--radar" viewBox="0 0 ${size} ${size + 8}" width="${size}" height="${size + 8}" role="img">${rings}${spokes}${polygon}${dots}${labels}</svg>`;
}

export function sparklineSVG(values: number[], opts: {width?: number; height?: number; color?: string} = {}): string {
    const width = opts.width || 110;
    const height = opts.height || 30;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const nums = values.filter(v => Number.isFinite(v));
    if (nums.length < 2) return `<svg class="syfe-chart syfe-chart--spark" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"></svg>`;
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const span = max - min || 1;
    const pts = nums.map((v, i) => `${((i / (nums.length - 1)) * (width - 4) + 2).toFixed(1)},${(height - 4 - ((v - min) / span) * (height - 8)).toFixed(1)}`).join(" ");
    return `<svg class="syfe-chart syfe-chart--spark" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.8"></polyline></svg>`;
}

export interface HeatCell {
    label: string;
    value: number;
}

export function heatmapGridHTML(cells: HeatCell[], opts: {color?: string; columns?: number; max?: number} = {}): string {
    const max = Math.max(1, opts.max || 0, ...cells.map(c => c.value));
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    return `<div class="syfe-chart__heat" style="grid-template-columns:repeat(${opts.columns || 12}, 1fr)">${cells.map(c => {
        const ratio = Math.max(0, Math.min(1, c.value / max));
        const bg = c.value > 0
            ? `color-mix(in srgb, ${color} ${Math.round(18 + ratio * 82)}%, transparent)`
            : "var(--b3-theme-surface-lighter, rgba(128,128,128,0.08))";
        return `<span class="syfe-chart__heatcell" style="background:${bg}" title="${esc(c.label)}：${esc(Math.round(c.value * 10) / 10)}">${esc(c.value > 0 ? Math.round(c.value) : "")}</span>`;
    }).join("")}</div>`;
}

export interface ScatterPoint {
    x: number;
    y: number;
    label?: string;
}

export function scatterChartSVG(points: ScatterPoint[], opts: {width?: number; height?: number; color?: string; xLabel?: string; yLabel?: string; radius?: number} = {}): string {
    const width = opts.width || 320;
    const height = opts.height || 180;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const valid = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (valid.length < 2) return `<div class="syfe-chart-empty">至少需要 2 个数据点</div>`;
    const padL = 34;
    const padR = 12;
    const padT = 12;
    const padB = 26;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const xs = valid.map(p => p.x);
    const ys = valid.map(p => p.y);
    let minX = Math.min(...xs);
    let maxX = Math.max(...xs);
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);
    if (maxX - minX < 1e-9) { minX -= 1; maxX += 1; }
    if (maxY - minY < 1e-9) { minY -= 1; maxY += 1; }
    const px = (x: number) => padL + ((x - minX) / (maxX - minX)) * innerW;
    const py = (y: number) => padT + innerH - ((y - minY) / (maxY - minY)) * innerH;
    const r = opts.radius || 3.5;
    const dots = valid.map((p, i) => `<circle class="syfe-chart-dot" cx="${px(p.x).toFixed(1)}" cy="${py(p.y).toFixed(1)}" r="${r}"><title>${esc(p.label || `#${i + 1}`)} (${esc(Math.round(p.x * 10) / 10)}, ${esc(Math.round(p.y * 10) / 10)})</title></circle>`).join("");
    const grid = [0, 0.5, 1].map(ratio => {
        const gy = padT + innerH * ratio;
        const gx = padL + innerW * ratio;
        return `<line class="syfe-chart-grid" x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}"></line><line class="syfe-chart-grid" x1="${gx.toFixed(1)}" y1="${padT}" x2="${gx.toFixed(1)}" y2="${padT + innerH}"></line>`;
    }).join("");
    const axisText = `<text class="syfe-chart-axis" x="2" y="${(padT + 9).toFixed(1)}">${esc(Math.round(maxY * 10) / 10)}</text>
        <text class="syfe-chart-axis" x="2" y="${(padT + innerH).toFixed(1)}">${esc(Math.round(minY * 10) / 10)}</text>
        <text class="syfe-chart-axis" x="${padL}" y="${height - 4}">${esc(opts.xLabel || `${Math.round(minX * 10) / 10}`)}</text>
        <text class="syfe-chart-axis syfe-chart-axis--end" x="${width - padR}" y="${height - 4}">${esc(opts.xLabel ? `${Math.round(maxX * 10) / 10}` : `${Math.round(maxX * 10) / 10}`)}</text>`;
    return `<svg class="syfe-chart syfe-chart--scatter" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">${grid}${dots}${axisText}</svg>`;
}

export interface TreemapItem {
    label: string;
    value: number;
    color?: string;
}

function treemapLayout(items: Array<{label: string; value: number; color?: string}>, x: number, y: number, w: number, h: number, out: Array<{label: string; value: number; color?: string; x: number; y: number; w: number; h: number}>): void {
    if (!items.length) return;
    if (items.length === 1) {
        out.push({...items[0], x, y, w, h});
        return;
    }
    const total = items.reduce((s, it) => s + it.value, 0) || 1;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < items.length - 1; i++) {
        acc += items[i].value;
        if (acc >= total / 2) { split = i + 1; break; }
    }
    const leftItems = items.slice(0, split);
    const rightItems = items.slice(split);
    const leftSum = leftItems.reduce((s, it) => s + it.value, 0);
    const ratio = Math.max(0.05, Math.min(0.95, leftSum / total));
    if (w >= h) {
        treemapLayout(leftItems, x, y, w * ratio, h, out);
        treemapLayout(rightItems, x + w * ratio, y, w * (1 - ratio), h, out);
    } else {
        treemapLayout(leftItems, x, y, w, h * ratio, out);
        treemapLayout(rightItems, x, y + h * ratio, w, h * (1 - ratio), out);
    }
}

export function treemapHTML(items: TreemapItem[], opts: {height?: number; colors?: string[]} = {}): string {
    const list = items.filter(it => Number.isFinite(it.value) && it.value > 0).sort((a, b) => b.value - a.value);
    if (!list.length) return `<div class="syfe-chart-empty">暂无数据</div>`;
    const colors = opts.colors || ["var(--b3-theme-primary, #4c8bff)", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599", "#e8590c", "#868e96"];
    const height = opts.height || 160;
    const total = list.reduce((s, it) => s + it.value, 0) || 1;
    const out: Array<{label: string; value: number; color?: string; x: number; y: number; w: number; h: number}> = [];
    treemapLayout(list, 0, 0, 100, 100, out);
    return `<div class="syfe-chart__treemap" style="height:${height}px">${out.map((it, i) => {
        const color = it.color || colors[i % colors.length];
        const pct = Math.round((it.value / total) * 100);
        return `<div class="syfe-chart__treemapitem" style="left:${it.x.toFixed(2)}%;top:${it.y.toFixed(2)}%;width:${it.w.toFixed(2)}%;height:${it.h.toFixed(2)}%;background:${esc(color)}" title="${esc(it.label)}：${esc(Math.round(it.value * 10) / 10)} (${pct}%)">
            <b>${esc(it.label)}</b><span>${pct}%</span>
        </div>`;
    }).join("")}</div>`;
}

export function ringProgressSVG(value: number, opts: {size?: number; thickness?: number; max?: number; color?: string; label?: string; sub?: string} = {}): string {
    const size = opts.size || 120;
    const thickness = opts.thickness || 10;
    const max = opts.max || 1;
    const ratio = Math.max(0, Math.min(1, max > 0 ? value / max : 0));
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const r = (size - thickness) / 2;
    const cx = size / 2;
    const cy = size / 2;
    const circ = 2 * Math.PI * r;
    const dash = ratio * circ;
    const label = opts.label ?? `${Math.round(ratio * 100)}%`;
    return `<div class="syfe-chart__ring" style="width:${size}px;height:${size}px">
        <svg class="syfe-chart syfe-chart--ring" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img">
            <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--b3-border-color)" stroke-width="${thickness}"></circle>
            <circle class="syfe-chart__ringbar" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${esc(color)}" stroke-width="${thickness}" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"></circle>
        </svg>
        <div class="syfe-chart__ringcenter"><b>${esc(label)}</b>${opts.sub ? `<span>${esc(opts.sub)}</span>` : ""}</div>
    </div>`;
}

export function clockProgressSVG(hours: number, minutes = 0, opts: {size?: number; color?: string; label?: string; sub?: string} = {}): string {
    const size = opts.size || 120;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const h = ((Number(hours) || 0) % 24 + 24) % 24;
    const m = ((Number(minutes) || 0) % 60 + 60) % 60;
    const totalMin = h * 60 + m;
    const ratio = Math.max(0, Math.min(1, totalMin / 1440));
    const r = size / 2 - 8;
    const cx = size / 2;
    const cy = size / 2;
    const circ = 2 * Math.PI * r;
    const dash = ratio * circ;
    const ticks = Array.from({length: 24}, (_, i) => {
        const a = (i / 24) * 2 * Math.PI - Math.PI / 2;
        const inner = r - (i % 6 === 0 ? 7 : 4);
        const x1 = cx + Math.cos(a) * inner;
        const y1 = cy + Math.sin(a) * inner;
        const x2 = cx + Math.cos(a) * r;
        const y2 = cy + Math.sin(a) * r;
        return `<line class="syfe-chart-grid" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"></line>`;
    }).join("");
    const label = opts.label ?? `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.floor(m)).padStart(2, "0")}`;
    const handAngle = (totalMin / 1440) * 2 * Math.PI - Math.PI / 2;
    const hx = cx + Math.cos(handAngle) * (r - 12);
    const hy = cy + Math.sin(handAngle) * (r - 12);
    return `<div class="syfe-chart__ring" style="width:${size}px;height:${size}px">
        <svg class="syfe-chart syfe-chart--clock" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img">
            ${ticks}
            <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--b3-border-color)" stroke-width="5"></circle>
            <circle class="syfe-chart__clockbar" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${esc(color)}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"></circle>
            <line x1="${cx}" y1="${cy}" x2="${hx.toFixed(1)}" y2="${hy.toFixed(1)}" stroke="${esc(color)}" stroke-width="2" stroke-linecap="round"></line>
            <circle cx="${cx}" cy="${cy}" r="3" fill="${esc(color)}"></circle>
        </svg>
        <div class="syfe-chart__ringcenter"><b>${esc(label)}</b>${opts.sub ? `<span>${esc(opts.sub)}</span>` : ""}</div>
    </div>`;
}