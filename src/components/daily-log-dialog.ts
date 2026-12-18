// 每日记录对话框(Obsidian momentum 的轻量版)。
//
// 一天一条,四个数字都可选:体重 / 运动分钟 / 学习分钟 / 支出。
// 上面是当天表单,下面是最近 N 天的汇总与明细;点明细行会把那天载回表单改。
// 统计全部来自 utils/daily-log.ts 的纯函数,这里只负责渲染。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    deleteDailyLog,
    listDailyLogs,
    saveDailyLog,
    summarizeLogs,
    dailyLogStreak,
    todayKeyOf,
    addDaysOf,
    CHECKIN_QUESTIONS,
    checkinOption,
    type DailyLogEntry,
    type CheckinKey,
} from "../utils/daily-log";
import {
    areaChartSVG,
    barChartSVG,
    clockProgressSVG,
    donutChartSVG,
    donutLegendHTML,
    heatmapGridHTML,
    horizontalBarsSVG,
    lineChartSVG,
    radarChartSVG,
    ringProgressSVG,
    scatterChartSVG,
    sparklineSVG,
    treemapHTML,
} from "../utils/charts";

const RANGE_OPTIONS = [7, 14, 30] as const;

type ChartMetric = "weight" | "exerciseMin" | "studyMin" | "expense" | "sleepHours" | "waterMl";
type ChartView = ChartMetric | "all";

const CHART_METRICS: Array<{key: ChartMetric; label: string; unit: string}> = [
    {key: "weight", label: "体重", unit: "kg"},
    {key: "exerciseMin", label: "运动", unit: "分钟"},
    {key: "studyMin", label: "学习", unit: "分钟"},
    {key: "expense", label: "支出", unit: "元"},
    {key: "sleepHours", label: "睡眠", unit: "小时"},
    {key: "waterMl", label: "饮水", unit: "ml"},
];

interface SeriesCell {
    date: string;
    weight: number | null;
    exerciseMin: number;
    studyMin: number;
    expense: number;
    sleepHours: number | null;
    waterMl: number;
}

function metricValue(cell: SeriesCell, metric: ChartMetric): number | null {
    switch (metric) {
        case "weight": return cell.weight;
        case "exerciseMin": return cell.exerciseMin;
        case "studyMin": return cell.studyMin;
        case "expense": return cell.expense;
        case "sleepHours": return cell.sleepHours;
        case "waterMl": return cell.waterMl;
    }
}

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmt(n: number | null | undefined, suffix = ""): string {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    return `${n}${suffix}`;
}

function pointText(n: number, metric: ChartMetric): string {
    return metric === "weight" || metric === "sleepHours" ? String(Math.round(n * 10) / 10) : String(Math.round(n));
}

type ChartStyle = "line" | "area" | "bar" | "hbar" | "donut" | "ring" | "clock" | "radar" | "scatter" | "treemap" | "heatmap" | "sparkline";

const CHART_STYLE_LABELS: Array<{key: ChartStyle; label: string}> = [
    {key: "line", label: "折线"},
    {key: "area", label: "面积"},
    {key: "bar", label: "柱状"},
    {key: "hbar", label: "横向条"},
    {key: "donut", label: "环形"},
    {key: "ring", label: "进度环"},
    {key: "clock", label: "时钟"},
    {key: "radar", label: "雷达"},
    {key: "scatter", label: "散点"},
    {key: "treemap", label: "矩形树图"},
    {key: "heatmap", label: "热力"},
    {key: "sparkline", label: "迷你线"},
];

const CHART_PALETTE = ["var(--b3-theme-primary, #4c8bff)", "#2f9e44", "#f08c00", "#e03131", "#9c36b5", "#0c8599", "#868e96", "#5c7cfa"];

