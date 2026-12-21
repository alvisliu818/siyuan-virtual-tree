// 新页签位置(open-tab-settings 的 new tab placement 最小版)
//
// 只调整本插件通过 openTab 打开的页签:末尾 / 开头 / 当前页签之后。
// 复用思源 TabPanel 的 children 数组与页签头/面板的 DOM 顺序,不修改页签内容。
import {openTab} from "siyuan";
import {
    getNewTabPlacement,
    getNewTabTabGroupPlacement,
    type NewTabPlacement,
    type NewTabTabGroupPlacement,
} from "./open-tab-settings";

let placementOverrideStack: NewTabPlacement[] = [];
let tabGroupPlacementOverrideStack: NewTabTabGroupPlacement[] = [];

/** 临时覆盖下一次（及其嵌套）openTabWithPlacement 的新页签位置，供修饰键点击行为使用。 */
export function withNewTabPlacementOverride<T>(placement: NewTabPlacement, fn: () => T): T {
    placementOverrideStack.push(placement);
    try {
        return fn();
    } finally {
        placementOverrideStack.pop();
    }
}

/** 临时覆盖下一次（及其嵌套）打开所属的分屏标签组，供修饰键「另一标签组」使用。 */
export function withNewTabTabGroupPlacementOverride<T>(placement: NewTabTabGroupPlacement, fn: () => T): T {
    tabGroupPlacementOverrideStack.push(placement);
    try {
        return fn();
    } finally {
        tabGroupPlacementOverrideStack.pop();
    }
}

function effectivePlacement(): NewTabPlacement {
    return placementOverrideStack.length ? placementOverrideStack[placementOverrideStack.length - 1] : getNewTabPlacement();
}

function effectiveTabGroupPlacement(): NewTabTabGroupPlacement {
    return tabGroupPlacementOverrideStack.length
        ? tabGroupPlacementOverrideStack[tabGroupPlacementOverrideStack.length - 1]
        : getNewTabTabGroupPlacement();
}

function activeHead(): HTMLElement | null {
    const active = document.querySelector(".layout__wnd--active");
    const scoped = active?.querySelector(".layout-tab-bar .item--focus") as HTMLElement | null;
    if (scoped) return scoped;
    return document.querySelector(".layout-tab-bar .item--focus") as HTMLElement | null;
}

function collectCenterWnds(): HTMLElement[] {
    const scope = document.querySelector(".layout__center") || document;
    return Array.from(scope.querySelectorAll<HTMLElement>('[data-type="wnd"]'))
        .filter((el) => !el.parentElement?.closest('[data-type="wnd"]'));
}

function activeWndElement(): HTMLElement | null {
    const active = document.querySelector(".layout__wnd--active") as HTMLElement | null;
    if (active) {
        // 思源 Wnd 模型 element 是外层包裹 div；layout__wnd--active 可能挂在
        // 内层 data-type="wnd" 上，也可能直接就是内层节点。
        if (active.matches('[data-type="wnd"]')) return active;
        const inner = active.querySelector(":scope > [data-type='wnd']") as HTMLElement | null;
        if (inner) return inner;
    }
    const wnds = collectCenterWnds();
    return wnds[0] || null;
}

function pickTargetWnd(mode: NewTabTabGroupPlacement): HTMLElement | null {
    if (mode === "same") return null;
    const wnds = collectCenterWnds();
    if (wnds.length < 2) return null;
    const active = activeWndElement();
    if (mode === "first") return wnds[0] !== active ? wnds[0] : null;
    if (mode === "last") return wnds[wnds.length - 1] !== active ? wnds[wnds.length - 1] : null;
    if (mode === "opposite") {
        const other = [...wnds].reverse().find((wnd) => wnd !== active);
        return other || null;
    }
    return null;
}

function firstTabHeadInWnd(wnd: HTMLElement): HTMLElement | null {
    return wnd.querySelector<HTMLElement>(".layout-tab-bar .item")
        || wnd.querySelector<HTMLElement>(".layout-tab-bar .item--focus");
}

