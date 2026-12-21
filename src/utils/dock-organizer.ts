// 停靠栏整理(ribbon-organizer 的最小版)。
//
// 只做「隐藏 / 恢复 / 调整顺序」:按 data-type 持久化,不改变思源自己的
// 停靠栏数据。停靠栏是全局 DOM,插件卸载/重载时会移除隐藏类并尽量恢复原生顺序,
// 避免把用户界面永久改坏。
import type {Plugin} from "siyuan";
import {listPluginCommands, runPluginCommand} from "./command-registry";
import {
    cloneQuickMenus,
    isQuickSeparator,
    normalizeQuickMenus,
    normalizeQuickMenuEntries,
    uniqueQuickMenuName,
    type DockQuickEntry,
    type DockQuickMenu,
} from "./dock-quick-menus";

const STORAGE_KEY = "dock-organizer.json";
let hidden = new Set<string>();
let orders: Record<string, string[]> = {};
let groups: Record<string, string> = {};
let quickMenus: DockQuickMenu[] = [];
let ribbonVisible = true;
let baselineOrders: Record<string, string[]> = {};
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let disposed = false;
let applying = false;
let activePlugin: Plugin | null = null;
let quickMenuPopup: HTMLElement | null = null;
let quickMenuPopupCleanup: (() => void) | null = null;

export interface DockItemInfo {
    type: string;
    label: string;
    hidden: boolean;
    group: string;
    pluginOwned: boolean;
    container: string;
    containerLabel: string;
    canUp: boolean;
    canDown: boolean;
}

function labelOf(el: HTMLElement): string {
    const raw = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (!raw) return el.dataset.type || "未命名";
    const box = document.createElement("div");
    box.innerHTML = raw;
    const first = (box.textContent || "").split(/\r?\n/)[0].trim();
    return first || el.dataset.type || "未命名";
}

function dockContainers(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".dock"));
}

function dockRoot(container: HTMLElement): HTMLElement {
    return container.querySelector<HTMLElement>(".dock__items") || container;
}

function dockItemsOf(container: HTMLElement): HTMLElement[] {
    const root = dockRoot(container);
    return Array.from(root.children).filter(
        (el): el is HTMLElement => el instanceof HTMLElement && el.matches(".dock__item[data-type]"),
    );
}

function containerKey(container: HTMLElement): string {
    return container.id || "dock";
}

function containerLabel(key: string): string {
    if (key === "dockLeft") return "左侧停靠栏";
    if (key === "dockRight") return "右侧停靠栏";
    return "停靠栏";
}

function captureOrders(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const container of dockContainers()) {
        out[containerKey(container)] = dockItemsOf(container)
            .map(el => (el.dataset.type || "").trim())
            .filter(Boolean);
    }
    return out;
}

/** 当前停靠栏条目(按容器、DOM 顺序)。 */
export function listDockItems(): DockItemInfo[] {
    const out: DockItemInfo[] = [];
    for (const container of dockContainers()) {
        const key = containerKey(container);
        const items = dockItemsOf(container);
        items.forEach((el, index) => {
            const type = (el.dataset.type || "").trim();
            if (!type) return;
            out.push({
                type,
                label: labelOf(el),
                hidden: hidden.has(type),
                group: groups[type] || "",
                pluginOwned: type.startsWith("siyuan-virtual-tree"),
                container: key,
                containerLabel: containerLabel(key),
                canUp: index > 0,
                canDown: index < items.length - 1,
            });
        });
    }
    return out;
}

function applyOrder(source: Record<string, string[]>): void {
    if (applying) return;
    applying = true;
    try {
        for (const container of dockContainers()) {
            const key = containerKey(container);
            const seq = source[key] || [];
            if (!seq.length) continue;
            const root = dockRoot(container);
            const current = dockItemsOf(container);
            if (current.length < 2) continue;
            const rank = new Map(seq.map((type, index) => [type, index]));
            const desired = current.slice().sort((a, b) => {
                const ai = rank.get(a.dataset.type || "");
                const bi = rank.get(b.dataset.type || "");
                if (ai === undefined && bi === undefined) return current.indexOf(a) - current.indexOf(b);
                if (ai === undefined) return 1;
                if (bi === undefined) return -1;
                return ai - bi;
            });
            desired.forEach((el, index) => {
                const ref = root.children[index] || null;
                if (ref !== el) root.insertBefore(el, ref);
            });
        }
    } finally {
        applying = false;
    }
}

