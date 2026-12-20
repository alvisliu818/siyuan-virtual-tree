// 「统计」视图:纯展示,没有写操作。
// 图表不用第三方库 —— 柱状图就是一堆带高度的 div,热力图就是 grid。
// 引 Chart.js 之类会让打包体积和 CSP 都变复杂,而这些图形的表达需求其实只到"柱子"为止。
import {ViewCtx} from "../context";
import {getData, getFinance, getGoals, getHabits, getProjects, getSettings, getTasks, getTimeLogs} from "../store";
import {
    dailyStats,
    goalProgress,
    habitBestStreak,
    habitCompletionRate,
    habitPeriod,
    habitStreak,
    habitTotalCheckins,
    weekFocusSec,
} from "../stats";
import {addDays, formatCN, formatDuration, formatHumanDuration, todayKey, yearMonthOf} from "../dates";
import {escapeHTML, ringHTML} from "../ui-common";
import {
    buildPeriodEarningsAnalytics,
    buildTaskStatusByProject,
    buildTimeAnalytics,
    fmtYuan,
    projectAnalyticsTableHTML,
} from "../analytics-report";
import {barChartSVG, clockProgressSVG, donutChartSVG, donutLegendHTML, horizontalBarsSVG, lineChartSVG, radarChartSVG, ringProgressSVG, scatterChartSVG, treemapHTML} from "../../utils/charts";
import {CHECKIN_QUESTIONS, dailyLogStreak, listDailyLogs, summarizeLogs, type DailyLogEntry} from "../../utils/daily-log";

let statsLogs: DailyLogEntry[] | null = null;
let statsLogsLoading = false;

// 综合复盘（Momentum HabitAnalytics 按功能并入统计页：任务 / 时间 / 收支三页签）
let uniTab: "tasks" | "time" | "earnings" = "tasks";
let uniStart = "";
let uniEnd = "";
let uniEarnPeriod: "month" | "year" = "month";

const UNI_EXPENSE_ICONS: Record<string, string> = {
    "餐饮": "🍔", "交通": "🚕", "购物": "🛍️", "居住": "🏠", "娱乐": "🎬",
    "医疗": "💊", "学习": "📚", "人情": "🎁", "通讯": "📱", "其他": "📦",
};
const UNI_MONTHS = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];

function uniPeriodInputs(): string {
    return `<span class="syfe-pl__uniperiod">
        <input class="b3-text-field syfe-pl__unidate" type="date" data-uni-start value="${escapeHTML(uniStart)}">
        <span class="syfe-pl__small">—</span>
        <input class="b3-text-field syfe-pl__unidate" type="date" data-uni-end value="${escapeHTML(uniEnd)}">
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-uni-this-month>本月</button>
    </span>`;
}

