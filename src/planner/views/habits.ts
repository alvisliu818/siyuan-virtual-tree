// 「习惯」视图:卡片式管理 + 热力图 + 连续记录。
//
// 交互决定:
// - 归档而不是删除:习惯一旦有了历史打卡,删掉就是把数据一起埋了;归档只是从日常面板隐藏。
// - 排序调整用「上移/下移」按钮而不是拖拽:侧栏/面板里拖拽需要额外的全套处理(占位计算、
//   自动滚屏),收益不抵复杂度,按钮在几十个习惯的量级够用。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    deleteHabit,
    getHabits,
    getData,
    getFitness,
    getNutrition,
    getSettings,
    getStudies,
    getTasks,
    reorderHabit,
    setCheckin,
    setHabitSkip,
    updateHabit,
    type IPlannerPlugin,
} from "../store";
import {
    habitBestStreak,
    habitCompletionRate,
    habitHeatmap,
    habitMilestoneCrossed,
    habitNextMilestone,
    habitPeriod,
    habitRelapseCount,
    habitStreak,
    habitTotalCheckins,
    habitWeekDoneCount,
    habitWeekMet,
    habitWeekStartKey,
    habitWeekTarget,
    habitWeeklyTarget,
    isHabitDoneOn,
    isHabitSatisfiedOn,
    isHabitScheduled,
    isHabitSkipped,
    isQuitHabit,
    HeatCell,
} from "../stats";
import {openHabitDialog} from "../dialogs";
import {addDays, addMonths, dateKey, monthEnd, todayKey} from "../dates";
import {escapeHTML, emptyState, ringHTML} from "../ui-common";
import {Habit} from "../types";
import {lineChartSVG, ringProgressSVG} from "../../utils/charts";

/** 每周 N 次习惯本周已达标后，不再允许额外补卡（已打卡日仍可撤销）。 */
function allowWeeklyExtra(habit: Habit, day: string): boolean {
    if (habitPeriod(habit) !== "week") return true;
    if (!habitWeekMet(habit, day)) return true;
    if (isHabitDoneOn(habit.id, day)) return true;
    showMessage(`「${habit.name}」本周 ${habitWeeklyTarget(habit)} 次目标已完成`);
    return false;
}

/** 统一变更入口：保存 + 里程碑 / 全部完成提示 + 重绘由调用方负责。 */
function runHabitMutation(plugin: IPlannerPlugin, habit: Habit, fn: () => void, extraToast?: string): void {
    const today = todayKey();
    const period = habitPeriod(habit);
    const beforeStreak = habitStreak(habit, today);
    const beforeAll = allDueHabitsDone(today);
    fn();
    const afterStreak = habitStreak(habit, today);
    if (extraToast) showMessage(extraToast);
    const milestone = habitMilestoneCrossed(beforeStreak, afterStreak, period);
    if (milestone) {
        showMessage(`🔥「${habit.name}」连续 ${milestone} ${period === "week" ? "周" : "天"}了`);
    }
    if (!beforeAll && allDueHabitsDone(today)) {
        showMessage("🎉 今天的习惯全部完成");
    }
}

function allDueHabitsDone(today: string): boolean {
    const due = getHabits(false).filter(h => !h.archived && isHabitScheduled(h, today));
    return due.length > 0 && due.every(h => isHabitSatisfiedOn(h, today));
}

