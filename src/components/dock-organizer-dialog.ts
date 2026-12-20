// 停靠栏整理对话框（ribbon-organizer 停靠栏部分按功能并入）
// 隐藏 / 显示 / 上移 / 下移 / 分组分隔线 + 快速菜单（自定义停靠栏命令面板入口）+ 诊断复制。
import {Dialog, showMessage} from "siyuan";
import {
    addQuickMenu,
    addQuickMenuCommand,
    addQuickMenuSeparator,
    deleteQuickMenu,
    listDockItems,
    listQuickMenus,
    moveDockItem,
    moveQuickMenuEntry,
    removeQuickMenuEntry,
    setDockItemGroup,
    setDockItemHidden,
    showAllDockItems,
    updateQuickMenu,
    updateQuickMenuEntry,
    type DockItemInfo,
} from "../utils/dock-organizer";
import {isQuickSeparator, type DockQuickCommand, type DockQuickMenu} from "../utils/dock-quick-menus";
import {listPluginCommands} from "../utils/command-registry";
import {copyRibbonDiagnostics} from "../utils/ribbon-diagnostics";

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

function renderEntry(menuId: string, entry: DockQuickMenu["entries"][number], index: number, total: number): string {
    const id = escapeHTML(menuId);
    const controls = `<span class="syfe-dock-organizer__qm-controls">
        <button type="button" class="b3-button b3-button--text" data-qm-action="up" data-menu-id="${id}" data-entry-index="${index}" title="上移"${index <= 0 ? " disabled" : ""}>↑</button>
        <button type="button" class="b3-button b3-button--text" data-qm-action="down" data-menu-id="${id}" data-entry-index="${index}" title="下移"${index >= total - 1 ? " disabled" : ""}>↓</button>
        <button type="button" class="b3-button b3-button--text" data-qm-action="remove-entry" data-menu-id="${id}" data-entry-index="${index}" title="移除">✕</button>
    </span>`;
    if (isQuickSeparator(entry)) {
        return `<div class="syfe-dock-organizer__qm-entry syfe-dock-organizer__qm-entry--sep" data-entry-index="${index}">
            <span class="syfe-dock-organizer__qm-sep-label">──────── 分隔线 ────────</span>${controls}
        </div>`;
    }
    const cmd: DockQuickCommand = entry;
    return `<div class="syfe-dock-organizer__qm-entry" data-entry-index="${index}" data-entry-kind="command">
        <input class="b3-text-field syfe-dock-organizer__qm-icon" data-entry-field="icon" data-menu-id="${id}" data-entry-index="${index}" value="${escapeHTML(cmd.icon)}" placeholder="▸" maxlength="24" title="图标（emoji / 文本）">
        <input class="b3-text-field syfe-dock-organizer__qm-label" data-entry-field="label" data-menu-id="${id}" data-entry-index="${index}" value="${escapeHTML(cmd.label)}" placeholder="菜单显示名称" maxlength="80">
        <code class="syfe-dock-organizer__qm-cmd" title="命令：${escapeHTML(cmd.command)}">${escapeHTML(cmd.command)}</code>
        ${controls}
    </div>`;
}

