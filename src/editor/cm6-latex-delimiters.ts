// CM6 实时预览/阅读：渲染 \(...\) 与 \[...\]（LaTeX 括号定界）公式。
// 按功能并入自 obsidian-my-obsidian/modules/latex-delimiter-renderer：
//  - 不走文档改写，只在装饰层替换为 KaTeX widget；
//  - 行内代码 / 围栏代码 / 转义后的 \( 保持字面量；
//  - 选区进入公式时还原源码，点击公式把光标送进分隔符后的源码内部；
//  - 同行 \(...\)、\[...\] 由 ViewPlugin 内联替换，独占整行的跨行 \[...\]
//    由 StateField 以块装饰（block replace）整段折叠为展示公式。
import {EditorState, Extension, Range, StateEffect, StateField} from "@codemirror/state";
import {
    Decoration,
    DecorationSet,
    EditorView,
    ViewPlugin,
    WidgetType,
    type ViewUpdate,
} from "@codemirror/view";
import {syntaxTree} from "@codemirror/language";
import {findClosingDelimiter, isEscaped} from "../utils/latex-delimiters";
import {loadCm6Katex} from "./cm6-render";

interface LatexMatch {
    from: number;
    to: number;
    tex: string;
    display: boolean;
}

let latexKatex: any = null;
let katexLoadStarted = false;
const latexViews = new Set<EditorView>();
const forceLatexRefresh = StateEffect.define<null>();

function ensureLatexKatex(): void {
    if (latexKatex || katexLoadStarted) return;
    katexLoadStarted = true;
    void loadCm6Katex().then((katex) => {
        if (!katex) {
            katexLoadStarted = false;
            return;
        }
        latexKatex = katex;
        for (const view of [...latexViews]) {
            try {
                view.dispatch({effects: forceLatexRefresh.of(null)});
            } catch {
                latexViews.delete(view);
            }
        }
    }).catch(() => {
        katexLoadStarted = false;
    });
}

function findInlineCodeEnd(text: string, at: number): number {
    let ticks = 0;
    while (text[at + ticks] === "`") ticks++;
    const needle = "`".repeat(ticks);
    let cursor = at + ticks;
    while (cursor < text.length) {
        const hit = text.indexOf(needle, cursor);
        if (hit < 0) return -1;
        if (text[hit - 1] !== "`" && text[hit + ticks] !== "`") return hit + ticks;
        cursor = hit + 1;
    }
    return -1;
}

/** 在单行里查找不在行内代码中、未被转义的 \(...\) / \[...\]。 */
function scanLine(text: string): LatexMatch[] {
    if (text.indexOf("\\(") < 0 && text.indexOf("\\[") < 0) return [];
    const codeRanges: Array<{from: number; to: number}> = [];
    for (let i = 0; i < text.length;) {
        if (text[i] !== "`") { i++; continue; }
        let runEnd = i;
        while (text[runEnd] === "`") runEnd++;
        const end = findInlineCodeEnd(text, i);
        if (end >= 0) { codeRanges.push({from: i, to: end}); i = end; }
        else i = runEnd;
    }
    const inCode = (pos: number): boolean => codeRanges.some(r => pos >= r.from && pos < r.to);
    const matches: LatexMatch[] = [];
    for (let i = 0; i < text.length - 1; i++) {
        if (text[i] !== "\\" || isEscaped(text, i) || inCode(i)) continue;
        const kind = text[i + 1];
        if (kind !== "(" && kind !== "[") continue;
        const display = kind === "[";
        const close = display ? "\\]" : "\\)";
        const closeAt = findClosingDelimiter(text, i + 2, close);
        if (closeAt < 0) continue;
        const tex = text.slice(i + 2, closeAt).trim();
        if (!tex) continue;
        matches.push({from: i, to: closeAt + close.length, tex, display});
        i = closeAt + close.length - 1;
    }
    return matches;
}

function insideFencedCode(view: EditorView, pos: number): boolean {
    let node: any = syntaxTree(view.state).resolveInner(pos, 1);
    for (; node; node = node.parent) {
        if (node.name === "FencedCode" || node.name === "CodeBlock") return true;
    }
    return false;
}

class LatexMathWidget extends WidgetType {
    constructor(
        readonly tex: string,
        readonly display: boolean,
        readonly revealPos: number,
        readonly katex: any,
    ) {
        super();
    }

