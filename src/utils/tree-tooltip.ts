// 虚拟文档树统一自绘提示框(对齐 Obsidian virtual-tree 的提示样式)。
//
// 树上大量行/图标/同步圆点使用原生 title,浏览器提示延迟长、样式不受控,
// 而且同步圆点与行同时带 title 时会叠出两层提示。这里在根容器做事件委托:
//   - 捕获阶段发现带 title 的元素 → 暂存到 data-syfe-tip 并摘掉 title(压掉原生提示)
//   - 悬停 70ms 后在元素上方显示插件自己的气泡,放不下自动翻到下方
//   - 离开元素/滚动/按下/窗口失焦立即隐藏并还原 title,动态重绘后的新节点同样生效
const TIP_ATTR = "data-syfe-tip";

export class TreeTooltip {
    private tip: HTMLDivElement;
    private active: HTMLElement | null = null;
    private activeText = "";
    private showTimer: number | undefined;
    private readonly onOver: (ev: MouseEvent) => void;
    private readonly onOut: (ev: MouseEvent) => void;
    private readonly onHide: () => void;
    private readonly onScroll: () => void;

    constructor(private root: HTMLElement) {
        this.tip = document.createElement("div");
        this.tip.className = "syfe-tree-tooltip";
        this.tip.setAttribute("role", "tooltip");
        document.body.appendChild(this.tip);

        this.onOver = (ev: MouseEvent): void => {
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
            this.showTimer = window.setTimeout(() => this.show(), 70);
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
        const gap = 7;
        const margin = 6;
        let left = rect.left + rect.width / 2 - tw / 2;
        left = Math.max(margin, Math.min(left, window.innerWidth - tw - margin));
        let top = rect.top - th - gap;
        if (top < margin) top = Math.min(rect.bottom + gap, window.innerHeight - th - margin);
        this.tip.style.left = `${Math.round(left)}px`;
        this.tip.style.top = `${Math.round(top)}px`;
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