// CodeMirror 6 版 Markdown 编辑器(md-tab 的「编辑器 = CM6」选项)
//
// 定位:编辑面 = CM6;渲染面 = 自研 CM6 扩展 + @conql/codemirror-live-markdown
// 融合成的单一实时预览栈(Obsidian 风格 Markdown 渲染 + SiYuan 专有嵌入块/
// 页面属性/行菜单/选中气泡等扩展共享同一个编辑器实例)。
//
// 主题:全部用思源 CSS 变量(--b3-*),明暗切换零成本跟随,无需重建实例。
// 范围:源码编辑体验 —— 语法高亮、行号、撤销历史、查找面板、行链接/图片粘贴
// 由宿主(md-tab)接线;页面属性/专有块扩展在各自 cm6-*.ts 中。

import {EditorState, Prec, Compartment, Annotation} from "@codemirror/state";
import {
    EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
    drawSelection, dropCursor, placeholder, Command,
} from "@codemirror/view";
import {
    defaultKeymap, history, historyKeymap, indentWithTab,
    undo, redo, indentMore, indentLess,
} from "@codemirror/commands";
import {indentOnInput, bracketMatching, syntaxHighlighting, HighlightStyle} from "@codemirror/language";
import {search, searchKeymap, highlightSelectionMatches, openSearchPanel} from "@codemirror/search";
import {autocompletion, CompletionContext, Completion, CompletionResult} from "@codemirror/autocomplete";
import {markdown, markdownLanguage} from "@codemirror/lang-markdown";
import {languages} from "@codemirror/language-data";
import {tags} from "@lezer/highlight";
import {Menu} from "siyuan";
import {cm6PropertiesField, preloadCm6Katex} from "./cm6-render";
import {cm6FrontmatterLinks} from "./cm6-frontmatter-links";
import {mdParserExtensions} from "./cm6-inline";
import {cm6LiveMarkdownExtensions} from "./cm6-live-markdown";
import {cm6SelectionBubble} from "./cm6-selection-bubble";
import {cm6DictSelectionMenu} from "./cm6-dict-actions";
import {cm6CustomEditorMenu} from "./cm6-custom-menu";
import {cm6WordHighlight} from "./cm6-word-highlight";
import {cm6LineMenu, listBackspaceCommand, listIndentCommand, moveBlockCommand} from "./cm6-line-menu";
import {cm6TableControls, cm6TableKeymap} from "./cm6-table";
import {cm6BlockPreview} from "./cm6-block-preview";
import {cm6FoldAnywhere, type FoldAnywhereConfig, type FoldPersistenceHooks} from "./cm6-fold";
import {cm6CenteredCursor, type CenteredCursorConfig} from "./cm6-centered-cursor";
import {cm6ScrollButtons, cm6ReadingScrollShortcuts, type ScrollButtonsPosition} from "./cm6-scrolling";
import {cm6MediaTimestamps, setMediaPlaybackState as setMediaPlaybackStateEffect} from "./cm6-media-timestamps";
import {cm6FormatToolbar} from "./cm6-format-toolbar";
import {cm6SyncEmbeds, type SyncEmbedSettings} from "./cm6-sync-embeds";
import {cm6DataviewBlocks} from "./cm6-dataview";
import {resolveDataviewRuntimeSettings} from "../utils/dataview-settings";
import {cm6SmartConnectionsBlocks} from "./cm6-smart-connections";
import {cm6TasksQueryBlocks} from "./cm6-tasks-query";
import type {MdTaskSettings} from "../planner/md-tasks";
import {cm6MetaBindInline, metaBindWriteAnnotation} from "./cm6-metabind";
import {resolveMetaBindRuntimeSettings} from "../utils/meta-bind";
import {cm6MystDirectives} from "./cm6-myst";
import {cm6LmathPlots} from "./cm6-lmath";
import {resolveLmathRuntimeSettings} from "../utils/lmath-settings";
import {cm6MediaEmbed} from "./cm6-media-embed";
import {cm6MarkdownVideoEmbeds} from "./cm6-video-embed";
import {cm6ExcalidrawEmbed} from "./cm6-excalidraw-embed";
import {cm6DrawioEmbed} from "./cm6-drawio";
import {cm6CanvasEmbed} from "./cm6-canvas-embed";
import {cm6CodeEmbed, cm6CodeLinkHover, codeTagCompletionSource} from "./cm6-code-embed";
import {cm6TracetimeLabels} from "./cm6-tracetime";
import {cm6VaultLogDiff} from "./cm6-vault-log-diff";
import {cm6TagPageBlocks} from "./cm6-tag-page-block";
import {cm6MediaPlaylist} from "./cm6-media-playlist";
import {cm6ChineseWordSelect} from "./cm6-chinese-word";
import {cm6LogseqBlocks} from "./cm6-logseq";
import {BLOCK_FONT_FAMILY, BLOCK_FONT_SIZE, BLOCK_LINE_HEIGHT} from "./monaco-block";
import {getLinkIndex} from "../utils/wikilink";
import {readTextFile} from "../api/file";
import {searchBlocksForRef} from "../utils/backlink";
import {getBoolSetting} from "../settings/user-settings";
import {attachHoverEditor, type HoverEditorSettings} from "./cm6-hover-editor";
import {cm6GitLineAuthoring} from "./cm6-git-blame";
import {cm6GitSigns} from "./cm6-git-signs";
import {cm6GitConflicts} from "./cm6-git-conflicts";
import {toSystemPath} from "../utils/system-path";

// 局域网协作等「远端内容写入」专用事务标记：这类 docChanged 不再回调 onInput，
// 否则宿主会把它当成用户输入重新打脏/回写，造成本地↔远端互相触发。
const externalDocChange = Annotation.define<boolean>();

export interface Cm6MarkdownOptions {
    /** 初始内容(Markdown 全文) */
    value: string;
    /** Ctrl/Cmd+S(宿主统一落盘) */
    onSave(): void;
    /** 文档内容变化(宿主:打脏标记 + 刷新面包屑) */
    onInput(): void;
    /** 光标移动(宿主:刷新标题面包屑) */
    onCursor?(): void;
    /** Ctrl+F 打开内置查找面板(宿主查找按钮转发用) */
    onFind?(): void;
    /** Ctrl/Cmd+点击渲染态链接时打开(宿主可接 shell.openExternal;缺省 window.open) */
    onOpenLink?(url: string): void;
    /**
     * 图片地址解析:相对路径 → blob URL 等;返回 null 表示无法加载(渲染占位失败态)。
     * 不传则图片语法只保留源码高亮。
     */
    resolveImageSrc?(src: string): Promise<string | null>;
    /** 本地资源路径解析（相对笔记路径 → 工作空间真实路径），用于嵌入媒体同名歌词/字幕 */
    resolveMediaPath?(src: string): string | null;
    /** 右键行号时复制该行链接(宿主用 buildFileRefMd 生成;与 Vditor 行号槽/Monaco 一致) */
    onCopyLine?(line: number): void;
    /** Ctrl/Cmd+Shift+L 插入双链:宿主弹文件选择器,选中后经 insertAtCursor 写入 */
    onInsertLink?(): void;
    placeholder?: string;
    /** 标题/列表/围栏代码/成对标记任意位置折叠(obsidian fold-anywhere);缺省关闭 */
    foldAnywhere?: boolean;
    /** fold-anywhere 自定义标记与自动折叠配置 */
    foldAnywhereConfig?: Partial<FoldAnywhereConfig>;
    /** 每文件折叠状态持久化（仅编辑态注入；阅读态不写回） */
    foldPersistence?: FoldPersistenceHooks;
    centeredCursor?: boolean | Partial<CenteredCursorConfig>;
    /** Obsidian scrolling：页内回顶/回底滚动按钮（top/bottom；不传关闭） */
    scrollingButtons?: ScrollButtonsPosition;
    /** Obsidian scrolling：阅读模式 j/k/d/u/g/G 快捷键 */
    readingScrollKeys?: boolean;
    /** 双击中文按词语选择(cm-chs-patch 最小版);缺省关闭 */
    chineseWordSelect?: boolean;
    /** 顶部格式工具条(editing-toolbar 最小版);只读态不挂 */
    formatToolbar?: boolean;
    /** 插件实例(AI 续写/改写读取模型配置用) */
    plugin?: any;
    /** 同步嵌入块（sync-embeds 按功能实现：可编辑实时同步/标题段/动态日期/选项） */
    syncEmbeds?: boolean;
    /** 同步嵌入显示与编辑设置（不传用内置默认值） */
    syncEmbedSettings?: Partial<SyncEmbedSettings>;
    /** MyST 指令块(myst-reader 有界子集);需要 currentPath */
    mystDirectives?: boolean;
    /** LMath 最小函数图(_graph/_system/_derivate)；只覆盖 CM6 编辑/阅读态 */
    lmath?: boolean;
    /** 远程媒体嵌入块(media-extended 最小版)；只覆盖 CM6 编辑/阅读态 */
    mediaEmbed?: boolean;
    /** Excalidraw 嵌入预览(`![[drawing.excalidraw]]`)；需要 currentPath */
    excalidrawEmbeds?: boolean;
    /** Draw.io 代码块 / 嵌入预览(`![[diagram.drawio]]`)；需要 currentPath，缺省开启 */
    drawioEmbeds?: boolean;
    /** Canvas 嵌入预览(`![[board.canvas]]`)；需要 currentPath | 缺省开启 */
    canvasEmbeds?: boolean;
    /** 代码/文本文件只读嵌入(`![[demo.ts]]` / `#Symbol` / `#L12-L30`)；需要 currentPath，缺省开启 */
    codeEmbeds?: boolean;
    /** 代码链接后输入时触发符号（tag）补全（code-link），缺省开启 */
    codeTagSearch?: boolean;
    /** 普通代码链接悬停代码预览（code-link），缺省开启 */
    codeHoverPreview?: boolean;
    /** 代码嵌入底部显示文件路径与符号层级面包屑（code-link），缺省开启 */
    codeShowPathInEmbed?: boolean;
    /** 打开代码文件并定位行（代码嵌入/悬停预览用） */
    onOpenCodeAtLine?: (path: string, line: number) => void;
    /** 块级最后编辑时间标签（tracetime）；需要 currentPath */
    tracetimeBlocks?: boolean;
    /** 库变更日志：编辑区行级增删改标记（vault-log）；需要 currentPath 与 plugin */
    vaultLogDiff?: boolean;
    /** 点击库变更行首标记时打开实时对比 */
    onOpenVaultLogDiff?: (path: string) => void;
    /** Logseq 风格 TODO / ((块引用)) / {{embed}}（md-editor 最小版） */
    logseqBlocks?: boolean;
    /** Logseq 块引用跨文件命中后打开文件（path, 1-based line） */
    onOpenLogseqBlock?: (path: string, line: number) => void;
    /** Logseq 页面嵌入「打开」按钮 */
    onOpenLogseqPage?: (path: string) => void;
    /** Dataview 查询结果 / 内联结果点击打开笔记（path, 1-based line 可选） */
    onOpenDataviewLink?: (path: string, line?: number) => void;
    /** Dataview 围栏块与内联表达式；需要 currentPath，缺省开启 */
    dataviewBlocks?: boolean;
    /** smart-connections 围栏块（```smart-connections）；需要 currentPath，缺省开启 */
    smartConnectionsBlocks?: boolean;
    /** tag-pages 标签页围栏块（```tag-page）；需要 currentPath，缺省开启 */
    tagPageBlocks?: boolean;
    /** Obsidian Tasks 查询围栏块（```tasks / ```task）；需要 currentPath，缺省开启 */
    tasksQueryBlocks?: boolean;
    /** 读取 md-tasks.json 设置（自定义状态 / 全局查询 / 预设） */
    loadTasksSettings?: () => Promise<MdTaskSettings>;
    /** Meta Bind 内联 INPUT/VIEW 实时控件，缺省开启 */
    metaBindInline?: boolean;
    currentPath?: string;
    /** 链接悬停编辑悬浮窗（hover-editor 按功能实现）；需要 currentPath，缺省开启 */
    hoverEditor?: boolean;
    hoverEditorSettings?: Partial<HoverEditorSettings>;
    /** frontmatter 源码态可点击链接（Wikilink 与 Markdown 链接），缺省开启 */
    frontmatterLinks?: boolean;
    onOpenEmbed?: (path: string) => void;
    /** 思源块只读预览:开 = [[ 混合候选(文件 + 思源块)+ siyuan://blocks 链接
     *  在行下渲染只读块卡片;关 = [[ 只补文件、不渲染卡片 */
    siyuanBlockPreview?: boolean;
    /** 思源块预览卡片最大高度(px,0 = 不限制) */
    previewMaxHeight?: number;
    /** 思源块引用插入格式(默认 markdown) */
    blockRefFormat?: "markdown" | "wikilink";
    /** 思源 app 实例:卡片「在思源中打开」优先走应用内 openTab */
    app?: any;
    /** 裸时间戳按钮:整篇笔记只有一个媒体嵌入时开启,点击回调秒数;active=当前时间戳(点击切换播放/暂停) */
    showMediaTimestamps?: boolean;
    onOpenMediaTime?(seconds: number, active?: boolean): void;
    onOpenMediaLoop?(start: number, end: number, active?: boolean): void;
    /** 链接式时间戳 [00:13](#audio-time=...) 点击回调打开目标 hash */
    onOpenMediaHash?(href: string): void;
    /** 只读阅读态:保留全部富渲染(代码块/公式/表格/图片/属性面板)与行号,
     *  但禁止点击进入编辑、不挂 Monaco 代码块编辑器,活动行/历史/拖拽/
     *  自动补全等编辑态 UI 一律不挂 */
    readOnly?: boolean;
}

