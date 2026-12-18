// CM6 块级时间标签（tracetime 的显示层）。
//
// 每个块（标题/段落/代码块/列表/表格…）右侧显示「最后编辑时间」。
// overlay 挂在 .cm-editor 上，用 coordsAtPos 把块内代表位置换算成编辑器内坐标；
// 只渲染可视区内的块，滚动/改窗/文档变化时重算。
import type {Extension} from "@codemirror/state";
import {EditorView, ViewPlugin, type ViewUpdate} from "@codemirror/view";
import {
    ensureTracetimeBlocks,
    formatTraceBlockTime,
    getTraceBlockSettings,
    getTracetimeBlocks,
    noteTracetimeDoc,
} from "../utils/tracetime-blocks";

const REFRESH_EVENT = "syfe-tracetime-refresh";
const liveViews = new Set<{refresh: () => void}>();

/** 设置变更后通知所有已挂载的编辑视图重绘标签。 */
export function refreshTracetimeLabels(): void {
    for (const v of liveViews) v.refresh();
    window.dispatchEvent(new CustomEvent(REFRESH_EVENT));
}

interface Label {
    text: string;
    top: number;
    right: number;
}

export function cm6TracetimeLabels(opts: {path: string}): Extension {
    return ViewPlugin.fromClass(class {
        private overlay: HTMLElement;
        private destroyed = false;
        private onScroll = () => this.schedule(this.view);
        private onRefresh = () => this.schedule(this.view);

        constructor(private view: EditorView) {
            this.overlay = document.createElement("div");
            this.overlay.className = "syfe-tracetime-overlay";
            view.dom.appendChild(this.overlay);
            view.dom.dataset.syfeTracetimePath = opts.path;
            view.scrollDOM.addEventListener("scroll", this.onScroll, {passive: true});
            window.addEventListener(REFRESH_EVENT, this.onRefresh);
            liveViews.add(this);
            ensureTracetimeBlocks(opts.path, view.state.doc.toString());
            this.schedule(view);
        }

        refresh(): void {
            this.repaintNow();
        }

        update(u: ViewUpdate): void {
            if (u.docChanged) {
                noteTracetimeDoc(opts.path, u.view.state.doc.toString());
                // noteTracetimeDoc 有 320ms 合并窗口，等重算完成再补一次重绘
                window.setTimeout(() => {
                    if (!this.destroyed) this.repaintNow();
                }, 380);
            }
            if (u.docChanged || u.viewportChanged || u.geometryChanged) this.schedule(u.view);
        }

        destroy(): void {
            this.destroyed = true;
            liveViews.delete(this);
            this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
            window.removeEventListener(REFRESH_EVENT, this.onRefresh);
            this.overlay.remove();
        }

        private schedule(view: EditorView): void {
            view.requestMeasure({
                read: () => this.measure(view),
                write: (labels) => this.paint(labels),
            });
        }

        /** 数据层重算后直接重绘（不依赖 rAF，后台窗口/隐藏页签也能刷新）。 */
        private repaintNow(): void {
            if (this.destroyed) return;
            this.paint(this.measure(this.view));
        }

        private measure(view: EditorView): Label[] {
            if (this.destroyed) return [];
            const settings = getTraceBlockSettings();
            if (!settings.enabled) return [];
            const blocks = getTracetimeBlocks(opts.path);
            if (!blocks.length) return [];
            const editorRect = view.dom.getBoundingClientRect();
            // 非活动页签被 display:none 时 rect 全 0，别把标签堆到 (0,0)
            if (!editorRect.width || !editorRect.height) return [];
            const labels: Label[] = [];
            const seen = new Set<string>();
            for (const range of view.visibleRanges) {
                for (const b of blocks) {
                    if (b.to <= range.from || b.from >= range.to) continue;
                    const key = `${b.hash}:${b.from}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    let pos = b.from;
                    if (settings.vertical === "end") pos = Math.max(b.from, Math.min(b.to - 1, view.state.doc.length));
                    else if (settings.vertical === "middle") pos = Math.floor((b.from + b.to) / 2);
                    const coords = view.coordsAtPos(Math.min(pos, view.state.doc.length));
                    if (!coords) continue;
                    const top = coords.top - editorRect.top;
                    if (top < -24 || top > editorRect.height + 24) continue;
                    // 右缘锚在内容区右边界内 8px；内容超宽时贴可视区右缘。
                    const contentRight = view.contentDOM.getBoundingClientRect().right - editorRect.left;
                    const right = Math.max(8, Math.min(contentRight, editorRect.width) - 8);
                    labels.push({
                        text: formatTraceBlockTime(b.c, settings),
                        top: top + (coords.bottom - coords.top) / 2,
                        right,
                    });
                }
            }
            return labels;
        }

        private paint(labels: Label[]): void {
            if (this.destroyed) return;
            const settings = getTraceBlockSettings();
            this.overlay.textContent = "";
            this.overlay.style.setProperty("--syfe-tracetime-size", `${settings.fontSize}px`);
            this.overlay.classList.toggle("is-compact", settings.compact);
            for (const label of labels) {
                const el = document.createElement("span");
                el.className = "syfe-tracetime-label";
                el.textContent = label.text;
                el.style.top = `${Math.round(label.top)}px`;
                el.style.right = `${Math.max(0, Math.round(this.overlay.clientWidth - label.right))}px`;
                el.title = label.text;
                this.overlay.appendChild(el);
            }
        }
    });
}