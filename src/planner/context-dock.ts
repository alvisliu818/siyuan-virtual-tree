// Momentum 上下文侧栏（Dock）
//
// 参考 Obsidian Momentum 的 side.ts：右侧面板根据当前活动笔记的 frontmatter type
// 或页面类型，展示对应上下文（任务/习惯/财务/营养/健身/学习/通用今日概览），
// 同时保留规划器的快速添加与勾选能力。思源里活动文档来自 .protyle 标题 data-node-id，
// frontmatter 读取文档块属性（custom-* 与普通 frontmatter 字段均兼容）。
import {showMessage} from "siyuan";
import {getBlockAttrs, getBlockInfo} from "../api/file";
import {activeNativeDocId} from "../utils/active-doc";
import {PLANNER_CHANGED_EVENT, addTask, completeTask, getData, getGoals, getHabits, getSettings, getTasks, toggleCheckin} from "./store";
import {habitDay, habitMilestoneCrossed, habitPeriod, habitStreak, habitWeekDoneCount, habitWeekMet, habitWeekStartKey, habitWeekTarget, habitWeeklyTarget, isHabitDoneOn, isHabitScheduled, isHabitSatisfiedOn, todaySummary} from "./stats";
import {openPlannerSettingsDialog, openTaskDialog} from "./dialogs";
import {openPlannerTab} from "./tab";
import {formatGoogleTasksSyncResult, syncGoogleTasks} from "./google-tasks-sync";
import {todayKey} from "./dates";
import {escapeHTML} from "./ui-common";
import {openTaskLinkAction, taskLinkBadgesHTML} from "./task-links";
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";
import {openOAuthBridgeDialog} from "./oauth-bridge";
import type {IPlannerPlugin} from "./store";

export const PLANNER_CONTEXT_DOCK_TYPE = "siyuan-planner-context-dock";

const COLLAPSE_KEY = "syfe-pl-context-collapsed-v1";

interface ContextDockInstance {
    element: HTMLElement;
    _refresh?: () => void;
    _cleanup?: () => void;
    _toolbar?: PanelToolbarHandle;
}

interface ActiveDocCtx {
    id: string;
    title: string;
    attrs: Record<string, string>;
}

const META_KEYS = [
    "type", "kind", "noteType", "page", "status", "task_status", "due", "priority",
    "project", "projectId", "tags", "amount", "category", "calories", "kcal",
    "duration", "topic", "subject", "split", "mood", "habit", "goal", "rating",
];

function readCollapse(): Record<string, boolean> {
    try {
        const raw = localStorage.getItem(COLLAPSE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

function writeCollapse(map: Record<string, boolean>) {
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(map)); } catch { /* ignore */ }
}

function attrVal(attrs: Record<string, string>, key: string): string {
    const direct = attrs[key];
    if (direct != null && direct !== "") return String(direct);
    const custom = attrs[`custom-${key}`] ?? attrs[`custom_${key}`];
    if (custom != null && custom !== "") return String(custom);
    // 兼容大小写/连字符
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(attrs)) {
        const norm = k.replace(/^custom[-_]/, "").toLowerCase();
        if (norm === lower && v != null && v !== "") return String(v);
    }
    return "";
}

async function readActiveDoc(): Promise<ActiveDocCtx | null> {
    const id = activeNativeDocId();
    if (!id) return null;
    let title = "";
    try {
        const info = await getBlockInfo(id);
        title = String(info?.rootTitle || "").trim();
    } catch { /* ignore */ }
    let attrs: Record<string, string> = {};
    try { attrs = await getBlockAttrs(id) || {}; } catch { /* ignore */ }
    title = title || attrVal(attrs, "title") || "未命名文档";
    return {id, title, attrs};
}

