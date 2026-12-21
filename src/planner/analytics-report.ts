// Momentum HabitAnalytics / ProjectAnalytics 按功能并入：项目维度时间与收入统计、期间任务/时间/收支汇总。
// 纯计算 + 项目统计表 HTML，供任务分析、统计视图（综合复盘）和财务工作收入分析共用。
import {BudgetPlanCategory, FinanceData, FinanceIncomeSource, MonthBudgetPlan, Project, Task, TimeLog} from "./types";
import {calculateTaskEarnings, taskEffectiveMinutes, taskHasBilling, taskWorkDate} from "./task-pay";
import {addDays, formatDuration, todayKey} from "./dates";
import {escapeHTML} from "./ui-common";
import {isTaskSlotOverdue} from "./task-time";
import {financeCurrencySymbol} from "./finance-format";

export interface ProjectAnalyticsRow {
    projectId: string | null;
    name: string;
    color: string;
    icon: string;
    totalSec: number;
    earnings: number;
    taskCount: number;
    done: number;
    doing: number;
    todo: number;
    overdue: number;
}

export function fmtYuan(amount: number): string {
    const v = Math.round((Number(amount) || 0) * 100) / 100;
    return `${financeCurrencySymbol()}${v.toLocaleString("zh-CN", {maximumFractionDigits: 2})}`;
}

export function collectLogSecondsByTask(logs: Array<Pick<TimeLog, "taskId" | "duration">>): Map<string, number> {
    const map = new Map<string, number>();
    for (const log of logs || []) {
        if (!log?.taskId) continue;
        map.set(log.taskId, (map.get(log.taskId) || 0) + Math.max(0, Number(log.duration) || 0));
    }
    return map;
}

/**
 * 项目维度统计（Momentum ProjectAnalytics）：
 *  时间 = 实际计时(spentSec) > 预估时长 > 时间日志累计；
 *  收入 = 已完成工作计费任务按实际耗时/加班倍率计算；
 *  占比在渲染时按总时间计算。
 */
export function buildProjectAnalytics(
    tasks: Task[],
    projects: Project[],
    logs: Array<Pick<TimeLog, "taskId" | "duration">>,
    opts?: {onlyActive?: boolean},
): ProjectAnalyticsRow[] {
    const logSecByTask = collectLogSecondsByTask(logs);
    const projById = new Map<string, Project>();
    for (const p of projects || []) projById.set(p.id, p);
    const rows = new Map<string, ProjectAnalyticsRow>();
    const ensureRow = (key: string, task?: Task): ProjectAnalyticsRow => {
        let row = rows.get(key);
        if (row) return row;
        if (key === "__none__") {
            row = {projectId: null, name: "未归属项目", color: "#647177", icon: "📥", totalSec: 0, earnings: 0, taskCount: 0, done: 0, doing: 0, todo: 0, overdue: 0};
        } else {
            const pr = projById.get(key);
            row = {
                projectId: key,
                name: pr?.name || "未归属项目",
                color: pr?.color || "#647177",
                icon: pr?.icon || "📁",
                totalSec: 0, earnings: 0, taskCount: 0, done: 0, doing: 0, todo: 0, overdue: 0,
            };
        }
        rows.set(key, row);
        return row;
    };
    if (!opts?.onlyActive) {
        for (const pr of projects || []) {
            if (!pr.archived) ensureRow(pr.id);
        }
    }
    const today = todayKey();
    for (const t of tasks || []) {
        const key = t.projectId && projById.has(t.projectId) ? t.projectId : "__none__";
        const row = ensureRow(key, t);
        row.taskCount += 1;
        if (t.status === "done") row.done += 1;
        else if (t.status === "doing") row.doing += 1;
        else row.todo += 1;
        if (t.status !== "done" && ((!!t.due && t.due < today) || isTaskSlotOverdue(t))) row.overdue += 1;
        const logSec = logSecByTask.get(t.id) || 0;
        const sec = Math.max(0, Math.round(taskEffectiveMinutes(t, logSec) * 60));
        row.totalSec += sec;
        if (taskHasBilling(t)) row.earnings += calculateTaskEarnings(t, logSec);
    }
    const list = Array.from(rows.values());
    if (opts?.onlyActive) {
        return list.filter(r => r.taskCount > 0 || r.totalSec > 0 || r.earnings > 0);
    }
    list.sort((a, b) => b.totalSec - a.totalSec || b.earnings - a.earnings || a.name.localeCompare(b.name, "zh-CN"));
    return list;
}

