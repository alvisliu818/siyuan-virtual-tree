// 页签打开设置(open-tab-settings 的思源功能版)
// alwaysNewTab:打开文件默认新建页签。
// preventDuplicateTabs:已有同路径页签时直接切换过去，而不是重复打开（默认开启）。
// deduplicateAcrossTabGroups:去重时跨分屏/标签组查找已有页签（默认开启）。
// previewTabs:文件树单击先开预览页签(标题斜体),再点另一个文件时替换;
// 双击或与页签交互后常驻。Markdown/代码/图片/音视频/PDF/Office/Notebook 都适用。
// newTabPlacement:新页签放在末尾 / 开头 / 当前页签之后 / 固定页签之后。
// newTabTabGroupPlacement:新页签放到哪个分屏标签组（当前组 / 另一标签组 / 第一个 / 最后一个）。
// modClickBehavior:Ctrl/Cmd/中键点击行为（默认 / 新页签 / 右侧分栏 / 当前页签 / 另一标签组 / 允许重复 / 普通页签 / 新页签位置覆盖）。
// focusNewTabs:Mod 点击打开的新页签立即聚焦（等价于关闭 modClickBackground 的旧开关）。
// reuseUnmodifiedTab:同一页签打开新文件时，只有当前页签没有未保存修改才复用；有修改则新开页签保护内容。
// tabMaxWidth:标签页按标题内容自适应宽度，只设最大宽度（默认 320px，0 = 不限）。
// tabWheelScroll:标签栏溢出时滚轮横向滚动（默认开启）。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "open-tab.json";
const DISABLED_ON_DEVICE_KEY = "open-tab-settings:disabled-on-device";
export type NewTabPlacement = "end" | "start" | "afterCurrent" | "afterPinned";
export type NewTabTabGroupPlacement = "same" | "opposite" | "first" | "last";
export type ModClickBehavior = "default" | "newTab" | "splitRight" | "currentTab" | "opposite" | "allowDuplicate" | "noPreview" | "placeAfterActive" | "placeAtEnd" | "placeAtBeginning";
const DEFAULT_TAB_MAX_WIDTH = 320;
const MAX_TAB_MAX_WIDTH = 2000;

let disabledOnDevice = false;
let alwaysNewTab = false;
let previewTabs = false;
let preventDuplicateTabs = true;
let deduplicateAcrossTabGroups = true;
let reuseUnmodifiedTab = false;
let newTabPlacement: NewTabPlacement = "end";
let newTabTabGroupPlacement: NewTabTabGroupPlacement = "same";
let modClickBehavior: ModClickBehavior = "default";
let modClickBackground = false;
let tabMaxWidth = DEFAULT_TAB_MAX_WIDTH;
let tabWheelScroll = true;
let wheelHandler: ((e: WheelEvent) => void) | null = null;

function clampTabMaxWidth(value: unknown): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_TAB_MAX_WIDTH, Math.max(1, n));
}

function isModClickBehavior(value: unknown): value is ModClickBehavior {
    return value === "default" || value === "newTab" || value === "splitRight" || value === "currentTab"
        || value === "opposite" || value === "allowDuplicate" || value === "noPreview"
        || value === "placeAfterActive" || value === "placeAtEnd" || value === "placeAtBeginning";
}

function isNewTabTabGroupPlacement(value: unknown): value is NewTabTabGroupPlacement {
    return value === "same" || value === "opposite" || value === "first" || value === "last";
}

/** 本机停用时保留已保存配置，但所有页签打开增强退回宿主默认行为。 */
export function isOpenTabDisabledOnDevice(): boolean {
    return disabledOnDevice;
}

function readDisabledOnDevice(): boolean {
    try {
        return window.localStorage.getItem(DISABLED_ON_DEVICE_KEY) === "1";
    } catch {
        return false;
    }
}

/** 本机停用开关：与上游 open-tab-settings 的 disableOnDevice 一致，只写设备本地 localStorage。 */
export function setOpenTabDisabledOnDevice(value: boolean): void {
    disabledOnDevice = value === true;
    try {
        if (disabledOnDevice) window.localStorage.setItem(DISABLED_ON_DEVICE_KEY, "1");
        else window.localStorage.removeItem(DISABLED_ON_DEVICE_KEY);
    } catch {
        // 隐私模式/容量不足时不阻断
    }
    applyTabWidth();
}

export function isAlwaysNewTab(): boolean {
    return !disabledOnDevice && alwaysNewTab;
}

export function isPreviewTabs(): boolean {
    return !disabledOnDevice && previewTabs;
}