/** 把持久化的顺序与隐藏状态应用到当前 DOM;重复调用安全。 */
export function applyDockVisibility(): void {
    if (disposed) return;
    document.body?.classList.toggle("syfe-dock-bars-hidden", !ribbonVisible);
    applyOrder(orders);
    for (const container of dockContainers()) {
        let prevGroup = "";
        let visibleIndex = 0;
        dockItemsOf(container).forEach(el => {
            const type = (el.dataset.type || "").trim();
            if (!type) return;
            const userHidden = hidden.has(type);
            el.classList.toggle("syfe-dock-hidden", userHidden);
            const isHidden = userHidden || el.classList.contains("fn__none");
            if (isHidden) {
                // 隐藏项不参与分组边界,否则组首被隐藏时下一条同组图标会丢掉分隔线。
                el.classList.remove("syfe-dock-group-start");
                return;
            }
            const group = (groups[type] || "").trim();
            el.classList.toggle("syfe-dock-group-start", !!group && visibleIndex > 0 && group !== prevGroup);
            prevGroup = group;
            visibleIndex++;
        });
    }
    renderQuickMenus();
}

function closeQuickMenuPopup(): void {
    try {
        quickMenuPopupCleanup?.();
    } catch {
        // 忽略
    }
    quickMenuPopupCleanup = null;
    quickMenuPopup?.remove();
    quickMenuPopup = null;
}

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function openQuickMenuPopup(menuId: string, anchor: HTMLElement): void {
    closeQuickMenuPopup();
    const menu = quickMenus.find(m => m.id === menuId);
    if (!menu || !activePlugin) return;
    const plugin = activePlugin;
    const popup = document.createElement("div");
    popup.className = "syfe-dock-quickmenu-popup";
    popup.dataset.menuId = menu.id;
    const commands = new Map(listPluginCommands(plugin).map(c => [c.langKey, c]));
    const entries = normalizeQuickMenuEntries(menu.entries);
    if (!entries.length) {
        const empty = document.createElement("div");
        empty.className = "syfe-dock-quickmenu-popup__empty";
        empty.textContent = "暂无命令，请在「停靠栏整理 → 快速菜单」里添加";
        popup.appendChild(empty);
    }
    for (const entry of entries) {
        if (isQuickSeparator(entry)) {
            const sep = document.createElement("div");
            sep.className = "syfe-dock-quickmenu-popup__sep";
            popup.appendChild(sep);
            continue;
        }
        const cmd = commands.get(entry.command);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "syfe-dock-quickmenu-popup__item";
        btn.dataset.command = entry.command;
        const label = entry.label || cmd?.name || entry.command;
        btn.title = cmd ? (cmd.hotkey ? `${cmd.name}（${cmd.hotkey}）` : cmd.name) : `命令不可用：${entry.command}`;
        if (!cmd) btn.disabled = true;
        btn.innerHTML = `<span class="syfe-dock-quickmenu-popup__icon">${escapeHTML(entry.icon || "▸")}</span><span class="syfe-dock-quickmenu-popup__label">${escapeHTML(label)}</span>`;
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!cmd) return;
            closeQuickMenuPopup();
            void runPluginCommand(plugin, entry.command).then((ok) => {
                if (!ok) console.warn(`[syfe-dock-quickmenu] 命令执行失败: ${entry.command}`);
            });
        });
        popup.appendChild(btn);
    }
    document.body.appendChild(popup);
    quickMenuPopup = popup;
    // 定位在按钮侧边；空间不足时自动翻面
    const rect = anchor.getBoundingClientRect();
    const pw = popup.offsetWidth || 220;
    const ph = popup.offsetHeight || 40;
    let left = rect.right + 8;
    if (left + pw > window.innerWidth - 8) left = Math.max(8, rect.left - pw - 8);
    const top = Math.max(8, Math.min(rect.top + rect.height / 2 - ph / 2, window.innerHeight - ph - 8));
    popup.style.left = `${Math.round(left)}px`;
    popup.style.top = `${Math.round(top)}px`;

    const onPointerDown = (e: PointerEvent) => {
        const target = e.target as Node | null;
        if (!target) return;
        if (popup.contains(target) || anchor.contains(target)) return;
        closeQuickMenuPopup();
    };
    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
            e.preventDefault();
            closeQuickMenuPopup();
            try {
                anchor.focus();
            } catch {
                // 忽略
            }
        }
    };
    const onResize = () => closeQuickMenuPopup();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    quickMenuPopupCleanup = () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("resize", onResize);
    };
}

