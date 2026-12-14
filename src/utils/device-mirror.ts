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
// 这里只放「纯字符串换算」，不碰文件系统、不查配置；平台判断放在调用点。
import {isMobileFrontend} from "./platform";

/** 移动端镜像根：/external/sync/<盘符>/<桌面路径> */
export const MOBILE_MIRROR_BASE = "/external/sync";

const DRIVE_RE = /^[A-Za-z]:[\\/]/;

function isDrivePath(path: string): boolean {
    return DRIVE_RE.test(String(path || "").trim());
}

/**
 * 桌面端绝对路径 → 移动端镜像路径；不是盘符路径（内核路径/网盘/Git/UNC）时原样返回。
 */
export function mirrorPathFromDesktop(path: string): string {
    const raw = String(path || "").trim();
    if (!raw) return raw;
    const fwd = raw.replace(/\\/g, "/");
    // UNC(\\server\share)与内核路径(/data、/external)、虚拟 provider 一律不映射
    if (fwd.startsWith("//") || !isDrivePath(fwd)) return raw;
    const drive = fwd.slice(0, 1).toUpperCase();
    const rest = fwd.slice(2).replace(/^\/+/, "").replace(/\/+$/, "");
    return rest ? `${MOBILE_MIRROR_BASE}/${drive}/${rest}` : `${MOBILE_MIRROR_BASE}/${drive}`;
}

/**
 * 移动端镜像路径 → 桌面端绝对路径（mirrorPathFromDesktop 的反向）；
 * 不是镜像路径时返回空串（表示「推不出来，别覆盖用户手填的值」）。
 */
export function desktopPathFromMirror(path: string): string {
    const raw = String(path || "").trim().replace(/\\/g, "/");
    const base = `${MOBILE_MIRROR_BASE}/`;
    if (!raw.startsWith(base)) return "";
    const rest = raw.slice(base.length).replace(/\/+$/, "");
    if (!rest) return "";
    const [drive, ...tail] = rest.split("/");
    if (drive.length !== 1 || !/[A-Za-z]/.test(drive)) return "";
    const joined = tail.join("/");
    return joined ? `${drive.toUpperCase()}:\\${joined.replace(/\//g, "\\")}` : `${drive.toUpperCase()}:\\`;
}

/**
 * 当前设备视角下的镜像换算：移动端返回镜像路径，桌面端原样返回。
 * 虚拟树读写、同步小圆点判定都走这个函数。
 */
export function deviceMirrorPath(path: string): string {
    const raw = String(path || "").trim();
    if (!raw || !isMobileFrontend()) return raw;
    return mirrorPathFromDesktop(raw);
}