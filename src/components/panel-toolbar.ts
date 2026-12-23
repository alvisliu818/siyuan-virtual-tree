// 侧栏面板工具栏公共组件:统一工具栏的结构/样式/行为。
//
// - 结构:renderPanelToolbar() 生成 block__icons + 品牌标题(可选) + 按钮插槽;
// - 样式:src/styles/panel-toolbar.scss 的 .syfe-toolbar 系列公共类;
// - 行为:mountPanelToolbar() 挂悬停滚轮转横向滚动、右缘固定按钮(sticky +
//   溢出遮缝阴影自适应)、尺寸/内容变化重算,返回句柄供面板 destroy 时清理。
//
// 注意:按钮本身(图标/列表/顺序/事件)不在这里定义,由各面板把自己的按钮 HTML
// 通过 buttons 传入,组件只提供容器结构与通用交互。

export interface PanelToolbarLogo {
    /** 思源图标 id(带不带 # 均可);与 iconHtml 二选一 */
    icon?: string;
    /** 自定义图标 HTML(如 emoji 图标),原样拼入 */
    iconHtml?: string;
    /** 标题文本(纯文本,组件负责转义) */
    text: string;
}

export interface PanelToolbarRenderOptions {
    /** 左侧标题区;不传表示整条工具栏都由按钮占满(如虚拟文档树) */
    logo?: PanelToolbarLogo;
    /** 调用方自行渲染的按钮 HTML(组件不解析、不管理按钮配置) */
    buttons?: string;
    /** 调用方保留的额外类名(用于 querySelector/局部埋点) */
    className?: string;
}

export interface PanelToolbarMountOptions {
    /** 是否启用横向滚动 + 悬停滚轮转横向(默认 true) */
    scroll?: boolean;
}

export interface PanelToolbarHandle {
    /** 手动重算右缘固定按钮的遮缝阴影(按钮重绘后调用) */
    refresh: () => void;
    /** 面板销毁时解除监听与观察器 */
    destroy: () => void;
}

function escapeAttribute(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/**
 * 生成面板工具栏的结构 HTML。
 * 只负责容器、可选标题区与按钮插槽,按钮 HTML 原样拼入。
 */
export function renderPanelToolbar(opts: PanelToolbarRenderOptions = {}): string {
    const classes = ["block__icons", "syfe-toolbar"];
    if (opts.className) classes.push(opts.className);
    const logo = opts.logo
        ? `
                    <div class="block__logo">
                        ${opts.logo.iconHtml || `<svg class="block__logoicon"><use xlink:href="#${escapeAttribute((opts.logo.icon || "").replace(/^#/, ""))}"></use></svg>`}
                        <span class="block__logotext">${escapeAttribute(opts.logo.text)}</span>
                    </div>
                    <span class="fn__flex-1 fn__space"></span>${opts.buttons ? "\n" : ""}`
        : "";
    return `<div class="${classes.join(" ")}">${logo}${opts.buttons || ""}</div>`;
}

/**
 * 给已有工具栏元素挂上公共行为。
 * 按钮结构与事件仍由调用方维护,这里只处理容器级的滚动/右缘固定按钮。
 */
export function mountPanelToolbar(el: HTMLElement, opts: PanelToolbarMountOptions = {}): PanelToolbarHandle {
    el.classList.add("syfe-toolbar");
    const scroll = opts.scroll !== false;
    if (scroll) el.classList.add("syfe-toolbar--scroll");

    const onWheel = (e: WheelEvent) => {
        if (!e.deltaY) return;
        const max = el.scrollWidth - el.clientWidth;
        if (max <= 0) return; // 没有可滚余量:不拦截,让外层滚动
        const before = el.scrollLeft;
        el.scrollLeft = Math.max(0, Math.min(max, before + e.deltaY));
        if (el.scrollLeft !== before) e.preventDefault();
    };

    const refresh = () => {
        const pinRight = el.querySelector(".syfe-toolbar__pin-right") as HTMLElement | null;
        if (!pinRight) return;
        const max = el.scrollWidth - el.clientWidth;
        // 全部放得下或已经滚到最右端时,右缘按钮后方不再有被遮住的按钮,去掉遮缝阴影
        pinRight.classList.toggle("syfe-toolbar__pin-right--end",
            max <= 1 || el.scrollLeft >= max - 1);
    };

    const onScroll = () => refresh();

    if (scroll) {
        el.addEventListener("wheel", onWheel, {passive: false});
        el.addEventListener("scroll", onScroll, {passive: true});
    }

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => refresh());
        resizeObserver.observe(el);
    }

    // 按钮列表重绘(innerHTML 更新)时自动重算;只观察子节点,属性变化不会反过来触发自己
    let mutationObserver: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined") {
        mutationObserver = new MutationObserver(() => refresh());
        mutationObserver.observe(el, {childList: true, subtree: true});
    }

    refresh();

    return {
        refresh,
        destroy() {
            if (scroll) {
                el.removeEventListener("wheel", onWheel);
                el.removeEventListener("scroll", onScroll);
            }
            resizeObserver?.disconnect();
            mutationObserver?.disconnect();
            resizeObserver = undefined;
            mutationObserver = undefined;
        },
    };
}