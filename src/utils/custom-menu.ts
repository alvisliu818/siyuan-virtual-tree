// 文件树右键菜单的自定义命令项(Obsidian Commander 的核心子集)。
//
// 上游 Commander 能往缎带、状态栏、编辑器菜单里塞命令,还能藏原生命令。
// 思源这边只做收益最高、副作用最小的一件事:往**本插件自己的文件树菜单**末尾
// 追加用户挑好的插件命令 —— 不动思源原生菜单,不藏任何东西,删掉配置即恢复原样。
import type {IMenu} from "siyuan";
import type {CustomMenuItem} from "../types";
import {getCustomMenuItems} from "./config";
import {getCommandHost, listPluginCommands, runPluginCommand} from "./command-registry";

export type {CustomMenuItem};

/** 菜单项是否适用于当前目标(文件 / 文件夹)。 */
export function menuItemApplies(item: CustomMenuItem, isDir: boolean): boolean {
    if (!item || !item.command) return false;
    if (item.scope === "file") return !isDir;
    if (item.scope === "dir") return isDir;
    return true;
}

/**
 * 生成追加到文件树菜单里的项。
 * 命令已经不存在(改了 langKey / 命令被删)时静默跳过 —— 菜单里不出现点了没反应的死项。
 */
export function buildCustomMenuEntries(isDir: boolean): IMenu[] {
    const items = getCustomMenuItems().filter(item => menuItemApplies(item, isDir));
    if (!items.length) return [];
    const host = getCommandHost();
    if (!host) return [];
    const known = new Map(listPluginCommands(host).map(cmd => [cmd.langKey, cmd]));
    const out: IMenu[] = [];
    for (const item of items) {
        const cmd = known.get(item.command);
        if (!cmd) continue;
        out.push({
            icon: "iconFunction",
            label: (item.label || "").trim() || cmd.name,
            click: () => {
                void runPluginCommand(host, item.command);
            },
        });
    }
    return out;
}

/** 命令是否存在于当前插件(编辑器里做合法性提示用)。 */
export function hasPluginCommand(langKey: string): boolean {
    const host = getCommandHost();
    if (!host || !langKey) return false;
    return listPluginCommands(host).some(cmd => cmd.langKey === langKey);
}
