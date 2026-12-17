// 后台服务扫描根：把内核虚拟路径（/、/data、/xxx）映射到工作空间下的真实路径，
// 系统绝对路径原样交给 daemon；远程虚拟路径（gitee/bdpan/...）没有本地实体，跳过。
import {collectScanRoots} from "./wikilink";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {isRemotePath, normalizePath} from "./path";

export function daemonScanRoots(): {fs: string; virtual: string}[] | null {
    const ws = getWorkspacePath();
    if (!ws) return null;
    const roots = [{fs: toSystemPath("/data", ws), virtual: "/data"}];
    for (const root of collectScanRoots()) {
        if (!root) continue;
        if (root === "/data" || root.startsWith("/data/")) continue;
        if (isRemotePath(root)) continue;
        if (root === "/") continue; // 工作空间根：/data 已覆盖，避免把 temp/history 也扫一遍
        if (root.startsWith("/")) {
            roots.push({fs: toSystemPath(root, ws), virtual: root === "/" ? "/" : normalizePath(root)});
            continue;
        }
        roots.push({fs: root, virtual: root.replace(/\\/g, "/")});
    }
    return roots;
}