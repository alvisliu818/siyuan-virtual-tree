// 「健身」视图：Momentum Fitness 按功能并入规划器。
// 训练计划（按训练日分组动作）、训练记录（日期/时长/动作重量或有氧数据）、月历、统计与简单进度。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addFitnessExercise,
    addWeightEntry,
    addWorkoutSession,
    applyFitnessPlan,
    cancelWorkoutTimer,
    deleteFitnessExercise,
    deleteWeightEntry,
    deleteWorkoutSession,
    finishWorkoutTimer,
    getFitness,
    getWeight,
    getWorkoutTimer,
    pauseWorkoutTimer,
    resumeWorkoutTimer,
    seedSampleFitnessExercises,
    setWeightGoal,
    startWorkoutTimer,
    updateWeightEntry,
    workoutTimerElapsedSec,
} from "../store";
import {addMonths, todayKey, yearMonthOf} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {ExerciseKind, FitnessExercise, WeightEntry, WorkoutSession} from "../types";
import {lineChartSVG, ringProgressSVG} from "../../utils/charts";
import {openWorkoutScheduleDialog} from "../dialogs";
import {generateWorkoutPlan} from "../planner-ai";

let fitSplit: string | null = null;
let fitMonth = yearMonthOf(todayKey());
let fitDay = todayKey();
let fitDurationPrefill: number | null = null;
let editingWeightId: string | null = null;
let fitTimerInterval: number | undefined;

function fmtClock(sec: number): string {
    const total = Math.max(0, Math.round(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (n: number) => String(n).padStart(2, "0");
    return `${p(h)}:${p(m)}:${p(s)}`;
}

function fmtDate(d: string): string {
    return d.length >= 10 ? d.slice(5) : d;
}

function splitName(id: string): string {
    return getFitness().splits.find(s => s.id === id)?.name || id;
}

function computeStreak(workouts: WorkoutSession[], today: string): number {
    const dates = new Set(workouts.map(w => w.date));
    // 不用日期运算库，直接倒推日期
    const toDate = (key: string) => new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)));
    const d = toDate(today);
    if (!dates.has(today)) d.setDate(d.getDate() - 1);
    let streak = 0;
    for (let i = 0; i < 366; i++) {
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        if (!dates.has(key)) break;
        streak++;
        d.setDate(d.getDate() - 1);
    }
    return streak;
}

function exerciseSummaryHTML(ex: FitnessExercise): string {
    if (ex.kind === "cardio") {
        const bits: string[] = [];
        if (ex.targetDistance) bits.push(`${ex.targetDistance} km`);
        if (ex.targetDuration) bits.push(`${ex.targetDuration} 分钟`);
        return bits.join(" / ") || "有氧";
    }
    return `${ex.sets}${ex.weight > 0 ? ` · ${ex.weight} kg` : ""}`;
}

function workoutLineHTML(w: WorkoutSession): string {
    const exs = w.exercises.map(e => {
        if (e.kind === "cardio") {
            const bits = [e.distance ? `${e.distance} km` : "", e.duration ? `${e.duration} 分钟` : ""].filter(Boolean).join(" / ");
            return `${escapeHTML(e.exercise)}${bits ? `（${escapeHTML(bits)}）` : ""}`;
        }
        return `${escapeHTML(e.exercise)}${e.weight ? ` ${e.weight}kg` : ""}${e.sets ? ` × ${escapeHTML(e.sets)}` : ""}`;
    });
    return exs.join(" · ") || "仅记录时长";
}