export interface Cm6MarkdownHandle {
    getValue(): string;
    setValue(v: string): void;
    /** 远端协作文本写入：只替换变化区间且不触发 onInput（保留未变化部分与选区映射）。 */
    applyExternalText(v: string): boolean;
    focus(): void;
    /** 失焦(移动端工具栏点击后收起软键盘) */
    blur(): void;
    /** 光标所在行(1-based;标题面包屑用) */
    currentLine(): number;
    /** 当前选中文本(Shell 变量 {{selection}} 用) */
    getSelection(): string;
    getSelectionRange(): {from: number; to: number};
    /** 当前光标行/列/偏移(Shell 变量 {{caret_position}} / {{caret_paragraph}} 用) */
    getCaret(): {text: string; line: number; column: number; offset: number};
    /** 插入 Markdown 到光标处(媒体页签时间戳 / 图片粘贴落盘)；cursorOffset 指定插入后光标落点(模板光标) */
    insertAtCursor(md: string, cursorOffset?: number, placement?: "before" | "after"): boolean;
    /** 插入含多个 tp.file.cursor() 标记的模板：正文去掉标记后插入，记录所有绝对光标位供 jumpTemplateCursor 循环跳转 */
    insertTemplateAtCursor?(md: string, cursorOffsets: number[]): boolean;
    /** 在当前文档的模板光标位之间循环跳转；没有待跳转位置返回 false */
    jumpTemplateCursor?(): boolean;
    /** 整行替换（任务中心「切换当前行」等命令用）；只读或越界返回 false */
    replaceLine(line: number, text: string): boolean;
    /** 跳到某行某列并置中(搜索跳转 / ?line=&column=&offset= 链接);focus=false 不抢焦点 */
    revealLine(line: number, focus: boolean, column?: number): void;
    /** 打开内置查找面板 */
    openSearch(): void;
    /** 同步媒体播放态到裸时间戳:当前时间高亮、播放/暂停图标随 playing 切换;seconds<0 清除 */
    setMediaPlaybackState?(seconds: number, playing: boolean, extra?: {kind?: "audio" | "video"; alias?: string; mediaPath?: string}): void;
    destroy(): void;
    /** 撤销 / 重做(移动端工具栏) */
    undo(): void;
    redo(): void;
    /** 缩进 / 反缩进(移动端工具栏) */
    indentMore(): void;
    indentLess(): void;
    /** 字号(移动端工具栏) */
    getFontSize(): number;
    setFontSize(px: number): void;
    isWrap(): boolean;
    setWrap(on: boolean): void;
    /** 只读切换(移动端「禁用编辑」;桌面阅读态仍用独立实例) */
    setReadOnly(on: boolean): void;
    isReadOnly(): boolean;
}

// ===== 主题(全部思源 CSS 变量,明暗自适应) =====

// 行号不透明度 / 当前行高亮走 CSS 变量:设置保存后即时生效,无需重建编辑器。
// 在 onLayoutReady 与保存设置处调用(index.ts)。
export function syncCm6StyleVars(cfg: {cm6GutterOpacity?: number; cm6HighlightActiveLine?: boolean}): void {
    const root = document.documentElement;
    const op = Math.min(1, Math.max(0, cfg.cm6GutterOpacity ?? 0.4));
    root.style.setProperty("--syfe-cm-gutter-opacity", String(op));
    const on = cfg.cm6HighlightActiveLine === true;
    root.style.setProperty("--syfe-cm-active-line-bg", on ? "var(--b3-list-hover, rgba(0,0,0,.03))" : "transparent");
    root.style.setProperty("--syfe-cm-active-gutter-color", on ? "var(--b3-theme-primary)" : "inherit");
}

const cm6FontTheme = (px: number) => EditorView.theme({
    "&": {fontSize: `${px}px`},
    ".cm-content": {fontSize: `${px}px`},
});

/** 只读态扩展(移动端锁;阅读态仍走独立实例,不依赖这里) */
function cm6ReadOnlyExtensions(on: boolean): any[] {
    return on ? [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorState.transactionFilter.of(tr => tr.docChanged && !tr.annotation(metaBindWriteAnnotation) ? [] : tr),
    ] : [];
}

