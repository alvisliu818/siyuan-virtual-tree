// 习惯 / 目标 / 任务 / 倒数日 / 清单 / 设置的编辑对话框。
//
// 统一走 formDialog:标题 + 若干「标签 / 控件」行 + 底部按钮。
// 思源自带的 Setting 类只支持纵向列表,做不了这种表单 + 分组布局,所以直接 HTML + 事件绑定。
import {confirm, Dialog, showMessage} from "siyuan";
import {
    Goal,
    HABIT_COLORS,
    GOAL_COLORS,
    Habit,
    HabitFreq,
    INBOX_LIST_ID,
    newId,
    Project,
    Task,
    TaskList,
    TaskMailLink,
    TaskWebLink,
} from "./types";
import {
    addCountdown,
    addGoal,
    addHabit,
    addProject,
    addSubtask,
    addTask,
    addTaskList,
    clearNotificationHistory,
    deleteHabit,
    deleteCountdown,
    deleteGoal,
    deleteProject,
    deleteSubtask,
    deleteTask,
    deleteTaskList,
    getFitness,
    getGoogleTasksSyncState,
    getGoals,
    getKanbanBoards,
    getLists,
    getProjects,
    getSettings,
    getTasks,
    getData,
    IPlannerPlugin,
    seedSamples,
    resetPlanner,
    toggleSubtask,
    updateCountdown,
    updateGoal,
    updateHabit,
    updatePlannerSettings,
    updateProject,
    updateSubtask,
    updateTask,
    updateTaskList,
} from "./store";
import {fmtHHMM, findFreeSlot, parseHHMM} from "./task-time";
import {
    CLOCK_CITY_PRESETS,
    isValidTimeZone,
    normalizeClockCities,
    normalizeCountdownPresets,
} from "./clock";
import {applyScheduleOps, askPlannerAi, describeScheduleOp, extractTasksFromText, generateTaskDescription, planScheduleOps, suggestSubtasks, type PlannerAskMessage, type PlannerScheduleOp} from "./planner-ai";
import {refreshNtfySchedules, sendNtfyDigestNow, systemNotify, testNtfyImmediate} from "./remind";
import {normalizeAiChatStyle, type AiChatStyle} from "../api/ai-chat-styles";
import {webSearchSourceLabel} from "./web-search";
import {normalizeFinanceExportFolder} from "./finance-format";
import {DEFAULT_TODAY_SECTION_ORDER, TODAY_SECTIONS, normalizeTodaySectionOrder, type TodaySectionId} from "./today-sections";
import {loadPlannerGistConfig, savePlannerGistConfig, testPlannerGistConnection, uploadPlannerBackup} from "./gist-sync";
import {
    formatGoogleTasksSyncResult,
    syncGoogleTasks,
    DEFAULT_GOOGLE_TASKS_API,
    DEFAULT_GOOGLE_TASKS_TOKEN_URL,
} from "./google-tasks-sync";
import {
    colorSwatches,
    el,
    elHTML,
    emojiPicker,
    escapeHTML,
    numberField,
    selectField,
    checkboxRow,
    textField,
    wirePickers,
} from "./ui-common";
import {todayKey, addDays, isValidKey} from "./dates";
import {createWorkoutScheduleTasks, suggestSplitWeekdays} from "./fitness-schedule";
import {
    extractFirstWebUrl,
    fetchWebPageMeta,
    mailSubjectFromLocation,
    newTaskLinkId,
    normalizeWebUrl,
    openTaskMailLink,
    openTaskWebLink,
    parseClipboardEmail,
    parseClipboardWeb,
    readClipboardText,
    sanitizeTaskMailLinks,
    sanitizeTaskWebLinks,
    webHostOf,
} from "./task-links";
import {openExternalUrl} from "../utils/link-mount";

// ==== 通用表单外壳 ====

interface FormOptions {
    title: string;
    width?: string;
    /** 已装配好的行容器 */
    body: HTMLElement;
    onSave(root: HTMLElement): void | boolean;
    /** 额外的危险/次要按钮:{id, label, cls} */
    extraButtons?: {id: string; label: string; cls?: string; onClick(): void}[];
}

function formDialog(opts: FormOptions): Dialog {
    const extra = (opts.extraButtons || [])
        .map(b => `<button class="b3-button ${b.cls || "b3-button--outline"}" id="${b.id}">${b.label}</button>`)
        .join("");
    const dialog = new Dialog({
        title: opts.title,
        content: `<div class="b3-dialog__content syfe-pl__form"></div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-pl-cancel">取消</button>
                ${extra}
                <button class="b3-button b3-button--text" id="syfe-pl-save">保存</button>
            </div>`,
        width: opts.width || "520px",
    });
    const content = dialog.element.querySelector(".syfe-pl__form") as HTMLElement;
    content.appendChild(opts.body);

    const close = () => dialog.destroy();
    dialog.element.querySelector("#syfe-pl-cancel")?.addEventListener("click", close);
    dialog.element.querySelector("#syfe-pl-save")?.addEventListener("click", () => {
        if (opts.onSave(content) !== false) close();
    });
    for (const b of opts.extraButtons || []) {
        dialog.element.querySelector("#" + b.id)?.addEventListener("click", () => {
            b.onClick();
            close();
        });
    }
    // 回车提交
    content.addEventListener("keydown", (ev) => {
        if ((ev as KeyboardEvent).key === "Enter" && (ev.target as HTMLElement)?.tagName !== "TEXTAREA") {
            ev.preventDefault();
            if (opts.onSave(content) !== false) close();
        }
    });
    wirePickers(content);
    // 焦点给第一个输入框
    (content.querySelector("input,select,textarea") as HTMLElement | null)?.focus();
    return dialog;
}

/** 「标签 + 控件」一行 */
export function formRow(label: string, control: HTMLElement, hint?: string): HTMLElement {
    const row = el("div", "syfe-pl__formrow");
    row.appendChild(el("div", "syfe-pl__formlabel", label));
    const body = el("div", "syfe-pl__formctrl");
    body.appendChild(control);
    if (hint) body.appendChild(el("div", "syfe-pl__formhint", hint));
    row.appendChild(body);
    return row;
}

/** 隐藏的取值输入框:配合色板/emoji 选择器 */
function hiddenValue(name: string, value: string): HTMLElement {
    const input = el("input") as HTMLInputElement;
    input.type = "hidden";
    input.name = name;
    input.value = value;
    return input;
}

function val<T = string>(root: HTMLElement, id: string): T {
    return (root.querySelector(`#${id}`) as HTMLInputElement)?.value as unknown as T;
}

function hiddenVal(root: HTMLElement, name: string): string {
    return (root.querySelector(`input[name="${name}"]`) as HTMLInputElement)?.value || "";
}

function checked(root: HTMLElement, id: string): boolean {
    return (root.querySelector(`#${id}`) as HTMLInputElement)?.checked || false;
}

// ==== 习惯 ====

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function weekdayRow(def: number[]): HTMLElement {
    const wrap = el("div", "syfe-pl__daywrap");
    wrap.id = "syfe-habit-days";
    renderDayChips(wrap, def);
    return wrap;
}

function renderDayChips(wrap: HTMLElement, days: number[], freq: HabitFreq = "weekly"): void {
    wrap.innerHTML = "";
    const selected = new Set(days);
    const toggle = (n: number) => {
        if (selected.has(n)) selected.delete(n);
        else selected.add(n);
        renderDayChips(wrap, Array.from(selected).sort((a, b) => a - b), freq);
    };
    if (freq === "monthly") {
        for (let d = 1; d <= 31; d++) {
            const chip = el("span", "syfe-pl__daychip" + (selected.has(d) ? " is-active" : ""), String(d));
            chip.addEventListener("click", () => toggle(d));
            wrap.appendChild(chip);
        }
    } else {
        // 周一开头(大部分用户的心智模型),但存储仍是 0=周日的标准值
        const order = [1, 2, 3, 4, 5, 6, 0];
        for (const wd of order) {
            const chip = el("span", "syfe-pl__daychip" + (selected.has(wd) ? " is-active" : ""), WEEKDAY_LABELS[wd]);
            chip.addEventListener("click", () => toggle(wd));
            wrap.appendChild(chip);
        }
    }
}

export function openHabitDialog(plugin: IPlannerPlugin, habit?: Habit, onDone?: () => void): void {
    const isNew = !habit;
    const h = habit || {
        id: "", name: "", kind: "do" as "do" | "quit", icon: "⭐", color: HABIT_COLORS[0], freq: "daily" as HabitFreq,
        days: [], target: 1, unit: "次", startDate: todayKey(), endDate: undefined,
        archived: false, note: "", goalId: undefined, order: 0, createdAt: 0,
    };
    const body = el("div", "syfe-pl__formbody");

    body.appendChild(formRow("名称", textField("syfe-habit-name", h.name, "如:每天读书 30 分钟")));
    const kindSel = selectField<"do" | "quit">("syfe-habit-kind", [
        {value: "do", label: "养成习惯（打卡完成）"},
        {value: "quit", label: "戒除习惯（记录破戒，统计连续无破戒天数）"},
    ], h.kind === "quit" ? "quit" : "do") as HTMLSelectElement;
    body.appendChild(formRow("类型", kindSel, "戒除型习惯点击日期记录破戒；未破戒的日子自动算连续"));
    const iconRow = el("div", "syfe-pl__formctrl");
    iconRow.appendChild(hiddenValue("icon", h.icon));
    iconRow.appendChild(elHTML("div", "syfe-pl__gridwrap", emojiPicker(h.icon, "icon")));
    body.appendChild(formRow("图标", iconRow));

    const colorRow = el("div", "syfe-pl__formctrl");
    colorRow.appendChild(hiddenValue("color", h.color));
    colorRow.appendChild(elHTML("div", "syfe-pl__gridwrap", colorSwatches(HABIT_COLORS, h.color, "color")));
    body.appendChild(formRow("颜色", colorRow));

    const freqRow = el("div", "syfe-pl__formctrl");
    const freqSel = selectField<HabitFreq>("syfe-habit-freq", [
        {value: "daily", label: "每天"},
        {value: "weekly", label: "每周的某几天"},
        {value: "perweek", label: "每周 N 次（不限具体哪几天）"},
        {value: "monthly", label: "每月的某几天"},
    ], h.freq) as HTMLSelectElement;
    freqRow.appendChild(freqSel);
    const dayHost = weekdayRow(h.days);
    freqRow.appendChild(dayHost);
    const perWeekHost = el("div", "syfe-pl__formctrl syfe-pl__inline syfe-habit-perweek");
    perWeekHost.id = "syfe-habit-perweek-host";
    const perWeekLabel = el("span", "syfe-pl__formhint", "每周");
    const perWeekInput = el("input", "b3-text-field") as HTMLInputElement;
    perWeekInput.type = "number";
    perWeekInput.min = "1";
    perWeekInput.max = "7";
    perWeekInput.step = "1";
    perWeekInput.id = "syfe-habit-perweek";
    perWeekInput.style.width = "72px";
    perWeekInput.value = String(h.perWeek ?? 3);
    perWeekHost.appendChild(perWeekLabel);
    perWeekHost.appendChild(perWeekInput);
    perWeekHost.appendChild(el("span", "syfe-pl__formhint", "次（周期内任意 N 天达标即可）"));
    freqRow.appendChild(perWeekHost);
    const syncDays = () => {
        const freq = freqSel.value as HabitFreq;
        dayHost.style.display = freq === "weekly" || freq === "monthly" ? "" : "none";
        perWeekHost.style.display = freq === "perweek" ? "" : "none";
        if (freq === "perweek" && (!perWeekInput.value || Number(perWeekInput.value) < 1)) {
            perWeekInput.value = "3";
        }
    };
    freqSel.addEventListener("change", () => {
        const freq = freqSel.value as HabitFreq;
        if (freq === "weekly" || freq === "monthly") renderDayChips(dayHost, [], freq);
        syncDays();
    });
    renderDayChips(dayHost, h.days, h.freq === "monthly" ? "monthly" : "weekly");
    syncDays();
    const freqRowEl = formRow("频率", freqRow, "「每周 N 次」一周内任意 N 天达标即可，达标后剩余天数不再催打卡；「每周/每月」按具体星期/日期排班");
    body.appendChild(freqRowEl);

    const targetRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    targetRow.appendChild(numberField("syfe-habit-target", h.target, 1, 999));
    targetRow.appendChild(textField("syfe-habit-unit", h.unit, "单位"));
    const targetRowEl = formRow("每日目标", targetRow, "计数型习惯(如喝 8 杯水)填 8;一次性习惯填 1");
    body.appendChild(targetRowEl);
    const syncKind = () => {
        const quit = kindSel.value === "quit";
        freqRowEl.style.display = quit ? "none" : "";
        targetRowEl.style.display = quit ? "none" : "";
    };
    kindSel.addEventListener("change", syncKind);
    syncKind();

    const dateRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const startInput = el("input", "b3-text-field") as HTMLInputElement;
    startInput.type = "date";
    startInput.id = "syfe-habit-start";
    startInput.value = h.startDate;
    dateRow.appendChild(startInput);
    const endInput = el("input", "b3-text-field") as HTMLInputElement;
    endInput.type = "date";
    endInput.id = "syfe-habit-end";
    endInput.value = h.endDate || "";
    dateRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "至"));
    dateRow.appendChild(endInput);
    body.appendChild(formRow("起止日期", dateRow, "结束日期可留空,表示长期习惯"));

    const goals = getGoals("active");
    body.appendChild(formRow("关联目标", selectField("syfe-habit-goal",
        [{value: "", label: "（不关联）"}].concat(goals.map(g => ({value: g.id, label: g.title}))),
        h.goalId || ""), "关联后,打卡会推进该目标的完成进度"));

    const habitRemindInput = el("input", "b3-text-field") as HTMLInputElement;
    habitRemindInput.type = "time";
    habitRemindInput.id = "syfe-habit-remind";
    habitRemindInput.value = h.remindAt || "";
    body.appendChild(formRow("每日提醒", habitRemindInput, "到点若当天还未达标,发系统通知;留空关闭(需在设置里开「任务/习惯提醒」)"));

    const note = el("textarea", "b3-text-field fn__block") as HTMLTextAreaElement;
    note.id = "syfe-habit-note";
    note.rows = 3;
    note.value = h.note;
    body.appendChild(formRow("备注", note));

    formDialog({
        title: isNew ? "新建习惯" : "编辑习惯",
        body,
        extraButtons: isNew ? [] : [{
            id: "syfe-pl-delete",
            label: "删除",
            cls: "b3-button--outline syfe-pl__danger",
            onClick: () => {
                deleteHabit(plugin, h.id);
                onDone?.();
            },
        }],
        onSave: (root) => {
            const name = val(root, "syfe-habit-name").trim();
            if (!name) {
                showMessage("习惯名称不能为空");
                return false;
            }
            const freq = freqSel.value as HabitFreq;
            const kind = kindSel.value === "quit" ? "quit" as const : "do" as const;
            const startDate = val(root, "syfe-habit-start");
            const endDateRaw = val(root, "syfe-habit-end");
            if (!isValidKey(startDate)) {
                showMessage("开始日期无效");
                return false;
            }
            const patch = {
                name,
                kind,
                icon: hiddenVal(root, "icon") || "⭐",
                color: hiddenVal(root, "color") || HABIT_COLORS[0],
                freq: kind === "quit" ? "daily" : freq,
                days: kind === "quit" || freq === "daily" || freq === "perweek" ? [] : collectDays(dayHost),
                perWeek: kind === "quit" || freq !== "perweek"
                    ? undefined
                    : Math.max(1, Math.min(7, Math.round(Number(val(root, "syfe-habit-perweek")) || 3))),
                target: kind === "quit" ? 1 : Math.max(1, Number(val(root, "syfe-habit-target")) || 1),
                unit: kind === "quit" ? "次" : (val(root, "syfe-habit-unit").trim() || "次"),
                startDate,
                endDate: isValidKey(endDateRaw) ? endDateRaw : undefined,
                goalId: val(root, "syfe-habit-goal") || undefined,
                remindAt: /^\d{2}:\d{2}$/.test(val(root, "syfe-habit-remind")) ? val(root, "syfe-habit-remind") : undefined,
                note: (root.querySelector("#syfe-habit-note") as HTMLTextAreaElement)?.value || "",
            } as Partial<Habit>;
            if (isNew) addHabit(plugin, patch);
            else updateHabit(plugin, h.id, patch);
            onDone?.();
        },
    });
}

/** 从 chips 容器回收选中的日子(freq 决定读取顺序还是 1-31) */
function collectDays(host: HTMLElement): number[] {
    const out: number[] = [];
    host.querySelectorAll(".syfe-pl__daychip.is-active").forEach(node => {
        const label = node.textContent || "";
        const asNum = Number(label);
        if (Number.isFinite(asNum) && asNum >= 1 && asNum <= 31) {
            out.push(asNum);
        } else {
            const idx = WEEKDAY_LABELS.indexOf(label);
            if (idx >= 0) out.push(idx);
        }
    });
    return out.sort((a, b) => a - b);
}

// ==== 目标 ====