export function renderHabits(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    container.innerHTML = "";
    const rawViewMode = container.dataset.view;
    const viewMode: "cards" | "month" | "analysis" =
        rawViewMode === "month" ? "month" : rawViewMode === "analysis" ? "analysis" : "cards";
    const monthKey = /^\d{4}-\d{2}$/.test(container.dataset.month || "") ? container.dataset.month! : todayKey().slice(0, 7);

    const toolbar = document.createElement("div");
    toolbar.className = "syfe-pl__toolbar";
    const addBtn = document.createElement("button");
    addBtn.className = "b3-button b3-button--text";
    addBtn.textContent = "+ 新建习惯";
    addBtn.addEventListener("click", () => openHabitDialog(plugin, undefined, () => renderHabits(ctx)));
    toolbar.appendChild(addBtn);
    const modeWrap = document.createElement("div");
    modeWrap.className = "syfe-habits__modes";
    const modeDefs: Array<{id: "cards" | "month" | "analysis"; label: string; title: string}> = [
        {id: "cards", label: "卡片视图", title: "习惯卡片 + 热力图"},
        {id: "month", label: "月历视图", title: "按月查看并补卡"},
        {id: "analysis", label: "分析视图", title: "一致性环图 / 点阵 / 周柱 / 滚动趋势（含健身/饮食/任务/学习系统习惯）"},
    ];
    for (const m of modeDefs) {
        const b = document.createElement("button");
        b.className = `b3-button b3-button--text${viewMode === m.id ? " is-active" : ""}`;
        b.textContent = m.label;
        b.title = m.title;
        b.addEventListener("click", () => {
            container.dataset.view = m.id;
            renderHabits(ctx);
        });
        modeWrap.appendChild(b);
    }
    toolbar.appendChild(modeWrap);
    const showArchived = document.createElement("label");
    showArchived.className = "syfe-pl__switch";
    const cb = document.createElement("input") as HTMLInputElement;
    cb.type = "checkbox";
    cb.className = "b3-switch";
    cb.checked = !!container.dataset.showArchived;
    cb.addEventListener("change", () => {
        container.dataset.showArchived = cb.checked ? "1" : "";
        renderHabits(ctx);
    });
    showArchived.appendChild(cb);
    showArchived.appendChild(document.createTextNode("显示已归档"));
    toolbar.appendChild(showArchived);
    container.appendChild(toolbar);

    const all = getHabits(true);
    const archived = all.filter(h => h.archived);
    const active = all.filter(h => !h.archived);
    const list = cb.checked ? all : active;

    if (list.length === 0 && viewMode !== "analysis") {
        // 不能用 innerHTML += —— 会把容器(含已绑监听的工具栏按钮)整体重新解析,按钮变死
        container.insertAdjacentHTML("beforeend", emptyState(
            "还没有习惯",
            "习惯是每天/每周重复的事;打卡记录会累积成连续天数",
        ));
        return;
    }
    if (viewMode === "analysis") {
        renderHabitAnalytics(container, ctx, monthKey, cb.checked ? all : active);
        return;
    }
    if (archived.length && !cb.checked) {
        const tip = document.createElement("div");
        tip.className = "syfe-pl__hintline";
        tip.textContent = `另有 ${archived.length} 个已归档习惯,勾选「显示已归档」可查看`;
        container.appendChild(tip);
    }

    if (viewMode === "month") {
        const wrap = document.createElement("div");
        wrap.className = "syfe-pl__monthwrap";
        wrap.innerHTML = `<div class="syfe-pl__monthnav">
            <button class="b3-button b3-button--text" data-month-nav="-1">‹ 上月</button>
            <b>${escapeHTML(monthKey)}</b>
            <button class="b3-button b3-button--text" data-month-nav="today">本月</button>
            <button class="b3-button b3-button--text" data-month-nav="1">下月 ›</button>
        </div>` + list.map(h => habitMonthHTML(h, monthKey)).join("");
        container.appendChild(wrap);
        wrap.addEventListener("click", ev => {
            const target = ev.target as HTMLElement;
            const nav = target.closest("[data-month-nav]") as HTMLElement | null;
            if (nav) {
                const delta = nav.dataset.monthNav || "";
                container.dataset.month = delta === "today"
                    ? todayKey().slice(0, 7)
                    : addMonths(monthKey + "-01", Number(delta)).slice(0, 7);
                renderHabits(ctx);
                return;
            }
            const cell = target.closest("[data-month-day]") as HTMLElement | null;
            const host = target.closest("[data-month-habit]") as HTMLElement | null;
            const id = host?.dataset.monthHabit;
            if (!cell || !id || !cell.classList.contains("is-clickable")) return;
            const day = cell.dataset.monthDay!;
            const habit = getHabits(true).find(h => h.id === id);
            if (!habit) return;
            if (cell.dataset.skip === "1") {
                runHabitMutation(plugin, habit, () => setHabitSkip(plugin, id, day, false), "已取消跳过");
                renderHabits(ctx);
                return;
            }
            const cur = getData().checkins[id]?.[day]?.count || 0;
            if (!allowWeeklyExtra(habit, day)) return;
            runHabitMutation(plugin, habit, () => setCheckin(plugin, id, day, cur >= habit.target ? 0 : habit.target));
            renderHabits(ctx);
        });
        return;
    }

    const grid = document.createElement("div");
    grid.className = "syfe-pl__habitgrid";
    grid.innerHTML = list.map(h => habitCardHTML(h, list)).join("");
    container.appendChild(grid);

    grid.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const host = target.closest("[data-habit]") as HTMLElement | null;
        const id = host?.dataset.habit;
        if (!id) return;
        const habit = getHabits(true).find(h => h.id === id);
        if (!habit) return;
        const act = target.dataset.act;
        const idx = list.findIndex(h => h.id === id);
        if (act === "edit") {
            openHabitDialog(plugin, habit, () => renderHabits(ctx));
        } else if (act === "archive") {
            updateHabit(plugin, id, {archived: !habit.archived});
            showMessage(habit.archived ? "已取消归档" : "已归档");
            renderHabits(ctx);
        } else if (act === "delete") {
            deleteHabit(plugin, id);
            renderHabits(ctx);
        } else if (act === "up") {
            reorderHabit(plugin, id, idx - 1);
            renderHabits(ctx);
        } else if (act === "down") {
            reorderHabit(plugin, id, idx + 1);
            renderHabits(ctx);
        } else if (act === "heat") {
            // 展开/收起热力图:DOM 里翻转 class,CSS 用 max-height 过渡
            host.classList.toggle("is-heat-open");
        } else if (act === "today") {
            // 日历格点击 = 补卡/撤销/取消跳过。只给过去 60 天开这个口子,未来日期不许提前打卡
            const day = target.dataset.day!;
            if (target.dataset.skip === "1" || isHabitSkipped(habit, day)) {
                if (target.dataset.skip === "1") {
                    runHabitMutation(plugin, habit, () => setHabitSkip(plugin, id, day, false), "已取消跳过");
                    renderHabits(ctx);
                    return;
                }
                runHabitMutation(plugin, habit, () => setHabitSkip(plugin, id, day, false));
            }
            if (!allowWeeklyExtra(habit, day)) return;
            const cur = getData().checkins[id]?.[day]?.count || 0;
            runHabitMutation(plugin, habit, () => setCheckin(plugin, id, day, cur >= habit.target ? 0 : habit.target));
            renderHabits(ctx);
        } else if (act === "skip") {
            const day = target.dataset.day || todayKey();
            const skipped = isHabitSkipped(habit, day);
            if (!skipped && habitPeriod(habit) === "week" && habitWeekMet(habit, day) && !isHabitDoneOn(id, day)) {
                showMessage(`「${habit.name}」本周目标已完成，无需跳过`);
                return;
            }
            if (!skipped && day === todayKey() && !isQuitHabit(habit)) {
                const count = getData().checkins[id]?.[day]?.count || 0;
                if (count >= habit.target) {
                    showMessage("今天已达标，无需跳过");
                    return;
                }
            }
            runHabitMutation(plugin, habit, () => setHabitSkip(plugin, id, day, !skipped), skipped ? "已取消跳过" : "今日已跳过，连续记录不会中断");
            renderHabits(ctx);
        }
    });
}