const syfeCmTheme = EditorView.theme({
    "&": {
        height: "100%",
        // 顶部留白放在编辑器根上(content 与 gutter 一起下移,相对位置不变);
        // 放 scroller 会破坏 CM6 的行号槽对齐
        paddingTop: "10px",
        boxSizing: "border-box",
        fontSize: "14px",
        backgroundColor: "var(--b3-theme-background)",
        color: "var(--b3-theme-on-background)",
    },
    ".cm-scroller": {
        fontFamily: "var(--b3-font-family, var(--b3-font-family-code))",
        lineHeight: "1.65",
        // 行级菜单手柄(cm6-line-menu)是 scroller 的绝对定位子元素,
        // 需要 scroller 作为包含块(sticky 行号槽不受影响)
        position: "relative",
        // ⚠ 行号槽对齐:CM6 的 measure() 只按 contentDOM 的 padding 计算
        // gutter spacer。给 scroller 加 10px padding-top 会让行号整体比内容
        // 行低约 10px(实测 19 行仅 1 行对齐);把 padding 挪到 content 又会
        // 让 CM6 初始化时把默认行高算成 14px 而非 25px,行号按 14px 间距
        // 排布、逐行累积错位。结论:垂直方向完全不碰 scroller/content 的
        // padding(用 CM6 默认 4px),只保留底部滚动留白与左右边距。
        padding: "0 16px 45vh",
        overflow: "auto",
    },
    ".cm-content": {
        caretColor: "var(--b3-theme-primary)",
        // 断开 min-content 传播:cm-content 是 cm-scroller 的 flex item,
        // min-width:auto = 内容的 min-content —— 宽代码块卡片(不换行的 pre
        // 行)会把整个编辑器撑出横向滚动(行号栏一起滚走/挡内容)。归零后
        // cm-content 收敛到视口宽,卡片宽度受约束,横向滚动发生在卡片内部
        // (body overflowX scroll + 行号列 sticky),行号成为卡片滚动视图的一部分
        minWidth: 0,
    },
    ".cm-gutters": {
        backgroundColor: "var(--b3-theme-background)",
        // 行号弱化:用次级文本色,避免与正文同色抢眼
        color: "var(--b3-theme-on-surface-light)",
        border: "none",
        userSelect: "none",
        // ⚠ 不要在这里加 marginTop 补偿:.cm-editor 的 padding 对 gutter 与
        // content 两列同时生效,列起点本就重合;再加负 margin 会让整列行号
        // 比内容行高一个固定值(实测 -26px 里含这 10px)。行号与行的对齐
        // 完全交给 CM6 高度图,块级 widget 的 margin 要圈进可测量范围
        // (见 .syfe-cm-properties-host / codeblock padding)。
    },
    // 行号与正文拉开距离(CM6 默认右 3px 太贴);不透明度走设置变量
    ".cm-lineNumbers .cm-gutterElement": {
        padding: "0 12px 0 5px",
        opacity: "var(--syfe-cm-gutter-opacity, 0.4)",
    },
    // 属性面板宿主:flow-root 收住子元素的 margin,让 CM6 高度图量到完整占高
    ".syfe-cm-properties-host": {
        display: "flow-root",
    },
    // 当前行/行号高亮走设置变量,默认不高亮
    ".cm-activeLine": {backgroundColor: "var(--syfe-cm-active-line-bg, transparent)"},
    ".cm-activeLineGutter": {
        backgroundColor: "var(--syfe-cm-active-line-bg, transparent)",
        color: "var(--syfe-cm-active-gutter-color, inherit)",
    },
    "&.cm-focused": {outline: "none"},
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
        backgroundColor: "var(--b3-theme-primary-lightest, rgba(53,118,144,.2)) !important",
    },
    ".cm-selectionMatch": {backgroundColor: "var(--b3-theme-primary-lightest, rgba(53,118,144,.15))"},
    // 内置查找面板配色尽量贴思源
    ".cm-panels": {
        backgroundColor: "var(--b3-theme-surface)",
        color: "var(--b3-theme-on-surface)",
        borderBottom: "1px solid var(--b3-border-color)",
    },
    ".cm-panel.cm-search input, .cm-panel.cm-search button": {
        color: "var(--b3-theme-on-surface)",
    },
    ".cm-searchMatch": {backgroundColor: "var(--b3-theme-primary-lightest, rgba(53,118,144,.25))"},
    ".cm-searchMatch-selected": {backgroundColor: "var(--b3-theme-primary-lighter, rgba(53,118,144,.45))"},

    // ===== 富渲染(cm6-render.ts 的装饰与 widget) =====
    // ===== 代码块卡片:样式对齐 my-logseq .lgp-code-block(2026-11-02) =====
    // 结构同款:顶部工具栏(1px 边框、无下边、上圆角)+ 正文(无边框、下圆角、
    // surface 底)—— 工具栏框住上沿,正文以底色为界,卡片本身不画框。
    // 正文不折行(Logseq parity)+ 常驻 10px 横向条带;编辑态 Monaco 横条同为
    // 10px(monaco-block.ts),两态任何情况下等高。
    ".syfe-cm-codeblock": {
        // 用 padding 不用 margin:CM6 高度图只量 widget 的 border-box,
        // 块级 margin 会逃出测量,行号槽 spacer 按少 8px 的块高排布,
        // 之后的行号整体上浮。根元素无背景,padding 与 margin 视觉等价。
        padding: "4px 0",
    },
    ".syfe-cm-codeblock-head": {
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: "2px",
        boxSizing: "border-box",
        height: "22px",
        padding: "0 6px",
        fontSize: "12px",
        color: "var(--b3-theme-on-surface-light, var(--b3-theme-on-surface))",
        background: "var(--b3-theme-surface)",
        border: "1px solid var(--b3-border-color)",
        borderBottom: "none",
        borderRadius: "var(--b3-border-radius, 6px) var(--b3-border-radius, 6px) 0 0",
        userSelect: "none",
    },
    ".syfe-cm-codeblock-lang": {
        marginRight: "auto",        // 语言居左、按钮组贴右;只留这一个 auto
        textTransform: "lowercase",
        cursor: "pointer",          // 可点:亮/收围栏(cm6-render toggleFenceReveal)
    },
    ".syfe-cm-codeblock-lang.is-empty": {
        opacity: ".55",             // 无语言围栏:读作「未设置」而非叫 text 的语言
        fontStyle: "italic",
    },
    ".syfe-cm-codeblock-copy": {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        border: "none",
        padding: "2px",
        borderRadius: "4px",
        cursor: "pointer",
        backgroundColor: "transparent",
        color: "inherit",
        opacity: ".65",
        fontSize: "12px",
    },
    ".syfe-cm-codeblock-copy:hover": {
        opacity: "1",
        backgroundColor: "var(--b3-list-hover, rgba(127,127,127,.15))",
    },
    // 运行按钮(python/js 代码卡片):与复制按钮同款规格
    ".syfe-cm-codeblock-runbtn": {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        border: "none",
        padding: "2px 4px",
        borderRadius: "4px",
        cursor: "pointer",
        backgroundColor: "transparent",
        color: "var(--b3-theme-primary, #4285f4)",
        opacity: ".75",
        fontSize: "11px",
        fontWeight: "600",
    },
    ".syfe-cm-codeblock-runbtn:hover": {
        opacity: "1",
        backgroundColor: "var(--b3-list-hover, rgba(127,127,127,.15))",
    },
    // 结果面板复用全局 .syfe-cb-run 类(protyle 版样式),但作为卡片**内部**元素
    // 要重置外距与边框(卡片自身已有边框圆角),输出区高度也收敛一些
    ".syfe-cm-cbrun": {
        margin: "0",
        border: "none",
        borderTop: "1px dashed var(--b3-border-color, rgba(127,127,127,.3))",
        borderRadius: "0",
    },
    ".syfe-cm-cbrun .syfe-cb-run__body": {
        maxHeight: "40vh",
    },
    ".syfe-cm-codeblock-copy.is-copied": {
        color: "var(--b3-theme-primary)",
        fontWeight: "600",
        opacity: "1",
    },
    ".syfe-cm-codeblock-body": {
        margin: "0",
        // 左内边距归零:行号列(逐行重建,sticky)从 x=0 起,数字自带缩进;
        // 右侧 0.9em 给滚动条留白。固定 px:与编辑态(padding 8×2 + 横条 10)逐像素等高
        padding: "8px 0.9em 8px 0",
        overflowX: "scroll",        // scroll 非 auto:条带常驻,短块也留 10px 底带
        overflowY: "hidden",
        whiteSpace: "pre",          // 不折行(Logseq parity),长行横向滚
        backgroundColor: "var(--b3-theme-surface)",
        borderRadius: "0 0 var(--b3-border-radius, 6px) var(--b3-border-radius, 6px)",
        // 字体三件套与块内编辑态 Monaco 严格同源(monaco-block 的 BLOCK_FONT_*)。
        // 用户 2026-11-09 决策「卡片用 Monaco 字体」:两态统一 Consolas 栈,
        // 不再用 var(--b3-font-family-code)——此前编辑态(JetBrains/monaco)与
        // 卡片字形不一致,进出编辑整块跳动
        fontFamily: BLOCK_FONT_FAMILY,
        fontSize: `${BLOCK_FONT_SIZE}px`,
        lineHeight: `${BLOCK_LINE_HEIGHT}px`,
        fontVariantLigatures: "none",
        tabSize: 4,
    },
    // 编辑态:只换滚动容器(条带由内嵌 CM6 提供),**内边距与阅读态完全相同**。
    // 原来这里 padding:0 会把 body 从 37px 压到 21px、代码行整体上移 8px,
    // 卡片随之收缩(用户反馈「进编辑会收缩/抖动」)。
    ".syfe-cm-codeblock-body.is-editing": {
        padding: "8px 0.9em 8px 0",
        overflow: "hidden",
    },
    ".syfe-cm-codeblock-body.is-editing .syfe-cm-codeblock-colorize": {display: "none"},
    ".syfe-cm-codeblock-body.is-editing .syfe-cm-codeblock-editorhost": {
        display: "block",
        padding: "0 0 0 0.9em",
        minHeight: "21px",
    },
    // 内嵌 CM6 编辑器自带行号槽,不再叠 Monaco 版的 0.9em 左内边距 ——
    // 否则进编辑后行号与代码整体右移 27px,与阅读态对不齐。
    ".syfe-cm-codeblock-body.is-editing .syfe-cm-codeblock-editorhost.has-cm6-editor": {
        paddingLeft: "0",
    },
    ".syfe-cm-codeblock-editorhost": {display: "none"},
    // 容器块化:最外层列表整段加底色,首末行圆角(与引述盒同模型)。
    // 用 color-mix 取背景与表面的中间色:列表盒比引述盒淡,行上叠有
    // 引述/标注/表格源等更具体的盒色时仍可分辨。⚠ 本规则必须排在
    // tablesrc/quotesrc/callout 等盒色之前 —— 同特异性靠源顺序决胜,
    // 后定义者覆盖列表盒。
    ".syfe-cm-list-box": {
        backgroundColor: "color-mix(in srgb, var(--b3-theme-surface) 45%, var(--b3-theme-background))",
    },
    ".syfe-cm-list-box.is-first": {
        "border-top-left-radius": "8px",
        "border-top-right-radius": "8px",
    },
    ".syfe-cm-list-box.is-last": {
        "border-bottom-left-radius": "8px",
        "border-bottom-right-radius": "8px",
    },
    // 列表盒内的块级 widget(代码卡片/表格):盒色是逐行行盒画的,widget 是
    // .cm-line 的兄弟节点拿不到 —— 盒带在 widget 处断出白洞(用户 2026-11-14
    // 反馈「列表块背景显示不对」)。widget 落在盒内时补同色背景;盒的首/末
    // 元素是 widget 时圆角由它接管(对应行的 is-first/is-last 落在被 widget
    // 吞掉、不渲染的行上)。
    ".syfe-cm-codeblock.syfe-cm-list-box-extend": {
        backgroundColor: "color-mix(in srgb, var(--b3-theme-surface) 45%, var(--b3-theme-background))",
    },
    ".syfe-cm-table.syfe-cm-list-box-extend": {
        backgroundColor: "color-mix(in srgb, var(--b3-theme-surface) 45%, var(--b3-theme-background))",
    },
    ".syfe-cm-codeblock.syfe-cm-list-box-extend.is-box-first": {
        "border-top-left-radius": "8px",
        "border-top-right-radius": "8px",
    },
    ".syfe-cm-codeblock.syfe-cm-list-box-extend.is-box-last": {
        "border-bottom-left-radius": "8px",
        "border-bottom-right-radius": "8px",
    },
    ".syfe-cm-table.syfe-cm-list-box-extend.is-box-first": {
        "border-top-left-radius": "8px",
        "border-top-right-radius": "8px",
    },
    ".syfe-cm-table.syfe-cm-list-box-extend.is-box-last": {
        "border-bottom-left-radius": "8px",
        "border-bottom-right-radius": "8px",
    },
    // 标题容器块化:标题行加底色(ATX 单行四角圆角;Setext 两行首末圆角)。
    // 取列表盒与引述盒的中间色:标题略重于列表、轻于引述。⚠ 排在 tablesrc/
    // quotesrc/callout 等盒色之前(同特异性靠源顺序决胜,后定义者覆盖)
    ".syfe-cm-heading-box": {
        backgroundColor: "color-mix(in srgb, var(--b3-theme-surface) 65%, var(--b3-theme-background))",
    },
    ".syfe-cm-heading-box.is-first": {
        "border-top-left-radius": "8px",
        "border-top-right-radius": "8px",
    },
    ".syfe-cm-heading-box.is-last": {
        "border-bottom-left-radius": "8px",
        "border-bottom-right-radius": "8px",
    },
    ".syfe-cm-tablesrc-line": {backgroundColor: "var(--b3-theme-surface)"},
    ".syfe-cm-mathsrc-line": {backgroundColor: "var(--b3-theme-surface)"},
    ".syfe-cm-propsrc-line": {backgroundColor: "var(--b3-theme-surface)"},
    ".syfe-cm-quotesrc-line": {backgroundColor: "var(--b3-theme-surface)"},
    // 引述块统一渲染:编辑 / 退出编辑 / 只读阅读态都是同一条 .cm-line(不再切换 widget)。
    // 盒左边界(--syfe-quote-bar)build 期按缩进估算,quoteBoxMeasure 渲染后实测钉到
    // 列表圆点右缘+1;竖线贴盒内左边界,盒底色也从边界起画(边界之外无引述底色)。
    ".syfe-cm-quote-line": {
        // padding-left 把内容(含折行续行)约束在盒右;quoteBoxMeasure 会实测覆写为
        // 正文起点并用负 text-indent 悬挂补偿冻结首行(续行与正文对齐)。
        // .syfe-cm-math 负 margin 补偿把公式块拉回盒内全宽,attachOverflowSync
        // 不再误判溢出(拉过量由 --syfe-quote-math-pull 实测给出)。
        "padding-left": "calc(var(--syfe-quote-bar, 30px) + 7px)",
        backgroundImage:
            "linear-gradient(to right, transparent var(--syfe-quote-bar, 30px), " +
            "var(--b3-border-color, rgba(128,128,128,.45)) var(--syfe-quote-bar, 30px), " +
            "var(--b3-border-color, rgba(128,128,128,.45)) calc(var(--syfe-quote-bar, 30px) + 2px), " +
            "var(--b3-theme-surface, var(--b3-theme-background)) calc(var(--syfe-quote-bar, 30px) + 2px))",
    },
    ".syfe-cm-quote-line .syfe-cm-math": {
        "margin-left": "calc(-1 * var(--syfe-quote-math-pull, 7px))",
    },
    // ⚠ 列表行内公式不做拉回补偿:曾按 --syfe-list-math-pull 左拉所有行内公式,
    // 小个 $...$ 连同行内文字一起压到圆点列上,整篇错位(用户 2026-11-14 反馈
    // 「里乱了」)。宽 $$ 块溢出走 attachOverflowSync 的横向滚动,即预期行为。
    // ⚠ 悬挂缩进的负 text-indent 会继承进行内公式 widget 内部,KaTeX 内容首行
    // 被拉出裁切(P( 显示成 "爪印|猫)"、后验丢 "后")—— 公式容器全局重置,
    // 不按行类限定(列表行/引述行/任何悬挂行的公式一律不受缩进影响)
    ".syfe-cm-math, .syfe-cm-inline-math, .syfe-cm-math-inline, .syfe-cm-quote-math, .katex": {
        "text-indent": "0",
    },
    // 容器块化:引述段整体容器盒(底色已并入 .syfe-cm-quote-line 的 gradient,
    // 从盒左边界起画),此类只负责首末行圆角 —— 圆角裁的是元素盒,gradient
    // 随之被裁;盒左边界在列表内时左角为直角(边界即竖线,视觉上贴边)
    ".syfe-cm-quote-box": {},
    ".syfe-cm-quote-box.is-first": {
        "border-top-left-radius": "8px",
        "border-top-right-radius": "8px",
    },
    ".syfe-cm-quote-box.is-last": {
        "border-bottom-left-radius": "8px",
        "border-bottom-right-radius": "8px",
    },
    // cm6-inline 自带的行级竖线画在行盒左缘 + opacity .88,统一渲染下关掉
    ".syfe-cm-quote-line.syfe-cm-md-quote-line": {boxShadow: "none", opacity: "1"},
    // 引述块编辑态与渲染态对齐:文字不变淡(.syfe-cm-md-quote-line 自带 .88),
    // 列表圆点用与 Lute <li>::marker 同款灰色,竖线/粗体/公式都由行内装饰保留
    ".syfe-cm-quotesrc-line.syfe-cm-md-quote-line": {opacity: "1"},
    ".syfe-cm-quotesrc-line .syfe-cm-md-listmark-bullet::before": {opacity: ".45"},
    ".syfe-cm-img": {
        display: "inline-block",
        padding: "2px 0",
        minWidth: "40px",
        minHeight: "22px",
    },
    ".syfe-cm-img__pic": {
        display: "block",
        maxWidth: "100%",
        maxHeight: "360px",
        borderRadius: "4px",
        border: "1px solid var(--b3-border-color)",
    },
    ".syfe-cm-img.is-broken .syfe-cm-img__pic": {
        display: "none",
    },
    ".syfe-cm-img.is-broken::before": {
        content: "'🖼 (图片加载失败)'",
        color: "var(--b3-theme-on-surface)",
        fontSize: "12px",
        opacity: ".7",
    },
    ".syfe-cm-img__alt": {
        fontSize: "11px",
        color: "var(--b3-theme-on-surface)",
        opacity: ".7",
        textAlign: "center",
    },
    ".syfe-cm-math": {
        padding: "6px 2px",
        margin: "2px 0",
        // 一行能放下时不出现任何滚动条;真正溢出才切 auto(可拖动,见 attachOverflowSync)。
        // overflowY 必须显式 hidden:CSS 规定 overflowX 非 visible 时,visible 的 Y 会被
        // 计算成 auto —— 这正是「没溢出却冒出竖向滚动条」的根因。
        overflowX: "hidden",
        overflowY: "hidden",
        maxWidth: "100%",
    },
    ".syfe-cm-math.is-overflow": {overflowX: "auto", overflowY: "hidden"},
    ".syfe-cm-math .katex-display": {overflowX: "visible", overflowY: "visible", margin: "0", textAlign: "left"},
    // 引述块:编辑/退出编辑同一渲染(block widget);原生 protyle 左竖条 + 紧凑边距。
    // ⚠ CM6 的 .cm-content 是 white-space:pre-wrap,而 Lute 输出标签之间带换行/缩进 ——
    // 这些格式化空白会被当成真实换行,每层(ul/li/blockquote)凭空多一行高,
    // 2 行文字被撑到 220px、圆点与正文分离。这里恢复普通空白折叠。
    ".syfe-cm-quote": {margin: "0", maxWidth: "100%", whiteSpace: "normal"},
    ".syfe-cm-quote ul, .syfe-cm-quote ol": {margin: "0", paddingLeft: "1.4em"},
    ".syfe-cm-quote li": {margin: "0"},
    ".syfe-cm-quote ul > li::marker": {color: "var(--b3-theme-on-surface)", opacity: ".45"},
    ".syfe-cm-quote blockquote, .syfe-cm-quote .bq": {
        borderLeft: "3px solid var(--b3-border-color, rgba(128,128,128,.45))",
        padding: "2px 10px",
        margin: "2px 0",
    },
    ".syfe-cm-quote p": {margin: "2px 0"},
    ".syfe-cm-math.is-error": {
        fontFamily: "var(--b3-font-family-code, monospace)",
        color: "var(--b3-theme-on-surface)",
        whiteSpace: "pre-wrap",
    },
    // 公式块里被思源导出误塞进来的正文/标题:按普通文本保留,不再喂给 KaTeX
    ".syfe-cm-math-note": {
        fontSize: "12px",
        lineHeight: "1.6",
        padding: "2px 0",
        color: "var(--b3-theme-on-surface)",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
    },
    // 跨行 \(...\) 块的段前/段后正文(块 replace 只能整行覆盖,同行文字进 widget):
    // 正文字号(区别于 note 的 12px 辅注),支持粗/斜/行内码
    ".syfe-cm-math-plain": {
        fontSize: "14px",
        lineHeight: "1.6",
        padding: "2px 0",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
    },
    ".syfe-cm-table": {
        padding: "4px 0",
        overflowX: "auto",
        maxWidth: "100%",
    },
    ".syfe-cm-md-table": {
        borderCollapse: "collapse",
        fontSize: "13px",
        margin: "4px 0",
    },
    ".syfe-cm-md-table th, .syfe-cm-md-table td": {
        border: "1px solid var(--b3-border-color)",
        padding: "4px 10px",
    },
    ".syfe-cm-md-table th": {
        backgroundColor: "var(--b3-theme-surface)",
        fontWeight: "600",
    },
    // 单元格内行内公式(KaTeX):允许长公式在单元格内横向滚动,不撑破表格
    ".syfe-cm-math-inline": {
        display: "inline-block",
        maxWidth: "100%",
        overflowX: "auto",
        overflowY: "hidden",
        verticalAlign: "middle",
    },
    // KaTeX 未就绪/渲染失败:显示原始 $...$ 源码,不伪装成渲染成功
    ".syfe-cm-math-inline.is-pending, .syfe-cm-math-inline.is-error": {
        fontFamily: "var(--b3-font-family-code, monospace)",
        fontSize: ".92em",
        color: "var(--b3-theme-on-surface)",
    },
    // 行内公式 widget(表格外的普通行/列表项内 $$…$$):默认不滚动,
    // 只有内容明显溢出时才由 attachOverflowSync 加 is-overflow 允许横向拖动
    ".syfe-cm-inline-math": {
        display: "inline-block",
        maxWidth: "100%",
        overflowX: "hidden",
        overflowY: "hidden",
        verticalAlign: "middle",
        cursor: "text",
    },
    ".syfe-cm-inline-math.is-overflow": {overflowX: "auto", overflowY: "hidden"},
    // 列表项内 $$…$$ 用 display 模式但收敛边距/左对齐,保留列表圆点不撑破行
    ".syfe-cm-inline-math .katex-display": {
        overflowX: "visible", overflowY: "visible", margin: "0", textAlign: "left",
    },
    // 引述块内回填的行内公式:沿用 KaTeX 自带排版,不引入第二层滚动容器
    ".syfe-cm-quote-math": {
        display: "inline-block",
        maxWidth: "100%",
        verticalAlign: "baseline",
    },
    ".syfe-cm-quote-math .katex-display": {margin: "0", textAlign: "left"},
    ".syfe-cm-quote-math.is-pending, .syfe-cm-quote-math.is-error": {
        fontFamily: "var(--b3-font-family-code, monospace)",
        color: "var(--b3-theme-on-surface)",
    },
    ".syfe-cm-inline-math.is-pending": {
        fontFamily: "var(--b3-font-family-code, monospace)",
        fontSize: ".92em",
        color: "var(--b3-theme-on-surface)",
    },
    // LaTeX \(...\) 公式里的强调标记溢出到公式后正文时中和样式（参考 latex-delimiter-renderer）
    ".syfe-latex-emphasis-spill, .cm-em .syfe-latex-emphasis-spill, .cm-strong .syfe-latex-emphasis-spill, .cm-em.syfe-latex-emphasis-spill, .cm-strong.syfe-latex-emphasis-spill": {
        fontStyle: "normal",
        fontWeight: "inherit",
        color: "var(--b3-theme-on-background)",
    },

    // 注:属性面板(.syfe-cm-properties*)要同时用于阅读态 Vditor.preview 的
    // frontmatter,故样式放在全局 index.scss,不能放 EditorView.theme(作用域是 .cm-editor)。

    // ===== 行内 WYSIWYM(cm6-inline.ts 的装饰,配色全走思源变量) =====
    // 渲染态链接:主色 + 可点击提示(plain 点击落光标还原源码,Ctrl/Cmd+点击打开)
    ".syfe-cm-md-link": {
        color: "var(--b3-theme-primary)",
        cursor: "pointer",
        textDecoration: "none",
    },
    // 行内码:代码字体 + 底色圆角
    ".syfe-cm-md-inline-code": {
        fontFamily: "var(--b3-font-family-code, monospace)",
        fontSize: ".9em",
        backgroundColor: "var(--b3-theme-surface)",
        borderRadius: "3px",
        padding: "1px 4px",
    },
    // ==高亮==:淡主色底
    ".syfe-cm-md-highlight": {
        backgroundColor: "var(--b3-theme-primary-lightest, rgba(255, 213, 0, .35))",
        borderRadius: "2px",
    },
    // 引用块:行级左侧竖条 + 缩进
    ".syfe-cm-md-quote-line": {
        boxShadow: "inset 3px 0 0 var(--b3-border-color)",
        opacity: ".88",
    },
    // 任务清单复选框
    ".syfe-cm-md-checkbox": {
        accentColor: "var(--b3-theme-primary)",
        verticalAlign: "middle",
        margin: "0 4px 0 0",
        cursor: "pointer",
    },
    // 分隔线 --- 渲染成横线
    ".syfe-cm-md-hr": {
        display: "inline-block",
        width: "100%",
        height: "1px",
        verticalAlign: "middle",
        backgroundColor: "var(--b3-border-color)",
        margin: "8px 0",
    },

    // ===== 列表层(块内 WYSIWYM) =====
    // 无序标记:原字符隐藏(font-size:0),用 ::before 显示圆点
    ".syfe-cm-md-listmark-bullet": {
        fontSize: "0",
    },
    ".syfe-cm-md-listmark-bullet::before": {
        content: "'•'",
        fontSize: "15px",
        color: "var(--b3-theme-on-surface)",
    },
    // 有序标记:数字保留,样式化
    ".syfe-cm-md-listmark-ordered": {
        color: "var(--b3-theme-on-surface)",
        fontVariantNumeric: "tabular-nums",
    },

    // ===== Callout(> [!type] 标题,Obsidian 同款语义) =====
    // 行级:左侧类型色条 + 轻底色;类型色经 --syfe-co 注入
    ".syfe-cm-callout": {
        boxShadow: "inset 3px 0 0 var(--syfe-co, var(--b3-border-color))",
        backgroundColor: "rgba(127, 127, 127, .06)",
    },
    // 标题:类型色加粗 + 前置图标
    ".syfe-cm-callout-title": {
        fontWeight: "600",
        color: "var(--syfe-co, var(--b3-theme-primary))",
    },
    ".syfe-cm-callout-title::before": {
        marginRight: "4px",
    },
    // 类型配色 + 图标(色值取自 Obsidian 默认调色板)
    ".syfe-cm-callout-info": {"--syfe-co": "#086ddd"},
    ".syfe-cm-callout-note": {"--syfe-co": "#086ddd"},
    ".syfe-cm-callout-abstract": {"--syfe-co": "#00bfbc"},
    ".syfe-cm-callout-tip": {"--syfe-co": "#00bfa5"},
    ".syfe-cm-callout-success": {"--syfe-co": "#08b94e"},
    ".syfe-cm-callout-question": {"--syfe-co": "#ec7500"},
    ".syfe-cm-callout-warning": {"--syfe-co": "#e0ac00"},
    ".syfe-cm-callout-danger": {"--syfe-co": "#e93147"},
    ".syfe-cm-callout-example": {"--syfe-co": "#7852ee"},
    ".syfe-cm-callout-quote": {"--syfe-co": "var(--b3-theme-on-surface)"},
    ".syfe-cm-callout-title.syfe-cm-callout-note::before": {content: "'✏️ '"},
    ".syfe-cm-callout-title.syfe-cm-callout-abstract::before": {content: "'📃 '"},
    ".syfe-cm-callout-title.syfe-cm-callout-info::before": {content: "'ℹ️ '"},
    ".syfe-cm-callout-title.syfe-cm-callout-tip::before": {content: "'🔥 '"},
    ".syfe-cm-callout-title.syfe-cm-callout-success::before": {content: "'✅ '"},
    ".syfe-cm-callout-title.syfe-cm-callout-question::before": {content: "'❓ '"},
    ".syfe-cm-callout-title.syfe-cm-callout-warning::before": {content: "'⚠️ '"},
    ".syfe-cm-callout-title.syfe-cm-callout-danger::before": {content: "'⚡ '"},
    ".syfe-cm-callout-title.syfe-cm-callout-example::before": {content: "'📋 '"},
    ".syfe-cm-callout-title.syfe-cm-callout-quote::before": {content: "'❝ '"},

    // ===== [[ 混合补全:文件 / 思源块用小图标区分(label 不写来源文字) =====
    // CM6 对未知 type 没有内置图标,这里用纯 CSS 画:空心方块 = 文件,实心圆点 = 思源块
    ".cm-tooltip-autocomplete .cm-completionIcon": {
        backgroundImage: "none",
        backgroundColor: "transparent",
    },
    ".cm-tooltip-autocomplete .cm-completionIcon-file::after": {
        content: "''",
        display: "inline-block",
        width: "8px", height: "10px",
        border: "1.5px solid var(--b3-theme-on-surface-light)",
        borderRadius: "2px",
        boxSizing: "border-box",
    },
    ".cm-tooltip-autocomplete .cm-completionIcon-block::after": {
        content: "''",
        display: "inline-block",
        width: "8px", height: "8px",
        borderRadius: "50%",
        backgroundColor: "var(--b3-theme-primary)",
    },
});

