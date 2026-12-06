// 页签打开设置(open-tab-settings 的最小版)
// alwaysNewTab:打开文件不再聚焦已有同路径页签,而是新建。
// previewTabs:文件树单击先开预览页签(标题斜体),再点另一个文件时替换;
// 双击或与页签交互后常驻。Markdown/代码/图片/音视频/PDF/Office/Notebook 都适用。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "open-tab.json";
let alwaysNewTab = false;
let previewTabs = false;

export function isAlwaysNewTab(): boolean {
    return alwaysNewTab;
}

export function isPreviewTabs(): boolean {
    return previewTabs;
}

export async function initOpenTabSettings(plugin: Plugin): Promise<void> {
    alwaysNewTab = false;
    previewTabs = false;
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        alwaysNewTab = src?.alwaysNewTab === true;
        previewTabs = src?.previewTabs === true;
    } catch {
        alwaysNewTab = false;
        previewTabs = false;
    }
}

export async function setAlwaysNewTab(plugin: Plugin, value: boolean): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 2, alwaysNewTab: value, previewTabs});
    alwaysNewTab = value;
}

export async function setPreviewTabs(plugin: Plugin, value: boolean): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 2, alwaysNewTab, previewTabs: value});
    previewTabs = value;
}