function renderQuickMenuCard(menu: DockQuickMenu, commands: ReturnType<typeof listPluginCommands>): string {
    const id = escapeHTML(menu.id);
    const entriesHTML = menu.entries.length
        ? menu.entries.map((entry, index) => renderEntry(menu.id, entry, index, menu.entries.length)).join("")
        : `<div class="syfe-dock-organizer__qm-empty">还没有命令：从下面选择本插件命令添加，点击停靠栏上的菜单按钮即可弹出列表。</div>`;
    const options = commands.map(c => `<option value="${escapeHTML(c.langKey)}">${escapeHTML(c.name)}</option>`).join("");
    return `<div class="syfe-dock-organizer__qm-card" data-menu-card="${id}">
        <div class="syfe-dock-organizer__qm-head">
            <input class="b3-text-field syfe-dock-organizer__qm-menu-icon" data-menu-field="icon" data-menu-id="${id}" value="${escapeHTML(menu.icon)}" placeholder="⚡" maxlength="24" title="停靠栏按钮图标（emoji / 文本）">
            <input class="b3-text-field syfe-dock-organizer__qm-menu-name" data-menu-field="name" data-menu-id="${id}" value="${escapeHTML(menu.name)}" placeholder="菜单名称" maxlength="32" title="按钮悬停提示">
            <button type="button" class="b3-button b3-button--outline syfe-dock-organizer__qm-delete" data-qm-action="delete-menu" data-menu-id="${id}" title="删除这个快速菜单">删除菜单</button>
        </div>
        <div class="syfe-dock-organizer__qm-entries">${entriesHTML}</div>
        <div class="syfe-dock-organizer__qm-add">
            <select class="b3-select syfe-dock-organizer__qm-select" data-qm-select="${id}">
                <option value="">选择要添加的命令（共 ${commands.length} 个）…</option>
                ${options}
            </select>
            <button type="button" class="b3-button b3-button--outline" data-qm-action="add-command" data-menu-id="${id}">＋ 添加命令</button>
            <button type="button" class="b3-button b3-button--outline" data-qm-action="add-separator" data-menu-id="${id}">＋ 分隔线</button>
        </div>
    </div>`;
}

