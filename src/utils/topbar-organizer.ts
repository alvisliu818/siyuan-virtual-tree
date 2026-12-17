// 顶栏按钮整理(Commander 的 UI 整理能力)。
//
// 处理 #toolbar 下所有带 id 的 .toolbar__item:思源内置按钮与插件按钮都可隐藏 / 恢复。
// 主菜单按钮(barMainMenu)始终保护,避免隐藏后无法进入设置恢复。
// 隐藏按按钮 id 持久化,插件卸载时恢复。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "topbar-organizer.json";
const HIDDEN_CLASS = "syfe-topbar-hidden";
const PROTECTED_KEYS = new Set(["barMainMenu"]);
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
    barMainMenu: "主菜单",
    barSync: "同步状态",
    barDailyNote: "日记",
    barRiffCard: "闪卡",
    barBack: "后退",
    barForward: "前进",
    barPlugins: "插件",
    barCommand: "命令面板",
    barSearch: "全局搜索",
    barZoom: "缩放",
    barMode: "外观模式",
    barMore: "更多",
};

function toolbarRoot(): HTMLElement | null {
    return document.querySelector("#toolbar");
}

function isToolbarItem(el: Element | null): boolean {
    return el instanceof HTMLElement
        && !!el.id
        && !PROTECTED_KEYS.has(el.id.trim())
        && el.classList.contains("toolbar__item");
}

function toolbarItems(): HTMLElement[] {
    const root = toolbarRoot();
    if (!root) return [];
    return Array.from(root.children).filter((el): el is HTMLElement => isToolbarItem(el));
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
    for (const el of toolbarItems()) {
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
    return toolbarItems()
        // 思源按上下文临时隐藏的按钮（fn__none）不列进设置；已被我们隐藏的仍列出以便恢复
        .filter(el => !el.classList.contains("fn__none") || hidden.has(keyOf(el)))
        .map(el => {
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
                if (isToolbarItem(node) || node.querySelector?.(".toolbar__item[id]")) {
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
