// Ribbon / 状态栏整理诊断（ribbon-organizer copy-ribbon-diagnostics 按功能并入）
// 汇总停靠栏图标、快速菜单、状态栏条目/模式/规则/布局为 JSON，供排障时复制。
import {showMessage} from "siyuan";
import {listDockItems, listQuickMenus} from "./dock-organizer";
import {listStatusItems, getStatusBarLayout} from "./status-organizer";
import {listPluginCommands} from "./command-registry";

export interface RibbonDiagnostics {
    generatedAt: string;
    pluginVersion: string;
    dock: {
        items: ReturnType<typeof listDockItems>;
        quickMenus: ReturnType<typeof listQuickMenus>;
    };
    status: {
        layout: ReturnType<typeof getStatusBarLayout>;
        items: ReturnType<typeof listStatusItems>;
    };
    commands: Array<{key: string; name: string}>;
}

export function buildRibbonDiagnostics(plugin: any): RibbonDiagnostics {
    return {
        generatedAt: new Date().toISOString(),
        pluginVersion: String(plugin?.manifest?.version || ""),
        dock: {
            items: listDockItems(),
            quickMenus: listQuickMenus(),
        },
        status: {
            layout: getStatusBarLayout(),
            items: listStatusItems().map(item => ({
                ...item,
                // 诊断里 removed 字段无关，保留当前显示与原始文本
            })),
        },
        commands: listPluginCommands(plugin).map(c => ({key: c.langKey, name: c.name})),
    };
}

export async function copyRibbonDiagnostics(plugin: any): Promise<boolean> {
    try {
        const text = JSON.stringify(buildRibbonDiagnostics(plugin), null, 2);
        await navigator.clipboard.writeText(text);
        showMessage("停靠栏 / 状态栏诊断 JSON 已复制到剪贴板", 2400, "info");
        return true;
    } catch (e) {
        showMessage(`复制诊断失败：${(e as Error)?.message || e}`, 3500, "error");
        return false;
    }
}