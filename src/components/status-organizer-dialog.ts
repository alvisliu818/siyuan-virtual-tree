// 状态栏整理对话框:勾选隐藏 / 显示,并按左右两侧分别上移、下移。
import {Dialog, showMessage} from "siyuan";
import {listStatusItems, moveStatusItem, setStatusItemHidden, showAllStatusItems} from "../utils/status-organizer";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function openStatusOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "状态栏图标 · 隐藏 / 恢复 / 排序",
        width: "560px",
        height: "62vh",
        content: `<div class="syfe-status-organizer">
    <div class="syfe-status-organizer__hint">勾选要隐藏的条目；用 ↑ / ↓ 在左侧或右侧内调整顺序。spacer 不参与排序，插件升级或重新布局后仍会保持。</div>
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

    const rowHTML = (item: ReturnType<typeof listStatusItems>[number]): string => `<div class="syfe-status-organizer__row">
    <label class="syfe-status-organizer__check">
        <input type="checkbox" class="b3-switch" data-status-key="${escapeHTML(item.key)}"${item.hidden ? " checked" : ""} />
        <span class="syfe-status-organizer__name">${escapeHTML(item.label)}</span>
    </label>
    <code class="syfe-status-organizer__key">${escapeHTML(item.key)}</code>
    <span class="syfe-status-organizer__move">
        <button class="b3-button b3-button--text" data-status-move="up" data-status-key="${escapeHTML(item.key)}"${item.canUp ? "" : " disabled"} title="上移">↑</button>
        <button class="b3-button b3-button--text" data-status-move="down" data-status-key="${escapeHTML(item.key)}"${item.canDown ? "" : " disabled"} title="下移">↓</button>
    </span>
</div>`;

    const render = (): void => {
        const items = listStatusItems();
        const hiddenCount = items.filter(i => i.hidden).length;
        count.textContent = `${items.length} 个条目${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}`;
        if (!items.length) {
            list.innerHTML = `<div class="syfe-status-organizer__empty">没有找到状态栏条目</div>`;
            return;
        }
        const groups = (["left", "right"] as const).map(side => {
            const rows = items.filter(item => item.side === side);
            if (!rows.length) return "";
            const label = side === "left" ? "左侧" : "右侧";
            return `<div class="syfe-status-organizer__group">${label}</div>${rows.map(rowHTML).join("")}`;
        }).join("");
        list.innerHTML = groups;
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

    list.addEventListener("click", (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest?.("[data-status-move]") as HTMLElement | null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const key = btn.dataset.statusKey || "";
        const delta = btn.dataset.statusMove === "up" ? -1 : 1;
        void moveStatusItem(plugin, key, delta).then(() => render());
    });

    root.querySelector("#syfe-status-show-all")?.addEventListener("click", () => {
        void showAllStatusItems(plugin).then(() => {
            render();
            showMessage("已恢复全部状态栏条目", 2000, "info");
        });
    });
    render();
}
