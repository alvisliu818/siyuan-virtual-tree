import {EditorConfig, DEFAULT_CONFIG, CustomMenuItem} from "../types";
import {STORAGE_CONFIG} from "../constants";
import type {Plugin} from "siyuan";
import {compileFilter, IndexFilter} from "./index-filter";
import {normalizeSyncScope} from "./sync-scope";

// 内存里的配置缓存:供**无 plugin 参数**的深层模块读取设置
// (如 components/file-tree.ts 的导入流程,拿不到 plugin 实例)
let configCache: EditorConfig | null = null;

export function isImportMdSourceAssetEnabled(): boolean {
    return configCache?.importMdSourceAsset === true;
}

// 删除 Markdown 笔记后是否询问清理独占附件(默认开)
export function isDeleteCleanupEnabled(): boolean {
    return configCache?.deleteCleanup !== false;
}

// 文件树右键菜单追加的自定义命令项(默认空)
export function getCustomMenuItems(): CustomMenuItem[] {
    const list = configCache?.customMenuItems;
    return Array.isArray(list) ? list.filter(item => item && typeof item.command === "string" && item.command) : [];
}

// 双链扫描是否把所有文本文件当链接源(默认开;关=仅 Markdown,回退旧性能)
export function isBacklinkScanAllTextEnabled(): boolean {
    return configCache?.filesBacklinkScanAllText !== false;
}

// Office 标注文档建在哪个笔记本;空 = 第一个未关闭的笔记本(复用「新建思源文档」目标设置)
export function getOfficeAnnotationNotebook(): string {
    return configCache?.newDocNotebook || "";
}

// 插件库「取消同步」时对已绑定 Git 远端的处理方式
export function getLibraryUnlinkMode(): "push" | "keep" | "deleteRemote" {
    return configCache?.libraryUnlinkMode || DEFAULT_CONFIG.libraryUnlinkMode;
}

// 索引白/黑名单(按规则文本缓存编译结果;保存设置后 saveConfig 更新 configCache,
// 文本一变自动重编译,无需手动失效)
let indexFilterCache: {white: string; black: string; rules: IndexFilter} | null = null;

export function getIndexFilter(): IndexFilter {
    const white = configCache?.indexWhitelist ?? DEFAULT_CONFIG.indexWhitelist;
    const black = configCache?.indexBlacklist ?? DEFAULT_CONFIG.indexBlacklist;
    if (!indexFilterCache || indexFilterCache.white !== white || indexFilterCache.black !== black) {
        indexFilterCache = {white, black, rules: compileFilter(white, black)};
    }
    return indexFilterCache.rules;
}

/** 原始规则文本：后台 daemon 自己编译过滤器时用（编译结果不可序列化）。 */
export function getIndexFilterText(): {white: string; black: string} {
    return {
        white: configCache?.indexWhitelist ?? DEFAULT_CONFIG.indexWhitelist,
        black: configCache?.indexBlacklist ?? DEFAULT_CONFIG.indexBlacklist,
    };
}

// 双链扫描独立白/黑名单(缓存模式同 getIndexFilter)
let backlinkScanFilterCache: {white: string; black: string; rules: IndexFilter} | null = null;

export function getBacklinkScanFilter(): IndexFilter {
    const white = configCache?.backlinkScanWhitelist ?? DEFAULT_CONFIG.backlinkScanWhitelist;
    const black = configCache?.backlinkScanBlacklist ?? DEFAULT_CONFIG.backlinkScanBlacklist;
    if (!backlinkScanFilterCache || backlinkScanFilterCache.white !== white || backlinkScanFilterCache.black !== black) {
        backlinkScanFilterCache = {white, black, rules: compileFilter(white, black)};
    }
    return backlinkScanFilterCache.rules;
}

// 加载配置(合并默认值)
export async function loadConfig(plugin: Plugin): Promise<EditorConfig> {
    try {
        const data = await plugin.loadData(STORAGE_CONFIG);
        if (data) {
            const parsed = typeof data === "string" ? JSON.parse(data) : data;
            const merged: EditorConfig = {...DEFAULT_CONFIG, ...parsed};
            // 旧版同步内容勾选在 OneDrive 任务里;升级到全局共用配置时取所有任务的并集,
            // 避免用户原来勾选的 conf/插件数据在升级后突然不同步。
            if (!parsed.syncContentScope && typeof parsed.odSyncTasks === "string" && parsed.odSyncTasks.trim()) {
                try {
                    const legacy: Record<string, boolean> = {};
                    const tasks = JSON.parse(parsed.odSyncTasks);
                    if (Array.isArray(tasks)) {
                        for (const task of tasks) {
                            for (const [key, value] of Object.entries(task?.scope || {})) {
                                if (value === true) legacy[key] = true;
                            }
                        }
                    }
                    merged.syncContentScope = normalizeSyncScope(legacy);
                } catch {
                    // 旧任务 JSON 损坏时保持默认(全部不勾选)
                }
            }
            merged.syncContentScope = normalizeSyncScope(merged.syncContentScope);
            // 兼容旧配置:旧版"所见即所得"(wysiwyg)已并入"实时预览"(live)
            if ((merged.markdownDefaultMode as string) === "wysiwyg") {
                merged.markdownDefaultMode = "live";
            }
            // 内嵌双链面板与侧边 dock 的入链/出链重合:老配置升级时默认隐藏一次
            if (!merged.backlinkPanelHiddenMigrated) {
                merged.backlinkPanelHidden = true;
                merged.backlinkPanelHiddenMigrated = true;
            }
            configCache = merged;
            return merged;
        }
    } catch {
        // 忽略读取失败
    }
    const fallback = {...DEFAULT_CONFIG};
    configCache = fallback;
    return fallback;
}

// 保存配置
export async function saveConfig(plugin: Plugin, config: EditorConfig): Promise<void> {
    configCache = config;
    try {
        await plugin.saveData(STORAGE_CONFIG, JSON.stringify(config));
    } catch (e) {
        console.error("[siyuan-file-editor] 保存配置失败:", e);
    }
}
