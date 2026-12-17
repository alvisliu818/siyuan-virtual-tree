// 「统计」视图:纯展示,没有写操作。
// 图表不用第三方库 —— 柱状图就是一堆带高度的 div,热力图就是 grid。
// 引 Chart.js 之类会让打包体积和 CSP 都变复杂,而这些图形的表达需求其实只到"柱子"为止。
import {ViewCtx} from "../context";
import {getData, getGoals, getHabits, getSettings, getTasks} from "../store";
import {
    dailyStats,
    goalProgress,
    habitBestStreak,
    habitCompletionRate,
    habitStreak,
    habitTotalCheckins,
    weekFocusSec,
} from "../stats";
import {addDays, formatCN, formatDuration, formatHumanDuration, todayKey} from "../dates";
import {escapeHTML, ringHTML} from "../ui-common";
import {barChartSVG, clockProgressSVG, donutChartSVG, donutLegendHTML, horizontalBarsSVG, lineChartSVG, radarChartSVG, ringProgressSVG, scatterChartSVG, treemapHTML} from "../../utils/charts";
import {CHECKIN_QUESTIONS, dailyLogStreak, listDailyLogs, summarizeLogs, type DailyLogEntry} from "../../utils/daily-log";

let statsLogs: DailyLogEntry[] | null = null;
let statsLogsLoading = false;

function domainScores(logs: DailyLogEntry[]): Array<{label: string; value: number; note: string; color: string}> {
    const today = todayKey();
    const weekDays = dailyStats(7);
    const habitRatio = weekDays.length
        ? weekDays.reduce((s, d) => s + (d.habitsTotal ? d.habitsDone / d.habitsTotal : 0), 0) / weekDays.length
        : 0;
    const tasks = getTasks();
    const taskRatio = tasks.length ? tasks.filter(t => t.status === "done").length / tasks.length : 0;
    const focusRatio = Math.min(1, weekFocusSec() / (7 * 90 * 60));
    const activeGoals = getGoals("active");
    const goalRatio = activeGoals.length
        ? activeGoals.reduce((s, g) => s + goalProgress(g).ratio, 0) / activeGoals.length
        : 0;
    const start = addDays(today, -6);
    const loggedDays = new Set(logs.filter(e => e.date >= start && e.date <= today).map(e => e.date)).size;
    const logRatio = Math.min(1, loggedDays / 7);
    return [
        {label: "习惯", value: habitRatio, note: `近 7 天完成率 ${Math.round(habitRatio * 100)}%`, color: "#2f9e44"},
        {label: "任务", value: taskRatio, note: `已完成 ${tasks.filter(t => t.status === "done").length}/${tasks.length} 项`, color: "#1971c2"},
        {label: "专注", value: focusRatio, note: `本周 ${formatHumanDuration(weekFocusSec())} / 目标 10.5h`, color: "#f08c00"},
        {label: "目标", value: goalRatio, note: `${activeGoals.length} 个进行中目标`, color: "#9c36b5"},
        {label: "记录", value: logRatio, note: `近 7 天记录 ${loggedDays}/7 天`, color: "#0c8599"},
    ];
}

function momentumHTML(days: number, logs: DailyLogEntry[] | null): string {
    const domains = domainScores(logs || []);
    const axes = domains.map(d => ({label: d.label, value: d.value}));
    const overall = domains.length ? domains.reduce((s, d) => s + d.value, 0) / domains.length : 0;
    const now = new Date();
    return `<div class="syfe-pl__momentum">
        <div class="syfe-pl__momentum-radar">${radarChartSVG(axes, {size: 220})}</div>
        <div class="syfe-pl__momentum-overview">
            <div class="syfe-pl__momentum-rings">
                ${ringProgressSVG(overall, {size: 116, thickness: 10, color: "#1971c2", label: `${Math.round(overall * 100)}%`, sub: "综合完成度"})}
                ${clockProgressSVG(now.getHours(), now.getMinutes(), {size: 116, color: "#f08c00", sub: "当前时间"})}
            </div>
            <div class="syfe-pl__momentum-treemap">
                <div class="syfe-pl__minicharthead">领域占比</div>
                ${treemapHTML(domains.map(d => ({label: d.label, value: Math.max(0.05, d.value), color: d.color})), {height: 132})}
            </div>
        </div>
        <div class="syfe-pl__momentum-grid">
            ${domains.map(d => `<div class="syfe-pl__domaincard">
                <div class="syfe-pl__domainhead"><span>${escapeHTML(d.label)}</span><b style="color:${d.color}">${Math.round(d.value * 100)}%</b></div>
                <div class="syfe-pl__domaintrack"><span style="width:${Math.round(d.value * 100)}%;background:${d.color}"></span></div>
                <div class="syfe-pl__small">${escapeHTML(d.note)}</div>
            </div>`).join("")}
        </div>
    </div>
    <div class="syfe-pl__small syfe-pl__momentum-note">多域仪表盘：习惯 / 任务 / 专注 / 目标 / 每日记录（${logs ? `近 ${days} 天窗口` : "每日记录读取中…"}）</div>`;
}