    eq(other: LatexMathWidget): boolean {
        return other.tex === this.tex && other.display === this.display
            && other.revealPos === this.revealPos && other.katex === this.katex;
    }

    toDOM(view: EditorView): HTMLElement {
        const el = document.createElement("span");
        el.className = this.display
            ? "syfe-latex-delimiter syfe-latex-delimiter-display"
            : "syfe-latex-delimiter syfe-latex-delimiter-inline";
        el.setAttribute("contenteditable", "false");
        el.dataset.revealPos = String(this.revealPos);
        const raw = this.display ? `\\[${this.tex}\\]` : `\\(${this.tex}\\)`;
        if (this.katex && typeof this.katex.render === "function") {
            try {
                this.katex.render(this.tex, el, {
                    displayMode: this.display,
                    throwOnError: false,
                    strict: "ignore",
                });
            } catch {
                el.textContent = raw;
            }
        } else {
            el.textContent = raw;
        }
        if (!view.state.readOnly) {
            el.addEventListener("mousedown", (event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                view.dispatch({selection: {anchor: this.revealPos}, scrollIntoView: true});
                view.focus();
            });
        }
        return el;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(view: EditorView): DecorationSet {
    const doc = view.state.doc;
    const selection = view.state.selection;
    const ranges: Range<Decoration>[] = [];
    const seenLines = new Set<number>();
    for (const visible of view.visibleRanges) {
        let pos = visible.from;
        while (pos <= visible.to) {
            const line = doc.lineAt(pos);
            if (seenLines.has(line.number)) {
                if (line.to >= visible.to) break;
                pos = line.to + 1;
                continue;
            }
            seenLines.add(line.number);
            if ((line.text.indexOf("\\(") >= 0 || line.text.indexOf("\\[") >= 0)
                && !insideFencedCode(view, line.from)) {
                for (const match of scanLine(line.text)) {
                    const from = line.from + match.from;
                    const to = line.from + match.to;
                    // 光标/选区进入公式范围时还原可编辑源码（同参考模块 rangeTouchesSelection）
                    const touched = selection.ranges.some(r => r.from < to && r.to > from);
                    if (touched) continue;
                    ranges.push(Decoration.replace({
                        widget: new LatexMathWidget(match.tex, match.display, from + 2, latexKatex),
                    }).range(from, to));
                }
            }
            if (line.to >= visible.to) break;
            pos = line.to + 1;
        }
    }
    return Decoration.set(ranges, true);
}

function fillInlineLatex(container: HTMLElement, raw: string, katex: any): void {
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const match of scanLine(raw)) {
        if (match.from > cursor) fragment.appendChild(document.createTextNode(raw.slice(cursor, match.from)));
        const span = document.createElement("span");
        span.className = "syfe-latex-delimiter syfe-latex-delimiter-inline";
        if (katex && typeof katex.render === "function") {
            try {
                katex.render(match.tex, span, {
                    displayMode: match.display,
                    throwOnError: false,
                    strict: "ignore",
                });
            } catch {
                span.textContent = raw.slice(match.from, match.to);
            }
        } else {
            span.textContent = raw.slice(match.from, match.to);
        }
        fragment.appendChild(span);
        cursor = match.to;
    }
    if (cursor < raw.length) fragment.appendChild(document.createTextNode(raw.slice(cursor)));
    container.replaceChildren(fragment);
}

/** 拆分 Markdown 表格行（支持 \| 转义与行内码里的 |）。 */
function splitTableRow(text: string): string[] {
    let row = text.trim();
    if (row.startsWith("|")) row = row.slice(1);
    if (row.endsWith("|") && !isEscaped(row, row.length - 1)) row = row.slice(0, -1);
    const cells: string[] = [];
    let current = "";
    let tickRun = 0;
    for (let i = 0; i < row.length; i++) {
        const ch = row[i];
        if (ch === "`") {
            let run = 0;
            while (row[i + run] === "`") run++;
            tickRun = tickRun === run ? 0 : (tickRun === 0 ? run : tickRun);
            current += row.slice(i, i + run);
            i += run - 1;
            continue;
        }
        if (ch === "\\" && i + 1 < row.length) {
            current += ch + row[i + 1];
            i++;
            continue;
        }
        if (ch === "|" && tickRun === 0) {
            cells.push(current.trim());
            current = "";
            continue;
        }
        current += ch;
    }
    cells.push(current.trim());
    return cells;
}

/** 从 DOM 位置反查附近 Markdown 表格块源码的单元格。 */
function sourceTableCellsNear(view: EditorView, pos: number): string[][] | null {
    const doc = view.state.doc;
    const around = doc.lineAt(Math.max(0, Math.min(pos, doc.length))).number;
    const isSeparator = (text: string): boolean => /^\s*\|?[\s:|-]*-[\s:|-]*\|?[\s:|-]*$/.test(text) && text.includes("|");
    for (const delta of [0, -1, 1, -2, 2]) {
        const headerNo = around + delta;
        if (headerNo < 1 || headerNo >= doc.lines) continue;
        const header = doc.line(headerNo).text;
        const sep = doc.line(headerNo + 1).text;
        if (!header.includes("|") || !isSeparator(sep)) continue;
        const rows: string[][] = [splitTableRow(header)];
        let n = headerNo + 2;
        while (n <= doc.lines) {
            const text = doc.line(n).text;
            if (!text.trim() || !text.includes("|")) break;
            rows.push(splitTableRow(text));
            n++;
        }
        return rows;
    }
    return null;
}

/** 阅读态静态 <table>（conql 非编辑态表格）同样嵌入 LaTeX 公式。 */
function annotateStaticLatexTables(view: EditorView): void {
    const katex = latexKatex;
    if (!katex) return;
    const tables = view.contentDOM.querySelectorAll<HTMLTableElement>("table");
    tables.forEach((table) => {
        if (table.querySelector(".cm-table-cell")) return;
        let pos = -1;
        try { pos = view.posAtDOM(table); } catch { return; }
        if (pos < 0) return;
        const source = sourceTableCellsNear(view, pos);
        if (!source) return;
        const domRows = Array.from(table.querySelectorAll("tr"));
        domRows.forEach((tr, rowIndex) => {
            const domCells = Array.from(tr.children).filter((el): el is HTMLTableCellElement =>
                el.tagName === "TH" || el.tagName === "TD");
            domCells.forEach((cell, colIndex) => {
                const raw = source[rowIndex]?.[colIndex];
                if (!raw || (raw.indexOf("\\(") < 0 && raw.indexOf("\\[") < 0)) return;
                if (!scanLine(raw).length) return;
                if (cell.dataset.syfeLatexTableSrc === raw) return;
                cell.dataset.syfeLatexTableSrc = raw;
                fillInlineLatex(cell, raw, katex);
            });
        });
    });
}

/**
 * conql 表格编辑器把格子渲染成独立 contenteditable，这里对含 LaTeX 分隔符的
 * 单元格做只读 KaTeX 呈现；聚焦编辑时还原原始 Markdown 文本（data-raw）。
 */
function annotateLatexTableCells(view: EditorView): void {
    annotateStaticLatexTables(view);
    const katex = latexKatex;
    const cells = view.contentDOM.querySelectorAll<HTMLElement>(".cm-table-cell[data-raw]");
    cells.forEach((cell) => {
        const raw = cell.getAttribute("data-raw") || "";
        const hasLatex = raw.indexOf("\\(") >= 0 || raw.indexOf("\\[") >= 0;
        if (!hasLatex) {
            if (cell.dataset.syfeLatexRendered === "1") {
                delete cell.dataset.syfeLatexRendered;
                delete cell.dataset.syfeLatexSrc;
                cell.textContent = raw;
            }
            return;
        }
        const editing = document.activeElement === cell || cell.contains(document.activeElement);
        if (editing) {
            if (cell.dataset.syfeLatexRendered === "1") {
                delete cell.dataset.syfeLatexRendered;
                delete cell.dataset.syfeLatexSrc;
                cell.textContent = raw;
            }
            return;
        }
        if (!katex) return;
        if (cell.dataset.syfeLatexRendered === "1" && cell.dataset.syfeLatexSrc === raw) return;
        cell.dataset.syfeLatexRendered = "1";
        cell.dataset.syfeLatexSrc = raw;
        fillInlineLatex(cell, raw, katex);
    });
}

/** 独占整行的跨行 \[...\]：ViewPlugin 不能提供 block 装饰，用 StateField 负责。 */
function computeBlockDelimiters(state: EditorState): DecorationSet {
    const doc = state.doc;
    const selection = state.selection;
    const ranges: Range<Decoration>[] = [];
    for (let n = 1; n <= doc.lines; n++) {
        const start = doc.line(n);
        if (!start.text.startsWith("\\[") || isEscaped(start.text, 0)) continue;
        if (insideFencedCodeState(state, start.from)) continue;
        for (let endNo = n; endNo <= doc.lines; endNo++) {
            const end = doc.line(endNo);
            if (!end.text.endsWith("\\]") || isEscaped(end.text, end.text.length - 2)) continue;
            if (endNo === n) {
                // 单行整行 \[...\] 由 ViewPlugin 处理；这里只接管真正跨行的块
                break;
            }
            const middle: string[] = [start.text.slice(2)];
            for (let k = n + 1; k < endNo; k++) middle.push(doc.line(k).text);
            middle.push(end.text.slice(0, end.text.length - 2));
            const tex = middle.join("\n").trim();
            if (tex) {
                const from = start.from;
                const to = end.to;
                const touched = selection.ranges.some(r => r.from < to && r.to > from);
                if (!touched) {
                    ranges.push(Decoration.replace({
                        widget: new LatexMathWidget(tex, true, from + 2, latexKatex),
                        block: true,
                    }).range(from, to));
                }
            }
            n = endNo;
            break;
        }
    }
    return Decoration.set(ranges, true);
}

function insideFencedCodeState(state: EditorState, pos: number): boolean {
    let node: any = syntaxTree(state).resolveInner(pos, 1);
    for (; node; node = node.parent) {
        if (node.name === "FencedCode" || node.name === "CodeBlock") return true;
    }
    return false;
}

const latexBlockField = StateField.define<DecorationSet>({
    create(state) {
        return computeBlockDelimiters(state);
    },
    update(value, tr) {
        const forced = tr.effects.some(e => e.is(forceLatexRefresh));
        if (tr.docChanged || forced || tr.selection) {
            return computeBlockDelimiters(tr.state);
        }
        return value;
    },
    provide: f => EditorView.decorations.from(f),
});

/** 自研 LaTeX 分隔符扩展；挂到 @conql liveMarkdown 同一编辑器里。 */
export function cm6LatexDelimiters(): Extension[] {
    const inlinePlugin = ViewPlugin.fromClass(class {
        decorations: DecorationSet;
        private readonly observer: MutationObserver;
        private readonly onFocusIn: (event: FocusEvent) => void;
        private readonly onFocusOut: (event: FocusEvent) => void;

        constructor(readonly view: EditorView) {
            latexViews.add(view);
            ensureLatexKatex();
            this.decorations = buildDecorations(view);
            // 不用 requestAnimationFrame：测试/后台虚拟桌面上 rAF 可能被节流或暂停。
            this.observer = new MutationObserver(() => annotateLatexTableCells(this.view));
            this.observer.observe(view.contentDOM, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-raw"]});
            this.onFocusIn = (event) => {
                const target = event.target as HTMLElement | null;
                const cell = target?.closest?.(".cm-table-cell[data-syfe-latex-rendered]") as HTMLElement | null;
                if (!cell) return;
                delete cell.dataset.syfeLatexRendered;
                delete cell.dataset.syfeLatexSrc;
                cell.textContent = cell.getAttribute("data-raw") || "";
            };
            this.onFocusOut = (event) => {
                const target = event.target as HTMLElement | null;
                const cell = target?.closest?.(".cm-table-cell") as HTMLElement | null;
                if (!cell) return;
                // 焦点离开表格单元后恢复只读公式呈现；等一帧让 activeElement 落定
                window.setTimeout(() => {
                    if (!this.view.dom.isConnected) return;
                    annotateLatexTableCells(this.view);
                }, 0);
            };
            view.contentDOM.addEventListener("focusin", this.onFocusIn, true);
            view.contentDOM.addEventListener("focusout", this.onFocusOut, true);
            annotateLatexTableCells(view);
        }

        update(update: ViewUpdate): void {
            let forced = false;
            for (const tr of update.transactions) {
                if (tr.effects.some(e => e.is(forceLatexRefresh))) { forced = true; break; }
            }
            if (forced || update.docChanged || update.selectionSet || update.viewportChanged) {
                this.decorations = buildDecorations(this.view);
                annotateLatexTableCells(this.view);
            }
        }

        destroy(): void {
            latexViews.delete(this.view);
            this.observer.disconnect();
            this.view.contentDOM.removeEventListener("focusin", this.onFocusIn, true);
            this.view.contentDOM.removeEventListener("focusout", this.onFocusOut, true);
        }
    }, {
        decorations: v => v.decorations,
    });
    return [inlinePlugin, latexBlockField];
}