function habitMonthHTML(habit: Habit, monthKey: string): string {
    const ws = getSettings().weekStart;
    const labels = ws === 1 ? ["一", "二", "三", "四", "五", "六", "日"] : ["日", "一", "二", "三", "四", "五", "六"];
    const startKey = `${monthKey}-01`;
    const days = Number(monthEnd(startKey).slice(8, 10));
    const firstWeekday = new Date(Number(monthKey.slice(0, 4)), Number(monthKey.slice(5, 7)) - 1, 1).getDay();
    const offset = (firstWeekday - ws + 7) % 7;
    const today = todayKey();
    const cells: string[] = [];
    for (let i = 0; i < offset; i++) cells.push(`<span class="syfe-pl__mday is-blank"></span>`);
    let scheduledCount = 0;
    let doneCount = 0;
    for (let d = 1; d <= days; d++) {
        const key = `${monthKey}-${String(d).padStart(2, "0")}`;
        const count = getData().checkins[habit.id]?.[key]?.count || 0;
        const skipped = isHabitSkipped(habit, key);
        const scheduled = isHabitScheduled(habit, key);
        const quit = isQuitHabit(habit);
        const future = key > today;
        const done = skipped ? false : quit ? scheduled && count === 0 : count >= habit.target;
        if (scheduled && !future) {
            scheduledCount++;
            if (done) doneCount++;
        }
        const canCheck = scheduled && !future && !habit.archived;
        const canUnskip = skipped && !future && !habit.archived;
        const cls = skipped ? "is-skipped" : !scheduled ? "is-off" : future ? "is-future" : done ? "is-done" : count > 0 ? "is-part" : "is-todo";
        const title = future
            ? `${key} · 未来`
            : skipped
                ? `${key} 已跳过（不断签）${canUnskip ? " · 点击取消跳过" : ""}`
                : quit
                    ? `${key} ${count > 0 ? "已破戒" : "无破戒"}${canCheck ? " · 点击记录/撤销破戒" : ""}`
                    : `${key} ${count}/${habit.target}${scheduled ? "" : "（不排班）"}${canCheck ? " · 点击打卡/撤销" : ""}`;
        cells.push(`<span class="syfe-pl__mday syfe-pl__mday--${cls}${(canCheck || canUnskip) ? " is-clickable" : ""}" data-month-day="${escapeHTML(key)}"${skipped ? ' data-skip="1"' : ""} title="${escapeHTML(title)}" style="--pl-cell:${escapeHTML(habit.color)}">${d}</span>`);
    }
    const rate = scheduledCount ? Math.round((doneCount / scheduledCount) * 100) : 0;
    const weekly = habitPeriod(habit) === "week";
    const headStat = weekly
        ? `本月打卡 ${doneCount} 天 · 每周 ${habitWeeklyTarget(habit)} 次`
        : `${doneCount}/${scheduledCount} · ${rate}%`;
    return `<div class="syfe-pl__monthcard${habit.archived ? " is-archived" : ""}" data-month-habit="${escapeHTML(habit.id)}">
        <div class="syfe-pl__monthhead">
            <span class="syfe-pl__habiticon" style="background:${escapeHTML(habit.color)}22;color:${escapeHTML(habit.color)}">${escapeHTML(habit.icon)}</span>
            <span class="syfe-pl__habitname">${escapeHTML(habit.name)}</span>
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__small">${headStat}</span>
        </div>
        <div class="syfe-pl__mweek">${labels.map(l => `<span>${l}</span>`).join("")}</div>
        <div class="syfe-pl__mdays">${cells.join("")}</div>
    </div>`;
}

