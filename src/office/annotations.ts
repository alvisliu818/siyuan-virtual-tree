import {confirm, openTab, showMessage} from "siyuan";
import type {OfficeToolbarAction} from "./types";
import {
    AnnColor,
    OfficeAnnotation,
    createOfficeAnnotation,
    deleteOfficeAnnotation,
    loadOfficeAnnotations,
    newAnnotationId,
    updateOfficeAnnotation,
} from "./annotation-store";

// Word / PPT 共用的标注层。
//
// 交互参考 siyuan-plugin-browser 的网页标注:
//   选中文字 → 浮出「标注」→ 写批注 → 高亮留在正文 → 侧栏可定位/编辑/删除。
// 与网页标注的区别:
//   - 不往正文里插 <mark>,避免污染 Quill / contenteditable 的可编辑 DOM;
//     高亮是绝对定位的覆盖层,文本本身不被改写,保存 docx/pptx 也不受影响;
//   - 锚点用「目标容器 + quote + 前后文」定位,重新打开文件后自动恢复;
//   - 批注写入思源「Office标注」文档:每条一个锚点列表项 + 嵌套批注项,
//     用户可以在思源里直接编辑批注,插件侧栏负责 Word/PPT 的高亮定位。

export interface AnnTargetRect {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface AnnTarget {
    /** word | s<slide>:t<shape> | s<slide>:slide */
    key: string;
    label: string;
    /** 选区/文本定位的根节点(Word: ql-editor; PPT: 某个文本框) */
    root: HTMLElement;
    /** 高亮覆盖层挂载点(Word: ql-container; PPT: slide) */
    overlay: HTMLElement;
    toOverlayRect(rect: DOMRect): AnnTargetRect;
}

interface AnnOptions {
    path: string;
    /** 右侧标注栏挂载的 flex 容器 */
    host: HTMLElement;
    targets: AnnTarget[];
    /** PPT 用:取当前视口中心的整页目标,给「标注本页」按钮 */
    getSlideTarget?: () => {key: string; quote: string; label: string} | null;
    /** 标注栏展开/收起后,引擎按新宽度重新适配(PPT 的 fitWidth) */
    onPanelToggle?: () => void;
}

interface SelectionInfo {
    targetKey: string;
    label: string;
    quote: string;
    prefix: string;
    suffix: string;
    start: number;
    end: number;
    kind: "text" | "slide";
    rect: DOMRect;
}

const COLORS: AnnColor[] = ["yellow", "green", "blue", "pink", "purple"];

function esc(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function clamp(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, n));
}

function norm(s: string): string {
    return String(s || "").replace(/\s+/g, " ").trim();
}

function escRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fmtTime(ts: number): string {
    try {
        return new Date(ts).toLocaleString("zh-CN", {hour12: false});
    } catch {
        return "";
    }
}

export class OfficeAnnotations {
    private readonly opts: AnnOptions;
    private readonly targets = new Map<string, AnnTarget>();
    private readonly layers = new Map<HTMLElement, HTMLElement>();
    private readonly clickTargets: Array<{el: HTMLElement; click: (e: MouseEvent) => void; up: (e: MouseEvent) => void}> = [];

    private annotations: OfficeAnnotation[] = [];
    private docId = "";
    private panel: HTMLElement;
    private listEl: HTMLElement;
    private countEl: HTMLElement;
    private bubble: HTMLElement;
    private composer: HTMLElement | null = null;
    private popover: HTMLElement | null = null;
    private pending: SelectionInfo | null = null;
    private panelOpen = false;
    private renderTimer = 0;
    private selTimer = 0;
    private disposed = false;
    private resizeObserver: ResizeObserver | null = null;

    private readonly onSelectionChange = () => {
        if (this.disposed) return;
        window.clearTimeout(this.selTimer);
        this.selTimer = window.setTimeout(() => this.refreshSelection(), 30);
    };