export function openGoalDialog(plugin: IPlannerPlugin, goal?: Goal, onDone?: () => void): void {
    const isNew = !goal;
    const g = goal || {
        id: "", title: "", desc: "", color: GOAL_COLORS[0], icon: "🎯",
        targetValue: 100, unit: "%", manualValue: 0, source: "manual" as const,
        due: undefined, status: "active" as const, order: 0, createdAt: 0,
    };
    const body = el("div", "syfe-pl__formbody");
    body.appendChild(formRow("标题", textField("syfe-goal-title", g.title, "如:年底前读 24 本书")));

    const iconRow = el("div", "syfe-pl__formctrl");
    iconRow.appendChild(hiddenValue("icon", g.icon));
    iconRow.appendChild(elHTML("div", "syfe-pl__gridwrap", emojiPicker(g.icon, "icon")));
    body.appendChild(formRow("图标", iconRow));

    const colorRow = el("div", "syfe-pl__formctrl");
    colorRow.appendChild(hiddenValue("color", g.color));
    colorRow.appendChild(elHTML("div", "syfe-pl__gridwrap", colorSwatches(GOAL_COLORS, g.color, "color")));
    body.appendChild(formRow("颜色", colorRow));

    const desc = el("textarea", "b3-text-field fn__block") as HTMLTextAreaElement;
    desc.id = "syfe-goal-desc";
    desc.rows = 3;
    desc.value = g.desc;
    body.appendChild(formRow("描述", desc));

    const srcSel = selectField<Goal["source"]>("syfe-goal-source", [
        {value: "manual", label: "手动填写进度"},
        {value: "tasks", label: "按关联任务的完成比例"},
        {value: "habits", label: "按关联习惯的打卡累计"},
        {value: "checkins", label: "按全部习惯的打卡累计"},
    ], g.source) as HTMLSelectElement;
    body.appendChild(formRow("进度来源", srcSel));

    const manualHost = el("div", "syfe-pl__formctrl syfe-pl__inline");
    manualHost.appendChild(numberField("syfe-goal-value", g.manualValue, 0, 999999));
    manualHost.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "/"));
    manualHost.appendChild(numberField("syfe-goal-target", g.targetValue, 1, 999999));
    manualHost.appendChild(textField("syfe-goal-unit", g.unit, "单位"));
    const manualRow = formRow("进度 / 目标值", manualHost, "所选来源是任务或习惯时,进度自动计算,这项无效");
    body.appendChild(manualRow);

    const syncSource = () => {
        const manual = srcSel.value === "manual";
        manualRow.style.display = manual ? "" : "none";
    };
    srcSel.addEventListener("change", syncSource);
    syncSource();

    const dueInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    dueInput.type = "date";
    dueInput.id = "syfe-goal-due";
    dueInput.value = g.due || "";
    body.appendChild(formRow("目标日", dueInput, "只用于显示剩余天数,不影响进度计算"));

    formDialog({
        title: isNew ? "新建目标" : "编辑目标",
        body,
        extraButtons: isNew ? [] : [{
            id: "syfe-pl-delete",
            label: "删除",
            cls: "b3-button--outline syfe-pl__danger",
            onClick: () => {
                deleteGoal(plugin, g.id);
                onDone?.();
            },
        }],
        onSave: (root) => {
            const title = val(root, "syfe-goal-title").trim();
            if (!title) {
                showMessage("目标标题不能为空");
                return false;
            }
            const dueRaw = val(root, "syfe-goal-due");
            const patch = {
                title,
                desc: (root.querySelector("#syfe-goal-desc") as HTMLTextAreaElement)?.value || "",
                icon: hiddenVal(root, "icon") || "🎯",
                color: hiddenVal(root, "color") || GOAL_COLORS[0],
                source: srcSel.value as Goal["source"],
                manualValue: Number(val(root, "syfe-goal-value")) || 0,
                targetValue: Math.max(1, Number(val(root, "syfe-goal-target")) || 100),
                unit: val(root, "syfe-goal-unit").trim() || "%",
                due: isValidKey(dueRaw) ? dueRaw : undefined,
            } as Partial<Goal>;
            if (isNew) addGoal(plugin, patch);
            else updateGoal(plugin, g.id, patch);
            onDone?.();
        },
    });
}

/** 给目标手动推进 / 回退数值的轻对话框 */
export function openGoalProgressDialog(plugin: IPlannerPlugin, goal: Goal, onDone?: () => void): void {
    const body = el("div", "syfe-pl__formbody");
    const field = numberField("syfe-goal-step", 1, -999999, 999999);
    body.appendChild(formRow(`「${goal.title}」当前值 ${goal.manualValue} ${goal.unit}`, field,
        "填正数推进,填负数回退"));
    formDialog({
        title: "推进目标",
        width: "420px",
        body,
        onSave: (root) => {
            const step = Number(val(root, "syfe-goal-step")) || 0;
            if (!step) return;
            updateGoal(plugin, goal.id, {manualValue: Math.max(0, goal.manualValue + step)});
            onDone?.();
        },
    });
}

// ==== 任务 ====

export function openTaskDialog(
    plugin: IPlannerPlugin,
    task?: Task,
    onDone?: () => void,
    prefill?: Partial<Pick<Task, "due" | "dueTime" | "scheduledTime" | "endTime" | "estimatedMinutes">>,
): void {
    const isNew = !task;
    const base: Task = {
        id: "", title: "", note: "", status: "todo" as const, due: todayKey(), dueTime: undefined,
        priority: 0 as Task["priority"], listId: INBOX_LIST_ID, goalId: undefined, habitId: undefined,
        tags: [], subtasks: [], spentSec: 0, recur: undefined, order: 0, createdAt: 0, updatedAt: 0,
    };
    const t: Task = task || (prefill ? {
        ...base,
        due: prefill.due ?? base.due,
        dueTime: prefill.dueTime ?? base.dueTime,
        scheduledTime: prefill.scheduledTime,
        endTime: prefill.endTime,
        estimatedMinutes: prefill.estimatedMinutes,
    } : base);
    const body = el("div", "syfe-pl__formbody");
    body.appendChild(formRow("标题", textField("syfe-task-title", t.title, "要做什么?")));

    body.appendChild(formRow("所属清单", selectField("syfe-task-list",
        getLists().map(l => ({value: l.id, label: l.name})), t.listId)));

    body.appendChild(formRow("所属项目", selectField("syfe-task-project",
        [{value: "", label: "（不归属项目）"}].concat(getProjects().filter(pr => !pr.archived || pr.id === t.projectId).map(pr => ({value: pr.id, label: `${pr.icon} ${pr.name}`}))),
        t.projectId || "")));

    const freeKanbanCols = getKanbanBoards().flatMap(b =>
        b.columns.filter(c => c.statuses.length === 0).map(c => ({
            value: c.id,
            label: `${b.icon} ${b.name} / ${c.icon} ${c.title || "自由列"}`,
        })));
    if (freeKanbanCols.length) {
        body.appendChild(formRow("自由看板列", selectField("syfe-task-kanbancol",
            [{value: "", label: "（跟随任务状态）"}].concat(freeKanbanCols),
            freeKanbanCols.some(c => c.value === t.kanbanColumnId) ? (t.kanbanColumnId || "") : ""),
        "停放在看板的自由列后不参与状态列显示；选「跟随任务状态」即移出自由列"));
    }

    body.appendChild(formRow("状态", selectField<Task["status"]>("syfe-task-status", [
        {value: "todo", label: "待开始"},
        {value: "doing", label: "进行中"},
        {value: "done", label: "已完成"},
    ], t.status)));

    const dueRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const dueInput = el("input", "b3-text-field") as HTMLInputElement;
    dueInput.type = "date";
    dueInput.id = "syfe-task-due";
    dueInput.value = t.due || "";
    dueRow.appendChild(dueInput);
    const timeInput = el("input", "b3-text-field") as HTMLInputElement;
    timeInput.type = "time";
    timeInput.id = "syfe-task-time";
    timeInput.value = t.dueTime || "";
    dueRow.appendChild(timeInput);
    const todayBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "今天");
    todayBtn.type = "button";
    todayBtn.addEventListener("click", () => {
        dueInput.value = todayKey();
    });
    dueRow.appendChild(todayBtn);
    const tomorrowBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "明天");
    tomorrowBtn.type = "button";
    tomorrowBtn.addEventListener("click", () => {
        dueInput.value = addDays(todayKey(), 1);
    });
    dueRow.appendChild(tomorrowBtn);
    body.appendChild(formRow("截止", dueRow));

    // 最晚截止 DDL（Momentum TaskModal deadline / deadlineTime：与计划日独立，用于硬性截止提醒）
    const ddlRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const ddlInput = el("input", "b3-text-field") as HTMLInputElement;
    ddlInput.type = "date";
    ddlInput.id = "syfe-task-deadline";
    ddlInput.value = t.deadline || "";
    ddlRow.appendChild(ddlInput);
    const ddlTimeInput = el("input", "b3-text-field") as HTMLInputElement;
    ddlTimeInput.type = "time";
    ddlTimeInput.id = "syfe-task-deadline-time";
    ddlTimeInput.value = t.deadlineTime || "";
    ddlRow.appendChild(ddlTimeInput);
    body.appendChild(formRow("最晚截止 DDL", ddlRow, "硬性最晚完成时间（可选）；与计划截止分开保存，通知服务会按此提醒"));

    // 计划时段（日程/周视图与空闲时段自动安排使用）
    const slotRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const startInput = el("input", "b3-text-field") as HTMLInputElement;
    startInput.type = "time";
    startInput.id = "syfe-task-start";
    startInput.value = t.scheduledTime || "";
    slotRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "开始"));
    slotRow.appendChild(startInput);
    const endInput = el("input", "b3-text-field") as HTMLInputElement;
    endInput.type = "time";
    endInput.id = "syfe-task-end";
    endInput.value = t.endTime || "";
    slotRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "结束"));
    slotRow.appendChild(endInput);
    const estInput = numberField("syfe-task-est", t.estimatedMinutes || 60, 5, 720);
    slotRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "预计分钟"));
    slotRow.appendChild(estInput);
    const autoSlotBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "自动安排空闲时段");
    autoSlotBtn.type = "button";
    autoSlotBtn.addEventListener("click", () => {
        const day = isValidKey(dueInput.value) ? dueInput.value : todayKey();
        const dur = Math.max(5, Number((estInput.querySelector("input") as HTMLInputElement | null)?.value) || 60);
        const busy = getData().tasks.filter(x => x.id !== t.id && x.status !== "done" && x.due === day && x.scheduledTime);
        const slot = findFreeSlot(busy, dur);
        if (!slot) {
            showMessage("当天 09:00–21:00 内没有足够的空闲时段", 2200, "error");
            return;
        }
        startInput.value = slot.scheduledTime;
        endInput.value = slot.endTime;
        if (!dueInput.value) dueInput.value = day;
    });
    slotRow.appendChild(autoSlotBtn);
    body.appendChild(formRow("计划时段", slotRow, "用于日历周视图的时间块与「自动安排空闲时段」"));

    // 自动同步：改了开始/预计分钟但结束为空时自动算结束
    startInput.addEventListener("change", () => {
        const s = parseHHMM(startInput.value);
        const e = parseHHMM(endInput.value);
        const est = Number((estInput.querySelector("input") as HTMLInputElement | null)?.value) || 0;
        if (s !== null && e === null && est > 0) endInput.value = fmtHHMM(s + est);
    });

    const taskRemindInput = el("input", "b3-text-field") as HTMLInputElement;
    taskRemindInput.type = "time";
    taskRemindInput.id = "syfe-task-remind";
    taskRemindInput.value = t.remindAt || "";
    body.appendChild(formRow("提醒", taskRemindInput, "到点发系统通知:设了截止日则在截止当天提醒,否则每天提醒直到完成;留空不提醒"));

    body.appendChild(formRow("优先级", selectField("syfe-task-priority", [
        {value: "0", label: "无"},
        {value: "1", label: "低"},
        {value: "2", label: "中"},
        {value: "3", label: "高"},
    ], String(t.priority))));

    // —— 工作计费（Momentum worklife task-tracker 任务报酬） ——
    const workRow = checkboxRow("syfe-task-work", "工作计费任务（完成后计入工作收入）", !!t.isWorkTask);
    const payWrap = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const payTypeSel = selectField<"hour" | "day">("syfe-task-paytype", [
        {value: "hour", label: "按小时"},
        {value: "day", label: "按天"},
    ], t.paymentType === "day" ? "day" : "hour");
    const rateInput = numberField("syfe-task-rate", t.rate || 0, 0, 1000000) as HTMLInputElement;
    rateInput.step = "0.01";
    rateInput.placeholder = "元/小时";
    const otWrap = el("span", "syfe-pl__inline");
    const otStartInput = numberField("syfe-task-otstart", t.overtimeStart || 0, 0, 24) as HTMLInputElement;
    otStartInput.step = "0.5";
    otStartInput.placeholder = "加班起算小时";
    const otMultInput = numberField("syfe-task-otmult", t.overtimeMultiplier || 1, 0, 10) as HTMLInputElement;
    otMultInput.step = "0.1";
    otMultInput.placeholder = "倍率";
    otWrap.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "超过"));
    otWrap.appendChild(otStartInput);
    otWrap.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "小时按"));
    otWrap.appendChild(otMultInput);
    otWrap.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "倍"));
    payWrap.appendChild(payTypeSel);
    payWrap.appendChild(rateInput);
    payWrap.appendChild(otWrap);
    const payRow = formRow("工作计费", payWrap, "按小时：用实际耗时（无则预估/日志），支持加班倍率；按天：完成即计一天单价；可在财务与任务分析中查看收入");
    const syncPayUi = () => {
        const on = !!(workRow.querySelector("input") as HTMLInputElement | null)?.checked;
        payRow.style.display = on ? "" : "none";
        const isHour = (payTypeSel as HTMLSelectElement).value === "hour";
        otWrap.style.display = on && isHour ? "" : "none";
        rateInput.placeholder = isHour ? "元/小时" : "元/天";
    };
    workRow.querySelector("input")?.addEventListener("change", syncPayUi);
    payTypeSel.addEventListener("change", syncPayUi);
    syncPayUi();
    body.appendChild(formRow("工作计费", workRow));
    body.appendChild(payRow);

    body.appendChild(formRow("关联目标", selectField("syfe-task-goal",
        [{value: "", label: "（不关联）"}].concat(getGoals("active").map(g => ({value: g.id, label: g.title}))),
        t.goalId || "")));

    // —— 关联邮件 / 网页：草稿态，点击任务保存时一起落库 ——
    const linksEditor = buildTaskLinksEditor(plugin, t);
    body.appendChild(formRow("关联邮件", linksEditor.mailNode, "把相关邮件挂到任务上：支持邮件头/剪贴板识别、imap://、outlook://、mailto:、本地邮件文件或网页邮箱；点击任务卡片上的邮件条可直接打开"));
    body.appendChild(formRow("关联网页", linksEditor.webNode, "支持粘贴网址自动抓取标题与摘要；点击任务卡片上的网页条在内置浏览器打开"));

    body.appendChild(formRow("标签", textField("syfe-task-tags", t.tags.join(", "), "多个标签用逗号分隔")));

    // —— 子任务:可增删勾选,改动写进内存草稿,保存时才落库 ——
    let draftSubtasks = (t.subtasks || []).map(s => ({...s}));
    const subHost = el("div", "syfe-pl__subs");
    const renderSubs = () => {
        subHost.innerHTML = draftSubtasks.map(s => `
            <div class="syfe-pl__subrow" data-id="${s.id}">
                <input type="checkbox" class="b3-check" data-act="toggle" ${s.done ? "checked" : ""}>
                <input type="text" class="b3-text-field fn__flex-1" data-act="title" value="${s.title.replace(/"/g, "&quot;")}">
                <button type="button" class="b3-button b3-button--outline syfe-pl__iconbtn" data-act="del" title="删除">×</button>
            </div>`).join("") || `<div class="syfe-pl__formhint">还没有子步骤</div>`;
    };
    renderSubs();
    subHost.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const row = target.closest(".syfe-pl__subrow") as HTMLElement | null;
        if (!row) return;
        const id = row.dataset.id!;
        const act = (target as HTMLElement).dataset.act;
        if (act === "del") {
            draftSubtasks = draftSubtasks.filter(s => s.id !== id);
            renderSubs();
        }
    });
    subHost.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement;
        const row = target.closest(".syfe-pl__subrow") as HTMLElement | null;
        if (!row) return;
        const id = row.dataset.id!;
        const item = draftSubtasks.find(s => s.id === id);
        if (!item) return;
        if (target.dataset.act === "toggle") item.done = target.checked;
        if (target.dataset.act === "title") item.title = target.value;
    });
    const addSubBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "+ 添加子步骤");
    addSubBtn.type = "button";
    addSubBtn.addEventListener("click", () => {
        draftSubtasks.push({id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), title: "", done: false});
        renderSubs();
    });
    const aiSubBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "✨ AI 拆解");
    aiSubBtn.type = "button";
    aiSubBtn.addEventListener("click", async () => {
        const rootEl = body.closest(".syfe-pl__form") || body;
        const title = (rootEl.querySelector("#syfe-task-title") as HTMLInputElement | null)?.value.trim() || "";
        if (!title) {
            showMessage("先填写任务标题", 1800, "error");
            return;
        }
        aiSubBtn.disabled = true;
        aiSubBtn.textContent = "拆解中…";
        try {
            const noteText = (body.querySelector("#syfe-task-note") as HTMLTextAreaElement | null)?.value || "";
            const res = await suggestSubtasks(plugin, title, noteText);
            for (const item of res.items) {
                draftSubtasks.push({id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), title: item, done: false});
            }
            renderSubs();
            showMessage(res.usedAi ? `AI 已拆解 ${res.items.length} 个子步骤` : `已生成 ${res.items.length} 个建议子步骤（本地规则）`, 2200, "info");
        } catch (e) {
            showMessage(`拆解失败：${(e as Error)?.message || e}`, 2600, "error");
        } finally {
            if (aiSubBtn.isConnected) {
                aiSubBtn.disabled = false;
                aiSubBtn.textContent = "✨ AI 拆解";
            }
        }
    });
    const subWrap = el("div", "syfe-pl__formctrl");
    subWrap.appendChild(subHost);
    const subBtns = el("div", "syfe-pl__inline");
    subBtns.appendChild(addSubBtn);
    subBtns.appendChild(aiSubBtn);
    subWrap.appendChild(subBtns);
    body.appendChild(formRow("子步骤", subWrap));

    const recurEnabled = checkboxRow("syfe-task-recur", "设置重复", !!t.recur);
    const recurHost = el("div", "syfe-pl__formctrl syfe-pl__inline");
    recurHost.appendChild(numberField("syfe-task-recur-every", t.recur?.every || 1, 1, 365));
    const recurUnitSel = selectField("syfe-task-recur-unit", [
        {value: "day", label: "天"},
        {value: "week", label: "周"},
        {value: "month", label: "月"},
        {value: "year", label: "年"},
    ], t.recur?.unit || "day");
    recurHost.appendChild(recurUnitSel);
    recurHost.appendChild(selectField("syfe-task-recur-from", [
        {value: "due", label: "按截止日顺延"},
        {value: "done", label: "按完成日顺延"},
    ], t.recur?.from || "due"));
    const recurRow = formRow("重复", recurHost, "完成后自动生成下一次;截止日为空时该项不生效");
    const recurUntilInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    recurUntilInput.type = "date";
    recurUntilInput.id = "syfe-task-recur-until";
    recurUntilInput.value = t.recur?.until || "";
    const recurUntilRow = formRow("重复截止", recurUntilInput, "留空 = 一直重复；填写日期后，下一次日期晚于该日就不再生成（适合训练计划等有周期的任务）");
    const wdWrap = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const wdOpts: Array<[number, string]> = [[1, "一"], [2, "二"], [3, "三"], [4, "四"], [5, "五"], [6, "六"], [0, "日"]];
    const curWds = new Set<number>(Array.isArray(t.recur?.weekdays) ? t.recur!.weekdays! : []);
    for (const [num, label] of wdOpts) {
        const lb = el("label", "syfe-pl__daychip");
        const cb = el("input") as HTMLInputElement;
        cb.type = "checkbox";
        cb.className = "syfe-task-recur-wd";
        cb.value = String(num);
        cb.checked = curWds.has(num);
        lb.appendChild(cb);
        lb.appendChild(el("span", undefined, "周" + label));
        wdWrap.appendChild(lb);
    }
    const wdRow = formRow("每周几", wdWrap, "留空 = 每 N 周的同一星期几；勾选后在这些星期几重复");
    const syncRecurUi = () => {
        const on = !!(recurEnabled.querySelector("input") as HTMLInputElement | null)?.checked;
        recurRow.style.display = on ? "" : "none";
        recurUntilRow.style.display = on ? "" : "none";
        const unit = (recurUnitSel as HTMLSelectElement).value;
        wdRow.style.display = on && unit === "week" ? "" : "none";
    };
    recurUnitSel.addEventListener("change", syncRecurUi);
    recurEnabled.querySelector("input")?.addEventListener("change", syncRecurUi);
    syncRecurUi();
    body.appendChild(formRow("重复", recurEnabled));
    body.appendChild(recurRow);
    body.appendChild(recurUntilRow);
    body.appendChild(wdRow);

    const depWrap = el("div", "syfe-pl__formctrl");
    const depSel = el("select", "b3-select fn__block") as HTMLSelectElement;
    depSel.id = "syfe-task-depends";
    depSel.multiple = true;
    depSel.size = 4;
    const otherTasks = getTasks().filter(x => x.id !== t.id && x.status !== "done");
    const depSet = new Set(t.dependsOn || []);
    for (const x of otherTasks.slice(0, 80)) {
        const opt = el("option", undefined, x.title || "未命名任务");
        opt.value = x.id;
        opt.selected = depSet.has(x.id);
        depSel.appendChild(opt);
    }
    depWrap.appendChild(depSel);
    if (!otherTasks.length) depWrap.appendChild(el("div", "syfe-pl__formhint", "暂无其他未完成任务可选"));
    body.appendChild(formRow("依赖任务", depWrap, "Ctrl/⌘ 多选；被依赖任务未完成时本任务标记为「阻塞」"));

    const remindBeforeInput = numberField("syfe-task-remind-before", t.remindBefore || 0, 0, 10080);
    body.appendChild(formRow("提前提醒（分钟）", remindBeforeInput, "相对截止时间（无截止时刻按 09:00）提前 N 分钟提醒一次；0 表示关闭"));

    const note = el("textarea", "b3-text-field fn__block") as HTMLTextAreaElement;
    note.id = "syfe-task-note";
    note.rows = 4;
    note.value = t.note;
    const noteWrap = el("div", "syfe-pl__formctrl");
    const noteBtns = el("div", "syfe-pl__inline");
    const noteAiBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "✨ AI 生成描述") as HTMLButtonElement;
    noteAiBtn.type = "button";
    noteAiBtn.id = "syfe-task-note-ai";
    noteAiBtn.addEventListener("click", async () => {
        const rootEl = body.closest(".syfe-pl__form") || body;
        const title = (rootEl.querySelector("#syfe-task-title") as HTMLInputElement | null)?.value.trim() || "";
        if (!title) {
            showMessage("先填写任务标题", 1800, "error");
            return;
        }
        noteAiBtn.disabled = true;
        noteAiBtn.textContent = "生成中…";
        try {
            const res = await generateTaskDescription(plugin, title, note.value);
            if (res.text) {
                note.value = res.text;
                showMessage(res.usedAi ? "AI 已生成任务描述" : "已生成任务描述模板（可在设置中配置 AI 模型）", 2200, "info");
            }
        } catch (e) {
            showMessage(`生成失败：${(e as Error)?.message || e}`, 2600, "error");
        } finally {
            if (noteAiBtn.isConnected) {
                noteAiBtn.disabled = false;
                noteAiBtn.textContent = "✨ AI 生成描述";
            }
        }
    });
    noteBtns.appendChild(noteAiBtn);
    noteWrap.appendChild(noteBtns);
    noteWrap.appendChild(note);
    body.appendChild(formRow("备注", noteWrap));

    formDialog({
        title: isNew ? "新建任务" : "编辑任务",
        body,
        extraButtons: isNew ? [] : [{
            id: "syfe-pl-delete",
            label: "删除",
            cls: "b3-button--outline syfe-pl__danger",
            onClick: () => {
                deleteTask(plugin, t.id);
                onDone?.();
            },
        }],
        onSave: (root) => {
            const title = val(root, "syfe-task-title").trim();
            if (!title) {
                showMessage("任务标题不能为空");
                return false;
            }
            const dueRaw = val(root, "syfe-task-due");
            const timeRaw = val(root, "syfe-task-time");
            const recurOn = checked(root, "syfe-task-recur");
            const recurUnit = val<"day" | "week" | "month" | "year">(root, "syfe-task-recur-unit");
            const recurWeekdays = Array.from(root.querySelectorAll(".syfe-task-recur-wd") as NodeListOf<HTMLInputElement>)
                .filter(cb => cb.checked).map(cb => Number(cb.value))
                .filter(n => Number.isInteger(n) && n >= 0 && n <= 6).sort((a, b) => a - b);
            const depSel = root.querySelector("#syfe-task-depends") as HTMLSelectElement | null;
            const dependsOn = depSel ? Array.from(depSel.selectedOptions).map(o => o.value).filter(Boolean) : [];
            const tags = val(root, "syfe-task-tags")
                .split(/[,，]/).map(x => x.trim()).filter(Boolean);
            const recurUntilRaw = val(root, "syfe-task-recur-until");
            const patch = {
                title,
                note: (root.querySelector("#syfe-task-note") as HTMLTextAreaElement)?.value || "",
                status: val<Task["status"]>(root, "syfe-task-status"),
                listId: val(root, "syfe-task-list") || INBOX_LIST_ID,
                due: isValidKey(dueRaw) ? dueRaw : undefined,
                dueTime: /^\d{2}:\d{2}$/.test(timeRaw) ? timeRaw : undefined,
                deadline: isValidKey(val(root, "syfe-task-deadline")) ? val(root, "syfe-task-deadline") : undefined,
                deadlineTime: /^\d{2}:\d{2}$/.test(val(root, "syfe-task-deadline-time")) ? val(root, "syfe-task-deadline-time") : undefined,
                remindAt: /^\d{2}:\d{2}$/.test(val(root, "syfe-task-remind")) ? val(root, "syfe-task-remind") : undefined,
                priority: Number(val(root, "syfe-task-priority")) as Task["priority"],
                projectId: val(root, "syfe-task-project") || undefined,
                scheduledTime: /^\d{2}:\d{2}$/.test(val(root, "syfe-task-start")) ? val(root, "syfe-task-start") : undefined,
                endTime: /^\d{2}:\d{2}$/.test(val(root, "syfe-task-end")) ? val(root, "syfe-task-end") : undefined,
                estimatedMinutes: Math.max(0, Number(val(root, "syfe-task-est")) || 0) || undefined,
                goalId: val(root, "syfe-task-goal") || undefined,
                tags,
                mailLinks: linksEditor.collect().mailLinks,
                webLinks: linksEditor.collect().webLinks,
                subtasks: draftSubtasks.filter(s => s.title.trim()),
                recur: recurOn && isValidKey(dueRaw) ? {
                    every: Math.max(1, Number(val(root, "syfe-task-recur-every")) || 1),
                    unit: recurUnit,
                    weekdays: recurUnit === "week" && recurWeekdays.length ? recurWeekdays : undefined,
                    until: isValidKey(recurUntilRaw) ? recurUntilRaw : undefined,
                    from: val<"due" | "done">(root, "syfe-task-recur-from"),
                } : undefined,
                dependsOn: dependsOn.length ? dependsOn : undefined,
                remindBefore: Math.max(0, Number(val(root, "syfe-task-remind-before")) || 0) || undefined,
                isWorkTask: checked(root, "syfe-task-work") || undefined,
                paymentType: checked(root, "syfe-task-work")
                    ? (val(root, "syfe-task-paytype") === "day" ? "day" : "hour") as Task["paymentType"]
                    : undefined,
                rate: checked(root, "syfe-task-work") && Number(val(root, "syfe-task-rate")) > 0
                    ? Number(val(root, "syfe-task-rate")) : undefined,
                overtimeStart: checked(root, "syfe-task-work") && val(root, "syfe-task-paytype") !== "day" && Number(val(root, "syfe-task-otstart")) > 0
                    ? Number(val(root, "syfe-task-otstart")) : undefined,
                overtimeMultiplier: checked(root, "syfe-task-work") && val(root, "syfe-task-paytype") !== "day" && Number(val(root, "syfe-task-otmult")) > 1
                    ? Number(val(root, "syfe-task-otmult")) : undefined,
                kanbanColumnId: root.querySelector("#syfe-task-kanbancol")
                    ? (val(root, "syfe-task-kanbancol") || undefined) : t.kanbanColumnId,
            } as Partial<Task>;
            if (isNew) {
                addTask(plugin, patch);
            } else {
                updateTask(plugin, t.id, patch);
            }
            onDone?.();
        },
    });
}

