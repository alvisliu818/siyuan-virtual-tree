// CM6 代码文件嵌入（Obsidian code-link 完整按功能迁移）。
//
// 接管独占一行的 `![[demo.ts]]` / `![[demo.ts#Symbol]]` / `![[demo.ts#class A>def b]]`
// / `![[demo.ts#L12]]` / `![[demo.ts#L12-L30]]`：
//   - 整文件：前 400 行，超出提示截断；
//   - `#L12`：目标行上下各 5 行窗口；`#L12-L30`：精确行区间；
//   - `#Symbol` / `#class A>def b`：按符号树定位，按花括号配对 / 缩进收块；
//   - 嵌入底部可点击路径栏：文件路径 + 符号层级面包屑，点祖先节点切换当前预览块；
//   - 普通代码链接 `[[demo.ts#Symbol]]` / `[alias](demo.ts#Symbol)` 支持悬停代码预览；
//   - 代码链接后紧接输入文字触发符号补全（如 `[[demo.ts]]foo` → 选符号重写为路径链接）；
// 只读预览，不写回源文件；「复制」拿到的是当前展示的源码（已去掉公共缩进）。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, hoverTooltip, type DecorationSet} from "@codemirror/view";
import {type Completion, type CompletionContext, type CompletionResult} from "@codemirror/autocomplete";
import {readTextFile} from "../api/file";
import {TEXT_EXTENSIONS} from "../constants";
import {buildCodeSymbolTree, resolveCodeSymbol, type CodeSymbolNode} from "../utils/code-outline";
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
    symbol?: CodeSymbolNode | null;
}

interface CodeLinkHit {
    from: number;
    to: number;
    target: string;
    anchor: string;
    alias: string;
    kind: "wiki" | "md";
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

function trimBlank(lines: string[]): string[] {
    let a = 0;
    let b = lines.length;
    while (a < b && !lines[a].trim()) a++;
    while (b > a && !lines[b - 1].trim()) b--;
    return lines.slice(a, b);
}

function leadingIndent(line: string): number {
    let i = 0;
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    return i;
}

/** 去掉整块公共缩进，保留相对层级。 */
function dedent(lines: string[]): string[] {
    const indents = lines.filter(l => l.trim()).map(leadingIndent);
    const margin = indents.length ? Math.min(...indents) : 0;
    return margin ? lines.map(l => (l.trim() ? l.slice(Math.min(margin, leadingIndent(l))) : "")) : lines;
}

/**
 * 按锚点切出要展示的代码。
 * anchor 形态：`L12` / `L12-L30` / `Symbol` / `class A>def b` / 空。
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
            symbol: null,
        };
    }
    const range = /^L(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(raw);
    if (range) {
        const start = Math.max(1, Math.min(all.length || 1, Number(range[1]) || 1));
        const end = range[2] ? Math.max(start, Math.min(all.length || 1, Number(range[2]) || start)) : start;
        const from = range[2] ? start : Math.max(1, start - LINE_WINDOW);
        const to = range[2] ? end : Math.min(all.length || 1, start + LINE_WINDOW);
        const lines = all.slice(from - 1, to);
        return {lines, startLine: from, truncated: false, note: "", symbol: null};
    }
    const node = resolveCodeSymbol(text, path, raw);
    if (!node) {
        return {lines: [], startLine: 1, truncated: false, note: `未找到符号「${raw}」`, symbol: null};
    }
    const start = Math.max(0, node.line - 1);
    const end = Math.max(start, Math.min(all.length - 1, node.endLine - 1));
    const lines = trimBlank(all.slice(start, end + 1));
    return {
        lines: dedent(lines),
        startLine: node.line,
        truncated: false,
        note: `${node.kind} ${node.name}`,
        symbol: node,
    };
}

function extBadge(path: string): string {
    const ext = extname(path).replace(/^\./, "").toUpperCase();
    return ext || "TXT";
}

function shortFilePath(path: string): string {
    return String(path || "").replace(/^\/data\//, "");
}

/**
 * 代码文件解析：目录相对 → 库根 → wikilink 短链索引（带超时兜底）。
 */
export async function loadCodeFile(targetRaw: string, currentPath: string): Promise<{path: string; text: string}> {
    const target = String(targetRaw || "").trim().replace(/\\/g, "/");
    if (!target) throw new Error("缺少文件路径");
    const candidates: string[] = [];
    if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith("\\\\") || target.startsWith("/")) {
        candidates.push(target);
    } else {
        const rel = normalizePath(joinPath(dirname(currentPath), target));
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
        resolveWikilink(target, dirname(currentPath)),
        new Promise<null>(r => window.setTimeout(() => r(null), 2000)),
    ]);
    if (!resolved?.path) throw new Error("找不到文件");
    if (!CODE_EXTS.has(extname(resolved.path).toLowerCase())) throw new Error("不是代码/文本文件");
    const value = await readTextFile(resolved.path);
    if (typeof value !== "string") throw new Error("无法读取");
    return {path: resolved.path, text: value};
}

