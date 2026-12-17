// 「营养」视图：Momentum Nutrition 按功能并入规划器。
// 固定四餐餐单、添加食物（支持 Open Food Facts 搜索）、记到当天、热量/蛋白/碳水/饮水目标、7 日趋势。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addMealLog,
    addMealPlanItem,
    addNutritionWater,
    deleteMealLog,
    deleteMealPlanItem,
    getNutrition,
    setNutritionTargets,
} from "../store";
import {addDays, todayKey} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {MealItem} from "../types";
import {barChartSVG, donutChartSVG, donutLegendHTML, ringProgressSVG} from "../../utils/charts";
import {FoodSearchResult, searchFoods} from "../../utils/food-search";

let nutDate = todayKey();
let nutMonth = todayKey().slice(0, 7);
let nutMeal = "breakfast";

function shiftMonth(monthKey: string, delta: number): string {
    const [y, m] = monthKey.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function dayTotals(nutrition: ReturnType<typeof getNutrition>, date: string): {cal: number; protein: number; carbs: number} {
    let cal = 0, protein = 0, carbs = 0;
    for (const log of nutrition.logs) {
        if (log.date !== date) continue;
        for (const it of log.items) {
            cal += it.cal || 0;
            protein += it.protein || 0;
            carbs += it.carbs || 0;
        }
    }
    return {cal: Math.round(cal), protein: Math.round(protein), carbs: Math.round(carbs)};
}

function mealLabel(nutrition: ReturnType<typeof getNutrition>, id: string): {name: string; emoji: string} {
    const p = nutrition.plans.find(x => x.id === id);
    return {name: p?.name || id, emoji: p?.emoji || "🍽️"};
}

function itemSubtitle(it: MealItem): string {
    const bits: string[] = [];
    if (it.protein) bits.push(`蛋白 ${it.protein}g`);
    if (it.carbs) bits.push(`碳水 ${it.carbs}g`);
    return bits.join(" · ");
}

export function renderNutrition(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const nutrition = getNutrition();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nutDate)) nutDate = todayKey();
    if (!/^\d{4}-\d{2}$/.test(nutMonth)) nutMonth = nutDate.slice(0, 7);
    if (!nutrition.plans.some(p => p.id === nutMeal)) nutMeal = nutrition.plans[0]?.id || "breakfast";
    const today = todayKey();
    const t = nutrition.targets;
    const todayTotals = dayTotals(nutrition, today);
    const selTotals = dayTotals(nutrition, nutDate);
    const selWater = nutrition.water[nutDate] || 0;
    const selLogs = nutrition.logs.filter(l => l.date === nutDate).sort((a, b) => b.createdAt - a.createdAt);
    const mealTotals = new Map<string, number>();
    for (const log of selLogs) {
        const cal = log.items.reduce((s, it) => s + (it.cal || 0), 0);
        mealTotals.set(log.mealId, (mealTotals.get(log.mealId) || 0) + cal);
    }
    const mealColors: Record<string, string> = {breakfast: "#f08c00", lunch: "#2f9e44", dinner: "#5c7cfa", snacks: "#e64980"};
    const donutSegs = nutrition.plans
        .map(p => ({label: `${p.emoji} ${p.name}`, value: Math.round(mealTotals.get(p.id) || 0), color: mealColors[p.id] || "#868e96"}))
        .filter(s => s.value > 0);
    const calRemain = t.calories - selTotals.cal;
    const last3 = [addDays(today, -2), addDays(today, -1), today];
    const last7 = Array.from({length: 7}, (_, i) => addDays(today, i - 6));
    const trendPoints = last7.map(d => ({label: d.slice(5), value: dayTotals(nutrition, d).cal}));

    // —— 热量月历（Momentum Nutrition 热量日历按功能并入） ——
    const [ncY, ncM] = nutMonth.split("-").map(Number);
    const ncDays = new Date(ncY, ncM, 0).getDate();
    const ncFirstDow = new Date(ncY, ncM - 1, 1).getDay();
    const ncLead = (ncFirstDow + 6) % 7;
    const ncCells: string[] = [];
    for (let i = 0; i < ncLead; i++) ncCells.push(`<span class="syfe-nut__calcell is-blank"></span>`);
    let ncRecorded = 0;
    let ncOver = 0;
    for (let d = 1; d <= ncDays; d++) {
        const key = `${nutMonth}-${String(d).padStart(2, "0")}`;
        const cal = dayTotals(nutrition, key).cal;
        const has = cal > 0;
        const over = cal > t.calories;
        if (has) ncRecorded++;
        if (over) ncOver++;
        const pct = Math.min(1, cal / Math.max(1, t.calories));
        const bg = has
            ? over
                ? `background:rgba(224,49,49,${(0.2 + 0.42 * pct).toFixed(2)})`
                : `background:rgba(240,140,0,${(0.14 + 0.5 * pct).toFixed(2)})`
            : "";
        const cls = ["syfe-nut__calcell"];
        if (key === today) cls.push("is-today");
        if (key === nutDate) cls.push("is-selected");
        if (has) cls.push("has-cal");
        if (over) cls.push("is-over");
        const title = `${key}${has ? ` · ${cal} kcal${over ? "（超出目标）" : ""}` : " · 无记录"}`;
        ncCells.push(`<button type="button" class="${cls.join(" ")}" data-nut-mday="${key}" title="${title}" style="${bg}">
            <span class="syfe-nut__calday">${d}</span>${has ? `<span class="syfe-nut__calval">${cal}</span>` : ""}
        </button>`);
    }
    const calorieCalendarHTML = `<div class="syfe-nut__panel syfe-nut__calpanel">
        <div class="syfe-nut__panelhead">
            <span>热量月历 · ${ncY} 年 ${ncM} 月</span>
            <span class="syfe-nut__calnav">
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-nut-mnav="-1">‹ 上月</button>
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-nut-mnav="today">本月</button>
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-nut-mnav="1">下月 ›</button>
                <span class="syfe-pl__small">已记录 ${ncRecorded} 天${ncOver ? ` · 超标 ${ncOver} 天` : ""}</span>
            </span>
        </div>
        <div class="syfe-nut__calweek">${["一", "二", "三", "四", "五", "六", "日"].map(x => `<span>${x}</span>`).join("")}</div>
        <div class="syfe-nut__calmonth">${ncCells.join("")}</div>
        <div class="syfe-pl__small syfe-nut__calhint">颜色越深热量越高，红色表示超出目标 ${t.calories} kcal；点击日期切换到当天记录</div>
    </div>`;

    const ringCard = (label: string, value: number, max: number, unit: string, color: string, sub: string) => `
        <div class="syfe-nut__card">
            ${ringProgressSVG(value, {size: 92, thickness: 9, max: Math.max(1, max), color, label: `${Math.round(value)}`, sub: unit})}
            <div class="syfe-nut__cardmeta"><b>${label}</b><span class="syfe-pl__small">${escapeHTML(sub)}</span></div>
        </div>`;

    container.innerHTML = `<div class="syfe-nut">
        <div class="syfe-pl__toolbar syfe-nut__toolbar">
            <label class="syfe-nut__inline"><b>记录日期</b>
                <input class="b3-text-field" type="date" id="nut-date" value="${escapeHTML(nutDate)}">
            </label>
            <button class="b3-button b3-button--text syfe-pl__minibtn" data-nut-datedelta="-1">‹ 前一天</button>
            <button class="b3-button b3-button--text syfe-pl__minibtn" data-nut-datedelta="1">后一天 ›</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-nut-today>今天</button>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">${nutDate === today ? "今天" : escapeHTML(nutDate)}：${selTotals.cal} / ${t.calories} kcal${calRemain >= 0 ? ` · 剩余 ${calRemain}` : ` · 超出 ${-calRemain}`}</span>
        </div>

        <div class="syfe-nut__cards">
            ${ringCard("今日热量", todayTotals.cal, t.calories, "kcal", "#f08c00", `目标 ${t.calories} kcal`)}
            ${ringCard("蛋白质", todayTotals.protein, t.protein, "g", "#2f9e44", `目标 ${t.protein} g`)}
            ${ringCard("碳水", todayTotals.carbs, t.carbs, "g", "#5c7cfa", `目标 ${t.carbs} g`)}
            ${ringCard("饮水", nutrition.water[today] || 0, t.waterMl, "ml", "#0c8599", `目标 ${t.waterMl} ml`)}
        </div>

        <div class="syfe-nut__grid">
            <div class="syfe-nut__panel">
                <div class="syfe-nut__panelhead"><span>近 3 天热量</span></div>
                <div class="syfe-nut__rings3">
                    ${last3.map(d => {
        const tot = dayTotals(nutrition, d).cal;
        return `<button type="button" class="syfe-nut__ringbtn${d === nutDate ? " is-active" : ""}" data-nut-day="${d}" title="${d}">
                            ${ringProgressSVG(tot, {size: 86, thickness: 8, max: t.calories, color: tot > t.calories ? "#e03131" : "#f08c00", label: `${tot}`, sub: "kcal"})}
                            <span>${d === today ? "今天" : d.slice(5)}</span>
                        </button>`;
    }).join("")}
                </div>
                <div class="syfe-nut__panelhead syfe-nut__panelhead--second"><span>近 7 天热量趋势</span></div>
                ${trendPoints.some(p => p.value > 0) ? barChartSVG(trendPoints, {width: 340, height: 140, color: "#f08c00", unit: " kcal"}) : `<div class="syfe-nut__empty">还没有营养记录</div>`}
            </div>
            <div class="syfe-nut__panel">
                <div class="syfe-nut__panelhead"><span>${escapeHTML(nutDate)} 餐次占比</span></div>
                ${donutSegs.length
        ? `<div class="syfe-nut__donutwrap">${donutChartSVG(donutSegs, {size: 132, thickness: 18, centerLabel: `${selTotals.cal}`, centerSub: "kcal"})}${donutLegendHTML(donutSegs)}</div>`
        : `<div class="syfe-nut__empty">这一天还没有记录餐次</div>`}
                <div class="syfe-nut__panelhead syfe-nut__panelhead--second"><span>饮水 · ${escapeHTML(nutDate)}</span><span class="syfe-pl__small">${selWater} / ${t.waterMl} ml</span></div>
                <div class="syfe-nut__waterrow">
                    <button class="b3-button b3-button--outline" data-nut-water="250">+250 ml</button>
                    <button class="b3-button b3-button--outline" data-nut-water="500">+500 ml</button>
                    <button class="b3-button b3-button--text" data-nut-water="-250" title="撤销 250ml">-250 ml</button>
                    <span class="fn__flex-1"></span>
                    <span class="syfe-pl__small">点日期后再加饮水会记到所选日期</span>
                </div>
                <div class="syfe-nut__waterbar"><i style="width:${Math.min(100, Math.round((selWater / Math.max(1, t.waterMl)) * 100))}%"></i></div>
            </div>
        </div>

        ${calorieCalendarHTML}

        <div class="syfe-nut__panel">
            <div class="syfe-nut__panelhead"><span>每日餐单</span><span class="syfe-pl__small">点卡片选择下方餐次；勾选条目后可一键记到所选日期</span></div>
            <div class="syfe-nut__plans">
                ${nutrition.plans.map(p => {
        const total = p.items.reduce((s, it) => s + (it.cal || 0), 0);
        const active = p.id === nutMeal;
        return `<div class="syfe-nut__plan${active ? " is-active" : ""}" data-nut-meal="${escapeHTML(p.id)}">
                        <div class="syfe-nut__planhead">
                            <b>${p.emoji} ${escapeHTML(p.name)}</b>
                            <span class="syfe-pl__small">${Math.round(total)} kcal · ${p.items.length} 项</span>
                        </div>
                        <div class="syfe-nut__planitems">
                            ${p.items.length ? p.items.map((it, idx) => `<div class="syfe-nut__planitem">
                                <label class="syfe-nut__itemcheck"><input type="checkbox" class="nut-plan-check" checked> ${escapeHTML(it.name)} <span class="syfe-pl__small">${it.qty}g · ${it.cal} kcal${itemSubtitle(it) ? ` · ${escapeHTML(itemSubtitle(it))}` : ""}</span></label>
                                <button type="button" class="syfe-nut__delbtn" data-nut-del-item="${idx}" data-meal="${escapeHTML(p.id)}" title="从餐单移除">×</button>
                            </div>`).join("") : `<div class="syfe-pl__small">暂无食物，在下方添加</div>`}
                        </div>
                        <button type="button" class="b3-button b3-button--outline syfe-nut__planlog" data-nut-plan-log="${escapeHTML(p.id)}"${p.items.length ? "" : " disabled"}>记到 ${escapeHTML(nutDate)}</button>
                    </div>`;
    }).join("")}
            </div>
        </div>

        <div class="syfe-nut__panel">
            <div class="syfe-nut__panelhead"><span>添加食物</span><span class="syfe-pl__small">搜索会调用 Open Food Facts，失败可直接手动填写</span></div>
            <div class="syfe-nut__searchrow">
                <input class="b3-text-field syfe-nut__flex" id="nut-search" placeholder="搜索食物，如 banana / chicken / 燕麦（按每 100g 营养）">
                <button class="b3-button b3-button--outline" id="nut-search-btn">搜索食物</button>
            </div>
            <div class="syfe-nut__searchres" id="nut-search-res"></div>
            <div class="syfe-nut__formrow">
                <select class="b3-select" id="nut-meal" title="餐次">
                    ${nutrition.plans.map(p => `<option value="${escapeHTML(p.id)}"${p.id === nutMeal ? " selected" : ""}>${p.emoji} ${escapeHTML(p.name)}</option>`).join("")}
                </select>
                <input class="b3-text-field syfe-nut__flex" id="nut-name" placeholder="食物名称">
                <input class="b3-text-field syfe-nut__w90" id="nut-qty" type="number" min="0" step="1" value="100" placeholder="份量 g" title="份量（g）">
                <input class="b3-text-field syfe-nut__w90" id="nut-cal" type="number" min="0" step="1" placeholder="热量 kcal" title="该项总热量 kcal">
                <input class="b3-text-field syfe-nut__w90" id="nut-protein" type="number" min="0" step="0.1" placeholder="蛋白 g" title="蛋白质 g（可选）">
                <input class="b3-text-field syfe-nut__w90" id="nut-carbs" type="number" min="0" step="0.1" placeholder="碳水 g" title="碳水 g（可选）">
            </div>
            <div class="syfe-nut__formrow">
                <button class="b3-button b3-button--outline" id="nut-add-plan">加入餐单</button>
                <button class="b3-button b3-button--outline" id="nut-add-log">记到 ${escapeHTML(nutDate)}</button>
                <span class="syfe-pl__small">「加入餐单」保存到四餐计划；「记到当天」直接写入所选日期的饮食日志</span>
            </div>
        </div>

        <div class="syfe-nut__panel">
            <div class="syfe-nut__panelhead"><span>目标设置</span><span class="syfe-pl__small">每日目标，保存在 planner.json</span></div>
            <div class="syfe-nut__formrow">
                <label class="syfe-nut__inline">热量 <input class="b3-text-field syfe-nut__w90" id="nut-t-cal" type="number" min="200" value="${t.calories}"> kcal</label>
                <label class="syfe-nut__inline">蛋白 <input class="b3-text-field syfe-nut__w90" id="nut-t-protein" type="number" min="0" value="${t.protein}"> g</label>
                <label class="syfe-nut__inline">碳水 <input class="b3-text-field syfe-nut__w90" id="nut-t-carbs" type="number" min="0" value="${t.carbs}"> g</label>
                <label class="syfe-nut__inline">饮水 <input class="b3-text-field syfe-nut__w90" id="nut-t-water" type="number" min="250" step="50" value="${t.waterMl}"> ml</label>
                <button class="b3-button b3-button--outline" id="nut-targets-save">保存目标</button>
            </div>
        </div>

        <div class="syfe-nut__panel">
            <div class="syfe-nut__panelhead"><span>${escapeHTML(nutDate)} 饮食记录</span><span class="syfe-pl__small">${selLogs.length} 条 · 热量 ${selTotals.cal} kcal · 蛋白 ${selTotals.protein}g · 碳水 ${selTotals.carbs}g</span></div>
            ${selLogs.length
        ? `<div class="syfe-nut__logs">${selLogs.map(log => {
            const ml = mealLabel(nutrition, log.mealId);
            const lcal = log.items.reduce((s, it) => s + (it.cal || 0), 0);
            const lpro = log.items.reduce((s, it) => s + (it.protein || 0), 0);
            const lcarb = log.items.reduce((s, it) => s + (it.carbs || 0), 0);
            return `<div class="syfe-nut__log">
                            <div class="syfe-nut__logmain">
                                <div><b>${ml.emoji} ${escapeHTML(ml.name)}</b><span class="syfe-pl__small"> · ${Math.round(lcal)} kcal${lpro ? ` · 蛋白 ${Math.round(lpro)}g` : ""}${lcarb ? ` · 碳水 ${Math.round(lcarb)}g` : ""}</span></div>
                                <div class="syfe-nut__logitems">${log.items.map(it => `${escapeHTML(it.name)} ${it.qty}g (${it.cal} kcal)`).join(" · ")}</div>
                            </div>
                            <button type="button" class="syfe-pl__cardact syfe-pl__danger" data-nut-del-log="${escapeHTML(log.id)}" title="删除这条记录">🗑</button>
                        </div>`;
        }).join("")}</div>`
        : emptyState("这一天还没有饮食记录", "在上方填写食物后点「记到当天」，或从餐单勾选条目一键记录")}
        </div>
    </div>`;

    bindNutritionEvents(ctx);
}