/** 任务对话框里的「关联邮件 / 关联网页」编辑器：草稿在内存，任务保存时统一落库 */
function buildTaskLinksEditor(plugin: IPlannerPlugin, t: Task): {
    mailNode: HTMLElement;
    webNode: HTMLElement;
    collect: () => {mailLinks?: TaskMailLink[]; webLinks?: TaskWebLink[]};
} {
    let draftMails: TaskMailLink[] = (t.mailLinks || []).map(x => ({...x}));
    let draftWebs: TaskWebLink[] = (t.webLinks || []).map(x => ({...x}));
    let editingMailId: string | null = null;
    let editingWebId: string | null = null;

    // ================= 关联邮件 =================
    const mailNode = el("div", "syfe-pl__linkseditor");
    const mailInputs = el("div", "syfe-pl__linkinputs");
    const mailSubjectInput = el("input", "b3-text-field") as HTMLInputElement;
    mailSubjectInput.type = "text";
    mailSubjectInput.id = "syfe-task-mail-subject";
    mailSubjectInput.placeholder = "邮件主题（留空可自动取名）";
    const mailFromInput = el("input", "b3-text-field") as HTMLInputElement;
    mailFromInput.type = "text";
    mailFromInput.id = "syfe-task-mail-from";
    mailFromInput.placeholder = "发件人 / 邮箱（如 张三 <a@b.com>）";
    const mailDateInput = el("input", "b3-text-field") as HTMLInputElement;
    mailDateInput.type = "date";
    mailDateInput.id = "syfe-task-mail-date";
    mailDateInput.title = "邮件日期（可选）";
    const mailLocInput = el("input", "b3-text-field") as HTMLInputElement;
    mailLocInput.type = "text";
    mailLocInput.id = "syfe-task-mail-location";
    mailLocInput.className = "b3-text-field syfe-pl__linkwide";
    mailLocInput.placeholder = "邮件链接/位置（imap://、outlook://、mailto:、本地 .eml/.md、网页邮箱链接；留空则按发件人邮箱打开）";
    const mailNoteInput = el("input", "b3-text-field") as HTMLInputElement;
    mailNoteInput.type = "text";
    mailNoteInput.id = "syfe-task-mail-note";
    mailNoteInput.className = "b3-text-field syfe-pl__linkwide";
    mailNoteInput.placeholder = "摘要 / 备注（可选）";
    mailInputs.append(mailSubjectInput, mailFromInput, mailDateInput, mailLocInput, mailNoteInput);

    const mailBtns = el("div", "syfe-pl__inline syfe-pl__linkbtns");
    const addMailBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "＋ 添加邮件") as HTMLButtonElement;
    const pasteMailBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "📋 从剪贴板识别") as HTMLButtonElement;
    const cancelMailBtn = el("button", "b3-button b3-button--text syfe-pl__minibtn", "取消编辑") as HTMLButtonElement;
    for (const b of [addMailBtn, pasteMailBtn, cancelMailBtn]) b.type = "button";
    mailBtns.append(addMailBtn, pasteMailBtn, cancelMailBtn);
    const mailList = el("div", "syfe-pl__linklist");
    mailNode.append(mailInputs, mailBtns, mailList);

    const resetMailInputs = () => {
        mailSubjectInput.value = "";
        mailFromInput.value = "";
        mailDateInput.value = "";
        mailLocInput.value = "";
        mailNoteInput.value = "";
        editingMailId = null;
        renderMailList();
    };
    const mailRowHTML = (m: TaskMailLink) => {
        const metaBits = [m.from, m.date, m.location].filter(Boolean).map(x => escapeHTML(String(x)));
        return `<div class="syfe-pl__linkrow" data-link-id="${escapeHTML(m.id)}">
            <span class="syfe-pl__linkicon">✉</span>
            <div class="syfe-pl__linkbody">
                <div class="syfe-pl__linktitle">${escapeHTML(m.subject || "未命名邮件")}</div>
                ${metaBits.length ? `<div class="syfe-pl__linkmeta">${metaBits.join(" · ")}</div>` : ""}
                ${m.note ? `<div class="syfe-pl__linknote">${escapeHTML(m.note)}</div>` : ""}
            </div>
            <div class="syfe-pl__linkacts">
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-link-act="open">打开</button>
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-link-act="edit">编辑</button>
                <button type="button" class="b3-button b3-button--outline syfe-pl__iconbtn" data-link-act="del" title="移除关联">×</button>
            </div>
        </div>`;
    };
    const renderMailList = () => {
        mailList.innerHTML = draftMails.map(mailRowHTML).join("")
            || `<div class="syfe-pl__formhint">还没有关联邮件；可填邮件头、从剪贴板识别，或粘贴邮箱里的邮件路径</div>`;
        addMailBtn.textContent = editingMailId ? "保存邮件修改" : "＋ 添加邮件";
        cancelMailBtn.style.display = editingMailId ? "" : "none";
    };
    renderMailList();

    const readMailForm = (): TaskMailLink | null => {
        const subjectRaw = mailSubjectInput.value.trim();
        const from = mailFromInput.value.trim();
        const location = mailLocInput.value.trim();
        const date = /^\d{4}-\d{2}-\d{2}$/.test(mailDateInput.value) ? mailDateInput.value : undefined;
        const note = mailNoteInput.value.trim();
        if (!subjectRaw && !from && !location && !note) {
            showMessage("请填写邮件主题、发件人或邮件链接/位置", 2200, "error");
            return null;
        }
        const subject = subjectRaw || mailSubjectFromLocation(location) || from || note.slice(0, 60) || "未命名邮件";
        const raw: TaskMailLink = {
            id: editingMailId || newTaskLinkId("ml"),
            subject,
            from: from || undefined,
            location: location || undefined,
            date,
            note: note || undefined,
            addedAt: editingMailId ? (draftMails.find(x => x.id === editingMailId)?.addedAt || Date.now()) : Date.now(),
        };
        return sanitizeTaskMailLinks([raw])?.[0] || null;
    };
    const saveMailForm = (item: TaskMailLink) => {
        const dup = draftMails.find(x => x.id !== editingMailId &&
            ((item.location && x.location && x.location === item.location)
                || (!item.location && !x.location && x.subject === item.subject && (x.from || "") === (item.from || ""))));
        if (dup) {
            showMessage("这封邮件已经在关联列表里了", 1800, "info");
            return;
        }
        if (editingMailId) {
            const idx = draftMails.findIndex(x => x.id === editingMailId);
            if (idx >= 0) draftMails[idx] = item;
            else draftMails.push(item);
        } else {
            if (draftMails.length >= 30) {
                showMessage("每个任务最多关联 30 封邮件", 2000, "error");
                return;
            }
            draftMails.push(item);
        }
        resetMailInputs();
    };
    addMailBtn.addEventListener("click", () => {
        const item = readMailForm();
        if (item) saveMailForm(item);
    });
    cancelMailBtn.addEventListener("click", resetMailInputs);
    pasteMailBtn.addEventListener("click", async () => {
        const text = await readClipboardText();
        const parsed = parseClipboardEmail(text);
        if (!parsed) {
            showMessage("剪贴板里没有识别到邮件信息：支持 发件人/主题/日期 邮件头、mailto:、imap://、outlook:// 或邮箱地址", 3200, "info");
            return;
        }
        mailSubjectInput.value = parsed.subject || "";
        mailFromInput.value = parsed.from || "";
        mailDateInput.value = parsed.date || "";
        mailLocInput.value = parsed.location || "";
        mailNoteInput.value = parsed.note || "";
        // 剪贴板里如果只有邮箱地址/邮件路径，顺带用文件名或发件人作为默认主题提示
        if (!mailSubjectInput.value) {
            mailSubjectInput.value = mailSubjectFromLocation(mailLocInput.value) || "";
        }
        showMessage("已从剪贴板填入邮件信息，核对后点「＋ 添加邮件」", 2200, "info");
    });
    mailList.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-link-act]") as HTMLElement | null;
        const row = (ev.target as HTMLElement).closest(".syfe-pl__linkrow") as HTMLElement | null;
        if (!btn || !row) return;
        const item = draftMails.find(x => x.id === row.dataset.linkId);
        if (!item) return;
        const act = btn.dataset.linkAct;
        if (act === "open") {
            openTaskMailLink(plugin, item);
        } else if (act === "del") {
            draftMails = draftMails.filter(x => x.id !== item.id);
            if (editingMailId === item.id) editingMailId = null;
            renderMailList();
        } else if (act === "edit") {
            editingMailId = item.id;
            mailSubjectInput.value = item.subject || "";
            mailFromInput.value = item.from || "";
            mailDateInput.value = item.date || "";
            mailLocInput.value = item.location || "";
            mailNoteInput.value = item.note || "";
            renderMailList();
            mailSubjectInput.focus();
        }
    });

    // ================= 关联网页 =================
    const webNode = el("div", "syfe-pl__linkseditor");
    const webInputs = el("div", "syfe-pl__linkinputs");
    const webUrlInput = el("input", "b3-text-field") as HTMLInputElement;
    webUrlInput.type = "text";
    webUrlInput.id = "syfe-task-web-url";
    webUrlInput.className = "b3-text-field syfe-pl__linkwide";
    webUrlInput.placeholder = "网页地址（https://… 或直接粘贴域名）";
    const webTitleInput = el("input", "b3-text-field") as HTMLInputElement;
    webTitleInput.type = "text";
    webTitleInput.id = "syfe-task-web-title";
    webTitleInput.placeholder = "网页标题（留空自动抓取）";
    const webNoteInput = el("input", "b3-text-field") as HTMLInputElement;
    webNoteInput.type = "text";
    webNoteInput.id = "syfe-task-web-note";
    webNoteInput.className = "b3-text-field syfe-pl__linkwide";
    webNoteInput.placeholder = "备注 / 摘要（留空自动用网页描述）";
    webInputs.append(webUrlInput, webTitleInput, webNoteInput);

    const webBtns = el("div", "syfe-pl__inline syfe-pl__linkbtns");
    const addWebBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "＋ 添加网页") as HTMLButtonElement;
    const fetchWebBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "🌐 抓取标题") as HTMLButtonElement;
    const pasteWebBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "📋 粘贴网址") as HTMLButtonElement;
    const cancelWebBtn = el("button", "b3-button b3-button--text syfe-pl__minibtn", "取消编辑") as HTMLButtonElement;
    for (const b of [addWebBtn, fetchWebBtn, pasteWebBtn, cancelWebBtn]) b.type = "button";
    webBtns.append(addWebBtn, fetchWebBtn, pasteWebBtn, cancelWebBtn);
    const webList = el("div", "syfe-pl__linklist");
    webNode.append(webInputs, webBtns, webList);

    const resetWebInputs = () => {
        webUrlInput.value = "";
        webTitleInput.value = "";
        webNoteInput.value = "";
        editingWebId = null;
        renderWebList();
    };
    const webRowHTML = (w: TaskWebLink) => `<div class="syfe-pl__linkrow" data-link-id="${escapeHTML(w.id)}">
        <span class="syfe-pl__linkicon">🌐</span>
        <div class="syfe-pl__linkbody">
            <div class="syfe-pl__linktitle">${escapeHTML(w.title || webHostOf(w.url) || "未命名网页")}</div>
            <div class="syfe-pl__linkmeta">${escapeHTML(w.url)}</div>
            ${w.note ? `<div class="syfe-pl__linknote">${escapeHTML(w.note)}</div>` : ""}
        </div>
        <div class="syfe-pl__linkacts">
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-link-act="open">打开</button>
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-link-act="external" title="用系统默认浏览器打开">↗</button>
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-link-act="edit">编辑</button>
            <button type="button" class="b3-button b3-button--outline syfe-pl__iconbtn" data-link-act="del" title="移除关联">×</button>
        </div>
    </div>`;
    const renderWebList = () => {
        webList.innerHTML = draftWebs.map(webRowHTML).join("")
            || `<div class="syfe-pl__formhint">还没有关联网页；粘贴网址后标题会自动抓取，也可直接用「📋 粘贴网址」</div>`;
        addWebBtn.textContent = editingWebId ? "保存网页修改" : "＋ 添加网页";
        cancelWebBtn.style.display = editingWebId ? "" : "none";
    };
    renderWebList();

    const fillWebFromUrl = async (rawUrl: string): Promise<{url: string; title: string; description: string} | null> => {
        const url = normalizeWebUrl(rawUrl);
        if (!url) {
            showMessage("请输入有效的网页链接（仅支持 http/https）", 2400, "error");
            return null;
        }
        const meta = await fetchWebPageMeta(url);
        return {url: meta.url || url, title: meta.title || webHostOf(url), description: meta.description || ""};
    };
    const saveWebForm = (item: TaskWebLink) => {
        if (draftWebs.some(x => x.id !== editingWebId && x.url === item.url)) {
            showMessage("这个网页已经在关联列表里了", 1800, "info");
            return;
        }
        if (editingWebId) {
            const idx = draftWebs.findIndex(x => x.id === editingWebId);
            if (idx >= 0) draftWebs[idx] = item;
            else draftWebs.push(item);
        } else {
            if (draftWebs.length >= 30) {
                showMessage("每个任务最多关联 30 个网页", 2000, "error");
                return;
            }
            draftWebs.push(item);
        }
        resetWebInputs();
    };
    fetchWebBtn.addEventListener("click", async () => {
        if (!normalizeWebUrl(webUrlInput.value)) {
            showMessage("请先填写有效的网页链接（仅支持 http/https）", 2400, "error");
            webUrlInput.focus();
            return;
        }
        fetchWebBtn.disabled = true;
        const oldText = fetchWebBtn.textContent;
        fetchWebBtn.textContent = "抓取中…";
        try {
            const meta = await fillWebFromUrl(webUrlInput.value);
            if (meta) {
                webUrlInput.value = meta.url;
                if (meta.title) webTitleInput.value = meta.title;
                if (!webNoteInput.value.trim() && meta.description) webNoteInput.value = meta.description;
                showMessage(`已抓取标题：${meta.title}`, 2200, "info");
            }
        } catch (e) {
            showMessage(`抓取失败：${(e as Error)?.message || e}（可直接填写标题后添加）`, 3000, "error");
        } finally {
            if (fetchWebBtn.isConnected) {
                fetchWebBtn.disabled = false;
                fetchWebBtn.textContent = oldText || "🌐 抓取标题";
            }
        }
    });
    addWebBtn.addEventListener("click", async () => {
        const url = normalizeWebUrl(webUrlInput.value);
        if (!url) {
            showMessage("请输入有效的网页链接（仅支持 http/https）", 2400, "error");
            webUrlInput.focus();
            return;
        }
        let title = webTitleInput.value.trim();
        let note = webNoteInput.value.trim();
        if (!title) {
            addWebBtn.disabled = true;
            const oldText = addWebBtn.textContent;
            addWebBtn.textContent = "抓取标题中…";
            try {
                const meta = await fetchWebPageMeta(url);
                webUrlInput.value = meta.url || url;
                title = meta.title || webHostOf(url);
                if (!note && meta.description) {
                    note = meta.description;
                    webNoteInput.value = note;
                }
                webTitleInput.value = title;
            } catch {
                title = webHostOf(url) || "未命名网页";
                webTitleInput.value = title;
            } finally {
                if (addWebBtn.isConnected) {
                    addWebBtn.disabled = false;
                    addWebBtn.textContent = oldText || "＋ 添加网页";
                }
            }
        }
        const raw: TaskWebLink = {
            id: editingWebId || newTaskLinkId("wl"),
            title: title || webHostOf(url) || "未命名网页",
            url,
            note: note || undefined,
            addedAt: editingWebId ? (draftWebs.find(x => x.id === editingWebId)?.addedAt || Date.now()) : Date.now(),
        };
        const item = sanitizeTaskWebLinks([raw])?.[0];
        if (item) saveWebForm(item);
    });
    cancelWebBtn.addEventListener("click", resetWebInputs);
    pasteWebBtn.addEventListener("click", async () => {
        const text = await readClipboardText();
        const parsed = parseClipboardWeb(text);
        if (!parsed) {
            const rawUrl = extractFirstWebUrl(text);
            if (rawUrl) {
                webUrlInput.value = rawUrl;
                showMessage("已粘贴网址，可点「🌐 抓取标题」", 2000, "info");
            } else {
                showMessage("剪贴板里没有识别到网址", 2200, "info");
            }
            return;
        }
        webUrlInput.value = parsed.url;
        webTitleInput.value = parsed.title || "";
        webNoteInput.value = "";
        if (!parsed.title) {
            // 没标题就顺手抓一下
            fetchWebBtn.click();
        }
        showMessage("已粘贴网址，可点「🌐 抓取标题」或直接添加", 2200, "info");
    });
    webList.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-link-act]") as HTMLElement | null;
        const row = (ev.target as HTMLElement).closest(".syfe-pl__linkrow") as HTMLElement | null;
        if (!btn || !row) return;
        const item = draftWebs.find(x => x.id === row.dataset.linkId);
        if (!item) return;
        const act = btn.dataset.linkAct;
        if (act === "open") {
            openTaskWebLink(plugin, item);
        } else if (act === "external") {
            const u = normalizeWebUrl(item.url);
            if (u) openExternalUrl(u);
        } else if (act === "del") {
            draftWebs = draftWebs.filter(x => x.id !== item.id);
            if (editingWebId === item.id) editingWebId = null;
            renderWebList();
        } else if (act === "edit") {
            editingWebId = item.id;
            webUrlInput.value = item.url || "";
            webTitleInput.value = item.title || "";
            webNoteInput.value = item.note || "";
            renderWebList();
            webUrlInput.focus();
        }
    });

    return {
        mailNode,
        webNode,
        collect: () => ({
            mailLinks: draftMails.length ? sanitizeTaskMailLinks(draftMails) : undefined,
            webLinks: draftWebs.length ? sanitizeTaskWebLinks(draftWebs) : undefined,
        }),
    };
}

