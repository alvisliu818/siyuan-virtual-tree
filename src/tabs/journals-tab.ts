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
