// CM6 frontmatter 可点击链接（frontmatter-markdown-links 按功能实现）。
// 在源码态/展开的 frontmatter 中识别 [[Wikilink]] 与 [label](href)：
// 光标不在链接内时折叠成可点击芯片；光标/选区进入链接时显示原源码并着色。
import {type Extension} from "@codemirror/state";
import {Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate} from "@codemirror/view";
import {normalizeFrontmatterLinkTarget, parseFrontmatterLinks} from "../utils/frontmatter-links";

class FrontmatterLinkWidget extends WidgetType {
    constructor(
        private readonly label: string,
        private readonly target: string,
        private readonly syntax: string,
    ) {
        super();
    }

    eq(other: FrontmatterLinkWidget): boolean {
        return other.label === this.label && other.target === this.target && other.syntax === this.syntax;
    }

    ignoreEvent(): boolean {
        // 让 mousedown 冒泡到 EditorView.domEventHandlers 里统一打开链接
        return false;
    }

    toDOM(): HTMLElement {
        const wrap = document.createElement("span");
        wrap.className = "syfe-cm-fm-link-wrap";
        const a = document.createElement("a");
        a.className = "syfe-cm-fm-link";
        a.href = "javascript:void(0)";
        a.textContent = this.label;
        a.title = this.target;
        a.dataset.target = this.target;
        a.dataset.syntax = this.syntax;
        wrap.appendChild(a);
        return wrap;
    }
}

function decodeTarget(raw: string): string {
    if (!raw || /^(?:https?:|mailto:)/i.test(raw)) return raw;
    return normalizeFrontmatterLinkTarget(raw);
}

function valueStartOfLine(line: string): number {
    const dash = /^\s*-\s+/.exec(line);
    let idx = dash ? dash[0].length : 0;
    const colon = line.indexOf(":", idx);
    if (colon >= 0) idx = colon + 1;
    else if (!dash) return line.length;
    while (idx < line.length && (line[idx] === " " || line[idx] === "\t")) idx++;
    return idx;
}

function buildDecorations(view: EditorView): DecorationSet {
    const doc = view.state.doc;
    if (doc.lines < 3 || doc.line(1).text.trim() !== "---") return Decoration.none;
    let closeLine = -1;
    for (let n = 2; n <= doc.lines; n++) {
        if (doc.line(n).text.trim() === "---") {
            closeLine = n;
            break;
        }
    }
    if (closeLine < 3) return Decoration.none;
    const ranges: Array<{from: number; to: number; dec: Decoration}> = [];
    const sel = view.state.selection.ranges;
    for (let n = 2; n < closeLine; n++) {
        const line = doc.line(n);
        const text = line.text;
        if (!text.includes("[[") && !text.includes("](")) continue;
        const start = valueStartOfLine(text);
        if (start >= text.length) continue;
        const value = text.slice(start);
        const tokens = parseFrontmatterLinks(value);
        for (const token of tokens) {
            const from = line.from + start + token.start;
            const to = line.from + start + token.end;
            if (to <= from) continue;
            const active = sel.some(r => r.from < to && r.to > from);
            if (active) {
                ranges.push({
                    from,
                    to,
                    dec: Decoration.mark({
                        class: "syfe-cm-fm-link is-source",
                        attributes: {title: token.target},
                    }),
                });
            } else {
                ranges.push({
                    from,
                    to,
                    dec: Decoration.replace({
                        widget: new FrontmatterLinkWidget(token.label, token.target, token.syntax || "markdown"),
                        inclusive: false,
                    }),
                });
            }
        }
    }
    if (!ranges.length) return Decoration.none;
    ranges.sort((a, b) => a.from - b.from || a.to - b.to);
    const dedup: typeof ranges = [];
    let lastTo = -1;
    for (const item of ranges) {
        if (item.from < lastTo) continue;
        dedup.push(item);
        lastTo = item.to;
    }
    return Decoration.set(dedup.map(r => r.dec.range(r.from, r.to)));
}

export interface FrontmatterLinksOptions {
    currentPath?: string;
    onOpen?(target: string): void;
}

/** CM6 frontmatter 可点击链接扩展。 */
export function cm6FrontmatterLinks(options: FrontmatterLinksOptions = {}): Extension {
    const plugin = ViewPlugin.fromClass(class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
            this.decorations = buildDecorations(view);
        }

        update(update: ViewUpdate): void {
            if (update.docChanged || update.selectionSet || update.viewportChanged) {
                this.decorations = buildDecorations(update.view);
            }
        }
    }, {
        decorations: v => v.decorations,
    });
    const handlers = EditorView.domEventHandlers({
        mousedown(event, _view) {
            const targetEl = event.target as HTMLElement | null;
            const link = targetEl?.closest?.(".syfe-cm-fm-link") as HTMLElement | null;
            if (!link) return false;
            const target = decodeTarget(link.dataset.target || "");
            if (!target) return false;
            event.preventDefault();
            event.stopPropagation();
            options.onOpen?.(target);
            return true;
        },
    });
    return [plugin, handlers];
}