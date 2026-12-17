// 「财务」视图：Momentum Finances 按功能并入规划器。
// 收支流水分录、月度汇总、预算进度、支出分类环图、近 6 个月收入/支出趋势、明细删除、CSV 导出与月报复制。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addFinanceEntry,
    deleteFinanceEntry,
    getFinance,
    setFinanceBudget,
} from "../store";
import {addMonths, formatCNFull, todayKey, yearMonthOf} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {FinanceEntry, FinanceKind} from "../types";
import {
    donutChartSVG,
    donutLegendHTML,
    lineChartSVG,
    ringProgressSVG,
} from "../../utils/charts";

let currentMonth = yearMonthOf(todayKey());
let currentKind: FinanceKind = "expense";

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
    const income = monthEntries.filter(e => e.kind === "income").reduce((s, e) => s + e.amount, 0);
    const expense = monthEntries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0);
    const balance = income - expense;
    const budget = finance.budgets[currentMonth] || 0;
    const budgetRatio = budget > 0 ? expense / budget : 0;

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
    const monthIncome = trendMonths.map(m => finance.entries.filter(e => e.kind === "income" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0));
    const monthExpense = trendMonths.map(m => finance.entries.filter(e => e.kind === "expense" && e.date.startsWith(m)).reduce((s, e) => s + e.amount, 0));
    const labels = trendMonths.map(m => `${Number(m.slice(5))}月`);

    const cats = categoriesOf(currentKind);
    const defaultCat = cats[0].name;

    container.innerHTML = `<div class="syfe-fin">
        <div class="syfe-pl__toolbar syfe-fin__toolbar">
            <button class="b3-button b3-button--text syfe-fin__navbtn" data-fin-nav="-1" title="上个月">‹</button>
            <b class="syfe-fin__monthlabel">${escapeHTML(monthTitle(currentMonth))}</b>
            <button class="b3-button b3-button--text syfe-fin__navbtn" data-fin-nav="1" title="下个月">›</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-today>本月</button>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">今天 ${escapeHTML(formatCNFull(today))}</span>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-export>导出 CSV</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fin-copy>复制月报</button>
        </div>

        <div class="syfe-fin__cards">
            <div class="syfe-fin__card is-income">
                <span class="syfe-fin__cardlabel">本月收入</span>
                <b class="syfe-fin__cardval">+${escapeHTML(fmtMoney(income))}</b>
                <span class="syfe-fin__cardsub">${monthEntries.filter(e => e.kind === "income").length} 笔进账</span>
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

    // 复制月报
    q("[data-fin-copy]")?.addEventListener("click", () => {
        const finance = getFinance();
        const entries = finance.entries.filter(e => e.date.startsWith(currentMonth));
        const income = entries.filter(e => e.kind === "income").reduce((s, e) => s + e.amount, 0);
        const expense = entries.filter(e => e.kind === "expense").reduce((s, e) => s + e.amount, 0);
        const budget = finance.budgets[currentMonth] || 0;
        const byCat = new Map<string, number>();
        for (const e of entries) {
            if (e.kind === "expense") byCat.set(e.category, (byCat.get(e.category) || 0) + e.amount);
        }
        const lines = [
            `# ${monthTitle(currentMonth)} 财务月报`,
            "",
            `- 收入：${fmtMoney(income)}`,
            `- 支出：${fmtMoney(expense)}`,
            `- 结余：${fmtMoney(income - expense)}`,
            budget > 0 ? `- 预算：${fmtMoney(budget)}（${Math.round((expense / budget) * 100)}%）` : "",
            "",
            "## 支出分类",
            ...[...byCat.entries()].sort((a, b) => b[1] - a[1]).map(([name, value]) => `- ${name}：${fmtMoney(value)}`),
        ].filter(Boolean);
        void navigator.clipboard.writeText(lines.join("\n"))
            .then(() => showMessage("已复制本月财务月报（Markdown）", 1800, "info"))
            .catch(() => showMessage("复制失败", 2200, "error"));
    });
}