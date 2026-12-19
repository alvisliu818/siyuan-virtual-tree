// Obsidian scrolling 剩余滚动能力的 CM6 侧实现：
// - 页内顶部/底部滚动按钮（overlay，可配置显示在顶部或底部）
// - 阅读模式 Vim 风格快捷键 j/k/d/u/g/G
// 可读行宽、滚动条外观、文件树横向滚动通过 utils/scrolling-prefs.ts 的全局类/CSS 变量生效。
import {EditorView, ViewPlugin} from "@codemirror/view";

export type ScrollButtonsPosition = "top" | "bottom";

/** 在 CM6 编辑器内挂一组回顶/回底按钮；点击不抢编辑器焦点。 */
export function cm6ScrollButtons(position: ScrollButtonsPosition) {
    return ViewPlugin.fromClass(class {
        private readonly dom: HTMLElement;

        constructor(private readonly view: EditorView) {
            this.dom = document.createElement("div");
            this.dom.className = `syfe-scroll-buttons is-${position}`;
            this.dom.contentEditable = "false";
            this.dom.setAttribute("aria-label", "滚动按钮");

            const top = document.createElement("button");
            top.type = "button";
            top.className = "syfe-scroll-buttons__btn";
            top.textContent = "↑";
            top.title = "回到顶部";
            top.addEventListener("mousedown", (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            top.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.scrollTo(0);
            });

            const bottom = document.createElement("button");
            bottom.type = "button";
            bottom.className = "syfe-scroll-buttons__btn";
            bottom.textContent = "↓";
            bottom.title = "跳到底部";
            bottom.addEventListener("mousedown", (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            bottom.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.scrollTo(this.view.scrollDOM.scrollHeight);
            });

            this.dom.appendChild(top);
            this.dom.appendChild(bottom);
            this.view.dom.appendChild(this.dom);
        }

        private scrollTo(top: number): void {
            const scroller = this.view.scrollDOM;
            if (!scroller) return;
            const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            const target = Math.max(0, Math.min(max, top));
            try {
                scroller.scrollTo({top: target, behavior: "smooth"});
            } catch {
                scroller.scrollTop = target;
            }
            // 某些情况下内容高度在下一帧才稳定（图片/代码卡），补一次落到末尾
            if (top > 0) {
                requestAnimationFrame(() => {
                    if (!this.view.dom.isConnected) return;
                    const m = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                    if (scroller.scrollTop < m - 4) scroller.scrollTop = m;
                });
            }
        }

        destroy(): void {
            this.dom.remove();
        }
    });
}

/** 阅读态（readOnly CM6）下 j/k 单行、d/u 半页、g/G 顶/底。 */
export function cm6ReadingScrollShortcuts() {
    return ViewPlugin.fromClass(class {
        private readonly onKeyDown: (e: KeyboardEvent) => void;

        constructor(private readonly view: EditorView) {
            this.onKeyDown = (e: KeyboardEvent) => {
                if (!this.view.state.readOnly) return;
                if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
                const target = e.target as HTMLElement | null;
                if (target && target.closest("input, textarea, select, button, [contenteditable='true']")) return;
                const scroller = this.view.scrollDOM;
                if (!scroller) return;
                const lineHeight = parseFloat(getComputedStyle(this.view.contentDOM).lineHeight || "") || 24;
                const halfPage = Math.max(40, scroller.clientHeight / 2);
                let handled = true;
                switch (e.key) {
                    case "j":
                        scroller.scrollBy({top: lineHeight, behavior: "smooth"});
                        break;
                    case "k":
                        scroller.scrollBy({top: -lineHeight, behavior: "smooth"});
                        break;
                    case "d":
                        scroller.scrollBy({top: halfPage, behavior: "smooth"});
                        break;
                    case "u":
                        scroller.scrollBy({top: -halfPage, behavior: "smooth"});
                        break;
                    case "g":
                        scroller.scrollTo({top: 0, behavior: "smooth"});
                        break;
                    case "G":
                        scroller.scrollTo({top: scroller.scrollHeight, behavior: "smooth"});
                        break;
                    default:
                        handled = false;
                }
                if (handled) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            };
            this.view.dom.addEventListener("keydown", this.onKeyDown, true);
        }

        destroy(): void {
            this.view.dom.removeEventListener("keydown", this.onKeyDown, true);
        }
    });
}

