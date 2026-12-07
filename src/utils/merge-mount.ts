// 合并挂载(union mount)的路径与源登记表。
//
// 目标:把多个**已经挂载**的文件夹,在虚拟文档树上合成一个文件夹显示,
// 物理上各源目录仍然独立(本地目录 / 百度网盘 / OneDrive / 远程 Git 仓库
// 都能作为源,只要对应 api/file 的 readDir 认识它的路径)。
//
// 虚拟路径形态:merge://<挂载项 uid>[/<相对路径>]
//   - 根       merge://mxxx
//   - 子目录   merge://mxxx/docs
//   - 子文件   merge://mxxx/docs/a.md
// 真实路径 = 源路径 + 相对路径;写文件时按「第一个存在该文件的源」路由,
// 新文件落到第一个源。删除/改名这类跨源语义不明确的操作为只读(报错提示)。
//
// 为什么单独放一张登记表:api/file.ts 是底层(被 mount-tree 间接依赖),
// 不能反向 import mount-tree(会成环)。mount-tree 在加载/每次持久化后把
// uid → 源路径数组 写进这里,api 层只读这张表。本模块不 import 任何项目
// 模块,避免把 siyuan / 挂载链路带进 daemon 构建。
export const MERGE_PREFIX = "merge://";

// uid → 源文件夹路径(顺序即优先级:同名文件以靠前的源为准)
// 存 window 全局而不是模块变量:本插件是多分块打包,mount-tree / api-file 可能
// 各有一份模块实例(见 index.ts 里 __syfeMountTreeGetRoots 的同款坑)。登记表
// 放全局后,写方(挂载树)与读方(目录合并)无论落在哪份副本都能看到同一张表。
const localTable: Record<string, string[]> = {};

function store(): Record<string, string[]> {
    if (typeof window !== "undefined") {
        const w = window as any;
        if (!w.__syfeMergeMounts || typeof w.__syfeMergeMounts !== "object") w.__syfeMergeMounts = {};
        return w.__syfeMergeMounts as Record<string, string[]>;
    }
    return localTable;
}

export function isMergePath(path: unknown): boolean {
    return typeof path === "string" && path.startsWith(MERGE_PREFIX);
}

// 合并挂载的挂载项 uid
export function mergeUidOf(path: string): string {
    const rest = path.startsWith(MERGE_PREFIX) ? path.slice(MERGE_PREFIX.length) : path;
    const idx = rest.indexOf("/");
    return idx >= 0 ? rest.slice(0, idx) : rest;
}

// 相对路径:根为空串,子路径不带首斜杠
export function mergeRelOf(path: string): string {
    const rest = path.startsWith(MERGE_PREFIX) ? path.slice(MERGE_PREFIX.length) : path;
    const idx = rest.indexOf("/");
    if (idx < 0) return "";
    return rest.slice(idx + 1).replace(/^\/+/, "").replace(/\/+$/, "");
}

export function mergeVPath(uid: string): string {
    return MERGE_PREFIX + uid;
}

export function mergePathOf(uid: string, rel: string): string {
    const clean = String(rel || "").replace(/^\/+/, "").replace(/\/+$/, "");
    return MERGE_PREFIX + uid + (clean ? "/" + clean : "");
}

// 源路径 + 相对路径。方案路径(bdpan:// / gitee:// / onedrive:// …)与本地
// 路径都用 "/" 连接:Windows 原生 fs 也接受正斜杠,内核 / 网盘接口同样。
// 注意不能先 trim 源尾斜杠:bdpan:/// 的根就是三个斜杠,裁掉会变成 "bdpan:"。
export function joinMergeSourcePath(source: string, rel: string): string {
    const base = String(source || "");
    const clean = String(rel || "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean) return base;
    if (!base) return clean;
    return base.endsWith("/") ? base + clean : base + "/" + clean;
}

export function setMergeSources(uid: string, sources: string[]): void {
    const list = (sources || []).filter((s): s is string => typeof s === "string" && !!s.trim());
    const table = store();
    if (!uid || list.length === 0) {
        delete table[uid];
        return;
    }
    table[uid] = list.slice();
}

export function getMergeSources(uid: string): string[] {
    const list = store()[uid];
    return Array.isArray(list) ? list.slice() : [];
}

// 全量重建:mount-tree 加载完 / 每次持久化后调用。
// 只增不删:多分块可能各有一份挂载树副本,任何一份都不该清掉别的副本登记的源;
// 取消挂载后 uid 不会复用,残留条目没有路径能引用到,无副作用。
export function rebuildMergeRegistry(items: Array<{uid: string; path?: string; merge?: string[]}>): void {
    for (const it of items) {
        if (it && it.merge && it.merge.length >= 2) setMergeSources(it.uid, it.merge);
    }
}

export function clearMergeRegistry(): void {
    const table = store();
    for (const k of Object.keys(table)) delete table[k];
}
