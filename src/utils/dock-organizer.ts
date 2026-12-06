// 停靠栏整理(ribbon-organizer 的最小版)。
//
// 只做「隐藏 / 恢复指定停靠栏图标」:按 data-type 持久化,不移动、不改顺序,
// 也不碰思源自己的显隐状态。停靠栏是全局 DOM,插件卸载/重载时会移除隐藏类,
// 避免把用户界面永久改坏。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "dock-organizer.json";
let hidden = new Set<string>();
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let disposed = false;

export interface DockItemInfo {
    type: string;
    label: string;
    hidden: boolean;
    pluginOwned: boolean;
}

function labelOf(el: HTMLElement): string {
    const raw = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (!raw) return el.dataset.type || "未命名";
    const box = document.createElement("div");
    box.innerHTML = raw;
    const first = (box.textContent || "").split(/\r?\n/)[0].trim();
    return first || el.dataset.type || "未命名";
}

function dockItems(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".dock__item[data-type]"));
}

/** 当前停靠栏条目(按 DOM 顺序去重 data-type)。 */
export function listDockItems(): DockItemInfo[] {
    const seen = new Set<string>();
    const out: DockItemInfo[] = [];
    for (const el of dockItems()) {
        const type = (el.dataset.type || "").trim();
        if (!type || seen.has(type)) continue;
        seen.add(type);
        out.push({
            type,
            label: labelOf(el),
            hidden: hidden.has(type),
            pluginOwned: type.startsWith("siyuan-virtual-tree"),
        });
    }
    return out;
}

/** 把持久化的隐藏状态应用到当前 DOM;重复调用安全。 */
export function applyDockVisibility(): void {
    if (disposed) return;
    for (const el of dockItems()) {
        const type = (el.dataset.type || "").trim();
        if (!type) continue;
        el.classList.toggle("syfe-dock-hidden", hidden.has(type));
    }
}

function scheduleApply(): void {
    if (disposed || applyTimer !== undefined) return;
    applyTimer = window.setTimeout(() => {
        applyTimer = undefined;
        applyDockVisibility();
    }, 120);
}

function updateHidden(plugin: Plugin): void {
    applyDockVisibility();
    void plugin.saveData(STORAGE_KEY, {version: 1, hidden: [...hidden]});
}

export function isDockItemHidden(type: string): boolean {
    return hidden.has(type);
}

export async function setDockItemHidden(plugin: Plugin, type: string, value: boolean): Promise<void> {
    if (!type) return;
    if (value) hidden.add(type);
    else hidden.delete(type);
    updateHidden(plugin);
}

export async function showAllDockItems(plugin: Plugin): Promise<void> {
    hidden.clear();
    updateHidden(plugin);
}

/** onLayoutReady 后调用:读配置、应用、观察后加载的插件图标。 */
export async function initDockOrganizer(plugin: Plugin): Promise<void> {
    disposed = false;
    hidden = new Set<string>();
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(src?.hidden)) {
            hidden = new Set(src.hidden.filter((x: any): x is string => typeof x === "string" && !!x.trim()));
        }
    } catch {
        // 读不到配置就当作没有隐藏项
    }
    applyDockVisibility();
    if (observer) observer.disconnect();
    observer = new MutationObserver(records => {
        for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
                if (!(node instanceof HTMLElement)) continue;
                if (node.matches(".dock__item[data-type]") || node.querySelector?.(".dock__item[data-type]")) {
                    scheduleApply();
                    return;
                }
            }
        }
    });
    observer.observe(document.body, {childList: true, subtree: true});
}

/** 插件卸载时恢复所有图标,避免把界面状态留在关闭的插件上。 */
export function disposeDockOrganizer(): void {
    disposed = true;
    if (applyTimer !== undefined) {
        window.clearTimeout(applyTimer);
        applyTimer = undefined;
    }
    observer?.disconnect();
    observer = null;
    document.querySelectorAll<HTMLElement>(".dock__item.syfe-dock-hidden").forEach(el => {
        el.classList.remove("syfe-dock-hidden");
    });
}
