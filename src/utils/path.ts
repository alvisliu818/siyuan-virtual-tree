import {BDPAN_PREFIX, isBaiduPath} from "./baidu-path";
import {isOneDrivePath} from "./onedrive-path";
import {isOutlookPath} from "./outlook-path";
import {isImapPath} from "./imap-path";
import {isWeblinkPath, isBmarksPath} from "./link-mount";
import {isActionPath} from "./action-mount";
import {GITEE_PREFIX, GITHUB_PREFIX, isGitRepoPath} from "./git-repo-path";
import {isMergePath} from "./merge-mount";
import {isSharedStoragePath, normalizeSharedStorageVPath} from "./shared-storage-path";

// 思源虚拟路径根(放在这里由 constants.ts 引用,避免 path.ts → constants.ts 的循环依赖)
export const SIYUAN_ROOT = "/data";

// 路径工具:同时支持思源虚拟路径(/data/...)与系统绝对路径(如 E:\HOME\BaiduSyncdisk)
// 历史实现只按 "/" 切分,遇到 Windows 反斜杠路径会得到错误结果,这里统一按两种分隔符处理。

// 推断路径应使用的分隔符:含反斜杠(或 Windows 盘符)视为 Windows,否则用正斜杠
export function sepFor(path: string): string {
    if (!path) return "/";
    // Windows 盘符 C:\... 或 UNC \\...
    if (/^[A-Za-z]:\\/.test(path) || path.startsWith("\\\\")) return "\\";
    return path.includes("\\") ? "\\" : "/";
}

// 拼接路径,自动沿用 base 的分隔符风格,处理多余斜杠
export function joinPath(base: string, name: string): string {
    if (!base) return name;
    if (base.endsWith("/") || base.endsWith("\\")) return base + name;
    const sep = sepFor(base);
    return base + sep + name;
}

// 取路径最后一段(文件名/目录名)
export function basename(path: string): string {
    const clean = path.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
}

// 取父目录
export function dirname(path: string): string {
    const clean = path.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    if (idx < 0) return "";
    // 根目录:C:\HOME → C:\ ;/home → /
    if (idx === 0) return clean.charAt(0);
    const parent = clean.slice(0, idx);
    // 盘符根:E: → E:\(盘符后必须带分隔符,否则不是合法绝对路径)
    if (/^[A-Za-z]:$/.test(parent)) return parent + "\\";
    return parent;
}

// 取扩展名(含点,小写)
export function extname(path: string): string {
    const b = basename(path);
    const idx = b.lastIndexOf(".");
    return idx > 0 ? b.slice(idx).toLowerCase() : "";
}

// 是否为远程虚拟路径(百度网盘 / GitHub / Gitee):没有本地文件系统实体,
// 全文搜索、wikilink 索引、资源管理器定位等本地能力必须跳过
export function isRemotePath(path: string): boolean {
    return isMergePath(path) || isBaiduPath(path) || isGitRepoPath(path) || isOneDrivePath(path) || isSharedStoragePath(path) || isOutlookPath(path) || isWeblinkPath(path) || isBmarksPath(path) || isActionPath(path) || isImapPath(path);
}

/**
 * 还原被误包成 file:// 的虚拟路径(历史链接兼容)。
 * 旧版「复制行链接」对 gitee:// / github:// 等虚拟路径也调了 toFileLink,
 * 产出的 file:///gitee://owner/repo@ref/x.md?line=7 会被思源当本地文件打开而失败。
 * 这里剥掉外层 file://,还原出真正的虚拟路径;不是这种形态时原样返回。
 */
export function unwrapVirtualFileUrl(raw: string): string {
    const s = String(raw || "").trim();
    const m = /^file:\/{2,3}(.+)$/i.exec(s);
    if (!m) return s;
    return isRemotePath(m[1]) ? m[1] : s;
}

// 是否为思源虚拟路径(/data 或 /data/...)
export function isSiyuanPath(path: string): boolean {
    if (!path) return false;
    const p = path.replace(/\\/g, "/");
    return p === "/data" || p.startsWith("/data/");
}

// sydoc://<docId> 虚拟文档路径:插件内「思源文档只读视图」的入口。
// 注意 sydoc://nb/<id> 是笔记本,不匹配(文档/块 id 以 14 位时间戳开头)。
export function isSydocPath(path: string): boolean {
    return /^sydoc:\/\/[0-9]{14}-[0-9a-z]+$/i.test(path || "");
}

/** 从 sydoc://<docId> 取文档 id;笔记本等其它虚拟路径返回空 */
export function docIdOfSydoc(path: string): string {
    const m = /^sydoc:\/\/([0-9]{14}-[0-9a-z]+)$/i.exec(path || "");
    return m ? m[1] : "";
}