function taskStatusHTML(): string {
    const tasks = getTasks();
    const todo = tasks.filter(t => t.status === "todo").length;
    const doing = tasks.filter(t => t.status === "doing").length;
    const done = tasks.filter(t => t.status === "done").length;
    const segments = [
        {label: "待办", value: todo, color: "#868e96"},
        {label: "进行中", value: doing, color: "#f08c00"},
        {label: "已完成", value: done, color: "#2f9e44"},
    ];
    const total = tasks.length;
    return `<div class="syfe-pl__donutrow">
        <div class="syfe-pl__donutchart">${donutChartSVG(segments, {size: 150, thickness: 20, centerLabel: total ? `${Math.round((done / total) * 100)}%` : "—", centerSub: "完成率"})}</div>
        <div class="syfe-pl__donutside">
            ${donutLegendHTML(segments)}
            <div class="syfe-pl__small">共 ${total} 项任务 · 已完成 ${done} · 进行中 ${doing} · 待办 ${todo}</div>
        </div>
    </div>`;
}

function dailyLogChartsHTML(logs: DailyLogEntry[] | null, days: number): string {
    if (!logs) return `<div class="syfe-pl__hintline">正在读取每日记录…</div>`;
    if (!logs.length) return `<div class="syfe-pl__hintline">还没有每日记录，记录体重/运动/学习/支出/睡眠/饮水后会在这里出现多域趋势图。</div>`;
    const span = Math.max(7, Math.min(30, days));
    const today = todayKey();
    const filtered = logs.filter(e => e.date >= addDays(today, -(span - 1)) && e.date <= today);
    const summary = summarizeLogs(filtered.length ? filtered : logs, span, today);
    const series = summary.series;
    const cell = (title: string, chart: string) => `<div class="syfe-pl__minichart"><div class="syfe-pl__minicharthead">${escapeHTML(title)}</div>${chart}</div>`;
    const scatterPoints = series
        .map(s => ({x: Number(s.sleepHours), y: Number(s.weight), label: s.date}))
        .filter(p => Number.isFinite(p.x) && p.x > 0 && Number.isFinite(p.y) && p.y > 0);
    const scatterCell = scatterPoints.length >= 2
        ? cell("睡眠 × 体重", scatterChartSVG(scatterPoints, {width: 240, height: 126, color: "#7048e8", xLabel: "睡眠", yLabel: "体重"}))
        : "";
    const moodOptions = CHECKIN_QUESTIONS.find(q => q.key === "mood")?.options || [];
    const moodCounts = summary.checkinCounts.mood || {};
    const moodSegments = moodOptions
        .filter(o => (moodCounts[o.value] || 0) > 0)
        .map(o => ({label: `${o.emoji} ${o.label}`, value: moodCounts[o.value], color: o.color}));
    const moodCell = moodSegments.length
        ? cell("心情分布", `<div class="syfe-pl__donutrow syfe-pl__mooddonut">
                ${donutChartSVG(moodSegments, {size: 108, thickness: 15, centerLabel: summary.moodAvg !== null ? `${summary.moodAvg}/5` : "—", centerSub: "平均心情"})}
                <div class="syfe-pl__donutside">${donutLegendHTML(moodSegments)}</div>
            </div>`)
        : "";
    return `<div class="syfe-pl__minicharts">
        ${cell("体重 (kg)", lineChartSVG(series.map(s => ({label: s.date.slice(5), value: s.weight})), {width: 240, height: 116, color: "#1971c2", unit: " kg"}))}
        ${cell("睡眠 (h)", lineChartSVG(series.map(s => ({label: s.date.slice(5), value: s.sleepHours})), {width: 240, height: 116, color: "#7048e8", unit: " h"}))}
        ${cell("运动 (分钟)", barChartSVG(series.map(s => ({label: s.date.slice(8), value: s.exerciseMin})), {width: 240, height: 116, color: "#2f9e44", unit: " 分"}))}
        ${cell("学习 (分钟)", barChartSVG(series.map(s => ({label: s.date.slice(8), value: s.studyMin})), {width: 240, height: 116, color: "#0c8599", unit: " 分"}))}
        ${cell("饮水 (ml)", barChartSVG(series.map(s => ({label: s.date.slice(8), value: s.waterMl})), {width: 240, height: 116, color: "#1098ad", unit: " ml"}))}
        ${cell("支出 (元)", barChartSVG(series.map(s => ({label: s.date.slice(8), value: s.expense})), {width: 240, height: 116, color: "#e8590c", unit: " 元"}))}
        ${scatterCell}
        ${moodCell}
    </div>
    <div class="syfe-pl__small syfe-pl__legend">近 ${span} 天：记录 ${summary.loggedDays} 天 · 连续 ${dailyLogStreak(logs, today)} 天 · 平均睡眠 ${summary.avgSleepHours === null ? "—" : `${summary.avgSleepHours}h`} · 平均心情 ${summary.moodAvg === null ? "—" : `${summary.moodAvg}/5`} · 总运动 ${summary.totalExerciseMin} 分钟</div>`;
}

