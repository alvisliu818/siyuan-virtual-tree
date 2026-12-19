// CM6 tag-page 围栏块：对齐参考仓库 tag-pages 的标签页代码块。
//
// 用法：
//   ```tag-page
//   tag: 项目/思源
//   show-subtags: true
//   limit: 100
//   ```
// 渲染该标签关联的原生思源文档（点击在思源中打开）与子标签（点击切换查看），
// 并可一键打开/创建对应「标签页」文档。数据全部复用 utils/siyuan-tags 的 SQL 查询。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {
    createNativeNoteWithTag,
    listAllTags,
    listDocsForNativeTag,
    normalizeTag,
    openOrCreateNativeTagPage,
    type NativeTagDoc,
} from "../utils/siyuan-tags";

const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*(tag-page)\s*$/i;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;

export interface TagPageBlockConfig {
    tag: string;
    showSubtags: boolean;
    includeChildren: boolean;
    limit: number;
    folder?: string;
}

interface TagPageBlock {
    from: number;
    to: number;
    source: string;
}

function scanTagPageBlocks(state: EditorState): TagPageBlock[] {
    const out: TagPageBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.exec(doc.line(n).text);
        if (!open) continue;
        const marker = open[1][0];
        const start = n;
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            const close = CLOSE_FENCE.exec(text);
            if (close && close[1][0] === marker) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;
        out.push({from: doc.line(start).from, to: doc.line(end).to, source: lines.join("\n")});
        n = end;
    }
    return out;
}

function parseBool(v: string | undefined, fallback: boolean): boolean {
    if (v === undefined) return fallback;
    const s = String(v).trim().toLowerCase();
    if (["false", "0", "no", "off", "否", "关闭"].includes(s)) return false;
    if (["true", "1", "yes", "on", "是", "开启"].includes(s)) return true;
    return fallback;
}