function inferType(ctx: ActiveDocCtx): string {
    const raw = (attrVal(ctx.attrs, "type") || attrVal(ctx.attrs, "kind") || attrVal(ctx.attrs, "noteType") || attrVal(ctx.attrs, "page") || "").toLowerCase().trim();
    if (raw) {
        if (raw.includes("habit")) return "habit-tracker";
        if (raw.includes("workout") || raw.includes("fitness")) return "workout-log";
        if (raw.includes("meal-plan")) return "meal-plan";
        if (raw.includes("meal") || raw.includes("nutrition")) return "meal-log";
        if (raw.includes("transaction") || raw.includes("finance") || raw.includes("expense") || raw.includes("income")) return "transaction";
        if (raw.includes("study") || raw.includes("subject")) return "study";
        if (raw.includes("task")) return "task";
        if (raw.includes("page")) return "page";
        return raw;
    }
    const lower = ctx.title.toLowerCase();
    if (/tasks?|任务/.test(lower)) return "page:tasks";
    if (/financ|财务|记账/.test(lower)) return "page:finances";
    if (/nutrition|meal|营养|饮食/.test(lower)) return "page:nutrition";
    if (/fitness|workout|健身|训练/.test(lower)) return "page:fitness";
    if (/studies|study|学习/.test(lower)) return "page:studies";
    if (/habit|习惯/.test(lower)) return "page:habit-tracker";
    return "note";
}

function typeLabel(type: string): string {
    const map: Record<string, string> = {
        task: "任务", note: "笔记", "habit-tracker": "习惯追踪", "workout-log": "训练日志",
        "meal-log": "饮食记录", "meal-plan": "饮食计划", "study": "学习", "transaction": "财务流水",
        "page:tasks": "任务页", "page:finances": "财务页", "page:nutrition": "营养页",
        "page:fitness": "健身页", "page:studies": "学习页", "page:habit-tracker": "习惯页",
    };
    return map[type] || type;
}

function monthKey(): string {
    return todayKey().slice(0, 7);
}

function metaChips(ctx: ActiveDocCtx): string {
    const shown: string[] = [];
    for (const k of META_KEYS) {
        const v = attrVal(ctx.attrs, k);
        if (!v) continue;
        if (shown.some(s => s.startsWith(`${k}:`))) continue;
        shown.push(`${k}:${v}`);
    }
    // custom-* 中未列出的其余属性也展示最多 6 个
    for (const [k, v] of Object.entries(ctx.attrs)) {
        if (!k.startsWith("custom-") || !v) continue;
        const key = k.replace(/^custom-/, "");
        if (META_KEYS.includes(key)) continue;
        if (/^(title|created|updated|mtime|ctime|id|name)$/i.test(key)) continue;
        shown.push(`${key}:${v}`);
        if (shown.length >= 16) break;
    }
    return shown.length
        ? `<div class="syfe-pl-ctx__chips">${shown.map(s => {
            const i = s.indexOf(":");
            return `<span class="syfe-pl-ctx__chip"><b>${escapeHTML(s.slice(0, i))}</b> ${escapeHTML(s.slice(i + 1).slice(0, 48))}</span>`;
        }).join("")}</div>`
        : `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">该文档没有 frontmatter / 自定义属性</div>`;
}

function sectionHTML(id: string, title: string, body: string, collapsed: Record<string, boolean>): string {
    const isCollapsed = !!collapsed[id];
    return `<div class="syfe-pl-ctx__sec${isCollapsed ? " is-collapsed" : ""}" data-ctx-sec="${id}">
        <div class="syfe-pl-ctx__sechead" data-ctx-act="toggle"><span>${escapeHTML(title)}</span><span class="syfe-pl-ctx__chev">${isCollapsed ? "▸" : "▾"}</span></div>
        <div class="syfe-pl-ctx__secbody">${body}</div>
    </div>`;
}

function taskRow(t: any, today: string): string {
    const overdue = !!t.due && t.due < today && t.status !== "done";
    return `<div class="syfe-pl-ctx__row${t.status === "done" ? " is-done" : ""}" data-ctx-task="${escapeHTML(t.id)}">
        <span class="syfe-pl-ctx__check" data-ctx-act="check">${t.status === "done" ? "✓" : ""}</span>
        <span class="syfe-pl-ctx__title" data-ctx-act="open">${escapeHTML(t.title)}</span>
        ${taskLinkBadgesHTML(t)}
        ${overdue ? `<span class="syfe-pl__tone syfe-pl__tone--overdue">逾期</span>` : (t.due ? `<span class="syfe-pl-ctx__due">${escapeHTML(t.due.slice(5))}</span>` : "")}
    </div>`;
}