function habitCardHTML(habit: Habit, list: Habit[]): string {
    const idx = list.findIndex(h => h.id === habit.id);
    const quit = isQuitHabit(habit);
    const period = habitPeriod(habit);
    const weekly = period === "week";
    const streak = habitStreak(habit);
    const best = habitBestStreak(habit);
    const rate30 = habitCompletionRate(habit, 30);
    const total = habitTotalCheckins(habit.id);
    const relapses = habitRelapseCount(habit.id);
    const today = todayKey();
    const todayCount = getData().checkins[habit.id]?.[today]?.count || 0;
    const rawDoneToday = quit ? todayCount === 0 : todayCount >= habit.target;
    const weekStart = habitWeekStartKey(today);
    const weekDone = weekly ? habitWeekDoneCount(habit, weekStart) : 0;
    const weekTargetRaw = weekly ? habitWeekTarget(habit, weekStart) : 0;
    const weekTarget = weekTargetRaw || (weekly ? habitWeeklyTarget(habit) : 0);
    const weekMet = weekly && habitWeekMet(habit, today);
    const doneToday = quit ? rawDoneToday : weekly ? (rawDoneToday || weekMet) : rawDoneToday;
    const skippedToday = isHabitSkipped(habit, today);
    const unitLabel = weekly ? "周" : "天";
    const rateWindow = weekly ? `近 ${Math.max(1, Math.min(52, Math.round(30 / 7)))} 周` : "近 30 天";
    const nextMilestone = habitNextMilestone(streak, period);
    const milestoneText = nextMilestone
        ? `下个里程碑 ${nextMilestone} ${unitLabel} · 还差 ${nextMilestone - streak} ${unitLabel}`
        : `已到最高里程碑 ${streak} ${unitLabel}`;
    const weeks = getSettings().heatmapWeeks;
    const cells = habitHeatmap(habit, weeks);
    // 最近 7 天的小圆点条(比整块热力图更省空间,一眼看当天状态)
    const weekStrip = Array.from({length: 7}).map((_, i) => {
        const key = addDays(today, -6 + i);
        const count = getData().checkins[habit.id]?.[key]?.count || 0;
        const skipped = isHabitSkipped(habit, key);
        const scheduled = isHabitScheduled(habit, key);
        const done = skipped ? false : quit ? scheduled && count === 0 : count >= habit.target;
        const cls = skipped ? "skipped" : !scheduled ? "off" : quit && count > 0 ? "relapse" : done ? "done" : count > 0 ? "part" : "todo";
        const dayTitle = skipped
            ? `${key} 已跳过（不断签）`
            : quit ? `${key} ${count > 0 ? "已破戒" : "无破戒"}` : `${key} ${count}/${habit.target}`;
        return `<span class="syfe-pl__dot syfe-pl__dot--${cls}" title="${escapeHTML(dayTitle)}"></span>`;
    }).join("");
    const todayBtnText = skippedToday
        ? "今日已跳过"
        : quit
            ? (todayCount > 0 ? "撤销今日破戒" : "记录破戒")
            : rawDoneToday
                ? "今日已达标"
                : weekly && weekMet
                    ? "本周已达标"
                    : "今日打卡";
    const hideSkip = weekly && weekMet && !rawDoneToday && !skippedToday;
    const freqDailyPart = quit
        ? "每日无破戒"
        : weekly
            ? `单日 ${habit.target} ${escapeHTML(habit.unit)} · 本周 ${weekDone}/${weekTarget}`
            : `每天 ${habit.target} ${escapeHTML(habit.unit)}`;

    return `<div class="syfe-pl__habitcard${habit.archived ? " is-archived" : ""}" data-habit="${escapeHTML(habit.id)}">
        <div class="syfe-pl__habithead">
            <span class="syfe-pl__habiticon" style="background:${escapeHTML(habit.color)}22;color:${escapeHTML(habit.color)}">${escapeHTML(habit.icon)}</span>
            <span class="syfe-pl__habitname">${escapeHTML(habit.name)}</span>
            ${quit ? `<span class="syfe-pl__badge" title="戒除习惯：未破戒的日子自动计连续">🚫 戒除</span>` : ""}
            ${weekly ? `<span class="syfe-pl__badge" title="每周 N 次：任意 N 天达标即算本周完成，达标后剩余天数不再催打卡">📅 每周 ${habitWeeklyTarget(habit)} 次</span>` : ""}
            ${weekly && weekMet ? `<span class="syfe-pl__badge" title="本周目标已完成">✅ 本周达标</span>` : ""}
            ${skippedToday ? `<span class="syfe-pl__badge" title="今天已跳过：不算断签，也不进完成率分母">⏭ 今日跳过</span>` : ""}
            ${habit.goalId ? `<span class="syfe-pl__badge" title="已关联目标">🎯 目标</span>` : ""}
            <span class="fn__flex-1"></span>
            <span class="syfe-pl__cardacts">
                <span class="syfe-pl__cardact" data-act="up" title="上移">↑</span>
                <span class="syfe-pl__cardact" data-act="down" title="下移">↓</span>
                <span class="syfe-pl__cardact" data-act="archive" title="${habit.archived ? "取消归档" : "归档"}">${habit.archived ? "↩" : "🔒"}</span>
                <span class="syfe-pl__cardact" data-act="edit" title="编辑">✎</span>
                <span class="syfe-pl__cardact syfe-pl__danger" data-act="delete" title="删除">🗑</span>
            </span>
        </div>
        <div class="syfe-pl__habitbody">
            <div class="syfe-pl__habitrings">
                ${ringHTML({
        ratio: skippedToday ? 0 : doneToday ? 1 : quit ? 0 : todayCount / habit.target,
        size: 52,
        stroke: 6,
        color: skippedToday ? "#868e96" : doneToday ? habit.color : quit ? "#e03131" : habit.color,
        label: skippedToday ? "⏭" : doneToday ? "✓" : quit ? "破" : String(todayCount),
        sub: quit || skippedToday ? "" : `/${habit.target}`,
    })}
                <div class="syfe-pl__habitringtext">
                    <div class="syfe-pl__bignum">${streak}<small>${unitLabel}</small></div>
                    <div class="syfe-pl__small">${quit ? "已坚持" : weekly ? "连续周" : "连续"}</div>
                </div>
            </div>
            <div class="syfe-pl__habitstats">
                <div><b>${quit ? "戒除习惯" : freqLabel(habit)}</b> · ${freqDailyPart}</div>
                <div>${quit
        ? `最佳连续 <b>${best}</b> 天 · 破戒 <b>${relapses}</b> 次`
        : `最佳连续 <b>${best}</b> ${unitLabel} · 累计 <b>${total}</b> ${escapeHTML(habit.unit)}`}</div>
                <div>${rateWindow}${quit ? "无破戒率" : "完成率"} <b>${Math.round(rate30 * 100)}%</b></div>
                <div class="syfe-pl__milestone">🔥 ${milestoneText}</div>
                <div class="syfe-pl__weekstrip">${weekStrip}</div>
            </div>
        </div>
        <div class="syfe-pl__habitfoot">
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn syfe-pl__habitcheck" data-act="today" data-day="${escapeHTML(today)}">
                ${todayBtnText}
            </button>
            ${hideSkip ? "" : `<button type="button" class="b3-button b3-button--outline syfe-pl__minibtn syfe-pl__habitskip" data-act="skip" data-day="${escapeHTML(today)}">
                ${skippedToday ? "取消跳过" : "今日跳过"}
            </button>`}
            <span class="syfe-pl__linkish" data-act="heat">${cells.length ? "热力图" : ""}</span>
            <span class="syfe-pl__small">${escapeHTML(habit.startDate)}${habit.endDate ? " → " + escapeHTML(habit.endDate) : " 起"}</span>
        </div>
        ${cells.length ? `<div class="syfe-pl__heatwrap">${renderHeatmapHTML(habit, cells, getSettings().weekStart)}</div>` : ""}
    </div>`;
}