function metricTrend(
    series: SeriesCell[],
    metric: ChartMetric,
    width = 680,
    height = 150,
    style: ChartStyle = "line",
): string {
    const meta = CHART_METRICS.find(m => m.key === metric) || CHART_METRICS[0];
    const points = series
        .map((cell, i) => ({i, date: cell.date, value: metricValue(cell, metric)}))
        .filter((p): p is {i: number; date: string; value: number} =>
            p.value !== null && (metric === "weight" || metric === "sleepHours" || p.value > 0));
    const allowSingle = style === "donut" || style === "ring" || style === "clock" || style === "treemap" || style === "heatmap";
    if (points.length < (allowSingle ? 1 : 2)) {
        return `<div class="syfe-dlog__chart-cell"><div class="syfe-dlog__chart-head"><span>${meta.label}趋势</span></div><div class="syfe-dlog__chart-empty">再记录 ${allowSingle ? 0 : 1} 次${meta.label}，就能看到趋势。</div></div>`;
    }
    const values = points.map(p => p.value);
    const min = metric === "weight" || metric === "sleepHours" ? Math.min(...values) : 0;
    const max = Math.max(...values);
    const latest = values[values.length - 1];
    const color = "var(--b3-theme-primary, #4c8bff)";
    const chartPoints = series.map(cell => ({
        label: cell.date.slice(5),
        value: metricValue(cell, metric),
    }));
    const validChartPoints = points.map(p => ({label: p.date.slice(5), value: p.value}));
    const chartWidth = Math.max(260, width);
    const chartHeight = Math.max(110, Math.min(220, height));
    const recent = validChartPoints.slice(-8);
    let body = "";
    if (style === "bar") {
        body = barChartSVG(chartPoints, {width: chartWidth, height: chartHeight, color, unit: ` ${meta.unit}`, showValues: validChartPoints.length <= 12});
    } else if (style === "area") {
        body = areaChartSVG(chartPoints, {width: chartWidth, height: chartHeight, color, unit: ` ${meta.unit}`});
    } else if (style === "line") {
        body = lineChartSVG(chartPoints, {width: chartWidth, height: chartHeight, color, area: false, unit: ` ${meta.unit}`});
    } else if (style === "hbar") {
        body = horizontalBarsSVG(recent.slice(-10).map((p, i) => ({label: p.label, value: p.value, color: CHART_PALETTE[i % CHART_PALETTE.length]})), {unit: ` ${meta.unit}`});
    } else if (style === "donut") {
        const segs = recent.map((p, i) => ({label: p.label, value: p.value, color: CHART_PALETTE[i % CHART_PALETTE.length]}));
        body = `<div class="syfe-dlog__chart-pair">${donutChartSVG(segs, {size: 132, thickness: 18, centerLabel: pointText(latest, metric), centerSub: meta.unit})}${donutLegendHTML(segs)}</div>`;
    } else if (style === "ring") {
        body = ringProgressSVG(latest, {size: 132, thickness: 11, max: Math.max(1, max), color, label: pointText(latest, metric), sub: meta.unit});
    } else if (style === "clock") {
        let h = 0, m = 0;
        if (metric === "exerciseMin" || metric === "studyMin") { h = Math.floor(latest / 60); m = Math.round(latest % 60); }
        else if (metric === "sleepHours") { h = Math.floor(latest); m = Math.round((latest - h) * 60); }
        else { const frac = Math.max(0, Math.min(1, latest / Math.max(1, max))); const mins = Math.round(frac * 1440); h = Math.floor(mins / 60); m = mins % 60; }
        body = clockProgressSVG(h, m, {size: 132, color, label: `${pointText(latest, metric)} ${meta.unit}`, sub: metric === "exerciseMin" || metric === "studyMin" || metric === "sleepHours" ? "时长" : "占最大值比例"});
    } else if (style === "radar") {
        const axes = recent.slice(-6).map(p => ({label: p.label, value: max > 0 ? Math.max(0, Math.min(1, p.value / max)) : 0}));
        body = radarChartSVG(axes, {size: 196, color});
    } else if (style === "scatter") {
        body = scatterChartSVG(points.map((p, i) => ({x: i + 1, y: p.value, label: p.date})), {width: chartWidth, height: chartHeight, color, xLabel: "序号", yLabel: meta.unit});
    } else if (style === "treemap") {
        body = treemapHTML(recent.map((p, i) => ({label: p.label, value: p.value, color: CHART_PALETTE[i % CHART_PALETTE.length]})), {height: 150});
    } else if (style === "heatmap") {
        body = heatmapGridHTML(points.map(p => ({label: p.date, value: p.value})), {color, columns: Math.min(12, Math.max(4, points.length))});
    } else if (style === "sparkline") {
        body = `<div class="syfe-dlog__sparkwrap">${sparklineSVG(values, {width: 260, height: 56, color})}<span>${pointText(min, metric)} – ${pointText(max, metric)} ${meta.unit}</span></div>`;
    }
    const styleLabel = CHART_STYLE_LABELS.find(s => s.key === style)?.label || "折线";
    return `<div class="syfe-dlog__chart-cell"><div class="syfe-dlog__chart-head"><span>${meta.label}趋势 · ${styleLabel}</span><span>${pointText(min, metric)}–${pointText(max, metric)} ${meta.unit}</span></div>${body}</div>`;
}

