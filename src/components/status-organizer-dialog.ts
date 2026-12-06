// 状态栏整理对话框:勾选隐藏 / 显示状态栏条目。
import {Dialog, showMessage} from "siyuan";
import {listStatusItems, setStatusItemHidden, showAllStatusItems} from "../utils/status-organizer";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function openStatusOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "状态栏图标 · 隐藏 / 恢复",
        width: "520px",
        height: "58vh",
        content: `<div class="syfe-status-organizer">
    <div class="syfe-status-organizer__hint">勾选要隐藏的状态栏条目；插件升级或重新布局后仍会保持。隐藏后可从「设置 → 外观」重新打开本对话框恢复。</div>
    <div class="syfe-status-organizer__list" id="syfe-status-list"></div>
    <div class="syfe-status-organizer__foot">
        <button class="b3-button b3-button--outline" id="syfe-status-show-all">全部显示</button>
        <span id="syfe-status-count"></span>
    </div>
</div>`,
    });
    const root = dlg.element;
    const list = root.querySelector("#syfe-status-list") as HTMLElement;
    const count = root.querySelector("#syfe-status-count") as HTMLElement;

    const render = (): void => {
        const items = listStatusItems();
        const hiddenCount = items.filter(i => i.hidden).length;
        count.textContent = `${items.length} 个条目${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}`;
        if (!items.length) {
            list.innerHTML = `<div class="syfe-status-organizer__empty">没有找到状态栏条目</div>`;
            return;
        }
        list.innerHTML = items.map(item => `<label class="syfe-status-organizer__row">
    <input type="checkbox" class="b3-switch" data-status-key="${escapeHTML(item.key)}"${item.hidden ? " checked" : ""} />
    <span class="syfe-status-organizer__name">${escapeHTML(item.label)}</span>
    <code class="syfe-status-organizer__key">${escapeHTML(item.key)}</code>
</label>`).join("");
    };

    list.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        const key = input?.dataset?.statusKey;
        if (!key) return;
        void setStatusItemHidden(plugin, key, input.checked).then(() => {
            const items = listStatusItems();
            count.textContent = `${items.length} 个条目${items.filter(i => i.hidden).length ? `，已隐藏 ${items.filter(i => i.hidden).length} 个` : ""}`;
        });
    });
    root.querySelector("#syfe-status-show-all")?.addEventListener("click", () => {
        void showAllStatusItems(plugin).then(() => {
            render();
            showMessage("已恢复全部状态栏条目", 2000, "info");
        });
    });
    render();
}
