// md-editor（Logseq 大纲）的最小 CM6 版：
// - TODO / DOING / DONE 标记与 Ctrl/Cmd+Enter 循环
// - ((block-id)) 芯片，点击跳到同一文件里的 id:: 块
// - {{embed ((block-id))}} 只读块嵌入
//
// 不做 Logseq 的整篇接管、拖拽、多选、页面属性编辑、查询和闪卡；
// 文件仍然是标准 Markdown，关掉扩展即可回到普通编辑。
import {showMessage} from "siyuan";
import Vditor from "vditor";
import {EditorState, type Extension, type Range} from "@codemirror/state";
import {
    Decoration, EditorView, ViewPlugin, WidgetType, keymap,
    type DecorationSet, type ViewUpdate,
} from "@codemirror/view";
import {readTextFile} from "../api/file";
import {dirname, joinPath} from "../utils/path";
import {resolveWikilink} from "../utils/wikilink";
import {VDITOR_CDN, ensureVditorCSS} from "../utils/vditor-assets";
import {cycleTaskLine, findLogseqBlock} from "../utils/logseq";
import {findLogseqBlockAnywhere} from "../utils/logseq-index";

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const TASK_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)(TODO|DOING|DONE)\b/;
const REF_RE = /\(\(([A-Za-z0-9_-]{1,64})\)\)/g;
const EMBED_RE = /\{\{embed\s+\(\(([A-Za-z0-9_-]{1,64})\)\)\}\}/g;
const PAGE_EMBED_RE = /\{\{embed\s+\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]\}\}/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const MAX_EMBED_CHARS = 200_000;

interface LogseqOptions {
    currentPath?: string;
    /** 跨文件命中后由宿主打开文件并定位（path, 1-based line） */
    onOpenExternal?: (path: string, line: number) => void;
    /** 页面嵌入的「打开」按钮 */
    onOpenPage?: (path: string) => void;
}

function blockedRanges(text: string): Array<{from: number; to: number}> {
    const out: Array<{from: number; to: number}> = [];
    for (const re of [INLINE_CODE_RE]) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
            if (m[0].length) out.push({from: m.index, to: m.index + m[0].length});
        }
    }
    return out;
}

function jumpToId(view: EditorView, id: string): boolean {
    const lines = view.state.doc.toString().split("\n");
    const info = findLogseqBlock(lines, id);
    if (!info) return false;
    const line = view.state.doc.line(Math.max(1, Math.min(info.startLine + 1, view.state.doc.lines)));
    view.dispatch({
        selection: {anchor: line.from},
        effects: EditorView.scrollIntoView(line.from, {y: "center"}),
    });
    view.focus();
    return true;
}

async function jumpAcrossFiles(id: string, opts: LogseqOptions): Promise<void> {
    try {
        const hit = await findLogseqBlockAnywhere(id);
        if (!hit) {
            showMessage(`没有找到 id:: ${id}`, 3000, "info");
            return;
        }
        if (opts.onOpenExternal) {
            opts.onOpenExternal(hit.path, hit.startLine + 1);
        }
    } catch (e) {
        showMessage(`查找块失败：${(e as Error)?.message || e}`, 4000, "error");
    }
}

function jump(id: string, view: EditorView, opts: LogseqOptions): void {
    if (jumpToId(view, id)) return;
    void jumpAcrossFiles(id, opts);
}

class BlockRefWidget extends WidgetType {
    constructor(readonly id: string, readonly onJump: (id: string) => void) {
        super();
    }

    eq(other: BlockRefWidget): boolean {
        return other.id === this.id;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-logseq-ref";
        span.textContent = `((${this.id}))`;
        span.title = "点击跳到块";
        span.setAttribute("role", "button");
        span.tabIndex = 0;
        const jump = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            this.onJump(this.id);
        };
        span.addEventListener("click", jump);
        span.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") jump(e);
        });
        return span;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

class BlockEmbedWidget extends WidgetType {
    constructor(
        readonly id: string,
        readonly text: string,
        readonly found: boolean,
        readonly onJump: (id: string) => void,
        readonly onResolved?: () => void,
    ) {
        super();
    }

