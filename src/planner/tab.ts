// 全屏「习惯与目标」Tab:左侧导航 + 右侧内容。
//
// 与 Dock 的关系:Dock 是日常速览(打卡 / 今日清单 / 计时器),Tab 是完整管理。
// 两边共享同一份数据和同一套视图渲染函数,所以不会出现"这边加了习惯那边看不到"的分裂。
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {PLANNER_TAB_TYPE} from "./constants";
import {ViewCtx, ViewId} from "./context";
import {PLANNER_CHANGED_EVENT, IPlannerPlugin} from "./store";
import {TIMER_TICK_EVENT} from "./timer";
import {openPlannerGistDialog, openPlannerSettingsDialog} from "./dialogs";
import {renderToday} from "./views/today";
import {renderHabits} from "./views/habits";
import {renderGoals} from "./views/goals";
import {renderTasks} from "./views/tasks";
import {renderCountdowns} from "./views/countdowns";
import {renderTimerView, patchTimerView} from "./views/timer";
import {renderStatsView} from "./views/stats";
import {renderFiles} from "./views/files";
import {renderCalendar} from "./views/calendar";
import {renderTimeline} from "./views/timeline";
import {renderFinance} from "./views/finance";
import {renderFitness} from "./views/fitness";
import {renderNutrition} from "./views/nutrition";
import {renderCockpit} from "./views/cockpit";
import {renderStudies} from "./views/studies";
import {disposeTimer} from "./timer";
import {RECENTS_CHANGED_EVENT} from "../recent-files";

export interface IPluginForPlannerTab extends IPlannerPlugin {
    app: any;
    name: string;
    getOpenedTab(): {[key: string]: any[]};
}

interface PlannerTabInstance {
    element: HTMLElement;
    _bodyEl?: HTMLElement;
    _changedHandler?: () => void;
    _tickHandler?: () => void;
    _recentsHandler?: () => void;
    _gotoHandler?: (e: Event) => void;
    _view?: ViewId;
}

const VIEWS: {id: ViewId; label: string; icon: string}[] = [
    {id: "today", label: "今日", icon: "☀️"},
    {id: "cockpit", label: "驾驶舱", icon: "🎯"},
    {id: "habits", label: "习惯", icon: "⭐"},
    {id: "goals", label: "目标", icon: "🎯"},
    {id: "tasks", label: "任务", icon: "🗂️"},
    {id: "todo", label: "待办", icon: "📥"},
    {id: "timer", label: "计时", icon: "⏱️"},
    {id: "countdowns", label: "倒数日", icon: "📅"},
    {id: "calendar", label: "日历", icon: "🗓️"},
    {id: "timeline", label: "时间管理", icon: "🕰️"},
    {id: "stats", label: "统计", icon: "📊"},
    {id: "files", label: "文件", icon: "📁"},
    {id: "finance", label: "财务", icon: "💰"},
    {id: "fitness", label: "健身", icon: "🏋️"},
    {id: "nutrition", label: "营养", icon: "🥗"},
    {id: "studies", label: "学习", icon: "📚"},
];

export function createPlannerTabConfig(plugin: IPluginForPlannerTab) {
    return {
        type: PLANNER_TAB_TYPE,
        init(this: PlannerTabInstance) {
            this.element.classList.add("syfe-planner-tab", "fn__flex", "fn__flex-column");
            const wanted = this.element.dataset.plView as ViewId | undefined;
            this._view = wanted && VIEWS.some(v => v.id === wanted) ? wanted : "today";

            this.element.innerHTML = `
                <div class="syfe-pl">
                    <div class="syfe-pl__nav">
                        <div class="syfe-pl__navhead">
                            <span class="syfe-pl__navtitle">习惯与目标</span>
                            <span class="fn__flex-1"></span>
                            <span class="syfe-pl__navbtn" data-act="gist" title="GitHub Gist 备份 / 恢复">☁</span>
<span class="syfe-pl__navbtn" data-act="settings" title="设置">⚙</span>
                            <span class="syfe-pl__navbtn" data-act="refresh" title="刷新">⟳</span>
                        </div>
                        <div class="syfe-pl__navlist">
                            ${VIEWS.map(v => `
                                <div class="syfe-pl__navitem${v.id === this._view ? " is-active" : ""}" data-view="${v.id}">
                                    <span class="syfe-pl__navicon">${v.icon}</span>
                                    <span class="syfe-pl__navlabel">${v.label}</span>
                                </div>`).join("")}
                        </div>
                    </div>
                    <div class="syfe-pl__body fn__flex-1"></div>
                </div>`;

            const shell = this.element.querySelector(".syfe-pl") as HTMLElement;
            const bodyEl = this.element.querySelector(".syfe-pl__body") as HTMLElement;
            this._bodyEl = bodyEl;

            const go = (view: ViewId) => {
                this._view = view;
                shell.querySelectorAll(".syfe-pl__navitem").forEach(n => {
                    n.classList.toggle("is-active", (n as HTMLElement).dataset.view === view);
                });
                render(plugin, bodyEl, view);
            };

            shell.addEventListener("click", (ev) => {
                const target = ev.target as HTMLElement;
                const act = target.dataset.act;
                if (act === "settings") {
                    openPlannerSettingsDialog(plugin, () => go(this._view!));
                    return;
                }
                if (act === "gist") {
                    openPlannerGistDialog(plugin);
                    return;
                }
                if (act === "refresh") {
                    go(this._view!);
                    return;
                }
                const item = target.closest(".syfe-pl__navitem[data-view]") as HTMLElement | null;
                if (item?.dataset.view) go(item.dataset.view as ViewId);
            });

            // 「今日」里点 ▶ 会派发该事件,直接跳到计时视图
            this._gotoHandler = (ev: Event) => {
                const detail = (ev as CustomEvent).detail;
                const targetView = detail?.view || "timer";
                go(targetView);
            };
            this.element.addEventListener("syfe-pl:goto-timer", this._gotoHandler);

            // 数据变了重绘当前视图。计时 tick 单独处理 —— 它太频繁,
            // 整视图重绘会把输入框的焦点掀掉(「统计」页切换日期跨度时最明显)。
            this._changedHandler = () => {
                // 延迟一拍:等多方面 mutate 连锁走完再画,避免同一次操作画两遍
                requestAnimationFrame(() => {
                    if (this._bodyEl) render(plugin, this._bodyEl, this._view!);
                });
            };
            window.addEventListener(PLANNER_CHANGED_EVENT, this._changedHandler);

            this._tickHandler = () => {
                if (this._view === "timer" && this._bodyEl) patchTimerView(this._bodyEl);
            };
            window.addEventListener(TIMER_TICK_EVENT, this._tickHandler);

            // 打开文件/文档后最近使用列表会更新；刷新今日与文件视图的最近打开区
            this._recentsHandler = () => {
                if ((this._view !== "today" && this._view !== "files") || !this._bodyEl) return;
                const view = this._view;
                requestAnimationFrame(() => {
                    if (this._view === view && this._bodyEl) render(plugin, this._bodyEl, view);
                });
            };
            window.addEventListener(RECENTS_CHANGED_EVENT, this._recentsHandler);

            go(this._view);
        },
        resize() {
            // 布局用 flex,无需特殊处理
        },
        destroy(this: PlannerTabInstance) {
            if (this._changedHandler) window.removeEventListener(PLANNER_CHANGED_EVENT, this._changedHandler);
            if (this._tickHandler) window.removeEventListener(TIMER_TICK_EVENT, this._tickHandler);
            if (this._recentsHandler) window.removeEventListener(RECENTS_CHANGED_EVENT, this._recentsHandler);
            this._changedHandler = undefined;
            this._tickHandler = undefined;
            this._recentsHandler = undefined;
            this._bodyEl = undefined;
        },
    };
}

