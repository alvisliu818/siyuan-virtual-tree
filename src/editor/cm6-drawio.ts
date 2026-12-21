// CM6 的 Draw.io 预览：接管 ```drawio 代码块与独占一行的 ![[diagram.drawio(#Page)]] 嵌入。
// 渲染使用 utils/drawio.ts 的离线 SVG 渲染器；点击卡片打开交互预览（缩放/平移/分页/导出），
// 代码块可直接在在线编辑器里改完后写回 fence。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {basename, dirname} from "../utils/path";
import {resolveWikilink} from "../utils/wikilink";
import {openWithExternalApp} from "../utils/external-app";
import {
    makeDrawioViewerHeightComment,
    parseDrawioXml,
    parseDrawioViewerHeightComment,
    readDrawioXmlFromPath,
    renderDrawioPageSVG,
} from "../utils/drawio";
import {
    openDrawioDialog,
    openDrawioFilePreview,
    openDrawioInlineEditor,
    openDrawioPreviewDialog,
} from "../components/drawio-dialog";

interface DrawioBlock {
    kind: "fence" | "embed";
    from: number;
    to: number;
    source: string;
    target?: string;
    page?: string;
    title: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*(?:drawio|draw\.io)(?:\s+.*)?$/i;
const ANY_FENCE = /^ {0,3}(`{3,}|~{3,})/;
const EMBED_LINE = /^\s*!\[\[([^\]|#\n]+?)(?:#([^\]|\n]+))?(?:\|[^\]]*)?\]\]\s*$/;

function isDrawioTarget(target: string): boolean {
    return /\.(drawio|dio|drawio\.svg|drawio\.png)$/i.test(String(target || "").trim());
}

function readViewerHeight(view: EditorView, blockFrom: number): number | null {
    const doc = view.state.doc;
    const line = doc.lineAt(Math.max(0, Math.min(doc.length, blockFrom)));
    if (line.number <= 1) return null;
    return parseDrawioViewerHeightComment(doc.line(line.number - 1).text);
}

function writeViewerHeight(view: EditorView, blockFrom: number, height: number): void {
    const doc = view.state.doc;
    const line = doc.lineAt(Math.max(0, Math.min(doc.length, blockFrom)));
    const comment = makeDrawioViewerHeightComment(height);
    if (line.number > 1) {
        const prev = doc.line(line.number - 1);
        if (parseDrawioViewerHeightComment(prev.text) !== null) {
            view.dispatch({changes: {from: prev.from, to: prev.to, insert: comment}});
            return;
        }
    }
    view.dispatch({changes: {from: line.from, to: line.from, insert: `${comment}\n`}});
}

function scanBlocks(state: EditorState): DrawioBlock[] {
    const out: DrawioBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        const text = line.text;
        const fenceMatch = FENCE_OPEN.exec(text);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            const closeRe = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
            let endLine = line;
            const inner: string[] = [];
            let m = n + 1;
            for (; m <= doc.lines; m++) {
                const cur = doc.line(m);
                if (closeRe.test(cur.text)) {
                    endLine = cur;
                    break;
                }
                inner.push(cur.text);
            }
            if (m > doc.lines) endLine = doc.line(doc.lines);
            out.push({
                kind: "fence",
                from: line.from,
                to: endLine.to,
                source: inner.join("\n"),
                title: "Draw.io 代码块",
            });
            n = m;
            continue;
        }
        const any = ANY_FENCE.exec(text);
        if (any) {
            const marker = any[1];
            const closeRe = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
            let m = n + 1;
            for (; m <= doc.lines; m++) {
                if (closeRe.test(doc.line(m).text)) break;
            }
            n = Math.min(doc.lines, m);
            continue;
        }
        const embed = EMBED_LINE.exec(text);
        if (embed) {
            const target = embed[1].trim();
            if (!isDrawioTarget(target)) continue;
            out.push({
                kind: "embed",
                from: line.from,
                to: line.to,
                source: "",
                target,
                page: (embed[2] || "").trim(),
                title: basename(target),
            });
        }
    }
    return out;
}

class DrawioWidget extends WidgetType {
    private cancelled = false;
    private dragCleanup?: () => void;

    constructor(
        readonly block: DrawioBlock,
        readonly currentPath: string,
        readonly onOpen?: (path: string) => void,
        readonly getPreviewClickAction?: () => string,
        readonly getEditButtonAction?: () => string,
    ) {
        super();
    }

    eq(other: DrawioWidget): boolean {
        return other.block.kind === this.block.kind
            && other.block.source === this.block.source
            && other.block.target === this.block.target
            && other.block.page === this.block.page
            && other.currentPath === this.currentPath;
    }

    get estimatedHeight(): number {
        return 280;
    }

    private buildShell(wrap: HTMLElement, view: EditorView, resolvedPath?: string): void {
        const block = this.block;
        wrap.innerHTML = "";
        wrap.className = "syfe-drawio-embed";
        wrap.contentEditable = "false";
        const head = document.createElement("div");
        head.className = "syfe-drawio-embed__head";
        const badge = document.createElement("span");
        badge.className = "syfe-drawio-embed__badge";
        badge.textContent = "Draw.io";
        const name = document.createElement("span");
        name.className = "syfe-drawio-embed__name";
        name.textContent = block.title;
        name.title = resolvedPath || block.target || block.title;
        head.append(badge, name);
        const pageSelect = document.createElement("select");
        pageSelect.className = "b3-select syfe-drawio-embed__pages";
        pageSelect.style.display = "none";
        head.appendChild(pageSelect);
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "b3-button b3-button--text syfe-drawio-embed__btn";
        previewBtn.textContent = "预览";
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "b3-button b3-button--text syfe-drawio-embed__btn";
        editBtn.textContent = "编辑";
        head.append(previewBtn, editBtn);
        wrap.appendChild(head);
        const stage = document.createElement("div");
        stage.className = "syfe-drawio-embed__stage";
        stage.textContent = "正在渲染…";
        wrap.appendChild(stage);
        const resizeHandle = document.createElement("div");
        resizeHandle.className = "syfe-drawio-embed__resize";
        resizeHandle.title = "拖拽调整预览高度（自动写入 height 注释）";
        resizeHandle.textContent = "⋮⋮";
        wrap.appendChild(resizeHandle);
        const savedHeight = readViewerHeight(view, block.from);
        if (savedHeight) {
            stage.style.height = `${savedHeight}px`;
            stage.style.flex = "0 0 auto";
        }

        const stop = (e: Event) => {
            if ((e.target as HTMLElement)?.closest("select")) return;
            e.preventDefault();
            e.stopPropagation();
        };
        wrap.addEventListener("mousedown", (e) => {
            if ((e.target as HTMLElement)?.closest("button,select")) {
                e.stopPropagation();
                return;
            }
            stop(e);
        });

        const openPreview = () => {
            if (block.kind === "fence") {
                const xml = this.extractFenceXml(view);
                openDrawioPreviewDialog({
                    xml: () => this.extractFenceXml(view),
                    title: block.title,
                    onEdit: () => this.openFenceEditor(view),
                });
            } else if (resolvedPath) {
                const page = pageSelect.value ? pageSelect.options[pageSelect.selectedIndex]?.textContent || pageSelect.value : block.page;
                openDrawioFilePreview(resolvedPath, page);
            }
        };
        const openEditor = () => {
            if (block.kind === "fence") {
                this.openFenceEditor(view);
            } else if (resolvedPath) {
                if (this.onOpen) this.onOpen(resolvedPath);
                else openDrawioDialog(resolvedPath);
            }
        };
        previewBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            openPreview();
        });
        stage.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const action = this.getPreviewClickAction ? this.getPreviewClickAction() : "editor";
            if (action === "none") return;
            if (action === "viewer") {
                openPreview();
                return;
            }
            if (action === "defaultApp" && resolvedPath) {
                void openWithExternalApp(resolvedPath);
                return;
            }
            openEditor();
        });
        editBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (resolvedPath && this.getEditButtonAction?.() === "defaultApp") {
                void openWithExternalApp(resolvedPath);
                return;
            }
            openEditor();
        });
        resizeHandle.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const startY = e.clientY;
            const startH = stage.getBoundingClientRect().height || 280;
            let finalHeight = Math.round(startH);
            let moved = false;
            const onMove = (ev: PointerEvent) => {
                const next = Math.max(120, Math.min(1200, Math.round(startH + ev.clientY - startY)));
                finalHeight = next;
                moved = true;
                stage.style.height = `${next}px`;
                stage.style.flex = "0 0 auto";
                view.requestMeasure();
            };
            const onUp = () => {
                cleanup();
                if (moved) writeViewerHeight(view, block.from, finalHeight);
            };
            const cleanup = () => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                this.dragCleanup = undefined;
            };
            this.dragCleanup = cleanup;
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
        });
    }

    private extractFenceXml(view: EditorView): string {
        const start = Math.min(this.block.from, view.state.doc.length);
        const end = Math.min(this.block.to, view.state.doc.length);
        const text = view.state.doc.sliceString(start, end);
        const lines = text.replace(/\r\n?/g, "\n").split("\n");
        if (lines.length && FENCE_OPEN.test(lines[0])) lines.shift();
        if (lines.length && /^\s*(`{3,}|~{3,})\s*$/.test(lines[lines.length - 1])) lines.pop();
        return lines.join("\n");
    }

    private openFenceEditor(view: EditorView): void {
        const current = this.extractFenceXml(view);
        openDrawioInlineEditor(current, this.block.title, (xml) => {
            const start = Math.min(this.block.from, view.state.doc.length);
            const end = Math.min(this.block.to, view.state.doc.length);
            const replacement = `\`\`\`drawio\n${xml.trim()}\n\`\`\``;
            view.dispatch({changes: {from: start, to: end, insert: replacement}});
        });
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        void this.render(wrap, view);
        return wrap;
    }

    private async render(wrap: HTMLElement, view: EditorView): Promise<void> {
        const block = this.block;
        let xml = block.source;
        let resolvedPath: string | undefined;
        if (block.kind === "embed") {
            try {
                const target = block.target || "";
                let resolved = await resolveWikilink(target, dirname(this.currentPath));
                if (!resolved?.path && this.currentPath && !/^[\\/]/.test(target)) {
                    // 短链索引可能尚未收录刚创建的附件或未刷新缓存；同目录相对路径兜底。
                    resolved = await resolveWikilink(`./${target.replace(/\\/g, "/")}`, dirname(this.currentPath));
                }
                if (this.cancelled || !wrap.isConnected) return;
                if (!resolved?.path) throw new Error("找不到文件");
                resolvedPath = resolved.path;
                xml = await readDrawioXmlFromPath(resolved.path);
            } catch (e) {
                if (this.cancelled || !wrap.isConnected) return;
                const stage = document.createElement("div");
                stage.className = "syfe-drawio-embed__stage is-error";
                stage.textContent = `找不到 Draw.io 文件：${block.target || block.title}`;
                wrap.innerHTML = "";
                wrap.appendChild(stage);
                view.requestMeasure();
                return;
            }
        }
        // toDOM 返回前 wrap 尚未挂载，不能在这里检查 isConnected，否则 fence 分支会同步退出成空白。
        if (this.cancelled) return;
        this.buildShell(wrap, view, resolvedPath);
        const stage = wrap.querySelector(".syfe-drawio-embed__stage") as HTMLElement;
        try {
            const diagram = await parseDrawioXml(xml);
            if (this.cancelled || !wrap.isConnected) return;
            let selected = 0;
            if (block.page) {
                const raw = block.page.replace(/^#?Page-?/i, "").toLowerCase();
                const exact = diagram.pages.findIndex(p => p.name.toLowerCase() === block.page!.trim().toLowerCase());
                const loose = diagram.pages.findIndex(p => p.name.toLowerCase() === raw || String(diagram.pages.indexOf(p) + 1) === raw);
                selected = exact >= 0 ? exact : loose >= 0 ? loose : 0;
            }
            const pageSelect = wrap.querySelector(".syfe-drawio-embed__pages") as HTMLSelectElement;
            if (diagram.pages.length > 1) {
                pageSelect.style.display = "";
                pageSelect.innerHTML = "";
                diagram.pages.forEach((p, i) => {
                    const opt = document.createElement("option");
                    opt.value = String(i);
                    opt.textContent = p.name;
                    pageSelect.appendChild(opt);
                });
                pageSelect.value = String(selected);
            } else {
                pageSelect.innerHTML = `<option value="0">${diagram.pages[0]?.name || "Page-1"}</option>`;
            }
            const paint = (index: number) => {
                const page = diagram.pages[Math.max(0, Math.min(diagram.pages.length - 1, index))];
                const rendered = renderDrawioPageSVG(page.xml, page.name, index, diagram.pages.length);
                stage.innerHTML = rendered.svg;
                stage.classList.remove("is-error");
                const svg = stage.querySelector("svg");
                if (svg) {
                    svg.style.maxWidth = "100%";
                    svg.style.height = "auto";
                    svg.style.maxHeight = stage.style.height ? "100%" : "460px";
                    svg.style.display = "block";
                    svg.style.margin = "0 auto";
                }
                stage.dataset.pageIndex = String(index);
                view.requestMeasure();
            };
            pageSelect.addEventListener("change", () => paint(Number(pageSelect.value) || 0));
            paint(selected);
        } catch (e) {
            if (this.cancelled || !wrap.isConnected) return;
            stage.classList.add("is-error");
            stage.textContent = `Draw.io 解析失败：${(e as Error)?.message || e}`;
            view.requestMeasure();
        }
    }

    destroy(): void {
        this.cancelled = true;
        try {
            this.dragCleanup?.();
        } catch {
            // ignore
        }
        this.dragCleanup = undefined;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, currentPath: string, onOpen?: (path: string) => void, getPreviewClickAction?: () => string, getEditButtonAction?: () => string): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new DrawioWidget(block, currentPath, onOpen, getPreviewClickAction, getEditButtonAction),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6DrawioEmbed(opts: {
    currentPath: string;
    onOpen?: (path: string) => void;
    getPreviewClickAction?: () => string;
    getEditButtonAction?: () => string;
}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts.currentPath, opts.onOpen, opts.getPreviewClickAction, opts.getEditButtonAction),
        update: (value, tr) => tr.docChanged
            ? buildDecorations(tr.state, opts.currentPath, opts.onOpen, opts.getPreviewClickAction, opts.getEditButtonAction)
            : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}