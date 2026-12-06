// 顶栏插件图标整理(Commander 的 UI 整理能力最小版)。
//
// 只处理 #toolbar 下 id 以 plugin_ 开头的插件按钮:隐藏 / 恢复。
// 不移动思源内置按钮、不碰窗口控制/状态栏条目。
// 隐藏按 plugin id 持久化,插件卸载时恢复。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "topbar-organizer.json";
const HIDDEN_CLASS = "syfe-topbar-hidden";
let hidden = new Set<string>();
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let disposed = false;

export interface TopbarItemInfo {
    key: string;
    label: string;
    hidden: boolean;
}

const KNOWN_LABELS: Record<string, string> = {
    "plugin_siyuan-virtual-tree_0": "习惯与目标",
    "plugin_siyuan-virtual-tree_1": "扩展市场",
    "plugin_siyuan-virtual-tree_2": "消息中心",
    "plugin_siyuan-virtual-tree_3": "OneDrive 同步",
};

function toolbarRoot(): HTMLElement | null {
    return document.querySelector("#toolbar");
}

function isPluginItem(el: Element | null): boolean {
    return el instanceof HTMLElement
        && !!el.id
        && el.id.startsWith("plugin_")
        && el.classList.contains("toolbar__item");
}

function pluginItems(): HTMLElement[] {
    const root = toolbarRoot();
    if (!root) return [];
    return Array.from(root.children).filter((el): el is HTMLElement => isPluginItem(el));
}

function keyOf(el: HTMLElement): string {
    return el.id.trim();
}

function labelOf(el: HTMLElement): string {
    const key = keyOf(el);
    if (KNOWN_LABELS[key]) return KNOWN_LABELS[key];
    const raw = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (raw) {
        const box = document.createElement("div");
        box.innerHTML = raw;
        const first = (box.textContent || "").split(/\r?\n/)[0].trim();
        if (first) return first;
    }
    return key || "未命名";
}

/** 应用隐藏;重复调用安全。 */
export function applyTopbarVisibility(): void {
    if (disposed) return;
    for (const el of pluginItems()) {
        el.classList.toggle(HIDDEN_CLASS, hidden.has(keyOf(el)));
    }
}

function scheduleApply(): void {
    if (disposed || applyTimer !== undefined) return;
    applyTimer = window.setTimeout(() => {
        applyTimer = undefined;
        applyTopbarVisibility();
    }, 120);
}

function saveConfig(plugin: Plugin): void {
    void plugin.saveData(STORAGE_KEY, {version: 1, hidden: [...hidden]});
}

function update(plugin: Plugin): void {
    applyTopbarVisibility();
    saveConfig(plugin);
}

export function listTopbarItems(): TopbarItemInfo[] {
    return pluginItems().map(el => {
        const key = keyOf(el);
        return {
            key,
            label: labelOf(el),
            hidden: hidden.has(key),
        };
    });
}

export async function setTopbarItemHidden(plugin: Plugin, key: string, value: boolean): Promise<void> {
    if (!key) return;
    if (value) hidden.add(key);
    else hidden.delete(key);
    update(plugin);
}

export async function showAllTopbarItems(plugin: Plugin): Promise<void> {
    hidden.clear();
    update(plugin);
}

/** onLayoutReady 后调用:读配置、应用,并观察后加载的插件顶栏按钮。 */
export async function initTopbarOrganizer(plugin: Plugin): Promise<void> {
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
    applyTopbarVisibility();
    observer?.disconnect();
    observer = new MutationObserver(records => {
        for (const record of records) {
            for (const node of [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)]) {
                if (!(node instanceof HTMLElement)) continue;
                if (isPluginItem(node) || node.querySelector?.(".toolbar__item[id^='plugin_']")) {
                    scheduleApply();
                    return;
                }
            }
        }
    });
    observer.observe(document.body, {childList: true, subtree: true});
    // 布局恢复/其它插件注册顶栏图标可能晚于 onLayoutReady;补两次延迟应用。
    window.setTimeout(() => {
        if (!disposed) applyTopbarVisibility();
    }, 600);
    window.setTimeout(() => {
        if (!disposed) applyTopbarVisibility();
    }, 1800);
}

/** 插件卸载时移除隐藏类并停止观察。 */
export function disposeTopbarOrganizer(): void {
    disposed = true;
    if (applyTimer !== undefined) {
        window.clearTimeout(applyTimer);
        applyTimer = undefined;
    }
    observer?.disconnect();
    observer = null;
    document.querySelectorAll<HTMLElement>(`.${HIDDEN_CLASS}`).forEach(el => {
        el.classList.remove(HIDDEN_CLASS);
    });
}
