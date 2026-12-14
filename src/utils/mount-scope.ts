// 路径是否落在虚拟文档树(挂载树)的范围内 —— 决定「虚拟树定位」入口是否出现。
//
// custom-syfe-link-paths 里登记的是真实文件系统路径;虚拟文档树只显示挂载范围
// 内的东西。先比对挂载配置(内存里的 roots),命中才给入口,免得点了才发现
// 「不在挂载范围内」。判定不读盘、不展开树,开销可以忽略。
import {getRoots} from "../mount-tree";
import type {MountItem} from "../mount-tree";
import {isMergePath} from "./merge-mount";
import {getWorkspacePath} from "./system-path";
import {dispatchMountTreeEvent} from "./mount-locate";

export interface MountScopeHit {
    uid: string;   // 命中的挂载项 uid
    root: string;  // 命中的挂载路径(挂载配置里的原始写法)
}

function norm(p: string): string {
    return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

// 内核路径(/data/...)与系统绝对路径指同一个文件:统一映射到系统空间再比。
// 拿不到工作空间时原样返回(退化成纯字符串比较)。
function canon(p: string): string {
    const n = norm(p);
    const ws = norm(getWorkspacePath());
    if (!ws) return n;
    if (!n) return ws;
    if (n.startsWith("/") && !n.startsWith("//")) return ws + n;
    return n;
}

function samePath(a: string, b: string): boolean {
    return a === b || a.toLowerCase() === b.toLowerCase();
}

function underDir(dir: string, target: string): boolean {
    const pre = dir + "/";
    return target.length > dir.length
        && (target.startsWith(pre) || target.toLowerCase().startsWith(pre.toLowerCase()));
}

// 挂载根读取:优先走 index.ts 注册的 window getter。webpack 分块会把本模块求值
// 两份,副本的 getRoots() 恒空(loaded=false),只有跑过 initMountTree 的那份有数据。
function rootsSnapshot(): MountItem[] {
    const getter = (window as any).__syfeMountTreeGetRoots;
    if (typeof getter === "function") {
        try {
            const list = getter();
            if (Array.isArray(list)) return list as MountItem[];
        } catch {
            // 落回本地模块状态
        }
    }
    return getRoots();
}

/**
 * 找 path 落在哪个挂载根下(多个命中取最深的那个)。
 * 不在挂载范围内返回 null —— 调用方据此决定「虚拟树定位」按钮显不显示。
 */
export function mountScopeFor(path: string): MountScopeHit | null {
    const target = canon(path);
    if (!target) return null;
    const hits: Array<MountScopeHit & {size: number}> = [];
    const walk = (items: MountItem[]): void => {
        for (const it of items) {
            if (it.kind === "file" && it.path && !isMergePath(it.path)) {
                const root = canon(it.path);
                if (!root) continue;
                // 挂载的是文件:只能精确命中;挂载的是目录:自身与子孙都算
                const hit = samePath(root, target)
                    || (it.isDir !== false && underDir(root, target));
                if (hit) hits.push({uid: it.uid, root: it.path, size: root.length});
            }
            if (it.children && it.children.length) walk(it.children);
        }
    };
    walk(rootsSnapshot());
    if (!hits.length) return null;
    hits.sort((a, b) => b.size - a.size);
    return {uid: hits[0].uid, root: hits[0].root};
}

/** 在虚拟文档树里定位该路径:展开沿途节点、滚动到该行并闪烁。 */
export function locatePathInMountTree(path: string): void {
    if (!path) return;
    dispatchMountTreeEvent("syfe:mount-tree-locate-folder", {path});
}