/** 解析 ```tag-page 块内容；缺少 tag 时抛错由 widget 展示提示。 */
export function parseTagPageBlock(source: string): TagPageBlockConfig {
    const raw = String(source ?? "").replace(/\r/g, "");
    let tag = "";
    let showSubtags = true;
    let includeChildren = false;
    let limit = 100;
    let folder: string | undefined;
    const bare: string[] = [];
    for (const line of raw.split("\n")) {
        const text = line.trim();
        if (!text || text.startsWith("//")) continue;
        const m = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(text);
        if (!m) {
            bare.push(text);
            continue;
        }
        const key = m[1].toLowerCase().replace(/_/g, "-");
        const value = m[2].trim();
        if (key === "tag" || key === "tags") tag = value.split(/[,，]/)[0] || "";
        else if (key === "show-subtags" || key === "showsubtags") showSubtags = parseBool(value, true);
        else if (key === "include-children" || key === "includechildren") includeChildren = parseBool(value, false);
        else if (key === "limit") {
            const n = Math.floor(Number(value) || 0);
            if (n > 0) limit = Math.max(1, Math.min(500, n));
        } else if (key === "folder" && value) folder = value;
    }
    if (!tag && bare.length) tag = bare[0];
    tag = normalizeTag(tag);
    if (!tag) throw new Error("tag-page 代码块缺少 tag: 标签名");
    return {tag, showSubtags, includeChildren, limit, folder};
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

function openSiyuanDoc(id: string): void {
    if (!id) return;
    try {
        window.open(`siyuan://blocks/${encodeURIComponent(id)}`, "_blank");
    } catch {
        /* 非 Electron 预览环境忽略 */
    }
}

class TagPageBlockWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly currentPath: string,
        readonly onOpen?: (path: string, line?: number) => void,
    ) {
        super();
    }

    eq(other: TagPageBlockWidget): boolean {
        return other.source === this.source && other.currentPath === this.currentPath;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-tag-page-block";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", "Tag Page");

        const head = document.createElement("div");
        head.className = "syfe-tag-page-block__head";
        const badge = document.createElement("span");
        badge.className = "syfe-tag-page-block__badge";
        badge.textContent = "Tag Page";
        const tagEl = document.createElement("span");
        tagEl.className = "syfe-tag-page-block__tag";
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "syfe-tag-page-block__btn syfe-tag-page-block__btn--primary";
        openBtn.textContent = "打开标签页";
        openBtn.title = "在思源中打开或创建该标签的标签页文档";
        const newBtn = document.createElement("button");
        newBtn.type = "button";
        newBtn.className = "syfe-tag-page-block__btn";
        newBtn.textContent = "新建带此标签的笔记";
        newBtn.title = "新建一篇带该标签的思源原生笔记";
        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "syfe-tag-page-block__btn";
        refreshBtn.textContent = "刷新";
        head.append(badge, tagEl, openBtn, newBtn, refreshBtn);
        wrap.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-tag-page-block__body";
        body.textContent = "正在加载标签页…";
        wrap.appendChild(body);

        wrap.addEventListener("mousedown", e => {
            if (!(e.target as HTMLElement).closest("button,a")) e.preventDefault();
            e.stopPropagation();
        });

        let cfg: TagPageBlockConfig;
        try {
            cfg = parseTagPageBlock(this.source);
        } catch (e) {
            tagEl.textContent = "未指定标签";
            body.innerHTML = `<div class="syfe-tag-page-block__error">${esc((e as Error)?.message || e)}</div>`;
            openBtn.style.display = "none";
            newBtn.style.display = "none";
            refreshBtn.style.display = "none";
            return wrap;
        }

        let currentTag = cfg.tag;
        const render = async (tag: string) => {
            currentTag = tag;
            tagEl.textContent = `#${tag}`;
            body.innerHTML = `<div class="syfe-tag-page-block__loading">正在加载 #${esc(tag)} …</div>`;
            try {
                const [docs, allTags]: [NativeTagDoc[], string[]] = await Promise.all([
                    listDocsForNativeTag(tag, cfg.includeChildren),
                    cfg.showSubtags ? listAllTags() : Promise.resolve([]),
                ]);
                const listed = docs.slice(0, cfg.limit);
                const subtags = cfg.showSubtags
                    ? allTags.filter(t => t.startsWith(tag + "/")).slice(0, 80)
                    : [];
                const subHtml = subtags.length
                    ? `<div class="syfe-tag-page-block__subs">
                        ${subtags.map(t => `<button type="button" class="syfe-tag-page-block__subtag" data-tag-page-tag="${escAttr(t)}">#${esc(t)}</button>`).join("")}
                    </div>`
                    : "";
                const docHtml = listed.length
                    ? `<div class="syfe-tag-page-block__docs">${listed.map(d => `<button type="button" class="syfe-tag-page-block__doc" data-tag-page-doc="${escAttr(d.rootId)}" title="在思源中打开">
                            <span class="syfe-tag-page-block__doc-title">${esc(d.title || d.rootId)}</span>
                            ${d.hpath ? `<span class="syfe-tag-page-block__doc-path">${esc(d.hpath)}</span>` : ""}
                        </button>`).join("")}</div>`
                    : `<div class="syfe-tag-page-block__empty">还没有笔记使用这个标签。</div>`;
                body.innerHTML = `
                    <div class="syfe-tag-page-block__meta">关联文档 ${docs.length} 篇${docs.length > listed.length ? `（显示前 ${listed.length} 篇）` : ""}${subtags.length ? ` · 子标签 ${subtags.length} 个` : ""}</div>
                    ${subHtml}
                    ${docHtml}
                    <div class="syfe-tag-page-block__foot">数据来自思源原生标签索引 · 点击文档在思源中打开</div>`;
                if (wrap.isConnected) view.requestMeasure();
            } catch (e) {
                body.innerHTML = `<div class="syfe-tag-page-block__error">加载失败：${esc((e as Error)?.message || e)}</div>`;
            }
        };

        openBtn.addEventListener("click", e => {
            e.preventDefault();
            e.stopPropagation();
            void (async () => {
                try {
                    const docId = await openOrCreateNativeTagPage(currentTag, {folder: cfg.folder});
                    if (docId) openSiyuanDoc(docId);
                } catch (err) {
                    body.innerHTML = `<div class="syfe-tag-page-block__error">打开标签页失败：${esc((err as Error)?.message || err)}</div>`;
                }
            })();
        });
        refreshBtn.addEventListener("click", e => {
            e.preventDefault();
            e.stopPropagation();
            void render(currentTag);
        });
        newBtn.addEventListener("click", e => {
            e.preventDefault();
            e.stopPropagation();
            void (async () => {
                try {
                    const docId = await createNativeNoteWithTag(currentTag, {folder: cfg.folder});
                    if (docId) openSiyuanDoc(docId);
                    await render(currentTag);
                } catch (err) {
                    body.innerHTML = `<div class="syfe-tag-page-block__error">新建笔记失败：${esc((err as Error)?.message || err)}</div>`;
                }
            })();
        });
        body.addEventListener("click", e => {
            const target = e.target as HTMLElement;
            const sub = target.closest("[data-tag-page-tag]") as HTMLElement | null;
            if (sub) {
                e.preventDefault();
                e.stopPropagation();
                const next = sub.dataset.tagPageTag || "";
                if (next) void render(next);
                return;
            }
            const doc = target.closest("[data-tag-page-doc]") as HTMLElement | null;
            if (doc) {
                e.preventDefault();
                e.stopPropagation();
                openSiyuanDoc(doc.dataset.tagPageDoc || "");
            }
        });
        void render(cfg.tag);
        return wrap;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

export interface Cm6TagPageBlockOptions {
    currentPath: string;
    onOpen?: (path: string, line?: number) => void;
}

function buildDecorations(state: EditorState, opts: Cm6TagPageBlockOptions): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanTagPageBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new TagPageBlockWidget(block.source, opts.currentPath, opts.onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

/** 在 CM6 编辑/阅读态接管 ```tag-page 围栏块。 */
export function cm6TagPageBlocks(opts: Cm6TagPageBlockOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: state => buildDecorations(state, opts),
        update(value, tr) {
            if (tr.docChanged) return buildDecorations(tr.state, opts);
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    return [field];
}

/** 生成插入笔记里的 tag-page 代码块文本。 */
export function buildTagPageCodeblock(tag: string, opts: {showSubtags?: boolean; includeChildren?: boolean; limit?: number; folder?: string} = {}): string {
    const lines = [`tag: ${normalizeTag(tag) || tag}`];
    if (opts.showSubtags === false) lines.push("show-subtags: false");
    if (opts.includeChildren === true) lines.push("include-children: true");
    if (opts.limit) lines.push(`limit: ${Math.max(1, Math.min(500, Math.floor(opts.limit)))}`);
    if (opts.folder) lines.push(`folder: ${opts.folder}`);
    return "```tag-page\n" + lines.join("\n") + "\n```\n";
}