// ===== 语法高亮(Markdown 结构,色值走思源变量) =====
const syfeMdHighlight = HighlightStyle.define([
    {tag: tags.heading1, fontWeight: "600", fontSize: "1.5em"},
    {tag: tags.heading2, fontWeight: "600", fontSize: "1.3em"},
    {tag: tags.heading3, fontWeight: "600", fontSize: "1.15em"},
    {tag: tags.heading4, fontWeight: "600"},
    {tag: tags.heading5, fontWeight: "600"},
    {tag: tags.heading6, fontWeight: "600", color: "var(--b3-theme-on-surface)"},
    {tag: tags.strong, fontWeight: "600"},
    {tag: tags.emphasis, fontStyle: "italic"},
    {tag: tags.strikethrough, textDecoration: "line-through"},
    {tag: tags.link, color: "var(--b3-theme-primary)"},
    {tag: tags.url, color: "var(--b3-theme-secondary)"},
    {tag: tags.monospace, fontFamily: "var(--b3-font-family-code, monospace)", color: "var(--b3-theme-on-surface)"},
    {tag: tags.quote, color: "var(--b3-theme-on-surface)"},
    {tag: tags.contentSeparator, color: "var(--b3-theme-on-surface)"},
    {tag: tags.processingInstruction, color: "var(--b3-theme-on-surface)"},   // #、** 等源码标记,弱化
    {tag: tags.keyword, color: "var(--b3-theme-on-surface)"},                  // 列表标记等
]);

