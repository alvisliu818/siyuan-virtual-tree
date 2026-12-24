// 虚拟文档树统一自绘提示框(对齐 Obsidian virtual-tree 的提示样式)。
//
// 树上大量行/图标/同步圆点使用原生 title,浏览器提示延迟长、样式不受控,
// 而且同步圆点与行同时带 title 时会叠出两层提示。这里在根容器做事件委托:
//   - 捕获阶段发现带 title 的元素 → 暂存到 data-syfe-tip 并摘掉 title(压掉原生提示)
//   - 悬停 450ms 后在元素上方显示插件自己的浅色气泡,放不下自动翻到下方并调整箭头
//   - 行本身已有悬停预览卡片时由预览卡片独占展示,避免同一行同时冒出两个框
//   - 离开元素/滚动/按下/窗口失焦立即隐藏并还原 title,动态重绘后的新节点同样生效
const TIP_ATTR = "data-syfe-tip";
const SHOW_DELAY_MS = 450;
const TIP_GAP_PX = 10;
const VIEWPORT_MARGIN_PX = 8;
const ARROW_PADDING_PX = 16;

export class TreeTooltip {
    private tip: HTMLDivElement;
    private active: HTMLElement | null = null;
    private activeText = "";
    private showTimer: number | undefined;
    private readonly onOver: (ev: MouseEvent) => void;
    private readonly onOut: (ev: MouseEvent) => void;
    private readonly onHide: () => void;
    private readonly onScroll: () => void;

    constructor(private root: HTMLElement, private readonly shouldSuppress?: (el: HTMLElement) => boolean, private readonly isEnabled?: () => boolean) {
        this.tip = document.createElement("div");
        this.tip.className = "syfe-tree-tooltip";
        this.tip.setAttribute("role", "tooltip");
        document.body.appendChild(this.tip);

        this.onOver = (ev: MouseEvent): void => {
            // 自绘弹窗关闭时不接管 title，让原生提示照常工作
            if (this.isEnabled && !this.isEnabled()) {
                this.restore();
                this.hideTip();
                return;
            }
            const target = ev.target as Element | null;
            const el = target && (target as HTMLElement).closest
                ? (target as HTMLElement).closest("[title]") as HTMLElement | null
                : null;
            if (!el || !this.root.contains(el)) return;
            const title = (el.getAttribute("title") || "").trim();
            if (!title) return;
            if (el === this.active) return;
            this.restore();
            this.hideTip();
            this.active = el;
            this.activeText = title;
            // 摘掉原生 title,避免浏览器延迟后弹出系统提示叠在自绘气泡上
            el.setAttribute(TIP_ATTR, title);
            el.removeAttribute("title");
            this.showTimer = window.setTimeout(() => this.show(), SHOW_DELAY_MS);
        };
        this.onOut = (ev: MouseEvent): void => {
            if (!this.active) return;
            const to = ev.relatedTarget as Node | null;
            if (to && (to === this.active || this.active.contains(to))) return;
            this.restore();
            this.hideTip();
        };
        this.onHide = (): void => {
            this.restore();
            this.hideTip();
        };
        this.onScroll = (): void => {
            if (this.tip.classList.contains("is-visible")) this.hideTip();
        };

        root.addEventListener("mouseover", this.onOver, true);
        root.addEventListener("mouseout", this.onOut, true);
        root.addEventListener("pointerdown", this.onHide, true);
        root.addEventListener("scroll", this.onScroll, true);
        window.addEventListener("blur", this.onHide);
        window.addEventListener("resize", this.onHide);
    }

    private show(): void {
        const el = this.active;
        if (!el || !el.isConnected || !this.root.contains(el)) return;
        if (this.isEnabled && !this.isEnabled()) return;
        // 行已有悬停预览卡片时,小气泡主动让位;title 仍由 onOver 摘掉,避免原生提示叠出来
        if (this.shouldSuppress?.(el)) return;
        const text = this.activeText;
        if (!text) return;
        this.tip.textContent = text;
        this.place(el);
        this.tip.classList.add("is-visible");
    }

    private place(el: HTMLElement): void {
        const rect = el.getBoundingClientRect();
        // 先放到视口内测宽高(极端长文本会换行)
        this.tip.style.left = "0px";
        this.tip.style.top = "0px";
        const tw = this.tip.offsetWidth;
        const th = this.tip.offsetHeight;
        let left = rect.left + rect.width / 2 - tw / 2;
        left = Math.max(VIEWPORT_MARGIN_PX, Math.min(left, window.innerWidth - tw - VIEWPORT_MARGIN_PX));
        let top = rect.top - th - TIP_GAP_PX;
        let below = false;
        if (top < VIEWPORT_MARGIN_PX) {
            top = Math.min(rect.bottom + TIP_GAP_PX, window.innerHeight - th - VIEWPORT_MARGIN_PX);
            below = true;
        }
        this.tip.style.left = `${Math.round(left)}px`;
        this.tip.style.top = `${Math.round(top)}px`;
        const anchorX = rect.left + rect.width / 2 - left;
        const arrowX = Math.max(ARROW_PADDING_PX, Math.min(tw - ARROW_PADDING_PX, anchorX));
        this.tip.style.setProperty("--syfe-tree-tooltip-arrow-x", `${Math.round(arrowX)}px`);
        this.tip.classList.toggle("is-below", below);
    }

    private restore(): void {
        if (this.showTimer !== undefined) {
            window.clearTimeout(this.showTimer);
            this.showTimer = undefined;
        }
        const el = this.active;
        this.active = null;
        this.activeText = "";
        if (!el) return;
        const saved = el.getAttribute(TIP_ATTR);
        if (saved && !el.hasAttribute("title")) el.setAttribute("title", saved);
        el.removeAttribute(TIP_ATTR);
    }

    private hideTip(): void {
        if (this.showTimer !== undefined) {
            window.clearTimeout(this.showTimer);
            this.showTimer = undefined;
        }
        this.tip.classList.remove("is-visible");
    }

    destroy(): void {
        this.restore();
        this.hideTip();
        this.root.removeEventListener("mouseover", this.onOver, true);
        this.root.removeEventListener("mouseout", this.onOut, true);
        this.root.removeEventListener("pointerdown", this.onHide, true);
        this.root.removeEventListener("scroll", this.onScroll, true);
        window.removeEventListener("blur", this.onHide);
        window.removeEventListener("resize", this.onHide);
        try { this.tip.remove(); } catch { /* 忽略 */ }
    }
}