class CodeEmbedWidget extends WidgetType {
    private cancelled = false;

    constructor(
        readonly block: CodeEmbedBlock,
        readonly currentPath: string,
        readonly onOpen?: (path: string) => void,
        readonly onOpenAtLine?: (path: string, line: number) => void,
        readonly showPath = true,
    ) {
        super();
    }

    eq(other: CodeEmbedWidget): boolean {
        return other.block.target === this.block.target
            && other.block.anchor === this.block.anchor
            && other.block.alias === this.block.alias
            && other.currentPath === this.currentPath
            && other.showPath === this.showPath;
    }

    get estimatedHeight(): number {
        return 200;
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
            const loaded = await loadCodeFile(block.target, this.currentPath);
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

    private paint(wrap: HTMLElement, view: EditorView, text: string, resolvedPath: string): void {
        const block = this.block;
        const tree = buildCodeSymbolTree(text, resolvedPath);
        let active: CodeSymbolNode | null = null;
        if (block.anchor && !/^L\d+/i.test(block.anchor)) {
            active = resolveCodeSymbol(text, resolvedPath, block.anchor);
        }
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
        const chip = document.createElement("span");
        chip.className = "syfe-code-embed__anchor";
        chip.textContent = active ? active.tagPath : block.anchor;
        if (!chip.textContent) chip.style.display = "none";
        head.appendChild(chip);
        const spacer = document.createElement("span");
        spacer.className = "syfe-code-embed__spacer";
        head.appendChild(spacer);

        const bodyHost = document.createElement("div");
        bodyHost.className = "syfe-code-embed__body";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "b3-button b3-button--text syfe-code-embed__btn";
        copyBtn.textContent = "复制";
        copyBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const slice = sliceCodeForEmbed(text, resolvedPath, active ? active.tagPath : block.anchor);
            void navigator.clipboard?.writeText(slice.lines.join("\n"));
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
            const line = active?.line || 1;
            if (this.onOpenAtLine) this.onOpenAtLine(resolvedPath, line);
            else this.onOpen?.(resolvedPath);
        });
        head.append(copyBtn, openBtn);
        wrap.appendChild(head);
        wrap.appendChild(bodyHost);

        const tagButtons: Array<{btn: HTMLButtonElement; node: CodeSymbolNode}> = [];
        const drawCode = (anchor: string, forNode: CodeSymbolNode | null) => {
            active = forNode;
            if (chip) {
                chip.textContent = forNode ? forNode.tagPath : anchor;
                chip.style.display = chip.textContent ? "" : "none";
            }
            for (const item of tagButtons) {
                item.btn.classList.toggle("is-active", !!forNode && (item.node === forNode || item.node.tagPath === forNode.tagPath));
            }
            bodyHost.innerHTML = "";
            const sliced = sliceCodeForEmbed(text, resolvedPath, anchor);
            if (sliced.note && !sliced.lines.length) {
                const empty = document.createElement("div");
                empty.className = "syfe-code-embed__note is-error";
                empty.textContent = sliced.note;
                bodyHost.appendChild(empty);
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
            bodyHost.appendChild(pre);
            if (sliced.note) {
                const note = document.createElement("div");
                note.className = "syfe-code-embed__note";
                note.textContent = sliced.note;
                bodyHost.appendChild(note);
            }
            view.requestMeasure();
        };

        // 底栏：文件路径 + 符号层级面包屑（showPathInEmbed 开关控制）
        if (this.showPath) {
            const foot = document.createElement("div");
            foot.className = "syfe-code-embed__foot";
            const fileLabel = document.createElement("span");
            fileLabel.className = "syfe-code-embed__footlabel";
            fileLabel.textContent = "File:";
            const pathBtn = document.createElement("button");
            pathBtn.type = "button";
            pathBtn.className = "syfe-code-embed__path-btn";
            pathBtn.textContent = shortFilePath(resolvedPath);
            pathBtn.title = resolvedPath;
            pathBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const line = active?.line || 1;
                if (this.onOpenAtLine) this.onOpenAtLine(resolvedPath, line);
                else this.onOpen?.(resolvedPath);
            });
            foot.append(fileLabel, pathBtn);