function uniShortDuration(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}秒`;
    if (s < 3600) return `${Math.round(s / 60)}分`;
    const h = s / 3600;
    return `${h >= 10 ? Math.round(h) : Math.round(h * 10) / 10}小时`;
}

function uniTasksHTML(): string {
    const today = todayKey();
    const tasks = getTasks().filter(t => !!t.due && t.due >= uniStart && t.due <= uniEnd);
    const header = `<div class="syfe-pl__unihead"><h4>任务完成情况</h4>${uniPeriodInputs()}</div>`;
    if (!tasks.length) {
        return `${header}<div class="syfe-pl__hintline">该时间段内没有任务（按任务截止日归属，可调整起止日期）</div>`;
    }
    const done = tasks.filter(t => t.status === "done").length;
    const doing = tasks.filter(t => t.status === "doing").length;
    const todo = tasks.filter(t => t.status === "todo").length;
    const total = tasks.length;
    const donePct = Math.round((done / total) * 100);
    const doingPct = Math.round((doing / total) * 100);
    const todoPct = Math.max(0, 100 - donePct - doingPct);
    const overdue = tasks.filter(t => t.status !== "done" && !!t.due && t.due < today).length;
    const segments = [
        {label: "已完成", value: done, color: "#3d9a6c"},
        {label: "进行中", value: doing, color: "#5b8def"},
        {label: "待办", value: todo, color: "#8a93a0"},
    ].filter(s => s.value > 0);
    const projectRows = buildTaskStatusByProject(tasks, getProjects());
    const table = `<div class="syfe-pl__unitasktable">
        <div class="syfe-pl__unitrow syfe-pl__unithead">
            <span class="syfe-pl__uniname">项目</span>
            <span class="syfe-pl__uninum">已完成</span>
            <span class="syfe-pl__uninum">进行中</span>
            <span class="syfe-pl__uninum">待办</span>
            <span class="syfe-pl__uninum">逾期</span>
            <span class="syfe-pl__uninum">完成率</span>
        </div>
        ${projectRows.map(p => `<div class="syfe-pl__unitrow" data-uni-project="${escapeHTML(p.key)}">
            <span class="syfe-pl__uniname"><i class="syfe-pl__ptdot" style="background:${escapeHTML(p.color)}"></i>${escapeHTML(p.name)}</span>
            <span class="syfe-pl__uninum syfe-pl__unidone">${p.done}</span>
            <span class="syfe-pl__uninum syfe-pl__unidoing">${p.doing}</span>
            <span class="syfe-pl__uninum">${p.todo}</span>
            <span class="syfe-pl__uninum${p.overdue ? " syfe-pl__uniover" : ""}">${p.overdue}</span>
            <span class="syfe-pl__uninum"><b>${p.rate}%</b></span>
        </div>`).join("")}
    </div>`;
    return `${header}
        <div class="syfe-pl__unikpis">
            <div class="syfe-pl__unikpi"><b>${donePct}%</b><span>已完成 · ${done}</span></div>
            <div class="syfe-pl__unikpi"><b>${doingPct}%</b><span>进行中 · ${doing}</span></div>
            <div class="syfe-pl__unikpi"><b>${todoPct}%</b><span>待办 · ${todo}</span></div>
            <div class="syfe-pl__unikpi is-main"><b>${donePct}%</b><span>完成率 · ${done}/${total}</span></div>
        </div>
        <div class="syfe-pl__unidonutrow">
            <div class="syfe-pl__donutrow syfe-pl__unidonutinner">
                <div class="syfe-pl__donutchart">${donutChartSVG(segments, {size: 148, thickness: 20, centerLabel: `${donePct}%`, centerSub: "完成率"})}</div>
                <div class="syfe-pl__donutside">
                    ${donutLegendHTML(segments)}
                    <div class="syfe-pl__small">共 ${total} 项任务 · 已完成 ${done} · 进行中 ${doing} · 待办 ${todo}${overdue ? ` · <span class="syfe-pl__uniover">逾期 ${overdue}</span>` : ""}</div>
                    <div class="syfe-pl__unibar" aria-hidden="true">
                        <i style="width:${donePct}%;background:#3d9a6c"></i><i style="width:${doingPct}%;background:#5b8def"></i><i style="width:${todoPct}%;background:#8a93a0"></i>
                    </div>
                </div>
            </div>
        </div>
        <h4 class="syfe-pl__unisub">按项目完成统计</h4>
        ${table}`;
}

function uniTimeHTML(): string {
    const tasks = getTasks();
    const logs = getTimeLogs();
    const projects = getProjects();
    const data = buildTimeAnalytics(tasks, logs, projects, uniStart, uniEnd);
    const header = `<div class="syfe-pl__unihead"><h4>时间与项目</h4>${uniPeriodInputs()}</div>`;
    if (!data.hasData) {
        return `${header}<div class="syfe-pl__hintline">该时间段内没有时间日志或带预估/计时的已完成任务</div>`;
    }
    const maxDaily = Math.max(1, ...data.daily.map(d => d.sec));
    const dailyBars = data.daily.map(d => `<div class="syfe-pl__unidaybar" title="${escapeHTML(d.date)} · ${escapeHTML(formatDuration(d.sec))}">
        <div class="syfe-pl__unidaybarwrap"><i style="height:${d.sec > 0 ? Math.max(4, Math.round((d.sec / maxDaily) * 100)) : 0}%"></i></div>
        <span>${escapeHTML(d.date.slice(8))}</span>
    </div>`).join("");
    return `${header}
        <div class="syfe-pl__unikpis">
            <div class="syfe-pl__unikpi is-main"><b>${escapeHTML(formatDuration(data.totalSec))}</b><span>总投入时长</span></div>
            <div class="syfe-pl__unikpi"><b>${data.activeDays}</b><span>有投入天数</span></div>
            <div class="syfe-pl__unikpi"><b>${escapeHTML(formatDuration(data.avgSecPerDay))}</b><span>日均投入</span></div>
        </div>
        <div class="syfe-pl__unidaychart">
            <div class="syfe-pl__minicharthead">每日投入分布 <span class="syfe-pl__small">日志 ${escapeHTML(formatDuration(data.logSec))} + 任务实际/预估 ${escapeHTML(formatDuration(data.declaredSec))}</span></div>
            <div class="syfe-pl__unidaybars">${dailyBars}</div>
        </div>
        <div class="syfe-pl__unitwocol">
            <div class="syfe-pl__uniprojectdonut">
                <h4 class="syfe-pl__unisub">时间分布</h4>
                ${data.donut.length ? `<div class="syfe-pl__donutrow">
                    <div class="syfe-pl__donutchart">${donutChartSVG(data.donut, {size: 140, thickness: 20, centerLabel: uniShortDuration(data.totalSec), centerSub: "总投入"})}</div>
                    <div class="syfe-pl__donutside">${donutLegendHTML(data.donut.slice(0, 8))}</div>
                </div>` : `<div class="syfe-pl__hintline">暂无项目时间分布</div>`}
            </div>
            <div class="syfe-pl__uniprojecttable">
                <h4 class="syfe-pl__unisub">项目统计</h4>
                ${projectAnalyticsTableHTML(data.projectRows, {showEmpty: true})}
            </div>
        </div>`;
}

function uniEarningsHTML(): string {
    const today = todayKey();
    const year = Number(today.slice(0, 4));
    const month = Number(today.slice(5, 7));
    const finance = getFinance();
    const data = buildPeriodEarningsAnalytics(
        finance, getTasks(), getTimeLogs(), finance.manualIncomeSources, year, uniEarnPeriod === "month" ? month : undefined,
    );
    const maxMonthly = Math.max(1, ...data.monthlyChart.map(m => m.amount));
    const maxCat = Math.max(1, ...data.byCategory.map(c => c.amount));
    const flowTotal = Math.max(1, data.income + data.expenses);
    const incomeW = Math.round((data.income / flowTotal) * 100);
    const expenseW = Math.round((data.expenses / flowTotal) * 100);
    const deltaLabel = uniEarnPeriod === "month" ? "较上月" : "较去年";
    const deltaHTML = data.delta !== 0
        ? `<span class="syfe-pl__unidelta ${data.delta > 0 ? "is-up" : "is-down"}">${data.delta > 0 ? "+" : ""}${escapeHTML(fmtYuan(data.delta))} ${deltaLabel}</span>`
        : "";
    const catHTML = data.byCategory.length
        ? data.byCategory.map(c => `<div class="syfe-pl__unicatrow">
            <span class="syfe-pl__unicaticon">${UNI_EXPENSE_ICONS[c.name] || "💸"}</span>
            <span class="syfe-pl__unicatname">${escapeHTML(c.name)}</span>
            <div class="syfe-pl__unicatbar"><i style="width:${Math.max(2, Math.round((c.amount / maxCat) * 100))}%"></i></div>
            <span class="syfe-pl__unicatamt">${escapeHTML(fmtYuan(c.amount))}</span>
        </div>`).join("")
        : `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">${uniEarnPeriod === "month" ? "本月" : "今年"}还没有支出记录</div>`;
    const monthBars = data.monthlyChart.map(m => `<div class="syfe-pl__unimonthbar" title="${escapeHTML(UNI_MONTHS[m.month - 1])} · ${escapeHTML(fmtYuan(m.amount))}">
        <div class="syfe-pl__unimonthbarwrap"><i style="height:${m.amount > 0 ? Math.max(4, Math.round((m.amount / maxMonthly) * 100)) : 0}%"></i></div>
        <span>${m.month}</span>
    </div>`).join("");
    return `<div class="syfe-pl__unihead">
            <h4>收支分析（${year} 年${uniEarnPeriod === "month" ? ` ${month} 月` : "全年"}）</h4>
            <span class="syfe-pl__seg">
                <span class="syfe-pl__segitem${uniEarnPeriod === "month" ? " is-active" : ""}" data-uni-earn-period="month">本月</span>
                <span class="syfe-pl__segitem${uniEarnPeriod === "year" ? " is-active" : ""}" data-uni-earn-period="year">全年</span>
            </span>
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-uni-goto-finance>查看财务明细 →</button>
        </div>
        <div class="syfe-pl__unifincards">
            <div class="syfe-pl__unifincard is-income"><span>收入</span><b>${escapeHTML(fmtYuan(data.income))}</b>${deltaHTML}<small>任务 ${escapeHTML(fmtYuan(data.taskIncome))} + 额外 ${escapeHTML(fmtYuan(data.manualIncome))}</small></div>
            <div class="syfe-pl__unifincard is-expense"><span>支出</span><b>${escapeHTML(fmtYuan(data.expenses))}</b><small>账本 ${escapeHTML(fmtYuan(data.ledgerExpense))}${data.goalDeposits > 0 ? ` + 储蓄存入 ${escapeHTML(fmtYuan(data.goalDeposits))}` : ""}</small></div>
            <div class="syfe-pl__unifincard is-balance"><span>结余</span><b class="${data.balance < 0 ? "is-neg" : "is-pos"}">${escapeHTML(fmtYuan(data.balance))}</b><small>收入 − 支出</small>
                <div class="syfe-pl__uniflowbar"><i style="width:${incomeW}%;background:#2f9e44"></i><i style="width:${expenseW}%;background:#e8590c"></i></div>
            </div>
        </div>
        <div class="syfe-pl__unitwocol">
            <div>
                <h4 class="syfe-pl__unisub">支出分类</h4>
                <div class="syfe-pl__unicatlist">${catHTML}</div>
            </div>
            <div>
                <h4 class="syfe-pl__unisub">${year} 年月度收入（任务 + 额外）</h4>
                <div class="syfe-pl__unimonthbars">${monthBars}</div>
            </div>
        </div>
        <div class="syfe-pl__small syfe-pl__uninote">统计口径：收入 = 已完成工作计费任务报酬 + 额外收入来源；支出 = 账本支出${data.goalDeposits > 0 ? " + 储蓄桶存入" : ""}；“额外收入来源”仅用于收入分析，不自动写入账本。</div>`;
}

