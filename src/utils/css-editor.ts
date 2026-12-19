// CSS 片段编辑器增强（参考 css-editor）：CM6 语法高亮、属性/值补全、基础 Vim 模式。
// 不依赖外部 CSS 语言包：用 StreamLanguage 提供轻量 CSS 词法分析，保持构建体积可控。
import {
    HighlightStyle,
    StreamLanguage,
    syntaxHighlighting,
    type StreamParser,
} from "@codemirror/language";
import {tags} from "@lezer/highlight";
import {
    autocompletion,
    snippetCompletion,
    startCompletion,
    type Completion,
    type CompletionContext,
    type CompletionResult,
} from "@codemirror/autocomplete";
import {EditorSelection, Prec, type Extension} from "@codemirror/state";
import {EditorView} from "@codemirror/view";
import {redo, undo} from "@codemirror/commands";

export interface CssEditorTestApi {
    getText(): string;
    setText(text: string): void;
    focus(): void;
    isVimEnabled(): boolean;
    getMode(): "normal" | "insert";
    setVimEnabled(enabled: boolean): void;
    pressKey(key: string, opts?: {ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean}): boolean;
    openCompletion(): void;
    getCompletionLabels(): string[];
}

let lastCssEditorApi: CssEditorTestApi | null = null;

export function setLastCssEditorApi(api: CssEditorTestApi | null): void {
    lastCssEditorApi = api;
}

export function getLastCssEditorApi(): CssEditorTestApi | null {
    return lastCssEditorApi;
}

// ===== CSS 词法分析 =====
interface CssTokenState {
    inComment: boolean;
}

