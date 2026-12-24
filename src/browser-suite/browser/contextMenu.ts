import { Menu } from "siyuan";
import type { IContextMenuParams, IWebviewTag } from "../types";
import { copyText } from "../utils/dom";

/**
 * 浏览器插件菜单单例。
 *
 * webview 是独立 document：在里面右键时宿主 document 收不到 contextmenu，
 * SiYuan Menu 自带的「点外部关闭」因此失效，旧菜单会叠在新菜单后面。
 * 这里统一登记菜单，并在宿主右键 / webview context-menu 时显式 close。
 */
let activeMenu: Menu | null = null;

export function closeActiveBrowserMenu(): void {
    const m = activeMenu;
    activeMenu = null;
    if (!m) return;
    // 运行时 Menu 实例没有 close()（只有 remove/removeImmediately），
    // 之前调 close() 被 try/catch 静默吞掉，正是右键关不掉菜单的根因。
    const anyMenu = m as any;
    try {
        if (typeof anyMenu.removeImmediately === "function") anyMenu.removeImmediately();
        else if (typeof anyMenu.remove === "function") anyMenu.remove();
        else if (typeof (m as any).close === "function") (m as any).close();
    } catch {}
}

export function trackBrowserMenu(menu: Menu): void {
    closeActiveBrowserMenu();
    activeMenu = menu;
}

// 不用 window 全局标志：插件 reload 时 window 不重建，全局标志会让新模块
// 拿不到事件监听；重复绑定只会多关一次已经关闭的旧菜单，无副作用。
if (typeof document !== "undefined") {
    // 右键点在 webview/宿主任意位置都先关掉本插件上一个菜单
    document.addEventListener("contextmenu", () => closeActiveBrowserMenu(), true);
    // 左键点菜单外也兜底（SiYuan 自己有关闭逻辑，这里只处理本插件登记的菜单）
    document.addEventListener("pointerdown", (e) => {
        const m = activeMenu;
        if (!m) return;
        const target = e.target as Node | null;
        if (target && m.element && !m.element.contains(target)) closeActiveBrowserMenu();
    }, true);
}

/** 扩展（如 SiYuan Clip）经 SW 注册的 contextMenus 项，宿主右键菜单代为展示 */
export interface IExtensionMenuItem {
    /** contextMenus.create 的 id */
    id: string;
    /** 本地化标题（SW 里 chrome.i18n 解析后的） */
    title: string;
    /** 所属扩展的 electronId + path（触发用） */
    electronId: string;
    extPath: string;
}

/**
 * 在 webview 上触发 context-menu 事件时弹出菜单。
 * 思源插件运行在 Electron 渲染进程中，`Menu` 由 siyuan 注入。
 */