function readMealItemFromForm(ctx: ViewCtx): MealItem | null {
    const q = (sel: string) => ctx.container.querySelector(sel) as HTMLInputElement | null;
    const name = q("#nut-name")?.value.trim() || "";
    if (!name) {
        showMessage("请输入食物名称", 2000, "error");
        return null;
    }
    const qty = Math.max(0, Math.round(Number(q("#nut-qty")?.value) || 0));
    const cal = Math.max(0, Math.round(Number(q("#nut-cal")?.value) || 0));
    const protein = Math.max(0, Number(q("#nut-protein")?.value) || 0);
    const carbs = Math.max(0, Number(q("#nut-carbs")?.value) || 0);
    const item: MealItem = {name, qty, cal};
    if (protein > 0) item.protein = Math.round(protein * 10) / 10;
    if (carbs > 0) item.carbs = Math.round(carbs * 10) / 10;
    return item;
}

function bindNutritionEvents(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
    const refresh = () => renderNutrition(ctx);

    q("#nut-date")?.addEventListener("change", (ev) => {
        const v = (ev.target as HTMLInputElement).value;
        if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
            nutDate = v;
            nutMonth = v.slice(0, 7);
            refresh();
        }
    });
    container.querySelectorAll("[data-nut-datedelta]").forEach(btn => {
        btn.addEventListener("click", () => {
            nutDate = addDays(nutDate, Number((btn as HTMLElement).dataset.nutDatedelta) || 0);
            nutMonth = nutDate.slice(0, 7);
            refresh();
        });
    });
    q("[data-nut-today]")?.addEventListener("click", () => {
        nutDate = todayKey();
        nutMonth = nutDate.slice(0, 7);
        refresh();
    });
    container.querySelectorAll("[data-nut-day]").forEach(btn => {
        btn.addEventListener("click", () => {
            const d = (btn as HTMLElement).dataset.nutDay;
            if (d) {
                nutDate = d;
                nutMonth = d.slice(0, 7);
                refresh();
            }
        });
    });
    container.querySelectorAll("[data-nut-mnav]").forEach(btn => {
        btn.addEventListener("click", () => {
            const delta = (btn as HTMLElement).dataset.nutMnav || "";
            nutMonth = delta === "today" ? todayKey().slice(0, 7) : shiftMonth(nutMonth, Number(delta) || 0);
            refresh();
        });
    });
    container.querySelector(".syfe-nut__calmonth")?.addEventListener("click", (ev) => {
        const cell = (ev.target as HTMLElement).closest("[data-nut-mday]") as HTMLElement | null;
        if (!cell?.dataset.nutMday) return;
        nutDate = cell.dataset.nutMday;
        nutMonth = nutDate.slice(0, 7);
        refresh();
    });

    q("#nut-meal")?.addEventListener("change", (ev) => {
        nutMeal = (ev.target as HTMLSelectElement).value || nutMeal;
        container.querySelectorAll(".syfe-nut__plan").forEach(el => {
            el.classList.toggle("is-active", (el as HTMLElement).dataset.nutMeal === nutMeal);
        });
    });

    container.querySelector(".syfe-nut__plans")?.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const del = target.closest("[data-nut-del-item]") as HTMLElement | null;
        if (del) {
            ev.stopPropagation();
            const mealId = del.dataset.meal || "";
            const idx = Number(del.dataset.nutDelItem);
            if (mealId && Number.isFinite(idx)) deleteMealPlanItem(plugin, mealId, idx);
            refresh();
            return;
        }
        const logBtn = target.closest("[data-nut-plan-log]") as HTMLButtonElement | null;
        if (logBtn) {
            ev.stopPropagation();
            const mealId = logBtn.dataset.nutPlanLog || "";
            const card = logBtn.closest(".syfe-nut__plan") as HTMLElement | null;
            if (!card) return;
            if (logBtn.disabled) return;
            const items: MealItem[] = [];
            const plan = getNutrition().plans.find(p => p.id === mealId);
            card.querySelectorAll(".syfe-nut__planitem").forEach((row, idx) => {
                const cb = row.querySelector("input[type=checkbox]") as HTMLInputElement | null;
                if (!cb || cb.checked) {
                    const src = plan?.items[idx];
                    if (src) items.push({...src});
                }
            });
            if (!items.length) {
                showMessage("请至少勾选一项食物", 2000, "error");
                return;
            }
            const log = addMealLog(plugin, {date: nutDate, mealId, items});
            if (log) showMessage(`已把「${mealLabel(getNutrition(), mealId).name}」记到 ${nutDate}`, 2000, "info");
            refresh();
            return;
        }
        const card = target.closest("[data-nut-meal]") as HTMLElement | null;
        if (card?.dataset.nutMeal) {
            nutMeal = card.dataset.nutMeal;
            const sel = q("#nut-meal") as HTMLSelectElement | null;
            if (sel) sel.value = nutMeal;
            container.querySelectorAll(".syfe-nut__plan").forEach(el => {
                el.classList.toggle("is-active", (el as HTMLElement).dataset.nutMeal === nutMeal);
            });
        }
    });

    const searchBtn = q("#nut-search-btn");
    const searchInput = q("#nut-search") as HTMLInputElement | null;
    const searchRes = q("#nut-search-res");
    const doSearch = async () => {
        if (!searchRes) return;
        const query = searchInput?.value.trim() || "";
        if (!query) {
            showMessage("请输入要搜索的食物", 1800, "error");
            return;
        }
        searchRes.innerHTML = `<div class="syfe-pl__small">搜索中…</div>`;
        try {
            const results = await searchFoods(query);
            if (!results.length) {
                searchRes.innerHTML = `<div class="syfe-pl__small">没有搜到结果，可在下方手动填写营养数据</div>`;
                return;
            }
            searchRes.innerHTML = results.map((r, i) => `<button type="button" class="syfe-nut__searchitem" data-food-idx="${i}">
                <b>${escapeHTML(r.name)}</b>${r.brand ? `<span class="syfe-pl__small"> ${escapeHTML(r.brand)}</span>` : ""}
                <span class="syfe-pl__small"> · 每100g：${r.cal100} kcal · 蛋白 ${r.protein100}g · 碳水 ${r.carbs100}g</span>
            </button>`).join("");
            searchRes.querySelectorAll("[data-food-idx]").forEach(btn => {
                btn.addEventListener("click", () => {
                    const r: FoodSearchResult | undefined = results[Number((btn as HTMLElement).dataset.foodIdx)];
                    if (!r) return;
                    (q("#nut-name") as HTMLInputElement).value = r.name;
                    (q("#nut-qty") as HTMLInputElement).value = "100";
                    (q("#nut-cal") as HTMLInputElement).value = String(r.cal100);
                    (q("#nut-protein") as HTMLInputElement).value = String(r.protein100 || "");
                    (q("#nut-carbs") as HTMLInputElement).value = String(r.carbs100 || "");
                    showMessage("已填入每 100g 数据，可修改份量后加入餐单或记到当天", 2200, "info");
                });
            });
        } catch (e) {
            searchRes.innerHTML = `<div class="syfe-pl__small">搜索失败（可能网络不可用或接口限流），请直接在下方手动填写食物名称与热量。</div>`;
        }
    };
    searchBtn?.addEventListener("click", () => { void doSearch(); });
    searchInput?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            void doSearch();
        }
    });

    q("#nut-add-plan")?.addEventListener("click", () => {
        const item = readMealItemFromForm(ctx);
        if (!item) return;
        const mealId = (q("#nut-meal") as HTMLSelectElement | null)?.value || nutMeal;
        if (addMealPlanItem(plugin, mealId, item)) {
            showMessage(`已加入「${mealLabel(getNutrition(), mealId).name}」餐单`, 2000, "info");
            refresh();
        } else {
            showMessage("加入餐单失败", 2000, "error");
        }
    });

    q("#nut-add-log")?.addEventListener("click", () => {
        const item = readMealItemFromForm(ctx);
        if (!item) return;
        const mealId = (q("#nut-meal") as HTMLSelectElement | null)?.value || nutMeal;
        const log = addMealLog(plugin, {date: nutDate, mealId, items: [item]});
        if (log) {
            showMessage(`已记到 ${nutDate} ${mealLabel(getNutrition(), mealId).name}`, 2000, "info");
            refresh();
        } else {
            showMessage("记录失败", 2000, "error");
        }
    });

    container.querySelectorAll("[data-nut-water]").forEach(btn => {
        btn.addEventListener("click", () => {
            addNutritionWater(plugin, nutDate, Number((btn as HTMLElement).dataset.nutWater) || 0);
            refresh();
        });
    });

    q("#nut-targets-save")?.addEventListener("click", () => {
        setNutritionTargets(plugin, {
            calories: Number((q("#nut-t-cal") as HTMLInputElement | null)?.value) || 2000,
            protein: Number((q("#nut-t-protein") as HTMLInputElement | null)?.value) || 0,
            carbs: Number((q("#nut-t-carbs") as HTMLInputElement | null)?.value) || 0,
            waterMl: Number((q("#nut-t-water") as HTMLInputElement | null)?.value) || 2000,
        });
        showMessage("目标已更新", 1800, "info");
        refresh();
    });

    container.querySelector(".syfe-nut__logs")?.addEventListener("click", (ev) => {
        const del = (ev.target as HTMLElement).closest("[data-nut-del-log]") as HTMLElement | null;
        if (!del) return;
        const id = del.dataset.nutDelLog || "";
        if (!id) return;
        deleteMealLog(plugin, id);
        refresh();
    });
}