export function openDockOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "停靠栏整理 · 隐藏 / 分组 / 快速菜单",
        width: "760px",
        height: "80vh",
        content: `<div class="syfe-dock-organizer">
    <div class="syfe-dock-organizer__hint">勾选要隐藏的停靠栏图标，用 ↑ / ↓ 调整同侧顺序；给相邻图标填同一个分组名，组首会显示分隔线。下方可创建停靠栏「快速菜单」：每个菜单渲染为一个停靠栏按钮，点击弹出自定义命令列表，可自定义名称、emoji 图标、命令显示名、分隔线与顺序。插件升级或重新布局后仍会保持；隐藏本插件自己的图标后，仍可从「设置 → 外观」重新打开本对话框。</div>
    <div class="syfe-dock-organizer__section">停靠栏图标</div>
    <div class="syfe-dock-organizer__list" id="syfe-dock-list"></div>
    <div class="syfe-dock-organizer__section">快速菜单（自定义停靠栏命令入口）</div>
    <div class="syfe-dock-organizer__qm-toolbar">
        <button class="b3-button b3-button--outline" id="syfe-dock-add-menu">＋ 新建快速菜单</button>
        <span class="syfe-dock-organizer__hint syfe-dock-organizer__hint--inline">快速菜单按钮会出现在左侧与右侧停靠栏；点击停靠栏上的按钮即可展开命令列表。</span>
    </div>
    <div class="syfe-dock-organizer__qm-list" id="syfe-dock-qm-list"></div>
    <div class="syfe-dock-organizer__foot">
        <button class="b3-button b3-button--outline" id="syfe-dock-show-all">全部显示</button>
        <button class="b3-button b3-button--outline" id="syfe-dock-diagnostics">复制诊断 JSON</button>
        <span id="syfe-dock-count"></span>
    </div>
</div>`,
    });
    const root = dlg.element;
    const list = root.querySelector("#syfe-dock-list") as HTMLElement;
    const qmList = root.querySelector("#syfe-dock-qm-list") as HTMLElement;
    const count = root.querySelector("#syfe-dock-count") as HTMLElement;

    const renderItems = (): void => {
        const items = listDockItems();
        const hiddenCount = items.filter(i => i.hidden).length;
        count.textContent = `${items.length} 个图标${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}，${listQuickMenus().length} 个快速菜单`;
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
            `<div class="syfe-dock-organizer__section syfe-dock-organizer__section--sub">${escapeHTML(label)}</div>${group.map(renderRow).join("")}`,
        ).join("");
    };

    const renderQuickMenus = (): void => {
        const menus = listQuickMenus();
        const commands = listPluginCommands(plugin);
        if (!menus.length) {
            qmList.innerHTML = `<div class="syfe-dock-organizer__qm-empty">还没有快速菜单，点「＋ 新建快速菜单」创建一个。</div>`;
        } else {
            qmList.innerHTML = menus.map(menu => renderQuickMenuCard(menu, commands)).join("");
        }
        const items = listDockItems();
        const hiddenCount = items.filter(i => i.hidden).length;
        count.textContent = `${items.length} 个图标${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}，${menus.length} 个快速菜单`;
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
        void setDockItemHidden(plugin, type, input.checked).then(() => renderItems());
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
            if (ok) renderItems();
        });
    });

    qmList.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        const menuId = input?.dataset?.menuId;
        const menuField = input?.dataset?.menuField;
        if (menuId && menuField) {
            const patch: {name?: string; icon?: string} = {};
            if (menuField === "name") patch.name = input.value;
            else if (menuField === "icon") patch.icon = input.value;
            void updateQuickMenu(plugin, menuId, patch).then((ok) => {
                if (ok) renderQuickMenus();
            });
            return;
        }
        const entryField = input?.dataset?.entryField;
        if (menuId && entryField) {
            const index = Number(input.dataset.entryIndex);
            if (!Number.isFinite(index)) return;
            const patch: {label?: string; icon?: string} = {};
            if (entryField === "label") patch.label = input.value;
            else if (entryField === "icon") patch.icon = input.value;
            void updateQuickMenuEntry(plugin, menuId, index, patch);
        }
    });

    qmList.addEventListener("click", (e: Event) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest<HTMLElement>("[data-qm-action]");
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const action = btn.dataset.qmAction || "";
        const menuId = btn.dataset.menuId || "";
        if (!menuId) return;
        const index = Number(btn.dataset.entryIndex);
        if (action === "delete-menu") {
            void deleteQuickMenu(plugin, menuId).then((ok) => {
                if (ok) renderQuickMenus();
            });
            return;
        }
        if (action === "add-command") {
            const card = btn.closest<HTMLElement>("[data-menu-card]");
            const select = card?.querySelector<HTMLSelectElement>("[data-qm-select]");
            const command = select?.value || "";
            if (!command) {
                showMessage("请先在下拉框选择要添加的命令", 2400, "info");
                return;
            }
            const info = listPluginCommands(plugin).find(c => c.langKey === command);
            void addQuickMenuCommand(plugin, menuId, command, info?.name || command, "▸").then((ok) => {
                if (ok) renderQuickMenus();
            });
            return;
        }
        if (action === "add-separator") {
            void addQuickMenuSeparator(plugin, menuId).then((ok) => {
                if (ok) renderQuickMenus();
            });
            return;
        }
        if (!Number.isFinite(index)) return;
        if (action === "up" || action === "down") {
            const delta: -1 | 1 = action === "up" ? -1 : 1;
            void moveQuickMenuEntry(plugin, menuId, index, delta).then((ok) => {
                if (ok) renderQuickMenus();
            });
            return;
        }
        if (action === "remove-entry") {
            void removeQuickMenuEntry(plugin, menuId, index).then((ok) => {
                if (ok) renderQuickMenus();
            });
        }
    });

    root.querySelector("#syfe-dock-add-menu")?.addEventListener("click", () => {
        void addQuickMenu(plugin).then((menu) => {
            renderQuickMenus();
            const card = qmList.querySelector(`[data-menu-card="${CSS.escape(menu.id)}"]`);
            card?.scrollIntoView({block: "nearest"});
        });
    });
    root.querySelector("#syfe-dock-show-all")?.addEventListener("click", () => {
        void showAllDockItems(plugin).then(() => {
            renderItems();
            showMessage("已恢复全部停靠栏图标", 2000, "info");
        });
    });
    root.querySelector("#syfe-dock-diagnostics")?.addEventListener("click", () => {
        void copyRibbonDiagnostics(plugin);
    });
    renderItems();
    renderQuickMenus();
}