function renderQuickMenus(): void {
    closeQuickMenuPopup();
    const existingHosts = Array.from(document.querySelectorAll<HTMLElement>(".syfe-dock-quickmenus"));
    if (!quickMenus.length) {
        existingHosts.forEach(host => host.remove());
        return;
    }
    for (const container of dockContainers()) {
        let host = existingHosts.find(el => el.parentElement === container) || null;
        if (!host) {
            host = document.createElement("div");
            host.className = "syfe-dock-quickmenus";
            container.appendChild(host);
        } else if (existingHosts.length && host.parentElement !== container) {
            host = null;
        }
        const targetHost = host || container.appendChild(Object.assign(document.createElement("div"), {className: "syfe-dock-quickmenus"}));
        targetHost.innerHTML = "";
        targetHost.dataset.container = containerKey(container);
        for (const menu of quickMenus) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "syfe-dock-quickmenu-btn";
            btn.dataset.menuId = menu.id;
            btn.title = menu.name;
            btn.setAttribute("aria-label", menu.name);
            btn.textContent = menu.icon || "⚡";
            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (quickMenuPopup?.dataset.menuId === menu.id) {
                    closeQuickMenuPopup();
                    return;
                }
                openQuickMenuPopup(menu.id, btn);
            });
            targetHost.appendChild(btn);
        }
    }
    // 移除已不存在容器上的旧按钮组
    document.querySelectorAll<HTMLElement>(".syfe-dock-quickmenus").forEach(el => {
        if (!dockContainers().includes(el.parentElement as HTMLElement)) el.remove();
    });
}

function scheduleApply(): void {
    if (disposed || applying || applyTimer !== undefined) return;
    applyTimer = window.setTimeout(() => {
        applyTimer = undefined;
        applyDockVisibility();
    }, 120);
}

function statePayload(): {version: number; hidden: string[]; orders: Record<string, string[]>; groups: Record<string, string>; quickMenus: DockQuickMenu[]; ribbonVisible: boolean} {
    return {version: 4, hidden: [...hidden], orders, groups, quickMenus: cloneQuickMenus(quickMenus), ribbonVisible};
}

function updateState(plugin: Plugin): void {
    applyDockVisibility();
    void plugin.saveData(STORAGE_KEY, statePayload());
}

export function isDockItemHidden(type: string): boolean {
    return hidden.has(type);
}

/** 停靠栏竖条（ribbon-organizer show/hide ribbon）当前是否显示 */
export function isDockBarVisible(): boolean {
    return ribbonVisible;
}

export async function setDockBarVisible(plugin: Plugin, visible: boolean): Promise<void> {
    ribbonVisible = visible;
    applyDockVisibility();
    await plugin.saveData(STORAGE_KEY, statePayload());
}

export async function toggleDockBarVisible(plugin: Plugin): Promise<boolean> {
    await setDockBarVisible(plugin, !ribbonVisible);
    return ribbonVisible;
}

