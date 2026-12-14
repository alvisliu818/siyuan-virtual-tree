// 同步任务的「本端目录」按平台取值。
//
// 背景:插件配置存在 data/storage/petal/ 下,属于思源官方同步范围,桌面端和移动端
// 共用同一份 config.json。若只存一个 localRoot,手机把根改成 /external 就会连带把
// 电脑端的根也改掉(反之亦然),两端都不可能同时正确。
//
// 做法:任务上允许出现三个字段
//   localRoot        旧字段/共用值(向后兼容,平台专属字段缺失时回退到它)
//   localRootDesktop 桌面端专用(Windows 盘符路径、UNC,或内核路径 /data/...)
//   localRootMobile  移动端专用(内核路径,如 /data/xxx、/external)
// 每台设备读取时按自己的平台挑一个,配置本身仍然可以整份同步。
import {isMobileFrontend} from "./platform";
import {desktopPathFromMirror, mirrorPathFromDesktop} from "./device-mirror";

export interface PlatformScopedRoot {
    localRoot?: string;
    localRootDesktop?: string;
    localRootMobile?: string;
}

/** 当前设备应使用的本端目录:平台专属优先,缺失时回退到共用 localRoot,再回退到另一平台的值。 */
export function deviceLocalRoot(task: PlatformScopedRoot | null | undefined): string {
    if (!task) return "";
    const shared = String(task.localRoot || "").trim();
    const desktop = String(task.localRootDesktop || "").trim();
    const mobile = String(task.localRootMobile || "").trim();
    // 移动端读不到盘符/UNC 路径,这类值一律不回退,避免旧配置把手机任务带进死路
    const mobileOk = (v: string): boolean => !!v && !isDesktopFsPath(v);
    return isMobileFrontend()
        ? (mobileOk(mobile) ? mobile : mobileOk(shared) ? shared : mobileOk(desktop) ? desktop : "")
        : (desktop || shared || mobile);
}

/** 是否为「按平台拆开」的任务(任一平台字段非空)。 */
export function hasPlatformScopedRoot(task: PlatformScopedRoot | null | undefined): boolean {
    if (!task) return false;
    return !!(String(task.localRootDesktop || "").trim() || String(task.localRootMobile || "").trim());
}

/** 桌面端才认的路径:盘符(E:\...)或 UNC(\\\\server\\share)。 */
export function isDesktopFsPath(path: string): boolean {
    const p = String(path || "").trim();
    return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** 本端保存目录时该写的字段名:桌面端写 localRootDesktop,移动端写 localRootMobile。 */
export function deviceRootField(): "localRootDesktop" | "localRootMobile" {
    return isMobileFrontend() ? "localRootMobile" : "localRootDesktop";
}

/**
 * 把编辑框里的目录写回任务:只改本平台的专属字段,另一平台的目录保持「手工值」不变。
 *
 * 但另一端如果是「按本端自动推出来」的镜像目录,就跟着一起更新:
 *   桌面端 E:\HOME\BaiduSyncdisk\test  ↔  移动端 /external/sync/E/HOME/BaiduSyncdisk/test
 * 判定为自动值的条件 = 空,或它正好等于旧本端目录推出来的镜像。
 * 手工填过别的目录(比如手机另存到 /data/notes)则不动,避免覆盖用户意图。
 */
export function applyDeviceRoot<T extends PlatformScopedRoot>(task: T, value: string, opts?: {mirrorPeer?: boolean}): T {
    const next = {...task} as T;
    const target = next as PlatformScopedRoot;
    const onMobile = isMobileFrontend();
    const prevThis = deviceLocalRoot(task);
    const trimmed = String(value || "").trim();
    target[deviceRootField()] = trimmed;
    // 只有局域网同步(盘符 ↔ /external/sync)需要联动另一端;OneDrive 等任务保持原行为
    if (!opts?.mirrorPeer) return next;

    // 另一端(非本机)的目录
    const prevOther = String((onMobile ? target.localRootDesktop : target.localRootMobile) || "").trim();
    // 旧本端目录推出来的另一端值:用来判断「这一端是自动值还是手工填的」
    const derivedFromPrev = onMobile
        ? desktopPathFromMirror(prevThis)
        : mirrorPathFromDesktop(prevThis);
    const autoLike = !prevOther || (!!derivedFromPrev && prevOther === derivedFromPrev);

    if (autoLike) {
        if (onMobile) {
            // 移动端编辑 → 能反推成盘符路径就写桌面端,推不出来就保留原值
            const back = desktopPathFromMirror(trimmed);
            if (back) target.localRootDesktop = back;
        } else {
            // 桌面端编辑 → 推移动端镜像(内核路径/UNC 推不出来时清空,免得留着旧值误导)
            target.localRootMobile = mirrorPathFromDesktop(trimmed);
        }
    }
    return next;
}

/** 另一平台(非本机)的目录;没有单独配置时返回空串。用于表单提示「另一端用的是哪个目录」。 */
export function otherPlatformRoot(task: PlatformScopedRoot | null | undefined): { label: string; path: string } {
    if (!task) return {label: "", path: ""};
    const mobile = isMobileFrontend();
    return {
        label: mobile ? "桌面端" : "移动端",
        path: String((mobile ? task.localRootDesktop : task.localRootMobile) || "").trim(),
    };
}

/** 悬浮提示用的完整口径:把另一平台的目录也带上,避免用户误以为被改掉了。 */
export function rootScopeTitle(task: PlatformScopedRoot | null | undefined): string {
    if (!task) return "";
    const desktop = String(task.localRootDesktop || "").trim();
    const mobile = String(task.localRootMobile || "").trim();
    const shared = String(task.localRoot || "").trim();
    const lines: string[] = [];
    if (desktop) lines.push(`桌面端:${desktop}`);
    if (mobile) lines.push(`移动端:${mobile}`);
    if (!desktop && !mobile && shared) lines.push(shared);
    return lines.join("\n");
}