export function isPreventDuplicateTabs(): boolean {
    return !disabledOnDevice && preventDuplicateTabs;
}

export function isDeduplicateAcrossTabGroups(): boolean {
    return !disabledOnDevice && deduplicateAcrossTabGroups;
}

export function getNewTabPlacement(): NewTabPlacement {
    return disabledOnDevice ? "end" : newTabPlacement;
}

export function getNewTabTabGroupPlacement(): NewTabTabGroupPlacement {
    return disabledOnDevice ? "same" : newTabTabGroupPlacement;
}

/** 上游 open-tab-settings focusNewTabs 的等价读取（由 modClickBackground 取反得到）。 */
export function isFocusNewTabs(): boolean {
    return !disabledOnDevice && !modClickBackground;
}

export function isReuseUnmodifiedTab(): boolean {
    return !disabledOnDevice && reuseUnmodifiedTab;
}

export function isTabWheelScroll(): boolean {
    return !disabledOnDevice && tabWheelScroll;
}

export function getModClickBehavior(): ModClickBehavior {
    return disabledOnDevice ? "default" : modClickBehavior;
}

export function isModClickBackground(): boolean {
    return !disabledOnDevice && modClickBackground;
}

export function getTabMaxWidth(): number {
    return disabledOnDevice ? 0 : tabMaxWidth;
}

export interface OpenTabState {
    alwaysNewTab: boolean;
    previewTabs: boolean;
    preventDuplicateTabs: boolean;
    deduplicateAcrossTabGroups: boolean;
    reuseUnmodifiedTab: boolean;
    newTabPlacement: NewTabPlacement;
    newTabTabGroupPlacement: NewTabTabGroupPlacement;
    modClickBehavior: ModClickBehavior;
    modClickBackground: boolean;
    focusNewTabs: boolean;
    tabMaxWidth: number;
    tabWheelScroll: boolean;
}

/** 设置界面展示用：本机停用时也返回磁盘上保存的原始配置，便于先改配置再重新启用。 */
export function getOpenTabStoredState(): OpenTabState {
    return {
        alwaysNewTab,
        previewTabs,
        preventDuplicateTabs,
        deduplicateAcrossTabGroups,
        reuseUnmodifiedTab,
        newTabPlacement,
        newTabTabGroupPlacement,
        modClickBehavior,
        modClickBackground,
        focusNewTabs: !modClickBackground,
        tabMaxWidth,
        tabWheelScroll,
    };
}

type OpenTabPatch = Partial<Omit<OpenTabState, "focusNewTabs">> & {focusNewTabs?: boolean};

async function saveState(plugin: Plugin, patch: OpenTabPatch): Promise<void> {
    const {focusNewTabs: focusPatch, ...rest} = patch;
    const nextModClickBackground = focusPatch !== undefined
        ? !focusPatch
        : (rest.modClickBackground ?? modClickBackground);
    const next: OpenTabState = {
        alwaysNewTab,
        previewTabs,
        preventDuplicateTabs,
        deduplicateAcrossTabGroups,
        reuseUnmodifiedTab,
        newTabPlacement,
        newTabTabGroupPlacement,
        modClickBehavior,
        modClickBackground: nextModClickBackground,
        focusNewTabs: !nextModClickBackground,
        tabMaxWidth,
        tabWheelScroll,
        ...rest,
    };
    next.modClickBackground = nextModClickBackground;
    next.focusNewTabs = !nextModClickBackground;
    await plugin.saveData(STORAGE_KEY, {version: 9, ...next});
    alwaysNewTab = next.alwaysNewTab;
    previewTabs = next.previewTabs;
    preventDuplicateTabs = next.preventDuplicateTabs;
    deduplicateAcrossTabGroups = next.deduplicateAcrossTabGroups;
    reuseUnmodifiedTab = next.reuseUnmodifiedTab;
    newTabPlacement = next.newTabPlacement;
    newTabTabGroupPlacement = next.newTabTabGroupPlacement;
    modClickBehavior = next.modClickBehavior;
    modClickBackground = next.modClickBackground;
    tabMaxWidth = next.tabMaxWidth;
    tabWheelScroll = next.tabWheelScroll;
}