// ===== [[ 双链补全 =====
// 输入 [[ 触发:列出文件名索引(全部挂载根、所有类型文件,见 utils/wikilink.ts),
// [[ 混合补全:文件候选(TTL 索引)+ 思源块候选(SQL blocks 表)。
// 与纯文件版的两处差异(都是为了让「选中块」能整体替换掉 [[ 触发符):
//   ① from 移到 [[ 处,文件候选的 apply 改为自带 "[[" 的完整 [[名]];
//   ② filter:false + 不带 validFor —— 含 "[[" 的 pattern 会被 CM6 内置模糊
//      过滤全灭(md-editor 实测教训),改为每键入一字符重发 source 自行筛选。
// 思源块候选插入 [标题](siyuan://blocks/<id>):它是外部协议链接,从外部打开
// 也能跳到思源对应文档;CM6 会为该行附加只读块预览卡片(见 cm6-block-preview)。
const WIKILINK_COMPLETE_LIMIT = 64;
const WIKILINK_BLOCK_LIMIT = 16;

type BlockRefFormat = "markdown" | "wikilink";

/** 块引用插入文本:两种形式都能点击跳思源块、都能被卡片扫描器识别 */
function blockRefText(format: BlockRefFormat, label: string, id: string): string {
    const url = `siyuan://blocks/${id}`;
    return format === "wikilink" ? `[[${url}|${label}]]` : `[${label}](${url})`;
}

