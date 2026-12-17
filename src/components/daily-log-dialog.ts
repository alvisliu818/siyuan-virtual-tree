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
    type DailyLogEntry,
} from "../utils/daily-log";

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

function metricTrend(
    series: SeriesCell[],
    metric: ChartMetric,
    width = 680,
    height = 150,
): string {
    const meta = CHART_METRICS.find(m => m.key === metric) || CHART_METRICS[0];
    const points = series
        .map((cell, i) => ({i, date: cell.date, value: metricValue(cell, metric)}))
        .filter((p): p is {i: number; date: string; value: number} =>
            p.value !== null && (metric === "weight" || metric === "sleepHours" || p.value > 0));
    if (points.length < 2) {
        return `<div class="syfe-dlog__chart-cell"><div class="syfe-dlog__chart-head"><span>${meta.label}趋势</span></div><div class="syfe-dlog__chart-empty">再记录 1 次${meta.label}，就能看到趋势。</div></div>`;
    }
    const padX = width < 400 ? 28 : 34;
    const padY = height < 130 ? 18 : 24;
    const values = points.map(p => p.value);
    const min = metric === "weight" || metric === "sleepHours" ? Math.min(...values) : 0;
    const max = Math.max(...values);
    const span = max - min || 1;
    const x = (i: number) => padX + (i / Math.max(1, series.length - 1)) * (width - padX * 2);
    const y = (v: number) => padY + ((max - v) / span) * (height - padY * 2);
    const polyline = points.map(p => `${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
    const dots = points.map(p => `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"><title>${p.date} · ${pointText(p.value, metric)} ${meta.unit}</title></circle>`).join("");
    const grid = [0, 0.5, 1].map(t => {
        const yy = padY + t * (height - padY * 2);
        const value = metric === "weight" || metric === "sleepHours"
            ? Math.round((max - t * span) * 10) / 10
            : Math.round(max - t * span);
        return `<line x1="${padX}" y1="${yy}" x2="${width - padX}" y2="${yy}"></line><text x="4" y="${yy + 4}">${value}</text>`;
    }).join("");
    const first = points[0];
    const last = points[points.length - 1];
    return `<div class="syfe-dlog__chart-cell"><div class="syfe-dlog__chart-head"><span>${meta.label}趋势</span><span>${pointText(min, metric)}–${pointText(max, metric)} ${meta.unit}</span></div>
        <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
            <g class="syfe-dlog__chart-grid">${grid}</g>
            <polyline class="syfe-dlog__chart-line" points="${polyline}"></polyline>
            <g class="syfe-dlog__chart-dots">${dots}</g>
            <text class="syfe-dlog__chart-label" x="${padX}" y="${height - 4}">${first.date.slice(5)} · ${pointText(first.value, metric)}${meta.unit}</text>
            <text class="syfe-dlog__chart-label syfe-dlog__chart-label--end" x="${width - padX}" y="${height - 4}">${last.date.slice(5)} · ${pointText(last.value, metric)}${meta.unit}</text>
        </svg></div>`;
}

export function openDailyLogDialog(plugin: Plugin | any, initialDate?: string): void {
    let range: number = RANGE_OPTIONS[0];
    let entries: DailyLogEntry[] = [];
    let chartMetric: ChartView = "weight";

    const dialog = new Dialog({
        title: "每日记录（体重 / 运动 / 学习 / 支出 / 睡眠 / 饮水）",
        width: "900px",
        height: "78vh",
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
            <input class="b3-text-field fn__block syfe-dlog__note" data-role="note" placeholder="备注（可选，一行）">
            <div class="syfe-dlog__actions">
                <button class="b3-button b3-button--outline" data-role="save">保存这天的记录</button>
                <button class="b3-button b3-button--text" data-role="export-csv" title="导出全部每日记录为 CSV（UTF-8 带 BOM）">导出 CSV</button>
                <span class="syfe-dlog__spacer"></span>
                <div class="syfe-dlog__ranges"></div>
            </div>
            <div class="syfe-dlog__summary"></div>
            <div class="syfe-dlog__chart-tabs">
                ${CHART_METRICS.map(m => `<button class="b3-button b3-button--text" data-metric="${m.key}">${m.label}</button>`).join("")}
                <button class="b3-button b3-button--text" data-metric="all">全部</button>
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

    dateEl.value = todayKeyOf();

    const fillForm = (entry: DailyLogEntry | undefined) => {
        weightEl.value = entry?.weight !== undefined ? String(entry.weight) : "";
        exerciseEl.value = entry?.exerciseMin !== undefined ? String(entry.exerciseMin) : "";
        studyEl.value = entry?.studyMin !== undefined ? String(entry.studyMin) : "";
        expenseEl.value = entry?.expense !== undefined ? String(entry.expense) : "";
        sleepEl.value = entry?.sleepHours !== undefined ? String(entry.sleepHours) : "";
        waterEl.value = entry?.waterMl !== undefined ? String(entry.waterMl) : "";
        noteEl.value = entry?.note || "";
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

        chartEl.innerHTML = chartMetric === "all"
            ? `<div class="syfe-dlog__chart-multi">${CHART_METRICS.map(m => metricTrend(summary.series, m.key, 320, 110)).join("")}</div>`
            : metricTrend(summary.series, chartMetric);

        const tabs = root.querySelectorAll<HTMLElement>("[data-metric]");
        tabs.forEach(tab => tab.classList.toggle("syfe-dlog__chart-tab-active", tab.dataset.metric === chartMetric));

        // 明细倒序：最近的在上
        const rows = summary.series.slice().reverse().map(cell => {
            const entry = entries.find(e => e.date === cell.date);
            const exPct = Math.round((cell.exerciseMin / maxExercise) * 100);
            const stPct = Math.round((cell.studyMin / maxStudy) * 100);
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
                <span class="syfe-dlog__note-cell" title="${escapeHTML(entry?.note || "")}">${escapeHTML(entry?.note || "")}</span>
                <button class="b3-button b3-button--text syfe-dlog__del" data-role="del" ${entry ? "" : "disabled"}>删</button>
            </div>`;
        }).join("");
        listEl.innerHTML = `<div class="syfe-dlog__head">
                <span class="syfe-dlog__date">日期</span><span class="syfe-dlog__bars">运动/学习</span>
                <span class="syfe-dlog__cell">运动</span><span class="syfe-dlog__cell">学习</span>
                <span class="syfe-dlog__cell">体重</span><span class="syfe-dlog__cell">支出</span>
                <span class="syfe-dlog__cell">睡眠</span><span class="syfe-dlog__cell">饮水</span>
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
        fillForm(entries.find(e => e.date === date));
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
            ["date", "weight", "exerciseMin", "studyMin", "expense", "sleepHours", "waterMl", "note"].map(cell).join(","),
            ...rows.map(e => [e.date, e.weight ?? "", e.exerciseMin ?? "", e.studyMin ?? "", e.expense ?? "", e.sleepHours ?? "", e.waterMl ?? "", e.note ?? ""].map(cell).join(",")),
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
