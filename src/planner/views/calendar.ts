// 大日历视图:月网格里看任务、习惯打卡、专注记录、倒数日。
//
// 与其他视图的关系:纯只读聚合(store 现查,不缓存),数据变了靠外层
// PLANNER_CHANGED_EVENT 整视图重绘。点击某天在下方展开当日明细。
// 月份/选中日的浏览状态存模块级变量 —— 同一会话内切走再切回来不丢位置。
import {Dialog, showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {getData, getHabits, getTasks, completeTask, getCheckin, getProject, updateTask, addTask, addCountdown} from "../store";
import {Countdown, DateKey, Task} from "../types";
import {
    addDays,
    addMonths,
    dateKey,
    formatCN,
    isToday,
    monthStart,
    parseKey,
    todayKey,
    weekdayOf,
} from "../dates";
import {escapeHTML, readLocalTextFile} from "../ui-common";
import {
    buildPlannerIcs,
    buildTaskReschedulePatch,
    buildTaskResizePatch,
    fmtHHMM,
    parseHHMM,
    parsePlannerIcs,
    snapSlotMinute,
    taskDropSlot,
    taskSlotEnd,
    taskSlotStart,
} from "../task-time";
import {openTaskDialog} from "../dialogs";
import {defaultGistFilename, loadGistConfig, publishIcsToGist, saveGistConfig, verifyGistToken, type GistIcsConfig} from "../../utils/gist-ics";
import {openEntry} from "../../components/entry-menu";
import {dayKeyOf, diffSnapshots, loadVaultLog, scanVaultSignatures} from "../../utils/vault-log";

/** 浏览状态:当前月(以该月任意一天的 key 表示)与选中的日子 */
let viewMonthAnchor = dateKey();
let selectedDay: DateKey | null = null;
let calMode: "month" | "week" | "day" | "list" = "month";

function calendarModeSegHTML(): string {
    const items: Array<[typeof calMode, string]> = [
        ["month", "月历"], ["week", "周日程"], ["day", "日视图"], ["list", "日程列表"],
    ];
    return `<span class="syfe-pl__seg">${items.map(([mode, label]) =>
        `<span class="syfe-pl__segitem${calMode === mode ? " is-active" : ""}" data-cal-mode="${mode}">${label}</span>`).join("")}</span>`;
}

function switchCalendarMode(value: string): void {
    calMode = value === "week" ? "week" : value === "day" ? "day" : value === "list" ? "list" : "month";
}

const WEEKDAY_LABELS_SUN_FIRST = ["日", "一", "二", "三", "四", "五", "六"];

function calIsoWeekNumber(d: Date): number {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const dayNum = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return Math.ceil((((t.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
}

function calConfig(): {HOUR_START: number; HOUR_END: number; PX_PER_HOUR: number; hours: number} {
    const s = getData().settings;
    const HOUR_START = Math.min(23, Math.max(0, Math.round(Number(s.calStartHour ?? 8))));
    let HOUR_END = Math.min(24, Math.max(1, Math.round(Number(s.calEndHour ?? 22))));
    if (HOUR_END <= HOUR_START) HOUR_END = Math.min(24, HOUR_START + 1);
    const PX_PER_HOUR = Math.min(120, Math.max(28, Math.round(Number(s.calHourHeight ?? 46))));
    return {HOUR_START, HOUR_END, PX_PER_HOUR, hours: HOUR_END - HOUR_START};
}

function layoutOverlapping<T extends {s: number; e: number}>(items: T[]): Array<T & {col: number; cols: number}> {
    const sorted = items.slice().sort((a, b) => a.s - b.s || b.e - a.e);
    const colEnds: number[] = [];
    const placed = sorted.map(it => {
        let col = colEnds.findIndex(end => end <= it.s);
        if (col < 0) {
            col = colEnds.length;
            colEnds.push(it.e);
        } else {
            colEnds[col] = it.e;
        }
        return {...it, col, cols: 1};
    });
    let start = 0;
    while (start < placed.length) {
        let end = start + 1;
        let maxEnd = placed[start].e;
        while (end < placed.length && placed[end].s < maxEnd) {
            maxEnd = Math.max(maxEnd, placed[end].e);
            end++;
        }
        const cols = Math.max(...placed.slice(start, end).map(x => x.col)) + 1;
        for (let k = start; k < end; k++) placed[k].cols = cols;
        start = end;
    }
    return placed;
}

function timeBlocksHTML(dayTasks: Task[], cfg: {HOUR_START: number; HOUR_END: number; PX_PER_HOUR: number}): string {
    const raw: Array<{t: Task; s: number; e: number; origS: number; origE: number}> = [];
    for (const t of dayTasks) {
        const s0 = taskSlotStart(t);
        if (s0 === null) continue;
        const e0 = taskSlotEnd(t) ?? s0 + 60;
        if (s0 >= cfg.HOUR_END * 60 || e0 <= cfg.HOUR_START * 60) continue;
        const clampS = Math.max(cfg.HOUR_START * 60, s0);
        const clampE = Math.min(cfg.HOUR_END * 60, Math.max(e0, clampS + 15));
        raw.push({t, s: clampS, e: clampE, origS: s0, origE: e0});
    }
    return layoutOverlapping(raw).map(({t, s, e, origS, origE, col, cols}) => {
        const top = ((s - cfg.HOUR_START * 60) / 60) * cfg.PX_PER_HOUR;
        const height = Math.max(24, ((e - s) / 60) * cfg.PX_PER_HOUR);
        const proj = getProject(t.projectId);
        const color = proj?.color || (t.priority >= 3 ? "#e03131" : "#4c8bff");
        const startLabel = t.scheduledTime || formatMinuteOfDay(origS);
        const endLabel = t.endTime || formatMinuteOfDay(origE);
        const widthPct = 100 / cols;
        const leftPct = col * widthPct;
        return `<div class="syfe-pl__wblock${t.status === "done" ? " is-done" : ""}" draggable="true" style="top:${top.toFixed(1)}px;height:${height.toFixed(1)}px;left:calc(${leftPct.toFixed(3)}% + 2px);width:calc(${widthPct.toFixed(3)}% - 4px);right:auto;--blk:${escapeHTML(color)}" data-week-task="${escapeHTML(t.id)}" data-week-duration="${Math.max(15, Math.round(origE - origS))}" data-block-cols="${cols}" data-block-col="${col}" title="${escapeHTML(t.title)} ${escapeHTML(startLabel)}–${escapeHTML(endLabel)}（拖动改期，拖底边调整时长）">
            <span class="syfe-pl__wblk-time">${escapeHTML(startLabel)}–${escapeHTML(endLabel)}</span>
            <span class="syfe-pl__wblk-title">${escapeHTML(t.title)}</span>
            <div class="syfe-pl__wresize" draggable="false" data-week-resize="${escapeHTML(t.id)}" title="拖动调整结束时间"></div>
        </div>`;
    }).join("");
}

interface WeekDragState {
    taskId: string;
    grabOffsetMin: number;
    durationMin: number;
}

let weekDragState: WeekDragState | null = null;
let suppressTimeGridClickUntil = 0;

function clearWeekDropUI(root: ParentNode): void {
    root.querySelectorAll(".syfe-pl__weeklane.is-drop-target").forEach(el => el.classList.remove("is-drop-target"));
    root.querySelectorAll(".syfe-pl__wdroppreview").forEach(el => el.remove());
    root.querySelectorAll(".syfe-pl__wblock.is-dragging, .syfe-pl__wchip.is-dragging").forEach(el => el.classList.remove("is-dragging"));
}

/** 点击时间网格空白处：按吸附后的时间预填并打开新建任务对话框 */
function openSlotTaskDialog(ctx: ViewCtx, day: string, rawMinute: number): void {
    const cfg = calConfig();
    const step = 15;
    const dayStart = cfg.HOUR_START * 60;
    const dayEnd = cfg.HOUR_END * 60;
    const maxStart = Math.max(dayStart, dayEnd - step);
    let start = snapSlotMinute(rawMinute, step);
    start = Math.max(dayStart, Math.min(maxStart, start));
    const end = Math.min(dayEnd, start + 60);
    openTaskDialog(ctx.plugin, undefined, () => renderCalendar(ctx), {
        due: day,
        scheduledTime: fmtHHMM(start),
        endTime: fmtHHMM(end),
        estimatedMinutes: Math.max(5, end - start),
    });
}

/** 周/日视图共用：时间网格拖拽改期、拖底边调时长、点击空档新建、全天任务拖入安排时段 */
function attachTimeGridInteractions(ctx: ViewCtx, section: HTMLElement): void {
    // 拖拽缩放手柄不应触发打开任务对话框
    section.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        if (target?.closest?.("[data-week-resize]")) {
            ev.preventDefault();
            ev.stopPropagation();
        }
    }, true);

    const hitLane = (target: HTMLElement): {lane: HTMLElement; day: string} | null => {
        const lane = target?.closest?.(".syfe-pl__weeklane") as HTMLElement | null;
        if (!lane) return null;
        const col = lane.closest("[data-week-col-day]") as HTMLElement | null;
        const day = col?.dataset.weekColDay;
        return day ? {lane, day} : null;
    };

    section.addEventListener("click", (ev) => {
        if (Date.now() < suppressTimeGridClickUntil) return;
        const target = ev.target as HTMLElement;
        if (!target || target.closest("[data-week-task]") || target.closest("[data-cal-act]") || target.closest("[data-cal-mode]")) return;
        const hit = hitLane(target);
        if (!hit) return;
        const cfg = calConfig();
        const rect = hit.lane.getBoundingClientRect();
        const rawMinute = cfg.HOUR_START * 60 + ((ev.clientY - rect.top) / cfg.PX_PER_HOUR) * 60;
        openSlotTaskDialog(ctx, hit.day, rawMinute);
    });

    section.addEventListener("dragstart", (ev) => {
        const target = ev.target as HTMLElement;
        if (!target || target.closest("[data-week-resize]")) {
            ev.preventDefault();
            return;
        }
        const taskEl = target.closest("[data-week-task]") as HTMLElement | null;
        const taskId = taskEl?.dataset.weekTask;
        if (!taskEl || !taskId) return;
        const task = getTasks().find(t => t.id === taskId);
        if (!task) {
            ev.preventDefault();
            return;
        }
        const cfg = calConfig();
        let grabOffsetMin = 0;
        let durationMin = task.estimatedMinutes && task.estimatedMinutes > 0 ? task.estimatedMinutes : 60;
        if (taskEl.classList.contains("syfe-pl__wblock")) {
            const rect = taskEl.getBoundingClientRect();
            const y = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
            grabOffsetMin = (y / cfg.PX_PER_HOUR) * 60;
            const s = taskSlotStart(task);
            const e = taskSlotEnd(task);
            if (s !== null && e !== null && e > s) durationMin = e - s;
        }
        weekDragState = {taskId, grabOffsetMin, durationMin};
        taskEl.classList.add("is-dragging");
        if (ev.dataTransfer) {
            ev.dataTransfer.effectAllowed = "move";
            try {
                ev.dataTransfer.setData("text/plain", taskId);
            } catch {
                // 部分环境不允许写 DataTransfer，状态已保存在 weekDragState
            }
        }
    });

    section.addEventListener("dragover", (ev) => {
        if (!weekDragState) return;
        const hit = hitLane(ev.target as HTMLElement);
        if (!hit) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        const cfg = calConfig();
        const rect = hit.lane.getBoundingClientRect();
        const rawMinute = cfg.HOUR_START * 60 + ((ev.clientY - rect.top) / cfg.PX_PER_HOUR) * 60;
        const slot = taskDropSlot({estimatedMinutes: weekDragState.durationMin}, rawMinute, {
            dayStartMin: cfg.HOUR_START * 60,
            dayEndMin: cfg.HOUR_END * 60,
            durationMin: weekDragState.durationMin,
            grabOffsetMin: weekDragState.grabOffsetMin,
            step: 15,
        });
        section.querySelectorAll(".syfe-pl__weeklane.is-drop-target").forEach(l => {
            if (l !== hit.lane) l.classList.remove("is-drop-target");
        });
        section.querySelectorAll(".syfe-pl__wdroppreview").forEach(el => {
            if (el.parentElement !== hit.lane) el.remove();
        });
        hit.lane.classList.add("is-drop-target");
        let preview = hit.lane.querySelector(".syfe-pl__wdroppreview") as HTMLElement | null;
        if (!preview) {
            preview = document.createElement("div");
            preview.className = "syfe-pl__wdroppreview";
            hit.lane.appendChild(preview);
        }
        preview.style.top = `${((slot.startMin - cfg.HOUR_START * 60) / 60 * cfg.PX_PER_HOUR).toFixed(1)}px`;
        preview.style.height = `${Math.max(18, ((slot.endMin - slot.startMin) / 60 * cfg.PX_PER_HOUR)).toFixed(1)}px`;
        preview.textContent = `${fmtHHMM(slot.startMin)}–${fmtHHMM(slot.endMin)}`;
        preview.dataset.dropDay = hit.day;
        preview.dataset.dropStart = fmtHHMM(slot.startMin);
        preview.dataset.dropEnd = fmtHHMM(slot.endMin);
    });

    section.addEventListener("dragleave", (ev) => {
        if (!weekDragState) return;
        const target = ev.target as HTMLElement;
        const lane = target?.closest?.(".syfe-pl__weeklane") as HTMLElement | null;
        if (!lane) return;
        const rel = ev.relatedTarget as Node | null;
        if (rel && lane.contains(rel)) return;
        lane.classList.remove("is-drop-target");
        lane.querySelectorAll(".syfe-pl__wdroppreview").forEach(el => el.remove());
    });

    section.addEventListener("drop", (ev) => {
        if (!weekDragState) return;
        const hit = hitLane(ev.target as HTMLElement);
        if (!hit) return;
        ev.preventDefault();
        const drag = weekDragState;
        weekDragState = null;
        clearWeekDropUI(section);
        const task = getTasks().find(t => t.id === drag.taskId);
        if (!task) return;
        const cfg = calConfig();
        const rect = hit.lane.getBoundingClientRect();
        const rawMinute = cfg.HOUR_START * 60 + ((ev.clientY - rect.top) / cfg.PX_PER_HOUR) * 60;
        const slot = taskDropSlot(task, rawMinute, {
            dayStartMin: cfg.HOUR_START * 60,
            dayEndMin: cfg.HOUR_END * 60,
            durationMin: drag.durationMin,
            grabOffsetMin: drag.grabOffsetMin,
            step: 15,
        });
        suppressTimeGridClickUntil = Date.now() + 300;
        updateTask(ctx.plugin, task.id, buildTaskReschedulePatch(task, hit.day, slot.startMin, slot.endMin));
        renderCalendar(ctx);
    });

    section.addEventListener("dragend", () => {
        weekDragState = null;
        clearWeekDropUI(section);
        suppressTimeGridClickUntil = Date.now() + 250;
    });

    section.addEventListener("pointerdown", (ev) => {
        const target = ev.target as HTMLElement;
        const handle = target?.closest?.("[data-week-resize]") as HTMLElement | null;
        if (!handle) return;
        const block = handle.closest("[data-week-task]") as HTMLElement | null;
        const taskId = block?.dataset.weekTask;
        if (!block || !taskId) return;
        const task = getTasks().find(t => t.id === taskId);
        const startMin = task ? taskSlotStart(task) : null;
        if (!task || startMin === null) return;
        ev.preventDefault();
        ev.stopPropagation();
        suppressTimeGridClickUntil = Date.now() + 400;
        const cfg = calConfig();
        const visualStart = Math.max(startMin, cfg.HOUR_START * 60);
        const origEndRaw = taskSlotEnd(task) ?? startMin + 60;
        const origEnd = Math.max(visualStart + 15, Math.min(cfg.HOUR_END * 60, origEndRaw));
        const startY = ev.clientY;
        const timeEl = block.querySelector(".syfe-pl__wblk-time") as HTMLElement | null;
        let curEnd = origEnd;
        block.classList.add("is-resizing");
        try {
            handle.setPointerCapture(ev.pointerId);
        } catch {
            // 合成 PointerEvent 可能没有活动指针，window 监听仍可完成缩放
        }
        const onMove = (me: PointerEvent) => {
            const deltaMin = ((me.clientY - startY) / cfg.PX_PER_HOUR) * 60;
            let end = snapSlotMinute(origEnd + deltaMin, 15);
            end = Math.max(visualStart + 15, Math.min(cfg.HOUR_END * 60, end));
            curEnd = end;
            const visualHeight = Math.max(24, ((end - visualStart) / 60) * cfg.PX_PER_HOUR);
            block.style.height = `${visualHeight.toFixed(1)}px`;
            if (timeEl) timeEl.textContent = `${fmtHHMM(startMin)}–${fmtHHMM(end)}`;
        };
        const onUp = () => finish(true);
        const onCancel = () => finish(false);
        const finish = (commit: boolean) => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
            block.classList.remove("is-resizing");
            try {
                handle.releasePointerCapture(ev.pointerId);
            } catch {
                // 忽略未捕获的合成指针
            }
            if (commit && curEnd !== origEnd) {
                suppressTimeGridClickUntil = Date.now() + 300;
                const patch = buildTaskResizePatch(startMin, curEnd, 15);
                if (patch) {
                    updateTask(ctx.plugin, task.id, patch);
                    renderCalendar(ctx);
                }
            } else {
                const e = taskSlotEnd(task) ?? startMin + 60;
                const visualEnd = Math.max(visualStart + 15, Math.min(cfg.HOUR_END * 60, e));
                const visualHeight = Math.max(24, ((visualEnd - visualStart) / 60) * cfg.PX_PER_HOUR);
                block.style.height = `${visualHeight.toFixed(1)}px`;
                if (timeEl) timeEl.textContent = `${task.scheduledTime || fmtHHMM(startMin)}–${task.endTime || fmtHHMM(e)}`;
            }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
    });
}

export function renderCalendar(ctx: ViewCtx): void {
    const {container, plugin} = ctx;
    const settings = getData().settings;
    const weekStart = settings.weekStart;
    const today = todayKey();
    if (!selectedDay) selectedDay = today;

    const anchor = parseKey(viewMonthAnchor);
    const year = anchor.getFullYear();
    const month = anchor.getMonth();
    const first = monthStart(viewMonthAnchor);
    // 网格从周起始日开始,铺满 42 格(6 行),含前后月补位
    const gridStartOffset = (weekdayOf(first) - weekStart + 7) % 7;
    const gridStart = addDays(first, -gridStartOffset);

    const tasksByDay = tasksByDate();
    const habitsByDay = habitsByDate();
    const focusByDay = focusMinutesByDate();
    const countdowns = getData().countdowns;

    const weekdayHeads = Array.from({length: 7}, (_, i) => WEEKDAY_LABELS_SUN_FIRST[(i + weekStart) % 7]);
    const showWeekNumbers = settings.calShowWeekNumbers !== false;
    const hideWeekends = settings.calHideWeekends === true;
    const visibleOffsets: number[] = [];
    for (let i = 0; i < 7; i++) {
        const wd = (weekStart + i) % 7;
        if (hideWeekends && (wd === 0 || wd === 6)) continue;
        visibleOffsets.push(i);
    }
    const visibleWeekdayHeads = visibleOffsets.map(i => weekdayHeads[i]);
    const gridCols = `${showWeekNumbers ? "24px " : ""}repeat(${visibleOffsets.length}, minmax(0, 1fr))`;

    if (calMode === "week") {
        renderWeekView(ctx, weekStart);
        return;
    }
    if (calMode === "day") {
        renderDayView(ctx);
        return;
    }
    if (calMode === "list") {
        renderListView(ctx);
        return;
    }

    let cellsHTML = "";
    for (let w = 0; w < 6; w++) {
        const rowStart = addDays(gridStart, w * 7);
        if (showWeekNumbers) {
            cellsHTML += `<div class="syfe-pl__cal-weeknum" title="ISO 周号">W${calIsoWeekNumber(parseKey(rowStart))}</div>`;
        }
        for (const off of visibleOffsets) {
            const key = addDays(gridStart, w * 7 + off);
            const d = parseKey(key);
            const inMonth = d.getFullYear() === year && d.getMonth() === month;
            const classes = ["syfe-pl__cal-cell"];
            if (!inMonth) classes.push("is-other");
            if (isToday(key)) classes.push("is-today");
            if (key === selectedDay) classes.push("is-selected");
            cellsHTML += `
                <div class="${classes.join(" ")}" data-day="${key}">
                    <div class="syfe-pl__cal-daynum">${d.getDate()}</div>
                    ${dayMarkersHTML(key, tasksByDay, habitsByDay, focusByDay, countdowns)}
                </div>`;
        }
    }

    container.innerHTML = `
        <div class="syfe-pl__section" id="syfe-pl-calendar">
            <div class="syfe-pl__sechead">
                <span class="syfe-pl__sectitle">日历</span>
                <span class="syfe-pl__cal-month">${year} 年 ${month + 1} 月 <span class="syfe-pl__small">W${calIsoWeekNumber(parseKey(first))}</span></span>
                <span class="fn__flex-1"></span>
                ${calendarModeSegHTML()}
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="prev">‹</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="next">›</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="today">今天</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="ics" title="导出任务与倒数日到 .ics 日历文件">导出 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="import-ics" title="从 .ics 日历文件导入任务与倒数日（也可直接粘贴内容）">导入 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="gist" title="发布到私密 GitHub Gist，生成可订阅的 ICS 链接">发布到 Gist</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="newtask">+ 新建日程</button>
            </div>
            <div class="syfe-pl__cal-weekdays" style="grid-template-columns:${gridCols}">
                ${showWeekNumbers ? `<div class="syfe-pl__cal-weeknumhead" title="ISO 周号">周</div>` : ""}
                ${visibleWeekdayHeads.map(w => `<div class="syfe-pl__cal-weekday">${w}</div>`).join("")}
            </div>
            <div class="syfe-pl__cal-grid" style="grid-template-columns:${gridCols}">${cellsHTML}</div>
            <div class="syfe-pl__cal-detail" id="syfe-pl-cal-detail"></div>
        </div>`;

    const section = container.querySelector("#syfe-pl-calendar") as HTMLElement;

    section.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const act = (target.closest("[data-cal-act]") as HTMLElement | null)?.dataset.calAct;
        if (act === "prev") {
            viewMonthAnchor = addMonths(viewMonthAnchor, -1);
            renderCalendar(ctx);
            return;
        }
        if (act === "next") {
            viewMonthAnchor = addMonths(viewMonthAnchor, 1);
            renderCalendar(ctx);
            return;
        }
        if (act === "today") {
            viewMonthAnchor = todayKey();
            selectedDay = todayKey();
            renderCalendar(ctx);
            return;
        }
        if (act === "ics") {
            exportCalendarIcs();
            return;
        }
        if (act === "import-ics") {
            openIcsImportDialog(plugin, () => renderCalendar(ctx));
            return;
        }
        if (act === "gist") {
            openGistPublishDialog(plugin);
            return;
        }
        if (act === "newtask") {
            openTaskDialog(plugin, undefined, () => renderCalendar(ctx));
            return;
        }
        const modeEl = target.closest("[data-cal-mode]") as HTMLElement | null;
        if (modeEl?.dataset.calMode) {
            switchCalendarMode(modeEl.dataset.calMode);
            renderCalendar(ctx);
            return;
        }
        const cell = target.closest(".syfe-pl__cal-cell") as HTMLElement | null;
        if (cell?.dataset.day) {
            selectedDay = cell.dataset.day;
            section.querySelectorAll(".syfe-pl__cal-cell").forEach(c => c.classList.toggle("is-selected", (c as HTMLElement).dataset.day === selectedDay));
            renderDayDetail(plugin, section.querySelector(".syfe-pl__cal-detail") as HTMLElement, selectedDay);
        }
    });

    renderDayDetail(plugin, section.querySelector(".syfe-pl__cal-detail") as HTMLElement, selectedDay);
}

// ==== 每日聚合 ====

interface DayTask {
    task: Task;
}

function tasksByDate(): Map<DateKey, DayTask[]> {
    const out = new Map<DateKey, DayTask[]>();
    for (const t of getTasks()) {
        if (!t.due) continue;
        const list = out.get(t.due) || [];
        list.push({task: t});
        out.set(t.due, list);
    }
    return out;
}

function habitsByDate(): Map<DateKey, {name: string; icon: string; color: string; count: number; target: number}[]> {
    const out = new Map<DateKey, {name: string; icon: string; color: string; count: number; target: number}[]>();
    const habits = getHabits();
    for (const key of Object.keys(getData().checkins)) {
        const days = getData().checkins[key] || {};
        for (const day of Object.keys(days)) {
            const c = days[day];
            if (!c || c.count <= 0) continue;
            const h = habits.find(x => x.id === key);
            if (!h) continue;
            const list = out.get(day) || [];
            list.push({name: h.name, icon: h.icon, color: h.color, count: c.count, target: h.target});
            out.set(day, list);
        }
    }
    return out;
}

function focusMinutesByDate(): Map<DateKey, number> {
    const out = new Map<DateKey, number>();
    for (const s of getData().sessions) {
        out.set(s.dateKey, (out.get(s.dateKey) || 0) + s.seconds / 60);
    }
    return out;
}

/** 倒数日在某年某月的落点(每年重复的按同年同月日取;普通项只认原始日期) */
function countdownOccurrenceInMonth(cd: Countdown, year: number, month: number): DateKey | null {
    const d = parseKey(cd.date);
    if (cd.repeatYearly) {
        if (d.getMonth() !== month) return null;
        const candidate = `${year}-${String(month + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        return candidate;
    }
    if (d.getFullYear() !== year || d.getMonth() !== month) return null;
    return cd.date;
}

function dayMarkersHTML(
    key: DateKey,
    tasksByDay: Map<DateKey, DayTask[]>,
    habitsByDay: Map<DateKey, {name: string; icon: string; color: string; count: number; target: number}[]>,
    focusByDay: Map<DateKey, number>,
    countdowns: Countdown[],
): string {
    const parts: string[] = [];
    const tasks = (tasksByDay.get(key) || []).slice(0, 3);
    for (const {task} of tasks) {
        const done = task.status === "done";
        parts.push(`<div class="syfe-pl__cal-task${done ? " is-done" : ""}">${escapeHTML(task.title)}</div>`);
    }
    const extraTasks = (tasksByDay.get(key) || []).length - tasks.length;
    if (extraTasks > 0) {
        parts.push(`<div class="syfe-pl__cal-task syfe-pl__cal-more">+${extraTasks}</div>`);
    }
    const habits = habitsByDay.get(key) || [];
    if (habits.length > 0) {
        parts.push(`<div class="syfe-pl__cal-dots">${habits.map(h =>
            `<span class="syfe-pl__cal-dot" title="${escapeHTML(h.name)} ${h.count}/${h.target}" style="background:${h.color}"></span>`).join("")}</div>`);
    }
    const minutes = Math.round(focusByDay.get(key) || 0);
    if (minutes > 0) {
        parts.push(`<div class="syfe-pl__cal-focus" title="专注 ${minutes} 分钟">🍅${minutes >= 60 ? Math.round(minutes / 60 * 10) / 10 + "h" : minutes + "m"}</div>`);
    }
    const anchor = parseKey(key);
    const cds = countdowns.map(cd => ({cd, at: countdownOccurrenceInMonth(cd, anchor.getFullYear(), anchor.getMonth())}))
        .filter(x => x.at === key);
    if (cds.length > 0) {
        parts.push(`<div class="syfe-pl__cal-cd" title="${escapeHTML(cds.map(x => x.cd.title).join(" / "))}">📌</div>`);
    }
    return parts.length ? `<div class="syfe-pl__cal-markers">${parts.join("")}</div>` : "";
}

// ==== 周日程视图（时间块） ====

function renderWeekView(ctx: ViewCtx, weekStart: number): void {
    const {container, plugin} = ctx;
    const settings = getData().settings;
    const today = todayKey();
    const anchor = selectedDay || today;
    const offset = (weekdayOf(anchor) - weekStart + 7) % 7;
    const start = addDays(anchor, -offset);
    const allDays = Array.from({length: 7}, (_, i) => addDays(start, i));
    const hideWeekends = settings.calHideWeekends === true;
    const days = hideWeekends
        ? allDays.filter(day => { const wd = weekdayOf(day); return wd !== 0 && wd !== 6; })
        : allDays;
    const tasks = getTasks();
    const countdowns = getData().countdowns;
    const cfg = calConfig();
    const {HOUR_START, HOUR_END, PX_PER_HOUR, hours} = cfg;

    const colsHTML = days.map(day => {
        const dayTasks = tasks.filter(t => t.due === day);
        const timed = dayTasks.filter(t => taskSlotStart(t) !== null);
        const untimed = dayTasks.filter(t => taskSlotStart(t) === null);
        const blocks = timeBlocksHTML(timed, cfg);
        const cds = countdowns.filter(cd => cd.date === day
            || (cd.repeatYearly && parseKey(cd.date).getMonth() === parseKey(day).getMonth() && parseKey(cd.date).getDate() === parseKey(day).getDate()));
        const allDay = `${cds.map(cd => `<div class="syfe-pl__wchip is-cd" title="${escapeHTML(cd.title)}">📌 ${escapeHTML(cd.title)}</div>`).join("")}
            ${untimed.slice(0, 4).map(t => `<div class="syfe-pl__wchip${t.status === "done" ? " is-done" : ""}" draggable="true" data-week-untimed="1" data-week-task="${escapeHTML(t.id)}" title="${escapeHTML(t.title)}（拖到时间网格安排时段）">${escapeHTML(t.title)}</div>`).join("")}
            ${untimed.length > 4 ? `<div class="syfe-pl__small">+${untimed.length - 4} 项</div>` : ""}`;
        return `<div class="syfe-pl__weekcol${isToday(day) ? " is-today" : ""}${day === selectedDay ? " is-selected" : ""}" data-week-col-day="${day}">
            <div class="syfe-pl__weekhead" data-week-day="${day}">
                <span>${WEEKDAY_LABELS_SUN_FIRST[weekdayOf(day)]}</span><b>${Number(day.slice(8, 10))}</b>
            </div>
            <div class="syfe-pl__weekallday">${allDay}</div>
            <div class="syfe-pl__weeklane" style="height:${hours * PX_PER_HOUR}px">${blocks}</div>
        </div>`;
    }).join("");
    const timeLabels = Array.from({length: hours + 1}, (_, i) => `<div class="syfe-pl__weekhour" style="height:${PX_PER_HOUR}px">${String(HOUR_START + i).padStart(2, "0")}:00</div>`).join("");
    const weekNo = calIsoWeekNumber(parseKey(start));

    container.innerHTML = `
        <div class="syfe-pl__section" id="syfe-pl-calendar">
            <div class="syfe-pl__sechead">
                <span class="syfe-pl__sectitle">周日程</span>
                <span class="syfe-pl__cal-month">${start} ~ ${allDays[6]} · W${weekNo}</span>
                <span class="fn__flex-1"></span>
                ${calendarModeSegHTML()}
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="prev">‹</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="next">›</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="today">今天</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="ics">导出 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="import-ics" title="从 .ics 日历文件导入任务与倒数日（也可直接粘贴内容）">导入 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="gist" title="发布到私密 GitHub Gist，生成可订阅的 ICS 链接">发布到 Gist</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="newtask">+ 新建日程</button>
            </div>
            <div class="syfe-pl__weekwrap">
                <div class="syfe-pl__weektimes">
                    <div class="syfe-pl__weektimehead"></div>
                    <div class="syfe-pl__weektimeallday"></div>
                    ${timeLabels}
                </div>
                <div class="syfe-pl__weekcols" data-week-cols="${days.length}" style="grid-template-columns:repeat(${days.length}, minmax(112px, 1fr));min-width:${days.length * 113}px">${colsHTML}</div>
            </div>
            <div class="syfe-pl__small syfe-pl__weekhint">点击空白时段按该时间新建任务；拖动时间块改期，拖动块底边调整时长，拖动全天任务到时间网格安排时段；点击时间块编辑任务；重叠日程自动分列并排显示；没有计划时段的任务显示在日期下方；显示 ${String(HOUR_START).padStart(2, "0")}:00–${String(HOUR_END).padStart(2, "0")}:00 时段。</div>
        </div>`;

    const section = container.querySelector("#syfe-pl-calendar") as HTMLElement;
    section.addEventListener("click", (ev) => {
        if (Date.now() < suppressTimeGridClickUntil) return;
        const target = ev.target as HTMLElement;
        const act = (target.closest("[data-cal-act]") as HTMLElement | null)?.dataset.calAct;
        if (act === "prev" || act === "next") {
            selectedDay = addDays(anchor, act === "prev" ? -7 : 7);
            viewMonthAnchor = selectedDay;
            renderCalendar(ctx);
            return;
        }
        if (act === "today") {
            selectedDay = todayKey();
            viewMonthAnchor = todayKey();
            renderCalendar(ctx);
            return;
        }
        if (act === "ics") {
            exportCalendarIcs();
            return;
        }
        if (act === "import-ics") {
            openIcsImportDialog(plugin, () => renderCalendar(ctx));
            return;
        }
        if (act === "gist") {
            openGistPublishDialog(plugin);
            return;
        }
        if (act === "newtask") {
            openTaskDialog(plugin, undefined, () => renderCalendar(ctx));
            return;
        }
        const modeEl = target.closest("[data-cal-mode]") as HTMLElement | null;
        if (modeEl?.dataset.calMode) {
            switchCalendarMode(modeEl.dataset.calMode);
            renderCalendar(ctx);
            return;
        }
        const block = target.closest("[data-week-task]") as HTMLElement | null;
        if (block?.dataset.weekTask) {
            const task = getTasks().find(t => t.id === block.dataset.weekTask);
            if (task) openTaskDialog(plugin, task, () => renderCalendar(ctx));
            return;
        }
        const head = target.closest("[data-week-day]") as HTMLElement | null;
        if (head?.dataset.weekDay) {
            selectedDay = head.dataset.weekDay;
            renderCalendar(ctx);
        }
    });
    attachTimeGridInteractions(ctx, section);
}

// ==== 日视图（单日时间块） ====

function renderDayView(ctx: ViewCtx): void {
    const {container, plugin} = ctx;
    const today = todayKey();
    const day = selectedDay || today;
    const tasks = getTasks().filter(t => t.due === day);
    const timed = tasks.filter(t => taskSlotStart(t) !== null);
    const untimed = tasks.filter(t => taskSlotStart(t) === null);
    const countdowns = getData().countdowns;
    const cds = countdowns.filter(cd => cd.date === day
        || (cd.repeatYearly && parseKey(cd.date).getMonth() === parseKey(day).getMonth() && parseKey(cd.date).getDate() === parseKey(day).getDate()));
    const cfg = calConfig();
    const {HOUR_START, HOUR_END, PX_PER_HOUR, hours} = cfg;
    const blocks = timeBlocksHTML(timed, cfg);

    const allDay = `${cds.map(cd => `<div class="syfe-pl__wchip is-cd" title="${escapeHTML(cd.title)}">📌 ${escapeHTML(cd.title)}</div>`).join("")}
        ${untimed.slice(0, 6).map(t => `<div class="syfe-pl__wchip${t.status === "done" ? " is-done" : ""}" draggable="true" data-week-untimed="1" data-week-task="${escapeHTML(t.id)}" title="${escapeHTML(t.title)}（拖到时间网格安排时段）">${escapeHTML(t.title)}</div>`).join("")}
        ${untimed.length > 6 ? `<div class="syfe-pl__small">+${untimed.length - 6} 项</div>` : ""}`;
    const timeLabels = Array.from({length: hours + 1}, (_, i) => `<div class="syfe-pl__weekhour" style="height:${PX_PER_HOUR}px">${String(HOUR_START + i).padStart(2, "0")}:00</div>`).join("");

    container.innerHTML = `
        <div class="syfe-pl__section" id="syfe-pl-calendar">
            <div class="syfe-pl__sechead">
                <span class="syfe-pl__sectitle">日视图</span>
                <span class="syfe-pl__cal-month">${escapeHTML(formatCN(day))}${isToday(day) ? " · 今天" : ""}</span>
                <span class="fn__flex-1"></span>
                ${calendarModeSegHTML()}
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="prev">‹</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="next">›</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="today">今天</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="ics">导出 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="import-ics" title="从 .ics 日历文件导入任务与倒数日（也可直接粘贴内容）">导入 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="gist" title="发布到私密 GitHub Gist，生成可订阅的 ICS 链接">发布到 Gist</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="newtask">+ 新建日程</button>
            </div>
            <div class="syfe-pl__weekwrap">
                <div class="syfe-pl__weektimes">
                    <div class="syfe-pl__weektimehead"></div>
                    <div class="syfe-pl__weektimeallday"></div>
                    ${timeLabels}
                </div>
                <div class="syfe-pl__weekcols syfe-pl__weekcols--day">
                    <div class="syfe-pl__weekcol${isToday(day) ? " is-today" : ""}" data-week-col-day="${day}">
                        <div class="syfe-pl__weekhead">
                            <span>周${WEEKDAY_LABELS_SUN_FIRST[weekdayOf(day)]}</span><b>${Number(day.slice(8, 10))}</b>
                        </div>
                        <div class="syfe-pl__weekallday">${allDay}</div>
                        <div class="syfe-pl__weeklane" style="height:${hours * PX_PER_HOUR}px">${blocks}</div>
                    </div>
                </div>
            </div>
            <div class="syfe-pl__cal-detail" id="syfe-pl-cal-detail"></div>
            <div class="syfe-pl__small syfe-pl__weekhint">点击空白时段按该时间新建任务；拖动时间块改期，拖动块底边调整时长，拖动全天任务到时间网格安排时段；点击时间块编辑任务；重叠日程自动分列并排显示；下方汇总当天习惯打卡与专注时长。显示 ${String(HOUR_START).padStart(2, "0")}:00–${String(HOUR_END).padStart(2, "0")}:00 时段。</div>
        </div>`;

    const section = container.querySelector("#syfe-pl-calendar") as HTMLElement;
    section.addEventListener("click", (ev) => {
        if (Date.now() < suppressTimeGridClickUntil) return;
        const target = ev.target as HTMLElement;
        const act = (target.closest("[data-cal-act]") as HTMLElement | null)?.dataset.calAct;
        if (act === "prev" || act === "next") {
            selectedDay = addDays(day, act === "prev" ? -1 : 1);
            viewMonthAnchor = selectedDay;
            renderCalendar(ctx);
            return;
        }
        if (act === "today") {
            selectedDay = todayKey();
            viewMonthAnchor = todayKey();
            renderCalendar(ctx);
            return;
        }
        if (act === "ics") {
            exportCalendarIcs();
            return;
        }
        if (act === "import-ics") {
            openIcsImportDialog(plugin, () => renderCalendar(ctx));
            return;
        }
        if (act === "gist") {
            openGistPublishDialog(plugin);
            return;
        }
        if (act === "newtask") {
            openTaskDialog(plugin, undefined, () => renderCalendar(ctx));
            return;
        }
        const modeEl = target.closest("[data-cal-mode]") as HTMLElement | null;
        if (modeEl?.dataset.calMode) {
            switchCalendarMode(modeEl.dataset.calMode);
            renderCalendar(ctx);
            return;
        }
        const block = target.closest("[data-week-task]") as HTMLElement | null;
        if (block?.dataset.weekTask) {
            const task = getTasks().find(t => t.id === block.dataset.weekTask);
            if (task) openTaskDialog(plugin, task, () => renderCalendar(ctx));
        }
    });
    attachTimeGridInteractions(ctx, section);
    renderDayDetail(plugin, section.querySelector("#syfe-pl-cal-detail") as HTMLElement, day);
}

function formatMinuteOfDay(total: number): string {
    const mins = Math.max(0, Math.min(24 * 60 - 1, Math.round(total)));
    return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}

// ==== 日程列表视图（30 天议程） ====

function renderListView(ctx: ViewCtx): void {
    const {container, plugin} = ctx;
    const today = todayKey();
    const anchor = selectedDay || today;
    const start = anchor;
    const end = addDays(start, 29);
    const tasks = getTasks();
    const countdowns = getData().countdowns;
    const groups: string[] = [];

    for (let i = 0; i < 30; i++) {
        const day = addDays(start, i);
        const dayTasks = tasks.filter(t => t.due === day).slice().sort((a, b) =>
            String(a.scheduledTime || a.dueTime || "99:99").localeCompare(String(b.scheduledTime || b.dueTime || "99:99")));
        const cds = countdowns.filter(cd => cd.date === day
            || (cd.repeatYearly && parseKey(cd.date).getMonth() === parseKey(day).getMonth() && parseKey(cd.date).getDate() === parseKey(day).getDate()));
        if (!dayTasks.length && !cds.length) continue;
        const rows: string[] = [];
        for (const cd of cds) {
            rows.push(`<div class="syfe-pl__agenda-row is-cd">
                <span class="syfe-pl__agenda-time">📌</span>
                <span class="syfe-pl__agenda-title">${escapeHTML(cd.title)}</span>
            </div>`);
        }
        for (const t of dayTasks) {
            const done = t.status === "done";
            const timeText = t.scheduledTime
                ? `${t.scheduledTime}${t.endTime ? "–" + t.endTime : ""}`
                : (t.dueTime || "全天");
            rows.push(`<div class="syfe-pl__agenda-row" data-task="${escapeHTML(t.id)}">
                <input type="checkbox" class="b3-checkbox" data-list-task="${escapeHTML(t.id)}" ${done ? "checked" : ""}>
                <span class="syfe-pl__agenda-time">${escapeHTML(timeText)}</span>
                <span class="syfe-pl__agenda-title${done ? " is-done" : ""}" data-list-edit="${escapeHTML(t.id)}">${escapeHTML(t.title)}</span>
            </div>`);
        }
        groups.push(`<div class="syfe-pl__agenda-day${isToday(day) ? " is-today" : ""}">
            <div class="syfe-pl__agenda-date">${escapeHTML(formatCN(day))}${isToday(day) ? " · 今天" : ""}<span class="syfe-pl__small">${dayTasks.length} 项日程${cds.length ? ` · ${cds.length} 个纪念日` : ""}</span></div>
            <div class="syfe-pl__agenda-rows">${rows.join("")}</div>
        </div>`);
    }

    container.innerHTML = `
        <div class="syfe-pl__section" id="syfe-pl-calendar">
            <div class="syfe-pl__sechead">
                <span class="syfe-pl__sectitle">日程列表</span>
                <span class="syfe-pl__cal-month">${start} ~ ${end}</span>
                <span class="fn__flex-1"></span>
                ${calendarModeSegHTML()}
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="prev">‹</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="next">›</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="today">今天</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="ics">导出 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="import-ics" title="从 .ics 日历文件导入任务与倒数日（也可直接粘贴内容）">导入 ICS</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="gist" title="发布到私密 GitHub Gist，生成可订阅的 ICS 链接">发布到 Gist</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-cal-act="newtask">+ 新建日程</button>
            </div>
            <div class="syfe-pl__agenda">
                ${groups.length ? groups.join("") : `<div class="syfe-pl__detail-empty">这 30 天没有日程安排</div>`}
            </div>
            <div class="syfe-pl__small syfe-pl__weekhint">列表按日期汇总 30 天内的任务与倒数日；勾选可直接完成，点击标题可编辑任务。</div>
        </div>`;

    const section = container.querySelector("#syfe-pl-calendar") as HTMLElement;
    section.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const act = (target.closest("[data-cal-act]") as HTMLElement | null)?.dataset.calAct;
        if (act === "prev" || act === "next") {
            selectedDay = addDays(start, act === "prev" ? -30 : 30);
            viewMonthAnchor = selectedDay;
            renderCalendar(ctx);
            return;
        }
        if (act === "today") {
            selectedDay = todayKey();
            viewMonthAnchor = todayKey();
            renderCalendar(ctx);
            return;
        }
        if (act === "ics") {
            exportCalendarIcs();
            return;
        }
        if (act === "import-ics") {
            openIcsImportDialog(plugin, () => renderCalendar(ctx));
            return;
        }
        if (act === "gist") {
            openGistPublishDialog(plugin);
            return;
        }
        if (act === "newtask") {
            openTaskDialog(plugin, undefined, () => renderCalendar(ctx));
            return;
        }
        const modeEl = target.closest("[data-cal-mode]") as HTMLElement | null;
        if (modeEl?.dataset.calMode) {
            switchCalendarMode(modeEl.dataset.calMode);
            renderCalendar(ctx);
            return;
        }
        const edit = target.closest("[data-list-edit]") as HTMLElement | null;
        if (edit?.dataset.listEdit) {
            const task = getTasks().find(t => t.id === edit.dataset.listEdit);
            if (task) openTaskDialog(plugin, task, () => renderCalendar(ctx));
        }
    });
    section.addEventListener("change", (ev) => {
        const input = (ev.target as HTMLElement).closest("[data-list-task]") as HTMLInputElement | null;
        if (!input?.dataset.listTask) return;
        const t = getTasks().find(x => x.id === input.dataset.listTask);
        if (t) completeTask(plugin, t.id, t.status !== "done");
    });
}

function exportCalendarIcs(): void {
    const ics = buildPlannerIcs(getTasks(), getData().countdowns);
    try {
        const blob = new Blob([ics], {type: "text/calendar;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `siyuan-planner-${todayKey()}.ics`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        showMessage("已导出 ICS 日历文件", 1800, "info");
    } catch (e) {
        showMessage(`导出 ICS 失败：${(e as Error)?.message || e}`, 2200, "error");
    }
}

function openIcsImportDialog(plugin: any, onDone?: () => void): void {
    const dialog = new Dialog({
        title: "导入 ICS 日历",
        width: "640px",
        height: "600px",
        content: `<div class="b3-dialog__content syfe-ics-import">
            <div class="syfe-orphan__hint">从 .ics 文件导入日程：带「倒数日 · / 纪念日 ·」前缀或导入标记的归入倒数日（支持 RRULE 每年重复），其余归入任务日程；定时事件保留开始/结束时间，已完成状态会保留；重复日程自动跳过。</div>
            <label class="syfe-gist__row" style="margin:10px 0"><span>选择文件</span><input type="file" class="fn__flex-1" id="syfe-ics-file" accept=".ics,text/calendar" /></label>
            <textarea class="b3-text-field fn__block" id="syfe-ics-text" placeholder="也可以直接粘贴 .ics 文本（BEGIN:VCALENDAR … END:VCALENDAR）" style="min-height:230px;width:100%;resize:vertical;box-sizing:border-box;font-family:monospace"></textarea>
            <div class="syfe-orphan__status" id="syfe-ics-status" style="margin-top:8px">选择 .ics 文件或粘贴内容后点击导入</div>
            <div class="syfe-orphan__status" id="syfe-ics-result" style="margin-top:4px;font-weight:600"></div>
            <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">
                <button class="b3-button b3-button--cancel" id="syfe-ics-cancel">关闭</button>
                <button class="b3-button b3-button--text" id="syfe-ics-import">导入</button>
            </div>
        </div>`,
    });
    const fileEl = dialog.element.querySelector("#syfe-ics-file") as HTMLInputElement;
    const textEl = dialog.element.querySelector("#syfe-ics-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-ics-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-ics-result") as HTMLElement;
    const importBtn = dialog.element.querySelector("#syfe-ics-import") as HTMLButtonElement;

    const refreshPreview = () => {
        const raw = textEl.value;
        if (!raw.trim()) {
            statusEl.textContent = "选择 .ics 文件或粘贴内容后点击导入";
            return;
        }
        try {
            const parsed = parsePlannerIcs(raw);
            const cds = parsed.events.filter(e => e.countdown).length;
            statusEl.textContent = `识别到 ${parsed.events.length} 个日程（任务 ${parsed.events.length - cds}、倒数日 ${cds}）`
                + `${parsed.skippedNoDate ? `，忽略无日期 ${parsed.skippedNoDate}` : ""}`
                + `${parsed.skippedCancelled ? `，忽略已取消 ${parsed.skippedCancelled}` : ""}`;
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
            statusEl.textContent = "请选择 .ics 文件或粘贴 .ics 内容";
            return;
        }
        let parsed: ReturnType<typeof parsePlannerIcs>;
        try {
            parsed = parsePlannerIcs(raw);
        } catch (e) {
            statusEl.textContent = `解析失败：${(e as Error)?.message || e}`;
            return;
        }
        if (!parsed.events.length) {
            statusEl.textContent = `没有可导入的 VEVENT 日程${parsed.skippedNoDate ? `（忽略无日期 ${parsed.skippedNoDate}）` : ""}`;
            return;
        }
        const existingTaskKeys = new Set(getTasks().map(t => `${t.due ?? ""}|${t.scheduledTime || t.dueTime || ""}|${t.title}`));
        const existingCdKeys = new Set(getData().countdowns.map(c => `${c.date}|${c.title}`));
        let tasksAdded = 0;
        let cdsAdded = 0;
        let dup = 0;
        for (const ev of parsed.events) {
            if (ev.countdown) {
                const key = `${ev.date}|${ev.summary}`;
                if (existingCdKeys.has(key)) {
                    dup++;
                    continue;
                }
                existingCdKeys.add(key);
                addCountdown(plugin, {
                    title: ev.summary,
                    date: ev.date,
                    kind: ev.countdownKind,
                    repeatYearly: ev.yearly,
                    note: ev.description,
                });
                cdsAdded++;
            } else {
                const key = `${ev.date}|${ev.time}|${ev.summary}`;
                if (existingTaskKeys.has(key)) {
                    dup++;
                    continue;
                }
                existingTaskKeys.add(key);
                addTask(plugin, {
                    title: ev.summary,
                    note: ev.description,
                    due: ev.date,
                    scheduledTime: ev.time || undefined,
                    endTime: ev.endTime || undefined,
                    estimatedMinutes: ev.estimatedMinutes,
                    status: ev.done ? "done" : "todo",
                });
                tasksAdded++;
            }
        }
        const summary = `导入完成：任务 ${tasksAdded}、倒数日 ${cdsAdded}`
            + `${dup ? `，跳过重复 ${dup}` : ""}`
            + `${parsed.skippedNoDate ? `，忽略无日期 ${parsed.skippedNoDate}` : ""}`
            + `${parsed.skippedCancelled ? `，忽略已取消 ${parsed.skippedCancelled}` : ""}`;
        resultEl.textContent = summary;
        statusEl.textContent = "可继续导入，或关闭对话框查看日历";
        showMessage(summary, 3500, "info");
        if (tasksAdded || cdsAdded) onDone?.();
    });
    dialog.element.querySelector("#syfe-ics-cancel")?.addEventListener("click", () => dialog.destroy());
    refreshPreview();
}

function openGistPublishDialog(plugin: any): void {
    let cfg: GistIcsConfig = {};
    let publishing = false;
    const dialog = new Dialog({
        title: "发布日程到 GitHub Gist（ICS 订阅）",
        width: "620px",
        height: "520px",
        content: `<div class="b3-dialog__content syfe-gist">
            <div class="syfe-orphan__hint">把当前规划器任务与倒数日生成的 .ics 发布到<strong>私密</strong> GitHub Gist；拿到 Raw 链接后可在系统日历 / 手机日历中订阅。Token 需要 gist 权限，只保存在本机插件数据。</div>
            <label class="syfe-gist__row"><span>GitHub Token</span><input type="password" class="b3-text-field fn__flex-1" id="syfe-gist-token" autocomplete="off" placeholder="ghp_… 或 github_pat_…" /></label>
            <label class="syfe-gist__row"><span>Gist ID</span><input class="b3-text-field fn__flex-1" id="syfe-gist-id" placeholder="留空则新建 Gist；填入已有 ID 则更新" /></label>
            <label class="syfe-gist__row"><span>文件名</span><input class="b3-text-field fn__flex-1" id="syfe-gist-file" value="${defaultGistFilename()}" /></label>
            <div class="syfe-gist__bar">
                <span class="syfe-orphan__status" id="syfe-gist-status">正在读取配置…</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-gist-test">测试 Token</button>
                <button class="b3-button b3-button--outline" id="syfe-gist-publish">发布到 Gist</button>
            </div>
            <div class="syfe-gist__result" id="syfe-gist-result" hidden>
                <div class="syfe-gist__label">订阅 Raw 链接</div>
                <div class="syfe-gist__row"><input class="b3-text-field fn__flex-1" id="syfe-gist-raw" readonly /><button class="b3-button b3-button--text" id="syfe-gist-copy">复制</button></div>
                <div class="syfe-gist__row"><a id="syfe-gist-open" target="_blank" rel="noopener noreferrer">在 GitHub 打开这个 Gist ↗</a></div>
                <div class="syfe-orphan__status" id="syfe-gist-meta"></div>
            </div>
        </div>`,
    });
    const tokenEl = dialog.element.querySelector("#syfe-gist-token") as HTMLInputElement;
    const idEl = dialog.element.querySelector("#syfe-gist-id") as HTMLInputElement;
    const fileEl = dialog.element.querySelector("#syfe-gist-file") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-gist-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-gist-result") as HTMLElement;
    const rawEl = dialog.element.querySelector("#syfe-gist-raw") as HTMLInputElement;
    const openEl = dialog.element.querySelector("#syfe-gist-open") as HTMLAnchorElement;
    const metaEl = dialog.element.querySelector("#syfe-gist-meta") as HTMLElement;
    const testBtn = dialog.element.querySelector("#syfe-gist-test") as HTMLButtonElement;
    const publishBtn = dialog.element.querySelector("#syfe-gist-publish") as HTMLButtonElement;
    const collect = (): GistIcsConfig => ({
        token: tokenEl.value.trim(),
        gistId: idEl.value.trim(),
        filename: fileEl.value.trim() || defaultGistFilename(),
        htmlUrl: cfg.htmlUrl,
        rawUrl: cfg.rawUrl,
        updatedAt: cfg.updatedAt,
    });
    const showResult = (res: {gistId?: string; htmlUrl?: string; rawUrl?: string; updatedAt?: number}) => {
        if (res.gistId) idEl.value = res.gistId;
        if (res.rawUrl) rawEl.value = res.rawUrl;
        if (res.htmlUrl) openEl.href = res.htmlUrl;
        resultEl.hidden = !res.rawUrl;
        const when = res.updatedAt ? new Date(res.updatedAt).toLocaleString("zh-CN", {hour12: false}) : "";
        metaEl.textContent = when ? `最近发布：${when}` : "";
    };
    void (async () => {
        cfg = await loadGistConfig(plugin);
        tokenEl.value = cfg.token || "";
        idEl.value = cfg.gistId || "";
        fileEl.value = cfg.filename || defaultGistFilename();
        showResult(cfg);
        statusEl.textContent = cfg.rawUrl ? "已加载上次发布配置" : "填写 Token 后可直接发布（留空 Gist ID 会新建）";
    })();
    testBtn.addEventListener("click", async () => {
        const token = tokenEl.value.trim();
        if (!token) {
            statusEl.textContent = "请先填写 GitHub Token";
            return;
        }
        testBtn.disabled = true;
        statusEl.textContent = "正在验证 Token…";
        try {
            const info = await verifyGistToken(token);
            statusEl.textContent = info.hasGistScope
                ? `Token 有效：@${info.login}（含 gist 权限）`
                : `Token 有效：@${info.login}，但未勾选 gist 权限，发布可能失败`;
        } catch (e) {
            statusEl.textContent = `验证失败：${(e as Error)?.message || e}`;
        } finally {
            testBtn.disabled = false;
        }
    });
    publishBtn.addEventListener("click", async () => {
        if (publishing) return;
        const cur = collect();
        if (!cur.token) {
            statusEl.textContent = "请先填写 GitHub Token";
            return;
        }
        publishing = true;
        publishBtn.disabled = true;
        testBtn.disabled = true;
        statusEl.textContent = "正在生成 .ics 并发布到 Gist…";
        try {
            const ics = buildPlannerIcs(getTasks(), getData().countdowns);
            const res = await publishIcsToGist(cur.token, cur.gistId || undefined, ics, cur.filename);
            cfg = {...cur, ...res, gistId: res.id, updatedAt: Date.now()};
            await saveGistConfig(plugin, cfg);
            showResult(cfg);
            statusEl.textContent = `已发布成功（${ics.length} 字符）`;
            showMessage("已发布到 GitHub Gist", 2500, "info");
        } catch (e) {
            statusEl.textContent = `发布失败：${(e as Error)?.message || e}`;
            showMessage(`发布失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            publishing = false;
            publishBtn.disabled = false;
            testBtn.disabled = false;
        }
    });
    dialog.element.querySelector("#syfe-gist-copy")?.addEventListener("click", async () => {
        if (!rawEl.value) return;
        try {
            await navigator.clipboard.writeText(rawEl.value);
            showMessage("已复制 Raw 链接", 1800, "info");
        } catch {
            rawEl.select();
            showMessage("已选中链接，请按 Ctrl+C 复制", 2200, "info");
        }
    });
}

