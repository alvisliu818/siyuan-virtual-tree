// CM6 代码文件嵌入（Obsidian code-link 的只读移植）。
//
// 接管独占一行的 `![[demo.ts]]` / `![[demo.ts#Symbol]]` / `![[demo.ts#L12]]`
// / `![[demo.ts#L12-L30]]`：
//   - 整文件：前 400 行，超出提示截断；
//   - `#L12`：目标行上下各 5 行窗口；`#L12-L30`：精确行区间；
//   - `#Symbol`：用 code-outline 的正则定位符号，按花括号配对 / 缩进收块。
// 只读预览，不写回源文件；「复制」拿到的是当前展示的源码（已去掉公共缩进）。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {readTextFile} from "../api/file";
import {TEXT_EXTENSIONS} from "../constants";
import {parseCodeOutline} from "../utils/code-outline";
import {basename, dirname, extname, joinPath, normalizePath, SIYUAN_ROOT} from "../utils/path";
import {resolveWikilink} from "../utils/wikilink";

const EMBED_LINE = /^\s*!\[\[([^\]|#\n]+?)(?:#([^\]|\n]+))?(?:\|([^\]]*))?\]\]\s*$/;
const MAX_LINES = 400;
const MAX_CHARS = 512 * 1024;
const LINE_WINDOW = 5;

// 只接管「代码/文本」类，Markdown / 图片 / 画布 / 图表各有自己的嵌入器。
const CODE_EXTS = new Set([...TEXT_EXTENSIONS].filter(ext =>
    ext !== ".md" && ext !== ".markdown" && ext !== ".svg" && ext !== ".excalidraw"));

interface CodeEmbedBlock {
    from: number;
    to: number;
    target: string;
    anchor: string;
    alias: string;
    title: string;
}

interface CodeSlice {
    lines: string[];
    startLine: number;
    truncated: boolean;
    note: string;
}

function isCodeTarget(target: string): boolean {
    return CODE_EXTS.has(extname(String(target || "").trim()).toLowerCase());
}

function scanBlocks(state: EditorState): CodeEmbedBlock[] {
    const out: CodeEmbedBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        const m = EMBED_LINE.exec(line.text);
        if (!m) continue;
        const target = (m[1] || "").trim();
        if (!target || !isCodeTarget(target)) continue;
        out.push({
            from: line.from,
            to: line.to,
            target,
            anchor: (m[2] || "").trim(),
            alias: (m[3] || "").trim(),
            title: basename(target),
        });
    }
    return out;
}

function leadingIndent(line: string): number {
    let i = 0;
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    return i;
}

/** 从符号行往下收块：花括号配对优先，纯缩进语言（Python 等）按缩进。 */
function symbolBlockEnd(lines: string[], start: number): number {
    const indent = leadingIndent(lines[start] || "");
    let depth = 0;
    let sawBrace = false;
    const limit = Math.min(lines.length - 1, start + 300);
    for (let i = start; i <= limit; i++) {
        const line = lines[i];
        for (const ch of line) {
            if (ch === "{") {
                depth++;
                sawBrace = true;
            } else if (ch === "}") {
                depth = Math.max(0, depth - 1);
            }
        }
        if (sawBrace && depth === 0 && i > start) return i;
        if (!sawBrace && i > start) {
            const t = line.trim();
            if (!t || t.startsWith("//") || t.startsWith("#") || t.startsWith("*")) continue;
            if (leadingIndent(line) <= indent) return i - 1;
        }
    }
    return limit;
}

function trimBlank(lines: string[]): string[] {
    let a = 0;
    let b = lines.length;
    while (a < b && !lines[a].trim()) a++;
    while (b > a && !lines[b - 1].trim()) b--;
    return lines.slice(a, b);
}

/** 去掉整块公共缩进，保留相对层级。 */
function dedent(lines: string[]): string[] {
    const indents = lines.filter(l => l.trim()).map(leadingIndent);
    const margin = indents.length ? Math.min(...indents) : 0;
    return margin ? lines.map(l => (l.trim() ? l.slice(Math.min(margin, leadingIndent(l))) : "")) : lines;
}

/**
 * 按锚点切出要展示的代码。
 * anchor 形态：`L12` / `L12-L30` / `Symbol` / 空。
 */
export function sliceCodeForEmbed(text: string, path: string, anchor: string): CodeSlice {
    const all = text.replace(/\r\n?/g, "\n").split("\n");
    const raw = String(anchor || "").trim();
    if (!raw) {
        const truncated = all.length > MAX_LINES;
        return {
            lines: all.slice(0, MAX_LINES),
            startLine: 1,
            truncated,
            note: truncated ? `仅显示前 ${MAX_LINES} 行（共 ${all.length} 行）` : "",
        };
    }
    const range = /^L(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(raw);
    if (range) {
        const start = Math.max(1, Math.min(all.length || 1, Number(range[1]) || 1));
        const end = range[2] ? Math.max(start, Math.min(all.length || 1, Number(range[2]) || start)) : start;
        const from = range[2] ? start : Math.max(1, start - LINE_WINDOW);
        const to = range[2] ? end : Math.min(all.length || 1, start + LINE_WINDOW);
        const lines = all.slice(from - 1, to);
        return {lines, startLine: from, truncated: false, note: ""};
    }
    const symbols = parseCodeOutline(text, path);
    const exact = symbols.find(s => s.name === raw);
    const loose = exact || symbols.find(s => s.name.toLowerCase() === raw.toLowerCase());
    if (!loose) {
        return {lines: [], startLine: 1, truncated: false, note: `未找到符号「${raw}」`};
    }
    const start = Math.max(0, loose.line - 1);
    const end = Math.max(start, symbolBlockEnd(all, start));
    const lines = trimBlank(all.slice(start, end + 1));
    return {
        lines: dedent(lines),
        startLine: loose.line,
        truncated: false,
        note: `${loose.kind} ${loose.name}`,
    };
}

function extBadge(path: string): string {
    const ext = extname(path).replace(/^\./, "").toUpperCase();
    return ext || "TXT";
}

class CodeEmbedWidget extends WidgetType {
    private cancelled = false;

    constructor(
        readonly block: CodeEmbedBlock,
        readonly currentPath: string,
        readonly onOpen?: (path: string) => void,
    ) {
        super();
    }

    eq(other: CodeEmbedWidget): boolean {
        return other.block.target === this.block.target
            && other.block.anchor === this.block.anchor
            && other.block.alias === this.block.alias
            && other.currentPath === this.currentPath;
    }

    get estimatedHeight(): number {
        return 180;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-code-embed";
        wrap.contentEditable = "false";
        wrap.innerHTML = `<div class="syfe-code-embed__loading">正在读取代码…</div>`;
        void this.render(wrap, view);
        return wrap;
    }

    private async render(wrap: HTMLElement, view: EditorView): Promise<void> {
        const block = this.block;
        let resolvedPath = "";
        let text = "";
        try {
            const loaded = await this.loadCode(block);
            if (this.cancelled || !wrap.isConnected) return;
            resolvedPath = loaded.path;
            text = loaded.text;
            if (text.length > MAX_CHARS) throw new Error(`文件过大（${Math.round(text.length / 1024)} KB）`);
        } catch (e) {
            if (this.cancelled || !wrap.isConnected) return;
            wrap.innerHTML = "";
            const err = document.createElement("div");
            err.className = "syfe-code-embed__error";
            err.textContent = `无法预览代码文件：${block.target}（${(e as Error)?.message || e}）`;
            wrap.appendChild(err);
            view.requestMeasure();
            return;
        }
        if (this.cancelled) return;
        this.paint(wrap, view, text, resolvedPath);
    }

    /**
     * 代码嵌入的路径解析：先按「当前文件目录 → 库根」直接读，
     * 命不中才回退短链索引（索引在全库大文件多时可能很慢，加超时兜底）。
     * 顺序与 Obsidian 的同一目录优先一致，避免每次嵌入都触发全库扫描。
     */
    private async loadCode(block: CodeEmbedBlock): Promise<{path: string; text: string}> {
        const target = block.target.replace(/\\/g, "/");
        const candidates: string[] = [];
        if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith("\\\\") || target.startsWith("/")) {
            candidates.push(target);
        } else {
            const rel = normalizePath(joinPath(dirname(this.currentPath), target));
            if (rel) candidates.push(rel);
            const rootRel = normalizePath(joinPath(SIYUAN_ROOT, target));
            if (rootRel && !candidates.includes(rootRel)) candidates.push(rootRel);
        }
        for (const candidate of candidates) {
            if (!CODE_EXTS.has(extname(candidate).toLowerCase())) continue;
            try {
                const value = await readTextFile(candidate);
                if (typeof value === "string") return {path: candidate, text: value};
            } catch {
                // 下一个候选
            }
        }
        const resolved = await Promise.race([
            resolveWikilink(block.target, dirname(this.currentPath)),
            new Promise<null>(r => window.setTimeout(() => r(null), 2000)),
        ]);
        if (!resolved?.path) throw new Error("找不到文件");
        if (!CODE_EXTS.has(extname(resolved.path).toLowerCase())) throw new Error("不是代码/文本文件");
        const value = await readTextFile(resolved.path);
        if (typeof value !== "string") throw new Error("无法读取");
        return {path: resolved.path, text: value};
    }

    private paint(wrap: HTMLElement, view: EditorView, text: string, resolvedPath: string): void {
        const block = this.block;
        const sliced = sliceCodeForEmbed(text, resolvedPath, block.anchor);
        wrap.innerHTML = "";

        const head = document.createElement("div");
        head.className = "syfe-code-embed__head";
        const badge = document.createElement("span");
        badge.className = "syfe-code-embed__badge";
        badge.textContent = extBadge(resolvedPath);
        const name = document.createElement("span");
        name.className = "syfe-code-embed__name";
        name.textContent = block.alias || block.title;
        name.title = resolvedPath;
        head.append(badge, name);
        if (block.anchor) {
            const chip = document.createElement("span");
            chip.className = "syfe-code-embed__anchor";
            chip.textContent = block.anchor;
            head.appendChild(chip);
        }
        const spacer = document.createElement("span");
        spacer.className = "syfe-code-embed__spacer";
        head.appendChild(spacer);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "b3-button b3-button--text syfe-code-embed__btn";
        copyBtn.textContent = "复制";
        copyBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            void navigator.clipboard?.writeText(sliced.lines.join("\n"));
            copyBtn.textContent = "已复制";
            window.setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
        });
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "b3-button b3-button--text syfe-code-embed__btn";
        openBtn.textContent = "打开";
        openBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpen?.(resolvedPath);
        });
        head.append(copyBtn, openBtn);
        wrap.appendChild(head);

        if (sliced.note && !sliced.lines.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-code-embed__note is-error";
            empty.textContent = sliced.note;
            wrap.appendChild(empty);
            view.requestMeasure();
            return;
        }

        const pre = document.createElement("div");
        pre.className = "syfe-code-embed__code";
        sliced.lines.forEach((line, i) => {
            const row = document.createElement("div");
            row.className = "syfe-code-embed__line";
            const no = document.createElement("span");
            no.className = "syfe-code-embed__ln";
            no.textContent = String(sliced.startLine + i);
            const code = document.createElement("span");
            code.className = "syfe-code-embed__src";
            code.textContent = line || " ";
            row.append(no, code);
            pre.appendChild(row);
        });
        wrap.appendChild(pre);
        if (sliced.note) {
            const note = document.createElement("div");
            note.className = "syfe-code-embed__note";
            note.textContent = sliced.note;
            wrap.appendChild(note);
        }
        // 卡片整体不参与光标事件，避免点一下就把源码变成可编辑文本。
        wrap.addEventListener("mousedown", (e) => {
            if ((e.target as HTMLElement)?.closest("button")) return;
            e.stopPropagation();
        });
        view.requestMeasure();
    }

    destroy(): void {
        this.cancelled = true;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, currentPath: string, onOpen?: (path: string) => void): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new CodeEmbedWidget(block, currentPath, onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6CodeEmbed(opts: {currentPath: string; onOpen?: (path: string) => void}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts.currentPath, opts.onOpen),
        update: (value, tr) => tr.docChanged
            ? buildDecorations(tr.state, opts.currentPath, opts.onOpen)
            : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}