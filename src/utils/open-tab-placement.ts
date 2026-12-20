// 新页签位置(open-tab-settings 的 new tab placement 最小版)
//
// 只调整本插件通过 openTab 打开的页签:末尾 / 开头 / 当前页签之后。
// 复用思源 TabPanel 的 children 数组与页签头/面板的 DOM 顺序,不修改页签内容。
import {openTab} from "siyuan";
import {getNewTabPlacement, type NewTabPlacement} from "./open-tab-settings";

let placementOverrideStack: NewTabPlacement[] = [];

/** 临时覆盖下一次（及其嵌套）openTabWithPlacement 的新页签位置，供修饰键点击行为使用。 */
export function withNewTabPlacementOverride<T>(placement: NewTabPlacement, fn: () => T): T {
    placementOverrideStack.push(placement);
    try {
        return fn();
    } finally {
        placementOverrideStack.pop();
    }
}

function effectivePlacement(): NewTabPlacement {
    return placementOverrideStack.length ? placementOverrideStack[placementOverrideStack.length - 1] : getNewTabPlacement();
}

function activeHead(): HTMLElement | null {
    return document.querySelector(".layout-tab-bar .item--focus");
}

/** 包装思源 openTab:打开后按设置放置新页签。 */
export function openTabWithPlacement(options: any): Promise<any> {
    const placement = effectivePlacement();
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
