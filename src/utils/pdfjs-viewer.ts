// PDF.js 自建阅读器(替代 Chromium 内置 PDF iframe)。
//
// 原生 PDFium 查看器把页面锁在独立插件进程里，父页面拿不到 DOM 选区和文本层，
// 只能退化成「剪贴板查词」。这里用 pdfjs-dist 把每页画到 canvas，并叠加
// textLayer 文本层：选中文本后弹浮条，直接查词 / 加入生词本 / AI 翻译 / 复制。
// 页面按可视区域懒渲染，缩放后只重绘附近页面，避免长文档一次占满内存。
import {Dialog, showMessage} from "siyuan";
import {PLUGIN_NAME} from "../constants";
import {readBinaryFile} from "../api/file";
import {openDictDialog} from "../components/dict-dialog";
import {addWordbookEntry, findWordbookEntry} from "./wordbook";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {buildPdfCitation, normalizePdfCitationFormat, type PdfCitationFormat} from "./pdf-studio";
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";

export interface PdfViewerState {
    page: number;
    total: number;
    zoom: number;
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
    setZoom(zoom: number): void;
    fitWidth(): void;
    revealSelection(page: number, selection: string): void;
    getState(): PdfViewerState;
    /** 最近一次在 PDF 文本层中选中的内容与页码，供命令面板复制引用。 */
    getSelection(): {page: number; text: string};
}

