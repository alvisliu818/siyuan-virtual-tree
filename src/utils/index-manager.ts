// 统一搜索索引管理：请求体构造、状态/增量/重建、文件树右键补索引与当前编辑文件补索引。
// 后台结构索引由 daemon 的 SQLite FTS5 服务提供，库外存放在
// <外部存储根>/<工作空间名>/unified-index/index.sqlite。
import {daemonRpc} from "./daemon-client";
import {daemonScanRoots} from "./daemon-scan-roots";
import {getIndexFilterText} from "./config";
import {isRemotePath} from "./path";
import {isVirtualPath} from "./virtual-tree";
import {getWorkspacePath} from "./system-path";
import {getActiveGitFilePath} from "../editor/cm6-git-signs";
import {showMessage} from "siyuan";

export interface UnifiedIndexTarget {
    path: string;
    recursive?: boolean;
}

/** 当前配置对应的统一索引请求体（storageRoot / roots / filter / 大小上限）。 */
export function buildUnifiedIndexRequest(plugin: any, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const roots = daemonScanRoots();
    if (!roots?.length) throw new Error("拿不到可扫描的本地根目录");
    return {
        storageRoot: String(plugin?.config?.externalStorageRoot || "").trim(),
        roots,
        filter: getIndexFilterText(),
        maxBytes: Math.max(1024, Number(plugin?.config?.searchMaxFileSize) || 1024 * 1024),
        maxFiles: 12000,
        ...extra,
    };
}

/** 读取索引状态（必要时按当前配置打开数据库并触发增量对账）。 */
export async function getUnifiedIndexStatus(plugin: any): Promise<any> {
    return daemonRpc<any>("/unified-index/status", buildUnifiedIndexRequest(plugin), {timeoutMs: 120000});
}

/** 清空并后台重建统一索引。 */
export async function rebuildUnifiedIndex(plugin: any): Promise<any> {
    return daemonRpc<any>("/unified-index/rebuild", buildUnifiedIndexRequest(plugin), {timeoutMs: 120000});
}

/** 增量补索引全部本地文件（保留已有索引，只补齐缺失/过期内容）。 */
export async function syncUnifiedIndex(plugin: any): Promise<any> {
    return daemonRpc<any>("/unified-index/sync", buildUnifiedIndexRequest(plugin), {timeoutMs: 120000});
}

/** 把选中的本地文件/文件夹补进统一索引。 */
export async function indexPathsInUnifiedIndex(plugin: any, targets: Array<UnifiedIndexTarget | string>): Promise<any> {
    const normalized = targets
        .map(t => typeof t === "string" ? {path: t} : t)
        .filter(t => t && t.path)
        .map(t => ({path: String(t.path).replace(/\\/g, "/").replace(/\/+$/, "") || "/", recursive: t.recursive !== false}));
    if (!normalized.length) throw new Error("没有要补索引的路径");
    return daemonRpc<any>("/unified-index/index-paths", buildUnifiedIndexRequest(plugin, {targets: normalized}), {timeoutMs: 300000});
}

/** 工作空间内系统绝对路径 → 内核虚拟路径（如 /data/...），工作空间外保持绝对路径。 */
export function toVirtualIndexPath(absPath: string): string {
    const abs = String(absPath || "").replace(/\\/g, "/");
    const ws = getWorkspacePath().replace(/\\/g, "/").replace(/\/+$/, "");
    if (ws && abs.toLowerCase().startsWith(ws.toLowerCase() + "/")) {
        return abs.slice(ws.length);
    }
    return abs;
}

/** 补索引当前聚焦的 CM6 Markdown/文本编辑文件。 */
export async function indexCurrentEditorFile(plugin: any): Promise<any> {
    const abs = getActiveGitFilePath();
    if (!abs) throw new Error("当前没有可索引的本地编辑文件");
    return indexPathsInUnifiedIndex(plugin, [{path: toVirtualIndexPath(abs), recursive: false}]);
}

/** 文件树/虚拟树右键「加入搜索索引」入口。 */
export async function indexFileTreePath(plugin: any, path: string, isDir: boolean): Promise<void> {
    if (!path || isRemotePath(path) || isVirtualPath(path)) {
        showMessage("远程/虚拟条目没有本地文件,无法加入搜索索引", 3000, "error");
        return;
    }
    try {
        const res = await indexPathsInUnifiedIndex(plugin, [{path, recursive: isDir}]);
        if (!res?.ok) throw new Error(res?.error || "后台服务不支持 SQLite 索引");
        const count = Number(res.filesIndexed ?? res.indexed ?? 0) || 0;
        if (res.skipped && !count) {
            showMessage("路径不在统一搜索的扫描范围内，或已被索引过滤规则排除", 3200, "info");
        } else {
            showMessage(count > 0 ? `已加入搜索索引：${count} 个文件` : "索引已是最新", 2500, "info");
        }
    } catch (e) {
        showMessage(`补索引失败：${(e as Error)?.message || e}`, 3500, "error");
    }
}