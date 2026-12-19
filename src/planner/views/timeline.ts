// 「时间管理」视图：时间线 + 日计划 / 周计划 / 周期计划 + 行为链流转 / 实际流动复盘。
// 参考「时间日志」的时间块、日/周视图、行为链（完成一项自动开始下一项）与待办计时绑定，
// 按功能并入现有规划器（不新增模块目录、不另建插件）。
import {confirm, showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addCycleTimeBlock,
    addTimeBlock,
    addTimeCycle,
    addWeekTimeBlock,
    applyCyclePlanToCurrentCycle,
    applyCyclePlanToDate,
    applyWeekTemplateToDate,
    applyWeekTemplateToWeek,
    clearTimeFlowLogs,
    completeTimeBlock,
    copyTimeDayPlan,
    deleteCycleTimeBlock,
    deleteTimeBlock,
    deleteTimeCycle,
    deleteTimeFlowLog,
    deleteWeekTimeBlock,
    flowUnfinishedToDate,
    getData,
    getDayTimePlan,
    getTask,
    getTasks,
    getTimeManagement,
    openTasks,
    pauseTimeFlow,
    reopenTimeBlock,
    setTimeAutoFlow,
    skipTimeBlock,
    startTimeBlock,
    toggleTimeBlockFlow,
    updateCycleTimeBlock,
    updateTimeBlock,
    updateTimeCycle,
    updateWeekTimeBlock,
} from "../store";
import {
    TimeBlock,
    TimeCycleBlock,
    TimeCyclePlan,
    TimeFlowLog,
    TimeManagementData,
    TimeWeekBlock,
} from "../types";
import {addDays, formatCN, isToday, isValidKey, todayKey, weekdayCN, weekdayOf} from "../dates";
import {emptyState, escapeHTML} from "../ui-common";
import {
    TIME_COLORS,
    TIME_WEEKDAY_SHORT,
    cycleInfoForDate,
    cyclesForDate,
    dayTitle,
    formatMinutesCN,
    layoutTimeline,
    normalizeClock,
    parseClock,
    pickNextPendingBlock,
    slotMinutes,
    slotSpan,
    sortBlocksByStart,
    weekBlocksForWeekday,
    weekDateKeys,
} from "../time-management";

type TmTab = "timeline" | "week" | "cycle" | "flow";

interface TmEditorState {
    kind: "day" | "week" | "cycleBlock" | "cycleMeta";
    id?: string;
    date?: string;
    planId?: string;
    prefill?: any;
}

const HOUR_PX = 40;
const GRID_H = 24 * HOUR_PX;

let tmTab: TmTab = "timeline";
let tmDate: string = todayKey();
let tmWeekAnchor: string = todayKey();
let tmCycleId: string | null = null;
let tmCycleDay = 1;
let tmEditor: TmEditorState | null = null;
let tmTicker: number | null = null;
let tmGridScroll: number | null = null;
let tmGridScrollDate = "";

function stopTicker(): void {
    if (tmTicker !== null) {
        window.clearInterval(tmTicker);
        tmTicker = null;
    }
}

function pad2(n: number): string {
    return n < 10 ? "0" + n : String(n);
}

function fmtElapsedClock(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (h > 0) return `${h}:${pad2(m)}:${pad2(ss)}`;
    return `${pad2(m)}:${pad2(ss)}`;
}