export function showWebViewContextMenu(
    webview: IWebviewTag,
    params: IContextMenuParams,
    i18n: Record<string, string>,
    callbacks: {
        openInNewTab?: (url: string) => void;
        saveAs?: (url: string, suggestedName?: string) => void;
        /** 保存完整页面为 MHTML 单文件（含样式/图片） */
        savePageMhtml?: () => void;
        /** 复制右键处元素为带内联样式的 HTML */
        copyElement?: (x: number, y: number) => void;
        copyImage?: (src: string) => void;
        excerpt?: (mode: "article" | "part") => void;
        /** 标注到思源：有选区→选中文字，无选区→整页（右键菜单入口） */
        annotate?: (hasSelection: boolean) => void;
        /** 在右键位置添加相对页面定位的位置标注 */
        annotatePoint?: (x: number, y: number) => void;
        /** 右键已保存的位置标注圆点 → 进入拖动模式 */
        dragPoint?: (id: string) => void;
        /** 点击扩展菜单项（触发 SW 的 onClicked） */
        onExtensionMenuItem?: (item: IExtensionMenuItem) => void;
    },
    /** 扩展注册的菜单项（预热缓存；空则不显示扩展区） */
    extensionItems: IExtensionMenuItem[] = [],
): void {
    const menu = new Menu("sy-browser-ctx-menu");
    if (!menu) return;
    trackBrowserMenu(menu);

    const hasLink = !!String(params.linkURL || "").trim();
    const hasImage = params.mediaType === "image" && !!String(params.srcURL || "").trim();
    const hasSelection = !!String(params.selectionText || "").trim();
    let canBack = true;
    let canForward = true;
    try {
        if (typeof (webview as any).canGoBack === "function") canBack = !!(webview as any).canGoBack();
        if (typeof (webview as any).canGoForward === "function") canForward = !!(webview as any).canGoForward();
    } catch {}

    // ① 导航区：不可后退/前进时置灰，避免点了没反应
    menu.addItem({
        id: "back",
        iconHTML: iconBack(),
        label: i18n.back || "后退",
        disabled: !canBack,
        click: () => webview.goBack(),
    });
    menu.addItem({
        id: "forward",
        iconHTML: iconForward(),
        label: i18n.forward || "前进",
        disabled: !canForward,
        click: () => webview.goForward(),
    });
    menu.addItem({
        id: "reload",
        iconHTML: iconReload(),
        label: i18n.reload || "刷新",
        click: () => webview.reload(),
    });
    menu.addSeparator();

    // ② 当前上下文区：链接 / 图片 / 选中文字，只在真正命中时出现，避免空项干扰
    let hasContextSection = false;
    if (hasLink) {
        menu.addItem({
            id: "openInNewTab",
            iconHTML: iconTab(),
            label: i18n.openInNewTab || "在新标签页中打开",
            click: () => callbacks.openInNewTab?.(params.linkURL),
        });
        menu.addItem({
            id: "copyLink",
            iconHTML: iconCopy(),
            label: i18n.copyLink || "复制链接",
            click: () => copyText(params.linkURL),
        });
        hasContextSection = true;
    }
    if (hasImage) {
        menu.addItem({
            id: "copyImage",
            iconHTML: iconCopy(),
            label: i18n.copyImage || "复制图片",
            click: () => callbacks.copyImage?.(params.srcURL),
        });
        menu.addItem({
            id: "saveImage",
            iconHTML: iconSave(),
            label: i18n.saveImageAs || "图片另存为…",
            click: () => callbacks.saveAs?.(params.srcURL),
        });
        hasContextSection = true;
    }
    if (hasSelection) {
        menu.addItem({
            id: "copySelection",
            iconHTML: iconCopy(),
            label: i18n.copySelection || "复制选中文字",
            click: () => copyText(params.selectionText),
        });
        hasContextSection = true;
    }
    if (hasContextSection) menu.addSeparator();

    // ③ 页面工具区：另存为 / MHTML 归档 / 复制元素 HTML
    if (!hasLink && !hasImage && params.pageURL) {
        menu.addItem({
            id: "savePage",
            iconHTML: iconSave(),
            label: i18n.savePageAs || "页面另存为…",
            click: () => callbacks.saveAs?.(params.pageURL),
        });
    }
    menu.addItem({
        id: "savePageMhtml",
        iconHTML: iconArchive(),
        label: i18n.savePageLocal || "保存为 MHTML…",
        click: () => callbacks.savePageMhtml?.(),
    });
    const guestX = Number.isFinite(Number(params.guestX)) ? Number(params.guestX) : Number(params.x) || 0;
    const guestY = Number.isFinite(Number(params.guestY)) ? Number(params.guestY) : Number(params.y) || 0;
    menu.addItem({
        id: "copyElementHtml",
        iconHTML: iconCode(),
        label: i18n.copyElementHtml || "复制元素为带样式 HTML",
        click: () => callbacks.copyElement?.(guestX, guestY),
    });
    menu.addSeparator();

    // ④ 思源协作区：摘录 / 标注，按选区动态调整顺序和文案
    menu.addItem({
        id: "excerptArticle",
        iconHTML: iconExcerpt(),
        label: i18n.excerpt || "摘录到思源",
        click: () => callbacks.excerpt?.("article"),
    });
    if (hasSelection) {
        menu.addItem({
            id: "excerptPart",
            iconHTML: iconExcerpt(),
            label: i18n.excerptSelection || "摘录选区到剪贴板",
            click: () => callbacks.excerpt?.("part"),
        });
    }
    menu.addItem({
        id: "annotate",
        iconHTML: iconAnnotate(),
        label: hasSelection
            ? (i18n.annotateSelection || "标注选中文字")
            : (i18n.annotatePageMenu || "标注此页"),
        click: () => callbacks.annotate?.(hasSelection),
    });
    // 相对页面位置标注：网页或本地 file:// 页面任意位置（含链接/图片）右键都可添加
    if (params.pageURL) {
        menu.addItem({
            id: "annotatePoint",
            iconHTML: iconPoint(),
            label: i18n.annotatePointMenu || "在此处添加位置标注",
            click: () => callbacks.annotatePoint?.(guestX, guestY),
        });
    }
    // 已保存位置标注圆点：提供「拖动」入口（坐标由页内脚本跟随指针，点击放下后持久化）
    if (params.pointId) {
        menu.addItem({
            id: "dragPoint",
            iconHTML: iconDrag(),
            label: i18n.dragPointMenu || "拖动",
            click: () => callbacks.dragPoint?.(String(params.pointId)),
        });
    }

    // ⑤ 扩展菜单区（如 SiYuan Clip 经 SW 注册的菜单项）
    if (extensionItems.length > 0) {
        menu.addSeparator();
        for (const item of extensionItems) {
            menu.addItem({
                id: "ext-" + item.id,
                iconHTML: iconPuzzle(),
                label: item.title,
                click: () => callbacks.onExtensionMenuItem?.(item),
            });
        }
    }

    // ⑥ 开发者区：独立分组并用不同图标区分「查看源代码」与「检查元素」
    menu.addSeparator();
    menu.addItem({
        id: "viewSource",
        iconHTML: iconCode(),
        label: i18n.viewSource || "查看网页源代码",
        click: async () => {
            const url = webview.getURL();
            if (url) {
                callbacks.openInNewTab?.("view-source:" + url);
            }
        },
    });
    menu.addItem({
        id: "inspect",
        iconHTML: iconInspect(),
        label: i18n.inspect || "检查元素",
        click: () => {
            try {
                webview.openDevTools();
            } catch (e) {
                console.warn("openDevTools failed", e);
            }
        },
    });

    menu.open({
        x: params.x,
        y: params.y,
    });
}

