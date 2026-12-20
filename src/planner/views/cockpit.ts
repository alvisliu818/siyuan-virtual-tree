// 「驾驶舱」视图：Momentum Cockpit 按功能并入规划器。
// 四域环图、今日/逾期任务与快速录入、今日习惯勾选与 7 日一致性、学习主题进度、
// 近 7 日任务完成/训练时长/热量趋势、分清单完成率、饮水和记账快捷录入、开放任务列表。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addFinanceEntry,
    addNutritionWater,
    addTask,
    completeTask,
    getFinance,
    getFitness,
    getHabits,
    getLists,
    getNutrition,
    getStudies,
    getTasks,
    INBOX_LIST_ID,
    toggleCheckin,
} from "../store";
import {habitMilestoneCrossed, habitPeriod, habitStreak, habitWeekMet, habitWeeklyTarget, isHabitDoneOn, isHabitSatisfiedOn, isHabitScheduled, isHabitSkipped} from "../stats";
import {openPlannerAskDialog, openTaskDialog} from "../dialogs";
import {addDays, addMonths, dateKey, formatCNFull, todayKey, weekdayCN, yearMonthOf} from "../dates";
import {escapeHTML} from "../ui-common";
import {donutChartSVG, donutLegendHTML, barChartSVG} from "../../utils/charts";
import {TaskList} from "../types";
import {generatePlannerSummary, type SummaryPeriod, type SummaryStyle} from "../planner-ai";

let cockpitBoard = "all";
let cockpitLimit = 12;
let cockpitFinKind: "expense" | "income" = "expense";
let cockpitSummaryPeriod: SummaryPeriod = "day";
let cockpitSummaryText: string | null = null;
let cockpitSummaryUsedAi = false;
let cockpitSummaryBusy = false;
const SUMMARY_STYLE_KEY = "planner-summary-style";
const SUMMARY_EXTRA_KEY = "planner-summary-extra";
let cockpitSummaryStyle: SummaryStyle = (() => {
    try {
        const v = localStorage.getItem(SUMMARY_STYLE_KEY);
        if (v === "brief" || v === "detailed" || v === "bullets" || v === "executive" || v === "custom") return v;
    } catch {
        // ignore
    }
    return "detailed";
})();
let cockpitSummaryExtra = (() => {
    try {
        return localStorage.getItem(SUMMARY_EXTRA_KEY) || "";
    } catch {
        return "";
    }
})();

function cleanLabel(s: string): string {
    return s.replace(/^[^\p{L}\p{N}]+/u, "").trim() || s;
}

function guessFinanceCategory(kind: "expense" | "income", text: string): string {
    const t = text.toLowerCase();
    const maps: Record<string, string[]> = {
        "餐饮": ["饭", "餐", "外卖", "咖啡", "奶茶", "food"],
        "交通": ["地铁", "公交", "打车", "加油", "停车", "taxi", "bus"],
        "购物": ["买", "衣服", "淘宝", "京东", "超市", "shopping"],
        "居住": ["房租", "水电", "物业", "燃气", "rent", "bill"],
        "娱乐": ["电影", "游戏", "会员", "订阅", "movie", "game"],
        "医疗": ["药", "医院", "挂号", "体检", "hospital"],
        "学习": ["书", "课程", "培训", "考试", "book", "course"],
        "工资": ["工资", "薪水", "salary"],
        "奖金": ["奖金", "年终", "绩效", "bonus"],
        "理财": ["利息", "基金", "股票", "分红", "interest"],
        "兼职": ["兼职", "外包", "副业", "freelance"],
    };
    if (!t.trim()) return kind === "income" ? "其他" : "其他";
    for (const [cat, kws] of Object.entries(maps)) {
        if (kind === "income" && ["餐饮", "交通", "购物", "居住", "娱乐", "医疗", "学习"].includes(cat)) continue;
        if (kind === "expense" && ["工资", "奖金", "理财", "兼职"].includes(cat)) continue;
        if (kws.some(k => t.includes(k))) return cat;
    }
    return "其他";
}

