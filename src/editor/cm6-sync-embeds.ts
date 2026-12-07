// CM6 同步嵌入块（Obsidian sync-embeds 的最小只读版）
//
// 语法：一个语言名为 sync 的围栏代码块，块内每行写一个 Obsidian 嵌入：
//
//   ```sync
//   ![[Note A]]
//   ![[folder/Note B#Heading|别名]]
//   ```
//
// 打开 Markdown 时，整个 sync 块被替换成卡片：每个目标文件读取一次，
// 用 Vditor.preview 渲染成只读内容。目标文件变化后重新打开页签即可刷新；
// 这里不做双向编辑同步，也不把预览写回源文件。
//
// 只处理 CM6 的 Markdown 编辑/阅读面；结构化内核和 Vditor 阅读面暂不接管。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import Vditor from "vditor";
import {readTextFile} from "../api/file";
import {resolveWikilink} from "../utils/wikilink";
import {dirname, joinPath} from "../utils/path";
import {VDITOR_CDN, ensureVditorCSS} from "../utils/vditor-assets";

const SYNC_FENCE = /^\s*```\s*sync\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;
const EMBED_LINE = /^\s*!\[\[([^\]]+)\]\]\s*$/;
const MAX_EMBED_CHARS = 200_000;

interface SyncBlock {
    from: number;
    to: number;
    source: string;
}

function scanSyncBlocks(state: EditorState): SyncBlock[] {
    const out: SyncBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        if (!SYNC_FENCE.test(doc.line(n).text)) continue;
        const start = n;
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            if (CLOSE_FENCE.test(text)) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;             // 未闭合的围栏交给普通代码块渲染
        out.push({
            from: doc.line(start).from,
            to: doc.line(end).to,
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function parseEmbeds(source: string): Array<{target: string; alias: string}> {
    const out: Array<{target: string; alias: string}> = [];
    for (const line of source.split(/\r?\n/)) {
        const m = EMBED_LINE.exec(line);
        if (!m) continue;
        const raw = m[1].trim();
        const pipe = raw.lastIndexOf("|");
        const target = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim();
        const alias = (pipe >= 0 ? raw.slice(pipe + 1) : "").trim();
        if (target) out.push({target, alias});
    }
    return out;
}

function stripFrontmatter(text: string): string {
    if (!/^---\r?\n/.test(text)) return text;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return text;
    const after = text.indexOf("\n", end + 4);
    return after >= 0 ? text.slice(after + 1) : "";
}

/** 思源 getFile 对不存在的路径会返回 HTTP 200 + {code:404,msg:"..."} 的 JSON 正文。 */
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

function themeMode(): "dark" | "light" {
    return document.documentElement.classList.contains("theme-dark") ? "dark" : "light";
}

/** 把 ![[目标]] 解析成实际可读路径；裸名优先走全库索引，相对路径回退到当前目录。 */
async function resolveEmbedPath(target: string, fromPath: string): Promise<string | null> {
    const core = target.split("#")[0].trim();
    if (!core) return null;
    const resolved = await resolveWikilink(core, dirname(fromPath));
    let path = resolved?.path || "";
    if (!path) {
        // 索引未命中时按当前目录拼接；补 .md 再试一次，覆盖 [[Note]] 的常见写法
        const guess = core.startsWith("/") ? core : joinPath(dirname(fromPath), core);
        path = guess;
        if (!/\.[A-Za-z0-9]+$/.test(path)) path += ".md";
    } else if (!/\.[A-Za-z0-9]+$/.test(path)) {
        path += ".md";
    }
    return path || null;
}

class SyncEmbedBlockWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly currentPath: string,
        readonly onOpenEmbed?: (path: string) => void,
    ) {
        super();
    }

    eq(other: SyncEmbedBlockWidget): boolean {
        return other.source === this.source && other.currentPath === this.currentPath;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-sync-embeds";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", "同步嵌入");

        const head = document.createElement("div");
        head.className = "syfe-sync-embeds__head";
        const title = document.createElement("span");
        title.className = "syfe-sync-embeds__title";
        title.textContent = "同步嵌入";
        head.appendChild(title);
        wrap.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-sync-embeds__body";
        body.textContent = "正在加载…";
        wrap.appendChild(body);

        // 卡片除链接/按钮外不把鼠标事件交给 CM6，避免点正文时光标跳进围栏。
        wrap.addEventListener("mousedown", (e) => {
            if (!(e.target as HTMLElement).closest("a,button")) e.preventDefault();
            e.stopPropagation();
        });

        ensureVditorCSS();
        void this.render(body, view);
        return wrap;
    }

    private async render(body: HTMLElement, view: EditorView): Promise<void> {
        const embeds = parseEmbeds(this.source);
        if (!embeds.length) {
            body.textContent = "sync 块里没有 ![[...]] 引用";
            view.requestMeasure();
            return;
        }
        body.innerHTML = "";
        // 先把所有卡片骨架挂上，再并行加载；否则第一个目标很慢时，
        // 后面的嵌入要等它渲染完才出现。
        await Promise.all(embeds.map((embed) => this.renderCard(body, embed, view)));
        if (!body.children.length) body.textContent = "没有可显示的嵌入";
        view.requestMeasure();
    }

    private async renderCard(
        body: HTMLElement,
        embed: {target: string; alias: string},
        view: EditorView,
    ): Promise<void> {
        const card = document.createElement("section");
        card.className = "syfe-sync-embed";
        const cardHead = document.createElement("div");
        cardHead.className = "syfe-sync-embed__head";
        const label = document.createElement("span");
        label.className = "syfe-sync-embed__label";
        label.textContent = embed.alias || embed.target;
        cardHead.appendChild(label);

        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-sync-embed__open";
        open.textContent = "打开";
        open.title = "用插件页签打开";
        open.addEventListener("mousedown", (e) => e.preventDefault());
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (this.onOpenEmbed && card.dataset.path) this.onOpenEmbed(card.dataset.path);
        });
        cardHead.appendChild(open);
        card.appendChild(cardHead);

        const content = document.createElement("div");
        content.className = "syfe-sync-embed__content vditor-reset";
        content.textContent = "加载中…";
        card.appendChild(content);
        body.appendChild(card);

        const path = await resolveEmbedPath(embed.target, this.currentPath);
        if (!path) {
            content.textContent = `无法解析嵌入目标：${embed.target}`;
            content.classList.add("is-error");
            view.requestMeasure();
            return;
        }
        card.dataset.path = path;
        open.title = `用插件页签打开：${path}`;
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
            const clipped = text.length > MAX_EMBED_CHARS
                ? `${text.slice(0, MAX_EMBED_CHARS)}\n\n…（内容过长，已截断）`
                : text;
            await Vditor.preview(content, stripFrontmatter(clipped), {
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
            if (body.isConnected) view.requestMeasure();
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, currentPath: string, onOpenEmbed?: (path: string) => void): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanSyncBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new SyncEmbedBlockWidget(block.source, currentPath, onOpenEmbed),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export interface Cm6SyncEmbedsOptions {
    currentPath: string;
    onOpenEmbed?: (path: string) => void;
}

/** 两态（live / reading）都能挂；没有 sync 块时只是一个空的 StateField。 */
export function cm6SyncEmbeds(opts: Cm6SyncEmbedsOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts.currentPath, opts.onOpenEmbed),
        update: (value, tr) => tr.docChanged
            ? buildDecorations(tr.state, opts.currentPath, opts.onOpenEmbed)
            : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}