function fmtDurationSec(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s} 秒`;
    return formatMinutesCN(Math.round(s / 60));
}

function fmtTsTime(ts: number): string {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtTsShort(ts: number): string {
    const d = new Date(ts);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtDateShort(key: string): string {
    const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(key || "");
    return m ? `${m[1]}-${m[2]}` : key;
}

function statusLabel(status: TimeBlock["status"]): string {
    if (status === "doing") return "进行中";
    if (status === "done") return "已完成";
    if (status === "skipped") return "已跳过";
    return "待开始";
}

function originLabel(origin: TimeBlock["origin"]): string {
    if (origin === "week") return "周计划";
    if (origin === "cycle") return "周期计划";
    return "手动安排";
}

function resultLabel(result: TimeFlowLog["result"]): string {
    if (result === "skipped") return "跳过";
    if (result === "stopped") return "暂停";
    return "完成";
}

function blockSpanText(b: {start: string; end: string}): string {
    const sp = slotSpan(b.start, b.end);
    if (!sp.overnight) return `${b.start}–${b.end}`;
    const endClock = b.end === "24:00" ? "24:00" : `${b.end} 次日`;
    return `${b.start}–${endClock}`;
}

/** input[type=time] 不接受 24:00，编辑时用 23:59 代替，保存后仍可表达跨天/当天结束 */
function clockInputValue(v: any, fallback: string): string {
    const n = normalizeClock(v, fallback);
    return n === "24:00" ? "23:59" : n;
}

function taskTitleOf(taskId?: string): string {
    if (!taskId) return "";
    const t = getTask(taskId);
    return t?.title || "（关联任务已删除）";
}

function safeStartEnd(start: string, end: string): boolean {
    const s = parseClock(start);
    const e = parseClock(end);
    if (s === null || e === null) {
        showMessage("时间格式应为 HH:MM，例如 09:30", 3000);
        return false;
    }
    if (s === e) {
        showMessage("开始时间和结束时间不能相同", 3000);
        return false;
    }
    return true;
}

function colorPickerHTML(current: string): string {
    const cur = (current || TIME_COLORS[0]).toLowerCase();
    return `<div class="syfe-tm__colors">
        ${TIME_COLORS.map(c => `<button type="button" class="syfe-tm__color${c.toLowerCase() === cur ? " is-active" : ""}" data-tm-act="pick-color" data-color="${c}" style="background:${c}" title="${c}"></button>`).join("")}
        <input type="color" id="tm-f-color" class="syfe-tm__colorinput" value="${escapeHTML(current || TIME_COLORS[0])}" title="自定义颜色">
    </div>`;
}

function taskSelectHTML(currentTaskId?: string): string {
    const list = openTasks().sort((a, b) => a.title.localeCompare(b.title, "zh"));
    if (currentTaskId && !list.some(t => t.id === currentTaskId)) {
        const t = getTask(currentTaskId);
        if (t) list.unshift(t);
    }
    return `<select class="b3-select syfe-tm__input" id="tm-f-task">
        <option value="">不关联任务</option>
        ${list.map(t => `<option value="${escapeHTML(t.id)}"${t.id === currentTaskId ? " selected" : ""}>${escapeHTML(t.title)}${t.status === "done" ? "（已完成）" : ""}</option>`).join("")}
    </select>`;
}

function editorFormHTML(tm: TimeManagementData): string {
    const ed = tmEditor;
    if (!ed) return "";
    const cancelBtn = `<button type="button" class="b3-button b3-button--text syfe-tm__minibtn" data-tm-act="cancel-editor">取消</button>`;
    const saveBtn = `<button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="save-editor">${ed.id ? "保存修改" : "创建"}</button>`;

    if (ed.kind === "day") {
        const block = ed.id && ed.date ? getDayTimePlan(ed.date)?.blocks.find(b => b.id === ed.id) : null;
        const src = block || ed.prefill || {};
        const color = src.color || TIME_COLORS[0];
        return `<div class="syfe-tm__editor">
            <div class="syfe-tm__editorhead"><b>${block ? "编辑时间段" : "添加时间段"}</b><span class="syfe-pl__small">${escapeHTML(dayTitle(ed.date || tmDate))}</span></div>
            <div class="syfe-tm__formgrid">
                <label class="syfe-tm__field syfe-tm__field--wide"><span>做什么</span>
                    <input class="b3-text-field syfe-tm__input" id="tm-f-title" placeholder="例如：深度工作 / 晨跑 / 复盘" value="${escapeHTML(src.title || "")}">
                </label>
                <label class="syfe-tm__field"><span>开始</span><input class="b3-text-field syfe-tm__input" id="tm-f-start" type="time" value="${escapeHTML(clockInputValue(src.start, "09:00"))}"></label>
                <label class="syfe-tm__field"><span>结束</span><input class="b3-text-field syfe-tm__input" id="tm-f-end" type="time" value="${escapeHTML(clockInputValue(src.end, "10:00"))}"></label>
                <label class="syfe-tm__field"><span>颜色</span>${colorPickerHTML(color)}</label>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>关联任务（可选，待办/计时模板）</span>${taskSelectHTML(src.taskId)}</label>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>备注</span><input class="b3-text-field syfe-tm__input" id="tm-f-note" placeholder="补充说明（可选）" value="${escapeHTML(src.note || "")}"></label>
                <label class="syfe-tm__check"><input type="checkbox" id="tm-f-flow"${src.flowNext !== false ? " checked" : ""}> 完成后自动流转到下一段（行为链）</label>
            </div>
            <div class="syfe-tm__editorfoot">${saveBtn}${cancelBtn}</div>
        </div>`;
    }

    if (ed.kind === "week") {
        const block = ed.id ? tm.weekBlocks.find(b => b.id === ed.id) : null;
        const src: Partial<TimeWeekBlock> = block || ed.prefill || {};
        const wds = Array.isArray(src.weekdays) && src.weekdays.length ? src.weekdays : [weekdayOf(tmDate)];
        const color = src.color || TIME_COLORS[0];
        return `<div class="syfe-tm__editor">
            <div class="syfe-tm__editorhead"><b>${block ? "编辑周计划时间段" : "添加周计划时间段"}</b><span class="syfe-pl__small">按星期几循环套用到每一天</span></div>
            <div class="syfe-tm__formgrid">
                <label class="syfe-tm__field syfe-tm__field--wide"><span>做什么</span>
                    <input class="b3-text-field syfe-tm__input" id="tm-f-title" placeholder="例如：例会 / 健身 / 深度工作" value="${escapeHTML(src.title || "")}">
                </label>
                <label class="syfe-tm__field"><span>开始</span><input class="b3-text-field syfe-tm__input" id="tm-f-start" type="time" value="${escapeHTML(clockInputValue(src.start, "09:00"))}"></label>
                <label class="syfe-tm__field"><span>结束</span><input class="b3-text-field syfe-tm__input" id="tm-f-end" type="time" value="${escapeHTML(clockInputValue(src.end, "10:00"))}"></label>
                <label class="syfe-tm__field"><span>颜色</span>${colorPickerHTML(color)}</label>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>关联任务（可选）</span>${taskSelectHTML(src.taskId)}</label>
                <div class="syfe-tm__field syfe-tm__field--wide"><span>生效星期（可多选）</span>
                    <div class="syfe-tm__weekdays">
                        ${TIME_WEEKDAY_SHORT.map((lab, wd) => `<label class="syfe-tm__wdcheck"><input type="checkbox" class="tm-f-wd" value="${wd}"${wds.includes(wd) ? " checked" : ""}> 周${lab}</label>`).join("")}
                    </div>
                </div>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>备注</span><input class="b3-text-field syfe-tm__input" id="tm-f-note" placeholder="补充说明（可选）" value="${escapeHTML(src.note || "")}"></label>
                <label class="syfe-tm__check"><input type="checkbox" id="tm-f-flow"${src.flowNext !== false ? " checked" : ""}> 完成后自动流转到下一段（行为链）</label>
            </div>
            <div class="syfe-tm__editorfoot">${saveBtn}${cancelBtn}</div>
        </div>`;
    }

    if (ed.kind === "cycleBlock") {
        const plan = tm.cycles.find(c => c.id === ed.planId);
        if (!plan) return "";
        const block = ed.id ? plan.blocks.find(b => b.id === ed.id) : null;
        const src: Partial<TimeCycleBlock> = block || ed.prefill || {};
        const color = src.color || TIME_COLORS[0];
        const dayIdx = Math.min(plan.periodDays, Math.max(1, Number(src.dayIndex) || tmCycleDay));
        return `<div class="syfe-tm__editor">
            <div class="syfe-tm__editorhead"><b>${block ? "编辑周期时间段" : "添加周期时间段"}</b><span class="syfe-pl__small">${escapeHTML(plan.icon)} ${escapeHTML(plan.name)} · 每 ${plan.periodDays} 天一轮</span></div>
            <div class="syfe-tm__formgrid">
                <label class="syfe-tm__field"><span>周期第几天</span><input class="b3-text-field syfe-tm__input" id="tm-f-dayindex" type="number" min="1" max="${plan.periodDays}" value="${dayIdx}"></label>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>做什么</span>
                    <input class="b3-text-field syfe-tm__input" id="tm-f-title" placeholder="例如：力量训练 / 周复盘 / 采购" value="${escapeHTML(src.title || "")}">
                </label>
                <label class="syfe-tm__field"><span>开始</span><input class="b3-text-field syfe-tm__input" id="tm-f-start" type="time" value="${escapeHTML(clockInputValue(src.start, "09:00"))}"></label>
                <label class="syfe-tm__field"><span>结束</span><input class="b3-text-field syfe-tm__input" id="tm-f-end" type="time" value="${escapeHTML(clockInputValue(src.end, "10:00"))}"></label>
                <label class="syfe-tm__field"><span>颜色</span>${colorPickerHTML(color)}</label>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>关联任务（可选）</span>${taskSelectHTML(src.taskId)}</label>
                <label class="syfe-tm__field syfe-tm__field--wide"><span>备注</span><input class="b3-text-field syfe-tm__input" id="tm-f-note" placeholder="补充说明（可选）" value="${escapeHTML(src.note || "")}"></label>
                <label class="syfe-tm__check"><input type="checkbox" id="tm-f-flow"${src.flowNext !== false ? " checked" : ""}> 完成后自动流转到下一段（行为链）</label>
            </div>
            <div class="syfe-tm__editorfoot">${saveBtn}${cancelBtn}</div>
        </div>`;
    }

    // cycleMeta
    const plan = ed.id ? tm.cycles.find(c => c.id === ed.id) : null;
    const src = plan || ed.prefill || {};
    const color = src.color || TIME_COLORS[2];
    return `<div class="syfe-tm__editor">
        <div class="syfe-tm__editorhead"><b>${plan ? "编辑周期计划" : "新建周期计划"}</b><span class="syfe-pl__small">定义一轮周期有多少天，再按第几天排时间段</span></div>
        <div class="syfe-tm__formgrid">
            <label class="syfe-tm__field"><span>图标</span><input class="b3-text-field syfe-tm__input syfe-tm__iconinput" id="tm-f-icon" maxlength="8" value="${escapeHTML(src.icon || "🔁")}"></label>
            <label class="syfe-tm__field syfe-tm__field--wide"><span>计划名称</span><input class="b3-text-field syfe-tm__input" id="tm-f-name" placeholder="例如：30 天训练周期 / 月度习惯周期" value="${escapeHTML(src.name || "")}"></label>
            <label class="syfe-tm__field"><span>周期天数</span><input class="b3-text-field syfe-tm__input" id="tm-f-days" type="number" min="1" max="366" value="${plan?.periodDays ?? src.periodDays ?? 30}"></label>
            <label class="syfe-tm__field"><span>起始日（锚点）</span><input class="b3-text-field syfe-tm__input" id="tm-f-startdate" type="date" value="${escapeHTML(src.startDate || todayKey())}"></label>
            <label class="syfe-tm__field"><span>颜色</span>${colorPickerHTML(color)}</label>
            <label class="syfe-tm__field syfe-tm__field--wide"><span>说明</span><input class="b3-text-field syfe-tm__input" id="tm-f-note" placeholder="周期目标或说明（可选）" value="${escapeHTML(src.note || "")}"></label>
        </div>
        <div class="syfe-tm__editorfoot">${saveBtn}${cancelBtn}</div>
    </div>`;
}

/** 时间段卡片（时间线列表 / 流转页共用；带 data-tm-date 供操作定位到对应日期） */
function blockCardHTML(b: TimeBlock, date: string, tm: TimeManagementData, compact = false): string {
    const planned = slotMinutes(b.start, b.end);
    const taskName = taskTitleOf(b.taskId);
    const isDoing = b.status === "doing";
    const activeHere = tm.flow && tm.flow.date === date && tm.flow.blockId === b.id;
    const startedAt = activeHere ? tm.flow!.startedAt : b.startedAt;
    const plannedSec = planned * 60;
    const acts: string[] = [];
    if (b.status === "pending") {
        acts.push(`<button type="button" class="b3-button syfe-tm__actbtn syfe-tm__actbtn--primary" data-tm-act="start-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}">▶ 开始</button>`);
        acts.push(`<button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="complete-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}" title="直接完成（不计时）">✓</button>`);
    } else if (b.status === "doing") {
        const flowLabel = b.flowNext && tm.autoFlow ? "✓ 完成并流转" : "✓ 完成";
        acts.push(`<button type="button" class="b3-button syfe-tm__actbtn syfe-tm__actbtn--primary" data-tm-act="complete-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}">${flowLabel}</button>`);
        acts.push(`<button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="skip-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}">⏭ 跳过</button>`);
        acts.push(`<button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="pause-flow" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}">⏸ 暂停</button>`);
    } else {
        acts.push(`<button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="reopen-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}">↺ 重开</button>`);
    }
    acts.push(`<button type="button" class="b3-button syfe-tm__actbtn syfe-tm__flowbtn${b.flowNext ? " is-on" : ""}" data-tm-act="toggle-flow" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}" title="行为链：完成后自动流转到下一待开始时间段">⛓ ${b.flowNext ? "流转开" : "流转关"}</button>`);
    acts.push(`<button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="edit-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}" title="编辑">✎</button>`);
    acts.push(`<button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="del-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}" title="删除">🗑</button>`);
    const progressPct = isDoing && startedAt ? Math.min(100, Math.max(0, ((Date.now() - startedAt) / 1000 / Math.max(1, plannedSec)) * 100)) : (b.status === "done" ? 100 : 0);
    return `<div class="syfe-tm__block syfe-tm__block--${b.status}${compact ? " is-compact" : ""}" data-tm-block-id="${escapeHTML(b.id)}" style="--tm-color:${escapeHTML(b.color)}">
        <div class="syfe-tm__blockbar"></div>
        <div class="syfe-tm__blockmain">
            <div class="syfe-tm__blocktop">
                <span class="syfe-tm__badge syfe-tm__badge--${b.status}">${b.status === "doing" ? "● " : b.status === "done" ? "✓ " : b.status === "skipped" ? "⏭ " : "○ "}${statusLabel(b.status)}</span>
                ${isDoing && startedAt ? `<span class="syfe-tm__timer" data-tm-start="${startedAt}">${fmtElapsedClock((Date.now() - startedAt) / 1000)}</span>` : ""}
                ${b.flowNext ? `<span class="syfe-tm__chain" title="行为链：完成后自动流转到下一段">⛓ 自动流转</span>` : ""}
            </div>
            <div class="syfe-tm__blocktitle">${escapeHTML(b.title)}</div>
            <div class="syfe-tm__blockmeta">
                <span>🕐 ${escapeHTML(blockSpanText(b))}</span>
                <span>· ${formatMinutesCN(planned)}</span>
                ${b.origin !== "manual" ? `<span>· ${originLabel(b.origin)}</span>` : ""}
                ${taskName ? `<span>· 🔗 ${escapeHTML(taskName)}</span>` : ""}
            </div>
            ${b.note ? `<div class="syfe-tm__blocknote">${escapeHTML(b.note)}</div>` : ""}
            ${isDoing && startedAt ? `<div class="syfe-tm__progress"><span data-tm-progress-start="${startedAt}" data-tm-progress-planned="${plannedSec}" style="width:${progressPct.toFixed(1)}%"></span></div>` : ""}
            <div class="syfe-tm__blockacts">${acts.join("")}</div>
        </div>
    </div>`;
}

