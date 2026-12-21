// 「财务」视图：Momentum Finances 按功能并入规划器。
// 收支流水分录、月度汇总、预算进度、支出分类环图、近 6 个月收入/支出趋势、明细删除、CSV 导出与月报复制。
import {confirm, Dialog, showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addBudgetPlanCategory,
    addBudgetPlanSavings,
    addBankCard,
    addFinanceEntry,
    addFinanceExpenseCategory,
    addFinanceIncomeCategory,
    addFinanceIncomeSource,
    addRecurringItem,
    addSavingsBucket,
    addSavingsContribution,
    adjustBankCardSwipe,
    applyRecurringToMonth,
    budgetPlanBalance,
    budgetPlanUnallocated,
    copyPreviousBudgetPlan,
    deleteBudgetPlanCategory,
    deleteBudgetPlanSavings,
    deleteBankCard,
    deleteFinanceEntry,
    deleteFinanceExpenseCategory,
    deleteFinanceIncomeCategory,
    deleteFinanceIncomeSource,
    deleteRecurringItem,
    deleteSavingsBucket,
    getBudgetPlan,
    getBankCards,
    getBankCardSettings,
    getFinance,
    getProjects,
    getSavingsBuckets,
    getTasks,
    getTimeLogs,
    markBankCardActive,
    markBankCardRepaid,
    recurringDatesInMonth,
    recurringMonthlyEquivalent,
    savingsBalance,
    seedRecurringTemplate,
    syncBankTasks,
    setBudgetPlanIncome,
    setBudgetPlanRules,
    setFinanceBudget,
    setFinanceIncomeMode,
    setFinanceManualIncome,
    setFinanceStartingBalance,
    updateBudgetPlanCategory,
    updateBudgetPlanSavings,
    updateBankCard,
    updateBankCardSettings,
    updateFinanceExpenseCategory,
    updateFinanceIncomeSource,
    updateRecurringItem,
    updateSavingsBucket,
} from "../store";
import {addDays, addMonths, diffDays, formatCNFull, todayKey, yearMonthOf} from "../dates";
import {emptyState, escapeHTML, readLocalTextFile} from "../ui-common";
import {BankCard, BankCardKind, BankFeeCycle, DEFAULT_INCOME_CATEGORIES, FinanceData, FinanceEntry, FinanceIncomeMode, FinanceKind, Task} from "../types";
import {
    bankCardActiveDue,
    bankCardCycleInfo,
    bankCardRepaymentDue,
    bankDailyPlanLine,
    buildBankSwipePlan,
    normalizeMonthDay,
    rollBankCardCycles,
} from "../bank-cards";
import {fmtDuration} from "../task-time";
import {
    donutChartSVG,
    donutLegendHTML,
    lineChartSVG,
    multiLineChartSVG,
    ringProgressSVG,
} from "../../utils/charts";
import {RecurringItem, SavingsBucket} from "../types";
import {generateFinanceForecast, generateFinanceInsights, parseExpenseWithAi, suggestFinanceDistribution} from "../planner-ai";
import {collectMonthWorkEarnings, calculateTaskEarnings, expectedTaskEarnings, taskEffectiveMinutes, taskHasBilling, taskWorkDate} from "../task-pay";
import {
    describeMonthIncome,
    incomeModeShortLabel,
    resolveMonthIncome,
} from "../finance-income";
import {buildFinanceWorkbook, buildFinanceYearWorkbook, entriesToFinanceCsv, financeWorkbookFileName, financeYearWorkbookFileName, parseFinanceCsv} from "../finance-excel";
import {buildFinanceMonthReportMarkdown} from "../finance-report";
import {financeCurrencySymbol, financeExcelExportFolder, financeNoteFolder} from "../finance-format";
import {createDocWithMd, lsNotebooks, postJSON, querySQL, writeFile} from "../../api/file";

let currentMonth = yearMonthOf(todayKey());
let financeInsights: {month: string; text: string; usedAi: boolean} | null = null;
let financeInsightsBusy = false;
// 月末余额预测与收入/结余分配建议（Momentum financeAI forecastBalance / suggestDistribution）
let financeForecast: {month: string; text: string; usedAi: boolean; projectedBalance: number; projectedExpense: number; risk: string; daysLeft: number} | null = null;
let financeForecastBusy = false;
let financeDistribution: {month: string; rules: string[]; categoryPercents: Array<{name: string; percent: number}>; explanation: string; usedAi: boolean} | null = null;
let financeDistributionBusy = false;
let currentKind: FinanceKind = "expense";
let bucketAddOpen = false;
// 工作收入分析（Momentum FinancialAnalytics 按功能并入）
let finWorkFilter: "all" | "done" | "todo" = "all";
let finWorkOpen = new Set<string>();
let finWorkCatFilter = "all";
let finSourceAddOpen = false;
let finSourceEditId: string | null = null;
let finCatManageOpen = false;
// 月度预算分配计划（Momentum FinanceTracker Budget tab 按功能并入）
let finRulesEditing = false;
// 自定义支出分类管理（Momentum ExpenseCategories）
let finExpCatManageOpen = false;
let finExpCatEditId: string | null = null;
let bucketEditId: string | null = null;
let bucketContribId: string | null = null;
let recurringForm: {id: string | null} | null = null;
const recurringOpenWeeks = new Set<number>([1]);
// 银行卡管理（信用卡还款 / 免年费总任务 / 储蓄卡活跃账户）
let bankForm: {id: string | null; kind: BankCardKind} | null = null;
let bankPlanOpen = true;
let bankHelpOpen = false;

const BUCKET_COLORS = ["#2f9e44", "#f59e0b", "#8b5cf6", "#e64980", "#0c8599", "#eab308"];
const REC_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

interface CategoryDef {
    name: string;
    icon: string;
    keywords: string[];
    id?: string;
    custom?: boolean;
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
    if (kind === "income") return INCOME_CATEGORIES;
    const base = EXPENSE_CATEGORIES;
    const builtinNames = new Set(base.map(c => c.name));
    const customs: CategoryDef[] = (getFinance().expenseCategories || [])
        .filter(c => c && c.name && !builtinNames.has(c.name))
        .map(c => ({id: c.id, name: c.name, icon: c.icon || "📦", keywords: c.keywords || [], custom: true}));
    if (!customs.length) return base;
    const otherIdx = base.findIndex(c => c.name === "其他");
    if (otherIdx < 0) return [...base, ...customs];
    return [...base.slice(0, otherIdx), ...customs, ...base.slice(otherIdx)];
}

