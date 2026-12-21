// 嵌媒体时间戳按钮(audio-player 的 live preview timestamps)。
//
// 裸时间戳按钮只在「整篇笔记恰好有一个音频/视频嵌入」时由宿主启用:
//   ![[rec.mp3]]
//   00:12 今天讲的是……
// 把 00:12 / 1:02:03 渲染成可点击按钮,点击跳到媒体对应秒。
// 多个录音请用链接式时间戳(#audio-time=...&audio=别名)。
//
// 链接式时间戳(不依赖单媒体限制,多录音/多视频按别名/路径分组):
//   [00:13](#audio-time=00:13&audio=part1)
//   [01:40:05](#video-time=1:40:05&video=demo)
// 实时预览/源码态渲染为可点击控件,点击走宿主 openLinkFromEditor;播放高亮只在所属别名/路径分组内生效。
//
// 播放状态(由宿主轮询媒体页签/内嵌播放器后派发 setMediaPlaybackState):
// - 当前时间对应的时间戳高亮(.is-active),图标随播放状态在 ▶/⏸ 间切换;
// - 再次点击当前时间戳可切换播放/暂停(宿主收到 active=true 处理);
// - 循环区间在范围内时高亮,再次点击由宿主停止 A-B 循环。
//
// 跳过:围栏代码、行内代码、非媒体时间戳 Markdown/wikilink 链接、HTML 标签、frontmatter。
import {StateEffect, StateField} from "@codemirror/state";
import {Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate} from "@codemirror/view";
import type {Extension, EditorState, Range} from "@codemirror/state";
import {
    findMediaEmbeddings,
    findMediaTimeLinks,
    mediaTimeLinkActiveIndexes,
    parseMediaTime,
    type MediaTimeKind,
    type MediaTimeLink,
} from "../utils/media-timestamp";