function activeFlowHTML(tm: TimeManagementData, compact = false): string {
    const f = tm.flow;
    if (!f) return "";
    const plan = tm.dayPlans[f.date];
    const block = plan?.blocks.find(b => b.id === f.blockId);
    if (!block) return "";
    const plannedSec = slotMinutes(block.start, block.end) * 60;
    const elapsed = Math.max(0, (Date.now() - f.startedAt) / 1000);
    const pct = Math.min(100, (elapsed / Math.max(1, plannedSec)) * 100);
    const next = pickNextPendingBlock(plan!.blocks, block.id);
    return `<div class="syfe-tm__active${compact ? " is-big" : ""}" style="--tm-color:${escapeHTML(block.color)}">
        <div class="syfe-tm__activelabel"><span class="syfe-tm__pulse"></span> 正在进行${f.auto ? "（自动流转）" : ""} · ${escapeHTML(formatCN(f.date))} ${weekdayCN(f.date)}</div>
        <div class="syfe-tm__activetitle">${escapeHTML(block.title)}</div>
        <div class="syfe-tm__activemeta">
            <span>🕐 ${escapeHTML(blockSpanText(block))}</span>
            <span>· 已流动 <b class="syfe-tm__timer" data-tm-start="${f.startedAt}">${fmtElapsedClock(elapsed)}</b></span>
            <span>· 计划 ${formatMinutesCN(plannedSec / 60)}</span>
            ${taskTitleOf(block.taskId) ? `<span>· 🔗 ${escapeHTML(taskTitleOf(block.taskId))}</span>` : ""}
        </div>
        <div class="syfe-tm__progress syfe-tm__progress--big"><span data-tm-progress-start="${f.startedAt}" data-tm-progress-planned="${plannedSec}" style="width:${pct.toFixed(1)}%"></span></div>
        ${next ? `<div class="syfe-tm__next">下一段${block.flowNext && tm.autoFlow ? "（完成后自动流转）" : ""}：<b>${escapeHTML(next.title)}</b> · ${escapeHTML(blockSpanText(next))}</div>` : `<div class="syfe-tm__next">这是当前时间线上的最后一段待开始时段</div>`}
        <div class="syfe-tm__activeacts">
            <button type="button" class="b3-button syfe-tm__actbtn syfe-tm__actbtn--primary" data-tm-act="complete-day" data-tm-date="${escapeHTML(f.date)}" data-id="${escapeHTML(block.id)}">${block.flowNext && tm.autoFlow ? "✓ 完成并流转" : "✓ 完成"}</button>
            <button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="skip-day" data-tm-date="${escapeHTML(f.date)}" data-id="${escapeHTML(block.id)}">⏭ 跳过</button>
            <button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="pause-flow">⏸ 暂停</button>
            <button type="button" class="b3-button syfe-tm__actbtn" data-tm-act="goto-day" data-date="${escapeHTML(f.date)}">打开当天时间线 ↗</button>
        </div>
    </div>`;
}

function headerTabsHTML(): string {
    const tabs: Array<[TmTab, string, string]> = [
        ["timeline", "时间线", "🕰️"],
        ["week", "周计划", "📅"],
        ["cycle", "周期计划", "🔁"],
        ["flow", "流转记录", "⛓"],
    ];
    return `<div class="syfe-pl__seg syfe-tm__tabs">${tabs.map(([id, label, icon]) =>
        `<span class="syfe-pl__segitem${tmTab === id ? " is-active" : ""}" data-tm-tab="${id}">${icon} ${label}</span>`).join("")}</div>`;
}

// ==== 时间线 ====

function timelineGridHTML(blocks: TimeBlock[], date: string, tm: TimeManagementData): string {
    const lanes = layoutTimeline(blocks.map(b => ({id: b.id, start: b.start, end: b.end})));
    const blockHTML = blocks.map(b => {
        const sp = slotSpan(b.start, b.end);
        const c = {s: Math.max(0, Math.min(1440, sp.startMin)), e: Math.max(0, Math.min(1440, sp.endMin))};
        if (c.e <= c.s) return "";
        const lane = lanes.get(b.id) || {col: 0, cols: 1};
        const top = (c.s / 60) * HOUR_PX;
        const height = Math.max(22, ((c.e - c.s) / 60) * HOUR_PX - 2);
        const widthPct = 100 / lane.cols;
        const leftPct = lane.col * widthPct;
        const warnOvernight = sp.overnight;
        const statusIcon = b.status === "done" ? "✓ " : b.status === "doing" ? "▶ " : b.status === "skipped" ? "⏭ " : "";
        return `<button type="button" class="syfe-tm__gridblock syfe-tm__gridblock--${b.status}" data-tm-act="edit-day" data-tm-date="${escapeHTML(date)}" data-id="${escapeHTML(b.id)}"
            style="top:${top.toFixed(1)}px;height:${height.toFixed(1)}px;left:calc(${leftPct.toFixed(3)}% + 3px);width:calc(${widthPct.toFixed(3)}% - 6px);--tm-color:${escapeHTML(b.color)}"
            title="${escapeHTML(b.title)} ${escapeHTML(blockSpanText(b))}（点击编辑）">
            <span class="syfe-tm__gridblocktitle">${statusIcon}${escapeHTML(b.title)}</span>
            <span class="syfe-tm__gridblocktime">${escapeHTML(b.start)}–${escapeHTML(warnOvernight && b.end !== "24:00" ? "次日" + b.end : b.end)}</span>
        </button>`;
    }).join("");

    const hourLines = Array.from({length: 24}, (_, h) => {
        const top = h * HOUR_PX;
        const isMajor = h % 2 === 0;
        return `<div class="syfe-tm__hour${isMajor ? " is-major" : ""}" style="top:${top}px">
            <span class="syfe-tm__hourlabel">${pad2(h)}:00</span>
        </div>`;
    }).join("");

    const now = new Date();
    const showNow = isToday(date);
    const nowMin = now.getHours() * 60 + now.getMinutes();
    return `<div class="syfe-tm__gridscroll">
        <div class="syfe-tm__gridinner" data-tm-slot-inner="1" style="height:${GRID_H}px">
            ${hourLines}
            <div class="syfe-tm__gridlane" data-tm-slot-lane="1">${blockHTML}</div>
            ${showNow ? `<div class="syfe-tm__nowline" data-tm-now-line style="top:${((nowMin / 60) * HOUR_PX).toFixed(1)}px"><span class="syfe-tm__nowlabel" data-tm-now-label>现在 ${pad2(now.getHours())}:${pad2(now.getMinutes())}</span></div>` : ""}
        </div>
    </div>`;
}

