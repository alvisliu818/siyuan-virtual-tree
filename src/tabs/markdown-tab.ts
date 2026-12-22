import {confirm, showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {autoConvertLinksForSave} from "../utils/links-auto";
import {loadMdTaskSettings} from "../planner/md-tasks";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import Vditor from "vditor";
import {MARKDOWN_TAB_TYPE, getImageMime, getMediaMime, isMarkdownFile} from "../constants";
import {basename, dirname, sepFor, isSiyuanPath, isRemotePath, isSydocPath, docIdOfSydoc, isSyFilePath} from "../utils/path";
import {applyPasteRules} from "../utils/linter";
import {getDocBlockDOM, sanitizeProtyleDOM} from "../api/block-io";
import {EditorConfig} from "../types";
import {createEditor, getCurrentMode, flashEditorLine} from "../editor/monaco";
import {getModel, saveModel, markDirty, isDirty, consumePendingReveal, onDidReloadModel, setLiveContentProvider, revertModelToSessionBaseline} from "../editor/model-manager";
import {cancelPendingSave} from "../editor/pending-save-queue";
import {readBinaryFile, readTextFile, writeFile} from "../api/file";
import {nativeStat} from "../api/native-fs";
import {createBacklinkPanel, navigateBacklink, BacklinkPanel} from "../components/backlink-panel";
import {renderPathSegments, showPathSwitchMenu, enableCrumbScroll} from "../components/path-crumbs";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {guardUnsavedClose} from "../utils/close-guard";
import {showFileTreeMenu, findTreeRootEl, buildFileTreeActions, copyText} from "../components/file-tree";
import {buildCustomCommandEntries} from "../utils/custom-menu";
import {enableHeadingCrumbs, flashHeading, scrollToTopOf, scrollParentOf, findRelatedPagesByTags, type HeadingCrumbsHandle, type HeadingCrumb} from "../components/md-heading-crumbs";
// 带位置的文件链接:标题锚点 / 行号(详见 utils/file-ref.ts)
import {buildFileRefMd, slugifyHeading, headingLineOfAnchor, consumePendingRef, peekPendingRef, setPendingRef, resolveFileRefPosition, normalizeFileRefViewMode, type FileRef} from "../utils/file-ref";
// 渲染态行号槽(实时预览/阅读),行级定位的块映射也在这里
import {installMdLineGutter, mdBlockStarts, type MdLineGutterHandle} from "../editor/md-line-gutter";
// 反链:面板展示 + 行号槽标记共用同一份扫描结果(带缓存)
import {BacklinkItem, findBacklinksCached} from "../utils/backlink";
// 双链:链接点击打开 + 插入双链(文件选择器 → [[wikilink]])+ 行内检测(ir 渲染态点击)
import {openLinkFromEditor, buildWikilink, findLinkInLine} from "../utils/wikilink";
import {findMediaEmbeddings, mediaEmbeddingForPath} from "../utils/media-timestamp";
import {replaceRecordingPlaceholders} from "../utils/media-note-templates";
import {currentPreviewTheme, parseExcalidrawEmbed, readExcalidrawEmbed, renderExcalidrawEmbed} from "../utils/excalidraw-preview";
import {openFilePicker} from "../components/file-picker";
import {openFileTab, syncExternalChange} from "./editor-tab";
import {wantsSplitOpen, pickTabOutsideActiveWnd, findReusableTabs, shouldOpenNewTab} from "./split-open";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
import {getCurrentViewSettings, rememberCurrentViewPath, resolveCurrentViewMode, resolveCurrentViewOpenMode, type CurrentViewMode} from "../utils/current-view";
import {showVersionHistory} from "../version-control/version-ui";
import {shouldSnapshotOnClose, recordVersion} from "../version-control/file-versions";
import {highlightMatches, clearFindHighlights, setCurrentFindHit} from "../components/markdown-find";
// 剪贴板增强:阅读/实时预览态可连图一起复制,实时预览/源码态可粘贴图片文件落盘
import {installMarkdownClipboard, getVditorLute, type MdClipboardHandle} from "../editor/md-clipboard";
// CM6 编辑面(设置「Markdown 编辑器 = CM6」时的实时预览/编辑面)
import {createCm6MarkdownEditor, type Cm6MarkdownHandle} from "../editor/cm6-markdown";
import {readHoverEditorSettings} from "../editor/cm6-hover-editor";
import {getScrollPosition, rememberScrollPosition} from "../extensions/scroll-positions";
import {createStructuredEditor, type StructuredHandle} from "../editor/structured";
import {createPropertiesElement} from "../editor/cm6-render";
// vditor 与思源共用 window.Lute,且 vditor 那份缺 SetTabs —— 详见 utils/lute-guard 的说明
import {ensureSiyuanLute} from "../utils/lute-guard";
import {colorizeCached, flushActiveBlock, onMonacoThemeChanged, setEditingKey, unmountBlockEditor} from "../editor/monaco-block";
import {openNativeSiyuanForSyPath} from "../components/siyuan-new-doc";
import {openVaultLogCurrentDiffDialog} from "../components/vault-log-dialog";
import {startLanCollabSession, getLanCollabSession, type LanCollabSession, type LanCollabStatus} from "../api/lan-sync-collab";

// Markdown 编辑 Tab:对齐 Obsidian 的三态编辑器
// - live    实时预览:Vditor ir(即时渲染)或 CM6 源码态富渲染,可编辑
// - source  源码模式:Monaco,纯 Markdown 文本(带语法高亮),可编辑
// - reading 阅读模式:只读;引擎由 markdown.readingEngine 独立选择 ——
//            vditor = Vditor wysiwyg + disabled();cm6 = CM6 只读富渲染
//            (contenteditable=false,点击渲染物不回源码、不挂 Monaco,禁止点击进入编辑)
// 内容统一经 model-manager 的 Monaco model 管理(脏标记/保存/多 Tab 共享)。
// 注意:只有 live 模式会把 Vditor 内容同步回 model(reading 不可编辑,source 直接编辑 model)。

// 编辑模式
export type MarkdownMode = "live" | "source" | "reading";

function findCm6Scroller(host: HTMLElement): HTMLElement | null {
    return host.querySelector<HTMLElement>(":scope > .cm-editor > .cm-scroller");
}

/** scrolling remember file state：滚动时记录像素位置与当前行（按路径去抖落盘）。 */
function attachCm6ScrollRecorder(
    host: HTMLElement,
    path: string,
    plugin: IPluginForMarkdownTab,
    getLine: () => number,
): void {
    const scroller = findCm6Scroller(host);
    if (!scroller) return;
    let timer = 0;
    scroller.addEventListener("scroll", () => {
        if (plugin.config.rememberScrollPosition === false) return;
        if (timer) return;
        // 用 setTimeout 节流而不是 rAF：窗口被遮挡/最小化或位于非活动虚拟桌面时
        // requestAnimationFrame 会被暂停，滚动位置会完全记不下来。
        timer = window.setTimeout(() => {
            timer = 0;
            if (!scroller.isConnected) return;
            const line = getLine() || 1;
            rememberScrollPosition(path, line, scroller.scrollTop);
        }, 150);
    }, {passive: true});
}

const restoredScrollPaths = new Set<string>();

function buildCenteredCursorOptions(config: EditorConfig) {
    if (config.cm6CenteredCursor !== true) return undefined;
    return {
        radius: config.cm6CenteredCursorRadius ?? 50,
        smoothness: config.cm6CenteredCursorSmoothness ?? 25,
        instantEdit: config.cm6CenteredCursorInstantEdit !== false,
        enableMouse: config.cm6CenteredCursorMouse === true,
        enableSelection: config.cm6CenteredCursorSelection === true,
    };
}

/** 按配置的定位模式恢复：top / bottom / cursor(上次光标行) / scroll(上次像素位置)。 */
function restoreCm6ScrollPosition(
    host: HTMLElement,
    cm: Cm6MarkdownHandle,
    plugin: IPluginForMarkdownTab,
    path: string,
    isCurrent: () => boolean,
): void {
    if (plugin.config.rememberScrollPosition === false) return;
    const mode = plugin.config.scrollingRestoreMode || "cursor";
    if (mode === "top") return;
    if (plugin.config.scrollingRestoreInitialOnly === true) {
        if (restoredScrollPaths.has(path)) return;
        restoredScrollPaths.add(path);
    }
    const saved = getScrollPosition(path);
    if (!saved && mode !== "bottom") return;
    const delayRaw = Number(plugin.config.scrollingRestoreDelay);
    const delay = Number.isFinite(delayRaw) ? Math.max(0, Math.min(5000, Math.floor(delayRaw))) : 300;
    const scroller = findCm6Scroller(host);
    const apply = (): void => {
        if (!isCurrent() || !host.isConnected) return;
        if (mode === "bottom") {
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
            return;
        }
        if (!saved) return;
        if (mode === "scroll" && saved.scrollTop !== undefined && scroller) {
            scroller.scrollTop = saved.scrollTop;
            return;
        }
        cm.revealLine(saved.line, false);
    };
    setTimeout(apply, delay);
    if (mode === "bottom" || (mode === "scroll" && saved?.scrollTop !== undefined)) {
        // 图片/富渲染/代码卡异步测量完成后内容高度会变化，补一次落点。
        setTimeout(() => {
            if (!isCurrent() || !scroller?.isConnected) return;
            if (mode === "bottom") scroller.scrollTop = scroller.scrollHeight;
            else if (saved?.scrollTop !== undefined) scroller.scrollTop = saved.scrollTop;
        }, delay + 500);
    }
}

// 插件接口
export interface IPluginForMarkdownTab {
    app: any;
    name: string;
    config: EditorConfig;
    getOpenedTab(): { [key: string]: any[] };
    /** 当前可见媒体页签的播放状态(audio-player 时间戳高亮/点击暂停用) */
    getActiveMediaState?(): Record<string, any> | null;
    /** 对当前可见媒体页签执行播放动作(togglePlay / ab-clear 等) */
    runMediaAction?(action: string, arg?: any): any;
    /** Linter 配置同步缓存（用于 Markdown 粘贴清理规则） */
    getLinterConfigSync?(): any;
    /** fold-anywhere 每文件折叠状态读取/保存（CM6 编辑态持久化） */
    getFoldStateForPath?(path: string): Promise<any[] | null>;
    setFoldStateForPath?(path: string, entries: any[]): void;
}

// Tab 实例上附加的字段
export interface MarkdownTabInstance {
    element: HTMLElement;
    data: { path?: string; mode?: MarkdownMode; preview?: boolean };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
    _path?: string;
    _mode?: MarkdownMode;
    _vditor?: Vditor;
    _editor?: import("monaco-editor").editor.IStandaloneCodeEditor;
    // CM6 编辑面(设置「Markdown 编辑器 = cm6」时,live 态的编辑器)
    _cm6?: Cm6MarkdownHandle;
    // 轮询媒体播放器并同步裸时间戳高亮/播放态(CM6 编辑面)
    _mediaTsTimer?: number;
    // 局域网实时协作会话（仅启用了 collab 的同步任务 + live CM6 编辑态）
    _collab?: LanCollabSession | null;
    // 结构化内核编辑面(ProseMirror;设置「Markdown 编辑器 = structured」时 live/reading)
    _structured?: StructuredHandle;
    _model?: import("monaco-editor").editor.ITextModel;
    _dirtyDot?: HTMLElement;
    _contentEl?: HTMLElement;
    _saving?: boolean;
    // 整篇替换(文档清洗用);仅源码模式支持,替换后立即保存
    _applyDocumentText?: (text: string) => Promise<boolean>;
    _closing?: boolean;
    _themeObserver?: MutationObserver;
    _keydownHandler?: (e: KeyboardEvent) => void;
    // 自定义命令菜单变化后刷新页头按钮;页签关闭时摘除
    _customMenuChanged?: () => void;
    _backlink?: BacklinkPanel;
    // 渲染态(Vditor)链接点击委托(双链;destroyVditor 时摘除)
    _vditorLinkClick?: (e: MouseEvent) => void;
    // ===== 文档内查找(渲染态)状态 =====
    _findHits?: HTMLElement[];   // 当前所有命中元素(按文档顺序)
    _findIndex?: number;         // 当前项下标,-1 = 无命中
    _findQuery?: string;         // 上次搜索词(用于判断是否需要重新高亮)
    _findCase?: boolean;         // 是否区分大小写
    // 图片本地化渲染(相对路径 → blob URL)
    _imgObserver?: MutationObserver;
    _imgDebounce?: number;
    _blobUrlCache?: Map<string, string>;   // 解析后的绝对路径 → blob URL
    _blobUrlReverse?: Map<string, string>; // blob URL → 原始 markdown 路径(还原用)
    // 标题面包屑(点某项就地滚动定位;语义同 siyuan-breadcrumb)
    _hcrumbsHandle?: HeadingCrumbsHandle;
    // 渲染态行号槽(实时预览/阅读),行级链接定位也靠它的块映射
    _gutterHandle?: MdLineGutterHandle;
    // 本文件的反链条目(行号槽标记数据源;引用面板独立自扫但共用缓存)
    _backlinkItems?: BacklinkItem[];
    // 外部(链接点击)让已打开的页签直接定位到某个位置
    _applyFileRef?: (ref: FileRef) => void;
    // 剪贴板增强(阅读态连图复制 / 粘贴图片落盘)
    _clipboard?: MdClipboardHandle;
    // 外部(媒体页签 Shift+K 打时间戳)把 Markdown 片段插入光标处；第二个参数是模板光标落点偏移，第三个是多个模板光标偏移
    _insertMarkdown?: (md: string, cursorOffset?: number, cursorOffsets?: number[], before?: boolean) => boolean;
    /** 页签保存入口（挂在实例上，供外部插入内容后立即落盘） */
    save?: (silent?: boolean) => Promise<void> | void;
    /** 在当前笔记的模板多光标位置之间循环跳转（Templater jump-to-next-cursor-location） */
    _jumpTemplateCursor?: () => boolean;
    // 外部(Shell 命令输出到当前笔记顶部/底部)整篇替换；结构化编辑面不支持时返回 false
    _replaceMarkdown?: (md: string) => boolean;
    // 配置加载完成后按当前配置重进当前模式(布局恢复时序补偿;引擎没挂错是 no-op)
    _resyncEngineForConfig?: () => void;
    // 设置保存后按「隐藏双链面板」开关挂载/卸载面板
    _resyncBacklinkPanel?: () => void;
    // Monaco 主题切换订阅(cm6 阅读态重取色);卸载时 dispose
    _monacoThemeOff?: {dispose(): void};
    // 模型被外部变更重载后的刷新订阅;卸载时注销
    _modelReloadOff?: () => void;
    // current-view:上次解析的规则模式 + 根据规则切换视图(frontmatter 变化时用)
    _lastRuleMode?: CurrentViewMode;
    _applyRuleMode?: (mode: CurrentViewMode | undefined, source?: string) => void;
    /** 页签创建时捕获的插件实例，关闭后用于清理 tracetime 运行时状态 */
    _plugin?: any;
}

// 最近一次被用户点击/聚焦的 Markdown 页签（PDF++ 自动聚焦/自动粘贴目标）
let lastActiveMarkdownTab: MarkdownTabInstance | null = null;

// Vditor 静态资源目录(webpack 已复制 vditor/dist 到插件目录)
// Vditor 资源路径/样式注入移到 utils/vditor-assets.ts(独立模块),这里 re-export
// 保持 Notebook Tab 等既有引用不变;CM6 图表渲染也用同一处常量,不产生循环依赖。
import {VDITOR_CDN, ensureVditorCSS} from "../utils/vditor-assets";
export {VDITOR_CDN, ensureVditorCSS};

// 超过此大小(字节)的 Markdown 强制源码模式(Vditor 大内容性能差)
const WYSIWYG_MAX_SIZE = 512 * 1024;

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ===== 图片本地化渲染 =====
// WYSIWYG 模式下 <img src="xxx.png"> 由浏览器按思源页面 URL 解析,相对路径必然 404。
// 方案:读取图片文件生成 blob URL 替换 src 显示;
// 同时覆写 vditor.lute.VditorDOM2Md,在 Markdown 序列化前把 blob URL 还原为原始路径,
// 保证 getValue()/撤销栈/复制/保存输出干净(已实测:data-* 属性不进 Markdown)。

// 解析 markdown 中的图片地址;返回 null 表示无需处理(已是可用 URL)
function resolveAssetSrc(mdPath: string, src: string): string | null {
    if (!src) return null;
    // 网络/内联/锚点地址不动
    if (/^(https?:|data:|blob:|file:|mailto:|\/\/|#)/i.test(src)) return null;
    // 思源虚拟路径 /data/... 原样
    if (isSiyuanPath(src)) return src;
    // 系统绝对路径(Windows 盘符/UNC/POSIX)原样,交给读取层判断
    if (/^[A-Za-z]:[\\/]/.test(src) || src.startsWith("\\\\") || src.startsWith("/")) return src;
    // 相对路径:基于 md 文件目录解析 ./ 与 ../
    const baseDir = dirname(mdPath);
    if (!baseDir) return null;
    const sep = sepFor(baseDir);
    const parts = baseDir.split(/[\\/]+/).filter(Boolean);
    for (const seg of src.split(/[\\/]+/)) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    let result = parts.join(sep);
    if (baseDir.startsWith("/") && !result.startsWith("/")) result = "/" + result;
    return result;
}

// 扫描内容区,将未处理的相对路径 img 替换为 blob URL
function processImages(tab: MarkdownTabInstance): void {
    processMdImages(tab);
    processHtmlInlineImages(tab);
}

// 阅读态 wikilink 渲染:把 .vditor-reset 文本里的 [[目标#锚点|别名]] 替换成可点击链接。
// 仅阅读态做(静态 DOM):ir 编辑态的渲染节点会被 Vditor 序列化回源码,DOM 注入有损 ——
// 编辑态的 [[ 展示由 CM6 收起装饰负责;ir(Vditor live)渲染态不动 DOM,点击走坐标检测。
// 代码块/行内码/标记符/已处理节点跳过。
const WIKI_TEXT_TEST_RE = /\[\[/;
const WIKI_TEXT_RE = /(!?)\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g;

function processWikilinks(tab: MarkdownTabInstance): void {
    const contentEl = tab._contentEl;
    if (!contentEl || tab._mode !== "reading") return;
    const walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT, {
        acceptNode(node: Text): number {
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            if (parent.closest("pre, code, .hljs, [data-syfe-wikilink], .vditor-ir__marker, .vditor-sv")) {
                return NodeFilter.FILTER_REJECT;
            }
            return WIKI_TEXT_TEST_RE.test(node.nodeValue || "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
    });
    const targets: Text[] = [];
    let cur: Node | null;
    while ((cur = walker.nextNode())) targets.push(cur as Text);
    for (const textNode of targets) {
        const text = textNode.nodeValue || "";
        const frag = document.createDocumentFragment();
        let last = 0;
        let replaced = false;
        let m: RegExpExecArray | null;
        WIKI_TEXT_RE.lastIndex = 0;
        while ((m = WIKI_TEXT_RE.exec(text)) !== null) {
            replaced = true;
            if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
            const label = (m[3] !== undefined && m[3] !== "" ? m[3] : m[2]).trim();
            const span = document.createElement("span");
            span.className = "syfe-vd-wikilink";
            // 原始目标(可含 #锚点)存 data,点击时经 openLinkFromEditor 解析(短名/路径/思源块)
            span.dataset.syfeWikilink = m[2].trim();
            span.textContent = label;
            frag.appendChild(span);
            last = m.index + m[0].length;
        }
        if (!replaced) continue;
        if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
        textNode.parentNode?.replaceChild(frag, textNode);
    }
}

// ===== Vditor 阅读态的 Excalidraw 嵌入 =====
// Vditor 把 `![[drawing.excalidraw]]` 当普通段落文本；阅读态只读，可以安全地
// 把整段替换成预览卡。实时预览（ir）不替换：Vditor 会把注入的 DOM 序列化回
// 源码，容易丢标记；CM6 编辑/阅读态由 cm6-excalidraw-embed.ts 接管。
function processExcalidrawEmbeds(tab: MarkdownTabInstance, plugin: IPluginForMarkdownTab): void {
    const contentEl = tab._contentEl;
    if (!contentEl || tab._mode !== "reading") return;
    const paragraphs = Array.from(contentEl.querySelectorAll("p")) as HTMLParagraphElement[];
    for (const paragraph of paragraphs) {
        // 注意：Vditor 的整个正文容器本身就是 <pre class="vditor-reset">，
        // 不能简单 closest("pre")，否则所有段落都会被当成代码块跳过。
        const codeHost = paragraph.closest("code, .syfe-excalidraw-embed");
        const preHost = paragraph.closest("pre");
        if (codeHost || (preHost && !preHost.classList.contains("vditor-reset"))) continue;
        const spec = parseExcalidrawEmbed(paragraph.textContent || "");
        if (!spec) continue;

        const wrap = document.createElement("div");
        wrap.className = "syfe-excalidraw-embed";
        if (spec.align) wrap.classList.add(`syfe-excalidraw-embed--${spec.align}`);
        wrap.contentEditable = "false";
        wrap.title = `Excalidraw 嵌入：${spec.target}`;

        const head = document.createElement("div");
        head.className = "syfe-excalidraw-embed__head";
        const badge = document.createElement("span");
        badge.className = "syfe-excalidraw-embed__badge";
        badge.textContent = "Excalidraw";
        head.appendChild(badge);
        const name = document.createElement("span");
        name.className = "syfe-excalidraw-embed__name";
        name.textContent = spec.alias || spec.target;
        head.appendChild(name);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-excalidraw-embed__open";
        open.textContent = "打开";
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (wrap.dataset.path) openFileTab(plugin, wrap.dataset.path);
        });
        head.appendChild(open);
        wrap.appendChild(head);

        const stage = document.createElement("div");
        stage.className = "syfe-excalidraw-embed__stage";
        stage.textContent = "正在渲染…";
        if (spec.width) {
            wrap.style.width = `${spec.width + 20}px`;
            wrap.style.maxWidth = "100%";
            stage.style.width = "100%";
            if (spec.height) stage.style.height = `${spec.height + 20}px`;
        }
        wrap.appendChild(stage);
        wrap.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (wrap.dataset.path) openFileTab(plugin, wrap.dataset.path);
        });

        paragraph.replaceWith(wrap);
        void (async () => {
            const loaded = await readExcalidrawEmbed(spec, tab.data?.path || tab._path || "");
            if (!loaded) {
                stage.classList.add("is-error");
                stage.textContent = `找不到 Excalidraw 文件：${spec.target}`;
                return;
            }
            wrap.dataset.path = loaded.path;
            name.title = loaded.path;
            try {
                const src = await renderExcalidrawEmbed(loaded.content, loaded.path, currentPreviewTheme());
                stage.textContent = "";
                const img = document.createElement("img");
                img.className = "syfe-excalidraw-embed__image";
                img.alt = spec.alias || spec.target;
                img.draggable = false;
                if (spec.width) img.style.width = "100%";
                if (spec.height) img.style.maxHeight = `${spec.height}px`;
                img.src = src;
                stage.appendChild(img);
            } catch (e) {
                stage.classList.add("is-error");
                stage.textContent = `渲染失败：${(e as Error)?.message || e}`;
            }
        })();
    }
}

// 链接点击委托:挂在渲染容器上,四种命中依次处理 —
//   1) 阅读态注入的 .syfe-vd-wikilink:普通点击打开(Obsidian 阅读态同款)
//   2) ir 编辑态渲染行里的 [[..]]/md 链接:Ctrl/Cmd+点击,坐标反查(不动 DOM,序列化安全)
//   3) a[href] 本地文件/思源块链接:接管打开
// enterVditor(live/reading)与 enterCm6Reading 两条渲染路径都要挂(CM6 阅读态不走 enterVditor)。
// 裸时间戳按钮:整篇笔记只有一个媒体嵌入时,点击用链接式时间戳同一条链路打开。
// 内容变化后可能变成多个嵌入,这里再判一次,避免跳错录音。
function stopCm6MediaPlaybackSync(tab: MarkdownTabInstance): void {
    if (tab._mediaTsTimer) {
        window.clearInterval(tab._mediaTsTimer);
        tab._mediaTsTimer = undefined;
    }
}

// 裸时间戳同步:每 200ms 读取当前可见的媒体页签状态与本页内嵌媒体播放器,
// 把当前播放位置/播放态派发给 CM6 时间戳装饰(高亮当前时间戳 + ▶/⏸ 图标)。
function attachCm6MediaPlaybackSync(
    tab: MarkdownTabInstance,
    plugin: IPluginForMarkdownTab,
    cm: Cm6MarkdownHandle,
): void {
    stopCm6MediaPlaybackSync(tab);
    if (typeof cm.setMediaPlaybackState !== "function") return;
    const tick = () => {
        if (tab._cm6 !== cm) {
            stopCm6MediaPlaybackSync(tab);
            return;
        }
        const host = tab.element;
        if (!host || !host.isConnected || host.offsetParent === null) return;
        let tabState: Record<string, any> | null = null;
        try {
            tabState = plugin.getActiveMediaState?.() || null;
        } catch {
            tabState = null;
        }
        const inline = host.querySelector<HTMLMediaElement>(".syfe-media-embed__media");
        const inlineWrap = inline?.closest<HTMLElement>(".syfe-media-embed") || null;
        const inlinePath = inlineWrap?.dataset.syfeMediaUrl || "";
        const inlineKindRaw = inlineWrap?.dataset.syfeMediaKind || "";
        const inlineKind = inlineKindRaw === "audio" || inlineKindRaw === "video" ? inlineKindRaw : undefined;
        const inlinePlaying = !!inline && !inline.paused && !inline.ended;
        let seconds = -1;
        let playing = false;
        let mediaPath = "";
        let kind: "audio" | "video" | undefined;
        if (inlinePlaying) {
            seconds = Number(inline!.currentTime) || 0;
            playing = true;
            mediaPath = inlinePath;
            kind = inlineKind;
        } else if (tabState && !tabState.paused) {
            seconds = Number(tabState.currentTime) || 0;
            playing = true;
            mediaPath = String(tabState.path || "");
            kind = tabState.kind === "audio" || tabState.kind === "video" ? tabState.kind : undefined;
        } else if (inline && Number(inline.currentTime) > 0) {
            seconds = Number(inline.currentTime) || 0;
            mediaPath = inlinePath;
            kind = inlineKind;
        } else if (tabState) {
            seconds = Number(tabState.currentTime) || 0;
            mediaPath = String(tabState.path || "");
            kind = tabState.kind === "audio" || tabState.kind === "video" ? tabState.kind : undefined;
        }
        let alias = "";
        if (mediaPath) {
            try {
                const text = tab._cm6?.getValue?.() ?? tab._model?.getValue?.() ?? "";
                const binding = mediaEmbeddingForPath(findMediaEmbeddings(text), mediaPath);
                alias = binding?.alias || "";
            } catch {
                alias = "";
            }
        }
        cm.setMediaPlaybackState?.(seconds, playing, {
            ...(kind ? {kind} : {}),
            ...(alias ? {alias} : {}),
            ...(mediaPath ? {mediaPath} : {}),
        });
    };
    tick();
    tab._mediaTsTimer = window.setInterval(tick, 200);
}

function openBareMediaTime(
    tab: MarkdownTabInstance,
    plugin: IPluginForMarkdownTab,
    path: string,
    seconds: number,
    end?: number,
    loop = false,
    active = false,
): void {
    // 点击当前时间戳:循环区间先停止 A-B 循环;否则切换播放/暂停,不重新打开媒体页签
    if (active) {
        if (loop && end !== undefined) {
            const cleared = plugin.runMediaAction?.("ab-clear");
            if (cleared !== false && cleared !== undefined) return;
        }
        let tabState: Record<string, any> | null = null;
        try {
            tabState = plugin.getActiveMediaState?.() || null;
        } catch {
            tabState = null;
        }
        if (tabState) {
            const toggled = plugin.runMediaAction?.("togglePlay");
            if (toggled !== false && toggled !== undefined) return;
        }
        const inline = tab.element?.querySelector<HTMLMediaElement>(".syfe-media-embed__media");
        if (inline) {
            if (inline.paused) void inline.play().catch(() => { /* 自动播放策略 */ });
            else inline.pause();
            return;
        }
    }
    const text = tab._cm6?.getValue?.() ?? tab._model?.getValue() ?? "";
    const embeds = findMediaEmbeddings(text);
    if (embeds.length !== 1) {
        showMessage(embeds.length ? "笔记里有多个媒体，请用 #audio-time=...&audio=别名 链接" : "笔记里没有媒体嵌入", 4000, "error");
        return;
    }
    const kind = embeds[0].kind;
    const params = [`${kind}-time=${Math.max(0, Number(seconds) || 0)}`];
    if (end !== undefined && isFinite(end) && end > seconds) {
        params.push(`${kind}-end=${Math.max(0, Number(end) || 0)}`);
        if (loop) params.push(`${kind}-loop=1`);
    }
    void openLinkFromEditor(plugin as any, path, `#${params.join("&")}`);
}

function attachLinkClickDelegate(tab: MarkdownTabInstance, plugin: IPluginForMarkdownTab, path: string): void {
    const linkHost = tab._contentEl;
    if (!linkHost) return;
    const linkClick = (e: MouseEvent) => {
        // 阅读态注入的 wikilink:普通点击即打开
        const wiki = (e.target as HTMLElement).closest("[data-syfe-wikilink]") as HTMLElement | null;
        if (wiki && linkHost.contains(wiki)) {
            e.preventDefault();
            e.stopPropagation();
            void openLinkFromEditor(plugin as any, path, wiki.dataset.syfeWikilink || "");
            return;
        }
        // ir 编辑态渲染行里的 [[..]]:Ctrl/Cmd+点击,按坐标反查(不动 DOM,序列化安全)
        if ((e.ctrlKey || e.metaKey) && tab._mode === "live") {
            const hit = wikilinkAtPoint(e);
            if (hit) {
                e.preventDefault();
                e.stopPropagation();
                void openLinkFromEditor(plugin as any, path, hit);
                return;
            }
        }
        const a = (e.target as HTMLElement).closest("a[href]") as HTMLAnchorElement | null;
        if (!a || !linkHost.contains(a)) return;
        const href = a.getAttribute("href") || "";
        if (!href || /^(https?:|mailto:|javascript:)/i.test(href)) return;
        // 普通 #标题锚点交给原生/内核;媒体时间戳(#audio-time/#video-time)要吃
        if (href.startsWith("#") && !/^#(?:audio|video)-time=/i.test(href)) return;
        e.preventDefault();
        e.stopPropagation();
        void openLinkFromEditor(plugin as any, path, href);
    };
    linkHost.addEventListener("click", linkClick);
    tab._vditorLinkClick = linkClick;
}

// ir(Vditor live)渲染态:点击坐标 → 所在 [data-block] 行文本 → 行内链接检测。
// 只认 [[wikilink]] 与 md 链接/思源块链接(与 Monaco/CM6 源码态同一套 findLinkInLine)。
function wikilinkAtPoint(e: MouseEvent): string | null {
    const docAny = document as Document & {caretRangeFromPoint?: (x: number, y: number) => Range | null};
    const range = docAny.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (!range || !range.startContainer || range.startContainer.nodeType !== Node.TEXT_NODE) return null;
    const textNode = range.startContainer as Text;
    const host = textNode.parentElement?.closest("[data-block]") as HTMLElement | null;
    const lineText = (host ? host.textContent : textNode.nodeValue) || "";
    // 光标文本节点在行内的起点(行内可能被 Vditor 拆成多个 span)
    let start = 0;
    if (host && textNode.parentElement) {
        const w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        let n: Node | null;
        while ((n = w.nextNode())) {
            if (n === textNode) break;
            start += (n.nodeValue || "").length;
        }
    }
    const hit = findLinkInLine(lineText, start + range.startOffset);
    return hit?.raw || null;
}

// 把跨行的 <img ...> 标签压成单行。
// 场景:Word/pandoc 导出的 md 属性分行写(<img src="media/x.png"\n style="..."/>),
// Lute 不认跨行的内联 HTML,图片直接显示成源码文本。加两道护栏防误伤:
// 标签最长 500 字符 + 至少含一个换行才处理(避免把代码块里的长示例一起吞)。
function normalizeMultilineImgs(md: string): string {
    return md.replace(/<img\b[^>]{0,500}>/gi, (tag) => {
        if (tag.indexOf("\n") < 0) return tag;
        return tag.replace(/\s*[\r\n]+\s*/g, " ");
    });
}

// Markdown 语法图片(![](path)):Lute 已渲染为真实 <img>,仅需替换 src
function processMdImages(tab: MarkdownTabInstance): void {
    const contentEl = tab._contentEl;
    if (!contentEl) return;
    const imgs = contentEl.querySelectorAll<HTMLImageElement>("img:not([data-syfe-img]):not([data-syfe-himg])");
    if (imgs.length === 0) return;
    const mdPath = tab._path!;
    imgs.forEach(img => {
        img.setAttribute("data-syfe-img", "1");
        const raw = img.getAttribute("src") || "";
        const resolved = resolveAssetSrc(mdPath, raw);
        if (resolved === null) return;
        loadBlobUrl(tab, resolved, raw).then(url => {
            // Tab 可能已销毁或 img 已被 Vditor 重渲染移除
            if (url && img.isConnected) img.src = url;
        });
    });
}

// 内联 HTML 图片(<img src="..." style="zoom:50%">):Lute 不渲染成真实图片,
// 源码节点有两种模式形态(实测 Lute 输出):
//   WYSIWYG(阅读): <code data-type="html-inline">源码</code>(data-type 在 code 上)
//   IR(实时预览):  <span data-type="html-inline" class="vditor-ir__node">
//                  <code class="vditor-ir__marker">源码</code></span>(data-type 在 span 上)
// 此处解析标签内容,把宿主节点(IR=整个 span,WYSIWYG=code)替换为真实渲染的 img
// (原始标签存入 data-syfe-html,序列化时由 patchLuteDOM2Md 按模式还原,保证无损往返)。
function processHtmlInlineImages(tab: MarkdownTabInstance): void {
    const contentEl = tab._contentEl;
    if (!contentEl) return;
    // 两种形态收敛为 {host: 待替换节点, code: 源码文本所在节点}
    const nodes: Array<{host: HTMLElement; code: HTMLElement}> = [];
    contentEl.querySelectorAll<HTMLElement>('span[data-type="html-inline"]:not([data-syfe-himg])')
        .forEach(span => {
            const code = span.querySelector(":scope > code.vditor-ir__marker");
            if (code) nodes.push({host: span, code: code as HTMLElement});
        });
    contentEl.querySelectorAll<HTMLElement>('code[data-type="html-inline"]:not([data-syfe-himg])')
        .forEach(code => nodes.push({host: code, code}));
    if (nodes.length === 0) return;
    const mdPath = tab._path!;
    nodes.forEach(({host, code}) => {
        // Lute 生成的 code 内容首部带 ZWSP(U+200B),trim() 不会移除,必须显式剔除
        const raw = (code.textContent || "").replace(/\u200B/g, "").trim();
        // 仅处理完整的单个 <img ...> 标签
        if (!/^<img\b/i.test(raw) || !/>$/.test(raw) || /<\/img>/i.test(raw)) return;
        // 解析标签属性(离屏容器不会触发资源加载)
        const tmp = document.createElement("div");
        tmp.innerHTML = raw;
        const parsed = tmp.querySelector("img");
        if (!parsed) return;
        // 光标位于该节点内时跳过:正在编辑原始 HTML,替换节点会破坏选区
        const sel = window.getSelection();
        if (sel && sel.anchorNode && host.contains(sel.anchorNode)) return;
        const src = parsed.getAttribute("src") || "";
        const resolved = resolveAssetSrc(mdPath, src);
        if (resolved === null) return; // 网络/内联图片不处理(浏览器可直接加载)
        host.setAttribute("data-syfe-himg", "1");
        loadBlobUrl(tab, resolved, src).then(url => {
            if (!url || !host.isConnected) return;
            const img = document.createElement("img");
            // 复制原标签属性(alt/style/width/height 等);
            // 过滤 on* 事件处理器(防 XSS)与 srcset(相对路径会失效)
            for (const attr of Array.from(parsed.attributes)) {
                if (/^on/i.test(attr.name) || attr.name === "srcset") continue;
                img.setAttribute(attr.name, attr.value);
            }
            img.setAttribute("src", url);
            img.setAttribute("data-syfe-himg", "1");
            img.setAttribute("data-syfe-html", raw); // 原始标签,序列化还原用
            host.replaceWith(img);
        });
    });
}

// 读取图片文件并生成 blob URL(带缓存;失败时尝试 URL 解码后再读)
async function loadBlobUrl(tab: MarkdownTabInstance, resolved: string, raw: string): Promise<string | null> {
    const cache = tab._blobUrlCache!;
    const cached = cache.get(resolved);
    if (cached) return cached;
    let buf: ArrayBuffer | null = null;
    try {
        buf = await readBinaryFile(resolved);
    } catch {
        try {
            buf = await readBinaryFile(decodeURIComponent(resolved));
        } catch {
            return null;
        }
    }
    const url = URL.createObjectURL(new Blob([buf], {type: getMediaMime(resolved)}));
    cache.set(resolved, url);
    tab._blobUrlReverse!.set(url, raw);
    return url;
}

// 覆写 Vditor 实例的 Lute 序列化方法:把渲染用的 img 还原回 Lute 的源码节点形态。
// **两个方法都要补**:WYSIWYG(阅读)取值走 VditorDOM2Md,IR(实时预览)取值走
// VditorIRDOM2Md(vditor.ir.element.innerHTML)。不补 IR 侧的话,渲染态图片在
// 保存时会被 Lute 静默丢弃(实测 VditorIRDOM2Md 对裸 <img> 直接吞掉,标签整个消失)。
// 还原的目标结构随模式不同(与 Lute 各自的 DOM 生成形态一致,已实测无损往返):
//   WYSIWYG: <code data-type="html-inline">原标签</code>(无 ZWSP 也能往返)
//   IR:      <span data-type="html-inline" class="vditor-ir__node">
//            <code class="vditor-ir__marker">原标签</code></span>
function patchLuteDOM2Md(tab: MarkdownTabInstance, vditor: Vditor): void {
    // 注意:Vditor 4 的 lute 挂在 this.vditor.lute(实例内部的 IVditor),顶层 (.lute) 不存在。
    // 早先直接取 (vditor as any).lute 恒为 undefined,补丁等于没打 —— 表现为复制/导出里
    // 出现 blob URL。这里用 getVditorLute 兼容两处。
    const lute = getVditorLute(vditor);
    if (!lute || lute.__syfePatched) return;

    // 渲染用的 <img data-syfe-html="..."> → 对应模式的源码节点
    // (捕获组是 DOM 序列化转义后的原标签,引号已转 &quot;,不会截断)
    const wrap = (html: string, ir: boolean) =>
        html.replace(/<img\b[^>]*\sdata-syfe-html="([^"]*)"[^>]*>/g, (_m, esc: string) => ir
            ? `<span data-type="html-inline" class="vditor-ir__node"><code class="vditor-ir__marker">${esc}</code></span>`
            : `<code data-type="html-inline">${esc}</code>`);

    const patch = (name: "VditorDOM2Md" | "VditorIRDOM2Md", ir: boolean) => {
        if (typeof lute[name] !== "function") return; // 构建/版本差异防御(思源构建已实测两者都在)
        const orig = lute[name].bind(lute);
        lute[name] = (html: string) => {
            html = wrap(html, ir);
            // Markdown 语法图片还原:blob URL → 原始路径
            const reverse = tab._blobUrlReverse!;
            if (reverse.size > 0) {
                reverse.forEach((raw, url) => {
                    html = html.split(url).join(raw);
                });
            }
            return orig(html);
        };
    };
    patch("VditorDOM2Md", false);
    patch("VditorIRDOM2Md", true);
    lute.__syfePatched = true;
}

// 安全网:对 getValue() 结果再做一次 blob URL 字符串还原。
// patchLuteDOM2Md 依赖 vditor.lute(Vditor 异步 init 后才赋值),
// 万一 patch 未生效(时序问题),此处兜底防止 blob URL 被写入文件。
function restoreBlobRefs(tab: MarkdownTabInstance, value: string): string {
    const reverse = tab._blobUrlReverse;
    if (!reverse || reverse.size === 0) return value;
    reverse.forEach((raw, url) => {
        value = value.split(url).join(raw);
    });
    return value;
}

// 统一取值入口:getValue + blob 还原兜底
function getVditorValue(tab: MarkdownTabInstance): string {
    const v = tab._vditor?.getValue() ?? "";
    return restoreBlobRefs(tab, v);
}

// ===== 带位置的链接(文件「双链」)=====
// 复制侧:把「文件 + 当前标题/行号」写成可直接粘进思源的 Markdown 链接;
// 定位侧:打开时按锚点/行号落到对应位置。链接形态见 utils/file-ref.ts。

// 复制一条 Markdown 链接
function copyLinkMd(md: string, okMsg: string): void {
    if (!md) {
        showMessage("无法生成链接(取不到文件的绝对路径)", 3000, "error");
        return;
    }
    void copyText(md).then(
        ok => showMessage(ok ? okMsg : "复制失败", 2500, ok ? "info" : "error"),
    );
}

// 标题元素的纯文本(Vditor ir 模式标题会带源码标记 "# 一级标题")
function headingTextOf(el: HTMLElement): string {
    return (el.textContent || "").replace(/^#{1,6}\s*/, "").replace(/\s+/g, " ").trim();
}

// 在渲染区里按锚点找标题:slug 精确 → 原文 → slug 包含(兼容别的工具写的锚点)
function findHeadingByAnchor(content: HTMLElement | undefined, anchor: string): HTMLElement | null {
    if (!content || !anchor) return null;
    const heads = Array.from(content.querySelectorAll("h1,h2,h3,h4,h5,h6")) as HTMLElement[];
    if (heads.length === 0) return null;
    const want = slugifyHeading(anchor);
    const text = anchor.trim().toLowerCase();
    return heads.find(h => slugifyHeading(headingTextOf(h)) === want)
        || heads.find(h => headingTextOf(h).toLowerCase() === text)
        || heads.find(h => want.length > 0 && slugifyHeading(headingTextOf(h)).indexOf(want) >= 0)
        || null;
}

// ===== 行号槽上的反链标记 =====
// 把反链条目按「指向本文件的位置」分组推给行号槽:
// ?line=N(蓝)/ #锚点(紫,数据层已解析成标题行)落在同一行时紫优先显示,
// 条目本身不带行(纯文件级链接)不上标记,但引用面板的计数里包含它们。
function pushBacklinkMarkers(tab: MarkdownTabInstance, path: string): void {
    const items = tab._backlinkItems;
    const handle = tab._gutterHandle;
    if (!items || !handle) return;
    const source = tab._model?.getValue() ?? "";
    const starts = mdBlockStarts(source);
    // 行号 → 所属渲染块的首行(槽位行号是块首行,指向块中间的行要归到块首)
    const blockStartOf = (line: number): number => {
        let hit = 0;
        for (let i = 0; i < starts.length; i++) {
            if (starts[i] + 1 <= line) hit = starts[i] + 1;
            else break;
        }
        return hit;
    };
    const lineLinks = new Map<number, BacklinkItem[]>();
    const anchorLinks = new Map<number, BacklinkItem[]>();
    for (const it of items) {
        if (!it.targetLine) continue; // 没有行号可落(纯文件链接 / 锚点未解析)不上标记
        const start = blockStartOf(it.targetLine);
        if (!start) continue;
        const map = it.targetAnchor ? anchorLinks : lineLinks;
        const arr = map.get(start);
        if (arr) arr.push(it);
        else map.set(start, [it]);
    }
    handle.setBacklinkMarkers({lineLinks, anchorLinks});
}

// 加载反链(带缓存)并推到行号槽;数据晚于内容就绪也没关系,handle.set 会自己重画。
// 没点开面板就不扫描:面板收起/隐藏时直接跳过,展开后由 onInLinks 回调推标记。
function applyBacklinkMarkers(tab: MarkdownTabInstance, path: string): void {
    if (!tab._backlink?.isExpanded()) return;
    void (async () => {
        try {
            tab._backlinkItems = await findBacklinksCached(path);
        } catch {
            return;
        }
        pushBacklinkMarkers(tab, path);
    })();
}

// 挂双链面板(设置隐藏则不挂);入链扫描完成后同步推行号槽标记
function attachBacklinkPanel(tab: MarkdownTabInstance, plugin: any, path: string): void {
    if (plugin.config?.backlinkPanelHidden) return;
    tab._backlink = createBacklinkPanel(plugin, path, {
        onInLinks: (items) => {
            tab._backlinkItems = items;
            pushBacklinkMarkers(tab, path);
        },
    });
    (tab.element.querySelector(".syfe-md__backlink") as HTMLElement).appendChild(tab._backlink.el);
}

// 把位置应用到已渲染的 Vditor 内容(标题锚点 / 行号)
function applyRefToVditor(tab: MarkdownTabInstance, ref: FileRef): void {
    const content = tab._contentEl;
    if (!content) return;
    let el: HTMLElement | null = null;
    if (ref.anchor) el = findHeadingByAnchor(content, ref.anchor);
    if (!el && ref.line) {
        // 行号:优先用行号槽的块映射(与槽位上显示的数字同一套规则,链接必然能落回同一处)
        el = tab._gutterHandle?.lineToBlock(ref.line) ?? null;
    }
    if (!el && ref.line) {
        // 槽位没就绪时的兜底:换算成该行所属的标题再定位(渲染态没有行概念)
        const text = tab._model?.getValue() ?? "";
        const lines = text.split("\n");
        const want = slugifyHeading(lines[Math.max(0, Math.min(lines.length, ref.line) - 1)] || "");
        el = want ? findHeadingByAnchor(content, want) : null;
        if (!el) {
            // 该行正好是标题行时上面能命中;否则退到该行之前最近的标题
            let best = "";
            let fence: string | null = null;
            for (let i = 0; i < Math.min(lines.length, ref.line); i++) {
                const line = lines[i];
                const fm = /^\s{0,3}(```|~~~)/.exec(line);
                if (fm) {
                    fence = fence === null ? fm[1] : (fence === fm[1] ? null : fence);
                    continue;
                }
                if (fence !== null) continue;
                const m = /^(#{1,6})\s+(.*)$/.exec(line);
                if (m) best = m[2].trim();
            }
            el = best ? findHeadingByAnchor(content, best) : null;
        }
    }
    if (!el) return;
    scrollToTopOf(el);
    flashHeading(el);
}

// 按当前模式应用位置(源码态走 Monaco 的行/列定位;CM6 live 同为源码态语义)
function applyFileRef(tab: MarkdownTabInstance, ref: FileRef): void {
    const text = tab._model?.getValue() ?? "";
    const pos = resolveFileRefPosition(text, ref);
    if (pos) ref = {...ref, line: pos.line, column: pos.column};
    // 结构化内核:行号走 revealLine,锚点走标题 DOM 匹配(h1-h6)
    if ((tab._mode === "live" || tab._mode === "reading") && tab._structured) {
        if (ref.line) { tab._structured.revealLine(ref.line, false); return; }
        const el = ref.anchor ? findHeadingByAnchor(tab._contentEl, ref.anchor) : null;
        if (el) { scrollToTopOf(el); flashHeading(el); }
        return;
    }
    if (tab._mode === "live" && tab._cm6) {
        let line = ref.line ?? 0;
        if (!line && ref.anchor) line = headingLineOfAnchor(text, ref.anchor) ?? 0;
        if (line > 0) tab._cm6.revealLine(line, true, pos?.column ?? 1);
        return;
    }
    if (tab._mode === "source") {
        let line = ref.line ?? 0;
        if (!line && ref.anchor) line = headingLineOfAnchor(text, ref.anchor) ?? 0;
        if (line > 0 && tab._editor) {
            // 刚 createEditor 时视图还没布局完,50ms 的单次 reveal 会静默丢失(实测),
            // 这里做两次兜底(幂等,重复 reveal 无副作用)
            const column = pos?.column ?? 1;
            const doReveal = (focus: boolean) => {
                const ed = tab._editor;
                if (!ed) return;
                ed.revealLineInCenter(line);
                ed.setPosition({lineNumber: line, column});
                if (focus) {
                    ed.focus();
                    flashEditorLine(ed, line);
                }
            };
            setTimeout(() => doReveal(true), 300);
            setTimeout(() => doReveal(false), 1100);
        }
        return;
    }
    // 渲染态可能还没渲染完(Vditor 异步),给几拍;
    // 纯行号链接等行号槽就绪再跳(块映射在槽里),锚点/混合则直接走标题匹配
    const tryAt = (left: number) => {
        if (ref.line && !ref.anchor && !tab._gutterHandle) {
            if (left > 0) {
                setTimeout(() => tryAt(left - 1), 150);
                return;
            }
        }
        const el = ref.anchor ? findHeadingByAnchor(tab._contentEl, ref.anchor) : null;
        if (el || left <= 0 || (ref.line && tab._gutterHandle)) {
            applyRefToVditor(tab, ref);
            return;
        }
        setTimeout(() => tryAt(left - 1), 150);
    };
    tryAt(8);
}

/**
 * 阅读态页面属性:lute 把 YAML frontmatter 渲染成
 * `<pre class="vditor-yml-front-matter"><code class="language-yaml">…</code></pre>`,
 * 这里换成与 CM6 live 同款的属性面板(共用 createPropertiesElement)。
 * 必须在 restyleReadingCodeBlocks 之前跑,否则这个 pre>code 会被当普通代码块着色。
 * 幂等:pre 被替换后再调用直接返回(after 回调与兜底定时器都会触发)。
 */
function restyleReadingProperties(host: HTMLElement): void {
    const pre = host.querySelector("pre.vditor-yml-front-matter");
    if (!pre) return;
    const text = pre.querySelector("code")?.textContent ?? "";
    pre.replaceWith(createPropertiesElement(text.split(/\r?\n/)));
}

// 阅读态(cm6 引擎)代码块高亮对齐:Vditor.preview 默认走 hljs,与 Monaco 代码文件
// 渲染不是一套 —— 预览完成后把 hljs 产物替换成 monaco.editor.colorize 的同主题 HTML。
// 语言不支持的块保留 hljs;幂等(处理后打 data 标记,after 回调与兑底定时器重复触发跳过)。
// 明暗切换由主题观察器清标记后重跑本函数(colorize 缓存键含主题签名,自动换配色)。
async function restyleReadingCodeBlocks(host: HTMLElement): Promise<void> {
    // 等 hljs 着色完成(一次性等任意块出现 hljs 类;hljs 懒加载通常几百 ms,3 秒兑底);
    // 若在我们的替换之后才跑会把着色打回去,这个等待 + dataset.highlighted 标记双保险
    for (let i = 0; i < 12; i++) {
        if (host.querySelector("pre > code.hljs")) break;
        await new Promise(r => setTimeout(r, 250));
    }
    const codes = Array.from(host.querySelectorAll<HTMLElement>("pre > code"));
    for (const code of codes) {
        if (code.dataset.syfeTm === "1") continue;
        const m = (code.className || "").match(/language-([\w+#.-]+)/);
        const text = code.textContent ?? "";
        if (!text) continue;
        try {
            const html = await colorizeCached(m ? m[1] : "", text);
            code.dataset.syfeTm = "1";
            code.dataset.highlighted = "yes";   // hljs v11 见此标记跳过,防晚到重写
            code.classList.add("syfe-tm-code");
            code.innerHTML = html;
            // 背景与默认文字色对齐代码卡片(hljs 主题自带配色与 TextMate 色板不搭);
            // 彩色 token 由内联 style 覆盖,无色 token 走 inherit 与正文一致
            const bg = "var(--b3-theme-surface)";
            code.style.backgroundColor = bg;
            code.style.color = "inherit";
            code.style.fontFamily = "var(--b3-font-family-code, monospace)";
            code.style.fontSize = "13px";
            code.style.lineHeight = "1.6";
            code.style.fontVariantLigatures = "none";
            code.style.tabSize = "4";
            // 不折行(lgp 同款 Logseq parity):长行横向滚;滚动容器是 PRE
            // (code 是行内元素,overflow 不生效),条带常驻与代码卡片编辑态等高
            code.style.whiteSpace = "pre";
            if (code.parentElement && code.parentElement.tagName === "PRE") {
                code.parentElement.style.backgroundColor = bg;
                code.parentElement.style.overflowX = "scroll";
                code.parentElement.style.overflowY = "hidden";
            }
        } catch {
            // 单块失败保留 hljs 原样
        }
    }
}

// 打开 Markdown Tab(同文件去重,聚焦已有 Tab;mode 指定初始模式)
export function openMarkdownTab(plugin: IPluginForMarkdownTab, rawPath: string, mode?: MarkdownMode, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean; forceSameTab?: boolean }): void {
    // 统一正斜杠:入口(资源管理器/挂载配置/接管/反链)可能带反斜杠。不归一会
    // 同一文件两种 key 并存 —— Monaco URI 相同(Map key 不同)→ createModel 抛
    // "Cannot add model because it already exists",且页签复用检查也失效(实测)
    const path = (rawPath || "").replace(/\\/g, "/");
    // .sy 是思源原生文档(JSON 块树)：不进入本插件的 Markdown 编辑器，
    // 原生文档交给思源编辑器打开；插件内需要编辑请使用 .md 文件。
    if (isSyFilePath(path)) {
        openNativeSiyuanForSyPath(plugin as any, path);
        return;
    }
    rememberCurrentViewPath(path);
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    const matches = findReusableTabs(opened, path, opts);
    if (matches.length) {
        // 分栏请求时优先聚焦「活动分屏之外」的已有页签(文档与文件已同屏,不堆页签);
        // 全在活动分屏(聚焦会盖住文档)且要求分栏 → 落到 openTab 新开分栏
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const inst = (elsewhere || matches[0]) as any;
            const tab = inst?.parent;
            if (tab?.headElement) {
                (tab.headElement as HTMLElement).click();
            }
            if (!opts?.preview) promotePreviewTab(tab);
            // 文件在思源之外被改过(外部编辑器/git/脚本)时同步一次;有未保存修改
            // 时不动(避免冲掉用户正在编辑的内容)。曾以空模型打开(文件当时不
            // 存在、后来在外部创建)的场景也靠这里拿到内容。
            void syncExternalChange(path);
            // 链接里带了位置(标题锚点 / 行号)时,复用的页签也要跟着定位。
            // 页签还在初始化(_mode 未定 / Vditor 未渲染)时**不能**把位置消费掉 ——
            // 那会让位置凭空消失;留在队列里,由它自己的 after 回调消费。
            const ref = peekPendingRef(path);
            if (ref && inst?._mode) {
                const wanted = normalizeFileRefViewMode(ref.viewmode);
                const wantedMode = wanted === "preview" ? "reading" : wanted;
                if (wantedMode && inst._mode !== wantedMode && typeof inst._applyRuleMode === "function") {
                    // 视图模式不同:切到目标模式,待消费位置留给新引擎初始化时应用
                    inst._applyRuleMode(wantedMode, "rule");
                    return;
                }
                if (typeof inst?._applyFileRef === "function") {
                    consumePendingRef(path);
                    try {
                        inst._applyFileRef(ref);
                    } catch {
                        // 定位失败不影响聚焦
                    }
                }
            }
            return;
        }
    }
    // 新开分栏:openNewTab 绕过思源 openFile 的复用分支(allModels.custom /
    // getUnInitTab 都无视 position),position 才能走到 wnd.split,见 tabs/split-open.ts
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + MARKDOWN_TAB_TYPE,
            icon: "iconMarkdown",
            title: basename(path),
            data: {path, mode, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: shouldOpenNewTab(plugin, opts),
    } as any);
}

// 把 Markdown 片段插入「当前可见」的 Markdown 页签光标处,不抢焦点。
// 分屏看视频按 Shift+K 打时间戳的主力入口;live/source 可插,reading 只读跳过,
// 全部失败(没有可见的可编辑笔记页签)返回 false,由调用方兜底(如复制到剪贴板)。
export function insertMarkdownIntoVisibleTab(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
    md: string,
    opts?: {before?: boolean},
): boolean {
    const TPL_CURSOR_MARKER = "\uE000SYFE_CURSOR\uE000";
    // 支持多个 tp.file.cursor() 标记：正文移除全部标记，同时记录每个标记在正文里的偏移
    const parts = md.split(TPL_CURSOR_MARKER);
    const cleanMd = parts.join("");
    const cursorOffsets: number[] = [];
    if (parts.length > 1) {
        let acc = 0;
        for (let i = 0; i < parts.length - 1; i++) {
            acc += parts[i].length;
            cursorOffsets.push(acc);
        }
    }
    const cursorOffset = cursorOffsets.length ? cursorOffsets[0] : undefined;
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            const ok = cursorOffset === undefined
                ? inst._insertMarkdown?.(cleanMd, undefined, undefined, opts?.before === true)
                : inst._insertMarkdown?.(cleanMd, cursorOffset, cursorOffsets, opts?.before === true);
            if (ok) return true;
        } catch {
            // 单个页签插入失败,继续尝试下一个可见页签
        }
    }
    return false;
}

/**
 * 插入 Markdown 到当前可见且可编辑的 Markdown 页签，并返回实际写入的页签实例与路径。
 * 与 insertMarkdownIntoVisibleTab 不同：跳过阅读模式页签，且把目标页签返回给调用方，
 * 供需要记录「写入了哪篇笔记」或精确保存该页签的调用方使用（如音频转写插入笔记）。
 */
export function insertMarkdownIntoVisibleEditableTab(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
    md: string,
    opts?: {before?: boolean},
): {path: string; tab: MarkdownTabInstance} | null {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        if (inst._mode === "reading") continue;
        try {
            const ok = inst._insertMarkdown?.(md, undefined, undefined, opts?.before === true);
            if (ok) return {path: inst.data?.path || inst._path || "", tab: inst};
        } catch {
            // 单个页签插入失败,继续尝试下一个可见页签
        }
    }
    return null;
}

/**
 * 把本次录制写入的 %%REC_<start>_<offset>%% 占位符回填成媒体时间链接。
 * 已打开的页签走编辑器整篇替换并保存；未打开/只读页签回退读写文件。
 */
export async function replaceRecordingPlaceholdersInMarkdown(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
    startMarker: number,
    resolver: (offsetMs: number) => string,
    notePaths: string[],
): Promise<{notes: number; placeholders: number}> {
    const targets = new Set((notePaths || []).filter((p): p is string => typeof p === "string" && !!p));
    if (!targets.size) return {notes: 0, placeholders: 0};
    let notes = 0;
    let placeholders = 0;
    const handled = new Set<string>();
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const p = inst?.data?.path || inst?._path || "";
        if (!p || !targets.has(p)) continue;
        handled.add(p);
        let text = "";
        try {
            text = inst._cm6?.getValue()
                ?? inst._structured?.getValue()
                ?? inst._model?.getValue()
                ?? inst._vditor?.getValue?.()
                ?? "";
        } catch {
            text = "";
        }
        if (!text) {
            try {
                text = await readTextFile(p);
            } catch {
                continue;
            }
        }
        const result = replaceRecordingPlaceholders(text, startMarker, resolver);
        if (!result.replaced) continue;
        let updated = false;
        if (inst._mode !== "reading") {
            try {
                updated = !!inst._replaceMarkdown?.(result.text);
            } catch {
                updated = false;
            }
        }
        if (updated) {
            const saved = await saveMarkdownTabInstance(inst);
            if (!saved) {
                try {
                    await writeFile(p, result.text);
                } catch {
                    // 编辑器内已是回填后的文本，落盘失败留给后续保存
                }
            }
        } else {
            try {
                await writeFile(p, result.text);
                updated = true;
            } catch {
                updated = false;
            }
        }
        if (updated) {
            notes++;
            placeholders += result.replaced;
        }
    }
    for (const p of targets) {
        if (handled.has(p)) continue;
        try {
            const text = await readTextFile(p);
            const result = replaceRecordingPlaceholders(text, startMarker, resolver);
            if (!result.replaced) continue;
            await writeFile(p, result.text);
            notes++;
            placeholders += result.replaced;
        } catch {
            // 单篇读取/写入失败不影响其他笔记
        }
    }
    return {notes, placeholders};
}

/**
 * PDF++ 自动粘贴：优先插入当前可见的可编辑 Markdown 页签；
 * 当前只看得到 PDF 时回退到最近一次点击/聚焦过的 Markdown 页签。
 */
export function insertMarkdownIntoLastActiveOrVisibleTab(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
    md: string,
): {path: string; tab: MarkdownTabInstance; source: "visible" | "last"} | null {
    // 优先最近一次交互过的 Markdown 页签：分屏时右侧也可能有可见笔记，但用户意图是刚离开的那篇
    const inst = lastActiveMarkdownTab;
    if (inst?.element?.isConnected && inst._mode !== "reading") {
        try {
            if (inst._insertMarkdown?.(md)) {
                return {path: inst.data?.path || inst._path || "", tab: inst, source: "last"};
            }
        } catch {
            // 最近页签不可写时回退到当前可见的可编辑页签
        }
    }
    const visible = insertMarkdownIntoVisibleEditableTab(plugin, md);
    if (visible) return {...visible, source: "visible"};
    return null;
}

/** PDF++ 自动聚焦：把键盘焦点移回最近一次点击/聚焦过的 Markdown 页签。 */
export function focusLastActiveMarkdownTab(): boolean {
    const inst = lastActiveMarkdownTab;
    if (!inst?.element?.isConnected) return false;
    try {
        // 目标笔记在后台页签时先激活它的页签头，浏览器不允许聚焦 display:none 的元素
        if (!inst.element.offsetParent) {
            inst.parent?.headElement?.click?.();
        }
        const hasFocus = () => inst.element === document.activeElement || inst.element.contains(document.activeElement);
        if (inst._mode !== "reading") {
            const cm = inst._cm6 as any;
            if (cm && typeof cm.focus === "function") {
                cm.focus();
                if (hasFocus()) return true;
            }
            if (inst._editor && typeof inst._editor.focus === "function") {
                inst._editor.focus();
                if (hasFocus()) return true;
            }
            const input = inst.element.querySelector("textarea, .cm-content, [contenteditable='true']") as HTMLElement | null;
            if (input) {
                input.focus();
                if (hasFocus()) return true;
            }
        }
        // 阅读态/无编辑器焦点时让整页容器可聚焦，至少把键盘焦点落到目标页签
        if (!inst.element.hasAttribute("tabindex")) {
            inst.element.tabIndex = -1;
        }
        inst.element.focus();
        return hasFocus();
    } catch {
        return false;
    }
}

/** 保存指定的 Markdown 页签实例（不依赖「第一个可见页签」的遍历顺序）。 */
export async function saveMarkdownTabInstance(inst: any): Promise<boolean> {
    try {
        if (typeof inst?.save === "function") {
            await inst.save(true);
            return true;
        }
    } catch {
        // 落盘失败时保留编辑器内插入结果
    }
    return false;
}

/** 让当前可见的 Markdown 页签立即保存脏内容（外部插入模板/片段后落盘用）。 */
export async function saveVisibleMarkdownTab(plugin: {getOpenedTab(): { [key: string]: any[] }}): Promise<boolean> {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            if (typeof inst.save === "function") {
                await inst.save(true);
                return true;
            }
        } catch {
            // 单个页签保存失败，继续尝试下一个可见页签
        }
    }
    return false;
}

/** 在当前可见 Markdown 页签的模板光标位之间循环跳转（Templater jump-to-next-cursor-location）。 */
export function jumpToNextTemplateCursor(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): boolean {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            if (inst._jumpTemplateCursor?.()) return true;
        } catch {
            // 当前页签不支持时继续尝试下一个可见页签
        }
    }
    return false;
}

// 当前可见且可编辑的 Markdown 页签的路径与正文（跳过阅读模式）。
// 音频清理后替换/插入嵌入时用：保证后续能整篇回写并保存。
export function getVisibleEditableMarkdownContent(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): {path: string; text: string; tab: any} | null {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        if (inst._mode === "reading") continue;
        const text = inst._cm6?.getValue()
            ?? inst._structured?.getValue()
            ?? inst._model?.getValue()
            ?? "";
        return {path: inst.data?.path || inst._path || "", text, tab: inst};
    }
    return null;
}

// 当前可见且可编辑的 Markdown 页签的路径、正文与选区偏移（笔记内转写行拆分/合并用）。
export function getVisibleEditableMarkdownSelection(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): {path: string; text: string; start: number; end: number; tab: any} | null {
    const info = getVisibleEditableMarkdownContent(plugin);
    if (!info) return null;
    const {tab, text} = info;
    try {
        const range = tab?._cm6?.getSelectionRange?.();
        if (range && Number.isFinite(Number(range.from)) && Number.isFinite(Number(range.to))) {
            const start = Math.max(0, Math.min(text.length, Number(range.from)));
            const end = Math.max(start, Math.min(text.length, Number(range.to)));
            return {path: info.path, text, start, end, tab};
        }
        const selected = tab?._cm6?.getSelection?.() ?? tab?._structured?.selectionMarkdown?.() ?? "";
        if (selected) {
            const idx = text.indexOf(selected);
            if (idx >= 0) return {path: info.path, text, start: idx, end: idx + selected.length, tab};
        }
    } catch {
        // 无选区能力时按空选区返回
    }
    return {path: info.path, text, start: 0, end: 0, tab};
}

// 当前可见 Markdown 页签的路径与正文(文档要点/清洗等只读工具用)。
export function getVisibleMarkdownContent(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): {path: string; text: string; tab: any} | null {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        const text = inst._cm6?.getValue()
            ?? inst._structured?.getValue()
            ?? inst._model?.getValue()
            ?? "";
        return {path: inst.data?.path || inst._path || "", text, tab: inst};
    }
    return null;
}

// 当前可见 Markdown 页签里选中的文本（QuickAdd 选区捕获 / Templater tp.file.selection）。
// 当前可见 Markdown 页签的光标行号（0-based；Draw.io 代码块/嵌入转换命令用）。
export function getVisibleMarkdownCursorLine(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): number | null {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            if (typeof inst._cm6?.currentLine === "function") {
                const line = Number(inst._cm6.currentLine());
                if (Number.isFinite(line) && line > 0) return Math.max(0, Math.floor(line) - 1);
            }
            const pos = inst._editor?.getPosition?.();
            if (pos && Number.isFinite(Number(pos.lineNumber))) {
                return Math.max(0, Number(pos.lineNumber) - 1);
            }
        } catch {
            // 单个页签取光标失败，继续尝试下一个
        }
    }
    return null;
}

export function getVisibleMarkdownSelection(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): string {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            const cmSel = inst._cm6?.getSelection?.();
            if (typeof cmSel === "string") return cmSel;
            const structuredSel = inst._structured?.selectionMarkdown?.();
            if (typeof structuredSel === "string") return structuredSel;
        } catch {
            // 单个页签取选区失败，继续尝试下一个
        }
    }
    return "";
}

// 整篇替换当前可见 Markdown 页签正文；阅读态/结构化编辑面不支持时返回 false。
export function replaceVisibleMarkdown(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
    md: string,
): boolean {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            if (inst._replaceMarkdown?.(md)) return true;
        } catch {
            // 继续尝试下一个可见页签
        }
    }
    return false;
}

// 文档清洗前确保当前可见 Markdown 处于源码模式(源码模式才有整篇替换能力)。
export function ensureVisibleMarkdownSource(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
): {path: string; text: string; tab: any} | null {
    const info = getVisibleMarkdownContent(plugin);
    if (!info) return null;
    const tab = info.tab;
    if (tab?._mode === "source" && tab?._editor) return info;
    const btn = tab?.element?.querySelector?.('.syfe-md__modebtn[data-mode="source"]') as HTMLElement | null;
    btn?.click();
    return getVisibleMarkdownContent(plugin);
}

// 在当前可见 Markdown 页签里跳到指定行(源码/CM6/实时预览都尽量支持)。
export function revealVisibleMarkdownLine(
    plugin: {getOpenedTab(): { [key: string]: any[] }},
    line: number,
): boolean {
    const opened = plugin.getOpenedTab()[MARKDOWN_TAB_TYPE] || [];
    const target = Math.max(1, Number(line) || 1);
    for (const inst of opened as MarkdownTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            if (inst._cm6) {
                inst._cm6.revealLine(target, true);
                return true;
            }
            if (inst._structured) {
                inst._structured.revealLine(target);
                return true;
            }
            if (inst._editor) {
                inst._editor.revealLineInCenter(target);
                inst._editor.setPosition({lineNumber: target, column: 1});
                inst._editor.focus();
                return true;
            }
        } catch {
            // 当前引擎不支持跳行时继续尝试下一个可见页签
        }
    }
    return false;
}

// 创建 addTab 配置(捕获 plugin 闭包)
export function createMarkdownTabConfig(plugin: IPluginForMarkdownTab) {
    return {
        type: MARKDOWN_TAB_TYPE,
        init(this: MarkdownTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定文件路径</div>`;
                return;
            }
            this._path = path;
            this._plugin = plugin;
            // 记住最近交互过的 Markdown 页签，供 PDF++ 自动聚焦/自动粘贴定位目标笔记
            const rememberActive = () => { lastActiveMarkdownTab = this; };
            this.element.addEventListener("pointerdown", rememberActive, {capture: true, passive: true});
            this.element.addEventListener("focusin", rememberActive, true);
            // 版本快照(定时/关闭页签)读取活动编辑面内容，避免 live 模式下 CM6 未同步到 model
            setLiveContentProvider(path, () => {
                if (this._mode === "live") {
                    if (this._cm6) return this._cm6.getValue();
                    if (this._structured) return this._structured.getValue();
                    if (this._vditor) return getVditorValue(this);
                }
                return this._model?.getValue() ?? "";
            });
            if (this.data?.preview) beginPreviewTab(this, path);
            // 定位用:虚拟文档树面板的「定位」按钮靠该属性识别当前打开的文件
            this.element.dataset.syfePath = path;
            // 兼容旧值:旧版"所见即所得"(wysiwyg)已并入"实时预览"(live)
            // 打开视图规则(current-view)优先于全局默认,但显式 mode(如搜索跳转)最高
            const explicitMode = this.data?.mode as string | undefined;
            const fallbackMode = (plugin.config.globalReadingMode === true
                ? "reading"
                : (plugin.config.markdownDefaultMode || "live")) as CurrentViewMode;
            const ruleMode = explicitMode ? undefined : resolveCurrentViewOpenMode(plugin, path, "", {
                defaultMode: fallbackMode === "source" || fallbackMode === "reading" ? fallbackMode : "live",
                currentElement: this.element,
            });
            const rawMode = (explicitMode ||
                ruleMode ||
                fallbackMode) as string;
            this._mode = (rawMode === "wysiwyg" ? "live" : rawMode) as MarkdownMode;
            this.element.classList.add("syfe-md-tab", "fn__flex-column");

            this.element.innerHTML = `
                <div class="syfe-md">
                    <div class="syfe-md__bar">
                        <span class="syfe-md__dirty" style="display:none;">●</span>
                        <span class="syfe-md__collab" style="display:none;"></span>
                        <span class="syfe-md__path syfe-md__crumbs syfe-crumbs-scroll" data-path="${escapeHTML(path)}">${renderPathSegments(path)}</span>
                        <span class="fn__flex-1"></span>
                        <span class="syfe-md__customactions" style="display:none;"></span>
                        <button class="b3-button b3-button--small b3-button--outline syfe-md__findbtn" title="在文档内查找(Ctrl+F)">
                            <svg class="syfe-md__findicon"><use xlink:href="#iconSearch"></use></svg>
                        </button>
                        <button class="b3-button b3-button--small syfe-md__modebtn" data-mode="live">实时预览</button>
                        <button class="b3-button b3-button--small syfe-md__modebtn" data-mode="source">源码</button>
                        <button class="b3-button b3-button--small syfe-md__modebtn" data-mode="reading">阅读</button>
                        <button class="b3-button b3-button--small b3-button--outline syfe-md__verbtn" title="历史版本(每次保存自动保留修改前内容)">历史版本</button>
                        <button class="b3-button b3-button--small b3-button--outline syfe-md__kanbanbtn" title="以 Kanban 看板打开当前笔记（自动识别/写入 kanban-plugin 头）">看板</button>
                        <button class="b3-button b3-button--small b3-button--outline syfe-md__save">保存</button>
                        <button class="b3-button b3-button--small b3-button--outline syfe-md__morebtn" title="更多操作(与文件树右键菜单一致)">
                            <svg class="syfe-md__findicon"><use xlink:href="#iconMore"></use></svg>
                        </button>
                    </div>
                    <div class="syfe-md__hcrumbs syfe-crumbs-scroll" style="display:none;"></div>
                    <div class="syfe-md__find" style="display:none;">
                        <input class="b3-text-field syfe-md__findinput" placeholder="查找内容" />
                        <span class="syfe-md__findcount">0/0</span>
                        <button class="b3-button b3-button--small syfe-md__findcase" title="区分大小写">Aa</button>
                        <button class="b3-button b3-button--small syfe-md__findprev" title="上一个(Shift+Enter)">↑</button>
                        <button class="b3-button b3-button--small syfe-md__findnext" title="下一个(Enter)">↓</button>
                        <button class="b3-button b3-button--small syfe-md__findclose" title="关闭(Esc)">✕</button>
                    </div>
                    <div class="syfe-md__backlink"></div>
                    <div class="syfe-md__content fn__flex-1"></div>
                </div>`;

            this._contentEl = this.element.querySelector(".syfe-md__content") as HTMLElement;
            this._dirtyDot = this.element.querySelector(".syfe-md__dirty") as HTMLElement;
            const self = this;
            // 页头按钮:把配置里 place=header 的自定义命令渲染到页签工具栏,
            // 配置弹窗保存后广播 syfe:custom-menu-changed 即时重绘(无需重开页签)。
            const renderCustomHeaderActions = () => {
                const host = self.element.querySelector<HTMLElement>(".syfe-md__customactions");
                if (!host) return;
                const entries = buildCustomCommandEntries("header");
                host.innerHTML = "";
                host.style.display = entries.length ? "" : "none";
                for (const entry of entries) {
                    const btn = document.createElement("button");
                    btn.className = "b3-button b3-button--small b3-button--outline syfe-md__customaction";
                    btn.dataset.command = entry.command;
                    btn.title = entry.label;
                    btn.setAttribute("aria-label", entry.label);
                    if (entry.color) btn.style.color = entry.color;
                    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                    svg.setAttribute("class", "syfe-md__findicon");
                    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
                    use.setAttribute("xlink:href", `#${entry.icon}`);
                    svg.appendChild(use);
                    btn.appendChild(svg);
                    btn.addEventListener("click", (e: MouseEvent) => {
                        e.preventDefault();
                        e.stopPropagation();
                        entry.run();
                    });
                    host.appendChild(btn);
                }
            };
            renderCustomHeaderActions();
            this._customMenuChanged = renderCustomHeaderActions;
            window.addEventListener("syfe:custom-menu-changed", this._customMenuChanged);
            // 页签头图标 → 虚拟文件树同款(重试版:新建与会话恢复的页签都覆盖)
            applyFileTabHeadIconWhenReady(self, path, "iconMarkdown");

            // 标题面包屑:显示光标所在位置的 H1 › H2 › … 路径,点某项就地滚动定位。
            // 语义对齐 siyuan-breadcrumb(页内定位、不跳走、不进入聚焦);
            // 对纯 markdown 文件而言"标题"就是天然的层级路径。
            // 两种渲染引擎共用一套:Vditor 走 DOM 推导,Monaco 走文本推导。
            this._hcrumbsHandle = enableHeadingCrumbs({
                bar: this.element.querySelector(".syfe-md__hcrumbs") as HTMLElement,
                contentEl: () => self._contentEl ?? null,
                caretNode: () => {
                    const sel = window.getSelection();
                    return sel && sel.anchorNode ? sel.anchorNode : null;
                },
                // 源码语义 = Monaco 源码态 或 CM6 编辑面(都是文本推导,行号可跳)
                isSource: () => self._mode === "source" || !!(self._mode === "live" && self._cm6),
                sourceText: () => self._cm6?.getValue() ?? self._model?.getValue() ?? "",
                sourceLine: () => self._cm6
                    ? self._cm6.currentLine()
                    : (self._editor?.getPosition()?.lineNumber ?? 1),
                jump: (crumb) => {
                    if (crumb.element) {
                        // 顺序不能反:先把光标放进标题(面包屑路径随之延伸到这一级),
                        // 再手动滚 —— scrollIntoView 的 smooth 动画会被 Vditor 的
                        // 选区滚动同步抢回去(实测目标又被顶回视口外)
                        try {
                            const sel = window.getSelection();
                            if (sel) {
                                const r = document.createRange();
                                r.selectNodeContents(crumb.element);
                                r.collapse(false);
                                sel.removeAllRanges();
                                sel.addRange(r);
                            }
                        } catch {
                            // 选区失败不影响定位本身
                        }
                        scrollToTopOf(crumb.element);
                        flashHeading(crumb.element);
                    } else if (crumb.line) {
                        if (self._cm6) {
                            self._cm6.revealLine(crumb.line, true);
                        } else if (self._editor) {
                            self._editor.revealLineNearTop(crumb.line);
                            self._editor.setPosition({lineNumber: crumb.line, column: 1});
                            self._editor.focus();
                        }
                    }
                },
                // 点文档根图标:回到文档顶部,光标也放回去(面包屑随之回到根)
                // 右键面包屑:复制「能定位到这里」的 Markdown 链接
                // 源码态用行号(?line=),渲染态用标题锚点(#slug)
                copyLink: (crumb: HeadingCrumb | null) => {
                    const p = self._path ?? path;
                    if (!crumb) {
                        copyLinkMd(buildFileRefMd({path: p}), "文件链接已复制,可粘贴到思源文档");
                        return;
                    }
                    // 源码语义(Monaco 源码态 / CM6 编辑面)用行号(?line=),渲染态用标题锚点(#slug)
                    const ref: FileRef = ((self._mode === "source" || (self._mode === "live" && self._cm6)) && crumb.line)
                        ? {path: p, line: crumb.line, label: crumb.text}
                        : {path: p, anchor: slugifyHeading(crumb.text), label: crumb.text};
                    copyLinkMd(buildFileRefMd(ref), "标题链接已复制,粘贴到思源文档点击可定位");
                },
                getRelatedPages: (limit) => {
                    const p = self._path ?? path;
                    const text = self._cm6?.getValue()
                        ?? (self._vditor ? getVditorValue(self) : (self._model?.getValue() ?? ""));
                    return findRelatedPagesByTags(p, text || "", limit);
                },
                openPath: (target) => {
                    if (target) openMarkdownTab(plugin, target);
                },
                jumpDocStart: () => {
                    const content = self._contentEl;
                    if (!content) return;
                    if (self._cm6) {
                        self._cm6.revealLine(1, true);
                        return;
                    }
                    if (self._mode === "source" && self._editor) {
                        self._editor.revealLineNearTop(1);
                        self._editor.setPosition({lineNumber: 1, column: 1});
                        self._editor.focus();
                        return;
                    }
                    // 滚动容器在 content 内部:ir 模式是 div.vditor-reset(wysiwyg/sv 是 pre.vditor-reset)。
                    // 注意 pre.vditor-reset 与 div.vditor-reset 并存,pre 那个高度为 0 不可滚,
                    // 所以候选里挑第一个真正可滚动的,而不是第一个匹配的。
                    // 滚动容器是 content 内的 .vditor-reset(ir/sv 模式),但它与另一个同名的
                    // 空元素(pre/div 不定,高度 0)并存,且哪个可滚会随渲染时机变化,
                    // 所以枚举全部 .vditor-reset,挑第一个真正可滚动的。
                    const resets = Array.from(content.querySelectorAll(".vditor-reset")) as HTMLElement[];
                    const sc = resets.find(el => el.scrollHeight > el.clientHeight + 1) ??
                        scrollParentOf((content.querySelector("h1,h2,h3,h4,h5,h6,p,div") as HTMLElement) || content);
                    if (sc) {
                        sc.scrollTop = 0;
                    } else {
                        // 兜底:content 自身或其可滚祖先也一并归零
                        content.scrollTop = 0;
                        const outer = scrollParentOf(content);
                        if (outer) outer.scrollTop = 0;
                    }
                    const first = content.querySelector("h1,h2,h3,h4,h5,h6") || content;
                    try {
                        const sel = window.getSelection();
                        if (sel) {
                            const r = document.createRange();
                            r.setStart(first, 0);
                            r.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(r);
                        }
                    } catch {
                        // 选区失败不影响回到顶部本身
                    }
                },
            });

            // 顶栏面包屑(与编辑器 Tab 同款):点某段路径列出同级文件/文件夹,
            // 点文件直接切换打开。之前这里是纯文本路径,看起来像面包屑但点不动。
            const crumbEl = this.element.querySelector(".syfe-md__path") as HTMLElement;
            enableCrumbScroll(crumbEl);
            const crumbClick = (e: MouseEvent) => {
                const seg = (e.target as HTMLElement).closest(".syfe-editor__seg") as HTMLElement | null;
                if (!seg) return;
                const dir = seg.dataset.dir;
                if (!dir) return;
                void showPathSwitchMenu((p) => openFileTab(plugin, p), dir, seg, path);
            };
            crumbEl.addEventListener("click", crumbClick);

            // 顶栏最右侧「更多」:弹出与文件树右键一致的完整文件菜单,
            // 对齐原生思源面包屑的「更多」按钮 —— 不用回树里也能重命名/复制链接等
            const moreBtn = this.element.querySelector(".syfe-md__morebtn") as HTMLElement;
            const fileTreeActions = buildFileTreeActions(plugin as any);
            moreBtn.addEventListener("click", (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                const rootEl = findTreeRootEl(path);
                showFileTreeMenu(e, path, false, rootEl, rootEl?.dataset.path || "", fileTreeActions);
            });

            // 反向链接面板(默认收起,展开时懒扫描;设置可隐藏)
            attachBacklinkPanel(this, plugin, path);
            this._resyncBacklinkPanel = () => {
                const host = self.element.querySelector(".syfe-md__backlink") as HTMLElement | null;
                if (!host) return;
                const hidden = plugin.config?.backlinkPanelHidden === true;
                if (hidden && self._backlink) {
                    self._backlink.dispose();
                    self._backlink = undefined;
                    host.innerHTML = "";
                    self._backlinkItems = undefined;
                    self._gutterHandle?.setBacklinkMarkers({lineLinks: new Map(), anchorLinks: new Map()});
                } else if (!hidden && !self._backlink) {
                    attachBacklinkPanel(self, plugin, path);
                }
            };

            // 图片本地化渲染:缓存 + DOM 观察器(捕获 Vditor 每次重渲染插入的 img)
            // 注意:观察器在 Vditor 初始渲染完成后才启动(enterWysiwyg 的 after 回调),
            // 初始渲染期间替换节点会破坏 Vditor 分块粘贴的选区(addRange 报错)
            this._blobUrlCache = new Map();
            this._blobUrlReverse = new Map();
            this._imgObserver = new MutationObserver(() => {
                // 防抖:用户粘贴大块内容时 Vditor 分块渲染,等 DOM 稳定后再处理
                if (self._imgDebounce) window.clearTimeout(self._imgDebounce);
                self._imgDebounce = window.setTimeout(() => {
                    processImages(self);
                    processWikilinks(self);
                }, 150);
            });

            const updateDirtyUI = (dirty: boolean) => {
                if (self._dirtyDot) self._dirtyDot.style.display = dirty ? "" : "none";
                const title = (dirty ? "● " : "") + basename(path);
                try {
                    self.parent?.updateTitle?.(title);
                } catch {
                    // 忽略
                }
                // 自动保存统一由 pending-save-queue 按 markDirty(path,true) 的逐路径事件排程,
                // 这里只负责脏点/标题显示;不再为单个 Markdown 页签维护计时器
            };

            // 当前 Markdown 编辑器引擎(每次进入模式时**现读**,设置改完点模式按钮即生效)
            const mdEditorKind = (): "vditor" | "cm6" | "structured" =>
                plugin.config.markdownEditor === "cm6" ? "cm6"
                    : plugin.config.markdownEditor === "structured" ? "structured"
                    : "vditor";

            // 阅读态引擎独立配置(不再跟随 live 的 markdownEditor):
            // cm6 = CM6 只读富渲染(禁止点击进入编辑);vditor = Vditor wysiwyg disabled
            // 含 Excalidraw 嵌入时结构化内核暂时没有对应 NodeView，阅读态自动改用
            // Vditor（静态只读，嵌入卡由 processExcalidrawEmbeds 注入），避免设置
            // 默认 structured 的用户完全看不到绘图。
            const hasExcalidrawEmbeds = (): boolean =>
                plugin.config.excalidrawEmbeds !== false
                && /!\[\[[^\]]*\.excalidraw(?:\.md|\.json)?[^\]]*\]\]/i.test(self._model?.getValue() || "");
            const mdReadingKind = (): "vditor" | "cm6" | "structured" => {
                const configured = plugin.config.markdownReadingEngine;
                if (configured === "cm6") return "cm6";
                if (configured === "structured") return hasExcalidrawEmbeds() ? "vditor" : "structured";
                return "vditor";
            };

            // CM6 两个面(live 编辑 / reading 只读)共用的图片地址解析
            const resolveCmImageSrc = async (src: string): Promise<string | null> => {
                const resolved = resolveAssetSrc(self._path!, src);
                if (resolved === null) {
                    return /^(https?:|data:|blob:|file:)/i.test(src) ? src : null;
                }
                return loadBlobUrl(self, resolved, src);
            };

            // 把 live 态当前编辑面(Vditor 走 lute 序列化 + blob 还原;CM6 直取文档)同步回 model
            const syncLiveToModel = (): void => {
                if (self._mode !== "live" || !self._model) return;
                flushActiveBlock();   // 编辑态代码块的最新内容先同步回 cm6 文档
                if (self._cm6) {
                    self._model.setValue(self._cm6.getValue());
                } else if (self._structured) {
                    self._model.setValue(self._structured.getValue());
                } else if (self._vditor) {
                    self._model.setValue(getVditorValue(self));
                }
            };

            // 结构化内核行号映射:叶子块(列表项/段落/公式)逐个对应一个行号,
            // 行首下标按 raw 行数累加(空行计入偏移但不产生行号),与源码行对齐。
            const structuredGutter = (): {doms: HTMLElement[]; starts: number[]} => {
                const doms: HTMLElement[] = [];
                const starts: number[] = [];
                let acc = 0;
                const v = self._structured?.view;
                if (v) v.state.doc.descendants((n: any, pos: number) => {
                    if (n.type.name === "leaf" || n.type.name === "math") {
                        const raw = n.attrs.raw || "";
                        const lines = Math.max((raw.match(/\n/g) || []).length, 1);
                        if (n.attrs.kind !== "blank") {
                            const d = v.nodeDOM(pos) as HTMLElement | null;
                            if (d) { doms.push(d); starts.push(acc); }
                        }
                        acc += lines;
                    }
                    return true;
                });
                return {doms, starts};
            };

            // 渲染态行号槽安装(Vditor 编辑/阅读与 CM6 模式的 Vditor.preview 阅读共用)
            const installGutter = (): void => {
                try {
                    self._gutterHandle?.dispose();
                } catch {
                    // 忽略
                }
                try {
                    self._gutterHandle = installMdLineGutter({
                        contentEl: () => self._contentEl ?? null,
                        source: () => self._model?.getValue() ?? "",
                        copyLineLink: (line: number) => copyLinkMd(
                            buildFileRefMd({path, line, label: `${basename(path)}:${line}`}),
                            "行链接已复制,粘贴到思源文档点击可定位",
                        ),
                        openBacklinkItem: (item: BacklinkItem) => navigateBacklink(plugin as any, item),
                        // 结构化内核:行号槽挂 contentEl,按叶子块逐行映射(每个列表项/段落一个行号)
                        gutterRoot: () => (self._structured ? self._contentEl ?? null : null),
                        gutterBlocks: () => (self._structured ? structuredGutter().doms : null),
                        blockStarts: () => (self._structured ? structuredGutter().starts : null),
                    });
                } catch (e) {
                    console.warn("[syfe-ref] 行号槽安装失败:", e);
                }
            };

            // 保存:live 模式先同步当前编辑面内容到 model,再统一落盘。
            // opts.autosave=true 来自 pending-save-queue(保留会话基线,供放弃更改回滚磁盘)。
            const save = async (silent = false, opts?: {autosave?: boolean}) => {
                if (self._saving) return;
                self._saving = true;
                try {
                    // 编辑态代码块的最新内容还在内嵌 Monaco 里,先同步回 cm6 文档
                    flushActiveBlock();
                    // live 模式先把编辑面内容同步回 model;source 模式 Monaco 直接改
                    // model、reading 模式不可编辑,都无需同步。
                    // 仅脏时回写:未编辑时序列化(Vditor dom2md)的 normalization 差异
                    // 不该落盘,远程仓库更不该因此产生无差异提交
                    if (self._mode === "live" && self._model && isDirty(path)) {
                        if (self._cm6) {
                            self._model.setValue(self._cm6.getValue());
                        } else if (self._structured) {
                            self._model.setValue(self._structured.getValue());
                        } else if (self._vditor) {
                            // 取值走 lute.dom2md(读 DOM),先清掉查找高亮避免多余 span 参与序列化
                            if (self._findHits && self._findHits.length > 0) {
                                clearFindHighlights(self._contentEl);
                                self._findHits = [];
                                self._findIndex = -1;
                            }
                            self._model.setValue(getVditorValue(self));
                        }
                    }
                    // 可选：保存时按链接转换设置自动转换（默认关闭；结构化内核通过 setValue 重建文档）
                    if (self._model) {
                        try {
                            const converted = await autoConvertLinksForSave(path, self._model.getValue(), silent);
                            if (converted !== null) {
                                if (self._mode === "live" && self._cm6) {
                                    self._cm6.setValue(converted);
                                    self._model.setValue(converted);
                                } else if (self._mode === "live" && self._structured) {
                                    if (self._structured.setValue(converted)) self._model.setValue(converted);
                                } else if (self._mode === "live" && self._vditor) {
                                    self._vditor.setValue(converted);
                                    self._model.setValue(converted);
                                } else if (self._mode === "source") {
                                    self._model.setValue(converted);
                                }
                            }
                        } catch {
                            // 自动转换失败不阻断保存
                        }
                    }
                    await saveModel(path, opts);
                    updateDirtyUI(false);
                    // 音频档案来源笔记保存后刷新 note-backed 缓存（章节指引/润色/后处理/参与者/词典）
                    try {
                        window.dispatchEvent(new CustomEvent("syfe:note-saved", {detail: {path}}));
                    } catch {
                        // 非浏览器环境忽略
                    }
                    // current-view:frontmatter/规则变化检测(off=不处理 / notify=提示 / auto=自动切换)
                    if (self._model && !self.data?.mode) {
                        const nextRule = resolveCurrentViewMode(path, self._model.getValue());
                        if (nextRule !== self._lastRuleMode) {
                            const prevRule = self._lastRuleMode;
                            self._lastRuleMode = nextRule;
                            const cfg = getCurrentViewSettings();
                            if (cfg.frontmatterChangeReload !== "off") {
                                const label = (m: CurrentViewMode) => m === "reading" ? "阅读" : m === "source" ? "源码" : "实时预览";
                                if (nextRule && nextRule !== self._mode) {
                                    if (cfg.frontmatterChangeReload === "auto") {
                                        const targetMode = nextRule;
                                        window.setTimeout(() => self._applyRuleMode?.(targetMode, "frontmatter"), 0);
                                    } else if (prevRule !== nextRule) {
                                        showMessage(`frontmatter 指定视图变为「${label(nextRule)}」，可点顶部模式按钮切换（或用规则对话框设为自动）`, 4500, "info");
                                    }
                                } else if (!nextRule && prevRule && cfg.frontmatterChangeReload === "auto") {
                                    window.setTimeout(() => self._applyRuleMode?.(undefined, "frontmatter"), 0);
                                }
                            }
                        }
                    }
                    if (!silent) showMessage("已保存", 2000, "info");
                } catch (e) {
                    showMessage(`保存失败: ${e}`, 5000, "error");
                } finally {
                    self._saving = false;
                }
            };
            (self as any).save = save;
            self._applyDocumentText = async (text: string): Promise<boolean> => {
                if (self._mode !== "source" || !self._editor) return false;
                const model = self._editor.getModel();
                if (!model) return false;
                if (model.getValue() === text) return true;
                self._editor.executeEdits("doc-clean", [{
                    range: model.getFullModelRange(),
                    text,
                    forceMoveMarkers: true,
                }]);
                self._editor.pushUndoStop();
                markDirty(path, true);
                updateDirtyUI(true);
                await save(true);
                return true;
            };

            // 模式按钮高亮 + live 按钮文案随引擎切换(CM6 下实时预览=源码态编辑)
            const syncModeButtons = () => {
                const kind = mdEditorKind();
                self.element.querySelectorAll<HTMLElement>(".syfe-md__modebtn").forEach(btn => {
                    btn.classList.toggle("b3-button--primary", btn.dataset.mode === self._mode);
                    if (btn.dataset.mode === "live") {
                        btn.textContent = kind === "cm6" ? "编辑" : "实时预览";
                    }
                });
            };

            // ===== 文档内查找(实时预览 / 阅读模式)=====
            // 源码模式直接用 Monaco 自带的查找(见 findbtn 点击分支)
            const findBar = self.element.querySelector(".syfe-md__find") as HTMLElement;
            const findInput = self.element.querySelector(".syfe-md__findinput") as HTMLInputElement;
            const findCount = self.element.querySelector(".syfe-md__findcount") as HTMLElement;

            const closeFind = () => {
                findBar.style.display = "none";
                self._findHits = [];
                self._findIndex = -1;
                clearFindHighlights(self._contentEl);
            };

            // 在渲染态里查一次并高亮;dir=1 下一个 / -1 上一个
            const runFind = (dir: 1 | -1, fromStart = false) => {
                if (self._cm6) {
                    self._cm6.openSearch();
                    return;
                }
                if (self._mode === "source") {
                    // 交给 Monaco
                    try {
                        self._editor?.focus();
                        const action = self._editor?.getAction?.("actions.find");
                        if (action) {
                            void action.run();
                            return;
                        }
                    } catch {
                        // 忽略
                    }
                }
                const q = findInput.value;
                if (!q.trim()) {
                    closeFind();
                    return;
                }
                // 首次搜索(或查询词变了)重新高亮
                if (fromStart || self._findQuery !== q) {
                    self._findHits = highlightMatches(self._contentEl, q, self._findCase === true);
                    self._findQuery = q;
                    self._findIndex = self._findHits.length > 0 ? 0 : -1;
                }
                const hits = self._findHits || [];
                if (hits.length === 0) {
                    findCount.textContent = "0/0";
                    self._findIndex = -1;
                    return;
                }
                self._findIndex = setCurrentFindHit(
                    hits,
                    fromStart ? 0 : (self._findIndex ?? 0) + dir,
                );
                findCount.textContent = `${(self._findIndex ?? 0) + 1}/${hits.length}`;
            };

            const openFind = () => {
                if (self._cm6) {
                    self._cm6.openSearch();
                    return;
                }
                if (self._mode === "source") {
                    try {
                        self._editor?.focus();
                        const action = self._editor?.getAction?.("actions.find");
                        if (action) {
                            void action.run();
                            return;
                        }
                    } catch {
                        // 忽略
                    }
                }
                findBar.style.display = "";
                findInput.focus();
                findInput.select();
            };

            // 查找栏交互(事件委托)
            findBar.addEventListener("click", (e: MouseEvent) => {
                const t = e.target as HTMLElement;
                if (t.closest(".syfe-md__findnext")) runFind(1);
                else if (t.closest(".syfe-md__findprev")) runFind(-1);
                else if (t.closest(".syfe-md__findcase")) {
                    self._findCase = self._findCase !== true;
                    (self.element.querySelector(".syfe-md__findcase") as HTMLElement)
                        .classList.toggle("b3-button--primary", self._findCase === true);
                    runFind(1, true);   // 切换后强制重新高亮
                } else if (t.closest(".syfe-md__findclose")) {
                    closeFind();
                    self._contentEl?.focus();
                }
            });
            findInput.addEventListener("input", () => runFind(1, true));
            findInput.addEventListener("keydown", (e: KeyboardEvent) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    runFind(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    closeFind();
                    self._contentEl?.focus();
                }
            });
            (self.element.querySelector(".syfe-md__findbtn") as HTMLElement)
                .addEventListener("click", () => {
                    if (findBar.style.display === "none") openFind();
                    else closeFind();
                });

            // Ctrl+F:源码模式留给 Monaco,CM6 编辑面有自己的查找面板(searchKeymap),
            // 渲染态打开查找栏
            self.element.addEventListener("keydown", (e: KeyboardEvent) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
                    if (self._mode === "source" || (self._mode === "live" && self._cm6)) return;
                    e.preventDefault();
                    openFind();
                }
            });

            // 切换到源码模式;reveal 指定跳转行号(搜索结果),未指定则尝试消费待跳转请求
            const enterSource = (reveal?: number) => {
                closeFind();   // 离开渲染态:关掉查找栏并清高亮
                // reading 模式不可编辑,内容以 model 为准;
                // live 模式需先把当前编辑面(Vditor / CM6)的最新内容同步回 model
                if (self._mode === "live") {
                    syncLiveToModel();
                }
                destroyVditor(self);
                destroyCm6(self);
                destroyStructured(self);
                self._contentEl?.classList.remove("syfe-md__content--reading");
                if (self._imgDebounce) {
                    window.clearTimeout(self._imgDebounce);
                    self._imgDebounce = undefined;
                }
                self._imgObserver?.disconnect();
                // 内容已由 syncLiveToModel 同步进 model(reading 模式 model 本就是真值),
                // 这里不再 setValue —— 重复写会把光标/滚动状态打回文档头
                self._mode = "source";
                syncModeButtons();
                const editor = createEditor(self._contentEl!, self._model!, path, plugin.config, save, plugin);
                self._editor = editor;
                // Linter 粘贴清理规则（源码模式 Monaco）：粘贴完成后按被粘贴区间做一次清理并替换。
                editor.onDidPaste((e) => {
                    if (self._editor !== editor) return;
                    const model = editor.getModel();
                    if (!model) return;
                    const pastedRange = e.range;
                    const pastedText = model.getValueInRange(pastedRange);
                    if (!pastedText) return;
                    const lineContent = model.getLineContent(pastedRange.startLineNumber).slice(0, Math.max(0, pastedRange.startColumn - 1));
                    const cfg = plugin.getLinterConfigSync?.();
                    if (!cfg) return;
                    const nextText = applyPasteRules(pastedText, cfg, {lineContent, selectedText: ""});
                    if (nextText === pastedText) return;
                    editor.executeEdits("syfe-linter-paste", [{range: pastedRange, text: nextText, forceMoveMarkers: true}]);
                });
                editor.onDidChangeModelContent(() => {
                    markDirty(path, true);
                    updateDirtyUI(true);
                    // 标题增删/改名会改变面包屑内容
                    self._hcrumbsHandle?.refresh();
                });
                // 光标移动:标题路径随位置变
                editor.onDidChangeCursorPosition(() => self._hcrumbsHandle?.refresh());
                // 初次进入源码态也补一次(此时面包屑可能还停留在 Vditor 的旧路径上)
                self._hcrumbsHandle?.refresh();
                // 搜索结果跳转;没有显式行号时看链接/URI 带来的位置(标题锚点在此换算成行)
                let revealLine = reveal !== undefined ? reveal : consumePendingReveal(path);
                let revealColumn = 1;
                if (reveal === undefined) {
                    const ref = consumePendingRef(path);
                    if (ref) {
                        const pos = resolveFileRefPosition(self._model?.getValue() ?? "", ref);
                        if (pos) {
                            revealLine = pos.line;
                            revealColumn = pos.column;
                        } else if (ref.anchor) {
                            revealLine = headingLineOfAnchor(self._model?.getValue() ?? "", ref.anchor) ?? null;
                        }
                    }
                }
                if (revealLine !== null) {
                    // 刚 createEditor 时视图还没布局完,单次 50ms 的 reveal 会静默丢失(实测),
                    // 双发兜底(幂等);反向链接跳转与 ?line= 链接都走这里
                    const doReveal = (focus: boolean) => {
                        if (self._editor !== editor) return;   // 已切走,别对旧编辑器操作
                        editor.revealLineInCenter(revealLine);
                        editor.setPosition({lineNumber: revealLine, column: revealColumn});
                        if (focus) {
                            editor.focus();
                            flashEditorLine(editor, revealLine);
                        }
                    };
                    setTimeout(() => doReveal(true), 300);
                    setTimeout(() => doReveal(false), 1100);
                }
            };

            // 创建 Vditor 实例。两种形态共用一套配置:
            // - live    : mode="ir" 即时渲染(光标所在行显示源码、其余实时渲染)+ 工具栏,可编辑
            // - reading : mode="wysiwyg" 完整渲染 + 无工具栏 + disabled(),只读
            // 注意:创建前必须先等到思源自己的 Lute 就位。vditor 的 md2html 会读全局
            // window.Lute 建实例;我们的 lute-guard 已经把 vditor 那份 lute.min.js
            // 拦在外面(占位 script 让它根本不会下载),所以它拿到的必然是思源的构建
            // —— 而思源构建是 vditor 构建的超集,直接用没问题。
            // 若思源还没懒加载(开起来的第一个页签常常撞上),这里主动补载一次。
            const enterVditor = async (vdMode: "ir" | "wysiwyg", readOnly: boolean) => {
                await ensureSiyuanLute();
                closeFind();   // 离开源码态:关掉查找栏并清高亮
                destroyMonaco(self);
                destroyCm6(self);
                destroyStructured(self);
                // 同一容器上可能已有 Vditor(live ⇄ reading 切换),必须先销毁
                destroyVditor(self);
                self._mode = readOnly ? "reading" : "live";
                syncModeButtons();
                // 阅读模式打标记,便于样式隐藏编辑态 UI
                self._contentEl!.classList.toggle("syfe-md__content--reading", readOnly);
                // 初始渲染期间不处理图片(见 init 中观察器说明),先断开
                self._imgObserver?.disconnect();
                const isDark = getCurrentMode() === 1;
                ensureVditorCSS();
                const vditor = new Vditor(self._contentEl!, {
                    mode: vdMode,
                    value: normalizeMultilineImgs(self._model?.getValue() ?? ""),
                    cdn: VDITOR_CDN,
                    lang: "zh_CN",
                    theme: isDark ? "dark" : "classic",
                    height: "100%",
                    // 阅读模式不显示工具栏
                    toolbar: readOnly ? [] : [
                        "headings", "bold", "italic", "strike", "|",
                        "list", "ordered-list", "check", "quote", "|",
                        "code", "inline-code", "link", "table", "|",
                        "undo", "redo",
                    ],
                    cache: {enable: false},
                    placeholder: "输入 Markdown 内容...",
                    // 默认 800ms:撤销栈提交防抖期间 Ctrl+Z 会被 vditor 吞掉
                    //(toolbar 热键分发 preventDefault 模拟点击 undo 按钮,按钮未启用时不执行撤销,
                    // 原生撤销也被 preventDefault 挡住)→ 打字后立刻撤销无响应。调短消除死区,
                    // 顺带让脏标记更及时。
                    undoDelay: 100,
                    preview: {
                        // setPadding() 按 (容器宽 - maxWidth) / 2 设左右 padding,默认 800
                        // 会把内容列钉死在 800px 居中 —— 窗口越宽两侧空白越大,用户看到的
                        // "内容只显示一半,另一半被空白挤占" 就是它(阅读/实时预览都中招)。
                        // 给超大值让 padding 恒取最小值(35px),内容随窗口通栏
                        maxWidth: 1000000,
                        theme: {
                            current: isDark ? "dark" : "light",
                            path: `${VDITOR_CDN}/dist/css/content-theme`,
                        },
                    },
                    input: () => {
                        markDirty(path, true);
                        updateDirtyUI(true);
                        // 编辑中标题结构会变,顺带刷新面包屑
                        self._hcrumbsHandle?.refresh();
                    },
                    // 异步渲染完成后:补丁序列化方法 + 扫描初始图片 + 启动观察器
                    after: () => {
                        // vditor.lute 在异步 init 完成后才存在,必须在此 patch
                        // (构造函数返回时 lute 尚未赋值,立即 patch 会静默失败)
                        patchLuteDOM2Md(self, vditor);
                        // 阅读模式:渲染完成后置为只读
                        if (readOnly) {
                            try {
                                vditor.disabled();
                            } catch {
                                // 忽略
                            }
                        }
                        processImages(self);
                        processWikilinks(self);
                        if (readOnly) processExcalidrawEmbeds(self, plugin);
                        // 初始渲染完成,启动观察器捕获后续编辑插入的图片(阅读模式无编辑)
                        if (self._contentEl && !readOnly) {
                            self._imgObserver?.observe(self._contentEl, {childList: true, subtree: true});
                        }
                        // Vditor 是异步渲染的:面包屑的首次 refresh 跑在它前面时拿不到任何标题,
                        // 渲染完成这里必须补一次,否则刚打开的文档面包屑一直是空的
                        self._hcrumbsHandle?.refresh();
                        // 链接带来的位置(标题锚点 / 行号):渲染完成才能查得到标题元素。
                        // 先消费再装槽位,且槽位安装失败不能吞掉定位
                        const ref = consumePendingRef(path);
                        installGutter();
                        // 行号槽上铺反链标记(缓存扫描,数据到位后 handle 自行重画)
                        applyBacklinkMarkers(self, path);
                        if (ref) applyFileRef(self, ref);
                    },
                });
                self._vditor = vditor;
                // 双链:渲染态链接点击接管。本地文件链接(相对路径/file://)与
                // [[wikilink]] 渲染产物走插件页签打开并定位;http(s)/文档内锚点交给
                // vditor/浏览器默认行为。live(ir)模式光标行是源码、其余行渲染,同样命中。
                // 链接点击委托(阅读态注入 wikilink / ir 坐标检测 / a[href] 接管)
                attachLinkClickDelegate(self, plugin, path);
                // 构造后立即尝试 patch(lute 可能已就绪;未就绪由 after 回调兜底)
                patchLuteDOM2Md(self, vditor);
                // 兜底扫描(after 可能早于图片 DOM 插入;观察器此时未启动需手动扫一次)
                setTimeout(() => {
                    processImages(self);
                    if (readOnly) processExcalidrawEmbeds(self, plugin);
                }, 200);
            };

            // ===== CM6 编辑面(设置「Markdown 编辑器 = cm6」)=====
            // live = CM6 源码态编辑(语法高亮/行号/查找/图片粘贴落盘全走标准机制)
            const enterCm6Live = (reveal?: number) => {
                closeFind();   // 离开渲染态:关掉查找栏并清高亮
                destroyVditor(self);
                destroyMonaco(self);
                destroyCm6(self);
                destroyStructured(self);
                self._contentEl?.classList.remove("syfe-md__content--reading");
                if (self._imgDebounce) {
                    window.clearTimeout(self._imgDebounce);
                    self._imgDebounce = undefined;
                }
                self._imgObserver?.disconnect();
                self._mode = "live";
                syncModeButtons();
                const cm = createCm6MarkdownEditor(self._contentEl!, {
                    value: self._model?.getValue() ?? "",
                    foldAnywhere: plugin.config.cm6FoldAnywhere !== false,
                    foldAnywhereConfig: {
                        startMarker: plugin.config.cm6FoldStartMarker,
                        endMarker: plugin.config.cm6FoldEndMarker,
                        lineFoldMarker: plugin.config.cm6FoldLineStartMarker,
                        lineFoldEndMarker: plugin.config.cm6FoldLineEndMarker,
                        autoFoldOnLoad: plugin.config.cm6FoldAutoFold !== false,
                    },
                    foldPersistence: plugin.config.cm6FoldRememberState !== false && plugin.getFoldStateForPath
                        ? {
                            getInitial: () => plugin.getFoldStateForPath!(path),
                            onChange: (entries: any[]) => plugin.setFoldStateForPath?.(path, entries),
                        }
                        : undefined,
                    chineseWordSelect: plugin.config.cm6ChineseWordSelect !== false,
                    centeredCursor: buildCenteredCursorOptions(plugin.config),
                    formatToolbar: plugin.config.cm6FormatToolbar === true && isMarkdownFile(path),
                    plugin,
                    vaultLogDiff: true,
                    onOpenVaultLogDiff: (p: string) => {
                        void openVaultLogCurrentDiffDialog(plugin, p, self._cm6?.getValue());
                    },
                    syncEmbeds: true,
                    syncEmbedSettings: {
                        editable: plugin.config.syncEmbedsEditable !== false,
                        showTitle: plugin.config.syncEmbedsShowTitle !== false,
                        callout: plugin.config.syncEmbedsCallout === true,
                        collapseProperties: plugin.config.syncEmbedsCollapseProps !== false,
                        height: plugin.config.syncEmbedsHeight || "auto",
                        maxHeight: plugin.config.syncEmbedsMaxHeight || "360px",
                        gap: plugin.config.syncEmbedsGap || "16px",
                        autoRefresh: plugin.config.syncEmbedsAutoRefresh !== false,
                        showFocusHighlight: plugin.config.syncEmbedsShowFocusHighlight !== false,
                        showHeaderHints: plugin.config.syncEmbedsShowHeaderHints !== false,
                        lazyLoadThreshold: plugin.config.syncEmbedsLazyLoadThreshold || "100px",
                        enableCommandInterception: plugin.config.syncEmbedsCommandInterception !== false,
                        hideLinkedMentions: plugin.config.syncEmbedsHideLinkedMentions !== false,
                        debugMode: plugin.config.syncEmbedsDebugMode === true,
                    },
                    scrollingButtons: plugin.config.scrollingButtonsPosition === "top" || plugin.config.scrollingButtonsPosition === "bottom"
                        ? plugin.config.scrollingButtonsPosition
                        : undefined,
                    readingScrollKeys: plugin.config.scrollingReadingKeys === true,
                    mystDirectives: true,
                    lmath: true,
                    mediaEmbed: true,
                    excalidrawEmbeds: plugin.config.excalidrawEmbeds !== false,
                    codeEmbeds: plugin.config.codeEmbeds !== false,
                    codeTagSearch: plugin.config.codeTagSearch !== false,
                    codeHoverPreview: plugin.config.codeHoverPreview !== false,
                    codeShowPathInEmbed: plugin.config.codeShowPathInEmbed !== false,
                    onOpenCodeAtLine: (p: string, line: number) => {
                        if (line > 1) setPendingRef(p, {path: p, line});
                        openFileTab(plugin, p);
                    },
                    tracetimeBlocks: plugin.config.tracetimeBlocks !== false,
                    logseqBlocks: true,
                    onOpenLogseqBlock: (p: string, line: number) => {
                        setPendingRef(p, {path: p, line});
                        openFileTab(plugin, p);
                    },
                    onOpenLogseqPage: (p: string) => openFileTab(plugin, p),
                    onOpenDataviewLink: (p: string, line?: number) => {
                        if (line) setPendingRef(p, {path: p, line});
                        openFileTab(plugin, p);
                    },
                    currentPath: path,
                    loadTasksSettings: () => loadMdTaskSettings(plugin),
                    hoverEditor: plugin.config.hoverEditor !== false,
                    hoverEditorSettings: readHoverEditorSettings(plugin),
                    onOpenEmbed: (p: string) => openFileTab(plugin, p),
                    // 思源块只读预览:设置开关 + app 实例(卡片「在思源中打开」用)
                    siyuanBlockPreview: plugin.config.siyuanBlockPreview !== false,
                    previewMaxHeight: plugin.config.siyuanBlockPreviewMaxHeight,
                    blockRefFormat: plugin.config.siyuanBlockRefFormat,
                    app: plugin.app,
                    showMediaTimestamps: findMediaEmbeddings(self._model?.getValue() ?? "").length === 1,
                    onOpenMediaTime: (sec: number, active?: boolean) => openBareMediaTime(self, plugin, path, sec, undefined, false, !!active),
                    onOpenMediaLoop: (start: number, end: number, active?: boolean) => openBareMediaTime(self, plugin, path, start, end, true, !!active),
                    onOpenMediaHash: (href: string) => { void openLinkFromEditor(plugin as any, path, href); },
                    // cm6 富渲染:图片地址 → blob URL(与 vditor 预览同一条解析链)
                    resolveImageSrc: resolveCmImageSrc,
                    resolveMediaPath: (src: string) => {
                        if (!src) return null;
                        if (/^(https?:|data:|blob:|mailto:|\/\/|#)/i.test(src)) return null;
                        return resolveAssetSrc(self._path!, src);
                    },
                    onSave: save,
                    onInput: () => {
                        // 局域网实时协作把本地改动转成 CRDT 操作；远端写入经 external 事务
                        // 不触发 onInput，这里再做一次 isApplyingRemote 保护双保险。
                        const collab = self._collab ?? getLanCollabSession(path);
                        if (collab && !collab.isApplyingRemote()) {
                            collab.handleLocalText(self._cm6?.getValue() ?? "");
                        }
                        markDirty(path, true);
                        updateDirtyUI(true);
                        // 标题增删/改名会改变面包屑内容
                        self._hcrumbsHandle?.refresh();
                    },
                    onCursor: () => {
                        self._hcrumbsHandle?.refresh();
                        if (plugin.config.rememberScrollPosition !== false) {
                            const line = self._cm6?.currentLine();
                            if (line) rememberScrollPosition(path, line, findCm6Scroller(self._contentEl!)?.scrollTop);
                        }
                    },
                    // 右键行号复制行链接(与渲染态行号槽 installMdLineGutter 同一格式)
                    onCopyLine: (line: number) => copyLinkMd(
                        buildFileRefMd({path, line, label: `${basename(path)}:${line}`}),
                        "行链接已复制,粘贴到思源文档点击可定位",
                    ),
                    // Ctrl/Cmd+点击链接打开:文件链接/wikilink 走插件页签(http 交给系统)
                    onOpenLink: (url: string) => {
                        void openLinkFromEditor(plugin as any, path, url);
                    },
                    // Ctrl/Cmd+Shift+L:弹文件选择器插入双链([[名]] 或相对路径链接)
                    onInsertLink: () => {
                        openFilePicker({
                            rootPath: (plugin as any).getFileTreeRoot?.() ?? (plugin.config?.fileTreeRoot || "/data"),
                            title: "插入双链",
                            allowDir: false,
                            onPick: (p: string) => {
                                void buildWikilink(p, path).then(text => {
                                    if (text) self._cm6?.insertAtCursor(text);
                                });
                            },
                        });
                    },
                    placeholder: "输入 Markdown 内容...",
                });
                self._cm6 = cm;
                attachCm6MediaPlaybackSync(self, plugin, cm);
                updateMarkdownCollabBadge(self, null);
                // 启用了「实时协作」的局域网任务：打开该文件时挂 CRDT 会话。
                // 未命中任务时 startLanCollabSession 立即返回 null，不产生任何网络/轮询开销。
                void startLanCollabSession(plugin, path, cm.getValue(), {
                    applyRemoteText: (text: string) => {
                        if (self._cm6 === cm) cm.applyExternalText(text);
                    },
                    persistText: async (text: string, source: "local" | "remote") => {
                        if (self._cm6 !== cm) return;
                        if (source === "local" && cm.getValue() !== text) cm.applyExternalText(text);
                        self._model?.setValue(text);
                        await saveModel(path);
                        markDirty(path, false);
                        updateDirtyUI(false);
                        self._hcrumbsHandle?.refresh();
                    },
                    onStatus: (status: LanCollabStatus) => {
                        if (self._cm6 === cm) updateMarkdownCollabBadge(self, status);
                    },
                }).then(session => {
                    if (!session) return;
                    if (self._cm6 !== cm) {
                        void session.dispose();
                        return;
                    }
                    self._collab = session;
                    updateMarkdownCollabBadge(self, session.getStatus());
                }).catch(e => {
                    console.warn("[siyuan-file-editor] 启动局域网实时协作失败:", e);
                });
                self._hcrumbsHandle?.refresh();
                attachCm6ScrollRecorder(self._contentEl!, path, plugin, () => self._cm6?.currentLine() ?? 1);
                // 搜索结果跳转 / 链接位置:行号直跳,标题锚点换算成行(与 Monaco 源码态同款)
                let revealLine = reveal !== undefined ? reveal : consumePendingReveal(path);
                let revealColumn = 1;
                if (reveal === undefined) {
                    const ref = consumePendingRef(path);
                    if (ref) {
                        const pos = resolveFileRefPosition(self._model?.getValue() ?? "", ref);
                        if (pos) {
                            revealLine = pos.line;
                            revealColumn = pos.column;
                        } else if (ref.anchor) {
                            revealLine = headingLineOfAnchor(self._model?.getValue() ?? "", ref.anchor) ?? null;
                        }
                    }
                }
                if (revealLine !== null) {
                    const doReveal = (focus: boolean) => {
                        if (self._cm6 !== cm) return;   // 已切走,别对旧编辑器操作
                        cm.revealLine(revealLine!, focus, revealColumn);
                    };
                    setTimeout(() => doReveal(true), 300);
                    setTimeout(() => doReveal(false), 1100);
                } else if (plugin.config.rememberScrollPosition !== false) {
                    restoreCm6ScrollPosition(self._contentEl!, cm, plugin, path, () => self._cm6 === cm);
                }
            };

            // reading(引擎 = cm6) = CM6 只读阅读态:
            //   富渲染全部保留(代码块卡片/公式/表格/图片/页面属性),但
            //   contenteditable=false + EditorState.readOnly —— 点击渲染物不会
            //   退回源码、不会挂 Monaco 编辑器,即「禁止点击进入编辑」。
            //   Vditor 阅读态那套 .vditor-reset 机制(行号槽/反链标记/图片本地化/
            //   链接委托)不适用于 CM6 DOM,这里改用 CM6 自带的行号、查找、链接点击与定位。
            const enterCm6Reading = () => {
                closeFind();
                destroyMonaco(self);
                destroyCm6(self);
                destroyVditor(self);
                destroyStructured(self);
                self._mode = "reading";
                syncModeButtons();
                self._contentEl!.classList.add("syfe-md__content--reading");
                self._imgObserver?.disconnect();
                if (self._imgDebounce) {
                    window.clearTimeout(self._imgDebounce);
                    self._imgDebounce = undefined;
                }
                self._contentEl!.innerHTML = "";
                const cm = createCm6MarkdownEditor(self._contentEl!, {
                    value: self._model?.getValue() ?? "",
                    readOnly: true,                     // 阅读态 3 facet 禁止进入编辑
                    syncEmbeds: true,
                    syncEmbedSettings: {
                        editable: plugin.config.syncEmbedsEditable !== false,
                        showTitle: plugin.config.syncEmbedsShowTitle !== false,
                        callout: plugin.config.syncEmbedsCallout === true,
                        collapseProperties: plugin.config.syncEmbedsCollapseProps !== false,
                        height: plugin.config.syncEmbedsHeight || "auto",
                        maxHeight: plugin.config.syncEmbedsMaxHeight || "360px",
                        gap: plugin.config.syncEmbedsGap || "16px",
                        autoRefresh: plugin.config.syncEmbedsAutoRefresh !== false,
                        showFocusHighlight: plugin.config.syncEmbedsShowFocusHighlight !== false,
                        showHeaderHints: plugin.config.syncEmbedsShowHeaderHints !== false,
                        lazyLoadThreshold: plugin.config.syncEmbedsLazyLoadThreshold || "100px",
                        enableCommandInterception: plugin.config.syncEmbedsCommandInterception !== false,
                        hideLinkedMentions: plugin.config.syncEmbedsHideLinkedMentions !== false,
                        debugMode: plugin.config.syncEmbedsDebugMode === true,
                    },
                    scrollingButtons: plugin.config.scrollingButtonsPosition === "top" || plugin.config.scrollingButtonsPosition === "bottom"
                        ? plugin.config.scrollingButtonsPosition
                        : undefined,
                    readingScrollKeys: plugin.config.scrollingReadingKeys === true,
                    mystDirectives: true,
                    lmath: true,
                    mediaEmbed: true,
                    excalidrawEmbeds: plugin.config.excalidrawEmbeds !== false,
                    codeEmbeds: plugin.config.codeEmbeds !== false,
                    codeTagSearch: plugin.config.codeTagSearch !== false,
                    codeHoverPreview: plugin.config.codeHoverPreview !== false,
                    codeShowPathInEmbed: plugin.config.codeShowPathInEmbed !== false,
                    onOpenCodeAtLine: (p: string, line: number) => {
                        if (line > 1) setPendingRef(p, {path: p, line});
                        openFileTab(plugin, p);
                    },
                    tracetimeBlocks: plugin.config.tracetimeBlocks !== false,
                    logseqBlocks: true,
                    onOpenLogseqBlock: (p: string, line: number) => {
                        setPendingRef(p, {path: p, line});
                        openFileTab(plugin, p);
                    },
                    onOpenLogseqPage: (p: string) => openFileTab(plugin, p),
                    onOpenDataviewLink: (p: string, line?: number) => {
                        if (line) setPendingRef(p, {path: p, line});
                        openFileTab(plugin, p);
                    },
                    currentPath: path,
                    plugin,
                    loadTasksSettings: () => loadMdTaskSettings(plugin),
                    hoverEditor: plugin.config.hoverEditor !== false,
                    hoverEditorSettings: readHoverEditorSettings(plugin),
                    onOpenEmbed: (p: string) => openFileTab(plugin, p),
                    foldAnywhere: plugin.config.cm6FoldAnywhere !== false,
                    foldAnywhereConfig: {
                        startMarker: plugin.config.cm6FoldStartMarker,
                        endMarker: plugin.config.cm6FoldEndMarker,
                        lineFoldMarker: plugin.config.cm6FoldLineStartMarker,
                        lineFoldEndMarker: plugin.config.cm6FoldLineEndMarker,
                        autoFoldOnLoad: plugin.config.cm6FoldAutoFold !== false,
                    },
                    chineseWordSelect: plugin.config.cm6ChineseWordSelect !== false,
                    centeredCursor: buildCenteredCursorOptions(plugin.config),
                    siyuanBlockPreview: plugin.config.siyuanBlockPreview !== false,
                    previewMaxHeight: plugin.config.siyuanBlockPreviewMaxHeight,
                    blockRefFormat: plugin.config.siyuanBlockRefFormat,
                    app: plugin.app,
                    showMediaTimestamps: findMediaEmbeddings(self._model?.getValue() ?? "").length === 1,
                    onOpenMediaTime: (sec: number, active?: boolean) => openBareMediaTime(self, plugin, path, sec, undefined, false, !!active),
                    onOpenMediaLoop: (start: number, end: number, active?: boolean) => openBareMediaTime(self, plugin, path, start, end, true, !!active),
                    onOpenMediaHash: (href: string) => { void openLinkFromEditor(plugin as any, path, href); },
                    resolveImageSrc: resolveCmImageSrc,
                    resolveMediaPath: (src: string) => {
                        if (!src) return null;
                        if (/^(https?:|data:|blob:|mailto:|\/\/|#)/i.test(src)) return null;
                        return resolveAssetSrc(self._path!, src);
                    },
                    onSave: () => undefined,    // 只读态不落盘
                    onInput: () => undefined,   // 只读态 docChanged 已被事务过滤器丢弃
                    // 行号右键与编辑态完全一致(阅读态只是禁止点击进入编辑)
                    onCopyLine: (line: number) => copyLinkMd(
                        buildFileRefMd({path, line, label: `${basename(path)}:${line}`}),
                        "行链接已复制,粘贴到思源文档点击可定位",
                    ),
                    // 阅读态普通点击即打开链接(cmV6 行内层按 readOnly 放宽 Ctrl 要求)
                    onOpenLink: (url: string) => {
                        void openLinkFromEditor(plugin as any, path, url);
                    },
                    onCursor: () => {
                        if (plugin.config.rememberScrollPosition !== false) {
                            const line = self._cm6?.currentLine();
                            if (line) rememberScrollPosition(path, line, findCm6Scroller(self._contentEl!)?.scrollTop);
                        }
                    },
                });
                self._cm6 = cm;
                // 阅读态禁止普通编辑，但 Meta Bind 控件是显式交互入口：事务过滤器放行它
                // 写入的 frontmatter，这里同步回 model 并落盘，保证控件在阅读态也能生效。
                const metaBindDocHost = self._contentEl!.querySelector(".cm-editor");
                metaBindDocHost?.addEventListener("syfe:metabind-doc-change", (ev) => {
                    const text = (ev as CustomEvent<{text?: string}>).detail?.text;
                    if (typeof text !== "string" || !self._model) return;
                    if (self._model.getValue() === text) return;
                    self._model.setValue(text);
                    markDirty(path, true);
                    updateDirtyUI(true);
                    void save(true);
                });
                attachCm6MediaPlaybackSync(self, plugin, cm);
                self._hcrumbsHandle?.refresh();
                attachCm6ScrollRecorder(self._contentEl!, path, plugin, () => self._cm6?.currentLine() ?? 1);
                // 链接带来的位置(行号 / 标题锚点换算成行):滚动定位,不抢焦点
                const ref = consumePendingRef(path);
                if (ref) {
                    const pos = resolveFileRefPosition(self._model?.getValue() ?? "", ref);
                    const line = pos?.line
                        ?? (ref.anchor ? headingLineOfAnchor(self._model?.getValue() ?? "", ref.anchor) : null);
                    if (line) {
                        setTimeout(() => { if (self._cm6 === cm) cm.revealLine(line, false, pos?.column ?? 1); }, 300);
                    }
                } else if (plugin.config.rememberScrollPosition !== false) {
                    restoreCm6ScrollPosition(self._contentEl!, cm, plugin, path, () => self._cm6 === cm);
                }
            };

            // 结构化内核唯一编辑面:live=可编辑渲染态;reading=同一编辑面禁止点击编辑
            // (editable=false + 丢弃 docChanged)。阅读态即「只读的实时编辑态」,不另设引擎。
            const enterStructured = (readOnly: boolean, reveal?: number) => {
                closeFind();
                destroyVditor(self);
                destroyMonaco(self);
                destroyCm6(self);
                destroyStructured(self);
                self._mode = readOnly ? "reading" : "live";
                syncModeButtons();
                self._contentEl!.classList.toggle("syfe-md__content--reading", readOnly);
                self._contentEl!.classList.add("syfe-structured");
                if (self._imgDebounce) {
                    window.clearTimeout(self._imgDebounce);
                    self._imgDebounce = undefined;
                }
                self._imgObserver?.disconnect();
                self._contentEl!.innerHTML = "";
                const handle = createStructuredEditor(self._contentEl!, {
                    value: self._model?.getValue() ?? "",
                    readOnly,
                    resolveImageSrc: resolveCmImageSrc,
                    onSave: readOnly ? undefined : save,
                    onInput: readOnly ? undefined : () => {
                        markDirty(path, true);
                        updateDirtyUI(true);
                        self._hcrumbsHandle?.refresh();
                    },
                    onCursor: () => self._hcrumbsHandle?.refresh(),
                });
                self._structured = handle;
                self._hcrumbsHandle?.refresh();
                attachLinkClickDelegate(self, plugin, path);
                if (readOnly) processWikilinks(self);
                installGutter();
                let revealLine = reveal !== undefined ? reveal : consumePendingReveal(path);
                if (reveal === undefined) {
                    const ref = consumePendingRef(path);
                    if (ref) {
                        const pos = resolveFileRefPosition(self._model?.getValue() ?? "", ref);
                        revealLine = pos?.line
                            ?? (ref.anchor ? headingLineOfAnchor(self._model?.getValue() ?? "", ref.anchor) ?? null : null);
                    }
                }
                if (revealLine !== null) {
                    setTimeout(() => { if (self._structured === handle) handle.revealLine(revealLine!, false); }, 300);
                }
            };

            // 配置就位后的引擎重进(布局恢复时序补偿,由 index.ts onLayoutReady 调用):
            // 布局恢复的页签创建于 onLayoutReady loadConfig 之前,挂引擎时 mdEditorKind()
            // 读到的是 DEFAULT_CONFIG(vditor),设置 cm6 的用户恢复出来的 live/reading
            // 页签会挂错引擎。这里按当前配置重进当前模式 —— 挂对的页签是 no-op。
            self._resyncEngineForConfig = () => {
                if (self._mode === "source" || !self._model) return;   // 源码态引擎无关;模型未载完时初始进入会按新配置挂
                if (!self._cm6 && !self._vditor && !self._structured) return;   // 编辑面还没挂出来:同上,交给初始进入
                const kind = mdEditorKind();
                const readingKind = mdReadingKind();
                if (self._mode === "live") {
                    if (kind === "cm6" && !self._cm6) enterLive();
                    else if (kind === "structured" && !self._structured) enterLive();
                    else if (kind === "vditor" && !self._vditor) enterLive();
                } else if (self._mode === "reading") {
                    // cm6 阅读态挂只读 _cm6;vditor 阅读态挂 _vditor(wysiwyg)。
                    // 引擎判定用独立的阅读态配置,不再跟随 live 的 markdownEditor
                    if (readingKind === "cm6" && !self._cm6) enterReading();
                    else if (readingKind === "structured" && !self._structured) enterReading();
                    else if (readingKind === "vditor" && !self._vditor) enterReading();
                }
            };

            // 实时预览(类 Obsidian Live Preview):引擎按设置选择
            const enterLive = () => {
                const ek = mdEditorKind();
                if (ek === "cm6") void enterCm6Live();
                else if (ek === "structured") enterStructured(false);
                else void enterVditor("ir", false);
            };
            // 阅读模式(类 Obsidian Reading):完整渲染 + 只读,引擎由独立设置选择
            const enterReading = () => {
                const rk = mdReadingKind();
                if (rk === "cm6") enterCm6Reading();
                else if (rk === "structured") enterStructured(true);
                else void enterVditor("wysiwyg", true);
            };

            // current-view:按解析出的模式(或全局默认)切换视图;frontmatter 变化策略设为 auto 时调用
            self._applyRuleMode = (mode: CurrentViewMode | undefined, source = "rule") => {
                if (!self.element?.isConnected) return;
                let target = mode || ((plugin.config.globalReadingMode === true
                    ? "reading"
                    : (plugin.config.markdownDefaultMode || "live")) as CurrentViewMode);
                if ((target as string) === "wysiwyg") target = "live";
                if (target === self._mode) return;
                if (target === "source") {
                    enterSource();
                } else if (target === "reading") {
                    syncLiveToModel();
                    enterReading();
                } else {
                    enterLive();
                }
                if (getCurrentViewSettings().showLockNotifications) {
                    const label = target === "reading" ? "阅读" : target === "source" ? "源码" : "实时预览";
                    showMessage(`视图已按${source === "frontmatter" ? " frontmatter " : "规则"}切换为「${label}」`, 2500, "info");
                }
            };

            // 模式切换按钮
            this.element.querySelector<HTMLElement>(".syfe-md__bar")!.addEventListener("click", (e: MouseEvent) => {
                const target = e.target as HTMLElement;
                if (target.closest(".syfe-md__save")) {
                    save();
                    return;
                }
                if (target.closest(".syfe-md__kanbanbtn")) {
                    syncLiveToModel();
                    void (async () => {
                        try {
                            const mod = await import("../components/kanban-board-dialog");
                            await mod.openKanbanBoardDialog(plugin, path);
                        } catch (e) {
                            console.warn("[syfe-kanban] 打开看板失败:", e);
                        }
                    })();
                    return;
                }
                if (target.closest(".syfe-md__verbtn")) {
                    showVersionHistory(plugin as any, path, {
                        onRestore: () => {
                            // 恢复写的是 model:渲染态(Vditor)需重进当前模式以反映新内容;
                            // 源码模式 Monaco 直接跟着 model 走,无需处理
                            if (self._mode === "reading") enterReading();
                            else if (self._mode === "live") enterLive();
                        },
                    });
                    return;
                }
                const btn = target.closest(".syfe-md__modebtn") as HTMLElement | null;
                if (!btn) return;
                const next = btn.dataset.mode as MarkdownMode;
                if (next === self._mode) return;
                if (next === "source") {
                    enterSource();
                } else if (next === "reading") {
                    // 阅读模式渲染 model,先把 live 的编辑内容同步回去,避免丢改动
                    syncLiveToModel();
                    enterReading();
                } else {
                    enterLive();
                }
            });

            // Ctrl+S(WYSIWYG 模式下思源会拦截,需 capture 拦截;源码模式由 Monaco 内部处理)
            this._keydownHandler = (e: KeyboardEvent) => {
                if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "s") return;
                if (!self.element.isConnected) return;
                const active = document.activeElement;
                if (active && self._contentEl?.contains(active)) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    save();
                }
            };
            window.addEventListener("keydown", this._keydownHandler, true);

            // 主题跟随思源明暗模式(Vditor 动态切换;Monaco 由全局主题管理)
            this._themeObserver = new MutationObserver(() => {
                if ((self._mode === "live" || self._mode === "reading") && self._vditor) {
                    const isDark = getCurrentMode() === 1;
                    try {
                        self._vditor.setTheme(isDark ? "dark" : "classic", isDark ? "dark" : "light");
                    } catch {
                        // 忽略
                    }
                } else if (self._mode === "reading") {
                    // 兼容旧的 Vditor.preview 阅读态(.syfe-md__cmread):清标记重取
                    // colorize。CM6 只读阅读态由 cm6-render 的 themeSync 自行重建
                    const host = self._contentEl?.querySelector(".syfe-md__cmread");
                    if (host) {
                        host.querySelectorAll<HTMLElement>("code[data-syfe-tm]").forEach(c => {
                            c.removeAttribute("data-syfe-tm");
                        });
                        void restyleReadingCodeBlocks(host as HTMLElement);
                    }
                }
            });
            this._themeObserver.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ["data-theme"],
            });
            // Monaco 主题切换(扩展主题装卸/切换;data-theme 明暗切换在上面观察器里,
            // 这里补齐 monaco 自己的主题事件)→ 阅读态代码块重取色
            this._monacoThemeOff = onMonacoThemeChanged(() => {
                if (self._mode !== "reading") return;
                const host = self._contentEl?.querySelector(".syfe-md__cmread");
                if (!host) return;
                host.querySelectorAll<HTMLElement>("code[data-syfe-tm]").forEach(c => c.removeAttribute("data-syfe-tm"));
                void restyleReadingCodeBlocks(host as HTMLElement);
            });

            // ===== 反链刷新联动 =====
            // 斜杆命令插入指向本文件的链接后广播 syfe:backlink-refresh;
            // 面板自己监听并按需重扫(收起不扫),入链结果经 onInLinks 推回行号槽,
            // 页签无需再独立强制重扫。

            // ===== 剪贴板增强 =====
            // 阅读 / 实时预览态:Vditor 自带的 copy 只写 Markdown、text/html 置空,
            // 图片跟不过去 —— md-clipboard 在 capture 阶段接管,补写内联了 data URI 的富文本。
            // 光标处插入 Markdown(live → vditor,source → Monaco);reading 只读返回 false
            const insertMd = (md: string, cursorOffset?: number, cursorOffsets?: number[], before = false): boolean => {
                // 结构化内核编辑面:插到光标处
                if (self._mode === "live" && self._structured) {
                    return typeof cursorOffset === "number"
                        ? (self._structured as any).insertAtCursor(md, cursorOffset)
                        : self._structured.insertAtCursor(md);
                }
                // CM6 编辑面:直接插到光标处；带多个模板光标偏移时走多光标记录路径
                if (self._mode === "live" && self._cm6) {
                    if (Array.isArray(cursorOffsets) && cursorOffsets.length > 0 && typeof (self._cm6 as any).insertTemplateAtCursor === "function") {
                        return (self._cm6 as any).insertTemplateAtCursor(md, cursorOffsets);
                    }
                    return self._cm6.insertAtCursor(md, cursorOffset, before ? "before" : "after");
                }
                if (self._mode === "live" && self._vditor) {
                    try {
                        self._vditor.insertValue(md);
                        return true;
                    } catch {
                        return false;
                    }
                }
                if (self._mode === "source" && self._editor && self._model) {
                    try {
                        const sel = self._editor.getSelection();
                        if (!sel) return false;
                        let cursorPos: any = null;
                        if (typeof cursorOffset === "number") {
                            try {
                                const startPos = sel.getStartPosition();
                                const startOffset = self._model.getOffsetAt(startPos);
                                cursorPos = self._model.getPositionAt(startOffset + cursorOffset);
                            } catch {
                                cursorPos = null;
                            }
                        }
                        if (before) {
                            const sp = sel.getStartPosition();
                            const zero = {
                                startLineNumber: sp.lineNumber,
                                startColumn: sp.column,
                                endLineNumber: sp.lineNumber,
                                endColumn: sp.column,
                            };
                            self._editor.executeEdits("syfe-paste-image", [
                                {range: zero, text: md, forceMoveMarkers: true},
                            ]);
                        } else {
                            self._editor.executeEdits("syfe-paste-image", [
                                {range: sel, text: md, forceMoveMarkers: true},
                            ]);
                        }
                        if (cursorPos) self._editor.setPosition(cursorPos);
                        self._editor.pushUndoStop();
                        return true;
                    } catch {
                        return false;
                    }
                }
                return false;
            };
            // 供外部(媒体页签 Shift+K 打时间戳)调用:插入 + 打脏标记 + 刷新面包屑
            self._insertMarkdown = (md: string, cursorOffset?: number, cursorOffsets?: number[], before?: boolean) => {
                if (!insertMd(md, cursorOffset, cursorOffsets, before === true)) return false;
                markDirty(path, true);
                updateDirtyUI(true);
                self._hcrumbsHandle?.refresh();
                return true;
            };
            self._jumpTemplateCursor = () => {
                try {
                    if (self._mode === "live" && self._cm6 && typeof (self._cm6 as any).jumpTemplateCursor === "function") {
                        return !!(self._cm6 as any).jumpTemplateCursor();
                    }
                } catch {
                    // ignore
                }
                return false;
            };
            // 整篇替换：仅阅读/结构化编辑面之外的模式可靠；结构化块的 schema 不接受裸文本整篇替换。
            self._replaceMarkdown = (md: string): boolean => {
                try {
                    if (self._mode === "live" && self._cm6) {
                        self._cm6.setValue(md);
                        self._cm6.focus?.();
                    } else if (self._mode === "live" && self._vditor) {
                        self._vditor.setValue(md);
                    } else if (self._mode === "source" && self._model) {
                        self._model.setValue(md);
                    } else {
                        return false;
                    }
                    markDirty(path, true);
                    updateDirtyUI(true);
                    self._hcrumbsHandle?.refresh();
                    return true;
                } catch {
                    return false;
                }
            };
            this._clipboard = installMarkdownClipboard({
                contentEl: () => self._contentEl,
                mdPath: () => self._path,
                mode: () => self._mode ?? "live",
                vditor: () => self._vditor,
                insertMarkdown: (md: string) => insertMd(md),
                didEdit: () => {
                    markDirty(path, true);
                    updateDirtyUI(true);
                    self._hcrumbsHandle?.refresh();
                },
                refreshImages: () => {
                    processImages(self);
                    processWikilinks(self);
                },
                // 渲染用的 img.src 可能是 blob URL,反查回 md 里写的原始路径
                rawSrcFor: (img: HTMLImageElement) => {
                    const src = img.getAttribute("src") || "";
                    if (!src) return null;
                    const raw = self._blobUrlReverse?.get(src);
                    if (raw) return raw;
                    return /^(https?:|data:|file:)/i.test(src) ? src : null;
                },
                // CM6 编辑面的复制/剪切语义完好(标准 contentEditable),交还原生;
                // 粘贴图片落盘仍由本模块处理
                nativeCopy: () => !!self._cm6,
                // 结构化内核:选区直接序列化为 Markdown(带图片原始路径)
                selectionMarkdown: () => self._structured ? self._structured.selectionMarkdown() : null,
                linterConfig: () => plugin.getLinterConfigSync?.() ?? null,
            });
            // 供 openMarkdownTab 复用已开页签时直接定位(思源正文点带位置的链接走这里)
            self._applyFileRef = (ref: FileRef) => applyFileRef(self, ref);

            // 模型从磁盘重载后(外部编辑器改文件 / 文件在外部被补建),把新内容推回
            // 当前编辑面。CM6、Vditor、结构化内核都是创建时的 value 快照,只有
            // Monaco 源码态绑定同一个 model 会自己跟着 applyEdits 刷新 —— 只改
            // 模型不重进,页签会一直停在旧内容(空模型场景就是「永远空编辑器」)。
            // 有未保存修改时 syncExternalChange 不会重载,这里不存在冲掉用户输入的风险。
            const offModelReload = onDidReloadModel((p) => {
                if (p !== path || !self._model) return;
                // 文件当时不存在时挂的警告条,现在文件有了就该撤掉
                self.element.querySelector(".syfe-md__missing")?.remove();
                if (self._mode === "reading") enterReading();
                else if (self._mode === "live") enterLive();
                // 源码态的 onDidChangeModelContent 会被 applyEdits 触发 → 误标脏
                markDirty(path, false);
                updateDirtyUI(false);
                self._hcrumbsHandle?.refresh();
            });
            this._modelReloadOff = offModelReload;

            (async () => {
                try {
                    self._model = await getModel(path);
                } catch (e) {
                    self._contentEl!.innerHTML = `<div class="syfe-editor__error">加载失败: ${escapeHTML(String(e))}</div>`;
                    return;
                }
                // 思源文档只读视图:sydoc://<docId> 直接用内核渲染好的 protyle
                // blockDOM,不进三引擎、不可编辑、不落盘 —— 完整保留思源块样式。
                if (isSydocPath(path) && plugin.config.siyuanBlockPreview !== false) {
                    try {
                        const dom = await getDocBlockDOM(docIdOfSydoc(path));
                        self._contentEl!.innerHTML =
                            `<div class="syfe-sydoc protyle"><div class="syfe-sydoc__body protyle-wysiwyg">${sanitizeProtyleDOM(dom)}</div></div>`;
                    } catch (e) {
                        self._contentEl!.innerHTML = `<div class="syfe-editor__error">思源文档加载失败: ${escapeHTML(String(e))}</div>`;
                    }
                    updateDirtyUI(false);
                    return;
                }
                // 本地路径且文件不存在:getModel 会静默用空内容(便于新建),这里补一条
                // 明确提示 —— 否则"打开一个空白页签"让人以为内容丢了(实测踩过:路径抄错)。
                // 注意插在页签容器(bar 之下)而不是 contentEl:后续 enterXxx 会清空 contentEl
                if (!self._model.getValue() && isSiyuanPath(path) === false && !isRemotePath(path) && !isSydocPath(path)) {
                    const stat = nativeStat(path);
                    if (!stat && !self.element.querySelector(".syfe-md__missing")) {
                        self.element.querySelector(".syfe-md__bar")!.insertAdjacentHTML("afterend",
                            `<div class="syfe-md__missing">⚠ 文件不存在或不可读: ${escapeHTML(path)}。可以直接输入内容并保存来创建它。</div>`);
                    }
                }
                updateDirtyUI(isDirty(path));

                // 初始模式:显式指定 > URI 的 viewmode > 待跳转行(强制源码) > 大文件强制源码(仅 Vditor
                // 渲染吃力;CM6 是源码态编辑,视口虚拟化,大文件无压力) > 配置默认
                const revealLine = consumePendingReveal(path);
                let initialMode = self._mode;
                const pendingViewMode = normalizeFileRefViewMode(peekPendingRef(path)?.viewmode);
                const bigFile = mdEditorKind() === "vditor" && (self._model.getValue().length) > WYSIWYG_MAX_SIZE;
                let bigFileDowngraded = false;
                if (pendingViewMode) {
                    initialMode = pendingViewMode === "preview" ? "reading" : pendingViewMode;
                    if (bigFile && initialMode !== "source") {
                        initialMode = "source";
                        bigFileDowngraded = true;
                    }
                } else if (revealLine !== null) {
                    initialMode = "source";
                } else if (bigFile) {
                    initialMode = "source";
                    bigFileDowngraded = true;
                } else if (!this.data?.mode) {
                    // tag:/fm: 规则需要正文才能判断;路径/目录规则已在构造时命中。
                    const contentMode = resolveCurrentViewOpenMode(plugin, path, self._model.getValue(), {
                        defaultMode: (self._mode === "source" || self._mode === "reading" ? self._mode : "live") as CurrentViewMode,
                        currentElement: self.element,
                    });
                    if (contentMode) initialMode = contentMode;
                }
                if (bigFileDowngraded) showMessage("文件较大,已使用源码模式打开", 3000, "info");
                if (initialMode === "source") {
                    enterSource(revealLine ?? undefined);
                } else if (initialMode === "reading") {
                    enterReading();
                } else {
                    enterLive();
                }
                syncModeButtons();
                self._lastRuleMode = this.data?.mode ? undefined : resolveCurrentViewMode(path, self._model.getValue());
            })();
        },
        beforeDestroy(this: MarkdownTabInstance): boolean | void {
            const path = this._path;
            if (!path || this._closing || !isDirty(path)) {
                return;
            }
            const self = this;
            const discardThenClose = () => {
                // 放弃更改:回滚到会话基线(含自动保存已写盘的修改);先置 _closing 防止重入提示
                self._closing = true;
                void revertModelToSessionBaseline(path)
                    .catch(() => markDirty(path, false))
                    .finally(() => {
                        try {
                            self.parent?.close?.();
                        } catch {
                            // 已关闭
                        }
                    });
            };
        const saveThenClose = () => {
            // 保存后关闭(仅 live 模式需把编辑面内容同步到 model;syncLiveToModel
            // 定义在 init 作用域,这里等价内联)
            flushActiveBlock();   // 编辑态代码块的最新内容先同步回 cm6 文档
            if (self._mode === "live" && self._model) {
                if (self._cm6) self._model.setValue(self._cm6.getValue());
                else if (self._structured) self._model.setValue(self._structured.getValue());
                else if (self._vditor) self._model.setValue(getVditorValue(self));
            }
            saveModel(path)
                    .then(() => {
                        self._closing = true;
                        try {
                            self.parent?.close?.();
                        } catch {
                            // 已关闭
                        }
                    })
                    .catch(() => showMessage("保存失败", 3000, "error"));
            };
            // 行为由设置项「关闭未保存标签页时」决定:ask 弹确认 / discard 直接放弃 / save 直接保存
            return guardUnsavedClose(basename(path), saveThenClose, discardThenClose);
        },
        destroy(this: MarkdownTabInstance) {
            // 关闭页签快照:销毁编辑面之前取当前可见内容(live 模式的 CM6 可能还没同步到 model)
            try {
                if (this._path && shouldSnapshotOnClose(this._path) && !isSydocPath(this._path)) {
                    const value = this._mode === "live"
                        ? (this._cm6?.getValue()
                            ?? this._structured?.getValue()
                            ?? (this._vditor ? getVditorValue(this) : undefined)
                            ?? this._model?.getValue()
                            ?? "")
                        : (this._model?.getValue() ?? "");
                    if (value.length > 0) recordVersion(this._path, value, {kind: "auto", label: "关闭页签时快照"});
                }
            } catch { /* 快照失败不影响关闭 */ }
            cancelPendingSave(this._path || "");
            this._modelReloadOff?.();
            this._modelReloadOff = undefined;
            this._monacoThemeOff?.dispose();
            this._monacoThemeOff = undefined;
            // 页签关闭时若代码块编辑器还挂着,归还全局单例并清编辑态
            setEditingKey(null);
            unmountBlockEditor();
            destroyVditor(this);
            destroyMonaco(this);
            destroyCm6(this);
            destroyStructured(this);
            this._clipboard?.destroy();
            this._clipboard = undefined;
            this._hcrumbsHandle?.dispose();
            this._hcrumbsHandle = undefined;
            this._themeObserver?.disconnect();
            this._themeObserver = undefined;
            this._backlink?.dispose();
            this._backlink = undefined;
            // 图片本地化渲染清理:断开观察器并释放所有 blob URL
            if (this._imgDebounce) {
                window.clearTimeout(this._imgDebounce);
                this._imgDebounce = undefined;
            }
            this._imgObserver?.disconnect();
            this._imgObserver = undefined;
            this._blobUrlCache?.forEach(url => {
                try {
                    URL.revokeObjectURL(url);
                } catch {
                    // 忽略
                }
            });
            this._blobUrlCache?.clear();
            this._blobUrlReverse?.clear();
            if (this._keydownHandler) {
                window.removeEventListener("keydown", this._keydownHandler, true);
                this._keydownHandler = undefined;
            }
            if (this._customMenuChanged) {
                window.removeEventListener("syfe:custom-menu-changed", this._customMenuChanged);
                this._customMenuChanged = undefined;
            }
            // 关闭页签后释放在内存中的块级时间索引（先落盘；同路径仍有别的页签打开则保留）
            const tabPlugin = this._plugin;
            this._plugin = undefined;
            if (tabPlugin?.retainTracetimeOpenTabs) {
                window.setTimeout(() => {
                    try { tabPlugin.retainTracetimeOpenTabs(); } catch { /* ignore */ }
                }, 0);
            }
        },
        resize(this: MarkdownTabInstance) {
            try {
                this._editor?.layout();
            } catch {
                // 忽略
            }
        },
    };
}

