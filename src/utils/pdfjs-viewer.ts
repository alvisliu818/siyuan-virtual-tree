// PDF.js 自建阅读器(替代 Chromium 内置 PDF iframe)。
//
// 原生 PDFium 查看器把页面锁在独立插件进程里，父页面拿不到 DOM 选区和文本层，
// 只能退化成「剪贴板查词」。这里用 pdfjs-dist 把每页画到 canvas，并叠加
// textLayer 文本层：选中文本后弹浮条，直接查词 / 加入生词本 / AI 翻译 / 复制。
// 页面按可视区域懒渲染，缩放后只重绘附近页面，避免长文档一次占满内存。
import {Dialog, showMessage} from "siyuan";
import {PDFDocument, degrees} from "pdf-lib";
import {PLUGIN_NAME} from "../constants";
import {mkdir, readBinaryFile, readDir, readTextFile, writeBinaryFile, writeFile} from "../api/file";
import {openDictDialog} from "../components/dict-dialog";
import {addWordbookEntry, findWordbookEntry} from "./wordbook";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {
    BUILT_IN_PDF_COLOR_PROFILES,
    PDF_CITATION_FORMATS,
    ZOTERO_DEFAULT_PROFILE,
    buildPdfAnnotationsMarkdown,
    buildPdfDeepLink,
    clonePdfColorProfile,
    ensureValidPdfColorProfile,
    findTagForColor,
    normalizeHexColor,
    normalizePdfCitationFormat,
    type PdfCitationFormat,
    type PdfColorSchemeProfile,
} from "./pdf-studio";
import {openPdfCitationDialog} from "../components/pdf-citation-dialog";
import {openPdfColorSchemeDialog} from "../components/pdf-color-scheme-dialog";
import {formatPdfOutlineMarkdown, type PdfOutlineEntry} from "./pdf-outline";
import {
    PDF_AUTO_FOCUS_KEY,
    PDF_AUTO_PASTE_KEY,
    PDF_DISPLAY_TEXT_FORMATS,
    appendPdfOutlineBookmark,
    buildPdfAnnotationsLinksMarkdown,
    buildPdfRectEmbedLink,
    buildPdfSelectionCitation,
    buildPdfViewLink,
    loadPdfBoolPref,
    loadPdfDisplayTextFormat,
    loadPdfPageLabelOverrides,
    mergePdfPageLabels,
    normalizePdfDisplayTextFormat,
    savePdfBoolPref,
    savePdfDisplayTextFormat,
    savePdfPageLabelOverrides,
    type PdfDisplayTextFormat,
} from "./pdf-plus-extras";
import {
    focusLastActiveMarkdownTab,
    insertMarkdownIntoLastActiveOrVisibleTab,
    insertMarkdownIntoVisibleTab,
    openMarkdownTab,
    saveMarkdownTabInstance,
} from "../tabs/markdown-tab";
import {basename, dirname, joinPath, normalizePath} from "./path";
import {
    addAnnotationToPdf,
    createPdfAnnotation,
    hexToRgb,
    normalizePdfRect,
    readPdfAnnotations,
    rectFromPoints,
    removeAnnotationFromPdf,
    rgbaCss,
    rgbToHex,
    savePdfDocument,
    updateAnnotationInPdf,
    type PdfAnnotation,
    type PdfAnnotationType,
    type PdfRectTuple,
} from "./pdf-annotations";

export interface PdfViewerState {
    page: number;
    total: number;
    zoom: number;
    /** PDF 自定义页码标签（如 i / A-1 / 封面；无标签时回退为页码字符串）。 */
    pageLabel?: string;
}

export interface PdfViewerOptions {
    plugin: any;
    path: string;
    container: HTMLElement;
    onState?: (state: PdfViewerState) => void;
    initialPage?: number;
    initialSelection?: string;
    initialColor?: string;
}

export interface PdfViewerHandle {
    destroy(): void;
    reload(): void;
    goToPage(page: number): void;
    /** 按 PDF 自定义页码标签或数字页码跳转；找不到返回 false。 */
    goToPageByLabel(label: string): boolean;
    setZoom(zoom: number): void;
    fitWidth(): void;
    revealSelection(page: number, selection: string): void;
    getState(): PdfViewerState;
    /** 最近一次在 PDF 文本层中选中的内容与页码，供命令面板复制引用。 */
    getSelection(): {page: number; text: string};
    /** 复制当前页与滚动/缩放视图链接（pdf-plus copy-link-to-page-view）。 */
    copyViewLink(): Promise<boolean>;
    /** 复制当前 PDF 全部标注（含标注链接，pdf-plus extract-annotation-and-copy-links）。 */
    copyAnnotationsMarkdown(): Promise<number>;
    /** 开关“选择即复制”（pdf-plus toggle-auto-copy），返回新状态。 */
    toggleAutoCopy(): boolean;
    /** 开关矩形选区嵌入模式（pdf-plus rectangular-selection）。 */
    toggleRectSelection(): boolean;
    /** 打开添加书签弹窗（pdf-plus add-outline-item）。 */
    openAddOutlineDialog(): void;
    /** 打开编辑页码标签弹窗（pdf-plus edit-page-labels）。 */
    openPageLabelsDialog(): void;
    /** 当前生效的页码标签（含用户覆盖，测试/命令用）。 */
    getPageLabels(): string[];
    // ===== PDF++ 剩余能力：缩放命令 / 查找 / 缩略图与大纲侧栏 / 自动聚焦粘贴 / 格式菜单 =====
    zoomIn(): void;
    zoomOut(): void;
    fitHeight(): void;
    openFind(): void;
    findNext(): void;
    findPrev(): void;
    closeFind(): void;
    getSearchState(): {open: boolean; query: string; total: number; index: number; page: number};
    toggleSidebar(mode?: "thumbnails" | "outline"): string | null;
    openThumbnailSidebar(): string | null;
    openOutlineSidebar(): string | null;
    closeSidebar(): void;
    getSidebarState(): {open: boolean; mode: "thumbnails" | "outline" | null};
    copyOutlineAs(mode: "list" | "heading"): Promise<boolean>;
    toggleAutoFocus(): boolean;
    toggleAutoPaste(): boolean;
    getAutoModes(): {autoFocus: boolean; autoPaste: boolean};
    openCopyFormatMenu(): void;
    openDisplayTextFormatMenu(): void;
    getCitationPrefs(): {format: PdfCitationFormat; displayFormat: PdfDisplayTextFormat; autoFocus: boolean; autoPaste: boolean};
}

interface PageSlot {
    index: number;
    shell: HTMLElement;
    canvas: HTMLCanvasElement;
    textLayer: HTMLElement;
    linkLayer: HTMLElement;
    annotLayer: HTMLElement;
    viewport?: any;
    baseWidth: number;
    baseHeight: number;
    token: number;
    renderedZoom: number;
    rendering: boolean;
    task?: any;
    errorEl?: HTMLElement;
}

type PdfTool = "select" | "eraser" | PdfAnnotationType;
type PdfReaderTheme = "light" | "sepia" | "dark";

const DRAW_TOOLS = new Set<PdfTool>(["ink", "note", "freetext", "square", "circle", "line"]);
const TEXT_MARK_TOOLS = new Set<PdfTool>(["highlight", "underline"]);

function normalizeReaderTheme(raw: any): PdfReaderTheme {
    return raw === "sepia" || raw === "dark" ? raw : "light";
}

function loadReaderTheme(): PdfReaderTheme {
    try {
        return normalizeReaderTheme(localStorage.getItem("syfe-pdf-theme"));
    } catch {
        return "light";
    }
}

function loadAutoSavePref(): boolean {
    try {
        return localStorage.getItem("syfe-pdf-autosave") !== "0";
    } catch {
        return true;
    }
}
const TOOL_DEFAULT_COLORS: Record<string, string> = {
    highlight: "#ffd400",
    underline: "#2ea8e5",
    ink: "#e5383b",
    note: "#ffc933",
    freetext: "#1f6fd0",
    square: "#2ea8e5",
    circle: "#2ea8e5",
    line: "#2ea8e5",
};

function isDrawTool(tool: PdfTool): boolean {
    return DRAW_TOOLS.has(tool);
}

function isTextMarkTool(tool: PdfTool): boolean {
    return TEXT_MARK_TOOLS.has(tool);
}

const BASE_SCALE = 1.25;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 4;
const RENDER_AHEAD = 700;

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function clamp(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, n));
}

function isEnglishWord(text: string): boolean {
    return /^[A-Za-z][A-Za-z'’-]*$/.test(text.trim());
}

function hasLatinLetters(text: string): boolean {
    return /[A-Za-z]{2,}/.test(text);
}

function hasCjk(text: string): boolean {
    return /[\u3400-\u9fff]/.test(text);
}

const PDF_HIGHLIGHT_NAME = "syfe-pdf-selection";

/** 在 PDF.js 文本层里找到选区文本并用 CSS Custom Highlight API 标黄。 */
function applyPdfTextHighlight(textLayer: HTMLElement, selection: string): boolean {
    const queryNorm = String(selection || "").replace(/\s+/g, "").toLowerCase();
    if (!queryNorm) return false;
    const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
    const map: Array<{node: Text; offset: number}> = [];
    let hay = "";
    let current: Node | null;
    while ((current = walker.nextNode())) {
        const node = current as Text;
        const txt = node.textContent || "";
        for (let i = 0; i < txt.length; i++) {
            const ch = txt[i];
            if (/\s/.test(ch)) continue;
            const low = ch.toLowerCase();
            for (let k = 0; k < low.length; k++) {
                hay += low[k];
                map.push({node, offset: i});
            }
        }
    }
    if (!hay) return false;
    let start = hay.indexOf(queryNorm);
    let len = queryNorm.length;
    if (start < 0 && queryNorm.length > 32) {
        const short = queryNorm.slice(0, Math.min(48, queryNorm.length));
        start = hay.indexOf(short);
        len = short.length;
    }
    if (start < 0 || start + len > map.length) return false;
    const startPos = map[start];
    const endPos = map[start + len - 1];
    try {
        const range = document.createRange();
        range.setStart(startPos.node, startPos.offset);
        range.setEnd(endPos.node, Math.min(endPos.node.textContent?.length || endPos.offset + 1, endPos.offset + 1));
        const AnyWindow = window as any;
        const AnyCSS = (window as any).CSS;
        if (AnyCSS?.highlights && AnyWindow.Highlight) {
            AnyCSS.highlights.set(PDF_HIGHLIGHT_NAME, new AnyWindow.Highlight(range));
            return true;
        }
    } catch {
        return false;
    }
    return false;
}

function clearPdfTextHighlight(): void {
    try {
        (window as any).CSS?.highlights?.delete(PDF_HIGHLIGHT_NAME);
    } catch { /* ignore */ }
}

// ===== PDF++ 文本查找（跨页检索 + CSS Custom Highlight API 高亮当前页） =====
const PDF_SEARCH_HIGHLIGHT_NAME = "syfe-pdf-search";
const PDF_SEARCH_ACTIVE_HIGHLIGHT_NAME = "syfe-pdf-search-active";
type PdfSearchHit = {page: number; occurrence: number};

function normalizePdfSearchText(raw: string): string {
    let out = "";
    const text = String(raw || "");
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (/\s/.test(ch)) continue;
        out += ch.toLowerCase();
    }
    return out;
}

function buildPdfTextLayerMap(textLayer: HTMLElement): {hay: string; map: Array<{node: Text; offset: number}>} {
    const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
    const map: Array<{node: Text; offset: number}> = [];
    let hay = "";
    let current: Node | null;
    while ((current = walker.nextNode())) {
        const node = current as Text;
        const txt = node.textContent || "";
        for (let i = 0; i < txt.length; i++) {
            const ch = txt[i];
            if (/\s/.test(ch)) continue;
            const low = ch.toLowerCase();
            for (let k = 0; k < low.length; k++) {
                hay += low[k];
                map.push({node, offset: i});
            }
        }
    }
    return {hay, map};
}

function makePdfTextRange(map: Array<{node: Text; offset: number}>, start: number, length: number): Range | null {
    if (start < 0 || length <= 0 || start + length > map.length) return null;
    const startPos = map[start];
    const endPos = map[start + length - 1];
    if (!startPos || !endPos) return null;
    try {
        const range = document.createRange();
        range.setStart(startPos.node, startPos.offset);
        range.setEnd(endPos.node, Math.min(endPos.node.textContent?.length || endPos.offset + 1, endPos.offset + 1));
        return range;
    } catch {
        return null;
    }
}

function clearPdfSearchHighlights(): void {
    try {
        const highlights = (window as any).CSS?.highlights;
        highlights?.delete(PDF_SEARCH_HIGHLIGHT_NAME);
        highlights?.delete(PDF_SEARCH_ACTIVE_HIGHLIGHT_NAME);
    } catch { /* ignore */ }
}

function loadCitationFormat(): PdfCitationFormat {
    try {
        const stored = localStorage.getItem("syfe-pdf-cite-format");
        if (!stored) return "callout";
        return normalizePdfCitationFormat(stored);
    } catch {
        return "callout";
    }
}

