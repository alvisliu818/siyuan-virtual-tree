// 裸时间戳按钮(audio-player 的 live preview timestamps 最小版)。
//
// 只在「整篇笔记恰好有一个音频/视频嵌入」时由宿主启用:
//   ![[rec.mp3]]
//   00:12 今天讲的是……
// 把 00:12 / 1:02:03 渲染成可点击按钮,点击跳到媒体对应秒。
// 多个录音请用链接式时间戳(#audio-time=...&audio=别名),这里不猜绑定。
//
// 跳过:围栏代码、行内代码、Markdown/wikilink 链接、HTML 标签、frontmatter。
import {Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate} from "@codemirror/view";
import type {Extension, EditorState, Range} from "@codemirror/state";
import {parseMediaTime} from "../utils/media-timestamp";

const TS_RE = /\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?/g;
const LOOP_RE = /\[loop\]\s*(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?)\s*->\s*(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?)/gi;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const MD_LINK_RE = /!?\[[^\]\n]*\]\([^)]*\)/g;
const WIKI_RE = /!?\[\[[^\]\n]+\]\]/g;
const HTML_RE = /<\/?[A-Za-z][^>]*>/g;
const FENCE_RE = /^\s*(?:[-*+]\s+)?(`{3,}|~{3,})/;

class TimestampWidget extends WidgetType {
    constructor(
        readonly text: string,
        readonly seconds: number,
        readonly onOpen: (seconds: number) => void,
    ) {
        super();
    }

    eq(other: TimestampWidget): boolean {
        return other.text === this.text && other.seconds === this.seconds;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-cm-media-ts";
        span.textContent = this.text;
        span.title = `跳到 ${this.text}`;
        span.setAttribute("role", "button");
        span.tabIndex = 0;
        const open = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpen(this.seconds);
        };
        span.addEventListener("click", open);
        span.addEventListener("keydown", e => {
            if (e.key === "Enter" || e.key === " ") open(e);
        });
        return span;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

class LoopWidget extends WidgetType {
    constructor(
        readonly label: string,
        readonly start: number,
        readonly end: number,
        readonly onOpen: (start: number, end: number) => void,
    ) {
        super();
    }

    eq(other: LoopWidget): boolean {
        return other.label === this.label && other.start === this.start && other.end === this.end;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-cm-media-ts syfe-cm-media-loop";
        span.textContent = this.label;
        span.title = `A-B 循环 ${this.label.replace("[loop] ", "")}`;
        span.setAttribute("role", "button");
        span.tabIndex = 0;
        const open = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpen(this.start, this.end);
        };
        span.addEventListener("click", open);
        span.addEventListener("keydown", e => {
            if (e.key === "Enter" || e.key === " ") open(e);
        });
        return span;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function blockedRanges(text: string): {from: number; to: number}[] {
    const out: {from: number; to: number}[] = [];
    for (const re of [INLINE_CODE_RE, MD_LINK_RE, WIKI_RE, HTML_RE]) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
            if (m[0].length) out.push({from: m.index, to: m.index + m[0].length});
        }
    }
    return out;
}

function buildDecorations(
    state: EditorState,
    onOpen: (seconds: number) => void,
    onLoop?: (start: number, end: number) => void,
): DecorationSet {
    const ranges: Range<Decoration>[] = [];
    const sel = state.selection.main;
    let fence: string | null = null;
    let frontmatter = false;
    for (let n = 1; n <= state.doc.lines; n++) {
        const line = state.doc.line(n);
        const text = line.text;
        if (n === 1 && /^---\s*$/.test(text)) {
            frontmatter = true;
            continue;
        }
        if (frontmatter) {
            if (/^---\s*$/.test(text)) frontmatter = false;
            continue;
        }
        const fm = FENCE_RE.exec(text);
        if (fm) {
            const ch = fm[1][0];
            if (fence === null) fence = ch;
            else if (ch === fence) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const blocked = blockedRanges(text);
        const loopRanges: {from: number; to: number}[] = [];
        if (onLoop) {
            LOOP_RE.lastIndex = 0;
            let lm: RegExpExecArray | null;
            while ((lm = LOOP_RE.exec(text)) !== null) {
                const start = parseMediaTime(lm[1]);
                const end = parseMediaTime(lm[2]);
                if (start === null || end === null || end <= start) continue;
                const from = line.from + lm.index;
                const to = from + lm[0].length;
                if (sel.from < to && sel.to > from) continue;
                if (blocked.some(b => from < line.from + b.to && to > line.from + b.from)) continue;
                const label = `[loop] ${lm[1]} → ${lm[2]}`;
                ranges.push(Decoration.replace({widget: new LoopWidget(label, start, end, onLoop)}).range(from, to));
                loopRanges.push({from, to});
            }
        }
        TS_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = TS_RE.exec(text)) !== null) {
            const raw = m[0];
            const from = line.from + m.index;
            const to = from + raw.length;
            if (loopRanges.some(l => from < l.to && to > l.from)) continue;
            if (sel.from < to && sel.to > from) continue;
            if (blocked.some(b => from < line.from + b.to && to > line.from + b.from)) continue;
            // 前后必须是边界,避免把 12:34:56 里的 34:56 再匹配一遍
            const before = text[m.index - 1] || "";
            const after = text[m.index + raw.length] || "";
            if (/[0-9A-Za-z_:]/.test(before) || /[0-9A-Za-z_:]/.test(after)) continue;
            const seconds = parseMediaTime(raw);
            if (seconds === null) continue;
            ranges.push(Decoration.replace({widget: new TimestampWidget(raw, seconds, onOpen)}).range(from, to));
        }
    }
    return Decoration.set(ranges, true);
}

export function cm6MediaTimestamps(
    onOpen: (seconds: number) => void,
    onLoop?: (start: number, end: number) => void,
): Extension {
    return ViewPlugin.fromClass(class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
            this.decorations = buildDecorations(view.state, onOpen, onLoop);
        }

        update(update: ViewUpdate) {
            if (update.docChanged || update.selectionSet || update.viewportChanged) {
                this.decorations = buildDecorations(update.state, onOpen, onLoop);
            }
        }
    }, {decorations: v => v.decorations});
}
