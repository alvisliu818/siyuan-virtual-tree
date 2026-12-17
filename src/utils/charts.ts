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
    unit?: string;
    valueFormat?: (value: number) => string;
}

function fmtNumber(n: number, opts?: LineChartOptions): string {
    if (opts?.valueFormat) return opts.valueFormat(n);
    const rounded = Math.round(n * 10) / 10;
    return `${rounded}${opts?.unit || ""}`;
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
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const y = (v: number) => padT + innerH - ((v - min) / span) * innerH;
    const x = (i: number) => padL + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
    const valid = points.map((p, i) => ({...p, i})).filter((p): p is ChartPoint & {i: number; value: number} => p.value !== null && Number.isFinite(p.value));
    const line = valid.map(p => `${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
    const area = valid.length
        ? `M ${x(valid[0].i).toFixed(1)},${(padT + innerH).toFixed(1)} ` + valid.map(p => `L ${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ") + ` L ${x(valid[valid.length - 1].i).toFixed(1)},${(padT + innerH).toFixed(1)} Z`
        : "";
    const grid = [0, 0.5, 1].map(r => {
        const gy = padT + innerH * r;
        return `<line class="syfe-chart-grid" x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}"></line>`;
    }).join("");
    const dots = valid.map(p => `<circle class="syfe-chart-dot" cx="${x(p.i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"><title>${esc(p.label)} ${esc(fmtNumber(p.value, opts))}</title></circle>`).join("");
    const labels = points.length
        ? `<text class="syfe-chart-axis" x="${padL}" y="${height - 5}">${esc(points[0].label)}</text>
           <text class="syfe-chart-axis syfe-chart-axis--end" x="${width - padR}" y="${height - 5}">${esc(points[points.length - 1].label)}</text>`
        : "";
    const minLabel = `<text class="syfe-chart-axis" x="2" y="${(padT + innerH).toFixed(1)}">${esc(fmtNumber(min, opts))}</text>`;
    const maxLabel = `<text class="syfe-chart-axis" x="2" y="${(padT + 9).toFixed(1)}">${esc(fmtNumber(max, opts))}</text>`;
    return `<svg class="syfe-chart syfe-chart--line" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">
        ${grid}${minLabel}${maxLabel}
        ${opts.area !== false ? `<path class="syfe-chart-area" d="${area}" fill="${color}" opacity="0.14"></path>` : ""}
        <polyline class="syfe-chart-line" points="${line}" fill="none" stroke="${color}" stroke-width="2"></polyline>
        ${dots}${labels}
    </svg>`;
}

export interface BarChartOptions {
    width?: number;
    height?: number;
    color?: string;
    unit?: string;
    colorFor?: (point: ChartPoint, index: number) => string | undefined;
}

export function barChartSVG(points: ChartPoint[], opts: BarChartOptions = {}): string {
    const width = opts.width || 360;
    const height = opts.height || 150;
    const color = opts.color || "var(--b3-theme-primary, #4c8bff)";
    const max = Math.max(1, ...points.map(p => p.value || 0));
    const padL = 8;
    const padR = 8;
    const padT = 14;
    const padB = 22;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const gap = points.length > 16 ? 2 : 5;
    const bw = Math.max(3, (innerW - gap * Math.max(0, points.length - 1)) / Math.max(1, points.length));
    const bars = points.map((p, i) => {
        const v = Math.max(0, p.value || 0);
        const h = v > 0 ? Math.max(2, (v / max) * innerH) : 0;
        const x = padL + i * (bw + gap);
        const y = padT + innerH - h;
        const fill = opts.colorFor?.(p, i) || color;
        const labelEvery = points.length > 14 ? Math.ceil(points.length / 7) : 1;
        const label = i % labelEvery === 0 ? `<text class="syfe-chart-axis" x="${(x + bw / 2).toFixed(1)}" y="${height - 5}" text-anchor="middle">${esc(p.label)}</text>` : "";
        return `<g><rect class="syfe-chart-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${esc(fill)}"><title>${esc(p.label)} ${esc(Math.round(v * 10) / 10)}${esc(opts.unit || "")}</title></rect>${label}</g>`;
    }).join("");
    return `<svg class="syfe-chart syfe-chart--bar" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">
        <line class="syfe-chart-grid" x1="${padL}" y1="${padT + innerH}" x2="${width - padR}" y2="${padT + innerH}"></line>${bars}</svg>`;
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