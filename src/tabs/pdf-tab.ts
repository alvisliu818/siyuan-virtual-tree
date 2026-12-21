import {showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {PDF_TAB_TYPE} from "../constants";
import {basename} from "../utils/path";
import {createBacklinkPanel, BacklinkPanel} from "../components/backlink-panel";
import {openTreeFileWithExternalApp} from "../utils/external-app";
import {wantsSplitOpen, pickTabOutsideActiveWnd, findReusableTabs, shouldOpenNewTab} from "./split-open";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
import {openPdfInfoDialog} from "../components/pdf-info-dialog";
import {openPdfAnnotationDialog} from "../components/pdf-annotation-center-dialog";
import {mountPdfJsViewer, type PdfViewerHandle, type PdfViewerState} from "../utils/pdfjs-viewer";
import {getScrollPosition, rememberScrollPosition} from "../extensions/scroll-positions";

export interface IPluginForPdfTab {
    app: any;
    name: string;
    config?: any;
    getOpenedTab(): { [key: string]: any[] };
}

interface PdfTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean; pdfPage?: number; pdfSelection?: string; pdfColor?: string };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
    _path?: string;
    _backlink?: BacklinkPanel;
    _viewer?: PdfViewerHandle;
    _scrollCleanup?: () => void;
}

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 最近一次交互的 PDF 页签路径；命令面板在多个分栏时优先定位它。 */
let lastActivePdfPath = "";

export interface ActivePdfTabInfo {
    path: string;
    page: number;
    selection: string;
    tab: any;
}

/** 当前可见的 PDF 页签及其页码/最近选区。 */
export function getActivePdfTab(plugin: IPluginForPdfTab): ActivePdfTabInfo | null {
    const opened = (plugin.getOpenedTab?.()[PDF_TAB_TYPE] || []) as PdfTabInstance[];
    const visible = opened.filter(inst => inst?.element?.isConnected && inst.element.offsetParent !== null);
    if (!visible.length) return null;
    const chosen = visible.find(inst => (inst.data?.path || inst._path) === lastActivePdfPath)
        || visible.find(inst => inst.element.contains(document.activeElement))
        || visible[0];
    const path = chosen.data?.path || chosen._path || "";
    if (!path) return null;
    const state = chosen._viewer?.getState?.();
    const picked = chosen._viewer?.getSelection?.();
    return {
        path,
        page: state?.page || 1,
        selection: picked?.text || "",
        tab: chosen,
    };
}

export function pdfPageLinkMarkdown(path: string, page: number): string {
    return `[${basename(path)} 第 ${page} 页](${path}#page=${page})`;
}

export function openPdfTab(plugin: IPluginForPdfTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean; forceSameTab?: boolean; pdfPage?: number; pdfSelection?: string; pdfColor?: string }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[PDF_TAB_TYPE] || [];
    const matches = findReusableTabs(opened, path, opts);
    if (matches.length) {
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const target = (elsewhere || matches[0]) as any;
            const tab = target.parent;
            if (tab?.headElement) (tab.headElement as HTMLElement).click();
            if (!opts?.preview) promotePreviewTab(tab);
            if (opts?.pdfPage || opts?.pdfSelection) {
                target?._viewer?.revealSelection?.(opts.pdfPage || 1, opts.pdfSelection || "");
            }
            return;
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + PDF_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {
                path,
                preview: opts?.preview === true,
                pdfPage: opts?.pdfPage,
                pdfSelection: opts?.pdfSelection,
                pdfColor: opts?.pdfColor,
            },
        },
        position: opts?.position,
        openNewTab: shouldOpenNewTab(plugin, opts),
    } as any);
}

const pdfRestoredInitialPaths = new Set<string>();

