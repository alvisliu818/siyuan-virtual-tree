// 页签打开设置(open-tab-settings 的最小版)
// alwaysNewTab:打开文件不再聚焦已有同路径页签,而是新建。
// previewTabs:文件树单击先开预览页签(标题斜体),再点另一个文件时替换;
// 双击或与页签交互后常驻。Markdown/代码/图片/音视频/PDF/Office/Notebook 都适用。
// newTabPlacement:新页签放在末尾 / 开头 / 当前页签之后 / 固定页签之后。
// tabMaxWidth:标签页按标题内容自适应宽度，只设最大宽度（默认 320px，0 = 不限）。
// 标签栏溢出时滚轮横向滚动。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "open-tab.json";
export type NewTabPlacement = "end" | "start" | "afterCurrent" | "afterPinned";
export type ModClickBehavior = "default" | "newTab" | "splitRight";
const DEFAULT_TAB_MAX_WIDTH = 320;
const MAX_TAB_MAX_WIDTH = 2000;

let alwaysNewTab = false;
let previewTabs = false;
let newTabPlacement: NewTabPlacement = "end";
let modClickBehavior: ModClickBehavior = "default";
let modClickBackground = false;
let tabMaxWidth = DEFAULT_TAB_MAX_WIDTH;
let wheelHandler: ((e: WheelEvent) => void) | null = null;

function clampTabMaxWidth(value: unknown): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_TAB_MAX_WIDTH, Math.max(1, n));
}

export function isAlwaysNewTab(): boolean {
    return alwaysNewTab;
}

export function isPreviewTabs(): boolean {
    return previewTabs;
}

export function getNewTabPlacement(): NewTabPlacement {
    return newTabPlacement;
}

export function getModClickBehavior(): ModClickBehavior {
    return modClickBehavior;
}

export function isModClickBackground(): boolean {
    return modClickBackground;
}

export function getTabMaxWidth(): number {
    return tabMaxWidth;
}

interface OpenTabState {
    alwaysNewTab: boolean;
    previewTabs: boolean;
    newTabPlacement: NewTabPlacement;
    modClickBehavior: ModClickBehavior;
    modClickBackground: boolean;
    tabMaxWidth: number;
}

async function saveState(plugin: Plugin, patch: Partial<OpenTabState>): Promise<void> {
    const next: OpenTabState = {
        alwaysNewTab,
        previewTabs,
        newTabPlacement,
        modClickBehavior,
        modClickBackground,
        tabMaxWidth,
        ...patch,
    };
    await plugin.saveData(STORAGE_KEY, {version: 6, ...next});
    alwaysNewTab = next.alwaysNewTab;
    previewTabs = next.previewTabs;
    newTabPlacement = next.newTabPlacement;
    modClickBehavior = next.modClickBehavior;
    modClickBackground = next.modClickBackground;
    tabMaxWidth = next.tabMaxWidth;
}

/** 标签页最大宽度应用:body class + CSS 变量(styles 按变量渲染)。 */
export function applyTabWidth(value = tabMaxWidth): void {
    const max = clampTabMaxWidth(value);
    document.body.classList.add("syfe-tab-max-width-on");
    if (max > 0) document.body.style.setProperty("--syfe-tab-max-width", `${max}px`);
    else document.body.style.removeProperty("--syfe-tab-max-width");
}

/** 标签溢出滚轮横滚：垂直滚轮在可横向滚动的标签栏上直接转成 scrollLeft。 */
function installTabWheelScroll(): void {
    if (wheelHandler) document.removeEventListener("wheel", wheelHandler, true);
    wheelHandler = (e: WheelEvent) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const target = e.target as HTMLElement | null;
        const bar = target?.closest?.(".layout-tab-bar") as HTMLElement | null;
        if (!bar || bar.scrollWidth <= bar.clientWidth + 1) return;
        const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (!delta) return;
        const before = bar.scrollLeft;
        bar.scrollLeft = before + delta;
        if (bar.scrollLeft !== before) e.preventDefault();
    };
    document.addEventListener("wheel", wheelHandler, {passive: false, capture: true});
}

export async function initOpenTabSettings(plugin: Plugin): Promise<void> {
    alwaysNewTab = false;
    previewTabs = false;
    newTabPlacement = "end";
    modClickBehavior = "default";
    modClickBackground = false;
    tabMaxWidth = DEFAULT_TAB_MAX_WIDTH;
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        alwaysNewTab = src?.alwaysNewTab === true;
        previewTabs = src?.previewTabs === true;
        if (src?.newTabPlacement === "start" || src?.newTabPlacement === "afterCurrent" || src?.newTabPlacement === "afterPinned") {
            newTabPlacement = src.newTabPlacement;
        }
        if (src?.modClickBehavior === "newTab" || src?.modClickBehavior === "splitRight") {
            modClickBehavior = src.modClickBehavior;
        }
        modClickBackground = src?.modClickBackground === true;
        if (src && typeof src === "object" && "tabMaxWidth" in src) {
            tabMaxWidth = clampTabMaxWidth(src.tabMaxWidth);
        }
    } catch {
        alwaysNewTab = false;
        previewTabs = false;
        newTabPlacement = "end";
        modClickBehavior = "default";
        modClickBackground = false;
        tabMaxWidth = DEFAULT_TAB_MAX_WIDTH;
    }
    installTabWheelScroll();
    applyTabWidth();
}

export function disposeOpenTabLayout(): void {
    if (wheelHandler) {
        document.removeEventListener("wheel", wheelHandler, true);
        wheelHandler = null;
    }
    document.body.classList.remove("syfe-tab-max-width-on");
    document.body.style.removeProperty("--syfe-tab-max-width");
}

export async function setAlwaysNewTab(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {alwaysNewTab: value});
}

export async function setPreviewTabs(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {previewTabs: value});
}

export async function setNewTabPlacement(plugin: Plugin, value: NewTabPlacement): Promise<void> {
    await saveState(plugin, {newTabPlacement: value});
}

export async function setModClickBehavior(plugin: Plugin, value: ModClickBehavior): Promise<void> {
    await saveState(plugin, {modClickBehavior: value});
}

export async function setModClickBackground(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {modClickBackground: value});
}

export async function setTabMaxWidth(plugin: Plugin, value: number): Promise<void> {
    await saveState(plugin, {tabMaxWidth: clampTabMaxWidth(value)});
    applyTabWidth();
}