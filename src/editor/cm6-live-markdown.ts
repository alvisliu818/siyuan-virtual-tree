// @conql/codemirror-live-markdown 接入层(CM6 单一实时预览/阅读渲染栈)
//
// 自研 CM6 编辑器统一使用 @conql 的 Obsidian 风格 Live Preview 渲染 Markdown,
// 同时在同一编辑器内以更高优先级挂载自研专有扩展(同步嵌入/Excalidraw/MyST/
// LMath/媒体/Logseq/页面属性/行菜单/选中气泡等),只保留这一套 CM6 栈:
//  - 同一个 markdown({base: markdownLanguage, extensions: mdParserExtensions})
//    解析器(obsidianMarkdown 已在 cm6-inline.ts 里并入 mdParserExtensions);
//  - 同一份 KaTeX(vditor 自带,避免重复打包);
//  - 图表围栏通过 codePreviewPlugin 接入自研 Vditor 图表渲染器。
import {Compartment, Extension} from "@codemirror/state";
import {EditorView, ViewPlugin} from "@codemirror/view";
import {
    blockMathField,
    calloutPlugin,
    clearMathCache,
    codeBlockField,
    codePreviewPlugin,
    darkEditorTheme,
    editorInteractions,
    editorTheme,
    footnotePlugin,
    imageField,
    initMathRenderer,
    linkPlugin,
    livePreviewPlugin,
    markdownModeFacet,
    markdownStylePlugin,
    mathPlugin,
    tableEditorPlugin,
} from "@conql/codemirror-live-markdown";
import {loadCm6Katex} from "./cm6-render";
import {renderDiagram} from "./cm6-diagram";
import {cm6LatexDelimiters} from "./cm6-latex-delimiters";

export interface Cm6LiveMarkdownOptions {
    readOnly?: boolean;
    resolveImageSrc?(src: string): Promise<string | null>;
    onOpenLink?(url: string): void;
}

const DIAGRAM_LANGUAGES = [
    "mermaid", "mmd", "flowchart", "flow", "graphviz", "dot", "gv",
    "echarts", "chart", "markmap", "mindmap", "plantuml", "puml",
    "abc", "abcjs", "wavedrom", "smiles",
];

type CodeRenderer = (source: string, context: {signal: AbortSignal}) => HTMLElement;

function isDarkTheme(): boolean {
    try {
        if (document.body.classList.contains("theme-dark")) return true;
        if (document.body.getAttribute("data-theme-mode") === "dark") return true;
        if (document.documentElement.getAttribute("data-theme-mode") === "dark") return true;
    } catch {
        // SSR/测试环境无 document 时按浅色处理
    }
    return false;
}

// KaTeX 就绪后强制各编辑器重建一次装饰(initMathRenderer 是异步的)
const katexRefreshSlot = new Compartment();
const mathExtensions = [mathPlugin, blockMathField];
const liveViews = new Set<EditorView>();
let katexInitStarted = false;
let katexReady = false;

function initSharedKatex(): void {
    if (katexInitStarted) return;
    katexInitStarted = true;
    void loadCm6Katex().then((katex) => {
        if (!katex) return;
        return initMathRenderer(katex).then(() => {
            // 首个编辑器可能在 KaTeX 就绪前已把 "KaTeX not found" 错误结果写入 mathCache；
            // MathWidget.eq 只比较源码/块级标记，单纯 reconfigure 空扩展不会替换旧 DOM。
            // 清缓存后重新挂载 mathPlugin/blockMathField，确保公式 widget 全部重建。
            clearMathCache();
            katexReady = true;
            for (const view of liveViews) {
                try {
                    view.dispatch({effects: katexRefreshSlot.reconfigure(mathExtensions)});
                } catch {
                    // 视图已销毁等场景忽略
                }
            }
        });
    }).catch(() => {
        // KaTeX 加载失败时保留公式源码占位,不影响编辑
    });
}

const liveViewTracker = ViewPlugin.fromClass(class {
    view: EditorView;

    constructor(view: EditorView) {
        this.view = view;
        liveViews.add(view);
        initSharedKatex();
    }

    destroy(): void {
        liveViews.delete(this.view);
    }
});

/** 自研图表围栏 → conql 代码预览渲染器(返回新 DOM,由 conql 负责销毁/重建) */
function buildDiagramRenderers(): Record<string, CodeRenderer> {
    const renderers: Record<string, CodeRenderer> = {};
    for (const lang of DIAGRAM_LANGUAGES) {
        renderers[lang] = (source: string) => {
            const host = document.createElement("div");
            host.className = "syfe-cm-codeblock-colorize syfe-cm-diagram vditor-reset";
            renderDiagram(host, lang, source, () => {
                EditorView.findFromDOM(host)?.requestMeasure();
            });
            return host;
        };
    }
    return renderers;
}

const imageHoverAnnotator = ViewPlugin.fromClass(class {
    observer: MutationObserver;
    frame = 0;

    constructor(readonly view: EditorView) {
        this.observer = new MutationObserver(() => this.schedule());
        this.observer.observe(view.contentDOM, {childList: true, subtree: true, attributes: true, attributeFilter: ["src"]});
        this.annotate();
    }

    update(u: any) {
        if (u.docChanged || u.viewportChanged) this.annotate();
    }

    destroy() {
        this.observer.disconnect();
        if (this.frame) cancelAnimationFrame(this.frame);
    }

    schedule() {
        if (this.frame) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.annotate();
        });
    }

    annotate() {
        const widgets = Array.from(this.view.contentDOM.querySelectorAll<HTMLElement>(".cm-image-widget:not([data-hover-src])"));
        for (const w of widgets) {
            let pos = 0;
            try { pos = this.view.posAtDOM(w); } catch { continue; }
            const line = this.view.state.doc.lineAt(pos);
            const m = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)|!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/.exec(line.text);
            const src = (m && (m[1] || m[2] || m[3]) || "").trim();
            if (src) w.setAttribute("data-hover-src", src);
        }
    }
});

/** 返回 @conql/codemirror-live-markdown 的渲染扩展集合(单一 CM6 栈) */
export function cm6LiveMarkdownExtensions(opts: Cm6LiveMarkdownOptions): Extension[] {
    const mode = opts.readOnly ? "reading" : "live";
    const theme = isDarkTheme() ? darkEditorTheme : editorTheme;

    const imageOptions: Parameters<typeof imageField>[0] = {};
    if (opts.resolveImageSrc) {
        const resolveImageSrc = opts.resolveImageSrc;
        imageOptions.resolvePath = async (path: string) => {
            const url = await resolveImageSrc(path);
            if (!url) throw new Error(`无法加载图片: ${path}`);
            return url;
        };
    }

    return [
        katexRefreshSlot.of(katexReady ? mathExtensions : []),
        liveViewTracker,
        markdownModeFacet.of(mode),
        editorInteractions,
        livePreviewPlugin,
        markdownStylePlugin,
        calloutPlugin,
        footnotePlugin,
        theme,
        codeBlockField({interaction: opts.readOnly ? "auto" : "inline"}),
        codePreviewPlugin(buildDiagramRenderers()),
        tableEditorPlugin(),
        imageField(imageOptions),
        imageHoverAnnotator,
        linkPlugin({
            openInNewTab: false,
            onWikiLinkClick: (link: string) => opts.onOpenLink?.(link),
        }),
        cm6LatexDelimiters(),
    ];
}