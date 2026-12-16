// @conql/codemirror-live-markdown 接入层(CM6 实时预览/阅读模式的可选渲染栈)
//
// 现有自研渲染(cm6-render.ts / cm6-inline.ts)继续作为默认路径,保留 SiYuan
// 嵌入块、Excalidraw/MyST/Logseq 等专有特性;这里把 @conql 的 Obsidian 风格
// Live Preview 作为同一 CM6 编辑器内的可选实时预览渲染器,复用:
//  - 同一个 markdown({base: markdownLanguage, extensions: mdParserExtensions})
//    解析器(obsidianMarkdown 已在 cm6-inline.ts 里并入 mdParserExtensions);
//  - 同一份 KaTeX(vditor 自带,避免重复打包);
//  - 同一套页面属性面板(cm6-render.ts 的 cm6PropertiesField / PropertiesWidget)。
import {Compartment, Extension} from "@codemirror/state";
import {EditorView, ViewPlugin} from "@codemirror/view";
import {
    blockMathField,
    calloutPlugin,
    codeBlockField,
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

export interface Cm6ObsidianLiveOptions {
    readOnly?: boolean;
    resolveImageSrc?(src: string): Promise<string | null>;
    onOpenLink?(url: string): void;
}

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
const liveViews = new Set<EditorView>();
let katexInitStarted = false;

function initSharedKatex(): void {
    if (katexInitStarted) return;
    katexInitStarted = true;
    void loadCm6Katex().then((katex) => {
        if (!katex) return;
        return initMathRenderer(katex).then(() => {
            for (const view of liveViews) {
                try {
                    view.dispatch({effects: katexRefreshSlot.reconfigure([])});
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

/** 返回 @conql/codemirror-live-markdown 的渲染扩展集合 */
export function cm6ObsidianLiveExtensions(opts: Cm6ObsidianLiveOptions): Extension[] {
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
        katexRefreshSlot.of([]),
        liveViewTracker,
        markdownModeFacet.of(mode),
        editorInteractions,
        livePreviewPlugin,
        markdownStylePlugin,
        calloutPlugin,
        footnotePlugin,
        theme,
        mathPlugin,
        blockMathField,
        codeBlockField({interaction: opts.readOnly ? "auto" : "inline"}),
        tableEditorPlugin(),
        imageField(imageOptions),
        linkPlugin({
            openInNewTab: false,
            onWikiLinkClick: (link: string) => opts.onOpenLink?.(link),
        }),
    ];
}