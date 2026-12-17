// 顶栏按钮整理对话框:隐藏 / 恢复(思源内置按钮与插件按钮;主菜单受保护)。
import {Dialog, showMessage} from "siyuan";
import {listTopbarItems, setTopbarItemHidden, showAllTopbarItems} from "../utils/topbar-organizer";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function openTopbarOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "顶栏按钮 · 隐藏 / 恢复",
        width: "520px",
        height: "58vh",
        content: `<div class="syfe-topbar-organizer">
    <div class="syfe-topbar-organizer__hint">整理思源内置顶栏按钮与插件按钮（主菜单按钮受保护，不会被隐藏）。勾选隐藏，插件重启后仍保持；随时可在这里恢复。</div>
    <div class="syfe-topbar-organizer__list" id="syfe-topbar-list"></div>
    <div class="syfe-topbar-organizer__foot">
        <button class="b3-button b3-button--outline" id="syfe-topbar-show-all">全部显示</button>
        <span id="syfe-topbar-count"></span>
    </div>
</div>`,
    });
    const root = dlg.element;
    const list = root.querySelector("#syfe-topbar-list") as HTMLElement;
    const count = root.querySelector("#syfe-topbar-count") as HTMLElement;

    const rowHTML = (item: ReturnType<typeof listTopbarItems>[number]): string => `<div class="syfe-topbar-organizer__row">
    <label class="syfe-topbar-organizer__check">
        <input type="checkbox" class="b3-switch" data-topbar-key="${escapeHTML(item.key)}"${item.hidden ? " checked" : ""} />
        <span class="syfe-topbar-organizer__name">${escapeHTML(item.label)}</span>
    </label>
    <code class="syfe-topbar-organizer__key">${escapeHTML(item.key)}</code>
</div>`;

    const render = (): void => {
        const items = listTopbarItems();
        const hiddenCount = items.filter(i => i.hidden).length;
        count.textContent = `${items.length} 个顶栏按钮${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}`;
        if (!items.length) {
            list.innerHTML = `<div class="syfe-topbar-organizer__empty">没有找到可整理的顶栏按钮。</div>`;
            return;
        }
        list.innerHTML = items.map(rowHTML).join("");
    };

    list.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        const key = input?.dataset?.topbarKey;
        if (!key) return;
        void setTopbarItemHidden(plugin, key, input.checked).then(() => {
            const items = listTopbarItems();
            count.textContent = `${items.length} 个顶栏按钮${items.filter(i => i.hidden).length ? `，已隐藏 ${items.filter(i => i.hidden).length} 个` : ""}`;
        });
    });

    root.querySelector("#syfe-topbar-show-all")?.addEventListener("click", () => {
        void showAllTopbarItems(plugin).then(() => {
            render();
            showMessage("已恢复全部顶栏按钮", 2000, "info");
        });
    });
    render();
}