// 内联 SVG 图标
const iconBack = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>`;
const iconForward = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z"/></svg>`;
const iconReload = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M17.65 6.35A7.958 7.958 0 0012 4a8 8 0 108 8h-2a6 6 0 11-6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>`;
const iconTab = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 3H5c-1.11 0-2 .89-2 2v14a2 2 0 002 2h14c1.11 0 2-.89 2-2V5a2 2 0 00-2-2zm0 16H5V5h14v14z"/></svg>`;
const iconCopy = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M16 1H4a2 2 0 00-2 2v14h2V3h12V1zm3 4H8a2 2 0 00-2 2v14a2 2 0 002 2h11a2 2 0 002-2V7a2 2 0 00-2-2zm0 16H8V7h11v14z"/></svg>`;
const iconSave = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M17 3H5a2 2 0 00-2 2v14a2 2 0 002 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16a3 3 0 110-6 3 3 0 010 6zm3-10H5V5h10v4z"/></svg>`;
const iconArchive = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`;
const iconCode = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0L19.2 12l-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`;
const iconExcerpt = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-5 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z"/></svg>`;
const iconAnnotate = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 000-1.41l-2.34-2.34a.996.996 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;
const iconInspect = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M20 8h-2.81c-.45-.78-1.07-1.45-1.82-1.96L17 4.41 15.59 3l-2.17 2.17C12.96 5.06 12.49 5 12 5s-.96.06-1.41.17L8.41 3 7 4.41l1.62 1.63C7.88 6.55 7.26 7.22 6.81 8H4v2h2.09c-.05.33-.09.66-.09 1v1H4v2h2v1c0 .34.04.67.09 1H4v2h2.81c1.04 1.79 2.97 3 5.19 3s4.15-1.21 5.19-3H20v-2h-2.09c.05-.33.09-.66.09-1v-1h2v-2h-2v-1c0-.34-.04-.67-.09-1H20V8zm-6 8h-4v-2h4v2zm0-4h-4v-2h4v2z"/></svg>`;
const iconPoint = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11z"/><circle cx="12" cy="10" r="2.6" fill="currentColor" stroke="none"/></svg>`;
const iconDrag = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M10 9h4V6h3l-5-5-5 5h3v3zm-1 1H6V7l-5 5 5 5v-3h3v-4zm14 2-5-5v3h-3v4h3v3l5-5zm-9 3h-4v3H7l5 5 5-5h-3v-3z"/></svg>`;
const iconPuzzle = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M20.5 11H19V7a2 2 0 0 0-2-2h-4V3.5A2.5 2.5 0 0 0 10.5 1 2.5 2.5 0 0 0 8 3.5V5H4a2 2 0 0 0-2 2v3.8h1.5A2.7 2.7 0 0 1 6.2 13.5 2.7 2.7 0 0 1 3.5 16.2H2V20a2 2 0 0 0 2 2h3.8v-1.5A2.7 2.7 0 0 1 10.5 17.8a2.7 2.7 0 0 1 2.7 2.7V22H17a2 2 0 0 0 2-2v-4h1.5a2.5 2.5 0 0 0 2.5-2.5 2.5 2.5 0 0 0-2.5-2.5z"/></svg>`;