function expenseCategoryManagerHTML(): string {
    if (!finExpCatManageOpen) return "";
    const cats = categoriesOf("expense");
    const rows = cats.map(c => {
        if (!c.custom || !c.id) {
            return `<span class="syfe-fin__cattag is-builtin" title="内置支出分类">${escapeHTML(c.icon)} ${escapeHTML(c.name)}<em>内置</em></span>`;
        }
        if (finExpCatEditId === c.id) {
            return `<span class="syfe-fin__cattag is-editing" data-ec-id="${escapeHTML(c.id)}">
                <input class="b3-text-field syfe-fin__ecicon" data-ec-edit-icon maxlength="8" value="${escapeHTML(c.icon)}" title="图标">
                <input class="b3-text-field syfe-fin__ecname" data-ec-edit-name value="${escapeHTML(c.name)}" placeholder="分类名称">
                <input class="b3-text-field syfe-fin__eckw" data-ec-edit-kw value="${escapeHTML((c.keywords || []).join(","))}" placeholder="关键词，逗号分隔">
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-ec-save="${escapeHTML(c.id)}" title="保存">✓</button>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-ec-cancel title="取消">✕</button>
            </span>`;
        }
        return `<span class="syfe-fin__cattag" data-ec-id="${escapeHTML(c.id)}">${escapeHTML(c.icon)} ${escapeHTML(c.name)}
            <button class="b3-button b3-button--text syfe-pl__minibtn" data-ec-edit="${escapeHTML(c.id)}" title="编辑名称/图标/关键词">✎</button>
            <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-ec-del="${escapeHTML(c.id)}" title="删除自定义分类">✕</button>
        </span>`;
    }).join("");
    return `<div class="syfe-fin__catmgr">
        <div class="syfe-fin__catmgrhead"><b>支出分类管理</b>
            <span class="syfe-pl__small">内置分类保留；自定义分类可设图标与联想关键词（逗号分隔），手动记账与智能记账会自动识别；删除后历史流水保留原分类文字。</span>
        </div>
        <div class="syfe-fin__catmgrlist">${rows}</div>
        <div class="syfe-fin__inlineform syfe-fin__catmgrform">
            <input class="b3-text-field syfe-fin__ecicon" id="syfe-ec-new-icon" maxlength="8" value="📦" title="图标">
            <input class="b3-text-field syfe-fin__ecname" id="syfe-ec-new-name" placeholder="新支出分类名称">
            <input class="b3-text-field fn__flex-1" id="syfe-ec-new-kw" placeholder="关键词，逗号分隔，如：宠物,猫粮,狗粮">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-ec-add">+ 添加分类</button>
        </div>
    </div>`;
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
    return `${financeCurrencySymbol()}${v.toLocaleString("zh-CN", {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
}

function fmtShort(n: number): string {
    const v = Number(n) || 0;
    const symbol = financeCurrencySymbol();
    if (Math.abs(v) >= 10000) return `${symbol}${(v / 10000).toFixed(1)}万`;
    if (Math.abs(v) >= 1000) return `${symbol}${(v / 1000).toFixed(1)}k`;
    return fmtMoney(v);
}

function monthTitle(key: string): string {
    const [y, m] = key.split("-");
    return `${y} 年 ${Number(m)} 月`;
}

function downloadWorkbook(xml: string, filename: string): void {
    const blob = new Blob([xml], {type: "application/vnd.ms-excel;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function saveFinanceWorkbook(xml: string, filename: string, label: string): Promise<void> {
    const folder = financeExcelExportFolder();
    if (folder) {
        const targetPath = `/data/${folder}/${filename}`;
        try {
            await writeFile(targetPath, xml);
            showMessage(`已保存${label}到 ${targetPath}`, 2600, "info");
            return;
        } catch (e) {
            showMessage(`保存到 ${targetPath} 失败，改为浏览器下载：${(e as Error)?.message || e}`, 3600, "error");
        }
    }
    downloadWorkbook(xml, filename);
    showMessage(`已导出${label}`, 1800, "info");
}

function changeMonth(ctx: ViewCtx, delta: number): void {
    currentMonth = addMonths(`${currentMonth}-01`, delta).slice(0, 7);
    renderFinance(ctx);
}

// ==== 月度预算分配计划（Momentum FinanceTracker Budget tab）====

function budgetPlanHTML(month: string, finance: FinanceData, actualIncome: number, byCat: Map<string, number>): string {
    const plan = getBudgetPlan(month);
    const balance = budgetPlanBalance(plan);
    const unallocated = budgetPlanUnallocated(plan);
    const prevMonth = addMonths(`${month}-01`, -1).slice(0, 7);
    const hasPrev = !!(finance.budgetPlans && finance.budgetPlans[prevMonth]);
    const catTotal = Math.round(plan.categories.reduce((s, c) => s + c.amount, 0) * 100) / 100;
    const savTotal = Math.round(plan.savings.reduce((s, x) => s + x.amount, 0) * 100) / 100;
    const catsHTML = plan.categories.length ? plan.categories.map(c => {
        const actual = byCat.get(c.name) || 0;
        return `<div class="syfe-fin__bprow" data-bp-cat="${escapeHTML(c.id)}">
            <input class="b3-text-field syfe-fin__bpicon" data-bp-cat-icon value="${escapeHTML(c.icon)}" maxlength="4" title="图标">
            <input class="b3-text-field syfe-fin__bpname" data-bp-cat-name value="${escapeHTML(c.name)}" placeholder="分类名称" title="分类名称">
            <input class="b3-text-field syfe-fin__bpamt" data-bp-cat-amount type="number" min="0" step="0.01" value="${c.amount}" title="计划额度">
            <span class="syfe-fin__bpactual${actual > 0 ? "" : " is-empty"}" title="本月账本实际支出">${actual > 0 ? `实际 ${escapeHTML(fmtMoney(actual))}` : "实际 —"}</span>
            <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-bp-cat-del title="删除分类">🗑</button>
        </div>`;
    }).join("") : `<div class="syfe-fin__bpempty">还没有支出分类额度，点击「+ 添加分类」开始分配</div>`;
    const savingsHTML = plan.savings.length ? plan.savings.map(s => `<div class="syfe-fin__bprow" data-bp-sav="${escapeHTML(s.id)}">
            <input class="b3-text-field syfe-fin__bpicon" data-bp-sav-icon value="${escapeHTML(s.icon)}" maxlength="4" title="图标">
            <input class="b3-text-field syfe-fin__bpname" data-bp-sav-name value="${escapeHTML(s.name)}" placeholder="储蓄项名称" title="储蓄项名称">
            <input class="b3-text-field syfe-fin__bppct" data-bp-sav-percent type="number" min="0" max="100" step="1" value="${s.percent}" title="占预算结余百分比（修改后自动算金额）">
            <span class="syfe-fin__bppctsign">%</span>
            <input class="b3-text-field syfe-fin__bpamt" data-bp-sav-amount type="number" min="0" step="0.01" value="${s.amount}" title="分配金额（修改后自动反推百分比）">
            <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-bp-sav-del title="删除储蓄项">🗑</button>
        </div>`).join("") : `<div class="syfe-fin__bpempty">还没有储蓄分配，可按结余百分比自动计算</div>`;
    const rulesList = plan.rules.length
        ? `<ul class="syfe-fin__bpruleslist">${plan.rules.map(r => `<li>${escapeHTML(r)}</li>`).join("")}</ul>`
        : `<div class="syfe-pl__small">还没有分配规则（如：收入到账先存 20%，剩余按 5:3:2 分配）</div>`;
    return `<div class="syfe-fin__panel syfe-fin__budgetplan">
        <div class="syfe-fin__panelhead">月度预算分配计划 <span class="syfe-pl__small">${escapeHTML(monthTitle(month))} · 仅用于计划分配，不影响账本实际收支</span>
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-bp-copy ${hasPrev ? "" : "disabled"} title="${hasPrev ? `复制 ${escapeHTML(prevMonth)} 的支出分类 / 储蓄比例 / 规则（不复制计划收入）` : "上月还没有预算计划"}">复制上月计划</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-bp-rules-toggle>${finRulesEditing ? "收起规则" : "编辑规则"}</button>
        </div>
        <div class="syfe-fin__bpsummary">
            <label class="syfe-fin__bpincomelabel">计划月收入
                <input class="b3-text-field syfe-fin__bpincome" data-bp-income type="number" min="0" step="0.01" value="${plan.income > 0 ? plan.income : ""}" placeholder="本月实际口径 ${escapeHTML(fmtMoney(actualIncome))}" title="计划用于分配的月收入，失焦或回车保存">
            </label>
            <span>支出分类 <b>${escapeHTML(fmtMoney(catTotal))}</b></span>
            <span>预算结余 <b class="${balance < 0 ? "syfe-pl__danger" : ""}">${escapeHTML(fmtMoney(balance))}</b></span>
            <span>储蓄分配 <b>${escapeHTML(fmtMoney(savTotal))}</b></span>
            <span>待分配 <b class="${unallocated < 0 ? "syfe-pl__danger" : ""}">${escapeHTML(fmtMoney(unallocated))}</b></span>
        </div>
        ${balance < 0 ? `<div class="syfe-fin__bpwarn">⚠ 支出分类额度已超过计划收入 ${escapeHTML(fmtMoney(-balance))}</div>` : ""}
        <div class="syfe-fin__bpcols">
            <div class="syfe-fin__bpcol">
                <div class="syfe-fin__bpcolhead"><b>支出分类额度</b><span class="fn__flex-1"></span><button class="b3-button b3-button--outline syfe-pl__minibtn" data-bp-cat-add>+ 添加分类</button></div>
                ${catsHTML}
            </div>
            <div class="syfe-fin__bpcol">
                <div class="syfe-fin__bpcolhead"><b>储蓄分配</b><span class="fn__flex-1"></span><button class="b3-button b3-button--outline syfe-pl__minibtn" data-bp-sav-add>+ 添加储蓄项</button></div>
                ${savingsHTML}
                <div class="syfe-pl__small syfe-fin__bphint">百分比按预算结余（计划收入 − 支出分类）自动计算；填固定金额时百分比会同步反推。</div>
            </div>
        </div>
        <div class="syfe-fin__bprules">
            <b>自由分配规则</b>
            ${finRulesEditing
        ? `<textarea class="b3-text-field syfe-fin__bprulestext" id="syfe-bp-rules" rows="3" placeholder="每行一条规则，如：收入到账先存 20%">${escapeHTML(plan.rules.join("\n"))}</textarea>
                <div class="syfe-fin__inlineform"><button class="b3-button b3-button--outline syfe-pl__minibtn" data-bp-rules-save>保存规则</button><button class="b3-button b3-button--text syfe-pl__minibtn" data-bp-rules-cancel>取消</button></div>`
        : rulesList}
        </div>
    </div>`;
}

// ==== 工作收入分析（Momentum FinancialAnalytics 按功能并入）====

function workAnalyticsHTML(month: string, finance: FinanceData, tasks: ReturnType<typeof getTasks>, logs: ReturnType<typeof getTimeLogs>): string {
    const logSecByTask = new Map<string, number>();
    for (const l of logs) {
        if (l?.taskId) logSecByTask.set(l.taskId, (logSecByTask.get(l.taskId) || 0) + Math.max(0, Number(l.duration) || 0));
    }
    const logSecOf = (id: string) => logSecByTask.get(id) || 0;
    const workTasks = tasks.filter(t => t.isWorkTask && taskWorkDate(t).startsWith(month));
    const taskIncome = Math.round(workTasks
        .filter(t => t.status === "done")
        .reduce((s, t) => s + calculateTaskEarnings(t, logSecOf(t.id)), 0) * 100) / 100;
    const allSources = finance.manualIncomeSources
        .filter(s => s.date.startsWith(month))
        .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    const manualTotal = Math.round(allSources.reduce((s, x) => s + x.amount, 0) * 100) / 100;
    const totalIncome = Math.round((taskIncome + manualTotal) * 100) / 100;
    const cats = finance.incomeCategories.length ? finance.incomeCategories.slice() : DEFAULT_INCOME_CATEGORIES.slice();
    for (const s of allSources) {
        if (s.category && !cats.includes(s.category)) cats.push(s.category);
    }
    if (finWorkCatFilter !== "all" && !cats.includes(finWorkCatFilter)) finWorkCatFilter = "all";
    const sources = allSources.filter(s => finWorkCatFilter === "all" || s.category === finWorkCatFilter);
    const filteredTasks = workTasks.filter(t =>
        finWorkFilter === "all" ? true : finWorkFilter === "done" ? t.status === "done" : t.status !== "done");
    const projects = getProjects();
    const projById = new Map(projects.map(p => [p.id, p]));
    const groups = new Map<string, {key: string; name: string; icon: string; color: string; tasks: typeof filteredTasks; earnTotal: number; doneCount: number}>();
    for (const t of filteredTasks) {
        const key = t.projectId && projById.has(t.projectId) ? t.projectId : "__none__";
        const pr = key === "__none__" ? null : projById.get(key);
        let g = groups.get(key);
        if (!g) {
            g = {key, name: pr?.name || "未归属项目", icon: pr?.icon || "📥", color: pr?.color || "#647177", tasks: [], earnTotal: 0, doneCount: 0};
            groups.set(key, g);
        }
        g.tasks.push(t);
        if (t.status === "done") {
            g.doneCount += 1;
            g.earnTotal += calculateTaskEarnings(t, logSecOf(t.id));
        }
    }
    const groupList = Array.from(groups.values()).sort((a, b) => b.earnTotal - a.earnTotal || b.tasks.length - a.tasks.length || a.name.localeCompare(b.name, "zh-CN"));
    for (const g of groupList) g.tasks.sort((a, b) => taskWorkDate(b).localeCompare(taskWorkDate(a)) || calculateTaskEarnings(b, logSecOf(b.id)) - calculateTaskEarnings(a, logSecOf(a.id)));
    const catChips = `<span class="syfe-fin__fwchip${finWorkCatFilter === "all" ? " is-active" : ""}" data-fw-cat="all">全部</span>`
        + cats.map(c => `<span class="syfe-fin__fwchip${finWorkCatFilter === c ? " is-active" : ""}" data-fw-cat="${escapeHTML(c)}">${escapeHTML(c)}</span>`).join("");
    const groupsHTML = groupList.length ? groupList.map(g => {
        const open = finWorkOpen.has(g.key);
        const rows = open ? g.tasks.map(t => {
            const ls = logSecOf(t.id);
            const mins = taskEffectiveMinutes(t, ls);
            const done = t.status === "done";
            const amount = done ? calculateTaskEarnings(t, ls) : expectedTaskEarnings(t, ls);
            const statusLabel = done ? "已完成" : t.status === "doing" ? "进行中" : "待办";
            const statusCls = done ? "is-done" : t.status === "doing" ? "is-doing" : "is-todo";
            const payText = t.paymentType === "day" ? `按天 ${fmtMoney(Number(t.rate) || 0)}/天` : `按小时 ${fmtMoney(Number(t.rate) || 0)}/h`;
            return `<div class="syfe-fin__fwtaskrow" data-fw-task="${escapeHTML(t.id)}">
                <span class="syfe-fin__fwdate">${escapeHTML(taskWorkDate(t) || "—")}</span>
                <span class="syfe-fin__fwstatus ${statusCls}">${statusLabel}</span>
                <b class="syfe-fin__fwtasktitle">${escapeHTML(t.title)}</b>
                <span class="syfe-pl__small">${mins > 0 ? escapeHTML(fmtDuration(Math.round(mins * 60))) : "—"}</span>
                <span class="syfe-pl__small">${escapeHTML(payText)}</span>
                <span class="syfe-fin__fwtaskearn${done ? "" : " is-est"}">${amount > 0 ? (done ? escapeHTML(fmtMoney(amount)) : `预计 ${escapeHTML(fmtMoney(amount))}`) : "—"}</span>
            </div>`;
        }).join("") : "";
        return `<div class="syfe-fin__fwgroup">
            <div class="syfe-fin__fwgrouphead" data-fw-group="${escapeHTML(g.key)}">
                <span class="syfe-fin__fwar">${open ? "▾" : "▸"}</span>
                <span class="syfe-fin__catdot" style="background:${escapeHTML(g.color)}"></span>
                <b>${escapeHTML(g.icon)} ${escapeHTML(g.name)}</b>
                <span class="syfe-pl__small">${g.tasks.length} 项 · 已完成 ${g.doneCount}</span>
                <span class="fn__flex-1"></span>
                <b class="syfe-fin__fwgearn">${escapeHTML(fmtMoney(g.earnTotal))}</b>
            </div>
            ${open ? `<div class="syfe-fin__fwgrouplist">${rows}</div>` : ""}
        </div>`;
    }).join("") : `<div class="syfe-fin__empty">${workTasks.length ? "当前状态下没有工作计费任务" : "本月还没有工作计费任务。在任务编辑里勾选「工作计费」并设置时薪/日薪后，会在这里按项目统计收入。"}</div>`;

    const sourcesHTML = sources.length ? sources.map(s => {
        const editing = finSourceEditId === s.id;
        if (editing) {
            const catOpts = (cats.includes(s.category) ? cats : [...cats, s.category]).map(c => `<option value="${escapeHTML(c)}"${c === s.category ? " selected" : ""}>${escapeHTML(c)}</option>`).join("");
            return `<div class="syfe-fin__fwsource is-editing" data-fw-source="${escapeHTML(s.id)}">
                <div class="syfe-fin__inlineform">
                    <input class="b3-text-field" id="syfe-fs-edit-name" placeholder="名称" value="${escapeHTML(s.name)}">
                    <input class="b3-text-field syfe-fin__w110" id="syfe-fs-edit-amount" type="number" min="0" step="0.01" value="${s.amount}">
                    <select class="b3-select" id="syfe-fs-edit-cat">${catOpts}</select>
                    <input class="b3-text-field syfe-fin__date" id="syfe-fs-edit-date" type="date" value="${escapeHTML(s.date)}">
                    <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fs-edit-save="${escapeHTML(s.id)}">保存</button>
                    <button class="b3-button b3-button--text syfe-pl__minibtn" data-fs-edit-cancel>取消</button>
                </div>
            </div>`;
        }
        return `<div class="syfe-fin__fwsource" data-fw-source="${escapeHTML(s.id)}">
            <span class="syfe-fin__fwdate">${escapeHTML(s.date)}</span>
            <span class="syfe-fin__fwtag">${escapeHTML(s.category)}</span>
            <b class="fn__flex-1">${escapeHTML(s.name)}</b>
            <span class="syfe-fin__fwsourceamt">+${escapeHTML(fmtMoney(s.amount))}</span>
            <button class="b3-button b3-button--text syfe-pl__minibtn" data-fs-edit="${escapeHTML(s.id)}" title="编辑额外收入">✎</button>
            <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-fs-del="${escapeHTML(s.id)}" title="删除额外收入">🗑</button>
        </div>`;
    }).join("") : `<div class="syfe-fin__bpempty">${allSources.length ? "该分类本月没有额外收入" : "还没有额外收入来源（如兼职、外包、副业、利息等）"}</div>`;

    const addCatOpts = cats.map(c => `<option value="${escapeHTML(c)}">${escapeHTML(c)}</option>`).join("");
    const defaultDate = month === yearMonthOf(todayKey()) ? todayKey() : `${month}-01`;
    const addFormHTML = finSourceAddOpen ? `<div class="syfe-fin__fwsourceadd">
        <div class="syfe-fin__inlineform">
            <input class="b3-text-field" id="syfe-fs-name" placeholder="收入名称，如 外包项目尾款">
            <input class="b3-text-field syfe-fin__w110" id="syfe-fs-amount" type="number" min="0" step="0.01" placeholder="金额">
            <select class="b3-select" id="syfe-fs-cat">${addCatOpts}</select>
            <input class="b3-text-field syfe-fin__date" id="syfe-fs-date" type="date" value="${defaultDate}">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-fs-save">添加</button>
            <button class="b3-button b3-button--text syfe-pl__minibtn" id="syfe-fs-cancel">取消</button>
        </div>
        <div class="syfe-pl__small">额外收入仅用于工作收入分析口径，不自动写入财务账本；可在下方分类管理中维护收入分类。</div>
    </div>` : "";
    const catManageHTML = finCatManageOpen ? `<div class="syfe-fin__fwcatmanage">
        <div class="syfe-fin__fwcatlist">${cats.map(c => `<span class="syfe-fin__fwtag">${escapeHTML(c)}<button class="syfe-fin__fwtagdel" data-fc-del="${escapeHTML(c)}" title="删除分类">×</button></span>`).join("")}</div>
        <div class="syfe-fin__inlineform">
            <input class="b3-text-field" id="syfe-fc-new" placeholder="新收入分类名称">
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-fc-add">添加分类</button>
        </div>
    </div>` : "";

    return `<div class="syfe-fin__panel syfe-fin__workana">
        <div class="syfe-fin__panelhead">工作收入分析 <span class="syfe-pl__small">${escapeHTML(monthTitle(month))} · 任务报酬按完成日期归属 · 额外收入独立于账本</span>
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-fw-cat-manage">${finCatManageOpen ? "收起分类管理" : "管理收入分类"}</button>
        </div>
        <div class="syfe-fin__fwkpis">
            <div class="syfe-fin__fwcard"><span>任务收入</span><b>${escapeHTML(fmtMoney(taskIncome))}</b><small>已完成 ${workTasks.filter(t => t.status === "done").length} 项 · 本月共 ${workTasks.length} 项</small></div>
            <div class="syfe-fin__fwcard"><span>额外收入</span><b>${escapeHTML(fmtMoney(manualTotal))}</b><small>${allSources.length} 笔手动来源</small></div>
            <div class="syfe-fin__fwcard is-total"><span>工作总收入</span><b>${escapeHTML(fmtMoney(totalIncome))}</b><small>任务收入 + 额外收入</small></div>
        </div>
        ${catManageHTML}
        <div class="syfe-fin__fwtaskhead">
            <b>任务收入（按项目）</b>
            <span class="syfe-fin__fwfilters">
                ${([["all", "全部"], ["done", "已完成"], ["todo", "待办"]] as Array<["all" | "done" | "todo", string]>).map(([id, label]) =>
                    `<span class="syfe-fin__fwchip${finWorkFilter === id ? " is-active" : ""}" data-fw-filter="${id}">${label}</span>`).join("")}
            </span>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">共 ${filteredTasks.length} 项 · 点击项目展开明细</span>
        </div>
        <div class="syfe-fin__fwgroups">${groupsHTML}</div>
        <div class="syfe-fin__fwsourceshead">
            <b>额外收入来源</b>
            <span class="syfe-fin__fwfilters">${catChips}</span>
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-fs-add-toggle">${finSourceAddOpen ? "收起" : "+ 添加额外收入"}</button>
        </div>
        ${addFormHTML}
        <div class="syfe-fin__fwsources">${sourcesHTML}</div>
    </div>`;
}

function bankStatusText(daysLeft: number): string {
    if (daysLeft < 0) return `已逾期 ${-daysLeft} 天`;
    if (daysLeft === 0) return "今天";
    return `还有 ${daysLeft} 天`;
}

function bankCycleRowHTML(card: BankCard, cycle: BankFeeCycle, label: string, today: string): string {
    const info = bankCardCycleInfo(card, cycle, today);
    const isOverdue = info.remaining > 0 && info.dueDate < today;
    const pct = info.required > 0 ? Math.min(100, Math.round((info.done / info.required) * 100)) : 0;
    const doneFlag = info.required <= 0 ? "免年费/不跟踪" : info.remaining <= 0 ? "已达标 ✓" : `还差 ${info.remaining} 笔`;
    return `<div class="syfe-bank__cycle${isOverdue ? " is-overdue" : ""}">
        <div class="syfe-bank__cyclehead">
            <b>${escapeHTML(label)}</b>
            <span class="syfe-pl__small">${escapeHTML(info.dueDate)} 收取${isOverdue ? " · 已过收取日" : ""}</span>
            <span class="syfe-bank__cycleprog">${info.required > 0 ? `${info.done}/${info.required} 笔` : "无需任务"} · ${escapeHTML(doneFlag)}</span>
        </div>
        ${info.required > 0 ? `<div class="syfe-bank__track"><i style="width:${pct}%"></i></div>
        <div class="syfe-bank__actions">
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-bank-swipe-id="${escapeHTML(card.id)}" data-bank-swipe-cycle="${cycle}" data-bank-swipe-action="inc">+1 笔</button>
            <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-bank-swipe-id="${escapeHTML(card.id)}" data-bank-swipe-cycle="${cycle}" data-bank-swipe-action="dec">-1</button>
            ${info.remaining > 0
        ? `<button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-bank-swipe-id="${escapeHTML(card.id)}" data-bank-swipe-cycle="${cycle}" data-bank-swipe-action="done">标记达标</button>`
        : `<button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-bank-swipe-id="${escapeHTML(card.id)}" data-bank-swipe-cycle="${cycle}" data-bank-swipe-action="reset">重开</button>`}
        </div>` : ""}
    </div>`;
}

function bankPanelHTML(tasks: Task[], today: string): string {
    const cards = getBankCards();
    const settings = getBankCardSettings();
    const plan = buildBankSwipePlan(cards, settings, today);
    const creditCards = cards.filter(c => c.kind === "credit");
    const debitCards = cards.filter(c => c.kind === "debit");
    const editing = bankForm?.id ? cards.find(c => c.id === bankForm!.id) || null : null;
    const formKind: BankCardKind = editing ? editing.kind : (bankForm?.kind || "credit");

    const cardPriorityMap = new Map<string, number>();
    for (const o of plan.obligations) {
        if (!cardPriorityMap.has(o.cardId) || o.priority < cardPriorityMap.get(o.cardId)!) cardPriorityMap.set(o.cardId, o.priority);
    }

    const cardRowHTML = (c: BankCard): string => {
        const isCredit = c.kind === "credit";
        const prio = cardPriorityMap.get(c.id);
        let body = "";
        if (isCredit) {
            const repayDue = c.repaymentDay ? bankCardRepaymentDue(c, today) : undefined;
            const repayDays = repayDue ? diffDays(today, repayDue) : 0;
            const repayTask = c.repaymentTaskId ? tasks.find(t => t.id === c.repaymentTaskId) : undefined;
            body = `<div class="syfe-bank__meta">
                <span>账单日 每月 <b>${c.billDay ?? "—"}</b> 日</span>
                <span>还款日 每月 <b>${c.repaymentDay ?? "—"}</b> 日</span>
                ${repayDue ? `<span>下次还款 <b class="${repayDays < 0 ? "syfe-bank__danger" : ""}">${escapeHTML(repayDue)}</b>（${escapeHTML(bankStatusText(repayDays))}）</span>` : `<span class="syfe-pl__small">未设置还款日</span>`}
                ${c.annualFeeAmount ? `<span>年费 <b>${escapeHTML(fmtMoney(c.annualFeeAmount))}</b> 元/年</span>` : ""}
                ${c.annualFeeMonthDay ? `<span>年费日 每年 <b>${escapeHTML(c.annualFeeMonthDay)}</b></span>` : ""}
                ${repayDue ? `<button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-bank-repaid="${escapeHTML(c.id)}" title="记录已还款并推进到下一个还款日">记一次还款</button>` : ""}
            </div>
            <div class="syfe-pl__small">${repayTask
        ? `还款任务：${repayTask.status === "done" ? "已完成" : repayTask.due ? `待还至 ${escapeHTML(repayTask.due)}` : "待办"} · 提前 ${c.repaymentLeadDays ?? 3} 天提醒`
        : "还款任务将在保存/同步后生成"}</div>
            ${c.annualFeeMonthDay
        ? `<div class="syfe-bank__cycles">
                ${bankCycleRowHTML(c, "current", "本期年费", today)}
                ${bankCycleRowHTML(c, "next", "下一年年费", today)}
            </div>`
        : `<div class="syfe-pl__small">未设置年费收取日：不生成免年费任务（终身免年费可留空）。</div>`}`;
        } else {
            const due = bankCardActiveDue(c, today);
            const daysLeft = diffDays(today, due);
            const activityTask = c.activityTaskId ? tasks.find(t => t.id === c.activityTaskId) : undefined;
            const interval = Math.max(1, Math.round(Number(c.activityIntervalDays) || 90));
            body = `<div class="syfe-bank__meta">
                <span>活跃周期 每 <b>${interval}</b> 天</span>
                <span>上次活跃 <b>${escapeHTML(c.lastActiveDate || "未记录")}</b></span>
                <span>下次到期 <b class="${daysLeft < 0 ? "syfe-bank__danger" : ""}">${escapeHTML(due)}</b>（${escapeHTML(bankStatusText(daysLeft))}）</span>
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-bank-active="${escapeHTML(c.id)}" title="记录今天完成一次主动交易，并顺延到下一周期">记一次活跃</button>
            </div>
            ${c.activityAction ? `<div class="syfe-pl__small">活跃动作：${escapeHTML(c.activityAction)}</div>` : ""}
            ${c.managementFeeNote ? `<div class="syfe-pl__small">管理费/余额提示：${escapeHTML(c.managementFeeNote)}</div>` : ""}
            <div class="syfe-pl__small">${activityTask
        ? `活跃任务：${activityTask.status === "done" ? "已完成" : activityTask.due ? `下次 ${escapeHTML(activityTask.due)}` : "待办"}`
        : "活跃任务将在保存/同步后生成"}</div>`;
        }
        return `<div class="syfe-bank__card" data-bank-card="${escapeHTML(c.id)}">
            <div class="syfe-bank__cardhead">
                <span class="syfe-bank__kind ${isCredit ? "is-credit" : "is-debit"}">${isCredit ? "信用卡" : "储蓄卡"}</span>
                <b>${escapeHTML(c.bankName)}</b>
                <span class="syfe-bank__cardname">${escapeHTML(c.cardName)}</span>
                ${c.note ? `<span class="syfe-pl__small">${escapeHTML(c.note)}</span>` : ""}
                <span class="fn__flex-1"></span>
                ${prio ? `<span class="syfe-bank__prio" title="按年费收取日从早到晚排序，P1 优先">P${prio}</span>` : ""}
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-bank-edit="${escapeHTML(c.id)}">编辑</button>
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-bank-del="${escapeHTML(c.id)}">删除</button>
            </div>
            ${body}
        </div>`;
    };

    const editBill = editing?.billDay ?? 10;
    const editRepay = editing?.repaymentDay ?? 20;
    const editRepayLead = editing?.repaymentLeadDays ?? 3;
    const editFeeAmount = editing?.annualFeeAmount ?? "";
    const editFeeDate = editing ? (editing.annualFeeMonthDay || "") : "03-15";
    const editCurReq = editing?.currentRequired ?? 6;
    const editCurDone = editing?.currentDone ?? 0;
    const editNextReq = editing?.nextRequired ?? 6;
    const editNextDone = editing?.nextDone ?? 0;
    const editInterval = editing?.activityIntervalDays ?? 90;
    const editLastActive = editing?.lastActiveDate || today;
    const editAction = editing?.activityAction || "发生 1 笔主动交易（消费 / 转账 / 缴费）";
    const editFeeNote = editing?.managementFeeNote || "";

    const formHTML = bankForm ? `<div class="syfe-bank__form">
        <div class="syfe-bank__formtitle">${editing ? `编辑银行卡：${escapeHTML(editing.bankName)} ${escapeHTML(editing.cardName)}` : "添加银行卡"}</div>
        <div class="syfe-fin__inlineform">
            <label class="syfe-pl__small">类型
                <select class="b3-select" id="syfe-bank-kind" ${editing ? "disabled" : ""}>
                    <option value="credit"${formKind === "credit" ? " selected" : ""}>信用卡</option>
                    <option value="debit"${formKind === "debit" ? " selected" : ""}>储蓄卡</option>
                </select>
            </label>
            <input class="b3-text-field" id="syfe-bank-bank" placeholder="银行名称，如 招商银行" value="${escapeHTML(editing?.bankName || "")}">
            <input class="b3-text-field" id="syfe-bank-name" placeholder="卡片别名或尾号（不存完整卡号）" value="${escapeHTML(editing?.cardName || "")}">
            <input class="b3-text-field syfe-fin__flex" id="syfe-bank-note" placeholder="备注（可选）" value="${escapeHTML(editing?.note || "")}">
        </div>
        <div class="syfe-bank__fields" data-bank-kind-fields="credit" style="display:${formKind === "credit" ? "" : "none"}">
            <div class="syfe-fin__inlineform">
                <label class="syfe-pl__small">账单日（1-31）<input class="b3-text-field syfe-bank__num" id="syfe-bank-bill" type="number" min="1" max="31" value="${editBill}"></label>
                <label class="syfe-pl__small">还款日（1-31）<input class="b3-text-field syfe-bank__num" id="syfe-bank-repay-day" type="number" min="1" max="31" value="${editRepay}"></label>
                <label class="syfe-pl__small">还款提前提醒（天）<input class="b3-text-field syfe-bank__num" id="syfe-bank-repay-lead" type="number" min="0" max="60" value="${editRepayLead}"></label>
                <label class="syfe-pl__small">年费金额（元/年）<input class="b3-text-field syfe-bank__num" id="syfe-bank-fee-amount" type="number" min="0" step="0.01" placeholder="可选" value="${editFeeAmount}"></label>
                <label class="syfe-pl__small">年费收取日（MM-DD）<input class="b3-text-field syfe-bank__num" id="syfe-bank-fee-date" type="text" placeholder="如 03-15，留空不跟踪" value="${escapeHTML(editFeeDate)}"></label>
            </div>
            <div class="syfe-fin__inlineform">
                <label class="syfe-pl__small">本期免年费需刷笔数 <input class="b3-text-field syfe-bank__num" id="syfe-bank-cur-req" type="number" min="0" max="999" value="${editCurReq}"></label>
                <label class="syfe-pl__small">本期已刷 <input class="b3-text-field syfe-bank__num" id="syfe-bank-cur-done" type="number" min="0" max="999" value="${editCurDone}"></label>
                <label class="syfe-pl__small">下一年需刷笔数 <input class="b3-text-field syfe-bank__num" id="syfe-bank-next-req" type="number" min="0" max="999" value="${editNextReq}"></label>
                <label class="syfe-pl__small">下一年已刷 <input class="b3-text-field syfe-bank__num" id="syfe-bank-next-done" type="number" min="0" max="999" value="${editNextDone}"></label>
            </div>
            <div class="syfe-pl__small">「本期年费」按下一个年费收取日滚动计算；0 笔表示该年免年费/不跟踪。只保存卡片别名或尾号，不保存完整卡号。</div>
        </div>
        <div class="syfe-bank__fields" data-bank-kind-fields="debit" style="display:${formKind === "debit" ? "" : "none"}">
            <div class="syfe-fin__inlineform">
                <label class="syfe-pl__small">活跃周期（天）<input class="b3-text-field syfe-bank__num" id="syfe-bank-interval" type="number" min="1" max="3650" value="${editInterval}"></label>
                <label class="syfe-pl__small">上次活跃日期 <input class="b3-text-field" id="syfe-bank-last-active" type="date" value="${escapeHTML(editLastActive)}"></label>
                <input class="b3-text-field syfe-fin__flex" id="syfe-bank-action" placeholder="活跃动作说明" value="${escapeHTML(editAction)}">
            </div>
            <div class="syfe-fin__inlineform">
                <input class="b3-text-field syfe-fin__flex" id="syfe-bank-fee-note" placeholder="管理费/余额提示（可选），如：季日均余额低于 500 元收 3 元/季；代发工资账户免收" value="${escapeHTML(editFeeNote)}">
            </div>
            <div class="syfe-pl__small">建议每 3 个月至少 1 笔主动交易，避免长期无交易被暂停非柜面业务或转睡眠账户；周期天数可按银行规则调整。</div>
        </div>
        <div class="syfe-fin__inlineform">
            <button type="button" class="b3-button b3-button--outline" id="syfe-bank-save">${editing ? "保存修改" : "添加银行卡"}</button>
            <button type="button" class="b3-button b3-button--text" id="syfe-bank-cancel">取消</button>
        </div>
    </div>` : "";

    const planHTML = `<div class="syfe-bank__plan">
        <div class="syfe-bank__planhead">
            <b>多卡免年费总任务</b>
            ${plan.totalRemaining > 0
        ? `<span class="syfe-bank__badge">${plan.obligations.length} 项待刷 · ${plan.totalRemaining} 笔</span>`
        : `<span class="syfe-bank__badge is-ok">全部达标</span>`}
            <span class="fn__flex-1"></span>
            <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" id="syfe-bank-plan-toggle">${bankPlanOpen ? "收起拆分" : "展开拆分"}</button>
        </div>
        ${plan.totalRemaining > 0 ? `<div class="syfe-bank__planstats">
            <div><span>剩余总笔数</span><b>${plan.totalRemaining} 笔</b></div>
            <div><span>每天计划</span><b>${plan.dailySwipeLimit} 笔</b></div>
            <div><span>预计需要</span><b>${plan.requiredDays} 天</b></div>
            <div><span>预计完成日</span><b>${escapeHTML(plan.completionDate || "—")}</b></div>
            <div><span>提前 ${plan.reminderLeadDays} 天提醒</span><b>${escapeHTML(plan.reminderDate || "—")}${plan.reminderPast ? " · 已到提醒窗口" : ""}</b></div>
        </div>
        ${plan.riskCount > 0 ? `<div class="syfe-bank__warn">⚠ 按每天 ${plan.dailySwipeLimit} 笔拆分，有 ${plan.riskCount} 项可能赶不上年费收取日；可提高每日刷卡次数或调整开始日期。</div>` : ""}
        ${bankPlanOpen ? `<div class="syfe-bank__obs">
            ${plan.obligations.map(o => `<div class="syfe-bank__ob${o.risk ? " is-risk" : ""}">
                <span class="syfe-bank__prio">P${o.priority}</span>
                <span class="syfe-bank__obname">${escapeHTML(o.bankName)} ${escapeHTML(o.cardName)}</span>
                <span class="syfe-pl__small">${escapeHTML(o.cycleLabel)} · ${escapeHTML(o.dueDate)} 收取（${o.overdue ? "已过收取日" : `还有 ${o.daysLeft} 天`}）</span>
                <span class="fn__flex-1"></span>
                <span class="syfe-bank__obremain">剩 ${o.remaining}/${o.required} 笔</span>
                ${o.plannedFinishDate ? `<span class="syfe-pl__small">计划 ${escapeHTML(o.plannedFinishDate)} 完成</span>` : ""}
                ${o.risk ? `<span class="syfe-bank__risk">⚠ 晚 ${o.riskDays} 天</span>` : ""}
            </div>`).join("")}
        </div>
        <div class="syfe-bank__daily">
            <div class="syfe-bank__dailylabel">每日刷卡拆分（按优先级 P1→P${plan.obligations.length} 自动分配，显示前 14 天）</div>
            <div class="syfe-bank__dailygrid">
                ${plan.dailyPlans.slice(0, 14).map(d => `<div class="syfe-bank__day${d.date === today ? " is-today" : ""}">
                    <b>${escapeHTML(d.date.slice(5))}${d.date === today ? " 今天" : ""}</b>
                    <span>${escapeHTML(bankDailyPlanLine(d))}</span>
                    <em>${d.total} 笔</em>
                </div>`).join("")}
                ${plan.dailyPlans.length > 14 ? `<div class="syfe-bank__day syfe-bank__day--more">… 还有 ${plan.dailyPlans.length - 14} 天，完整拆分见同步后的总任务说明</div>` : ""}
            </div>
        </div>` : ""}
        <div class="syfe-pl__small">提醒复用规划器任务提醒：总任务截止日 ${escapeHTML(plan.completionDate || "—")}，提前 ${plan.reminderLeadDays} 天提醒（${escapeHTML(plan.reminderDate || "—")}）。</div>`
        : `<div class="syfe-fin__empty">暂无待刷免年费的信用卡。添加信用卡并填写年费收取日与免刷笔数后，会自动按年费收取日排序并拆分每日刷卡计划。</div>`}
    </div>`;

    const settingsHTML = `<div class="syfe-bank__settings">
        <label class="syfe-pl__small">每天刷卡次数 <input class="b3-text-field syfe-bank__num" id="syfe-bank-daily" type="number" min="1" max="99" value="${plan.dailySwipeLimit}"></label>
        <label class="syfe-pl__small">提前提醒（天）<input class="b3-text-field syfe-bank__num" id="syfe-bank-lead" type="number" min="0" max="365" value="${plan.reminderLeadDays}"></label>
        <label class="syfe-pl__small">计划开始日 <input class="b3-text-field" id="syfe-bank-start" type="date" value="${escapeHTML(plan.startDate)}"></label>
        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-bank-settings-save">保存设置</button>
        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-bank-sync" title="按当前银行卡与设置重新同步规划器任务">🔄 同步任务</button>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" id="syfe-bank-help-toggle">${bankHelpOpen ? "收起规则参考" : "规则参考"}</button>
    </div>`;

    const helpHTML = bankHelpOpen ? `<div class="syfe-bank__help">
        <b>年费与免年费</b>
        <ul>
            <li>多数银行信用卡激活后按年收取年费：以激活后首个（或次个）账单日为年费收取记账日，此后每年在相同月份账单日扣收；年费周期以上一个年费日到下一个年费日前一天计算。</li>
            <li>常见减免为「刷满 N 笔免当年/次年年费」，部分银行同时要求消费金额（如满 N 笔且满 X 元）或按积分/刚性年费处理；首年免年费与次年刷卡达标规则可能不同。</li>
            <li>免年费笔数通常只统计消费/计积分交易，存款、取现、转账一般不计入，退货会扣减已累计笔数；具体以发卡行最新公告和账单为准。</li>
        </ul>
        <b>账单与还款</b>
        <ul>
            <li>账单日与还款日间隔由发卡行固定（例如账单日后第 19 天、或每月 28 日等）；建议在到期前 2~3 天检查自动还款与账户余额。</li>
            <li>不少银行提供约 3 天还款宽限期，但并非所有卡都有；逾期可能产生利息/违约金，以发卡行规则为准。</li>
        </ul>
        <b>储蓄卡活跃账户</b>
        <ul>
            <li>长期无主动交易可能被限制：连续约 6 个月无交易可能暂停非柜面业务，长期无交易且低余额可能转为睡眠账户；可每季度至少做 1 笔主动交易（消费、转账、缴费）。</li>
            <li>小额账户管理费常见于季日均余额低于 300~500 元的账户（约 3 元/季）；多数银行每人在同一家银行可申请 1 个账户免年费和小额账户管理费，唯一账户通常自动免；代发工资、退休金、社保、公积金等账户常见免收。</li>
            <li>不同银行与地区规则差异较大，部分银行已取消小额账户管理费；请以发卡行最新服务价目表为准。</li>
        </ul>
    </div>` : "";

    const cardsHTML = cards.length
        ? `<div class="syfe-bank__list">${creditCards.map(cardRowHTML).join("")}${debitCards.map(cardRowHTML).join("")}</div>`
        : emptyState("还没有银行卡", "点击右上角「＋ 添加银行卡」录入信用卡或储蓄卡，系统会自动生成还款、免年费与活跃账户任务");

    const nextDebts = debitCards.map(c => bankCardActiveDue(c, today)).sort()[0];
    return `<div class="syfe-fin__panel syfe-fin__bank">
        <div class="syfe-fin__panelhead">💳 银行卡管理
            <span class="syfe-pl__small">信用卡 ${creditCards.length} 张 · 储蓄卡 ${debitCards.length} 张 · 免年费待刷 ${plan.totalRemaining} 笔${nextDebts ? ` · 最近活跃到期 ${escapeHTML(nextDebts)}` : ""}</span>
            <span class="fn__flex-1"></span>
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-bank-add-toggle">${bankForm ? "收起表单" : "＋ 添加银行卡"}</button>
        </div>
        ${formHTML}
        ${planHTML}
        ${settingsHTML}
        ${helpHTML}
        ${cardsHTML}
    </div>`;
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
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export-all title="导出全部月份的流水为 CSV 备份（中文表头，可再次导入）">导出全部 CSV</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-import-csv title="从 .csv 导入流水（支持中英文表头/无表头，自动跳过重复与异常行）">导入 CSV</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export-xls title="本月多工作表 Excel（总览/明细/分类/每日/预算与储蓄/周期模板/工作计费）">导出月度 Excel</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export-xls-year title="当前年份 12 个月年度财务 Excel（总览含 12 个月收支预算表 + 7 个工作表）">导出年度 Excel</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-copy>复制月报</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export-note title="把本月财务月报保存为思源笔记并打开（已有同名月报会覆盖更新）">保存为笔记</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-insights>✨ AI 分析</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-forecast title="按日均支出预测月末总支出与月末余额（Momentum forecastBalance）">📈 月末预测</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-distribution title="按必要支出/弹性消费/储蓄给出分配规则与分类占比（Momentum suggestDistribution）">🧭 分配建议</button>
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

        ${budgetPlanHTML(currentMonth, finance, income, byCat)}

        ${bankPanelHTML(tasks, today)}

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
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-fin-expcat-manage">${finExpCatManageOpen ? "收起支出分类" : "管理支出分类"}</button>
        </div>
        ${expenseCategoryManagerHTML()}

        ${financeInsights && financeInsights.month === currentMonth ? `<div class="syfe-fin__panel syfe-fin__ai">
            <div class="syfe-fin__panelhead">✨ 财务分析 <span class="syfe-pl__small">${financeInsights.usedAi ? "AI 生成" : "本地规则生成（未配置 AI 模型）"}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-fin-insights-close>收起</button>
            </div>
            <pre class="syfe-fin__aitext">${escapeHTML(financeInsights.text)}</pre>
        </div>` : ""}
        ${financeForecast && financeForecast.month === currentMonth ? `<div class="syfe-fin__panel syfe-fin__ai syfe-fin__ai--forecast">
            <div class="syfe-fin__panelhead">📈 月末余额预测 <span class="syfe-pl__small">${financeForecast.usedAi ? "AI 生成" : "本地规则生成（未配置 AI 模型）"} · 预计余额 ${escapeHTML(fmtMoney(financeForecast.projectedBalance))} · 风险 ${financeForecast.risk === "high" ? "偏高" : financeForecast.risk === "medium" ? "中等" : "较低"}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-fin-forecast-close>收起</button>
            </div>
            <pre class="syfe-fin__aitext">${escapeHTML(financeForecast.text)}</pre>
        </div>` : ""}
        ${financeDistribution && financeDistribution.month === currentMonth ? `<div class="syfe-fin__panel syfe-fin__ai syfe-fin__ai--dist">
            <div class="syfe-fin__panelhead">🧭 分配建议 <span class="syfe-pl__small">${financeDistribution.usedAi ? "AI 生成" : "本地规则生成（未配置 AI 模型）"}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-pl__minibtn" data-fin-distribution-close>收起</button>
            </div>
            <div class="syfe-fin__distrules">${financeDistribution.rules.map(r => `<div class="syfe-fin__distrule">• ${escapeHTML(r)}</div>`).join("")}</div>
            ${financeDistribution.categoryPercents.length ? `<div class="syfe-fin__distpcts">${financeDistribution.categoryPercents.map(c => `<span class="syfe-fin__distpct" title="${escapeHTML(c.name)} 占比">${escapeHTML(c.name)} <b>${c.percent}%</b></span>`).join("")}</div>` : ""}
            <pre class="syfe-fin__aitext">${escapeHTML(financeDistribution.explanation)}</pre>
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

        ${workAnalyticsHTML(currentMonth, finance, tasks, logs)}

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

    q("#syfe-fin-expcat-manage")?.addEventListener("click", () => {
        finExpCatManageOpen = !finExpCatManageOpen;
        finExpCatEditId = null;
        renderFinance(ctx);
    });
    const ecRoot = container.querySelector(".syfe-fin__catmgr");
    ecRoot?.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("#syfe-ec-add")) {
            const iconEl = container.querySelector("#syfe-ec-new-icon") as HTMLInputElement | null;
            const nameEl = container.querySelector("#syfe-ec-new-name") as HTMLInputElement | null;
            const kwEl = container.querySelector("#syfe-ec-new-kw") as HTMLInputElement | null;
            const name = nameEl?.value.trim() || "";
            if (!name) {
                showMessage("请输入支出分类名称", 1800, "error");
                nameEl?.focus();
                return;
            }
            if (EXPENSE_CATEGORIES.some(c => c.name === name) || getFinance().expenseCategories.some(c => c.name === name)) {
                showMessage(`分类「${name}」已存在`, 1800, "error");
                return;
            }
            const added = addFinanceExpenseCategory(plugin, {name, icon: iconEl?.value || "📦", keywords: kwEl?.value || ""});
            if (!added) {
                showMessage("添加分类失败：名称为空或重复", 1800, "error");
                return;
            }
            renderFinance(ctx);
            showMessage(`已添加支出分类「${added.icon} ${added.name}」`, 1600, "info");
            return;
        }
        const editBtn = t.closest("[data-ec-edit]") as HTMLElement | null;
        if (editBtn) {
            finExpCatEditId = editBtn.dataset.ecEdit || null;
            renderFinance(ctx);
            const nameInput = container.querySelector(".syfe-fin__cattag.is-editing [data-ec-edit-name]") as HTMLInputElement | null;
            nameInput?.focus();
            return;
        }
        const cancelBtn = t.closest("[data-ec-cancel]") as HTMLElement | null;
        if (cancelBtn) {
            finExpCatEditId = null;
            renderFinance(ctx);
            return;
        }
        const saveBtn = t.closest("[data-ec-save]") as HTMLElement | null;
        if (saveBtn) {
            const id = saveBtn.dataset.ecSave || "";
            const row = saveBtn.closest(".syfe-fin__cattag") as HTMLElement | null;
            if (!row) return;
            const icon = (row.querySelector("[data-ec-edit-icon]") as HTMLInputElement | null)?.value || "📦";
            const name = ((row.querySelector("[data-ec-edit-name]") as HTMLInputElement | null)?.value || "").trim();
            const keywords = (row.querySelector("[data-ec-edit-kw]") as HTMLInputElement | null)?.value || "";
            if (!name) {
                showMessage("分类名称不能为空", 1800, "error");
                return;
            }
            if (EXPENSE_CATEGORIES.some(c => c.name === name) || getFinance().expenseCategories.some(c => c.id !== id && c.name === name)) {
                showMessage(`分类「${name}」已存在`, 1800, "error");
                return;
            }
            updateFinanceExpenseCategory(plugin, id, {name, icon, keywords});
            finExpCatEditId = null;
            renderFinance(ctx);
            showMessage(`已更新支出分类「${name}」`, 1600, "info");
            return;
        }
        const delBtn = t.closest("[data-ec-del]") as HTMLElement | null;
        if (delBtn) {
            const id = delBtn.dataset.ecDel || "";
            const cat = getFinance().expenseCategories.find(c => c.id === id);
            if (!cat) return;
            confirm("删除支出分类", `确定删除自定义支出分类“${cat.name}”？已有流水会保留原分类文字，历史统计不受影响。`, () => {
                deleteFinanceExpenseCategory(plugin, id);
                if (finExpCatEditId === id) finExpCatEditId = null;
                renderFinance(ctx);
                showMessage(`已删除支出分类「${cat.name}」`, 1600, "info");
            });
        }
    });
    ecRoot?.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key !== "Enter") return;
        const target = ev.target as HTMLElement;
        if (target.closest(".syfe-fin__catmgrform") || target.matches("[data-ec-edit-kw], [data-ec-edit-name], [data-ec-edit-icon]")) {
            ke.preventDefault();
            if (target.closest(".syfe-fin__catmgrform")) (ecRoot.querySelector("#syfe-ec-add") as HTMLElement | null)?.click();
            else (target.closest(".syfe-fin__cattag")?.querySelector("[data-ec-save]") as HTMLElement | null)?.click();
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

    q("[data-fin-forecast-close]")?.addEventListener("click", () => {
        financeForecast = null;
        renderFinance(ctx);
    });
    q("[data-fin-forecast]")?.addEventListener("click", () => {
        if (financeForecastBusy) return;
        const fin = getFinance();
        const mEntries = fin.entries.filter(e => e.date.startsWith(currentMonth));
        const tasks = getTasks();
        const logs = getTimeLogs();
        const workNow = collectMonthWorkEarnings(tasks, logs, currentMonth);
        const income = resolveMonthIncome(fin, currentMonth, workNow).total;
        const expense = mEntries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0);
        financeForecastBusy = true;
        showMessage("正在预测月末余额…", 1500, "info");
        void generateFinanceForecast(plugin, {
            month: currentMonth,
            income,
            expense,
            balance: Math.round((income - expense) * 100) / 100,
            budget: fin.budgets[currentMonth] || 0,
        }).then(res => {
            financeForecast = {
                month: currentMonth,
                text: res.text,
                usedAi: res.usedAi,
                projectedBalance: res.projectedBalance,
                projectedExpense: res.projectedExpense,
                risk: res.risk,
                daysLeft: res.daysLeft,
            };
            renderFinance(ctx);
            showMessage(res.usedAi ? "月末余额预测已生成" : "已生成基础月末预测（可在设置中配置 AI 模型）", 2200, "info");
        }).catch((e) => {
            showMessage(`预测失败：${(e as Error)?.message || e}`, 2600, "error");
        }).finally(() => {
            financeForecastBusy = false;
        });
    });
    q("[data-fin-distribution-close]")?.addEventListener("click", () => {
        financeDistribution = null;
        renderFinance(ctx);
    });
    q("[data-fin-distribution]")?.addEventListener("click", () => {
        if (financeDistributionBusy) return;
        const fin = getFinance();
        const mEntries = fin.entries.filter(e => e.date.startsWith(currentMonth));
        const catMap = new Map<string, number>();
        for (const e of mEntries) {
            if (e.kind === "expense") catMap.set(e.category, (catMap.get(e.category) || 0) + e.amount);
        }
        const categories = [...catMap.entries()].sort((a, b) => b[1] - a[1]).map(([name, amount]) => ({name, amount}));
        const tasks = getTasks();
        const logs = getTimeLogs();
        const income = resolveMonthIncome(fin, currentMonth, collectMonthWorkEarnings(tasks, logs, currentMonth)).total;
        const expense = mEntries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0);
        const buckets = getSavingsBuckets().map(b => ({name: b.name, balance: savingsBalance(b), goal: b.goal || null}));
        financeDistributionBusy = true;
        showMessage("正在生成分配建议…", 1500, "info");
        void suggestFinanceDistribution(plugin, {
            month: currentMonth,
            income,
            expense,
            balance: Math.round((income - expense) * 100) / 100,
            budget: fin.budgets[currentMonth] || 0,
            categories,
            buckets,
        }).then(res => {
            financeDistribution = {
                month: currentMonth,
                rules: res.rules,
                categoryPercents: res.categoryPercents,
                explanation: res.explanation,
                usedAi: res.usedAi,
            };
            renderFinance(ctx);
            showMessage(res.usedAi ? "分配建议已生成" : "已生成基础分配建议（可在设置中配置 AI 模型）", 2200, "info");
        }).catch((e) => {
            showMessage(`生成失败：${(e as Error)?.message || e}`, 2600, "error");
        }).finally(() => {
            financeDistributionBusy = false;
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

    // 导出全部 CSV（参考 life ledger exportCsv：中文表头全量备份，可再导入）
    q("[data-fin-export-all]")?.addEventListener("click", () => {
        const entries = getFinance().entries;
        if (!entries.length) {
            showMessage("还没有账目可导出", 2000, "info");
            return;
        }
        try {
            const csv = entriesToFinanceCsv(entries);
            const blob = new Blob([`\ufeff${csv}`], {type: "text/csv;charset=utf-8"});
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `finance-all-${todayKey()}.csv`;
            a.style.display = "none";
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 5000);
            showMessage(`已导出 ${entries.length} 笔全部账目（CSV 备份）`, 2200, "info");
        } catch (e) {
            showMessage(`导出全部 CSV 失败：${(e as Error)?.message || e}`, 2500, "error");
        }
    });

    // 导入 CSV（参考 life ledger importCsv：容错解析 + 跳过重复与异常行）
    q("[data-fin-import-csv]")?.addEventListener("click", () => {
        openFinanceCsvImportDialog(plugin, () => renderFinance(ctx));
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
        void saveFinanceWorkbook(xml, financeWorkbookFileName(currentMonth), "财务 Excel 月报（7 个工作表）");
    });

    // 导出年度 Excel（当前年份 1-12 月汇总 + 7 个工作表）
    q("[data-fin-export-xls-year]")?.addEventListener("click", () => {
        const fin = getFinance();
        const year = currentMonth.slice(0, 4);
        const tasks = getTasks();
        const logs = getTimeLogs();
        const workByMonth: Record<string, ReturnType<typeof collectMonthWorkEarnings>> = {};
        const incomeByMonth: Record<string, number> = {};
        const incomeBreakdowns: Record<string, ReturnType<typeof resolveMonthIncome>> = {};
        for (let i = 1; i <= 12; i++) {
            const mk = `${year}-${String(i).padStart(2, "0")}`;
            const w = collectMonthWorkEarnings(tasks, logs, mk);
            workByMonth[mk] = w;
            const b = resolveMonthIncome(fin, mk, w);
            incomeBreakdowns[mk] = b;
            incomeByMonth[mk] = b.total;
        }
        const xml = buildFinanceYearWorkbook({
            year: Number(year),
            finance: fin,
            workByMonth,
            incomeByMonth,
            incomeBreakdowns,
        });
        void saveFinanceWorkbook(xml, financeYearWorkbookFileName(year), ` ${year} 年度财务 Excel（7 个工作表）`);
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
                const folder = financeNoteFolder();
                const hpath = `/${folder}/${title}`;
                const safeTitle = title.replace(/'/g, "''");
                const safeHpath = hpath.replace(/'/g, "''");
                let docId = "";
                try {
                    const rows = await querySQL(`select id from blocks where type='d' and box='${notebook.id}' and content='${safeTitle}' and hpath='${safeHpath}' limit 1`);
                    docId = rows?.[0]?.id || "";
                } catch {
                    try {
                        const rows = await querySQL(`select id from blocks where type='d' and box='${notebook.id}' and content='${safeTitle}' limit 1`);
                        docId = rows?.[0]?.id || "";
                    } catch {
                        docId = "";
                    }
                }
                if (docId) {
                    await postJSON("/api/block/updateBlock", {id: docId, dataType: "markdown", data: md});
                } else {
                    docId = await createDocWithMd(notebook.id, hpath, md);
                }
                window.open(`siyuan://blocks/${docId}`, "_blank");
                showMessage(`已保存到笔记：${folder}/${title}`, 2400, "info");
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

    // ==== 银行卡管理事件 ====
    const bankRoot = container.querySelector(".syfe-fin__bank");
    bankRoot?.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("#syfe-bank-add-toggle")) {
            bankForm = bankForm ? null : {id: null, kind: "credit"};
            renderFinance(ctx);
            if (bankForm) container.querySelector(".syfe-bank__form")?.scrollIntoView({block: "nearest", behavior: "smooth"});
            return;
        }
        if (t.closest("#syfe-bank-cancel")) {
            bankForm = null;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-bank-help-toggle")) {
            bankHelpOpen = !bankHelpOpen;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-bank-plan-toggle")) {
            bankPlanOpen = !bankPlanOpen;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-bank-save")) {
            const val = (sel: string) => (container.querySelector(sel) as HTMLInputElement | HTMLSelectElement | null)?.value || "";
            const kind: BankCardKind = bankForm?.kind || (val("#syfe-bank-kind") === "debit" ? "debit" : "credit");
            const bankName = val("#syfe-bank-bank").trim();
            const cardName = val("#syfe-bank-name").trim();
            const note = val("#syfe-bank-note").trim();
            if (!bankName || !cardName) {
                showMessage("请填写银行名称和卡片别名/尾号", 2200, "error");
                return;
            }
            const payload: Partial<BankCard> = {kind, bankName, cardName, note};
            if (kind === "credit") {
                const billDay = Math.round(Number(val("#syfe-bank-bill")));
                const repaymentDay = Math.round(Number(val("#syfe-bank-repay-day")));
                if (!Number.isFinite(billDay) || billDay < 1 || billDay > 31) {
                    showMessage("账单日请输入 1~31 的数字", 2200, "error");
                    return;
                }
                if (!Number.isFinite(repaymentDay) || repaymentDay < 1 || repaymentDay > 31) {
                    showMessage("还款日请输入 1~31 的数字", 2200, "error");
                    return;
                }
                const leadRaw = Number(val("#syfe-bank-repay-lead"));
                const lead = Number.isFinite(leadRaw) ? Math.max(0, Math.min(60, Math.round(leadRaw))) : 3;
                const feeAmountRaw = Number(val("#syfe-bank-fee-amount"));
                const feeDateRaw = val("#syfe-bank-fee-date").trim();
                let feeMonthDay = "";
                if (feeDateRaw) {
                    const md = normalizeMonthDay(feeDateRaw);
                    if (!md) {
                        showMessage("年费收取日格式应为 MM-DD，例如 03-15；留空表示不跟踪年费", 2600, "error");
                        return;
                    }
                    feeMonthDay = md;
                }
                const curReqRaw = Number(val("#syfe-bank-cur-req"));
                const curDoneRaw = Number(val("#syfe-bank-cur-done"));
                const nextReqRaw = Number(val("#syfe-bank-next-req"));
                const nextDoneRaw = Number(val("#syfe-bank-next-done"));
                const curReq = Number.isFinite(curReqRaw) ? Math.max(0, Math.min(999, Math.round(curReqRaw))) : 0;
                const nextReq = Number.isFinite(nextReqRaw) ? Math.max(0, Math.min(999, Math.round(nextReqRaw))) : 0;
                payload.billDay = billDay;
                payload.repaymentDay = repaymentDay;
                payload.repaymentLeadDays = lead;
                payload.annualFeeAmount = Number.isFinite(feeAmountRaw) && feeAmountRaw > 0 ? feeAmountRaw : undefined;
                payload.annualFeeMonthDay = feeMonthDay;
                payload.currentRequired = curReq;
                payload.currentDone = Number.isFinite(curDoneRaw) ? Math.max(0, Math.min(curReq, Math.round(curDoneRaw))) : 0;
                payload.nextRequired = nextReq;
                payload.nextDone = Number.isFinite(nextDoneRaw) ? Math.max(0, Math.min(nextReq, Math.round(nextDoneRaw))) : 0;
            } else {
                const intervalRaw = Number(val("#syfe-bank-interval"));
                const interval = Math.round(intervalRaw);
                if (!Number.isFinite(interval) || interval < 1 || interval > 3650) {
                    showMessage("活跃周期请输入 1~3650 天", 2200, "error");
                    return;
                }
                const lastActive = val("#syfe-bank-last-active");
                payload.activityIntervalDays = interval;
                if (/^\d{4}-\d{2}-\d{2}$/.test(lastActive)) payload.lastActiveDate = lastActive;
                payload.activityAction = val("#syfe-bank-action").trim() || "发生 1 笔主动交易（消费 / 转账 / 缴费）";
                payload.managementFeeNote = val("#syfe-bank-fee-note").trim();
            }
            const wasEdit = !!bankForm?.id;
            const saved = wasEdit ? updateBankCard(plugin, bankForm!.id!, payload) : addBankCard(plugin, payload);
            if (!saved) {
                showMessage("保存银行卡失败，请检查填写内容", 2200, "error");
                return;
            }
            syncBankTasks(plugin);
            bankForm = null;
            renderFinance(ctx);
            showMessage(wasEdit ? "银行卡已更新，关联任务已同步" : "已添加银行卡，关联任务已生成", 1800, "info");
            return;
        }
        const swipeBtn = t.closest("[data-bank-swipe-id]") as HTMLElement | null;
        if (swipeBtn) {
            const id = swipeBtn.dataset.bankSwipeId || "";
            const cycle: BankFeeCycle = swipeBtn.dataset.bankSwipeCycle === "next" ? "next" : "current";
            const actionRaw = swipeBtn.dataset.bankSwipeAction || "inc";
            const action: "inc" | "dec" | "done" | "reset" = actionRaw === "dec" ? "dec" : actionRaw === "done" ? "done" : actionRaw === "reset" ? "reset" : "inc";
            const card = adjustBankCardSwipe(plugin, id, cycle, action);
            if (!card) return;
            syncBankTasks(plugin);
            renderFinance(ctx);
            const req = cycle === "current" ? card.currentRequired : card.nextRequired;
            const done = cycle === "current" ? card.currentDone : card.nextDone;
            showMessage(action === "reset"
                ? "已重开该期免年费进度"
                : req > 0 && done >= req
                    ? "该期免年费已达标 ✓ 总任务已自动更新"
                    : `已更新刷卡进度：${done}/${req} 笔`, 1700, "info");
            return;
        }
        const repaidBtn = t.closest("[data-bank-repaid]") as HTMLElement | null;
        if (repaidBtn) {
            if (markBankCardRepaid(plugin, repaidBtn.dataset.bankRepaid || "")) {
                syncBankTasks(plugin);
                renderFinance(ctx);
                showMessage("已记录本次还款，下次还款任务已顺延", 1800, "info");
            }
            return;
        }
        const activeBtn = t.closest("[data-bank-active]") as HTMLElement | null;
        if (activeBtn) {
            if (markBankCardActive(plugin, activeBtn.dataset.bankActive || "")) {
                syncBankTasks(plugin);
                renderFinance(ctx);
                showMessage("已记录本次活跃，下次活跃任务已顺延", 1800, "info");
            }
            return;
        }
        const editBtn = t.closest("[data-bank-edit]") as HTMLElement | null;
        if (editBtn) {
            const card = getBankCards().find(c => c.id === editBtn.dataset.bankEdit);
            if (!card) return;
            bankForm = {id: card.id, kind: card.kind};
            renderFinance(ctx);
            container.querySelector(".syfe-bank__form")?.scrollIntoView({block: "nearest", behavior: "smooth"});
            return;
        }
        const delBtn = t.closest("[data-bank-del]") as HTMLElement | null;
        if (delBtn) {
            const id = delBtn.dataset.bankDel || "";
            const card = getBankCards().find(c => c.id === id);
            if (!card) return;
            confirm("删除银行卡", `确定删除“${card.bankName} ${card.cardName}”？关联的还款/活跃任务会一并删除。`, () => {
                deleteBankCard(plugin, id);
                syncBankTasks(plugin);
                if (bankForm?.id === id) bankForm = null;
                renderFinance(ctx);
                showMessage("已删除银行卡", 1600, "info");
            });
            return;
        }
        if (t.closest("#syfe-bank-settings-save")) {
            const daily = Math.round(Number((container.querySelector("#syfe-bank-daily") as HTMLInputElement | null)?.value || 0));
            const lead = Math.round(Number((container.querySelector("#syfe-bank-lead") as HTMLInputElement | null)?.value || 0));
            const startVal = (container.querySelector("#syfe-bank-start") as HTMLInputElement | null)?.value || todayKey();
            if (!Number.isFinite(daily) || daily < 1 || daily > 99) {
                showMessage("每天刷卡次数请输入 1~99", 2200, "error");
                return;
            }
            if (!Number.isFinite(lead) || lead < 0 || lead > 365) {
                showMessage("提前提醒天数请输入 0~365", 2200, "error");
                return;
            }
            updateBankCardSettings(plugin, {
                dailySwipeLimit: daily,
                reminderLeadDays: lead,
                planStartDate: /^\d{4}-\d{2}-\d{2}$/.test(startVal) ? startVal : todayKey(),
            });
            syncBankTasks(plugin);
            renderFinance(ctx);
            showMessage(`计划设置已保存：每天 ${daily} 笔，提前 ${lead} 天提醒`, 1900, "info");
            return;
        }
        if (t.closest("#syfe-bank-sync")) {
            const s = syncBankTasks(plugin);
            renderFinance(ctx);
            showMessage(`任务已同步：新建 ${s.created}、更新 ${s.updated}、完成 ${s.completed}；免年费待刷 ${s.pendingSwipes} 笔`, 2600, "info");
        }
    });
    bankRoot?.addEventListener("change", (ev) => {
        const target = ev.target as HTMLElement;
        if (target.id === "syfe-bank-kind") {
            const val = (target as HTMLSelectElement).value === "debit" ? "debit" : "credit";
            if (bankForm) bankForm.kind = val;
            const form = container.querySelector(".syfe-bank__form");
            form?.querySelectorAll<HTMLElement>("[data-bank-kind-fields]").forEach(el => {
                el.style.display = el.dataset.bankKindFields === val ? "" : "none";
            });
        }
    });

    // ==== 月度预算分配计划事件 ====
    const bpRoot = container.querySelector(".syfe-fin__budgetplan");
    bpRoot?.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-bp-copy]")) {
            if ((t.closest("[data-bp-copy]") as HTMLButtonElement).disabled) return;
            const ok = copyPreviousBudgetPlan(plugin, currentMonth);
            renderFinance(ctx);
            showMessage(ok ? "已复制上月分配计划（储蓄百分比按本月结余重算）" : "上月还没有预算计划", 2200, "info");
            return;
        }
        if (t.closest("[data-bp-rules-toggle]")) {
            finRulesEditing = !finRulesEditing;
            renderFinance(ctx);
            return;
        }
        if (t.closest("[data-bp-rules-save]")) {
            const ta = container.querySelector("#syfe-bp-rules") as HTMLTextAreaElement | null;
            setBudgetPlanRules(plugin, currentMonth, (ta?.value || "").split(/\r?\n/));
            finRulesEditing = false;
            renderFinance(ctx);
            showMessage("分配规则已保存", 1600, "info");
            return;
        }
        if (t.closest("[data-bp-rules-cancel]")) {
            finRulesEditing = false;
            renderFinance(ctx);
            return;
        }
        if (t.closest("[data-bp-cat-add]")) {
            addBudgetPlanCategory(plugin, currentMonth, {name: "新分类", icon: "📦", amount: 0});
            renderFinance(ctx);
            const nameInputs = container.querySelectorAll("[data-bp-cat-name]") as NodeListOf<HTMLInputElement>;
            const last = nameInputs[nameInputs.length - 1];
            if (last) { last.focus(); last.select(); }
            return;
        }
        const catDel = t.closest("[data-bp-cat-del]") as HTMLElement | null;
        if (catDel) {
            const row = catDel.closest("[data-bp-cat]") as HTMLElement | null;
            if (!row) return;
            deleteBudgetPlanCategory(plugin, currentMonth, row.dataset.bpCat || "");
            renderFinance(ctx);
            return;
        }
        if (t.closest("[data-bp-sav-add]")) {
            addBudgetPlanSavings(plugin, currentMonth, {name: "新储蓄", icon: "🏦", percent: 10});
            renderFinance(ctx);
            const nameInputs = container.querySelectorAll("[data-bp-sav-name]") as NodeListOf<HTMLInputElement>;
            const last = nameInputs[nameInputs.length - 1];
            if (last) { last.focus(); last.select(); }
            return;
        }
        const savDel = t.closest("[data-bp-sav-del]") as HTMLElement | null;
        if (savDel) {
            const row = savDel.closest("[data-bp-sav]") as HTMLElement | null;
            if (!row) return;
            deleteBudgetPlanSavings(plugin, currentMonth, row.dataset.bpSav || "");
            renderFinance(ctx);
        }
    });
    bpRoot?.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement;
        if (target.matches("[data-bp-income]")) {
            setBudgetPlanIncome(plugin, currentMonth, Number(target.value) || 0);
            renderFinance(ctx);
            return;
        }
        const catRow = target.closest("[data-bp-cat]") as HTMLElement | null;
        if (catRow) {
            const id = catRow.dataset.bpCat || "";
            const icon = (catRow.querySelector("[data-bp-cat-icon]") as HTMLInputElement | null)?.value || "📦";
            const name = (catRow.querySelector("[data-bp-cat-name]") as HTMLInputElement | null)?.value || "";
            const amount = Number((catRow.querySelector("[data-bp-cat-amount]") as HTMLInputElement | null)?.value || 0);
            updateBudgetPlanCategory(plugin, currentMonth, id, {icon, name, amount});
            renderFinance(ctx);
            return;
        }
        const savRow = target.closest("[data-bp-sav]") as HTMLElement | null;
        if (savRow) {
            const id = savRow.dataset.bpSav || "";
            const icon = (savRow.querySelector("[data-bp-sav-icon]") as HTMLInputElement | null)?.value || "🏦";
            const name = (savRow.querySelector("[data-bp-sav-name]") as HTMLInputElement | null)?.value || "";
            if (target.matches("[data-bp-sav-percent]")) {
                updateBudgetPlanSavings(plugin, currentMonth, id, {percent: Number(target.value) || 0});
            } else if (target.matches("[data-bp-sav-amount]")) {
                updateBudgetPlanSavings(plugin, currentMonth, id, {amount: Number(target.value) || 0});
            } else {
                updateBudgetPlanSavings(plugin, currentMonth, id, {icon, name});
            }
            renderFinance(ctx);
        }
    });
    bpRoot?.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" && (ev.target as HTMLElement).tagName === "INPUT") {
            ke.preventDefault();
            (ev.target as HTMLInputElement).blur();
        }
    });

    // ==== 工作收入分析事件 ====
    const fwRoot = container.querySelector(".syfe-fin__workana");
    fwRoot?.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        const filterBtn = t.closest("[data-fw-filter]") as HTMLElement | null;
        if (filterBtn) {
            const v = filterBtn.dataset.fwFilter;
            finWorkFilter = v === "done" || v === "todo" ? v : "all";
            renderFinance(ctx);
            return;
        }
        const groupHead = t.closest("[data-fw-group]") as HTMLElement | null;
        if (groupHead) {
            const key = groupHead.dataset.fwGroup || "__none__";
            if (finWorkOpen.has(key)) finWorkOpen.delete(key);
            else finWorkOpen.add(key);
            renderFinance(ctx);
            return;
        }
        const catChip = t.closest("[data-fw-cat]") as HTMLElement | null;
        if (catChip) {
            finWorkCatFilter = catChip.dataset.fwCat || "all";
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-fw-cat-manage")) {
            finCatManageOpen = !finCatManageOpen;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-fc-add")) {
            const input = container.querySelector("#syfe-fc-new") as HTMLInputElement | null;
            const name = input?.value.trim() || "";
            if (!name) {
                showMessage("请输入分类名称", 1800, "error");
                return;
            }
            if (!addFinanceIncomeCategory(plugin, name)) {
                showMessage("分类为空或已存在", 1800, "error");
                return;
            }
            renderFinance(ctx);
            showMessage(`已添加收入分类「${name}」`, 1600, "info");
            return;
        }
        const fcDel = t.closest("[data-fc-del]") as HTMLElement | null;
        if (fcDel) {
            const name = fcDel.dataset.fcDel || "";
            confirm("删除收入分类", `确定删除收入分类“${name}”？已有额外收入来源保留原分类文字。`, () => {
                deleteFinanceIncomeCategory(plugin, name);
                if (finWorkCatFilter === name) finWorkCatFilter = "all";
                renderFinance(ctx);
            });
            return;
        }
        if (t.closest("#syfe-fs-add-toggle")) {
            finSourceAddOpen = !finSourceAddOpen;
            finSourceEditId = null;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-fs-cancel")) {
            finSourceAddOpen = false;
            renderFinance(ctx);
            return;
        }
        if (t.closest("#syfe-fs-save")) {
            const name = (container.querySelector("#syfe-fs-name") as HTMLInputElement | null)?.value.trim() || "";
            const amount = Number((container.querySelector("#syfe-fs-amount") as HTMLInputElement | null)?.value || 0);
            const category = (container.querySelector("#syfe-fs-cat") as HTMLSelectElement | null)?.value || "其他";
            const date = (container.querySelector("#syfe-fs-date") as HTMLInputElement | null)?.value || "";
            if (!name) {
                showMessage("请输入收入名称", 1800, "error");
                return;
            }
            if (!Number.isFinite(amount) || amount <= 0) {
                showMessage("请输入大于 0 的金额", 1800, "error");
                return;
            }
            const created = addFinanceIncomeSource(plugin, {name, amount, date, category});
            if (!created) {
                showMessage("添加失败：请检查名称、金额与日期", 2000, "error");
                return;
            }
            finSourceAddOpen = false;
            renderFinance(ctx);
            showMessage(`已添加额外收入：${name} +${fmtMoney(amount)}`, 1800, "info");
            return;
        }
        const fsEdit = t.closest("[data-fs-edit]") as HTMLElement | null;
        if (fsEdit) {
            finSourceEditId = fsEdit.dataset.fsEdit || null;
            finSourceAddOpen = false;
            renderFinance(ctx);
            return;
        }
        if (t.closest("[data-fs-edit-cancel]")) {
            finSourceEditId = null;
            renderFinance(ctx);
            return;
        }
        const fsSave = t.closest("[data-fs-edit-save]") as HTMLElement | null;
        if (fsSave) {
            const id = fsSave.dataset.fsEditSave || "";
            const name = (container.querySelector("#syfe-fs-edit-name") as HTMLInputElement | null)?.value.trim() || "";
            const amount = Number((container.querySelector("#syfe-fs-edit-amount") as HTMLInputElement | null)?.value || 0);
            const category = (container.querySelector("#syfe-fs-edit-cat") as HTMLSelectElement | null)?.value || "其他";
            const date = (container.querySelector("#syfe-fs-edit-date") as HTMLInputElement | null)?.value || "";
            if (!name || !Number.isFinite(amount) || amount <= 0) {
                showMessage("请填写名称与大于 0 的金额", 1800, "error");
                return;
            }
            updateFinanceIncomeSource(plugin, id, {name, amount, category, date});
            finSourceEditId = null;
            renderFinance(ctx);
            showMessage("已更新额外收入", 1600, "info");
            return;
        }
        const fsDel = t.closest("[data-fs-del]") as HTMLElement | null;
        if (fsDel) {
            const id = fsDel.dataset.fsDel || "";
            const src = getFinance().manualIncomeSources.find(s => s.id === id);
            if (!src) return;
            confirm("删除额外收入", `确定删除“${src.name}”${fmtMoney(src.amount)}？仅影响工作收入分析。`, () => {
                deleteFinanceIncomeSource(plugin, id);
                if (finSourceEditId === id) finSourceEditId = null;
                renderFinance(ctx);
                showMessage("已删除额外收入", 1600, "info");
            });
        }
    });
    fwRoot?.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key !== "Enter" || (ev.target as HTMLElement).tagName !== "INPUT") return;
        const target = ev.target as HTMLInputElement;
        if (target.id === "syfe-fc-new") {
            ke.preventDefault();
            (container.querySelector("#syfe-fc-add") as HTMLElement | null)?.click();
        } else if (target.closest(".syfe-fin__fwsourceadd")) {
            ke.preventDefault();
            (container.querySelector("#syfe-fs-save") as HTMLElement | null)?.click();
        } else if (target.closest(".syfe-fin__fwsource.is-editing")) {
            ke.preventDefault();
            const row = target.closest(".syfe-fin__fwsource") as HTMLElement | null;
            (row?.querySelector("[data-fs-edit-save]") as HTMLElement | null)?.click();
        }
    });
}