    eq(other: BlockEmbedWidget): boolean {
        return other.id === this.id && other.text === this.text && other.found === this.found;
    }

    get estimatedHeight(): number {
        const lines = this.text.split("\n").length;
        return Math.min(300, 44 + lines * 22);
    }

    toDOM(): HTMLElement {
        const box = document.createElement("div");
        box.className = "syfe-logseq-embed";
        const head = document.createElement("div");
        head.className = "syfe-logseq-embed__head";
        const label = document.createElement("span");
        label.className = "syfe-logseq-embed__label";
        label.textContent = `块嵌入 · ${this.id}`;
        head.appendChild(label);
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "syfe-logseq-embed__jump";
        jump.textContent = "定位";
        jump.addEventListener("mousedown", (e) => e.preventDefault());
        jump.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.onJump(this.id);
        });
        head.appendChild(jump);
        box.appendChild(head);
        const body = document.createElement("div");
        body.className = this.found ? "syfe-logseq-embed__body" : "syfe-logseq-embed__missing";
        body.textContent = this.found ? this.text : `没有找到 id:: ${this.id}`;
        box.appendChild(body);
        if (!this.found) {
            body.textContent = "正在查找…";
            void findLogseqBlockAnywhere(this.id).then((hit) => {
                if (!box.isConnected) return;
                if (hit) {
                    body.className = "syfe-logseq-embed__body";
                    body.textContent = hit.text;
                    const file = hit.path.split("/").pop() || hit.path;
                    label.textContent = `块嵌入 · ${this.id} · ${file}`;
                } else {
                    body.className = "syfe-logseq-embed__missing";
                    body.textContent = `没有找到 id:: ${this.id}`;
                }
                this.onResolved?.();
            }).catch(() => {
                if (!box.isConnected) return;
                body.className = "syfe-logseq-embed__missing";
                body.textContent = "查找块失败";
                this.onResolved?.();
            });
        }
        return box;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

class PageEmbedWidget extends WidgetType {
    constructor(
        readonly target: string,
        readonly alias: string,
        readonly currentPath: string,
        readonly onOpen?: (path: string) => void,
        readonly onResolved?: () => void,
    ) {
        super();
    }

    eq(other: PageEmbedWidget): boolean {
        return other.target === this.target
            && other.alias === this.alias
            && other.currentPath === this.currentPath;
    }

    get estimatedHeight(): number {
        return 260;
    }

