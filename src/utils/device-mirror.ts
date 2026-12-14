// 移动端镜像路径：把「桌面端库外路径」按盘符结构翻译到 /external/sync 下。
//
// 背景：虚拟文档树里的挂载节点记的是桌面端绝对路径（如 E:\HOME\BaiduSyncdisk\test）。
// 移动端既没有盘符也没有任意路径读写权限，这些节点在手机上原本一点就报「目录不存在」。
//
// 约定：移动端 /external/sync 就是「桌面盘符树」，
//   E:\HOME\BaiduSyncdisk\test\a.md  →  /external/sync/E/HOME/BaiduSyncdisk/test/a.md
// 所以同步任务的 localRootMobile 必须写成 /external/sync/E/HOME/BaiduSyncdisk/test，
// 与映射结果逐字对齐，虚拟树点开桌面节点就直接落在镜像目录里。
//
// 只在移动端生效；桌面端原样返回，保证虚拟树里存的仍是真实路径。
import {isDesktopFsPath} from "./sync-root";
import {isMobileFrontend} from "./platform";

/** 移动端镜像根：/external/sync/<盘符>/<桌面路径> */
export const MOBILE_MIRROR_BASE = "/external/sync";

/**
 * 桌面端绝对路径 → 移动端镜像路径；不是盘符路径（内核路径/网盘/Git/UNC）时原样返回。
 * 纯字符串换算，不查任务配置、不碰文件系统。
 */
export function deviceMirrorPath(path: string): string {
    const raw = String(path || "").trim();
    if (!raw || !isMobileFrontend()) return raw;
    const fwd = raw.replace(/\\/g, "/");
    // UNC(\\server\share)与内核路径(/data、/external)、虚拟 provider 一律不映射
    if (fwd.startsWith("//") || !isDesktopFsPath(fwd)) return raw;
    const drive = fwd.slice(0, 1).toUpperCase();
    const rest = fwd.slice(2).replace(/^\/+/, "").replace(/\/+$/, "");
    return rest ? `${MOBILE_MIRROR_BASE}/${drive}/${rest}` : `${MOBILE_MIRROR_BASE}/${drive}`;
}