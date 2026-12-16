// 移动端「分享到其他应用 / 用其他应用打开」
//
// 思源 Android 端在 WebView 里注入了 window.JSAndroid(见 siyuan-android JSAndroid.java):
//   JSAndroid.shareAsset(url)    → ACTION_SEND 选择器(分享给微信/QQ/邮件…)
//   JSAndroid.openExternal(url)  → ACTION_VIEW,交给系统里能打开该类型的 App
// 两者都只接受 "assets/…" 开头的**工作空间内**资源(内部走 FileProvider 授权)。
//
// 虚拟文档树里的文件可能在工作空间外(如移动端 /external/sync/…),所以先把文件
// 读出来落到 data/assets/.syfe-share/ 下,再把这条 assets 相对路径交给原生桥。
// 落点目录带点前缀,不出现在思源「资源文件」列表里;每次插件启动清一次旧副本。

import {showMessage} from "siyuan";
import {readBinaryFile, writeBinaryFile, readDir, removeFile} from "../api/file";
import {basename} from "./path";
import {deviceMirrorPath} from "./device-mirror";

type NativeShareBridge = {
    shareAsset?: (url: string) => void;
    openExternal?: (url: string) => void;
};

// 中转目录:必须是工作空间内、且在 data/assets 下(FileProvider 只授权这个范围)
const STAGE_DIR = "/data/assets/.syfe-share";
const STAGE_ASSET_PREFIX = "assets/.syfe-share/";

function bridge(): NativeShareBridge | null {
    const b = (window as any).JSAndroid as NativeShareBridge | undefined;
    if (!b) return null;
    if (typeof b.shareAsset !== "function" && typeof b.openExternal !== "function") return null;
    return b;
}

// 当前环境是否支持系统级分享(只有思源 Android 客户端有原生桥;桌面/浏览器返回 false)
export function canShareWithOtherApps(): boolean {
    return !!bridge();
}

// 文件名清洗:去掉 Android/Windows 都不接受的字符,保留中文与扩展名
function safeName(name: string): string {
    const cleaned = (name || "file").replace(/[\\/:*?"<>|\r\n\t]+/g, "_").trim();
    return cleaned.slice(-96) || "file";
}

// 把任意可读文件复制到 assets 中转目录,返回 assets 相对路径
async function stageFile(path: string): Promise<string> {
    // 移动端虚拟文档树里的行仍保留桌面端绝对路径(如 E:\HOME\...),读取前必须先
    // 换算成 /external/sync/<盘符>/... 镜像路径;否则 readBinaryFile 会走原生 Node fs
    // 分支并提示「当前环境不支持访问工作空间外的文件」。桌面端该换算为空操作。
    const bytes = await readBinaryFile(deviceMirrorPath(path));
    const name = `${Date.now().toString(36)}-${safeName(basename(path))}`;
    const target = `${STAGE_DIR}/${name}`;
    await writeBinaryFile(target, bytes);
    return STAGE_ASSET_PREFIX + name;
}

// 分享到其他应用(系统分享选择器:微信 / QQ / 邮件 / 蓝牙…)
export async function shareFileToOtherApps(path: string): Promise<void> {
    const b = bridge();
    if (!b) {
        showMessage("当前环境不支持系统分享(仅思源 Android 客户端可用)", 4000, "error");
        return;
    }
    try {
        showMessage("正在准备分享…", 1500, "info");
        const asset = await stageFile(path);
        // 必须作为 b 的方法调用以保留 this 接收者:Android 注入的 Java 桥方法一旦被
        // 取出成裸函数再调用,WebView 会报 "Java bridge method can't be invoked on a
        // non-injected object"(3.8.x 旧桥为真实 Java 对象时尤其如此)
        if (typeof b.shareAsset === "function") b.shareAsset(asset);
        else if (typeof b.openExternal === "function") b.openExternal(asset);
    } catch (e) {
        showMessage(`分享失败: ${(e as Error)?.message || e}`, 5000, "error");
    }
}

// 用其他应用打开(系统「打开方式」:WPS / 图片查看器 / 视频播放器…)
export async function openFileWithOtherApps(path: string): Promise<void> {
    const b = bridge();
    if (!b) {
        showMessage("当前环境不支持用其他应用打开(仅思源 Android 客户端可用)", 4000, "error");
        return;
    }
    try {
        showMessage("正在准备打开…", 1500, "info");
        const asset = await stageFile(path);
        // 同 shareFileToOtherApps:保留原生桥方法的 this 接收者
        if (typeof b.openExternal === "function") b.openExternal(asset);
        else if (typeof b.shareAsset === "function") b.shareAsset(asset);
    } catch (e) {
        showMessage(`打开失败: ${(e as Error)?.message || e}`, 5000, "error");
    }
}

// 启动时清理中转目录里的旧副本(上次分享留下的,系统 App 早已取走)
export async function cleanupSystemShareStaging(): Promise<void> {
    if (!bridge()) return;
    try {
        const entries = await readDir(STAGE_DIR);
        for (const it of entries || []) {
            if (it?.isDir) continue;
            await removeFile(`${STAGE_DIR}/${it.name}`).catch(() => undefined);
        }
    } catch {
        // 目录不存在(还没分享过)属正常
    }
}