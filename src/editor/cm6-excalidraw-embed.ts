// CM6 的 Excalidraw 嵌入预览（对标 Obsidian Excalidraw 的 `![[drawing.excalidraw]]`）。
//
// 只接管独占一行的嵌入语法，避免把正文里的行内 `![[...]]` 吞掉：
//   ![[diagram.excalidraw]]
//   ![[diagram.excalidraw.md|300]]
//   ![[diagram.excalidraw|300x200|left]]
//
// 渲染由 utils/excalidraw-preview.ts 的隐藏 iframe 完成，这里只负责扫描、
// 异步替换和主题切换。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {
    currentPreviewTheme,
    parseExcalidrawEmbed,
    readExcalidrawEmbed,
    renderExcalidrawEmbed,
    type ExcalidrawEmbedSpec,
} from "../utils/excalidraw-preview";

interface EmbedBlock {
    from: number;
    to: number;
    spec: ExcalidrawEmbedSpec;
}

const FENCE = /^\s*(`{3,}|~{3,})/;

function scanBlocks(state: EditorState): EmbedBlock[] {
    const out: EmbedBlock[] = [];
    const doc = state.doc;
    let fenceChar = "";
    let fenceLen = 0;
    for (let n = 1; n <= doc.lines; n++) {
        const text = doc.line(n).text;
        const fence = FENCE.exec(text);
        if (fence) {
            const marker = fence[1];
            if (!fenceChar) {
                fenceChar = marker[0];
                fenceLen = marker.length;
            } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar) continue;
        const spec = parseExcalidrawEmbed(text);
        if (!spec) continue;
        out.push({
            from: doc.line(n).from,
            to: doc.line(n).to,
            spec,
        });
    }
    return out;
}

class ExcalidrawEmbedWidget extends WidgetType {
    private cancelled = false;
    private themeObserver?: MutationObserver;
    private themeTimer?: number;

    constructor(
        readonly spec: ExcalidrawEmbedSpec,
        readonly currentPath: string,
        readonly onOpen?: (path: string) => void,
    ) {
        super();
    }

    eq(other: ExcalidrawEmbedWidget): boolean {
        return other.currentPath === this.currentPath
            && other.spec.target === this.spec.target
            && other.spec.alias === this.spec.alias
            && other.spec.width === this.spec.width
            && other.spec.height === this.spec.height
            && other.spec.align === this.spec.align;
    }

    get estimatedHeight(): number {
        return 320;
    }

    private label(): string {
        return this.spec.alias || this.spec.target;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-excalidraw-embed";
        if (this.spec.align) wrap.classList.add(`syfe-excalidraw-embed--${this.spec.align}`);
        wrap.contentEditable = "false";
        wrap.title = `Excalidraw 嵌入：${this.spec.target}`;

        const head = document.createElement("div");
        head.className = "syfe-excalidraw-embed__head";
        const badge = document.createElement("span");
        badge.className = "syfe-excalidraw-embed__badge";
        badge.textContent = "Excalidraw";
        head.appendChild(badge);
        const name = document.createElement("span");
        name.className = "syfe-excalidraw-embed__name";
        name.textContent = this.label();
        head.appendChild(name);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-excalidraw-embed__open";
        open.textContent = "打开";
        head.appendChild(open);
        wrap.appendChild(head);

        const stage = document.createElement("div");
        stage.className = "syfe-excalidraw-embed__stage";
        stage.textContent = "正在渲染…";
        if (this.spec.width) {
            // 卡片宽度跟图片宽度一起收窄；只给 stage 设宽度会留下整行空白
            wrap.style.width = `${this.spec.width + 20}px`;
            wrap.style.maxWidth = "100%";
            stage.style.width = "100%";
            if (this.spec.height) stage.style.height = `${this.spec.height + 20}px`;
        }
        wrap.appendChild(stage);

        const stop = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
        };
        wrap.addEventListener("mousedown", stop);
        open.addEventListener("mousedown", stop);
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (this.onOpen && wrap.dataset.path) this.onOpen(wrap.dataset.path);
        });
        wrap.addEventListener("click", (e) => {
            if ((e.target as HTMLElement)?.closest("button")) return;
            stop(e);
            if (this.onOpen && wrap.dataset.path) this.onOpen(wrap.dataset.path);
        });

        this.themeObserver = new MutationObserver(() => {
            if (this.themeTimer) window.clearTimeout(this.themeTimer);
            this.themeTimer = window.setTimeout(() => {
                this.themeTimer = undefined;
                if (!this.cancelled) void this.render(wrap, stage, view);
            }, 180);
        });
        this.themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "class"]});

        void this.render(wrap, stage, view);
        return wrap;
    }

    private async render(wrap: HTMLElement, stage: HTMLElement, view: EditorView): Promise<void> {
        if (this.cancelled) return;
        const loaded = await readExcalidrawEmbed(this.spec, this.currentPath);
        if (this.cancelled || !wrap.isConnected) return;
        if (!loaded) {
            stage.classList.add("is-error");
            stage.textContent = `找不到 Excalidraw 文件：${this.spec.target}`;
            view.requestMeasure();
            return;
        }
        wrap.dataset.path = loaded.path;
        const name = wrap.querySelector(".syfe-excalidraw-embed__name") as HTMLElement | null;
        if (name) name.title = loaded.path;
        try {
            const src = await renderExcalidrawEmbed(loaded.content, loaded.path, currentPreviewTheme());
            if (this.cancelled || !wrap.isConnected) return;
            if (!stage.querySelector("img")) {
                stage.textContent = "";
                const img = document.createElement("img");
                img.className = "syfe-excalidraw-embed__image";
                img.alt = this.label();
                img.draggable = false;
                if (this.spec.width) img.style.width = "100%";
                stage.appendChild(img);
                if (this.spec.height) img.style.maxHeight = `${this.spec.height}px`;
            }
            const img = stage.querySelector("img") as HTMLImageElement | null;
            if (img) img.src = src;
            stage.classList.remove("is-error");
            view.requestMeasure();
        } catch (e) {
            if (this.cancelled || !wrap.isConnected) return;
            stage.classList.add("is-error");
            stage.textContent = `渲染失败：${(e as Error)?.message || e}`;
            view.requestMeasure();
        }
    }

    destroy(dom: HTMLElement): void {
        this.cancelled = true;
        if (this.themeTimer) window.clearTimeout(this.themeTimer);
        this.themeObserver?.disconnect();
        dom.querySelectorAll("img").forEach(img => {
            (img as HTMLImageElement).src = "";
        });
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, currentPath: string, onOpen?: (path: string) => void): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new ExcalidrawEmbedWidget(block.spec, currentPath, onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6ExcalidrawEmbed(opts: {
    currentPath: string;
    onOpen?: (path: string) => void;
}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts.currentPath, opts.onOpen),
        update: (value, tr) => tr.docChanged
            ? buildDecorations(tr.state, opts.currentPath, opts.onOpen)
            : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}