export function renderFitness(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    if (fitTimerInterval) {
        window.clearInterval(fitTimerInterval);
        fitTimerInterval = undefined;
    }
    const fitness = getFitness();
    if (!fitSplit || !fitness.splits.some(s => s.id === fitSplit)) fitSplit = fitness.splits[0]?.id || "A";
    if (!/^\d{4}-\d{2}$/.test(fitMonth)) fitMonth = yearMonthOf(todayKey());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fitDay)) fitDay = todayKey();
    const today = todayKey();
    const workouts = fitness.workouts.slice().sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    const total = workouts.length;
    const streak = computeStreak(workouts, today);
    const durations = workouts.map(w => w.duration).filter(d => d > 0);
    const avgDuration = durations.length ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : 0;
    const lastDate = workouts[0]?.date || "—";

    // 月历
    const [calY, calM] = fitMonth.split("-").map(Number);
    const daysInMonth = new Date(calY, calM, 0).getDate();
    const firstDow = new Date(calY, calM - 1, 1).getDay();
    const lead = (firstDow + 6) % 7;
    const isCurrentMonth = fitMonth === yearMonthOf(today);
    const elapsedDays = isCurrentMonth ? Number(today.slice(8, 10)) : daysInMonth;
    const byDay = new Map<string, WorkoutSession[]>();
    for (const w of workouts) {
        if (!w.date.startsWith(fitMonth)) continue;
        const arr = byDay.get(w.date) || [];
        arr.push(w);
        byDay.set(w.date, arr);
    }
    const workedDays = byDay.size;
    const monthPct = elapsedDays > 0 ? workedDays / elapsedDays : 0;
    let calCells = "";
    for (let i = 0; i < lead; i++) calCells += `<span class="syfe-fit__calcell is-empty"></span>`;
    for (let d = 1; d <= daysInMonth; d++) {
        const key = `${fitMonth}-${String(d).padStart(2, "0")}`;
        const dayWs = byDay.get(key) || [];
        const tags = [...new Set(dayWs.map(w => w.split))].join(" ");
        const cls = ["syfe-fit__calcell"];
        if (key === today) cls.push("is-today");
        if (key === fitDay) cls.push("is-selected");
        if (dayWs.length) cls.push("has-workout");
        calCells += `<button type="button" class="${cls.join(" ")}" data-fit-day="${key}" title="${key}${dayWs.length ? ` · ${dayWs.length} 次训练 ${tags}` : ""}">
            <span class="syfe-fit__calday">${d}</span>${tags ? `<span class="syfe-fit__caltag">${escapeHTML(tags)}</span>` : ""}
        </button>`;
    }

    const splits = fitness.splits;
    const selectedExercises = fitness.exercises.filter(e => e.split === fitSplit);
    const splitWorkouts = workouts.filter(w => w.split === fitSplit);
    const last7 = workouts.slice(0, 7).reverse().map(w => ({label: fmtDate(w.date), value: w.duration}));

    // —— 体重管理（Momentum worklife Weight Tracker 按功能并入） ——
    const weight = getWeight();
    const weightEntries = weight.entries.slice().sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt - a.updatedAt);
    // 同一天多次称重取最新一次，按日期升序用于折线与目标进度
    const byDate = new Map<string, WeightEntry>();
    for (const e of weight.entries.slice().sort((a, b) => a.updatedAt - b.updatedAt)) byDate.set(e.date, e);
    const collapsed = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
    const latestWeight = collapsed.length ? collapsed[collapsed.length - 1] : null;
    const prevWeight = collapsed.length >= 2 ? collapsed[collapsed.length - 2] : null;
    const wDelta = latestWeight && prevWeight ? Math.round((latestWeight.weight - prevWeight.weight) * 100) / 100 : null;
    const last7W = collapsed.slice(-7);
    const ma7 = last7W.length ? Math.round((last7W.reduce((s, e) => s + e.weight, 0) / last7W.length) * 100) / 100 : null;
    const last30W = collapsed.slice(-30);
    const ma30 = last30W.length ? Math.round((last30W.reduce((s, e) => s + e.weight, 0) / last30W.length) * 100) / 100 : null;
    const wPoints = collapsed.slice(-30).map(e => ({label: e.date.slice(5), value: e.weight}));
    const wGoalStart = weight.goal.startWeight ?? (collapsed.length ? collapsed[0].weight : null);
    const wGoalTarget = weight.goal.targetWeight;
    let wProgress = 0;
    let wReached = false;
    if (wGoalStart !== null && wGoalTarget !== null && latestWeight) {
        const totalDiff = wGoalStart - wGoalTarget;
        const doneDiff = wGoalStart - latestWeight.weight;
        wProgress = totalDiff === 0 ? (latestWeight.weight === wGoalTarget ? 1 : 0) : Math.max(0, Math.min(1, doneDiff / totalDiff));
        wReached = totalDiff > 0 ? latestWeight.weight <= wGoalTarget : latestWeight.weight >= wGoalTarget;
    }
    const wRemaining = latestWeight && wGoalTarget !== null ? Math.round((latestWeight.weight - wGoalTarget) * 100) / 100 : null;
    const weightPanelHTML = `<div class="syfe-fit__panel syfe-fit__weight">
        <div class="syfe-fit__panelhead"><span>体重管理</span><span class="syfe-pl__small">${latestWeight ? `最新 ${latestWeight.weight} kg${wDelta !== null ? ` · 较上次 ${wDelta > 0 ? "+" : ""}${wDelta} kg` : ""}${ma7 !== null ? ` · 7 次均值 ${ma7} kg` : ""}${ma30 !== null ? ` · 30 次均值 ${ma30} kg` : ""}` : "还没有体重记录"}</span></div>
        <div class="syfe-fit__wgrid">
            <div class="syfe-fit__wchart">
                ${wPoints.length >= 2
        ? lineChartSVG(wPoints, {width: 460, height: 150, color: "#0c8599", unit: " kg"})
        : emptyState("记录至少 2 次体重", "显示体重变化趋势（同一天多次称重取最新一次）")}
            </div>
            <div class="syfe-fit__wside">
                <div class="syfe-fit__wgoal">
                    ${ringProgressSVG(wProgress, {size: 72, thickness: 7, color: wReached ? "#2f9e44" : "#0c8599", label: `${Math.round(wProgress * 100)}%`, sub: wReached ? "已达成" : "目标进度"})}
                    <div class="syfe-fit__wgoalmeta">
                        <label>起始 <input class="b3-text-field syfe-fit__w80" type="number" step="0.1" id="fit-wg-start" placeholder="kg" value="${wGoalStart ?? ""}"></label>
                        <label>目标 <input class="b3-text-field syfe-fit__w80" type="number" step="0.1" id="fit-wg-target" placeholder="kg" value="${wGoalTarget ?? ""}"></label>
                        <button class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-wg-save">保存目标</button>
                        ${latestWeight && wGoalTarget !== null ? `<span class="syfe-pl__small">${wReached ? "已达成目标" : `距离目标还差 ${Math.abs(wRemaining ?? 0)} kg`}</span>` : ""}
                    </div>
                </div>
                <div class="syfe-fit__wadd">
                    <div class="syfe-fit__formrow">
                        <input class="b3-text-field syfe-fit__w120" type="date" id="fit-w-date" value="${escapeHTML(today)}">
                        <input class="b3-text-field syfe-fit__w90" type="number" step="0.1" min="1" id="fit-w-weight" placeholder="体重 kg">
                        <input class="b3-text-field syfe-fit__flex" id="fit-w-note" placeholder="备注（可选）">
                        <button class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-w-add">${editingWeightId ? "保存修改" : "+ 记录体重"}</button>
                        <button class="b3-button b3-button--text syfe-pl__minibtn" id="fit-w-cancel"${editingWeightId ? "" : " hidden"}>取消</button>
                    </div>
                </div>
            </div>
        </div>
        ${weightEntries.length
        ? `<div class="syfe-fit__whist">${weightEntries.slice(0, 12).map(e => `<div class="syfe-fit__wrow">
                <span class="syfe-fit__wdate">${escapeHTML(e.date)}</span>
                <b>${e.weight} kg</b>
                <span class="syfe-pl__small syfe-fit__flex">${escapeHTML(e.note || "")}</span>
                <button type="button" class="syfe-pl__cardact" data-fit-edit-wt="${escapeHTML(e.id)}" title="编辑体重记录">✏️</button>
                <button type="button" class="syfe-pl__cardact syfe-pl__danger" data-fit-del-wt="${escapeHTML(e.id)}" title="删除体重记录">🗑</button>
            </div>`).join("")}</div>`
        : `<div class="syfe-fit__empty">输入今天的体重，开始追踪变化与目标进度</div>`}
    </div>`;
    const progressRows = selectedExercises.map(ex => {
        const logs = splitWorkouts
            .flatMap(w => w.exercises.filter(e => e.exercise === ex.name).map(e => ({date: w.date, ...e})))
            .filter(e => ex.kind === "cardio" ? (e.distance || e.duration) : (e.weight || 0) > 0)
            .sort((a, b) => a.date.localeCompare(b.date));
        const latest = logs[logs.length - 1];
        const maxVal = ex.kind === "cardio"
            ? Math.max(0, ...logs.map(e => e.distance || e.duration || 0))
            : Math.max(0, ...logs.map(e => e.weight || 0));
        const latestVal = ex.kind === "cardio" ? (latest?.distance || latest?.duration || 0) : (latest?.weight || 0);
        return {ex, latestVal, maxVal, unit: ex.kind === "cardio" ? (latest?.distance ? "km" : "分钟") : "kg"};
    });

    // —— 实时训练计时（Momentum 活跃训练计时器按功能并入） ——
    const workoutTimer = getWorkoutTimer();
    const timerElapsed = workoutTimer ? workoutTimerElapsedSec(workoutTimer) : 0;
    const timerSplit = workoutTimer?.split || fitSplit;
    const timerHTML = `<div class="syfe-fit__panel syfe-fit__timerpanel${workoutTimer ? (workoutTimer.paused ? " is-paused" : " is-running") : ""}">
        <div class="syfe-fit__panelhead">
            <span>训练计时</span>
            <span class="syfe-pl__small">${workoutTimer ? (workoutTimer.paused ? "已暂停" : "计时中 · 结束后自动填入时长") : "无需先选训练日，直接开始计时"}</span>
        </div>
        <div class="syfe-fit__timerbar">
            <select class="b3-select syfe-fit__timersplit" id="fit-timer-split" title="训练日"${workoutTimer ? " disabled" : ""}>
                ${splits.map(s => `<option value="${escapeHTML(s.id)}"${s.id === timerSplit ? " selected" : ""}>${escapeHTML(s.id)} · ${escapeHTML(s.name)}</option>`).join("")}
            </select>
            <b class="syfe-fit__timerclock" id="fit-timer-clock">${fmtClock(timerElapsed)}</b>
            ${workoutTimer
        ? `<button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-timer-pause">${workoutTimer.paused ? "▶ 继续" : "⏸ 暂停"}</button>
               <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-timer-finish">⏹ 结束并记录</button>
               <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" id="fit-timer-cancel">放弃</button>`
        : `<button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-timer-start">▶ 开始训练</button>`}
        </div>
    </div>`;
    const logDurationValue = fitDurationPrefill ?? 45;
    if (fitDurationPrefill !== null) fitDurationPrefill = null;

    container.innerHTML = `<div class="syfe-fit">
        <div class="syfe-pl__toolbar syfe-fit__toolbar">
            <button class="b3-button b3-button--text syfe-fit__navbtn" data-fit-nav="-1" title="上个月">‹</button>
            <b class="syfe-fit__monthlabel">${calY} 年 ${calM} 月</b>
            <button class="b3-button b3-button--text syfe-fit__navbtn" data-fit-nav="1" title="下个月">›</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fit-today>本月</button>
            <span class="fn__flex-1"></span>
            <select class="b3-select syfe-fit__w90" id="fit-ai-goal" title="训练目标">
                <option value="general">综合体能</option>
                <option value="fat_loss">减脂</option>
                <option value="muscle_gain">增肌</option>
            </select>
            <select class="b3-select syfe-fit__w70" id="fit-ai-days" title="每周训练天数">
                <option value="2">每周 2 天</option>
                <option value="3" selected>每周 3 天</option>
                <option value="4">每周 4 天</option>
            </select>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-ai-plan" title="按目标生成训练计划（配置 AI 模型后由 AI 生成，否则使用本地模板）">✨ 生成训练计划</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" id="fit-plan-tasks" title="把当前训练计划排入任务中心：每个训练日一条每周循环任务，动作作为子步骤，到计划结束日自动停止">📅 排入任务</button>
            <button class="b3-button b3-button--outline syfe-pl__minibtn" data-fit-seed>载入示例动作</button>
        </div>

        <div class="syfe-fit__cards">
            <div class="syfe-fit__card"><span>总训练</span><b>${total}</b><em>次</em></div>
            <div class="syfe-fit__card"><span>连续训练</span><b>${streak}</b><em>天</em></div>
            <div class="syfe-fit__card"><span>平均时长</span><b>${avgDuration}</b><em>分钟</em></div>
            <div class="syfe-fit__card"><span>最近训练</span><b class="syfe-fit__datesm">${escapeHTML(fmtDate(lastDate))}</b><em>${lastDate === "—" ? "" : escapeHTML(lastDate.slice(0, 4))}</em></div>
        </div>

        ${timerHTML}

        <div class="syfe-fit__grid">
            <div class="syfe-fit__panel">
                <div class="syfe-fit__panelhead"><span>训练月历</span><span class="syfe-pl__small">本月出勤 ${workedDays}/${elapsedDays} 天 · ${Math.round(monthPct * 100)}%</span></div>
                <div class="syfe-fit__calweek">${["一", "二", "三", "四", "五", "六", "日"].map(x => `<span>${x}</span>`).join("")}</div>
                <div class="syfe-fit__calgrid">${calCells}</div>
                <div class="syfe-pl__small syfe-fit__calhint">点击日期设为下面的训练日期${fitDay === today ? "（当前：今天）" : `（当前：${fitDay}）`}</div>
            </div>
            <div class="syfe-fit__panel">
                <div class="syfe-fit__panelhead">近 7 次训练时长</div>
                ${last7.filter(p => p.value > 0).length >= 2
        ? lineChartSVG(last7, {width: 320, height: 140, color: "#2f9e44", unit: " 分钟"})
        : `<div class="syfe-fit__empty">再记录几次训练，就能看到时长趋势</div>`}
                <div class="syfe-fit__panelhead syfe-fit__panelhead--second">${escapeHTML(splitName(fitSplit))} · 动作进度</div>
                ${progressRows.length
        ? `<div class="syfe-fit__proglist">${progressRows.map(r => `<div class="syfe-fit__progrow">
                        <div class="syfe-fit__proghead"><span>${r.ex.kind === "cardio" ? "🏃" : "🏋️"} ${escapeHTML(r.ex.name)}</span><span>${r.latestVal ? `${r.latestVal} ${r.unit}` : "—"}${r.maxVal ? ` / 最佳 ${r.maxVal} ${r.unit}` : ""}</span></div>
                        <div class="syfe-fit__progtrack"><i style="width:${r.maxVal > 0 ? Math.min(100, Math.round((r.latestVal / r.maxVal) * 100)) : 0}%"></i></div>
                    </div>`).join("")}</div>`
        : `<div class="syfe-fit__empty">这个训练日还没有动作，下面添加或载入示例动作</div>`}
            </div>
        </div>

        ${weightPanelHTML}

        <div class="syfe-fit__panel">
            <div class="syfe-fit__panelhead"><span>训练计划</span><span class="syfe-pl__small">点训练日卡片切换记录表单</span></div>
            <div class="syfe-fit__plan">
                ${splits.map(s => {
        const exs = fitness.exercises.filter(e => e.split === s.id);
        const active = s.id === fitSplit;
        return `<div class="syfe-fit__plancard${active ? " is-active" : ""}" data-fit-split="${escapeHTML(s.id)}">
                        <div class="syfe-fit__planhead"><b>${escapeHTML(s.id)} · ${escapeHTML(s.name)}</b><span class="syfe-pl__small">${exs.length} 个动作</span></div>
                        <div class="syfe-fit__planbody">${exs.length
            ? exs.map(e => `<div class="syfe-fit__planex">
                                <span>${e.kind === "cardio" ? "🏃" : "🏋️"} ${escapeHTML(e.name)}</span>
                                <span class="syfe-pl__small">${escapeHTML(exerciseSummaryHTML(e))}</span>
                                <button type="button" class="syfe-fit__delbtn" data-fit-del-ex="${escapeHTML(e.id)}" title="删除动作">×</button>
                            </div>`).join("")
            : `<div class="syfe-pl__small">暂无动作</div>`}</div>
                    </div>`;
    }).join("")}
            </div>
            <div class="syfe-fit__addform">
                <div class="syfe-fit__formtitle">添加动作到「${escapeHTML(splitName(fitSplit))}」</div>
                <div class="syfe-fit__formrow">
                    <select class="b3-select" id="fit-ex-kind" title="动作类型">
                        <option value="strength">力量</option>
                        <option value="cardio">有氧</option>
                    </select>
                    <input class="b3-text-field" id="fit-ex-name" placeholder="动作名称，如 卧推 / 跑步">
                    <input class="b3-text-field syfe-fit__w90" id="fit-ex-sets" value="3x10" placeholder="组次" title="组次，如 3x10">
                    <input class="b3-text-field syfe-fit__w90" id="fit-ex-weight" type="number" step="0.5" min="0" placeholder="重量 kg">
                    <input class="b3-text-field syfe-fit__w90" id="fit-ex-dist" type="number" step="0.1" min="0" placeholder="目标 km" title="有氧目标距离">
                    <input class="b3-text-field syfe-fit__w90" id="fit-ex-dur" type="number" step="1" min="0" placeholder="目标分钟" title="有氧目标时长">
                    <button class="b3-button b3-button--outline" id="fit-ex-add">+ 添加动作</button>
                </div>
            </div>
        </div>

        <div class="syfe-fit__panel">
            <div class="syfe-fit__panelhead"><span>记录本次训练 · ${escapeHTML(splitName(fitSplit))}</span><span class="syfe-pl__small">${selectedExercises.length} 个动作</span></div>
            <div class="syfe-fit__logform">
                <div class="syfe-fit__formrow">
                    <label class="syfe-fit__inline">日期 <input class="b3-text-field" type="date" id="fit-log-date" value="${escapeHTML(fitDay)}"></label>
                    <label class="syfe-fit__inline">时长 <input class="b3-text-field syfe-fit__w90" type="number" min="1" step="1" id="fit-log-dur" value="${logDurationValue}"> 分钟</label>
                    <input class="b3-text-field syfe-fit__flex" id="fit-log-note" placeholder="备注（可选）">
                </div>
                <div class="syfe-fit__logrows">
                    ${selectedExercises.length
        ? selectedExercises.map(e => `<div class="syfe-fit__logrow" data-log-ex="${escapeHTML(e.name)}" data-log-kind="${e.kind}">
                            <label class="syfe-fit__logcheck"><input type="checkbox" checked> ${e.kind === "cardio" ? "🏃" : "🏋️"} ${escapeHTML(e.name)}</label>
                            ${e.kind === "cardio"
            ? `<span class="syfe-pl__small">距离</span><input class="b3-text-field syfe-fit__w90 fit-log-distance" type="number" step="0.1" min="0" value="${e.targetDistance ?? ""}">
                               <span class="syfe-pl__small">分钟</span><input class="b3-text-field syfe-fit__w90 fit-log-duration" type="number" min="0" value="${e.targetDuration ?? ""}">`
            : `<span class="syfe-pl__small">重量 kg</span><input class="b3-text-field syfe-fit__w90 fit-log-weight" type="number" step="0.5" min="0" value="${e.weight || ""}">
                               <span class="syfe-pl__small">组次</span><input class="b3-text-field syfe-fit__w90 fit-log-sets" value="${escapeHTML(e.sets || "")}">`}
                        </div>`).join("")
        : `<div class="syfe-fit__empty">这个训练日还没有动作，可只记录时长，或先在上方添加动作。</div>`}
                </div>
                <div class="syfe-fit__formrow">
                    <button class="b3-button b3-button--outline" id="fit-log-save">保存训练记录</button>
                    <span class="syfe-pl__small">训练记录保存在 planner.json 的 fitness 字段</span>
                </div>
            </div>
        </div>

        <div class="syfe-fit__panel">
            <div class="syfe-fit__panelhead"><span>训练记录</span><span class="syfe-pl__small">${workouts.length} 条</span></div>
            ${workouts.length
        ? `<div class="syfe-fit__history">${workouts.slice(0, 60).map(w => `<div class="syfe-fit__histrow">
                    <div class="syfe-fit__histdate">${escapeHTML(w.date)}</div>
                    <div class="syfe-fit__histmain">
                        <div><b>${escapeHTML(splitName(w.split))}</b><span class="syfe-pl__small"> · ${w.duration} 分钟</span></div>
                        <div class="syfe-fit__histex">${workoutLineHTML(w)}${w.note ? ` · ${escapeHTML(w.note)}` : ""}</div>
                    </div>
                    <button type="button" class="syfe-pl__cardact syfe-pl__danger" data-fit-del-wk="${escapeHTML(w.id)}" title="删除训练记录">🗑</button>
                </div>`).join("")}</div>`
        : emptyState("还没有训练记录", "选择训练日与日期，填好时长和动作数据后保存")}
        </div>
    </div>`;

    bindFitnessEvents(ctx);

    if (workoutTimer && !workoutTimer.paused) {
        fitTimerInterval = window.setInterval(() => {
            const current = getWorkoutTimer();
            const el = container.querySelector("#fit-timer-clock") as HTMLElement | null;
            if (!current || !el) {
                if (fitTimerInterval) window.clearInterval(fitTimerInterval);
                fitTimerInterval = undefined;
                return;
            }
            el.textContent = fmtClock(workoutTimerElapsedSec(current));
        }, 1000);
    }
}

function bindFitnessEvents(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
    const refresh = () => renderFitness(ctx);

    container.querySelectorAll("[data-fit-nav]").forEach(btn => {
        btn.addEventListener("click", () => {
            const delta = Number((btn as HTMLElement).dataset.fitNav) || 0;
            fitMonth = addMonths(`${fitMonth}-01`, delta).slice(0, 7);
            refresh();
        });
    });
    q("[data-fit-today]")?.addEventListener("click", () => {
        fitMonth = yearMonthOf(todayKey());
        fitDay = todayKey();
        refresh();
    });
    q("[data-fit-seed]")?.addEventListener("click", () => {
        const added = seedSampleFitnessExercises(plugin);
        showMessage(added ? `已载入 ${added} 个示例动作` : "示例动作已经存在", 2200, "info");
        refresh();
    });
    q("#fit-plan-tasks")?.addEventListener("click", () => {
        openWorkoutScheduleDialog(plugin);
    });
    q("#fit-ai-plan")?.addEventListener("click", () => {
        const btn = q("#fit-ai-plan") as HTMLButtonElement | null;
        const goal = ((q("#fit-ai-goal") as HTMLSelectElement | null)?.value || "general") as "general" | "fat_loss" | "muscle_gain";
        const days = Number((q("#fit-ai-days") as HTMLSelectElement | null)?.value) || 3;
        if (btn) {
            btn.disabled = true;
            btn.textContent = "生成中…";
        }
        void generateWorkoutPlan(plugin, goal, days).then(res => {
            const count = applyFitnessPlan(plugin, res.plan);
            fitSplit = res.plan[0]?.id || fitSplit;
            showMessage(`${res.usedAi ? "AI 已生成" : "已按本地模板生成"}训练计划：${res.plan.length} 个训练日、${count} 个动作`, 2600, "info");
            refresh();
        }).catch(e => {
            showMessage(`生成失败：${(e as Error)?.message || e}`, 2600, "error");
            refresh();
        });
    });

    // 训练计时器
    q("#fit-timer-start")?.addEventListener("click", () => {
        const split = (q("#fit-timer-split") as HTMLSelectElement | null)?.value || fitSplit || "A";
        fitSplit = split;
        startWorkoutTimer(plugin, split);
        showMessage("训练计时已开始，结束后会自动填入本次时长", 2200, "info");
        refresh();
    });
    q("#fit-timer-pause")?.addEventListener("click", () => {
        const current = getWorkoutTimer();
        if (!current) return;
        if (current.paused) resumeWorkoutTimer(plugin);
        else pauseWorkoutTimer(plugin);
        refresh();
    });
    q("#fit-timer-finish")?.addEventListener("click", () => {
        const res = finishWorkoutTimer(plugin);
        if (!res) return;
        fitSplit = res.split;
        fitDay = todayKey();
        fitMonth = fitDay.slice(0, 7);
        fitDurationPrefill = Math.max(1, Math.round(res.elapsedSec / 60));
        showMessage(`本次训练 ${fmtClock(res.elapsedSec)}，已填入时长 ${fitDurationPrefill} 分钟，请确认后保存`, 2800, "info");
        refresh();
    });
    q("#fit-timer-cancel")?.addEventListener("click", () => {
        cancelWorkoutTimer(plugin);
        showMessage("已放弃本次训练计时", 1800, "info");
        refresh();
    });

    container.querySelector(".syfe-fit__calgrid")?.addEventListener("click", (ev) => {
        const cell = (ev.target as HTMLElement).closest("[data-fit-day]") as HTMLElement | null;
        if (!cell?.dataset.fitDay) return;
        fitDay = cell.dataset.fitDay;
        refresh();
    });

    container.querySelector(".syfe-fit__plan")?.addEventListener("click", (ev) => {
        const del = (ev.target as HTMLElement).closest("[data-fit-del-ex]") as HTMLElement | null;
        if (del) {
            ev.stopPropagation();
            const id = del.dataset.fitDelEx || "";
            if (id) deleteFitnessExercise(plugin, id);
            refresh();
            return;
        }
        const card = (ev.target as HTMLElement).closest("[data-fit-split]") as HTMLElement | null;
        if (card?.dataset.fitSplit) {
            fitSplit = card.dataset.fitSplit;
            refresh();
        }
    });

    q("#fit-ex-add")?.addEventListener("click", () => {
        const kind = (q("#fit-ex-kind") as HTMLSelectElement | null)?.value === "cardio" ? "cardio" : "strength";
        const name = (q("#fit-ex-name") as HTMLInputElement | null)?.value.trim() || "";
        if (!name) {
            showMessage("请输入动作名称", 2000, "error");
            return;
        }
        const sets = (q("#fit-ex-sets") as HTMLInputElement | null)?.value.trim() || "3x10";
        const weight = Number((q("#fit-ex-weight") as HTMLInputElement | null)?.value) || 0;
        const targetDistance = Number((q("#fit-ex-dist") as HTMLInputElement | null)?.value) || 0;
        const targetDuration = Number((q("#fit-ex-dur") as HTMLInputElement | null)?.value) || 0;
        const ex = addFitnessExercise(plugin, {
            name, split: fitSplit || "A", kind: kind as ExerciseKind, sets, weight,
            targetDistance: kind === "cardio" && targetDistance > 0 ? targetDistance : undefined,
            targetDuration: kind === "cardio" && targetDuration > 0 ? targetDuration : undefined,
        });
        if (!ex) {
            showMessage("添加动作失败", 2000, "error");
            return;
        }
        refresh();
    });

    q("#fit-log-save")?.addEventListener("click", () => {
        const date = (q("#fit-log-date") as HTMLInputElement | null)?.value || todayKey();
        const duration = Number((q("#fit-log-dur") as HTMLInputElement | null)?.value) || 45;
        const note = (q("#fit-log-note") as HTMLInputElement | null)?.value || "";
        const exercises = [] as Array<{
            exercise: string; kind: ExerciseKind; weight?: number; sets?: string; distance?: number; duration?: number;
        }>;
        container.querySelectorAll(".syfe-fit__logrow").forEach(row => {
            const el = row as HTMLElement;
            const check = el.querySelector("input[type=checkbox]") as HTMLInputElement | null;
            if (check && !check.checked) return;
            const name = el.dataset.logEx || "";
            if (!name) return;
            const kind = el.dataset.logKind === "cardio" ? "cardio" : "strength";
            if (kind === "cardio") {
                const distance = Number((el.querySelector(".fit-log-distance") as HTMLInputElement | null)?.value) || 0;
                const dur = Number((el.querySelector(".fit-log-duration") as HTMLInputElement | null)?.value) || 0;
                exercises.push({exercise: name, kind, distance: distance > 0 ? distance : undefined, duration: dur > 0 ? dur : undefined});
            } else {
                const w = Number((el.querySelector(".fit-log-weight") as HTMLInputElement | null)?.value) || 0;
                const s = (el.querySelector(".fit-log-sets") as HTMLInputElement | null)?.value || "";
                exercises.push({exercise: name, kind, weight: w > 0 ? w : undefined, sets: s.trim() || undefined});
            }
        });
        const session = addWorkoutSession(plugin, {date, split: fitSplit || "A", duration, exercises, note});
        if (!session) {
            showMessage("保存训练记录失败", 2200, "error");
            return;
        }
        fitMonth = session.date.slice(0, 7);
        fitDay = session.date;
        showMessage(`已记录训练：${session.duration} 分钟`, 2000, "info");
        refresh();
    });

    container.querySelector(".syfe-fit__history")?.addEventListener("click", (ev) => {
        const del = (ev.target as HTMLElement).closest("[data-fit-del-wk]") as HTMLElement | null;
        if (!del) return;
        const id = del.dataset.fitDelWk || "";
        if (!id) return;
        deleteWorkoutSession(plugin, id);
        refresh();
    });

    // 体重管理
    q("#fit-w-add")?.addEventListener("click", () => {
        const date = (q("#fit-w-date") as HTMLInputElement | null)?.value || todayKey();
        const weightVal = Number((q("#fit-w-weight") as HTMLInputElement | null)?.value || 0);
        const note = (q("#fit-w-note") as HTMLInputElement | null)?.value || "";
        if (!(weightVal > 0)) {
            showMessage("请输入有效的体重（kg）", 2000, "error");
            return;
        }
        if (editingWeightId) {
            updateWeightEntry(plugin, editingWeightId, {date, weight: weightVal, note});
            showMessage(`已更新体重记录 ${weightVal} kg`, 1600, "info");
            editingWeightId = null;
            refresh();
            return;
        }
        const entry = addWeightEntry(plugin, {date, weight: weightVal, note});
        if (!entry) {
            showMessage("记录体重失败", 2000, "error");
            return;
        }
        showMessage(`已记录体重 ${entry.weight} kg`, 1600, "info");
        refresh();
    });
    q("#fit-w-cancel")?.addEventListener("click", () => {
        editingWeightId = null;
        refresh();
    });
    q("#fit-wg-save")?.addEventListener("click", () => {
        const sRaw = (q("#fit-wg-start") as HTMLInputElement | null)?.value || "";
        const tRaw = (q("#fit-wg-target") as HTMLInputElement | null)?.value || "";
        setWeightGoal(plugin, {
            startWeight: sRaw ? Number(sRaw) : null,
            targetWeight: tRaw ? Number(tRaw) : null,
        });
        showMessage("体重目标已更新", 1600, "info");
        refresh();
    });
    container.querySelector(".syfe-fit__whist")?.addEventListener("click", (ev) => {
        const edit = (ev.target as HTMLElement).closest("[data-fit-edit-wt]") as HTMLElement | null;
        if (edit) {
            const id = edit.dataset.fitEditWt || "";
            const entry = getWeight().entries.find(e => e.id === id);
            if (!entry) return;
            editingWeightId = id;
            const dateEl = q("#fit-w-date") as HTMLInputElement | null;
            const weightEl = q("#fit-w-weight") as HTMLInputElement | null;
            const noteEl = q("#fit-w-note") as HTMLInputElement | null;
            if (dateEl) dateEl.value = entry.date;
            if (weightEl) weightEl.value = String(entry.weight);
            if (noteEl) noteEl.value = entry.note || "";
            const addBtn = q("#fit-w-add") as HTMLButtonElement | null;
            if (addBtn) addBtn.textContent = "保存修改";
            const cancelBtn = q("#fit-w-cancel") as HTMLButtonElement | null;
            if (cancelBtn) cancelBtn.hidden = false;
            weightEl?.focus();
            weightEl?.select();
            return;
        }
        const del = (ev.target as HTMLElement).closest("[data-fit-del-wt]") as HTMLElement | null;
        if (!del) return;
        const id = del.dataset.fitDelWt || "";
        if (!id) return;
        if (editingWeightId === id) editingWeightId = null;
        deleteWeightEntry(plugin, id);
        refresh();
    });
}