async function ensureStatsLogs(ctx: ViewCtx, days: number): Promise<void> {
    if (statsLogs !== null || statsLogsLoading) return;
    statsLogsLoading = true;
    try {
        statsLogs = await listDailyLogs(ctx.plugin as any);
    } catch {
        statsLogs = [];
    } finally {
        statsLogsLoading = false;
        const host = ctx.container.querySelector("#syfe-pl__momentum") as HTMLElement | null;
        if (host) host.innerHTML = momentumHTML(days, statsLogs);
        const logHost = ctx.container.querySelector("#syfe-pl__daily-charts") as HTMLElement | null;
        if (logHost) logHost.innerHTML = dailyLogChartsHTML(statsLogs, days);
    }
}

export function renderStatsView(ctx: ViewCtx): void {
    const {container} = ctx;
    const today = todayKey();
    const days = Number(container.dataset.days || 14);
    const stats = dailyStats(days);
    const totalFocus = stats.reduce((s, d) => s + d.focusSec, 0);
    const maxFocus = Math.max(1, ...stats.map(d => d.focusSec));
    const todayRow = stats[stats.length - 1];
    const habits = getHabits(false);
    const week = weekFocusSec();
    const sessionsToday = getData().sessions.filter(s => s.dateKey === today);
    const pomodorosToday = sessionsToday.filter(s => s.mode === "pomodoro" && s.phase === "focus").length;
    const checkins = habits.reduce((s, h) => s + habitTotalCheckins(h.id), 0);
    const bestStreak = habits.reduce((m, h) => Math.max(m, habitBestStreak(h)), 0);

    // 与 timer 视图同理:监听挂在一次性 root 上,不挂 ctx.container(它是 Tab 的常驻节点,
    // 每渲染一次挂一遍就会累积)。
    container.innerHTML = "";
    const root = document.createElement("div");
    root.className = "syfe-pl__viewroot";
    root.innerHTML = `
        <div class="syfe-pl__toolbar">
            <span class="syfe-pl__seg">
                ${[7, 14, 30].map(d => `<span class="syfe-pl__segitem${days === d ? " is-active" : ""}" data-days="${d}">近 ${d} 天</span>`).join("")}
            </span>
        </div>

        <div class="syfe-pl__kpis">
            ${kpi("今日专注", formatHumanDuration(todayRow?.focusSec || 0))}
            ${kpi("本周专注", formatHumanDuration(week))}
            ${kpi("今日番茄", String(pomodorosToday))}
            ${kpi(`近 ${days} 天累计`, formatHumanDuration(totalFocus))}
            ${kpi("累计打卡", `${checkins} 次`)}
            ${kpi("最佳连续", `${bestStreak} 天`)}
        </div>

        <div class="syfe-pl__panel" id="syfe-pl__momentum">
            <div class="syfe-pl__panelhead">多域仪表盘</div>
            ${momentumHTML(days, statsLogs)}
        </div>

        <div class="syfe-pl__panel">
            <div class="syfe-pl__panelhead">专注时长分布</div>
            <div class="syfe-pl__barchart">
                ${stats.map(d => {
        const h = Math.max(2, Math.round((d.focusSec / maxFocus) * 120));
        const doneRatio = d.habitsTotal ? d.habitsDone / d.habitsTotal : 0;
        return `<div class="syfe-pl__barmain" title="${escapeHTML(formatCN(d.key))} 专注 ${formatDuration(d.focusSec)} · 习惯 ${d.habitsDone}/${d.habitsTotal}">
                        <div class="syfe-pl__barwrap">
                            <div class="syfe-pl__barcol" style="height:${h}px"></div>
                            <div class="syfe-pl__bardot" style="opacity:${doneRatio}"></div>
                        </div>
                        <div class="syfe-pl__barlabel">${d.key.slice(8)}</div>
                    </div>`;
    }).join("")}
            </div>
            <div class="syfe-pl__small syfe-pl__legend">
                柱子 = 当日专注时长;底部小点亮度 = 当日习惯完成比例
            </div>
        </div>

        <div class="syfe-pl__panel">
            <div class="syfe-pl__panelhead">习惯表现(近 30 天)</div>
            ${habits.length === 0 ? `<div class="syfe-pl__hintline">还没有习惯</div>` : `
            <div class="syfe-pl__habitrows">${habits.map(h => {
        const rate = habitCompletionRate(h, 30);
        const streak = habitStreak(h);
        const best = habitBestStreak(h);
        const strip = Array.from({length: 30}).map((_, i) => {
            const key = addDays(today, -29 + i);
            const count = getData().checkins[h.id]?.[key]?.count || 0;
            return `<span class="syfe-pl__minicell${count >= h.target ? " is-done" : count > 0 ? " is-part" : ""}"
                        style="background:${count >= h.target ? h.color : "transparent"}"
                        title="${escapeHTML(key)} ${count}/${h.target}"></span>`;
        }).join("");
        return `<div class="syfe-pl__habitrow">
                    <div class="syfe-pl__habitrowhead">
                        <span>${escapeHTML(h.icon)} ${escapeHTML(h.name)}</span>
                        <span class="fn__flex-1"></span>
                        <span class="syfe-pl__small">完成率 <b>${Math.round(rate * 100)}%</b></span>
                        <span class="syfe-pl__small">连续 ${streak} / 最佳 ${best} 天</span>
                    </div>
                    <div class="syfe-pl__ministrip">${strip}</div>
                </div>`;
    }).join("")}</div>`}
        </div>

        <div class="syfe-pl__panel">
            <div class="syfe-pl__panelhead">任务状态分布</div>
            ${taskStatusHTML()}
        </div>

        <div class="syfe-pl__panel" id="syfe-pl__daily-charts">
            <div class="syfe-pl__panelhead">每日记录多域趋势（图表库）</div>
            ${dailyLogChartsHTML(statsLogs, days)}
        </div>

        <div class="syfe-pl__panel">
            <div class="syfe-pl__panelhead">投入时间最多的任务</div>
            ${renderTopTasks()}
        </div>

        <div class="syfe-pl__panel">
            <div class="syfe-pl__panelhead">本周习惯完成占比</div>
            <div class="syfe-pl__weekring">${renderWeekRing()}</div>
        </div>`;
    container.appendChild(root);
    void ensureStatsLogs(ctx, days);

    root.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const d = target.dataset.days;
        if (!d) return;
        // 跨度记在常驻容器上 —— root 每次重建会被丢弃,存它那里等于白点
        container.dataset.days = d;
        renderStatsView(ctx);
    });
}