function timelineTabHTML(tm: TimeManagementData): string {
    const date = tmDate;
    const plan = tm.dayPlans[date];
    const blocks = sortBlocksByStart(plan?.blocks || []);
    const totalMin = blocks.reduce((sum, b) => sum + slotMinutes(b.start, b.end), 0);
    const doneCount = blocks.filter(b => b.status === "done").length;
    const skippedCount = blocks.filter(b => b.status === "skipped").length;
    const doingBlock = blocks.find(b => b.status === "doing");
    const trackedSec = tm.flowLogs.filter(l => l.date === date).reduce((sum, l) => sum + l.durationSec, 0);
    const wdBocks = weekBlocksForWeekday(tm.weekBlocks, weekdayOf(date));
    const cycleEntries = cyclesForDate(tm.cycles, date).filter(c => c.blocks.length > 0);
    const prevDate = addDays(date, -1);
    const prevPlan = tm.dayPlans[prevDate];
    const prevUnfinished = (prevPlan?.blocks || []).filter(b => b.status !== "done").length;
    const prevExists = !!(prevPlan && prevPlan.blocks.length);

    return `<div class="syfe-tm__datebar">
            <div class="syfe-tm__datenav">
                <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="day-nav" data-delta="-1" title="前一天">‹</button>
                <input type="date" class="b3-text-field syfe-tm__dateinput" id="tm-date-input" value="${escapeHTML(date)}">
                <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="day-nav" data-delta="1" title="后一天">›</button>
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="day-today">今天</button>
            </div>
            <div class="syfe-tm__datetitle">${escapeHTML(dayTitle(date))}</div>
            <div class="syfe-tm__statline">
                <span>共 <b>${blocks.length}</b> 段</span>
                <span>· 计划 <b>${formatMinutesCN(totalMin)}</b></span>
                <span>· 已完成 <b>${doneCount}</b>${skippedCount ? ` / 跳过 ${skippedCount}` : ""}</span>
                <span>· 实际流动 <b>${fmtDurationSec(trackedSec)}</b></span>
            </div>
            <div class="syfe-tm__dateacts">
                <button type="button" class="b3-button syfe-tm__minibtn syfe-tm__actbtn--primary" data-tm-act="open-add-day">+ 添加时间段</button>
            </div>
        </div>
        ${activeFlowHTML(tm)}
        <div class="syfe-tm__templatebar">
            ${wdBocks.length ? `<span class="syfe-pl__small">本周计划该星期几有 ${wdBocks.length} 段：</span>
                <button type="button" class="b3-button syfe-tm__minibtn syfe-tm__actbtn--primary" data-tm-act="apply-week-day">套用周计划（${wdBocks.length}）</button>` : ""}
            ${cycleEntries.map(c => `<button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="apply-cycle-day" data-plan="${escapeHTML(c.plan.id)}">${escapeHTML(c.plan.icon)} 套用「${escapeHTML(c.plan.name)}」第${c.dayIndex}天（${c.blocks.length}）</button>`).join("")}
            ${prevExists ? `<button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="copy-prev">复制上一天（${prevPlan!.blocks.length}）</button>` : ""}
            ${prevUnfinished ? `<button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="flow-prev">↪ 昨日未完成流动到今天（${prevUnfinished}）</button>` : ""}
        </div>
        ${tmTab === "timeline" ? "" : ""}
        <div class="syfe-tm__daylayout">
            <div class="syfe-tm__timelinepanel">
                <div class="syfe-tm__panelhead"><b>当天时间线</b><span class="syfe-pl__small">点击已有块编辑，点击空白处快速添加</span></div>
                ${timelineGridHTML(blocks, date, tm)}
            </div>
            <div class="syfe-tm__listpanel">
                <div class="syfe-tm__panelhead"><b>时间段清单</b><span class="syfe-pl__small">${blocks.length ? `完成 ${doneCount}/${blocks.length}` : "还没有安排"}</span></div>
                ${blocks.length
                    ? `<div class="syfe-tm__blocks">${blocks.map(b => blockCardHTML(b, date, tm)).join("")}</div>`
                    : emptyState("这一天还没有时间线", "点击「+ 添加时间段」，或在时间线网格空白处点击，也可以套用周计划 / 周期计划")}
            </div>
        </div>`;
}

// ==== 周计划 ====

function weekBlockCardHTML(b: TimeWeekBlock): string {
    return `<div class="syfe-tm__weekcard" style="--tm-color:${escapeHTML(b.color)}">
        <div class="syfe-tm__weekcardtop">
            <span class="syfe-tm__weektime">${escapeHTML(blockSpanText(b))}</span>
            ${b.flowNext ? `<span title="行为链：自动流转到下一段">⛓</span>` : ""}
        </div>
        <div class="syfe-tm__weekcardtitle">${escapeHTML(b.title)}</div>
        ${b.note ? `<div class="syfe-tm__blocknote">${escapeHTML(b.note)}</div>` : ""}
        ${b.taskId ? `<div class="syfe-tm__blocknote">🔗 ${escapeHTML(taskTitleOf(b.taskId))}</div>` : ""}
        <div class="syfe-tm__weekcardacts">
            <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="edit-week" data-id="${escapeHTML(b.id)}" title="编辑">✎</button>
            <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="del-week" data-id="${escapeHTML(b.id)}" title="删除">🗑</button>
        </div>
    </div>`;
}

function weekTabHTML(tm: TimeManagementData): string {
    const weekStart = getData().settings.weekStart === 0 ? 0 : 1;
    const dates = weekDateKeys(tmWeekAnchor, weekStart);
    const first = dates[0];
    const last = dates[6];
    const totalBlocks = tm.weekBlocks.length;
    return `<div class="syfe-tm__datebar">
            <div class="syfe-tm__datenav">
                <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="week-nav" data-delta="-7" title="上一周">‹</button>
                <input type="date" class="b3-text-field syfe-tm__dateinput" id="tm-week-anchor-input" value="${escapeHTML(tmWeekAnchor)}">
                <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="week-nav" data-delta="7" title="下一周">›</button>
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="week-this">本周</button>
            </div>
            <div class="syfe-tm__datetitle">${escapeHTML(formatCN(first))} – ${escapeHTML(formatCN(last))} ${weekStart === 1 ? "（周一至周日）" : "（周日至周六）"}</div>
            <div class="syfe-tm__statline"><span>周模板共 <b>${totalBlocks}</b> 条</span><span>· 修改后按星期几循环复用</span></div>
            <div class="syfe-tm__dateacts">
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="open-add-week" data-wd="${weekdayOf(tmDate)}">+ 添加周计划</button>
                <button type="button" class="b3-button syfe-tm__minibtn syfe-tm__actbtn--primary" data-tm-act="apply-week-all">套用整周到本周（去重）</button>
            </div>
        </div>
        ${weekEditorInline()}
        <div class="syfe-tm__weekboard">
            ${dates.map(d => {
                const wd = weekdayOf(d);
                const blocks = weekBlocksForWeekday(tm.weekBlocks, wd);
                const actual = tm.dayPlans[d];
                const actualBlocks = actual?.blocks || [];
                const doneCnt = actualBlocks.filter(b => b.status === "done").length;
                return `<div class="syfe-tm__weekcol${isToday(d) ? " is-today" : ""}">
                    <div class="syfe-tm__weekcolhead">
                        <button type="button" class="syfe-tm__weekdate" data-tm-act="goto-day" data-date="${escapeHTML(d)}" title="打开这一天的时间线">
                            <b>${weekdayCN(d)}</b><span>${escapeHTML(fmtDateShort(d))}</span>${isToday(d) ? `<em>今天</em>` : ""}
                        </button>
                        <span class="syfe-tm__weekcount">${blocks.length} 段</span>
                    </div>
                    <div class="syfe-tm__weekcards">
                        ${blocks.length ? blocks.map(weekBlockCardHTML).join("") : `<div class="syfe-tm__weekempty">暂无安排</div>`}
                    </div>
                    <div class="syfe-tm__weekcolfoot">
                        <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="open-add-week" data-wd="${wd}">+ 添加</button>
                        <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="apply-week-to-day" data-date="${escapeHTML(d)}"${blocks.length ? "" : " disabled"}>套用到此日</button>
                    </div>
                    <div class="syfe-tm__weekactual">
                        ${actualBlocks.length ? `当天已展开 ${actualBlocks.length} 段${doneCnt ? ` · 完成 ${doneCnt}` : ""}` : "当天尚未展开"}
                        ${actualBlocks.length ? `<button type="button" class="syfe-tm__linkbtn" data-tm-act="goto-day" data-date="${escapeHTML(d)}">查看时间线 →</button>` : ""}
                    </div>
                </div>`;
            }).join("")}
        </div>
        <div class="syfe-pl__small syfe-tm__hint">提示：周计划是每周循环的模板；套用到具体日期后会生成当天的可执行时间线（已存在的同模板时间段不会重复添加）。</div>`;
}

function weekEditorInline(): string {
    if (tmEditor?.kind !== "week") return "";
    return editorFormHTML(getTimeManagement());
}

// ==== 周期计划 ====