/** Dock / Tab 里的「快速添加任务」输入框:回车即建 */
export function quickAddTask(plugin: IPlannerPlugin, title: string, listId?: string): Task | null {
    const name = (title || "").trim();
    if (!name) return null;
    return addTask(plugin, {title: name, listId: listId || INBOX_LIST_ID, due: todayKey()});
}

// ==== 训练计划排入任务（Momentum workout planBuilder） ====

export function openWorkoutScheduleDialog(plugin: IPlannerPlugin): void {
    const fitness = getFitness();
    const body = el("div", "syfe-pl__form");
    const splits = (fitness.splits || []).filter(s => (fitness.exercises || []).some(e => e.split === s.id));

    const startInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    startInput.type = "date";
    startInput.id = "syfe-wsched-start";
    startInput.value = todayKey();
    body.appendChild(formRow("开始日期", startInput, "每个训练日生成一条每周循环任务，首次截止日不早于开始日期"));

    body.appendChild(formRow("计划周数", numberField("syfe-wsched-weeks", 4, 1, 52), "到结束日期（开始日 + 周数×7 − 1 天）后，循环任务完成时不再生成下一次"));
    body.appendChild(formRow("标题前缀", textField("syfe-wsched-prefix", "健身训练", "如：减脂计划"), "生成任务标题「前缀 · 训练日 名称」，并自动打上 #健身 与训练日标签"));

    const timeInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    timeInput.type = "time";
    timeInput.id = "syfe-wsched-time";
    body.appendChild(formRow("训练时间（可选）", timeInput, "留空则不设置日程开始时间"));
    body.appendChild(formRow("每次预计时长（分钟）", numberField("syfe-wsched-minutes", 60, 1, 600)));

    const projSel = selectField("syfe-wsched-project", [
        {value: "", label: "不关联项目"},
        ...getProjects(false).map(p => ({value: p.id, label: p.name})),
    ], "");
    body.appendChild(formRow("关联项目", projSel));

    const wdWrap = el("div", "syfe-pl__formctrl");
    const defaultWds = suggestSplitWeekdays(splits.length);
    splits.forEach((s, i) => {
        const row = el("div", "syfe-pl__inline syfe-wsched__row");
        row.appendChild(el("span", "syfe-pl__formlabel syfe-wsched__label", `${s.id} · ${s.name}`));
        const sel = selectField<string>(`syfe-wsched-wd-${i}`, WEEKDAY_LABELS.map((label, wd) => ({
            value: String(wd),
            label,
        })), String(defaultWds[i] ?? 1));
        row.appendChild(sel);
        wdWrap.appendChild(row);
    });
    if (splits.length) {
        wdWrap.appendChild(el("div", "syfe-pl__formhint", "默认按训练日数量平均分配：2 天=一/四，3 天=一/三/五，4 天=一/二/四/六；可逐个调整"));
    } else {
        wdWrap.appendChild(el("div", "syfe-pl__formhint", "当前训练计划还没有动作：请先在健身页添加动作或载入示例动作"));
    }
    body.appendChild(formRow("每周训练安排", wdWrap, "每个训练日只生成一条主任务，动作会作为子步骤（勾选清单）一并写入，后续循环自动复制同一套动作"));

    formDialog({
        title: "训练计划排入任务",
        body,
        onSave: (root) => {
            if (!splits.length) {
                showMessage("还没有可排入的训练动作，请先在健身页添加动作或载入示例动作", 2600, "error");
                return false;
            }
            const startRaw = val(root, "syfe-wsched-start");
            const startDate = isValidKey(startRaw) ? startRaw : todayKey();
            const weeks = Math.max(1, Math.min(52, Math.round(Number(val(root, "syfe-wsched-weeks")) || 4)));
            const weekdays: Record<string, number> = {};
            splits.forEach((s, i) => {
                const wd = Number(val(root, `syfe-wsched-wd-${i}`));
                weekdays[s.id] = Number.isInteger(wd) && wd >= 0 && wd <= 6 ? wd : 1;
            });
            const timeRaw = val(root, "syfe-wsched-time");
            const res = createWorkoutScheduleTasks(plugin, fitness, {
                startDate,
                weeks,
                weekdays,
                scheduledTime: /^\d{2}:\d{2}$/.test(timeRaw) ? timeRaw : undefined,
                estimatedMinutes: Math.max(0, Number(val(root, "syfe-wsched-minutes")) || 0) || undefined,
                projectId: val(root, "syfe-wsched-project") || undefined,
                titlePrefix: val(root, "syfe-wsched-prefix") || "健身训练",
            });
            if (!res.created) {
                showMessage("没有可排入的训练日", 2400, "error");
                return false;
            }
            showMessage(`已创建 ${res.created} 条每周训练任务（${res.subtasks} 个动作子步骤），循环到 ${res.until} 结束`, 3200, "info");
            return true;
        },
    });
}

// ==== 倒数日 ====

export function openCountdownDialog(plugin: IPlannerPlugin, cd?: import("./types").Countdown, onDone?: () => void): void {
    const isNew = !cd;
    const c = cd || {
        id: "", title: "", date: addDays(todayKey(), 30), time: undefined, kind: "until" as const,
        repeatYearly: false, color: "#8257c9", icon: "📅", note: "", pinned: false, order: 0,
    };
    const body = el("div", "syfe-pl__formbody");
    body.appendChild(formRow("标题", textField("syfe-cd-title", c.title, "如:生日 / 考试 / 项目交付")));

    const iconRow = el("div", "syfe-pl__formctrl");
    iconRow.appendChild(hiddenValue("icon", c.icon));
    iconRow.appendChild(elHTML("div", "syfe-pl__gridwrap", emojiPicker(c.icon, "icon")));
    body.appendChild(formRow("图标", iconRow));

    const colorRow = el("div", "syfe-pl__formctrl");
    colorRow.appendChild(hiddenValue("color", c.color));
    colorRow.appendChild(elHTML("div", "syfe-pl__gridwrap", colorSwatches(GOAL_COLORS, c.color, "color")));
    body.appendChild(formRow("颜色", colorRow));

    body.appendChild(formRow("类型", selectField("syfe-cd-kind", [
        {value: "until", label: "倒数:还剩多少天"},
        {value: "since", label: "纪念:已经多少天"},
    ], c.kind)));

    const dateRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const dateInput = el("input", "b3-text-field") as HTMLInputElement;
    dateInput.type = "date";
    dateInput.id = "syfe-cd-date";
    dateInput.value = c.date;
    dateRow.appendChild(dateInput);
    const timeInput = el("input", "b3-text-field") as HTMLInputElement;
    timeInput.type = "time";
    timeInput.id = "syfe-cd-time";
    timeInput.value = c.time || "";
    dateRow.appendChild(timeInput);
    body.appendChild(formRow("日期", dateRow));

    body.appendChild(formRow("每年重复", checkboxRow("syfe-cd-repeat", "每年重复(生日 / 周年)", c.repeatYearly)));
    body.appendChild(formRow("置顶", checkboxRow("syfe-cd-pinned", "固定在面板顶部", c.pinned)));

    const note = el("textarea", "b3-text-field fn__block") as HTMLTextAreaElement;
    note.id = "syfe-cd-note";
    note.rows = 3;
    note.value = c.note;
    body.appendChild(formRow("备注", note));

    formDialog({
        title: isNew ? "新建倒数日" : "编辑倒数日",
        width: "480px",
        body,
        extraButtons: isNew ? [] : [{
            id: "syfe-pl-delete",
            label: "删除",
            cls: "b3-button--outline syfe-pl__danger",
            onClick: () => {
                deleteCountdown(plugin, c.id);
                onDone?.();
            },
        }],
        onSave: (root) => {
            const title = val(root, "syfe-cd-title").trim();
            const date = val(root, "syfe-cd-date");
            if (!title) {
                showMessage("标题不能为空");
                return false;
            }
            if (!isValidKey(date)) {
                showMessage("日期无效");
                return false;
            }
            const timeRaw = val(root, "syfe-cd-time");
            const patch = {
                title,
                date,
                time: /^\d{2}:\d{2}$/.test(timeRaw) ? timeRaw : undefined,
                kind: val<"until" | "since">(root, "syfe-cd-kind"),
                repeatYearly: checked(root, "syfe-cd-repeat"),
                pinned: checked(root, "syfe-cd-pinned"),
                icon: hiddenVal(root, "icon") || "📅",
                color: hiddenVal(root, "color") || "#8257c9",
                note: (root.querySelector("#syfe-cd-note") as HTMLTextAreaElement)?.value || "",
            };
            if (isNew) addCountdown(plugin, patch);
            else updateCountdown(plugin, c.id, patch);
            onDone?.();
        },
    });
}

// ==== 清单 ====