function donutBlock(segments: Array<{label: string; value: number; color: string}>): string {
    const valid = segments.filter(s => s.value > 0);
    if (!valid.length) return `<div class="syfe-cockpit__empty">暂无数据</div>`;
    return `<div class="syfe-cockpit__donut">${donutChartSVG(valid, {size: 112, thickness: 15, centerLabel: String(valid.reduce((s, x) => s + x.value, 0)), centerSub: "总计"})}${donutLegendHTML(valid)}</div>`;
}

export function renderCockpit(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const today = todayKey();
    const monthKey = yearMonthOf(today);
    const lists = getLists();
    const listMap = new Map(lists.map(l => [l.id, l]));
    const tasks = getTasks();
    const openTasks = tasks.filter(t => t.status !== "done");
    const habits = getHabits(false);
    const fitness = getFitness();
    const nutrition = getNutrition();
    const studies = getStudies();
    if (cockpitBoard !== "all" && !listMap.has(cockpitBoard)) cockpitBoard = "all";
    const last7 = Array.from({length: 7}, (_, i) => addDays(today, -6 + i));

    const hour = new Date().getHours();
    const greet = hour < 6 ? "夜深了" : hour < 12 ? "早上好" : hour < 18 ? "下午好" : "晚上好";

    // 四域环图
    const splitNames = new Map(fitness.splits.map(s => [s.id, s.name]));
    const workoutBySplit = new Map<string, number>();
    for (const w of fitness.workouts) {
        if (!w.date.startsWith(monthKey)) continue;
        const n = splitNames.get(w.split) || w.split;
        workoutBySplit.set(n, (workoutBySplit.get(n) || 0) + 1);
    }
    const splitColors = ["#2f9e44", "#3b82f6", "#f08c00", "#9c36b5", "#0c8599"];
    const workoutSegs = [...workoutBySplit.entries()].map(([label, value], i) => ({label, value, color: splitColors[i % splitColors.length]}));

    const statusNames: Record<string, string> = {todo: "待办", doing: "进行中", done: "已完成"};
    const statusColors: Record<string, string> = {todo: "#f08c00", doing: "#3b82f6", done: "#2f9e44"};
    const taskSegs = (["todo", "doing", "done"] as const).map(st => ({
        label: statusNames[st],
        value: tasks.filter(t => (t.status || "todo") === st).length,
        color: statusColors[st],
    }));

    const doneColId = studies.columns.some(c => c.id === "done") ? "done" : studies.columns[studies.columns.length - 1]?.id;
    const studyColors = ["#7c3aed", "#3b82f6", "#16a34a", "#f59e0b", "#ef4444"];
    const studySegs = studies.columns.map((col, i) => ({
        label: cleanLabel(col.name),
        value: studies.cards.filter(c => (studies.columns.some(x => x.id === c.status) ? c.status : studies.columns[0].id) === col.id).length,
        color: studyColors[i % studyColors.length],
    }));

    const habitDoneToday = habits.filter(h => isHabitScheduled(h, today) && isHabitSatisfiedOn(h, today)).length;
    const habitSegs = [
        {label: "已完成", value: habitDoneToday, color: "#2f9e44"},
        {label: "未完成", value: Math.max(0, habits.length - habitDoneToday), color: "#adb5bd"},
    ];

    // 今日/逾期任务与开放任务
    const dueTasks = openTasks
        .filter(t => t.due && t.due <= today)
        .sort((a, b) => (a.due || "").localeCompare(b.due || "") || (b.priority || 0) - (a.priority || 0));
    const filteredOpen = openTasks
        .filter(t => cockpitBoard === "all" || t.listId === cockpitBoard)
        .sort((a, b) => {
            const ad = a.due || "9999-99-99", bd = b.due || "9999-99-99";
            return ad.localeCompare(bd) || (b.priority || 0) - (a.priority || 0) || b.createdAt - a.createdAt;
        });
    const shownOpen = filteredOpen.slice(0, cockpitLimit);
    const openByList = new Map<string, typeof openTasks>();
    for (const t of shownOpen) {
        const lid = listMap.has(t.listId) ? t.listId : INBOX_LIST_ID;
        if (!openByList.has(lid)) openByList.set(lid, []);
        openByList.get(lid)!.push(t);
    }

    // 今日习惯 + 最近 7 天一致性
    const habitWeek = last7.map(d => {
        const scheduled = habits.filter(h => isHabitScheduled(h, d));
        const done = scheduled.filter(h => isHabitSatisfiedOn(h, d)).length;
        return {d, scheduled: scheduled.length, done};
    });

    // 学习主题进度
    const studyTopicNames = new Set<string>();
    for (const t of studies.topics) studyTopicNames.add(t.name);
    for (const c of studies.cards) if (c.topic) studyTopicNames.add(c.topic);
    const studyTopicRows = [...studyTopicNames].map(name => {
        const cards = studies.cards.filter(c => c.topic === name);
        const done = doneColId ? cards.filter(c => (studies.columns.some(x => x.id === c.status) ? c.status : studies.columns[0].id) === doneColId).length : 0;
        return {name, done, total: cards.length};
    }).filter(r => r.total > 0);

    // 近 7 日趋势
    const completedByDay = last7.map(d => ({
        label: d.slice(5),
        value: tasks.filter(t => t.status === "done" && dateKey(new Date(t.doneAt || t.updatedAt || t.createdAt)).slice(0, 10) === d).length,
    }));
    const fitnessByDay = last7.map(d => ({
        label: d.slice(5),
        value: fitness.workouts.filter(w => w.date === d).reduce((s, w) => s + (w.duration || 0), 0),
    }));
    const calByDay = last7.map(d => ({
        label: d.slice(5),
        value: Math.round(nutrition.logs.filter(l => l.date === d).reduce((s, l) => s + l.items.reduce((x, it) => x + (it.cal || 0), 0), 0)),
    }));

    // 分清单完成率
    const boardRows = lists.map(list => {
        const all = tasks.filter(t => (t.listId || INBOX_LIST_ID) === list.id);
        const done = all.filter(t => t.status === "done").length;
        const pct = all.length ? Math.round((done / all.length) * 100) : 0;
        return {list, all: all.length, done, pct};
    });

    // 财务近 6 月净收支
    const months = Array.from({length: 6}, (_, i) => addMonths(today, i - 5).slice(0, 7));
    const financeEntries = getFinance().entries;
    const monthNet = months.map(m => {
        const inc = financeEntries.filter(e => e.kind === "income" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0);
        const exp = financeEntries.filter(e => e.kind === "expense" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0);
        return {m, net: Math.round((inc - exp) * 100) / 100, inc: Math.round(inc * 100) / 100, exp: Math.round(exp * 100) / 100};
    });
    const maxAbsNet = Math.max(1, ...monthNet.map(x => Math.abs(x.net)));
    const waterToday = nutrition.water[today] || 0;

    container.innerHTML = `<div class="syfe-cockpit">
        <div class="syfe-cockpit__hero">
            <div>
                <div class="syfe-cockpit__greet">${greet} 👋</div>
                <div class="syfe-pl__small">${escapeHTML(formatCNFull(today))} · ${escapeHTML(weekdayCN(today))} · 开放任务 ${openTasks.length} · 今日到期/逾期 ${dueTasks.length}</div>
            </div>
            <div class="syfe-cockpit__heroStats">
                <span>今日习惯 <b>${habitDoneToday}/${habits.length}</b></span>
                <span>本月训练 <b>${fitness.workouts.filter(w => w.date.startsWith(monthKey)).length}</b></span>
                <span>学习卡片 <b>${studies.cards.length}</b></span>
            </div>
        </div>

        <div class="syfe-cockpit__panel syfe-cockpit__ai">
            <div class="syfe-cockpit__panelhead">
                <span>✨ AI 复盘总结</span>
                <span class="syfe-pl__seg">
                    ${(["day", "week", "month"] as const).map(p => `<span class="syfe-pl__segitem${cockpitSummaryPeriod === p ? " is-active" : ""}" data-cockpit-period="${p}">${p === "day" ? "日报" : p === "week" ? "周报" : "月报"}</span>`).join("")}
                </span>
                <span class="fn__flex-1"></span>
                <select class="b3-select syfe-pl__minibtn syfe-cockpit__stylesel" id="cockpit-ai-style" title="总结风格">
                    ${([
                        ["brief", "简要"],
                        ["detailed", "详细"],
                        ["bullets", "要点"],
                        ["executive", "高管摘要"],
                        ["custom", "自定义"],
                    ] as Array<[SummaryStyle, string]>).map(([v, label]) => `<option value="${v}"${cockpitSummaryStyle === v ? " selected" : ""}>${label}</option>`).join("")}
                </select>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" id="cockpit-ai-ask" title="基于规划器数据多轮提问">问 AI</button>
                ${cockpitSummaryText ? `<button class="b3-button b3-button--outline syfe-pl__minibtn" id="cockpit-ai-copy">复制</button>` : ""}
                <button class="b3-button b3-button--outline syfe-pl__minibtn" id="cockpit-ai-run">${cockpitSummaryBusy ? "生成中…" : "生成总结"}</button>
            </div>
            <div class="syfe-cockpit__aiopts">
                <input class="b3-text-field syfe-cockpit__extra" id="cockpit-ai-extra" autocomplete="off" value="${escapeHTML(cockpitSummaryExtra)}" placeholder="${cockpitSummaryStyle === "custom" ? "自定义风格：如 用表格对比本周任务、习惯与财务重点" : "额外指令（可选）：如 重点分析财务与习惯变化"}">
            </div>
            ${cockpitSummaryText
        ? `<pre class="syfe-cockpit__aitext">${escapeHTML(cockpitSummaryText)}</pre><div class="syfe-pl__small">${cockpitSummaryUsedAi ? "由当前 AI 模型基于规划器数据生成" : "未配置 AI 模型，已使用本地统计摘要"}</div>`
        : `<div class="syfe-pl__small">按日 / 周 / 月汇总习惯打卡、任务、专注、财务、健身、热量与体重；支持简要、详细、要点、高管摘要与自定义风格，并可追加额外指令。</div>`}
        </div>

        <div class="syfe-cockpit__donuts">
            <div class="syfe-cockpit__panel"><div class="syfe-cockpit__panelhead">本月训练分布</div>${donutBlock(workoutSegs)}</div>
            <div class="syfe-cockpit__panel"><div class="syfe-cockpit__panelhead">任务状态</div>${donutBlock(taskSegs)}</div>
            <div class="syfe-cockpit__panel"><div class="syfe-cockpit__panelhead">学习进度</div>${donutBlock(studySegs)}</div>
            <div class="syfe-cockpit__panel"><div class="syfe-cockpit__panelhead">今日习惯</div>${donutBlock(habitSegs)}</div>
        </div>

        <div class="syfe-cockpit__cols">
            <div class="syfe-cockpit__col">
                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>今日与逾期任务</span><span class="syfe-pl__small">${dueTasks.length} 条</span></div>
                    <div class="syfe-cockpit__capture">
                        <input class="b3-text-field" id="cockpit-task-input" placeholder="快速添加今天的任务，回车保存">
                        <button class="b3-button b3-button--outline" id="cockpit-task-add">添加</button>
                    </div>
                    <div class="syfe-cockpit__rows">
                        ${dueTasks.length ? dueTasks.slice(0, 12).map(t => `<div class="syfe-cockpit__row" data-cockpit-task="${escapeHTML(t.id)}">
                            <span class="syfe-cockpit__check" data-cockpit-done="${escapeHTML(t.id)}" title="完成">○</span>
                            <span class="syfe-cockpit__rowtitle" data-cockpit-open="${escapeHTML(t.id)}">${escapeHTML(t.title)}</span>
                            <span class="syfe-cockpit__due${t.due && t.due < today ? " is-overdue" : ""}">${t.due === today ? "今天" : escapeHTML(t.due || "")}</span>
                        </div>`).join("") : `<div class="syfe-cockpit__empty">今天没有到期任务 🎉</div>`}
                    </div>
                </div>

                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>今日习惯</span><span class="syfe-pl__small">点击圆点打卡 / 取消（戒除习惯为记录破戒）</span></div>
                    <div class="syfe-cockpit__rows">
                        ${habits.length ? habits.slice(0, 8).map(h => {
        const done = !isHabitSkipped(h, today) && isHabitSatisfiedOn(h, today);
        const quit = h.kind === "quit";
        const weekly = habitPeriod(h) === "week";
        const tip = weekly && done && !isHabitDoneOn(h.id, today)
            ? `本周 ${habitWeeklyTarget(h)} 次目标已完成`
            : quit ? (done ? "撤销今日破戒记录" : "记录今日破戒") : (done ? "取消今日打卡" : "今日打卡");
        return `<div class="syfe-cockpit__row">
                            <span class="syfe-cockpit__check${done ? " is-done" : ""}" data-cockpit-habit="${escapeHTML(h.id)}" title="${tip}">${done ? "●" : "○"}</span>
                            <span class="syfe-cockpit__rowtitle">${escapeHTML(h.icon)} ${escapeHTML(h.name)}</span>
                            <span class="syfe-pl__small">${quit ? `🚫 无破戒 ${habitStreak(h)} 天` : weekly ? `📅 每周 ${habitWeeklyTarget(h)} 次 · 🔥 ${habitStreak(h)} 周` : `🔥 ${habitStreak(h)} 天`}</span>
                        </div>`;
    }).join("") : `<div class="syfe-cockpit__empty">还没有习惯，可在「习惯」视图创建</div>`}
                    </div>
                    <div class="syfe-cockpit__weekbars">
                        ${habitWeek.map(w => {
        const pct = w.scheduled ? Math.round((w.done / w.scheduled) * 100) : 0;
        return `<div class="syfe-cockpit__weekcol" title="${w.d} ${w.done}/${w.scheduled}">
                            <div class="syfe-cockpit__weekbar"><i style="height:${pct}%"></i></div>
                            <span>${w.d === today ? "今" : w.d.slice(8)}</span>
                        </div>`;
    }).join("")}
                    </div>
                    <div class="syfe-pl__small">近 7 天习惯完成率（按排班天数）</div>
                </div>

                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>学习主题进度</span><span class="syfe-pl__small">${studyTopicRows.length} 个主题</span></div>
                    ${studyTopicRows.length ? studyTopicRows.map(r => {
        const pct = r.total ? Math.round((r.done / r.total) * 100) : 0;
        return `<div class="syfe-cockpit__progrow">
                            <div class="syfe-cockpit__proghead"><span>${escapeHTML(r.name)}</span><span>${r.done}/${r.total}</span></div>
                            <div class="syfe-cockpit__progtrack"><i style="width:${pct}%"></i></div>
                        </div>`;
    }).join("") : `<div class="syfe-cockpit__empty">还没有学习卡片，可在「学习」视图添加</div>`}
                </div>
            </div>

            <div class="syfe-cockpit__col">
                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>近 7 天完成任务</span><span class="syfe-pl__small">${completedByDay.reduce((s, p) => s + p.value, 0)} 条</span></div>
                    ${barChartSVG(completedByDay, {width: 340, height: 130, color: "#2f9e44", unit: " 条"})}
                </div>
                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>分清单完成率</span><span class="syfe-pl__small">${lists.length} 个清单</span></div>
                    ${boardRows.length ? boardRows.map(r => `<div class="syfe-cockpit__progrow">
                        <div class="syfe-cockpit__proghead"><span>${escapeHTML(r.list.icon || "📋")} ${escapeHTML(r.list.name)}</span><span>${r.done}/${r.all} · ${r.pct}%</span></div>
                        <div class="syfe-cockpit__progtrack"><i style="width:${r.pct}%;background:${escapeHTML(r.list.color || "#4c8bff")}"></i></div>
                    </div>`).join("") : `<div class="syfe-cockpit__empty">暂无清单</div>`}
                </div>
                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>近 7 天训练时长</span><span class="syfe-pl__small">${fitnessByDay.reduce((s, p) => s + p.value, 0)} 分钟</span></div>
                    ${fitnessByDay.some(p => p.value > 0) ? barChartSVG(fitnessByDay, {width: 340, height: 130, color: "#0c8599", unit: " 分钟"}) : `<div class="syfe-cockpit__empty">近 7 天还没有训练记录</div>`}
                </div>
                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>近 7 天热量摄入</span><span class="syfe-pl__small">目标 ${nutrition.targets.calories} kcal/天</span></div>
                    ${calByDay.some(p => p.value > 0) ? barChartSVG(calByDay, {width: 340, height: 130, color: "#f08c00", unit: " kcal"}) : `<div class="syfe-cockpit__empty">近 7 天还没有饮食记录</div>`}
                    <div class="syfe-cockpit__waterrow">
                        <span>💧 今日饮水 <b>${waterToday}</b> / ${nutrition.targets.waterMl} ml</span>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cockpit-water="250">+250 ml</button>
                        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cockpit-water="500">+500 ml</button>
                    </div>
                </div>
                <div class="syfe-cockpit__panel">
                    <div class="syfe-cockpit__panelhead"><span>财务近 6 月净收支</span><span class="syfe-pl__small">绿盈 / 红亏</span></div>
                    <div class="syfe-cockpit__mbars">
                        ${monthNet.map(x => `<div class="syfe-cockpit__mbar">
                            <span class="syfe-pl__small">${escapeHTML(x.m.slice(2))}</span>
                            <div class="syfe-cockpit__mtrack"><i style="width:${Math.round((Math.abs(x.net) / maxAbsNet) * 100)}%;background:${x.net >= 0 ? "#2f9e44" : "#e03131"}"></i></div>
                            <span class="syfe-cockpit__mval" style="color:${x.net >= 0 ? "#2f9e44" : "#e03131"}">${x.net >= 0 ? "+" : ""}${x.net}</span>
                        </div>`).join("")}
                    </div>
                    <div class="syfe-cockpit__finrow">
                        <span class="syfe-pl__small">快速记一笔</span>
                        <button type="button" class="syfe-cockpit__kindbtn${cockpitFinKind === "expense" ? " is-active" : ""}" data-cockpit-finkind="expense">支出</button>
                        <button type="button" class="syfe-cockpit__kindbtn${cockpitFinKind === "income" ? " is-active" : ""}" data-cockpit-finkind="income">收入</button>
                        <input class="b3-text-field syfe-cockpit__w80" id="cockpit-fin-amount" type="number" min="0" step="0.01" placeholder="金额">
                        <input class="b3-text-field syfe-cockpit__flex" id="cockpit-fin-note" placeholder="备注/分类（可自动识别）">
                        <button class="b3-button b3-button--outline syfe-pl__minibtn" id="cockpit-fin-add">记一笔</button>
                    </div>
                </div>
            </div>

            <div class="syfe-cockpit__col">
                <div class="syfe-cockpit__panel syfe-cockpit__openpanel">
                    <div class="syfe-cockpit__panelhead"><span>开放任务</span><span class="syfe-pl__small">${filteredOpen.length} 条</span></div>
                    <div class="syfe-cockpit__boardrow">
                        <select class="b3-select" id="cockpit-board">
                            <option value="all"${cockpitBoard === "all" ? " selected" : ""}>全部清单 (${openTasks.length})</option>
                            ${lists.map(l => `<option value="${escapeHTML(l.id)}"${cockpitBoard === l.id ? " selected" : ""}>${escapeHTML(l.icon || "📋")} ${escapeHTML(l.name)}</option>`).join("")}
                        </select>
                    </div>
                    ${shownOpen.length ? Array.from(openByList.entries()).map(([lid, group]) => {
        const list: TaskList | undefined = listMap.get(lid);
        return `<div class="syfe-cockpit__group">
                            <div class="syfe-cockpit__grouphead"><span>${escapeHTML(list?.icon || "📋")} ${escapeHTML(list?.name || "待办")}</span><span class="syfe-pl__small">${group.length}</span></div>
                            ${group.map(t => `<div class="syfe-cockpit__row">
                                <span class="syfe-cockpit__check" data-cockpit-done="${escapeHTML(t.id)}" title="完成">○</span>
                                <span class="syfe-cockpit__rowtitle" data-cockpit-open="${escapeHTML(t.id)}">${escapeHTML(t.title)}</span>
                                ${t.due ? `<span class="syfe-cockpit__due${t.due < today ? " is-overdue" : ""}">${escapeHTML(t.due.slice(5))}</span>` : ""}
                            </div>`).join("")}
                        </div>`;
    }).join("") : `<div class="syfe-cockpit__empty">没有开放任务</div>`}
                    ${filteredOpen.length > shownOpen.length ? `<button class="b3-button b3-button--outline syfe-cockpit__more" id="cockpit-more">加载更多（还有 ${filteredOpen.length - shownOpen.length} 条）</button>` : ""}
                </div>
            </div>
        </div>
    </div>`;

    bindCockpitEvents(ctx, today);
}

