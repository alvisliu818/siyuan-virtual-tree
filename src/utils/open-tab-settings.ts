// 页签打开设置(open-tab-settings 的最小版)
// 只提供最常用的「总是新开页签」:开启后,打开文件不再聚焦已有的同路径页签,
// 而是新建一个页签。设置存 open-tab.json,默认关闭(保持原有去重行为)。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "open-tab.json";
let alwaysNewTab = false;

export function isAlwaysNewTab(): boolean {
    return alwaysNewTab;
}

export async function initOpenTabSettings(plugin: Plugin): Promise<void> {
    alwaysNewTab = false;
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        alwaysNewTab = src?.alwaysNewTab === true;
    } catch {
        alwaysNewTab = false;
    }
}

export async function setAlwaysNewTab(plugin: Plugin, value: boolean): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 1, alwaysNewTab: value});
    alwaysNewTab = value;
}
