// 财务月报 Excel 导出（Momentum worklife finance monthSummaryExcel 按功能并入）：
// 生成 SpreadsheetML 2003 (.xls) 多工作表工作簿，无第三方依赖，Excel / LibreOffice / WPS 可直接打开。
import {FinanceData, FinanceEntry, FinanceKind, RecurringItem, SavingsBucket} from "./types";
import type {MonthWorkEarnings} from "./task-pay";
import {incomeModeLabel, type MonthIncomeBreakdown} from "./finance-income";

export type ExcelCellValue = string | number;

export type FinanceCellStyle =
    | "title"
    | "subtitle"
    | "section"
    | "header"
    | "label"
    | "money"
    | "percent"
    | "int"
    | "total"
    | "totalMoney"
    | "totalPercent"
    | "note"
    | "chip";

export interface StyledCell {
    v: ExcelCellValue;
    s?: FinanceCellStyle;
}

export type FinanceExcelCell = ExcelCellValue | StyledCell;
export type FinanceExcelRow = FinanceExcelCell[];

export interface FinanceExcelSheet {
    name: string;
    rows: FinanceExcelRow[];
    colWidths?: number[];
}

function C(v: ExcelCellValue, s?: FinanceCellStyle): StyledCell {
    return s ? {v, s} : {v};
}

function isStyled(c: FinanceExcelCell): c is StyledCell {
    return typeof c === "object" && c !== null && "v" in c;
}