export function openListDialog(plugin: IPlannerPlugin, list?: TaskList, onDone?: () => void): void {
    const isNew = !list;
    const l = list || {id: "", name: "", color: "#8a7c6b", icon: "📋", order: 0};
    const body = el("div", "syfe-pl__formbody");
    body.appendChild(formRow("名称", textField("syfe-list-name", l.name, "如:工作 / 家庭 / 购物")));

    const iconRow = el("div", "syfe-pl__formctrl");
    iconRow.appendChild(hiddenValue("icon", l.icon));
    iconRow.appendChild(elHTML("div", "syfe-pl__gridwrap", emojiPicker(l.icon, "icon")));
    body.appendChild(formRow("图标", iconRow));

    const colorRow = el("div", "syfe-pl__formctrl");
    colorRow.appendChild(hiddenValue("color", l.color));
    colorRow.appendChild(elHTML("div", "syfe-pl__gridwrap", colorSwatches(GOAL_COLORS, l.color, "color")));
    body.appendChild(formRow("颜色", colorRow));

    formDialog({
        title: isNew ? "新建清单" : "编辑清单",
        width: "460px",
        body,
        extraButtons: (isNew || l.builtin) ? [] : [{
            id: "syfe-pl-delete",
            label: "删除清单",
            cls: "b3-button--outline syfe-pl__danger",
            onClick: () => {
                deleteTaskList(plugin, l.id);
                onDone?.();
            },
        }],
        onSave: (root) => {
            const name = val(root, "syfe-list-name").trim();
            if (!name) {
                showMessage("清单名称不能为空");
                return false;
            }
            const patch = {name, icon: hiddenVal(root, "icon") || "📋", color: hiddenVal(root, "color") || "#8a7c6b"};
            if (isNew) addTaskList(plugin, name, patch.color, patch.icon);
            else updateTaskList(plugin, l.id, patch);
            onDone?.();
        },
    });
}

// ==== 项目 =====

const RECENT_PROJECT_ICONS_KEY = "calendar-recent-icons";

function loadRecentProjectIcons(): string[] {
    try {
        const raw = localStorage.getItem(RECENT_PROJECT_ICONS_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(arr)) return [];
        return arr.filter((x): x is string => typeof x === "string" && !!x).slice(0, 10);
    } catch {
        return [];
    }
}

function rememberProjectIcon(icon: string): void {
    try {
        const next = [icon, ...loadRecentProjectIcons().filter(x => x !== icon)].slice(0, 10);
        localStorage.setItem(RECENT_PROJECT_ICONS_KEY, JSON.stringify(next));
    } catch {
        /* localStorage 不可用时忽略 */
    }
}

function safeHexColor(color: string, fallback = "#4c8bff"): string {
    return /^#[0-9a-fA-F]{6}$/.test(color) ? color : fallback;
}

export function openProjectDialog(plugin: IPlannerPlugin, project?: Project, onDone?: () => void): void {
    const isNew = !project;
    const pr = project || {
        id: "", name: "", color: "#4c8bff", icon: "📁", archived: false, order: 0, createdAt: 0,
    } as Project;
    const body = el("div", "syfe-pl__formbody");
    const nameInput = textField("syfe-proj-name", pr.name, "如：产品开发 / 个人成长");
    body.appendChild(formRow("项目名称", nameInput));
    const iconRow = el("div", "syfe-pl__formctrl");
    iconRow.appendChild(hiddenValue("icon", pr.icon || "📁"));
    const recent = loadRecentProjectIcons();
    if (recent.length) {
        iconRow.appendChild(elHTML("div", "syfe-pl__recentwrap", `<div class="syfe-pl__small">最近使用</div>
            <div class="syfe-pl__emojis">${recent.map(e => `<span class="syfe-pl__emoji${e === pr.icon ? " is-active" : ""}" data-name="icon" data-value="${escapeHTML(e)}" title="最近使用">${escapeHTML(e)}</span>`).join("")}</div>`));
    }
    iconRow.appendChild(elHTML("div", "syfe-pl__gridwrap", emojiPicker(pr.icon || "📁", "icon")));
    body.appendChild(formRow("图标", iconRow));
    const colorRow = el("div", "syfe-pl__formctrl");
    colorRow.appendChild(hiddenValue("color", safeHexColor(pr.color)));
    colorRow.appendChild(elHTML("div", "syfe-pl__gridwrap", colorSwatches(GOAL_COLORS, pr.color, "color")));
    const customColor = el("div", "syfe-pl__colorcustom");
    customColor.innerHTML = `<label class="syfe-pl__small">自定义颜色 <input type="color" id="syfe-proj-color-pick" value="${safeHexColor(pr.color)}"></label>
        <input class="b3-text-field syfe-pl__hexinput" id="syfe-proj-color-hex" type="text" maxlength="7" value="${escapeHTML(safeHexColor(pr.color))}" placeholder="#4c8bff" title="十六进制颜色，如 #4c8bff">`;
    colorRow.appendChild(customColor);
    body.appendChild(formRow("颜色", colorRow));
    const preview = el("div", "syfe-proj__preview");
    body.appendChild(formRow("预览", preview));
    if (!isNew) {
        body.appendChild(formRow("归档", checkboxRow("syfe-proj-archived", "归档后不出现在筛选/新建默认列表", pr.archived)));
    }
    const dialog = formDialog({
        title: isNew ? "新建项目" : "编辑项目",
        width: "480px",
        body,
        extraButtons: isNew ? [] : [{
            id: "syfe-pl-delete",
            label: "删除项目",
            cls: "b3-button--outline syfe-pl__danger",
            onClick: () => {
                deleteProject(plugin, pr.id);
                onDone?.();
            },
        }],
        onSave: (root) => {
            const name = val(root, "syfe-proj-name").trim();
            if (!name) {
                showMessage("项目名称不能为空");
                return false;
            }
            const icon = hiddenVal(root, "icon") || "📁";
            const patch = {
                name,
                icon,
                color: safeHexColor(hiddenVal(root, "color"), "#4c8bff"),
                archived: checked(root, "syfe-proj-archived"),
            };
            rememberProjectIcon(icon);
            if (isNew) addProject(plugin, patch);
            else updateProject(plugin, pr.id, patch);
            onDone?.();
        },
    });

    // 实时预览卡 + 自定义颜色同步（原生 color picker <-> hex 文本 <-> 色板）
    const rootEl = dialog.element as HTMLElement;
    const colorHidden = rootEl.querySelector('input[name="color"]') as HTMLInputElement | null;
    const iconHidden = rootEl.querySelector('input[name="icon"]') as HTMLInputElement | null;
    const pickEl = rootEl.querySelector("#syfe-proj-color-pick") as HTMLInputElement | null;
    const hexEl = rootEl.querySelector("#syfe-proj-color-hex") as HTMLInputElement | null;
    const renderPreview = () => {
        const color = safeHexColor(colorHidden?.value || "", "#4c8bff");
        const icon = iconHidden?.value || "📁";
        const name = ((rootEl.querySelector("#syfe-proj-name") as HTMLInputElement | null)?.value || "").trim() || "项目名称";
        preview.style.borderColor = color;
        preview.innerHTML = `<span class="syfe-proj__previewicon" style="background:${color}22;border-color:${color};color:${color}">${escapeHTML(icon)}</span>
            <div class="syfe-proj__previewbody"><b style="color:${color}">${escapeHTML(name)}</b><span class="syfe-pl__small">项目卡片实时预览</span></div>`;
    };
    const syncSwatches = (color: string) => {
        rootEl.querySelectorAll('.syfe-pl__swatches .syfe-pl__swatch[data-name="color"]').forEach(x => {
            x.classList.toggle("is-active", (x as HTMLElement).dataset.value === color);
        });
    };
    const pushColor = (color: string, syncText = true, syncPicker = true) => {
        if (!colorHidden) return;
        const next = safeHexColor(color, colorHidden.value || "#4c8bff");
        colorHidden.value = next;
        if (syncText && hexEl) hexEl.value = next;
        if (syncPicker && pickEl) pickEl.value = next;
        syncSwatches(next);
        renderPreview();
    };
    renderPreview();
    (nameInput as HTMLInputElement).addEventListener("input", renderPreview);
    pickEl?.addEventListener("input", () => pushColor(pickEl.value, true, false));
    pickEl?.addEventListener("change", () => pushColor(pickEl.value, true, false));
    hexEl?.addEventListener("input", () => {
        if (/^#[0-9a-fA-F]{6}$/.test(hexEl.value.trim())) pushColor(hexEl.value.trim(), false, true);
    });
    hexEl?.addEventListener("change", () => pushColor(hexEl.value.trim(), true, true));
    rootEl.addEventListener("click", (ev) => {
        const picker = (ev.target as HTMLElement).closest("[data-name][data-value]") as HTMLElement | null;
        if (!picker) return;
        if (picker.dataset.name === "color") pushColor(picker.dataset.value || "", true, true);
        else if (picker.dataset.name === "icon") renderPreview();
    });
}

export function openProjectManagerDialog(plugin: IPlannerPlugin, onDone?: () => void): void {
    const dialog = new Dialog({
        title: "管理项目",
        width: "560px",
        content: `<div class="b3-dialog__content"><div class="syfe-pl__formbody">
            <div id="syfe-proj-list" class="syfe-proj__list"></div>
            <div class="syfe-pl__inline"><button class="b3-button b3-button--outline" id="syfe-proj-new">+ 新建项目</button></div>
        </div></div>
        <div class="b3-dialog__action"><button class="b3-button b3-button--cancel" id="syfe-proj-close">关闭</button></div>`,
    });
    const root = dialog.element;
    const listEl = root.querySelector("#syfe-proj-list") as HTMLElement;
    const renderList = () => {
        const projects = getProjects();
        const tasks = getData().tasks;
        listEl.innerHTML = projects.length ? projects.map(pr => {
            const cnt = tasks.filter(t => t.projectId === pr.id).length;
            return `<div class="syfe-proj__row" data-pid="${escapeHTML(pr.id)}">
                <span class="syfe-proj__icon">${escapeHTML(pr.icon || "📁")}</span>
                <span class="syfe-proj__dot" style="background:${escapeHTML(pr.color)}"></span>
                <b class="syfe-proj__name">${escapeHTML(pr.name)}${pr.archived ? ` <span class="syfe-pl__small">（已归档）</span>` : ""}</b>
                <span class="syfe-pl__small">${cnt} 个任务</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-proj-act="archive">${pr.archived ? "取消归档" : "归档"}</button>
                <button class="b3-button b3-button--outline syfe-pl__minibtn" data-proj-act="edit">编辑</button>
                <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-proj-act="del">删除</button>
            </div>`;
        }).join("") : `<div class="syfe-pl__formhint">还没有项目，点击下方新建；任务可在编辑对话框里归属项目。</div>`;
    };
    renderList();
    root.querySelector("#syfe-proj-close")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-proj-new")?.addEventListener("click", () => {
        openProjectDialog(plugin, undefined, () => {
            renderList();
            onDone?.();
        });
    });
    listEl.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const actBtn = target.closest("[data-proj-act]") as HTMLElement | null;
        const row = target.closest("[data-pid]") as HTMLElement | null;
        if (!actBtn || !row) return;
        const id = row.dataset.pid || "";
        const pr = getProjects().find(x => x.id === id);
        if (!pr) return;
        const act = actBtn.dataset.projAct;
        if (act === "edit") {
            openProjectDialog(plugin, pr, () => {
                renderList();
                onDone?.();
            });
        } else if (act === "archive") {
            updateProject(plugin, id, {archived: !pr.archived});
            renderList();
            onDone?.();
        } else if (act === "del") {
            confirm("删除项目", `确定删除项目“${pr.name}”？关联任务会保留，但不再归属该项目。`, () => {
                deleteProject(plugin, id);
                renderList();
                onDone?.();
            });
        }
    });
}

// ==== 设置 ====