const TS_RE = /\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?/g;
const LOOP_RE = /\[loop\]\s*(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?)\s*->\s*(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?)/gi;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const MD_LINK_RE = /!?\[[^\]\n]*\]\([^)]*\)/g;
const WIKI_RE = /!?\[\[[^\]\n]+\]\]/g;
const HTML_RE = /<\/?[A-Za-z][^>]*>/g;
const FENCE_RE = /^\s*(?:[-*+]\s+)?(`{3,}|~{3,})/;

export interface MediaPlaybackState {
    seconds: number;
    playing: boolean;
    /** 当前播放媒体类型/别名/源路径(用于链接式时间戳按别名分组高亮) */
    kind?: MediaTimeKind;
    alias?: string;
    mediaPath?: string;
}

/** 更新当前媒体播放位置/播放态;由 Markdown 页签轮询媒体播放器后派发 */
export const setMediaPlaybackState = StateEffect.define<MediaPlaybackState>();

const playbackStateField = StateField.define<MediaPlaybackState>({
    create: () => ({seconds: -1, playing: false}),
    update: (value, tr) => {
        let next = value;
        for (const ef of tr.effects) {
            if (ef.is(setMediaPlaybackState)) {
                next = {
                    seconds: ef.value.seconds,
                    playing: !!ef.value.playing,
                    ...(ef.value.kind ? {kind: ef.value.kind} : {}),
                    ...(ef.value.alias ? {alias: ef.value.alias} : {}),
                    ...(ef.value.mediaPath ? {mediaPath: ef.value.mediaPath} : {}),
                };
            }
        }
        return next;
    },
});

class TimestampWidget extends WidgetType {
    constructor(
        readonly text: string,
        readonly seconds: number,
        readonly active: boolean,
        readonly playing: boolean,
        readonly onOpen: (seconds: number, active?: boolean) => void,
    ) {
        super();
    }

    eq(other: TimestampWidget): boolean {
        return other.text === this.text
            && other.seconds === this.seconds
            && other.active === this.active
            && other.playing === this.playing;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-cm-media-ts";
        if (this.active) {
            span.classList.add("is-active");
            if (this.playing) span.classList.add("is-playing");
        }
        span.textContent = this.text;
        span.title = this.active
            ? (this.playing ? "当前播放位置，点击暂停" : "当前播放位置，点击播放")
            : `跳到 ${this.text}`;
        span.dataset.seconds = String(this.seconds);
        span.setAttribute("role", "button");
        span.setAttribute("aria-pressed", this.active ? "true" : "false");
        span.tabIndex = 0;
        const open = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpen(this.seconds, this.active);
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

class LinkTimestampWidget extends WidgetType {
    constructor(
        readonly label: string,
        readonly href: string,
        readonly seconds: number,
        readonly kind: MediaTimeKind,
        readonly alias: string,
        readonly active: boolean,
        readonly playing: boolean,
        readonly onOpenLink: (href: string) => void,
    ) {
        super();
    }

    eq(other: LinkTimestampWidget): boolean {
        return other.label === this.label
            && other.href === this.href
            && other.seconds === this.seconds
            && other.kind === this.kind
            && other.alias === this.alias
            && other.active === this.active
            && other.playing === this.playing;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-cm-media-ts syfe-cm-media-link";
        if (this.active) {
            span.classList.add("is-active");
            if (this.playing) span.classList.add("is-playing");
        }
        span.textContent = this.label;
        const kindLabel = this.kind === "audio" ? "音频" : "视频";
        span.title = this.active
            ? (this.playing ? `当前播放位置（${kindLabel}${this.alias ? ` ${this.alias}` : ""}），点击切换播放` : "当前播放位置，点击播放")
            : `跳到${kindLabel}${this.alias ? ` ${this.alias}` : ""} ${this.label}`;
        span.dataset.seconds = String(this.seconds);
        span.dataset.kind = this.kind;
        span.dataset.href = this.href;
        if (this.alias) span.dataset.alias = this.alias;
        span.setAttribute("role", "link");
        span.setAttribute("aria-label", `播放定位 ${this.label}`);
        span.setAttribute("aria-pressed", this.active ? "true" : "false");
        span.tabIndex = 0;
        const open = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpenLink(this.href);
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
        readonly active: boolean,
        readonly onOpen: (start: number, end: number, active?: boolean) => void,
    ) {
        super();
    }

    eq(other: LoopWidget): boolean {
        return other.label === this.label
            && other.start === this.start
            && other.end === this.end
            && other.active === this.active;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-cm-media-ts syfe-cm-media-loop";
        if (this.active) span.classList.add("is-active");
        span.textContent = this.label;
        span.title = this.active
            ? `正在循环 ${this.label.replace("[loop] ", "")}，点击停止循环`
            : `A-B 循环 ${this.label.replace("[loop] ", "")}`;
        span.setAttribute("role", "button");
        span.setAttribute("aria-pressed", this.active ? "true" : "false");
        span.tabIndex = 0;
        const open = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpen(this.start, this.end, this.active);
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

interface TextRange {
    from: number;
    to: number;
}

function overlaps(a: TextRange, b: TextRange): boolean {
    return a.from < b.to && a.to > b.from;
}

function baseBlockedRanges(text: string): TextRange[] {
    const out: TextRange[] = [];
    for (const re of [INLINE_CODE_RE, WIKI_RE, HTML_RE]) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
            if (m[0].length) out.push({from: m.index, to: m.index + m[0].length});
        }
    }
    return out;
}

function blockedRanges(text: string, allowedLinks: TextRange[]): TextRange[] {
    const out = baseBlockedRanges(text);
    MD_LINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MD_LINK_RE.exec(text)) !== null) {
        if (!m[0].length) continue;
        const range = {from: m.index, to: m.index + m[0].length};
        if (allowedLinks.some(l => l.from === range.from && l.to === range.to)) continue;
        out.push(range);
    }
    return out;
}

function buildDecorations(
    state: EditorState,
    onOpen: (seconds: number, active?: boolean) => void,
    onLoop: ((start: number, end: number, active?: boolean) => void) | undefined,
    onOpenLink: ((href: string) => void) | undefined,
    showBare: boolean,
    playback: MediaPlaybackState,
): DecorationSet {
    const ranges: Range<Decoration>[] = [];
    const pendingTimestamps: Array<{
        text: string;
        seconds: number;
        from: number;
        to: number;
    }> = [];
    const pendingLinks: Array<{
        target: MediaTimeLink;
        from: number;
        to: number;
    }> = [];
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
        const nonLinkBlocked = baseBlockedRanges(text);
        const renderableLinks: Array<{target: MediaTimeLink; localFrom: number; localTo: number}> = [];
        if (onOpenLink) {
            for (const target of findMediaTimeLinks(text)) {
                const localRange = {from: target.startIndex, to: target.endIndex};
                if (nonLinkBlocked.some(b => overlaps(localRange, b))) continue;
                const globalRange = {from: line.from + localRange.from, to: line.from + localRange.to};
                if (overlaps(sel, globalRange)) continue;
                renderableLinks.push({target, localFrom: localRange.from, localTo: localRange.to});
                pendingLinks.push({target, from: globalRange.from, to: globalRange.to});
            }
        }
        const blocked = blockedRanges(text, renderableLinks.map(l => ({from: l.localFrom, to: l.localTo})));
        const localOccupied: TextRange[] = renderableLinks.map(l => ({from: l.localFrom, to: l.localTo}));
        const loopRanges: {from: number; to: number}[] = [];
        if (onLoop && showBare) {
            LOOP_RE.lastIndex = 0;
            let lm: RegExpExecArray | null;
            while ((lm = LOOP_RE.exec(text)) !== null) {
                const start = parseMediaTime(lm[1]);
                const end = parseMediaTime(lm[2]);
                if (start === null || end === null || end <= start) continue;
                const from = line.from + lm.index;
                const to = from + lm[0].length;
                if (overlaps(sel, {from, to})) continue;
                if (blocked.some(b => from < line.from + b.to && to > line.from + b.from)) continue;
                const label = `[loop] ${lm[1]} → ${lm[2]}`;
                const active = playback.seconds >= 0 && playback.seconds >= start && playback.seconds <= end;
                ranges.push(Decoration.replace({widget: new LoopWidget(label, start, end, active, onLoop)}).range(from, to));
                loopRanges.push({from, to});
                localOccupied.push({from: lm.index, to: lm.index + lm[0].length});
            }
        }
        TS_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = TS_RE.exec(text)) !== null) {
            if (!showBare) continue;
            const raw = m[0];
            const from = line.from + m.index;
            const to = from + raw.length;
            const localRange = {from: m.index, to: m.index + raw.length};
            if (loopRanges.some(l => from < l.to && to > l.from)) continue;
            if (localOccupied.some(r => overlaps(localRange, r))) continue;
            if (overlaps(sel, {from, to})) continue;
            if (blocked.some(b => from < line.from + b.to && to > line.from + b.from)) continue;
            // 前后必须是边界,避免把 12:34:56 里的 34:56 再匹配一遍
            const before = text[m.index - 1] || "";
            const after = text[m.index + raw.length] || "";
            if (/[0-9A-Za-z_:]/.test(before) || /[0-9A-Za-z_:]/.test(after)) continue;
            const seconds = parseMediaTime(raw);
            if (seconds === null) continue;
            pendingTimestamps.push({text: raw, seconds, from, to});
        }
    }
    // 链接式时间戳:按当前播放媒体所属别名/路径分组高亮
    if (pendingLinks.length && onOpenLink) {
        const embeddings = findMediaEmbeddings(state.doc.toString());
        const activeIdx = new Set(mediaTimeLinkActiveIndexes(
            pendingLinks.map(p => p.target),
            embeddings,
            {
                seconds: playback.seconds,
                ...(playback.kind ? {kind: playback.kind} : {}),
                ...(playback.alias ? {alias: playback.alias} : {}),
                ...(playback.mediaPath ? {mediaPath: playback.mediaPath} : {}),
            },
        ));
        pendingLinks.forEach((p, i) => {
            ranges.push(Decoration.replace({
                widget: new LinkTimestampWidget(
                    p.target.label,
                    p.target.href,
                    p.target.seconds,
                    p.target.kind,
                    p.target.alias || "",
                    activeIdx.has(i),
                    playback.playing,
                    onOpenLink,
                ),
            }).range(p.from, p.to));
        });
    }
    // 当前时间戳 = 不超过当前播放位置的最大时间戳(同一秒重复出现时全部高亮)
    let activeSeconds = -1;
    if (playback.seconds >= 0) {
        for (const t of pendingTimestamps) {
            if (t.seconds <= playback.seconds + 0.05 && t.seconds > activeSeconds) activeSeconds = t.seconds;
        }
    }
    for (const t of pendingTimestamps) {
        const active = activeSeconds >= 0 && t.seconds === activeSeconds;
        ranges.push(Decoration.replace({
            widget: new TimestampWidget(t.text, t.seconds, active, playback.playing, onOpen),
        }).range(t.from, t.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6MediaTimestamps(
    onOpen: (seconds: number, active?: boolean) => void,
    onLoop?: (start: number, end: number, active?: boolean) => void,
    options: {onOpenLink?: (href: string) => void; showBare?: boolean} = {},
): Extension {
    const onOpenLink = options.onOpenLink;
    const showBare = options.showBare !== false;
    const plugin = ViewPlugin.fromClass(class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
            const playback = view.state.field(playbackStateField, false) || {seconds: -1, playing: false};
            this.decorations = buildDecorations(view.state, onOpen, onLoop, onOpenLink, showBare, playback);
        }

        update(update: ViewUpdate) {
            const stateChanged = update.transactions.some(tr =>
                tr.effects.some(ef => ef.is(setMediaPlaybackState)),
            );
            if (update.docChanged || update.selectionSet || update.viewportChanged || stateChanged) {
                const playback = update.state.field(playbackStateField, false) || {seconds: -1, playing: false};
                this.decorations = buildDecorations(update.state, onOpen, onLoop, onOpenLink, showBare, playback);
            }
        }
    }, {decorations: v => v.decorations});
    return [playbackStateField, plugin];
}