function bindCockpitEvents(ctx: ViewCtx, today: string): void {
    const {plugin, container} = ctx;
    const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
    const refresh = () => renderCockpit(ctx);

    const addTodayTask = () => {
        const input = q("#cockpit-task-input") as HTMLInputElement | null;
        const title = input?.value.trim() || "";
        if (!title) return;
        addTask(plugin, {title, listId: INBOX_LIST_ID, due: today});
        input!.value = "";
        refresh();
    };
    q("#cockpit-task-add")?.addEventListener("click", addTodayTask);
    q("#cockpit-task-input")?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            addTodayTask();
        }
    });

    q("#cockpit-board")?.addEventListener("change", (ev) => {
        cockpitBoard = (ev.target as HTMLSelectElement).value || "all";
        cockpitLimit = 12;
        refresh();
    });
    q("#cockpit-more")?.addEventListener("click", () => {
        cockpitLimit += 20;
        refresh();
    });

    container.querySelectorAll("[data-cockpit-water]").forEach(btn => {
        btn.addEventListener("click", () => {
            addNutritionWater(plugin, today, Number((btn as HTMLElement).dataset.cockpitWater) || 0);
            refresh();
        });
    });

    container.querySelectorAll("[data-cockpit-finkind]").forEach(btn => {
        btn.addEventListener("click", () => {
            cockpitFinKind = (btn as HTMLElement).dataset.cockpitFinkind === "income" ? "income" : "expense";
            refresh();
        });
    });
    q("#cockpit-fin-add")?.addEventListener("click", () => {
        const amount = Number((q("#cockpit-fin-amount") as HTMLInputElement | null)?.value) || 0;
        if (amount <= 0) {
            showMessage("请输入大于 0 的金额", 1800, "error");
            return;
        }
        const note = (q("#cockpit-fin-note") as HTMLInputElement | null)?.value.trim() || "";
        const category = guessFinanceCategory(cockpitFinKind, note);
        const entry = addFinanceEntry(plugin, {kind: cockpitFinKind, amount, category, note, date: today});
        if (entry) showMessage(`已记一笔：${entry.category} ${entry.kind === "income" ? "+" : "-"}${entry.amount}`, 1800, "info");
        refresh();
    });

    q("#cockpit-ai-copy")?.addEventListener("click", () => {
        if (!cockpitSummaryText) return;
        void navigator.clipboard.writeText(cockpitSummaryText)
            .then(() => showMessage("已复制复盘总结", 1600, "info"))
            .catch(() => showMessage("复制失败", 2000, "error"));
    });
    container.querySelectorAll("[data-cockpit-period]").forEach(el => {
        el.addEventListener("click", () => {
            const p = (el as HTMLElement).dataset.cockpitPeriod;
            if (p === "day" || p === "week" || p === "month") {
                cockpitSummaryPeriod = p;
                refresh();
            }
        });
    });
    q("#cockpit-ai-ask")?.addEventListener("click", () => openPlannerAskDialog(plugin));
    q("#cockpit-ai-style")?.addEventListener("change", (ev) => {
        const v = (ev.target as HTMLSelectElement).value;
        if (v === "brief" || v === "detailed" || v === "bullets" || v === "executive" || v === "custom") {
            cockpitSummaryStyle = v;
            try {
                localStorage.setItem(SUMMARY_STYLE_KEY, v);
            } catch {
                // ignore
            }
            refresh();
        }
    });
    const extraInput = q("#cockpit-ai-extra") as HTMLInputElement | null;
    if (extraInput) {
        extraInput.addEventListener("input", () => {
            cockpitSummaryExtra = extraInput.value;
            try {
                localStorage.setItem(SUMMARY_EXTRA_KEY, cockpitSummaryExtra);
            } catch {
                // ignore
            }
        });
    }
    q("#cockpit-ai-run")?.addEventListener("click", () => {
        if (cockpitSummaryBusy) return;
        cockpitSummaryBusy = true;
        refresh();
        const extra = cockpitSummaryExtra.trim();
        void generatePlannerSummary(plugin, cockpitSummaryPeriod, {
            style: cockpitSummaryStyle,
            customStyle: cockpitSummaryStyle === "custom" ? extra : undefined,
            extraPrompt: cockpitSummaryStyle === "custom" ? undefined : extra,
        }).then(res => {
            cockpitSummaryText = res.text;
            cockpitSummaryUsedAi = res.usedAi;
            showMessage(res.usedAi ? "AI 总结已生成" : "已生成本地统计摘要（配置 AI 模型后可增强）", 2000, "info");
        }).catch((e) => {
            showMessage(`生成失败：${(e as Error)?.message || e}`, 2400, "error");
        }).finally(() => {
            cockpitSummaryBusy = false;
            refresh();
        });
    });

    // 任务与习惯的点击委托
    container.querySelector(".syfe-cockpit")?.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const done = target.closest("[data-cockpit-done]") as HTMLElement | null;
        if (done) {
            const id = done.dataset.cockpitDone || "";
            if (id) completeTask(plugin, id, true);
            refresh();
            return;
        }
        const open = target.closest("[data-cockpit-open]") as HTMLElement | null;
        if (open) {
            const id = open.dataset.cockpitOpen || "";
            const task = getTasks().find(t => t.id === id);
            if (task) openTaskDialog(plugin, task, refresh);
            return;
        }
        const habit = target.closest("[data-cockpit-habit]") as HTMLElement | null;
        if (habit) {
            const id = habit.dataset.cockpitHabit || "";
            const h = id ? getHabits(true).find(x => x.id === id) : undefined;
            if (h) {
                const period = habitPeriod(h);
                if (period === "week" && habitWeekMet(h, today) && !isHabitDoneOn(id, today)) {
                    showMessage(`「${h.name}」本周 ${habitWeeklyTarget(h)} 次目标已完成`);
                    return;
                }
                const beforeStreak = habitStreak(h, today);
                toggleCheckin(plugin, id, today);
                const milestone = habitMilestoneCrossed(beforeStreak, habitStreak(h, today), period);
                if (milestone) {
                    showMessage(`🔥「${h.name}」连续 ${milestone} ${period === "week" ? "周" : "天"}了`);
                }
            }
            refresh();
        }
    });
}