export async function setDockItemHidden(plugin: Plugin, type: string, value: boolean): Promise<void> {
    if (!type) return;
    if (value) hidden.add(type);
    else hidden.delete(type);
    updateState(plugin);
}

export async function setDockItemGroup(plugin: Plugin, type: string, group: string): Promise<void> {
    if (!type) return;
    const clean = String(group || "").trim().slice(0, 32);
    if (clean) groups[type] = clean;
    else delete groups[type];
    updateState(plugin);
}

/** 在所在容器内上移/下移一个图标;返回是否发生了移动。 */
export async function moveDockItem(plugin: Plugin, type: string, delta: number): Promise<boolean> {
    if (!type || !delta) return false;
    const container = dockContainers().find(c => dockItemsOf(c).some(el => el.dataset.type === type));
    if (!container) return false;
    const items = dockItemsOf(container);
    const from = items.findIndex(el => el.dataset.type === type);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= items.length) return false;
    const seq = items.map(el => el.dataset.type || "").filter(Boolean);
    [seq[from], seq[to]] = [seq[to], seq[from]];
    orders = {...orders, [containerKey(container)]: seq};
    updateState(plugin);
    return true;
}

export async function showAllDockItems(plugin: Plugin): Promise<void> {
    hidden.clear();
    updateState(plugin);
}

/** onLayoutReady 后调用:读配置、应用、观察后加载的插件图标。 */
export async function initDockOrganizer(plugin: Plugin): Promise<void> {
    disposed = false;
    activePlugin = plugin;
    hidden = new Set<string>();
    orders = {};
    groups = {};
    quickMenus = [];
    ribbonVisible = true;
    baselineOrders = captureOrders();
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(src?.hidden)) {
            hidden = new Set(src.hidden.filter((x: any): x is string => typeof x === "string" && !!x.trim()));
        }
        if (src?.orders && typeof src.orders === "object") {
            for (const [key, value] of Object.entries(src.orders)) {
                if (Array.isArray(value)) {
                    orders[key] = value.filter((x: any): x is string => typeof x === "string" && !!x.trim());
                }
            }
        }
        if (src?.groups && typeof src.groups === "object") {
            for (const [key, value] of Object.entries(src.groups)) {
                if (typeof value === "string" && value.trim()) groups[key] = value.trim().slice(0, 32);
            }
        }
        quickMenus = normalizeQuickMenus(src?.quickMenus ?? src?.menus);
        ribbonVisible = src?.ribbonVisible !== false;
    } catch {
        // 读不到配置就当作没有隐藏项/自定义顺序
    }
    applyDockVisibility();
    if (observer) observer.disconnect();
    observer = new MutationObserver(records => {
        if (applying || disposed) return;
        for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
                if (!(node instanceof HTMLElement)) continue;
                if (node.matches(".dock, .dock__items, .dock__item[data-type]") ||
                    node.querySelector?.(".dock__item[data-type]")) {
                    scheduleApply();
                    return;
                }
            }
        }
    });
    observer.observe(document.body, {childList: true, subtree: true});
}

/** 插件卸载时恢复所有图标与顺序,避免把界面状态留在关闭的插件上。 */
export function disposeDockOrganizer(): void {
    disposed = true;
    if (applyTimer !== undefined) {
        window.clearTimeout(applyTimer);
        applyTimer = undefined;
    }
    observer?.disconnect();
    observer = null;
    closeQuickMenuPopup();
    document.body?.classList.remove("syfe-dock-bars-hidden");
    ribbonVisible = true;
    document.querySelectorAll<HTMLElement>(".syfe-dock-quickmenus").forEach(el => el.remove());
    if (Object.keys(baselineOrders).length) {
        applyOrder(baselineOrders);
    }
    for (const container of dockContainers()) {
        for (const el of dockItemsOf(container)) {
            el.classList.remove("syfe-dock-hidden", "syfe-dock-group-start");
        }
    }
    activePlugin = null;
}

