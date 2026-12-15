// 日志流独立页签：宽屏下看连续日志流，和侧边栏 Dock 共用同一份视图。
import {JOURNALS_TAB_TYPE} from "../constants";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {mountJournalsView, openJournalsDialog, JournalViewHandle, IPluginForJournals} from "../journals/view";

export interface IPluginForJournalsTab extends IPluginForJournals {
    getOpenedTab(): {[key: string]: any[]};
}

interface JournalsTabInstance {
    element: HTMLElement;
    _journalView?: JournalViewHandle;
}

export function openJournals(plugin: IPluginForJournalsTab): void {
    if (isMobileFrontend()) {
        openJournalsDialog(plugin);
        return;
    }
    const opened = plugin.getOpenedTab()[JOURNALS_TAB_TYPE] || [];
    if (opened.length) {
        const tab = (opened[0] as any).parent;
        if (tab?.headElement) {
            (tab.headElement as HTMLElement).click();
            return;
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + JOURNALS_TAB_TYPE,
            icon: "iconCalendar",
            title: "日志流",
            data: {tab: true},
        },
    } as any);
}

// 布局恢复时插件页签工厂可能还没注册，思源会把「日志流」页签渲染成
// 「此页签的插件暂不可用或无法确定归属」并保留 data-initdata。
// onLayoutReady 后自动切走再切回来，让思源用已注册的工厂重建；用户不必点「重试」。
export function repairOrphanJournalsTabs(plugin: IPluginForJournalsTab): number {
    const want = plugin.name + JOURNALS_TAB_TYPE;
    let fixed = 0;
    try {
        const heads = Array.from(document.querySelectorAll<HTMLElement>(".layout-tab-bar .item[data-initdata]"));
        for (const head of heads) {
            let init: any;
            try {
                init = JSON.parse(head.getAttribute("data-initdata") || "{}");
            } catch {
                continue;
            }
            if (init?.instance !== "Custom" || init?.customModelType !== want) continue;
            const bar = head.parentElement;
            const others = bar
                ? Array.from(bar.querySelectorAll<HTMLElement>(".item[data-id]")).filter((it) => it !== head)
                : [];
            if (others.length > 0) {
                others[0].dispatchEvent(new MouseEvent("click", {bubbles: true}));
                window.setTimeout(() => head.dispatchEvent(new MouseEvent("click", {bubbles: true})), 80);
            } else {
                // 这一栏只有它一个页签：关掉再开一个新的
                head.querySelector<HTMLElement>(".item__close")?.click();
                window.setTimeout(() => openJournals(plugin), 160);
            }
            fixed++;
        }
    } catch (e) {
        console.warn("[syfe-journals] 修复孤立日志流页签失败:", e);
    }
    return fixed;
}

export function createJournalsTabConfig(plugin: IPluginForJournalsTab) {
    return {
        type: JOURNALS_TAB_TYPE,
        init(this: JournalsTabInstance) {
            this.element.classList.add("syfe-journal-tab");
            this._journalView = mountJournalsView(plugin, this.element, {mode: "tab"});
        },
        destroy(this: JournalsTabInstance) {
            this._journalView?.destroy();
            this._journalView = undefined;
        },
    };
}