function cycleMetaEditorHTML(): string {
    if (tmEditor?.kind !== "cycleMeta") return "";
    return editorFormHTML(getTimeManagement());
}

function cycleBlockEditorHTML(): string {
    if (tmEditor?.kind !== "cycleBlock") return "";
    return editorFormHTML(getTimeManagement());
}

function cyclePlanSummaryHTML(plan: TimeCyclePlan, tm: TimeManagementData): string {
    const today = todayKey();
    const info = cycleInfoForDate(plan, today);
    const dayBlocks = plan.blocks.filter(b => b.dayIndex === tmCycleDay).sort((a, b) => (parseClock(a.start) ?? 0) - (parseClock(b.start) ?? 0));
    const areaDate = addDays(info.cycleStart, tmCycleDay - 1);
    const dayPlan = tm.dayPlans[areaDate];
    const materialized = (dayPlan?.blocks || []).filter(b => b.origin === "cycle" && b.originId?.startsWith(plan.id + ":"));
    const materializedDone = materialized.filter(b => b.status === "done").length;
    const totalMaterialized = Object.values(tm.dayPlans).reduce((sum, dp) => sum + dp.blocks.filter(b => b.origin === "cycle" && b.originId?.startsWith(plan.id + ":")).length, 0);
    const totalCycleDone = Object.values(tm.dayPlans).reduce((sum, dp) => sum + dp.blocks.filter(b => b.origin === "cycle" && b.originId?.startsWith(plan.id + ":") && b.status === "done").length, 0);
    const daysWithBlocks = Array.from(new Set(plan.blocks.map(b => b.dayIndex))).sort((a, b) => a - b);

    return `<div class="syfe-tm__cyclehead" style="--tm-color:${escapeHTML(plan.color)}">
            <div class="syfe-tm__cycleicon">${escapeHTML(plan.icon)}</div>
            <div class="syfe-tm__cycleinfo">
                <div class="syfe-tm__cycletitle">${escapeHTML(plan.name)} <span class="syfe-tm__freqbadge">每 ${plan.periodDays} 天一轮</span></div>
                <div class="syfe-pl__small">起始日 ${escapeHTML(plan.startDate)}${plan.note ? ` · ${escapeHTML(plan.note)}` : ""}</div>
                <div class="syfe-tm__cycleprogress">
                    当前周期 ${escapeHTML(info.cycleStart)} ~ ${escapeHTML(info.cycleEnd)} ·
                    <b>${info.daysUntilStart > 0 ? `尚未开始（${info.daysUntilStart} 天后开始）` : `第 ${info.dayIndex} / ${plan.periodDays} 天`}</b>
                    · 已展开 ${totalMaterialized} 段${totalCycleDone ? `（完成 ${totalCycleDone}）` : ""}
                </div>
            </div>
            <div class="syfe-tm__cycleacts">
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="edit-cycle-meta" data-plan="${escapeHTML(plan.id)}">✎ 编辑计划</button>
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="apply-cycle-today" data-plan="${escapeHTML(plan.id)}" title="把今天在周期内对应的安排套用到今天时间线">套用到今天（第${info.dayIndex}天）</button>
                <button type="button" class="b3-button syfe-tm__minibtn syfe-tm__actbtn--primary" data-tm-act="apply-cycle-all" data-plan="${escapeHTML(plan.id)}">套用到当前周期</button>
                <button type="button" class="b3-button syfe-tm__minibtn syfe-tm__dangerbtn" data-tm-act="del-cycle" data-plan="${escapeHTML(plan.id)}">删除</button>
            </div>
        </div>
        <div class="syfe-tm__daystrip">
            ${Array.from({length: plan.periodDays}, (_, idx) => {
                const dayNo = idx + 1;
                const d = addDays(info.cycleStart, idx);
                const cnt = plan.blocks.filter(b => b.dayIndex === dayNo).length;
                const dp = tm.dayPlans[d];
                const done = (dp?.blocks || []).filter(b => b.origin === "cycle" && b.originId?.startsWith(plan.id + ":") && b.status === "done").length;
                return `<button type="button" class="syfe-tm__daychip${tmCycleDay === dayNo ? " is-active" : ""}${isToday(d) ? " is-today" : ""}${cnt ? " has-blocks" : ""}" data-tm-act="select-cycle-day" data-day="${dayNo}">
                    <span class="syfe-tm__daychipno">D${dayNo}</span>
                    <span class="syfe-tm__daychipdate">${escapeHTML(fmtDateShort(d))}</span>
                    <span class="syfe-tm__daychipdot">${cnt ? `${cnt} 段` : "—"}${done ? ` ✓${done}` : ""}</span>
                </button>`;
            }).join("")}
        </div>
        <div class="syfe-tm__cycle-dayhead">
            <div><b>周期第 ${tmCycleDay} 天</b> <span class="syfe-pl__small">${escapeHTML(dayTitle(areaDate))}</span></div>
            <div class="syfe-tm__dateacts">
                <button type="button" class="b3-button syfe-tm__minibtn syfe-tm__actbtn--primary" data-tm-act="open-add-cycle-block">+ 添加这个周期日的时间段</button>
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="apply-cycle-day-date" data-date="${escapeHTML(areaDate)}">套用到这一天${materialized.length ? `（已展开 ${materialized.length} 段${materializedDone ? ` / 完成 ${materializedDone}` : ""}）` : ""}</button>
                <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="goto-day" data-date="${escapeHTML(areaDate)}">打开时间线 ↗</button>
            </div>
        </div>
        ${cycleBlockEditorHTML()}
        <div class="syfe-tm__blocks">
            ${dayBlocks.length ? dayBlocks.map((b, i) => `<div class="syfe-tm__block syfe-tm__block--pending" style="--tm-color:${escapeHTML(b.color)}">
                <div class="syfe-tm__blockbar"></div>
                <div class="syfe-tm__blockmain">
                    <div class="syfe-tm__blocktop">
                        <span class="syfe-tm__badge">D${b.dayIndex}</span>
                        ${b.flowNext ? `<span class="syfe-tm__chain">⛓ 自动流转</span>` : ""}
                    </div>
                    <div class="syfe-tm__blocktitle">${escapeHTML(b.title)}</div>
                    <div class="syfe-tm__blockmeta"><span>🕐 ${escapeHTML(blockSpanText(b))}</span><span>· ${formatMinutesCN(slotMinutes(b.start, b.end))}</span>${b.taskId ? `<span>· 🔗 ${escapeHTML(taskTitleOf(b.taskId))}</span>` : ""}</div>
                    ${b.note ? `<div class="syfe-tm__blocknote">${escapeHTML(b.note)}</div>` : ""}
                    <div class="syfe-tm__blockacts">
                        <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="edit-cycle-block" data-plan="${escapeHTML(plan.id)}" data-id="${escapeHTML(b.id)}" title="编辑">✎</button>
                        <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="del-cycle-block" data-plan="${escapeHTML(plan.id)}" data-id="${escapeHTML(b.id)}" title="删除">🗑</button>
                    </div>
                </div>
            </div>`).join("") : emptyState(`第 ${tmCycleDay} 天还没有时间段`, "点「+ 添加这个周期日的时间段」定义这一天每个时间做什么；也可以先切换到其它周期日")}
        </div>
        ${daysWithBlocks.length ? `<details class="syfe-tm__cycleall">
            <summary>查看本周期全部安排（${daysWithBlocks.length} 天 · ${plan.blocks.length} 段）</summary>
            <div class="syfe-tm__cycleallbody">
                ${daysWithBlocks.map(dayNo => {
                    const d = addDays(info.cycleStart, dayNo - 1);
                    const list = plan.blocks.filter(b => b.dayIndex === dayNo).sort((a, b) => (parseClock(a.start) ?? 0) - (parseClock(b.start) ?? 0));
                    return `<div class="syfe-tm__cycleallrow">
                        <button type="button" class="syfe-tm__linkbtn" data-tm-act="select-cycle-day" data-day="${dayNo}">D${dayNo} · ${escapeHTML(fmtDateShort(d))}</button>
                        <div class="syfe-tm__cycleallitems">${list.map(b => `<span class="syfe-tm__cycleallitem" style="--tm-color:${escapeHTML(b.color)}">${escapeHTML(b.start)}–${escapeHTML(b.end)} ${escapeHTML(b.title)}</span>`).join("")}</div>
                    </div>`;
                }).join("")}
            </div>
        </details>` : ""}`;
}