            const anchorSymbol = active || (block.anchor && !/^L\d+/i.test(block.anchor)
                ? resolveCodeSymbol(text, resolvedPath, block.anchor)
                : null);
            if (anchorSymbol) {
                active = anchorSymbol;
                const sep = document.createElement("span");
                sep.className = "syfe-code-embed__footsep";
                sep.textContent = " · ";
                const tagsLabel = document.createElement("span");
                tagsLabel.className = "syfe-code-embed__footlabel";
                tagsLabel.textContent = "Tags:";
                foot.append(sep, tagsLabel);
                anchorSymbol.chain.forEach((node, idx) => {
                    if (idx > 0) {
                        const gt = document.createElement("span");
                        gt.className = "syfe-code-embed__gt";
                        gt.textContent = " > ";
                        foot.appendChild(gt);
                    }
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "syfe-code-embed__tag-btn";
                    btn.textContent = node.tag || node.name;
                    btn.dataset.symbol = node.tagPath;
                    btn.title = node.displayPath;
                    btn.addEventListener("click", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (active && active.tagPath === node.tagPath) return;
                        drawCode(node.tagPath, node);
                    });
                    tagButtons.push({btn, node});
                    foot.appendChild(btn);
                });
            }
            wrap.appendChild(foot);
        }

        drawCode(block.anchor, active);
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

function buildDecorations(
    state: EditorState,
    currentPath: string,
    onOpen?: (path: string) => void,
    onOpenAtLine?: (path: string, line: number) => void,
    showPath = true,
): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new CodeEmbedWidget(block, currentPath, onOpen, onOpenAtLine, showPath),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6CodeEmbed(opts: {
    currentPath: string;
    onOpen?: (path: string) => void;
    onOpenAtLine?: (path: string, line: number) => void;
    showPath?: boolean;
}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts.currentPath, opts.onOpen, opts.onOpenAtLine, opts.showPath !== false),
        update: (value, tr) => tr.docChanged
            ? buildDecorations(tr.state, opts.currentPath, opts.onOpen, opts.onOpenAtLine, opts.showPath !== false)
            : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}

// ===== 普通代码链接悬停预览 =====