function kpi(label: string, value: string): string {
    return `<div class="syfe-pl__kpi">
        <div class="syfe-pl__kpival">${escapeHTML(value)}</div>
        <div class="syfe-pl__kpilabel">${escapeHTML(label)}</div>
    </div>`;
}

function renderTopTasks(): string {
    const rows = getTasks()
        .filter(t => (t.spentSec || 0) > 0)
        .sort((a, b) => b.spentSec - a.spentSec)
        .slice(0, 8);
    if (rows.length === 0) return `<div class="syfe-pl__hintline">还没有给任何任务计过时</div>`;
    return horizontalBarsSVG(rows.map(t => ({
        label: t.title,
        value: t.spentSec,
        note: formatDuration(t.spentSec),
    })), {unit: ""});
}

function renderWeekRing(): string {
    const days = dailyStats(7);
    const total = days.reduce((s, d) => s + (d.habitsTotal ? d.habitsDone / d.habitsTotal : 0), 0);
    const ratio = total / Math.max(1, days.length);
    return `<div class="syfe-pl__weekringshell">
        ${ringHTML({ratio, size: 108, stroke: 10, color: "var(--b3-theme-primary, #4285f4)", label: `${Math.round(ratio * 100)}%`})}
        <div class="syfe-pl__small">近 7 天平均完成率</div>
    </div>`;
}
