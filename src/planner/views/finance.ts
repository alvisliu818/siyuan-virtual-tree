// 「财务」视图：Momentum Finances 按功能并入规划器。
// 收支流水分录、月度汇总、预算进度、支出分类环图、近 6 个月收入/支出趋势、明细删除、CSV 导出与月报复制。
import {confirm, showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addFinanceEntry,
    addRecurringItem,
    addSavingsBucket,
    addSavingsContribution,
    applyRecurringToMonth,
    deleteFinanceEntry,
    deleteRecurringItem,
    deleteSavingsBucket,
    getFinance,
    getSavingsBuckets,
    getTasks,
    getTimeLogs,
    recurringDatesInMonth,
    recurringMonthlyEquivalent,
    savingsBalance,
    seedRecurringTemplate,
    setFinanceBudget,
    setFinanceIncomeMode,
    setFinanceManualIncome,
    setFinanceStartingBalance,
    updateRecurringItem,
    updateSavingsBucket,
} from "../store";
import {addMonths, formatCNFull, todayKey, yearMonthOf} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {FinanceEntry, FinanceIncomeMode, FinanceKind} from "../types";
import {
    donutChartSVG,
    donutLegendHTML,
    lineChartSVG,
    multiLineChartSVG,
    ringProgressSVG,
} from "../../utils/charts";
import {RecurringItem, SavingsBucket} from "../types";
import {generateFinanceInsights, parseExpenseWithAi} from "../planner-ai";
import {collectMonthWorkEarnings} from "../task-pay";
import {
    describeMonthIncome,
    incomeModeShortLabel,
    resolveMonthIncome,
} from "../finance-income";
import {buildFinanceWorkbook, financeWorkbookFileName} from "../finance-excel";
import {buildFinanceMonthReportMarkdown} from "../finance-report";
import {createDocWithMd, lsNotebooks, postJSON, querySQL} from "../../api/file";

let currentMonth = yearMonthOf(todayKey());
let financeInsights: {month: string; text: string; usedAi: boolean} | null = null;
let financeInsightsBusy = false;
let currentKind: FinanceKind = "expense";
let bucketAddOpen = false;
let bucketEditId: string | null = null;
let bucketContribId: string | null = null;
let recurringForm: {id: string | null} | null = null;
const recurringOpenWeeks = new Set<number>([1]);

const BUCKET_COLORS = ["#2f9e44", "#f59e0b", "#8b5cf6", "#e64980", "#0c8599", "#eab308"];
const REC_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

interface CategoryDef {
    name: string;
    icon: string;
    keywords: string[];
}

const EXPENSE_CATEGORIES: CategoryDef[] = [
    {name: "餐饮", icon: "🍔", keywords: ["饭", "餐", "外卖", "咖啡", "奶茶", "早餐", "午餐", "晚餐", "food", "cafe", "restaurant"]},
    {name: "交通", icon: "🚕", keywords: ["地铁", "公交", "打车", "出租车", "加油", "停车", "高铁", "机票", "taxi", "bus", "fuel", "parking"]},
    {name: "购物", icon: "🛍️", keywords: ["买", "衣服", "鞋", "淘宝", "京东", "超市", "日用品", "shopping", "clothes", "store"]},
    {name: "居住", icon: "🏠", keywords: ["房租", "水电", "物业", "燃气", "宽带", "家具", "rent", "utility", "bill"]},
    {name: "娱乐", icon: "🎬", keywords: ["电影", "游戏", "会员", "订阅", "唱歌", "旅游", "演出", "movie", "game", "subscription"]},
    {name: "医疗", icon: "💊", keywords: ["药", "医院", "挂号", "体检", "牙医", "医保", "hospital", "medicine", "doctor"]},
    {name: "学习", icon: "📚", keywords: ["书", "课程", "培训", "考试", "文具", "book", "course", "study"]},
    {name: "人情", icon: "🎁", keywords: ["礼物", "红包", "请客", "份子", "gift", "present"]},
    {name: "通讯", icon: "📱", keywords: ["话费", "流量", "手机", "phone", "mobile"]},
    {name: "其他", icon: "📦", keywords: []},
];

const INCOME_CATEGORIES: CategoryDef[] = [
    {name: "工资", icon: "💰", keywords: ["工资", "薪水", "salary", "payroll"]},
    {name: "奖金", icon: "🏆", keywords: ["奖金", "年终", "绩效", "bonus"]},
    {name: "理财", icon: "📈", keywords: ["利息", "基金", "股票", "分红", "收益", "interest", "dividend"]},
    {name: "兼职", icon: "💼", keywords: ["兼职", "外包", "副业", "freelance"]},
    {name: "红包", icon: "🧧", keywords: ["红包", "礼金", "red packet"]},
    {name: "其他", icon: "💵", keywords: []},
];