// 桌面扩展：把 Obsidian scrolling 的 PDF 滚动位置恢复接到本插件 PDF 页签的
// .syfe-pdf__body 容器（上游仅在移动端 PDF 视图容器上启用 restoreScrollPdf）。
function installPdfScrollMemory(plugin: IPluginForPdfTab, path: string, bodyEl: HTMLElement): () => void {
    const config = plugin?.config || {};
    if (config.scrollingRestorePdf !== true || config.rememberScrollPosition === false) return () => {};
    // .syfe-pdfview 由 mountPdfJsViewer 在 PDF 文档异步加载完成后才生成；这里
    // 在 bodyEl 上以捕获阶段监听 scroll（scroll 不冒泡，但捕获阶段可到祖先），
    // 每次按需解析真正的滚动容器。
    let scrollEl: HTMLElement | null = null;
    const getScroller = (): HTMLElement | null => {
        if (scrollEl?.isConnected) return scrollEl;
        const found = bodyEl.querySelector(".syfe-pdfview") as HTMLElement | null;
        if (found) scrollEl = found;
        return found;
    };
    const initialOnly = config.scrollingRestoreInitialOnly === true;
    if (initialOnly && pdfRestoredInitialPaths.has(path)) return () => {};
    const mode = typeof config.scrollingRestoreMode === "string" ? config.scrollingRestoreMode : "cursor";
    const saved = getScrollPosition(path);
    let target: number | null = null;
    if (mode === "top") target = 0;
    else if (mode === "bottom") target = Number.MAX_SAFE_INTEGER;
    else if (saved?.scrollTop !== undefined && Number.isFinite(saved.scrollTop)) target = Math.max(0, Math.round(saved.scrollTop));
    const delay = Math.max(0, Math.min(3000, Math.round(Number(config.scrollingRestoreDelay ?? 300) || 0)));
    let active = true;
    let saveTimer: number | undefined;
    let restoreTimer: number | undefined;
    let applied = false;

    const scheduleSave = () => {
        if (!active) return;
        if (saveTimer !== undefined) window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => {
            saveTimer = undefined;
            const targetEl = getScroller();
            if (!active || !targetEl) return;
            rememberScrollPosition(path, 1, Math.max(0, Math.round(targetEl.scrollTop)));
        }, 220);
    };
    const onScroll = (e: Event) => {
        if (!active) return;
        const targetEl = getScroller();
        if (!targetEl || e.target !== targetEl) return;
        if (applied) scheduleSave();
    };
    bodyEl.addEventListener("scroll", onScroll, {passive: true, capture: true});

    const applyTarget = (attempt: number): void => {
        if (!active || target === null) return;
        const targetEl = getScroller();
        if (!targetEl) {
            if (attempt < 60) restoreTimer = window.setTimeout(() => applyTarget(attempt + 1), 100);
            return;
        }
        const max = Math.max(0, targetEl.scrollHeight - targetEl.clientHeight);
        if (max <= 0 && attempt < 60) {
            restoreTimer = window.setTimeout(() => applyTarget(attempt + 1), 100);
            return;
        }
        const desired = target === Number.MAX_SAFE_INTEGER ? max : Math.min(target, max);
        targetEl.scrollTop = desired;
        const actual = targetEl.scrollTop;
        if (Math.abs(actual - desired) > 2 && attempt < 60) {
            restoreTimer = window.setTimeout(() => applyTarget(attempt + 1), 100);
            return;
        }
        applied = true;
        if (initialOnly) pdfRestoredInitialPaths.add(path);
    };
    if (target !== null) {
        restoreTimer = window.setTimeout(() => applyTarget(0), delay);
    } else {
        applied = true;
    }

    return () => {
        active = false;
        if (saveTimer !== undefined) window.clearTimeout(saveTimer);
        if (restoreTimer !== undefined) window.clearTimeout(restoreTimer);
        bodyEl.removeEventListener("scroll", onScroll, true);
    };
}