export function projectAnalyticsTableHTML(rows: ProjectAnalyticsRow[], opts?: {showEmpty?: boolean}): string {
    const list = rows.filter(r => r.totalSec > 0 || r.earnings > 0 || r.taskCount > 0);
    if (!list.length) {
        if (opts?.showEmpty) return `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">项目统计：暂无投入或计费数据</div>`;
        return "";
    }
    const maxSec = Math.max(1, ...list.map(r => r.totalSec));
    const totalSec = list.reduce((s, r) => s + r.totalSec, 0);
    const totalEarn = list.reduce((s, r) => s + r.earnings, 0);
    return `<div class="syfe-pl__projtable">
        <div class="syfe-pl__ptrow syfe-pl__pthead">
            <span class="syfe-pl__ptname">项目</span>
            <span class="syfe-pl__ptnum">时间</span>
            <span class="syfe-pl__ptnum">收入</span>
            <span class="syfe-pl__ptnum">占比</span>
        </div>
        ${list.map(r => {
            const share = totalSec > 0 ? Math.round((r.totalSec / totalSec) * 100) : 0;
            return `<div class="syfe-pl__ptrow" data-project-analytics="${escapeHTML(r.projectId || "")}">
                <span class="syfe-pl__ptname"><i class="syfe-pl__ptdot" style="background:${escapeHTML(r.color)}"></i>${escapeHTML(r.icon)} ${escapeHTML(r.name)}</span>
                <span class="syfe-pl__ptnum">${escapeHTML(r.totalSec ? formatDuration(r.totalSec) : "—")}</span>
                <span class="syfe-pl__ptnum">${r.earnings > 0 ? escapeHTML(fmtYuan(r.earnings)) : "—"}</span>
                <span class="syfe-pl__ptnum syfe-pl__ptshare"><span class="syfe-pl__ptbar"><i style="width:${Math.max(0, Math.round((r.totalSec / maxSec) * 100))}%;background:${escapeHTML(r.color)}"></i></span><b>${share}%</b></span>
            </div>`;
        }).join("")}
        <div class="syfe-pl__ptrow syfe-pl__ptfoot">
            <span class="syfe-pl__ptname">合计</span>
            <span class="syfe-pl__ptnum">${escapeHTML(formatDuration(totalSec))}</span>
            <span class="syfe-pl__ptnum">${totalEarn > 0 ? escapeHTML(fmtYuan(totalEarn)) : "—"}</span>
            <span class="syfe-pl__ptnum">100%</span>
        </div>
    </div>`;
}

export interface TaskStatusProjectRow {
    key: string;
    name: string;
    color: string;
    done: number;
    doing: number;
    todo: number;
    overdue: number;
    total: number;
    rate: number;
}

export function buildTaskStatusByProject(tasks: Task[], projects: Project[]): TaskStatusProjectRow[] {
    const projById = new Map<string, Project>();
    for (const p of projects || []) projById.set(p.id, p);
    const map = new Map<string, TaskStatusProjectRow>();
    const today = todayKey();
    for (const t of tasks || []) {
        const key = t.projectId && projById.has(t.projectId) ? t.projectId : "__none__";
        let row = map.get(key);
        if (!row) {
            const pr = key === "__none__" ? null : projById.get(key);
            row = {
                key,
                name: pr?.name || "未归属项目",
                color: pr?.color || "#647177",
                done: 0, doing: 0, todo: 0, overdue: 0, total: 0, rate: 0,
            };
            map.set(key, row);
        }
        row.total += 1;
        if (t.status === "done") row.done += 1;
        else if (t.status === "doing") row.doing += 1;
        else row.todo += 1;
        if (t.status !== "done" && ((!!t.due && t.due < today) || isTaskSlotOverdue(t))) row.overdue += 1;
    }
    const rows = Array.from(map.values());
    for (const r of rows) r.rate = r.total > 0 ? Math.round((r.done / r.total) * 100) : 0;
    rows.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "zh-CN"));
    return rows;
}

export interface TimeAnalyticsResult {
    totalSec: number;
    logSec: number;
    declaredSec: number;
    activeDays: number;
    avgSecPerDay: number;
    daily: Array<{date: string; sec: number}>;
    donut: Array<{label: string; value: number; color: string}>;
    projectRows: ProjectAnalyticsRow[];
    hasData: boolean;
}

