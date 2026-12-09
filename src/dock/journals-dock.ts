// 侧边栏「日志流」面板：按日期连续展示思源日志文档，和独立页签共用视图。
import {JOURNALS_DOCK_TYPE} from "../constants";
import {mountJournalsView, JournalViewHandle, IPluginForJournals} from "../journals/view";

interface JournalsDockInstance {
    element: HTMLElement;
    _journalView?: JournalViewHandle;
}

export function createJournalsDockConfig(plugin: IPluginForJournals) {
    return {
        type: JOURNALS_DOCK_TYPE,
        config: {
            position: "RightTop" as const,
            size: {width: 340, height: 0},
            icon: "iconCalendar",
            title: "日志流",
            hotkey: "",
            show: false,
            index: 0,
        },
        data: {},
        init(this: JournalsDockInstance) {
            this.element.classList.add("syfe-journal-dock", "fn__flex-column");
            this._journalView = mountJournalsView(plugin, this.element, {mode: "dock"});
        },
        destroy(this: JournalsDockInstance) {
            this._journalView?.destroy();
            this._journalView = undefined;
        },
    };
}