interface PageSlot {
    index: number;
    shell: HTMLElement;
    canvas: HTMLCanvasElement;
    textLayer: HTMLElement;
    baseWidth: number;
    baseHeight: number;
    token: number;
    renderedZoom: number;
    rendering: boolean;
    task?: any;
    errorEl?: HTMLElement;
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

function loadCitationFormat(): PdfCitationFormat {
    try {
        return normalizePdfCitationFormat(localStorage.getItem("syfe-pdf-cite-format"));
    } catch {
        return "link";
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
    let selectionBar: HTMLElement | null = null;
    let scrollTimer = 0;
    let observer: ResizeObserver | null = null;
    let viewerEl: HTMLElement | null = null;
    let pagesEl: HTMLElement | null = null;
    let citationFormat: PdfCitationFormat = loadCitationFormat();
    let lastSelection: {page: number; text: string} = {page: 1, text: ""};
    const revealTimers: number[] = [];
    const clearRevealTimers = () => {
        for (const id of revealTimers.splice(0)) {
            window.clearTimeout(id);
        }
    };

    const emitState = () => {
        opts.onState?.({...state});
    };

    const hideSelectionBar = () => {
        if (selectionBar) {
            selectionBar.remove();
            selectionBar = null;
        }
    };

    const onDocMouseDown = (e: MouseEvent) => {
        const target = e.target as Node | null;
        if (selectionBar && target && selectionBar.contains(target)) return;
        hideSelectionBar();
    };
    document.addEventListener("mousedown", onDocMouseDown, true);

    const cleanupDoc = () => {
        lastSelection = {page: state.page || 1, text: ""};
        hideSelectionBar();
        clearRevealTimers();
        clearPdfTextHighlight();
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
            slot.renderedZoom = state.zoom;
            slot.errorEl?.remove();
            slot.errorEl = undefined;
            slot.shell.classList.remove("is-error");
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
        const makeCitation = (format = citationFormat) => buildPdfCitation(path, {page, selection: text, format});
        bar.innerHTML = `
            <div class="syfe-pdfview-selbar__row">
                ${word ? `<button class="b3-button b3-button--text" data-sel-act="lookup">查词</button>` : ""}
                <button class="b3-button b3-button--text" data-sel-act="translate">AI 翻译</button>
                ${canWordbook ? `<button class="b3-button b3-button--text" data-sel-act="wordbook">${word ? "生词本" : "加入生词本"}</button>` : ""}
                <select class="b3-select syfe-pdfview-selbar__format" data-sel-format title="引用格式">
                    <option value="link" ${citationFormat === "link" ? "selected" : ""}>引用链接</option>
                    <option value="quote" ${citationFormat === "quote" ? "selected" : ""}>引用块</option>
                    <option value="callout" ${citationFormat === "callout" ? "selected" : ""}>Callout</option>
                </select>
                <button class="b3-button b3-button--text" data-sel-act="cite-copy" title="复制带页码与选区的 PDF 双向引用">复制引用</button>
                <button class="b3-button b3-button--text" data-sel-act="cite-insert" title="把引用插入当前可见 Markdown 笔记光标处">插入引用</button>
                <button class="b3-button b3-button--text" data-sel-act="copy">复制</button>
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
        });
        bar.addEventListener("click", (e: MouseEvent) => {
            const btn = (e.target as HTMLElement | null)?.closest("[data-sel-act]") as HTMLElement | null;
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
            } else if (act === "cite-copy") {
                const snippet = makeCitation(citationFormat);
                void navigator.clipboard.writeText(snippet).then(
                    () => showMessage("已复制 PDF 引用", 1800, "info"),
                    () => showMessage("复制失败", 2200, "error"),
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

    const setupDocument = async (doc: any, token: number) => {
        if (token !== loadToken || destroyed || !pdfjs) return;
        pdfDoc = doc;
        const total = doc.numPages || 0;
        state = {page: 1, total, zoom: state.zoom || 1};
        container.innerHTML = `<div class="syfe-pdfview" tabindex="0"><div class="syfe-pdfview__pages"></div></div>`;
        viewerEl = container.querySelector(".syfe-pdfview") as HTMLElement;
        pagesEl = container.querySelector(".syfe-pdfview__pages") as HTMLElement;
        const loadingEl = document.createElement("div");
        loadingEl.className = "syfe-pdf__loading syfe-pdfview__preparing";
        pagesEl.appendChild(loadingEl);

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
            shell.appendChild(canvas);
            shell.appendChild(textLayer);
            const slot: PageSlot = {
                index: i,
                shell,
                canvas,
                textLayer,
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
        for (const slot of slots) pagesEl.appendChild(slot.shell);

        viewerEl.addEventListener("scroll", onViewerScroll, {passive: true});
        // 首次打开优先铺满可用宽度
        const available = Math.max(240, viewerEl.clientWidth - 32);
        const baseW = Math.max(1, slots[0].baseWidth * BASE_SCALE);
        state.zoom = clamp(available / baseW, MIN_ZOOM, 2.2);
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
        const initPage = clamp(Math.round(opts.initialPage || 1), 1, total || 1);
        if (initPage > 1) goToPage(initPage);
        if (opts.initialSelection && opts.initialSelection.trim()) {
            revealSelection(initPage, opts.initialSelection);
        }
    };

    const load = async () => {
        if (destroyed) return;
        const token = ++loadToken;
        cleanupDoc();
        cancelLoading();
        container.innerHTML = `<div class="syfe-pdf__loading">正在加载 PDF…</div>`;
        try {
            const data = await readBinaryFile(path);
            if (token !== loadToken || destroyed) return;
            if (!pdfjs) {
                const mod: any = await import("pdfjs-dist");
                pdfjs = mod?.getDocument ? mod : (mod?.default || mod);
                pdfjsBaseUrl = new URL(`/plugins/${PLUGIN_NAME}/pdfjs/`, window.location.origin).toString();
                pdfjs.GlobalWorkerOptions.workerSrc = `${pdfjsBaseUrl}pdf.worker.min.js`;
            }
            const baseUrl = pdfjsBaseUrl;
            const task = pdfjs.getDocument({
                data,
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
            await setupDocument(doc, token);
        } catch (err: any) {
            if (token !== loadToken || destroyed) return;
            container.innerHTML = `<div class="syfe-pdf__error">加载失败：${escapeHTML(err?.message || String(err))}</div>`;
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
        },
        reload() {
            void load();
        },
        goToPage(page: number) {
            goToPage(page);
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
            return {...state};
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
    };

    void load();
    return handle;
}