function openTranslateDialog(plugin: any, text: string, context: string): void {
    const dlg = new Dialog({
        title: "AI 翻译",
        width: "580px",
        height: "66vh",
        content: `<div class="b3-dialog__content syfe-pdf-translate">
            <div class="syfe-pdf-translate__src">${escapeHTML(text.slice(0, 1200))}</div>
            <div class="syfe-pdf-translate__out" id="syfe-pdf-translate-out">正在请求模型…</div>
            <div class="syfe-pdf-translate__foot">
                <button class="b3-button b3-button--outline" id="syfe-pdf-translate-copy">复制译文</button>
                <button class="b3-button b3-button--cancel" id="syfe-pdf-translate-close">关闭</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const outEl = root.querySelector("#syfe-pdf-translate-out") as HTMLElement;
    root.querySelector("#syfe-pdf-translate-close")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-pdf-translate-copy")?.addEventListener("click", () => {
        const value = outEl.dataset.answer || "";
        if (!value) return;
        void navigator.clipboard.writeText(value).then(
            () => showMessage("已复制译文", 1600, "info"),
            () => showMessage("复制失败", 2200, "error"),
        );
    });

    void (async () => {
        try {
            if (!plugin) throw new Error("找不到插件实例，无法读取模型配置");
            const hub = await loadModelHub(plugin);
            const model = chatModel(hub);
            if (!model) throw new Error("还没有可用的对话模型，请先在「AI 模型管理」里配置");
            const toChinese = !hasCjk(text) || /[A-Za-z]{3,}/.test(text);
            const prompt = [
                `请把下面的划词内容翻译成${toChinese ? "简体中文" : "英文"}，只输出译文，不要解释：`,
                text.slice(0, 3000),
                context && context !== text ? `\n上下文（仅供理解，不要翻译）：\n${context.slice(0, 400)}` : "",
            ].filter(Boolean).join("\n");
            const answer = await chatCompletion(toAiConfig(model), [
                {role: "system", content: "你是精准的翻译助手，保留原文语气与专有名词，只输出译文。"},
                {role: "user", content: prompt},
            ], {temperature: 0.2});
            const clean = answer.trim();
            outEl.dataset.answer = clean;
            outEl.textContent = clean;
        } catch (err: any) {
            outEl.textContent = `翻译失败：${err?.message || String(err)}`;
        }
    })();
}

async function resolvePdfDestPage(doc: any, dest: any): Promise<number | null> {
    try {
        let explicit = dest;
        if (typeof explicit === "string") explicit = await doc.getDestination(explicit);
        if (!Array.isArray(explicit) || !explicit.length) return null;
        const ref = explicit[0];
        if (typeof ref === "number") return ref + 1;
        if (ref && typeof ref === "object") {
            if (typeof ref.pageIndex === "number") return ref.pageIndex + 1;
            try {
                const idx = await doc.getPageIndex(ref);
                if (typeof idx === "number") return idx + 1;
            } catch { /* ignore */ }
        }
    } catch { /* ignore */ }
    return null;
}

export function mountPdfJsViewer(opts: PdfViewerOptions): PdfViewerHandle {
    const {plugin, path, container} = opts;
    let loadingTask: any = null;
    let pdfjs: any = null;
    let pdfDoc: any = null;
    let pdfjsBaseUrl = "";
    let loadToken = 0;
    let destroyed = false;
    let slots: PageSlot[] = [];
    let state: PdfViewerState = {page: 1, total: 0, zoom: 1};
    let pageLabels: string[] = [];
    let rawPageLabels: string[] = [];
    let selectionBar: HTMLElement | null = null;
    let scrollTimer = 0;
    let observer: ResizeObserver | null = null;
    let viewerEl: HTMLElement | null = null;
    let pagesEl: HTMLElement | null = null;
    let shellEl: HTMLElement | null = null;
    let sidebarEl: HTMLElement | null = null;
    let sidebarBodyEl: HTMLElement | null = null;
    let sidebarMode: "thumbnails" | "outline" | null = null;
    let thumbObserver: IntersectionObserver | null = null;
    let sidebarToken = 0;
    let outlineCache: PdfOutlineEntry[] | null = null;
    let searchBarEl: HTMLElement | null = null;
    let searchInputEl: HTMLInputElement | null = null;
    let searchCountEl: HTMLElement | null = null;
    let searchQuery = "";
    let searchHits: PdfSearchHit[] = [];
    let searchIndex = -1;
    let searchRunToken = 0;
    let searchDebounceTimer = 0;
    let searchJumpTimer = 0;
    let activeSearchRange: Range | null = null;
    const pageSearchTextCache = new Map<number, string>();
    let autoFocusEnabled = loadPdfBoolPref(PDF_AUTO_FOCUS_KEY, false);
    let autoPasteEnabled = loadPdfBoolPref(PDF_AUTO_PASTE_KEY, false);
    let onPageRenderedSearchHook: (() => void) | null = null;
    let syncSidebarActiveHook: () => void = () => { /* assigned after sidebar helpers */ };
    let citationFormat: PdfCitationFormat = loadCitationFormat();
    const onPdfSettingsChanged = (ev: Event) => {
        const detail = (ev as CustomEvent)?.detail;
        if (!detail?.selectionFormat) return;
        citationFormat = normalizePdfCitationFormat(detail.selectionFormat);
        document.querySelectorAll<HTMLSelectElement>(".syfe-pdfview-selbar [data-sel-format]").forEach(sel => {
            sel.value = citationFormat;
        });
    };
    window.addEventListener("syfe:pdf-settings-changed", onPdfSettingsChanged);
    let lastSelection: {page: number; text: string} = {page: 1, text: ""};
    const revealTimers: number[] = [];
    const clearRevealTimers = () => {
        for (const id of revealTimers.splice(0)) {
            window.clearTimeout(id);
        }
    };

    const pageLabelFor = (page: number): string => {
        const label = pageLabels[Math.max(0, page - 1)];
        return label && String(label).trim() ? String(label) : String(page);
    };

    const emitState = () => {
        opts.onState?.({...state, pageLabel: pageLabelFor(state.page)});
        syncSidebarActiveHook();
    };

    const hideSelectionBar = () => {
        if (selectionBar) {
            selectionBar.remove();
            selectionBar = null;
        }
    };

    // ==================== PDF 标注编辑（office-suite 按功能并入） ====================
    let pdfLibDoc: PDFDocument | null = null;
    let pdfLibAvailable = false;
    let annotations: PdfAnnotation[] = [];
    let selectedAnnotationId: string | null = null;
    let currentTool: PdfTool = "select";
    let currentColor = "#ffd400";
    let currentWidth = 2;
    let rectSelectArmed = false;
    let activeRectSelect: {
        slot: PageSlot;
        pointerId: number;
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        preview: HTMLElement;
    } | null = null;
    let autoCopyEnabled = (() => {
        try { return localStorage.getItem("syfe-pdf-autocopy") === "1"; } catch { return false; }
    })();
    let toolbarEl: HTMLElement | null = null;
    let statusEl: HTMLElement | null = null;
    let savingAnnotations = false;
    let annotEditorEl: HTMLElement | null = null;
    let annotPopoverEl: HTMLElement | null = null;
    let annotPopoverAnnotId: string | null = null;
    let annotPopoverAnchorEl: HTMLElement | null = null;
    let currentBytes: Uint8Array | null = null;
    let readerTheme: PdfReaderTheme = loadReaderTheme();
    let undoBusy = false;
    let autoSaveEnabled = loadAutoSavePref();
    let autoSaveTimer = 0;
    let customProfiles: PdfColorSchemeProfile[] = [];
    let activeScheme: PdfColorSchemeProfile = ZOTERO_DEFAULT_PROFILE;
    const PDF_PROFILES_STORAGE_KEY = "syfe-pdf-color-profiles";
    const PDF_FILE_SCHEMES_STORAGE_KEY = "syfe-pdf-file-schemes";
    const cloneSchemeProfile = (profile: PdfColorSchemeProfile, overrides: Partial<PdfColorSchemeProfile> = {}): PdfColorSchemeProfile => ({
        id: profile.id,
        name: profile.name,
        description: profile.description,
        isBuiltIn: profile.isBuiltIn,
        modifiedAt: profile.modifiedAt,
        colors: (profile.colors || []).map(color => ({
            id: color.id,
            hex: normalizeHexColor(color.hex),
            name: color.name,
            tag: color.tag,
            rgb: color.rgb ? [color.rgb[0], color.rgb[1], color.rgb[2]] as [number, number, number] : hexToRgb(color.hex),
        })),
        ...overrides,
    });
    const loadCustomProfilesFromStorage = (): PdfColorSchemeProfile[] => {
        try {
            const raw = JSON.parse(localStorage.getItem(PDF_PROFILES_STORAGE_KEY) || "[]");
            if (!Array.isArray(raw)) return [];
            return raw
                .filter(item => item && typeof item === "object")
                .map((item, idx) => ensureValidPdfColorProfile(item, `custom-${idx}`))
                .filter(profile => !BUILT_IN_PDF_COLOR_PROFILES.some(builtin => builtin.id === profile.id));
        } catch {
            return [];
        }
    };
    const loadSchemeForPath = (): PdfColorSchemeProfile => {
        try {
            const map = JSON.parse(localStorage.getItem(PDF_FILE_SCHEMES_STORAGE_KEY) || "{}");
            const raw = map && typeof map === "object" ? map[path] : null;
            if (raw) return ensureValidPdfColorProfile(raw, `file_scheme_${Date.now()}`);
        } catch { /* ignore */ }
        return cloneSchemeProfile(ZOTERO_DEFAULT_PROFILE);
    };
    const persistCustomProfiles = () => {
        try { localStorage.setItem(PDF_PROFILES_STORAGE_KEY, JSON.stringify(customProfiles)); } catch { /* ignore */ }
    };
    const persistSchemeForPath = (scheme: PdfColorSchemeProfile) => {
        try {
            const raw = JSON.parse(localStorage.getItem(PDF_FILE_SCHEMES_STORAGE_KEY) || "{}");
            const map = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
            map[path] = scheme;
            localStorage.setItem(PDF_FILE_SCHEMES_STORAGE_KEY, JSON.stringify(map));
        } catch { /* ignore */ }
    };
    const allColorProfiles = (): PdfColorSchemeProfile[] => [...BUILT_IN_PDF_COLOR_PROFILES, ...customProfiles];
    customProfiles = loadCustomProfilesFromStorage();
    activeScheme = loadSchemeForPath();
    if (!activeScheme.colors.some(color => normalizeHexColor(color.hex) === normalizeHexColor(currentColor))) {
        currentColor = activeScheme.colors[0]?.hex || currentColor;
    }
    type UndoAction =
        | {kind: "annot-add"; annot: PdfAnnotation}
        | {kind: "annot-delete"; annot: PdfAnnotation}
        | {kind: "annot-modify"; id: string; beforeContents: string; afterContents: string; beforeColor?: [number, number, number]; afterColor?: [number, number, number]}
        | {kind: "pages"; before: Uint8Array; after: Uint8Array; beforePage: number; afterPage: number; label: string};
    let undoStack: UndoAction[] = [];
    let redoStack: UndoAction[] = [];
    let activeDraw: {
        tool: PdfTool;
        slot: PageSlot;
        pointerId: number;
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        points: Array<{x: number; y: number}>;
    } | null = null;

    const cloneAnnotation = (annot: PdfAnnotation): PdfAnnotation => ({
        ...annot,
        color: [...annot.color] as [number, number, number],
        rect: [...annot.rect] as [number, number, number, number],
        quadPoints: annot.quadPoints ? [...annot.quadPoints] : undefined,
        paths: annot.paths ? annot.paths.map(stroke => stroke.map(pt => [pt[0], pt[1]] as [number, number])) : undefined,
        linePoints: annot.linePoints ? [...annot.linePoints] as unknown as [number, number, number, number] : undefined,
        ref: undefined,
    });

    const pushUndo = (action: UndoAction) => {
        undoStack.push(action);
        redoStack = [];
        if (undoStack.length > 80) undoStack.shift();
        updateToolbarState();
    };

    const selectedAnnotation = (): PdfAnnotation | null => {
        if (!selectedAnnotationId) return null;
        return annotations.find(a => a.id === selectedAnnotationId) || null;
    };

    const updateToolbarState = (customStatus?: string) => {
        if (!toolbarEl) return;
        toolbarEl.querySelectorAll<HTMLElement>("[data-pdf-tool]").forEach(btn => {
            btn.classList.toggle("is-active", btn.dataset.pdfTool === currentTool);
        });
        const editBtn = toolbarEl.querySelector("[data-pdf-action='edit']") as HTMLButtonElement | null;
        const delBtn = toolbarEl.querySelector("[data-pdf-action='delete']") as HTMLButtonElement | null;
        const hasSel = !!selectedAnnotation();
        if (editBtn) editBtn.disabled = !hasSel;
        if (delBtn) delBtn.disabled = !hasSel;
        const undoBtn = toolbarEl.querySelector("[data-pdf-action='undo']") as HTMLButtonElement | null;
        const redoBtn = toolbarEl.querySelector("[data-pdf-action='redo']") as HTMLButtonElement | null;
        if (undoBtn) undoBtn.disabled = undoBusy || !undoStack.length;
        if (redoBtn) redoBtn.disabled = undoBusy || !redoStack.length;
        const themeSelect = toolbarEl.querySelector("[data-pdf-theme]") as HTMLSelectElement | null;
        if (themeSelect && themeSelect.value !== readerTheme) themeSelect.value = readerTheme;
        const colorInput = toolbarEl.querySelector("[data-pdf-color]") as HTMLInputElement | null;
        if (colorInput && colorInput.value.toLowerCase() !== currentColor.toLowerCase()) colorInput.value = currentColor;
        const widthSelect = toolbarEl.querySelector("[data-pdf-width]") as HTMLSelectElement | null;
        if (widthSelect) widthSelect.value = String(currentWidth);
        const schemeSelect = toolbarEl.querySelector("[data-pdf-scheme]") as HTMLSelectElement | null;
        if (schemeSelect && schemeSelect.value !== activeScheme.id) schemeSelect.value = activeScheme.id;
        toolbarEl.querySelectorAll<HTMLElement>("[data-pdf-swatch]").forEach(dot => {
            dot.classList.toggle("is-active", normalizeHexColor(dot.dataset.pdfSwatch || "") === normalizeHexColor(currentColor));
        });
        const autoBtn = toolbarEl.querySelector("[data-pdf-action='autosave']") as HTMLElement | null;
        if (autoBtn) {
            autoBtn.textContent = `自动保存: ${autoSaveEnabled ? "开" : "关"}`;
            autoBtn.classList.toggle("is-active", autoSaveEnabled);
        }
        const autoCopyBtn = toolbarEl.querySelector("[data-pdf-action='auto-copy']") as HTMLElement | null;
        if (autoCopyBtn) {
            autoCopyBtn.textContent = `选择即复制: ${autoCopyEnabled ? "开" : "关"}`;
            autoCopyBtn.classList.toggle("is-active", autoCopyEnabled);
        }
        const autoFocusBtn = toolbarEl.querySelector("[data-pdf-action='auto-focus']") as HTMLElement | null;
        if (autoFocusBtn) {
            autoFocusBtn.textContent = `自动聚焦: ${autoFocusEnabled ? "开" : "关"}`;
            autoFocusBtn.classList.toggle("is-active", autoFocusEnabled);
        }
        const autoPasteBtn = toolbarEl.querySelector("[data-pdf-action='auto-paste']") as HTMLElement | null;
        if (autoPasteBtn) {
            autoPasteBtn.textContent = `自动粘贴: ${autoPasteEnabled ? "开" : "关"}`;
            autoPasteBtn.classList.toggle("is-active", autoPasteEnabled);
        }
        toolbarEl.querySelectorAll<HTMLElement>("[data-pdf-action='thumb-sidebar'], [data-pdf-action='outline-sidebar']").forEach(btn => {
            const mode = btn.dataset.pdfAction === "thumb-sidebar" ? "thumbnails" : "outline";
            btn.classList.toggle("is-active", sidebarMode === mode);
        });
        const searchBtn = toolbarEl.querySelector("[data-pdf-action='search']") as HTMLElement | null;
        if (searchBtn) searchBtn.classList.toggle("is-active", !!searchBarEl && !searchBarEl.hidden);
        const rectSelBtn = toolbarEl.querySelector("[data-pdf-action='rect-select']") as HTMLElement | null;
        if (rectSelBtn) rectSelBtn.classList.toggle("is-active", rectSelectArmed);
        if (toolbarEl) toolbarEl.classList.toggle("is-rect-selecting", rectSelectArmed);
        if (statusEl) {
            if (customStatus) {
                statusEl.textContent = customStatus;
            } else if (!pdfLibAvailable) {
                statusEl.textContent = "只读预览（PDF 写入不可用）";
            } else if (savingAnnotations) {
                statusEl.textContent = "正在保存…";
            } else {
                statusEl.textContent = annotations.length ? `${annotations.length} 条标注` : "未保存修改";
            }
        }
    };

    const renderSchemeControls = () => {
        if (!toolbarEl) return;
        const profiles = allColorProfiles();
        const schemeSelect = toolbarEl.querySelector("[data-pdf-scheme]") as HTMLSelectElement | null;
        if (schemeSelect) {
            const hasActive = profiles.some(profile => profile.id === activeScheme.id);
            schemeSelect.innerHTML = profiles.map(profile => `<option value="${escapeHTML(profile.id)}">${escapeHTML(profile.name)}</option>`).join("")
                + (hasActive ? "" : `<option value="${escapeHTML(activeScheme.id)}">${escapeHTML(activeScheme.name)}</option>`);
            schemeSelect.value = activeScheme.id;
        }
        const swatchesEl = toolbarEl.querySelector("[data-pdf-swatches]") as HTMLElement | null;
        if (swatchesEl) {
            swatchesEl.innerHTML = activeScheme.colors.map(color => {
                const active = normalizeHexColor(color.hex) === normalizeHexColor(currentColor) ? " is-active" : "";
                const tip = `${color.name}${color.tag ? ` · ${color.tag}` : ""}`;
                return `<button type="button" class="syfe-pdfview-swatch${active}" data-pdf-swatch="${escapeHTML(color.hex)}" title="${escapeHTML(tip)}" style="background:${escapeHTML(color.hex)}"></button>`;
            }).join("");
        }
        updateToolbarState();
    };

    const setCurrentColor = (hex: string) => {
        currentColor = normalizeHexColor(hex);
        if (toolbarEl) {
            toolbarEl.querySelectorAll<HTMLElement>("[data-pdf-swatch]").forEach(dot => {
                dot.classList.toggle("is-active", normalizeHexColor(dot.dataset.pdfSwatch || "") === normalizeHexColor(currentColor));
            });
        }
        updateToolbarState();
    };

    const applySchemeToCurrent = (scheme: PdfColorSchemeProfile, message?: string) => {
        activeScheme = cloneSchemeProfile(scheme);
        persistSchemeForPath(activeScheme);
        if (!activeScheme.colors.some(color => normalizeHexColor(color.hex) === normalizeHexColor(currentColor))) {
            currentColor = activeScheme.colors[0]?.hex || currentColor;
        }
        renderSchemeControls();
        if (message) showMessage(message, 2000, "info");
    };

    const openSchemeEditor = () => {
        openPdfColorSchemeDialog({
            fileName: basename(path),
            currentScheme: activeScheme,
            availableProfiles: allColorProfiles(),
            onApply: scheme => applySchemeToCurrent(scheme, `已应用配色方案：${scheme.name}`),
            onSaveAsTemplate: profile => {
                customProfiles = [...customProfiles.filter(item => item.id !== profile.id), profile];
                persistCustomProfiles();
                applySchemeToCurrent(profile, `已保存模板方案：${profile.name}`);
            },
        });
    };

    const closeAnnotEditor = () => {
        if (annotEditorEl) {
            annotEditorEl.remove();
            annotEditorEl = null;
        }
    };

    const openAnnotEditor = (
        anchor: {left: number; top: number; bottom: number},
        initial: string,
        placeholder: string,
        onSave: (value: string) => void,
    ) => {
        closeAnnotEditor();
        const panel = document.createElement("div");
        panel.className = "syfe-pdf-annot-editor";
        panel.innerHTML = `<textarea class="b3-text-field syfe-pdf-annot-editor__input" placeholder="${escapeHTML(placeholder)}"></textarea>
            <div class="syfe-pdf-annot-editor__foot">
                <button class="b3-button b3-button--outline" data-editor-cancel>取消</button>
                <button class="b3-button" data-editor-save>确定</button>
            </div>`;
        document.body.appendChild(panel);
        annotEditorEl = panel;
        const textarea = panel.querySelector("textarea") as HTMLTextAreaElement;
        textarea.value = initial || "";
        const left = clamp(anchor.left, 8, Math.max(8, window.innerWidth - 280));
        let top = anchor.bottom + 6;
        if (top > window.innerHeight - 190) top = Math.max(8, anchor.top - 176);
        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
        const commit = () => {
            const value = textarea.value.trim();
            if (!value) {
                showMessage("批注文字不能为空", 1800, "error");
                textarea.focus();
                return;
            }
            closeAnnotEditor();
            onSave(value);
        };
        panel.addEventListener("mousedown", e => e.stopPropagation());
        panel.addEventListener("pointerdown", e => e.stopPropagation());
        panel.querySelector("[data-editor-cancel]")?.addEventListener("click", closeAnnotEditor);
        panel.querySelector("[data-editor-save]")?.addEventListener("click", commit);
        textarea.addEventListener("keydown", e => {
            if (e.key === "Escape") {
                e.preventDefault();
                closeAnnotEditor();
            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                commit();
            }
        });
        window.setTimeout(() => textarea.focus(), 0);
    };

    const pdfRectToViewportBox = (viewport: any, rect: PdfRectTuple) => {
        const [llx, lly, urx, ury] = normalizePdfRect(rect);
        const pts = [
            viewport.convertToViewportPoint(llx, lly),
            viewport.convertToViewportPoint(urx, ury),
            viewport.convertToViewportPoint(llx, ury),
            viewport.convertToViewportPoint(urx, lly),
        ];
        const xs = pts.map(p => Number(p[0]) || 0);
        const ys = pts.map(p => Number(p[1]) || 0);
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        return {left, top, width: Math.max(1, Math.max(...xs) - left), height: Math.max(1, Math.max(...ys) - top)};
    };

    const quadToViewportBox = (viewport: any, quad: number[]) => {
        const xs: number[] = [];
        const ys: number[] = [];
        for (let i = 0; i + 1 < quad.length; i += 2) {
            const p = viewport.convertToViewportPoint(quad[i], quad[i + 1]);
            xs.push(Number(p[0]) || 0);
            ys.push(Number(p[1]) || 0);
        }
        if (!xs.length) return {left: 0, top: 0, width: 1, height: 1};
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        return {left, top, width: Math.max(1, Math.max(...xs) - left), height: Math.max(1, Math.max(...ys) - top)};
    };

    const markSelectedElement = (el: HTMLElement, annot: PdfAnnotation) => {
        el.classList.toggle("is-selected", annot.id === selectedAnnotationId);
        el.dataset.annotId = annot.id;
        el.classList.add("syfe-pdf-annot");
    };

    const renderAnnotationsForSlot = (slot: PageSlot | undefined) => {
        if (!slot) return;
        const layer = slot.annotLayer;
        layer.innerHTML = "";
        const viewport = slot.viewport;
        if (!viewport) return;
        const pageAnnotations = annotations.filter(a => a.pageIndex === slot.index - 1);
        for (const annot of pageAnnotations) {
            if (annot.type === "ink") {
                const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                svg.setAttribute("class", "syfe-pdf-annot-vector");
                const paths = annot.paths || [];
                for (const stroke of paths) {
                    if (stroke.length < 1) continue;
                    const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
                    poly.setAttribute("points", stroke.map(([x, y]) => {
                        const p = viewport.convertToViewportPoint(x, y);
                        return `${Number(p[0]).toFixed(2)},${Number(p[1]).toFixed(2)}`;
                    }).join(" "));
                    poly.setAttribute("fill", "none");
                    poly.setAttribute("stroke", rgbToHex(annot.color));
                    poly.setAttribute("stroke-width", String(Math.max(0.8, (annot.strokeWidth || 2) * (viewport.scale || 1))));
                    poly.setAttribute("stroke-linecap", "round");
                    poly.setAttribute("stroke-linejoin", "round");
                    poly.setAttribute("opacity", String(annot.opacity ?? 1));
                    svg.appendChild(poly);
                }
                layer.appendChild(svg);
                const box = pdfRectToViewportBox(viewport, annot.rect);
                const hit = document.createElement("div");
                hit.className = "syfe-pdf-annot-hit";
                markSelectedElement(hit, annot);
                hit.title = annot.contents || "手绘标注";
                hit.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${Math.max(8, box.width)}px;height:${Math.max(8, box.height)}px;pointer-events:auto;`;
                layer.appendChild(hit);
                continue;
            }
            if (annot.type === "highlight" || annot.type === "underline") {
                const group = document.createElement("div");
                group.className = "syfe-pdf-annot-group";
                const quad = annot.quadPoints && annot.quadPoints.length >= 8
                    ? annot.quadPoints
                    : (() => {
                        const [llx, lly, urx, ury] = normalizePdfRect(annot.rect);
                        return [llx, ury, urx, ury, llx, lly, urx, lly];
                    })();
                for (let i = 0; i + 7 < quad.length; i += 8) {
                    const box = quadToViewportBox(viewport, quad.slice(i, i + 8));
                    const qel = document.createElement("div");
                    markSelectedElement(qel, annot);
                    qel.title = annot.contents || (annot.type === "highlight" ? "高亮" : "下划线");
                    if (annot.type === "highlight") {
                        qel.classList.add("syfe-pdf-annot--highlight");
                        qel.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;background:${rgbaCss(annot.color, annot.opacity ?? 0.42)};mix-blend-mode:multiply;border-radius:2px;pointer-events:auto;`;
                    } else {
                        qel.classList.add("syfe-pdf-annot--underline");
                        qel.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;border-bottom:${Math.max(1.5, (annot.strokeWidth || 1.5) * (viewport.scale || 1))}px solid ${rgbToHex(annot.color)};box-sizing:border-box;pointer-events:auto;`;
                    }
                    group.appendChild(qel);
                }
                layer.appendChild(group);
                continue;
            }
            if (annot.type === "note") {
                const box = pdfRectToViewportBox(viewport, annot.rect);
                const el = document.createElement("div");
                markSelectedElement(el, annot);
                el.classList.add("syfe-pdf-annot--note");
                el.title = annot.contents || "便签";
                const w = Math.max(20, Math.min(34, box.width));
                const h = Math.max(20, Math.min(34, box.height));
                el.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${w}px;height:${h}px;background:${rgbToHex(annot.color)};border:1px solid rgba(0,0,0,.35);border-radius:4px;box-shadow:0 1px 3px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center;font-size:13px;line-height:1;cursor:pointer;pointer-events:auto;user-select:none;`;
                el.textContent = "📝";
                layer.appendChild(el);
                continue;
            }
            if (annot.type === "freetext") {
                const box = pdfRectToViewportBox(viewport, annot.rect);
                const el = document.createElement("div");
                markSelectedElement(el, annot);
                el.classList.add("syfe-pdf-annot--freetext");
                el.title = annot.contents || "文本";
                const fontSize = Math.max(9, (annot.fontSize || 12) * (viewport.scale || 1));
                el.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;color:${rgbToHex(annot.color)};font-size:${fontSize}px;line-height:1.25;white-space:pre-wrap;word-break:break-word;overflow:hidden;background:rgba(255,255,255,.82);border:1px solid ${rgbToHex(annot.color)};border-radius:2px;padding:1px 3px;box-sizing:border-box;cursor:pointer;pointer-events:auto;`;
                el.textContent = annot.contents || "";
                layer.appendChild(el);
                continue;
            }
            // square / circle / line 矢量形状
            const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            svg.setAttribute("class", "syfe-pdf-annot-vector");
            const stroke = rgbToHex(annot.color);
            const sw = Math.max(0.8, (annot.strokeWidth || 2) * (viewport.scale || 1));
            let hitBox: {left: number; top: number; width: number; height: number};
            if (annot.type === "line") {
                const lp = annot.linePoints || [annot.rect[0], annot.rect[1], annot.rect[2], annot.rect[3]];
                const p1 = viewport.convertToViewportPoint(lp[0], lp[1]);
                const p2 = viewport.convertToViewportPoint(lp[2], lp[3]);
                const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
                line.setAttribute("x1", String(p1[0]));
                line.setAttribute("y1", String(p1[1]));
                line.setAttribute("x2", String(p2[0]));
                line.setAttribute("y2", String(p2[1]));
                line.setAttribute("stroke", stroke);
                line.setAttribute("stroke-width", String(sw));
                line.setAttribute("stroke-linecap", "round");
                svg.appendChild(line);
                const minX = Math.min(Number(p1[0]), Number(p2[0]));
                const minY = Math.min(Number(p1[1]), Number(p2[1]));
                hitBox = {
                    left: minX - 5,
                    top: minY - 5,
                    width: Math.abs(Number(p2[0]) - Number(p1[0])) + 10,
                    height: Math.abs(Number(p2[1]) - Number(p1[1])) + 10,
                };
            } else {
                const box = pdfRectToViewportBox(viewport, annot.rect);
                if (annot.type === "square") {
                    const rectEl = document.createElementNS("http://www.w3.org/2000/svg", "rect");
                    rectEl.setAttribute("x", String(box.left));
                    rectEl.setAttribute("y", String(box.top));
                    rectEl.setAttribute("width", String(box.width));
                    rectEl.setAttribute("height", String(box.height));
                    rectEl.setAttribute("fill", "none");
                    rectEl.setAttribute("stroke", stroke);
                    rectEl.setAttribute("stroke-width", String(sw));
                    svg.appendChild(rectEl);
                } else {
                    const ellipse = document.createElementNS("http://www.w3.org/2000/svg", "ellipse");
                    ellipse.setAttribute("cx", String(box.left + box.width / 2));
                    ellipse.setAttribute("cy", String(box.top + box.height / 2));
                    ellipse.setAttribute("rx", String(box.width / 2));
                    ellipse.setAttribute("ry", String(box.height / 2));
                    ellipse.setAttribute("fill", "none");
                    ellipse.setAttribute("stroke", stroke);
                    ellipse.setAttribute("stroke-width", String(sw));
                    svg.appendChild(ellipse);
                }
                hitBox = box;
            }
            layer.appendChild(svg);
            const hit = document.createElement("div");
            hit.className = "syfe-pdf-annot-hit";
            markSelectedElement(hit, annot);
            hit.title = annot.contents || ({square: "矩形", circle: "椭圆", line: "直线"} as Record<string, string>)[annot.type] || "形状";
            hit.style.cssText = `position:absolute;left:${hitBox.left}px;top:${hitBox.top}px;width:${Math.max(8, hitBox.width)}px;height:${Math.max(8, hitBox.height)}px;pointer-events:auto;`;
            layer.appendChild(hit);
        }
    };

    const refreshOverlayForPage = (pageIndex: number) => {
        renderAnnotationsForSlot(slots[pageIndex]);
    };

    const refreshAllOverlays = () => {
        for (const slot of slots) renderAnnotationsForSlot(slot);
    };

    const pushAnnotation = (annot: PdfAnnotation, message?: string, recordUndo = true) => {
        const snapshot = cloneAnnotation(annot);
        if (pdfLibAvailable && pdfLibDoc) {
            try {
                addAnnotationToPdf(pdfLibDoc, annot);
            } catch (err: any) {
                showMessage(`标注写入 PDF 文档失败：${err?.message || String(err)}`, 2600, "error");
            }
        }
        annotations.push(annot);
        selectedAnnotationId = annot.id;
        if (recordUndo) pushUndo({kind: "annot-add", annot: snapshot});
        refreshOverlayForPage(annot.pageIndex);
        updateToolbarState();
        if (recordUndo) scheduleAutoSave();
        if (message) showMessage(message, 1600, "info");
    };

    const eraseAnnotation = (annot: PdfAnnotation, message = "已擦除标注") => {
        if (annotPopoverAnnotId === annot.id) closeAnnotPopover();
        const snapshot = cloneAnnotation(annot);
        if (pdfLibAvailable && pdfLibDoc) {
            try {
                removeAnnotationFromPdf(pdfLibDoc, annot);
            } catch { /* ignore */ }
        }
        annotations = annotations.filter(a => a.id !== annot.id);
        if (selectedAnnotationId === annot.id) selectedAnnotationId = null;
        pushUndo({kind: "annot-delete", annot: snapshot});
        refreshOverlayForPage(annot.pageIndex);
        updateToolbarState();
        scheduleAutoSave();
        showMessage(message, 1600, "info");
    };

    const deleteSelectedAnnotation = () => {
        const annot = selectedAnnotation();
        if (!annot) return;
        eraseAnnotation(annot, autoSaveEnabled ? "已删除标注" : "已删除标注，点击「保存到 PDF」写回文件");
    };

    const editSelectedAnnotation = () => {
        const annot = selectedAnnotation();
        if (!annot) return;
        const el = Array.from(pagesEl?.querySelectorAll<HTMLElement>("[data-annot-id]") || [])
            .find(item => item.dataset.annotId === annot.id) || null;
        const r = el?.getBoundingClientRect();
        const anchor = r
            ? {left: r.left, top: r.top, bottom: r.bottom}
            : {left: window.innerWidth / 2 - 120, top: 140, bottom: 140};
        const beforeContents = annot.contents || "";
        openAnnotEditor(anchor, beforeContents, "输入批注文字…", value => {
            if (value === beforeContents) return;
            annot.contents = value;
            if (pdfLibAvailable && pdfLibDoc) {
                try {
                    updateAnnotationInPdf(pdfLibDoc, annot);
                } catch { /* ignore */ }
            }
            pushUndo({kind: "annot-modify", id: annot.id, beforeContents, afterContents: value});
            refreshOverlayForPage(annot.pageIndex);
            updateToolbarState();
            scheduleAutoSave();
        });
    };

    const findAnnotElementById = (id: string): HTMLElement | null => {
        return Array.from(pagesEl?.querySelectorAll<HTMLElement>("[data-annot-id]") || [])
            .find(item => item.dataset.annotId === id) || null;
    };

    const formatAnnotDate = (value?: string): string => {
        if (!value) return "刚刚";
        const direct = new Date(value);
        if (!Number.isNaN(direct.getTime())) {
            return direct.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
        }
        const pdfDate = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/.exec(value);
        if (pdfDate) return `${pdfDate[3]}-${pdfDate[2]} ${pdfDate[4] || "00"}:${pdfDate[5] || "00"}`;
        return value.slice(0, 16);
    };

    const annotTypeTitle = (annot: PdfAnnotation): string => {
        if (annot.type === "highlight") return "高亮批注";
        if (annot.type === "underline") return "下划线圈注";
        if (annot.type === "note") return "便签";
        if (annot.type === "freetext") return "文本框";
        if (annot.type === "ink") return "手绘标注";
        return "形状标注";
    };

    const updateAnnotPopoverPosition = () => {
        if (!annotPopoverEl) return;
        const anchorEl = annotPopoverAnchorEl && annotPopoverAnchorEl.isConnected
            ? annotPopoverAnchorEl
            : findAnnotElementById(annotPopoverAnnotId || "");
        if (!anchorEl) return;
        const r = anchorEl.getBoundingClientRect();
        const pw = annotPopoverEl.offsetWidth || 320;
        const ph = annotPopoverEl.offsetHeight || 260;
        const margin = 16;
        let left = r.right + 12;
        if (left + pw > window.innerWidth - margin) left = r.left - pw - 12;
        if (left < margin) left = Math.max(margin, window.innerWidth - pw - margin);
        let top = r.top - 12;
        if (top + ph > window.innerHeight - margin) top = window.innerHeight - ph - margin;
        if (top < margin) top = margin;
        annotPopoverEl.style.left = `${Math.round(left)}px`;
        annotPopoverEl.style.top = `${Math.round(top)}px`;
    };

    const onAnnotPopoverKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape" && annotPopoverEl) {
            e.preventDefault();
            closeAnnotPopover();
        }
    };

    function closeAnnotPopover() {
        if (annotPopoverEl) {
            annotPopoverEl.remove();
            annotPopoverEl = null;
        }
        annotPopoverAnnotId = null;
        annotPopoverAnchorEl = null;
        window.removeEventListener("keydown", onAnnotPopoverKeyDown, true);
        window.removeEventListener("scroll", updateAnnotPopoverPosition, true);
        window.removeEventListener("resize", updateAnnotPopoverPosition);
    }

    const openAnnotPopover = (annot: PdfAnnotation, anchorEl?: HTMLElement | null) => {
        closeAnnotPopover();
        selectedAnnotationId = annot.id;
        annotPopoverAnnotId = annot.id;
        annotPopoverAnchorEl = anchorEl || findAnnotElementById(annot.id);

        // 兼容旧标注：此前高亮/下划线把原文放在 contents 中，这里迁移到 highlightedText
        const isMark = annot.type === "highlight" || annot.type === "underline";
        if (isMark && !annot.highlightedText && annot.contents) {
            annot.highlightedText = annot.contents;
            annot.contents = "";
            if (pdfLibAvailable && pdfLibDoc) {
                try { updateAnnotationInPdf(pdfLibDoc, annot); } catch { /* ignore */ }
            }
        }
        const quote = isMark ? String(annot.highlightedText || "") : "";
        const tagged = findTagForColor(activeScheme, annot.color);
        const activeHex = normalizeHexColor(rgbToHex(annot.color));
        const panel = document.createElement("div");
        panel.className = "syfe-pdf-popover";
        panel.dataset.pdfPopover = "1";
        panel.dataset.annotIdPopover = annot.id;
        panel.innerHTML = `
            <div class="syfe-pdf-popover__head">
                <span class="syfe-pdf-popover__dot" data-pop-dot style="background:${escapeHTML(activeHex)}"></span>
                <span class="syfe-pdf-popover__type">${escapeHTML(annotTypeTitle(annot))}</span>
                <span class="syfe-pdf-popover__tag${tagged?.tag ? "" : " is-hidden"}" data-pop-tag style="color:${escapeHTML(tagged?.hex || activeHex)};border-color:${escapeHTML(tagged?.hex || activeHex)}">${escapeHTML(tagged?.tag || "")}</span>
                <span class="syfe-pdf-popover__meta">${escapeHTML(annot.author || "User")} · ${escapeHTML(formatAnnotDate(annot.modifiedAt || annot.createdAt))}</span>
                <button type="button" class="syfe-pdf-popover__close" data-pop-close title="关闭 (Esc)">✕</button>
            </div>
            ${quote ? `<div class="syfe-pdf-popover__quote-wrap">
                <div class="syfe-pdf-popover__quote">“${escapeHTML(quote)}”</div>
                <button type="button" class="syfe-pdf-popover__btn syfe-pdf-popover__copy" data-pop-copy-quote>复制原文</button>
            </div>` : ""}
            <div class="syfe-pdf-popover__body">
                <textarea class="b3-text-field syfe-pdf-popover__textarea" data-pop-text rows="3" placeholder="添加批注或评论…"></textarea>
                <div class="syfe-pdf-popover__colors" data-pop-colors>
                    ${activeScheme.colors.map(color => {
                        const hex = normalizeHexColor(color.hex);
                        const tip = `${color.name}${color.tag ? ` · ${color.tag}` : ""}`;
                        return `<button type="button" class="syfe-pdf-popover__swatch${hex === activeHex ? " is-selected" : ""}" data-pop-color="${escapeHTML(hex)}" title="${escapeHTML(tip)}" style="background:${escapeHTML(hex)}"></button>`;
                    }).join("")}
                </div>
                <div class="syfe-pdf-popover__link-section">
                    <div class="syfe-pdf-popover__link-label">关联笔记</div>
                    <div class="syfe-pdf-popover__link-row">
                        <input class="b3-text-field syfe-pdf-popover__link-input" data-pop-link-input type="text" spellcheck="false" placeholder="例如 /data/Notes/Summary.md" value="${escapeHTML(annot.linkedNote || "")}">
                        <button type="button" class="b3-button b3-button--outline syfe-pdf-popover__btn" data-pop-link-action>${annot.linkedNote ? "打开笔记" : "创建笔记"}</button>
                    </div>
                </div>
                <div class="syfe-pdf-popover__footer">
                    <button type="button" class="syfe-pdf-popover__delete" data-pop-delete>删除标注</button>
                </div>
            </div>`;
        document.body.appendChild(panel);
        annotPopoverEl = panel;
        const textarea = panel.querySelector("[data-pop-text]") as HTMLTextAreaElement;
        const dotEl = panel.querySelector("[data-pop-dot]") as HTMLElement;
        const tagEl = panel.querySelector("[data-pop-tag]") as HTMLElement;
        const linkInput = panel.querySelector("[data-pop-link-input]") as HTMLInputElement;
        const linkBtn = panel.querySelector("[data-pop-link-action]") as HTMLButtonElement;
        let lastContents = annot.contents;
        textarea.value = annot.contents;
        const persistAnnotation = () => {
            annot.modifiedAt = new Date().toISOString();
            if (pdfLibAvailable && pdfLibDoc) {
                try { updateAnnotationInPdf(pdfLibDoc, annot); } catch { /* ignore */ }
            }
            scheduleAutoSave();
        };
        panel.addEventListener("mousedown", e => e.stopPropagation());
        panel.addEventListener("pointerdown", e => e.stopPropagation());
        panel.querySelector("[data-pop-close]")?.addEventListener("click", e => {
            e.stopPropagation();
            closeAnnotPopover();
        });
        panel.querySelector("[data-pop-copy-quote]")?.addEventListener("click", e => {
            e.stopPropagation();
            const done = () => showMessage("已复制原文", 1600, "info");
            const fail = () => showMessage("复制原文失败", 2200, "error");
            try {
                if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(quote).then(done, fail);
                else fail();
            } catch {
                fail();
            }
        });
        textarea.addEventListener("input", () => {
            annot.contents = textarea.value;
            persistAnnotation();
        });
        textarea.addEventListener("change", () => {
            if (annot.contents !== lastContents) {
                pushUndo({kind: "annot-modify", id: annot.id, beforeContents: lastContents, afterContents: annot.contents});
                lastContents = annot.contents;
            }
        });
        panel.querySelectorAll<HTMLElement>("[data-pop-color]").forEach(swatch => {
            swatch.addEventListener("click", e => {
                e.stopPropagation();
                const hex = normalizeHexColor(swatch.dataset.popColor || "");
                const beforeColor = [...annot.color] as [number, number, number];
                const nextColor = hexToRgb(hex);
                if (normalizeHexColor(rgbToHex(beforeColor)) === normalizeHexColor(rgbToHex(nextColor))) return;
                annot.color = nextColor;
                annot.modifiedAt = new Date().toISOString();
                if (pdfLibAvailable && pdfLibDoc) {
                    try { updateAnnotationInPdf(pdfLibDoc, annot); } catch { /* ignore */ }
                }
                pushUndo({
                    kind: "annot-modify",
                    id: annot.id,
                    beforeContents: annot.contents,
                    afterContents: annot.contents,
                    beforeColor,
                    afterColor: [...annot.color] as [number, number, number],
                });
                panel.querySelectorAll<HTMLElement>("[data-pop-color]").forEach(s => {
                    s.classList.toggle("is-selected", s === swatch);
                });
                if (dotEl) dotEl.style.background = hex;
                const nextTag = findTagForColor(activeScheme, nextColor);
                if (tagEl) {
                    tagEl.textContent = nextTag?.tag || "";
                    tagEl.classList.toggle("is-hidden", !nextTag?.tag);
                    tagEl.style.color = nextTag?.hex || hex;
                    tagEl.style.borderColor = nextTag?.hex || hex;
                }
                refreshOverlayForPage(annot.pageIndex);
                annotPopoverAnchorEl = findAnnotElementById(annot.id);
                updateAnnotPopoverPosition();
                updateToolbarState();
                scheduleAutoSave();
            });
        });
        linkInput.addEventListener("change", () => {
            const val = linkInput.value.trim();
            annot.linkedNote = val || undefined;
            if (linkBtn) linkBtn.textContent = annot.linkedNote ? "打开笔记" : "创建笔记";
            persistAnnotation();
        });
        linkBtn.addEventListener("click", async e => {
            e.stopPropagation();
            const linked = annot.linkedNote || linkInput.value.trim() || "";
            if (linked) {
                openMarkdownTab(plugin, linked);
                closeAnnotPopover();
                return;
            }
            try {
                const pageNum = Math.max(1, Number(annot.pageIndex || 0) + 1);
                const folder = joinPath(dirname(path), "Annotation Notes");
                const suffix = String(annot.id || "annot").replace(/[^A-Za-z0-9]/g, "").slice(-6) || "annot";
                const notePath = joinPath(folder, `Annotation - p${pageNum} ${suffix}.md`);
                try { await mkdir(folder); } catch { /* 目录已存在时忽略 */ }
                let exists = false;
                try { await readTextFile(notePath); exists = true; } catch { exists = false; }
                if (!exists) {
                    const comment = String(annot.contents || "").trim();
                    const lines = [
                        "---",
                        `page: ${pageNum}`,
                        `annotation_id: "${String(annot.id).replace(/"/g, "\\\"")}"`,
                        `date: ${new Date().toISOString()}`,
                        "tags:",
                        "  - pdf-note",
                        `source: "${String(path).replace(/"/g, "\\\"")}"`,
                        "---",
                        "",
                        `# Notes on Page ${pageNum}`,
                        "",
                        quote ? `> "${quote}"` : "",
                        "",
                        "## User Notes",
                        "",
                        comment,
                        "",
                    ];
                    await writeFile(notePath, lines.join("\n"));
                }
                annot.linkedNote = notePath;
                linkInput.value = notePath;
                if (linkBtn) linkBtn.textContent = "打开笔记";
                persistAnnotation();
                try { (plugin as any)?.refreshFileTrees?.(); } catch { /* ignore */ }
                showMessage(exists ? `已关联已有笔记：${basename(notePath)}` : `已创建关联笔记：${basename(notePath)}`, 2400, "info");
                openMarkdownTab(plugin, notePath);
                closeAnnotPopover();
            } catch (err: any) {
                showMessage(`创建关联笔记失败：${err?.message || String(err)}`, 3000, "error");
            }
        });
        panel.querySelector("[data-pop-delete]")?.addEventListener("click", e => {
            e.stopPropagation();
            closeAnnotPopover();
            eraseAnnotation(annot, autoSaveEnabled ? "已删除标注" : "已删除标注，点击「保存到 PDF」写回文件");
        });
        window.addEventListener("keydown", onAnnotPopoverKeyDown, true);
        window.addEventListener("scroll", updateAnnotPopoverPosition, true);
        window.addEventListener("resize", updateAnnotPopoverPosition);
        updateAnnotPopoverPosition();
    };

    const scheduleAutoSave = (delay = 900) => {
        if (!autoSaveEnabled || destroyed) return;
        if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
        autoSaveTimer = window.setTimeout(() => {
            autoSaveTimer = 0;
            if (destroyed || !autoSaveEnabled) return;
            void saveAnnotations(true);
        }, delay);
    };

    const citationFileName = () => String(path || "").trim().replace(/\\/g, "/");
    const documentTitle = (): string => {
        try {
            const title = pdfLibDoc?.getTitle?.();
            if (title && String(title).trim()) return String(title).trim();
        } catch { /* ignore */ }
        return basename(path).replace(/\.pdf$/i, "");
    };
    const documentAuthor = (): string => {
        try {
            const author = pdfLibDoc?.getAuthor?.();
            if (author && String(author).trim()) return String(author).trim();
        } catch { /* ignore */ }
        return "";
    };
    const documentYear = (): string => {
        try {
            const date = pdfLibDoc?.getCreationDate?.();
            if (date instanceof Date && !Number.isNaN(date.getTime())) return String(date.getFullYear());
        } catch { /* ignore */ }
        return String(new Date().getFullYear());
    };
    const openAcademicCitationDialog = (quotedText = lastSelection.text, annotationId?: string) => {
        void openPdfCitationDialog({
            plugin: opts.plugin,
            pdfPath: path,
            pdfFileName: citationFileName(),
            page: state.page || 1,
            quotedText,
            annotationId: annotationId || selectedAnnotationId || undefined,
            title: documentTitle(),
            author: documentAuthor(),
            year: documentYear(),
        });
    };
    const copyPageDeepLink = () => {
        const link = buildPdfDeepLink({
            pdfFileName: citationFileName(),
            pageNumber: state.page || 1,
            title: documentTitle(),
        });
        void navigator.clipboard.writeText(link).then(
            () => showMessage("已复制页深链接", 1800, "info"),
            () => showMessage("复制失败", 2200, "error"),
        );
    };

    // ===== PDF++ 剩余能力：视图链接 / 矩形选区 / 添加书签 / 页码标签 / 标注链接 / 选择即复制 =====
    const copyViewLink = async (): Promise<boolean> => {
        if (!viewerEl || !slots.length) {
            showMessage("当前没有可复制的 PDF 视图", 2400, "info");
            return false;
        }
        const slot = slots[clamp((state.page || 1) - 1, 0, slots.length - 1)];
        if (!slot) return false;
        const viewerRect = viewerEl.getBoundingClientRect();
        const slotRect = slot.shell.getBoundingClientRect();
        const left = Math.max(0, Math.round(viewerRect.left - slotRect.left));
        const top = Math.max(0, Math.round((viewerRect.top - slotRect.top) * 10) / 10);
        const link = buildPdfViewLink(path, {
            page: slot.index,
            left,
            top,
            zoom: Number.isFinite(state.zoom) ? state.zoom : 1,
        });
        try {
            await navigator.clipboard.writeText(link);
            updateToolbarState(`已复制第 ${slot.index} 页视图链接`);
            showMessage(`已复制第 ${slot.index} 页视图链接（含滚动与缩放）`, 2400, "info");
            return true;
        } catch {
            showMessage("复制视图链接失败，请检查剪贴板权限", 2800, "error");
            return false;
        }
    };

    const copyAnnotationsMarkdown = async (): Promise<number> => {
        if (!annotations.length) {
            showMessage("当前 PDF 没有标注可提取", 2600, "info");
            return 0;
        }
        const md = buildPdfAnnotationsLinksMarkdown(path, annotations);
        if (!md) {
            showMessage("当前 PDF 没有可复制的标注链接", 2600, "info");
            return 0;
        }
        try {
            await navigator.clipboard.writeText(md);
            updateToolbarState(`已复制 ${annotations.length} 条标注及链接`);
            showMessage(`已提取并复制当前 PDF 的 ${annotations.length} 条标注（含跳转链接）`, 2800, "info");
            return annotations.length;
        } catch {
            showMessage("复制标注失败，请检查剪贴板权限", 2800, "error");
            return 0;
        }
    };

    const toggleAutoCopy = (): boolean => {
        autoCopyEnabled = !autoCopyEnabled;
        try { localStorage.setItem("syfe-pdf-autocopy", autoCopyEnabled ? "1" : "0"); } catch { /* ignore */ }
        updateToolbarState(`选择即复制：${autoCopyEnabled ? "已开启" : "已关闭"}`);
        showMessage(autoCopyEnabled ? "已开启：在 PDF 中选中文字即自动复制" : "已关闭：选择即复制", 2200, "info");
        return autoCopyEnabled;
    };

    const openAddOutlineDialog = () => {
        if (!pdfLibAvailable || !pdfLibDoc) {
            showMessage("当前 PDF 无法写入书签（可能已加密或损坏）", 2800, "error");
            return;
        }
        const total = pdfLibDoc.getPageCount();
        const pageIndex = clamp((state.page || 1) - 1, 0, Math.max(0, total - 1));
        const label = pageLabelFor(pageIndex + 1);
        const defaultTitle = label && label !== String(pageIndex + 1) ? `第 ${label} 页` : `第 ${pageIndex + 1} 页`;
        const dlg = new Dialog({
            title: "添加 PDF 书签",
            width: "420px",
            content: `<div class="b3-dialog__content syfe-pdf-plus-dialog">
                <div class="syfe-pdf-plus-dialog__hint">将当前第 ${pageIndex + 1} 页加入 PDF 大纲书签，保存后写回 PDF 文件。</div>
                <input class="b3-text-field syfe-pdf-plus-dialog__input" id="syfe-pdf-outline-title" value="${escapeHTML(defaultTitle)}" placeholder="书签标题" />
                <div class="syfe-pdf-plus-dialog__foot">
                    <button class="b3-button b3-button--outline" id="syfe-pdf-outline-cancel">取消</button>
                    <button class="b3-button" id="syfe-pdf-outline-confirm">添加书签</button>
                </div>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-pdf-outline-title") as HTMLInputElement;
        const close = () => dlg.destroy();
        const submit = () => {
            const title = String(input.value || "").trim() || defaultTitle;
            dlg.destroy();
            void runPageMutation("正在写入 PDF 书签…", async doc => {
                const idx = clamp(pageIndex, 0, Math.max(0, doc.getPageCount() - 1));
                appendPdfOutlineBookmark(doc, title, idx);
                return {targetPage: idx + 1, label: `已添加书签「${title}」到第 ${idx + 1} 页`};
            });
        };
        dlg.element.querySelector("#syfe-pdf-outline-cancel")?.addEventListener("click", close);
        dlg.element.querySelector("#syfe-pdf-outline-confirm")?.addEventListener("click", submit);
        input?.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") { ev.preventDefault(); submit(); }
            else if (ev.key === "Escape") { ev.preventDefault(); close(); }
        });
        window.setTimeout(() => { try { input?.focus(); input?.select(); } catch { /* ignore */ } }, 30);
    };

    const openPageLabelsDialog = () => {
        const total = state.total || slots.length || 0;
        if (!total) {
            showMessage("当前 PDF 尚未加载完成", 2200, "info");
            return;
        }
        const lines = Array.from({length: total}, (_, i) => pageLabels[i] || "");
        const dlg = new Dialog({
            title: `编辑页码标签（${total} 页）`,
            width: "480px",
            height: "520px",
            content: `<div class="b3-dialog__content syfe-pdf-plus-dialog">
                <div class="syfe-pdf-plus-dialog__hint">每行对应一页，可填写 i、A-1、封面等自定义标签；留空沿用 PDF 原标签。保存后立即用于页码显示、跳转和大纲。</div>
                <textarea class="b3-text-field syfe-pdf-plus-dialog__textarea" id="syfe-pdf-labels-input" spellcheck="false" placeholder="每行一个页码标签…">${escapeHTML(lines.join("\n"))}</textarea>
                <div class="syfe-pdf-plus-dialog__foot">
                    <button class="b3-button b3-button--outline" id="syfe-pdf-labels-reset">恢复 PDF 原标签</button>
                    <span class="syfe-pdf-plus-dialog__spacer"></span>
                    <button class="b3-button b3-button--outline" id="syfe-pdf-labels-cancel">取消</button>
                    <button class="b3-button" id="syfe-pdf-labels-save">保存标签</button>
                </div>
            </div>`,
        });
        const textarea = dlg.element.querySelector("#syfe-pdf-labels-input") as HTMLTextAreaElement;
        const apply = (stored: string[] | null, message: string) => {
            savePdfPageLabelOverrides(path, stored);
            pageLabels = mergePdfPageLabels(rawPageLabels, stored, total);
            emitState();
            updateToolbarState(message);
            showMessage(message, 2400, "info");
        };
        dlg.element.querySelector("#syfe-pdf-labels-cancel")?.addEventListener("click", () => dlg.destroy());
        dlg.element.querySelector("#syfe-pdf-labels-reset")?.addEventListener("click", () => {
            dlg.destroy();
            apply(null, "已恢复 PDF 原生页码标签");
        });
        dlg.element.querySelector("#syfe-pdf-labels-save")?.addEventListener("click", () => {
            const rawLines = String(textarea.value || "").replace(/\r\n?/g, "\n").split("\n");
            const next = Array.from({length: total}, (_, i) => String(rawLines[i] ?? "").trim());
            dlg.destroy();
            apply(next.some(Boolean) ? next : null, next.some(Boolean) ? `已保存 ${total} 页页码标签` : "已清除自定义页码标签，恢复 PDF 原标签");
        });
        window.setTimeout(() => { try { textarea?.focus(); } catch { /* ignore */ } }, 30);
    };

    const exportAnnotationsNote = async () => {
        if (!annotations.length) {
            showMessage("当前 PDF 还没有标注可导出", 2200, "info");
            return;
        }
        try {
            const markdown = buildPdfAnnotationsMarkdown({
                pdfFileName: citationFileName(),
                docTitle: documentTitle(),
                annotations,
                totalPages: state.total || 0,
                colorScheme: activeScheme,
            });
            const dir = dirname(path);
            const fileName = `Annotations - ${basename(path).replace(/\.pdf$/i, "")}.md`;
            const out = normalizePath(dir && dir !== "." ? joinPath(dir, fileName) : fileName);
            await writeFile(out, markdown);
            (opts.plugin as any)?.refreshFileTrees?.();
            try { openMarkdownTab(opts.plugin, out); } catch { /* ignore */ }
            showMessage(`已导出标注笔记：${fileName}`, 2600, "info");
        } catch (err: any) {
            showMessage(`导出标注笔记失败：${err?.message || String(err)}`, 3000, "error");
        }
    };
    const toggleAutoSave = () => {
        autoSaveEnabled = !autoSaveEnabled;
        try { localStorage.setItem("syfe-pdf-autosave", autoSaveEnabled ? "1" : "0"); } catch { /* ignore */ }
        if (!autoSaveEnabled && autoSaveTimer) {
            window.clearTimeout(autoSaveTimer);
            autoSaveTimer = 0;
        }
        updateToolbarState();
        showMessage(autoSaveEnabled ? "已开启 PDF 自动保存" : "已关闭 PDF 自动保存", 1800, "info");
    };

    const saveAnnotations = async (silent = false) => {
        if (savingAnnotations || undoBusy) return;
        if (!pdfLibAvailable || !pdfLibDoc) {
            if (!silent) showMessage("当前 PDF 无法写入标注（可能已加密或损坏）", 2600, "error");
            return;
        }
        if (autoSaveTimer) {
            window.clearTimeout(autoSaveTimer);
            autoSaveTimer = 0;
        }
        savingAnnotations = true;
        updateToolbarState(silent ? "自动保存中…" : "正在保存…");
        try {
            const bytes = await savePdfDocument(pdfLibDoc);
            await writeBinaryFile(path, bytes);
            savingAnnotations = false;
            updateToolbarState(`已保存 ${annotations.length} 条标注`);
            if (!silent) showMessage(`已保存 ${annotations.length} 条 PDF 标注`, 2200, "info");
        } catch (err: any) {
            savingAnnotations = false;
            updateToolbarState("保存失败");
            showMessage(`${silent ? "自动保存失败" : "保存 PDF 失败"}：${err?.message || String(err)}`, 3000, "error");
        }
    };

    const createTextMarkFromRange = (
        type: "highlight" | "underline",
        range: Range,
        slot: PageSlot,
        colorHex = currentColor,
    ): boolean => {
        const viewport = slot.viewport;
        if (!viewport) return false;
        const shellRect = slot.shell.getBoundingClientRect();
        const quadPoints: number[] = [];
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        const addPoint = (p: number[]) => {
            const x = Number(p[0]) || 0;
            const y = Number(p[1]) || 0;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        };
        const rects = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1);
        for (const r of rects) {
            const left = Math.max(r.left, shellRect.left);
            const right = Math.min(r.right, shellRect.right);
            const top = Math.max(r.top, shellRect.top);
            const bottom = Math.min(r.bottom, shellRect.bottom);
            if (right - left < 1 || bottom - top < 1) continue;
            const lx = left - shellRect.left;
            const rx = right - shellRect.left;
            const ty = top - shellRect.top;
            const by = bottom - shellRect.top;
            const ul = viewport.convertToPdfPoint(lx, ty);
            const ur = viewport.convertToPdfPoint(rx, ty);
            const ll = viewport.convertToPdfPoint(lx, by);
            const lr = viewport.convertToPdfPoint(rx, by);
            quadPoints.push(ul[0], ul[1], ur[0], ur[1], ll[0], ll[1], lr[0], lr[1]);
            addPoint(ul);
            addPoint(ur);
            addPoint(ll);
            addPoint(lr);
        }
        if (!quadPoints.length) return false;
        const text = range.toString().replace(/\s+/g, " ").trim().slice(0, 1500);
        const annot = createPdfAnnotation({
            type,
            pageIndex: slot.index - 1,
            rect: [minX, minY, maxX, maxY],
            color: hexToRgb(colorHex),
            opacity: type === "highlight" ? 0.42 : 1,
            contents: "",
            highlightedText: text,
            quadPoints,
            strokeWidth: 1.5,
        });
        pushAnnotation(annot, type === "highlight" ? "已添加高亮标注" : "已添加下划线标注");
        return true;
    };

    const clearRectSelectPreview = () => {
        const active = activeRectSelect;
        activeRectSelect = null;
        if (active) {
            active.preview.remove();
            try {
                if (active.slot.annotLayer.hasPointerCapture?.(active.pointerId)) {
                    active.slot.annotLayer.releasePointerCapture(active.pointerId);
                }
            } catch { /* ignore */ }
        }
        document.querySelectorAll(".syfe-pdf-rectsel").forEach(el => el.remove());
    };

    const setRectSelectionArmed = (on: boolean) => {
        rectSelectArmed = !!on;
        if (!rectSelectArmed) clearRectSelectPreview();
        pagesEl?.classList.toggle("is-rect-selecting", rectSelectArmed);
        updateToolbarState(rectSelectArmed ? "矩形选区：在页面上拖拽框选要嵌入的区域" : undefined);
    };

    const setTool = (tool: PdfTool) => {
        if (rectSelectArmed) {
            rectSelectArmed = false;
            pagesEl?.classList.remove("is-rect-selecting");
        }
        currentTool = tool;
        if (tool === "select") {
            // 保留当前选中项，便于直接编辑/删除
        } else {
            selectedAnnotationId = null;
            closeAnnotPopover();
            hideSelectionBar();
            try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
        }
        if (TOOL_DEFAULT_COLORS[tool] && tool !== "select") {
            const isOldDefault = Object.values(TOOL_DEFAULT_COLORS).includes(currentColor.toLowerCase());
            if (isOldDefault) currentColor = TOOL_DEFAULT_COLORS[tool];
        }
        for (const slot of slots) {
            slot.annotLayer.classList.toggle("is-draw", isDrawTool(tool));
            slot.annotLayer.classList.toggle("is-eraser", tool === "eraser");
            slot.shell.classList.toggle("syfe-pdf-text-tool", isTextMarkTool(tool));
            slot.annotLayer.classList.toggle("is-select-tool", tool === "select" || tool === "eraser");
        }
        refreshAllOverlays();
        updateToolbarState();
    };

    const bindPdfToolbar = () => {
        if (!toolbarEl) return;
        toolbarEl.addEventListener("click", (e: MouseEvent) => {
            const target = e.target as HTMLElement | null;
            const swatchBtn = target?.closest("[data-pdf-swatch]") as HTMLElement | null;
            if (swatchBtn?.dataset.pdfSwatch) {
                setCurrentColor(swatchBtn.dataset.pdfSwatch);
                return;
            }
            const toolBtn = target?.closest("[data-pdf-tool]") as HTMLElement | null;
            if (toolBtn?.dataset.pdfTool) {
                setTool(toolBtn.dataset.pdfTool as PdfTool);
                return;
            }
            const actBtn = target?.closest("[data-pdf-action]") as HTMLElement | null;
            if (!actBtn) return;
            const act = actBtn.dataset.pdfAction;
            if (act === "edit") editSelectedAnnotation();
            else if (act === "delete") deleteSelectedAnnotation();
            else if (act === "save") void saveAnnotations();
            else if (act === "undo") void undoPdfAction();
            else if (act === "redo") void redoPdfAction();
            else if (act === "rotate") void rotateCurrentPage();
            else if (act === "duplicate-page") void duplicateCurrentPage();
            else if (act === "insert-page") void insertBlankPageAfterCurrent();
            else if (act === "insert-page-before") void insertBlankPageBeforeCurrent();
            else if (act === "add-page") void appendBlankPageAtEnd();
            else if (act === "extract-page") void extractCurrentPageToFile();
            else if (act === "divide") void dividePdfAtCurrentPage();
            else if (act === "delete-page") void deleteCurrentPage();
            else if (act === "fit-page") fitPage();
            else if (act === "cite") openAcademicCitationDialog();
            else if (act === "outline") void openOutlineDialog();
            else if (act === "copy-deeplink") copyPageDeepLink();
            else if (act === "export-note") void exportAnnotationsNote();
            else if (act === "autosave") toggleAutoSave();
            else if (act === "scheme-edit") openSchemeEditor();
            else if (act === "rect-select") setRectSelectionArmed(!rectSelectArmed);
            else if (act === "auto-copy") toggleAutoCopy();
            else if (act === "copy-view-link") void copyViewLink();
            else if (act === "copy-annotations") void copyAnnotationsMarkdown();
            else if (act === "add-outline") openAddOutlineDialog();
            else if (act === "page-labels") openPageLabelsDialog();
            else if (act === "search") openSearchBar();
            else if (act === "thumb-sidebar") toggleSidebar("thumbnails");
            else if (act === "outline-sidebar") toggleSidebar("outline");
            else if (act === "auto-focus") toggleAutoFocus();
            else if (act === "auto-paste") toggleAutoPaste();
        });
        toolbarEl.addEventListener("change", (e: Event) => {
            const target = e.target as HTMLInputElement | HTMLSelectElement | null;
            if (target?.matches?.("[data-pdf-theme]")) {
                setReaderTheme(normalizeReaderTheme((target as HTMLSelectElement).value));
            } else if (target?.matches?.("[data-pdf-scheme]")) {
                const profile = allColorProfiles().find(item => item.id === (target as HTMLSelectElement).value);
                if (profile) applySchemeToCurrent(profile, `已切换配色方案：${profile.name}`);
            } else if (target?.matches?.("[data-pdf-zoom-preset]")) {
                const select = target as HTMLSelectElement;
                const value = select.value;
                select.value = "";
                if (value === "fit-width") fitWidth();
                else if (value === "fit-page") fitPage();
                else if (value) applyZoom(clamp(Number(value), MIN_ZOOM, MAX_ZOOM));
            }
        });
        toolbarEl.addEventListener("input", (e: Event) => {
            const target = e.target as HTMLInputElement | HTMLSelectElement | null;
            if (target?.matches?.("[data-pdf-color]")) {
                currentColor = normalizeHexColor((target as HTMLInputElement).value || currentColor);
                toolbarEl?.querySelectorAll<HTMLElement>("[data-pdf-swatch]").forEach(dot => {
                    dot.classList.toggle("is-active", normalizeHexColor(dot.dataset.pdfSwatch || "") === normalizeHexColor(currentColor));
                });
            } else if (target?.matches?.("[data-pdf-width]")) {
                currentWidth = Math.max(0.5, Number((target as HTMLSelectElement).value) || 2);
            }
        });
        renderSchemeControls();
        updateToolbarState();
    };

    const onPagesOverlayClick = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        const hit = target?.closest("[data-annot-id]") as HTMLElement | null;
        if (currentTool === "eraser") {
            if (!hit) return;
            const id = hit.dataset.annotId || "";
            const annot = annotations.find(a => a.id === id);
            if (annot) eraseAnnotation(annot);
            return;
        }
        if (currentTool !== "select") return;
        if (!hit) return;
        const id = hit.dataset.annotId || "";
        const annot = annotations.find(a => a.id === id);
        if (!annot) return;
        selectedAnnotationId = selectedAnnotationId === id ? null : id;
        refreshAllOverlays();
        updateToolbarState();
        if (selectedAnnotationId === id) openAnnotPopover(annot, findAnnotElementById(id) || hit);
        else closeAnnotPopover();
    };

    const finishDraw = (clientX: number, clientY: number) => {
        const draw = activeDraw;
        activeDraw = null;
        if (!draw) return;
        const {slot, tool} = draw;
        const viewport = slot.viewport;
        const preview = slot.annotLayer.querySelector(".syfe-pdf-draw-preview");
        preview?.remove();
        if (!viewport) return;
        const shellRect = slot.shell.getBoundingClientRect();
        const endX = clamp(clientX - shellRect.left, 0, shellRect.width);
        const endY = clamp(clientY - shellRect.top, 0, shellRect.height);
        const startX = draw.startX;
        const startY = draw.startY;
        const moveDist = Math.hypot(endX - startX, endY - startY);

        if (tool === "note") {
            const p = viewport.convertToPdfPoint(startX, startY);
            const anchor = {left: shellRect.left + startX, top: shellRect.top + startY, bottom: shellRect.top + startY};
            openAnnotEditor(anchor, "", "输入便签内容…", value => {
                const annot = createPdfAnnotation({
                    type: "note",
                    pageIndex: slot.index - 1,
                    rect: [p[0] - 12, p[1] - 12, p[0] + 12, p[1] + 12],
                    color: hexToRgb(currentColor),
                    contents: value,
                });
                pushAnnotation(annot, "已添加便签");
            });
            return;
        }

        if (tool === "freetext") {
            const left = Math.min(startX, endX);
            const right = Math.max(startX, endX);
            const top = Math.min(startY, endY);
            const bottom = Math.max(startY, endY);
            const boxW = Math.max(120, right - left);
            const boxH = Math.max(28, bottom - top);
            const lx = moveDist < 5 ? startX : left;
            const ty = moveDist < 5 ? startY : top;
            const p1 = viewport.convertToPdfPoint(lx, ty);
            const p2 = viewport.convertToPdfPoint(lx + boxW, ty + boxH);
            const anchor = {left: shellRect.left + lx, top: shellRect.top + ty, bottom: shellRect.top + ty + boxH};
            openAnnotEditor(anchor, "", "输入文本框内容…", value => {
                const annot = createPdfAnnotation({
                    type: "freetext",
                    pageIndex: slot.index - 1,
                    rect: rectFromPoints([[p1[0], p1[1]], [p2[0], p2[1]]]),
                    color: hexToRgb(currentColor),
                    contents: value,
                    fontSize: 12,
                });
                pushAnnotation(annot, "已添加文本框");
            });
            return;
        }

        if (tool === "ink") {
            if (draw.points.length < 2) return;
            const pdfPoints = draw.points.map(pt => {
                const p = viewport.convertToPdfPoint(pt.x, pt.y);
                return [Number(p[0]) || 0, Number(p[1]) || 0] as [number, number];
            });
            const annot = createPdfAnnotation({
                type: "ink",
                pageIndex: slot.index - 1,
                rect: rectFromPoints(pdfPoints),
                color: hexToRgb(currentColor),
                opacity: 1,
                contents: "",
                paths: [pdfPoints],
                strokeWidth: currentWidth,
            });
            pushAnnotation(annot, "已添加手绘标注");
            return;
        }

        if (tool === "line") {
            if (moveDist < 3) return;
            const p1 = viewport.convertToPdfPoint(startX, startY);
            const p2 = viewport.convertToPdfPoint(endX, endY);
            const pt1: [number, number] = [Number(p1[0]) || 0, Number(p1[1]) || 0];
            const pt2: [number, number] = [Number(p2[0]) || 0, Number(p2[1]) || 0];
            const annot = createPdfAnnotation({
                type: "line",
                pageIndex: slot.index - 1,
                rect: rectFromPoints([pt1, pt2]),
                color: hexToRgb(currentColor),
                opacity: 1,
                strokeWidth: currentWidth,
                linePoints: [pt1[0], pt1[1], pt2[0], pt2[1]],
            });
            pushAnnotation(annot, "已添加直线标注");
            return;
        }

        if (tool === "square" || tool === "circle") {
            if (moveDist < 4) return;
            const p1 = viewport.convertToPdfPoint(Math.min(startX, endX), Math.min(startY, endY));
            const p2 = viewport.convertToPdfPoint(Math.max(startX, endX), Math.max(startY, endY));
            const annot = createPdfAnnotation({
                type: tool,
                pageIndex: slot.index - 1,
                rect: rectFromPoints([
                    [Number(p1[0]) || 0, Number(p1[1]) || 0],
                    [Number(p2[0]) || 0, Number(p2[1]) || 0],
                ]),
                color: hexToRgb(currentColor),
                opacity: 1,
                strokeWidth: currentWidth,
            });
            pushAnnotation(annot, tool === "square" ? "已添加矩形标注" : "已添加椭圆标注");
        }
    };

    const updateDrawPreview = (draw: NonNullable<typeof activeDraw>) => {
        const {slot, tool} = draw;
        const layer = slot.annotLayer;
        let preview = layer.querySelector(".syfe-pdf-draw-preview") as HTMLElement | SVGSVGElement | null;
        if (tool === "ink") {
            if (!preview) {
                const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                svg.setAttribute("class", "syfe-pdf-draw-preview syfe-pdf-annot-vector");
                const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
                poly.setAttribute("fill", "none");
                poly.setAttribute("stroke", currentColor);
                poly.setAttribute("stroke-width", String(Math.max(1, currentWidth)));
                poly.setAttribute("stroke-linecap", "round");
                poly.setAttribute("stroke-linejoin", "round");
                svg.appendChild(poly);
                layer.appendChild(svg);
                preview = svg;
            }
            const poly = preview.querySelector("polyline");
            poly?.setAttribute("points", draw.points.map(pt => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" "));
            return;
        }
        if (tool === "square" || tool === "circle" || tool === "freetext") {
            if (!preview) {
                preview = document.createElement("div");
                preview.className = "syfe-pdf-draw-preview";
                layer.appendChild(preview);
            }
            const left = Math.min(draw.startX, draw.lastX);
            const top = Math.min(draw.startY, draw.lastY);
            const width = Math.max(1, Math.abs(draw.lastX - draw.startX));
            const height = Math.max(1, Math.abs(draw.lastY - draw.startY));
            const radius = tool === "circle" ? "50%" : "2px";
            preview.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;border:1.5px dashed ${currentColor};border-radius:${radius};pointer-events:none;box-sizing:border-box;`;
            return;
        }
        if (tool === "line") {
            if (!preview) {
                const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                svg.setAttribute("class", "syfe-pdf-draw-preview syfe-pdf-annot-vector");
                const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
                line.setAttribute("stroke", currentColor);
                line.setAttribute("stroke-width", String(Math.max(1, currentWidth)));
                line.setAttribute("stroke-linecap", "round");
                svg.appendChild(line);
                layer.appendChild(svg);
                preview = svg;
            }
            const line = preview.querySelector("line");
            line?.setAttribute("x1", String(draw.startX));
            line?.setAttribute("y1", String(draw.startY));
            line?.setAttribute("x2", String(draw.lastX));
            line?.setAttribute("y2", String(draw.lastY));
        }
    };

    const onPagesPointerDown = (e: PointerEvent) => {
        if (e.button !== 0 || !pagesEl) return;
        const target = e.target as HTMLElement | null;
        const pageEl = target?.closest(".syfe-pdf-page") as HTMLElement | null;
        if (!pageEl) return;
        const slot = slots.find(s => s.shell === pageEl);
        if (rectSelectArmed) {
            if (!slot || !slot.viewport) return;
            const rect = slot.shell.getBoundingClientRect();
            const x = clamp(e.clientX - rect.left, 0, rect.width);
            const y = clamp(e.clientY - rect.top, 0, rect.height);
            e.preventDefault();
            hideSelectionBar();
            try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
            clearRectSelectPreview();
            const preview = document.createElement("div");
            preview.className = "syfe-pdf-rectsel";
            preview.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:1px;height:1px;`;
            slot.annotLayer.appendChild(preview);
            activeRectSelect = {
                slot,
                pointerId: e.pointerId,
                startX: x,
                startY: y,
                lastX: x,
                lastY: y,
                preview,
            };
            try { slot.annotLayer.setPointerCapture(e.pointerId); } catch { /* ignore */ }
            updateToolbarState(`矩形选区：正在选择第 ${slot.index} 页区域…`);
            return;
        }
        if (!isDrawTool(currentTool)) return;
        if (!slot || !slot.viewport) return;
        const rect = slot.shell.getBoundingClientRect();
        const x = clamp(e.clientX - rect.left, 0, rect.width);
        const y = clamp(e.clientY - rect.top, 0, rect.height);
        e.preventDefault();
        hideSelectionBar();
        try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
        activeDraw = {
            tool: currentTool,
            slot,
            pointerId: e.pointerId,
            startX: x,
            startY: y,
            lastX: x,
            lastY: y,
            points: [{x, y}],
        };
        try { slot.annotLayer.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        updateDrawPreview(activeDraw);
    };

    const updateRectSelectPreview = (rs: NonNullable<typeof activeRectSelect>) => {
        const rect = rs.slot.shell.getBoundingClientRect();
        const x = clamp(rs.lastX, 0, rect.width);
        const y = clamp(rs.lastY, 0, rect.height);
        const left = Math.min(rs.startX, x);
        const top = Math.min(rs.startY, y);
        const width = Math.max(1, Math.abs(x - rs.startX));
        const height = Math.max(1, Math.abs(y - rs.startY));
        rs.preview.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;`;
    };

    const finishRectSelect = (clientX: number, clientY: number) => {
        const rs = activeRectSelect;
        if (!rs) return;
        const {slot} = rs;
        const viewport = slot.viewport;
        const rect = slot.shell.getBoundingClientRect();
        const endX = clamp(clientX - rect.left, 0, rect.width);
        const endY = clamp(clientY - rect.top, 0, rect.height);
        rs.lastX = endX;
        rs.lastY = endY;
        activeRectSelect = null;
        rs.preview.remove();
        try {
            if (slot.annotLayer.hasPointerCapture?.(rs.pointerId)) slot.annotLayer.releasePointerCapture(rs.pointerId);
        } catch { /* ignore */ }
        if (!viewport) {
            setRectSelectionArmed(false);
            return;
        }
        const leftPx = Math.min(rs.startX, endX);
        const topPx = Math.min(rs.startY, endY);
        const widthPx = Math.abs(endX - rs.startX);
        const heightPx = Math.abs(endY - rs.startY);
        if (widthPx < 5 || heightPx < 5) {
            updateToolbarState("矩形选区过小：请拖拽框选更大的区域");
            return;
        }
        const p1 = viewport.convertToPdfPoint(leftPx, topPx);
        const p2 = viewport.convertToPdfPoint(leftPx + widthPx, topPx + heightPx);
        const x1 = Math.round(Number(p1[0]) || 0);
        const y1 = Math.round(Number(p1[1]) || 0);
        const x2 = Math.round(Number(p2[0]) || 0);
        const y2 = Math.round(Number(p2[1]) || 0);
        const pdfRect: [number, number, number, number] = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
        const link = buildPdfRectEmbedLink(path, slot.index, pdfRect, normalizeHexColor(currentColor));
        rectSelectArmed = false;
        pagesEl?.classList.remove("is-rect-selecting");
        void navigator.clipboard.writeText(link).then(() => {
            updateToolbarState(`已复制第 ${slot.index} 页矩形选区嵌入链接`);
            showMessage(`已复制第 ${slot.index} 页矩形选区嵌入链接`, 2400, "info");
        }, () => {
            updateToolbarState();
            showMessage("复制矩形选区链接失败，请检查剪贴板权限", 2800, "error");
        });
    };

    const onDocPointerMove = (e: PointerEvent) => {
        const rs = activeRectSelect;
        if (rs && e.pointerId === rs.pointerId) {
            const rect = rs.slot.shell.getBoundingClientRect();
            rs.lastX = clamp(e.clientX - rect.left, 0, rect.width);
            rs.lastY = clamp(e.clientY - rect.top, 0, rect.height);
            updateRectSelectPreview(rs);
            return;
        }
        const draw = activeDraw;
        if (!draw || e.pointerId !== draw.pointerId) return;
        const rect = draw.slot.shell.getBoundingClientRect();
        const x = clamp(e.clientX - rect.left, 0, rect.width);
        const y = clamp(e.clientY - rect.top, 0, rect.height);
        draw.lastX = x;
        draw.lastY = y;
        if (draw.tool === "ink") {
            const last = draw.points[draw.points.length - 1];
            if (!last || Math.hypot(x - last.x, y - last.y) >= 1.2) draw.points.push({x, y});
        }
        updateDrawPreview(draw);
    };

    const onDocPointerUp = (e: PointerEvent) => {
        const rs = activeRectSelect;
        if (rs && e.pointerId === rs.pointerId) {
            finishRectSelect(e.clientX, e.clientY);
            return;
        }
        const draw = activeDraw;
        if (!draw || e.pointerId !== draw.pointerId) return;
        finishDraw(e.clientX, e.clientY);
    };

    document.addEventListener("pointermove", onDocPointerMove, true);
    document.addEventListener("pointerup", onDocPointerUp, true);
    document.addEventListener("pointercancel", onDocPointerUp, true);

    const onDocMouseDown = (e: MouseEvent) => {
        const target = e.target as Node | null;
        if (selectionBar && target && selectionBar.contains(target)) return;
        if (annotPopoverEl && target && !annotPopoverEl.contains(target)
            && !(target as HTMLElement)?.closest?.("[data-annot-id]")) {
            closeAnnotPopover();
        }
        hideSelectionBar();
    };
    document.addEventListener("mousedown", onDocMouseDown, true);

    const cleanupDoc = () => {
        lastSelection = {page: state.page || 1, text: ""};
        hideSelectionBar();
        closeAnnotEditor();
        closeAnnotPopover();
        if (autoSaveTimer) {
            window.clearTimeout(autoSaveTimer);
            autoSaveTimer = 0;
        }
        activeDraw = null;
        clearRectSelectPreview();
        rectSelectArmed = false;
        pdfLibDoc = null;
        pdfLibAvailable = false;
        annotations = [];
        selectedAnnotationId = null;
        toolbarEl = null;
        statusEl = null;
        clearRevealTimers();
        clearPdfTextHighlight();
        clearPdfSearchHighlights();
        activeSearchRange = null;
        searchHits = [];
        searchIndex = -1;
        searchQuery = "";
        searchRunToken += 1;
        if (searchDebounceTimer) {
            window.clearTimeout(searchDebounceTimer);
            searchDebounceTimer = 0;
        }
        if (searchJumpTimer) {
            window.clearTimeout(searchJumpTimer);
            searchJumpTimer = 0;
        }
        thumbObserver?.disconnect();
        thumbObserver = null;
        sidebarToken += 1;
        sidebarMode = null;
        outlineCache = null;
        pageSearchTextCache.clear();
        sidebarEl = null;
        sidebarBodyEl = null;
        searchBarEl = null;
        searchInputEl = null;
        searchCountEl = null;
        shellEl = null;
        onPageRenderedSearchHook = null;
        if (scrollTimer) {
            window.clearTimeout(scrollTimer);
            scrollTimer = 0;
        }
        observer?.disconnect();
        observer = null;
        for (const slot of slots) {
            try {
                slot.task?.cancel?.();
            } catch { /* ignore */ }
            slot.task = undefined;
            slot.token += 1;
        }
        slots = [];
        pagesEl = null;
        viewerEl = null;
    };

    const cancelLoading = () => {
        if (loadingTask) {
            const task = loadingTask;
            loadingTask = null;
            try {
                void task.destroy?.();
            } catch { /* ignore */ }
        }
        if (pdfDoc) {
            const doc = pdfDoc;
            pdfDoc = null;
            try {
                void doc.destroy?.();
            } catch { /* ignore */ }
        }
    };

    const updateCurrentPage = () => {
        if (!viewerEl || !slots.length) return;
        const viewerRect = viewerEl.getBoundingClientRect();
        const probe = viewerRect.top + Math.min(160, viewerRect.height * 0.35);
        let current = 1;
        for (const slot of slots) {
            const rect = slot.shell.getBoundingClientRect();
            if (rect.top <= probe) current = slot.index;
            else break;
        }
        if (current !== state.page) {
            state.page = clamp(current, 1, state.total || 1);
            emitState();
        }
    };

    const ensureVisiblePages = () => {
        if (!viewerEl) return;
        const scrollTop = viewerEl.scrollTop;
        const height = viewerEl.clientHeight || window.innerHeight || 800;
        const from = scrollTop - RENDER_AHEAD;
        const to = scrollTop + height + RENDER_AHEAD;
        for (const slot of slots) {
            const top = slot.shell.offsetTop;
            const bottom = top + slot.shell.offsetHeight;
            if (bottom < from || top > to) continue;
            void renderPage(slot);
        }
    };

    const scheduleVisible = () => {
        if (scrollTimer) return;
        scrollTimer = window.setTimeout(() => {
            scrollTimer = 0;
            ensureVisiblePages();
        }, 60);
    };

    const onViewerScroll = () => {
        updateCurrentPage();
        scheduleVisible();
    };

    const renderPage = async (slot: PageSlot): Promise<void> => {
        if (destroyed || !pdfDoc || !pdfjs) return;
        if (slot.renderedZoom === state.zoom) return;
        if (slot.rendering) return;
        const pageToken = ++slot.token;
        slot.rendering = true;
        try {
            const page = await pdfDoc.getPage(slot.index);
            if (slot.token !== pageToken || destroyed) return;
            const viewport = page.getViewport({scale: BASE_SCALE * state.zoom});
            slot.shell.style.width = `${Math.floor(viewport.width)}px`;
            slot.shell.style.height = `${Math.floor(viewport.height)}px`;
            const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
            const canvas = slot.canvas;
            canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
            canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
            canvas.style.width = `${Math.floor(viewport.width)}px`;
            canvas.style.height = `${Math.floor(viewport.height)}px`;
            const ctx = canvas.getContext("2d", {alpha: false});
            if (!ctx) throw new Error("无法创建 Canvas 上下文");
            const task = page.render({
                canvasContext: ctx,
                viewport,
                transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
            });
            slot.task = task;
            await task.promise;
            if (slot.token !== pageToken || destroyed || !pdfDoc) return;
            const textContent = await page.getTextContent();
            if (slot.token !== pageToken || destroyed) return;
            const layer = slot.textLayer;
            layer.innerHTML = "";
            layer.style.width = `${Math.floor(viewport.width)}px`;
            layer.style.height = `${Math.floor(viewport.height)}px`;
            layer.style.setProperty("--scale-factor", String(viewport.scale));
            const textTask = pdfjs.renderTextLayer({
                textContentSource: textContent,
                container: layer,
                viewport,
                textDivs: [],
            });
            await textTask.promise;
            if (slot.token !== pageToken || destroyed) return;
            slot.viewport = viewport;
            slot.renderedZoom = state.zoom;
            slot.errorEl?.remove();
            slot.errorEl = undefined;
            slot.shell.classList.remove("is-error");
            renderAnnotationsForSlot(slot);
            onPageRenderedSearchHook?.();
        } catch (err: any) {
            if (slot.token !== pageToken || destroyed) return;
            if (err?.name === "RenderingCancelledException") return;
            slot.shell.classList.add("is-error");
            if (!slot.errorEl) {
                slot.errorEl = document.createElement("div");
                slot.errorEl.className = "syfe-pdfview__pageerr";
                slot.shell.appendChild(slot.errorEl);
            }
            slot.errorEl.textContent = `第 ${slot.index} 页渲染失败：${err?.message || String(err)}`;
        } finally {
            if (slot.token === pageToken) slot.rendering = false;
        }
    };

    const revealSelection = (page: number, selection: string) => {
        const clean = String(selection || "").trim();
        const target = clamp(Math.round(page || 1), 1, state.total || 1);
        clearRevealTimers();
        clearPdfTextHighlight();
        goToPage(target);
        let allowHighlight = true;
        try { allowHighlight = localStorage.getItem("syfe-pdf-restore-selection") !== "0"; } catch { /* default on */ }
        if (!clean || !allowHighlight) return;
        let attempts = 0;
        const tryApply = () => {
            if (destroyed) return;
            attempts++;
            const slot = slots[target - 1];
            if (!slot) return;
            const ready = slot.renderedZoom === state.zoom && !!slot.textLayer.textContent?.trim();
            if (ready) {
                if (applyPdfTextHighlight(slot.textLayer, clean)) {
                    slot.shell.dataset.syfeSelection = "hit";
                    return;
                }
                if (attempts >= 12) {
                    slot.shell.dataset.syfeSelection = "miss";
                    return;
                }
            } else if (attempts >= 100) {
                slot.shell.dataset.syfeSelection = "miss";
                return;
            }
            revealTimers.push(window.setTimeout(tryApply, 120));
        };
        revealTimers.push(window.setTimeout(tryApply, 120));
    };

    const showSelectionBar = (text: string, context: string, rect: DOMRect, page = 1) => {
        lastSelection = {page: page || state.page || 1, text};
        hideSelectionBar();
        document.querySelectorAll(".syfe-pdfview-selbar").forEach(el => el.remove());
        const bar = document.createElement("div");
        bar.className = "syfe-pdfview-selbar";
        const word = isEnglishWord(text);
        const canWordbook = word || (hasLatinLetters(text) && text.length <= 80);
        const makeCitation = (format = citationFormat) => buildPdfSelectionCitation(path, {
            page,
            selection: text,
            pageLabel: pageLabelFor(page),
            format,
        });
        bar.innerHTML = `
            <div class="syfe-pdfview-selbar__row">
                ${word ? `<button class="b3-button b3-button--text" data-sel-act="lookup">查词</button>` : ""}
                <button class="b3-button b3-button--text" data-sel-act="translate">AI 翻译</button>
                ${canWordbook ? `<button class="b3-button b3-button--text" data-sel-act="wordbook">${word ? "生词本" : "加入生词本"}</button>` : ""}
                <button class="b3-button b3-button--text" data-sel-act="highlight" title="用当前颜色高亮选中文本并写入 PDF 标注">高亮</button>
                <button class="b3-button b3-button--text" data-sel-act="underline" title="给选中文本加下划线并写入 PDF 标注">下划线</button>
                <select class="b3-select syfe-pdfview-selbar__format" data-sel-format title="引用格式">
                    <option value="link" ${citationFormat === "link" ? "selected" : ""}>引用链接</option>
                    <option value="quote" ${citationFormat === "quote" ? "selected" : ""}>引用块</option>
                    <option value="callout" ${citationFormat === "callout" ? "selected" : ""}>Callout</option>
                </select>
                <button class="b3-button b3-button--text" data-sel-act="cite-copy" title="复制带页码与选区的 PDF 双向引用">复制引用</button>
                <button class="b3-button b3-button--text" data-sel-act="cite-insert" title="把引用插入当前可见 Markdown 笔记光标处">插入引用</button>
                <button class="b3-button b3-button--text" data-sel-act="cite-dialog" title="按 APA / MLA / Chicago / BibTeX / Markdown 生成学术引用">学术引用…</button>
                <button class="b3-button b3-button--text" data-sel-act="copy">复制</button>
            </div>
            <div class="syfe-pdfview-selbar__row syfe-pdfview-selbar__colors">
                <span class="syfe-pdfview-selbar__colors-label">标注颜色</span>
                ${activeScheme.colors.map(color => {
                    const active = normalizeHexColor(color.hex) === normalizeHexColor(currentColor) ? " is-active" : "";
                    const tip = `${color.name}${color.tag ? ` · ${color.tag}` : ""}`;
                    return `<button type="button" class="syfe-pdfview-selbar__color${active}" data-sel-color="${escapeHTML(color.hex)}" style="background:${escapeHTML(color.hex)}" title="${escapeHTML(tip)}"></button>`;
                }).join("")}
            </div>`;
        // 阻止按钮点击时浏览器清除 PDF 文本选区；下拉框需要正常展开
        bar.addEventListener("mousedown", e => {
            if ((e.target as HTMLElement | null)?.closest("[data-sel-format]")) return;
            e.preventDefault();
        });
        bar.addEventListener("change", (e: Event) => {
            const sel = e.target as HTMLSelectElement | null;
            if (!sel?.matches?.("[data-sel-format]")) return;
            citationFormat = normalizePdfCitationFormat(sel.value);
            try { localStorage.setItem("syfe-pdf-cite-format", citationFormat); } catch { /* ignore */ }
            void (async () => {
                try {
                    const raw = await plugin?.loadData?.("pdf-center-settings.json");
                    const cur = raw && typeof raw === "object" ? raw : {};
                    await plugin?.saveData?.("pdf-center-settings.json", {...cur, selectionFormat: citationFormat});
                } catch { /* ignore */ }
            })();
        });
        bar.addEventListener("click", (e: MouseEvent) => {
            const targetEl = e.target as HTMLElement | null;
            const colorBtn = targetEl?.closest("[data-sel-color]") as HTMLElement | null;
            if (colorBtn?.dataset.selColor) {
                setCurrentColor(colorBtn.dataset.selColor);
                bar.querySelectorAll<HTMLElement>("[data-sel-color]").forEach(dot => {
                    dot.classList.toggle("is-active", normalizeHexColor(dot.dataset.selColor || "") === normalizeHexColor(currentColor));
                });
                return;
            }
            const btn = targetEl?.closest("[data-sel-act]") as HTMLElement | null;
            if (!btn) return;
            const act = btn.dataset.selAct;
            if (act === "lookup") {
                openDictDialog(text, context, plugin);
                hideSelectionBar();
                window.getSelection()?.removeAllRanges();
            } else if (act === "translate") {
                openTranslateDialog(plugin, text, context);
                hideSelectionBar();
                window.getSelection()?.removeAllRanges();
            } else if (act === "wordbook") {
                const existing = findWordbookEntry(text);
                if (existing) {
                    showMessage(`「${existing.word}」已在生词本`, 2000, "info");
                } else {
                    const added = addWordbookEntry({
                        word: text,
                        definition: "（来自 PDF 划词）",
                        context,
                    });
                    showMessage(added ? `已加入生词本「${added.word}」` : "加入生词本失败", 2200, added ? "info" : "error");
                }
                hideSelectionBar();
            } else if (act === "highlight" || act === "underline") {
                const sel = window.getSelection();
                if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
                    showMessage("请先选中 PDF 文本", 1800, "error");
                    return;
                }
                const range = sel.getRangeAt(0);
                const containerNode = range.commonAncestorContainer;
                const el = containerNode.nodeType === 3 ? containerNode.parentElement : containerNode as HTMLElement;
                const pageEl = el?.closest?.(".syfe-pdf-page") as HTMLElement | null;
                const slot = slots.find(s => s.shell === pageEl);
                if (!slot || !slot.viewport) {
                    showMessage("无法定位 PDF 页面", 1800, "error");
                    return;
                }
                if (createTextMarkFromRange(act as "highlight" | "underline", range, slot)) {
                    hideSelectionBar();
                    try { sel.removeAllRanges(); } catch { /* ignore */ }
                }
            } else if (act === "cite-dialog") {
                hideSelectionBar();
                openAcademicCitationDialog(text, selectedAnnotationId || undefined);
            } else if (act === "cite-copy") {
                const snippet = makeCitation(citationFormat);
                void navigator.clipboard.writeText(snippet).then(
                    () => void handleCopiedPdfCitation(snippet),
                    () => showMessage("复制失败，请检查剪贴板权限后重试", 3200, "error"),
                );
                hideSelectionBar();
            } else if (act === "cite-insert") {
                const snippet = makeCitation(citationFormat);
                const inserted = insertMarkdownIntoVisibleTab(plugin, citationFormat === "link" ? ` ${snippet} ` : `\n\n${snippet}\n\n`);
                if (inserted) {
                    showMessage("已插入 PDF 引用", 1800, "info");
                } else {
                    void navigator.clipboard.writeText(snippet).then(
                        () => showMessage("没有可编辑的 Markdown 页签，已复制 PDF 引用", 2400, "info"),
                        () => showMessage("没有可编辑的 Markdown 页签，插入失败", 2400, "error"),
                    );
                }
                hideSelectionBar();
            } else if (act === "copy") {
                void navigator.clipboard.writeText(text).then(
                    () => showMessage("已复制选中文本", 1600, "info"),
                    () => showMessage("复制失败", 2200, "error"),
                );
                hideSelectionBar();
            }
        });
        document.body.appendChild(bar);
        selectionBar = bar;
        const bw = bar.offsetWidth || 240;
        const bh = bar.offsetHeight || 36;
        const left = clamp(rect.left + rect.width / 2 - bw / 2, 8, Math.max(8, window.innerWidth - bw - 8));
        let top = rect.top - bh - 8;
        if (top < 8) top = Math.min(window.innerHeight - bh - 8, rect.bottom + 8);
        bar.style.left = `${Math.round(left)}px`;
        bar.style.top = `${Math.round(top)}px`;
    };

    const onDocMouseUp = (e: MouseEvent) => {
        if (!viewerEl || destroyed) return;
        const target = e.target as Node | null;
        if (selectionBar && target && selectionBar.contains(target)) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
            hideSelectionBar();
            return;
        }
        const range = sel.getRangeAt(0);
        const containerNode = range.commonAncestorContainer;
        const el = containerNode.nodeType === 3 ? containerNode.parentElement : containerNode as HTMLElement;
        if (!el || !viewerEl.contains(el)) return;
        const text = sel.toString().replace(/\s+/g, " ").trim();
        if (!text) {
            hideSelectionBar();
            return;
        }
        const pageEl = el.closest(".syfe-pdf-page") as HTMLElement | null;
        if (currentTool === "highlight" || currentTool === "underline") {
            const slot = slots.find(s => s.shell === pageEl);
            if (slot && createTextMarkFromRange(currentTool, range, slot)) {
                hideSelectionBar();
                try { sel.removeAllRanges(); } catch { /* ignore */ }
            }
            return;
        }
        if (isDrawTool(currentTool) || currentTool === "eraser") {
            hideSelectionBar();
            return;
        }
        if (autoCopyEnabled) {
            void navigator.clipboard.writeText(text).then(() => {
                updateToolbarState(`已自动复制选中文本（第 ${state.page || 1} 页）`);
            }, () => { /* 剪贴板不可用时仍显示下方选择工具条 */ });
        }
        const pageText = (pageEl?.querySelector(".textLayer")?.textContent || "").replace(/\s+/g, " ").trim();
        let context = text;
        if (pageText) {
            const idx = pageText.indexOf(text);
            if (idx >= 0) {
                context = pageText.slice(Math.max(0, idx - 140), idx + text.length + 140).trim();
            } else if (pageText.length <= 600) {
                context = pageText;
            }
        }
        const page = Math.max(1, Number(pageEl?.dataset.page || 1) || 1);
        showSelectionBar(text.slice(0, 1500), context, range.getBoundingClientRect(), page);
    };
    document.addEventListener("mouseup", onDocMouseUp, true);

    const applyZoom = (nextZoom: number) => {
        if (!viewerEl) return;
        const z = clamp(Number.isFinite(nextZoom) ? nextZoom : 1, MIN_ZOOM, MAX_ZOOM);
        if (Math.abs(z - state.zoom) < 0.001) return;
        state.zoom = z;
        for (const slot of slots) {
            const w = Math.floor(slot.baseWidth * BASE_SCALE * z);
            const h = Math.floor(slot.baseHeight * BASE_SCALE * z);
            slot.shell.style.width = `${w}px`;
            slot.shell.style.height = `${h}px`;
            slot.renderedZoom = 0;
            slot.token += 1;
            try {
                slot.task?.cancel?.();
            } catch { /* ignore */ }
            slot.task = undefined;
            slot.rendering = false;
            slot.canvas.style.width = `${w}px`;
            slot.canvas.style.height = `${h}px`;
            slot.textLayer.innerHTML = "";
            slot.annotLayer.innerHTML = "";
            slot.viewport = undefined;
        }
        emitState();
        ensureVisiblePages();
    };

    const goToPage = (page: number) => {
        if (!viewerEl || !slots.length) return;
        const n = clamp(Math.round(page), 1, state.total || 1);
        const slot = slots[n - 1];
        if (!slot) return;
        viewerEl.scrollTo({top: Math.max(0, slot.shell.offsetTop - 14), behavior: "smooth"});
        state.page = n;
        emitState();
        scheduleVisible();
    };

    const fitWidth = () => {
        if (!viewerEl || !slots.length) return;
        const available = Math.max(240, viewerEl.clientWidth - 32);
        const baseW = Math.max(1, slots[0].baseWidth * BASE_SCALE);
        applyZoom(available / baseW);
        viewerEl.scrollTop = 0;
        state.page = 1;
        emitState();
    };

    const fitPage = () => {
        if (!viewerEl || !slots.length) return;
        const availableH = Math.max(180, viewerEl.clientHeight - 36);
        const baseH = Math.max(1, slots[0].baseHeight * BASE_SCALE);
        applyZoom(availableH / baseH);
        viewerEl.scrollTop = 0;
        state.page = 1;
        emitState();
    };

    const applyReaderThemeClass = () => {
        const shell = container.querySelector(".syfe-pdfview-shell") as HTMLElement | null;
        if (!shell) return;
        shell.classList.remove("syfe-pdf-theme-light", "syfe-pdf-theme-sepia", "syfe-pdf-theme-dark");
        shell.classList.add(`syfe-pdf-theme-${readerTheme}`);
        shell.setAttribute("data-reader-theme", readerTheme);
    };

    const setReaderTheme = (theme: PdfReaderTheme) => {
        readerTheme = normalizeReaderTheme(theme);
        try { localStorage.setItem("syfe-pdf-theme", readerTheme); } catch { /* ignore */ }
        applyReaderThemeClass();
        updateToolbarState();
    };

    const renderPageLinksForSlot = async (slot: PageSlot, doc: any, token: number) => {
        try {
            const page = await doc.getPage(slot.index);
            if (token !== loadToken || destroyed) return;
            const annots = await page.getAnnotations({intent: "display"});
            if (token !== loadToken || destroyed) return;
            const viewport = page.getViewport({scale: 1});
            slot.linkLayer.innerHTML = "";
            const vw = Math.max(1, Number(viewport?.width) || slot.baseWidth || 1);
            const vh = Math.max(1, Number(viewport?.height) || slot.baseHeight || 1);
            for (const annot of Array.isArray(annots) ? annots : []) {
                if (!annot || annot.subtype !== "Link" || !Array.isArray(annot.rect)) continue;
                const externalUrl = String(annot.url || annot.unsafeUrl || "").trim();
                const dest = annot.dest;
                if (!externalUrl && !dest) continue;
                if (externalUrl && !/^(https?:|mailto:|tel:|file:)/i.test(externalUrl)) continue;
                let coords: number[];
                try {
                    coords = viewport.convertToViewportRectangle(annot.rect);
                } catch { continue; }
                if (!coords || coords.length < 4) continue;
                const x1 = Math.min(coords[0], coords[2]);
                const x2 = Math.max(coords[0], coords[2]);
                const y1 = Math.min(coords[1], coords[3]);
                const y2 = Math.max(coords[1], coords[3]);
                const widthPct = Math.max(0.2, ((x2 - x1) / vw) * 100);
                const heightPct = Math.max(0.2, ((y2 - y1) / vh) * 100);
                if (widthPct > 99.9 && heightPct > 99.9 && externalUrl) continue;
                const link = document.createElement("a");
                link.className = "syfe-pdf-link" + (externalUrl ? " is-external" : "");
                link.href = externalUrl || "#";
                link.tabIndex = -1;
                link.style.left = `${(x1 / vw) * 100}%`;
                link.style.top = `${(y1 / vh) * 100}%`;
                link.style.width = `${widthPct}%`;
                link.style.height = `${heightPct}%`;
                link.dataset.pdfLinkKind = externalUrl ? "external" : "internal";
                if (externalUrl) {
                    link.title = `外部链接：${externalUrl}`;
                    link.dataset.pdfLinkUrl = externalUrl;
                    link.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        try { window.open(externalUrl, "_blank", "noopener,noreferrer"); }
                        catch { showMessage("无法打开外部链接", 2200, "error"); }
                    });
                } else {
                    link.title = "PDF 内部跳转";
                    link.dataset.pdfLinkDest = typeof dest === "string" ? dest : "array";
                    link.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        void (async () => {
                            const targetPage = await resolvePdfDestPage(doc, dest);
                            if (targetPage == null) {
                                showMessage("无法解析该 PDF 内部链接目标", 2200, "error");
                                return;
                            }
                            link.dataset.pdfLinkPage = String(targetPage);
                            goToPage(targetPage);
                        })();
                    });
                }
                slot.linkLayer.appendChild(link);
            }
        } catch { /* 单页链接解析失败不影响页面阅读 */ }
    };

    const renderAllPageLinks = async (token: number, created: PageSlot[]) => {
        for (const slot of created) {
            if (token !== loadToken || destroyed) return;
            await renderPageLinksForSlot(slot, pdfDoc, token);
        }
    };

    const setupDocument = async (
        doc: any,
        token: number,
        setupOpts: {initialPage?: number; preserveZoom?: boolean} = {},
    ) => {
        if (token !== loadToken || destroyed || !pdfjs) return;
        pdfDoc = doc;
        const total = doc.numPages || 0;
        pageLabels = [];
        rawPageLabels = [];
        try {
            const rawLabels = typeof doc.getPageLabels === "function" ? await Promise.resolve(doc.getPageLabels()) : null;
            if (Array.isArray(rawLabels) && rawLabels.length >= total) {
                rawPageLabels = rawLabels.slice(0, total).map((label: any) => String(label ?? "").trim());
            }
        } catch { /* 无页码标签或解析失败时回退为数字页码 */ }
        pageLabels = mergePdfPageLabels(rawPageLabels, loadPdfPageLabelOverrides(path), total);
        const previousZoom = state.zoom || 1;
        state = {page: 1, total, zoom: setupOpts.preserveZoom ? previousZoom : previousZoom};
        container.innerHTML = `<div class="syfe-pdfview-shell">
            <div class="syfe-pdfview-toolbar" role="toolbar" aria-label="PDF 标注与页面工具">
                <button class="b3-button b3-button--text is-active" data-pdf-tool="select" title="选择/阅读：点选标注，选中文本弹出查词与引用">选择</button>
                <button class="b3-button b3-button--text" data-pdf-tool="highlight" title="选中文本后添加高亮标注">高亮</button>
                <button class="b3-button b3-button--text" data-pdf-tool="underline" title="选中文本后添加下划线标注">下划线</button>
                <button class="b3-button b3-button--text" data-pdf-tool="ink" title="按住鼠标自由绘制">画笔</button>
                <button class="b3-button b3-button--text" data-pdf-tool="eraser" title="点击标注即可擦除">橡皮</button>
                <button class="b3-button b3-button--text" data-pdf-tool="note" title="点击页面添加便签">便签</button>
                <button class="b3-button b3-button--text" data-pdf-tool="freetext" title="拖拽或点击创建文本框">文本</button>
                <button class="b3-button b3-button--text" data-pdf-tool="square" title="拖拽绘制矩形">矩形</button>
                <button class="b3-button b3-button--text" data-pdf-tool="circle" title="拖拽绘制椭圆">椭圆</button>
                <button class="b3-button b3-button--text" data-pdf-tool="line" title="拖拽绘制直线">直线</button>
                <button class="b3-button b3-button--text" data-pdf-action="rect-select" title="矩形选区：拖拽框选页面区域并复制嵌入链接 ![[file.pdf#page=N&rect=...]]">矩形选区</button>
                <span class="syfe-pdfview-toolbar__sep"></span>
                <span class="syfe-pdfview-swatches" data-pdf-swatches title="语义配色方案色板"></span>
                <input type="color" data-pdf-color value="#ffd400" title="标注颜色">
                <select class="b3-select" data-pdf-scheme title="PDF 配色方案与语义标签"></select>
                <button class="b3-button b3-button--outline" data-pdf-action="scheme-edit" title="编辑当前 PDF 的颜色方案与语义标签">配色</button>
                <select class="b3-select" data-pdf-width title="线宽">
                    <option value="1">1</option>
                    <option value="2" selected>2</option>
                    <option value="3">3</option>
                    <option value="5">5</option>
                </select>
                <button class="b3-button b3-button--outline" data-pdf-action="edit" disabled title="编辑选中标注的文字">编辑文字</button>
                <button class="b3-button b3-button--outline" data-pdf-action="delete" disabled title="删除选中标注">删除</button>
                <span class="syfe-pdfview-toolbar__sep"></span>
                <button class="b3-button b3-button--outline" data-pdf-action="undo" disabled title="撤销上一步标注或页面修改">撤销</button>
                <button class="b3-button b3-button--outline" data-pdf-action="redo" disabled title="重做已撤销的操作">重做</button>
                <span class="syfe-pdfview-toolbar__sep"></span>
                <button class="b3-button b3-button--outline" data-pdf-action="rotate" title="顺时针旋转当前页 90°">旋转</button>
                <button class="b3-button b3-button--outline" data-pdf-action="duplicate-page" title="复制当前页并插入到其后">复制页</button>
                <button class="b3-button b3-button--outline" data-pdf-action="insert-page" title="在当前页后插入空白页">插空白页</button>
                <button class="b3-button b3-button--outline" data-pdf-action="insert-page-before" title="在当前页前插入空白页">前插空白页</button>
                <button class="b3-button b3-button--outline" data-pdf-action="add-page" title="在文档末尾追加空白页">末尾插页</button>
                <button class="b3-button b3-button--outline" data-pdf-action="extract-page" title="把当前页另存为新的 PDF 文件">提取本页</button>
                <button class="b3-button b3-button--outline" data-pdf-action="divide" title="从当前页前拆分为两个 PDF 文件">拆分 PDF</button>
                <button class="b3-button b3-button--outline" data-pdf-action="delete-page" title="删除当前页">删当前页</button>
                <button class="b3-button b3-button--outline" data-pdf-action="fit-page" title="按窗口高度适配整页">适页</button>
                <select class="b3-select" data-pdf-zoom-preset title="缩放预设">
                    <option value="">缩放…</option>
                    <option value="fit-width">适宽</option>
                    <option value="fit-page">适页</option>
                    <option value="0.5">50%</option>
                    <option value="0.75">75%</option>
                    <option value="1">100%</option>
                    <option value="1.25">125%</option>
                    <option value="1.5">150%</option>
                    <option value="2">200%</option>
                </select>
                <select class="b3-select" data-pdf-theme title="阅读主题">
                    <option value="light">浅色</option>
                    <option value="sepia">护眼</option>
                    <option value="dark">夜间</option>
                </select>
                <span class="syfe-pdfview-toolbar__sep"></span>
                <button class="b3-button b3-button--outline" data-pdf-action="outline" title="浏览 PDF 书签 / 大纲目录并跳转页码">大纲</button>
                <button class="b3-button b3-button--outline" data-pdf-action="thumb-sidebar" title="打开/关闭缩略图侧栏">缩略图</button>
                <button class="b3-button b3-button--outline" data-pdf-action="outline-sidebar" title="打开/关闭大纲侧栏">大纲栏</button>
                <button class="b3-button b3-button--outline" data-pdf-action="search" title="在 PDF 全文查找并高亮匹配 (Ctrl+F)">查找</button>
                <button class="b3-button b3-button--outline" data-pdf-action="cite" title="生成 APA / MLA / Chicago / BibTeX / Markdown 学术引用">引用</button>
                <button class="b3-button b3-button--outline" data-pdf-action="copy-deeplink" title="复制当前页深链接 [[file.pdf#page=N]]">本页深链</button>
                <button class="b3-button b3-button--outline" data-pdf-action="copy-view-link" title="复制指向当前页与滚动/缩放位置的视图链接 [[file.pdf#page=N&offset=...]]">视图链接</button>
                <button class="b3-button b3-button--outline" data-pdf-action="add-outline" title="把当前页添加为 PDF 书签，并写回 PDF 大纲">加书签</button>
                <button class="b3-button b3-button--outline" data-pdf-action="page-labels" title="编辑当前 PDF 的页码标签（每行一页，留空沿用原标签）">页码标签</button>
                <button class="b3-button b3-button--outline" data-pdf-action="copy-annotations" title="把当前 PDF 的标注提取为 Markdown 列表并复制，每条带标注跳转链接">复制标注</button>
                <button class="b3-button b3-button--outline" data-pdf-action="export-note" title="把当前 PDF 的所有标注导出为 Markdown 笔记">导出笔记</button>
                <button class="b3-button b3-button--outline" data-pdf-action="auto-copy" title="开启后，在页面上选中文字即自动复制到剪贴板">选择即复制: 关</button>
                <button class="b3-button b3-button--outline" data-pdf-action="auto-focus" title="复制 PDF 链接后聚焦上次编辑的 Markdown 笔记">自动聚焦: 关</button>
                <button class="b3-button b3-button--outline" data-pdf-action="auto-paste" title="复制 PDF 链接后自动粘贴到上次编辑的 Markdown 笔记">自动粘贴: 关</button>
                <button class="b3-button b3-button--outline" data-pdf-action="autosave" title="修改后自动写回 PDF">自动保存: 开</button>
                <span class="syfe-pdfview-toolbar__sep"></span>
                <button class="b3-button" data-pdf-action="save" title="把标注与页面修改写回原 PDF 文件">保存到 PDF</button>
                <span class="syfe-pdfview-toolbar__status" data-pdf-status></span>
            </div>
            <div class="syfe-pdfview-searchbar" data-pdf-searchbar hidden>
                <input class="b3-text-field syfe-pdfview-searchbar__input" data-pdf-search-input placeholder="在 PDF 中查找…" />
                <span class="syfe-pdfview-searchbar__count" data-pdf-search-count></span>
                <button class="b3-button b3-button--outline" data-pdf-search-prev title="上一个匹配 (Shift+Enter)">↑</button>
                <button class="b3-button b3-button--outline" data-pdf-search-next title="下一个匹配 (Enter)">↓</button>
                <button class="b3-button b3-button--outline" data-pdf-search-close title="关闭查找 (Esc)">✕</button>
            </div>
            <div class="syfe-pdfview-main">
                <aside class="syfe-pdfview-sidebar" data-pdf-sidebar hidden>
                    <div class="syfe-pdfview-sidebar__tabs">
                        <button class="syfe-pdfview-sidebar__tab" data-sidebar-tab="thumbnails" title="页面缩略图">缩略图</button>
                        <button class="syfe-pdfview-sidebar__tab" data-sidebar-tab="outline" title="PDF 书签 / 大纲">大纲</button>
                        <button class="syfe-pdfview-sidebar__close" data-sidebar-close title="关闭侧栏">✕</button>
                    </div>
                    <div class="syfe-pdfview-sidebar__body" data-pdf-sidebar-body></div>
                </aside>
                <div class="syfe-pdfview" tabindex="0"><div class="syfe-pdfview__pages"></div></div>
            </div>
        </div>`;
        shellEl = container.querySelector(".syfe-pdfview-shell") as HTMLElement;
        viewerEl = container.querySelector(".syfe-pdfview") as HTMLElement;
        pagesEl = container.querySelector(".syfe-pdfview__pages") as HTMLElement;
        toolbarEl = container.querySelector(".syfe-pdfview-toolbar") as HTMLElement;
        statusEl = container.querySelector("[data-pdf-status]") as HTMLElement;
        sidebarEl = container.querySelector("[data-pdf-sidebar]") as HTMLElement;
        sidebarBodyEl = container.querySelector("[data-pdf-sidebar-body]") as HTMLElement;
        searchBarEl = container.querySelector("[data-pdf-searchbar]") as HTMLElement;
        searchInputEl = container.querySelector("[data-pdf-search-input]") as HTMLInputElement;
        searchCountEl = container.querySelector("[data-pdf-search-count]") as HTMLElement;
        sidebarMode = null;
        outlineCache = null;
        pageSearchTextCache.clear();
        searchQuery = "";
        searchHits = [];
        searchIndex = -1;
        activeSearchRange = null;
        clearPdfSearchHighlights();
        const loadingEl = document.createElement("div");
        loadingEl.className = "syfe-pdf__loading syfe-pdfview__preparing";
        pagesEl.appendChild(loadingEl);
        bindSearchBar();
        bindSidebarEvents();

        const created: PageSlot[] = [];
        for (let i = 1; i <= total; i++) {
            if (token !== loadToken || destroyed) return;
            loadingEl.textContent = `正在解析页面… ${i} / ${total}`;
            const page = await doc.getPage(i);
            if (token !== loadToken || destroyed) return;
            const baseViewport = page.getViewport({scale: 1});
            const shell = document.createElement("div");
            shell.className = "syfe-pdf-page";
            shell.dataset.page = String(i);
            const canvas = document.createElement("canvas");
            canvas.className = "syfe-pdf-page__canvas";
            canvas.setAttribute("aria-label", `第 ${i} 页`);
            const textLayer = document.createElement("div");
            textLayer.className = "textLayer syfe-pdf-page__text";
            const linkLayer = document.createElement("div");
            linkLayer.className = "syfe-pdf-link-layer";
            const annotLayer = document.createElement("div");
            annotLayer.className = "syfe-pdf-annot-layer";
            shell.appendChild(canvas);
            shell.appendChild(textLayer);
            shell.appendChild(linkLayer);
            shell.appendChild(annotLayer);
            const slot: PageSlot = {
                index: i,
                shell,
                canvas,
                textLayer,
                linkLayer,
                annotLayer,
                baseWidth: baseViewport.width,
                baseHeight: baseViewport.height,
                token: 0,
                renderedZoom: 0,
                rendering: false,
            };
            created.push(slot);
        }
        loadingEl.remove();
        if (token !== loadToken || destroyed) return;
        slots = created;
        for (const slot of slots) {
            pagesEl.appendChild(slot.shell);
            slot.annotLayer.classList.toggle("is-draw", isDrawTool(currentTool));
            slot.annotLayer.classList.toggle("is-eraser", currentTool === "eraser");
            slot.shell.classList.toggle("syfe-pdf-text-tool", isTextMarkTool(currentTool));
            slot.annotLayer.classList.toggle("is-select-tool", currentTool === "select" || currentTool === "eraser");
        }
        pagesEl.addEventListener("click", onPagesOverlayClick);
        pagesEl.addEventListener("pointerdown", onPagesPointerDown);
        bindPdfToolbar();
        applyReaderThemeClass();
        onPageRenderedSearchHook = handlePageRenderedForSearch;
        shellEl?.addEventListener("keydown", onShellKeyDown);
        updateToolbarState();
        void renderAllPageLinks(token, created);

        viewerEl.addEventListener("scroll", onViewerScroll, {passive: true});
        // 首次打开优先铺满可用宽度；页面操作或撤销重做后保留当前缩放
        if (!setupOpts.preserveZoom) {
            const available = Math.max(240, viewerEl.clientWidth - 32);
            const baseW = Math.max(1, slots[0].baseWidth * BASE_SCALE);
            state.zoom = clamp(available / baseW, MIN_ZOOM, 2.2);
        }
        if (Math.abs(state.zoom - 1) > 0.01) {
            // 用 applyZoom 同步每页 shell 尺寸，但不提前触发重绘
            for (const slot of slots) {
                const w = Math.floor(slot.baseWidth * BASE_SCALE * state.zoom);
                const h = Math.floor(slot.baseHeight * BASE_SCALE * state.zoom);
                slot.shell.style.width = `${w}px`;
                slot.shell.style.height = `${h}px`;
            }
        }
        emitState();
        if (typeof ResizeObserver !== "undefined") {
            observer = new ResizeObserver(() => {
                if (!viewerEl || destroyed) return;
                scheduleVisible();
            });
            observer.observe(viewerEl);
        }
        ensureVisiblePages();
        const initPage = clamp(Math.round(setupOpts.initialPage || opts.initialPage || 1), 1, total || 1);
        if (initPage > 1) goToPage(initPage);
        if (opts.initialSelection && opts.initialSelection.trim()) {
            revealSelection(initPage, opts.initialSelection);
        }
    };

    const openPdfBytes = async (
        rawBytes: Uint8Array,
        token: number,
        setupOpts: {initialPage?: number; preserveZoom?: boolean} = {},
    ) => {
        const bytes = new Uint8Array(rawBytes);
        currentBytes = new Uint8Array(bytes);
        try {
            const libDoc = await PDFDocument.load(new Uint8Array(bytes), {ignoreEncryption: true, updateMetadata: false});
            if (token !== loadToken || destroyed) return;
            pdfLibDoc = libDoc;
            annotations = readPdfAnnotations(libDoc).annotations;
            pdfLibAvailable = true;
        } catch {
            if (token !== loadToken || destroyed) return;
            pdfLibDoc = null;
            pdfLibAvailable = false;
            annotations = [];
        }
        if (!pdfjs) {
            const mod: any = await import("pdfjs-dist");
            pdfjs = mod?.getDocument ? mod : (mod?.default || mod);
            pdfjsBaseUrl = new URL(`/plugins/${PLUGIN_NAME}/pdfjs/`, window.location.origin).toString();
            pdfjs.GlobalWorkerOptions.workerSrc = `${pdfjsBaseUrl}pdf.worker.min.js`;
        }
        const baseUrl = pdfjsBaseUrl;
        const task = pdfjs.getDocument({
            data: new Uint8Array(bytes),
            cMapUrl: `${baseUrl}cmaps/`,
            cMapPacked: true,
            standardFontDataUrl: `${baseUrl}standard_fonts/`,
        });
        loadingTask = task;
        const doc = await task.promise;
        if (token !== loadToken || destroyed) {
            try {
                void doc.destroy?.();
            } catch { /* ignore */ }
            return;
        }
        await setupDocument(doc, token, setupOpts);
    };

    const reloadFromBytes = async (bytes: Uint8Array, targetPage: number) => {
        if (destroyed) return;
        const token = ++loadToken;
        cleanupDoc();
        cancelLoading();
        container.innerHTML = `<div class="syfe-pdf__loading">正在应用页面修改…</div>`;
        try {
            await openPdfBytes(bytes, token, {initialPage: targetPage, preserveZoom: true});
        } catch (err: any) {
            if (token !== loadToken || destroyed) return;
            container.innerHTML = `<div class="syfe-pdf__error">加载失败：${escapeHTML(err?.message || String(err))}</div>`;
            throw err;
        }
    };

    const load = async () => {
        if (destroyed) return;
        const token = ++loadToken;
        cleanupDoc();
        cancelLoading();
        undoStack = [];
        redoStack = [];
        undoBusy = false;
        currentBytes = null;
        container.innerHTML = `<div class="syfe-pdf__loading">正在加载 PDF…</div>`;
        try {
            const raw = await readBinaryFile(path);
            if (token !== loadToken || destroyed) return;
            const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
            await openPdfBytes(data, token);
        } catch (err: any) {
            if (token !== loadToken || destroyed) return;
            container.innerHTML = `<div class="syfe-pdf__error">加载失败：${escapeHTML(err?.message || String(err))}</div>`;
        }
    };

    const restoreAnnotation = (snapshot: PdfAnnotation) => {
        const annot = cloneAnnotation(snapshot);
        if (pdfLibAvailable && pdfLibDoc) {
            try {
                addAnnotationToPdf(pdfLibDoc, annot);
            } catch { /* ignore */ }
        }
        if (!annotations.some(a => a.id === annot.id)) annotations.push(annot);
        selectedAnnotationId = annot.id;
        refreshOverlayForPage(annot.pageIndex);
        updateToolbarState();
    };

    const removeAnnotationById = (id: string) => {
        if (annotPopoverAnnotId === id) closeAnnotPopover();
        const annot = annotations.find(a => a.id === id);
        if (!annot) return;
        if (pdfLibAvailable && pdfLibDoc) {
            try {
                removeAnnotationFromPdf(pdfLibDoc, annot);
            } catch { /* ignore */ }
        }
        annotations = annotations.filter(a => a.id !== id);
        if (selectedAnnotationId === id) selectedAnnotationId = null;
        refreshOverlayForPage(annot.pageIndex);
        updateToolbarState();
    };

    const applyAnnotationState = (id: string, contents: string, color?: [number, number, number]) => {
        const annot = annotations.find(a => a.id === id);
        if (!annot) return;
        annot.contents = contents;
        if (color) annot.color = [color[0], color[1], color[2]];
        annot.modifiedAt = new Date().toISOString();
        if (pdfLibAvailable && pdfLibDoc) {
            try {
                updateAnnotationInPdf(pdfLibDoc, annot);
            } catch { /* ignore */ }
        }
        refreshOverlayForPage(annot.pageIndex);
        updateToolbarState();
    };

    const runPageMutation = async (
        busyText: string,
        mutate: (doc: PDFDocument) => Promise<{targetPage: number; label: string}>,
    ) => {
        if (undoBusy || savingAnnotations) return;
        if (!pdfLibAvailable || !pdfLibDoc) {
            showMessage("当前 PDF 无法修改页面（可能已加密或损坏）", 2800, "error");
            return;
        }
        const doc = pdfLibDoc;
        undoBusy = true;
        updateToolbarState(busyText);
        const beforePage = state.page;
        let beforeBytes: Uint8Array | null = null;
        let changed = false;
        try {
            beforeBytes = new Uint8Array(await savePdfDocument(doc));
            const result = await mutate(doc);
            const afterBytes = new Uint8Array(await savePdfDocument(doc));
            undoStack = [{
                kind: "pages",
                before: beforeBytes,
                after: afterBytes,
                beforePage,
                afterPage: result.targetPage,
                label: result.label,
            }];
            redoStack = [];
            await reloadFromBytes(afterBytes, result.targetPage);
            changed = true;
            showMessage(result.label, 2200, "info");
        } catch (err: any) {
            if (beforeBytes) {
                try {
                    await reloadFromBytes(beforeBytes, beforePage);
                } catch { /* ignore */ }
            }
            showMessage(`页面操作失败：${err?.message || String(err)}`, 3400, "error");
        } finally {
            undoBusy = false;
            updateToolbarState();
            if (changed) scheduleAutoSave(600);
        }
    };

    const rotateCurrentPage = () => runPageMutation("正在旋转页面…", async doc => {
        const pageIndex = clamp(state.page - 1, 0, Math.max(0, doc.getPageCount() - 1));
        const page = doc.getPage(pageIndex);
        const current = page.getRotation().angle || 0;
        page.setRotation(degrees((((current + 90) % 360) + 360) % 360));
        return {targetPage: pageIndex + 1, label: `已将第 ${pageIndex + 1} 页顺时针旋转 90°`};
    });

    const duplicateCurrentPage = () => runPageMutation("正在复制页面…", async doc => {
        const pageIndex = clamp(state.page - 1, 0, Math.max(0, doc.getPageCount() - 1));
        const [copied] = await doc.copyPages(doc, [pageIndex]);
        const insertAt = pageIndex + 1;
        doc.insertPage(insertAt, copied);
        return {targetPage: insertAt + 1, label: `已复制第 ${pageIndex + 1} 页`};
    });

    const insertBlankPageAfterCurrent = () => runPageMutation("正在插入空白页…", async doc => {
        const pageIndex = clamp(state.page - 1, 0, Math.max(0, doc.getPageCount() - 1));
        const page = doc.getPage(pageIndex);
        const width = page.getWidth();
        const height = page.getHeight();
        const insertAt = pageIndex + 1;
        doc.insertPage(insertAt, [width, height]);
        return {targetPage: insertAt + 1, label: `已在第 ${pageIndex + 1} 页后插入空白页`};
    });

    const insertBlankPageBeforeCurrent = () => runPageMutation("正在插入空白页…", async doc => {
        const pageIndex = clamp(state.page - 1, 0, Math.max(0, doc.getPageCount() - 1));
        const page = doc.getPage(pageIndex);
        const width = page.getWidth();
        const height = page.getHeight();
        doc.insertPage(pageIndex, [width, height]);
        return {targetPage: pageIndex + 1, label: `已在第 ${pageIndex + 1} 页前插入空白页`};
    });

    const appendBlankPageAtEnd = () => runPageMutation("正在追加空白页…", async doc => {
        const count = doc.getPageCount();
        const last = doc.getPage(Math.max(0, count - 1));
        const width = last.getWidth();
        const height = last.getHeight();
        doc.insertPage(count, [width, height]);
        return {targetPage: count + 1, label: `已在文档末尾追加空白页（第 ${count + 1} 页）`};
    });

    const uniquePdfSiblingPath = async (suffix: string): Promise<string> => {
        const dir = dirname(path);
        const stem = basename(path).replace(/\.pdf$/i, "");
        const names = new Set<string>();
        try {
            const entries = await readDir(dir) as any[];
            for (const entry of entries || []) {
                const name = String(entry?.name || entry?.path || "").split("/").pop() || "";
                if (name) names.add(name.toLowerCase());
            }
        } catch { /* 无法列目录时退回默认名称 */ }
        let index = 1;
        let candidate = joinPath(dir, `${stem}${suffix}.pdf`);
        while (names.has(basename(candidate).toLowerCase())) {
            index++;
            candidate = joinPath(dir, `${stem}${suffix} (${index}).pdf`);
        }
        return candidate;
    };

    const extractCurrentPageToFile = async () => {
        if (undoBusy || savingAnnotations) return;
        if (!pdfLibAvailable || !pdfLibDoc) {
            showMessage("当前 PDF 无法提取页面（可能已加密或损坏）", 2800, "error");
            return;
        }
        undoBusy = true;
        updateToolbarState("正在提取当前页…");
        try {
            const pageIndex = clamp(state.page - 1, 0, Math.max(0, pdfLibDoc.getPageCount() - 1));
            const outDoc = await PDFDocument.create();
            const [copied] = await outDoc.copyPages(pdfLibDoc, [pageIndex]);
            outDoc.addPage(copied);
            const bytes = await savePdfDocument(outDoc);
            const target = await uniquePdfSiblingPath(` 第 ${pageIndex + 1} 页`);
            await writeBinaryFile(target, bytes);
            showMessage(`已提取第 ${pageIndex + 1} 页到 ${basename(target)}`, 3200, "info");
        } catch (err: any) {
            showMessage(`提取页面失败：${err?.message || String(err)}`, 3400, "error");
        } finally {
            undoBusy = false;
            updateToolbarState();
        }
    };

    const dividePdfAtCurrentPage = async () => {
        if (undoBusy || savingAnnotations) return;
        if (!pdfLibAvailable || !pdfLibDoc) {
            showMessage("当前 PDF 无法拆分（可能已加密或损坏）", 2800, "error");
            return;
        }
        const total = pdfLibDoc.getPageCount();
        const pageIndex = clamp(state.page - 1, 0, Math.max(0, total - 1));
        if (pageIndex <= 0) {
            showMessage("当前位于第 1 页，无法从第 1 页前拆分；请先跳到拆分起始页", 3200, "info");
            return;
        }
        let outputPath = "";
        undoBusy = true;
        updateToolbarState("正在生成拆分文件…");
        try {
            const second = await PDFDocument.create();
            const indices = Array.from({length: total - pageIndex}, (_, i) => pageIndex + i);
            const copied = await second.copyPages(pdfLibDoc, indices);
            for (const page of copied) second.addPage(page);
            const secondBytes = await savePdfDocument(second);
            outputPath = await uniquePdfSiblingPath(` 第 ${pageIndex + 1} 页起`);
            await writeBinaryFile(outputPath, secondBytes);
        } catch (err: any) {
            undoBusy = false;
            updateToolbarState();
            showMessage(`拆分 PDF 失败：${err?.message || String(err)}`, 3400, "error");
            return;
        }
        undoBusy = false;
        updateToolbarState();
        await runPageMutation("正在拆分 PDF…", async doc => {
            const count = doc.getPageCount();
            for (let i = count - 1; i >= pageIndex; i--) doc.removePage(i);
            return {
                targetPage: Math.max(1, pageIndex),
                label: `已从第 ${pageIndex + 1} 页前拆分：原文件保留前 ${pageIndex} 页，后半部分保存为 ${basename(outputPath)}`,
            };
        });
    };

    const deleteCurrentPage = () => {
        if (pdfLibDoc && pdfLibDoc.getPageCount() <= 1) {
            showMessage("至少保留一页，不能删除唯一页面", 2400, "info");
            return;
        }
        return runPageMutation("正在删除页面…", async doc => {
            const count = doc.getPageCount();
            const pageIndex = clamp(state.page - 1, 0, count - 1);
            doc.removePage(pageIndex);
            const remaining = count - 1;
            const targetPage = clamp(state.page, 1, remaining);
            return {targetPage, label: `已删除第 ${pageIndex + 1} 页`};
        });
    };

    const undoPdfAction = async () => {
        if (undoBusy) return;
        const action = undoStack.pop();
        if (!action) {
            updateToolbarState();
            return;
        }
        if (action.kind === "pages") {
            undoBusy = true;
            redoStack.push(action);
            updateToolbarState("正在撤销…");
            let changed = false;
            try {
                await reloadFromBytes(action.before, action.beforePage);
                changed = true;
                showMessage(`已撤销：${action.label}`, 1800, "info");
            } catch (err: any) {
                redoStack.pop();
                undoStack.push(action);
                showMessage(`撤销失败：${err?.message || String(err)}`, 3000, "error");
            } finally {
                undoBusy = false;
                updateToolbarState();
                if (changed) scheduleAutoSave(600);
            }
            return;
        }
        redoStack.push(action);
        if (action.kind === "annot-add") removeAnnotationById(action.annot.id);
        else if (action.kind === "annot-delete") restoreAnnotation(action.annot);
        else if (action.kind === "annot-modify") applyAnnotationState(action.id, action.beforeContents, action.beforeColor);
        updateToolbarState();
        scheduleAutoSave();
        showMessage("已撤销标注修改", 1400, "info");
    };

    const redoPdfAction = async () => {
        if (undoBusy) return;
        const action = redoStack.pop();
        if (!action) {
            updateToolbarState();
            return;
        }
        if (action.kind === "pages") {
            undoBusy = true;
            undoStack.push(action);
            updateToolbarState("正在重做…");
            let changed = false;
            try {
                await reloadFromBytes(action.after, action.afterPage);
                changed = true;
                showMessage(`已重做：${action.label}`, 1800, "info");
            } catch (err: any) {
                undoStack.pop();
                redoStack.push(action);
                showMessage(`重做失败：${err?.message || String(err)}`, 3000, "error");
            } finally {
                undoBusy = false;
                updateToolbarState();
                if (changed) scheduleAutoSave(600);
            }
            return;
        }
        undoStack.push(action);
        if (action.kind === "annot-add") restoreAnnotation(action.annot);
        else if (action.kind === "annot-delete") removeAnnotationById(action.annot.id);
        else if (action.kind === "annot-modify") applyAnnotationState(action.id, action.afterContents, action.afterColor);
        updateToolbarState();
        scheduleAutoSave();
        showMessage("已重做标注修改", 1400, "info");
    };

    // ===== PDF 大纲 / 书签目录（对应 pdf-plus outline）=====
    const openOutlineDialog = async () => {
        if (!pdfDoc) return;
        let outline: any[] = [];
        try {
            outline = (await pdfDoc.getOutline()) || [];
        } catch {
            outline = [];
        }
        if (!Array.isArray(outline) || !outline.length) {
            showMessage("当前 PDF 没有书签/大纲目录", 3000, "info");
            return;
        }
        const entries: PdfOutlineEntry[] = [];
        const resolveDestPage = (dest: any) => resolvePdfDestPage(pdfDoc, dest);
        const walk = async (items: any[], depth: number) => {
            for (const it of items || []) {
                if (!it) continue;
                const page = it.dest ? await resolveDestPage(it.dest) : null;
                entries.push({
                    title: String(it.title || "(无标题)").trim() || "(无标题)",
                    depth,
                    page,
                    url: it.url ? String(it.url) : undefined,
                    bold: !!it.bold,
                    italic: !!it.italic,
                });
                if (Array.isArray(it.items) && it.items.length) await walk(it.items, depth + 1);
            }
        };
        await walk(outline, 0);
        if (!entries.length) {
            showMessage("当前 PDF 大纲为空", 3000, "info");
            return;
        }
        const dlg = new Dialog({
            title: `PDF 大纲（${entries.length} 项）`,
            width: "540px",
            height: "620px",
            content: `<div class="b3-dialog__content syfe-pdf-outline">
                <input class="b3-text-field syfe-pdf-outline__filter" id="syfe-pdf-outline-filter" placeholder="筛选书签标题…" />
                <div class="syfe-pdf-outline__list" id="syfe-pdf-outline-list"></div>
                <div class="syfe-pdf-outline__foot">
                    <span id="syfe-pdf-outline-status"></span>
                    <span class="syfe-pdf-outline__actions">
                        <button class="b3-button b3-button--outline" id="syfe-pdf-outline-copy-list" title="把整份 PDF 大纲复制为带层级缩进的 Markdown 列表，每条含页码链接">复制为列表</button>
                        <button class="b3-button b3-button--outline" id="syfe-pdf-outline-copy-headings" title="把整份 PDF 大纲复制为 Markdown 标题，标题下附页码链接">复制为标题</button>
                        <button class="b3-button b3-button--outline" id="syfe-pdf-outline-close">关闭</button>
                    </span>
                </div>
            </div>`,
        });
        const filterEl = dlg.element.querySelector("#syfe-pdf-outline-filter") as HTMLInputElement;
        const listEl = dlg.element.querySelector("#syfe-pdf-outline-list") as HTMLElement;
        const statusEl = dlg.element.querySelector("#syfe-pdf-outline-status") as HTMLElement;
        const render = (keyword: string) => {
            const kw = keyword.trim().toLowerCase();
            listEl.innerHTML = "";
            let shown = 0;
            entries.forEach((entry, idx) => {
                if (kw && !entry.title.toLowerCase().includes(kw)) return;
                shown++;
                const row = document.createElement("button");
                row.type = "button";
                row.className = "syfe-pdf-outline__item";
                row.dataset.outlineIndex = String(idx);
                if (entry.page != null) row.dataset.outlinePage = String(entry.page);
                row.style.paddingLeft = `${10 + Math.min(entry.depth, 8) * 16}px`;
                if (entry.bold) row.style.fontWeight = "600";
                if (entry.italic) row.style.fontStyle = "italic";
                const titleEl = document.createElement("span");
                titleEl.className = "syfe-pdf-outline__title";
                titleEl.textContent = entry.title;
                const pageEl = document.createElement("span");
                pageEl.className = "syfe-pdf-outline__page";
                pageEl.textContent = entry.page != null
                    ? (pageLabels[entry.page - 1] && String(pageLabels[entry.page - 1]).trim()
                        ? `${String(pageLabels[entry.page - 1]).trim()} · 第 ${entry.page} 页`
                        : `第 ${entry.page} 页`)
                    : (entry.url ? "链接" : "");
                row.appendChild(titleEl);
                row.appendChild(pageEl);
                if (entry.page == null && !entry.url) {
                    row.disabled = true;
                    row.classList.add("is-disabled");
                }
                row.addEventListener("click", () => {
                    if (entry.page != null) {
                        goToPage(entry.page);
                        dlg.destroy();
                        return;
                    }
                    if (entry.url) {
                        try { window.open(entry.url, "_blank"); } catch { showMessage("无法打开外部链接", 2500, "error"); }
                    }
                });
                listEl.appendChild(row);
            });
            statusEl.textContent = kw ? `匹配 ${shown} / ${entries.length} 项` : `共 ${entries.length} 项`;
            if (!shown) {
                const empty = document.createElement("div");
                empty.className = "syfe-pdf-outline__empty";
                empty.textContent = "没有匹配的书签";
                listEl.appendChild(empty);
            }
        };
        filterEl.addEventListener("input", () => render(filterEl.value));
        const copyOutline = async (mode: "list" | "heading"): Promise<void> => {
            const md = formatPdfOutlineMarkdown(entries, mode, path);
            if (!md) {
                showMessage("当前 PDF 大纲为空，无法复制", 2600, "info");
                return;
            }
            try {
                await navigator.clipboard.writeText(md);
                const label = mode === "list" ? "Markdown 列表" : "Markdown 标题";
                statusEl.textContent = `已复制${label}（${entries.length} 项）`;
                showMessage(`已复制 PDF 大纲为${label}（${entries.length} 项）`, 2800, "info");
            } catch {
                showMessage("复制失败，请检查剪贴板权限后重试", 3200, "error");
            }
        };
        (dlg.element.querySelector("#syfe-pdf-outline-copy-list") as HTMLButtonElement).addEventListener("click", () => void copyOutline("list"));
        (dlg.element.querySelector("#syfe-pdf-outline-copy-headings") as HTMLButtonElement).addEventListener("click", () => void copyOutline("heading"));
        (dlg.element.querySelector("#syfe-pdf-outline-close") as HTMLButtonElement).addEventListener("click", () => dlg.destroy());
        render("");
        window.setTimeout(() => filterEl.focus(), 30);
    };

    const persistCitationFormatPref = async (fmt: PdfCitationFormat) => {
        citationFormat = normalizePdfCitationFormat(fmt);
        try { localStorage.setItem("syfe-pdf-cite-format", citationFormat); } catch { /* ignore */ }
        try {
            const raw = await plugin?.loadData?.("pdf-center-settings.json");
            const cur = raw && typeof raw === "object" ? raw : {};
            await plugin?.saveData?.("pdf-center-settings.json", {...cur, selectionFormat: citationFormat});
        } catch { /* ignore */ }
        document.querySelectorAll<HTMLSelectElement>(".syfe-pdfview-selbar [data-sel-format]").forEach(sel => {
            sel.value = citationFormat;
        });
    };

    const openCopyFormatDialog = () => {
        const copyDescriptions: Record<string, string> = {
            link: "仅 [[文件.pdf#page=N|别名]] 链接",
            quote: "Markdown 引用块 + 跳转链接",
            callout: "Obsidian Callout 引用 + 跳转链接",
        };
        const dlg = new Dialog({
            title: "复制格式菜单（PDF++）",
            width: "460px",
            content: `<div class="b3-dialog__content syfe-pdf-format-menu">
                <div class="syfe-pdf-format-menu__hint">选择把 PDF 选区复制到 Markdown 时使用的引用格式：</div>
                ${PDF_CITATION_FORMATS.map(fmt => `<button type="button" class="syfe-pdf-format-menu__item${fmt.id === citationFormat ? " is-active" : ""}" data-pdf-copy-format="${escapeHTML(fmt.id)}">
                    <span class="syfe-pdf-format-menu__label">${escapeHTML(fmt.label)}</span>
                    <span class="syfe-pdf-format-menu__desc">${escapeHTML(copyDescriptions[fmt.id] || "")}</span>
                </button>`).join("")}
            </div>`,
        });
        dlg.element.querySelectorAll<HTMLElement>("[data-pdf-copy-format]").forEach(btn => {
            btn.addEventListener("click", () => {
                const id = normalizePdfCitationFormat(btn.dataset.pdfCopyFormat);
                void persistCitationFormatPref(id);
                showMessage(`复制格式已切换为：${PDF_CITATION_FORMATS.find(f => f.id === id)?.label || id}`, 2000, "info");
                dlg.destroy();
            });
        });
    };

    const openDisplayTextFormatMenu = () => {
        const current = loadPdfDisplayTextFormat();
        const dlg = new Dialog({
            title: "显示文本格式菜单（PDF++）",
            width: "460px",
            content: `<div class="b3-dialog__content syfe-pdf-format-menu">
                <div class="syfe-pdf-format-menu__hint">控制 PDF 引用链接在 Markdown 中显示的别名文本：</div>
                ${PDF_DISPLAY_TEXT_FORMATS.map(fmt => `<button type="button" class="syfe-pdf-format-menu__item${fmt.id === current ? " is-active" : ""}" data-pdf-display-format="${escapeHTML(fmt.id)}">
                    <span class="syfe-pdf-format-menu__label">${escapeHTML(fmt.label)}</span>
                    <span class="syfe-pdf-format-menu__desc">${escapeHTML(fmt.description)}</span>
                </button>`).join("")}
            </div>`,
        });
        dlg.element.querySelectorAll<HTMLElement>("[data-pdf-display-format]").forEach(btn => {
            btn.addEventListener("click", () => {
                const fmt = savePdfDisplayTextFormat(btn.dataset.pdfDisplayFormat as PdfDisplayTextFormat);
                const item = PDF_DISPLAY_TEXT_FORMATS.find(f => f.id === fmt);
                showMessage(`显示文本格式已切换为：${item?.label || fmt}`, 2000, "info");
                dlg.destroy();
            });
        });
    };

    const getCitationPrefs = () => ({
        format: citationFormat,
        displayFormat: loadPdfDisplayTextFormat(),
        autoFocus: autoFocusEnabled,
        autoPaste: autoPasteEnabled,
    });

    const handleCopiedPdfCitation = async (text: string): Promise<void> => {
        if (autoPasteEnabled) {
            const target = insertMarkdownIntoLastActiveOrVisibleTab(plugin, text);
            if (target) {
                await saveMarkdownTabInstance(target.tab);
                showMessage(`已复制 PDF 引用并自动粘贴到 ${target.path || "Markdown 笔记"}`, 2400, "info");
                return;
            }
            showMessage("已复制 PDF 引用（未找到可写入的 Markdown 笔记）", 2600, "info");
            return;
        }
        if (autoFocusEnabled) {
            const ok = focusLastActiveMarkdownTab();
            showMessage(ok ? "已复制 PDF 引用并聚焦上次编辑的笔记" : "已复制 PDF 引用（未找到可聚焦的 Markdown 笔记）", 2400, "info");
            return;
        }
        showMessage("已复制 PDF 引用", 1800, "info");
    };

    const toggleAutoFocus = (): boolean => {
        autoFocusEnabled = savePdfBoolPref(PDF_AUTO_FOCUS_KEY, !autoFocusEnabled);
        updateToolbarState(autoFocusEnabled ? "自动聚焦已开启" : "自动聚焦已关闭");
        showMessage(autoFocusEnabled ? "自动聚焦已开启：复制 PDF 引用后聚焦上次编辑的笔记" : "自动聚焦已关闭", 2400, "info");
        return autoFocusEnabled;
    };

    const toggleAutoPaste = (): boolean => {
        autoPasteEnabled = savePdfBoolPref(PDF_AUTO_PASTE_KEY, !autoPasteEnabled);
        updateToolbarState(autoPasteEnabled ? "自动粘贴已开启" : "自动粘贴已关闭");
        showMessage(autoPasteEnabled ? "自动粘贴已开启：复制 PDF 引用后自动粘贴到上次编辑的笔记" : "自动粘贴已关闭", 2400, "info");
        return autoPasteEnabled;
    };

    const getAutoModes = () => ({autoFocus: autoFocusEnabled, autoPaste: autoPasteEnabled});

    const getPdfOutlineEntries = async (): Promise<PdfOutlineEntry[]> => {
        if (outlineCache) return outlineCache;
        if (!pdfDoc) return [];
        let outline: any[] = [];
        try {
            outline = (await pdfDoc.getOutline()) || [];
        } catch {
            outline = [];
        }
        const entries: PdfOutlineEntry[] = [];
        const walk = async (items: any[], depth: number) => {
            for (const item of items || []) {
                if (!item) continue;
                let targetPage = 0;
                try {
                    if (item.dest) {
                        targetPage = (await resolvePdfDestPage(pdfDoc, item.dest)) || 0;
                    } else if (typeof item.url === "string" && /^#page=\d+$/i.test(item.url)) {
                        targetPage = Number(item.url.replace(/^#page=/i, ""));
                    }
                } catch {
                    targetPage = 0;
                }
                entries.push({
                    title: String(item.title || "未命名书签"),
                    depth,
                    page: targetPage > 0 ? targetPage : null,
                    url: typeof item.url === "string" ? item.url : undefined,
                    bold: !!item.bold,
                    italic: !!item.italic,
                });
                if (Array.isArray(item.items) && item.items.length) {
                    await walk(item.items, depth + 1);
                }
            }
        };
        await walk(outline, 0);
        outlineCache = entries;
        return entries;
    };

    const copyOutlineAs = async (mode: "list" | "heading"): Promise<boolean> => {
        const entries = await getPdfOutlineEntries();
        if (!entries.length) {
            showMessage("当前 PDF 没有可复制的书签 / 大纲", 2600, "info");
            return false;
        }
        const md = formatPdfOutlineMarkdown(entries, mode, path);
        if (!md || !md.trim()) {
            showMessage("当前 PDF 大纲为空，无法复制", 2400, "info");
            return false;
        }
        try {
            await navigator.clipboard.writeText(md);
            showMessage(mode === "heading" ? `已复制大纲为 Markdown 标题（${entries.length} 项）` : `已复制大纲为 Markdown 列表（${entries.length} 项）`, 2400, "info");
            updateToolbarState("已复制 PDF 大纲");
            return true;
        } catch {
            showMessage("复制失败，请检查剪贴板权限后重试", 3200, "error");
            return false;
        }
    };

    const renderSidebarOutline = async (token: number) => {
        const entries = await getPdfOutlineEntries();
        if (token !== sidebarToken || sidebarMode !== "outline" || !sidebarBodyEl) return;
        if (!entries.length) {
            sidebarBodyEl.innerHTML = `<div class="syfe-pdfview-sidebar__empty">此 PDF 没有书签 / 大纲</div>`;
            return;
        }
        const rows = entries.map((entry, idx) => {
            const page = entry.page ? Math.max(1, Math.round(entry.page)) : 0;
            const right = page ? `第 ${page} 页` : (entry.url ? "外部链接" : "");
            const weight = entry.bold ? "font-weight:600;" : "";
            const style = `padding-left:${10 + Math.min(entry.depth, 8) * 14}px;${weight}${entry.italic ? "font-style:italic;" : ""}`;
            return `<button type="button" class="syfe-pdfview-outline-item" style="${style}" data-pdf-outline-index="${idx}" data-pdf-outline-page="${page}" data-pdf-outline-url="${escapeHTML(entry.url || "")}" title="${escapeHTML(entry.title)}">
                <span class="syfe-pdfview-outline-item__title">${escapeHTML(entry.title)}</span>
                <span class="syfe-pdfview-outline-item__page">${escapeHTML(right)}</span>
            </button>`;
        }).join("");
        sidebarBodyEl.innerHTML = `<div class="syfe-pdfview-outline-toolbar">
                <button type="button" class="b3-button b3-button--outline" data-pdf-outline-copy="heading" title="把 PDF 大纲复制为 Markdown 标题">复制为标题</button>
                <button type="button" class="b3-button b3-button--outline" data-pdf-outline-copy="list" title="把 PDF 大纲复制为 Markdown 列表">复制为列表</button>
            </div>
            <div class="syfe-pdfview-outline-list">${rows}</div>`;
    };

    const renderSidebarThumbnails = (token: number) => {
        if (!pdfDoc || !sidebarBodyEl) return;
        thumbObserver?.disconnect();
        thumbObserver = null;
        const total = state.total || 0;
        const items: string[] = [];
        for (let i = 1; i <= total; i++) {
            const slot = slots[i - 1];
            const w = Math.max(1, slot?.baseWidth || 612);
            const h = Math.max(1, slot?.baseHeight || 792);
            const cssW = 112;
            const cssH = Math.max(40, Math.round(cssW * h / w));
            items.push(`<button type="button" class="syfe-pdfview-thumb${i === state.page ? " is-active" : ""}" data-pdf-thumb-page="${i}" title="第 ${escapeHTML(pageLabelFor(i))} 页">
                <canvas class="syfe-pdfview-thumb__canvas" width="${cssW}" height="${cssH}" style="width:${cssW}px;height:${cssH}px"></canvas>
                <span class="syfe-pdfview-thumb__label">${escapeHTML(pageLabelFor(i))}</span>
            </button>`);
        }
        sidebarBodyEl.innerHTML = `<div class="syfe-pdfview-thumbs">${items.join("")}</div>`;
        const renderThumb = async (btn: HTMLElement) => {
            if (btn.dataset.rendered === "1" || btn.dataset.rendering === "1" || !pdfDoc) return;
            const pageNum = Number(btn.dataset.pdfThumbPage || 0);
            if (!pageNum) return;
            const canvas = btn.querySelector("canvas") as HTMLCanvasElement | null;
            if (!canvas) return;
            btn.dataset.rendering = "1";
            try {
                const page = await pdfDoc.getPage(pageNum);
                if (token !== sidebarToken || sidebarMode !== "thumbnails" || !btn.isConnected) return;
                const baseViewport = page.getViewport({scale: 1});
                const scale = 112 / Math.max(1, baseViewport.width);
                const viewport = page.getViewport({scale});
                const dpr = Math.min(window.devicePixelRatio || 1, 2);
                canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
                canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
                canvas.style.width = `${Math.floor(viewport.width)}px`;
                canvas.style.height = `${Math.floor(viewport.height)}px`;
                const ctx = canvas.getContext("2d", {alpha: false});
                if (!ctx) return;
                await page.render({
                    canvasContext: ctx,
                    viewport,
                    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
                }).promise;
                btn.dataset.rendered = "1";
            } catch {
                /* ignore thumbnail render failures */
            } finally {
                delete btn.dataset.rendering;
            }
        };
        const buttons = Array.from(sidebarBodyEl.querySelectorAll<HTMLElement>("[data-pdf-thumb-page]"));
        if (typeof IntersectionObserver !== "undefined") {
            thumbObserver = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (entry.isIntersecting) void renderThumb(entry.target as HTMLElement);
                }
            }, {root: sidebarBodyEl, rootMargin: "240px 0px"});
            for (const btn of buttons) thumbObserver.observe(btn);
        }
        const initial = buttons.filter((btn, idx) => idx < 3 || Number(btn.dataset.pdfThumbPage) === state.page).slice(0, 6);
        for (const btn of initial) void renderThumb(btn);
    };

    const setSidebarMode = (mode: "thumbnails" | "outline") => {
        if (!sidebarEl || !sidebarBodyEl) return;
        sidebarMode = mode;
        sidebarEl.hidden = false;
        const token = ++sidebarToken;
        sidebarEl.querySelectorAll<HTMLElement>("[data-sidebar-tab]").forEach(btn => {
            btn.classList.toggle("is-active", btn.dataset.sidebarTab === mode);
        });
        if (mode === "thumbnails") {
            renderSidebarThumbnails(token);
        } else {
            sidebarBodyEl.innerHTML = `<div class="syfe-pdfview-sidebar__empty">正在读取大纲…</div>`;
            void renderSidebarOutline(token);
        }
        updateToolbarState();
    };

    const closeSidebar = () => {
        thumbObserver?.disconnect();
        thumbObserver = null;
        sidebarToken += 1;
        sidebarMode = null;
        if (sidebarEl) sidebarEl.hidden = true;
        if (sidebarBodyEl) sidebarBodyEl.innerHTML = "";
        updateToolbarState();
    };

    const toggleSidebar = (mode?: "thumbnails" | "outline"): "thumbnails" | "outline" | null => {
        const next = mode || sidebarMode || "thumbnails";
        if (sidebarMode === next && sidebarEl && !sidebarEl.hidden) {
            closeSidebar();
            return null;
        }
        setSidebarMode(next);
        return sidebarMode;
    };

    const getSidebarState = () => ({
        open: !!(sidebarEl && !sidebarEl.hidden && sidebarMode),
        mode: sidebarMode,
    });

    const bindSidebarEvents = () => {
        if (!sidebarEl || sidebarEl.dataset.bound === "1") return;
        sidebarEl.dataset.bound = "1";
        sidebarEl.addEventListener("click", (ev: MouseEvent) => {
            const target = ev.target as HTMLElement | null;
            if (!target) return;
            if (target.closest("[data-sidebar-close]")) {
                closeSidebar();
                return;
            }
            const tabBtn = target.closest("[data-sidebar-tab]") as HTMLElement | null;
            if (tabBtn?.dataset.sidebarTab === "thumbnails" || tabBtn?.dataset.sidebarTab === "outline") {
                if (sidebarMode === tabBtn.dataset.sidebarTab) closeSidebar();
                else setSidebarMode(tabBtn.dataset.sidebarTab);
                return;
            }
            const copyBtn = target.closest("[data-pdf-outline-copy]") as HTMLElement | null;
            if (copyBtn) {
                const mode = copyBtn.dataset.pdfOutlineCopy === "heading" ? "heading" : "list";
                void copyOutlineAs(mode);
                return;
            }
            const thumbBtn = target.closest("[data-pdf-thumb-page]") as HTMLElement | null;
            if (thumbBtn) {
                const pageNum = Number(thumbBtn.dataset.pdfThumbPage || 0);
                if (pageNum > 0) goToPage(pageNum);
                return;
            }
            const outlineBtn = target.closest("[data-pdf-outline-page]") as HTMLElement | null;
            if (outlineBtn) {
                const pageNum = Number(outlineBtn.dataset.pdfOutlinePage || 0);
                if (pageNum > 0) {
                    goToPage(pageNum);
                } else {
                    const idx = Number(outlineBtn.dataset.pdfOutlineIndex || -1);
                    const url = outlineBtn.dataset.pdfOutlineUrl || outlineCache?.[idx]?.url;
                    if (url) window.open(url, "_blank", "noopener");
                }
            }
        });
    };

    const syncSidebarActive = () => {
        if (!sidebarEl || sidebarMode !== "thumbnails") return;
        sidebarEl.querySelectorAll<HTMLElement>("[data-pdf-thumb-page]").forEach(btn => {
            btn.classList.toggle("is-active", Number(btn.dataset.pdfThumbPage) === state.page);
        });
    };
    syncSidebarActiveHook = syncSidebarActive;

    const getPageSearchText = async (pageNum: number): Promise<string> => {
        if (pageSearchTextCache.has(pageNum)) return pageSearchTextCache.get(pageNum) || "";
        if (!pdfDoc) return "";
        let norm = "";
        try {
            const page = await pdfDoc.getPage(pageNum);
            const content = await page.getTextContent();
            const raw = (content?.items || []).map((it: any) => String(it?.str || "")).join("");
            norm = normalizePdfSearchText(raw);
        } catch {
            norm = "";
        }
        pageSearchTextCache.set(pageNum, norm);
        return norm;
    };

    const updateSearchUI = () => {
        if (searchCountEl) {
            if (!searchBarEl || searchBarEl.hidden || !searchQuery.trim()) {
                searchCountEl.textContent = "";
            } else if (!searchHits.length) {
                searchCountEl.textContent = "0 个匹配";
            } else {
                const hit = searchHits[Math.max(0, searchIndex)];
                searchCountEl.textContent = `${searchIndex + 1} / ${searchHits.length} · 第 ${hit?.page || state.page} 页`;
            }
        }
        updateToolbarState();
    };

    const applySearchHighlights = () => {
        const highlights = (window as any).CSS?.highlights;
        const HighlightCtor = (window as any).Highlight;
        if (!highlights || typeof HighlightCtor !== "function") {
            activeSearchRange = null;
            return;
        }
        const normQuery = normalizePdfSearchText(searchQuery);
        if (!normQuery || !searchHits.length) {
            clearPdfSearchHighlights();
            activeSearchRange = null;
            return;
        }
        const activeHit = searchIndex >= 0 ? searchHits[searchIndex] : null;
        const normalRanges: Range[] = [];
        const activeRanges: Range[] = [];
        for (const slot of slots) {
            if (!slot.textLayer?.isConnected || !slot.textLayer.textContent?.trim()) continue;
            const {hay, map} = buildPdfTextLayerMap(slot.textLayer);
            if (!hay) continue;
            let from = 0;
            let occ = 0;
            while (from <= hay.length) {
                const idx = hay.indexOf(normQuery, from);
                if (idx < 0) break;
                const range = makePdfTextRange(map, idx, normQuery.length);
                if (range) {
                    if (activeHit && activeHit.page === slot.index && activeHit.occurrence === occ) activeRanges.push(range);
                    else normalRanges.push(range);
                }
                occ += 1;
                from = idx + Math.max(1, normQuery.length);
            }
        }
        try {
            if (normalRanges.length) highlights.set(PDF_SEARCH_HIGHLIGHT_NAME, new HighlightCtor(...normalRanges));
            else highlights.delete(PDF_SEARCH_HIGHLIGHT_NAME);
            if (activeRanges.length) {
                highlights.set(PDF_SEARCH_ACTIVE_HIGHLIGHT_NAME, new HighlightCtor(...activeRanges));
                activeSearchRange = activeRanges[0];
            } else {
                highlights.delete(PDF_SEARCH_ACTIVE_HIGHLIGHT_NAME);
                activeSearchRange = null;
            }
        } catch {
            activeSearchRange = null;
        }
    };

    const scrollToActiveSearchHit = () => {
        if (!viewerEl || !activeSearchRange) return;
        try {
            const rect = activeSearchRange.getBoundingClientRect();
            if (!rect.width && !rect.height) return;
            const viewerRect = viewerEl.getBoundingClientRect();
            if (rect.top < viewerRect.top || rect.bottom > viewerRect.bottom) {
                viewerEl.scrollTop += rect.top - viewerRect.top - Math.max(60, viewerRect.height * 0.3);
            }
        } catch { /* ignore */ }
    };

    const runPdfSearch = async (rawQuery: string) => {
        const query = String(rawQuery ?? "");
        searchQuery = query;
        const token = ++searchRunToken;
        if (searchJumpTimer) {
            window.clearTimeout(searchJumpTimer);
            searchJumpTimer = 0;
        }
        searchHits = [];
        searchIndex = -1;
        activeSearchRange = null;
        clearPdfSearchHighlights();
        const norm = normalizePdfSearchText(query);
        if (!norm || !pdfDoc) {
            updateSearchUI();
            return;
        }
        const total = state.total || pdfDoc.numPages || 0;
        const hits: PdfSearchHit[] = [];
        for (let p = 1; p <= total; p++) {
            if (token !== searchRunToken || destroyed) return;
            const text = await getPageSearchText(p);
            let from = 0;
            let occ = 0;
            while (from <= text.length) {
                const idx = text.indexOf(norm, from);
                if (idx < 0) break;
                hits.push({page: p, occurrence: occ});
                occ += 1;
                from = idx + Math.max(1, norm.length);
            }
            if (p % 4 === 0) await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        }
        if (token !== searchRunToken || destroyed) return;
        searchHits = hits;
        searchIndex = hits.length ? 0 : -1;
        updateSearchUI();
        if (hits.length) jumpToSearchHit();
    };

    const jumpToSearchHit = () => {
        const hit = searchHits[searchIndex];
        if (!hit) {
            updateSearchUI();
            return;
        }
        if (searchJumpTimer) window.clearTimeout(searchJumpTimer);
        searchJumpTimer = 0;
        if (state.page !== hit.page) goToPage(hit.page);
        let attempts = 0;
        const tryApply = () => {
            if (destroyed) return;
            const slot = slots[hit.page - 1];
            if (!slot) return;
            if (slot.renderedZoom === state.zoom && !!slot.textLayer.textContent?.trim()) {
                applySearchHighlights();
                updateSearchUI();
                scrollToActiveSearchHit();
                return;
            }
            if (attempts++ < 80) searchJumpTimer = window.setTimeout(tryApply, 80);
        };
        searchJumpTimer = window.setTimeout(tryApply, 40);
    };

    const handlePageRenderedForSearch = () => {
        const hit = searchHits[searchIndex];
        if (!hit || !searchQuery.trim()) return;
        const slot = slots[hit.page - 1];
        if (slot?.renderedZoom !== state.zoom) return;
        applySearchHighlights();
        scrollToActiveSearchHit();
    };

    const openSearchBar = () => {
        if (!searchBarEl) return;
        searchBarEl.hidden = false;
        if (searchInputEl) {
            if (searchInputEl.value !== searchQuery) searchInputEl.value = searchQuery;
            searchInputEl.focus();
            searchInputEl.select();
        }
        updateSearchUI();
    };

    const closeSearchBar = () => {
        if (searchDebounceTimer) {
            window.clearTimeout(searchDebounceTimer);
            searchDebounceTimer = 0;
        }
        if (searchJumpTimer) {
            window.clearTimeout(searchJumpTimer);
            searchJumpTimer = 0;
        }
        searchRunToken += 1;
        searchQuery = "";
        searchHits = [];
        searchIndex = -1;
        activeSearchRange = null;
        clearPdfSearchHighlights();
        if (searchBarEl) searchBarEl.hidden = true;
        if (searchInputEl) searchInputEl.value = "";
        updateSearchUI();
    };

    const findNext = (dir: 1 | -1 = 1) => {
        if (!searchBarEl || searchBarEl.hidden) {
            openSearchBar();
            if (normalizePdfSearchText(searchQuery)) void runPdfSearch(searchQuery);
            return;
        }
        if (!normalizePdfSearchText(searchQuery)) return;
        if (!searchHits.length) {
            void runPdfSearch(searchQuery);
            return;
        }
        const len = searchHits.length;
        searchIndex = (searchIndex + dir + len) % len;
        updateSearchUI();
        jumpToSearchHit();
    };

    const findPrev = () => findNext(-1);

    const getSearchState = () => ({
        open: !!(searchBarEl && !searchBarEl.hidden),
        query: searchQuery,
        total: searchHits.length,
        index: searchIndex,
        page: searchHits[searchIndex]?.page || 0,
    });

    const bindSearchBar = () => {
        if (!searchBarEl || !searchInputEl || searchBarEl.dataset.bound === "1") return;
        const input = searchInputEl;
        searchBarEl.dataset.bound = "1";
        input.addEventListener("input", () => {
            const value = input.value;
            if (searchDebounceTimer) window.clearTimeout(searchDebounceTimer);
            searchDebounceTimer = window.setTimeout(() => {
                searchDebounceTimer = 0;
                void runPdfSearch(value);
            }, 180);
        });
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                e.preventDefault();
                if (searchDebounceTimer) {
                    window.clearTimeout(searchDebounceTimer);
                    searchDebounceTimer = 0;
                    void runPdfSearch(input.value).then(() => {
                        if (searchHits.length) {
                            searchIndex = e.shiftKey ? searchHits.length - 1 : 0;
                            updateSearchUI();
                            jumpToSearchHit();
                        }
                    });
                    return;
                }
                if (e.shiftKey) findPrev();
                else findNext(1);
            } else if (e.key === "Escape") {
                e.preventDefault();
                closeSearchBar();
                viewerEl?.focus();
            }
        });
        searchBarEl.addEventListener("click", (e: MouseEvent) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest("[data-pdf-search-next]")) {
                findNext(1);
            } else if (target?.closest("[data-pdf-search-prev]")) {
                findPrev();
            } else if (target?.closest("[data-pdf-search-close]")) {
                closeSearchBar();
            }
        });
    };

    const onShellKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
            e.preventDefault();
            openSearchBar();
            return;
        }
        if (e.key === "Escape" && searchBarEl && !searchBarEl.hidden) {
            e.preventDefault();
            closeSearchBar();
        }
    };

    const handle: PdfViewerHandle = {
        destroy() {
            destroyed = true;
            loadToken += 1;
            cleanupDoc();
            cancelLoading();
            document.removeEventListener("mousedown", onDocMouseDown, true);
            document.removeEventListener("mouseup", onDocMouseUp, true);
            document.removeEventListener("pointermove", onDocPointerMove, true);
            document.removeEventListener("pointerup", onDocPointerUp, true);
            document.removeEventListener("pointercancel", onDocPointerUp, true);
            window.removeEventListener("syfe:pdf-settings-changed", onPdfSettingsChanged);
        },
        reload() {
            void load();
        },
        goToPage(page: number) {
            goToPage(page);
        },
        goToPageByLabel(label: string) {
            const raw = String(label ?? "").trim();
            if (!raw) return false;
            const numeric = Number(raw);
            if (Number.isFinite(numeric) && Math.round(numeric) === numeric) {
                const n = Math.round(numeric);
                if (n >= 1 && n <= (state.total || 0)) {
                    goToPage(n);
                    return true;
                }
            }
            const lower = raw.toLowerCase();
            let idx = pageLabels.findIndex((item) => String(item).trim().toLowerCase() === lower);
            if (idx < 0) {
                // 允许输入忽略大小写/部分前缀的标签（如 "p.5" 匹配 "P.5"）
                idx = pageLabels.findIndex((item) => String(item).trim().toLowerCase().replace(/^p(?:age)?\.?\s*/, "") === lower.replace(/^p(?:age)?\.?\s*/, ""));
            }
            if (idx < 0) return false;
            goToPage(idx + 1);
            return true;
        },
        setZoom(zoom: number) {
            applyZoom(zoom);
        },
        fitWidth() {
            fitWidth();
        },
        revealSelection(page: number, selection: string) {
            revealSelection(page, selection);
        },
        getState() {
            return {...state, pageLabel: pageLabelFor(state.page)};
        },
        getSelection() {
            if (lastSelection.text) return {...lastSelection};
            try {
                const sel = window.getSelection?.()?.toString().trim() || "";
                if (sel && viewerEl?.contains(window.getSelection()?.anchorNode || null)) {
                    return {page: state.page || 1, text: sel};
                }
            } catch { /* ignore */ }
            return {page: state.page || 1, text: ""};
        },
        copyViewLink() {
            return copyViewLink();
        },
        copyAnnotationsMarkdown() {
            return copyAnnotationsMarkdown();
        },
        toggleAutoCopy() {
            return toggleAutoCopy();
        },
        toggleRectSelection() {
            if (!pagesEl) return false;
            setRectSelectionArmed(!rectSelectArmed);
            return rectSelectArmed;
        },
        openAddOutlineDialog() {
            openAddOutlineDialog();
        },
        openPageLabelsDialog() {
            openPageLabelsDialog();
        },
        getPageLabels() {
            return pageLabels.slice();
        },
        zoomIn() {
            applyZoom(state.zoom + 0.1);
        },
        zoomOut() {
            applyZoom(state.zoom - 0.1);
        },
        fitHeight() {
            fitPage();
        },
        openFind() {
            openSearchBar();
        },
        findNext() {
            findNext(1);
        },
        findPrev() {
            findPrev();
        },
        closeFind() {
            closeSearchBar();
        },
        getSearchState() {
            return getSearchState();
        },
        toggleSidebar(mode?: "thumbnails" | "outline") {
            return toggleSidebar(mode);
        },
        openThumbnailSidebar() {
            setSidebarMode("thumbnails");
            return sidebarMode;
        },
        openOutlineSidebar() {
            setSidebarMode("outline");
            return sidebarMode;
        },
        closeSidebar() {
            closeSidebar();
        },
        getSidebarState() {
            return getSidebarState();
        },
        copyOutlineAs(mode: "list" | "heading") {
            return copyOutlineAs(mode);
        },
        toggleAutoFocus() {
            return toggleAutoFocus();
        },
        toggleAutoPaste() {
            return toggleAutoPaste();
        },
        getAutoModes() {
            return getAutoModes();
        },
        openCopyFormatMenu() {
            openCopyFormatDialog();
        },
        openDisplayTextFormatMenu() {
            openDisplayTextFormatMenu();
        },
        getCitationPrefs() {
            return getCitationPrefs();
        },
    };

    void load();
    return handle;
}