/** 标签页最大宽度应用:body class + CSS 变量(styles 按变量渲染)。本机停用时完全撤掉样式。 */
export function applyTabWidth(value = tabMaxWidth): void {
    if (disabledOnDevice) {
        document.body.classList.remove("syfe-tab-max-width-on");
        document.body.style.removeProperty("--syfe-tab-max-width");
        return;
    }
    const max = clampTabMaxWidth(value);
    document.body.classList.add("syfe-tab-max-width-on");
    if (max > 0) document.body.style.setProperty("--syfe-tab-max-width", `${max}px`);
    else document.body.style.removeProperty("--syfe-tab-max-width");
}

/** 标签溢出滚轮横滚：垂直滚轮在可横向滚动的标签栏上直接转成 scrollLeft。 */
function installTabWheelScroll(): void {
    if (wheelHandler) document.removeEventListener("wheel", wheelHandler, true);
    wheelHandler = (e: WheelEvent) => {
        if (!isTabWheelScroll()) return;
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
    disabledOnDevice = readDisabledOnDevice();
    alwaysNewTab = false;
    previewTabs = false;
    preventDuplicateTabs = true;
    deduplicateAcrossTabGroups = true;
    reuseUnmodifiedTab = false;
    newTabPlacement = "end";
    newTabTabGroupPlacement = "same";
    modClickBehavior = "default";
    modClickBackground = false;
    tabMaxWidth = DEFAULT_TAB_MAX_WIDTH;
    tabWheelScroll = true;
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        alwaysNewTab = src?.alwaysNewTab === true;
        previewTabs = src?.previewTabs === true;
        // v6 及更早版本没有独立去重开关：总是新开页签的历史用户保持“总是新建”，
        // 其他用户默认开启同路径去重（与现有行为一致）。
        preventDuplicateTabs = typeof src?.preventDuplicateTabs === "boolean" ? src.preventDuplicateTabs : !alwaysNewTab;
        deduplicateAcrossTabGroups = src?.deduplicateAcrossTabGroups !== false;
        reuseUnmodifiedTab = src?.reuseUnmodifiedTab === true;
        if (src?.newTabPlacement === "start" || src?.newTabPlacement === "afterCurrent" || src?.newTabPlacement === "afterPinned") {
            newTabPlacement = src.newTabPlacement;
        }
        if (isNewTabTabGroupPlacement(src?.newTabTabGroupPlacement)) {
            newTabTabGroupPlacement = src.newTabTabGroupPlacement;
        }
        if (isModClickBehavior(src?.modClickBehavior)) {
            modClickBehavior = src.modClickBehavior;
        }
        if (typeof src?.modClickBackground === "boolean") {
            modClickBackground = src.modClickBackground;
        } else if (typeof src?.focusNewTabs === "boolean") {
            modClickBackground = !src.focusNewTabs;
        }
        if (src && typeof src === "object" && "tabMaxWidth" in src) {
            tabMaxWidth = clampTabMaxWidth(src.tabMaxWidth);
        }
        tabWheelScroll = src?.tabWheelScroll !== false;
    } catch {
        alwaysNewTab = false;
        previewTabs = false;
        preventDuplicateTabs = true;
        deduplicateAcrossTabGroups = true;
        reuseUnmodifiedTab = false;
        newTabPlacement = "end";
        newTabTabGroupPlacement = "same";
        modClickBehavior = "default";
        modClickBackground = false;
        tabMaxWidth = DEFAULT_TAB_MAX_WIDTH;
        tabWheelScroll = true;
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

export async function setPreventDuplicateTabs(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {preventDuplicateTabs: value});
}

export async function setDeduplicateAcrossTabGroups(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {deduplicateAcrossTabGroups: value});
}

export async function setReuseUnmodifiedTab(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {reuseUnmodifiedTab: value});
}

export async function setTabWheelScroll(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {tabWheelScroll: value});
}

export async function setNewTabPlacement(plugin: Plugin, value: NewTabPlacement): Promise<void> {
    await saveState(plugin, {newTabPlacement: value});
}

export async function setNewTabTabGroupPlacement(plugin: Plugin, value: NewTabTabGroupPlacement): Promise<void> {
    await saveState(plugin, {newTabTabGroupPlacement: value});
}

export async function setModClickBehavior(plugin: Plugin, value: ModClickBehavior): Promise<void> {
    await saveState(plugin, {modClickBehavior: value});
}

export async function setModClickBackground(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {modClickBackground: value});
}

export async function setFocusNewTabs(plugin: Plugin, value: boolean): Promise<void> {
    await saveState(plugin, {focusNewTabs: value});
}

export async function setTabMaxWidth(plugin: Plugin, value: number): Promise<void> {
    await saveState(plugin, {tabMaxWidth: clampTabMaxWidth(value)});
    applyTabWidth();
}