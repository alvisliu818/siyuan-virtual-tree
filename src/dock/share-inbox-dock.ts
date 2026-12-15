// 侧边栏「分享收件箱」Dock。
// 列表/导入/打开逻辑全部在 components/share-inbox-panel.ts，和对话框共用。
import {SHARE_INBOX_DOCK_TYPE} from "../constants";
import {mountShareInboxPanel, type ShareInboxPanelHandle} from "../components/share-inbox-panel";

export interface IPluginForShareInbox {
    app: any;
    name: string;
    config: any;
}

interface ShareInboxDockInstance {
    element: HTMLElement;
    _handle?: ShareInboxPanelHandle;
}

export function createShareInboxDockConfig(plugin: IPluginForShareInbox) {
    return {
        type: SHARE_INBOX_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 300, height: 0},
            icon: "iconInbox",
            title: "分享收件箱",
            hotkey: "",
            show: true,
            // 与 mount-tree(1)/backlink(2)/recent(3)/tag(4)/git(5)/OneDrive(6)/局域网(7) 错开
            index: 8,
        },
        data: {},
        init(this: ShareInboxDockInstance) {
            this.element.classList.add("syfe-sinbox-dock", "fn__flex-column");
            this.element.innerHTML = `
                <div class="block__icons syfe-sinbox__dockhead">
                    <div class="block__logo">
                        <svg class="block__logoicon"><use xlink:href="#iconInbox"></use></svg>
                        <span class="block__logotext">分享收件箱</span>
                    </div>
                    <span class="fn__flex-1"></span>
                </div>
                <div class="fn__flex-1 syfe-sinbox__host" data-role="host"></div>`;
            const host = this.element.querySelector('[data-role="host"]') as HTMLElement | null;
            if (host) this._handle = mountShareInboxPanel(plugin as any, host);
        },
        resize() {
            // 列表自适应高度，无需特殊处理
        },
        destroy(this: ShareInboxDockInstance) {
            this._handle?.destroy();
            this._handle = undefined;
        },
    };
}