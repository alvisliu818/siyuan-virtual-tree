// 停靠栏整理(ribbon-organizer 的最小版)。
//
// 只做「隐藏 / 恢复 / 调整顺序」:按 data-type 持久化,不改变思源自己的
// 停靠栏数据。停靠栏是全局 DOM,插件卸载/重载时会移除隐藏类并尽量恢复原生顺序,
// 避免把用户界面永久改坏。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "dock-organizer.json";
let hidden = new Set<string>();
let orders: Record<string, string[]> = {};
let groups: Record<string, string> = {};
let baselineOrders: Record<string, string[]> = {};
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let disposed = false;
let applying = false;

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
}

function scheduleApply(): void {
    if (disposed || applying || applyTimer !== undefined) return;
    applyTimer = window.setTimeout(() => {
        applyTimer = undefined;
        applyDockVisibility();
    }, 120);
}

function statePayload(): {version: number; hidden: string[]; orders: Record<string, string[]>; groups: Record<string, string>} {
    return {version: 3, hidden: [...hidden], orders, groups};
}

function updateState(plugin: Plugin): void {
    applyDockVisibility();
    void plugin.saveData(STORAGE_KEY, statePayload());
}

export function isDockItemHidden(type: string): boolean {
    return hidden.has(type);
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
    hidden = new Set<string>();
    orders = {};
    groups = {};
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
    if (Object.keys(baselineOrders).length) {
        applyOrder(baselineOrders);
    }
    for (const container of dockContainers()) {
        for (const el of dockItemsOf(container)) {
            el.classList.remove("syfe-dock-hidden", "syfe-dock-group-start");
        }
    }
}
