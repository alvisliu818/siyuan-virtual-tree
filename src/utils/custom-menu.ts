// 自定义命令项(Obsidian Commander 的核心子集)。
//
// 上游 Commander 能往缎带、状态栏、编辑器菜单、页头按钮里塞命令,还能藏原生命令。
// 思源这边做收益最高、副作用最小的部分:往**本插件自己的文件树右键菜单**、
// Markdown 编辑器的右键菜单、以及 Markdown 页签页头里追加用户挑好的插件命令 ——
// 不动思源原生菜单,不藏任何东西,删掉配置即恢复原样。
import type {IMenu} from "siyuan";
import type {CustomMenuItem, CustomMenuPlace} from "../types";
import {getCustomMenuItems} from "./config";
import {getCommandHost, listPluginCommands, runPluginCommand} from "./command-registry";

export type {CustomMenuItem, CustomMenuPlace};
export type {IMenu as CustomSiyuanMenu};

/** 自定义命令可出现的三个位置;旧配置没有 place 字段时一律按文件树右键处理。 */
export function customItemPlace(item: CustomMenuItem): CustomMenuPlace {
    if (item?.place === "editor" || item?.place === "header") return item.place;
    return "file";
}

/** 菜单项是否适用于当前目标(文件 / 文件夹)。 */
export function menuItemApplies(item: CustomMenuItem, isDir: boolean): boolean {
    if (!item || !item.command) return false;
    if (item.scope === "file") return !isDir;
    if (item.scope === "dir") return isDir;
    return true;
}

// 思源图标名统一成 #iconXxx 的写法;只接受以 icon 开头的标识符,防止拼出坏 class。
export function normalizeIconName(raw?: string): string {
    const value = String(raw || "").trim().replace(/^#/, "");
    if (/^icon[A-Za-z0-9_-]+$/.test(value)) return value;
    return "iconFunction";
}

// 颜色只接受 #rgb / #rrggbb,其余按空处理(用主题默认色)。
export function normalizeColor(raw?: string): string {
    const value = String(raw || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(value)) return value.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(value)) {
        return ("#" + value.slice(1).split("").map(ch => ch + ch).join("")).toLowerCase();
    }
    return "";
}

export interface CustomCommandEntry {
    id: string;
    command: string;
    label: string;
    icon: string;
    color: string;
    run: () => void;
}

/** 供页头按钮 / 右键菜单使用的自定义命令条目(命令已删除或 host 未就绪时静默跳过)。 */
export function buildCustomCommandEntries(place: CustomMenuPlace, isDir = false): CustomCommandEntry[] {
    const items = getCustomMenuItems().filter(item => {
        if (customItemPlace(item) !== place) return false;
        return place === "file" ? menuItemApplies(item, isDir) : true;
    });
    if (!items.length) return [];
    const host = getCommandHost();
    if (!host) return [];
    const known = new Map(listPluginCommands(host).map(cmd => [cmd.langKey, cmd]));
    const out: CustomCommandEntry[] = [];
    for (const item of items) {
        const cmd = known.get(item.command);
        if (!cmd) continue;
        out.push({
            id: item.id || item.command,
            command: item.command,
            label: (item.label || "").trim() || cmd.name,
            icon: normalizeIconName(item.icon),
            color: normalizeColor(item.color),
            run: () => {
                void runPluginCommand(host, item.command);
            },
        });
    }
    return out;
}

/**
 * 生成追加到文件树菜单里的项。
 * 命令已经不存在(改了 langKey / 命令被删)时静默跳过 —— 菜单里不出现点了没反应的死项。
 */
export function buildCustomMenuEntries(isDir: boolean): IMenu[] {
    const host = getCommandHost();
    if (!host) return [];
    const entries = buildCustomCommandEntries("file", isDir);
    return entries.map(entry => ({
        icon: entry.icon,
        label: entry.label,
        click: entry.run,
    }));
}

/** 把某个位置的自定义命令追加进思源 Menu(返回追加条数)。 */
export function appendCustomMenuItems(menu: {addSeparator(): unknown; addItem(option: IMenu): HTMLElement}, place: CustomMenuPlace, isDir = false): number {
    const host = getCommandHost();
    if (!host) return 0;
    const entries = buildCustomCommandEntries(place, isDir);
    if (!entries.length) return 0;
    menu.addSeparator();
    for (const entry of entries) {
        const el = menu.addItem({
            icon: entry.icon,
            label: entry.label,
            click: entry.run,
        });
        if (entry.color && el?.style) el.style.color = entry.color;
    }
    return entries.length;
}

/** 命令是否存在于当前插件(编辑器里做合法性提示用)。 */
export function hasPluginCommand(langKey: string): boolean {
    const host = getCommandHost();
    if (!host || !langKey) return false;
    return listPluginCommands(host).some(cmd => cmd.langKey === langKey);
}