    private readonly onDocMouseDown = (e: MouseEvent) => {
        const el = e.target as HTMLElement | null;
        if (!el) return;
        if (this.composer && !this.composer.contains(el)) this.closeComposer();
        if (this.popover && !this.popover.contains(el)) this.closePopover();
        if (this.bubble && !this.bubble.contains(el)) this.hideBubble();
    };

    private readonly onScroll = () => {
        this.hideBubble();
        this.closePopover();
        this.scheduleRender();
    };

    private readonly onResize = () => this.scheduleRender();
    private readonly onInput = () => this.scheduleRender();

    constructor(opts: AnnOptions) {
        this.opts = opts;
        for (const t of opts.targets) this.targets.set(t.key, t);

        this.panel = document.createElement("aside");
        this.panel.className = "syfe-ann-panel syfe-ann-panel--hidden";
        this.panel.innerHTML = `
            <div class="syfe-ann-panel__head">
                <span class="syfe-ann-panel__title">标注 <span class="syfe-ann-panel__count">0</span></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-ann-panel__slide" data-act="slide" title="把当前页作为一条标注">标注本页</button>
                <button class="b3-button b3-button--text syfe-ann-panel__doc" data-act="doc" title="在思源中打开这个文件的标注文档">文档</button>
                <button class="b3-button b3-button--text syfe-ann-panel__refresh" data-act="reload" title="从思源文档重新读取批注">刷新</button>
                <button class="b3-button b3-button--text syfe-ann-panel__close" data-act="close" title="收起标注栏">×</button>
            </div>
            <div class="syfe-ann-panel__hint">选中正文文字后点「标注」；批注写进思源「Office标注」文档，可在思源里直接编辑。</div>
            <div class="syfe-ann-panel__list"></div>`;
        opts.host.appendChild(this.panel);
        this.listEl = this.panel.querySelector(".syfe-ann-panel__list") as HTMLElement;
        this.countEl = this.panel.querySelector(".syfe-ann-panel__count") as HTMLElement;
        this.bindPanel();

        this.bubble = document.createElement("div");
        this.bubble.className = "syfe-ann-bubble";
        this.bubble.style.display = "none";
        this.bubble.innerHTML = `<button type="button" data-act="create">标注</button>`;
        document.body.appendChild(this.bubble);
        this.bubble.addEventListener("mousedown", (e) => e.preventDefault());
        this.bubble.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const btn = (e.target as HTMLElement).closest("[data-act='create']");
            if (!btn || !this.pending) return;
            this.openComposer(this.pending, null);
        });

        for (const target of this.targets.values()) {
            const click = (e: MouseEvent) => this.onTargetClick(target, e);
            const up = (e: MouseEvent) => this.onTargetMouseUp(target, e);
            // capture:Quill 内部对 click 的 stopPropagation 不该挡住高亮点击
            target.root.addEventListener("click", click, true);
            // 部分编辑器会吞掉 click,但 mouseup 通常仍会到达;用它兜底打开批注
            target.root.addEventListener("mouseup", up, true);
            this.clickTargets.push({el: target.root, click, up});
        }

        document.addEventListener("selectionchange", this.onSelectionChange);
        document.addEventListener("mousedown", this.onDocMouseDown, true);
        document.addEventListener("scroll", this.onScroll, true);
        window.addEventListener("resize", this.onResize);
        this.opts.host.addEventListener("input", this.onInput);
        // 页签隐藏时容器尺寸为 0,Range.getClientRects 也是空;切回来时尺寸变化 → 重画
        if (typeof ResizeObserver !== "undefined") {
            this.resizeObserver = new ResizeObserver(() => this.scheduleRender());
            this.resizeObserver.observe(opts.host);
        }
    }

    async load(): Promise<void> {
        await this.reload();
        if (this.annotations.length) this.openPanel();
    }

    /** 从思源文档重读批注(思源里改过批注后点「刷新」) */
    private async reload(): Promise<void> {
        this.annotations = await loadOfficeAnnotations(this.opts.path);
        this.docId = this.annotations.find((a) => a.docId)?.docId || "";
        this.renderAll();
        this.renderPanel();
    }

    private openAnnotationDoc(): void {
        if (!this.docId) {
            showMessage("还没有标注文档;先写一条批注", 3000, "info");
            return;
        }
        const app = (window as any).syfePlugin?.app;
        if (!app) {
            showMessage("无法打开标注文档:缺少思源应用实例", 3000, "error");
            return;
        }
        void openTab({app, doc: {id: this.docId}}).catch((e: any) => {
            showMessage(`打开标注文档失败: ${e?.message || e}`, 4000, "error");
        });
    }

    getToolbarAction(): OfficeToolbarAction {
        return {label: "标注", onClick: () => this.togglePanel()};
    }

    /** 文本变更后由引擎调用:批注锚点可能随编辑移动 */
    refresh(): void {
        this.scheduleRender();
    }

    dispose(): void {
        this.disposed = true;
        window.clearTimeout(this.renderTimer);
        window.clearTimeout(this.selTimer);
        document.removeEventListener("selectionchange", this.onSelectionChange);
        document.removeEventListener("mousedown", this.onDocMouseDown, true);
        document.removeEventListener("scroll", this.onScroll, true);
        window.removeEventListener("resize", this.onResize);
        this.opts.host.removeEventListener("input", this.onInput);
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        for (const c of this.clickTargets) {
            c.el.removeEventListener("click", c.click, true);
            c.el.removeEventListener("mouseup", c.up, true);
        }
        this.clickTargets.length = 0;
        this.panel.remove();
        this.bubble.remove();
        this.closeComposer();
        this.closePopover();
        for (const layer of this.layers.values()) layer.remove();
        this.layers.clear();
    }

    private bindPanel(): void {
        this.panel.addEventListener("click", (e) => {
            const el = e.target as HTMLElement;
            const actEl = el.closest("[data-act]") as HTMLElement | null;
            if (actEl) {
                const act = actEl.dataset.act;
                if (act === "close") {
                    this.closePanel();
                    return;
                }
                if (act === "slide") {
                    this.createSlideAnnotation();
                    return;
                }
                if (act === "doc") {
                    this.openAnnotationDoc();
                    return;
                }
                if (act === "reload") {
                    void this.reload();
                    return;
                }
                const item = el.closest("[data-id]") as HTMLElement | null;
                const id = item?.dataset.id || "";
                if (act === "jump" && id) this.jumpTo(id);
                else if (act === "edit" && id) this.editById(id);
                else if (act === "delete" && id) this.removeById(id);
                return;
            }
            const item = el.closest("[data-id]") as HTMLElement | null;
            if (item?.dataset.id) this.jumpTo(item.dataset.id);
        });
    }

    private togglePanel(): void {
        if (this.panelOpen) this.closePanel();
        else this.openPanel();
    }

    private openPanel(): void {
        this.panelOpen = true;
        this.panel.classList.remove("syfe-ann-panel--hidden");
        this.renderPanel();
        this.scheduleRender();
        this.opts.onPanelToggle?.();
    }

    private closePanel(): void {
        this.panelOpen = false;
        this.panel.classList.add("syfe-ann-panel--hidden");
        this.opts.onPanelToggle?.();
    }

    private renderPanel(): void {
        this.countEl.textContent = String(this.annotations.length);
        const slideBtn = this.panel.querySelector("[data-act='slide']") as HTMLElement | null;
        if (slideBtn) slideBtn.style.display = this.opts.getSlideTarget ? "" : "none";
        const docBtn = this.panel.querySelector("[data-act='doc']") as HTMLElement | null;
        if (docBtn) docBtn.style.display = this.docId ? "" : "none";

        if (!this.annotations.length) {
            this.listEl.innerHTML = `<div class="syfe-ann-panel__empty">还没有标注。<br>选中文字后点浮出的「标注」，或点「标注本页」。</div>`;
            return;
        }

        const rows = this.annotations
            .slice()
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((a) => {
                const note = a.note.trim();
                const quote = a.kind === "slide" ? a.quote : `“${a.quote}”`;
                const label = a.label || this.targets.get(a.target)?.label || "位置已失效";
                return `<div class="syfe-ann-item" data-id="${esc(a.id)}">
                    <span class="syfe-ann-item__dot syfe-ann-c-${a.color}"></span>
                    <div class="syfe-ann-item__main">
                        <div class="syfe-ann-item__quote">${esc(quote)}</div>
                        <div class="syfe-ann-item__note${note ? "" : " is-empty"}">${esc(note || "仅高亮，没有批注文字")}</div>
                        <div class="syfe-ann-item__meta">${esc(label)} · ${esc(fmtTime(a.createdAt))}</div>
                    </div>
                    <div class="syfe-ann-item__ops">
                        <button class="b3-button b3-button--text" data-act="jump" title="定位">定位</button>
                        <button class="b3-button b3-button--text" data-act="edit" title="编辑">编辑</button>
                        <button class="b3-button b3-button--text syfe-ann-danger" data-act="delete" title="删除">删除</button>
                    </div>
                </div>`;
            })
            .join("");
        this.listEl.innerHTML = rows;
    }

    private refreshSelection(): void {
        if (this.disposed || this.composer || this.popover) return;
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || sel.isCollapsed) {
            this.hideBubble();
            return;
        }
        const range = sel.getRangeAt(0);
        const target = this.findTargetForRange(range);
        if (!target) {
            this.hideBubble();
            return;
        }
        const quote = range.toString();
        if (!quote.trim()) {
            this.hideBubble();
            return;
        }
        const start = this.offsetOf(target.root, range.startContainer, range.startOffset);
        const end = this.offsetOf(target.root, range.endContainer, range.endOffset);
        if (start < 0 || end <= start) {
            this.hideBubble();
            return;
        }
        const text = this.textOf(target.root);
        const prefix = text.slice(Math.max(0, start - 40), start);
        const suffix = text.slice(end, Math.min(text.length, end + 40));
        const rect = this.rangeRect(range);
        if (!rect || rect.width < 1) {
            this.hideBubble();
            return;
        }
        this.pending = {
            targetKey: target.key,
            label: target.label,
            quote,
            prefix,
            suffix,
            start,
            end,
            kind: "text",
            rect,
        };
        this.showBubble(rect);
    }

    private findTargetForRange(range: Range): AnnTarget | null {
        let best: AnnTarget | null = null;
        let bestLen = Infinity;
        for (const target of this.targets.values()) {
            try {
                if (!target.root.contains(range.commonAncestorContainer)) continue;
                if (!target.root.contains(range.endContainer)) continue;
            } catch {
                continue;
            }
            const len = (target.root.textContent || "").length;
            if (len < bestLen) {
                best = target;
                bestLen = len;
            }
        }
        return best;
    }

    private showBubble(rect: DOMRect): void {
        const w = 58;
        const left = clamp(rect.left + rect.width / 2 - w / 2, 8, window.innerWidth - w - 8);
        let top = rect.bottom + 8;
        if (top + 34 > window.innerHeight) top = Math.max(8, rect.top - 38);
        this.bubble.style.left = `${Math.round(left)}px`;
        this.bubble.style.top = `${Math.round(top)}px`;
        this.bubble.style.display = "flex";
    }

    private hideBubble(): void {
        this.bubble.style.display = "none";
        this.pending = null;
    }

    private onTargetClick(target: AnnTarget, e: MouseEvent): void {
        if (this.composer || this.popover) return;
        const hit = this.hitTest(target, e.clientX, e.clientY);
        if (!hit) return;
        e.preventDefault();
        e.stopPropagation();
        this.showPopover(hit);
    }

    private onTargetMouseUp(target: AnnTarget, e: MouseEvent): void {
        if (e.button !== 0 || this.composer || this.popover) return;
        const sel = window.getSelection();
        // 拖选文字时不开浮层,避免和“新建标注”抢操作
        if (sel && !sel.isCollapsed) return;
        const hit = this.hitTest(target, e.clientX, e.clientY);
        if (!hit) return;
        this.showPopover(hit);
    }

    private hitTest(target: AnnTarget, x: number, y: number): OfficeAnnotation | null {
        for (let i = this.annotations.length - 1; i >= 0; i--) {
            const ann = this.annotations[i];
            if (ann.target !== target.key || ann.kind === "slide") continue;
            const range = this.resolveRange(target.root, ann);
            if (!range) continue;
            const rects = Array.from(range.getClientRects());
            for (const r of rects) {
                if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return ann;
            }
        }
        return null;
    }

    private openComposer(info: SelectionInfo, existing: OfficeAnnotation | null): void {
        this.closeComposer();
        this.hideBubble();
        this.closePopover();
        const color = existing?.color || "yellow";
        const box = document.createElement("div");
        box.className = "syfe-ann-composer";
        box.innerHTML = `
            <div class="syfe-ann-composer__head">
                <span>${existing ? "编辑标注" : "新建标注"}</span>
                <button class="b3-button b3-button--text" data-act="cancel" title="关闭">×</button>
            </div>
            <div class="syfe-ann-composer__quote">${esc(info.quote.length > 160 ? info.quote.slice(0, 160) + "…" : info.quote)}</div>
            <textarea class="syfe-ann-composer__note" rows="4" placeholder="写下批注…"></textarea>
            <div class="syfe-ann-composer__colors"></div>
            <div class="syfe-ann-composer__foot">
                <span class="syfe-ann-composer__tip">Ctrl+Enter 保存</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text syfe-ann-primary" data-act="save">保存</button>
            </div>`;
        const textarea = box.querySelector(".syfe-ann-composer__note") as HTMLTextAreaElement;
        textarea.value = existing?.note || "";
        const colorsEl = box.querySelector(".syfe-ann-composer__colors") as HTMLElement;
        let picked: AnnColor = color;
        const paintColors = () => {
            colorsEl.innerHTML = COLORS.map((c) => `<button type="button" class="syfe-ann-sw syfe-ann-sw-${c}${c === picked ? " on" : ""}" data-color="${c}" title="${c}"></button>`).join("");
        };
        paintColors();
        colorsEl.addEventListener("click", (e) => {
            const b = (e.target as HTMLElement).closest("[data-color]") as HTMLElement | null;
            if (!b) return;
            const c = b.dataset.color as AnnColor;
            if (COLORS.includes(c)) {
                picked = c;
                paintColors();
            }
        });

        const pos = this.composerPosition(info.rect);
        box.style.left = `${pos.left}px`;
        box.style.top = `${pos.top}px`;
        box.style.width = "340px";
        document.body.appendChild(box);
        this.composer = box;

        const close = () => this.closeComposer();
        box.addEventListener("mousedown", (e) => e.stopPropagation());
        box.addEventListener("click", (e) => {
            const el = e.target as HTMLElement;
            if (!el.closest("[data-act]")) return;
            const act = (el.closest("[data-act]") as HTMLElement).dataset.act;
            if (act === "cancel") close();
            else if (act === "save") void this.saveComposer(info, existing, textarea.value, picked);
        });
        box.addEventListener("keydown", (e) => {
            if (e.key === "Escape") {
                e.preventDefault();
                close();
            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void this.saveComposer(info, existing, textarea.value, picked);
            }
        });
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }

    private composerPosition(rect: DOMRect): {left: number; top: number} {
        const width = 340;
        const height = 230;
        const left = clamp(rect.left, 8, Math.max(8, window.innerWidth - width - 8));
        let top = rect.bottom + 10;
        if (top + height > window.innerHeight) top = Math.max(8, rect.top - height - 10);
        return {left, top};
    }

    private async saveComposer(info: SelectionInfo, existing: OfficeAnnotation | null, note: string, color: AnnColor): Promise<void> {
        const text = note.replace(/\r/g, "").trim();
        const now = Date.now();
        const ann: OfficeAnnotation = existing
            ? {...existing, note: text, color, updatedAt: now}
            : {
                id: newAnnotationId(),
                target: info.targetKey,
                kind: info.kind,
                quote: info.quote,
                prefix: info.prefix,
                suffix: info.suffix,
                start: info.start,
                note: text,
                color,
                createdAt: now,
                updatedAt: now,
                label: info.label,
            };
        try {
            if (existing) {
                // 批注文本没改时不回写批注块,避免覆盖用户在思源里刚编辑的内容
                await updateOfficeAnnotation(this.opts.path, ann, {updateNote: existing.note !== text});
                this.annotations = this.annotations.map((a) => (a.id === existing.id ? ann : a));
                this.docId = ann.docId || this.docId;
            } else {
                const saved = await createOfficeAnnotation(this.opts.path, ann);
                this.annotations = [...this.annotations, saved];
                this.docId = saved.docId || this.docId;
            }
            this.closeComposer();
            this.renderAll();
            this.renderPanel();
            this.openPanel();
        } catch (e) {
            showMessage(`标注保存失败: ${(e as Error)?.message || e}`, 6000, "error");
        }
    }

    private closeComposer(): void {
        if (this.composer) {
            this.composer.remove();
            this.composer = null;
        }
    }

    private showPopover(ann: OfficeAnnotation): void {
        this.closePopover();
        const target = this.targets.get(ann.target);
        if (!target) {
            showMessage("标注锚点已失效，文件结构可能已改变", 4000, "error");
            return;
        }
        const rect = this.annotationRect(target, ann) || target.root.getBoundingClientRect();
        const box = document.createElement("div");
        box.className = "syfe-ann-pop";
        box.innerHTML = `
            <div class="syfe-ann-pop__head">
                <span class="syfe-ann-item__dot syfe-ann-c-${ann.color}"></span>
                <span class="syfe-ann-pop__title">${esc(target.label)}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" data-act="close" title="关闭">×</button>
            </div>
            <div class="syfe-ann-pop__quote">${esc(ann.quote)}</div>
            <div class="syfe-ann-pop__note">${esc(ann.note || "仅高亮，没有批注文字")}</div>
            <div class="syfe-ann-pop__meta">${esc(fmtTime(ann.createdAt))}</div>
            <div class="syfe-ann-pop__foot">
                <button class="b3-button b3-button--text" data-act="edit">编辑</button>
                <button class="b3-button b3-button--text syfe-ann-danger" data-act="delete">删除</button>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" data-act="close">关闭</button>
            </div>`;
        const width = 320;
        const left = clamp(rect.left, 8, Math.max(8, window.innerWidth - width - 8));
        let top = rect.bottom + 8;
        if (top + 190 > window.innerHeight) top = Math.max(8, rect.top - 190 - 8);
        box.style.left = `${left}px`;
        box.style.top = `${top}px`;
        box.style.width = `${width}px`;
        box.addEventListener("mousedown", (e) => e.stopPropagation());
        box.addEventListener("click", (e) => {
            const el = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
            if (!el) return;
            const act = el.dataset.act;
            if (act === "close") this.closePopover();
            else if (act === "edit") this.editById(ann.id);
            else if (act === "delete") this.removeById(ann.id);
        });
        document.body.appendChild(box);
        this.popover = box;
    }

    private closePopover(): void {
        if (this.popover) {
            this.popover.remove();
            this.popover = null;
        }
    }

    private annotationRect(target: AnnTarget, ann: OfficeAnnotation): DOMRect | null {
        if (ann.kind === "slide") return target.root.getBoundingClientRect();
        const range = this.resolveRange(target.root, ann);
        return range ? this.rangeRect(range) : null;
    }

    private editById(id: string): void {
        const ann = this.annotations.find((a) => a.id === id);
        if (!ann) return;
        const target = this.targets.get(ann.target);
        if (!target) {
            showMessage("标注锚点已失效，无法编辑", 4000, "error");
            return;
        }
        const rect = this.annotationRect(target, ann) || target.root.getBoundingClientRect();
        const info: SelectionInfo = {
            targetKey: ann.target,
            label: target.label,
            quote: ann.quote,
            prefix: ann.prefix,
            suffix: ann.suffix,
            start: ann.start || 0,
            end: (ann.start || 0) + ann.quote.length,
            kind: ann.kind,
            rect,
        };
        this.openComposer(info, ann);
    }

    private removeById(id: string): void {
        const ann = this.annotations.find((a) => a.id === id);
        if (!ann) return;
        confirm("删除标注", "确定删除这条标注吗？", () => {
            void this.doRemove(ann);
        }, () => {});
    }

    private async doRemove(ann: OfficeAnnotation): Promise<void> {
        try {
            await deleteOfficeAnnotation(this.opts.path, ann);
            this.annotations = this.annotations.filter((a) => a.id !== ann.id);
            this.closePopover();
            this.renderAll();
            this.renderPanel();
        } catch (e) {
            showMessage(`删除标注失败: ${(e as Error)?.message || e}`, 6000, "error");
        }
    }

    private jumpTo(id: string): void {
        const ann = this.annotations.find((a) => a.id === id);
        if (!ann) return;
        const target = this.targets.get(ann.target);
        if (!target) return;
        const rect = this.annotationRect(target, ann);
        const range = ann.kind === "slide" ? null : this.resolveRange(target.root, ann);
        try {
            if (range) {
                const el = range.startContainer.parentElement;
                el?.scrollIntoView({block: "center", behavior: "smooth"});
            } else {
                target.root.scrollIntoView({block: "center", behavior: "smooth"});
            }
        } catch {
            // 忽略滚动失败
        }
        if (rect) this.showPopover(ann);
    }

    private createSlideAnnotation(): void {
        const t = this.opts.getSlideTarget?.();
        if (!t) return;
        const target = this.targets.get(t.key);
        if (!target) return;
        const rect = target.root.getBoundingClientRect();
        this.openComposer({
            targetKey: t.key,
            label: t.label,
            quote: t.quote,
            prefix: "",
            suffix: "",
            start: 0,
            end: 0,
            kind: "slide",
            rect,
        }, null);
    }

    private scheduleRender(): void {
        if (this.disposed) return;
        window.clearTimeout(this.renderTimer);
        this.renderTimer = window.setTimeout(() => this.renderAll(), 80);
    }

    private renderAll(): void {
        for (const layer of this.layers.values()) layer.textContent = "";
        const slideBadges = new Map<string, number>();
        for (const ann of this.annotations) {
            const target = this.targets.get(ann.target);
            if (!target) continue;
            const layer = this.layerFor(target.overlay);
            if (ann.kind === "slide") {
                const r = target.root.getBoundingClientRect();
                const o = target.toOverlayRect(r);
                const n = slideBadges.get(target.key) || 0;
                slideBadges.set(target.key, n + 1);
                const mark = document.createElement("div");
                mark.className = "syfe-ann-slide-mark";
                mark.style.left = `${Math.max(0, o.x + o.w - 26)}px`;
                mark.style.top = `${Math.max(0, o.y + 8 + n * 22)}px`;
                mark.textContent = "✎";
                mark.title = ann.note || ann.quote;
                layer.appendChild(mark);
                continue;
            }
            const range = this.resolveRange(target.root, ann);
            if (!range) continue;
            const rects = Array.from(range.getClientRects()).filter((r) => r.width >= 1 && r.height >= 1);
            for (const r of rects) {
                const o = target.toOverlayRect(r);
                const mark = document.createElement("div");
                mark.className = `syfe-ann-hl syfe-ann-c-${ann.color}`;
                mark.style.left = `${o.x}px`;
                mark.style.top = `${o.y}px`;
                mark.style.width = `${Math.max(1, o.w)}px`;
                mark.style.height = `${Math.max(1, o.h)}px`;
                mark.dataset.annId = ann.id;
                mark.title = ann.note || ann.quote;
                layer.appendChild(mark);
            }
        }
    }

    private layerFor(overlay: HTMLElement): HTMLElement {
        let layer = this.layers.get(overlay);
        if (!layer) {
            layer = document.createElement("div");
            layer.className = "syfe-ann-layer";
            overlay.appendChild(layer);
            this.layers.set(overlay, layer);
        }
        return layer;
    }

    private textOf(root: HTMLElement): string {
        return root.textContent || "";
    }

    private offsetOf(root: HTMLElement, container: Node, offset: number): number {
        if (container.nodeType === Node.TEXT_NODE && root.contains(container)) {
            let pos = 0;
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
                acceptNode: (n) => (n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
            });
            while (walker.nextNode()) {
                const node = walker.currentNode as Text;
                if (node === container) return pos + Math.min(offset, node.nodeValue?.length || 0);
                pos += node.nodeValue?.length || 0;
            }
            return -1;
        }
        try {
            const r = document.createRange();
            r.selectNodeContents(root);
            r.setEnd(container, offset);
            return r.toString().length;
        } catch {
            return -1;
        }
    }

    private rangeFromOffsets(root: HTMLElement, start: number, end: number): Range | null {
        if (start < 0 || end <= start) return null;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
        });
        let pos = 0;
        let startNode: Text | null = null;
        let endNode: Text | null = null;
        let startOffset = 0;
        let endOffset = 0;
        while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            const len = node.nodeValue?.length || 0;
            const next = pos + len;
            if (!startNode && start >= pos && start <= next) {
                startNode = node;
                startOffset = clamp(start - pos, 0, len);
            }
            if (startNode && end <= next) {
                endNode = node;
                endOffset = clamp(end - pos, 0, len);
                break;
            }
            pos = next;
        }
        if (!startNode || !endNode) return null;
        try {
            const r = document.createRange();
            r.setStart(startNode, startOffset);
            r.setEnd(endNode, endOffset);
            return r;
        } catch {
            return null;
        }
    }

    private resolveRange(root: HTMLElement, ann: OfficeAnnotation): Range | null {
        const text = this.textOf(root);
        if (!text || !ann.quote) return null;
        const hit = this.findQuote(text, ann);
        return hit ? this.rangeFromOffsets(root, hit.start, hit.end) : null;
    }

    private findQuote(text: string, ann: OfficeAnnotation): {start: number; end: number} | null {
        const quote = ann.quote;
        if (!quote) return null;
        const candidates: number[] = [];
        let from = 0;
        while (from <= text.length) {
            const i = text.indexOf(quote, from);
            if (i < 0) break;
            candidates.push(i);
            from = i + Math.max(1, quote.length);
        }
        if (!candidates.length) {
            // 空白差异兜底:把 quote 按空白切开逐段匹配
            const words = quote.trim().split(/\s+/).filter(Boolean).map(escRe);
            if (words.length > 1) {
                const re = new RegExp(words.join("\\s+"), "g");
                let m: RegExpExecArray | null;
                while ((m = re.exec(text))) {
                    candidates.push(m.index);
                    if (re.lastIndex === m.index) re.lastIndex++;
                }
            }
        }
        if (!candidates.length) return null;
        let best = candidates[0];
        let bestScore = -1;
        for (const start of candidates) {
            const before = norm(text.slice(Math.max(0, start - 48), start));
            const after = norm(text.slice(start + quote.length, start + quote.length + 48));
            let score = 0;
            if (ann.prefix && before.endsWith(norm(ann.prefix).slice(-24))) score += 2;
            if (ann.suffix && after.startsWith(norm(ann.suffix).slice(0, 24))) score += 2;
            if (Number.isFinite(ann.start) && Math.abs((ann.start || 0) - start) <= 4) score += 1;
            if (score > bestScore) {
                best = start;
                bestScore = score;
            }
        }
        return {start: best, end: best + quote.length};
    }

    private rangeRect(range: Range): DOMRect {
        const r = range.getBoundingClientRect();
        if (r && (r.width > 0 || r.height > 0)) return r;
        const rects = range.getClientRects();
        if (rects.length) return rects[rects.length - 1];
        return r;
    }
}