function cycleTabHTML(tm: TimeManagementData): string {
    if (!tmCycleId || !tm.cycles.some(c => c.id === tmCycleId)) {
        tmCycleId = tm.cycles.length ? tm.cycles[0].id : null;
        tmCycleDay = 1;
    }
    const plan = tm.cycles.find(c => c.id === tmCycleId) || null;
    if (plan) {
        tmCycleDay = Math.min(plan.periodDays, Math.max(1, tmCycleDay));
    }
    return `<div class="syfe-tm__cyclebar">
            <div class="syfe-tm__cyclechips">
                ${tm.cycles.map(c => `<button type="button" class="syfe-tm__cyclechip${c.id === tmCycleId ? " is-active" : ""}" data-tm-act="select-cycle" data-plan="${escapeHTML(c.id)}" style="--tm-color:${escapeHTML(c.color)}">${escapeHTML(c.icon)} ${escapeHTML(c.name)} <span>${c.periodDays}天</span></button>`).join("")}
                ${tm.cycles.length ? "" : `<span class="syfe-pl__small">还没有周期计划</span>`}
            </div>
            <button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="new-cycle">+ 新建周期计划</button>
        </div>
        ${cycleMetaEditorHTML()}
        ${!plan
            ? emptyState("还没有周期计划", "定义一定周期做什么：设置周期天数与起始日，再按「周期第几天 + 时间段」安排任务，例如 30 天训练周期、7 天轮班周期")
            : cyclePlanSummaryHTML(plan, tm)}`;
}

// ==== 流转记录 ====

function flowTabHTML(tm: TimeManagementData): string {
    const today = todayKey();
    const todayPlan = tm.dayPlans[today];
    const todayBlocks = sortBlocksByStart(todayPlan?.blocks || []);
    const todayLogs = tm.flowLogs.filter(l => l.date === today);
    const actualSec = todayLogs.reduce((sum, l) => sum + l.durationSec, 0);
    const doneCnt = todayLogs.filter(l => l.result === "done").length;
    const skippedCnt = todayLogs.filter(l => l.result === "skipped").length;
    const plannedDoneSec = todayLogs.filter(l => l.result === "done").reduce((sum, l) => sum + l.plannedSec, 0);
    const firstPending = todayBlocks.find(b => b.status === "pending");
    const logs = tm.flowLogs.slice().sort((a, b) => b.endedAt - a.endedAt).slice(0, 80);
    const groups: Array<{date: string; items: TimeFlowLog[]}> = [];
    for (const l of logs) {
        const g = groups.find(x => x.date === l.date);
        if (g) g.items.push(l);
        else groups.push({date: l.date, items: [l]});
    }

    return `<div class="syfe-tm__flowsettings">
            <div class="syfe-tm__flowsettingstext">
                <b>⛓ 行为链与自动流转</b>
                <span class="syfe-pl__small">开启后，完成当前时间段会自动开始当天时间线上的下一待开始段，并记录实际流动；开启「流转开」的时间段才会接续；暂停/跳过会中断当前链。</span>
            </div>
            <label class="syfe-tm__switch"><input type="checkbox" id="tm-auto-flow"${tm.autoFlow ? " checked" : ""}> 自动流转（无间隙接续下一项）</label>
        </div>
        <div class="syfe-tm__flowstats">
            <div class="syfe-tm__flowstat"><span>今日完成</span><b>${doneCnt} 段</b></div>
            <div class="syfe-tm__flowstat"><span>实际流动</span><b>${fmtDurationSec(actualSec)}</b></div>
            <div class="syfe-tm__flowstat"><span>完成段的计划时长</span><b>${plannedDoneSec ? fmtDurationSec(plannedDoneSec) : "—"}</b></div>
            <div class="syfe-tm__flowstat"><span>跳过</span><b>${skippedCnt} 段</b></div>
        </div>
        ${activeFlowHTML(tm, true)}
        ${!tm.flow ? (firstPending
            ? `<div class="syfe-tm__nextstart">
                <span>下一段待开始：<b>${escapeHTML(firstPending.title)}</b> · ${escapeHTML(blockSpanText(firstPending))}</span>
                <button type="button" class="b3-button syfe-tm__actbtn syfe-tm__actbtn--primary" data-tm-act="start-day" data-tm-date="${today}" data-id="${escapeHTML(firstPending.id)}">▶ 开始并进入流转</button>
            </div>`
            : `<div class="syfe-tm__nextstart"><span>今天还没有待开始的时间段。</span><button type="button" class="b3-button syfe-tm__minibtn" data-tm-act="goto-timeline">去时间线安排 →</button></div>`) : ""}
        <div class="syfe-tm__panelhead syfe-tm__flowhead"><b>今日行为链</b><span class="syfe-pl__small">${todayBlocks.length ? `${todayBlocks.length} 段 · 完成后自动流转到下一段` : "今天暂无时间线"}</span></div>
        ${todayBlocks.length
            ? `<div class="syfe-tm__chainlist">${todayBlocks.map((b, i) => `<div class="syfe-tm__chainitem">
                ${blockCardHTML(b, today, tm, true)}
                ${i < todayBlocks.length - 1 && b.flowNext ? `<div class="syfe-tm__chainarrow">↓ 自动流转到下一段</div>` : ""}
            </div>`).join("")}</div>`
            : emptyState("今天还没有可流转的时间段", "先在「时间线」添加时间段，或套用周计划 / 周期计划")}
        <div class="syfe-tm__panelhead syfe-tm__flowhead"><b>最近流动记录</b>
            ${tm.flowLogs.length ? `<button type="button" class="b3-button syfe-tm__minibtn syfe-tm__dangerbtn" data-tm-act="clear-logs">清空记录</button>` : `<span class="syfe-pl__small">实际开始/结束与完成情况会记在这里</span>`}
        </div>
        ${groups.length ? `<div class="syfe-tm__flowlogs">${groups.map(g => `<div class="syfe-tm__flowloggroup">
            <div class="syfe-pl__small syfe-tm__flowlogdate">${escapeHTML(dayTitle(g.date))}</div>
            ${g.items.map(l => `<div class="syfe-tm__flowlog syfe-tm__flowlog--${l.result}" style="--tm-color:${escapeHTML(l.color)}">
                <span class="syfe-tm__flowdot"></span>
                <div class="syfe-tm__flowlogmain">
                    <div class="syfe-tm__flowlogtitle">${escapeHTML(l.title)} ${l.auto ? `<span class="syfe-tm__autotag">⛓ 自动流转</span>` : ""}</div>
                    <div class="syfe-pl__small">${escapeHTML(fmtTsShort(l.startedAt))} → ${escapeHTML(fmtTsTime(l.endedAt))} · 实际 ${fmtDurationSec(l.durationSec)}${l.plannedSec ? ` / 计划 ${formatMinutesCN(Math.round(l.plannedSec / 60))}` : ""}</div>
                </div>
                <span class="syfe-tm__resulttag syfe-tm__resulttag--${l.result}">${resultLabel(l.result)}</span>
                <button type="button" class="b3-button syfe-tm__iconbtn" data-tm-act="del-log" data-id="${escapeHTML(l.id)}" title="删除这条记录">×</button>
            </div>`).join("")}
        </div>`).join("")}</div>` : emptyState("还没有流动记录", "开始并完成任意时间段后，这里会出现真实的开始/结束时间与用时复盘")}`;
}

function renderBody(tm: TimeManagementData): string {
    if (tmTab === "week") return weekTabHTML(tm);
    if (tmTab === "cycle") return cycleTabHTML(tm);
    if (tmTab === "flow") return flowTabHTML(tm);
    return timelineTabHTML(tm);
}