const cssStreamParser: StreamParser<CssTokenState> = {
    startState: () => ({inComment: false}),
    token(stream, state) {
        if (state.inComment) {
            if (stream.skipTo("*/")) {
                stream.match("*/");
                state.inComment = false;
            } else {
                stream.skipToEnd();
            }
            return "comment";
        }
        if (stream.eatSpace()) return null;
        if (stream.match("/*")) {
            state.inComment = true;
            if (stream.skipTo("*/")) {
                stream.match("*/");
                state.inComment = false;
            } else {
                stream.skipToEnd();
            }
            return "comment";
        }
        if (stream.match(/^\/\/[^\n]*/)) return "comment";
        if (stream.match(/^"(?:\\.|[^"\\])*"?/) || stream.match(/^'(?:\\.|[^'\\])*'?/)) return "string";
        if (stream.match(/^@[a-zA-Z-]+/)) return "keyword";
        if (stream.match(/^!important\b/)) return "keyword";
        if (stream.match(/^--[a-zA-Z0-9_-]+/)) return "variableName";
        if (stream.match(/^#[0-9a-fA-F]{3,8}\b/)) return "atom";
        if (stream.match(/^\d*\.?\d+(?:[a-zA-Z%]+)?/)) return "number";
        if (stream.match(/^[a-zA-Z_-][a-zA-Z0-9_-]*(?=\s*:)/)) return "propertyName";
        if (stream.match(/^[a-zA-Z_-][a-zA-Z0-9_-]*(?=\s*\()/)) return "function(variableName)";
        if (stream.match(/^[.#][a-zA-Z_-][a-zA-Z0-9_-]*/)) return "variableName";
        if (stream.match(/^[a-zA-Z_-][a-zA-Z0-9_-]*/)) return "variableName";
        if (stream.match(/^[>+~*]/)) return "operator";
        if (stream.match(/^[{};:,()[\]]/)) return "punctuation";
        stream.next();
        return null;
    },
    languageData: {
        commentTokens: {block: {open: "/*", close: "*/"}, line: "//"},
        closeBrackets: {brackets: ["(", "[", "{", "'", "\""]},
    },
};

export const cssLanguage = StreamLanguage.define(cssStreamParser);

export const cssHighlightStyle = HighlightStyle.define([
    {tag: tags.comment, color: "var(--b3-theme-on-surface)", fontStyle: "italic"},
    {tag: tags.keyword, color: "#c586c0"},
    {tag: tags.propertyName, color: "#9cdcfe"},
    {tag: tags.variableName, color: "#dcdcaa"},
    {tag: tags.string, color: "#ce9178"},
    {tag: tags.number, color: "#b5cea8"},
    {tag: tags.atom, color: "#d7ba7d"},
    {tag: tags.operator, color: "#d4d4d4"},
    {tag: tags.punctuation, color: "#d4d4d4"},
    {tag: tags.function(tags.variableName), color: "#dcdcaa"},
]);

export const cssSyntaxHighlighting = syntaxHighlighting(cssHighlightStyle);

// ===== CSS 属性/值补全 =====
const CSS_PROPERTIES: string[] = [
    "align-content", "align-items", "align-self", "animation", "animation-delay", "animation-duration",
    "animation-name", "animation-timing-function", "appearance", "aspect-ratio", "backdrop-filter",
    "background", "background-attachment", "background-clip", "background-color", "background-image",
    "background-position", "background-repeat", "background-size", "border", "border-bottom",
    "border-bottom-color", "border-bottom-left-radius", "border-bottom-right-radius", "border-bottom-width",
    "border-collapse", "border-color", "border-left", "border-radius", "border-right", "border-spacing",
    "border-style", "border-top", "border-top-left-radius", "border-top-right-radius", "border-width",
    "bottom", "box-shadow", "box-sizing", "caret-color", "clear", "clip-path", "color", "column-gap",
    "columns", "content", "cursor", "display", "filter", "flex", "flex-basis", "flex-direction",
    "flex-flow", "flex-grow", "flex-shrink", "flex-wrap", "float", "font", "font-family", "font-feature-settings",
    "font-size", "font-style", "font-variant", "font-weight", "gap", "grid", "grid-area", "grid-auto-columns",
    "grid-auto-flow", "grid-auto-rows", "grid-column", "grid-column-end", "grid-column-start", "grid-gap",
    "grid-row", "grid-row-end", "grid-row-start", "grid-template-areas", "grid-template-columns",
    "grid-template-rows", "height", "inset", "justify-content", "justify-items", "justify-self", "left",
    "letter-spacing", "line-height", "list-style", "margin", "margin-bottom", "margin-left", "margin-right",
    "margin-top", "max-height", "max-width", "min-height", "min-width", "mix-blend-mode", "object-fit",
    "opacity", "order", "outline", "overflow", "overflow-x", "overflow-y", "padding", "padding-bottom",
    "padding-left", "padding-right", "padding-top", "pointer-events", "position", "resize", "right",
    "row-gap", "scroll-behavior", "scrollbar-color", "scrollbar-width", "text-align", "text-decoration",
    "text-overflow", "text-shadow", "text-transform", "top", "transform", "transform-origin", "transition",
    "transition-delay", "transition-duration", "transition-property", "transition-timing-function",
    "user-select", "vertical-align", "visibility", "white-space", "width", "word-break", "word-wrap",
    "writing-mode", "z-index",
];

const CSS_VALUE_HINTS: Record<string, string[]> = {
    display: ["flex", "grid", "block", "inline", "inline-block", "inline-flex", "inline-grid", "none", "contents"],
    position: ["static", "relative", "absolute", "fixed", "sticky"],
    color: ["var(--b3-theme-on-background)", "var(--b3-theme-on-surface)", "var(--b3-theme-primary)", "inherit", "currentColor", "transparent"],
    "background-color": ["var(--b3-theme-background)", "var(--b3-theme-surface)", "var(--b3-list-hover)", "transparent", "inherit"],
    background: ["var(--b3-theme-background)", "var(--b3-theme-surface)", "none", "transparent"],
    "font-family": ["var(--b3-font-family)", "var(--b3-font-family-code)", "inherit"],
    "font-size": ["12px", "13px", "14px", "16px", "1rem", "var(--b3-font-size)", "inherit"],
    "font-weight": ["400", "500", "600", "700", "normal", "bold", "inherit"],
    "line-height": ["1.5", "1.6", "1.8", "var(--b3-line-height)", "normal"],
    "justify-content": ["flex-start", "center", "flex-end", "space-between", "space-around", "space-evenly", "stretch"],
    "align-items": ["stretch", "flex-start", "center", "flex-end", "baseline", "start", "end"],
    "align-self": ["auto", "stretch", "flex-start", "center", "flex-end", "baseline"],
    "flex-direction": ["row", "column", "row-reverse", "column-reverse"],
    "flex-wrap": ["nowrap", "wrap", "wrap-reverse"],
    flex: ["1", "1 1 auto", "0 0 auto", "none", "0 1 auto"],
    gap: ["0", "4px", "8px", "12px", "16px", "24px"],
    padding: ["0", "4px", "8px", "12px", "16px", "24px", "var(--b3-block-radius)"],
    margin: ["0", "auto", "4px", "8px", "12px", "16px", "24px"],
    width: ["auto", "100%", "fit-content", "max-content", "min-content", "100vw"],
    height: ["auto", "100%", "fit-content", "max-content", "min-content", "100vh"],
    "max-width": ["none", "100%", "100vw", "fit-content", "65ch"],
    "min-height": ["0", "100%", "100vh", "fit-content"],
    "border-radius": ["0", "4px", "6px", "8px", "50%", "999px", "var(--b3-border-radius)"],
    border: ["none", "1px solid var(--b3-border-color)", "1px solid transparent", "0"],
    "box-shadow": ["none", "var(--b3-box-shadow)", "0 2px 8px rgba(0,0,0,0.12)"],
    overflow: ["visible", "hidden", "auto", "scroll", "clip"],
    "overflow-x": ["visible", "hidden", "auto", "scroll", "clip"],
    "overflow-y": ["visible", "hidden", "auto", "scroll", "clip"],
    cursor: ["pointer", "default", "text", "move", "grab", "grabbing", "not-allowed", "wait"],
    "z-index": ["0", "1", "10", "100", "1000", "9999"],
    opacity: ["0", "0.5", "0.7", "0.8", "1"],
    "white-space": ["normal", "nowrap", "pre", "pre-wrap", "pre-line", "break-spaces"],
    "text-overflow": ["clip", "ellipsis"],
    "text-align": ["left", "center", "right", "justify", "start", "end"],
    "user-select": ["none", "text", "all", "auto"],
    "pointer-events": ["auto", "none"],
    transition: ["all 0.15s ease", "all 0.2s ease", "background-color 0.15s ease", "opacity 0.2s ease", "none"],
    transform: ["none", "translateX(0)", "translateY(0)", "scale(1)",
        "scale(1.02)", "rotate(0deg)"],
    "object-fit": ["fill", "contain", "cover", "none", "scale-down"],
    visibility: ["visible", "hidden", "collapse"],
    "flex-grow": ["0", "1"],
    "flex-shrink": ["0", "1"],
};

const CSS_GENERIC_VALUES = ["inherit", "initial", "unset", "revert", "var(--b3-theme-on-background)"];

const CSS_OUTSIDE_SNIPPETS: Completion[] = [
    snippetCompletion("@media (max-width: ${800}px) {\n\t${}\n}", {label: "@media", detail: "媒体查询", type: "keyword"}),
    snippetCompletion("@keyframes ${name} {\n\tfrom { ${} }\n\tto { }\n}", {label: "@keyframes", detail: "关键帧动画", type: "keyword"}),
    snippetCompletion(":root {\n\t${--variable}: ${value};\n}", {label: ":root", detail: "CSS 变量", type: "variable"}),
    snippetCompletion(".protyle-wysiwyg {\n\t${}\n}", {label: ".protyle-wysiwyg", detail: "思源编辑器容器", type: "variable"}),
    snippetCompletion(".protyle-title {\n\t${}\n}", {label: ".protyle-title", detail: "思源文档标题", type: "variable"}),
];

let completionLabelsCache: string[] = [];

export function cssCompletionSource(context: CompletionContext): CompletionResult | null {
    const doc = context.state.doc;
    const line = doc.lineAt(context.pos);
    const before = doc.sliceString(0, context.pos);
    const lastOpen = before.lastIndexOf("{");
    const lastClose = before.lastIndexOf("}");
    const insideBlock = lastOpen > lastClose;
    const word = context.matchBefore(/[\w-]*/);
    if (!word || (word.from === word.to && !context.explicit)) return null;

    if (insideBlock) {
        const segment = before.slice(lastOpen + 1);
        const colon = segment.lastIndexOf(":");
        const semicolon = segment.lastIndexOf(";");
        if (colon > semicolon) {
            const propMatch = segment.slice(0, colon).match(/([a-zA-Z-]+)\s*$/);
            const prop = propMatch?.[1] || "";
            const values = CSS_VALUE_HINTS[prop] || [];
            const options: Completion[] = values.map(v => ({label: v, type: "enum", detail: `${prop} 值`}));
            if (prop && values.length) options.push({label: "var(--)", detail: "CSS 变量", type: "variable", apply: "var(--)"});
            for (const g of CSS_GENERIC_VALUES) options.push({label: g, type: "keyword", detail: "全局关键字"});
            completionLabelsCache = options.map(o => o.label);
            return {from: word.from, options, validFor: /^[\w-]*$/};
        }
        const options: Completion[] = [
            ...CSS_PROPERTIES.map(p => ({label: p, type: "property", detail: "CSS 属性"})),
            snippetCompletion("display: flex;\n${}", {label: "display: flex", detail: "弹性布局", type: "snippet"}),
            snippetCompletion("display: grid;\n${}", {label: "display: grid", detail: "网格布局", type: "snippet"}),
            snippetCompletion("transition: all 0.15s ease;\n${}", {label: "transition", detail: "过渡动效", type: "snippet"}),
            snippetCompletion("box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);\n${}", {label: "box-shadow", detail: "阴影", type: "snippet"}),
        ];
        completionLabelsCache = options.map(o => o.label);
        return {from: word.from, options, validFor: /^[\w-]*$/};
    }
    completionLabelsCache = CSS_OUTSIDE_SNIPPETS.map(o => o.label);
    return {from: word.from, options: CSS_OUTSIDE_SNIPPETS, validFor: /^[\w@.:-]*$/};
}

export function getCssCompletionLabels(): string[] {
    return completionLabelsCache.slice();
}

// ===== 基础 Vim 模式 =====
export interface CssVimState {
    enabled: boolean;
    mode: "normal" | "insert";
}

export interface CssVimOptions {
    state: CssVimState;
    onModeChange?: () => void;
    onSave?: () => void;
    onClose?: () => void;
}

function setDocCursor(view: EditorView, pos: number): void {
    const p = Math.max(0, Math.min(view.state.doc.length, pos));
    view.dispatch({selection: {anchor: p}, scrollIntoView: true});
}

function deleteRange(view: EditorView, from: number, to: number): void {
    if (to <= from) return;
    view.dispatch({changes: {from, to, insert: ""}, selection: {anchor: from}, scrollIntoView: true});
}

function nextWordStart(docText: string, pos: number): number {
    const re = /[A-Za-z0-9_$-]+|[^\sA-Za-z0-9_$-]/g;
    let m: RegExpExecArray | null;
    let result = docText.length;
    while ((m = re.exec(docText))) {
        if (m.index > pos) {
            result = m.index;
            break;
        }
        if (m.index + m[0].length <= pos) continue;
    }
    return result;
}

function prevWordStart(docText: string, pos: number): number {
    const re = /[A-Za-z0-9_$-]+|[^\sA-Za-z0-9_$-]/g;
    let m: RegExpExecArray | null;
    let result = 0;
    while ((m = re.exec(docText))) {
        if (m.index >= pos) break;
        result = m.index;
    }
    return result;
}

export function createCssVimExtension(opts: CssVimOptions): Extension {
    const state = opts.state;
    let pending: "" | "g" | "d" | "y" = "";
    let register = {text: "", linewise: false};
    let commandBuffer = "";

    const setMode = (mode: "normal" | "insert") => {
        if (state.mode === mode) return;
        state.mode = mode;
        opts.onModeChange?.();
    };

    const yankLine = (view: EditorView): void => {
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        register = {text: line.text, linewise: true};
    };

    const deleteLine = (view: EditorView): void => {
        const doc = view.state.doc;
        const line = doc.lineAt(view.state.selection.main.head);
        yankLine(view);
        if (doc.lines === 1) {
            deleteRange(view, line.from, line.to);
        } else if (line.number === doc.lines) {
            const prev = doc.line(line.number - 1);
            deleteRange(view, prev.to, line.to);
        } else {
            const next = doc.line(line.number + 1);
            deleteRange(view, line.from, next.from);
        }
    };

    const pasteRegister = (view: EditorView): void => {
        if (!register.text) return;
        const sel = view.state.selection.main;
        if (register.linewise) {
            const line = view.state.doc.lineAt(sel.head);
            const insertAt = line.to;
            view.dispatch({
                changes: {from: insertAt, to: insertAt, insert: "\n" + register.text},
                selection: {anchor: insertAt + 1},
                scrollIntoView: true,
            });
        } else {
            const at = Math.min(view.state.doc.length, sel.head + 1);
            view.dispatch({
                changes: {from: at, to: at, insert: register.text},
                selection: {anchor: at + register.text.length},
                scrollIntoView: true,
            });
        }
    };

    const handleNormalKey = (event: KeyboardEvent, view: EditorView): boolean => {
        const key = event.key;
        if (event.ctrlKey || event.metaKey) {
            if (key.toLowerCase() === "r") {
                event.preventDefault();
                redo(view);
                return true;
            }
            return false;
        }
        if (event.altKey) return false;
        if (key === "Escape") {
            pending = "";
            commandBuffer = "";
            return true;
        }
        if (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown"
            || key === "Home" || key === "End" || key === "PageUp" || key === "PageDown") {
            pending = "";
            return false;
        }
        // 非单字符按键默认交给浏览器（保留 Tab 焦点、F 键等）
        if (key.length !== 1) return false;
        event.preventDefault();
        const ch = key;
        const doc = view.state.doc;
        const head = view.state.selection.main.head;
        const line = doc.lineAt(head);

        if (pending === "g") {
            pending = "";
            if (ch === "g") setDocCursor(view, 0);
            return true;
        }
        if (pending === "d") {
            pending = "";
            if (ch === "d") deleteLine(view);
            else if (ch === "$") deleteRange(view, head, line.to);
            else if (ch === "w") deleteRange(view, head, nextWordStart(doc.toString(), head));
            return true;
        }
        if (pending === "y") {
            pending = "";
            if (ch === "y") yankLine(view);
            else if (ch === "w") {
                const end = nextWordStart(doc.toString(), head);
                register = {text: doc.sliceString(head, end), linewise: false};
            }
            return true;
        }

        switch (ch) {
            case "h":
                setDocCursor(view, Math.max(0, head - 1));
                return true;
            case "l":
                setDocCursor(view, Math.min(doc.length, head + 1));
                return true;
            case "j": {
                const next = doc.line(Math.min(doc.lines, line.number + 1));
                setDocCursor(view, next.from + Math.min(next.length, head - line.from));
                return true;
            }
            case "k": {
                const prev = doc.line(Math.max(1, line.number - 1));
                setDocCursor(view, prev.from + Math.min(prev.length, head - line.from));
                return true;
            }
            case "w":
                setDocCursor(view, nextWordStart(doc.toString(), head));
                return true;
            case "b":
                setDocCursor(view, prevWordStart(doc.toString(), head));
                return true;
            case "0":
                setDocCursor(view, line.from);
                return true;
            case "$":
                setDocCursor(view, line.to);
                return true;
            case "G":
                setDocCursor(view, doc.line(doc.lines).from);
                return true;
            case "g":
                pending = "g";
                return true;
            case "d":
            case "D":
                if (ch === "D") deleteRange(view, head, line.to);
                else pending = "d";
                return true;
            case "y":
                pending = "y";
                return true;
            case "x": {
                const sel = view.state.selection.main;
                if (!sel.empty) {
                    register = {text: doc.sliceString(sel.from, sel.to), linewise: false};
                    deleteRange(view, sel.from, sel.to);
                } else if (head < line.to) {
                    register = {text: doc.sliceString(head, head + 1), linewise: false};
                    deleteRange(view, head, head + 1);
                }
                return true;
            }
            case "p":
                pasteRegister(view);
                return true;
            case "i":
                setMode("insert");
                return true;
            case "a": {
                const at = head < line.to ? head + 1 : head;
                setDocCursor(view, at);
                setMode("insert");
                return true;
            }
            case "I":
                setDocCursor(view, line.from);
                setMode("insert");
                return true;
            case "A":
                setDocCursor(view, line.to);
                setMode("insert");
                return true;
            case "o": {
                view.dispatch({
                    changes: {from: line.to, to: line.to, insert: "\n"},
                    selection: {anchor: line.to + 1},
                    scrollIntoView: true,
                });
                setMode("insert");
                return true;
            }
            case "O": {
                view.dispatch({
                    changes: {from: line.from, to: line.from, insert: "\n"},
                    selection: {anchor: line.from},
                    scrollIntoView: true,
                });
                setMode("insert");
                return true;
            }
            case "u":
                undo(view);
                return true;
            case ":": {
                const cmd = window.prompt("Vim 命令 (w / q / wq)", "");
                const clean = (cmd || "").trim();
                if (clean === "w") opts.onSave?.();
                else if (clean === "q" || clean === "q!") opts.onClose?.();
                else if (clean === "wq" || clean === "x") {
                    opts.onSave?.();
                    opts.onClose?.();
                }
                return true;
            }
            default:
                // 普通模式下吞掉所有可打印字符，避免误插入文本
                return true;
        }
    };

    const domHandlers = EditorView.domEventHandlers({
        keydown(event, view) {
            if (!state.enabled) return false;
            if (state.mode === "insert") {
                if (event.key === "Escape") {
                    event.preventDefault();
                    const head = view.state.selection.main.head;
                    const line = view.state.doc.lineAt(head);
                    if (head > line.from) setDocCursor(view, head - 1);
                    setMode("normal");
                    return true;
                }
                return false;
            }
            return handleNormalKey(event, view);
        },
    });
    return Prec.highest(domHandlers);
}

// 关闭时清理当前测试 API
export function createCssEditorTestApi(args: {
    view: EditorView;
    getVimEnabled: () => boolean;
    setVimEnabled: (enabled: boolean) => void;
    getVimMode: () => "normal" | "insert";
}): CssEditorTestApi {
    return {
        getText: () => args.view.state.doc.toString(),
        setText: (text: string) => {
            args.view.dispatch({
                changes: {from: 0, to: args.view.state.doc.length, insert: text},
            });
        },
        focus: () => args.view.focus(),
        isVimEnabled: () => args.getVimEnabled(),
        getMode: () => args.getVimMode(),
        setVimEnabled: (enabled: boolean) => args.setVimEnabled(enabled),
        pressKey: (key: string, opts = {}) => {
            const target = args.view.contentDOM;
            const ev = new KeyboardEvent("keydown", {
                key,
                bubbles: true,
                cancelable: true,
                ctrlKey: !!opts.ctrlKey,
                metaKey: !!opts.metaKey,
                shiftKey: !!opts.shiftKey,
                altKey: !!opts.altKey,
            });
            return target.dispatchEvent(ev);
        },
        openCompletion: () => {
            args.view.focus();
            startCompletion(args.view);
        },
        getCompletionLabels: () => getCssCompletionLabels(),
    };
}