export function openPlannerSettingsDialog(plugin: IPlannerPlugin, onDone?: () => void): void {
    const s = getSettings();
    const body = el("div", "syfe-pl__formbody");

    body.appendChild(formRow("番茄设置", el("div", "syfe-pl__formhint",
        "专注时长单位为分钟;每完成若干个专注段自动进入一次长休息")));

    const pomoRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    pomoRow.appendChild(numberField("syfe-pl-focus", s.pomodoro.focus, 1, 180));
    pomoRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "专注 /"));
    pomoRow.appendChild(numberField("syfe-pl-short", s.pomodoro.short, 1, 60));
    pomoRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "短休 /"));
    pomoRow.appendChild(numberField("syfe-pl-long", s.pomodoro.long, 1, 120));
    body.appendChild(formRow("时长(分钟)", pomoRow));

    const longEveryRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    longEveryRow.appendChild(numberField("syfe-pl-longevery", s.pomodoro.longEvery, 2, 12));
    longEveryRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "个专注后进长休息"));
    body.appendChild(formRow("长休息间隔", longEveryRow));

    body.appendChild(formRow("自动续接", checkboxRow("syfe-pl-autobreak", "专注结束自动开始休息", s.pomodoro.autoStartBreak)));
    body.appendChild(formRow("", checkboxRow("syfe-pl-autonext", "休息结束自动开始下一轮专注", s.pomodoro.autoStartNext)));

    const cdRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    cdRow.appendChild(numberField("syfe-pl-cdmin", s.defaultCountdownMin, 1, 600));
    cdRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "分钟(倒计时模式默认)"));
    body.appendChild(formRow("倒计时默认", cdRow));

    body.appendChild(formRow("提醒", checkboxRow("syfe-pl-notify", "阶段结束时显示提示", s.notify)));
    body.appendChild(formRow("", checkboxRow("syfe-pl-sound", "阶段结束时播放提示音", s.sound)));
    body.appendChild(formRow("系统通知", checkboxRow("syfe-pl-reminders", "开启任务 / 习惯 / 倒数日系统通知", s.remindersEnabled)));
    body.appendChild(formRow("逾期顺延", checkboxRow("syfe-pl-carryover", "每天自动把逾期未完成的待办顺延到今天（保留原截止日）", s.carryOverOverdue)));
    body.appendChild(formRow("", checkboxRow("syfe-pl-overdue", "任务超过计划时段仍未完成时提醒", s.notifyOverdue)));
    body.appendChild(formRow("", checkboxRow("syfe-pl-estimate", "任务累计计时超过预计时长时提醒", s.notifyEstimateExceeded)));
    body.appendChild(formRow("", checkboxRow("syfe-pl-deadlines", "倒数日提前一天 / 当天 / 到点提醒", s.notifyDeadlines)));
    const leadRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    leadRow.appendChild(numberField("syfe-pl-lead", s.reminderLeadMinutes, 0, 120));
    leadRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "分钟 · 计划时段开始前提前提醒（0 = 不提前）"));
    body.appendChild(formRow("提前提醒", leadRow));
    body.appendChild(formRow("提醒事项", checkboxRow("syfe-pl-notify-reminders", "任务到点 / 计划开始前 / 习惯每日提醒（关闭后仍保留下方超时、预计、倒数日通知）", s.notifyReminders)));
    const checkIntervalRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    checkIntervalRow.appendChild(numberField("syfe-pl-check-interval", Math.round((Number(s.reminderCheckIntervalMs) || 60000) / 1000), 5, 600));
    checkIntervalRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "秒 · 提醒/超时检查间隔（Momentum checkIntervalMs，默认 60）"));
    body.appendChild(formRow("检查间隔", checkIntervalRow));

    // —— 财务：货币符号 / 月报笔记目录 / Excel 导出目录（Momentum financeCurrency / financeExportFolder / financeExcelExportFolder） ——
    const currencyInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    currencyInput.id = "syfe-pl-finance-currency";
    currencyInput.placeholder = "留空 = ¥；可填 $、€、£、₽ 等";
    currencyInput.value = s.financeCurrency || "";
    currencyInput.maxLength = 8;
    body.appendChild(formRow("财务", el("div", "syfe-pl__formhint", "以下设置作用于财务视图、任务计费金额、月报/笔记导出与可读笔记。")));
    body.appendChild(formRow("货币符号", currencyInput));
    const exportFolderInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    exportFolderInput.id = "syfe-pl-finance-export-folder";
    exportFolderInput.placeholder = "留空 = 财务月报；例如 归档/财务";
    exportFolderInput.value = s.financeExportFolder || "";
    body.appendChild(formRow("月报笔记目录", exportFolderInput));
    const excelFolderInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    excelFolderInput.id = "syfe-pl-finance-excel-folder";
    excelFolderInput.placeholder = "留空回退月报笔记目录；两者都留空 = 浏览器下载";
    excelFolderInput.value = s.financeExcelExportFolder || "";
    body.appendChild(formRow("Excel 导出目录", excelFolderInput));
    body.appendChild(formRow("", el("div", "syfe-pl__formhint", "目录相对思源 /data；设置 Excel 目录后，导出月度/年度 Excel 会直接写入该目录，不再走浏览器下载。")));

    // —— ntfy.sh 推送通知（Momentum NotificationService：延时推送 / 每日摘要，关闭思源也能送达） ——
    const ntfyEnableRow = checkboxRow("syfe-pl-ntfy-enabled", "启用 ntfy.sh 推送（手机等设备即使思源关闭也可收到）", s.ntfyEnabled);
    const ntfyTopicInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    ntfyTopicInput.id = "syfe-pl-ntfy-topic";
    ntfyTopicInput.placeholder = "ntfy 主题（频道名，开启时若为空自动生成）";
    ntfyTopicInput.value = s.ntfyTopic || "";
    const ntfyGenBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "生成随机主题") as HTMLButtonElement;
    ntfyGenBtn.type = "button";
    ntfyGenBtn.id = "syfe-pl-ntfy-gen";
    ntfyGenBtn.addEventListener("click", () => {
        const rnd = Math.random().toString(36).slice(2, 8);
        ntfyTopicInput.value = `siyuan-${Date.now().toString(36)}-${rnd}`;
    });
    ntfyEnableRow.querySelector("input")?.addEventListener("change", () => {
        const on = !!(ntfyEnableRow.querySelector("input") as HTMLInputElement | null)?.checked;
        if (on && !ntfyTopicInput.value.trim()) ntfyGenBtn.click();
    });
    const ntfyTopicWrap = el("div", "syfe-pl__formctrl");
    const ntfyTopicLine = el("div", "syfe-pl__inline syfe-pl__formctrl");
    ntfyTopicLine.appendChild(ntfyTopicInput);
    ntfyTopicLine.appendChild(ntfyGenBtn);
    ntfyTopicWrap.appendChild(ntfyTopicLine);
    const ntfyServerInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    ntfyServerInput.id = "syfe-pl-ntfy-server";
    ntfyServerInput.placeholder = "https://ntfy.sh（可填自建/代理地址）";
    ntfyServerInput.value = s.ntfyServer || "https://ntfy.sh";
    ntfyTopicWrap.appendChild(el("div", "syfe-pl__formhint", "主题相当于接收频道，手机安装 ntfy 后订阅同一主题；服务地址默认 ntfy.sh，可换自建地址。"));
    body.appendChild(formRow("ntfy 推送", ntfyEnableRow));
    body.appendChild(formRow("ntfy 主题", ntfyTopicWrap));
    body.appendChild(formRow("ntfy 服务地址", ntfyServerInput));
    body.appendChild(formRow("计划任务推送", checkboxRow("syfe-pl-ntfy-scheduled", "任务计划开始前用 X-Delay 预排 ntfy 推送（需开启 ntfy）", s.ntfyScheduledEnabled)));
    body.appendChild(formRow("每日摘要", checkboxRow("syfe-pl-ntfy-digest", "每天推送今日任务 / 习惯摘要（需开启 ntfy）", s.ntfyDailyDigestEnabled)));
    const ntfyDigestRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const ntfyDigestTimeInput = el("input", "b3-text-field") as HTMLInputElement;
    ntfyDigestTimeInput.type = "time";
    ntfyDigestTimeInput.id = "syfe-pl-ntfy-digest-time";
    ntfyDigestTimeInput.value = s.ntfyDigestTime || "06:00";
    ntfyDigestRow.appendChild(ntfyDigestTimeInput);
    ntfyDigestRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "摘要发送时间"));
    body.appendChild(formRow("摘要时间", ntfyDigestRow));
    body.appendChild(formRow("摘要投递方式", checkboxRow("syfe-pl-ntfy-digest-delayed", "用 X-Delay 预排（关闭思源也能收到；取消勾选则仅思源打开时本地定时发送）", s.ntfyDigestDelayed !== false)));
    const ntfyBtns = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const ntfyTestBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "发送测试推送") as HTMLButtonElement;
    ntfyTestBtn.type = "button";
    ntfyTestBtn.id = "syfe-pl-ntfy-test";
    const ntfyDigestNowBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "立即发送今日摘要") as HTMLButtonElement;
    ntfyDigestNowBtn.type = "button";
    ntfyDigestNowBtn.id = "syfe-pl-ntfy-digest-now";
    const ntfyStatus = el("span", "syfe-pl__formhint syfe-pl__inlinehint", "");
    ntfyStatus.id = "syfe-pl-ntfy-status";
    ntfyBtns.appendChild(ntfyTestBtn);
    ntfyBtns.appendChild(ntfyDigestNowBtn);
    ntfyBtns.appendChild(ntfyStatus);
    body.appendChild(formRow("ntfy 测试", ntfyBtns));
    const ntfyOverride = () => ({
        topic: ntfyTopicInput.value.trim(),
        server: ntfyServerInput.value.trim() || "https://ntfy.sh",
        digestTime: ntfyDigestTimeInput.value || "06:00",
    });
    ntfyTestBtn.addEventListener("click", async () => {
        const ov = ntfyOverride();
        if (!ov.topic) {
            showMessage("请先填写 ntfy 主题", 2000, "error");
            ntfyTopicInput.focus();
            return;
        }
        ntfyTestBtn.disabled = true;
        ntfyTestBtn.textContent = "发送中…";
        ntfyStatus.textContent = "正在发送测试推送…";
        try {
            const res = await testNtfyImmediate(plugin, ov);
            ntfyStatus.textContent = res.ok ? `已发送到 ${ov.server}/${ov.topic}` : `失败：${res.error || "未知错误"}`;
            showMessage(res.ok ? "ntfy 测试推送已发送" : `ntfy 测试失败：${res.error || "未知错误"}`, 2600, res.ok ? "info" : "error");
        } catch (e) {
            const msg = String((e as Error)?.message || e);
            ntfyStatus.textContent = `失败：${msg}`;
            showMessage(`ntfy 测试失败：${msg}`, 2600, "error");
        } finally {
            if (ntfyTestBtn.isConnected) {
                ntfyTestBtn.disabled = false;
                ntfyTestBtn.textContent = "发送测试推送";
            }
        }
    });
    ntfyDigestNowBtn.addEventListener("click", async () => {
        const ov = ntfyOverride();
        if (!ov.topic) {
            showMessage("请先填写 ntfy 主题", 2000, "error");
            ntfyTopicInput.focus();
            return;
        }
        ntfyDigestNowBtn.disabled = true;
        ntfyDigestNowBtn.textContent = "发送中…";
        ntfyStatus.textContent = "正在生成并发送今日摘要…";
        try {
            const res = await sendNtfyDigestNow(plugin, ov);
            ntfyStatus.textContent = res.ok ? `今日摘要已发送（${res.chars || 0} 字符）` : `失败：${res.error || "未知错误"}`;
            showMessage(res.ok ? "今日摘要已发送到 ntfy" : `摘要发送失败：${res.error || "未知错误"}`, 2800, res.ok ? "info" : "error");
        } catch (e) {
            const msg = String((e as Error)?.message || e);
            ntfyStatus.textContent = `失败：${msg}`;
            showMessage(`摘要发送失败：${msg}`, 2600, "error");
        } finally {
            if (ntfyDigestNowBtn.isConnected) {
                ntfyDigestNowBtn.disabled = false;
                ntfyDigestNowBtn.textContent = "立即发送今日摘要";
            }
        }
    });

    body.appendChild(formRow("一周起始于", selectField("syfe-pl-weekstart", [
        {value: "1", label: "周一"},
        {value: "0", label: "周日"},
    ], String(s.weekStart))));

    const heatRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    heatRow.appendChild(numberField("syfe-pl-heat", s.heatmapWeeks, 4, 53));
    heatRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "周"));
    body.appendChild(formRow("热力图跨度", heatRow));

    // —— 今日页区块排序（参考 life HOME 组件排序：↑/↓ 调整，保存后写 todaySectionOrder） ——
    const todayOrderWrap = el("div", "syfe-pl__todayorder");
    todayOrderWrap.appendChild(el("div", "syfe-pl__formhint",
        "「今日」页各区块的展示顺序。用 ↑/↓ 调整，点击底部保存后生效；旧配置缺少新字段时自动补齐默认顺序。"));
    const todayOrderList = el("div", "syfe-pl__todayorderlist");
    const todayOrderInput = document.createElement("input");
    todayOrderInput.type = "hidden";
    todayOrderInput.id = "syfe-pl-today-order";
    let todayOrder: TodaySectionId[] = normalizeTodaySectionOrder(s.todaySectionOrder);
    const syncTodayOrderInput = (): void => {
        todayOrderInput.value = todayOrder.join(",");
    };
    const renderTodayOrderRows = (): void => {
        todayOrderList.innerHTML = "";
        todayOrder.forEach((id, i) => {
            const def = TODAY_SECTIONS.find(x => x.id === id);
            const row = el("div", "syfe-pl__todayorderrow");
            row.dataset.todaySection = id;
            row.appendChild(el("span", "syfe-pl__todayordername", def?.name ?? id));
            const up = document.createElement("button");
            up.type = "button";
            up.className = "b3-button b3-button--outline syfe-pl__minibtn";
            up.id = `syfe-pl-today-up-${id}`;
            up.textContent = "↑";
            up.title = "上移";
            up.disabled = i === 0;
            up.addEventListener("click", () => {
                if (i <= 0) return;
                [todayOrder[i - 1], todayOrder[i]] = [todayOrder[i], todayOrder[i - 1]];
                syncTodayOrderInput();
                renderTodayOrderRows();
            });
            const down = document.createElement("button");
            down.type = "button";
            down.className = "b3-button b3-button--outline syfe-pl__minibtn";
            down.id = `syfe-pl-today-down-${id}`;
            down.textContent = "↓";
            down.title = "下移";
            down.disabled = i === todayOrder.length - 1;
            down.addEventListener("click", () => {
                if (i >= todayOrder.length - 1) return;
                [todayOrder[i + 1], todayOrder[i]] = [todayOrder[i], todayOrder[i + 1]];
                syncTodayOrderInput();
                renderTodayOrderRows();
            });
            row.appendChild(up);
            row.appendChild(down);
            todayOrderList.appendChild(row);
        });
    };
    renderTodayOrderRows();
    syncTodayOrderInput();
    const todayOrderResetBtn = document.createElement("button");
    todayOrderResetBtn.type = "button";
    todayOrderResetBtn.className = "b3-button b3-button--outline syfe-pl__minibtn";
    todayOrderResetBtn.id = "syfe-pl-today-order-reset";
    todayOrderResetBtn.textContent = "恢复默认顺序";
    todayOrderResetBtn.addEventListener("click", () => {
        todayOrder = DEFAULT_TODAY_SECTION_ORDER.slice();
        syncTodayOrderInput();
        renderTodayOrderRows();
    });
    todayOrderWrap.appendChild(todayOrderList);
    todayOrderWrap.appendChild(todayOrderInput);
    todayOrderWrap.appendChild(todayOrderResetBtn);
    body.appendChild(formRow("今日页区块排序", todayOrderWrap));

    body.appendChild(formRow("日历周号", checkboxRow("syfe-pl-calweeknum", "显示 ISO 周号", s.calShowWeekNumbers)));
    body.appendChild(formRow("隐藏周末", checkboxRow("syfe-pl-calhideweekend", "日历隐藏周六 / 周日", s.calHideWeekends)));
    body.appendChild(formRow("当天新增文件", checkboxRow("syfe-pl-calshowadded", "日历当日明细显示当天新增的文件", s.homeCalendarShowAdded !== false)));
    body.appendChild(formRow("当天修改文件", checkboxRow("syfe-pl-calshowmodified", "日历当日明细显示当天修改的文件", s.homeCalendarShowModified !== false)));
    const calHourRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    calHourRow.appendChild(numberField("syfe-pl-calstarthour", s.calStartHour, 0, 23));
    calHourRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "点 至"));
    calHourRow.appendChild(numberField("syfe-pl-calendhour", s.calEndHour, 1, 24));
    calHourRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "点 · 每小时高度"));
    calHourRow.appendChild(numberField("syfe-pl-calhourheight", s.calHourHeight, 28, 120));
    calHourRow.appendChild(el("span", "syfe-pl__formhint syfe-pl__inlinehint", "px"));
    body.appendChild(formRow("日历时间网格", calHourRow));

    // —— Google Tasks 双向同步（Momentum googletasks / gtSync 按功能并入） ——
    const gtEnabledRow = checkboxRow("syfe-pl-gt-enabled", "启用 Google Tasks 双向同步（任务清单 ↔ Google Tasks）", s.googleTasksEnabled);
    body.appendChild(formRow("Google Tasks", gtEnabledRow));
    const gtStartupRow = checkboxRow("syfe-pl-gt-startup", "思源启动后自动同步一次（只做安全写入，不做批量删除）", s.googleTasksSyncOnStartup);
    body.appendChild(formRow("启动同步", gtStartupRow));
    const gtAccessInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    gtAccessInput.type = "password";
    gtAccessInput.id = "syfe-pl-gt-access";
    gtAccessInput.placeholder = "Access Token（可直接粘贴，或只填 Refresh Token 自动续期）";
    gtAccessInput.autocomplete = "off";
    gtAccessInput.value = s.googleTasksAccessToken || "";
    body.appendChild(formRow("Access Token", gtAccessInput));
    const gtRefreshInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    gtRefreshInput.type = "password";
    gtRefreshInput.id = "syfe-pl-gt-refresh";
    gtRefreshInput.placeholder = "Refresh Token（可选，过期时自动换新 Access Token）";
    gtRefreshInput.autocomplete = "off";
    gtRefreshInput.value = s.googleTasksRefreshToken || "";
    body.appendChild(formRow("Refresh Token", gtRefreshInput));
    const gtClientRow = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const gtClientIdInput = el("input", "b3-text-field") as HTMLInputElement;
    gtClientIdInput.id = "syfe-pl-gt-client-id";
    gtClientIdInput.placeholder = "Client ID";
    gtClientIdInput.value = s.googleTasksClientId || "";
    const gtClientSecretInput = el("input", "b3-text-field") as HTMLInputElement;
    gtClientSecretInput.type = "password";
    gtClientSecretInput.id = "syfe-pl-gt-client-secret";
    gtClientSecretInput.placeholder = "Client Secret";
    gtClientSecretInput.autocomplete = "off";
    gtClientSecretInput.value = s.googleTasksClientSecret || "";
    gtClientRow.appendChild(gtClientIdInput);
    gtClientRow.appendChild(gtClientSecretInput);
    body.appendChild(formRow("OAuth 应用", gtClientRow));
    const gtApiInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    gtApiInput.id = "syfe-pl-gt-api";
    gtApiInput.placeholder = DEFAULT_GOOGLE_TASKS_API;
    gtApiInput.value = s.googleTasksApiBase || DEFAULT_GOOGLE_TASKS_API;
    body.appendChild(formRow("Tasks API", gtApiInput));
    const gtTokenUrlInput = el("input", "b3-text-field fn__block") as HTMLInputElement;
    gtTokenUrlInput.id = "syfe-pl-gt-token-url";
    gtTokenUrlInput.placeholder = DEFAULT_GOOGLE_TASKS_TOKEN_URL;
    gtTokenUrlInput.value = s.googleTasksTokenUrl || DEFAULT_GOOGLE_TASKS_TOKEN_URL;
    body.appendChild(formRow("Token 地址", gtTokenUrlInput));
    const gtBtns = el("div", "syfe-pl__formctrl syfe-pl__inline");
    const gtSyncBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "立即同步（手动确认）") as HTMLButtonElement;
    gtSyncBtn.type = "button";
    gtSyncBtn.id = "syfe-pl-gt-sync";
    const gtStatus = el("span", "syfe-pl__formhint syfe-pl__inlinehint", "");
    gtStatus.id = "syfe-pl-gt-status";
    const gtState = getGoogleTasksSyncState();
    if (gtState.lastSyncAt) {
        const d = new Date(gtState.lastSyncAt);
        const p = (n: number) => String(n).padStart(2, "0");
        gtStatus.textContent = `上次同步 ${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}${gtState.lastSummary ? ` · ${gtState.lastSummary}` : ""}`;
    } else {
        gtStatus.textContent = "尚未同步";
    }
    gtBtns.appendChild(gtSyncBtn);
    gtBtns.appendChild(gtStatus);
    body.appendChild(formRow("同步", gtBtns));
    body.appendChild(formRow("", el("div", "syfe-pl__formhint",
        "清单按名称配对，内置「待办」对应 Google 默认清单；任务用稳定 Google ID 关联并做三方合并，本地删除会在下次同步同步到 Google。支持 Refresh Token 自动续期，Tasks API / Token 地址仅供高级或自建代理使用。")));
    const gtPatchFromInputs = () => ({
        googleTasksEnabled: !!(gtEnabledRow.querySelector("input") as HTMLInputElement | null)?.checked,
        googleTasksSyncOnStartup: !!(gtStartupRow.querySelector("input") as HTMLInputElement | null)?.checked,
        googleTasksAccessToken: gtAccessInput.value.trim(),
        googleTasksRefreshToken: gtRefreshInput.value.trim(),
        googleTasksClientId: gtClientIdInput.value.trim(),
        googleTasksClientSecret: gtClientSecretInput.value.trim(),
        googleTasksApiBase: gtApiInput.value.trim() || DEFAULT_GOOGLE_TASKS_API,
        googleTasksTokenUrl: gtTokenUrlInput.value.trim() || DEFAULT_GOOGLE_TASKS_TOKEN_URL,
    });
    gtSyncBtn.addEventListener("click", async () => {
        updatePlannerSettings(plugin, gtPatchFromInputs());
        gtSyncBtn.disabled = true;
        gtSyncBtn.textContent = "同步中…";
        gtStatus.textContent = "正在连接 Google Tasks…";
        try {
            const res = await syncGoogleTasks(plugin, {
                confirmed: true,
                onProgress: (p) => {
                    if (p.phase === "fetching" && p.total) gtStatus.textContent = `读取清单任务 ${p.done}/${p.total}…`;
                    else if (p.phase === "applying" && p.total) gtStatus.textContent = `应用变更 ${p.done}/${p.total}…`;
                },
            });
            const summary = formatGoogleTasksSyncResult(res);
            gtStatus.textContent = `同步完成：${summary}${res.errors.length ? ` · ${res.errors[0]}` : ""}`;
            showMessage(`Google Tasks 同步完成：${summary}`, 3000, res.errors.length ? "error" : "info");
            onDone?.();
        } catch (e) {
            const msg = String((e as Error)?.message || e);
            gtStatus.textContent = `同步失败：${msg}`;
            showMessage(`Google Tasks 同步失败：${msg}`, 3200, "error");
        } finally {
            const latest = getSettings();
            if (gtAccessInput.isConnected && latest.googleTasksAccessToken) gtAccessInput.value = latest.googleTasksAccessToken;
            if (gtSyncBtn.isConnected) {
                gtSyncBtn.disabled = false;
                gtSyncBtn.textContent = "立即同步（手动确认）";
            }
        }
    });

    const stat = el("div", "syfe-pl__formhint syfe-pl__statbox");
    const data = getData();
    stat.textContent = `当前存档:${data.habits.length} 个习惯 · ${data.tasks.length} 项任务 · `
        + `${Object.keys(data.checkins).length} 个习惯有打卡记录 · ${data.sessions.length} 条专注记录`;
    body.appendChild(formRow("存档", stat));

    // 通知历史与诊断（参考 Momentum notificationTelemetry：展示最近系统通知成功/失败与原因）
    const notifWrap = el("div", "syfe-pl__notifhist");
    const notifSummary = el("div", "syfe-pl__formhint");
    const notifList = el("div", "syfe-pl__notiflist");
    const notifBtns = el("div", "syfe-pl__inline syfe-pl__notifbtns");
    const testNotifyBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "发送测试通知") as HTMLButtonElement;
    testNotifyBtn.type = "button";
    testNotifyBtn.id = "syfe-pl-test-notify";
    const clearNotifyBtn = el("button", "b3-button b3-button--outline syfe-pl__minibtn", "清空通知历史") as HTMLButtonElement;
    clearNotifyBtn.type = "button";
    clearNotifyBtn.id = "syfe-pl-clear-notifhist";
    notifBtns.appendChild(testNotifyBtn);
    notifBtns.appendChild(clearNotifyBtn);
    notifWrap.appendChild(notifSummary);
    notifWrap.appendChild(notifList);
    notifWrap.appendChild(notifBtns);
    const fmtNotifTime = (at: number) => {
        const d = new Date(at);
        const p = (n: number) => String(n).padStart(2, "0");
        return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const renderNotifHistory = () => {
        notifList.innerHTML = "";
        const history = getData().notificationHistory || [];
        const failed = history.filter(h => !h.ok).length;
        notifSummary.textContent = history.length
            ? `最近 ${history.length} 条通知（成功 ${history.length - failed} · 失败/未送达 ${failed}）`
            : "暂无通知记录。任务 / 习惯 / 倒数日 / 番茄钟触发系统通知后会记在这里。";
        if (!history.length) return;
        for (const n of history.slice(0, 12)) {
            const row = el("div", `syfe-pl__notifrow${n.ok ? "" : " is-fail"}`);
            const icon = el("span", "syfe-pl__notificon", n.ok ? "✅" : "⚠️");
            const main = el("div", "syfe-pl__notifmain");
            const titleLine = el("div", "syfe-pl__notiftitle", `${n.title} · ${n.source}`);
            const bodyLine = el("div", "syfe-pl__notifbody", n.body || "（无正文）");
            main.appendChild(titleLine);
            main.appendChild(bodyLine);
            if (n.detail) main.appendChild(el("div", "syfe-pl__notifdetail", n.detail));
            const time = el("span", "syfe-pl__notiftime", fmtNotifTime(n.at));
            row.appendChild(icon);
            row.appendChild(main);
            row.appendChild(time);
            notifList.appendChild(row);
        }
        if (history.length > 12) {
            notifList.appendChild(el("div", "syfe-pl__formhint", `仅显示最近 12 条，共 ${history.length} 条`));
        }
    };
    renderNotifHistory();
    testNotifyBtn.addEventListener("click", () => {
        const ok = systemNotify("测试通知", "这是一条来自规划器的测试通知", true, "测试");
        renderNotifHistory();
        showMessage(ok ? "已发送测试通知" : "通知未能发出，请查看下方失败原因", 2200, ok ? "info" : "error");
    });
    clearNotifyBtn.addEventListener("click", () => {
        clearNotificationHistory();
        renderNotifHistory();
        showMessage("已清空通知历史", 1600, "info");
    });
    body.appendChild(formRow("通知历史", notifWrap));

    formDialog({
        title: "习惯与目标设置",
        width: "520px",
        body,
        extraButtons: [
            {
                id: "syfe-pl-seed",
                label: "载入示例数据",
                cls: "b3-button--outline",
                onClick: () => {
                    seedSamples(plugin);
                    showMessage("已载入示例数据");
                    onDone?.();
                },
            },
            {
                id: "syfe-pl-reset",
                label: "清空全部数据",
                cls: "b3-button--outline syfe-pl__danger",
                onClick: () => {
                    resetPlanner(plugin);
                    showMessage("已清空");
                    onDone?.();
                },
            },
        ],
        onSave: (root) => {
            updatePlannerSettings(plugin, {
                pomodoro: {
                    focus: Math.max(1, Number(val(root, "syfe-pl-focus")) || 25),
                    short: Math.max(1, Number(val(root, "syfe-pl-short")) || 5),
                    long: Math.max(1, Number(val(root, "syfe-pl-long")) || 15),
                    longEvery: Math.max(2, Number(val(root, "syfe-pl-longevery")) || 4),
                    autoStartBreak: checked(root, "syfe-pl-autobreak"),
                    autoStartNext: checked(root, "syfe-pl-autonext"),
                },
                defaultCountdownMin: Math.max(1, Number(val(root, "syfe-pl-cdmin")) || 25),
                notify: checked(root, "syfe-pl-notify"),
                sound: checked(root, "syfe-pl-sound"),
                remindersEnabled: checked(root, "syfe-pl-reminders"),
                carryOverOverdue: checked(root, "syfe-pl-carryover"),
                notifyOverdue: checked(root, "syfe-pl-overdue"),
                notifyEstimateExceeded: checked(root, "syfe-pl-estimate"),
                notifyDeadlines: checked(root, "syfe-pl-deadlines"),
                reminderLeadMinutes: Math.min(120, Math.max(0, Number(val(root, "syfe-pl-lead")) || 0)),
                notifyReminders: checked(root, "syfe-pl-notify-reminders"),
                reminderCheckIntervalMs: Math.min(600, Math.max(5, Number(val(root, "syfe-pl-check-interval")) || 60)) * 1000,
                financeCurrency: val(root, "syfe-pl-finance-currency").trim().slice(0, 8),
                financeExportFolder: normalizeFinanceExportFolder(val(root, "syfe-pl-finance-export-folder")),
                financeExcelExportFolder: normalizeFinanceExportFolder(val(root, "syfe-pl-finance-excel-folder")),
                weekStart: val(root, "syfe-pl-weekstart") === "0" ? 0 : 1,
                heatmapWeeks: Math.min(53, Math.max(4, Number(val(root, "syfe-pl-heat")) || 15)),
                todaySectionOrder: normalizeTodaySectionOrder(val(root, "syfe-pl-today-order").split(",")),
                calShowWeekNumbers: checked(root, "syfe-pl-calweeknum"),
                calHideWeekends: checked(root, "syfe-pl-calhideweekend"),
                homeCalendarShowAdded: checked(root, "syfe-pl-calshowadded"),
                homeCalendarShowModified: checked(root, "syfe-pl-calshowmodified"),
                calStartHour: Math.min(23, Math.max(0, Number(val(root, "syfe-pl-calstarthour")) || 0)),
                calEndHour: Math.min(24, Math.max(1, Number(val(root, "syfe-pl-calendhour")) || 24)),
                calHourHeight: Math.min(120, Math.max(28, Number(val(root, "syfe-pl-calhourheight")) || 46)),
                ntfyEnabled: checked(root, "syfe-pl-ntfy-enabled"),
                ntfyTopic: val(root, "syfe-pl-ntfy-topic").trim().slice(0, 80),
                ntfyServer: val(root, "syfe-pl-ntfy-server").trim() || "https://ntfy.sh",
                ntfyScheduledEnabled: checked(root, "syfe-pl-ntfy-scheduled"),
                ntfyDailyDigestEnabled: checked(root, "syfe-pl-ntfy-digest"),
                ntfyDigestTime: val(root, "syfe-pl-ntfy-digest-time") || "06:00",
                ntfyDigestDelayed: checked(root, "syfe-pl-ntfy-digest-delayed"),
                googleTasksEnabled: checked(root, "syfe-pl-gt-enabled"),
                googleTasksSyncOnStartup: checked(root, "syfe-pl-gt-startup"),
                googleTasksAccessToken: val(root, "syfe-pl-gt-access").trim(),
                googleTasksRefreshToken: val(root, "syfe-pl-gt-refresh").trim(),
                googleTasksClientId: val(root, "syfe-pl-gt-client-id").trim(),
                googleTasksClientSecret: val(root, "syfe-pl-gt-client-secret").trim(),
                googleTasksApiBase: val(root, "syfe-pl-gt-api").trim() || DEFAULT_GOOGLE_TASKS_API,
                googleTasksTokenUrl: val(root, "syfe-pl-gt-token-url").trim() || DEFAULT_GOOGLE_TASKS_TOKEN_URL,
            });
            refreshNtfySchedules(plugin);
            onDone?.();
        },
    });
}