export function renderTimeline(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    stopTicker();
    const tm = getTimeManagement();
    tmDate = isValidKey(tmDate) ? tmDate : todayKey();
    tmWeekAnchor = isValidKey(tmWeekAnchor) ? tmWeekAnchor : todayKey();
    const body = renderBody(tm);
    const editorHTML = tmTab === "timeline" && tmEditor?.kind === "day" ? editorFormHTML(tm) : "";
    container.innerHTML = `<div class="syfe-tm">
        <div class="syfe-tm__header">
            <div>
                <div class="syfe-tm__title">🕰️ 时间管理</div>
                <div class="syfe-tm__subtitle">时间线 · 一天 / 一周 / 一个周期 · 每个时间做什么 · 行为链流转与流动复盘</div>
            </div>
            ${headerTabsHTML()}
        </div>
        ${editorHTML}
        <div class="syfe-tm__body">
            ${body}
        </div>
    </div>`;

    const root = container.querySelector(".syfe-tm") as HTMLElement | null;
    if (!root) return;

    const rerender = () => renderTimeline(ctx);
    const blockDateOf = (el: HTMLElement): string => el.dataset.tmDate && isValidKey(el.dataset.tmDate) ? el.dataset.tmDate : tmDate;

    // 表单保存
    const saveEditor = () => {
        const ed = tmEditor;
        if (!ed) return;
        const textVal = (sel: string): string => {
            const input = root.querySelector(sel) as HTMLInputElement | HTMLSelectElement | null;
            return input ? String(input.value || "").trim() : "";
        };
        if (ed.kind === "day" || ed.kind === "week" || ed.kind === "cycleBlock") {
            const title = textVal("#tm-f-title");
            if (!title) {
                showMessage("请填写这个时间做什么", 3000);
                return;
            }
            const startRaw = textVal("#tm-f-start");
            const endRaw = textVal("#tm-f-end");
            if (!safeStartEnd(startRaw, endRaw)) return;
            const start = normalizeClock(startRaw, "09:00");
            let end = normalizeClock(endRaw, "10:00");
            if (start === end) {
                showMessage("开始时间和结束时间不能相同", 3000);
                return;
            }
            const color = textVal("#tm-f-color") || TIME_COLORS[0];
            const taskId = textVal("#tm-f-task");
            const note = textVal("#tm-f-note");
            const flowEl = root.querySelector("#tm-f-flow") as HTMLInputElement | null;
            const flowNext = flowEl ? flowEl.checked : true;

            if (ed.kind === "day") {
                const date = ed.date || tmDate;
                const payload = {title, note, color, start, end, taskId: taskId || undefined, flowNext};
                if (ed.id) updateTimeBlock(plugin, date, ed.id, payload);
                else addTimeBlock(plugin, date, payload);
            } else if (ed.kind === "week") {
                const wds = Array.from(root.querySelectorAll(".tm-f-wd:checked")).map(el => Number((el as HTMLInputElement).value)).filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
                if (!wds.length) {
                    showMessage("请至少选择一个生效星期", 3000);
                    return;
                }
                const payload = {title, note, color, start, end, taskId: taskId || undefined, flowNext, weekdays: wds};
                if (ed.id) updateWeekTimeBlock(plugin, ed.id, payload);
                else addWeekTimeBlock(plugin, payload);
            } else {
                const planId = ed.planId || tmCycleId;
                const plan = planId ? tm.cycles.find(c => c.id === planId) : null;
                if (!planId || !plan) {
                    showMessage("找不到所属周期计划", 3000);
                    return;
                }
                const diRaw = Number(textVal("#tm-f-dayindex"));
                const dayIndex = Math.min(plan.periodDays, Math.max(1, Math.round(Number.isFinite(diRaw) ? diRaw : tmCycleDay)));
                const payload = {title, note, color, start, end, taskId: taskId || undefined, flowNext, dayIndex};
                if (ed.id) updateCycleTimeBlock(plugin, planId, ed.id, payload);
                else addCycleTimeBlock(plugin, planId, payload);
                tmCycleDay = dayIndex;
            }
        } else {
            const name = textVal("#tm-f-name");
            if (!name) {
                showMessage("请填写周期计划名称", 3000);
                return;
            }
            const daysRaw = Number(textVal("#tm-f-days"));
            if (!Number.isFinite(daysRaw) || daysRaw < 1 || daysRaw > 366) {
                showMessage("周期天数需在 1–366 之间", 3000);
                return;
            }
            const startDate = textVal("#tm-f-startdate");
            if (!isValidKey(startDate)) {
                showMessage("请选择有效的起始日", 3000);
                return;
            }
            const payload = {
                name,
                icon: textVal("#tm-f-icon") || "🔁",
                color: textVal("#tm-f-color") || TIME_COLORS[2],
                periodDays: Math.round(daysRaw),
                startDate,
                note: textVal("#tm-f-note"),
            };
            if (ed.id) {
                updateTimeCycle(plugin, ed.id, payload);
            } else {
                const created = addTimeCycle(plugin, payload);
                tmCycleId = created.id;
                tmCycleDay = 1;
            }
        }
        tmEditor = null;
        rerender();
    };

    root.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const actEl = target.closest("[data-tm-act]") as HTMLElement | null;
        if (actEl) {
            const act = actEl.dataset.tmAct || "";
            const date = blockDateOf(actEl);
            const id = actEl.dataset.id || "";
            const planId = actEl.dataset.plan || tmCycleId || "";
            const plan = planId ? getTimeManagement().cycles.find(c => c.id === planId) || null : null;
            const wd = Number(actEl.dataset.wd ?? "0");

            if (act === "pick-color") {
                const color = actEl.dataset.color || TIME_COLORS[0];
                const input = root.querySelector("#tm-f-color") as HTMLInputElement | null;
                if (input) input.value = color;
                root.querySelectorAll(".syfe-tm__color").forEach(x => x.classList.remove("is-active"));
                actEl.classList.add("is-active");
                return;
            }
            if (act === "save-editor") {
                saveEditor();
                return;
            }
            if (act === "cancel-editor") {
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "goto-day") {
                const d = actEl.dataset.date || date;
                tmDate = isValidKey(d) ? d : todayKey();
                tmTab = "timeline";
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "goto-timeline") {
                tmTab = "timeline";
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "day-nav") {
                const delta = Number(actEl.dataset.delta) || 0;
                tmDate = addDays(tmDate, delta);
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "day-today") {
                tmDate = todayKey();
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "open-add-day") {
                tmEditor = {kind: "day", date: tmDate, prefill: {start: "09:00", end: "10:00"}};
                rerender();
                return;
            }
            if (act === "edit-day") {
                tmEditor = {kind: "day", date, id};
                tmTab = "timeline";
                if (tmTab === "timeline") tmDate = date;
                rerender();
                return;
            }
            if (act === "del-day") {
                const b = getDayTimePlan(date)?.blocks.find(x => x.id === id);
                confirm("删除时间段", `确定删除“${b?.title || "该时间段"}”？`, () => {
                    deleteTimeBlock(plugin, date, id);
                    if (tmEditor?.kind === "day" && tmEditor.id === id) tmEditor = null;
                    rerender();
                });
                return;
            }
            if (act === "start-day") {
                const ok = startTimeBlock(plugin, date, id);
                if (!ok) showMessage("该时间段已完成，可先点「重开」", 2500);
                rerender();
                return;
            }
            if (act === "complete-day") {
                const res = completeTimeBlock(plugin, date, id);
                if (res) {
                    if (res.next) showMessage(`已完成「${res.block.title}」，自动流转到「${res.next.title}」`, 4500);
                    else if (res.log) showMessage(`已完成「${res.block.title}」`, 2500);
                }
                rerender();
                return;
            }
            if (act === "skip-day") {
                const res = skipTimeBlock(plugin, date, id);
                if (res) {
                    if (res.next) showMessage(`已跳过「${res.block.title}」，自动流转到「${res.next.title}」`, 4500);
                    else showMessage(`已跳过「${res.block.title}」`, 2500);
                }
                rerender();
                return;
            }
            if (act === "pause-flow") {
                pauseTimeFlow(plugin);
                rerender();
                return;
            }
            if (act === "reopen-day") {
                reopenTimeBlock(plugin, date, id);
                rerender();
                return;
            }
            if (act === "toggle-flow") {
                const on = toggleTimeBlockFlow(plugin, date, id);
                showMessage(on ? "已开启该时间段的行为链流转" : "已关闭该时间段的行为链流转", 2000);
                rerender();
                return;
            }
            if (act === "apply-week-day") {
                const n = applyWeekTemplateToDate(plugin, tmDate);
                showMessage(n ? `已套用 ${n} 个周计划时间段到当天` : "该星期几没有周计划，或当天已套用过全部周计划", 3500);
                rerender();
                return;
            }
            if (act === "apply-cycle-day") {
                const n = applyCyclePlanToDate(plugin, planId, tmDate);
                showMessage(n ? `已套用 ${n} 个周期计划时间段到当天` : "当天对应的周期日没有安排，或之前已套用过", 3500);
                rerender();
                return;
            }
            if (act === "copy-prev") {
                const n = copyTimeDayPlan(plugin, addDays(tmDate, -1), tmDate);
                showMessage(n ? `已从上一天复制 ${n} 个时间段（均为待开始）` : "上一天没有可复制的时间段", 3500);
                rerender();
                return;
            }
            if (act === "flow-prev") {
                const n = flowUnfinishedToDate(plugin, addDays(tmDate, -1), tmDate);
                showMessage(n ? `已把昨天 ${n} 个未完成时间段流动到今天` : "昨天没有可流动的未完成时间段（已存在相同安排会自动跳过）", 4000);
                rerender();
                return;
            }
            if (act === "week-nav") {
                const delta = Number(actEl.dataset.delta) || 0;
                tmWeekAnchor = addDays(tmWeekAnchor, delta);
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "week-this") {
                tmWeekAnchor = todayKey();
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "open-add-week") {
                tmEditor = {kind: "week", prefill: {weekdays: [Number.isFinite(wd) ? wd : weekdayOf(tmDate)]}};
                rerender();
                return;
            }
            if (act === "edit-week") {
                tmEditor = {kind: "week", id};
                rerender();
                return;
            }
            if (act === "del-week") {
                const b = tm.weekBlocks.find(x => x.id === id);
                confirm("删除周计划时间段", `确定删除“${b?.title || "该周计划时间段"}”？已套用到具体日期的计划不受影响。`, () => {
                    deleteWeekTimeBlock(plugin, id);
                    if (tmEditor?.kind === "week" && tmEditor.id === id) tmEditor = null;
                    rerender();
                });
                return;
            }
            if (act === "apply-week-all") {
                const n = applyWeekTemplateToWeek(plugin, tmWeekAnchor, getData().settings.weekStart === 0 ? 0 : 1);
                showMessage(n ? `已套用 ${n} 个周计划时间段到本周各天（已存在的不会重复添加）` : "本周各天已包含全部周计划（或周计划为空）", 4000);
                rerender();
                return;
            }
            if (act === "apply-week-to-day") {
                const d = actEl.dataset.date || tmDate;
                const n = applyWeekTemplateToDate(plugin, d);
                showMessage(n ? `已套用 ${n} 个时间段到 ${d}` : `${d} 已包含周计划（或该星期几没有安排）`, 3500);
                rerender();
                return;
            }
            if (act === "new-cycle") {
                tmEditor = {kind: "cycleMeta", prefill: {periodDays: 30, startDate: todayKey()}};
                rerender();
                return;
            }
            if (act === "select-cycle") {
                tmCycleId = planId;
                const p = tm.cycles.find(c => c.id === planId);
                tmCycleDay = p ? cycleInfoForDate(p, todayKey()).dayIndex : 1;
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "edit-cycle-meta") {
                tmEditor = {kind: "cycleMeta", id: planId};
                rerender();
                return;
            }
            if (act === "del-cycle") {
                const p = tm.cycles.find(c => c.id === planId);
                confirm("删除周期计划", `确定删除“${p?.name || "该周期计划"}”？已展开到日时间线的安排会保留为手动计划。`, () => {
                    deleteTimeCycle(plugin, planId);
                    if (tmCycleId === planId) tmCycleId = null;
                    tmEditor = null;
                    rerender();
                });
                return;
            }
            if (act === "select-cycle-day") {
                const day = Math.min(plan?.periodDays || 1, Math.max(1, Number(actEl.dataset.day) || 1));
                tmCycleDay = day;
                tmEditor = null;
                rerender();
                return;
            }
            if (act === "open-add-cycle-block") {
                if (!plan) return;
                tmEditor = {kind: "cycleBlock", planId: plan.id, prefill: {dayIndex: tmCycleDay}};
                rerender();
                return;
            }
            if (act === "edit-cycle-block") {
                tmEditor = {kind: "cycleBlock", planId, id};
                rerender();
                return;
            }
            if (act === "del-cycle-block") {
                const blk = tm.cycles.find(c => c.id === planId)?.blocks.find(b => b.id === id);
                confirm("删除周期时间段", `确定删除“${blk?.title || "该周期时间段"}”？`, () => {
                    deleteCycleTimeBlock(plugin, planId, id);
                    if (tmEditor?.kind === "cycleBlock" && tmEditor.id === id) tmEditor = null;
                    rerender();
                });
                return;
            }
            if (act === "apply-cycle-day-date") {
                if (!plan) return;
                const d = actEl.dataset.date || todayKey();
                const n = applyCyclePlanToDate(plugin, plan.id, d);
                showMessage(n ? `已套用 ${n} 个周期时间段到 ${d}` : `${d} 对应周期日没有安排，或之前已套用过`, 3500);
                rerender();
                return;
            }
            if (act === "apply-cycle-today") {
                if (!plan) return;
                const n = applyCyclePlanToDate(plugin, plan.id, todayKey());
                showMessage(n ? `已套用今天对应的 ${n} 个周期时间段` : "今天对应的周期日没有安排，或之前已套用过", 3500);
                rerender();
                return;
            }
            if (act === "apply-cycle-all") {
                if (!plan) return;
                const res = applyCyclePlanToCurrentCycle(plugin, plan.id, todayKey());
                showMessage(res.added ? `已套用到 ${res.days} 天，共新增 ${res.added} 个周期时间段` : "当前周期各天已包含全部周期安排（或周期计划为空）", 4500);
                rerender();
                return;
            }
            if (act === "del-log") {
                deleteTimeFlowLog(plugin, id);
                rerender();
                return;
            }
            if (act === "clear-logs") {
                confirm("清空流动记录", "确定清空全部实际流动记录？日时间线、周计划和周期计划的数据不会受影响。", () => {
                    clearTimeFlowLogs(plugin);
                    rerender();
                });
                return;
            }
            return;
        }

        const tabEl = target.closest("[data-tm-tab]") as HTMLElement | null;
        if (tabEl?.dataset.tmTab) {
            tmTab = tabEl.dataset.tmTab as TmTab;
            tmEditor = null;
            rerender();
            return;
        }

        // 点击时间线网格空白：按 15 分钟吸附快速添加
        const inner = target.closest("[data-tm-slot-inner]") as HTMLElement | null;
        if (inner && !target.closest(".syfe-tm__gridblock") && tmTab === "timeline") {
            const rect = inner.getBoundingClientRect();
            const y = Math.max(0, Math.min(rect.height - 1, ev.clientY - rect.top));
            const minsRaw = (y / HOUR_PX) * 60;
            const startMin = Math.min(23 * 60 + 45, Math.max(0, Math.floor(minsRaw / 15) * 15));
            const endMin = Math.min(24 * 60, startMin + 60);
            tmEditor = {
                kind: "day",
                date: tmDate,
                prefill: {start: `${pad2(Math.floor(startMin / 60))}:${pad2(startMin % 60)}`, end: endMin >= 24 * 60 ? "23:59" : `${pad2(Math.floor(endMin / 60))}:${pad2(endMin % 60)}`},
            };
            rerender();
            return;
        }
    });

    root.addEventListener("change", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target.id === "tm-auto-flow") {
            const input = target as HTMLInputElement;
            setTimeAutoFlow(plugin, input.checked);
            rerender();
            return;
        }
        if (target.id === "tm-date-input") {
            const v = (target as HTMLInputElement).value;
            if (isValidKey(v)) {
                tmDate = v;
                tmEditor = null;
                rerender();
            }
            return;
        }
        if (target.id === "tm-week-anchor-input") {
            const v = (target as HTMLInputElement).value;
            if (isValidKey(v)) {
                tmWeekAnchor = v;
                tmEditor = null;
                rerender();
            }
            return;
        }
        if (target.id === "tm-f-color") {
            const color = (target as HTMLInputElement).value || TIME_COLORS[0];
            root.querySelectorAll(".syfe-tm__color").forEach(x => {
                x.classList.toggle("is-active", ((x as HTMLElement).dataset.color || "").toLowerCase() === color.toLowerCase());
            });
        }
    });

    root.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return;
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target.closest(".syfe-tm__editor") && target.matches("input.b3-text-field")) {
            ev.preventDefault();
            saveEditor();
        }
    });

    // 恢复时间线滚动位置（今天默认滚到当前时刻附近）
    const gridScroll = root.querySelector(".syfe-tm__gridscroll") as HTMLElement | null;
    if (gridScroll) {
        if (tmGridScrollDate === tmDate && tmGridScroll !== null) {
            gridScroll.scrollTop = tmGridScroll;
        } else if (isToday(tmDate)) {
            const now = new Date();
            gridScroll.scrollTop = Math.max(0, ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_PX - 180);
            tmGridScroll = gridScroll.scrollTop;
            tmGridScrollDate = tmDate;
        } else {
            tmGridScrollDate = tmDate;
            tmGridScroll = 0;
            gridScroll.scrollTop = 0;
        }
        gridScroll.addEventListener("scroll", () => {
            tmGridScroll = gridScroll.scrollTop;
            tmGridScrollDate = tmDate;
        });
    }

    // 实时更新：进行中用时 / 进度条 / 当前时间线
    const active = !!tm.flow;
    const tick = () => {
        if (!container.isConnected || !container.querySelector(".syfe-tm")) {
            stopTicker();
            return;
        }
        const now = Date.now();
        root.querySelectorAll<HTMLElement>("[data-tm-start]").forEach(el => {
            const start = Number(el.dataset.tmStart || "0");
            if (start > 0) el.textContent = fmtElapsedClock((now - start) / 1000);
        });
        root.querySelectorAll<HTMLElement>("[data-tm-progress-start]").forEach(el => {
            const start = Number(el.dataset.tmProgressStart || "0");
            const planned = Math.max(1, Number(el.dataset.tmProgressPlanned || "1"));
            const pct = Math.max(0, Math.min(100, ((now - start) / 1000 / planned) * 100));
            el.style.width = pct.toFixed(1) + "%";
        });
        if (tmTab === "timeline" && isToday(tmDate)) {
            const d = new Date(now);
            const min = d.getHours() * 60 + d.getMinutes();
            const line = root.querySelector(".syfe-tm__nowline") as HTMLElement | null;
            if (line) line.style.top = ((min / 60) * HOUR_PX).toFixed(1) + "px";
            const label = root.querySelector("[data-tm-now-label]") as HTMLElement | null;
            if (label) label.textContent = `现在 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        }
    };
    tick();
    tmTicker = window.setInterval(tick, active ? 1000 : 30000);
}