// 设置面板的页签/思源窗口宿主。
//
// 设置面板本身是可复用的 DOM（mainEl 由 SettingsPanel 缓存），所以页签不复制
// 面板，而是把同一份 DOM 挂到页签容器里；思源分离窗口会在新窗口重新执行
// init，新窗口的插件实例会创建自己的 SettingsPanel，再挂到该窗口的页签。
import {openTab, openWindow} from "siyuan";
import {isDetachedSiYuanWindow} from "../utils/window-role";

export const SETTINGS_TAB_TYPE = "settingsPanel";
const SETTINGS_TAB_KEY = "main";

function focusTab(tab: any): void {
    try {
        (tab?.headElement || tab?.tab?.headElement || tab?.parent?.headElement)?.click();
    } catch {
        // ignore
    }
}

function closeSourceTab(tab: any): void {
    try {
        const model = tab?.tab || tab;
        if (model?.parent?.removeTab && model.id) model.parent.removeTab(model.id);
        else model?.close?.();
    } catch {
        // ignore
    }
}

/** 打开（或聚焦）设置面板页签，返回思源 Tab 实例。 */
export async function openSettingsTab(plugin: any): Promise<any> {
    const opened: any[] = plugin?.getOpenedTab?.()[SETTINGS_TAB_TYPE] || [];
    const exist = opened.find((tab) => String(tab.data?.key || "") === SETTINGS_TAB_KEY);
    if (exist) {
        const tab = exist.tab || exist.parent;
        plugin?.getSettingsPanel?.()?.setTab?.(tab);
        focusTab(tab);
        return tab;
    }
    const tab = await openTab({
        app: plugin.app,
        custom: {
            id: plugin.name + SETTINGS_TAB_TYPE,
            icon: "iconSettings",
            title: "设置",
            data: {key: SETTINGS_TAB_KEY},
        },
        keepCursor: true,
    } as any);
    plugin?.getSettingsPanel?.()?.setTab?.(tab);
    focusTab(tab);
    return tab;
}

/** 在思源分离窗口打开设置面板（先建 custom tab，再交给 openWindow）。 */
export async function openSettingsWindow(plugin: any): Promise<void> {
    const tab = await openSettingsTab(plugin);
    if (!tab) return;
    // 打标：openWindow 会重建主窗口，源页签会随布局恢复；init 里据此在主窗口自删
    const custom = (tab as any)?.model || (tab as any)?.tab?.model || tab;
    const data = custom?.data || tab?.tab?.data;
    if (data) data.detached = true;
    try {
        openWindow({tab, width: 1000, height: 720});
    } finally {
        // 源页签在 openWindow 完成序列化后立即收掉；主窗口若重建，布局里也不会再恢复它
        closeSourceTab(tab);
    }
}

/** 页签初始化：把当前窗口插件实例的设置面板挂进来。 */
export function createSettingsTabConfig() {
    return {
        type: SETTINGS_TAB_TYPE,
        init(this: any) {
            this.element.classList.add("syfe-settings-tab", "fn__flex-column");
            const detached = isDetachedSiYuanWindow();
            // 主窗口里恢复出的源页签：openWindow 已把它复制到分离窗口，这里自删。
            // 直接按插件当前所有本类型页签筛 detached，避免 this.data 时序问题。
            if (!detached) {
                let tries = 0;
                const dropDetached = () => {
                    const plugin = (window as any).syfePlugin;
                    if (!plugin?.getOpenedTab) {
                        if (tries++ < 50) window.setTimeout(dropDetached, 200);
                        return;
                    }
                    const tabs = plugin.getOpenedTab()[SETTINGS_TAB_TYPE] || [];
                    const targets = tabs.filter((item: any) => item?.data?.detached);
                    if (!targets.length) {
                        if (tries++ < 25) window.setTimeout(dropDetached, 200);
                        return;
                    }
                    for (const item of targets) {
                        const model = item.tab || item;
                        try {
                            model?.parent?.removeTab?.(model.id);
                        } catch {
                            // ignore
                        }
                    }
                };
                window.setTimeout(dropDetached, 300);
            }
            const bar = document.createElement("div");
            bar.className = "syfe-settings-tab__bar";
            bar.innerHTML = `<button class="b3-button b3-button--text" data-syfe-settings-act="window" title="在思源新窗口打开设置">窗口</button>`;
            const host = document.createElement("div");
            host.className = "syfe-settings-tab__host";
            if (!detached) this.element.append(bar);
            this.element.append(host);
            this._syfeTab = this.tab || this.parent;

            const plugin = (window as any).syfePlugin;
            let tries = 0;
            const mount = () => {
                const panel = plugin?.getSettingsPanel?.();
                if (!panel) {
                    if (tries++ < 100) window.setTimeout(mount, 50);
                    return;
                }
                this._syfePanel = panel;
                panel.setTab?.(this._syfeTab);
                panel.mountTo?.(host);
            };
            mount();

            bar.querySelector('[data-syfe-settings-act="window"]')?.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                const tab = this._syfeTab || this.tab || this.parent || this;
                if (tab && plugin) void openSettingsWindow(plugin);
            });
        },
        destroy(this: any) {
            try {
                this._syfePanel?.detach?.();
            } catch {
                // ignore
            }
        },
    } as any;
}