// 销毁 Vditor 实例并清空容器
function destroyVditor(tab: MarkdownTabInstance): void {
    // 行号槽跟着 Vditor 走(挂在 .vditor-reset 里,destroy 会清空内容)
    try {
        tab._gutterHandle?.dispose();
    } catch {
        // 忽略
    }
    tab._gutterHandle = undefined;
    // 双链点击委托挂在容器自身上(innerHTML 清空不会移除),必须显式摘除
    if (tab._vditorLinkClick && tab._contentEl) {
        tab._contentEl.removeEventListener("click", tab._vditorLinkClick);
    }
    tab._vditorLinkClick = undefined;
    if (tab._vditor) {
        try {
            tab._vditor.destroy();
        } catch {
            // 忽略
        }
        tab._vditor = undefined;
    }
    if (tab._contentEl) tab._contentEl.innerHTML = "";
}

// 销毁 Monaco 编辑器(不 dispose model:多 Tab 共享)
function destroyMonaco(tab: MarkdownTabInstance): void {
    if (tab._editor) {
        try {
            tab._editor.dispose();
        } catch {
            // 忽略
        }
        tab._editor = undefined;
    }
    if (tab._contentEl) tab._contentEl.innerHTML = "";
}

// 销毁 CM6 编辑面(不碰 model:内容已由 syncLiveToModel 归位)
function destroyCm6(tab: MarkdownTabInstance): void {
    if (tab._collab) {
        const collab = tab._collab;
        tab._collab = null;
        void collab.dispose();
    }
    updateMarkdownCollabBadge(tab, null);
    stopCm6MediaPlaybackSync(tab);
    if (tab._cm6) {
        try {
            tab._cm6.destroy();
        } catch {
            // 忽略
        }
        tab._cm6 = undefined;
    }
}