// ==== 选中日的明细 ====

function renderDayDetail(plugin: any, host: HTMLElement, day: DateKey): void {
    if (!host) return;
    const tasks = getTasks().filter(t => t.due === day);
    const habits = getHabits().map(h => ({h, c: getCheckin(h.id, day)?.count ?? 0})).filter(x => x.c > 0);
    const minutes = Math.round((getData().sessions.filter(s => s.dateKey === day).reduce((acc, s) => acc + s.seconds, 0)) / 60);
    const cds = getData().countdowns.filter(cd => cd.date === day || (cd.repeatYearly && parseKey(cd.date).getMonth() === parseKey(day).getMonth() && parseKey(cd.date).getDate() === parseKey(day).getDate()));

    const rows: string[] = [];
    for (const {task} of tasks.map(t => ({task: t}))) {
        const done = task.status === "done";
        rows.push(`
            <div class="syfe-pl__detail-row" data-task="${task.id}">
                <input type="checkbox" class="b3-checkbox" data-detail-task="${task.id}" ${done ? "checked" : ""}>
                <span class="syfe-pl__detail-task${done ? " is-done" : ""}">${escapeHTML(task.title)}</span>
                ${task.scheduledTime ? `<span class="syfe-pl__detail-time">🕒 ${escapeHTML(task.scheduledTime)}${task.endTime ? `–${escapeHTML(task.endTime)}` : ""}</span>` : task.dueTime ? `<span class="syfe-pl__detail-time">${task.dueTime}</span>` : ""}
            </div>`);
    }
    for (const {h, c} of habits) {
        rows.push(`<div class="syfe-pl__detail-row"><span class="syfe-pl__detail-dot" style="background:${h.color}"></span>${escapeHTML(h.icon)} ${escapeHTML(h.name)} <span class="syfe-pl__detail-time">${c}/${h.target} ${escapeHTML(h.unit)}</span></div>`);
    }
    if (minutes > 0) {
        rows.push(`<div class="syfe-pl__detail-row"><span>⏱️ 专注 ${minutes} 分钟</span></div>`);
    }
    for (const cd of cds) {
        rows.push(`<div class="syfe-pl__detail-row"><span>📌 ${escapeHTML(cd.title)}</span></div>`);
    }
    if (rows.length === 0) {
        rows.push(`<div class="syfe-pl__detail-empty">这一天没有安排</div>`);
    }

    host.innerHTML = `
        <div class="syfe-pl__detailhead">${formatCN(day)}${isToday(day) ? " · 今天" : ""}</div>
        ${rows.join("")}`;

    // 勾选/取消任务完成(与任务视图同一 completeTask 通道,完成会触发重绘)
    host.querySelectorAll("input[data-detail-task]").forEach(input => {
        input.addEventListener("change", () => {
            const id = (input as HTMLInputElement).dataset.detailTask as string;
            const t = getTasks().find(x => x.id === id);
            if (!t) return;
            completeTask(plugin, id, t.status !== "done");
        });
    });

    // 当日文件变化（参考 life homeCalendarShowAdded/Modified）：今天实时 diff + 当天记录，历史日聚合库记录
    const settings = getData().settings;
    const showAdded = settings.homeCalendarShowAdded !== false;
    const showModified = settings.homeCalendarShowModified !== false;
    const token = (dayDetailSeq.get(host) || 0) + 1;
    dayDetailSeq.set(host, token);
    if (!showAdded && !showModified) return;

    const filesHost = document.createElement("div");
    filesHost.className = "syfe-pl__dayfiles";
    host.appendChild(filesHost);
    filesHost.addEventListener("click", (ev) => {
        const item = (ev.target as HTMLElement).closest("[data-vault-file]") as HTMLElement | null;
        if (!item) return;
        ev.preventDefault();
        const path = item.dataset.vaultFile || "";
        if (path) openEntry(plugin, {kind: "file", path});
    });
    filesHost.innerHTML = `<div class="syfe-pl__dayfiles-title">文件变化</div><div class="syfe-pl__detail-empty">正在读取当天文件变化…</div>`;
    void loadCalendarDayFiles(plugin, day).then(res => {
        if (token !== dayDetailSeq.get(host) || !filesHost.isConnected) return;
        const added = showAdded ? res.added : [];
        const modified = showModified ? res.modified : [];
        if (!added.length && !modified.length) {
            filesHost.innerHTML = `<div class="syfe-pl__dayfiles-title">文件变化</div>
                <div class="syfe-pl__detail-empty">${res.hasData ? "当天没有新增/修改的文件。" : "当天没有库记录，无法显示文件变化。"}</div>`;
            return;
        }
        const groupHTML = (label: string, suffix: string, paths: string[]) => {
            if (!paths.length) return "";
            const shown = paths.slice(0, 60);
            return `<div class="syfe-pl__dayfiles-group">
                <div class="syfe-pl__dayfiles-sub">${label} ${paths.length}</div>
                ${shown.map(p => `<button type="button" class="syfe-pl__dayfiles-item ${suffix}" data-vault-file="${escapeHTML(p)}" title="${escapeHTML(p)}">${escapeHTML(p.replace(/^\/data\//, ""))}</button>`).join("")}
                ${paths.length > shown.length ? `<div class="syfe-pl__detail-empty">…还有 ${paths.length - shown.length} 个文件</div>` : ""}
            </div>`;
        };
        filesHost.innerHTML = `<div class="syfe-pl__dayfiles-title">文件变化</div>
            ${groupHTML("新增", "is-added", added)}
            ${groupHTML("修改", "is-modified", modified)}`;
    }).catch(() => {
        if (token !== dayDetailSeq.get(host) || !filesHost.isConnected) return;
        filesHost.innerHTML = `<div class="syfe-pl__dayfiles-title">文件变化</div><div class="syfe-pl__detail-empty">读取当天文件变化失败。</div>`;
    });
}

const dayDetailSeq = new WeakMap<HTMLElement, number>();

/** 某日新增/修改文件：今天 = 实时 diff（上次打点基线）+ 当天已落盘记录，历史日 = 聚合当天库记录（新增优先） */
async function loadCalendarDayFiles(plugin: any, day: DateKey): Promise<{added: string[]; modified: string[]; hasData: boolean}> {
    const data = await loadVaultLog(plugin);
    const added = new Set<string>();
    const modified = new Set<string>();
    const today = todayKey();
    if (day === today && data.latest?.files && Object.keys(data.latest.files).length) {
        try {
            const scan = await scanVaultSignatures(data.settings.ignoreOfficeLocks !== false);
            const diff = diffSnapshots(data.latest.files as any, scan.files as any);
            for (const p of diff.added) added.add(p);
            for (const p of diff.modified) modified.add(p);
        } catch {
            // 扫描失败时继续用库记录兜底
        }
    }
    let hasRecord = false;
    for (const r of data.records || []) {
        if (r.first) continue;
        if (dayKeyOf(r.at) !== day) continue;
        hasRecord = true;
        for (const p of r.added || []) added.add(p);
        for (const p of r.modified || []) modified.add(p);
    }
    for (const p of added) modified.delete(p);
    const cmp = (a: string, b: string) => a.localeCompare(b, "zh-CN");
    return {added: [...added].sort(cmp), modified: [...modified].sort(cmp), hasData: day === today || hasRecord};
}