// ==== 子任务的快速编辑(Tab 内直接编辑,不走对话框) ====

export function toggleSubtaskQuick(plugin: IPlannerPlugin, taskId: string, subId: string): void {
    toggleSubtask(plugin, taskId, subId);
}

export function removeSubtaskQuick(plugin: IPlannerPlugin, taskId: string, subId: string): void {
    deleteSubtask(plugin, taskId, subId);
}

export function appendSubtaskQuick(plugin: IPlannerPlugin, taskId: string, title: string): void {
    const name = (title || "").trim();
    if (!name) return;
    addSubtask(plugin, taskId, name);
}

export function renameSubtaskQuick(plugin: IPlannerPlugin, taskId: string, subId: string, title: string): void {
    updateSubtask(plugin, taskId, subId, {title});
}

// ==== 规划器数据 AI 多轮问答（Momentum AiAskChat 类功能） ====


// ==== 规划器 AI 工作台：多轮问答 / 日程指令 / 提取任务（Momentum AiAsk / AISchedule / AIExtract 类功能） ====

export function openPlannerAskDialog(plugin: IPlannerPlugin): void {
    const history: PlannerAskMessage[] = [];
    let plannedOps: PlannerScheduleOp[] = [];
    let extractedTasks: Array<{title: string; due: string; explicitDue?: boolean; scheduledTime?: string; priority?: 1 | 2 | 3; estimatedMinutes?: number}> = [];
    const dlg = new Dialog({
        title: "AI 工作台 · 规划器",
        width: "640px",
        content: `<div class="b3-dialog__content syfe-pl-ask">
            <div class="syfe-pl-ai-tabs">
                <button type="button" class="syfe-pl-ai-tab is-active" data-plai-tab="ask">💬 问答</button>
                <button type="button" class="syfe-pl-ai-tab" data-plai-tab="ops">⚡ 日程指令</button>
                <button type="button" class="syfe-pl-ai-tab" data-plai-tab="extract">📝 提取任务</button>
            </div>
            <div class="syfe-pl-ai-panel" data-plai-panel="ask">
                <div class="syfe-pl-ask__log" id="syfe-pl-ask-log">
                    <div class="syfe-pl-ask__msg is-assistant">可以问我：今天有哪些任务？本周习惯完成得怎么样？本月花销和结余如何？接下来该先做什么？</div>
                </div>
                <div class="syfe-pl-ask__bar">
                    <input class="b3-text-field fn__flex-1" id="syfe-pl-ask-input" placeholder="输入问题，回车发送…" autocomplete="off">
                    <button class="b3-button b3-button--outline" id="syfe-pl-ask-send">发送</button>
                </div>
                <select class="b3-select syfe-pl__styleel" id="syfe-pl-ask-style" title="对话风格（参考 Momentum AiAskChat）">
                        <option value="open">风格：开放对话</option>
                        <option value="brainstorm">风格：头脑风暴</option>
                        <option value="advisor">风格：决策顾问</option>
                    </select>
                <label class="syfe-pl-ask__webrow">
                    <input type="checkbox" id="syfe-pl-ask-web">
                    <span>🌐 联网搜索（DuckDuckGo / Wikipedia）</span>
                    <span class="syfe-pl__small">回答前实时检索公开网页，并在回复下方附上来源链接</span>
                </label>
                <div class="syfe-pl-ask__status" id="syfe-pl-ask-status">AI 会读取当前未完成任务、习惯、倒计时、本月收支与本周统计；未配置模型时会提示。</div>
            </div>
            <div class="syfe-pl-ai-panel" data-plai-panel="ops" hidden>
                <div class="syfe-pl-ask__status">每行一条指令。未配置模型时使用本地规则，例如：添加 明天下午3点 写报告 !high 1小时 / 完成 报告 / 删除 报告 / 把 报告 改到周五 10:00 / 重命名 报告 为 周报。配置模型后可理解更自由的说法；执行前会先出预览，可勾选确认。</div>
                <textarea class="b3-text-field syfe-pl-ask__ta" id="syfe-pl-ops-input" rows="5" placeholder="把明天下午3点的报告改到周五上午10点&#10;添加 今晚8点 复盘 !med&#10;完成 买菜"></textarea>
                <div class="syfe-pl-ask__bar">
                    <button class="b3-button b3-button--outline" id="syfe-pl-ops-plan">生成计划</button>
                    <button class="b3-button b3-button--outline" id="syfe-pl-ops-apply" disabled>执行选中</button>
                    <button class="b3-button b3-button--text" id="syfe-pl-ops-clear">清空</button>
                </div>
                <div class="syfe-pl-ops-log" id="syfe-pl-ops-log"></div>
                <div class="syfe-pl-ask__status" id="syfe-pl-ops-status"></div>
            </div>
            <div class="syfe-pl-ai-panel" data-plai-panel="extract" hidden>
                <div class="syfe-pl-ask__status">粘贴会议记录、聊天记录或任务清单，提取为待办任务；配置模型时可理解自由文本，未配置时按行解析。可从当前打开的 Markdown 笔记读取。</div>
                <textarea class="b3-text-field syfe-pl-ask__ta" id="syfe-pl-ext-input" rows="5" placeholder="例如：&#10;明天下午3点前提交报告 !high&#10;周五上午10点 周会 1小时&#10;买牛奶"></textarea>
                <div class="syfe-pl-ask__bar">
                    <button class="b3-button b3-button--outline" id="syfe-pl-ext-load">读取当前笔记</button>
                    <button class="b3-button b3-button--outline" id="syfe-pl-ext-run">提取任务</button>
                    <button class="b3-button b3-button--outline" id="syfe-pl-ext-apply" disabled>添加选中</button>
                </div>
                <div class="syfe-pl-ops-log" id="syfe-pl-ext-list"></div>
                <div class="syfe-pl-ask__status" id="syfe-pl-ext-status"></div>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const q = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector(sel) as T | null;

    // 标签切换
    root.querySelectorAll<HTMLElement>("[data-plai-tab]").forEach(tab => {
        tab.addEventListener("click", () => {
            const name = tab.dataset.plaiTab || "ask";
            root.querySelectorAll<HTMLElement>("[data-plai-tab]").forEach(t => t.classList.toggle("is-active", t === tab));
            root.querySelectorAll<HTMLElement>("[data-plai-panel]").forEach(p => {
                (p as HTMLElement).hidden = p.dataset.plaiPanel !== name;
            });
            if (name === "ask") q<HTMLInputElement>("#syfe-pl-ask-input")?.focus();
        });
    });

    // —— 问答 ——
    const log = q("#syfe-pl-ask-log")!;
    const input = q<HTMLInputElement>("#syfe-pl-ask-input")!;
    const sendBtn = q<HTMLButtonElement>("#syfe-pl-ask-send")!;
    const status = q("#syfe-pl-ask-status")!;
    const webBox = q<HTMLInputElement>("#syfe-pl-ask-web")!;
    const styleSel = q<HTMLSelectElement>("#syfe-pl-ask-style")!;
    const ASK_STYLE_KEY = "planner-ai-chat-style";
    try {
        styleSel.value = normalizeAiChatStyle(localStorage.getItem(ASK_STYLE_KEY));
        styleSel.addEventListener("change", () => {
            try {
                localStorage.setItem(ASK_STYLE_KEY, normalizeAiChatStyle(styleSel.value));
            } catch {
                // ignore
            }
        });
    } catch {
        // ignore
    }
    const WEB_SEARCH_KEY = "planner-ai-websearch";
    try {
        webBox.checked = localStorage.getItem(WEB_SEARCH_KEY) === "1";
        webBox.addEventListener("change", () => {
            try {
                localStorage.setItem(WEB_SEARCH_KEY, webBox.checked ? "1" : "0");
            } catch {
                // localStorage 不可用时忽略
            }
        });
    } catch {
        // ignore
    }
    let busy = false;
    const scrollBottom = () => { log.scrollTop = log.scrollHeight; };
    const appendMsg = (role: "user" | "assistant", text: string): HTMLElement => {
        const el = document.createElement("div");
        el.className = `syfe-pl-ask__msg is-${role}`;
        el.textContent = text;
        log.appendChild(el);
        scrollBottom();
        return el;
    };
    const appendSearchSources = (results: Array<{title: string; url: string}>) => {
        if (!results.length) return;
        const srcBox = document.createElement("div");
        srcBox.className = "syfe-pl-ask__sources";
        const head = document.createElement("div");
        head.className = "syfe-pl-ask__srchead";
        head.textContent = "参考来源：";
        srcBox.appendChild(head);
        results.forEach((r, i) => {
            const a = document.createElement("a");
            a.className = "syfe-pl-ask__srclink";
            a.href = r.url;
            a.target = "_blank";
            a.rel = "noreferrer noopener";
            a.title = r.url;
            a.textContent = `[${i + 1}] ${r.title}`;
            srcBox.appendChild(a);
        });
        log.appendChild(srcBox);
    };
    const send = async () => {
        if (busy) return;
        const question = input.value.trim();
        if (!question) return;
        input.value = "";
        appendMsg("user", question);
        const pending = appendMsg("assistant", "思考中…");
        pending.classList.add("is-pending");
        busy = true;
        sendBtn.disabled = true;
        input.disabled = true;
        const useWeb = webBox.checked === true;
        const chatStyle = normalizeAiChatStyle(styleSel.value) as AiChatStyle;
        const styleLabel = chatStyle === "brainstorm" ? "头脑风暴" : chatStyle === "advisor" ? "决策顾问" : "开放对话";
        status.textContent = (useWeb ? "正在联网搜索并请求 AI 模型…" : "正在请求 AI 模型…") + `（风格：${styleLabel}）`;
        try {
            const res = await askPlannerAi(plugin, question, history.slice(), {webSearch: useWeb, style: chatStyle});
            pending.classList.remove("is-pending");
            pending.textContent = res.text || "（AI 没有返回内容）";
            if (res.usedAi) {
                history.push({role: "user", content: question});
                history.push({role: "assistant", content: res.text});
                const sr = res.search;
                if (useWeb && sr) {
                    if (sr.response.results.length) {
                        status.textContent = `已联网搜索（${webSearchSourceLabel(sr.response.source)}，${sr.response.results.length} 条来源）：「${sr.query}」 · 由当前 AI 模型结合规划器数据与联网结果回答。`;
                        appendSearchSources(sr.response.results);
                    } else {
                        const why = sr.response.error ? `（${String(sr.response.error).slice(0, 100)}）` : "";
                        status.textContent = `联网搜索未取得结果${why}，已仅基于规划器数据回答。`;
                    }
                } else {
                    status.textContent = "由当前 AI 模型基于规划器真实数据回答。";
                }
            } else {
                pending.classList.add("is-note");
                const sr = res.search;
                if (sr?.response.results.length) {
                    status.textContent = `未配置 AI 模型，已先展示联网搜索结果（${webSearchSourceLabel(sr.response.source)}，${sr.response.results.length} 条来源）：「${sr.query}」。配置模型后可继续让 AI 结合规划器数据总结。`;
                    appendSearchSources(sr.response.results);
                } else if (useWeb && sr && !sr.response.results.length) {
                    const why = sr.response.error ? `（${String(sr.response.error).slice(0, 100)}）` : "";
                    status.textContent = `未配置 AI 模型；联网搜索也未取得结果${why}。`;
                } else {
                    status.textContent = "未配置 AI 模型：请先在「AI 模型管理」设置默认对话模型。";
                }
            }
            scrollBottom();
        } catch (e) {
            pending.classList.remove("is-pending");
            pending.classList.add("is-error");
            pending.textContent = `请求失败：${(e as Error)?.message || e}`;
            status.textContent = "请求失败，请检查模型地址 / Key / 网络后重试。";
            scrollBottom();
        } finally {
            busy = false;
            sendBtn.disabled = false;
            input.disabled = false;
            input.focus();
        }
    };
    sendBtn.addEventListener("click", () => { void send(); });
    input.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            void send();
        }
    });

    // —— 日程指令 ——
    const opsInput = q<HTMLTextAreaElement>("#syfe-pl-ops-input")!;
    const opsLog = q("#syfe-pl-ops-log")!;
    const opsStatus = q("#syfe-pl-ops-status")!;
    const opsPlanBtn = q<HTMLButtonElement>("#syfe-pl-ops-plan")!;
    const opsApplyBtn = q<HTMLButtonElement>("#syfe-pl-ops-apply")!;
    const renderOpsPreview = () => {
        opsLog.innerHTML = "";
        if (!plannedOps.length) {
            opsApplyBtn.disabled = true;
            return;
        }
        plannedOps.forEach((op, i) => {
            const row = document.createElement("label");
            row.className = "syfe-pl-ai-check";
            row.innerHTML = `<input type="checkbox" data-op-idx="${i}" checked><span></span>`;
            row.querySelector("span")!.textContent = describeScheduleOp(op);
            opsLog.appendChild(row);
        });
        const all = document.createElement("label");
        all.className = "syfe-pl-ai-check syfe-pl-ai-check--all";
        all.innerHTML = `<input type="checkbox" id="syfe-pl-ops-all" checked><span>全选 / 取消全选</span>`;
        all.querySelector("input")!.addEventListener("change", (ev) => {
            const checked = (ev.target as HTMLInputElement).checked;
            opsLog.querySelectorAll<HTMLInputElement>("input[data-op-idx]").forEach(el => { el.checked = checked; });
        });
        opsLog.prepend(all);
        opsApplyBtn.disabled = false;
    };
    opsPlanBtn.addEventListener("click", async () => {
        const text = opsInput.value.trim();
        if (!text) return;
        opsPlanBtn.disabled = true;
        opsStatus.textContent = "正在解析指令…";
        try {
            const res = await planScheduleOps(plugin, text);
            plannedOps = res.ops;
            renderOpsPreview();
            const note = res.usedAi ? "由 AI 解析" : (res.aiNote || "由本地规则解析（未配置模型）");
            const errText = res.errors.length ? `；${res.errors.join("；")}` : "";
            opsStatus.textContent = plannedOps.length
                ? `${note}，共 ${plannedOps.length} 项操作${errText}`
                : `没有可执行的操作${errText}`;
        } catch (e) {
            opsStatus.textContent = `解析失败：${(e as Error)?.message || e}`;
        } finally {
            opsPlanBtn.disabled = false;
        }
    });
    opsApplyBtn.addEventListener("click", () => {
        const selected = Array.from(opsLog.querySelectorAll<HTMLInputElement>("input[data-op-idx]"))
            .filter(el => el.checked)
            .map(el => plannedOps[Number(el.dataset.opIdx)])
            .filter(Boolean);
        if (!selected.length) {
            opsStatus.textContent = "请至少勾选一项操作";
            return;
        }
        const res = applyScheduleOps(plugin, selected);
        opsStatus.textContent = `已执行 ${res.applied} 项${res.failed ? `，失败 ${res.failed} 项` : ""}`;
        plannedOps = [];
        opsLog.innerHTML = "";
        opsApplyBtn.disabled = true;
        opsInput.value = "";
    });
    q("#syfe-pl-ops-clear")?.addEventListener("click", () => {
        opsInput.value = "";
        plannedOps = [];
        opsLog.innerHTML = "";
        opsApplyBtn.disabled = true;
        opsStatus.textContent = "";
    });

    // —— 提取任务 ——
    const extInput = q<HTMLTextAreaElement>("#syfe-pl-ext-input")!;
    const extList = q("#syfe-pl-ext-list")!;
    const extStatus = q("#syfe-pl-ext-status")!;
    const extRunBtn = q<HTMLButtonElement>("#syfe-pl-ext-run")!;
    const extApplyBtn = q<HTMLButtonElement>("#syfe-pl-ext-apply")!;
    const renderExtPreview = () => {
        extList.innerHTML = "";
        if (!extractedTasks.length) {
            extApplyBtn.disabled = true;
            return;
        }
        extractedTasks.forEach((t, i) => {
            const row = document.createElement("label");
            row.className = "syfe-pl-ai-check";
            const meta = [
                t.explicitDue || t.scheduledTime ? `${t.due}${t.scheduledTime ? " " + t.scheduledTime : ""}` : "",
                t.priority ? `P${t.priority}` : "",
                t.estimatedMinutes ? `${t.estimatedMinutes} 分钟` : "",
            ].filter(Boolean).join(" · ");
            row.innerHTML = `<input type="checkbox" data-ext-idx="${i}" checked><span></span>`;
            row.querySelector("span")!.textContent = `${t.title}${meta ? `  （${meta}）` : ""}`;
            extList.appendChild(row);
        });
        const all = document.createElement("label");
        all.className = "syfe-pl-ai-check syfe-pl-ai-check--all";
        all.innerHTML = `<input type="checkbox" id="syfe-pl-ext-all" checked><span>全选 / 取消全选</span>`;
        all.querySelector("input")!.addEventListener("change", (ev) => {
            const checked = (ev.target as HTMLInputElement).checked;
            extList.querySelectorAll<HTMLInputElement>("input[data-ext-idx]").forEach(el => { el.checked = checked; });
        });
        extList.prepend(all);
        extApplyBtn.disabled = false;
    };
    q("#syfe-pl-ext-load")?.addEventListener("click", () => {
        void (async () => {
            try {
                const mod = await import("../tabs/markdown-tab");
                const visible = mod.getVisibleMarkdownContent(plugin as any);
                if (!visible?.text?.trim()) {
                    extStatus.textContent = "当前没有打开的 Markdown 笔记";
                    return;
                }
                extInput.value = visible.text;
                extStatus.textContent = `已读取当前笔记（${visible.text.length} 字符）`;
            } catch (e) {
                extStatus.textContent = `读取失败：${(e as Error)?.message || e}`;
            }
        })();
    });
    extRunBtn.addEventListener("click", async () => {
        const text = extInput.value.trim();
        if (!text) return;
        extRunBtn.disabled = true;
        extStatus.textContent = "正在提取任务…";
        try {
            const res = await extractTasksFromText(plugin, text);
            extractedTasks = res.tasks;
            renderExtPreview();
            extStatus.textContent = extractedTasks.length
                ? `${res.usedAi ? "由 AI 提取" : (res.note || "由本地规则提取")}，共 ${extractedTasks.length} 条`
                : (res.note || "没有识别到待办任务");
        } catch (e) {
            extStatus.textContent = `提取失败：${(e as Error)?.message || e}`;
        } finally {
            extRunBtn.disabled = false;
        }
    });
    extApplyBtn.addEventListener("click", () => {
        const selected = Array.from(extList.querySelectorAll<HTMLInputElement>("input[data-ext-idx]"))
            .filter(el => el.checked)
            .map(el => extractedTasks[Number(el.dataset.extIdx)])
            .filter(Boolean);
        if (!selected.length) {
            extStatus.textContent = "请至少勾选一条任务";
            return;
        }
        for (const t of selected) {
            addTask(plugin, {
                title: t.title,
                due: t.explicitDue || t.scheduledTime ? t.due : undefined,
                dueTime: t.scheduledTime,
                scheduledTime: t.scheduledTime,
                priority: (t.priority || 0) as any,
                estimatedMinutes: t.estimatedMinutes,
            });
        }
        extStatus.textContent = `已添加 ${selected.length} 条任务到待办`;
        extractedTasks = [];
        extList.innerHTML = "";
        extApplyBtn.disabled = true;
        extInput.value = "";
    });

    window.setTimeout(() => input.focus(), 30);
}

// ==== 规划器 GitHub Gist 备份 / 恢复（参考 Momentum GistSyncService） ====

function askPlannerConfirm(title: string, message: string): Promise<boolean> {
    return new Promise(resolve => {
        const d = new Dialog({
            title,
            width: "420px",
            content: `<div class="b3-dialog__content"><div class="syfe-pl-gist__row" style="display:block;line-height:1.6">${message}</div>
                <div class="syfe-pl-ask__bar"><button class="b3-button b3-button--outline" id="syfe-pl-confirm-ok">确定</button><button class="b3-button b3-button--text" id="syfe-pl-confirm-cancel">取消</button></div></div>`,
        });
        d.element.querySelector("#syfe-pl-confirm-ok")?.addEventListener("click", () => { resolve(true); d.destroy(); });
        d.element.querySelector("#syfe-pl-confirm-cancel")?.addEventListener("click", () => { resolve(false); d.destroy(); });
    });
}

export function openPlannerGistDialog(plugin: IPlannerPlugin): void {
    const dlg = new Dialog({
        title: "规划器备份 · GitHub Gist",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-pl-gist">
            <div class="syfe-pl-ask__status">把规划器数据（习惯 / 任务 / 目标 / 倒数日 / 收支 / 专注记录等）备份到自己的私密 GitHub Gist，换设备或重装后可恢复。Token 需勾选 gist 权限，只保存在本机插件数据目录。</div>
            <label class="syfe-pl-gist__row"><span>GitHub Token</span><input class="b3-text-field" type="password" id="syfe-pl-gist-token" placeholder="ghp_… 或 github_pat_…" autocomplete="off"></label>
            <label class="syfe-pl-gist__row"><span>Gist ID</span><input class="b3-text-field" id="syfe-pl-gist-id" placeholder="首次上传后自动生成；也可以粘贴已有备份的 Gist ID" autocomplete="off"></label>
            <label class="syfe-pl-gist__row"><span>备份文件名</span><input class="b3-text-field" id="syfe-pl-gist-file" placeholder="siyuan-planner-backup.json" autocomplete="off"></label>
            <label class="syfe-pl-gist__row syfe-pl-gist__check"><span></span><label><input type="checkbox" id="syfe-pl-gist-auto"> 数据变化后自动上传（约 4 秒防抖）</label></label>
            <div class="syfe-pl-ask__bar">
                <button class="b3-button b3-button--outline" id="syfe-pl-gist-test">测试连接</button>
                <button class="b3-button b3-button--outline" id="syfe-pl-gist-upload">上传备份</button>
                <button class="b3-button b3-button--outline" id="syfe-pl-gist-restore">从 Gist 恢复</button>
            </div>
            <div class="syfe-pl-ask__status" id="syfe-pl-gist-status">正在读取配置…</div>
        </div>`,
    });
    const root = dlg.element;
    const q = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
    const tokenEl = q<HTMLInputElement>("#syfe-pl-gist-token")!;
    const idEl = q<HTMLInputElement>("#syfe-pl-gist-id")!;
    const fileEl = q<HTMLInputElement>("#syfe-pl-gist-file")!;
    const autoEl = q<HTMLInputElement>("#syfe-pl-gist-auto")!;
    const status = q("#syfe-pl-gist-status")!;
    const readCfg = () => ({
        token: tokenEl.value.trim(),
        gistId: idEl.value.trim(),
        filename: fileEl.value.trim() || "siyuan-planner-backup.json",
        auto: autoEl.checked,
    });
    const persist = async (extra?: Partial<{htmlUrl: string; updatedAt: number}>) => {
        const cfg = {...readCfg(), ...(extra || {})};
        await savePlannerGistConfig(plugin, cfg);
        return cfg;
    };
    
    void (async () => {
        const cfg = await loadPlannerGistConfig(plugin);
        tokenEl.value = cfg.token;
        idEl.value = cfg.gistId;
        fileEl.value = cfg.filename || "siyuan-planner-backup.json";
        autoEl.checked = cfg.auto;
        const updated = cfg.updatedAt ? ` · 上次备份 ${new Date(cfg.updatedAt).toLocaleString()}` : "";
        status.textContent = cfg.token ? `已读取本机配置${cfg.gistId ? `（Gist ${cfg.gistId}）` : ""}${updated}` : "尚未配置 Token；填写后可测试连接并上传。";
    })();

    autoEl.addEventListener("change", () => { void persist().then(() => { status.textContent = autoEl.checked ? "已开启数据变化后自动上传（需已填 Token 和 Gist ID）" : "已关闭自动上传"; }); });

    q("#syfe-pl-gist-test")!.addEventListener("click", async () => {
        status.textContent = "正在测试与 GitHub 的连接…";
        try {
            const cfg = await persist();
            const info = await testPlannerGistConnection(cfg.token);
            status.textContent = `连接成功：${info.login || "GitHub 用户"}${info.hasGistScope ? "，具备 gist 权限" : "，但 Token 可能缺少 gist 权限，上传可能失败"}`;
        } catch (e) {
            status.textContent = `连接失败：${(e as Error)?.message || e}`;
        }
    });

    q("#syfe-pl-gist-upload")!.addEventListener("click", async () => {
        status.textContent = "正在上传规划器数据到 Gist…";
        try {
            const cfg = await persist();
            const res = await uploadPlannerBackup(plugin, cfg);
            idEl.value = res.gistId;
            await persist({htmlUrl: res.htmlUrl, updatedAt: res.updatedAt});
            status.textContent = `上传成功：${res.filename}（${(res.bytes / 1024).toFixed(1)} KB）${res.htmlUrl ? ` · ${res.htmlUrl}` : ""}`;
        } catch (e) {
            status.textContent = `上传失败：${(e as Error)?.message || e}`;
        }
    });

    q("#syfe-pl-gist-restore")!.addEventListener("click", async () => {
        const cfg = readCfg();
        if (!cfg.gistId) {
            status.textContent = "请先填写 Gist ID，或先上传一次生成备份";
            return;
        }
        status.textContent = "正在读取 Gist 备份…";
        try {
            await persist();
            const {downloadPlannerBackup, summarizePlannerBackup} = await import("./gist-sync");
            const dl = await downloadPlannerBackup(cfg);
            const summary = summarizePlannerBackup(dl.raw);
            const ok = await askPlannerConfirm("从 Gist 恢复规划器", `将用 Gist 文件「${dl.filename}」覆盖当前规划器数据（${summary}）。当前数据会被替换，确定继续吗？`);
            if (!ok) {
                status.textContent = "已取消恢复";
                return;
            }
            const {restorePlannerFromGist} = await import("./gist-sync");
            const res = await restorePlannerFromGist(plugin, cfg);
            status.textContent = `恢复成功：${res.filename}（${res.summary}）`;
        } catch (e) {
            status.textContent = `恢复失败：${(e as Error)?.message || e}`;
        }
    });
}