// 页头局域网协作状态条：显示「协作中 / 协作连接中… / 协作离线…」与任务名
function updateMarkdownCollabBadge(tab: MarkdownTabInstance, status: LanCollabStatus | null): void {
    const el = tab.element?.querySelector(".syfe-md__collab") as HTMLElement | null;
    if (!el) return;
    if (!status) {
        el.style.display = "none";
        el.textContent = "";
        el.removeAttribute("data-phase");
        el.removeAttribute("title");
        return;
    }
    el.style.display = "";
    el.dataset.phase = status.phase;
    el.textContent = status.message || (status.phase === "live" ? "协作中" : "协作…");
    el.title = `局域网实时协作 · ${status.taskName} · ${status.relativePath}`;
}

// 销毁结构化内核编辑面(不碰 model:内容已由 syncLiveToModel 归位)
function destroyStructured(tab: MarkdownTabInstance): void {
    if (tab._structured) {
        try {
            tab._structured.dispose();
        } catch {
            // 忽略
        }
        tab._structured = undefined;
    }
    if (tab._vditorLinkClick && tab._contentEl) {
        tab._contentEl.removeEventListener("click", tab._vditorLinkClick);
        tab._vditorLinkClick = undefined;
    }
    tab._contentEl?.classList.remove("syfe-structured");
}
