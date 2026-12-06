// 停靠栏整理对话框:勾选隐藏 / 显示左侧与右侧停靠栏图标。
import {Dialog, showMessage} from "siyuan";
import {
    listDockItems,
    setDockItemHidden,
    showAllDockItems,
} from "../utils/dock-organizer";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function openDockOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "停靠栏图标 · 隐藏 / 恢复",
        width: "520px",
        height: "62vh",
        content: `<div class="syfe-dock-organizer">
    <div class="syfe-dock-organizer__hint">勾选要隐藏的停靠栏图标；插件升级或重新布局后仍会保持。隐藏本插件自己的图标后，仍可从「设置 → 外观」重新打开本对话框。</div>
    <div class="syfe-dock-organizer__list" id="syfe-dock-list"></div>
    <div class="syfe-dock-organizer__foot">
        <button class="b3-button b3-button--outline" id="syfe-dock-show-all">全部显示</button>
        <span id="syfe-dock-count"></span>
    </div>
</div>`,
    });
    const root = dlg.element;
    const list = root.querySelector("#syfe-dock-list") as HTMLElement;
    const count = root.querySelector("#syfe-dock-count") as HTMLElement;

    const render = (): void => {
        const items = listDockItems();
        count.textContent = `${items.length} 个图标${items.filter(i => i.hidden).length ? `，已隐藏 ${items.filter(i => i.hidden).length} 个` : ""}`;
        if (!items.length) {
            list.innerHTML = `<div class="syfe-dock-organizer__empty">没有找到停靠栏图标</div>`;
            return;
        }
        list.innerHTML = items.map(item => `<label class="syfe-dock-organizer__row">
    <input type="checkbox" class="b3-switch" data-dock-type="${escapeHTML(item.type)}"${item.hidden ? " checked" : ""} />
    <span class="syfe-dock-organizer__name">${escapeHTML(item.label)}${item.pluginOwned ? `<em>本插件</em>` : ""}</span>
    <code class="syfe-dock-organizer__type">${escapeHTML(item.type)}</code>
</label>`).join("");
    };

    list.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        const type = input?.dataset?.dockType;
        if (!type) return;
        void setDockItemHidden(plugin, type, input.checked).then(() => {
            count.textContent = `${listDockItems().length} 个图标${listDockItems().filter(i => i.hidden).length ? `，已隐藏 ${listDockItems().filter(i => i.hidden).length} 个` : ""}`;
        });
    });
    root.querySelector("#syfe-dock-show-all")?.addEventListener("click", () => {
        void showAllDockItems(plugin).then(() => {
            render();
            showMessage("已恢复全部停靠栏图标", 2000, "info");
        });
    });
    render();
}