/** 期间时间统计（Momentum HabitAnalytics Time tab）：时间日志 + 无日志任务的实际/预估时长 */
export function buildTimeAnalytics(
    tasks: Task[],
    logs: TimeLog[],
    projects: Project[],
    periodStart: string,
    periodEnd: string,
): TimeAnalyticsResult {
    const inRange = (d?: string) => !!d && d >= periodStart && d <= periodEnd;
    const start = periodStart || addDays(todayKey(), -29);
    const end = periodEnd || todayKey();
    const taskById = new Map<string, Task>();
    for (const t of tasks) taskById.set(t.id, t);
    const projById = new Map<string, Project>();
    for (const p of projects) projById.set(p.id, p);

    const periodLogs = (logs || []).filter(l => inRange(l.date));
    const logSec = periodLogs.reduce((s, l) => s + Math.max(0, Number(l.duration) || 0), 0);
    const logTaskIds = new Set(periodLogs.map(l => l.taskId));
    const tasksWithTime = tasks.filter(t => {
        if (!inRange(t.due)) return false;
        return t.status === "done" || (t.spentSec || 0) > 0 || (t.estimatedMinutes || 0) > 0;
    });
    const extraByDate = new Map<string, number>();
    let declaredSec = 0;
    const donutMap = new Map<string, {label: string; value: number; color: string}>();
    const addDonut = (key: string, name: string, color: string, sec: number) => {
        if (!(sec > 0)) return;
        const cur = donutMap.get(key) || {label: name, value: 0, color};
        cur.value += sec;
        donutMap.set(key, cur);
    };
    for (const l of periodLogs) {
        const t = taskById.get(l.taskId);
        const pr = t?.projectId ? projById.get(t.projectId) : undefined;
        addDonut(pr?.id || "__none__", pr?.name || "未归属项目", pr?.color || "#647177", Math.max(0, Number(l.duration) || 0));
    }
    for (const t of tasksWithTime) {
        if (logTaskIds.has(t.id) || !t.due) continue;
        let sec = 0;
        if ((t.spentSec || 0) > 0) sec = Math.round((t.spentSec || 0));
        else if ((t.estimatedMinutes || 0) > 0) sec = Math.round((t.estimatedMinutes || 0) * 60);
        if (!(sec > 0)) continue;
        declaredSec += sec;
        extraByDate.set(t.due, (extraByDate.get(t.due) || 0) + sec);
        const pr = t.projectId ? projById.get(t.projectId) : undefined;
        addDonut(pr?.id || "__none__", pr?.name || "未归属项目", pr?.color || "#647177", sec);
    }
    const dayMap = new Map<string, number>();
    for (const l of periodLogs) dayMap.set(l.date, (dayMap.get(l.date) || 0) + Math.max(0, Number(l.duration) || 0));
    for (const [date, sec] of extraByDate) dayMap.set(date, (dayMap.get(date) || 0) + sec);
    const daily = Array.from(dayMap.entries())
        .filter(([, sec]) => sec > 0)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, sec]) => ({date, sec}));
    // 期间内补齐连续日期，最多 180 天，便于柱状图展示
    const filled: Array<{date: string; sec: number}> = [];
    if (start && end && start <= end) {
        let cursor = start;
        let guard = 0;
        while (cursor <= end && guard < 180) {
            filled.push({date: cursor, sec: dayMap.get(cursor) || 0});
            cursor = addDays(cursor, 1);
            guard++;
        }
    }
    const activeDays = daily.length;
    const totalSec = logSec + declaredSec;
    const avgSecPerDay = activeDays > 0 ? Math.round(totalSec / activeDays) : 0;
    const donut = Array.from(donutMap.values()).filter(x => x.value > 0).sort((a, b) => b.value - a.value);
    const filteredTasks = tasks.filter(t => inRange(t.due) && (t.status === "done" || (t.spentSec || 0) > 0 || (t.estimatedMinutes || 0) > 0));
    const projectRows = buildProjectAnalytics(filteredTasks, projects, logs, {onlyActive: true});
    return {
        totalSec, logSec, declaredSec, activeDays, avgSecPerDay,
        daily: filled, donut, projectRows,
        hasData: totalSec > 0 || projectRows.length > 0,
    };
}

export interface ExpenseCategorySlice {
    name: string;
    amount: number;
    icon?: string;
}

export interface PeriodEarningsAnalytics {
    periodKey: string;
    taskIncome: number;
    manualIncome: number;
    income: number;
    ledgerExpense: number;
    goalDeposits: number;
    expenses: number;
    balance: number;
    expenseList: Array<{category: string; amount: number; date: string}>;
    byCategory: ExpenseCategorySlice[];
    monthlyChart: Array<{month: number; amount: number}>;
    delta: number;
}