export function openDailyLogDialog(plugin: Plugin | any, initialDate?: string): void {
    let range: number = RANGE_OPTIONS[0];
    let entries: DailyLogEntry[] = [];
    let chartMetric: ChartView = "weight";
    let chartStyle: ChartStyle = "line";
    let calMonth = todayKeyOf().slice(0, 7);
    const checkin: Record<CheckinKey, string> = {mood: "", energy: "", connection: "", stress: ""};

    const dialog = new Dialog({
        title: "每日记录（体重 / 运动 / 学习 / 支出 / 睡眠 / 饮水 / 心情）",
        width: "920px",
        height: "82vh",
        content: `<div class="b3-dialog__content syfe-dlog">
            <div class="syfe-dlog__form">
                <label class="syfe-dlog__field"><span>日期</span><input type="date" class="b3-text-field" data-role="date"></label>
                <label class="syfe-dlog__field"><span>体重 kg</span><input type="number" step="0.1" min="0" class="b3-text-field" data-role="weight" placeholder="—"></label>
                <label class="syfe-dlog__field"><span>运动 分钟</span><input type="number" step="1" min="0" class="b3-text-field" data-role="exercise" placeholder="—"></label>
                <label class="syfe-dlog__field"><span>学习 分钟</span><input type="number" step="1" min="0" class="b3-text-field" data-role="study" placeholder="—"></label>
                <label class="syfe-dlog__field"><span>支出 元</span><input type="number" step="0.01" min="0" class="b3-text-field" data-role="expense" placeholder="—"></label>
                <label class="syfe-dlog__field"><span>睡眠 小时</span><input type="number" step="0.1" min="0" max="24" class="b3-text-field" data-role="sleep" placeholder="—"></label>
                <label class="syfe-dlog__field"><span>饮水 ml</span><input type="number" step="50" min="0" class="b3-text-field" data-role="water" placeholder="—"></label>
            </div>
            <div class="syfe-dlog__checkin" data-role="checkin"></div>
            <input class="b3-text-field fn__block syfe-dlog__note" data-role="note" placeholder="备注（可选，一行）">
            <div class="syfe-dlog__actions">
                <button class="b3-button b3-button--outline" data-role="save">保存这天的记录</button>
                <button class="b3-button b3-button--text" data-role="export-csv" title="导出全部每日记录为 CSV（UTF-8 带 BOM）">导出 CSV</button>
                <span class="syfe-dlog__spacer"></span>
                <div class="syfe-dlog__ranges"></div>
            </div>
            <div class="syfe-dlog__summary"></div>
            <div class="syfe-dlog__checkin-summary"></div>
            <div class="syfe-dlog__calendar"></div>
            <div class="syfe-dlog__chart-tabs">
                ${CHART_METRICS.map(m => `<button class="b3-button b3-button--text" data-metric="${m.key}">${m.label}</button>`).join("")}
                <button class="b3-button b3-button--text" data-metric="all">全部</button>
                <span class="syfe-dlog__chart-modes">
                    ${CHART_STYLE_LABELS.map(s => `<button class="b3-button b3-button--text" data-chart-style="${s.key}">${s.label}</button>`).join("")}
                </span>
            </div>
            <div class="syfe-dlog__chart"></div>
            <div class="syfe-dlog__list"></div>
        </div>`,
    });

    const root = dialog.element;
    const dateEl = root.querySelector('[data-role="date"]') as HTMLInputElement;
    const weightEl = root.querySelector('[data-role="weight"]') as HTMLInputElement;
    const exerciseEl = root.querySelector('[data-role="exercise"]') as HTMLInputElement;
    const studyEl = root.querySelector('[data-role="study"]') as HTMLInputElement;
    const expenseEl = root.querySelector('[data-role="expense"]') as HTMLInputElement;
    const sleepEl = root.querySelector('[data-role="sleep"]') as HTMLInputElement;
    const waterEl = root.querySelector('[data-role="water"]') as HTMLInputElement;
    const noteEl = root.querySelector('[data-role="note"]') as HTMLInputElement;
    const summaryEl = root.querySelector(".syfe-dlog__summary") as HTMLElement;
    const chartEl = root.querySelector(".syfe-dlog__chart") as HTMLElement;
    const listEl = root.querySelector(".syfe-dlog__list") as HTMLElement;
    const rangesEl = root.querySelector(".syfe-dlog__ranges") as HTMLElement;
    const checkinEl = root.querySelector('[data-role="checkin"]') as HTMLElement;
    const checkinSummaryEl = root.querySelector(".syfe-dlog__checkin-summary") as HTMLElement;
    const calendarEl = root.querySelector(".syfe-dlog__calendar") as HTMLElement;

    dateEl.value = todayKeyOf();

    const renderCheckin = () => {
        checkinEl.innerHTML = CHECKIN_QUESTIONS.map(q => `<div class="syfe-dlog__checkin-row">
            <span class="syfe-dlog__checkin-label">${escapeHTML(q.name)}</span>
            <span class="syfe-dlog__checkin-opts">${q.options.map(o => `<button type="button" class="syfe-dlog__checkin-chip${checkin[q.key] === o.value ? " is-active" : ""}" data-checkin-key="${q.key}" data-checkin-value="${escapeHTML(o.value)}" style="--chip-color:${o.color}" title="${escapeHTML(q.name)}：${escapeHTML(o.label)}">${o.emoji} ${escapeHTML(o.label)}</button>`).join("")}</span>
        </div>`).join("");
    };
    renderCheckin();
    checkinEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-checkin-key]") as HTMLElement | null;
        if (!btn) return;
        const key = btn.dataset.checkinKey as CheckinKey;
        const value = btn.dataset.checkinValue || "";
        if (!key || !value) return;
        checkin[key] = checkin[key] === value ? "" : value;
        renderCheckin();
    });

    const renderCalendar = () => {
        if (!/^\d{4}-\d{2}$/.test(calMonth)) calMonth = todayKeyOf().slice(0, 7);
        const [y, m] = calMonth.split("-").map(Number);
        const firstDow = new Date(y, m - 1, 1).getDay(); // 0=周日
        const lead = (firstDow + 6) % 7; // 周一为一周开始
        const total = new Date(y, m, 0).getDate();
        const today = todayKeyOf();
        const byDate = new Map(entries.map(e => [e.date, e]));
        let cells = "";
        for (let i = 0; i < lead; i++) cells += `<span class="syfe-dlog__calcell is-empty"></span>`;
        for (let d = 1; d <= total; d++) {
            const key = `${calMonth}-${String(d).padStart(2, "0")}`;
            const entry = byDate.get(key);
            const moodOpt = checkinOption("mood", entry?.mood);
            const style = moodOpt ? ` style="background:${moodOpt.color};color:#fff"` : "";
            const cls = ["syfe-dlog__calcell"];
            if (key === today) cls.push("is-today");
            if (key === dateEl.value) cls.push("is-selected");
            if (entry) cls.push("has-entry");
            const tip = `${key}${moodOpt ? ` ${moodOpt.emoji}${moodOpt.label}` : entry ? " 已记录" : ""}`;
            cells += `<button type="button" class="${cls.join(" ")}" data-cal-date="${key}"${style} title="${escapeHTML(tip)}">${d}</button>`;
        }
        calendarEl.innerHTML = `<div class="syfe-dlog__calhead">
                <button type="button" class="b3-button b3-button--text" data-cal-nav="-1" title="上个月">‹</button>
                <b>${y} 年 ${m} 月</b>
                <button type="button" class="b3-button b3-button--text" data-cal-nav="1" title="下个月">›</button>
                <span class="fn__flex-1"></span>
                <span class="syfe-dlog__muted">按心情着色，点击日期查看 / 编辑</span>
            </div>
            <div class="syfe-dlog__calweek">${["一", "二", "三", "四", "五", "六", "日"].map(x => `<span>${x}</span>`).join("")}</div>
            <div class="syfe-dlog__calgrid">${cells}</div>`;
    };

    const shiftCalendarMonth = (delta: number) => {
        const [y, m] = calMonth.split("-").map(Number);
        const d = new Date(y, m - 1 + delta, 1);
        calMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        renderCalendar();
    };

    calendarEl.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const nav = target.closest("[data-cal-nav]") as HTMLElement | null;
        if (nav) {
            shiftCalendarMonth(Number(nav.dataset.calNav) || 0);
            return;
        }
        const day = target.closest("[data-cal-date]") as HTMLElement | null;
        if (day?.dataset.calDate) loadDate(day.dataset.calDate);
    });

    const fillForm = (entry: DailyLogEntry | undefined) => {
        weightEl.value = entry?.weight !== undefined ? String(entry.weight) : "";
        exerciseEl.value = entry?.exerciseMin !== undefined ? String(entry.exerciseMin) : "";
        studyEl.value = entry?.studyMin !== undefined ? String(entry.studyMin) : "";
        expenseEl.value = entry?.expense !== undefined ? String(entry.expense) : "";
        sleepEl.value = entry?.sleepHours !== undefined ? String(entry.sleepHours) : "";
        waterEl.value = entry?.waterMl !== undefined ? String(entry.waterMl) : "";
        noteEl.value = entry?.note || "";
        for (const q of CHECKIN_QUESTIONS) {
            const value = entry ? String((entry as any)[q.key] || "") : "";
            checkin[q.key] = q.options.some(o => o.value === value) ? value : "";
        }
        renderCheckin();
    };

    const render = () => {
        const summary = summarizeLogs(entries, range);
        const streak = dailyLogStreak(entries);
        const maxExercise = Math.max(1, ...summary.series.map(s => s.exerciseMin));
        const maxStudy = Math.max(1, ...summary.series.map(s => s.studyMin));
        const today = todayKeyOf();
        const prevStart = addDaysOf(today, -range * 2 + 1);
        const prevEnd = addDaysOf(today, -range);
        const prevEntries = entries.filter(e => e.date >= prevStart && e.date <= prevEnd);
        const prevExercise = prevEntries.reduce((n, e) => n + (e.exerciseMin || 0), 0);
        const prevStudy = prevEntries.reduce((n, e) => n + (e.studyMin || 0), 0);
        const prevExpense = Math.round(prevEntries.reduce((n, e) => n + (e.expense || 0), 0) * 100) / 100;
        const prevSleep = Math.round(prevEntries.reduce((n, e) => n + (e.sleepHours || 0), 0) * 10) / 10;
        const prevWater = prevEntries.reduce((n, e) => n + (e.waterMl || 0), 0);
        const deltaText = (label: string, cur: number, prev: number, unit: string) => {
            const d = Math.round((cur - prev) * 100) / 100;
            const sign = d > 0 ? "+" : "";
            return `<span class="syfe-dlog__delta-item${d > 0 ? " is-up" : d < 0 ? " is-down" : ""}">${label} ${sign}${d}${unit}</span>`;
        };
        const hasPrev = prevEntries.length > 0;

        summaryEl.innerHTML = `
            <div class="syfe-dlog__stat"><b>${summary.loggedDays}</b><span>记录天数</span></div>
            <div class="syfe-dlog__stat"><b>${fmt(summary.avgWeight, " kg")}</b><span>平均体重</span></div>
            <div class="syfe-dlog__stat"><b>${summary.totalExerciseMin}</b><span>运动分钟</span></div>
            <div class="syfe-dlog__stat"><b>${summary.totalStudyMin}</b><span>学习分钟</span></div>
            <div class="syfe-dlog__stat"><b>${summary.totalExpense}</b><span>支出（元）</span></div>
            <div class="syfe-dlog__stat"><b>${fmt(summary.avgSleepHours, " h")}</b><span>平均睡眠</span></div>
            <div class="syfe-dlog__stat"><b>${summary.totalWaterMl}</b><span>饮水（ml）</span></div>
            <div class="syfe-dlog__stat"><b>${streak}</b><span>连续记录</span></div>
            <div class="syfe-dlog__delta">${hasPrev
                ? `<span class="syfe-dlog__delta-label">较前 ${range} 天</span>${deltaText("运动", summary.totalExerciseMin, prevExercise, " 分钟")}${deltaText("学习", summary.totalStudyMin, prevStudy, " 分钟")}${deltaText("支出", summary.totalExpense, prevExpense, " 元")}${deltaText("睡眠", summary.totalSleepHours, prevSleep, " 小时")}${deltaText("饮水", summary.totalWaterMl, prevWater, " ml")}`
                : `<span class="syfe-dlog__delta-label">前 ${range} 天没有记录，暂无对比</span>`}</div>`;

        const checkinStats = CHECKIN_QUESTIONS.map(q => {
            const counts = summary.checkinCounts[q.key] || {};
            const items = q.options
                .filter(o => (counts[o.value] || 0) > 0)
                .map(o => `<span class="syfe-dlog__cs-chip" style="--chip-color:${o.color}" title="${escapeHTML(q.name)}：${escapeHTML(o.label)} ${counts[o.value]} 天">${o.emoji} ${counts[o.value]}</span>`)
                .join("");
            if (!items) return "";
            return `<div class="syfe-dlog__cs-row"><span class="syfe-dlog__cs-label">${escapeHTML(q.name)}</span>${items}</div>`;
        }).filter(Boolean).join("");
        checkinSummaryEl.innerHTML = `<div class="syfe-dlog__cs-head">
                <span>近 ${range} 天状态打卡</span>
                ${summary.moodAvg !== null ? `<span>平均心情 <b>${summary.moodAvg}/5</b></span>` : `<span class="syfe-dlog__muted">还没有心情打卡</span>`}
            </div>
            ${checkinStats ? `<div class="syfe-dlog__cs-rows">${checkinStats}</div>` : ""}`;
        renderCalendar();

        chartEl.innerHTML = chartMetric === "all"
            ? `<div class="syfe-dlog__chart-multi">${CHART_METRICS.map(m => metricTrend(summary.series, m.key, 320, 110, chartStyle)).join("")}</div>`
            : metricTrend(summary.series, chartMetric, 680, 150, chartStyle);

        const tabs = root.querySelectorAll<HTMLElement>("[data-metric]");
        tabs.forEach(tab => tab.classList.toggle("syfe-dlog__chart-tab-active", tab.dataset.metric === chartMetric));
        root.querySelectorAll<HTMLElement>("[data-chart-style]").forEach(btn => {
            btn.classList.toggle("syfe-dlog__chart-tab-active", btn.dataset.chartStyle === chartStyle);
        });

        // 明细倒序：最近的在上
        const rows = summary.series.slice().reverse().map(cell => {
            const entry = entries.find(e => e.date === cell.date);
            const exPct = Math.round((cell.exerciseMin / maxExercise) * 100);
            const stPct = Math.round((cell.studyMin / maxStudy) * 100);
            const moodOpt = checkinOption("mood", entry?.mood);
            const energyOpt = checkinOption("energy", entry?.energy);
            const statusTitle = CHECKIN_QUESTIONS
                .map(q => {
                    const opt = checkinOption(q.key, entry ? (entry as any)[q.key] : undefined);
                    return opt ? `${q.name}: ${opt.label}` : "";
                })
                .filter(Boolean)
                .join(" · ");
            return `<div class="syfe-dlog__row${entry ? "" : " is-empty"}" data-date="${cell.date}">
                <span class="syfe-dlog__date">${cell.date.slice(5)}</span>
                <span class="syfe-dlog__bars">
                    <span class="syfe-dlog__bar syfe-dlog__bar--ex" style="width:${exPct}%" title="运动 ${cell.exerciseMin} 分钟"></span>
                    <span class="syfe-dlog__bar syfe-dlog__bar--st" style="width:${stPct}%" title="学习 ${cell.studyMin} 分钟"></span>
                </span>
                <span class="syfe-dlog__cell">${cell.exerciseMin ? cell.exerciseMin + "′" : ""}</span>
                <span class="syfe-dlog__cell">${cell.studyMin ? cell.studyMin + "′" : ""}</span>
                <span class="syfe-dlog__cell">${cell.weight !== null ? cell.weight + " kg" : ""}</span>
                <span class="syfe-dlog__cell">${cell.expense ? cell.expense + " 元" : ""}</span>
                <span class="syfe-dlog__cell">${cell.sleepHours !== null ? cell.sleepHours + " h" : ""}</span>
                <span class="syfe-dlog__cell">${cell.waterMl ? cell.waterMl + " ml" : ""}</span>
                <span class="syfe-dlog__cell syfe-dlog__moodcell" title="${escapeHTML(statusTitle)}">${moodOpt ? moodOpt.emoji : ""}${energyOpt ? energyOpt.emoji : ""}</span>
                <span class="syfe-dlog__note-cell" title="${escapeHTML(entry?.note || "")}">${escapeHTML(entry?.note || "")}</span>
                <button class="b3-button b3-button--text syfe-dlog__del" data-role="del" ${entry ? "" : "disabled"}>删</button>
            </div>`;
        }).join("");
        listEl.innerHTML = `<div class="syfe-dlog__head">
                <span class="syfe-dlog__date">日期</span><span class="syfe-dlog__bars">运动/学习</span>
                <span class="syfe-dlog__cell">运动</span><span class="syfe-dlog__cell">学习</span>
                <span class="syfe-dlog__cell">体重</span><span class="syfe-dlog__cell">支出</span>
                <span class="syfe-dlog__cell">睡眠</span><span class="syfe-dlog__cell">饮水</span>
                <span class="syfe-dlog__cell">状态</span>
                <span class="syfe-dlog__note-cell">备注</span><span></span>
            </div>${rows || '<div class="syfe-dlog__empty">这段时间还没有记录</div>'}`;

        rangesEl.innerHTML = RANGE_OPTIONS.map(n =>
            `<button class="b3-button b3-button--text${n === range ? " syfe-dlog__range-active" : ""}" data-range="${n}">近 ${n} 天</button>`
        ).join("");
    };

    const reload = async () => {
        entries = await listDailyLogs(plugin);
        render();
    };

    const loadDate = (date: string) => {
        dateEl.value = date;
        const month = date.slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(month)) calMonth = month;
        fillForm(entries.find(e => e.date === date));
        renderCalendar();
    };

    dateEl.addEventListener("change", () => loadDate(dateEl.value || todayKeyOf()));
    (root.querySelector('[data-role="export-csv"]') as HTMLButtonElement | null)?.addEventListener("click", () => {
        const rows = [...entries].sort((a, b) => a.date.localeCompare(b.date));
        if (!rows.length) {
            showMessage("还没有可导出的每日记录", 2000, "info");
            return;
        }
        const cell = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
        const lines = [
            ["date", "weight", "exerciseMin", "studyMin", "expense", "sleepHours", "waterMl", "mood", "energy", "connection", "stress", "note"].map(cell).join(","),
            ...rows.map(e => [e.date, e.weight ?? "", e.exerciseMin ?? "", e.studyMin ?? "", e.expense ?? "", e.sleepHours ?? "", e.waterMl ?? "", e.mood ?? "", e.energy ?? "", e.connection ?? "", e.stress ?? "", e.note ?? ""].map(cell).join(",")),
        ];
        const blob = new Blob([`\ufeff${lines.join("\r\n")}`], {type: "text/csv;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `daily-log-${todayKeyOf()}.csv`;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    });

    (root.querySelector('[data-role="save"]') as HTMLButtonElement).addEventListener("click", async () => {
        const date = dateEl.value || todayKeyOf();
        try {
            const saved = await saveDailyLog(plugin, {
                date,
                weight: weightEl.value ? Number(weightEl.value) : undefined,
                exerciseMin: exerciseEl.value ? Number(exerciseEl.value) : undefined,
                studyMin: studyEl.value ? Number(studyEl.value) : undefined,
                expense: expenseEl.value ? Number(expenseEl.value) : undefined,
                sleepHours: sleepEl.value ? Number(sleepEl.value) : undefined,
                waterMl: waterEl.value ? Number(waterEl.value) : undefined,
                mood: checkin.mood || undefined,
                energy: checkin.energy || undefined,
                connection: checkin.connection || undefined,
                stress: checkin.stress || undefined,
                note: noteEl.value,
            });
            await reload();
            showMessage(saved ? `已保存 ${date} 的记录` : `${date} 没有可保存的内容（已清空）`, 2500, "info");
            fillForm(entries.find(e => e.date === date));
        } catch (e) {
            showMessage((e as Error)?.message || String(e), 4000, "error");
        }
    });

    rangesEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement)?.closest("[data-range]") as HTMLElement | null;
        if (!btn) return;
        range = Number(btn.dataset.range) || RANGE_OPTIONS[0];
        render();
    });

    (root.querySelector(".syfe-dlog__chart-tabs") as HTMLElement | null)?.addEventListener("click", (e: MouseEvent) => {
        const styleBtn = (e.target as HTMLElement)?.closest("[data-chart-style]") as HTMLElement | null;
        if (styleBtn) {
            chartStyle = (styleBtn.dataset.chartStyle as ChartStyle) || "line";
            render();
            return;
        }
        const btn = (e.target as HTMLElement)?.closest("[data-metric]") as HTMLElement | null;
        if (!btn) return;
        chartMetric = (btn.dataset.metric as ChartView) || "weight";
        render();
    });

    listEl.addEventListener("click", async (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        const row = target?.closest(".syfe-dlog__row") as HTMLElement | null;
        const date = row?.dataset.date;
        if (!row || !date) return;
        if (target.closest('[data-role="del"]')) {
            await deleteDailyLog(plugin, date);
            await reload();
            showMessage(`已删除 ${date} 的记录`, 2000, "info");
            return;
        }
        loadDate(date);
    });

    void reload().then(() => {
        const target = /^\d{4}-\d{2}-\d{2}$/.test(initialDate || "") ? initialDate! : todayKeyOf();
        loadDate(target);
        // 目标日期没记录时留空表单，日期顺手归到目标日
        if (!entries.some(e => e.date === target)) fillForm(undefined);
    });
}
