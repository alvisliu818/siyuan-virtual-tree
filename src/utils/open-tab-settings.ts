// 页签打开设置(open-tab-settings 的最小版)
// alwaysNewTab:打开文件不再聚焦已有同路径页签,而是新建。
// previewTabs:文件树单击先开预览页签(标题斜体),再点另一个文件时替换;
// 双击或与页签交互后常驻。Markdown/代码/图片/音视频/PDF/Office/Notebook 都适用。
// newTabPlacement:新页签放在末尾 / 开头 / 当前页签之后 / 固定页签之后。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "open-tab.json";
export type NewTabPlacement = "end" | "start" | "afterCurrent" | "afterPinned";
export type ModClickBehavior = "default" | "newTab" | "splitRight";
let alwaysNewTab = false;
let previewTabs = false;
let newTabPlacement: NewTabPlacement = "end";
let modClickBehavior: ModClickBehavior = "default";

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

export async function initOpenTabSettings(plugin: Plugin): Promise<void> {
    alwaysNewTab = false;
    previewTabs = false;
    newTabPlacement = "end";
    modClickBehavior = "default";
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
    } catch {
        alwaysNewTab = false;
        previewTabs = false;
        newTabPlacement = "end";
        modClickBehavior = "default";
    }
}

export async function setAlwaysNewTab(plugin: Plugin, value: boolean): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 4, alwaysNewTab: value, previewTabs, newTabPlacement, modClickBehavior});
    alwaysNewTab = value;
}

export async function setPreviewTabs(plugin: Plugin, value: boolean): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 4, alwaysNewTab, previewTabs: value, newTabPlacement, modClickBehavior});
    previewTabs = value;
}

export async function setNewTabPlacement(plugin: Plugin, value: NewTabPlacement): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 4, alwaysNewTab, previewTabs, newTabPlacement: value, modClickBehavior});
    newTabPlacement = value;
}

export async function setModClickBehavior(plugin: Plugin, value: ModClickBehavior): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 4, alwaysNewTab, previewTabs, newTabPlacement, modClickBehavior: value});
    modClickBehavior = value;
}
