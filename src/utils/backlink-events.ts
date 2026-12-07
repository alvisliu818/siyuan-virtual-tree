// 双链刷新事件总线:
// - 同窗口走 window 自定义事件(页签内嵌面板 / 侧边 dock 都能收到)
// - 跨窗口走 BroadcastChannel(思源多窗口各自独立 JS 上下文,window 事件过不去)
// 事件只是「通知」,缓存失效与重扫由各面板自己完成,避免面板关闭后仍有人持有旧数据。
export const BACKLINK_REFRESH_EVENT = "syfe:backlink-refresh";

// 事件语义:
//   save   —— 文件保存(路径是保存的源文件;面板按「是否引用当前目标」增量更新)
//   target —— 向目标文件插入了新引用(路径是目标文件;该目标的前端面板全量重扫)
//   all    —— 文件系统结构变化(新建/删除/改名/移动/同步),所有面板全量失效
export type BacklinkRefreshKind = "save" | "target" | "all";

export interface BacklinkRefreshDetail {
    path?: string;
    kind?: BacklinkRefreshKind;
    all?: boolean;
    indexChanged?: boolean;
    nonce?: string;
}

interface RefreshHub {
    listeners: Set<(detail: BacklinkRefreshDetail) => void>;
    channel: BroadcastChannel | null;
}

const HUB_KEY = "__syfeBacklinkRefreshHub";
const CHANNEL_NAME = "syfe:backlink-refresh";

function normalizeDetail(raw: unknown): BacklinkRefreshDetail | null {
    if (!raw || typeof raw !== "object") return null;
    const value = raw as Record<string, unknown>;
    const path = typeof value.path === "string" ? value.path : "";
    const all = value.all === true;
    const kind = value.kind === "save" || value.kind === "target" || value.kind === "all"
        ? value.kind
        : (all ? "all" : "target");
    if (!path && !all && kind !== "all") return null;
    return {
        path,
        kind,
        all: all || kind === "all",
        indexChanged: value.indexChanged === true,
        nonce: typeof value.nonce === "string" ? value.nonce : "",
    };
}

// hub 挂 window:webpack 分块可能把本模块求值多份,模块级单例会各建各的
// BroadcastChannel,同窗口面板就会收到两遍事件。所有副本共用 window 上这一个 hub。
function hubOf(): RefreshHub {
    const w = window as any;
    if (!w[HUB_KEY]) {
        const listeners = new Set<(detail: BacklinkRefreshDetail) => void>();
        let channel: BroadcastChannel | null = null;
        try {
            if (typeof BroadcastChannel !== "undefined") {
                channel = new BroadcastChannel(CHANNEL_NAME);
                channel.onmessage = (e: MessageEvent) => {
                    const detail = normalizeDetail(e.data);
                    if (!detail) return;
                    listeners.forEach(cb => {
                        try {
                            cb(detail);
                        } catch (err) {
                            console.warn("[syfe-backlink] 跨窗口刷新回调出错:", err);
                        }
                    });
                };
            }
        } catch {
            // 浏览器不支持 / 被策略禁用:退化为单窗口事件
            channel = null;
        }
        w[HUB_KEY] = {listeners, channel};
    }
    return w[HUB_KEY] as RefreshHub;
}

export function emitBacklinkRefresh(path: string, opts?: {kind?: BacklinkRefreshKind; indexChanged?: boolean}): void {
    const kind = opts?.kind || "target";
    const detail: BacklinkRefreshDetail = {
        path: path || "",
        kind,
        all: kind === "all",
        indexChanged: opts?.indexChanged === true || kind === "all",
        nonce: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    };
    try {
        window.dispatchEvent(new CustomEvent(BACKLINK_REFRESH_EVENT, {detail}));
    } catch {
        // 非浏览器环境忽略
    }
    try {
        hubOf().channel?.postMessage(detail);
    } catch {
        // BroadcastChannel 已关闭 / 序列化失败:同窗口事件已生效
    }
}

/** 文件系统结构变化(新建/删除/改名/移动/同步落盘):所有面板全量失效并重建索引 */
export function emitBacklinkRefreshAll(): void {
    emitBacklinkRefresh("", {kind: "all", indexChanged: true});
}

/** 订阅刷新事件;返回注销函数。同窗口与跨窗口事件都会走同一个回调。 */
export function subscribeBacklinkRefresh(cb: (detail: BacklinkRefreshDetail) => void): () => void {
    const hub = hubOf();
    hub.listeners.add(cb);
    const onWindow = (e: Event) => {
        const detail = normalizeDetail((e as CustomEvent).detail);
        if (!detail) return;
        try {
            cb(detail);
        } catch (err) {
            console.warn("[syfe-backlink] 刷新回调出错:", err);
        }
    };
    window.addEventListener(BACKLINK_REFRESH_EVENT, onWindow);
    return () => {
        hub.listeners.delete(cb);
        window.removeEventListener(BACKLINK_REFRESH_EVENT, onWindow);
    };
}