export function createPdfTabConfig(_plugin: IPluginForPdfTab) {
    return {
        type: PDF_TAB_TYPE,
        init(this: PdfTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定 PDF 路径</div>`;
                return;
            }
            this.element.classList.add("syfe-pdf-tab");
            this.element.dataset.syfePath = path;
            this._path = path;
            lastActivePdfPath = path;
            this.element.addEventListener("pointerdown", () => { lastActivePdfPath = path; }, {passive: true});
            this.element.addEventListener("focusin", () => { lastActivePdfPath = path; });
            if (this.data?.preview) beginPreviewTab(this, path);

            const name = basename(path);
            this.element.innerHTML = `
                <div class="syfe-pdf">
                    <div class="syfe-pdf__bar">
                        <span class="syfe-pdf__kind">PDF</span>
                        <span class="syfe-pdf__name" title="${escapeHTML(path)}">${escapeHTML(name)}</span>
                        <span class="syfe-pdf__nav">
                            <button class="b3-button b3-button--text" data-act="prev-page" title="上一页">‹</button>
                            <input class="b3-text-field syfe-pdf__page-input" data-pdf-input="page" value="1" title="输入页码后回车跳转" />
                            <span class="syfe-pdf__page-total">/ <span data-pdf-total>–</span></span>
                            <button class="b3-button b3-button--text" data-act="next-page" title="下一页">›</button>
                            <span class="syfe-pdf__sep"></span>
                            <button class="b3-button b3-button--text" data-act="zoom-out" title="缩小">−</button>
                            <span class="syfe-pdf__zoom" data-pdf-zoom>100%</span>
                            <button class="b3-button b3-button--text" data-act="zoom-in" title="放大">+</button>
                            <button class="b3-button b3-button--text" data-act="fit-width" title="按窗口宽度适配">适宽</button>
                        </span>
                        <span class="syfe-pdf__actions">
                            <button class="b3-button b3-button--text" data-act="annotations">标注与引用</button>
<button class="b3-button b3-button--text" data-act="extract-text" title="提取 PDF 文本为 Markdown">提取文本</button>
<button class="b3-button b3-button--text" data-act="native-annotations" title="导出 PDF 内嵌批注">原生批注</button>
<button class="b3-button b3-button--text" data-act="copy-page-link" title="复制当前页资源链接">复制本页链接</button>
                            <button class="b3-button b3-button--text" data-act="clipboard-dict">剪贴板查词</button>
                            <button class="b3-button b3-button--text" data-act="info">信息</button>
                            <button class="b3-button b3-button--text" data-act="external">外部打开</button>
                            <button class="b3-button b3-button--text" data-act="reload">重载</button>
                        </span>
                    </div>
                    <div class="syfe-pdf__backlink"></div>
                    <div class="syfe-pdf__body"><div class="syfe-pdf__loading">正在加载 PDF…</div></div>
                </div>`;
            applyFileTabHeadIconWhenReady(this, path, "iconFile");

            this._backlink = createBacklinkPanel(_plugin as any, path);
            (this.element.querySelector(".syfe-pdf__backlink") as HTMLElement).appendChild(this._backlink.el);

            const bodyEl = this.element.querySelector(".syfe-pdf__body") as HTMLElement;
            const pageInput = this.element.querySelector("[data-pdf-input='page']") as HTMLInputElement;
            const totalEl = this.element.querySelector("[data-pdf-total]") as HTMLElement;
            const zoomEl = this.element.querySelector("[data-pdf-zoom]") as HTMLElement;
            const syncState = (state: PdfViewerState) => {
                totalEl.textContent = state.total ? String(state.total) : "–";
                const displayLabel = state.pageLabel || String(state.page || 1);
                if (document.activeElement !== pageInput) pageInput.value = displayLabel;
                pageInput.max = String(state.total || 1);
                pageInput.title = state.pageLabel && state.pageLabel !== String(state.page || 1)
                    ? `第 ${state.page || 1} 页（页码标签 ${state.pageLabel}）；输入页码或标签后回车跳转`
                    : "输入页码或页码标签后回车跳转";
                zoomEl.textContent = `${Math.round((state.zoom || 1) * 100)}%`;
            };
            const viewer = mountPdfJsViewer({
                plugin: _plugin,
                path,
                container: bodyEl,
                onState: syncState,
                initialPage: this.data?.pdfPage,
                initialSelection: this.data?.pdfSelection,
                initialColor: this.data?.pdfColor,
            });
            this._viewer = viewer;
            this._scrollCleanup = installPdfScrollMemory(_plugin, path, bodyEl);

            this.element.querySelector("[data-act='prev-page']")?.addEventListener("click", () => {
                viewer.goToPage(viewer.getState().page - 1);
            });
            this.element.querySelector("[data-act='next-page']")?.addEventListener("click", () => {
                viewer.goToPage(viewer.getState().page + 1);
            });
            this.element.querySelector("[data-act='zoom-in']")?.addEventListener("click", () => {
                viewer.setZoom(viewer.getState().zoom + 0.15);
            });
            this.element.querySelector("[data-act='zoom-out']")?.addEventListener("click", () => {
                viewer.setZoom(viewer.getState().zoom - 0.15);
            });
            this.element.querySelector("[data-act='fit-width']")?.addEventListener("click", () => {
                viewer.fitWidth();
            });
            pageInput.addEventListener("keydown", (e: KeyboardEvent) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                const raw = pageInput.value.trim();
                if (/^\d+$/.test(raw)) {
                    const n = parseInt(raw, 10);
                    if (Number.isFinite(n)) viewer.goToPage(n);
                } else if (raw && !viewer.goToPageByLabel(raw)) {
                    showMessage(`未找到页码标签：${raw}`, 2200, "info");
                }
                pageInput.blur();
            });
            pageInput.addEventListener("blur", () => {
                const st = viewer.getState();
                pageInput.value = st.pageLabel || String(st.page || 1);
            });

            this.element.querySelector("[data-act='info']")?.addEventListener("click", () => {
                openPdfInfoDialog(_plugin as any, path);
            });
            this.element.querySelector("[data-act='annotations']")?.addEventListener("click", () => {
                openPdfAnnotationDialog(_plugin as any);
            });
            this.element.querySelector("[data-act='extract-text']")?.addEventListener("click", () => {
                void import("../components/pdf-extract-dialog").then(m => m.openPdfExtractDialog(_plugin as any, path, "text", viewer.getState().page || 1));
            });
            this.element.querySelector("[data-act='native-annotations']")?.addEventListener("click", () => {
                void import("../components/pdf-extract-dialog").then(m => m.openPdfExtractDialog(_plugin as any, path, "native-annotations", viewer.getState().page || 1));
            });
            this.element.querySelector("[data-act='copy-page-link']")?.addEventListener("click", async () => {
                const page = viewer.getState().page || 1;
                const md = pdfPageLinkMarkdown(path, page);
                try {
                    await navigator.clipboard.writeText(md);
                    showMessage(`已复制第 ${page} 页链接`, 2500, "info");
                } catch (e) {
                    showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
                }
            });
            this.element.querySelector("[data-act='clipboard-dict']")?.addEventListener("click", async () => {
                try {
                    const text = (await navigator.clipboard.readText()).trim();
                    const word = text.split(/\s+/)[0]?.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, "") || "";
                    if (!word) {
                        showMessage("剪贴板里没有可查询的英文单词", 2500, "info");
                        return;
                    }
                    const {openDictDialog} = await import("../components/dict-dialog");
                    openDictDialog(word, text.slice(0, 300), _plugin as any);
                } catch (e) {
                    showMessage(`读取剪贴板失败：${e}`, 3000, "error");
                }
            });
            this.element.querySelector("[data-act='external']")?.addEventListener("click", () => {
                void openTreeFileWithExternalApp(path).catch(e => showMessage(`外部打开失败：${e}`, 4000, "error"));
            });
            this.element.querySelector("[data-act='reload']")?.addEventListener("click", () => viewer.reload());
            syncState(viewer.getState());
        },
        destroy(this: PdfTabInstance) {
            try { this._scrollCleanup?.(); } catch { /* 忽略清理异常 */ }
            this._scrollCleanup = undefined;
            this._viewer?.destroy();
            this._viewer = undefined;
            this._backlink?.dispose();
        },
    };
}