function freqLabel(habit: Habit): string {
    if (habit.freq === "daily") return "每天";
    const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    if (habit.freq === "perweek") return `每周 ${habitWeeklyTarget(habit)} 次`;
    if (habit.freq === "weekly") {
        if (!habit.days.length) return "每周";
        // 展示时按周一开头排序,和存储顺序无关
        const order = [1, 2, 3, 4, 5, 6, 0];
        const sorted = habit.days.slice().sort((a, b) => order.indexOf(a) - order.indexOf(b));
        return "每周 " + sorted.map(d => names[d]).join("、");
    }
    return "每月 " + habit.days.slice().sort((a, b) => a - b).join("、") + " 日";
}

/** 热力图 HTML:7 行 × N 列的 grid。格子的深浅用 opacity 而不是色值,主题切换不用重算颜色 */
export function renderHeatmapHTML(habit: Habit, cells: HeatCell[], weekStart: 0 | 1): string {
    const today = todayKey();
    const quit = isQuitHabit(habit);
    const labels = weekStart === 1 ? ["一", "二", "三", "四", "五", "六", "日"] : ["日", "一", "二", "三", "四", "五", "六"];
    const rows: string[] = [];
    const cols = cells.length / 7;
    // 首列渲染星期标签
    for (let r = 0; r < 7; r++) {
        const line: string[] = [];
        for (let c = 0; c < cols; c++) {
            const cell = cells[c * 7 + r];
            const skipped = !!cell.skipped;
            const ratio = cell.future ? -1 : (cell.scheduled ? cell.ratio : -1);
            const cls = skipped
                ? "is-skipped"
                : !cell.scheduled && !cell.future
                    ? "is-off"
                    : cell.future ? "is-future" : cell.done ? "is-done" : "is-part";
            const title = cell.future
                ? cell.key
                : skipped
                    ? `${cell.key} 已跳过（不断签）`
                    : quit
                        ? `${cell.key} ${cell.count > 0 ? "已破戒" : "无破戒"}${cell.scheduled ? "" : "（不排班）"}`
                        : `${cell.key} ${cell.count}/${cell.target}${cell.scheduled ? "" : "（不排班）"}`;
            const clickable = !cell.future && cell.key >= addDays(today, -60) && cell.key <= today;
            line.push(`<span class="syfe-pl__cell syfe-pl__cell--${cls} ${clickable ? "is-clickable" : ""}"
                ${clickable ? `data-act="today"` : ""}${skipped ? ' data-skip="1"' : ""} data-day="${escapeHTML(cell.key)}" title="${escapeHTML(title)}"
                style="--pl-cell:${escapeHTML(habit.color)};opacity:${skipped ? 0.55 : quit ? (cell.done ? 1 : 0.9) : cell.done ? 1 : Math.max(0.18, ratio)}"></span>`);
        }
        rows.push(`<div class="syfe-pl__heatrow">
            <span class="syfe-pl__heatlabel">${labels[r]}</span>
            ${line.join("")}
        </div>`);
    }
    return `<div class="syfe-pl__heat">${rows.join("")}</div>`;
}

