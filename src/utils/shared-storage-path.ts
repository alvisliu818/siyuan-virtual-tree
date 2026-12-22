// Android 共享文件夹虚拟路径(纯语法层,无 IO;桥接实现在 api/shared-storage.ts)
//
// 移动端(思源 Android 客户端)已通过 JSAndroid 桥接开放共享存储读写:
//   listSharedDir / readSharedFile / writeSharedFile / mkdirSharedDir /
//   removeSharedEntry / renameSharedEntry / statSharedEntry
// 这里把共享存储根(/storage/emulated/0 等公共目录)映射成虚拟路径:
//   shared://                    共享存储根(如 /storage/emulated/0)
//   shared://Download/siyuan-test → /storage/emulated/0/Download/siyuan-test
// 统一使用 "/" 分隔符,与 path.ts 的通用工具(dirname/basename/joinPath)兼容;
// 挂载到虚拟文档树、作为同步任务本端目录(局域网同步/OneDrive/WebDAV 等)都走这个虚拟路径。
export const SHARED_STORAGE_PREFIX = "shared://";

/** 是否共享文件夹虚拟路径 */
export function isSharedStoragePath(p: string): boolean {
    return typeof p === "string" && /^shared:\/\//i.test(p.trim());
}

/** 规范化虚拟路径:shared:///Download/a/ → shared://Download/a;根 → shared:// */
export function normalizeSharedStorageVPath(p: string): string {
    if (!isSharedStoragePath(p)) return p;
    const rel = sharedStorageRelPath(p);
    return rel ? SHARED_STORAGE_PREFIX + rel : SHARED_STORAGE_PREFIX;
}

/** 取相对共享存储根的路径:"shared://Download/a/" → "Download/a";根 → "" */
export function sharedStorageRelPath(p: string): string {
    return String(p || "")
        .trim()
        .replace(/^shared:\/\//i, "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
}

/** 相对路径 → 虚拟路径 */
export function sharedStorageVPath(rel: string): string {
    const clean = String(rel || "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
    return clean ? SHARED_STORAGE_PREFIX + clean : SHARED_STORAGE_PREFIX;
}

/** 拼接虚拟子路径(vBase 为虚拟路径,允许根 shared://) */
export function sharedStorageChildVPath(vBase: string, name: string): string {
    const base = normalizeSharedStorageVPath(vBase);
    if (!name) return base;
    return base.endsWith("/") ? base + name : base + "/" + name;
}

/** 取父目录(根返回自身) */
export function sharedStorageParent(vPath: string): string {
    const rel = sharedStorageRelPath(vPath);
    if (!rel) return SHARED_STORAGE_PREFIX;
    const idx = rel.lastIndexOf("/");
    if (idx < 0) return SHARED_STORAGE_PREFIX;
    return SHARED_STORAGE_PREFIX + rel.slice(0, idx);
}

/** 挂载/任务里展示用的短标签 */
export function sharedStorageLabel(vPath: string): string {
    const rel = sharedStorageRelPath(vPath);
    return "[共享文件夹] /" + rel;
}