function render(plugin: IPluginForPlannerTab, host: HTMLElement, view: ViewId): void {
    const ctx: ViewCtx = {plugin: plugin as any, container: host};
    switch (view) {
        case "habits":
            renderHabits(ctx);
            break;
        case "goals":
            renderGoals(ctx);
            break;
        case "tasks":
            renderTasks(ctx, "tasks");
            break;
        case "todo":
            renderTasks(ctx, "todo");
            break;
        case "timer":
            renderTimerView(ctx);
            break;
        case "countdowns":
            renderCountdowns(ctx);
            break;
        case "calendar":
            renderCalendar(ctx);
            break;
        case "timeline":
            renderTimeline(ctx);
            break;
        case "stats":
            renderStatsView(ctx);
            break;
        case "files":
            renderFiles(ctx);
            break;
        case "finance":
            renderFinance(ctx);
            break;
        case "fitness":
            renderFitness(ctx);
            break;
        case "nutrition":
            renderNutrition(ctx);
            break;
        case "cockpit":
            renderCockpit(ctx);
            break;
        case "studies":
            renderStudies(ctx);
            break;
        default:
            renderToday(ctx);
    }
}

/** 打开/聚焦 Tab;已打开则切到它 */
export function openPlannerTab(plugin: IPluginForPlannerTab, opts?: {view?: ViewId; position?: "right" | "bottom"}): void {
    const opened = plugin.getOpenedTab()[PLANNER_TAB_TYPE] || [];
    const existing = opts?.position ? undefined : opened[0];
    if (existing) {
        const tab = (existing as any).parent;
        if (tab?.headElement) {
            (tab.headElement as HTMLElement).click();
        }
        // 已打开的也要能切换目标分区(例如点击 Dock 的「习惯」进来)
        const el = (existing as any).element as HTMLElement | undefined;
        if (el) {
            if (opts?.view) {
                const navItem = el.querySelector(`[data-view="${opts.view}"]`) as HTMLElement | null;
                if (navItem) {
                    navItem.click();
                    return;
                }
            }
            const navItem = el.querySelector(".syfe-pl__navitem.is-active") as HTMLElement | null;
            if (navItem) {
                (navItem as HTMLElement).click();
                return;
            }
            el.querySelectorAll(".syfe-pl__navitem")[0]?.dispatchEvent(new MouseEvent("click", {bubbles: true}));
        }
        return;
    }
    const id = plugin.name + PLANNER_TAB_TYPE;
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id,
            icon: "iconCheck",
            title: "习惯与目标",
            data: {},
        },
        position: opts?.position,
    } as any);
    // Tab 的 init 无法直接接收要跳到哪个分区(思源只透传 data),靠延迟点击落到目标分区。
    // ⚠ 用 getOpenedTab 取实例,别按 [data-id] 猜思源页签 DOM —— id 未必挂在 data-id 上,
    // 实测新建面板时点卡片跳「目标」会停在「今日」。init 可能晚一拍,补一次重试。
    if (opts?.view && opts.view !== "today") {
        const view = opts.view;
        const goto = () => {
            const inst = (plugin.getOpenedTab()[PLANNER_TAB_TYPE] || [])[0] as any;
            const nav = inst?.element?.querySelector(`[data-view="${view}"]`) as HTMLElement | null;
            if (nav) nav.click();
            return !!nav;
        };
        setTimeout(() => { if (!goto()) setTimeout(goto, 300); }, 80);
    }
}

/** 插件卸载时清理(定时器等) */
export function disposePlannerUI(): void {
    disposeTimer();
}
