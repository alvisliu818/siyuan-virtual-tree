// 状态栏整理(ribbon-organizer 的状态栏部分)。
//
// 隐藏 / 恢复 + 左右两侧分别排序:按 data-statusbar-entry 持久化,不移动
// spacer,不改思源自己的状态栏数据。状态栏是全局 DOM,插件卸载/重载时移除
// 隐藏类并尽量还原进入时的顺序,避免把用户界面永久改坏。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "status-organizer.json";
const KEY_ATTR = "data-statusbar-entry";
let hidden = new Set<string>();
let orders: Record<StatusSide, string[]> = {left: [], right: []};
let baselineOrders: Record<StatusSide, string[]> = {left: [], right: []};
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let disposed = false;

export type StatusSide = "left" | "right";

export interface StatusItemInfo {
    key: string;
    label: string;
    hidden: boolean;
    side: StatusSide;
    sideLabel: string;
    canUp: boolean;
    canDown: boolean;
}

const KNOWN_LABELS: Record<string, string> = {
    barDock: "隐藏停靠栏",
    message: "消息",
    backgroundTask: "后台任务",
    counter: "字数统计",
    statusHelp: "帮助",
    syfeLanSync: "局域网同步",
    syfeRuntime: "运行情况",
};

const SIDE_LABEL: Record<StatusSide, string> = {left: "左侧", right: "右侧"};

function labelOf(el: HTMLElement): string {
    const key = (el.getAttribute(KEY_ATTR) || "").trim();
    if (KNOWN_LABELS[key]) return KNOWN_LABELS[key];
    const raw = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (raw) {
        const box = document.createElement("div");
        box.innerHTML = raw;
        const first = (box.textContent || "").split(/\r?\n/)[0].trim();
        if (first) return first;
    }
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    return (text && text !== key ? text : "未命名");
}

function statusRoot(): HTMLElement | null {
    return document.querySelector("#status") || document.querySelector(".status");
}

function spacerEl(): HTMLElement | null {
    return statusRoot()?.querySelector<HTMLElement>(`[${KEY_ATTR}="spacer"]`) || null;
}

function statusItems(): HTMLElement[] {
    const root = statusRoot();
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>(`[${KEY_ATTR}]`))
        .filter(el => (el.getAttribute(KEY_ATTR) || "").trim() !== "spacer");
}

export function listStatusItems(): StatusItemInfo[] {
    const out: StatusItemInfo[] = [];
    const seen = new Set<string>();
    for (const el of statusItems()) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const side = sideOf(el);
        const same = keysOf(side);
        const index = same.indexOf(key);
        out.push({
            key,
            label: labelOf(el),
            hidden: hidden.has(key),
            side,
            sideLabel: SIDE_LABEL[side],
            canUp: index > 0,
            canDown: index >= 0 && index < same.length - 1,
        });
    }
    return out;
}

function sideOf(el: HTMLElement): StatusSide {
    const spacer = spacerEl();
    if (!spacer) return "left";
    return (spacer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) ? "right" : "left";
}

function entriesOf(side: StatusSide): HTMLElement[] {
    return statusItems().filter(el => sideOf(el) === side);
}

function keysOf(side: StatusSide): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const el of entriesOf(side)) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

function applyOrders(map: Record<StatusSide, string[]> = orders): void {
    const root = statusRoot();
    const spacer = spacerEl();
    if (!root) return;
    for (const side of ["left", "right"] as StatusSide[]) {
        const current = keysOf(side);
        const desired: string[] = [];
        const seen = new Set<string>();
        for (const key of map[side] || []) {
            if (!current.includes(key) || seen.has(key)) continue;
            seen.add(key);
            desired.push(key);
        }
        for (const key of current) {
            if (!seen.has(key)) desired.push(key);
        }
        if (current.join("\u0000") === desired.join("\u0000")) continue;
        const byKey = new Map<string, HTMLElement>();
        for (const el of entriesOf(side)) {
            const key = (el.getAttribute(KEY_ATTR) || "").trim();
            if (key && !byKey.has(key)) byKey.set(key, el);
        }
        if (side === "left" && spacer) {
            for (const key of desired) {
                const el = byKey.get(key);
                if (el) root.insertBefore(el, spacer);
            }
        } else {
            for (const key of desired) {
                const el = byKey.get(key);
                if (el) root.appendChild(el);
            }
        }
    }
}

/** 把持久化的隐藏状态与顺序应用到当前状态栏;重复调用安全。 */
export function applyStatusVisibility(): void {
    if (disposed) return;
    applyOrders();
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

function saveConfig(plugin: Plugin): void {
    void plugin.saveData(STORAGE_KEY, {version: 2, hidden: [...hidden], orders});
}

function updateHidden(plugin: Plugin): void {
    applyStatusVisibility();
    saveConfig(plugin);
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

/** 在当前侧内上移/下移一个条目,并持久化顺序。 */
export async function moveStatusItem(plugin: Plugin, key: string, delta: -1 | 1): Promise<void> {
    if (!key) return;
    const el = statusItems().find(item => (item.getAttribute(KEY_ATTR) || "").trim() === key);
    if (!el) return;
    const side = sideOf(el);
    const current = keysOf(side);
    const index = current.indexOf(key);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= current.length) return;
    const next = [...current];
    [next[index], next[target]] = [next[target], next[index]];
    orders = {...orders, [side]: next};
    applyStatusVisibility();
    saveConfig(plugin);
}

/** onLayoutReady 后调用:读配置、应用、观察后加载的插件状态栏条目。 */
export async function initStatusOrganizer(plugin: Plugin): Promise<void> {
    disposed = false;
    hidden = new Set<string>();
    orders = {left: [], right: []};
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(src?.hidden)) {
            hidden = new Set(src.hidden.filter((x: any): x is string => typeof x === "string" && !!x.trim()));
        }
        for (const side of ["left", "right"] as StatusSide[]) {
            const list = src?.orders?.[side];
            if (Array.isArray(list)) {
                orders[side] = list.filter((x: any): x is string => typeof x === "string" && !!x.trim());
            }
        }
    } catch {
        // 读不到配置就当作没有隐藏项/顺序
    }
    baselineOrders = {left: keysOf("left"), right: keysOf("right")};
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

/** 插件卸载时恢复隐藏项与进入时的顺序。 */
export function disposeStatusOrganizer(): void {
    disposed = true;
    if (applyTimer !== undefined) {
        window.clearTimeout(applyTimer);
        applyTimer = undefined;
    }
    observer?.disconnect();
    observer = null;
    applyOrders(baselineOrders);
    document.querySelectorAll<HTMLElement>(".syfe-status-hidden").forEach(el => {
        el.classList.remove("syfe-status-hidden");
    });
}