const CAT_COLORS = ["#4c8bff", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599", "#e8590c", "#868e96", "#d6336c", "#5c7cfa", "#37b24d"];

function categoriesOf(kind: FinanceKind): CategoryDef[] {
    return kind === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
}

function categoryIcon(kind: FinanceKind, name: string): string {
    const list = categoriesOf(kind);
    return list.find(c => c.name === name)?.icon || (kind === "income" ? "💵" : "📦");
}

function guessCategory(kind: FinanceKind, text: string): string {
    const list = categoriesOf(kind);
    const needle = String(text || "").toLowerCase();
    if (!needle.trim()) return list[0].name;
    for (const cat of list) {
        if (cat.name === "其他") continue;
        if (cat.name.toLowerCase().includes(needle) || needle.includes(cat.name.toLowerCase())) return cat.name;
        if (cat.keywords.some(k => needle.includes(k))) return cat.name;
    }
    return "其他";
}

function fmtMoney(n: number): string {
    const v = Math.round((Number(n) || 0) * 100) / 100;
    return `¥${v.toLocaleString("zh-CN", {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
}

function fmtShort(n: number): string {
    const v = Number(n) || 0;
    if (Math.abs(v) >= 10000) return `¥${(v / 10000).toFixed(1)}万`;
    if (Math.abs(v) >= 1000) return `¥${(v / 1000).toFixed(1)}k`;
    return fmtMoney(v);
}

function monthTitle(key: string): string {
    const [y, m] = key.split("-");
    return `${y} 年 ${Number(m)} 月`;
}

function changeMonth(ctx: ViewCtx, delta: number): void {
    currentMonth = addMonths(`${currentMonth}-01`, delta).slice(0, 7);
    renderFinance(ctx);
}

export function renderFinance(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const finance = getFinance();
    const today = todayKey();
    if (!/^\d{4}-\d{2}$/.test(currentMonth)) currentMonth = yearMonthOf(today);

    const monthEntries = finance.entries
        .filter(e => e.date.startsWith(currentMonth))
        .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    const expense = monthEntries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0);
    const budget = finance.budgets[currentMonth] || 0;
    const budgetRatio = budget > 0 ? expense / budget : 0;
    const tasks = getTasks();
    const logs = getTimeLogs();
    const monthWork = collectMonthWorkEarnings(tasks, logs, currentMonth);
    const workCache = new Map<string, ReturnType<typeof collectMonthWorkEarnings>>();
    workCache.set(currentMonth, monthWork);
    const workFor = (m: string) => {
        if (m === currentMonth) return monthWork;
        let w = workCache.get(m);
        if (!w) {
            w = collectMonthWorkEarnings(tasks, logs, m);
            workCache.set(m, w);
        }
        return w;
    };
    const incomeBreakdown = resolveMonthIncome(finance, currentMonth, monthWork);
    const income = incomeBreakdown.total;
    const balance = income - expense;

    // 收入口径覆盖的月份范围（含账本、口径设置、手动覆盖与切换到的月份）
    const firstMonthKey = (() => {
        let min = currentMonth;
        let max = currentMonth;
        const bump = (k: string) => {
            if (!/^\d{4}-\d{2}$/.test(k)) return;
            if (k < min) min = k;
            if (k > max) max = k;
        };
        for (const e of finance.entries) bump(String(e.date || "").slice(0, 7));
        for (const k of Object.keys(finance.incomeModes || {})) bump(k);
        for (const k of Object.keys(finance.manualIncome || {})) bump(k);
        return {min, max};
    })();
    const allMonths: string[] = [];
    for (let cur = firstMonthKey.min; cur <= firstMonthKey.max && allMonths.length < 600; cur = addMonths(`${cur}-01`, 1).slice(0, 7)) {
        allMonths.push(cur);
    }
    const incomeByMonth = new Map<string, number>();
    for (const m of allMonths) incomeByMonth.set(m, resolveMonthIncome(finance, m, workFor(m)).total);
    const incomeFor = (m: string) => incomeByMonth.has(m)
        ? incomeByMonth.get(m)!
        : resolveMonthIncome(finance, m, workFor(m)).total;

    // 支出分类聚合
    const byCat = new Map<string, number>();
    for (const e of monthEntries) {
        if (e.kind !== "expense") continue;
        byCat.set(e.category, (byCat.get(e.category) || 0) + e.amount);
    }
    const catRows = [...byCat.entries()].sort((a, b) => b[1] - a[1]);
    const segments = catRows.map(([label, value], i) => ({
        label,
        value,
        color: CAT_COLORS[i % CAT_COLORS.length],
    }));

    // 近 6 个月趋势
    const trendMonths = Array.from({length: 6}, (_, i) => addMonths(`${currentMonth}-01`, i - 5).slice(0, 7));
    const monthIncome = trendMonths.map(m => incomeFor(m));
    const monthExpense = trendMonths.map(m => finance.entries.filter(e => e.kind === "expense" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0));
    const labels = trendMonths.map(m => `${Number(m.slice(5))}月`);

    const cats = categoriesOf(currentKind);
    const defaultCat = cats[0].name;

    // 净资产：初始余额 + 全部月份（按各月收入口径）收入 − 全部历史支出
    const startingBalance = finance.startingBalance || 0;
    const allIncome = Math.round([...incomeByMonth.values()].reduce((s, v) => s + v, 0) * 100) / 100;
    const allExpense = Math.round(finance.entries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0) * 100) / 100;
    const netWorth = Math.round((startingBalance + allIncome - allExpense) * 100) / 100;
    const nwMonths = Array.from({length: 13}, (_, i) => addMonths(`${currentMonth}-01`, i - 12).slice(0, 7));
    const nwCumIncome: Array<{label: string; value: number}> = [];
    const nwCumExpense: Array<{label: string; value: number}> = [];
    const nwPoints = nwMonths.map(m => {
        const upInc = [...incomeByMonth.entries()].filter(([k]) => k <= m).reduce((s, [, v]) => s + v, 0);
        const upExp = finance.entries.filter(e => e.kind === "expense" && e.date.slice(0, 7) <= m).reduce((s, e) => s + e.amount, 0);
        const label = `${Number(m.slice(5))}月`;
        nwCumIncome.push({label, value: Math.round(upInc)});
        nwCumExpense.push({label, value: Math.round(upExp)});
        return {label, value: Math.round(startingBalance + upInc - upExp)};
    });
    const rateMonths = [addMonths(`${currentMonth}-01`, -2).slice(0, 7), addMonths(`${currentMonth}-01`, -1).slice(0, 7), currentMonth];
    const savingsRings = rateMonths.map(m => {
        const inc = incomeFor(m);
        const exp = finance.entries.filter(e => e.kind === "expense" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0);
        const rate = inc > 0 ? Math.round(((inc - exp) / inc) * 100) : 0;
        const color = rate >= 20 ? "#2f9e44" : rate >= 0 ? "#7c3aed" : "#e03131";
        return ringProgressSVG(Math.max(0, Math.min(100, rate)), {
            size: 58, thickness: 6, max: 100, color, label: `${rate}%`, sub: `${Number(m.slice(5))}月`,
        });
    }).join("");

    // 储蓄桶
    const buckets = getSavingsBuckets();
    const savingsTotal = Math.round(buckets.reduce((s, b) => s + savingsBalance(b), 0) * 100) / 100;
    const bucketColors = buckets.map((b, i) => b.kind === "reserve" ? "#3b82f6" : BUCKET_COLORS[i % BUCKET_COLORS.length]);
    const savingsSegs = buckets
        .map((b, i) => ({label: b.name, value: Math.max(0, savingsBalance(b)), color: bucketColors[i]}))
        .filter(s => s.value > 0);
    let avgIncome = 0;
    let incMonths = 0;
    for (let m = 0; m < 3; m++) {
        const mk = addMonths(`${currentMonth}-01`, -m).slice(0, 7);
        const inc = incomeFor(mk);
        if (inc > 0) {
            avgIncome += inc;
            incMonths++;
        }
    }
    const suggestedReserve = incMonths ? Math.round((avgIncome / incMonths) * 6 * 100) / 100 : 0;

    const bucketRowHTML = (b: SavingsBucket, i: number): string => {
        const bal = savingsBalance(b);
        const color = bucketColors[i];
        const isReserve = b.kind === "reserve";
        const goal = b.goal ?? (isReserve ? suggestedReserve : 0);
        const isSuggested = isReserve && b.goal == null && goal > 0;
        const pct = goal > 0 ? Math.min(100, Math.max(0, Math.round((bal / goal) * 100))) : 0;
        const editing = bucketEditId === b.id;
        const contributing = bucketContribId === b.id;
        return `<div class="syfe-fin__bucket" data-bucket="${escapeHTML(b.id)}">
            <div class="syfe-fin__buckethead">
                <span class="syfe-fin__catdot" style="background:${color}"></span>
                <b>${escapeHTML(b.name)}</b>
                <span class="syfe-fin__bucketbal">${escapeHTML(fmtMoney(bal))}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-sb-contrib-toggle="${escapeHTML(b.id)}">${contributing ? "收起" : "存入/取出"}</button>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-sb-edit-toggle="${escapeHTML(b.id)}">${editing ? "收起" : "编辑"}</button>
                ${!isReserve ? `<button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-sb-del="${escapeHTML(b.id)}" title="删除储蓄桶">🗑</button>` : ""}
            </div>
            ${goal > 0 ? `<div class="syfe-fin__bucketsub"><span>目标 ${escapeHTML(fmtMoney(goal))}${isSuggested ? "（建议：6 个月收入）" : ""}</span><span>${pct}%</span></div>
                <div class="syfe-fin__buckettrack"><i style="width:${pct}%;background:${color}"></i></div>` : `<div class="syfe-fin__bucketsub"><span>未设置目标</span></div>`}
            ${contributing ? `<div class="syfe-fin__inlineform">
                <input class="b3-text-field syfe-fin__w110" id="syfe-sb-amount" type="number" step="0.01" placeholder="金额（负数=取出）">
                <input class="b3-text-field" id="syfe-sb-date" type="date" value="${today}">
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-sb-contrib-save="${escapeHTML(b.id)}">保存</button>
            </div>` : ""}
            ${editing ? `<div class="syfe-fin__inlineform">
                ${!isReserve ? `<input class="b3-text-field" id="syfe-sb-name" placeholder="桶名称" value="${escapeHTML(b.name)}">` : ""}
                <input class="b3-text-field syfe-fin__w110" id="syfe-sb-balance" type="number" step="0.01" title="更正当前总余额（差额记为今天的一笔存取）" value="${bal}">
                <input class="b3-text-field syfe-fin__w110" id="syfe-sb-goal" type="number" min="0" step="100" placeholder="目标金额（0=清除）" value="${b.goal ?? (isReserve ? suggestedReserve : 0)}">
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-sb-edit-save="${escapeHTML(b.id)}">保存修改</button>
            </div>` : ""}
        </div>`;
    };
    const bucketFormsHTML = bucketAddOpen ? `<div class="syfe-fin__inlineform">
        <input class="b3-text-field" id="syfe-sb-new-name" placeholder="新建储蓄桶名称，如 旅行基金">
        <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-sb-add-save">创建</button>
        <button class="b3-button b3-button--text syfe-pl__minibtn" id="syfe-sb-add-cancel">取消</button>
    </div>` : "";

    // 周期模板
    const recurring = finance.recurring;
    const recInc = recurring.filter(i => i.kind === "income").reduce((s, i) => s + recurringMonthlyEquivalent(i, currentMonth), 0);
    const recExp = recurring.filter(i => i.kind === "expense").reduce((s, i) => s + recurringMonthlyEquivalent(i, currentMonth), 0);
    const [recYear, recMon] = currentMonth.split("-").map(Number);
    const recDaysInMonth = new Date(recYear, recMon, 0).getDate();
    const recWeeks = [1, 2, 3, 4].map(w => {
        const lo = (w - 1) * 7 + 1;
        const hi = w === 4 ? recDaysInMonth : w * 7;
        const rows: Array<{item: RecurringItem; date: string}> = [];
        for (const item of recurring) {
            for (const date of recurringDatesInMonth(item, currentMonth)) {
                const day = Number(date.slice(8, 10));
                if (day >= lo && day <= hi) rows.push({item, date});
            }
        }
        rows.sort((a, b) => a.date.localeCompare(b.date));
        return {w, lo, hi, rows};
    });
    const recFormItem = recurringForm?.id ? recurring.find(x => x.id === recurringForm!.id) : null;
    const recFormHTML = recurringForm ? `<div class="syfe-fin__recform">
        <div class="syfe-fin__inlineform">
            <select class="b3-select" id="syfe-rec-kind">
                <option value="expense"${(recFormItem?.kind || "expense") === "expense" ? " selected" : ""}>支出</option>
                <option value="income"${recFormItem?.kind === "income" ? " selected" : ""}>收入</option>
            </select>
            <input class="b3-text-field" id="syfe-rec-category" placeholder="分类" value="${escapeHTML(recFormItem?.category || "")}">
            <input class="b3-text-field syfe-fin__w110" id="syfe-rec-amount" type="number" min="0" step="0.01" placeholder="金额" value="${recFormItem?.amount ?? ""}">
            <select class="b3-select" id="syfe-rec-freq">
                <option value="monthly"${(recFormItem?.freq || "monthly") === "monthly" ? " selected" : ""}>每月</option>
                <option value="weekly"${recFormItem?.freq === "weekly" ? " selected" : ""}>每周</option>
            </select>
            <label class="syfe-pl__small">每月几号 <input class="b3-text-field syfe-fin__w70" id="syfe-rec-day" type="number" min="1" max="28" value="${recFormItem?.day ?? 1}"></label>
            <label class="syfe-pl__small">每周几 <select class="b3-select" id="syfe-rec-weekday">
                ${REC_WEEKDAYS.map((name, idx) => `<option value="${idx}"${(recFormItem?.weekday ?? 1) === idx ? " selected" : ""}>${name}</option>`).join("")}
            </select></label>
            <input class="b3-text-field syfe-fin__flex" id="syfe-rec-note" placeholder="备注（可选）" value="${escapeHTML(recFormItem?.note || "")}">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-rec-save">${recFormItem ? "保存修改" : "添加周期项"}</button>
            <button class="b3-button b3-button--text syfe-pl__minibtn" id="syfe-rec-cancel">取消</button>
        </div>
    </div>` : "";
    const recWeeksHTML = recWeeks.map(({w, lo, hi, rows}) => {
        const open = recurringOpenWeeks.has(w);
        const wInc = rows.filter(r => r.item.kind === "income").reduce((s, r) => s + r.item.amount, 0);
        const wExp = rows.filter(r => r.item.kind === "expense").reduce((s, r) => s + r.item.amount, 0);
        return `<div class="syfe-fin__recweek">
            <div class="syfe-fin__recweekhead" data-rec-week-toggle="${w}">
                <b>${open ? "▾" : "▸"} 第 ${w} 周 · ${lo}—${hi} 日</b>
                <span class="syfe-fin__recweeksum">${rows.length ? `+${escapeHTML(fmtMoney(wInc))} · -${escapeHTML(fmtMoney(wExp))} · 净 ${wInc - wExp >= 0 ? "+" : "-"}${escapeHTML(fmtMoney(Math.abs(wInc - wExp)))}` : "无周期项"}</span>
                <span class="fn__flex-1"></span>
                ${rows.length ? `<button class="b3-button b3-button--outline syfe-pl__minibtn" data-rec-apply-week="${w}">应用本周</button>` : ""}
            </div>
            ${open && rows.length ? `<div class="syfe-fin__reclist">${rows.map(({item, date}) => `<div class="syfe-fin__recrow">
                <span class="syfe-pl__small">${escapeHTML(date.slice(5))}</span>
                <span class="syfe-fin__reccat">${escapeHTML(item.category)}</span>
                <span class="syfe-pl__small syfe-fin__flex">${escapeHTML(item.note || "")}</span>
                <span class="syfe-fin__recamt" style="color:${item.kind === "income" ? "#2f9e44" : "#e03131"}">${item.kind === "income" ? "+" : "-"}${escapeHTML(fmtMoney(item.amount))}</span>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-rec-edit="${escapeHTML(item.id)}" title="编辑周期项">✎</button>
                <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-rec-del="${escapeHTML(item.id)}" title="删除周期项">🗑</button>
            </div>`).join("")}</div>` : ""}
        </div>`;
    }).join("");

    container.innerHTML = `<div class="syfe-fin">
        <div class="syfe-pl__toolbar syfe-fin__toolbar">
            <button class="b3-button b3-button--text syfe-fin__navbtn" data-fin-nav="-1" title="上个月">‹</button>
            <b class="syfe-fin__monthlabel">${escapeHTML(monthTitle(currentMonth))}</b>
            <button class="b3-button b3-button--text syfe-fin__navbtn" data-fin-nav="1" title="下个月">›</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-today>本月</button>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">今天 ${escapeHTML(formatCNFull(today))}</span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export>导出 CSV</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export-xls title="多工作表 Excel（总览/明细/分类/每日/预算与储蓄/周期模板/工作计费）">导出 Excel</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-copy>复制月报</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export-note title="把本月财务月报保存为思源笔记并打开（已有同名月报会覆盖更新）">保存为笔记</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-insights>✨ AI 分析</button>
        </div>

        <div class="syfe-fin__cards">
            <div class="syfe-fin__card is-income">
                <span class="syfe-fin__cardlabel">本月收入 <span class="syfe-fin__modebadge">${escapeHTML(incomeModeShortLabel(incomeBreakdown.mode))}</span></span>
                <b class="syfe-fin__cardval">+${escapeHTML(fmtMoney(income))}</b>
                <span class="syfe-fin__cardsub">${incomeBreakdown.mode === "manual"
                    ? (incomeBreakdown.overrideUsed
                        ? `手动设定 ${escapeHTML(fmtMoney(incomeBreakdown.manualOverride || 0))} · 未计任务报酬`
                        : `${incomeBreakdown.ledgerCount} 笔手动进账 · 未计任务报酬`)
                    : `手动进账 ${escapeHTML(fmtMoney(incomeBreakdown.ledgerIncome))} · 任务报酬 ${escapeHTML(fmtMoney(incomeBreakdown.fromTasks))}`}</span>
            </div>
            <div class="syfe-fin__card is-expense">
                <span class="syfe-fin__cardlabel">本月支出</span>
                <b class="syfe-fin__cardval">-${escapeHTML(fmtMoney(expense))}</b>
                <span class="syfe-fin__cardsub">${monthEntries.filter(e => e.kind === "expense").length} 笔消费</span>
            </div>
            <div class="syfe-fin__card ${balance >= 0 ? "is-balance-pos" : "is-balance-neg"}">
                <span class="syfe-fin__cardlabel">本月结余</span>
                <b class="syfe-fin__cardval">${balance >= 0 ? "+" : "-"}${escapeHTML(fmtMoney(Math.abs(balance)))}</b>
                <span class="syfe-fin__cardsub">${balance >= 0 ? "收入大于支出" : "支出超过收入"}</span>
            </div>
            <div class="syfe-fin__card is-budget">
                <div class="syfe-fin__budgetrow">
                    <span class="syfe-fin__cardlabel">本月预算</span>
                    <input class="b3-text-field syfe-fin__budgetinput" data-fin-budget type="number" min="0" step="100" placeholder="未设置" value="${budget > 0 ? budget : ""}" title="输入月预算，失焦或回车保存">
                </div>
                ${budget > 0
        ? `<div class="syfe-fin__budgetmain">
                        ${ringProgressSVG(Math.min(1, budgetRatio), {size: 62, thickness: 7, color: budgetRatio > 1 ? "#e03131" : budgetRatio > 0.8 ? "#f08c00" : "#2f9e44", label: `${Math.round(budgetRatio * 100)}%`, sub: budgetRatio > 1 ? "超支" : "已用"})}
                        <div class="syfe-fin__budgetmeta"><b>${escapeHTML(fmtMoney(Math.max(0, budget - expense)))}</b><span>${budgetRatio > 1 ? `超支 ${escapeHTML(fmtMoney(expense - budget))}` : "剩余可用"}</span><span class="syfe-pl__small">预算 ${escapeHTML(fmtMoney(budget))}</span></div>
                    </div>`
        : `<div class="syfe-fin__cardsub">设置月预算后显示进度环</div>`}
            </div>
        </div>

        <div class="syfe-fin__incomestrip" title="参考 Momentum 财务收入口径：计划含待完成预计任务报酬，实际只算已完成任务报酬，手动模式可手动覆盖月收入">
            <span class="syfe-fin__worklabel">💰 收入口径</span>
            <div class="syfe-fin__modes">
                ${([
                    ["fact", "实际"],
                    ["plan", "计划"],
                    ["manual", "手动"],
                ] as Array<[FinanceIncomeMode, string]>).map(([id, label]) => `<button type="button" class="syfe-fin__modebtn${incomeBreakdown.mode === id ? " is-active" : ""}" data-fin-income-mode="${id}" aria-pressed="${incomeBreakdown.mode === id}">${label}</button>`).join("")}
            </div>
            ${incomeBreakdown.mode === "manual"
                ? `<label class="syfe-fin__manualin"><span>手动月收入</span><input class="b3-text-field syfe-fin__manualinput" data-fin-manual-income type="number" min="0" step="0.01" placeholder="留空=账本 ${incomeBreakdown.ledgerIncome}" value="${incomeBreakdown.overrideUsed ? incomeBreakdown.manualOverride : ""}" title="留空则回退账本中的手动收入进账；填写后仅本口径使用该覆盖值"></label>`
                : ""}
            <span class="syfe-pl__small syfe-fin__incdesc">${escapeHTML(describeMonthIncome(incomeBreakdown))} → 合计 ${escapeHTML(fmtMoney(income))}</span>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">${incomeBreakdown.mode === "manual" ? "任务报酬未计入本月收入" : incomeBreakdown.mode === "plan" && incomeBreakdown.fromTasksExpected > 0 ? `含待完成预计 ${escapeHTML(fmtMoney(incomeBreakdown.fromTasksExpected))}` : "任务报酬已计入本月收入"}</span>
        </div>

        <div class="syfe-fin__workstrip" title="任务中勾选「工作计费」并设置时薪/日薪，完成后按完成日期计入本月工作收入">
            <span class="syfe-fin__worklabel">💼 工作计费收入</span>
            <b class="syfe-fin__workval">${escapeHTML(fmtMoney(monthWork.total))}</b>
            <span class="syfe-pl__small">本月已完成 ${monthWork.doneCount} 项${monthWork.openCount ? ` · 待完成 ${monthWork.openCount} 项预计 ${escapeHTML(fmtMoney(monthWork.expectedOpen))}` : ""}</span>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">${incomeBreakdown.mode === "manual" ? "当前为手动收入口径，任务报酬未计入本月收入" : `已按「${escapeHTML(incomeModeShortLabel(incomeBreakdown.mode))}」口径计入本月收入`}${monthWork.rows.length ? ` · 最近：${escapeHTML(monthWork.rows[0].title)} ${escapeHTML(fmtMoney(monthWork.rows[0].amount))}` : ""}</span>
        </div>

        <div class="syfe-fin__panel syfe-fin__nw">
            <div class="syfe-fin__panelhead">净资产 <span class="syfe-pl__small">初始余额 + 累计收入 − 累计支出</span></div>
            <div class="syfe-fin__nwrow">
                <div class="syfe-fin__nwmain">
                    <b class="syfe-fin__nwval">${escapeHTML(fmtMoney(netWorth))}</b>
                    <label class="syfe-fin__nwstart"><span>初始余额</span><input class="b3-text-field syfe-fin__w110" data-fin-startbal type="number" step="0.01" value="${startingBalance}" title="修改初始余额，回车或失焦保存"></label>
                    <span class="syfe-pl__small">累计收入 ${escapeHTML(fmtMoney(allIncome))} · 累计支出 ${escapeHTML(fmtMoney(allExpense))}</span>
                </div>
                <div class="syfe-fin__nwrings" title="近 3 个月储蓄率">${savingsRings}</div>
            </div>
            ${multiLineChartSVG([
                {name: "净资产", color: "#3b82f6", points: nwPoints, area: true},
                {name: "累计收入", color: "#2f9e44", points: nwCumIncome},
                {name: "累计支出", color: "#e8590c", points: nwCumExpense},
            ], {width: 560, height: 170, smooth: true, area: true, unit: " 元"})}
        </div>

        <div class="syfe-fin__add">
            <div class="syfe-pl__seg syfe-fin__kind">
                <span class="syfe-pl__segitem${currentKind === "expense" ? " is-active" : ""}" data-fin-kind="expense">支出</span>
                <span class="syfe-pl__segitem${currentKind === "income" ? " is-active" : ""}" data-fin-kind="income">收入</span>
            </div>
            <input class="b3-text-field syfe-fin__amount" id="syfe-fin-amount" type="number" min="0" step="0.01" placeholder="金额">
            <input class="b3-text-field syfe-fin__cat" id="syfe-fin-cat" list="syfe-fin-catlist" value="${escapeHTML(defaultCat)}" placeholder="分类" autocomplete="off">
            <datalist id="syfe-fin-catlist">${cats.map(c => `<option value="${escapeHTML(c.name)}">${escapeHTML(c.icon)} ${escapeHTML(c.name)}</option>`).join("")}</datalist>
            <input class="b3-text-field syfe-fin__date" id="syfe-fin-date" type="date" value="${today}">
            <input class="b3-text-field syfe-fin__note" id="syfe-fin-note" type="text" placeholder="备注，回车直接记账">
            <button class="b3-button b3-button--outline" id="syfe-fin-add">+ 记一笔</button>
        </div>

        <div class="syfe-fin__smartadd">
            <span class="syfe-fin__smartlabel">✨ 智能记账</span>
            <input class="b3-text-field fn__flex-1" id="syfe-fin-smart" placeholder="一句话或多笔记账，如：午饭 35，打车 18；工资 +3000">
            <button class="b3-button b3-button--outline" id="syfe-fin-smart-btn">解析并记账</button>
        </div>

        ${financeInsights && financeInsights.month === currentMonth ? `<div class="syfe-fin__panel syfe-fin__ai">
            <div class="syfe-fin__panelhead">✨ 财务分析 <span class="syfe-pl__small">${financeInsights.usedAi ? "AI 生成" : "本地规则生成（未配置 AI 模型）"}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-fin-insights-close>收起</button>
            </div>
            <pre class="syfe-fin__aitext">${escapeHTML(financeInsights.text)}</pre>
        </div>` : ""}

        <div class="syfe-fin__charts">
            <div class="syfe-fin__panel syfe-fin__panel--cat">
                <div class="syfe-fin__panelhead">本月支出分类</div>
                ${segments.length
        ? `<div class="syfe-fin__catwrap">
                        ${donutChartSVG(segments, {size: 138, thickness: 20, centerLabel: fmtShort(expense), centerSub: "总支出"})}
                        <div class="syfe-fin__catlist">
                            ${donutLegendHTML(segments)}
                            ${catRows.slice(0, 6).map(([name, value], i) => `<div class="syfe-fin__catrow">
                                <span class="syfe-fin__catdot" style="background:${CAT_COLORS[i % CAT_COLORS.length]}"></span>
                                <span class="syfe-fin__catname">${categoryIcon("expense", name)} ${escapeHTML(name)}</span>
                                <span class="syfe-fin__catval">${escapeHTML(fmtMoney(value))}</span>
                            </div>`).join("")}
                        </div>
                    </div>`
        : `<div class="syfe-fin__empty">本月还没有支出记录</div>`}
            </div>
            <div class="syfe-fin__panel">
                <div class="syfe-fin__panelhead">近 6 个月收入</div>
                ${lineChartSVG(labels.map((label, i) => ({label, value: monthIncome[i]})), {width: 260, height: 130, color: "#2f9e44", unit: " 元"})}
            </div>
            <div class="syfe-fin__panel">
                <div class="syfe-fin__panelhead">近 6 个月支出</div>
                ${lineChartSVG(labels.map((label, i) => ({label, value: monthExpense[i]})), {width: 260, height: 130, color: "#e8590c", unit: " 元"})}
            </div>
        </div>

        <div class="syfe-fin__panel syfe-fin__savings">
            <div class="syfe-fin__panelhead">储蓄桶 <span class="syfe-pl__small">总计 ${escapeHTML(fmtMoney(savingsTotal))}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-sb-add-toggle">${bucketAddOpen ? "收起" : "+ 新建储蓄桶"}</button>
            </div>
            <div class="syfe-fin__savwrap">
                <div class="syfe-fin__bucketlist">
                    ${buckets.map((b, i) => bucketRowHTML(b, i)).join("")}
                    ${bucketFormsHTML}
                </div>
                ${savingsSegs.length ? `<div class="syfe-fin__savdonut">
                    ${donutChartSVG(savingsSegs, {size: 126, thickness: 18, centerLabel: fmtShort(savingsTotal), centerSub: "总储蓄"})}
                    ${donutLegendHTML(savingsSegs)}
                </div>` : ""}
            </div>
        </div>

        <div class="syfe-fin__panel syfe-fin__recurring">
            <div class="syfe-fin__panelhead">周期收支模板
                <span class="syfe-pl__small">本月折算 +${escapeHTML(fmtMoney(recInc))} / −${escapeHTML(fmtMoney(recExp))} / 净 ${recInc - recExp >= 0 ? "+" : "−"}${escapeHTML(fmtMoney(Math.abs(recInc - recExp)))}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-rec-add-toggle">${recurringForm ? "收起" : "+ 新增周期项"}</button>
                ${recurring.length ? `<button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-rec-apply-month">应用到 ${escapeHTML(currentMonth)}</button>` : ""}
            </div>
            ${recFormHTML}
            ${!recurring.length
        ? `<div class="syfe-fin__empty">还没有周期收支项。载入示例模板后可按月/按周自动记入账本（不会自动记账）。</div>
                <div class="syfe-fin__receed"><button class="b3-button b3-button--outline syfe-pl__minibtn" data-rec-seed="monthly">载入月度模板</button><button class="b3-button b3-button--outline syfe-pl__minibtn" data-rec-seed="weekly">载入周模板</button></div>`
        : recWeeksHTML}
        </div>

        <div class="syfe-fin__listhead">
            <span>本月明细</span>
            <span class="syfe-pl__small">${monthEntries.length} 笔</span>
        </div>
        ${monthEntries.length
        ? `<div class="syfe-fin__entries">${monthEntries.map(e => financeEntryHTML(e)).join("")}</div>`
        : emptyState("这个月还没有记账", "在上方填写金额与备注，回车记下第一笔")}
    </div>`;

    bindFinanceEvents(ctx);
}

function financeEntryHTML(e: FinanceEntry): string {
    const isIncome = e.kind === "income";
    const title = e.note.trim() || e.category;
    return `<div class="syfe-fin__entry${isIncome ? " is-income" : ""}" data-fin-id="${escapeHTML(e.id)}">
        <span class="syfe-fin__entryicon">${categoryIcon(e.kind, e.category)}</span>
        <div class="syfe-fin__entrymain">
            <div class="syfe-fin__entrytitle">${escapeHTML(title)}</div>
            <div class="syfe-fin__entrymeta">${escapeHTML(e.date)} · ${escapeHTML(e.category)}${e.note && e.note !== title ? `` : ""}</div>
        </div>
        <span class="syfe-fin__entryamt">${isIncome ? "+" : "-"}${escapeHTML(fmtMoney(e.amount))}</span>
        <span class="syfe-pl__cardact syfe-pl__danger" data-fin-del="${escapeHTML(e.id)}" title="删除">🗑</span>
    </div>`;
}

function bindFinanceEvents(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
    const amountEl = q("#syfe-fin-amount") as HTMLInputElement | null;
    const catEl = q("#syfe-fin-cat") as HTMLInputElement | null;
    const dateEl = q("#syfe-fin-date") as HTMLInputElement | null;
    const noteEl = q("#syfe-fin-note") as HTMLInputElement | null;
    const catListEl = q("#syfe-fin-catlist") as HTMLDataListElement | null;
    if (catEl) catEl.dataset.auto = "1";

    const addEntry = () => {
        if (!amountEl || !catEl || !dateEl || !noteEl) return;
        const amount = Number(amountEl.value);
        if (!Number.isFinite(amount) || amount <= 0) {
            showMessage("请输入大于 0 的金额", 2200, "error");
            amountEl.focus();
            return;
        }
        const entry = addFinanceEntry(plugin, {
            kind: currentKind,
            amount,
            category: catEl.value.trim() || categoriesOf(currentKind)[0].name,
            note: noteEl.value.trim(),
            date: dateEl.value || todayKey(),
        });
        if (!entry) {
            showMessage("记账失败：金额或日期不合法", 2200, "error");
            return;
        }
        currentMonth = entry.date.slice(0, 7);
        renderFinance(ctx);
        showMessage(`已记一笔：${entry.kind === "income" ? "+" : "-"}${fmtMoney(entry.amount)}`, 1600, "info");
    };

    q("#syfe-fin-add")?.addEventListener("click", addEntry);
    const onEnter = (ev: KeyboardEvent) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            addEntry();
        }
    };
    amountEl?.addEventListener("keydown", onEnter);
    noteEl?.addEventListener("keydown", onEnter);

    // 智能记账（AI/本地规则解析自然语言）
    const smartInput = q("#syfe-fin-smart") as HTMLInputElement | null;
    const smartBtn = q("#syfe-fin-smart-btn") as HTMLButtonElement | null;
    const doSmartAdd = async () => {
        if (!smartInput) return;
        const text = smartInput.value.trim();
        if (!text) {
            showMessage("请输入要记账的内容，如：午饭 35，打车 18", 2000, "error");
            return;
        }
        if (smartBtn) smartBtn.disabled = true;
        try {
            const res = await parseExpenseWithAi(plugin, text);
            if (!res.items.length) {
                showMessage("没有解析出金额，请写成「午饭 35」「工资 +3000」这类格式", 2600, "error");
                return;
            }
            const baseDate = currentMonth === yearMonthOf(todayKey()) ? todayKey() : `${currentMonth}-01`;
            let ok = 0;
            for (const it of res.items) {
                const entry = addFinanceEntry(plugin, {
                    kind: it.kind,
                    amount: it.amount,
                    category: it.category,
                    note: it.note,
                    date: baseDate,
                });
                if (entry) ok++;
            }
            if (ok) {
                showMessage(`已${res.usedAi ? " AI " : "按规则"}解析并记入 ${ok} 笔`, 2000, "info");
                renderFinance(ctx);
            } else {
                showMessage("记账失败：解析结果无效", 2200, "error");
            }
        } catch (e) {
            showMessage(`智能记账失败：${(e as Error)?.message || e}`, 2500, "error");
        } finally {
            if (smartBtn) smartBtn.disabled = false;
        }
    };
    smartBtn?.addEventListener("click", () => { void doSmartAdd(); });
    smartInput?.addEventListener("keydown", (ev) => {
        if ((ev as KeyboardEvent).key === "Enter") {
            ev.preventDefault();
            void doSmartAdd();
        }
    });

    q("[data-fin-insights-close]")?.addEventListener("click", () => {
        financeInsights = null;
        renderFinance(ctx);
    });
    q("[data-fin-insights]")?.addEventListener("click", () => {
        if (financeInsightsBusy) return;
        const fin = getFinance();
        const mEntries = fin.entries.filter(e => e.date.startsWith(currentMonth));
        const catMap = new Map<string, number>();
        for (const e of mEntries) {
            if (e.kind === "expense") catMap.set(e.category, (catMap.get(e.category) || 0) + e.amount);
        }
        const catsForAi = [...catMap.entries()].sort((a, b) => b[1] - a[1]).map(([name, amount]) => ({name, amount}));
        const tasks = getTasks();
        const logs = getTimeLogs();
        const workNow = collectMonthWorkEarnings(tasks, logs, currentMonth);
        const breakdownNow = resolveMonthIncome(fin, currentMonth, workNow);
        const aiIncome = breakdownNow.total;
        const aiExpense = mEntries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0);
        const aiBudget = fin.budgets[currentMonth] || 0;
        const recent = Array.from({length: 3}, (_, i) => addMonths(`${currentMonth}-01`, -i).slice(0, 7))
            .map(m => ({
                month: m,
                income: resolveMonthIncome(fin, m, collectMonthWorkEarnings(tasks, logs, m)).total,
                expense: fin.entries.filter(e => e.kind === "expense" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0),
            }));
        financeInsightsBusy = true;
        showMessage("正在生成财务分析…", 1500, "info");
        void generateFinanceInsights(plugin, {
            month: currentMonth,
            income: aiIncome,
            expense: aiExpense,
            budget: aiBudget,
            categories: catsForAi,
            recentMonths: recent,
        }).then(res => {
            financeInsights = {month: currentMonth, text: res.text, usedAi: res.usedAi};
            renderFinance(ctx);
            showMessage(res.usedAi ? "财务分析已生成" : "已生成基础财务分析（可在设置中配置 AI 模型）", 2200, "info");
        }).catch((e) => {
            showMessage(`生成失败：${(e as Error)?.message || e}`, 2600, "error");
        }).finally(() => {
            financeInsightsBusy = false;
        });
    });

    // 类型切换
    container.querySelector(".syfe-fin__kind")?.addEventListener("click", (ev) => {
        const item = (ev.target as HTMLElement).closest("[data-fin-kind]") as HTMLElement | null;
        if (!item) return;
        const kind = item.dataset.finKind === "income" ? "income" : "expense";
        if (kind === currentKind) return;
        currentKind = kind;
        container.querySelectorAll("[data-fin-kind]").forEach(el => {
            el.classList.toggle("is-active", (el as HTMLElement).dataset.finKind === kind);
        });
        const cats = categoriesOf(kind);
        if (catListEl) {
            catListEl.innerHTML = cats.map(c => `<option value="${escapeHTML(c.name)}">${escapeHTML(c.icon)} ${escapeHTML(c.name)}</option>`).join("");
        }
        if (catEl) {
            catEl.value = cats[0].name;
            catEl.dataset.auto = "1";
        }
    });

    // 分类自动推测
    catEl?.addEventListener("input", () => {
        catEl.dataset.auto = catEl.value.trim() ? "0" : "1";
    });
    noteEl?.addEventListener("input", () => {
        if (!catEl || catEl.dataset.auto === "0") return;
        catEl.value = guessCategory(currentKind, noteEl.value);
    });
    noteEl?.addEventListener("blur", () => {
        if (catEl && !catEl.value.trim()) catEl.value = guessCategory(currentKind, noteEl.value);
    });

    // 月份切换
    container.querySelectorAll("[data-fin-nav]").forEach(btn => {
        btn.addEventListener("click", () => changeMonth(ctx, Number((btn as HTMLElement).dataset.finNav) || 0));
    });
    q("[data-fin-today]")?.addEventListener("click", () => {
        currentMonth = yearMonthOf(todayKey());
        renderFinance(ctx);
    });

    // 收入口径切换与手动月收入覆盖
    container.querySelectorAll("[data-fin-income-mode]").forEach(btn => {
        btn.addEventListener("click", () => {
            const mode = (btn as HTMLElement).dataset.finIncomeMode;
            if (mode !== "plan" && mode !== "fact" && mode !== "manual") return;
            setFinanceIncomeMode(plugin, currentMonth, mode);
            renderFinance(ctx);
        });
    });
    const manualIncomeEl = q("[data-fin-manual-income]") as HTMLInputElement | null;
    if (manualIncomeEl) {
        const saveManual = () => {
            const raw = manualIncomeEl.value.trim();
            setFinanceManualIncome(plugin, currentMonth, raw === "" ? null : Number(raw));
            renderFinance(ctx);
        };
        manualIncomeEl.addEventListener("change", saveManual);
        manualIncomeEl.addEventListener("keydown", (ev) => {
            if ((ev as KeyboardEvent).key === "Enter") {
                ev.preventDefault();
                manualIncomeEl.blur();
            }
        });
    }

    // 预算
    const budgetEl = q("[data-fin-budget]") as HTMLInputElement | null;
    if (budgetEl) {
        const saveBudget = () => {
            const value = Number(budgetEl.value);
            setFinanceBudget(plugin, currentMonth, Number.isFinite(value) ? value : 0);
            renderFinance(ctx);
        };
        budgetEl.addEventListener("change", saveBudget);
        budgetEl.addEventListener("keydown", (ev) => {
            if ((ev as KeyboardEvent).key === "Enter") {
                ev.preventDefault();
                budgetEl.blur();
            }
        });
    }

    // 删除流水
    container.querySelector(".syfe-fin__entries")?.addEventListener("click", (ev) => {
        const del = (ev.target as HTMLElement).closest("[data-fin-del]") as HTMLElement | null;
        if (!del) return;
        ev.stopPropagation();
        const id = del.dataset.finDel || "";
        if (!id) return;
        deleteFinanceEntry(plugin, id);
        renderFinance(ctx);
    });

    // 导出 CSV（当前月）
    q("[data-fin-export]")?.addEventListener("click", () => {
        const finance = getFinance();
        const rows = finance.entries
            .filter(e => e.date.startsWith(currentMonth))
            .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
        if (!rows.length) {
            showMessage("当前月还没有可导出的流水", 2000, "info");
            return;
        }
        const cell = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
        const lines = [
            ["date", "type", "category", "amount", "note"].map(cell).join(","),
            ...rows.map(e => [e.date, e.kind === "income" ? "income" : "expense", e.category, e.amount, e.note].map(cell).join(",")),
        ];
        const blob = new Blob([`\ufeff${lines.join("\r\n")}`], {type: "text/csv;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `finance-${currentMonth}.csv`;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    });

    // 导出 Excel（SpreadsheetML 多工作表）
    q("[data-fin-export-xls]")?.addEventListener("click", () => {
        const fin = getFinance();
        const entries = fin.entries.filter(e => e.date.startsWith(currentMonth));
        const tasks = getTasks();
        const logs = getTimeLogs();
        const work = collectMonthWorkEarnings(tasks, logs, currentMonth);
        const income = resolveMonthIncome(fin, currentMonth, work);
        const trendMonths = Array.from({length: 6}, (_, i) => addMonths(`${currentMonth}-01`, i - 5).slice(0, 7));
        const incomeByMonth: Record<string, number> = {};
        for (const m of trendMonths) {
            incomeByMonth[m] = resolveMonthIncome(fin, m, collectMonthWorkEarnings(tasks, logs, m)).total;
        }
        const xml = buildFinanceWorkbook({
            monthKey: currentMonth,
            monthLabel: monthTitle(currentMonth),
            finance: fin,
            monthEntries: entries,
            work,
            income,
            incomeByMonth,
        });
        const blob = new Blob([xml], {type: "application/vnd.ms-excel;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = financeWorkbookFileName(currentMonth);
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        showMessage(`已导出财务 Excel 月报（7 个工作表）`, 1800, "info");
    });

    // 复制月报 / 保存为笔记（共用 Markdown 月报）
    const buildReport = () => {
        const finance = getFinance();
        const tasks = getTasks();
        const logs = getTimeLogs();
        const work = collectMonthWorkEarnings(tasks, logs, currentMonth);
        const entries = finance.entries.filter(e => e.date.startsWith(currentMonth));
        return buildFinanceMonthReportMarkdown({
            monthKey: currentMonth,
            monthLabel: monthTitle(currentMonth),
            finance,
            monthEntries: entries,
            work,
            income: resolveMonthIncome(finance, currentMonth, work),
        });
    };
    q("[data-fin-copy]")?.addEventListener("click", () => {
        const md = buildReport();
        void navigator.clipboard.writeText(md)
            .then(() => showMessage("已复制本月财务月报（Markdown）", 1800, "info"))
            .catch(() => showMessage("复制失败", 2200, "error"));
    });
    q("[data-fin-export-note]")?.addEventListener("click", () => {
        void (async () => {
            try {
                const notebooks = await lsNotebooks();
                const opened = (notebooks || []).filter(n => n && !n.closed);
                const notebook = opened[0] || (notebooks || [])[0];
                if (!notebook) {
                    showMessage("没有可用笔记本，无法保存月报", 2600, "error");
                    return;
                }
                const title = `${currentMonth} 财务月报`;
                const md = buildReport();
                const safeTitle = title.replace(/'/g, "''");
                let docId = "";
                try {
                    const rows = await querySQL(`select id from blocks where type='d' and box='${notebook.id}' and content='${safeTitle}' limit 1`);
                    docId = rows?.[0]?.id || "";
                } catch {
                    docId = "";
                }
                if (docId) {
                    await postJSON("/api/block/updateBlock", {id: docId, dataType: "markdown", data: md});
                } else {
                    docId = await createDocWithMd(notebook.id, `/财务月报/${title}`, md);
                }
                window.open(`siyuan://blocks/${docId}`, "_blank");
                showMessage(`已保存到笔记：${title}`, 2400, "info");
            } catch (e) {
                showMessage(`保存月报失败：${(e as Error)?.message || e}`, 3200, "error");
            }
        })();
    });

    // 初始余额
    const startEl = q("[data-fin-startbal]") as HTMLInputElement | null;
    if (startEl) {
        const saveStart = () => {
            const value = Number(startEl.value);
            setFinanceStartingBalance(plugin, Number.isFinite(value) ? value : 0);
            renderFinance(ctx);
        };
        startEl.addEventListener("change", saveStart);
        startEl.addEventListener("keydown", (ev) => {
            if ((ev as KeyboardEvent).key === "Enter") {
                ev.preventDefault();
                startEl.blur();
            }
        });
    }

    // 储蓄桶
    container.querySelector(".syfe-fin__savings")?.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("#syfe-sb-add-toggle")) {
            bucketAddOpen = !bucketAddOpen;
            bucketEditId = null;
            bucketContribId = null;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-sb-add-save")) {
            const input = container.querySelector("#syfe-sb-new-name") as HTMLInputElement | null;
            const name = input?.value.trim() || "";
            const created = addSavingsBucket(plugin, name);
            if (!created) {
                showMessage(name ? "已存在同名储蓄桶" : "请输入储蓄桶名称", 2000, "error");
                return;
            }
            bucketAddOpen = false;
            renderFinance(ctx);
            showMessage(`已创建储蓄桶：${created.name}`, 1600, "info");
            return;
        }
        if (t.closest("#syfe-sb-add-cancel")) {
            bucketAddOpen = false;
            renderFinance(ctx);
            return;
        }
        const contribToggle = t.closest("[data-sb-contrib-toggle]") as HTMLElement | null;
        if (contribToggle) {
            const id = contribToggle.dataset.sbContribToggle || "";
            bucketContribId = bucketContribId === id ? null : id;
            bucketEditId = null;
            renderFinance(ctx);
            return;
        }
        const contribSave = t.closest("[data-sb-contrib-save]") as HTMLElement | null;
        if (contribSave) {
            const id = contribSave.dataset.sbContribSave || "";
            const amountEl = container.querySelector("#syfe-sb-amount") as HTMLInputElement | null;
            const dateEl = container.querySelector("#syfe-sb-date") as HTMLInputElement | null;
            const amount = Number(amountEl?.value || 0);
            if (!Number.isFinite(amount) || !amount) {
                showMessage("请输入非零金额（负数表示取出）", 2000, "error");
                return;
            }
            if (!addSavingsContribution(plugin, id, amount, dateEl?.value || todayKey())) {
                showMessage("保存失败：储蓄桶不存在", 2000, "error");
                return;
            }
            bucketContribId = null;
            renderFinance(ctx);
            showMessage(`${amount > 0 ? "已存入" : "已取出"} ${fmtMoney(Math.abs(amount))}`, 1600, "info");
            return;
        }
        const editToggle = t.closest("[data-sb-edit-toggle]") as HTMLElement | null;
        if (editToggle) {
            const id = editToggle.dataset.sbEditToggle || "";
            bucketEditId = bucketEditId === id ? null : id;
            bucketContribId = null;
            renderFinance(ctx);
            return;
        }
        const editSave = t.closest("[data-sb-edit-save]") as HTMLElement | null;
        if (editSave) {
            const id = editSave.dataset.sbEditSave || "";
            const bucket = getSavingsBuckets().find(b => b.id === id);
            if (!bucket) return;
            const nameEl = container.querySelector("#syfe-sb-name") as HTMLInputElement | null;
            const balEl = container.querySelector("#syfe-sb-balance") as HTMLInputElement | null;
            const goalEl = container.querySelector("#syfe-sb-goal") as HTMLInputElement | null;
            const goal = Number(goalEl?.value || 0);
            updateSavingsBucket(plugin, id, {
                name: nameEl ? nameEl.value : undefined,
                goal: Number.isFinite(goal) && goal > 0 ? goal : null,
            });
            const targetBal = Number(balEl?.value);
            if (balEl && Number.isFinite(targetBal)) {
                const current = savingsBalance(bucket);
                const diff = Math.round((targetBal - current) * 100) / 100;
                if (Math.abs(diff) >= 0.005) addSavingsContribution(plugin, id, diff, todayKey());
            }
            bucketEditId = null;
            renderFinance(ctx);
            showMessage("储蓄桶已更新", 1600, "info");
            return;
        }
        const del = t.closest("[data-sb-del]") as HTMLElement | null;
        if (del) {
            const id = del.dataset.sbDel || "";
            const bucket = getSavingsBuckets().find(b => b.id === id);
            if (!bucket) return;
            confirm("删除储蓄桶", `确定删除“${bucket.name}”？该桶的贡献记录将一并移除，已记入账本的流水不受影响。`, () => {
                deleteSavingsBucket(plugin, id);
                renderFinance(ctx);
                showMessage("已删除储蓄桶", 1600, "info");
            });
        }
    });

    // 周期收支模板
    container.querySelector(".syfe-fin__recurring")?.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("#syfe-rec-add-toggle")) {
            recurringForm = recurringForm ? null : {id: null};
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-rec-cancel")) {
            recurringForm = null;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-rec-save")) {
            const kindEl = container.querySelector("#syfe-rec-kind") as HTMLSelectElement | null;
            const catEl = container.querySelector("#syfe-rec-category") as HTMLInputElement | null;
            const amtEl = container.querySelector("#syfe-rec-amount") as HTMLInputElement | null;
            const freqEl = container.querySelector("#syfe-rec-freq") as HTMLSelectElement | null;
            const dayEl = container.querySelector("#syfe-rec-day") as HTMLInputElement | null;
            const wdEl = container.querySelector("#syfe-rec-weekday") as HTMLSelectElement | null;
            const noteEl = container.querySelector("#syfe-rec-note") as HTMLInputElement | null;
            const amount = Number(amtEl?.value || 0);
            if (!Number.isFinite(amount) || amount <= 0) {
                showMessage("请输入大于 0 的周期金额", 2000, "error");
                return;
            }
            const payload = {
                kind: (kindEl?.value === "income" ? "income" : "expense") as FinanceKind,
                category: catEl?.value.trim() || "其他",
                amount,
                note: noteEl?.value.trim() || "",
                freq: (freqEl?.value === "weekly" ? "weekly" : "monthly") as "monthly" | "weekly",
                day: Number(dayEl?.value || 1),
                weekday: Number(wdEl?.value || 0),
            };
            if (recurringForm?.id) updateRecurringItem(plugin, recurringForm.id, payload);
            else if (!addRecurringItem(plugin, payload)) {
                showMessage("添加周期项失败", 2000, "error");
                return;
            }
            const wasEdit = !!recurringForm?.id;
            recurringForm = null;
            renderFinance(ctx);
            showMessage(wasEdit ? "周期项已更新" : "已添加周期项", 1600, "info");
            return;
        }
        const seed = t.closest("[data-rec-seed]") as HTMLElement | null;
        if (seed) {
            const tpl = seed.dataset.recSeed === "weekly" ? "weekly" : "monthly";
            const added = seedRecurringTemplate(plugin, tpl);
            renderFinance(ctx);
            showMessage(added ? `已载入 ${added} 个${tpl === "weekly" ? "周" : "月度"}示例周期项` : "模板中的周期项已存在", 1800, "info");
            return;
        }
        if (t.closest("#syfe-rec-apply-month")) {
            const stat = applyRecurringToMonth(plugin, currentMonth);
            renderFinance(ctx);
            showMessage(`应用到 ${currentMonth}：新增 ${stat.created} 笔，跳过重复 ${stat.skipped} 笔`, 2200, "info");
            return;
        }
        const applyWeek = t.closest("[data-rec-apply-week]") as HTMLElement | null;
        if (applyWeek) {
            const week = Number(applyWeek.dataset.recApplyWeek) || 1;
            const stat = applyRecurringToMonth(plugin, currentMonth, {week});
            renderFinance(ctx);
            showMessage(`应用第 ${week} 周：新增 ${stat.created} 笔，跳过重复 ${stat.skipped} 笔`, 2200, "info");
            return;
        }
        const weekToggle = t.closest("[data-rec-week-toggle]") as HTMLElement | null;
        if (weekToggle) {
            const week = Number(weekToggle.dataset.recWeekToggle) || 1;
            if (recurringOpenWeeks.has(week)) recurringOpenWeeks.delete(week);
            else recurringOpenWeeks.add(week);
            renderFinance(ctx);
            return;
        }
        const edit = t.closest("[data-rec-edit]") as HTMLElement | null;
        if (edit) {
            recurringForm = {id: edit.dataset.recEdit || null};
            renderFinance(ctx);
            const form = container.querySelector(".syfe-fin__recform");
            form?.scrollIntoView({block: "nearest", behavior: "smooth"});
            return;
        }
        const del = t.closest("[data-rec-del]") as HTMLElement | null;
        if (del) {
            const id = del.dataset.recDel || "";
            const item = getFinance().recurring.find(x => x.id === id);
            if (!item) return;
            confirm("删除周期项", `确定删除周期项“${item.note || item.category}”？已记入账本的流水不受影响。`, () => {
                deleteRecurringItem(plugin, id);
                if (recurringForm?.id === id) recurringForm = null;
                renderFinance(ctx);
                showMessage("已删除周期项", 1600, "info");
            });
        }
    });
}