function unifiedAnalyticsHTML(): string {
    const today = todayKey();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(uniStart)) uniStart = `${yearMonthOf(today)}-01`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(uniEnd)) uniEnd = today;
    if (uniEnd < uniStart) {
        const tmp = uniStart;
        uniStart = uniEnd;
        uniEnd = tmp;
    }
    const tabs: Array<["tasks" | "time" | "earnings", string]> = [
        ["tasks", "任务分析"], ["time", "时间投入"], ["earnings", "收支分析"],
    ];
    let body = "";
    if (uniTab === "tasks") body = uniTasksHTML();
    else if (uniTab === "time") body = uniTimeHTML();
    else body = uniEarningsHTML();
    return `<div class="syfe-pl__panel syfe-pl__unified" id="syfe-pl__unified">
        <div class="syfe-pl__panelhead">综合复盘 <span class="syfe-pl__small">Momentum 统一分析：任务 / 时间 / 收支</span>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__seg syfe-pl__unitabs">
                ${tabs.map(([id, label]) => `<span class="syfe-pl__segitem${uniTab === id ? " is-active" : ""}" data-uni-tab="${id}">${label}</span>`).join("")}
            </span>
        </div>
        ${body}
    </div>`;
}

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
        const unit = habitPeriod(h) === "week" ? "周" : "天";
        return `<div class="syfe-pl__habitrow">
                    <div class="syfe-pl__habitrowhead">
                        <span>${escapeHTML(h.icon)} ${escapeHTML(h.name)}</span>
                        <span class="fn__flex-1"></span>
                        <span class="syfe-pl__small">完成率 <b>${Math.round(rate * 100)}%</b></span>
                        <span class="syfe-pl__small">连续 ${streak} / 最佳 ${best} ${unit}</span>
                    </div>
                    <div class="syfe-pl__ministrip">${strip}</div>
                </div>`;
    }).join("")}</div>`}
        </div>

        <div class="syfe-pl__panel">
            <div class="syfe-pl__panelhead">任务状态分布</div>
            ${taskStatusHTML()}
        </div>

        ${unifiedAnalyticsHTML()}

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
        if (d) {
            // 跨度记在常驻容器上 —— root 每次重建会被丢弃,存它那里等于白点
            container.dataset.days = d;
            renderStatsView(ctx);
            return;
        }
        const uniTabBtn = target.closest("[data-uni-tab]") as HTMLElement | null;
        if (uniTabBtn) {
            const tab = uniTabBtn.dataset.uniTab;
            if (tab === "tasks" || tab === "time" || tab === "earnings") {
                uniTab = tab;
                renderStatsView(ctx);
            }
            return;
        }
        const earnBtn = target.closest("[data-uni-earn-period]") as HTMLElement | null;
        if (earnBtn) {
            const p = earnBtn.dataset.uniEarnPeriod;
            if (p === "month" || p === "year") {
                uniEarnPeriod = p;
                renderStatsView(ctx);
            }
            return;
        }
        if (target.closest("[data-uni-this-month]")) {
            const today = todayKey();
            uniStart = `${yearMonthOf(today)}-01`;
            uniEnd = today;
            renderStatsView(ctx);
            return;
        }
        if (target.closest("[data-uni-goto-finance]")) {
            const shell = container.closest(".syfe-pl") || document;
            (shell.querySelector('.syfe-pl__navitem[data-view="finance"]') as HTMLElement | null)?.click();
            return;
        }
    });
    root.addEventListener("change", (ev) => {
        const input = ev.target as HTMLInputElement;
        if (input.matches("[data-uni-start]")) {
            if (/^\d{4}-\d{2}-\d{2}$/.test(input.value)) uniStart = input.value;
            renderStatsView(ctx);
        } else if (input.matches("[data-uni-end]")) {
            if (/^\d{4}-\d{2}-\d{2}$/.test(input.value)) uniEnd = input.value;
            renderStatsView(ctx);
        }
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