function esc(v: ExcelCellValue): string {
    return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function cellXml(c: FinanceExcelCell): string {
    const st: StyledCell = isStyled(c) ? c : {v: c};
    const type = typeof st.v === "number" && Number.isFinite(st.v) ? "Number" : "String";
    const style = st.s ? ` ss:StyleID="${st.s}"` : "";
    return `<Cell${style}><Data ss:Type="${type}">${esc(st.v)}</Data></Cell>`;
}

const STYLES_XML = `<Styles>
<Style ss:ID="Default" ss:Name="Normal">
  <Alignment ss:Vertical="Center"/>
  <Font ss:FontName="Calibri" ss:Size="11" ss:Color="#1F2937"/>
</Style>
<Style ss:ID="title">
  <Font ss:FontName="Calibri" ss:Size="14" ss:Bold="1" ss:Color="#0F172A"/>
  <Interior ss:Color="#E8F0FE" ss:Pattern="Solid"/>
  <Alignment ss:Vertical="Center"/>
</Style>
<Style ss:ID="subtitle">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Color="#64748B"/>
</Style>
<Style ss:ID="section">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#1D4ED8"/>
  <Interior ss:Color="#DBEAFE" ss:Pattern="Solid"/>
</Style>
<Style ss:ID="header">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#FFFFFF"/>
  <Interior ss:Color="#2563EB" ss:Pattern="Solid"/>
  <Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/>
  <Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#1E40AF"/></Borders>
</Style>
<Style ss:ID="label">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#334155"/>
  <Interior ss:Color="#F8FAFC" ss:Pattern="Solid"/>
</Style>
<Style ss:ID="money" ss:Format="#,##0.00">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Color="#0F172A"/>
  <Alignment ss:Horizontal="Right"/>
</Style>
<Style ss:ID="percent" ss:Format="0.0">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Color="#0F172A"/>
  <Alignment ss:Horizontal="Right"/>
</Style>
<Style ss:ID="int" ss:Format="0">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Color="#0F172A"/>
  <Alignment ss:Horizontal="Right"/>
</Style>
<Style ss:ID="total">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#0F172A"/>
  <Interior ss:Color="#FEF3C7" ss:Pattern="Solid"/>
  <Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#F59E0B"/></Borders>
</Style>
<Style ss:ID="totalMoney" ss:Format="#,##0.00">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#92400E"/>
  <Interior ss:Color="#FEF3C7" ss:Pattern="Solid"/>
  <Alignment ss:Horizontal="Right"/>
  <Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#F59E0B"/></Borders>
</Style>
<Style ss:ID="totalPercent" ss:Format="0.0">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#92400E"/>
  <Interior ss:Color="#FEF3C7" ss:Pattern="Solid"/>
  <Alignment ss:Horizontal="Right"/>
  <Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#F59E0B"/></Borders>
</Style>
<Style ss:ID="note">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Italic="1" ss:Color="#64748B"/>
  <Alignment ss:WrapText="1" ss:Vertical="Top"/>
</Style>
<Style ss:ID="chip">
  <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#065F46"/>
  <Interior ss:Color="#D1FAE5" ss:Pattern="Solid"/>
</Style>
</Styles>`;

export function buildFinanceWorkbookXml(sheets: FinanceExcelSheet[]): string {
    const sheetsXml = sheets.map(s => {
        const cols = (s.colWidths || []).map(w => `<Column ss:Width="${w}"/>`).join("");
        const rows = s.rows.map(r => `<Row ss:AutoFitHeight="1">${r.map(cellXml).join("")}</Row>`).join("");
        return `<Worksheet ss:Name="${esc(s.name)}"><Table ss:DefaultRowHeight="18">${cols}${rows}</Table></Worksheet>`;
    }).join("");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">\n${STYLES_XML}\n${sheetsXml}\n</Workbook>\n`;
}

function round2(n: number): number {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function shareOf(amount: number, total: number): number {
    return total > 0 ? Math.round((amount / total) * 1000) / 10 : 0;
}

function sumEntries(entries: FinanceEntry[], kind?: FinanceEntry["kind"]): number {
    return round2(entries.filter(e => !kind || e.kind === kind).reduce((s, e) => s + (Number(e.amount) || 0), 0));
}

function shiftMonthKey(monthKey: string, delta: number): string {
    const [y, m] = monthKey.split("-").map(Number);
    const d = new Date(y, (m - 1) + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function bucketBalance(b: SavingsBucket): number {
    return round2(Object.values(b.log || {}).reduce((s, v) => s + (Number(v) || 0), 0));
}

function bucketMonthDelta(b: SavingsBucket, monthKey: string): number {
    return round2(Object.entries(b.log || {}).filter(([d]) => d.startsWith(monthKey)).reduce((s, [, v]) => s + (Number(v) || 0), 0));
}

function recurringWhen(r: RecurringItem): string {
    if (r.freq === "weekly") {
        const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
        return names[Number(r.weekday) || 0] || "周一";
    }
    return `每月 ${Math.max(1, Math.min(28, Number(r.day) || 1))} 日`;
}

export interface FinanceWorkbookInput {
    monthKey: string;
    monthLabel: string;
    finance: FinanceData;
    monthEntries: FinanceEntry[];
    work?: MonthWorkEarnings;
    income?: MonthIncomeBreakdown;
    /** YYYY-MM -> 按该月收入口径解析后的收入合计（供近 6 月趋势使用） */
    incomeByMonth?: Record<string, number>;
}

/** 生成含总览/明细/分类/每日/预算与储蓄/周期模板/工作计费 7 个工作表的工作簿 XML */
export function buildFinanceWorkbook(input: FinanceWorkbookInput): string {
    const {monthKey, monthLabel, finance, work} = input;
    const monthEntries = [...input.monthEntries].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
    const ledgerIncome = sumEntries(monthEntries, "income");
    const incomeBreakdown = input.income;
    const income = incomeBreakdown ? incomeBreakdown.total : ledgerIncome;
    const expense = sumEntries(monthEntries, "expense");
    const balance = round2(income - expense);
    const budget = Number(finance.budgets?.[monthKey]) || 0;
    const budgetRatio = budget > 0 ? Math.round((expense / budget) * 1000) / 10 : 0;
    const allIncome = sumEntries(finance.entries || [], "income");
    const allExpense = sumEntries(finance.entries || [], "expense");
    const startingBalance = Number(finance.startingBalance) || 0;
    const netWorth = round2(startingBalance + allIncome - allExpense);
    const buckets = finance.buckets || [];
    const savingsTotal = round2(buckets.reduce((s, b) => s + bucketBalance(b), 0));
    const workData: MonthWorkEarnings = work || {rows: [], total: 0, doneCount: 0, expectedOpen: 0, openCount: 0};

    // —— 1. 总览 ——
    const trendMonths = Array.from({length: 6}, (_, i) => shiftMonthKey(monthKey, i - 5));
    const trendRows: FinanceExcelRow[] = trendMonths.map(m => {
        const list = (finance.entries || []).filter(e => (e.date || "").startsWith(m));
        const inc = input.incomeByMonth && Number.isFinite(Number(input.incomeByMonth[m]))
            ? round2(Number(input.incomeByMonth[m]))
            : sumEntries(list, "income");
        const exp = sumEntries(list, "expense");
        const bal = round2(inc - exp);
        return [
            C(m, "label"),
            C(inc, "money"),
            C(exp, "money"),
            C(bal, bal >= 0 ? "money" : "totalMoney"),
            C(inc > 0 ? Math.round((bal / inc) * 1000) / 10 : 0, "percent"),
        ];
    });
    const overview: FinanceExcelSheet = {
        name: "总览",
        colWidths: [180, 110, 110, 110, 110],
        rows: [
            [C(`${monthLabel} 财务月报`, "title"), C(monthKey, "subtitle")],
            [],
            [C(`── 收支摘要 ──`, "section")],
            [C("本月收入", "label"), C(income, "money")],
            [C("本月支出", "label"), C(expense, "money")],
            [C("本月结余", "label"), C(balance, balance >= 0 ? "totalMoney" : "totalMoney")],
            [C("月预算", "label"), C(budget, "money")],
            [C("预算使用率", "label"), C(budgetRatio, "percent")],
            [C("预算剩余 / 超支", "label"), C(round2(budget - expense), budget - expense >= 0 ? "money" : "totalMoney")],
            [C("储蓄桶总额", "label"), C(savingsTotal, "money")],
            [C("初始余额", "label"), C(startingBalance, "money")],
            [C("当前净资产", "label"), C(netWorth, "totalMoney")],
            [],
            ...(incomeBreakdown ? [
                [C(`── 收入口径 ──`, "section")],
                [C("收入口径", "label"), C(incomeModeLabel(incomeBreakdown.mode), "chip")],
                [C("账本手动进账", "label"), C(incomeBreakdown.ledgerIncome, "money")],
                [C("任务实际报酬", "label"), C(incomeBreakdown.fromTasksActual, "money")],
                [C("待完成任务预计", "label"), C(incomeBreakdown.fromTasksExpected, "money")],
                [C("计入总收入的任务报酬", "label"), C(incomeBreakdown.fromTasks, "money")],
                [C("手动月收入覆盖", "label"), C(incomeBreakdown.overrideUsed ? incomeBreakdown.manualOverride || 0 : "未设置", incomeBreakdown.overrideUsed ? "money" : "note")],
                [C("本月收入合计", "label"), C(income, "totalMoney")],
                [],
            ] as FinanceExcelRow[] : []),
            [C(`── 工作计费（任务报酬） ──`, "section")],
            [C("本月已完成工作收入", "label"), C(workData.total, "totalMoney")],
            [C("已完成计费任务数", "label"), C(workData.doneCount, "int")],
            [C("待完成预计收入", "label"), C(workData.expectedOpen, "money")],
            [C("待完成计费任务数", "label"), C(workData.openCount, "int")],
            [C("是否计入本月收入", "label"), C(incomeBreakdown ? (incomeBreakdown.mode === "manual" ? "否（手动口径）" : "是") : "否", "note")],
            [],
            [C(`── 近 6 个月收支 ──`, "section")],
            [
                C("月份", "header"), C("收入", "header"), C("支出", "header"),
                C("结余", "header"), C("储蓄率 %", "header"),
            ],
            ...trendRows,
            [
                C("合计", "total"),
                C(round2(trendRows.reduce((s, r) => s + (Number((r[1] as StyledCell).v) || 0), 0)), "totalMoney"),
                C(round2(trendRows.reduce((s, r) => s + (Number((r[2] as StyledCell).v) || 0), 0)), "totalMoney"),
                C(round2(trendRows.reduce((s, r) => s + (Number((r[3] as StyledCell).v) || 0), 0)), "totalMoney"),
                C("", "total"),
            ],
        ],
    };

    // —— 2. 收支明细 ——
    const entryRows: FinanceExcelRow[] = monthEntries.map(e => [
        C(e.date || "", "label"),
        C(e.kind === "income" ? "收入" : "支出"),
        C(e.category || ""),
        C(e.kind === "income" ? round2(e.amount) : -round2(e.amount), "money"),
        C(e.note || ""),
    ]);
    const entriesSheet: FinanceExcelSheet = {
        name: "收支明细",
        colWidths: [90, 60, 100, 100, 220],
        rows: [
            [C(`${monthLabel} 收支明细`, "title")],
            [
                C("日期", "header"), C("类型", "header"), C("分类", "header"),
                C("金额（收入正/支出负）", "header"), C("备注", "header"),
            ],
            ...entryRows,
            [
                C("收入合计", "total"), C("", "total"), C("", "total"),
                C(income, "totalMoney"), C("", "total"),
            ],
            [
                C("支出合计", "total"), C("", "total"), C("", "total"),
                C(round2(-expense), "totalMoney"), C("", "total"),
            ],
            [
                C("结余", "total"), C("", "total"), C("", "total"),
                C(balance, "totalMoney"), C("", "total"),
            ],
        ],
    };

    // —— 3. 分类汇总 ——
    const cats = new Map<string, {kind: FinanceEntry["kind"]; category: string; amount: number; count: number}>();
    for (const e of monthEntries) {
        const kind = e.kind === "income" ? "income" : "expense";
        const key = `${kind}::${e.category || "其他"}`;
        const prev = cats.get(key) || {kind, category: e.category || "其他", amount: 0, count: 0};
        prev.amount = round2(prev.amount + (Number(e.amount) || 0));
        prev.count += 1;
        cats.set(key, prev);
    }
    const catList = [...cats.values()];
    if (incomeBreakdown && incomeBreakdown.mode !== "manual" && incomeBreakdown.fromTasks > 0) {
        const taskCount = workData.doneCount + (incomeBreakdown.mode === "plan" ? workData.openCount : 0);
        catList.push({
            kind: "income",
            category: incomeBreakdown.mode === "plan" ? "工作计费（已完成+预计）" : "工作计费（任务报酬）",
            amount: round2(incomeBreakdown.fromTasks),
            count: taskCount,
        });
    }
    catList.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "expense" ? -1 : 1;
        return b.amount - a.amount;
    });
    const categorySheet: FinanceExcelSheet = {
        name: "分类汇总",
        colWidths: [70, 120, 110, 80, 70, 100],
        rows: [
            [C(`${monthLabel} 分类汇总`, "title")],
            [
                C("类型", "header"), C("分类", "header"), C("金额", "header"),
                C("占比 %", "header"), C("笔数", "header"), C("平均每笔", "header"),
            ],
            ...catList.map(c => {
                const total = c.kind === "income" ? income : expense;
                return [
                    C(c.kind === "income" ? "收入" : "支出", "label"),
                    C(c.category),
                    C(c.amount, "money"),
                    C(shareOf(c.amount, total), "percent"),
                    C(c.count, "int"),
                    C(c.count ? round2(c.amount / c.count) : 0, "money"),
                ] as FinanceExcelRow;
            }),
            [
                C("支出合计", "total"), C("", "total"), C(expense, "totalMoney"),
                C(expense > 0 ? 100 : 0, "totalPercent"), C(monthEntries.filter(e => e.kind === "expense").length, "total"), C("", "total"),
            ],
            [
                C("收入合计", "total"), C("", "total"), C(income, "totalMoney"),
                C(income > 0 ? 100 : 0, "totalPercent"),
                C(monthEntries.filter(e => e.kind === "income").length + (incomeBreakdown && incomeBreakdown.mode !== "manual" ? workData.doneCount + (incomeBreakdown.mode === "plan" ? workData.openCount : 0) : 0), "total"),
                C("", "total"),
            ],
        ],
    };

    // —— 4. 每日流水 ——
    const dayMap = new Map<string, {income: number; expense: number; count: number}>();
    for (const e of monthEntries) {
        const day = e.date || "—";
        const prev = dayMap.get(day) || {income: 0, expense: 0, count: 0};
        if (e.kind === "income") prev.income = round2(prev.income + (Number(e.amount) || 0));
        else prev.expense = round2(prev.expense + (Number(e.amount) || 0));
        prev.count += 1;
        dayMap.set(day, prev);
    }
    const dayList = [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const dailySheet: FinanceExcelSheet = {
        name: "每日流水",
        colWidths: [100, 110, 110, 110, 70],
        rows: [
            [C(`${monthLabel} 每日流水`, "title")],
            [C("日期", "header"), C("收入", "header"), C("支出", "header"), C("净额", "header"), C("笔数", "header")],
            ...dayList.map(([day, v]) => [
                C(day, "label"), C(v.income, "money"), C(v.expense, "money"),
                C(round2(v.income - v.expense), "money"), C(v.count, "int"),
            ] as FinanceExcelRow),
            [
                C("合计", "total"), C(income, "totalMoney"), C(expense, "totalMoney"),
                C(balance, "totalMoney"), C(monthEntries.length, "total"),
            ],
        ],
    };

    // —— 5. 预算与储蓄 ——
    const budgetSheet: FinanceExcelSheet = {
        name: "预算与储蓄",
        colWidths: [140, 80, 110, 110, 80, 100, 90],
        rows: [
            [C(`${monthLabel} 预算与储蓄`, "title")],
            [C("月预算", "label"), C(budget, "money"), C("已支出", "label"), C(expense, "money")],
            [C("预算使用率 %", "label"), C(budgetRatio, "percent"), C("剩余 / 超支", "label"), C(round2(budget - expense), budget - expense >= 0 ? "money" : "totalMoney")],
            [C("储蓄桶总额", "label"), C(savingsTotal, "totalMoney"), C("初始余额", "label"), C(startingBalance, "money")],
            [C("当前净资产", "label"), C(netWorth, "totalMoney"), C("", "label"), C("", "label")],
            [],
            [C("── 储蓄桶 ──", "section")],
            [
                C("名称", "header"), C("类型", "header"), C("当前余额", "header"),
                C("目标", "header"), C("达成率 %", "header"), C("本月变动", "header"), C("记录天数", "header"),
            ],
            ...buckets.map(b => {
                const bal = bucketBalance(b);
                const goal = Number(b.goal) || 0;
                return [
                    C(b.name, "label"),
                    C(b.kind === "reserve" ? "应急基金" : "自定义"),
                    C(bal, "money"),
                    C(goal, "money"),
                    C(goal > 0 ? Math.round((bal / goal) * 1000) / 10 : 0, "percent"),
                    C(bucketMonthDelta(b, monthKey), "money"),
                    C(Object.keys(b.log || {}).length, "int"),
                ] as FinanceExcelRow;
            }),
            [
                C("合计", "total"), C("", "total"), C(savingsTotal, "totalMoney"),
                C(round2(buckets.reduce((s, b) => s + (Number(b.goal) || 0), 0)), "totalMoney"),
                C("", "total"),
                C(round2(buckets.reduce((s, b) => s + bucketMonthDelta(b, monthKey), 0)), "totalMoney"),
                C("", "total"),
            ],
        ],
    };

    // —— 6. 周期模板 ——
    const recurringSheet: FinanceExcelSheet = {
        name: "周期模板",
        colWidths: [70, 100, 100, 70, 100, 200],
        rows: [
            [C("周期收支模板", "title")],
            [
                C("类型", "header"), C("分类", "header"), C("金额", "header"),
                C("频率", "header"), C("日期", "header"), C("备注", "header"),
            ],
            ...(finance.recurring || []).map(r => [
                C(r.kind === "income" ? "收入" : "支出", "label"),
                C(r.category || ""),
                C(round2(r.amount), "money"),
                C(r.freq === "weekly" ? "每周" : "每月"),
                C(recurringWhen(r)),
                C(r.note || ""),
            ] as FinanceExcelRow),
            [
                C("月均合计", "total"), C("", "total"),
                C(round2((finance.recurring || []).reduce((s, r) => s + (r.freq === "weekly" ? (Number(r.amount) || 0) * 52 / 12 : (Number(r.amount) || 0)), 0)), "totalMoney"),
                C("", "total"), C("", "total"), C("", "total"),
            ],
        ],
    };

    // —— 7. 工作计费 ——
    const workSheet: FinanceExcelSheet = {
        name: "工作计费",
        colWidths: [100, 220, 80, 100, 90, 110],
        rows: [
            [C(`${monthLabel} 工作计费收入`, "title")],
            [C("月收入合计", "label"), C(workData.total, "totalMoney"), C("已完成任务", "label"), C(workData.doneCount, "int")],
            [C("待完成预计", "label"), C(workData.expectedOpen, "money"), C("待完成任务", "label"), C(workData.openCount, "int")],
            [],
            [
                C("完成日期", "header"), C("任务", "header"), C("计费方式", "header"),
                C("单价", "header"), C("有效小时", "header"), C("金额", "header"),
            ],
            ...workData.rows.map(r => [
                C(r.date, "label"),
                C(r.title),
                C(r.paymentType === "day" ? "按天" : "按小时"),
                C(r.rate, "money"),
                C(r.paymentType === "day" ? round2(r.hours) : round2(r.hours), "money"),
                C(r.amount, "money"),
            ] as FinanceExcelRow),
            ...(workData.rows.length ? [] : [[C("本月暂无已完成的工作计费任务；可在任务编辑里勾选「工作计费」并设置时薪/日薪。", "note")]]),
            [
                C("合计", "total"), C("", "total"), C("", "total"),
                C("", "total"), C("", "total"), C(workData.total, "totalMoney"),
            ],
        ],
    };

    return buildFinanceWorkbookXml([overview, entriesSheet, categorySheet, dailySheet, budgetSheet, recurringSheet, workSheet]);
}

export interface FinanceYearWorkbookInput {
    year: number;
    finance: FinanceData;
    /** YYYY-MM -> 该月工作计费汇总（12 个月） */
    workByMonth: Record<string, MonthWorkEarnings>;
    /** YYYY-MM -> 该月按收入口径解析后的总收入 */
    incomeByMonth: Record<string, number>;
    /** YYYY-MM -> 该月收入口径明细（用于分类表补工作计费收入） */
    incomeBreakdowns?: Record<string, MonthIncomeBreakdown>;
}

/** 生成年度财务 Excel（7 个工作表：总览/收支明细/分类汇总/每日流水/预算与储蓄/周期模板/工作计费） */
export function buildFinanceYearWorkbook(input: FinanceYearWorkbookInput): string {
    const {year, finance} = input;
    const y = String(year);
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const months = Array.from({length: 12}, (_, i) => `${y}-${pad2(i + 1)}`);
    const emptyWork: MonthWorkEarnings = {rows: [], total: 0, doneCount: 0, expectedOpen: 0, openCount: 0};
    const workFor = (mk: string) => input.workByMonth[mk] || emptyWork;
    const yearEntries = [...(finance.entries || [])]
        .filter(e => (e.date || "").startsWith(`${y}-`))
        .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
    const totalExpense = sumEntries(yearEntries, "expense");
    let totalIncome = 0;
    let maxIncomeMonth = "";
    let maxIncome = 0;
    let maxExpenseMonth = "";
    let maxExpense = 0;

    const monthlyRows: FinanceExcelRow[] = months.map(mk => {
        const inc = round2(Number(input.incomeByMonth[mk]) || 0);
        totalIncome = round2(totalIncome + inc);
        const list = yearEntries.filter(e => (e.date || "").startsWith(mk));
        const exp = sumEntries(list, "expense");
        const bal = round2(inc - exp);
        const budget = Number(finance.budgets?.[mk]) || 0;
        const w = workFor(mk);
        if (inc > maxIncome) { maxIncome = inc; maxIncomeMonth = mk; }
        if (exp > maxExpense) { maxExpense = exp; maxExpenseMonth = mk; }
        return [
            C(mk, "label"),
            C(inc, "money"),
            C(exp, "money"),
            C(bal, bal >= 0 ? "money" : "totalMoney"),
            C(inc > 0 ? Math.round((bal / inc) * 1000) / 10 : 0, "percent"),
            C(budget, "money"),
            C(budget > 0 ? Math.round((exp / budget) * 1000) / 10 : 0, "percent"),
            C(round2(budget - exp), budget - exp >= 0 ? "money" : "totalMoney"),
            C(w.total, "money"),
            C(w.doneCount, "int"),
        ] as FinanceExcelRow;
    });
    const totalBalance = round2(totalIncome - totalExpense);
    const activeMonths = months.filter(mk => (Number(input.incomeByMonth[mk]) || 0) > 0 || yearEntries.some(e => e.date.startsWith(mk))).length;
    const avgIncome = activeMonths ? round2(totalIncome / activeMonths) : 0;
    const avgExpense = activeMonths ? round2(totalExpense / activeMonths) : 0;
    const savingsRate = totalIncome > 0 ? Math.round((totalBalance / totalIncome) * 1000) / 10 : 0;
    const allLedgerIncome = sumEntries(finance.entries || [], "income");
    const allLedgerExpense = sumEntries(finance.entries || [], "expense");
    const startingBalance = Number(finance.startingBalance) || 0;
    const netWorth = round2(startingBalance + allLedgerIncome - allLedgerExpense);
    const buckets = finance.buckets || [];
    const savingsTotal = round2(buckets.reduce((s, b) => s + bucketBalance(b), 0));
    const bucketYearDelta = (b: SavingsBucket): number => round2(
        Object.entries(b.log || {}).filter(([d]) => d.startsWith(`${y}-`)).reduce((s, [, v]) => s + (Number(v) || 0), 0),
    );

    // —— 1. 总览 ——
    const overview: FinanceExcelSheet = {
        name: "总览",
        colWidths: [180, 110, 110, 110, 110, 110, 110, 110, 110, 70],
        rows: [
            [C(`${y} 年度财务报告`, "title"), C(`${y}-01 ~ ${y}-12`, "subtitle")],
            [],
            [C("── 年度摘要 ──", "section")],
            [C("全年收入（按各月收入口径）", "label"), C(totalIncome, "totalMoney")],
            [C("全年支出（账本支出）", "label"), C(totalExpense, "totalMoney")],
            [C("全年结余", "label"), C(totalBalance, totalBalance >= 0 ? "totalMoney" : "totalMoney")],
            [C("年度储蓄率 %", "label"), C(savingsRate, "percent")],
            [C("有记录月份数", "label"), C(activeMonths, "int")],
            [C("月均收入", "label"), C(avgIncome, "money")],
            [C("月均支出", "label"), C(avgExpense, "money")],
            [C("收入最高月份", "label"), C(maxIncomeMonth ? `${maxIncomeMonth}（${maxIncome.toFixed(2)}）` : "—", "chip")],
            [C("支出最高月份", "label"), C(maxExpenseMonth ? `${maxExpenseMonth}（${maxExpense.toFixed(2)}）` : "—", "chip")],
            [C("储蓄桶总额", "label"), C(savingsTotal, "money")],
            [C("当前净资产（账本口径）", "label"), C(netWorth, "totalMoney")],
            [],
            [C("── 12 个月收支与预算 ──", "section")],
            [
                C("月份", "header"), C("收入", "header"), C("支出", "header"), C("结余", "header"),
                C("储蓄率 %", "header"), C("月预算", "header"), C("预算使用率 %", "header"),
                C("预算剩余/超支", "header"), C("工作计费", "header"), C("完成计费任务", "header"),
            ],
            ...monthlyRows,
            [
                C("合计", "total"), C(totalIncome, "totalMoney"), C(totalExpense, "totalMoney"),
                C(totalBalance, "totalMoney"), C(savingsRate, "totalPercent"), C("", "total"), C("", "total"),
                C("", "total"), C("", "total"), C("", "total"),
            ],
        ],
    };

    // —— 2. 收支明细 ——
    const entryRows: FinanceExcelRow[] = yearEntries.map(e => [
        C(e.date || "", "label"),
        C(e.kind === "income" ? "收入" : "支出"),
        C(e.category || ""),
        C(e.kind === "income" ? round2(e.amount) : -round2(e.amount), "money"),
        C(e.note || ""),
    ]);
    const entriesSheet: FinanceExcelSheet = {
        name: "收支明细",
        colWidths: [90, 60, 100, 100, 220],
        rows: [
            [C(`${y} 年度收支明细`, "title")],
            [
                C("日期", "header"), C("类型", "header"), C("分类", "header"),
                C("金额（收入正/支出负）", "header"), C("备注", "header"),
            ],
            ...entryRows,
            [
                C("账本收入合计", "total"), C("", "total"), C("", "total"),
                C(round2(sumEntries(yearEntries, "income")), "totalMoney"), C("", "total"),
            ],
            [
                C("支出合计", "total"), C("", "total"), C("", "total"),
                C(round2(-totalExpense), "totalMoney"), C("", "total"),
            ],
            [
                C("账本结余", "total"), C("", "total"), C("", "total"),
                C(round2(sumEntries(yearEntries, "income") - totalExpense), "totalMoney"), C("", "total"),
            ],
        ],
    };

    // —— 3. 分类汇总 ——
    const cats = new Map<string, {kind: FinanceEntry["kind"]; category: string; amount: number; count: number}>();
    for (const e of yearEntries) {
        const kind = e.kind === "income" ? "income" : "expense";
        const key = `${kind}::${e.category || "其他"}`;
        const prev = cats.get(key) || {kind, category: e.category || "其他", amount: 0, count: 0};
        prev.amount = round2(prev.amount + (Number(e.amount) || 0));
        prev.count += 1;
        cats.set(key, prev);
    }
    for (const mk of months) {
        const b = input.incomeBreakdowns?.[mk];
        if (!b || b.mode === "manual" || !(b.fromTasks > 0)) continue;
        const w = workFor(mk);
        const key = "income::工作计费（任务报酬）";
        const count = w.doneCount + (b.mode === "plan" ? w.openCount : 0);
        const prev = cats.get(key) || {kind: "income", category: "工作计费（任务报酬）", amount: 0, count: 0};
        prev.amount = round2(prev.amount + (Number(b.fromTasks) || 0));
        prev.count += count;
        cats.set(key, prev);
    }
    const catList = [...cats.values()].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "expense" ? -1 : 1;
        return b.amount - a.amount;
    });
    const categorySheet: FinanceExcelSheet = {
        name: "分类汇总",
        colWidths: [70, 130, 110, 80, 70, 100],
        rows: [
            [C(`${y} 年度分类汇总`, "title")],
            [
                C("类型", "header"), C("分类", "header"), C("金额", "header"),
                C("占比 %", "header"), C("笔数", "header"), C("平均每笔", "header"),
            ],
            ...catList.map(c => {
                const total = c.kind === "income" ? totalIncome : totalExpense;
                return [
                    C(c.kind === "income" ? "收入" : "支出", "label"),
                    C(c.category),
                    C(c.amount, "money"),
                    C(shareOf(c.amount, total), "percent"),
                    C(c.count, "int"),
                    C(c.count ? round2(c.amount / c.count) : 0, "money"),
                ] as FinanceExcelRow;
            }),
            [
                C("支出合计", "total"), C("", "total"), C(totalExpense, "totalMoney"),
                C(totalExpense > 0 ? 100 : 0, "totalPercent"),
                C(yearEntries.filter(e => e.kind === "expense").length, "total"), C("", "total"),
            ],
            [
                C("收入合计（按各月口径）", "total"), C("", "total"), C(totalIncome, "totalMoney"),
                C(totalIncome > 0 ? 100 : 0, "totalPercent"),
                C(yearEntries.filter(e => e.kind === "income").length, "total"), C("", "total"),
            ],
            [C("说明：收入合计按各月收入口径（账本/任务计费/手动）解析；任务计费收入按月度口径汇总入分类表。", "note")],
        ],
    };

    // —— 4. 每日流水 ——
    const dayMap = new Map<string, {income: number; expense: number; count: number}>();
    for (const e of yearEntries) {
        const day = e.date || "—";
        const prev = dayMap.get(day) || {income: 0, expense: 0, count: 0};
        if (e.kind === "income") prev.income = round2(prev.income + (Number(e.amount) || 0));
        else prev.expense = round2(prev.expense + (Number(e.amount) || 0));
        prev.count += 1;
        dayMap.set(day, prev);
    }
    const dayList = [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const dailySheet: FinanceExcelSheet = {
        name: "每日流水",
        colWidths: [100, 110, 110, 110, 70],
        rows: [
            [C(`${y} 年度每日流水`, "title")],
            [C("日期", "header"), C("收入", "header"), C("支出", "header"), C("净额", "header"), C("笔数", "header")],
            ...dayList.map(([day, v]) => [
                C(day, "label"), C(v.income, "money"), C(v.expense, "money"),
                C(round2(v.income - v.expense), "money"), C(v.count, "int"),
            ] as FinanceExcelRow),
            [
                C("合计", "total"), C(round2(sumEntries(yearEntries, "income")), "totalMoney"),
                C(totalExpense, "totalMoney"), C(round2(sumEntries(yearEntries, "income") - totalExpense), "totalMoney"),
                C(yearEntries.length, "total"),
            ],
        ],
    };

    // —— 5. 预算与储蓄 ——
    const budgetRows: FinanceExcelRow[] = months.map(mk => {
        const budget = Number(finance.budgets?.[mk]) || 0;
        const list = yearEntries.filter(e => (e.date || "").startsWith(mk));
        const exp = sumEntries(list, "expense");
        return [
            C(mk, "label"), C(budget, "money"), C(exp, "money"),
            C(budget > 0 ? Math.round((exp / budget) * 1000) / 10 : 0, "percent"),
            C(round2(budget - exp), budget - exp >= 0 ? "money" : "totalMoney"),
        ] as FinanceExcelRow;
    });
    const budgetTotal = round2(months.reduce((s, mk) => s + (Number(finance.budgets?.[mk]) || 0), 0));
    const budgetSheet: FinanceExcelSheet = {
        name: "预算与储蓄",
        colWidths: [140, 100, 110, 100, 110, 100, 100],
        rows: [
            [C(`${y} 年度预算与储蓄`, "title")],
            [C("年度预算合计", "label"), C(budgetTotal, "totalMoney"), C("全年支出", "label"), C(totalExpense, "totalMoney")],
            [C("全年预算剩余/超支", "label"), C(round2(budgetTotal - totalExpense), budgetTotal - totalExpense >= 0 ? "totalMoney" : "totalMoney"),
                C("储蓄桶总额", "label"), C(savingsTotal, "totalMoney")],
            [C("当前净资产", "label"), C(netWorth, "totalMoney"), C("", "label"), C("", "label")],
            [],
            [C("── 月度预算执行 ──", "section")],
            [C("月份", "header"), C("月预算", "header"), C("实际支出", "header"), C("使用率 %", "header"), C("剩余/超支", "header")],
            ...budgetRows,
            [
                C("合计", "total"), C(budgetTotal, "totalMoney"), C(totalExpense, "totalMoney"),
                C(budgetTotal > 0 ? Math.round((totalExpense / budgetTotal) * 1000) / 10 : 0, "totalPercent"),
                C(round2(budgetTotal - totalExpense), "totalMoney"),
            ],
            [],
            [C("── 储蓄桶 ──", "section")],
            [
                C("名称", "header"), C("类型", "header"), C("当前余额", "header"),
                C("目标", "header"), C("达成率 %", "header"), C("本年变动", "header"), C("记录天数", "header"),
            ],
            ...buckets.map(b => {
                const bal = bucketBalance(b);
                const goal = Number(b.goal) || 0;
                return [
                    C(b.name, "label"),
                    C(b.kind === "reserve" ? "应急基金" : "自定义"),
                    C(bal, "money"),
                    C(goal, "money"),
                    C(goal > 0 ? Math.round((bal / goal) * 1000) / 10 : 0, "percent"),
                    C(bucketYearDelta(b), "money"),
                    C(Object.keys(b.log || {}).length, "int"),
                ] as FinanceExcelRow;
            }),
            [
                C("合计", "total"), C("", "total"), C(savingsTotal, "totalMoney"),
                C(round2(buckets.reduce((s, b) => s + (Number(b.goal) || 0), 0)), "totalMoney"),
                C("", "total"),
                C(round2(buckets.reduce((s, b) => s + bucketYearDelta(b), 0)), "totalMoney"),
                C("", "total"),
            ],
        ],
    };

    // —— 6. 周期模板 ——
    const recurringSheet: FinanceExcelSheet = {
        name: "周期模板",
        colWidths: [70, 100, 100, 70, 100, 200],
        rows: [
            [C("周期收支模板", "title")],
            [
                C("类型", "header"), C("分类", "header"), C("金额", "header"),
                C("频率", "header"), C("日期", "header"), C("备注", "header"),
            ],
            ...(finance.recurring || []).map(r => [
                C(r.kind === "income" ? "收入" : "支出", "label"),
                C(r.category || ""),
                C(round2(r.amount), "money"),
                C(r.freq === "weekly" ? "每周" : "每月"),
                C(recurringWhen(r)),
                C(r.note || ""),
            ] as FinanceExcelRow),
            [
                C("月均合计", "total"), C("", "total"),
                C(round2((finance.recurring || []).reduce((s, r) => s + (r.freq === "weekly" ? (Number(r.amount) || 0) * 52 / 12 : (Number(r.amount) || 0)), 0)), "totalMoney"),
                C("", "total"), C("", "total"), C("", "total"),
            ],
        ],
    };

    // —— 7. 工作计费 ——
    const workRows = months.flatMap(mk => (workFor(mk).rows || []).map(r => ({mk, r})));
    const yearWorkTotal = round2(months.reduce((s, mk) => s + (workFor(mk).total || 0), 0));
    const yearWorkDone = months.reduce((s, mk) => s + (workFor(mk).doneCount || 0), 0);
    const yearWorkExpected = round2(months.reduce((s, mk) => s + (workFor(mk).expectedOpen || 0), 0));
    const yearWorkOpen = months.reduce((s, mk) => s + (workFor(mk).openCount || 0), 0);
    const workSheet: FinanceExcelSheet = {
        name: "工作计费",
        colWidths: [100, 220, 80, 100, 90, 110],
        rows: [
            [C(`${y} 年度工作计费收入`, "title")],
            [C("全年已完成收入", "label"), C(yearWorkTotal, "totalMoney"), C("已完成任务", "label"), C(yearWorkDone, "int")],
            [C("全年待完成预计", "label"), C(yearWorkExpected, "money"), C("待完成任务", "label"), C(yearWorkOpen, "int")],
            [],
            [
                C("月份", "header"), C("完成日期", "header"), C("任务", "header"),
                C("计费方式", "header"), C("单价", "header"), C("有效小时", "header"), C("金额", "header"),
            ],
            ...workRows.map(({mk, r}) => [
                C(mk, "label"),
                C(r.date, "label"),
                C(r.title),
                C(r.paymentType === "day" ? "按天" : "按小时"),
                C(r.rate, "money"),
                C(round2(r.hours), "money"),
                C(r.amount, "money"),
            ] as FinanceExcelRow),
            ...(workRows.length ? [] : [[C("年度暂无已完成的工作计费任务；可在任务编辑里勾选「工作计费」并设置时薪/日薪。", "note")]]),
            [
                C("合计", "total"), C("", "total"), C("", "total"),
                C("", "total"), C("", "total"), C("", "total"), C(yearWorkTotal, "totalMoney"),
            ],
        ],
    };

    return buildFinanceWorkbookXml([overview, entriesSheet, categorySheet, dailySheet, budgetSheet, recurringSheet, workSheet]);
}

export function financeWorkbookFileName(monthKey: string): string {
    return `finance-${monthKey}.xls`;
}

export function financeYearWorkbookFileName(year: number | string): string {
    return `finance-${year}.xls`;
}

// ==== 记账 CSV 导入导出（参考仓库 life ledgerCsv.ts / ledger importCsv 按功能并入） ====
// 列固定为 日期 / 收支 / 分类 / 金额 / 备注；导出带中文表头（全量备份）。
// 导入兼容：中文或英文表头、无表头、UTF-8 BOM、Excel CRLF/引号/单元格内换行、
// 中英文收支写法（收入/支出、income/expense、+/-）、货币符号与千分位、YYYY/M/D 日期。

export const FINANCE_CSV_HEADER = ["日期", "收支", "分类", "金额", "备注"] as const;

function csvQuoteCell(value: unknown): string {
    const text = String(value ?? "");
    if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
}

/** 全部流水 → CSV 文本（按日期、创建时间排序，带中文表头，不含 BOM；调用方按需加 BOM）。 */
export function entriesToFinanceCsv(entries: FinanceEntry[]): string {
    const sorted = [...entries].sort((a, b) =>
        a.date.localeCompare(b.date) || (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id));
    const rows: string[][] = [[...FINANCE_CSV_HEADER]];
    for (const e of sorted) {
        rows.push([
            e.date,
            e.kind === "income" ? "收入" : "支出",
            e.category,
            String(e.amount),
            e.note ?? "",
        ]);
    }
    return rows.map((cells) => cells.map(csvQuoteCell).join(",")).join("\r\n") + "\r\n";
}

export interface FinanceCsvParseResult {
    entries: Array<{date: string; kind: FinanceKind; category: string; amount: number; note: string}>;
    /** 跳过的行：起始行号 + 原因 */
    skipped: Array<{line: number; reason: string}>;
}

interface CsvRow {
    cells: string[];
    line: number;
}

/** 按 RFC 4180 风格切分整段 CSV，支持引号内逗号/换行与 "" 转义；返回每行起始行号。 */
export function parseCsvText(text: string): CsvRow[] {
    const src = String(text || "").replace(/^\uFEFF/, "");
    const rows: CsvRow[] = [];
    let cells: string[] = [];
    let cell = "";
    let inQuotes = false;
    let line = 1;
    let rowLine = 1;
    let rowHasContent = false;
    const pushRow = () => {
        cells.push(cell);
        cell = "";
        if (rowHasContent || cells.some((c) => c.trim().length > 0)) {
            rows.push({cells, line: rowLine});
        }
        cells = [];
        rowHasContent = false;
    };
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (inQuotes) {
            if (ch === '"') {
                if (src[i + 1] === '"') {
                    cell += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                if (ch === "\n") line++;
                cell += ch;
            }
            continue;
        }
        if (ch === '"') {
            inQuotes = true;
            rowHasContent = true;
        } else if (ch === ",") {
            cells.push(cell);
            cell = "";
            rowHasContent = true;
        } else if (ch === "\r") {
            if (src[i + 1] === "\n") i++;
            pushRow();
            line++;
            rowLine = line;
        } else if (ch === "\n") {
            pushRow();
            line++;
            rowLine = line;
        } else {
            cell += ch;
            if (!/\s/.test(ch)) rowHasContent = true;
        }
    }
    if (cell.length > 0 || cells.length > 0 || rowHasContent) pushRow();
    return rows.map((r) => ({cells: r.cells.map((c) => c.trim()), line: r.line}));
}

function normalizeFinanceCsvDate(raw: string): string | null {
    const s = String(raw || "").trim();
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s|T|$)/.exec(s);
    if (!m) {
        m = /^(\d{4})年(\d{1,2})月(\d{1,2})日?$/.exec(s);
    }
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const CSV_KIND_IN = /^(in|income|收入|收|入账|\+)$/i;
const CSV_KIND_OUT = /^(out|expense|支出|支|出账|消费|-)$/i;

export function parseFinanceCsvAmount(raw: string): number | null {
    const cleaned = String(raw || "")
        .trim()
        .replace(/[¥￥$€£,\s]/g, "")
        .replace(/(元|块)$/, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return null;
    return Math.round(Math.abs(n) * 100) / 100;
}

/** 解析记账 CSV 文本为待入账流水；异常行进入 skipped（带行号与原因）。 */
export function parseFinanceCsv(text: string): FinanceCsvParseResult {
    const rows = parseCsvText(text);
    const entries: FinanceCsvParseResult["entries"] = [];
    const skipped: FinanceCsvParseResult["skipped"] = [];
    if (!rows.length) return {entries, skipped};

    let dateIdx = 0;
    let kindIdx = 1;
    let categoryIdx = 2;
    let amountIdx = 3;
    let noteIdx = 4;
    let startRow = 0;
    const head = rows[0].cells.map((c) => c.trim().toLowerCase());
    const hasHeader = head.some((c) => /^(日期|date|时间)$/.test(c)) && head.some((c) => /^(金额|amount)$/.test(c));
    if (hasHeader) {
        const find = (...names: string[]) => head.findIndex((c) => names.includes(c));
        dateIdx = find("日期", "date", "时间");
        kindIdx = find("收支", "类型", "type", "kind");
        categoryIdx = find("分类", "category");
        amountIdx = find("金额", "amount");
        noteIdx = find("备注", "note", "说明", "memo");
        startRow = 1;
    }
    const maxIdx = Math.max(dateIdx, kindIdx, categoryIdx, amountIdx, noteIdx);

    for (let i = startRow; i < rows.length; i++) {
        const row = rows[i];
        const cells = row.cells;
        if (cells.length <= maxIdx) {
            skipped.push({line: row.line, reason: `列数不足 ${maxIdx + 1}`});
            continue;
        }
        const dateRaw = cells[dateIdx] ?? "";
        const kindRaw = (cells[kindIdx] ?? "").trim();
        const categoryRaw = cells[categoryIdx] ?? "";
        const amountRaw = cells[amountIdx] ?? "";
        const noteRaw = cells[noteIdx] ?? "";

        const date = normalizeFinanceCsvDate(dateRaw);
        if (!date) {
            skipped.push({line: row.line, reason: `日期格式不对：${dateRaw}`});
            continue;
        }
        const kind: FinanceKind | null = CSV_KIND_IN.test(kindRaw) ? "income" : CSV_KIND_OUT.test(kindRaw) ? "expense" : null;
        if (!kind) {
            skipped.push({line: row.line, reason: `收支只能写 收入/支出 或 income/expense：${kindRaw}`});
            continue;
        }
        const amount = parseFinanceCsvAmount(amountRaw);
        if (amount === null) {
            skipped.push({line: row.line, reason: `金额不是数字：${amountRaw}`});
            continue;
        }
        if (amount <= 0) {
            skipped.push({line: row.line, reason: `金额必须大于 0：${amountRaw}`});
            continue;
        }
        entries.push({
            date,
            kind,
            category: categoryRaw.trim().slice(0, 30) || "其他",
            amount,
            note: noteRaw.slice(0, 200),
        });
    }
    return {entries, skipped};
}