/** 期间收支分析（Momentum HabitAnalytics Earnings tab）：工作计费 + 额外收入来源 vs 账本支出 + 储蓄桶存入 */
export function buildPeriodEarningsAnalytics(
    finance: FinanceData,
    tasks: Task[],
    logs: TimeLog[],
    sources: FinanceIncomeSource[],
    year: number,
    month?: number,
): PeriodEarningsAnalytics {
    const logSecByTask = collectLogSecondsByTask(logs);
    const prefix = month ? `${year}-${String(month).padStart(2, "0")}` : String(year);
    const doneIncome = (p: string) => (tasks || [])
        .filter(t => taskHasBilling(t) && t.status === "done" && taskWorkDate(t).startsWith(p))
        .reduce((s, t) => s + calculateTaskEarnings(t, logSecByTask.get(t.id) || 0), 0);
    const manualIn = (p: string) => (sources || [])
        .filter(s => String(s.date || "").startsWith(p))
        .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    const taskIncome = Math.round(doneIncome(prefix));
    const manualIncome = Math.round(manualIn(prefix) * 100) / 100;
    const income = Math.round((taskIncome + manualIncome) * 100) / 100;

    const expenseList = (finance.entries || [])
        .filter(e => e.kind === "expense" && String(e.date || "").startsWith(prefix))
        .map(e => ({category: e.category || "其他", amount: Number(e.amount) || 0, date: e.date}));
    const ledgerExpense = Math.round(expenseList.reduce((s, e) => s + e.amount, 0) * 100) / 100;
    let goalDeposits = 0;
    for (const b of finance.buckets || []) {
        for (const [date, v] of Object.entries(b.log || {})) {
            if (date.startsWith(prefix) && Number(v) > 0) goalDeposits += Number(v);
        }
    }
    goalDeposits = Math.round(goalDeposits * 100) / 100;
    const expenses = Math.round((ledgerExpense + goalDeposits) * 100) / 100;
    const balance = Math.round((income - expenses) * 100) / 100;

    const catMap = new Map<string, number>();
    for (const e of expenseList) catMap.set(e.category, (catMap.get(e.category) || 0) + e.amount);
    const byCategory = Array.from(catMap.entries())
        .map(([name, amount]) => ({name, amount: Math.round(amount * 100) / 100}))
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 8);

    const monthlyChart: Array<{month: number; amount: number}> = [];
    for (let m = 1; m <= 12; m++) {
        const p = `${year}-${String(m).padStart(2, "0")}`;
        monthlyChart.push({month: m, amount: Math.round((doneIncome(p) + manualIn(p)) * 100) / 100});
    }
    let delta = 0;
    if (month) {
        const py = month === 1 ? year - 1 : year;
        const pm = month === 1 ? 12 : month - 1;
        const prevPrefix = `${py}-${String(pm).padStart(2, "0")}`;
        delta = Math.round((income - (doneIncome(prevPrefix) + manualIn(prevPrefix))) * 100) / 100;
    } else {
        const prevPrefix = String(year - 1);
        delta = Math.round((income - (doneIncome(prevPrefix) + manualIn(prevPrefix))) * 100) / 100;
    }
    return {
        periodKey: prefix, taskIncome, manualIncome, income,
        ledgerExpense, goalDeposits, expenses, balance,
        expenseList, byCategory, monthlyChart, delta,
    };
}

/** 预算分配计划摘要（供财务月报/视图复用） */
export interface BudgetPlanSummary {
    plan: MonthBudgetPlan;
    balance: number;
    categoryTotal: number;
    savingsTotal: number;
    unallocated: number;
    rules: string[];
}

export function summarizeBudgetPlan(plan: MonthBudgetPlan): BudgetPlanSummary {
    const categoryTotal = Math.round(plan.categories.reduce((s, c) => s + (Number(c.amount) || 0), 0) * 100) / 100;
    const savingsTotal = Math.round(plan.savings.reduce((s, x) => s + (Number(x.amount) || 0), 0) * 100) / 100;
    const balance = Math.round(((Number(plan.income) || 0) - categoryTotal) * 100) / 100;
    const unallocated = Math.round((balance - savingsTotal) * 100) / 100;
    return {plan, balance, categoryTotal, savingsTotal, unallocated, rules: plan.rules || []};
}

export function budgetCategoriesTotal(categories: BudgetPlanCategory[]): number {
    return Math.round(categories.reduce((s, c) => s + (Number(c.amount) || 0), 0) * 100) / 100;
}