function isVisibleElement(el: HTMLElement): boolean {
    if (!el.isConnected) return false;
    if (el.getClientRects().length === 0) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
}

function isScrollableY(el: HTMLElement): boolean {
    if (!isVisibleElement(el) || el.clientHeight < 40) return false;
    if (el.scrollHeight <= el.clientHeight + 1) return false;
    const overflowY = getComputedStyle(el).overflowY;
    return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

/** 当前页签主滚动容器：优先焦点所在编辑器，其次主区域面积最大的纵向滚动区。 */
export function findActiveScrollContainer(): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const active = document.activeElement as HTMLElement | null;
    const focusedEditor = active?.closest?.(".cm-editor") as HTMLElement | null;
    if (focusedEditor && !focusedEditor.closest(".syfe-cm-codeblock")) {
        const scroller = focusedEditor.querySelector<HTMLElement>(":scope > .cm-scroller");
        if (scroller && isScrollableY(scroller)) return scroller;
    }

    // 主区域优先取 .layout__center；.layout-tab-container 可能是思源原生空页签容器，
    // 位于 DOM 更靠前但内部没有自定义 .syfe-md-tab，不能先于 .layout__center 命中。
    const center = Array.from(document.querySelectorAll<HTMLElement>(".layout__center"))
        .find(isVisibleElement)
        || Array.from(document.querySelectorAll<HTMLElement>(".layout-tab-container"))
            .find(isVisibleElement)
        || null;
    const scope: ParentNode = center ?? document.body;
    const preferred = [
        ".item--focus .syfe-md__content > .cm-editor > .cm-scroller",
        ".item--focus .protyle-content",
        ".item--focus .pdf-viewer-container",
        ".syfe-md__content > .cm-editor > .cm-scroller",
        ".syfe-md__content .vditor-ir",
        ".syfe-md__content .vditor-wysiwyg",
        ".syfe-md__content .vditor-reset",
        ".protyle-content",
        ".pdf-viewer-container",
    ];
    for (const selector of preferred) {
        const candidates = Array.from(scope.querySelectorAll<HTMLElement>(selector));
        for (const el of candidates) {
            if (!el.closest(".syfe-cm-codeblock") && isScrollableY(el)) return el;
        }
    }

    let best: HTMLElement | null = null;
    let bestScore = -1;
    const nodes = Array.from(scope.querySelectorAll<HTMLElement>("*"));
    for (const el of nodes) {
        if (el.closest(".syfe-cm-codeblock, .syfe-hover-editor, .b3-menu, .b3-dialog")) continue;
        if (!isScrollableY(el)) continue;
        const rect = el.getBoundingClientRect();
        const score = Math.max(0, rect.width) * Math.max(0, rect.height);
        if (score > bestScore) {
            best = el;
            bestScore = score;
        }
    }
    return best;
}

/** 顶层命令「回到顶部 / 跳到底部」：作用于当前活动页签的滚动容器。 */
export function scrollActiveViewTo(position: "top" | "bottom", smooth = true): boolean {
    const scroller = findActiveScrollContainer();
    if (!scroller) return false;
    const start = scroller.scrollTop;
    const targetOf = () => position === "top" ? 0 : Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const target = position === "top" ? 0 : Math.max(0, scroller.scrollHeight);
    try {
        scroller.scrollTo({top: target, behavior: smooth ? "smooth" : "auto"});
    } catch {
        scroller.scrollTop = target;
    }
    const settle = () => {
        if (!scroller.isConnected) return;
        const want = targetOf();
        if (Math.abs(scroller.scrollTop - want) > 2) scroller.scrollTop = want;
    };
    if (!smooth) {
        settle();
        return true;
    }
    // 窗口/虚拟桌面不可见时浏览器可能不执行平滑滚动动画：
    // 120ms 内完全没有移动就直接直达目标；800ms 后再兜底一次最终落点（长文档/动态高度）。
    setTimeout(() => {
        if (!scroller.isConnected) return;
        if (Math.abs(scroller.scrollTop - start) <= 1) settle();
    }, 120);
    setTimeout(settle, 800);
    return true;
}