function wikilinkCompletionSource(withBlocks: boolean, format: BlockRefFormat) {
    return async (context: CompletionContext): Promise<CompletionResult | null> => {
        const before = context.matchBefore(/\[\[([^\[\]]*)$/);
        if (!before) return null;
        if (/\.canvas#[^\[\]]*$/i.test(before.text)) return null; // 交给画布节点补全
        const queryFrom = before.from + 2; // 越过 [[:筛选只针对触发符后的输入
        const rawQuery = context.state.sliceDoc(queryFrom, before.to).trim();
        const query = rawQuery.toLowerCase();
        const index = await getLinkIndex();
        const options: Completion[] = [];
        const seen = new Set<string>(); // 同一文件在 byName/byStem 都出现,按路径去重
        const collect = (map: Map<string, string[]>) => {
            for (const [key, paths] of map) {
                if (query && !key.includes(query)) continue;
                for (const p of paths) {
                    if (options.length >= WIKILINK_COMPLETE_LIMIT) return;
                    if (seen.has(p)) continue;
                    seen.add(p);
                    const name = p.split("/").pop() || key;
                    options.push({
                        label: name,
                        detail: p.slice(0, p.lastIndexOf("/")),
                        // from 含 [[,补全过程要把触发符一起写回
                        apply: `[[${name}]]`,
                        type: "file",
                        boost: key === query ? 99 : 0,
                    });
                }
                if (options.length >= WIKILINK_COMPLETE_LIMIT) return;
            }
        };
        collect(index.byName);
        if (options.length < WIKILINK_COMPLETE_LIMIT) collect(index.byStem);

        if (withBlocks && rawQuery) {
            const briefs = await searchBlocksForRef(rawQuery, WIKILINK_BLOCK_LIMIT);
            // blocks 表里同内容块常有多个(文档块/标题块/段落块),按展示文案去重
            const seenBlocks = new Set<string>();
            for (const b of briefs) {
                // label 里的 []() 会破坏 markdown 链接结构,插入前清掉
                const text = b.title.replace(/[\[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 48) || b.id;
                const dedupKey = text + "|" + (b.hpath || "");
                if (seenBlocks.has(dedupKey)) continue;
                seenBlocks.add(dedupKey);
                options.push({
                    // 来源靠补全浮层里的小图标区分,不往 label 里塞「思源块」文字
                    label: text,
                    detail: b.hpath || b.id,
                    apply: blockRefText(format, text, b.id),
                    type: "block",
                });
            }
        }
        if (options.length === 0) return null;
        // 选中后整体替换 [[query;内置过滤对含 [[ 的 pattern 必然全灭 → filter:false
        return {from: before.from, options, filter: false};
    };
}

// ===== [[画布.canvas# 单节点嵌入补全 =====
// 输入 [[xxx.canvas# 时读取该画布 JSON，列出节点 ID 与文本/文件名，选中插入 [[xxx.canvas#节点ID]]。
function canvasNodeRefCompletionSource() {
    return async (context: CompletionContext): Promise<CompletionResult | null> => {
        const before = context.matchBefore(/\[\[([^\[\]#|]+\.canvas)#([^\[\]]*)$/i);
        if (!before) return null;
        const rawTarget = before.text.slice(2, before.text.lastIndexOf("#")).trim();
        const query = before.text.slice(before.text.lastIndexOf("#") + 1).trim().toLowerCase();
        if (!rawTarget) return null;
        const targetNorm = rawTarget.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
        const targetLower = targetNorm.toLowerCase();
        const index = await getLinkIndex();
        const candidates: string[] = [];
        const pushPath = (p: string) => {
            const norm = String(p || "").replace(/\\/g, "/");
            if (!/\.canvas$/i.test(norm)) return;
            if (!candidates.includes(norm)) candidates.push(norm);
        };
        for (const map of [index.byName, index.byStem]) {
            for (const [, paths] of map) {
                for (const p of paths) {
                    const norm = String(p || "").replace(/\\/g, "/");
                    if (!/\.canvas$/i.test(norm)) continue;
                    const lower = norm.toLowerCase();
                    const base = lower.split("/").pop() || "";
                    if (lower === targetLower || lower.endsWith("/" + targetLower) || base === targetLower) pushPath(norm);
                }
            }
        }
        if (!candidates.length) return null;
        let parsed: any = null;
        let matchedPath = candidates[0];
        for (const p of candidates.slice(0, 3)) {
            try {
                const txt = await readTextFile(p);
                const obj = JSON.parse(txt || "{}");
                if (obj && Array.isArray(obj.nodes)) {
                    parsed = obj;
                    matchedPath = p;
                    break;
                }
            } catch {
                // 尝试下一个同名画布
            }
        }
        if (!parsed) return null;
        const options: Completion[] = [];
        for (const n of parsed.nodes) {
            if (!n || !n.id) continue;
            const id = String(n.id);
            let label = "";
            if (n.type === "text" && n.text) label = String(n.text);
            else if (n.type === "file" && n.file) label = String(n.file).split("/").pop() || String(n.file);
            else if (n.type === "link" && n.url) label = String(n.url);
            else if (n.type === "group" && n.label) label = String(n.label);
            else label = `${n.type || "节点"} ${id.slice(0, 6)}`;
            label = label.replace(/\s+/g, " ").trim().slice(0, 48) || id;
            if (query && !id.toLowerCase().includes(query) && !label.toLowerCase().includes(query)) continue;
            options.push({
                label,
                detail: `${n.type || "node"} · ${id}`,
                apply: `[[${rawTarget}#${id}]]`,
                type: "canvas-node",
                boost: id.toLowerCase() === query ? 99 : 0,
            });
            if (options.length >= 32) break;
        }
        if (!options.length) return null;
        return {from: before.from, options, filter: false};
    };
}

// ===== (( 块引用补全(思源外部引用格式)=====
// 与思源文档里 (( 同语义:内容搜索块,选中插入 [内容](siyuan://blocks/<id>)。
// from 同样必须在触发符 (( 之后(见上方 wikilink 补全的教训注释)。
const BLOCKREF_COMPLETE_LIMIT = 24;

function blockRefCompletionSource(format: BlockRefFormat) {
    return async (context: CompletionContext): Promise<CompletionResult | null> => {
        const before = context.matchBefore(/\(\(([^()]*)$/);
        if (!before) return null;
        const query = context.state.sliceDoc(before.from + 2, before.to).trim();
        const briefs = await searchBlocksForRef(query, BLOCKREF_COMPLETE_LIMIT);
        const options: Completion[] = briefs.map(b => {
            // label 里的 []() 会破坏链接结构,插入前清掉
            const label = b.title.replace(/[\[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 48) || b.id;
            return {
                label,
                detail: b.hpath || "思源块",
                apply: blockRefText(format, label, b.id),
                type: "block",
            };
        });
        if (options.length === 0) return null;
        // from 在触发符 (( 处:选中后整体替换掉 ((query(与思源一致,触发符不残留)。
        // 内置过滤对含 (( 的 pattern 必然全灭(md-editor 教训),SQL 已筛过 → filter:false。
        // 不带 validFor:每键入一字符重新搜索(与思源 (( 行为一致)。
        return {from: before.from, options, filter: false};
    };
}

// ===== Enter 自动补闭合围栏(Obsidian 同款体验增强,非 Logseq 代码引入) =====
// 判据与 cm6-render 的 fencedCodeInfos 完全一致:开栅栏 = 空白(+可选列表
// 标记)+ ```/~~~ (+信息串);闭栅栏 = 同字符、长度 ≥ 开、栅栏列相同、行尾无
// 其它文本。列表项里的 "- ```py" 栅栏列是 2,闭栅栏必须补成 "  ```"
// (把列表标记换成等长空格),补成 "- ```" 不会被配对。
const RE_FENCE_OPEN = /^(\s*(?:[-*+]\s+|\d+[.)]\s+)?)(`{3,}|~{3,})(.*)$/;
const RE_FENCE_CLOSE = /^(\s*)(`{3,}|~{3,})\s*$/;

interface UnclosedFence {
    /** 应补上的闭栅栏整行 */
    closeText: string;
    /** 该块的 FencedCodeInfo.from(开栅栏行首 + 栅栏列),供 beginCodeEdit 定位 */
    from: number;
}

/** 判断当前行是否是「尚未配对的开栅栏」;配对规则与渲染层同源 */
function unclosedFenceAt(state: EditorState, lineNo: number): UnclosedFence | null {
    const doc = state.doc;
    let ln = 1;
    while (ln <= doc.lines) {
        const line = doc.line(ln);
        const open = RE_FENCE_OPEN.exec(line.text);
        if (!open) { ln++; continue; }
        const run = open[2];
        const fenceCol = open[1].length;
        let close = -1;
        for (let j = ln + 1; j <= doc.lines; j++) {
            const cm = RE_FENCE_CLOSE.exec(doc.line(j).text);
            if (cm && cm[2][0] === run[0] && cm[2].length >= run.length && cm[1].length === fenceCol) {
                close = j;
                break;
            }
        }
        if (close < 0) {
            // 未闭合块延伸到文档尾(与 fencedCodeInfos 一致,见 dc42156)
            return ln === lineNo
                ? {closeText: open[1].replace(/\S/g, " ") + run, from: line.from + fenceCol}
                : null;
        }
        // 当前行是已配对的开栅栏 / 块内内容 / 闭栅栏:一律不拦 Enter
        if (lineNo === ln || (lineNo > ln && lineNo <= close)) return null;
        ln = close + 1;
    }
    return null;
}

/** Enter 自动补闭合围栏:命中时一次事务插入中间空行 + 闭栅栏 */
const autoCloseFenceCommand: Command = (view) => {
    const {state} = view;
    if (state.readOnly || !getBoolSetting("markdown.cm6AutoCloseFence", true)) return false;
    const sel = state.selection.main;
    if (!sel.empty) return false;
    const line = state.doc.lineAt(sel.head);
    if (sel.head !== line.to) return false; // 只在开栅栏行尾触发,行中 Enter 仍走原有逻辑
    const info = unclosedFenceAt(state, line.number);
    if (!info) return false;                // 其余场景回落列表续行 / 默认换行
    const nl = state.lineBreak;
    const insert = `${nl}${nl}${info.closeText}`;
    view.dispatch({
        changes: {from: line.to, insert},
        selection: {anchor: line.to + nl.length}, // 中间空行
        scrollIntoView: true,
        // 自定义 userEvent:避开 indentOnInput 对 input/delete 事务的二次缩进
        userEvent: "syfe.autoCloseFence",
    });
    return true;
};

export function createCm6MarkdownEditor(
    container: HTMLElement,
    opts: Cm6MarkdownOptions,
): Cm6MarkdownHandle {
    // KaTeX 预热(本地资源,百毫秒级;首个公式渲染时基本已就绪)
    preloadCm6Katex();
    let readOnly = opts.readOnly === true;
    let fontSize = 14;
    let wrap = true;
    const readOnlySlot = new Compartment();
    const fontSlot = new Compartment();
    const wrapSlot = new Compartment();
    const gitBlamePath = opts.currentPath ? toSystemPath(opts.currentPath) : "";
    const state = EditorState.create({
        doc: opts.value,
        extensions: [
            // 行号槽:live 编辑态与 CM6 只读阅读态共用(阅读态同样显示源码行号,
            // 与 Vditor 阅读态行号槽 / live 编辑态保持一致)。富渲染把多行源码
            // 整块 replace 时,CM6 只在块首行画行号、块身用 spacer 撑高 ——
            // 对齐修复见 syfeCmTheme 与 cm6-render.ts 的 observeWidgetResize。
            lineNumbers({
                // 右键行号 → 思源菜单「复制第 N 行链接」,与 Vditor 渲染态行号槽
                // (md-line-gutter)和 Monaco 源码态(monaco.ts)同一套交互。
                // CM6 回调签名 (view, line: BlockInfo, event),行号取
                // lineAt(line.from).number —— 对被 replace 吞掉的块(widget 行)
                // 得到的是块首行号,与显示的数字一致。
                domEventHandlers: {
                    contextmenu: (view, line, event) => {
                        if (!opts.onCopyLine) return false;
                        const me = event as MouseEvent;
                        // 行号取值:优先用被右键的 gutter 元素上显示的数字(与所见
                        // 一致,且对被 replace 吞掉的块天然取块首行号)。CM6 自带的
                        // lineBlockAtHeight(元素中心) 反查在编辑器刚创建、heightmap
                        // 与 DOM 短暂失步时会解析到错误的行(实测弹出"第 1 行"),
                        // 只作文本取不到时的兜底。
                        // ⚠ 目标必须是纯数字的单个 gutterElement:右键卡片旁的槽列
                        //   背景时 target 是整列容器,textContent = 全部数字拼接,
                        //   parseInt 出天文数字(实测「第 9.9e+26 行」菜单,用户
                        //   2026-11-14 反馈)。不合法一律回退块首行。
                        const el = me.target as HTMLElement | null;
                        const text = el?.classList.contains("cm-gutterElement") ? (el.textContent || "") : "";
                        const shown = /^\d+$/.test(text) ? parseInt(text, 10) : NaN;
                        const num = isFinite(shown) && shown >= 1 && shown <= view.state.doc.lines
                            ? shown
                            : view.state.doc.lineAt(line.from).number;
                        me.preventDefault();
                        me.stopPropagation();
                        const menu = new Menu();
                        menu.addItem({
                            icon: "iconLink",
                            label: `复制第 ${num} 行链接`,
                            click: () => opts.onCopyLine?.(num),
                        });
                        menu.open({x: me.clientX, y: me.clientY});
                        return true;
                    },
                },
            }),
            ...(opts.foldAnywhere ? [cm6FoldAnywhere(opts.foldAnywhereConfig, opts.foldPersistence)] : []),
            ...(!readOnly && gitBlamePath ? [cm6GitLineAuthoring(gitBlamePath)] : []),
            ...(!readOnly && gitBlamePath ? [cm6GitSigns({filePath: gitBlamePath, modelPath: opts.currentPath || gitBlamePath})] : []),
            ...(!readOnly ? [cm6GitConflicts()] : []),
            ...(opts.chineseWordSelect ? [cm6ChineseWordSelect()] : []),
            ...(opts.formatToolbar && !readOnly ? [cm6FormatToolbar(opts.plugin)] : []),
            ...(opts.onOpenMediaHash || (opts.showMediaTimestamps && opts.onOpenMediaTime)
                ? [cm6MediaTimestamps(opts.onOpenMediaTime || (() => {}), opts.onOpenMediaLoop, {
                    onOpenLink: opts.onOpenMediaHash,
                    showBare: !!opts.showMediaTimestamps && !!opts.onOpenMediaTime,
                })]
                : []),
            ...(opts.centeredCursor && !readOnly ? [cm6CenteredCursor(opts.centeredCursor)] : []),
            ...(opts.scrollingButtons ? [cm6ScrollButtons(opts.scrollingButtons)] : []),
            ...(opts.readingScrollKeys ? [cm6ReadingScrollShortcuts()] : []),
            // 只读阅读态 = **完全相同的 CM6 编辑器**(所有扩展两态一致),只额外
            // 加 3 个 facet 禁止编辑。「禁止点击进入编辑」由富渲染层按
            // state.readOnly 早退实现(cm6-render / cm6-inline),不再另起一套精简
            // 配置 —— 否则两态的行号/活动行/选区/查找/补全/键位会不一致
            // (用户 2026-11-10:两个应该是一样的,阅读态只是加了禁止点击进入编辑)。
            readOnlySlot.of(cm6ReadOnlyExtensions(readOnly)),
            highlightActiveLineGutter(),
            highlightActiveLine(),
            history(),
            drawSelection(),
            dropCursor(),
            EditorState.allowMultipleSelections.of(true),
            indentOnInput(),
            bracketMatching(),
            syntaxHighlighting(syfeMdHighlight, {fallback: true}),
            search({top: true}),
            highlightSelectionMatches(),
            markdown({base: markdownLanguage, codeLanguages: languages, extensions: mdParserExtensions}),
            // 单一 CM6 渲染栈:@conql/codemirror-live-markdown 负责 Obsidian 风格
            // 实时预览/阅读;自研专有块(同步/Excalidraw/MyST/LMath/媒体/Logseq)
            // 用更高优先级接管各自语法范围,页面属性/选中气泡/行菜单同栈挂载。
            // sync 围栏必须先于 conql 通用代码块渲染接管，否则先被画成代码卡片
            ...(opts.syncEmbeds && opts.currentPath
                ? [Prec.highest(cm6SyncEmbeds({
                    currentPath: opts.currentPath,
                    settings: opts.syncEmbedSettings,
                    onOpenEmbed: opts.onOpenEmbed,
                }))]
                : []),
            // Dataview 围栏块 / 内联表达式同样先于通用代码块渲染接管
            ...(opts.dataviewBlocks !== false && opts.currentPath
                ? [Prec.highest(cm6DataviewBlocks({
                    currentPath: opts.currentPath,
                    onOpen: opts.onOpenDataviewLink ?? opts.onOpenEmbed,
                    getSettings: () => resolveDataviewRuntimeSettings(opts.plugin?.config),
                }))]
                : []),
            // tag-pages 围栏块（```tag-page）列出关联文档与子标签，同样先于通用代码块渲染接管
            ...(opts.tagPageBlocks !== false && opts.currentPath
                ? [Prec.highest(cm6TagPageBlocks({
                    currentPath: opts.currentPath,
                    onOpen: opts.onOpenDataviewLink ?? opts.onOpenEmbed,
                }))]
                : []),
            // smart-connections 围栏块（相关笔记列表）先于通用代码块渲染接管
            ...(opts.smartConnectionsBlocks !== false && opts.currentPath
                ? [Prec.highest(cm6SmartConnectionsBlocks({
                    currentPath: opts.currentPath,
                    onOpen: opts.onOpenDataviewLink ?? opts.onOpenEmbed,
                }))]
                : []),
            // Obsidian Tasks 查询块（```tasks / ```task），复用任务扫描与勾选写回
            ...(opts.tasksQueryBlocks !== false && opts.currentPath
                ? [Prec.highest(cm6TasksQueryBlocks({
                    currentPath: opts.currentPath,
                    loadSettings: opts.loadTasksSettings,
                    onOpen: opts.onOpenDataviewLink ?? opts.onOpenEmbed,
                }))]
                : []),
            // Meta Bind 内联 INPUT[...] / VIEW[...] 实时控件（写回 frontmatter）
            ...(opts.metaBindInline !== false ? [Prec.high(cm6MetaBindInline({
                path: opts.currentPath,
                onOpen: opts.onOpenLink,
                resolveImageSrc: opts.resolveImageSrc,
                getSettings: () => resolveMetaBindRuntimeSettings(opts.plugin?.config),
            }))] : []),
            // Excalidraw 嵌入：只接管独占一行的 `![[*.excalidraw(.md)]]`
            ...(opts.excalidrawEmbeds !== false && opts.currentPath
                ? [Prec.highest(cm6ExcalidrawEmbed({currentPath: opts.currentPath, onOpen: opts.onOpenEmbed}))]
                : []),
            ...(opts.drawioEmbeds !== false && opts.currentPath
                ? [Prec.highest(cm6DrawioEmbed({
                    currentPath: opts.currentPath,
                    onOpen: opts.onOpenEmbed,
                    getPreviewClickAction: () => opts.plugin?.config?.drawioPreviewClickAction || "editor",
                    getEditButtonAction: () => opts.plugin?.config?.drawioEditButtonAction || "editor",
                }))]
                : []),
            ...(opts.canvasEmbeds !== false && opts.currentPath
                ? [Prec.highest(cm6CanvasEmbed({currentPath: opts.currentPath, onOpen: opts.onOpenEmbed}))]
                : []),
            // 代码/文本文件嵌入：![[demo.ts]] / ![[demo.ts#Symbol]] / ![[demo.ts#L12-L30]]
            ...(opts.codeEmbeds !== false && opts.currentPath
                ? [Prec.highest(cm6CodeEmbed({
                    currentPath: opts.currentPath,
                    onOpen: opts.onOpenEmbed,
                    onOpenAtLine: opts.onOpenCodeAtLine,
                    showPath: opts.codeShowPathInEmbed !== false,
                }))]
                : []),
            // 普通代码链接悬停预览（code-link）
            ...(opts.codeHoverPreview !== false && opts.currentPath
                ? [cm6CodeLinkHover({
                    currentPath: opts.currentPath,
                    onOpen: opts.onOpenEmbed,
                    onOpenAtLine: opts.onOpenCodeAtLine,
                })]
                : []),
            // 块级最后编辑时间标签（右侧 gutter 式 overlay）
            ...(opts.tracetimeBlocks && opts.currentPath
                ? [cm6TracetimeLabels({path: opts.currentPath})]
                : []),
            // 库变更日志：当前编辑内容 vs 打点基线（Git HEAD / 记录）的行级标记
            ...(opts.vaultLogDiff && !readOnly && opts.currentPath && opts.plugin
                ? [cm6VaultLogDiff({
                    path: opts.currentPath,
                    plugin: opts.plugin,
                    onOpenDiff: opts.onOpenVaultLogDiff,
                })]
                : []),
            // MyST 指令和 sync 一样要先于通用代码块渲染接管
            ...(opts.mystDirectives && opts.currentPath
                ? [Prec.highest(cm6MystDirectives({
                    currentPath: opts.currentPath,
                    resolveImageSrc: opts.resolveImageSrc,
                    editable: !readOnly,
                }))]
                : []),
            // LMath 图块只认 _graph/_system/_derivate 三种语言，先于通用代码块接管
            ...(opts.lmath ? [Prec.highest(cm6LmathPlots({
                getSettings: () => resolveLmathRuntimeSettings(opts.plugin?.config),
            }))] : []),
            // 媒体块只认 ```media / ```playlist，先于通用代码块接管
            ...(opts.mediaEmbed ? [
                Prec.highest(cm6MarkdownVideoEmbeds({resolveSrc: opts.resolveImageSrc})),
                Prec.highest(cm6MediaPlaylist({resolveSrc: opts.resolveImageSrc, resolvePath: opts.resolveMediaPath})),
                Prec.highest(cm6MediaEmbed({resolveSrc: opts.resolveImageSrc, resolvePath: opts.resolveMediaPath})),
            ] : []),
            // Logseq 块标记/块引用：TODO 标记 + ((id)) 芯片 + {{embed ((id))}}
            ...(opts.logseqBlocks ? [Prec.highest(cm6LogseqBlocks({
                currentPath: opts.currentPath,
                onOpenExternal: opts.onOpenLogseqBlock,
                onOpenPage: opts.onOpenLogseqPage,
            }))] : []),
            // 页面属性面板:复用自研 PropertiesWidget,与 conql frontmatter 交接
            cm6PropertiesField({onOpenLink: opts.onOpenLink}),
            // frontmatter 源码态/属性面板展开时的可点击链接（Wikilink + Markdown 多链接）
            ...(opts.frontmatterLinks !== false
                ? [cm6FrontmatterLinks({currentPath: opts.currentPath, onOpen: opts.onOpenLink})]
                : []),
            ...cm6LiveMarkdownExtensions({
                readOnly,
                resolveImageSrc: opts.resolveImageSrc,
                onOpenLink: opts.onOpenLink,
            }),
            // 选中气泡工具条:选中文本浮出格式按钮 + 划词查词/加入生词本(只读态仅保留划词动作)
            cm6SelectionBubble(),
            // 选区右键菜单:查词 / 加入生词本
            cm6DictSelectionMenu(),
            // 正文右键菜单:复制/剪切/粘贴 + 用户自定义「编辑器右键」命令(无配置时放行)
            cm6CustomEditorMenu(() => readOnly),
            // 生词高亮:按生词本复习进度给可见范围内的单词/短语标色
            cm6WordHighlight(),
            // 行级菜单:gutter 悬浮 ⋮ 手柄 + 行上下文操作(只读态内部早退)
            cm6LineMenu(),
            // 表格可视化编辑键位（Tab/Shift-Tab/Enter/方向键单元格导航 + 粘贴转换）
            cm6TableKeymap(),
            // 悬浮表格控制工具条（命令面板开关，开启后光标位于表格时显示）
            cm6TableControls(),
            // [[ 混合补全(文件 + 思源块)+ (( 思源块引用补全(override = 本编辑器仅有的
            // 补全源;TTL 缓存索引/SQL 搜索,键入不重扫)——两态同挂,只读态无键入自然不触发
            autocompletion({override: [
                // 代码链接后符号补全（`[[demo.ts]]query` / `[x](demo.ts)query`）
                ...(opts.codeTagSearch !== false && opts.currentPath ? [codeTagCompletionSource(opts.currentPath)] : []),
                // 单节点嵌入补全优先；普通 [[ 文件补全对 .canvas# 主动让位
                canvasNodeRefCompletionSource(),
                // 块检索始终可用;预览开关只管卡片渲染(关闭后仍只显示链接)
                wikilinkCompletionSource(true, opts.blockRefFormat ?? "markdown"),
                blockRefCompletionSource(opts.blockRefFormat ?? "markdown"),
            ]}),
            // 思源块只读预览:siyuan://blocks/<id> 链接所在行下方附加只读块 DOM
            ...cm6BlockPreview({
                enabled: opts.siyuanBlockPreview !== false,
                maxHeight: opts.previewMaxHeight,
                app: opts.app,
            }),
            wrapSlot.of(wrap ? EditorView.lineWrapping : []),
            syfeCmTheme,
            fontSlot.of(cm6FontTheme(fontSize)),
            // Ctrl/Cmd+S 保存 / Ctrl/Cmd+Shift+L 插入双链 —— 两态同挂
            // (阅读态宿主传入的 onSave/onInsertLink 本身就是 no-op)
            Prec.highest(keymap.of([{
                key: "Mod-s",
                run: () => {
                    opts.onSave();
                    return true;
                },
            }, {
                key: "Mod-Shift-l",
                run: () => {
                    if (!opts.onInsertLink) return false;
                    opts.onInsertLink();
                    return true;
                },
            }])),
            // Tab/Shift+Tab:列表项/任务行整行缩进/反缩进(Logseq 同款,M2 键盘
            // 行为);非列表行返回 false,回落下方 indentWithTab。Prec.high 高于
            // defaultKeymap 但命令不命中即穿透,不影响补全弹层的 Tab。
            // Alt+↑/↓:块移动(列表项/段落/标题节与相邻同级块换位,Logseq 同款);
            // 无同级块时吞键不动,只读态/不可移动行穿透
            // ⚠ Backspace 必须单独挂 Prec.highest:@codemirror/lang-markdown 自带的
            // deleteMarkupBackward 也绑 Backspace,同为 Prec.high 且注册更早,会先
            // 命中并把 "- " 替换成等长空格以保留缩进列(实测事务 userEvent:"delete")。
            // 只提这一个键,Tab 等仍留 Prec.high —— 免得压过补全弹层的 Tab。
            Prec.highest(keymap.of([
                {key: "Backspace", run: listBackspaceCommand()},
                // Enter 自动补闭合围栏:只在「行尾 + 未配对的开栅栏」命中,
                // 其余一律返回 false,让下方 cm6-inline 的列表续行/默认换行接管。
                {key: "Enter", run: autoCloseFenceCommand},
            ])),
            Prec.high(keymap.of([
                {key: "Tab", run: listIndentCommand(1)},
                {key: "Shift-Tab", run: listIndentCommand(-1)},
                {key: "Alt-ArrowUp", run: moveBlockCommand(-1)},
                {key: "Alt-ArrowDown", run: moveBlockCommand(1)},
            ])),
            keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
            placeholder(opts.placeholder ?? ""),
            EditorView.updateListener.of((u) => {
                if (u.docChanged && !u.transactions.some(tr => tr.annotation(externalDocChange) === true)) {
                    opts.onInput();
                }
                if ((u.docChanged || u.selectionSet) && opts.onCursor) opts.onCursor();
            }),
        ],
    });

    const view = new EditorView({state, parent: container});

    // @conql live-markdown 的链接插件只负责把链接渲染成 <a data-md-link>;
    // 标准链接的 Ctrl/Cmd+点击(编辑态)与阅读态点击统一转给宿主打开(相对路径/
    // 双链走插件页签,http 交给系统),避免 Electron 里整页跳转。
    const liveLinkClickHandler = (ev: MouseEvent) => {
        if (!readOnly && !ev.ctrlKey && !ev.metaKey) return;
        const target = ev.target as Element | null;
        const link = target?.closest?.("a[data-md-link], a.cm-link-widget, a.cm-wikilink-widget") as HTMLElement | null;
        if (!link || !container.contains(link)) return;
        const raw = link.getAttribute("data-md-link") || link.getAttribute("href") || "";
        if (!raw || (raw === "#" && !link.hasAttribute("data-md-link"))) return;
        ev.preventDefault();
        ev.stopPropagation();
        opts.onOpenLink?.(raw);
    };
    container.addEventListener("click", liveLinkClickHandler);

    // 链接悬停编辑悬浮窗：hover 在 wikilink / Markdown 链接上浮出可编辑预览。
    const detachHoverEditor = opts.hoverEditor !== false && opts.currentPath
        ? attachHoverEditor({
            container,
            getPath: () => opts.currentPath,
            onOpen: (raw) => opts.onOpenLink?.(raw),
            settings: opts.hoverEditorSettings,
        })
        : null;

    // CM6 的初始 measure 走 rAF;窗口失焦/页签在后台时可能迟迟不跑,行号槽会
    // 一直按 defaultLineHeight(=font-size 14px) 排布而不是真实行高 25px。
    // 显式补一次测量 + 字体/KaTeX/图片就绪后的延时兜底(富渲染 widget 另由
    // ResizeObserver 通知,见 cm6-render.ts 的 observeWidgetResize)。
    view.requestMeasure();
    // 同步测量兜底:requestMeasure 只是把 measure 排进 rAF,窗口失焦/页签在后台
    // 时 rAF 会被暂停 —— 实测新开的 CM6 只读阅读页签 3s 后行号仍全部按
    // defaultLineHeight(14px) 排布,13 个可见行只有 2 个与内容行对齐。
    // CM6 的 measure() 在事务后本就同步跑一次(且会取消上面排的 rAF),视图
    // 构造完直接调一次即可把高度图拉齐;富渲染 widget 后续尺寸变化仍由
    // ResizeObserver → requestMeasure 通知。私有方法按运行时形态收窄调用,
    // 版本差异时静默退回原 rAF 路径。
    try {
        (view as unknown as {measure?: () => void}).measure?.();
    } catch {
        // ignore:不影响编辑/阅读功能,后续 requestMeasure 仍会重试
    }
    window.setTimeout(() => view.requestMeasure(), 250);
    let templateCursorStops: number[] = [];
    let templateCursorIndex = 0;

    return {
        getValue: () => view.state.doc.toString(),
        setValue(v: string) {
            view.dispatch({
                changes: {from: 0, to: view.state.doc.length, insert: v},
            });
        },
        applyExternalText(v: string): boolean {
            const cur = view.state.doc.toString();
            if (cur === v) return true;
            let prefix = 0;
            const maxPrefix = Math.min(cur.length, v.length);
            while (prefix < maxPrefix && cur.charCodeAt(prefix) === v.charCodeAt(prefix)) prefix++;
            let suffix = 0;
            const maxSuffix = Math.min(cur.length - prefix, v.length - prefix);
            while (suffix < maxSuffix
                && cur.charCodeAt(cur.length - 1 - suffix) === v.charCodeAt(v.length - 1 - suffix)) suffix++;
            view.dispatch({
                changes: {from: prefix, to: cur.length - suffix, insert: v.slice(prefix, v.length - suffix)},
                annotations: externalDocChange.of(true),
            });
            return true;
        },
        focus: () => view.focus(),
        blur: () => {
            const el = view.contentDOM;
            if (el && (document.activeElement === el || el.contains(document.activeElement))) {
                el.blur();
            }
        },
        currentLine: () => view.state.doc.lineAt(view.state.selection.main.head).number,
        getSelection(): string {
            const sel = view.state.selection.main;
            return sel.from === sel.to ? "" : view.state.sliceDoc(sel.from, sel.to);
        },
        getSelectionRange(): {from: number; to: number} {
            const sel = view.state.selection.main;
            return {from: Math.min(sel.from, sel.to), to: Math.max(sel.from, sel.to)};
        },
        getCaret(): {text: string; line: number; column: number; offset: number} {
            const pos = view.state.selection.main.head;
            const line = view.state.doc.lineAt(pos);
            return {text: line.text, line: line.number, column: pos - line.from + 1, offset: pos};
        },
        insertAtCursor(md: string, cursorOffset?: number, placement?: "before" | "after"): boolean {
            if (readOnly) return false;
            try {
                const sel = view.state.selection.main;
                const pos = placement === "before" ? sel.from : placement === "after" ? sel.to : sel.head;
                const caret = typeof cursorOffset === "number"
                    ? Math.max(0, Math.min(md.length, cursorOffset))
                    : md.length;
                view.dispatch({
                    changes: {from: pos, insert: md},
                    selection: {anchor: pos + caret},
                    scrollIntoView: true,
                });
                view.focus();
                return true;
            } catch {
                return false;
            }
        },
        insertTemplateAtCursor(md: string, cursorOffsets: number[]): boolean {
            if (readOnly) return false;
            try {
                const sel = view.state.selection.main;
                const pos = sel.from;
                const offsets = Array.isArray(cursorOffsets) ? cursorOffsets.slice() : [];
                const first = offsets.length ? Math.max(0, Math.min(md.length, offsets[0])) : md.length;
                view.dispatch({
                    changes: {from: sel.from, to: sel.to, insert: md},
                    selection: {anchor: pos + first},
                    scrollIntoView: true,
                });
                templateCursorStops = offsets.map(off => pos + Math.max(0, Math.min(md.length, off)));
                templateCursorIndex = 0;
                view.focus();
                return true;
            } catch {
                return false;
            }
        },
        jumpTemplateCursor(): boolean {
            if (!templateCursorStops.length) return false;
            try {
                templateCursorIndex = (templateCursorIndex + 1) % templateCursorStops.length;
                const len = view.state.doc.length;
                const stop = templateCursorStops[templateCursorIndex];
                const target = Math.max(0, Math.min(len, stop));
                view.dispatch({
                    selection: {anchor: target},
                    effects: EditorView.scrollIntoView(target, {y: "center"}),
                });
                view.focus();
                return true;
            } catch {
                return false;
            }
        },
        replaceLine(line: number, text: string): boolean {
            if (readOnly) return false;
            try {
                const n = Math.max(1, Math.min(Math.round(line), view.state.doc.lines));
                const l = view.state.doc.line(n);
                view.dispatch({
                    changes: {from: l.from, to: l.to, insert: text},
                    selection: {anchor: l.from + text.length},
                    scrollIntoView: true,
                });
                return true;
            } catch {
                return false;
            }
        },
        revealLine(line: number, focus: boolean, column = 1) {
            try {
                const l = view.state.doc.line(
                    Math.max(1, Math.min(line, view.state.doc.lines)),
                );
                const col = Math.max(0, Math.min(Math.round(column) - 1, l.length));
                const target = l.from + col;
                view.dispatch({
                    selection: {anchor: target},
                    effects: EditorView.scrollIntoView(target, {y: "center"}),
                });
                if (focus) view.focus();
            } catch {
                // 忽略:行号越界等不影响主流程
            }
        },
        openSearch: () => {
            openSearchPanel(view);
            view.focus();
        },
        setMediaPlaybackState: (seconds: number, playing: boolean, extra?: {kind?: "audio" | "video"; alias?: string; mediaPath?: string}) => {
            view.dispatch({effects: setMediaPlaybackStateEffect.of({
                seconds,
                playing: !!playing,
                ...(extra?.kind ? {kind: extra.kind} : {}),
                ...(extra?.alias ? {alias: extra.alias} : {}),
                ...(extra?.mediaPath ? {mediaPath: extra.mediaPath} : {}),
            })});
        },
        destroy: () => {
            detachHoverEditor?.();
            container.removeEventListener("click", liveLinkClickHandler);
            view.destroy();
        },
        undo: () => { undo(view); },
        redo: () => { redo(view); },
        indentMore: () => { indentMore(view); },
        indentLess: () => { indentLess(view); },
        getFontSize: () => fontSize,
        setFontSize: (px: number) => {
            fontSize = Math.max(11, Math.min(28, Math.round(px)));
            view.dispatch({effects: fontSlot.reconfigure(cm6FontTheme(fontSize))});
            view.requestMeasure();
        },
        isWrap: () => wrap,
        setWrap: (on: boolean) => {
            wrap = on;
            view.dispatch({effects: wrapSlot.reconfigure(on ? EditorView.lineWrapping : [])});
            view.requestMeasure();
        },
        setReadOnly: (on: boolean) => {
            readOnly = on;
            view.dispatch({effects: readOnlySlot.reconfigure(cm6ReadOnlyExtensions(on))});
            if (on) {
                const el = view.contentDOM;
                if (el && (document.activeElement === el || el.contains(document.activeElement))) el.blur();
            }
        },
        isReadOnly: () => readOnly,
    };
}

/** 命令面板动作使用：取当前聚焦或首个可见的 Markdown CM6 编辑器实例 */
export function getActiveCm6View(): EditorView | null {
    const activeEl = document.activeElement as HTMLElement | null;
    const focusedHost = activeEl?.closest?.(".cm-editor") as HTMLElement | null;
    if (focusedHost) {
        const view = EditorView.findFromDOM(focusedHost);
        if (view && !view.state.readOnly) return view;
    }
    const hosts = Array.from(document.querySelectorAll<HTMLElement>(".syfe-md-tab .cm-editor"));
    for (const host of hosts) {
        if (host.offsetParent === null) continue;
        const view = EditorView.findFromDOM(host);
        if (view && !view.state.readOnly) return view;
    }
    return null;
}