// ==== 习惯一致性分析（Momentum HabitTracker 按功能并入） ====
interface AnalyticsDef {
    id: string;
    name: string;
    icon: string;
    color: string;
    doneOn: (day: string) => boolean;
    clickable?: boolean;
    quit?: boolean;
    habit?: Habit;
}

function renderHabitAnalytics(container: HTMLElement, ctx: ViewCtx, monthKey: string, customHabits: Habit[]): void {
    const {plugin} = ctx;
    const today = todayKey();
    const daysInMonth = Number(monthEnd(`${monthKey}-01`).slice(8, 10));
    const dates = Array.from({length: daysInMonth}, (_, i) => `${monthKey}-${String(i + 1).padStart(2, "0")}`);

    const fitness = getFitness();
    const nutrition = getNutrition();
    const studies = getStudies();
    const tasks = getTasks();
    const workoutDates = new Set(fitness.workouts.map(w => w.date));
    const mealDates = new Set(nutrition.logs.map(l => l.date));
    const taskDoneDates = new Set(tasks
        .filter(t => t.status === "done")
        .map(t => dateKey(new Date(t.doneAt || t.updatedAt || t.createdAt))));
    const studyDates = new Set(studies.cards.map(c => dateKey(new Date(c.modified))));
    const calByDate = new Map<string, number>();
    for (const log of nutrition.logs) {
        const cal = log.items.reduce((s, it) => s + (it.cal || 0), 0);
        calByDate.set(log.date, (calByDate.get(log.date) || 0) + cal);
    }
    const waterTarget = nutrition.targets.waterMl;
    const calTarget = nutrition.targets.calories;

    const defs: AnalyticsDef[] = [];
    if (fitness.workouts.length) {
        defs.push({id: "sys-workout", name: "健身训练", icon: "🏋️", color: "#2f9e44", doneOn: d => workoutDates.has(d)});
    }
    if (nutrition.logs.length) {
        defs.push({id: "sys-meal", name: "记录饮食", icon: "🥗", color: "#f08c00", doneOn: d => mealDates.has(d)});
    }
    if (Object.keys(nutrition.water).length) {
        defs.push({id: "sys-water", name: "饮水达标", icon: "💧", color: "#0c8599", doneOn: d => (nutrition.water[d] || 0) >= waterTarget});
    }
    if (nutrition.logs.length) {
        defs.push({id: "sys-cal", name: "热量达标", icon: "🔥", color: "#e64980", doneOn: d => {
            const cal = calByDate.get(d) || 0;
            return cal > 0 && cal <= calTarget;
        }});
    }
    if (taskDoneDates.size) {
        defs.push({id: "sys-task", name: "完成任务", icon: "✅", color: "#3b82f6", doneOn: d => taskDoneDates.has(d)});
    }
    if (studyDates.size) {
        defs.push({id: "sys-study", name: "学习卡片", icon: "📚", color: "#7c3aed", doneOn: d => studyDates.has(d)});
    }
    for (const h of customHabits) {
        defs.push({
            id: h.id,
            name: h.name,
            icon: h.icon || "🎯",
            color: h.color || "#4c8bff",
            doneOn: d => isHabitDoneOn(h.id, d),
            clickable: !h.archived && !isQuitHabit(h),
            quit: isQuitHabit(h),
            habit: h,
        });
    }

    if (!defs.length) {
        container.insertAdjacentHTML("beforeend", emptyState(
            "还没有可分析的习惯数据",
            "在「习惯」创建习惯并打卡，或记录健身 / 饮食 / 任务 / 学习后，这里会出现系统习惯一致性分析",
        ));
        return;
    }

    const scoreForDay = (d: string) => {
        const done = defs.filter(x => x.doneOn(d)).length;
        return {done, total: defs.length, pct: defs.length ? Math.round((done / defs.length) * 100) : 0};
    };
    const streakOf = (doneOn: (d: string) => boolean) => {
        let d = today;
        if (!doneOn(d)) d = addDays(d, -1);
        let n = 0;
        for (let i = 0; i < 366; i++) {
            if (!doneOn(d)) break;
            n++;
            d = addDays(d, -1);
        }
        return n;
    };

    const ringColors = ["#94a3b8", "#3b82f6", "#2f9e44"];
    const last3 = [addDays(today, -2), addDays(today, -1), today];
    const ringsHTML = last3.map((d, i) => {
        const sc = scoreForDay(d);
        return `<div class="syfe-pl__aringcard" title="${d}：${sc.done}/${sc.total} 项完成">
            ${ringProgressSVG(sc.pct, {size: 78, thickness: 8, max: 100, color: ringColors[i], label: `${sc.pct}%`, sub: d === today ? "今天" : d.slice(5)})}
            <span class="syfe-pl__small">${sc.done}/${sc.total} 项</span>
        </div>`;
    }).join("");

    const cardsHTML = defs.map(def => {
        const dots = dates.map(d => {
            const done = def.doneOn(d);
            const future = d > today;
            const cls = ["syfe-pl__adot"];
            if (done) cls.push("is-done");
            if (future) cls.push("is-future");
            if (d === today) cls.push("is-today");
            if (def.clickable && !future) cls.push("is-clickable");
            return `<span class="${cls.join(" ")}"${def.clickable ? ` data-analytics-habit="${escapeHTML(def.id)}" data-analytics-day="${d}"` : ""}
                title="${d}${def.quit ? (done ? " · 无破戒" : " · 已破戒") : def.clickable ? (done ? " · 已打卡（点击撤销）" : " · 点击打卡") : done ? " · 已完成" : ""}"
                style="background:${done ? escapeHTML(def.color) : ""}"></span>`;
        }).join("");

        const chunks: string[][] = [];
        for (let i = 0; i < dates.length; i += 7) chunks.push(dates.slice(i, i + 7));
        const weeks = chunks.map(ch => {
            const done = ch.filter(d => d <= today && def.doneOn(d)).length;
            const actual = Math.max(1, ch.filter(d => d <= today).length);
            const pct = Math.round((done / actual) * 100);
            return `<div class="syfe-pl__aweek" title="${ch[0]} ~ ${ch[ch.length - 1]}：${done}/${actual}">
                <div class="syfe-pl__aweektrack"><i style="height:${pct}%;background:${escapeHTML(def.color)}"></i></div>
                <span>${Number(ch[0].slice(8))}</span>
            </div>`;
        }).join("");

        const points: Array<{label: string; value: number}> = [];
        for (const d of dates) {
            if (d > today) continue;
            let done = 0;
            for (let i = 0; i < 7; i++) if (def.doneOn(addDays(d, -i))) done++;
            points.push({label: d.slice(8), value: Math.round((done / 7) * 100)});
        }
        const line = points.length >= 2
            ? lineChartSVG(points, {width: 300, height: 88, color: def.color, unit: "%"})
            : `<div class="syfe-pl__small">数据不足，多几天记录后显示滚动趋势</div>`;

        return `<div class="syfe-pl__acard">
            <div class="syfe-pl__acardhead">
                <span class="syfe-pl__habiticon" style="background:${escapeHTML(def.color)}22;color:${escapeHTML(def.color)}">${escapeHTML(def.icon)}</span>
                <b class="syfe-pl__habitname">${escapeHTML(def.name)}</b>
                ${def.habit?.archived ? `<span class="syfe-pl__badge">已归档</span>` : ""}
                <span class="fn__flex-1"></span>
                <span class="syfe-pl__small">${def.habit && habitPeriod(def.habit) === "week"
                    ? `🔥 连续 ${habitStreak(def.habit)} 周 · 每周 ${habitWeeklyTarget(def.habit)} 次`
                    : `🔥 连续 ${streakOf(def.doneOn)} 天`}</span>
            </div>
            <div class="syfe-pl__adots">${dots}</div>
            <div class="syfe-pl__acharts">
                <div class="syfe-pl__achartbox">
                    <div class="syfe-pl__small">周完成率</div>
                    <div class="syfe-pl__aweeks">${weeks}</div>
                </div>
                <div class="syfe-pl__achartbox syfe-pl__achartbox--line">
                    <div class="syfe-pl__small">7 天滚动完成率</div>
                    ${line}
                </div>
            </div>
        </div>`;
    }).join("");

    const wrap = document.createElement("div");
    wrap.className = "syfe-pl__analysis";
    wrap.innerHTML = `<div class="syfe-pl__analysishead">
        <div class="syfe-pl__monthnav">
            <button class="b3-button b3-button--text" data-analytics-month="-1">‹ 上月</button>
            <b>${escapeHTML(monthKey)}</b>
            <button class="b3-button b3-button--text" data-analytics-month="today">本月</button>
            <button class="b3-button b3-button--text" data-analytics-month="1">下月 ›</button>
        </div>
        <div class="syfe-pl__analysisrings">${ringsHTML}</div>
        <div class="syfe-pl__small">按近 3 天、全月点阵、按周完成率、7 天滚动完成率统计；自定义习惯可点击点阵补卡/撤销</div>
    </div>
    <div class="syfe-pl__acards">${cardsHTML}</div>`;
    container.appendChild(wrap);

    wrap.addEventListener("click", ev => {
        const target = ev.target as HTMLElement;
        const nav = target.closest("[data-analytics-month]") as HTMLElement | null;
        if (nav) {
            const delta = nav.dataset.analyticsMonth || "";
            container.dataset.month = delta === "today"
                ? todayKey().slice(0, 7)
                : addMonths(monthKey + "-01", Number(delta)).slice(0, 7);
            renderHabits(ctx);
            return;
        }
        const dot = target.closest("[data-analytics-habit]") as HTMLElement | null;
        if (!dot) return;
        const id = dot.dataset.analyticsHabit || "";
        const day = dot.dataset.analyticsDay || "";
        if (!id || !day || day > today) return;
        const habit = getHabits(true).find(h => h.id === id);
        if (!habit || habit.archived) return;
        if (!allowWeeklyExtra(habit, day)) return;
        const cur = getData().checkins[id]?.[day]?.count || 0;
        runHabitMutation(plugin, habit, () => setCheckin(plugin, id, day, cur >= habit.target ? 0 : habit.target));
        renderHabits(ctx);
    });
}
