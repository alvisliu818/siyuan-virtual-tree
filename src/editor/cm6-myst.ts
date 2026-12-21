// CM6 MyST 指令块（Obsidian myst-reader 的有界子集）
//
// 支持反引号围栏 ```{note} ... ``` 与冒号围栏 :::{math} ... :::。
// 指令块在编辑/阅读态替换为只读 HTML；光标进入源码时不做特殊处理，
// 和 sync 块一样只替换围栏范围，源码仍可通过撤销/源码编辑器修改。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import Vditor from "vditor";
import {renderMyst, sanitizeMystHTML, mystRawFileTargets} from "./myst";
import {readTextFile} from "../api/file";
import {ensureVditorCSS, VDITOR_CDN} from "../utils/vditor-assets";

const OPENING = /^ {0,3}(`{3,}|:{3,})\{([a-zA-Z][\w-]*)\}(?:[ \t]+(.*))?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

let rawResizeInstalled = false;
function ensureRawFrameResizeListener(): void {
    if (rawResizeInstalled || typeof window === "undefined") return;
    rawResizeInstalled = true;
    window.addEventListener("message", (event: MessageEvent) => {
        const data = event.data;
        if (!data || typeof data !== "object" || data.type !== "syfe-myst-raw-height") return;
        const height = Number(data.height);
        if (!Number.isFinite(height) || height <= 0) return;
        const frames = document.querySelectorAll<HTMLIFrameElement>("iframe.syfe-myst-raw-frame[data-syfe-myst-raw='1']");
        for (const frame of Array.from(frames)) {
            if (frame.contentWindow !== event.source) continue;
            frame.style.height = `${Math.min(12000, Math.max(160, Math.ceil(height) + 2))}px`;
            break;
        }
    });
}

interface MystBlockRange {
    from: number;
    to: number;
    source: string;
}

function isClose(line: string, marker: string): boolean {
    const match = /^ {0,3}(`{3,}|:{3,}|~{3,})[ \t]*$/.exec(line);
    return !!match && match[1]![0] === marker[0] && match[1]!.length >= marker.length;
}

function fenceEnd(lines: string[], start: number, marker: string): number {
    for (let i = start + 1; i < lines.length; i++) {
        if (isClose(lines[i]!, marker)) return i;
    }
    return lines.length - 1;
}

function directiveEnd(lines: string[], start: number, marker: string, depth: number): number {
    if (depth > 32) return -1;
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (isClose(line, marker)) return i;
        const child = OPENING.exec(line);
        if (child) {
            const end = directiveEnd(lines, i, child[1]!, depth + 1);
            if (end < 0) return -1;
            i = end;
        } else {
            const fence = FENCE.exec(line);
            if (fence) i = fenceEnd(lines, i, fence[1]!);
        }
    }
    return -1;
}

function scanDirectives(state: EditorState): MystBlockRange[] {
    const lines: string[] = [];
    for (let n = 1; n <= state.doc.lines; n++) lines.push(state.doc.line(n).text);
    const out: MystBlockRange[] = [];
    for (let i = 0; i < lines.length; i++) {
        const match = OPENING.exec(lines[i]!);
        if (!match) {
            const fence = FENCE.exec(lines[i]!);
            if (fence) i = fenceEnd(lines, i, fence[1]!);
            continue;
        }
        const end = directiveEnd(lines, i, match[1]!, 0);
        if (end < 0) continue;
        out.push({
            from: state.doc.line(i + 1).from,
            to: state.doc.line(end + 1).to,
            source: lines.slice(i, end + 1).join("\n"),
        });
        i = end;
    }
    return out;
}

function renderKatex(root: HTMLElement): Promise<void> {
    const elements = root.querySelectorAll(".language-math, [data-subtype=\"math\"]");
    if (!elements.length) return Promise.resolve();
    try {
        Vditor.mathRender(root, {cdn: VDITOR_CDN});
    } catch {
        return Promise.resolve();
    }
    // mathRender 内部是异步 addScript；本地 KaTeX 通常几十毫秒内完成，
    // 轮询到首个 .katex 或 1.5 秒后让 CM6 重新测量高度。
    return new Promise((resolve) => {
        let tries = 0;
        const timer = setInterval(() => {
            if (root.querySelector(".katex") || !root.isConnected || tries++ > 15) {
                clearInterval(timer);
                resolve();
            }
        }, 100);
    });
}

class MystDirectiveWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly currentPath: string,
        readonly resolveImageSrc: ((src: string) => Promise<string | null>) | undefined,
        readonly from: number,
        readonly sourceEditable: boolean,
    ) {
        super();
    }

    eq(other: MystDirectiveWidget): boolean {
        return other.source === this.source
            && other.currentPath === this.currentPath
            && other.from === this.from
            && other.sourceEditable === this.sourceEditable;
    }

    toDOM(view: EditorView): HTMLElement {
        ensureRawFrameResizeListener();
        const wrap = document.createElement("div");
        wrap.className = "syfe-myst";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", "MyST 指令");
        wrap.addEventListener("mousedown", (e) => {
            if (!(e.target as HTMLElement).closest("a,button,summary")) e.preventDefault();
            e.stopPropagation();
        });

        const content = document.createElement("div");
        content.className = "syfe-myst__content";
        wrap.appendChild(content);

        if (this.sourceEditable) {
            const editBtn = document.createElement("button");
            editBtn.type = "button";
            editBtn.className = "syfe-myst__edit";
            editBtn.title = "展开 MyST 源码";
            editBtn.textContent = "编辑";
            editBtn.addEventListener("mousedown", (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            editBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                view.dispatch({selection: {anchor: this.from}});
                view.focus();
            });
            wrap.appendChild(editBtn);
        }

        ensureVditorCSS();
        let disposed = false;
        let renderSeq = 0;

        const renderNow = async () => {
            const seq = ++renderSeq;
            try {
                const html = await renderMyst(this.source, {
                    currentPath: this.currentPath,
                    resolveImageSrc: this.resolveImageSrc,
                });
                if (disposed || seq !== renderSeq || !content.isConnected) return;
                content.innerHTML = sanitizeMystHTML(html);
                await renderKatex(content);
                await this.resolveImages(content);
                view.requestMeasure();
            } catch (e) {
                if (!disposed && seq === renderSeq) {
                    content.textContent = `MyST 渲染失败：${(e as Error)?.message || e}`;
                }
            }
        };

        const rawTargets = mystRawFileTargets(this.source, this.currentPath);
        let cleanup: (() => void) | undefined;

        if (rawTargets.length) {
            const snapshots = new Map<string, string>();
            let timer: number | undefined;
            let polling: number | undefined;
            const readAll = async (): Promise<Array<[string, string]>> => {
                const out: Array<[string, string]> = [];
                for (const path of rawTargets) {
                    let text = "";
                    try {
                        text = await readTextFile(path);
                    } catch { /* 文件不存在时按空内容处理 */ }
                    out.push([path, text]);
                }
                return out;
            };
            const check = async () => {
                if (disposed) return;
                const next = await readAll();
                if (disposed) return;
                let changed = false;
                for (const [path, text] of next) {
                    if (snapshots.get(path) !== text) changed = true;
                    snapshots.set(path, text);
                }
                if (changed) await renderNow();
            };
            const schedule = () => {
                if (disposed) return;
                if (timer !== undefined) window.clearTimeout(timer);
                timer = window.setTimeout(() => {
                    timer = undefined;
                    void check();
                }, 150);
            };
            cleanup = () => {
                disposed = true;
                if (timer !== undefined) window.clearTimeout(timer);
                if (polling !== undefined) window.clearInterval(polling);
                window.removeEventListener("syfe:files-changed", schedule);
                window.removeEventListener("syfe:note-saved", schedule);
            };
            (wrap as HTMLElement & {__syfeMystCleanup?: () => void}).__syfeMystCleanup = cleanup;
            window.addEventListener("syfe:files-changed", schedule);
            window.addEventListener("syfe:note-saved", schedule);
            polling = window.setInterval(() => { void check(); }, 2000);
            void readAll().then((items) => {
                if (disposed) return;
                // 只在首次快照尚未填充时写入，避免与并发轮询互相覆盖。
                if (!snapshots.size) for (const [path, text] of items) snapshots.set(path, text);
            });
        }

        void renderNow();
        return wrap;
    }

    destroy(dom: HTMLElement): void {
        (dom as HTMLElement & {__syfeMystCleanup?: () => void}).__syfeMystCleanup?.();
    }

    private async resolveImages(root: HTMLElement): Promise<void> {
        if (!this.resolveImageSrc) return;
        const images = Array.from(root.querySelectorAll("img"));
        await Promise.all(images.map(async (img) => {
            const src = img.getAttribute("src");
            if (!src || /^(https?:|data:|blob:)/i.test(src)) return;
            try {
                const url = await this.resolveImageSrc!(src);
                if (url) img.setAttribute("src", url);
            } catch { /* 保持原地址 */ }
        }));
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, opts: Cm6MystOptions): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    const sel = state.selection.main;
    for (const block of scanDirectives(state)) {
        // 参考 myst-reader/live-preview：选中或光标进入指令块时展示源码，不替换。
        if (opts.editable && sel.from <= block.to && sel.to >= block.from) continue;
        ranges.push(Decoration.replace({
            widget: new MystDirectiveWidget(
                block.source,
                opts.currentPath,
                opts.resolveImageSrc,
                block.from,
                !!opts.editable,
            ),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export interface Cm6MystOptions {
    currentPath: string;
    resolveImageSrc?: (src: string) => Promise<string | null>;
    editable?: boolean;
}

export function cm6MystDirectives(opts: Cm6MystOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts),
        update: (value, tr) => tr.docChanged
            ? buildDecorations(tr.state, opts)
            : (opts.editable && tr.selection ? buildDecorations(tr.state, opts) : value.map(tr.changes)),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}