// ==== 时钟 / 倒计时快捷预设（参考 life 按功能并入） ====

/** 添加世界时钟城市：从内置预设选择，可覆盖显示名称；最多 12 个，允许同一时区的多个城市并存（同名同区去重） */
export function openWorldClockDialog(plugin: IPlannerPlugin, onDone?: () => void): void {
    const current = getSettings().clockCities;
    if (current.length >= 12) {
        showMessage("最多添加 12 个世界时钟城市");
        return;
    }
    // 已添加过的预设排在后面但仍可选：同一时区可换个显示名再加入另一个城市（如上海也用 Asia/Shanghai）
    const isAdded = (c: {name: string; tz: string}) => current.some(x => x.tz === c.tz && x.name === c.name);
    const available = CLOCK_CITY_PRESETS.slice().sort((a, b) => Number(isAdded(a)) - Number(isAdded(b)));
    const body = el("div");
    body.appendChild(formRow(
        "选择城市",
        selectField("syfe-pl-city-tz", available.map(c => ({value: c.tz, label: `${c.name} · ${c.tz}`})), available[0].tz),
        "显示该时区的当前时间；与本地日期不同时会标出昨天/明天",
    ));
    body.appendChild(formRow(
        "显示名称",
        textField("syfe-pl-city-name", "", "可选，默认使用城市名"),
    ));
    formDialog({
        title: "添加世界时钟城市",
        body,
        width: "440px",
        onSave(root) {
            const tz = val(root, "syfe-pl-city-tz");
            if (!isValidTimeZone(tz)) {
                showMessage("时区无效，请重新选择");
                return false;
            }
            const preset = CLOCK_CITY_PRESETS.find(c => c.tz === tz);
            const custom = val(root, "syfe-pl-city-name").trim();
            const name = (custom || preset?.name || tz).slice(0, 24);
            if (getSettings().clockCities.some(c => c.tz === tz && c.name === name)) {
                showMessage("该城市已在世界时钟中（同一时区可添加不同城市）");
                return false;
            }
            if (current.length >= 12) {
                showMessage("最多添加 12 个世界时钟城市");
                return false;
            }
            const next = normalizeClockCities([...current, {id: newId("city"), name, tz}]);
            updatePlannerSettings(plugin, {clockCities: next});
            onDone?.();
            return true;
        },
    });
}

/** 编辑倒计时快捷预设（分钟，逗号/空格分隔，1–1440，最多 8 个） */
export function openTimerPresetsDialog(plugin: IPlannerPlugin, onDone?: () => void): void {
    const body = el("div");
    body.appendChild(formRow(
        "倒计时预设",
        textField("syfe-pl-timer-presets", getSettings().timerCountdownPresets.join(", "), "例如：5, 10, 25, 45, 60"),
        "填写分钟数（1–1440），用逗号或空格分隔；最多 8 个",
    ));
    formDialog({
        title: "编辑倒计时预设",
        body,
        width: "440px",
        onSave(root) {
            const raw = val(root, "syfe-pl-timer-presets");
            const tokens = String(raw || "").split(/[\s,，]+/).filter(Boolean);
            if (!tokens.length) {
                showMessage("请至少填写一个分钟数");
                return false;
            }
            const nums: number[] = [];
            for (const tok of tokens) {
                const n = Number(tok);
                if (!Number.isFinite(n) || n < 1 || n > 1440 || Math.round(n) !== n) {
                    showMessage(`无效的分钟数：${tok}（需为 1–1440 的整数）`);
                    return false;
                }
                if (!nums.includes(n)) nums.push(n);
            }
            if (nums.length > 8) {
                showMessage("最多设置 8 个预设");
                return false;
            }
            updatePlannerSettings(plugin, {timerCountdownPresets: normalizeCountdownPresets(nums)});
            onDone?.();
            return true;
        },
    });
}
