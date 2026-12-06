// 停靠栏整理对话框:隐藏 / 显示 / 上移 / 下移停靠栏图标。
import {Dialog, showMessage} from "siyuan";
import {
    listDockItems,
    moveDockItem,
    setDockItemGroup,
    setDockItemHidden,
    showAllDockItems,
    type DockItemInfo,
} from "../utils/dock-organizer";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function renderRow(item: DockItemInfo): string {
    const type = escapeHTML(item.type);
    return `<div class="syfe-dock-organizer__row">
    <label class="syfe-dock-organizer__toggle">
        <input type="checkbox" class="b3-switch" data-dock-type="${type}"${item.hidden ? " checked" : ""} />
        <span class="syfe-dock-organizer__name">${escapeHTML(item.label)}${item.pluginOwned ? `<em>本插件</em>` : ""}</span>
    </label>
    <input class="b3-text-field syfe-dock-organizer__group" data-dock-group="${type}" value="${escapeHTML(item.group)}" placeholder="分组" maxlength="32" title="相邻同名图标之间显示分隔线" />
    <code class="syfe-dock-organizer__type">${type}</code>
    <span class="syfe-dock-organizer__movebtns">
        <button class="b3-button b3-button--text syfe-dock-organizer__move" data-dock-move="up" data-dock-type="${type}" title="上移"${item.canUp ? "" : " disabled"}>↑</button>
        <button class="b3-button b3-button--text syfe-dock-organizer__move" data-dock-move="down" data-dock-type="${type}" title="下移"${item.canDown ? "" : " disabled"}>↓</button>
    </span>
</div>`;
}

export function openDockOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "停靠栏图标 · 隐藏 / 恢复 / 排序",
        width: "560px",
        height: "68vh",
        content: `<div class="syfe-dock-organizer">
    <div class="syfe-dock-organizer__hint">勾选要隐藏的停靠栏图标，用 ↑ / ↓ 调整同侧顺序；给相邻图标填同一个分组名，组首会显示分隔线。插件升级或重新布局后仍会保持。隐藏本插件自己的图标后，仍可从「设置 → 外观」重新打开本对话框。</div>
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
        const hiddenCount = items.filter(i => i.hidden).length;
        count.textContent = `${items.length} 个图标${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}`;
        if (!items.length) {
            list.innerHTML = `<div class="syfe-dock-organizer__empty">没有找到停靠栏图标</div>`;
            return;
        }
        const groups = new Map<string, DockItemInfo[]>();
        for (const item of items) {
            const arr = groups.get(item.containerLabel) || [];
            arr.push(item);
            groups.set(item.containerLabel, arr);
        }
        list.innerHTML = Array.from(groups.entries()).map(([label, group]) =>
            `<div class="syfe-dock-organizer__section">${escapeHTML(label)}</div>${group.map(renderRow).join("")}`,
        ).join("");
    };

    list.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        const groupType = input?.dataset?.dockGroup;
        if (groupType) {
            void setDockItemGroup(plugin, groupType, input.value);
            return;
        }
        const type = input?.dataset?.dockType;
        if (!type) return;
        void setDockItemHidden(plugin, type, input.checked).then(() => {
            const items = listDockItems();
            count.textContent = `${items.length} 个图标${items.filter(i => i.hidden).length ? `，已隐藏 ${items.filter(i => i.hidden).length} 个` : ""}`;
        });
    });

    list.addEventListener("click", (e: Event) => {
        const target = e.target as HTMLElement;
        const btn = target.closest("button[data-dock-move]") as HTMLButtonElement | null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const type = btn.dataset.dockType;
        if (!type) return;
        const delta = btn.dataset.dockMove === "up" ? -1 : 1;
        void moveDockItem(plugin, type, delta).then(ok => {
            if (ok) render();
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