// ===== 快速菜单（ribbon-organizer Quick menus 按功能并入） =====

export function listQuickMenus(): DockQuickMenu[] {
    return cloneQuickMenus(quickMenus);
}

function persistDockState(plugin: Plugin): void {
    applyDockVisibility();
    void plugin.saveData(STORAGE_KEY, statePayload());
}

export async function addQuickMenu(plugin: Plugin, name?: string, icon?: string): Promise<DockQuickMenu> {
    const taken = quickMenus.map(m => m.name);
    const finalName = uniqueQuickMenuName(String(name || "快捷菜单").trim().slice(0, 32) || "快捷菜单", taken);
    const menu: DockQuickMenu = {
        id: `qm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name: finalName,
        icon: String(icon || "⚡").trim().slice(0, 24) || "⚡",
        entries: [],
    };
    quickMenus = [...quickMenus, menu];
    persistDockState(plugin);
    return menu;
}

export async function updateQuickMenu(plugin: Plugin, id: string, patch: {name?: string; icon?: string}): Promise<boolean> {
    const menu = quickMenus.find(m => m.id === id);
    if (!menu) return false;
    if (typeof patch.name === "string" && patch.name.trim()) {
        const wanted = patch.name.trim().slice(0, 32);
        if (wanted !== menu.name) {
            menu.name = uniqueQuickMenuName(wanted, quickMenus.filter(m => m.id !== id).map(m => m.name));
        }
    }
    if (typeof patch.icon === "string" && patch.icon.trim()) menu.icon = patch.icon.trim().slice(0, 24);
    persistDockState(plugin);
    return true;
}

export async function deleteQuickMenu(plugin: Plugin, id: string): Promise<boolean> {
    const next = quickMenus.filter(m => m.id !== id);
    if (next.length === quickMenus.length) return false;
    quickMenus = next;
    persistDockState(plugin);
    return true;
}

export async function addQuickMenuCommand(plugin: Plugin, menuId: string, command: string, label: string, icon = ""): Promise<boolean> {
    const menu = quickMenus.find(m => m.id === menuId);
    if (!menu || !command.trim()) return false;
    menu.entries.push({kind: "command", command: command.trim(), label: (label || command).trim().slice(0, 80), icon: String(icon || "").slice(0, 24)});
    persistDockState(plugin);
    return true;
}

export async function addQuickMenuSeparator(plugin: Plugin, menuId: string): Promise<boolean> {
    const menu = quickMenus.find(m => m.id === menuId);
    if (!menu) return false;
    menu.entries.push({kind: "separator"});
    persistDockState(plugin);
    return true;
}

export async function updateQuickMenuEntry(plugin: Plugin, menuId: string, index: number, patch: {label?: string; icon?: string}): Promise<boolean> {
    const menu = quickMenus.find(m => m.id === menuId);
    const entry = menu?.entries[index];
    if (!menu || !entry || isQuickSeparator(entry)) return false;
    if (typeof patch.label === "string" && patch.label.trim()) entry.label = patch.label.trim().slice(0, 80);
    if (typeof patch.icon === "string") entry.icon = patch.icon.slice(0, 24);
    persistDockState(plugin);
    return true;
}

export async function removeQuickMenuEntry(plugin: Plugin, menuId: string, index: number): Promise<boolean> {
    const menu = quickMenus.find(m => m.id === menuId);
    if (!menu || index < 0 || index >= menu.entries.length) return false;
    menu.entries.splice(index, 1);
    persistDockState(plugin);
    return true;
}

export async function moveQuickMenuEntry(plugin: Plugin, menuId: string, index: number, delta: -1 | 1): Promise<boolean> {
    const menu = quickMenus.find(m => m.id === menuId);
    if (!menu) return false;
    const target = index + delta;
    if (index < 0 || index >= menu.entries.length || target < 0 || target >= menu.entries.length) return false;
    [menu.entries[index], menu.entries[target]] = [menu.entries[target], menu.entries[index]];
    persistDockState(plugin);
    return true;
}
