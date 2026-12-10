// 同步内容范围（OneDrive 与局域网同步共用）
//
// 只对「工作空间根」或「data 根」这种大范围任务生效：
// - 笔记、附件、data 下的笔记本目录始终同步；
// - 工作空间配置、外观、书签、插件文件、插件数据只有显式勾选才同步。
import {getWorkspacePath, toSystemPath} from "./system-path";

export interface SyncScope {
    /** 工作空间配置(conf/):快捷键、工作空间设置 */
    workspaceConfig?: boolean;
    /** 外观、主题、代码片段、图标 */
    appearance?: boolean;
    /** 书签与界面状态(data/storage/local.json) */
    bookmarks?: boolean;
    /** 已安装插件文件(data/plugins/) */
    pluginFiles?: boolean;
    /** 插件数据(data/storage/petal、data/storage/siyuan-plugin-*) */
    pluginData?: boolean;
}

export const DEFAULT_SYNC_SCOPE: SyncScope = {
    workspaceConfig: false,
    appearance: false,
    bookmarks: false,
    pluginFiles: false,
    pluginData: false,
};

/** 同步内容勾选项（设置页与任务表单共用同一套文案与顺序） */
export const SYNC_SCOPE_ITEMS: Array<{key: keyof SyncScope; label: string}> = [
    {key: "workspaceConfig", label: "工作空间配置(快捷键/conf)"},
    {key: "appearance", label: "外观/主题/片段"},
    {key: "bookmarks", label: "书签与界面状态"},
    {key: "pluginFiles", label: "插件文件(data/plugins)"},
    {key: "pluginData", label: "插件数据(data/storage/petal)"},
];

export function normalizeSyncScope(raw: any): SyncScope {
    const out: SyncScope = {...DEFAULT_SYNC_SCOPE};
    for (const item of SYNC_SCOPE_ITEMS) {
        out[item.key] = raw?.[item.key] === true;
    }
    return out;
}

/** 把任务本端根映射到工作空间相对路径;不在工作空间内返回 undefined(范围开关不生效)。 */
function workspaceRelRoot(localRoot: string): string | undefined {
    const ws = getWorkspacePath();
    if (!ws) return undefined;
    const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const wsNorm = norm(ws);
    const rawNorm = norm(localRoot);
    // 移动端/桌面端可能直接存的是系统绝对路径,先按前缀判,避免再次被 toSystemPath 拼成 ws/data/...
    let rootNorm = rawNorm;
    if (rootNorm.toLowerCase() !== wsNorm.toLowerCase() && !rootNorm.toLowerCase().startsWith(wsNorm.toLowerCase() + "/")) {
        try {
            rootNorm = norm(toSystemPath(localRoot, ws));
        } catch {
            rootNorm = rawNorm;
        }
    }
    // Windows 路径大小写不敏感;按长度截取,保留原大小写给后续正则。
    if (rootNorm.toLowerCase() === wsNorm.toLowerCase()) return "";
    if (rootNorm.toLowerCase().startsWith(wsNorm.toLowerCase() + "/")) return rootNorm.slice(wsNorm.length + 1);
    return undefined;
}

const SYNC_SCOPE_MATCHERS: Array<[keyof SyncScope, RegExp]> = [
    ["appearance", /^(conf\/appearance|data\/(themes|snippets|icons|widgets|emojis|storage\/appearance))\//],
    ["workspaceConfig", /^conf\//],
    ["bookmarks", /^data\/storage\/local\.json$/],
    ["pluginFiles", /^data\/plugins\//],
    ["pluginData", /^data\/storage\/(petal|siyuan-plugin-)/],
];

/**
 * 同步内容过滤：
 * - 本端根不是「工作空间根」或「data 根」(普通笔记目录/网盘/子目录)→ 不生效;
 * - 大范围任务里,只有显式勾选的思源配置/插件类别才同步;
 * - 笔记、附件、data 下的笔记本目录始终同步。
 */
export function syncScopeFilter(localRoot: string, scope: SyncScope | undefined): ((rel: string) => boolean) | undefined {
    const root = workspaceRelRoot(localRoot);
    if (root === undefined) return undefined;
    // 只对「工作空间根」或「data 根」这种大范围任务生效。
    // 用户已经明确只选 data/plugins、data/storage 等子目录时,尊重选择,不再二次过滤。
    if (root !== "" && root.toLowerCase() !== "data") return undefined;
    const normalized = normalizeSyncScope(scope);
    return (rel: string): boolean => {
        const wsRel = ((root ? root.toLowerCase() + "/" : "") + rel.replace(/\\/g, "/")).toLowerCase();
        for (const [key, re] of SYNC_SCOPE_MATCHERS) {
            if (re.test(wsRel)) return normalized[key] === true;
        }
        return true;
    };
}
