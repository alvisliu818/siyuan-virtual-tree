// 右侧栏「卡片」Dock：可从下拉框切换任意看板卡片，与浮窗/看板共用同一份卡片渲染。
// 对应 Hearth 3.7「任意卡片打开到右侧栏」。
import {DASH_CARD_DOCK_TYPE} from "../constants";
import {
    listDashboardCardDefs,
    mountDashboardCardHost,
    openDashboardCardFloating,
} from "../tabs/start-dashboard";
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";

const DOCK_CARD_KEY = "syfe-dash-card-dock-key-v1";

function readDockCardKey(): string {
    try {
        return localStorage.getItem(DOCK_CARD_KEY) || "clock";
    } catch {
        return "clock";
    }
}

function writeDockCardKey(key: string): void {
    try {
        localStorage.setItem(DOCK_CARD_KEY, key);
    } catch {
        // ignore
    }
}

interface DashCardDockInstance {
    element: HTMLElement;
    _host?: HTMLElement;
    _select?: HTMLSelectElement;
    _changeHandler?: (e: Event) => void;
    _selectCard?: (key: string) => void;
    _toolbar?: PanelToolbarHandle;
}

export function createDashCardDockConfig(plugin: any) {
    return {
        type: DASH_CARD_DOCK_TYPE,
        config: {
            position: "RightTop" as const,
            size: {width: 320, height: 0},
            icon: "iconLayoutRight",
            title: "卡片",
            hotkey: "",
            show: false,
            index: 42,
        },
        data: {},
        init(this: DashCardDockInstance) {
            this.element.classList.add("syfe-dash-card-dock", "fn__flex-column");
            const defs = listDashboardCardDefs();
            const current = readDockCardKey();
            const selected = defs.some(d => d.key === current) ? current : (defs[0]?.key || "clock");
            this.element.innerHTML = `
                ${renderPanelToolbar({
                    logo: {iconHtml: `<span class="block__logoicon">🧩</span>`, text: "卡片"},
                    className: "syfe-dash-card-dock__bar",
                    buttons: `
                    <button type="button" class="block__icon ariaLabel syfe-dash-card-dock__pop" title="在浮窗中打开当前卡片">⧉</button>`,
                })}
                <div class="syfe-dash-card-dock__picker">
                    <select class="b3-select fn__flex-1" data-dash-dock-select aria-label="选择卡片">
                        ${defs.map(d => `<option value="${d.key}"${d.key === selected ? " selected" : ""}>${d.title}</option>`).join("")}
                    </select>
                </div>
                <div class="fn__flex-1 syfe-dash-card-dock__body" data-dash-dock-host></div>`;
            const toolbarEl = this.element.querySelector(".syfe-dash-card-dock__bar") as HTMLElement;
            this._toolbar = mountPanelToolbar(toolbarEl);
            const host = this.element.querySelector("[data-dash-dock-host]") as HTMLElement;
            const select = this.element.querySelector("[data-dash-dock-select]") as HTMLSelectElement;
            this._host = host;
            this._select = select;

            const selectCard = (key: string) => {
                const target = defs.find(d => d.key === key) ? key : (defs[0]?.key || "clock");
                writeDockCardKey(target);
                if (select) select.value = target;
                mountDashboardCardHost(host, plugin, target);
            };
            this._selectCard = selectCard;

            const changeHandler = (e: Event) => {
                const sel = (e.target as HTMLElement | null)?.closest?.("[data-dash-dock-select]") as HTMLSelectElement | null;
                if (!sel) return;
                selectCard(sel.value);
            };
            this._changeHandler = changeHandler;
            select?.addEventListener("change", changeHandler);

            this.element.querySelector(".syfe-dash-card-dock__pop")?.addEventListener("click", () => {
                openDashboardCardFloating(plugin, select?.value || readDockCardKey());
            });

            selectCard(selected);
        },
        resize() {
            // 卡片内容自适应高度
        },
        destroy(this: DashCardDockInstance) {
            this._toolbar?.destroy();
            this._toolbar = undefined;
            if (this._select && this._changeHandler) {
                this._select.removeEventListener("change", this._changeHandler);
            }
            this._host = undefined;
            this._select = undefined;
            this._changeHandler = undefined;
            this._selectCard = undefined;
        },
    };
}

function updateLiveDock(key: string): boolean {
    const host = document.querySelector(".syfe-dash-card-dock") as (HTMLElement & {__syfeSelectCard?: (key: string) => void}) | null;
    if (!host) return false;
    const select = host.querySelector("[data-dash-dock-select]") as HTMLSelectElement | null;
    if (select && Array.from(select.options).some(o => o.value === key)) {
        select.value = key;
        select.dispatchEvent(new Event("change", {bubbles: true}));
        return true;
    }
    host.__syfeSelectCard?.(key);
    return true;
}

/** 找到侧栏里的卡片 dock 按钮并展开右侧栏（已显示时不重复点击收起）。 */
function revealDockButton(): boolean {
    const item = document.querySelector(`.dock__item[data-type="${DASH_CARD_DOCK_TYPE}"], .dock__item[data-type$="${DASH_CARD_DOCK_TYPE}"]`) as HTMLElement | null;
    if (!item) return false;
    if (!item.classList.contains("dock__item--active")) item.click();
    return true;
}

/** 供卡片按钮 / 外部调用：在右侧栏打开指定卡片。 */
export function openCardInRightDock(plugin: any, key: string): void {
    if (!key) return;
    writeDockCardKey(key);
    const updated = updateLiveDock(key);
    const revealed = revealDockButton();
    if (!updated && !revealed) {
        // 移动端或 dock 尚未挂载：退化为浮窗打开
        openDashboardCardFloating(plugin, key);
    }
}

/** 监听全局「右栏打开」事件（卡片工具条触发）。 */
export function installDashCardDockBridge(plugin: any): () => void {
    const onOpen = (e: Event) => {
        const key = String((e as CustomEvent).detail?.key || "");
        if (key) openCardInRightDock(plugin, key);
    };
    window.addEventListener("syfe:open-dash-card-dock", onOpen);
    return () => window.removeEventListener("syfe:open-dash-card-dock", onOpen);
}