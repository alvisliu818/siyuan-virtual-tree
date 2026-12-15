// 「分享收件箱」对话框：与侧栏 Dock 共用 components/share-inbox-panel.ts。
// 保留这个入口给设置页/命令调用；日常使用走侧栏 Dock。
import {Dialog} from "siyuan";
import {mountShareInboxPanel, type ShareInboxPanelHandle} from "./share-inbox-panel";

export function openShareInboxDialog(plugin: any): void {
    let handle: ShareInboxPanelHandle | null = null;
    const dialog = new Dialog({
        title: "分享收件箱",
        width: "760px",
        height: "620px",
        content: `<div class="syfe-sinbox-dialog" data-role="host"></div>`,
        destroyCallback: () => {
            handle?.destroy();
            handle = null;
        },
    });
    const host = dialog.element.querySelector('[data-role="host"]') as HTMLElement | null;
    if (host) handle = mountShareInboxPanel(plugin, host);
}