/** 是否为思源原生文档存储文件(.sy)。它只能由思源自己的编辑器打开，本插件的文本编辑器不直接读写它。 */
export function isSyFilePath(path: string): boolean {
    const clean = String(path || "").trim().replace(/^file:\/\/+/i, "").split(/[?#]/)[0];
    return /\.sy$/i.test(clean);
}

/** 从 <docId>.sy 取思源文档 id；文件名不是标准文档 id 时返回空。 */
export function syDocIdFromPath(path: string): string {
    const clean = String(path || "").trim().replace(/^file:\/\/+/i, "").replace(/\\/g, "/").split(/[?#]/)[0].replace(/\/+$/, "");
    if (!/\.sy$/i.test(clean)) return "";
    const b = clean.split("/").pop() || "";
    const m = /^(\d{14}-[0-9a-z]+)\.sy$/i.exec(b);
    return m ? m[1] : "";
}

/** 是否为当前思源工作空间 /data 下的 .sy 原生文档路径(而不是任意本地 .sy 文件)。 */
export function isSiyuanSyFilePath(path: string): boolean {
    if (!isSyFilePath(path)) return false;
    const clean = String(path || "").trim().replace(/^file:\/\/+/i, "").replace(/\\/g, "/").split(/[?#]/)[0];
    if (isSiyuanPath(clean)) return true;
    try {
        const ws = String((globalThis as any)?.window?.siyuan?.config?.system?.workspaceDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
        if (ws && clean.toLowerCase().startsWith((ws + "/data/").toLowerCase())) return true;
    } catch { /* 非窗口环境忽略 */ }
    return false;
}

// 是否为内核路径空间的路径(工作空间根相对路径):/data、/data/...、/conf、/temp、/ 等。
// 内核 /api/file/* 的 path 参数按"工作空间根相对路径"解释,/data 只是其中的数据子目录,
// /data 的父层(工作空间根:/conf、/temp、/ 等)同样可读写(实测内核 3.8.6 无限制)。
// 这类路径一律路由到内核;原生 fs 分支只服务盘符/UNC 等系统绝对路径(Windows 桌面端形态)。
export function isKernelPath(path: string): boolean {
    if (!path) return false;
    if (isSiyuanPath(path)) return true;
    if (path.startsWith("\\\\")) return false;   // UNC 是系统路径
    return path.replace(/\\/g, "/").startsWith("/");
}

// 是否为工作空间外的系统绝对路径(Windows 盘符 / UNC / POSIX 绝对路径)
export function isExternalPath(path: string): boolean {
    if (!path) return false;
    if (isSiyuanPath(path)) return false;
    // Windows 盘符:E:\HOME 或 E:/HOME
    if (/^[A-Za-z]:[\\/]/.test(path)) return true;
    // UNC:\\server\share
    if (/^\\\\/.test(path)) return true;
    // POSIX 绝对路径(非 /data)
    if (path.startsWith("/") || path.startsWith("\\")) return true;
    return false;
}

// 路径深度(分隔符段数),用于展开顺序排序;同时支持 / 与 \ 两种分隔符
export function pathDepth(path: string): number {
    if (!path) return 0;
    const norm = path.replace(/\\/g, "/");
    return norm.split("/").filter(Boolean).length;
}

// 规范化路径:思源相对路径补 /data 前缀;系统绝对路径原样保留(仅去掉结尾分隔符)
export function normalizePath(path: string): string {
    if (!path || path === "/" || path === "") return SIYUAN_ROOT;
    // 远程虚拟路径(bdpan://、github://、gitee://)不是文件系统路径,补 /data 前缀会彻底失效
    if (isSharedStoragePath(path)) return normalizeSharedStorageVPath(path);
    if (path.startsWith(BDPAN_PREFIX) || path.startsWith(GITHUB_PREFIX) || path.startsWith(GITEE_PREFIX)) {
        return path.replace(/\/+$/, "");
    }
    // 系统绝对路径(E:\HOME\BaiduSyncdisk 等)不做转换,仅去掉多余结尾分隔符
    if (isExternalPath(path)) {
        const trimmed = path.replace(/[\\/]+$/, "");
        // 盘符根 E:\ 与根 / 不能去掉分隔符,否则不再是绝对路径
        if (/^[A-Za-z]:$/.test(trimmed) || trimmed === "") return path;
        return trimmed;
    }
    if (path.startsWith("/data")) return path.replace(/\/+$/, "");
    if (path.startsWith("data/")) return "/" + path.replace(/\/+$/, "");
    if (path.startsWith("/")) return "/data" + path;
    return "/data/" + path;
}
