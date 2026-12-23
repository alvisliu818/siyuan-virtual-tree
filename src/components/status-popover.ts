// 状态栏自绘悬浮弹窗公共组件。
//
// 插件在思源底部状态栏增加的条目（运行情况、局域网同步、保存状态）统一使用这套弹窗：
// 不使用浏览器原生 title 提示，弹窗挂到 body 下 fixed 定位、圆角阴影 + 小箭头，
// 鼠标在条目与弹窗之间移动时保持显示，不自动消失；右上角「查看详情」为真实按钮可点击。
// 样式见 src/styles/status-popover.scss 的 .syfe-status-pop 系列。

export type StatusPopTone = "ok" | "warn" | "error" | "info" | "idle";

export interface StatusPopoverOptions {
    anchor: HTMLElement;
    title: string;
    detailText?: string;
    onDetail?: () => void;
}

export interface StatusPopoverHandle {
    /** 弹窗根节点（已挂到 body） */
    element: HTMLDivElement;
    /** 内容容器，调用方把业务内容放进来 */
    body: HTMLDivElement;
    dot: HTMLSpanElement;
    title: HTMLSpanElement;
    detail: HTMLButtonElement;
    setTone(tone: StatusPopTone): void;
    setTitle(text: string): void;
    setDetailText(text: string): void;
    setDetailVisible(visible: boolean): void;
    show(): void;
    hide(): void;
    reposition(): void;
    isOpen(): boolean;
    destroy(): void;
}

const HIDE_DELAY = 160;

export function mountStatusPopover(opts: StatusPopoverOptions): StatusPopoverHandle {
    const anchor = opts.anchor;
    const pop = document.createElement("div");
    pop.className = "syfe-status-pop";
    pop.setAttribute("role", "tooltip");

    const head = document.createElement("div");
    head.className = "syfe-status-pop__head";
    const dot = document.createElement("span");
    dot.className = "syfe-status-pop__dot";
    dot.dataset.tone = "ok";
    const title = document.createElement("span");
    title.className = "syfe-status-pop__title";
    title.textContent = opts.title;
    const detail = document.createElement("button");
    detail.type = "button";
    detail.className = "syfe-status-pop__detail";
    detail.textContent = opts.detailText || "点击查看详情";
    if (!opts.onDetail) detail.hidden = true;
    else detail.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        handle.hide();
        try {
            opts.onDetail?.();
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 状态栏弹窗详情动作失败:", e);
        }
    });
    head.append(dot, title, detail);

    const body = document.createElement("div");
    body.className = "syfe-status-pop__body";
    pop.append(head, body);
    document.body.appendChild(pop);

    let hideTimer: number | undefined;
    const clearHideTimer = (): void => {
        if (hideTimer !== undefined) {
            window.clearTimeout(hideTimer);
            hideTimer = undefined;
        }
    };

    const position = (): void => {
        if (!pop.classList.contains("is-open")) return;
        const rect = anchor.getBoundingClientRect();
        pop.style.left = "0px";
        pop.style.top = "0px";
        const pw = pop.offsetWidth;
        const ph = pop.offsetHeight;
        const gap = 10;
        const margin = 8;
        let left = rect.left + rect.width / 2 - pw / 2;
        left = Math.max(margin, Math.min(left, window.innerWidth - pw - margin));
        let top = rect.top - ph - gap;
        let below = false;
        if (top < margin) {
            top = Math.min(rect.bottom + gap, window.innerHeight - ph - margin);
            below = true;
        }
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
        const arrowX = Math.max(14, Math.min(pw - 14, rect.left + rect.width / 2 - left));
        pop.style.setProperty("--syfe-status-pop-arrow-x", `${Math.round(arrowX)}px`);
        pop.classList.toggle("is-below", below);
    };

    const show = (): void => {
        clearHideTimer();
        if (anchor.hidden || anchor.offsetParent === null) return;
        pop.classList.add("is-open");
        position();
    };

    const hide = (): void => {
        clearHideTimer();
        pop.classList.remove("is-open");
    };

    const scheduleHide = (): void => {
        clearHideTimer();
        // 给鼠标从状态栏条目移到弹窗（或反向）留出跨缝隙时间；
        // 只要还停在条目或弹窗上就一直显示，不设自动消失定时器。
        hideTimer = window.setTimeout(() => {
            hideTimer = undefined;
            pop.classList.remove("is-open");
        }, HIDE_DELAY);
    };

    const onAnchorEnter = (): void => show();
    const onAnchorLeave = (ev: MouseEvent): void => {
        const to = ev.relatedTarget as Node | null;
        if (to && pop.contains(to)) return;
        scheduleHide();
    };
    const onPopEnter = (): void => clearHideTimer();
    const onPopLeave = (ev: MouseEvent): void => {
        const to = ev.relatedTarget as Node | null;
        if (to && (to === anchor || anchor.contains(to))) return;
        scheduleHide();
    };
    const onResize = (): void => position();
    const onScroll = (ev: Event): void => {
        // 页面主体滚动时跟随定位；弹窗自身内容滚动不受影响
        if (!pop.classList.contains("is-open")) return;
        const target = ev.target;
        if (target instanceof Node && pop.contains(target)) return;
        position();
    };

    anchor.addEventListener("mouseenter", onAnchorEnter);
    anchor.addEventListener("mouseleave", onAnchorLeave);
    pop.addEventListener("mouseenter", onPopEnter);
    pop.addEventListener("mouseleave", onPopLeave);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);

    const handle: StatusPopoverHandle = {
        element: pop,
        body,
        dot,
        title,
        detail,
        setTone(tone: StatusPopTone): void {
            dot.dataset.tone = tone;
            pop.dataset.tone = tone;
        },
        setTitle(text: string): void {
            title.textContent = text;
        },
        setDetailText(text: string): void {
            detail.textContent = text;
        },
        setDetailVisible(visible: boolean): void {
            detail.hidden = !visible;
        },
        show,
        hide,
        reposition: position,
        isOpen(): boolean {
            return pop.classList.contains("is-open");
        },
        destroy(): void {
            clearHideTimer();
            anchor.removeEventListener("mouseenter", onAnchorEnter);
            anchor.removeEventListener("mouseleave", onAnchorLeave);
            pop.removeEventListener("mouseenter", onPopEnter);
            pop.removeEventListener("mouseleave", onPopLeave);
            window.removeEventListener("resize", onResize);
            window.removeEventListener("scroll", onScroll, true);
            pop.remove();
        },
    };
    return handle;
}