/** 导入记账 CSV（参考 life ledger importCsv 按功能并入财务视图）。 */
function openFinanceCsvImportDialog(plugin: any, onDone?: () => void): void {
    const dialog = new Dialog({
        title: "导入记账 CSV",
        width: "680px",
        height: "600px",
        content: `<div class="b3-dialog__content syfe-fin-csv-import">
            <div class="syfe-orphan__hint">支持中文表头（日期、收支、分类、金额、备注）、英文表头（date、type、category、amount、note）或无表头；收支可写 收入/支出 或 income/expense；兼容 Excel 的 CRLF、引号、单元格内换行与 YYYY/M/D 日期；重复流水自动跳过，异常行会列出原因。</div>
            <label class="syfe-gist__row" style="margin:10px 0"><span>选择文件</span><input type="file" class="fn__flex-1" id="syfe-fin-csv-file" accept=".csv,text/csv" /></label>
            <textarea class="b3-text-field fn__block" id="syfe-fin-csv-text" placeholder="也可以直接粘贴 CSV 内容，例如：&#10;日期,收支,分类,金额,备注&#10;2026-12-20,支出,餐饮,25.5,午餐" style="min-height:230px;width:100%;resize:vertical;box-sizing:border-box;font-family:monospace"></textarea>
            <div class="syfe-orphan__status" id="syfe-fin-csv-status" style="margin-top:8px">选择 .csv 文件或粘贴内容后点击导入</div>
            <div class="syfe-orphan__status" id="syfe-fin-csv-result" style="margin-top:4px;font-weight:600"></div>
            <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">
                <button class="b3-button b3-button--cancel" id="syfe-fin-csv-cancel">关闭</button>
                <button class="b3-button b3-button--text" id="syfe-fin-csv-import">导入</button>
            </div>
        </div>`,
    });
    const fileEl = dialog.element.querySelector("#syfe-fin-csv-file") as HTMLInputElement;
    const textEl = dialog.element.querySelector("#syfe-fin-csv-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-fin-csv-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-fin-csv-result") as HTMLElement;
    const importBtn = dialog.element.querySelector("#syfe-fin-csv-import") as HTMLButtonElement;

    const refreshPreview = () => {
        const raw = textEl.value;
        if (!raw.trim()) {
            statusEl.textContent = "选择 .csv 文件或粘贴内容后点击导入";
            return;
        }
        try {
            const parsed = parseFinanceCsv(raw);
            const income = parsed.entries.filter(e => e.kind === "income").length;
            const expense = parsed.entries.length - income;
            statusEl.textContent = `识别到 ${parsed.entries.length} 笔流水（收入 ${income}、支出 ${expense}）`
                + `${parsed.skipped.length ? `，异常行 ${parsed.skipped.length}` : ""}`;
        } catch (e) {
            statusEl.textContent = `解析失败：${(e as Error)?.message || e}`;
        }
    };
    textEl.addEventListener("input", refreshPreview);
    fileEl.addEventListener("change", async () => {
        const file = fileEl.files?.[0];
        if (!file) return;
        try {
            textEl.value = await readLocalTextFile(file);
            refreshPreview();
        } catch (e) {
            statusEl.textContent = `读取文件失败：${(e as Error)?.message || e}`;
        }
    });
    importBtn.addEventListener("click", () => {
        const raw = textEl.value;
        if (!raw.trim()) {
            statusEl.textContent = "请选择 .csv 文件或粘贴 CSV 内容";
            return;
        }
        let parsed: ReturnType<typeof parseFinanceCsv>;
        try {
            parsed = parseFinanceCsv(raw);
        } catch (e) {
            statusEl.textContent = `解析失败：${(e as Error)?.message || e}`;
            return;
        }
        if (!parsed.entries.length) {
            statusEl.textContent = parsed.skipped.length
                ? `没有可导入的流水，异常行 ${parsed.skipped.length} 行`
                : "没有可导入的流水";
            resultEl.textContent = parsed.skipped.slice(0, 3).map(s => `第 ${s.line} 行：${s.reason}`).join("；");
            return;
        }
        const existing = new Set(getFinance().entries.map(e => `${e.date}|${e.kind}|${e.amount}|${e.category}|${e.note ?? ""}`));
        let added = 0;
        let dup = 0;
        for (const e of parsed.entries) {
            const amount = Math.round(Math.abs(Number(e.amount) || 0) * 100) / 100;
            const category = String(e.category || "").trim().slice(0, 30) || "其他";
            const note = String(e.note || "").slice(0, 200);
            const key = `${e.date}|${e.kind}|${amount}|${category}|${note}`;
            if (existing.has(key)) {
                dup++;
                continue;
            }
            const created = addFinanceEntry(plugin, {date: e.date, kind: e.kind, amount, category, note});
            if (!created) {
                parsed.skipped.push({line: 0, reason: `无法写入流水：${e.date} ${e.category} ${e.amount}`});
                continue;
            }
            existing.add(key);
            added++;
        }
        const summary = `导入完成：新增 ${added} 笔`
            + `${dup ? `，跳过重复 ${dup}` : ""}`
            + `${parsed.skipped.length ? `，跳过异常行 ${parsed.skipped.length}` : ""}`;
        resultEl.textContent = summary;
        const skippedPreview = parsed.skipped.slice(0, 3).map(s => `第 ${s.line} 行：${s.reason}`).join("；");
        statusEl.textContent = skippedPreview || "可继续导入，或关闭对话框查看流水";
        showMessage(summary, 3200, "info");
        if (added) onDone?.();
    });
    dialog.element.querySelector("#syfe-fin-csv-cancel")?.addEventListener("click", () => dialog.destroy());
    refreshPreview();
}