function codeLinkHitAt(state: EditorState, pos: number): CodeLinkHit | null {
    const line = state.doc.lineAt(pos);
    const rel = pos - line.from;
    const text = line.text;
    const hits: CodeLinkHit[] = [];
    const wikiRe = /\[\[([^#|\]\n]+)(?:#([^#|\]\n]+))?(?:\|([^\]\n]*))?\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(text))) {
        if (m.index > 0 && text[m.index - 1] === "!") continue;
        const target = (m[1] || "").trim();
        if (!isCodeTarget(target)) continue;
        hits.push({
            from: line.from + m.index,
            to: line.from + m.index + m[0].length,
            target,
            anchor: (m[2] || "").trim(),
            alias: (m[3] || "").trim(),
            kind: "wiki",
        });
    }
    const mdRe = /\[([^\]\n]*)\]\(([^#)\s\n]+)(?:#([^)|\s\n]+))?\)/g;
    while ((m = mdRe.exec(text))) {
        if (m.index > 0 && text[m.index - 1] === "!") continue;
        const target = (m[2] || "").trim();
        if (!isCodeTarget(target)) continue;
        hits.push({
            from: line.from + m.index,
            to: line.from + m.index + m[0].length,
            target,
            anchor: (m[3] || "").trim(),
            alias: (m[1] || "").trim(),
            kind: "md",
        });
    }
    for (const hit of hits) {
        const local = line.from + rel;
        if (local >= hit.from && local <= hit.to) return hit;
    }
    return null;
}

function fillHoverCard(
    dom: HTMLElement,
    hit: CodeLinkHit,
    currentPath: string,
    onOpen?: (path: string) => void,
    onOpenAtLine?: (path: string, line: number) => void,
): void {
    const render = (path: string, text: string) => {
        dom.innerHTML = "";
        const head = document.createElement("div");
        head.className = "syfe-code-hover__head";
        const badge = document.createElement("span");
        badge.className = "syfe-code-embed__badge";
        badge.textContent = extBadge(path);
        const name = document.createElement("span");
        name.className = "syfe-code-hover__name";
        name.textContent = hit.alias || basename(path);
        name.title = path;
        const anchor = document.createElement("span");
        anchor.className = "syfe-code-hover__anchor";
        anchor.textContent = hit.anchor ? `#${hit.anchor}` : "";
        head.append(badge, name, anchor);
        const spacer = document.createElement("span");
        spacer.className = "syfe-code-embed__spacer";
        head.appendChild(spacer);
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "b3-button b3-button--text syfe-code-embed__btn";
        openBtn.textContent = "打开";
        const sliced = sliceCodeForEmbed(text, path, hit.anchor);
        openBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const line = sliced.symbol?.line || 1;
            if (onOpenAtLine) onOpenAtLine(path, line);
            else onOpen?.(path);
        });
        head.appendChild(openBtn);
        dom.appendChild(head);

        if (sliced.note && !sliced.lines.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-code-hover__error";
            empty.textContent = sliced.note;
            dom.appendChild(empty);
            return;
        }
        const pre = document.createElement("div");
        pre.className = "syfe-code-hover__code";
        const maxHoverLines = 120;
        sliced.lines.slice(0, maxHoverLines).forEach((lineText, i) => {
            const row = document.createElement("div");
            row.className = "syfe-code-embed__line";
            const no = document.createElement("span");
            no.className = "syfe-code-embed__ln";
            no.textContent = String(sliced.startLine + i);
            const code = document.createElement("span");
            code.className = "syfe-code-embed__src";
            code.textContent = lineText || " ";
            row.append(no, code);
            pre.appendChild(row);
        });
        dom.appendChild(pre);
        if (sliced.lines.length > maxHoverLines) {
            const more = document.createElement("div");
            more.className = "syfe-code-hover__note";
            more.textContent = `仅预览前 ${maxHoverLines} 行，共 ${sliced.lines.length} 行 · ${sliced.note || shortFilePath(path)}`;
            dom.appendChild(more);
        } else if (sliced.note) {
            const note = document.createElement("div");
            note.className = "syfe-code-hover__note";
            note.textContent = sliced.note;
            dom.appendChild(note);
        }
    };
    dom.innerHTML = `<div class="syfe-code-hover__loading">正在读取代码…</div>`;
    void loadCodeFile(hit.target, currentPath).then(({path, text}) => {
        if (!dom.isConnected) return;
        if (text.length > MAX_CHARS) {
            dom.innerHTML = `<div class="syfe-code-hover__error">文件过大（${Math.round(text.length / 1024)} KB）</div>`;
            return;
        }
        render(path, text);
    }).catch((e) => {
        if (!dom.isConnected) return;
        dom.innerHTML = `<div class="syfe-code-hover__error">无法预览代码文件：${hit.target}（${(e as Error)?.message || e}）</div>`;
    });
}

export function cm6CodeLinkHover(opts: {
    currentPath: string;
    onOpen?: (path: string) => void;
    onOpenAtLine?: (path: string, line: number) => void;
}): Extension {
    return hoverTooltip((view, pos) => {
        const hit = codeLinkHitAt(view.state, pos);
        if (!hit) return null;
        let dom: HTMLElement | null = null;
        return {
            pos: hit.from,
            end: hit.to,
            above: true,
            create: () => {
                dom = document.createElement("div");
                dom.className = "syfe-code-hover";
                fillHoverCard(dom, hit, opts.currentPath, opts.onOpen, opts.onOpenAtLine);
                return {dom};
            },
        };
    }, {hoverTime: 350});
}

// ===== 代码链接后的符号（tag）补全 =====

const codeFileCache = new Map<string, {at: number; text: string}>();

async function cachedCodeText(path: string): Promise<string> {
    const hit = codeFileCache.get(path);
    if (hit && Date.now() - hit.at < 1500) return hit.text;
    const text = await readTextFile(path);
    if (typeof text !== "string") throw new Error("无法读取");
    codeFileCache.set(path, {at: Date.now(), text});
    if (codeFileCache.size > 24) {
        const first = codeFileCache.keys().next().value;
        if (first) codeFileCache.delete(first);
    }
    return text;
}

function editDistance(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        prev = cur;
    }
    return prev[b.length];
}

function symbolScore(node: CodeSymbolNode, query: string): number {
    const q = query.trim().toLowerCase();
    if (!q) return node.line;
    const path = node.tagPath.toLowerCase();
    const name = node.name.toLowerCase();
    const tag = node.tag.toLowerCase();
    if (name === q || tag === q || path === q) return 0;
    if (name.startsWith(q) || tag.startsWith(q) || path.startsWith(q)) return 1 + path.length * 0.001;
    const idx = path.indexOf(q);
    if (idx >= 0) return 2 + idx * 0.01;
    const pathLen = Math.max(query.length, path.length);
    return 100 + (editDistance(q, path) * 100) / Math.max(1, pathLen);
}

export function codeTagCompletionSource(currentPath: string) {
    return async (context: CompletionContext): Promise<CompletionResult | null> => {
        const line = context.state.doc.lineAt(context.pos);
        const before = line.text.slice(0, context.pos - line.from);

        interface ParsedTrigger {
            from: number;
            kind: "wiki" | "md";
            target: string;
            alias: string;
            query: string;
        }
        let trigger: ParsedTrigger | null = null;

        const wikiStart = before.lastIndexOf("[[");
        if (wikiStart >= 0 && !(wikiStart > 0 && before[wikiStart - 1] === "!")) {
            const tail = before.slice(wikiStart);
            const m = /^\[\[([^#|\]\n]+)(?:#([^#|\]\n]*))?(?:\|([^#|\]\n]+))?\]\]([^\s\[\]]*)$/.exec(tail);
            if (m) {
                trigger = {
                    from: line.from + wikiStart,
                    kind: "wiki",
                    target: (m[1] || "").trim(),
                    alias: (m[3] || "").trim(),
                    query: m[4] || "",
                };
            }
        }
        if (!trigger) {
            const m = /\[([^\]\n]*)\]\(([^#)\n]+)(?:#([^)\n]*))?\)([^\s\[\]]*)$/.exec(before);
            if (m) {
                trigger = {
                    from: line.from + m.index,
                    kind: "md",
                    target: (m[2] || "").trim(),
                    alias: (m[1] || "").trim(),
                    query: m[4] || "",
                };
            }
        }
        if (!trigger || !isCodeTarget(trigger.target)) return null;
        let loaded: {path: string; text: string};
        try {
            loaded = await loadCodeFile(trigger.target, currentPath);
        } catch {
            return null;
        }
        let text = "";
        try {
            text = await cachedCodeText(loaded.path);
        } catch {
            return null;
        }
        if (!text || text.length > MAX_CHARS) return null;
        const nodes = buildCodeSymbolTree(text, loaded.path);
        if (!nodes.length) return null;
        const ranked = nodes
            .map(node => ({node, score: symbolScore(node, trigger.query)}))
            .filter(item => !trigger.query || item.score < 100)
            .sort((a, b) => a.score - b.score || a.node.line - b.node.line)
            .slice(0, 64);
        if (!ranked.length) return null;
        const options: Completion[] = ranked.map(({node}) => {
            const label = node.displayPath;
            const apply = trigger.kind === "wiki"
                ? `[[${trigger.target}#${node.tagPath}${trigger.alias ? `|${trigger.alias}` : ""}]] `
                : `[${trigger.alias || ""}](${trigger.target}#${node.tagPath}) `;
            return {
                label,
                detail: `${basename(loaded.path)}:${node.line}`,
                apply,
                type: "code-symbol",
                boost: trigger.query ? Math.max(0, 99 - symbolScore(node, trigger.query)) : 0,
            };
        });
        return {from: trigger.from, options, filter: false};
    };
}

// 供脚本/测试与符号搜索复用的解析辅助
export function collectCodeSymbolNodes(text: string, path: string): CodeSymbolNode[] {
    return buildCodeSymbolTree(text, path);
}

export function findCodeSymbolLineInText(text: string, path: string, anchor: string): number | null {
    const node = resolveCodeSymbol(text, path, anchor);
    return node ? node.line : null;
}