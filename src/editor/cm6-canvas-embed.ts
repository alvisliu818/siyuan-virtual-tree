// CM6 的 Canvas 嵌入预览（对标 Obsidian `![[board.canvas]]`）。
//
// 只接管独占一行的嵌入语法，避免吞掉正文行内 `![[...]]`：
//   ![[board.canvas]]
//   ![[board.canvas|400x260|left|看板]]
// 预览直接复用 Canvas 导出的内联 SVG（矩形/分组/连线/文本），只读、点击打开画布页签。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {readTextFile} from "../api/file";
import {dirname, joinPath} from "../utils/path";
import {resolveWikilink} from "../utils/wikilink";
import {buildCanvasSVG, getCanvasUiSettings, normalizeCanvas, type CanvasData} from "../tabs/canvas-tab";

export interface CanvasEmbedSpec {
    target: string;
    alias: string;
    width?: number;
    height?: number;
    align?: string;
    subpath?: string;
    nodeId?: string;
}

interface CanvasEmbedBlock {
    from: number;
    to: number;
    spec: CanvasEmbedSpec;
}

const FENCE = /^\s*(`{3,}|~{3,})/;

export function parseCanvasEmbed(line: string): CanvasEmbedSpec | null {
    const normalized = String(line || "").replace(/[\u200b\u200c\u200d\ufeff]/g, "");
    const m = /^\s*!\[\[([^\]]+)\]\]\s*$/.exec(normalized);
    if (!m) return null;
    const parts = m[1].split("|").map(part => part.trim());
    const rawTarget = (parts.shift() || "").trim();
    const hashIdx = rawTarget.indexOf("#");
    const target = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
    const subpath = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : "";
    if (!/\.canvas$/i.test(target)) return null;
    const spec: CanvasEmbedSpec = {target, alias: ""};
    if (subpath) {
        spec.subpath = subpath;
        const first = subpath.split("&")[0].trim();
        if (first && !/^page=/i.test(first)) {
            try {
                spec.nodeId = decodeURIComponent(first.replace(/^node=/i, "").trim());
            } catch {
                spec.nodeId = first.replace(/^node=/i, "").trim();
            }
        }
    }
    for (const part of parts) {
        if (!part) continue;
        const size = /^(\d+)(?:\s*x\s*(\d+))?$/i.exec(part);
        if (size) {
            spec.width = Number(size[1]) || undefined;
            if (size[2]) spec.height = Number(size[2]) || undefined;
            continue;
        }
        if (/^(left|right|center|inline|right-wrap|left-wrap)$/i.test(part)) {
            spec.align = part.toLowerCase();
            continue;
        }
        if (!spec.alias) spec.alias = part;
    }
    return spec;
}

export async function readCanvasEmbed(
    spec: CanvasEmbedSpec,
    fromPath: string,
): Promise<{path: string; data: CanvasData} | null> {
    const core = spec.target.split("#")[0].trim();
    if (!core) return null;
    const guess = core.startsWith("/") ? core : joinPath(dirname(fromPath), core);
    const candidates: string[] = [];
    const add = (p: string) => {
        const path = String(p || "").replace(/\\/g, "/");
        if (!path) return;
        if (!candidates.includes(path)) candidates.push(path);
        if (!/\.canvas$/i.test(path)) {
            const withExt = `${path}.canvas`;
            if (!candidates.includes(withExt)) candidates.push(withExt);
        }
    };
    if (/[\\/]/.test(core) || /\.canvas$/i.test(core) || core.startsWith(".")) {
        add(guess);
    } else {
        try {
            const resolved = await resolveWikilink(core, dirname(fromPath));
            if (resolved?.path) add(resolved.path);
        } catch {
            // 索引不可用时继续走当前笔记相对路径
        }
        add(guess);
    }
    for (const path of candidates) {
        try {
            const text = await readTextFile(path);
            const obj = JSON.parse(text || "{}");
            return {path, data: normalizeCanvas(obj).data};
        } catch {
            // 继续尝试下一个候选路径
        }
    }
    return null;
}

function filterCanvasNodeData(data: CanvasData, nodeId: string): CanvasData | null {
    const node = data.nodes.find((n) => n.id === nodeId);
    if (!node) return null;
    const picked = new Set<string>([node.id]);
    if (node.type === "group") {
        for (const n of data.nodes) {
            if (n.id === node.id || n.type === "group") continue;
            const cx = n.x + n.width / 2;
            const cy = n.y + n.height / 2;
            if (cx >= node.x && cx <= node.x + node.width && cy >= node.y && cy <= node.y + node.height) picked.add(n.id);
        }
    }
    return {
        nodes: data.nodes.filter((n) => picked.has(n.id)),
        edges: data.edges.filter((e) => picked.has(e.fromNode) && picked.has(e.toNode)),
    };
}

function scanBlocks(state: EditorState): CanvasEmbedBlock[] {
    const out: CanvasEmbedBlock[] = [];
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
        const spec = parseCanvasEmbed(text);
        if (!spec) continue;
        out.push({from: doc.line(n).from, to: doc.line(n).to, spec});
    }
    return out;
}

class CanvasEmbedWidget extends WidgetType {
    private cancelled = false;

    constructor(
        readonly spec: CanvasEmbedSpec,
        readonly currentPath: string,
        readonly onOpen?: (path: string) => void,
    ) {
        super();
    }

    eq(other: CanvasEmbedWidget): boolean {
        return other.currentPath === this.currentPath
            && other.spec.target === this.spec.target
            && other.spec.nodeId === this.spec.nodeId
            && other.spec.alias === this.spec.alias
            && other.spec.width === this.spec.width
            && other.spec.height === this.spec.height
            && other.spec.align === this.spec.align;
    }

    get estimatedHeight(): number {
        return 300;
    }

    private label(): string {
        return this.spec.alias || (this.spec.nodeId ? `${this.spec.target}#${this.spec.nodeId}` : this.spec.target);
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-excalidraw-embed syfe-canvas-embed";
        if (this.spec.align) wrap.classList.add(`syfe-excalidraw-embed--${this.spec.align}`);
        wrap.contentEditable = "false";
        wrap.title = this.spec.nodeId ? `Canvas 节点嵌入：${this.spec.target}#${this.spec.nodeId}` : `Canvas 嵌入：${this.spec.target}`;

        const head = document.createElement("div");
        head.className = "syfe-excalidraw-embed__head";
        const badge = document.createElement("span");
        badge.className = "syfe-excalidraw-embed__badge";
        badge.textContent = "Canvas";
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
        stage.className = "syfe-excalidraw-embed__stage syfe-canvas-embed__stage";
        stage.textContent = "正在渲染…";
        if (this.spec.width) {
            wrap.style.width = `${this.spec.width + 20}px`;
            wrap.style.maxWidth = "100%";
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

        void this.render(wrap, stage, view);
        return wrap;
    }

    private async render(wrap: HTMLElement, stage: HTMLElement, view: EditorView): Promise<void> {
        if (this.cancelled) return;
        const loaded = await readCanvasEmbed(this.spec, this.currentPath);
        if (this.cancelled || !wrap.isConnected) return;
        if (!loaded) {
            stage.classList.add("is-error");
            stage.textContent = `找不到 Canvas 文件：${this.spec.target}`;
            view.requestMeasure();
            return;
        }
        wrap.dataset.path = loaded.path;
        let renderData = loaded.data;
        if (this.spec.nodeId && getCanvasUiSettings().enableSingleNodeLinks) {
            const filtered = filterCanvasNodeData(loaded.data, this.spec.nodeId);
            if (!filtered) {
                stage.classList.add("is-error");
                stage.textContent = `找不到 Canvas 节点：${this.spec.nodeId}`;
                view.requestMeasure();
                return;
            }
            renderData = filtered;
        }
        const name = wrap.querySelector(".syfe-excalidraw-embed__name") as HTMLElement | null;
        if (name) name.title = loaded.path;
        try {
            stage.classList.remove("is-error");
            stage.innerHTML = buildCanvasSVG(renderData);
            const svg = stage.querySelector("svg") as SVGSVGElement | null;
            if (svg) {
                svg.removeAttribute("width");
                svg.removeAttribute("height");
                svg.style.display = "block";
                svg.style.width = "100%";
                svg.style.height = "auto";
                svg.style.maxHeight = `${this.spec.height || 360}px`;
            }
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
        const stage = dom.querySelector(".syfe-canvas-embed__stage");
        if (stage) stage.innerHTML = "";
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, currentPath: string, onOpen?: (path: string) => void): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new CanvasEmbedWidget(block.spec, currentPath, onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6CanvasEmbed(opts: {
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