/** 包装思源 openTab:打开后按设置放置新页签（可先切到目标分屏标签组）。 */
export function openTabWithPlacement(options: any): Promise<any> {
    const placement = effectivePlacement();
    const targetMode = effectiveTabGroupPlacement();
    const targetWnd = pickTargetWnd(targetMode);
    const targetHead = targetWnd ? firstTabHeadInWnd(targetWnd) : null;

    const openInCurrentContext = (): Promise<any> => {
        const prevHead = placement === "afterCurrent" ? activeHead() : null;
        const result: any = openTab(options);
        // 移动端 openTab 可能是空实现并返回 undefined,不能直接 .then。
        if (!result || typeof result.then !== "function") {
            return Promise.resolve(result);
        }
        return result.then((tab: any) => {
            placeNewTab(tab, prevHead, placement);
            return tab;
        });
    };

    if (!targetHead || !targetWnd) return openInCurrentContext();

    // 思源 openTab 始终落在当前活动 Wnd；先点目标标签组的页签使其成为活动组，
    // 再等一帧让 Wnd 的 active 状态/焦点完成切换。
    const beforeHead = activeHead();
    try {
        targetHead.click();
    } catch {
        return openInCurrentContext();
    }
    return new Promise<void>((resolve) => {
        window.setTimeout(resolve, 16);
    }).then(() => {
        if (!targetWnd.isConnected) {
            if (beforeHead?.isConnected) beforeHead.click();
            return openInCurrentContext();
        }
        return openInCurrentContext().catch((err: unknown) => {
            if (beforeHead?.isConnected) beforeHead.click();
            throw err;
        });
    });
}

/** 把一个刚打开的页签移动到设置位置;失败时保持思源默认的末尾位置。 */
export function placeNewTab(tab: any, prevHead: HTMLElement | null, placementOverride?: NewTabPlacement): void {
    const placement = placementOverride ?? getNewTabPlacement();

    // openTab 可能返回 SiYuan 的 Tab(headElement 在自身),也可能返回插件自定义
    // Tab 实例(headElement 在 .parent)。两种层级都归一化到 TabPanel.children 里的项。
    let item: any = null;
    let panel: any = null;
    if (tab?.headElement && Array.isArray(tab?.parent?.children) && tab.parent.children.includes(tab)) {
        item = tab;
        panel = tab.parent;
    } else if (tab?.parent?.headElement && Array.isArray(tab?.parent?.parent?.children) && tab.parent.parent.children.includes(tab.parent)) {
        item = tab.parent;
        panel = tab.parent.parent;
    }
    if (!item || !panel) return;
    const children: any[] = panel.children;
    if (!Array.isArray(children)) return;
    const current = children.indexOf(item);
    if (current < 0) return;
    if (placement === "start" && current === 0) return;
    if (placement === "end" && current === children.length - 1) return;

    let refTab: any = null;
    if (placement === "start") {
        refTab = children[0];
    } else if (placement === "afterCurrent") {
        const prev = prevHead ? children.find((c: any) => c?.headElement === prevHead) : null;
        if (!prev || prev === item) return;
        const prevIndex = children.indexOf(prev);
        if (prevIndex < 0 || current === prevIndex + 1) return;
        refTab = children[prevIndex + 1] || null;
    } else if (placement === "afterPinned") {
        let lastPinned = -1;
        for (let i = 0; i < children.length; i++) {
            if (children[i]?.headElement?.classList?.contains("item--pin")) lastPinned = i;
        }
        const target = lastPinned < 0 ? 0 : lastPinned + 1;
        if (current === target) return;
        refTab = children[target] || null;
    }
    if (refTab === item) return;

    const head = item.headElement as HTMLElement | undefined;
    const panelEl = item.panelElement as HTMLElement | undefined;
    const headContainer = head?.parentElement;
    const panelContainer = panelEl?.parentElement;
    if (!head || !panelEl || !headContainer || !panelContainer) return;

    const refHead = refTab?.headElement as HTMLElement | undefined;
    const refPanel = refTab?.panelElement as HTMLElement | undefined;
    try {
        if (refHead && refHead !== head) headContainer.insertBefore(head, refHead);
        else if (!refHead) headContainer.appendChild(head);
        if (refPanel && refPanel !== panelEl) panelContainer.insertBefore(panelEl, refPanel);
        else if (!refPanel) panelContainer.appendChild(panelEl);
    } catch {
        return;
    }

    const from = children.indexOf(item);
    if (from < 0) return;
    children.splice(from, 1);
    const at = refTab ? children.indexOf(refTab) : children.length;
    children.splice(at < 0 ? children.length : at, 0, item);
}
