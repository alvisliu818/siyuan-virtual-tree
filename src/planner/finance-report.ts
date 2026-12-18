// 财务月报 Markdown（Momentum worklife finance monthSummaryExport 按功能并入）：复制月报与「保存为笔记」共用。
import {FinanceData, FinanceEntry} from "./types";
import type {MonthWorkEarnings} from "./task-pay";
import {incomeModeLabel, type MonthIncomeBreakdown} from "./finance-income";

export interface FinanceMonthReportInput {
    monthKey: string;
    monthLabel: string;
    finance: Pick<FinanceData, "entries" | "budgets" | "startingBalance" | "buckets" | "recurring" | "incomeModes" | "manualIncome">;
    monthEntries: FinanceEntry[];
    work?: MonthWorkEarnings;
    income?: MonthIncomeBreakdown;
}

function fmt(n: number): string {
    const value = Math.round((Number(n) || 0) * 100) / 100;
    return `¥${value.toLocaleString("zh-CN", {minimumFractionDigits: 0, maximumFractionDigits: 2})}`;
}

function cell(s: string): string {
    return String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim() || "—";
}

function bucketBalance(log: Record<string, number>): number {
    return Object.values(log || {}).reduce((s, v) => s + (Number(v) || 0), 0);
}

export function buildFinanceMonthReportMarkdown(input: FinanceMonthReportInput): string {
    const {monthKey, monthLabel, finance, work} = input;
    const entries = [...input.monthEntries].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
    const ledgerIncome = entries.filter(e => e.kind === "income").reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const incomeBreakdown = input.income;
    const income = incomeBreakdown ? incomeBreakdown.total : ledgerIncome;
    const expense = entries.filter(e => e.kind === "expense").reduce((s, e) => s + (Number(e.amount) || 0), 0);
    let incomeDetail = `${entries.filter(e => e.kind === "income").length} 笔账本手动进账`;
    if (incomeBreakdown) {
        if (incomeBreakdown.mode === "manual") {
            incomeDetail = incomeBreakdown.overrideUsed
                ? `手动设定 ${fmt(incomeBreakdown.manualOverride || 0)}，未计任务报酬`
                : `账本手动进账 ${fmt(incomeBreakdown.ledgerIncome)}（${incomeBreakdown.ledgerCount} 笔），未计任务报酬`;
        } else if (incomeBreakdown.mode === "plan") {
            incomeDetail = `手动进账 ${fmt(incomeBreakdown.ledgerIncome)} + 任务已完成 ${fmt(incomeBreakdown.fromTasksActual)}${incomeBreakdown.fromTasksExpected > 0 ? ` + 待完成预计 ${fmt(incomeBreakdown.fromTasksExpected)}` : ""}`;
        } else {
            incomeDetail = `手动进账 ${fmt(incomeBreakdown.ledgerIncome)} + 任务已完成 ${fmt(incomeBreakdown.fromTasksActual)}`;
        }
    }
    const budget = Number(finance.budgets?.[monthKey]) || 0;
    const allIncome = (finance.entries || []).filter(e => e.kind === "income").reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const allExpense = (finance.entries || []).filter(e => e.kind === "expense").reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const netWorth = (Number(finance.startingBalance) || 0) + allIncome - allExpense;
    const byCat = new Map<string, {amount: number; count: number}>();
    for (const e of entries) {
        if (e.kind !== "expense") continue;
        const prev = byCat.get(e.category || "其他") || {amount: 0, count: 0};
        prev.amount += Number(e.amount) || 0;
        prev.count += 1;
        byCat.set(e.category || "其他", prev);
    }

    const lines: string[] = [
        `# ${monthLabel} 财务月报`,
        "",
        `> 月份：${monthKey} · 生成于 ${new Date().toLocaleString("zh-CN", {hour12: false})}`,
        "",
        "## 收支摘要",
        "",
        ...(incomeBreakdown ? [`- 收入口径：${incomeModeLabel(incomeBreakdown.mode)}`] : []),
        `- 收入：${fmt(income)}（${incomeDetail}）`,
        `- 支出：${fmt(expense)}（${entries.filter(e => e.kind === "expense").length} 笔）`,
        `- 结余：${fmt(income - expense)}`,
        budget > 0 ? `- 预算：${fmt(budget)}（已用 ${Math.round((expense / budget) * 100)}%，剩余 ${fmt(budget - expense)}）` : "- 预算：未设置",
        `- 当前净资产：${fmt(netWorth)}（初始余额 ${fmt(finance.startingBalance || 0)}）`,
    ];
    if (work && (work.total > 0 || work.expectedOpen > 0)) {
        lines.push(`- 工作计费收入：${fmt(work.total)}（已完成 ${work.doneCount} 项${work.openCount ? `，待完成 ${work.openCount} 项预计 ${fmt(work.expectedOpen)}` : ""}）`);
    }

    lines.push("", "## 支出分类", "");
    if (byCat.size) {
        const totalCat = [...byCat.values()].reduce((s, v) => s + v.amount, 0);
        lines.push("| 分类 | 金额 | 占比 | 笔数 |", "| --- | ---: | ---: | ---: |");
        for (const [name, v] of [...byCat.entries()].sort((a, b) => b[1].amount - a[1].amount)) {
            lines.push(`| ${cell(name)} | ${fmt(v.amount)} | ${totalCat > 0 ? Math.round((v.amount / totalCat) * 1000) / 10 : 0}% | ${v.count} |`);
        }
    } else {
        lines.push("本月没有支出记录。");
    }

    lines.push("", "## 收支明细", "");
    if (entries.length) {
        lines.push("| 日期 | 类型 | 分类 | 金额 | 备注 |", "| --- | --- | --- | ---: | --- |");
        for (const e of entries) {
            lines.push(`| ${e.date} | ${e.kind === "income" ? "收入" : "支出"} | ${cell(e.category)} | ${e.kind === "income" ? "+" : "-"}${fmt(e.amount)} | ${cell(e.note)} |`);
        }
    } else {
        lines.push("本月没有收支记录。");
    }

    const buckets = finance.buckets || [];
    if (buckets.length) {
        lines.push("", "## 储蓄桶", "", "| 名称 | 当前余额 | 目标 | 本月变动 |", "| --- | ---: | ---: | ---: |");
        for (const b of buckets) {
            const delta = Object.entries(b.log || {}).filter(([d]) => d.startsWith(monthKey)).reduce((s, [, v]) => s + (Number(v) || 0), 0);
            lines.push(`| ${cell(b.name)} | ${fmt(bucketBalance(b.log || {}))} | ${b.goal ? fmt(b.goal) : "—"} | ${fmt(delta)} |`);
        }
    }

    if (work && work.rows.length) {
        lines.push("", "## 工作计费任务", "", "| 完成日期 | 任务 | 计费方式 | 有效小时 | 金额 |", "| --- | --- | --- | ---: | ---: |");
        for (const r of work.rows) {
            lines.push(`| ${r.date} | ${cell(r.title)} | ${r.paymentType === "day" ? "按天" : "按小时"} | ${r.paymentType === "day" ? "—" : r.hours} | ${fmt(r.amount)} |`);
        }
        lines.push("", `工作计费合计：${fmt(work.total)}（${work.doneCount} 项已完成${incomeBreakdown ? (incomeBreakdown.mode === "manual" ? "，未计入收入口径" : "，已计入收入口径") : "，未计入收入"}）`);
    }

    return lines.join("\n") + "\n";
}