    toDOM(view: EditorView): HTMLElement {
        const box = document.createElement("section");
        box.className = "syfe-sync-embeds syfe-logseq-page-embed";
        const head = document.createElement("div");
        head.className = "syfe-sync-embeds__head";
        const title = document.createElement("span");
        title.className = "syfe-sync-embeds__title";
        title.textContent = `页面嵌入 · ${this.alias || this.target}`;
        head.appendChild(title);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-sync-embed__open";
        open.textContent = "打开";
        open.style.marginLeft = "auto";
        open.addEventListener("mousedown", (e) => e.preventDefault());
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const path = box.dataset.path;
            if (path && this.onOpen) this.onOpen(path);
        });
        head.appendChild(open);
        box.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-sync-embeds__body";
        const content = document.createElement("div");
        content.className = "syfe-sync-embed__content vditor-reset";
        content.textContent = "正在加载…";
        body.appendChild(content);
        box.appendChild(body);

        ensureVditorCSS();
        void this.render(content, box, open, view);
        return box;
    }

    private async render(
        content: HTMLDivElement,
        box: HTMLElement,
        open: HTMLButtonElement,
        view: EditorView,
    ): Promise<void> {
        const path = await resolvePagePath(this.target, this.currentPath);
        if (!path) {
            content.textContent = `无法解析页面：${this.target}`;
            content.classList.add("is-error");
            open.style.display = "none";
            this.onResolved?.();
            return;
        }
        box.dataset.path = path;
        open.title = `打开：${path}`;
        const hashIndex = this.target.indexOf("#");
        const heading = hashIndex >= 0 ? this.target.slice(hashIndex + 1).trim() : "";
        try {
            const text = await readTextFile(path);
            if (!text) {
                content.textContent = "目标文件为空";
                return;
            }
            if (isMissingFilePayload(text)) {
                content.textContent = `目标文件不存在或无法读取：${path}`;
                content.classList.add("is-error");
                return;
            }
            let markdown = stripFrontmatter(text);
            if (heading) {
                const section = extractHeadingSection(markdown, heading);
                markdown = section.text;
                if (!section.found) {
                    const note = document.createElement("div");
                    note.className = "syfe-logseq-page-embed__note";
                    note.textContent = `未找到标题「${heading}」，已显示整页`;
                    content.parentElement?.insertBefore(note, content);
                }
            }
            const clipped = markdown.length > MAX_EMBED_CHARS
                ? `${markdown.slice(0, MAX_EMBED_CHARS)}\n\n…（内容过长，已截断）`
                : markdown;
            await Vditor.preview(content, clipped, {
                mode: themeMode(),
                cdn: VDITOR_CDN,
                theme: {current: themeMode(), path: `${VDITOR_CDN}/dist/css/content-theme`},
            });
            content.querySelectorAll("a").forEach((a) => {
                a.setAttribute("target", "_blank");
                a.setAttribute("rel", "noreferrer");
            });
        } catch (e) {
            content.textContent = `读取失败：${(e as Error)?.message || e}`;
            content.classList.add("is-error");
        } finally {
            if (box.isConnected) view.requestMeasure();
            this.onResolved?.();
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function themeMode(): "dark" | "light" {
    return document.documentElement.classList.contains("theme-dark") ? "dark" : "light";
}

function stripFrontmatter(text: string): string {
    if (!/^---\r?\n/.test(text)) return text;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return text;
    const after = text.indexOf("\n", end + 4);
    return after >= 0 ? text.slice(after + 1) : "";
}

function isMissingFilePayload(text: string): boolean {
    const t = text.trim();
    if (!t.startsWith("{") || !/"code"\s*:/.test(t)) return false;
    try {
        const body = JSON.parse(t);
        return typeof body?.code === "number" && body.code !== 0;
    } catch {
        return false;
    }
}

async function resolvePagePath(target: string, fromPath: string): Promise<string | null> {
    const core = target.split("#")[0]!.trim();
    if (!core) return null;
    const resolved = await resolveWikilink(core, dirname(fromPath));
    let path = resolved?.path || "";
    if (!path) {
        const guess = core.startsWith("/") ? core : joinPath(dirname(fromPath), core);
        path = guess;
        if (!/\.[A-Za-z0-9]+$/.test(path)) path += ".md";
    } else if (!/\.[A-Za-z0-9]+$/.test(path)) {
        path += ".md";
    }
    return path || null;
}

function normalizeHeadingText(text: string): string {
    return text
        .replace(/\s+#+\s*$/, "")
        .replace(/[*_`~]/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

function headingSlug(text: string): string {
    return normalizeHeadingText(text)
        .replace(/[^\w\u4e00-\u9fa5-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

interface HeadingSection {
    text: string;
    found: boolean;
}

/** 取出指定标题到下一个同级/更高级标题之间的内容；标题不存在时返回整篇并标记 found=false。 */
function extractHeadingSection(markdown: string, heading: string): HeadingSection {
    const lines = markdown.split(/\r?\n/);
    const wanted = normalizeHeadingText(heading);
    const wantedSlug = headingSlug(heading);
    let start = -1;
    let level = 0;
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(text);
        if (fenceMatch) {
            const ch = fenceMatch[1]![0]!;
            if (fence === null) fence = ch;
            else if (ch === fence) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const match = /^(#{1,6})\s+(.+?)\s*$/.exec(text);
        if (!match) continue;
        const title = match[2]!;
        if (normalizeHeadingText(title) === wanted || headingSlug(title) === wantedSlug) {
            start = i;
            level = match[1]!.length;
            break;
        }
    }
    if (start < 0) return {text: markdown, found: false};

    let end = lines.length;
    fence = null;
    for (let i = start + 1; i < lines.length; i++) {
        const text = lines[i]!;
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(text);
        if (fenceMatch) {
            const ch = fenceMatch[1]![0]!;
            if (fence === null) fence = ch;
            else if (ch === fence) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const match = /^(#{1,6})\s+/.exec(text);
        if (match && match[1]!.length <= level) {
            end = i;
            break;
        }
    }
    return {text: lines.slice(start, end).join("\n").trimEnd(), found: true};
}

function buildDecorations(state: EditorState, view: EditorView, opts: LogseqOptions): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    const lines = state.doc.toString().split("\n");
    let fence: string | null = null;
    for (let n = 1; n <= state.doc.lines; n++) {
        const line = state.doc.line(n);
        const text = line.text;
        const fenceMatch = FENCE_RE.exec(text);
        if (fenceMatch) {
            const ch = fenceMatch[1]![0]!;
            if (fence === null) fence = ch;
            else if (ch === fence) fence = null;
            continue;
        }
        if (fence !== null) continue;

        const task = TASK_RE.exec(text);
        if (task) {
            const from = line.from + task[1]!.length;
            const to = from + task[2]!.length;
            ranges.push(Decoration.mark({
                class: `syfe-logseq-marker syfe-logseq-marker--${task[2]!.toLowerCase()}`,
            }).range(from, to));
        }

        const blocked = blockedRanges(text);
        const embedRanges: Array<{from: number; to: number}> = [];
        EMBED_RE.lastIndex = 0;
        let em: RegExpExecArray | null;
        while ((em = EMBED_RE.exec(text)) !== null) {
            const from = line.from + em.index;
            const to = from + em[0].length;
            if (blocked.some((b) => from < line.from + b.to && to > line.from + b.from)) continue;
            const id = em[1]!;
            const info = findLogseqBlock(lines, id);
            embedRanges.push({from, to});
            ranges.push(Decoration.replace({
                widget: new BlockEmbedWidget(
                    id,
                    info?.text || "",
                    !!info,
                    (x) => jump(x, view, opts),
                    () => view.requestMeasure(),
                ),
            }).range(from, to));
        }

        PAGE_EMBED_RE.lastIndex = 0;
        let pm: RegExpExecArray | null;
        while ((pm = PAGE_EMBED_RE.exec(text)) !== null) {
            const from = line.from + pm.index;
            const to = from + pm[0].length;
            if (blocked.some((b) => from < line.from + b.to && to > line.from + b.from)) continue;
            ranges.push(Decoration.replace({
                widget: new PageEmbedWidget(
                    pm[1]!.trim(),
                    (pm[2] || "").trim(),
                    opts.currentPath || "",
                    opts.onOpenPage,
                    () => view.requestMeasure(),
                ),
            }).range(from, to));
        }

        REF_RE.lastIndex = 0;
        let rm: RegExpExecArray | null;
        while ((rm = REF_RE.exec(text)) !== null) {
            const from = line.from + rm.index;
            const to = from + rm[0].length;
            if (embedRanges.some((r) => from < r.to && to > r.from)) continue;
            if (blocked.some((b) => from < line.from + b.to && to > line.from + b.from)) continue;
            ranges.push(Decoration.replace({
                widget: new BlockRefWidget(rm[1]!, (id) => jump(id, view, opts)),
            }).range(from, to));
        }
    }
    return Decoration.set(ranges, true);
}

class LogseqViewPlugin {
    decorations: DecorationSet;

    constructor(view: EditorView, private readonly opts: LogseqOptions) {
        this.decorations = buildDecorations(view.state, view, opts);
    }

    update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged) {
            this.decorations = buildDecorations(update.state, update.view, this.opts);
        }
    }
}

const taskKeymap = keymap.of([{
    key: "Mod-Enter",
    run: (view) => {
        if (view.state.readOnly) return false;
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        const edit = cycleTaskLine(line.text);
        if (!edit) return false;
        view.dispatch({
            changes: {from: line.from + edit.from, to: line.from + edit.to, insert: edit.insert},
            userEvent: "input",
        });
        return true;
    },
}]);

export function cm6LogseqBlocks(opts: LogseqOptions = {}): Extension[] {
    return [
        taskKeymap,
        ViewPlugin.define((view) => new LogseqViewPlugin(view, opts), {
            decorations: (v) => v.decorations,
        }),
    ];
}
