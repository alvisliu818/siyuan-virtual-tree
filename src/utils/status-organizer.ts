// 状态栏整理(ribbon-organizer 的状态栏部分)。
//
// 只做「隐藏 / 恢复状态栏条目」:按 data-statusbar-entry 持久化,不移动顺序,
// 不改思源自己的状态栏数据。状态栏是全局 DOM,插件卸载/重载时移除隐藏类,
// 避免把用户界面永久改坏。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "status-organizer.json";
const KEY_ATTR = "data-statusbar-entry";
let hidden = new Set<string>();
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let disposed = false;

export interface StatusItemInfo {
    key: string;
    label: string;
    hidden: boolean;
}

const KNOWN_LABELS: Record<string, string> = {
    barDock: "隐藏停靠栏",
    message: "消息",
    backgroundTask: "后台任务",
    counter: "字数统计",
    statusHelp: "帮助",
};

function labelOf(el: HTMLElement): string {
    const raw = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (raw) {
        const box = document.createElement("div");
        box.innerHTML = raw;
        const first = (box.textContent || "").split(/\r?\n/)[0].trim();
        if (first) return first;
    }
    const key = (el.getAttribute(KEY_ATTR) || "").trim();
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    return (text && text !== key ? text : KNOWN_LABELS[key] || text || "未命名");
}

function statusItems(): HTMLElement[] {
    const root = document.querySelector("#status") || document.querySelector(".status");
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>(`[${KEY_ATTR}]`));
}

/** 当前状态栏条目(按 DOM 顺序去重 key)。 */
export function listStatusItems(): StatusItemInfo[] {
    const seen = new Set<string>();
    const out: StatusItemInfo[] = [];
    for (const el of statusItems()) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key || key === "spacer" || seen.has(key)) continue;
        seen.add(key);
        out.push({key, label: labelOf(el), hidden: hidden.has(key)});
    }
    return out;
}

/** 把持久化的隐藏状态应用到当前状态栏;重复调用安全。 */
export function applyStatusVisibility(): void {
    if (disposed) return;
    for (const el of statusItems()) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key) continue;
        el.classList.toggle("syfe-status-hidden", hidden.has(key));
    }
}

function scheduleApply(): void {
    if (disposed || applyTimer !== undefined) return;
    applyTimer = window.setTimeout(() => {
        applyTimer = undefined;
        applyStatusVisibility();
    }, 120);
}

function updateHidden(plugin: Plugin): void {
    applyStatusVisibility();
    void plugin.saveData(STORAGE_KEY, {version: 1, hidden: [...hidden]});
}

export async function setStatusItemHidden(plugin: Plugin, key: string, value: boolean): Promise<void> {
    if (!key) return;
    if (value) hidden.add(key);
    else hidden.delete(key);
    updateHidden(plugin);
}

export async function showAllStatusItems(plugin: Plugin): Promise<void> {
    hidden.clear();
    updateHidden(plugin);
}

/** onLayoutReady 后调用:读配置、应用、观察后加载的插件状态栏条目。 */
export async function initStatusOrganizer(plugin: Plugin): Promise<void> {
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
    applyStatusVisibility();
    if (observer) observer.disconnect();
    observer = new MutationObserver(records => {
        for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
                if (!(node instanceof HTMLElement)) continue;
                if (node.matches?.(`[${KEY_ATTR}]`) || node.querySelector?.(`[${KEY_ATTR}]`)) {
                    scheduleApply();
                    return;
                }
            }
        }
    });
    observer.observe(document.body, {childList: true, subtree: true});
}

/** 插件卸载时恢复所有条目,避免把界面状态留在关闭的插件上。 */
export function disposeStatusOrganizer(): void {
    disposed = true;
    if (applyTimer !== undefined) {
        window.clearTimeout(applyTimer);
        applyTimer = undefined;
    }
    observer?.disconnect();
    observer = null;
    document.querySelectorAll<HTMLElement>(".syfe-status-hidden").forEach(el => {
        el.classList.remove("syfe-status-hidden");
    });
}