function summarySections(type: string, data: any, today: string): Array<{id: string; title: string; body: string}> {
    const s = todaySummary();
    const out: Array<{id: string; title: string; body: string}> = [];

    // 任务：始终显示（上下文最常用）
    const tasksAll = getTasks();
    const openTasks = tasksAll.filter((t: any) => t.status !== "done");
    const dueToday = openTasks.filter((t: any) => t.due && t.due <= today);
    const hiPriority = openTasks.filter((t: any) => t.priority === "high" || t.priority === "p1").slice(0, 4);
    let taskBody = "";
    if (type === "task") {
        const matched = openTasks.filter((t: any) => t.title && t.title.trim().length > 1);
        const list = (matched.length ? matched : openTasks).slice(0, 8);
        taskBody = `<div class="syfe-pl-ctx__hint">规划器中的未完成任务 · 可勾选完成</div>` +
            (list.map((t: any) => taskRow(t, today)).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">暂无未完成任务</div>`);
    } else {
        taskBody = `<div class="syfe-pl-ctx__stats"><span>待办 <b>${openTasks.length}</b></span><span>今日/逾期 <b>${dueToday.length}</b></span><span>高优 <b>${hiPriority.length}</b></span></div>` +
            (dueToday.slice(0, 6).map((t: any) => taskRow(t, today)).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">今天没有到期任务</div>`);
    }
    out.push({id: "tasks", title: type === "task" ? "关联任务" : "今日待办", body: taskBody});

    if (type === "habit-tracker" || type === "habit" || type === "page:habit-tracker") {
        const habits = getHabits(false).filter(h => isHabitScheduled(h, today));
        out.push({
            id: "habits",
            title: "今日习惯",
            body: `<div class="syfe-pl-ctx__stats"><span>${s.habitsDone}/${s.habitsTotal} 已完成</span></div>` +
                habits.map(h => {
                    const d = habitDay(h.id, today);
                    const weekly = habitPeriod(h) === "week";
                    const done = weekly ? isHabitScheduled(h, today) && isHabitSatisfiedOn(h, today) : d.done;
                    const weekStart = habitWeekStartKey(today);
                    const weekDone = weekly ? habitWeekDoneCount(h, weekStart) : 0;
                    const weekTarget = weekly ? (habitWeekTarget(h, weekStart) || habitWeeklyTarget(h)) : 0;
                    const dueText = weekly ? `本周 ${weekDone}/${weekTarget}` : `${d.count}/${d.target}`;
                    return `<div class="syfe-pl-ctx__row${done ? " is-done" : ""}" data-ctx-habit="${escapeHTML(h.id)}">
                        <span class="syfe-pl-ctx__check" data-ctx-act="habit">${done ? "✓" : ""}</span>
                        <span class="syfe-pl-ctx__title">${escapeHTML(h.icon)} ${escapeHTML(h.name)}</span>
                        <span class="syfe-pl-ctx__due">${dueText}</span>
                    </div>`;
                }).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">今日无安排的习惯</div>`,
        });
    }

    if (type === "transaction" || type === "page:finances") {
        const fin = data.finance || {entries: [], budgets: {}};
        const mk = monthKey();
        const entries = (fin.entries || []).filter((e: any) => String(e.date || "").startsWith(mk));
        const exp = entries.filter((e: any) => e.kind === "expense").reduce((a: number, e: any) => a + Math.abs(Number(e.amount) || 0), 0);
        const inc = entries.filter((e: any) => e.kind === "income").reduce((a: number, e: any) => a + Math.abs(Number(e.amount) || 0), 0);
        const budget = Number(fin.budgets?.[mk] || 0);
        const recent = entries.slice().sort((a: any, b: any) => String(b.date).localeCompare(String(a.date))).slice(0, 5);
        out.push({
            id: "finances",
            title: "本月财务",
            body: `<div class="syfe-pl-ctx__stats"><span>收入 <b>${inc.toFixed(2)}</b></span><span>支出 <b>${exp.toFixed(2)}</b></span>${budget ? `<span>预算 <b>${budget}</b></span>` : ""}</div>` +
                (recent.map((e: any) => `<div class="syfe-pl-ctx__row"><span class="syfe-pl-ctx__title">${escapeHTML(e.category || "未分类")}${e.note ? ` · ${escapeHTML(e.note)}` : ""}</span><span class="syfe-pl-ctx__due">${e.kind === "income" ? "+" : "-"}${Math.abs(Number(e.amount) || 0).toFixed(2)}</span></div>`).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">本月还没有流水</div>`),
        });
    }

    if (type === "meal-log" || type === "meal-plan" || type === "page:nutrition") {
        const nut = data.nutrition || {};
        const logs = (nut.logs || []).filter((l: any) => l.date === today);
        const cal = logs.reduce((a: number, l: any) => a + (l.items || []).reduce((x: number, it: any) => x + (Number(it.cal) || 0), 0), 0);
        out.push({
            id: "nutrition",
            title: "今日营养",
            body: `<div class="syfe-pl-ctx__stats"><span>热量 <b>${Math.round(cal)}</b> kcal</span><span>记录 <b>${logs.length}</b> 餐</span></div>` +
                (logs.map((l: any) => `<div class="syfe-pl-ctx__row"><span class="syfe-pl-ctx__title">${escapeHTML(l.name || l.mealId || "餐次")}</span><span class="syfe-pl-ctx__due">${Math.round((l.items || []).reduce((x: number, it: any) => x + (Number(it.cal) || 0), 0))} kcal</span></div>`).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">今天还没有饮食记录</div>`),
        });
    }

    if (type === "workout-log" || type === "page:fitness") {
        const fit = data.fitness || {};
        const workouts = (fit.workouts || []).filter((w: any) => w.date === today);
        out.push({
            id: "fitness",
            title: "今日训练",
            body: `<div class="syfe-pl-ctx__stats"><span>训练 <b>${workouts.length}</b> 次</span><span>总时长 <b>${workouts.reduce((a: number, w: any) => a + (Number(w.duration) || 0), 0)}</b> 分钟</span></div>` +
                (workouts.map((w: any) => `<div class="syfe-pl-ctx__row"><span class="syfe-pl-ctx__title">${escapeHTML(w.split || "训练")}</span><span class="syfe-pl-ctx__due">${Number(w.duration) || 0} 分钟</span></div>`).join("") || `<div class="syfe-pl__hintline syfe-pl__hintline--tiny">今天还没有训练记录</div>`),
        });
    }

    if (type === "study" || type === "page:studies") {
        const st = data.studies || {};
        const cards = st.cards || [];
        const due = cards.filter((c: any) => c.due && c.due <= today).length;
        out.push({
            id: "studies",
            title: "学习",
            body: `<div class="syfe-pl-ctx__stats"><span>卡片 <b>${cards.length}</b></span><span>待复习 <b>${due}</b></span></div>` +
                (st.topics || []).slice(0, 6).map((t: any) => `<div class="syfe-pl-ctx__row"><span class="syfe-pl-ctx__title">${escapeHTML(t.name || t.title || "")}</span><span class="syfe-pl-ctx__due">${(cards.filter((c: any) => c.topicId === t.id)).length} 卡</span></div>`).join(""),
        });
    }

    const goals = getGoals("active").slice(0, 4);
    out.push({
        id: "overview",
        title: "目标与专注",
        body: `<div class="syfe-pl-ctx__stats"><span>目标 <b>${goals.length}</b></span><span>今日打卡 <b>${s.habitsDone}/${s.habitsTotal}</b></span><span>逾期 <b>${s.tasksOverdue}</b></span></div>` +
            goals.map((g: any) => `<div class="syfe-pl-ctx__row"><span class="syfe-pl-ctx__title">${escapeHTML(g.icon || "🎯")} ${escapeHTML(g.title)}</span><span class="syfe-pl-ctx__due">${Number(g.manualValue || 0)}/${Number(g.targetValue || 0)} ${escapeHTML(g.unit || "")}</span></div>`).join(""),
    });
    return out;
}

export function createPlannerContextDockConfig(plugin: IPlannerPlugin) {
    return {
        type: PLANNER_CONTEXT_DOCK_TYPE,
        config: {
            position: "RightTop" as const,
            size: {width: 300, height: 0},
            icon: "iconList",
            title: "上下文",
            hotkey: "",
            show: true,
            index: 3,
        },
        data: {},
        init(this: ContextDockInstance) {
            this.element.classList.add("syfe-pl-ctx-dock", "fn__flex-column");
            this.element.innerHTML = `
                ${renderPanelToolbar({
                    logo: {icon: "iconList", text: "上下文"},
                    className: "syfe-pl__toolbar",
                    buttons: `
                    <span class="block__icon ariaLabel" data-ctx-act="refresh" aria-label="刷新上下文" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-ctx-act="open" aria-label="打开规划器" data-position="north">
                        <svg><use xlink:href="#iconExpand"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-ctx-act="settings" aria-label="规划器设置" data-position="north">
                        <svg><use xlink:href="#iconEdit"></use></svg>
                    </span>`,
                })}
                <div class="fn__flex-1 syfe-pl__scroll">
                    <div class="syfe-pl-ctx__doc"></div>
                    <div class="syfe-pl-ctx__sections"></div>
                </div>
                <div class="syfe-pl-ctx__quick">
                    <input class="b3-text-field fn__block syfe-pl-ctx__quickinput" data-ctx-role="quick" placeholder="+ 添加今日待办，回车">
                    <div class="syfe-pl-ctx__footer">
                        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-ctx-act="oauth">Google 授权</button>
                        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-ctx-act="tasks-sync">Tasks 同步</button>
                        <span class="fn__flex-1"></span>
                        <span class="syfe-pl-ctx__updated"></span>
                    </div>
                </div>`;
            const toolbarEl = this.element.querySelector(".syfe-pl__toolbar") as HTMLElement;
            this._toolbar = mountPanelToolbar(toolbarEl);
            const docEl = this.element.querySelector(".syfe-pl-ctx__doc") as HTMLElement;
            const secEl = this.element.querySelector(".syfe-pl-ctx__sections") as HTMLElement;
            const updatedEl = this.element.querySelector(".syfe-pl-ctx__updated") as HTMLElement;
            const quickInput = this.element.querySelector(".syfe-pl-ctx__quickinput") as HTMLInputElement;
            let lastDocId = "";
            let lastCtx: ActiveDocCtx | null = null;
            let seq = 0;

            const render = async (force = false) => {
                const mySeq = ++seq;
                const ctx = await readActiveDoc();
                if (mySeq !== seq) return;
                lastCtx = ctx;
                lastDocId = ctx?.id || "";
                if (!ctx) {
                    docEl.innerHTML = `<div class="syfe-pl-ctx__empty">当前没有打开的原生文档</div>`;
                    const data = getData();
                    secEl.innerHTML = summarySections("note", data, todayKey())
                        .map(sec => sectionHTML(sec.id, sec.title, sec.body, readCollapse())).join("");
                    updatedEl.textContent = new Date().toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
                    return;
                }
                const type = inferType(ctx);
                docEl.innerHTML = `<div class="syfe-pl-ctx__dochead">
                    <div class="syfe-pl-ctx__doctitle" title="${escapeHTML(ctx.title)}">${escapeHTML(ctx.title)}</div>
                    <span class="syfe-pl-ctx__badge">${escapeHTML(typeLabel(type))}</span>
                </div>
                <div class="syfe-pl-ctx__docid syfe-pl__small">${escapeHTML(ctx.id)}</div>
                ${metaChips(ctx)}`;
                const data = getData();
                const sections = summarySections(type, data, todayKey());
                const collapsed = readCollapse();
                secEl.innerHTML = sections.map(sec => sectionHTML(sec.id, sec.title, sec.body, collapsed)).join("");
                updatedEl.textContent = new Date().toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
                // 任务上下文：尝试按标题匹配，不强制
                void force;
            };

            const scheduleRender = () => {
                if (!this.element.isConnected) return;
                void render();
            };
            this._refresh = () => { void render(true); };

            this.element.addEventListener("click", (ev) => {
                const target = ev.target as HTMLElement;
                const linkBadge = target.closest(".syfe-pl__linkbadge[data-act]") as HTMLElement | null;
                if (linkBadge) {
                    const row = linkBadge.closest("[data-ctx-task]") as HTMLElement | null;
                    const t = row ? getTasks().find((x: any) => x.id === row.dataset.ctxTask) : undefined;
                    if (t) openTaskLinkAction(plugin as any, t, linkBadge.dataset.act || "", linkBadge.dataset.linkId);
                    return;
                }
                const actEl = target.closest("[data-ctx-act]") as HTMLElement | null;
                if (!actEl) return;
                const act = actEl.dataset.ctxAct || "";
                if (act === "open") { openPlannerTab(plugin as any); return; }
                if (act === "settings") { openPlannerSettingsDialog(plugin as any, () => { void render(); }); return; }
                if (act === "refresh") { void render(true); return; }
                if (act === "oauth") { openOAuthBridgeDialog(plugin, "tasks", () => { void render(); }); return; }
                if (act === "tasks-sync") {
                    // 触发 Google Tasks 手动同步，若未启用则引导去设置
                    const st = getSettings();
                    if (!st.googleTasksEnabled) {
                        openPlannerSettingsDialog(plugin as any, () => { void render(); });
                        return;
                    }
                    void syncGoogleTasks(plugin).then(res => {
                        showMessage(formatGoogleTasksSyncResult(res), 3200, "info");
                        void render();
                    }).catch((e: any) => showMessage(`Google Tasks 同步失败：${e?.message || e}`, 4000, "error"));
                    return;
                }
                if (act === "toggle") {
                    const sec = actEl.closest("[data-ctx-sec]") as HTMLElement | null;
                    if (!sec) return;
                    const id = sec.dataset.ctxSec || "";
                    const map = readCollapse();
                    map[id] = !map[id];
                    writeCollapse(map);
                    sec.classList.toggle("is-collapsed", !!map[id]);
                    const chev = sec.querySelector(".syfe-pl-ctx__chev");
                    if (chev) chev.textContent = map[id] ? "▸" : "▾";
                    return;
                }
                const taskRowEl = target.closest("[data-ctx-task]") as HTMLElement | null;
                if (taskRowEl) {
                    const id = taskRowEl.dataset.ctxTask || "";
                    if (act === "check") {
                        const t = getTasks().find((x: any) => x.id === id);
                        if (t) completeTask(plugin, id, t.status !== "done");
                    } else if (act === "open") {
                        const t = getTasks().find((x: any) => x.id === id);
                        openTaskDialog(plugin as any, t, () => { void render(); });
                    }
                    return;
                }
                const habitRow = target.closest("[data-ctx-habit]") as HTMLElement | null;
                if (habitRow && act === "habit") {
                    const habitId = habitRow.dataset.ctxHabit || "";
                    const habit = getHabits(true).find((x: any) => x.id === habitId);
                    if (!habit) return;
                    const day = todayKey();
                    const period = habitPeriod(habit);
                    if (period === "week" && habitWeekMet(habit, day) && !isHabitDoneOn(habitId, day)) {
                        showMessage(`「${habit.name}」本周 ${habitWeeklyTarget(habit)} 次目标已完成`);
                        return;
                    }
                    const beforeStreak = habitStreak(habit, day);
                    toggleCheckin(plugin as any, habitId, day);
                    const milestone = habitMilestoneCrossed(beforeStreak, habitStreak(habit, day), period);
                    if (milestone) {
                        showMessage(`🔥「${habit.name}」连续 ${milestone} ${period === "week" ? "周" : "天"}了`);
                    }
                    void render();
                }
            });

            quickInput.addEventListener("keydown", (ev) => {
                if (ev.key !== "Enter") return;
                const title = quickInput.value.trim();
                if (!title) return;
                addTask(plugin as any, {title, due: todayKey()});
                quickInput.value = "";
                void render();
            });

            const onPlannerChanged = () => { scheduleRender(); };
            window.addEventListener(PLANNER_CHANGED_EVENT, onPlannerChanged);
            const poll = window.setInterval(() => {
                if (!this.element.isConnected) {
                    window.removeEventListener(PLANNER_CHANGED_EVENT, onPlannerChanged);
                    window.clearInterval(poll);
                    return;
                }
                const id = activeNativeDocId();
                if (id !== lastDocId) void render();
            }, 1200);
            const onFocus = () => scheduleRender();
            window.addEventListener("focus", onFocus);
            this._cleanup = () => {
                this._toolbar?.destroy();
                this._toolbar = undefined;
                window.removeEventListener(PLANNER_CHANGED_EVENT, onPlannerChanged);
                window.removeEventListener("focus", onFocus);
                window.clearInterval(poll);
            };
            void render(true);
        },
    };
}