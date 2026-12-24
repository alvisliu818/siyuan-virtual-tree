// 网页标注浮窗的页签/窗口宿主。
//
// 标注浮窗本身就是独立 HTML（annotation-popup.html），数据可以完整序列化，
// 所以这里用 iframe 承载：页签与思源新窗口都能从 data.popup 重建，不依赖
// 原浮动窗的 DOM。浮窗内的 BroadcastChannel 消息仍由 AnnotationController
// 处理，页签只负责关闭/切换宿主。
import {openTab, openWindow} from "siyuan";

export const ANN_POPUP_TAB_TYPE = "annotationPopup";
const annWindowOpening = new Set<string>();

export interface AnnPopupPayload {
    mode?: "list" | string;
    url: string;
    id?: string;
    listKey?: string;
    items?: any[];
    quote?: string;
    note?: string;
    color?: string;
    tags?: string[];
    kind?: string;
    shot?: string;
    hlOff?: boolean;
    inlineOff?: boolean;
    hover?: boolean;
    draft?: boolean;
    name?: string;
    shape?: string;
    emoji?: string;
    pos?: { x: number; y: number } | null;
    x?: number;
    y?: number;
}

export interface AnnPopupTabData {
    key: string;
    title: string;
    popup: AnnPopupPayload;
}

function popupKey(popup: AnnPopupPayload): string {
    return String(popup.listKey || popup.id || popup.url || "");
}

function popupTitle(popup: AnnPopupPayload): string {
    if (popup.mode === "list") {
        const count = Array.isArray(popup.items) ? popup.items.length : 0;
        return `本页标注 (${count})`;
    }
    if (popup.kind === "point") {
        if (popup.draft) return "新建位置标注";
        return popup.name ? `位置标注 · ${popup.name}` : "位置标注";
    }
    return "标注";
}

function closeTabModel(tab: any): void {
    try {
        if (tab?.parent?.removeTab && tab.id) tab.parent.removeTab(tab.id);
        else tab?.close?.();
    } catch {
        try {
            tab?.close?.();
        } catch {
            // ignore
        }
    }
}

function focusTab(tab: any): void {
    try {
        (tab?.headElement || tab?.tab?.headElement || tab?.parent?.headElement)?.click();
    } catch {
        // ignore
    }
}

/** 打开（或聚焦）标注浮窗页签，返回思源 Tab 实例。 */
export async function openAnnPopupTab(
    plugin: any,
    popup: AnnPopupPayload,
    title?: string,
): Promise<any> {
    const key = popupKey(popup);
    const opened: any[] = plugin.getOpenedTab?.()[ANN_POPUP_TAB_TYPE] || [];
    const exist = opened.find((tab) => String(tab.data?.key || "") === key);
    if (exist) {
        const t = exist.tab || exist.parent;
        try {
            if (t?.data && popup) {
                t.data.popup = popup;
                if (title) t.data.title = title;
            }
        } catch {
            // ignore readonly tab model
        }
        focusTab(t);
        return t;
    }
    return openTab({
        app: plugin.app,
        custom: {
            id: plugin.name + ANN_POPUP_TAB_TYPE,
            icon: popup.mode === "list" ? "iconList" : "iconTag",
            title: title || popupTitle(popup),
            data: {key, title: title || popupTitle(popup), popup} as AnnPopupTabData,
        },
        keepCursor: true,
    } as any);
}

/** 在思源新窗口打开标注浮窗（先建 custom tab，再交给 openWindow 序列化）。 */
export async function openAnnPopupWindow(
    plugin: any,
    popup: AnnPopupPayload,
    title?: string,
): Promise<void> {
    const key = popupKey(popup);
    if (annWindowOpening.has(key)) return;
    annWindowOpening.add(key);
    try {
        const tab = await openAnnPopupTab(plugin, popup, title);
        if (!tab) return;
        openWindow({
            tab,
            width: popup.mode === "list" ? 620 : popup.kind === "point" ? 440 : 520,
            height: popup.mode === "list" ? 720 : popup.kind === "point" ? 720 : 620,
        });
    } finally {
        // openWindow 是同步派发 IPC，给重复消息一点去重窗口即可，不必长期占用
        window.setTimeout(() => annWindowOpening.delete(key), 1500);
    }
}

/** 页签初始化：iframe 载入 annotation-popup.html，浮窗内操作仍走 BroadcastChannel。 */
export function createAnnPopupTabConfig(plugin: any) {
    return {
        type: ANN_POPUP_TAB_TYPE,
        init(this: any) {
            const data = (this.data || {}) as AnnPopupTabData;
            const key = String(data.key || "");
            this.element.classList.add("syfe-ann-popup-tab", "fn__flex-column");

            const detached = /\/window\.html$/.test(window.location.pathname);
            const bar = document.createElement("div");
            bar.className = "syfe-ann-popup-tab__bar";
            bar.innerHTML = `<button class="syfe-ann-popup-tab__act" data-syfe-ann-act="window" title="在思源新窗口打开">窗口</button>`;

            const iframe = document.createElement("iframe");
            iframe.className = "syfe-ann-popup-tab__frame";
            iframe.setAttribute("title", data.title || "标注");
            const payload = {...(data.popup || {} as AnnPopupPayload), embedded: true, popupKey: key};
            const base = window.location.origin + "/plugins/" + plugin.name + "/annotation-popup.html";
            iframe.src = base + "#" + encodeURIComponent(JSON.stringify(payload));

            // 分离窗口已有思源原生页签标题栏，不再叠一条自绘 bar
            if (detached) {
                this.element.append(iframe);
            } else {
                this.element.append(bar, iframe);
            }
            this._syfeTab = this.tab || this.parent;
            this._syfeIframe = iframe;

            const onMessage = (event: MessageEvent) => {
                if (event.data?.syfeAnnPopupClose !== key) return;
                closeTabModel(this._syfeTab || this.tab || this.parent);
            };
            window.addEventListener("message", onMessage);
            this._syfeMessage = onMessage;

            bar.querySelector('[data-syfe-ann-act="window"]')?.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                const tab = this._syfeTab || this.tab || this.parent;
                if (!tab) return;
                openWindow({
                    tab,
                    width: data.popup?.mode === "list" ? 620 : data.popup?.kind === "point" ? 440 : 520,
                    height: data.popup?.mode === "list" ? 720 : data.popup?.kind === "point" ? 720 : 620,
                });
            });
        },
        destroy(this: any) {
            if (this._syfeMessage) window.removeEventListener("message", this._syfeMessage);
            this._syfeIframe?.remove();
        },
    } as any;
}
