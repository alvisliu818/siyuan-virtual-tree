// PDF 标注与引用中心（合并 pdf-plus / pdf-studio 的思源实现）。
// 解析 Markdown 中 [[paper.pdf#page=3&selection=...&note=...|引用]] 链接，按 PDF 聚合展示、
// 生成引用链接、导出 Markdown 报告；PDF 自动划词不可行，用「从剪贴板查词」补充。
import {Dialog, showMessage} from "siyuan";
import {writeFile} from "../api/file";
import {basename, dirname, normalizePath} from "../utils/path";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab, openMarkdownTab} from "../tabs/markdown-tab";
import {setPendingRef} from "../utils/file-ref";
import {
    PDF_CITATION_FORMATS,
    buildPdfAnnotationReport,
    buildPdfCitation,
    groupPdfLinks,
    normalizePdfCitationFormat,
    parsePdfLinksFromMarkdown,
    resolvePdfPath,
    scanPdfLinks,
    type PdfAnnotationKind,
    type PdfLinkGroup,
    type PdfLinkRef,
} from "../utils/pdf-studio";
import {copyText} from "./file-tree";
import {openDictDialog} from "./dict-dialog";

const PDF_CENTER_SETTINGS_KEY = "pdf-center-settings.json";

export interface PdfAnnotationDialogOptions {
    /** 只显示引用该 PDF 的批注（「查看当前 PDF 标注」命令使用） */
    pdfPath?: string;
}

const activePdfAnnotationDialogs: Array<{el: HTMLElement; refresh: () => void}> = [];

/** 刷新所有已打开的 PDF 标注中心（命令面板「刷新标注中心」入口）。返回刷新数量。 */
export function refreshOpenPdfAnnotationDialogs(): number {
    let count = 0;
    for (let i = activePdfAnnotationDialogs.length - 1; i >= 0; i--) {
        const item = activePdfAnnotationDialogs[i];
        if (!item.el.isConnected) {
            activePdfAnnotationDialogs.splice(i, 1);
            continue;
        }
        item.refresh();
        count++;
    }
    return count;
}

interface PdfCenterSettings {
    maxFiles: number;
    maxAnnotations: number;
    includeEmbeds: boolean;
    includePageHeadings: boolean;
    restoreSelection: boolean;
    reportPath: string;
    selectionColor: string;
    selectionFormat: "callout" | "quote" | "link";
    extractFolder: string;
}

const PDF_PAGE_HEADINGS_KEY = "syfe-pdf-include-page-headings";
const PDF_RESTORE_SELECTION_KEY = "syfe-pdf-restore-selection";

function normalizePdfExtractFolder(raw: unknown, fallback = "PDF 文本"): string {
    if (typeof raw !== "string") return fallback;
    const segments = raw.trim().replace(/\\/g, "/").split("/")
        .map(part => part.trim())
        .filter(part => part && part !== "." && part !== "..");
    return segments.join("/") || fallback;
}

function normalizePdfCenterSettings(raw: any): PdfCenterSettings {
    const obj = raw && typeof raw === "object" ? raw : {};
    let maxFiles = Number(obj.maxFiles);
    if (!Number.isFinite(maxFiles)) maxFiles = 300;
    maxFiles = Math.min(20000, Math.max(20, Math.round(maxFiles)));
    let maxAnnotations = Number(obj.maxAnnotations);
    if (!Number.isFinite(maxAnnotations)) maxAnnotations = 5000;
    maxAnnotations = Math.min(50000, Math.max(100, Math.round(maxAnnotations)));
    const colors = ["yellow", "green", "blue", "pink", ""];
    const selectionColor = colors.includes(String(obj.selectionColor)) ? String(obj.selectionColor) : "yellow";
    const reportPath = typeof obj.reportPath === "string" && obj.reportPath.trim()
        ? obj.reportPath.trim()
        : "/data/pdf-annotations-report.md";
    const selectionFormat = obj.selectionFormat === "quote" || obj.selectionFormat === "link" || obj.selectionFormat === "callout"
        ? obj.selectionFormat
        : "callout";
    const extractFolder = normalizePdfExtractFolder(obj.extractFolder);
    return {
        maxFiles,
        maxAnnotations,
        includeEmbeds: obj.includeEmbeds !== false,
        includePageHeadings: obj.includePageHeadings !== false,
        restoreSelection: obj.restoreSelection !== false,
        reportPath,
        selectionColor,
        selectionFormat,
        extractFolder,
    };
}

function syncPdfCenterLocalMirror(settings: PdfCenterSettings): void {
    try {
        localStorage.setItem(PDF_PAGE_HEADINGS_KEY, settings.includePageHeadings ? "1" : "0");
        localStorage.setItem(PDF_RESTORE_SELECTION_KEY, settings.restoreSelection ? "1" : "0");
        localStorage.setItem("syfe-pdf-cite-format", settings.selectionFormat);
    } catch { /* ignore */ }
    try {
        window.dispatchEvent(new CustomEvent("syfe:pdf-settings-changed", {
            detail: {
                selectionFormat: settings.selectionFormat,
                includePageHeadings: settings.includePageHeadings,
                restoreSelection: settings.restoreSelection,
            },
        }));
    } catch { /* ignore */ }
}

/** 直接扫描并写出 PDF 标注报告；pdfPath 有值时只统计该 PDF。 */
export async function generatePdfAnnotationReport(plugin: any, pdfPath?: string): Promise<{path: string; groups: number; links: number; scanned: number}> {
    let settings = normalizePdfCenterSettings(null);
    try {
        const raw = await plugin?.loadData?.(PDF_CENTER_SETTINGS_KEY);
        if (raw && typeof raw === "object") settings = normalizePdfCenterSettings(raw);
    } catch { /* 使用默认设置 */ }
    const result = await scanPdfLinks({type: "vault"}, {
        maxFiles: settings.maxFiles,
        maxAnnotations: settings.maxAnnotations,
        includeEmbeds: settings.includeEmbeds,
    });
    let groups = result.groups;
    if (pdfPath) {
        const want = normalizePath(pdfPath).toLowerCase();
        const name = basename(pdfPath).toLowerCase();
        groups = groups.filter(group => {
            const target = normalizePath(group.target).toLowerCase();
            if (target === want || target.endsWith(`/${name}`)) return true;
            return group.refs.some(ref => normalizePath(resolvePdfPath(ref.sourcePath, group.target)).toLowerCase() === want);
        });
    }
    const title = pdfPath ? `PDF 标注报告 · ${basename(pdfPath)}` : "PDF 引用与批注报告";
    const report = buildPdfAnnotationReport(groups, title);
    const out = normalizePath(settings.reportPath || "/data/pdf-annotations-report.md");
    await writeFile(out, report);
    plugin?.refreshFileTrees?.();
    return {
        path: out,
        groups: groups.length,
        links: groups.reduce((sum, g) => sum + g.refs.length, 0),
        scanned: result.scannedFiles,
    };
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openPdfAnnotationDialog(plugin: any, options?: PdfAnnotationDialogOptions): void {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    let scope: "current" | "folder" | "vault" = visiblePath ? "current" : "vault";
    let pdfFilter = normalizePath(options?.pdfPath || "");
    if (pdfFilter) scope = "vault";
    let groups: PdfLinkGroup[] = [];
    let totalLinks = 0;
    let scannedFiles = 0;
    let truncated = false;
    let busy = false;
    let query = "";
    let lastScopePath = visiblePath;
    let settings: PdfCenterSettings = normalizePdfCenterSettings(null);

    const dialog = new Dialog({
        title: "PDF 标注与引用中心",
        width: "840px",
        height: "700px",
        content: `<div class="b3-dialog__content syfe-pdfcenter">
            <div class="syfe-pdfcenter__hint">解析 Markdown 中的 PDF 引用：<code>[[paper.pdf#page=3&amp;selection=原文&amp;note=批注&amp;color=yellow|显示文字]]</code>；按 PDF 聚合，支持插入引用与导出报告。</div>
            <div class="syfe-pdfcenter__bar">
                <button class="b3-button b3-button--outline" data-scope="current">当前笔记</button>
                <button class="b3-button b3-button--outline" data-scope="folder">当前文件夹</button>
                <button class="b3-button b3-button--outline" data-scope="vault">全库</button>
                <input class="b3-text-field fn__flex-1" data-role="filter" placeholder="筛选 PDF / 批注 / 来源…" />
                <button class="b3-button b3-button--text" data-act="refresh">重新扫描</button>
                <button class="b3-button b3-button--text" data-act="toggle-settings">扫描设置</button>
            </div>
            <div class="syfe-pdfcenter__filterchip" data-role="pdf-filter" hidden></div>
            <div class="syfe-pdfcenter__settings" data-role="settings-panel" hidden>
                <label class="syfe-pdfcenter__field"><span>扫描上限（篇，20–20000）</span><input type="number" min="20" max="20000" class="b3-text-field" data-setting="maxFiles" value="300" /></label>
                <label class="syfe-pdfcenter__field"><span>收录批注上限（条，100–50000）</span><input type="number" min="100" max="50000" class="b3-text-field" data-setting="maxAnnotations" value="5000" /></label>
                <label class="syfe-pdfcenter__check"><input type="checkbox" data-setting="includeEmbeds" checked /><span>解析 ![[paper.pdf]] 嵌入写法</span></label>
                <label class="syfe-pdfcenter__check"><input type="checkbox" data-setting="includePageHeadings" checked /><span>PDF 文本提取按页分节（## 第 N 页）</span></label>
                <label class="syfe-pdfcenter__check"><input type="checkbox" data-setting="restoreSelection" checked /><span>打开带 selection= 的 PDF 链接时高亮恢复选区</span></label>
                <label class="syfe-pdfcenter__field"><span>选区引用默认格式</span><select class="b3-select" data-setting="selectionFormat">
                    <option value="callout">Callout</option><option value="quote">引用块</option><option value="link">引用链接</option>
                </select></label>
                <label class="syfe-pdfcenter__field"><span>文本提取保存目录（笔记本内）</span><input class="b3-text-field" data-setting="extractFolder" value="PDF 文本" placeholder="PDF 文本" /></label>
                <span class="syfe-pdfcenter__settings-hint">设置保存在 pdf-center-settings.json；修改后自动重新扫描。</span>
            </div>
            <div class="syfe-pdfcenter__status" data-role="status"></div>
            <div class="syfe-pdfcenter__list" data-role="list"></div>

            <div class="syfe-pdfcenter__add">
                <div class="syfe-pdfcenter__label">添加 PDF 引用 / 批注</div>
                <div class="syfe-pdfcenter__grid">
                    <label class="syfe-pdfcenter__field"><span>PDF 路径</span><input class="b3-text-field" data-role="add-target" placeholder="例如：/data/assets/paper.pdf" /></label>
                    <label class="syfe-pdfcenter__field"><span>页码</span><input type="number" min="1" class="b3-text-field" data-role="add-page" value="1" /></label>
                    <label class="syfe-pdfcenter__field"><span>颜色</span><select class="b3-select" data-role="add-color">
                        <option value="yellow">黄</option><option value="green">绿</option><option value="blue">蓝</option><option value="pink">粉</option><option value="">无</option>
                    </select></label>
                    <label class="syfe-pdfcenter__field"><span>引用格式</span><select class="b3-select" data-role="cite-format">
                        ${PDF_CITATION_FORMATS.map(f => `<option value="${f.id}">${esc(f.label)}</option>`).join("")}
                    </select></label>
                </div>
                <label class="syfe-pdfcenter__field"><span>引用原文 / 选区</span><input class="b3-text-field" data-role="add-selection" placeholder="PDF 中选中的句子（可从 PDF 复制粘贴）" /></label>
                <label class="syfe-pdfcenter__field"><span>批注</span><input class="b3-text-field" data-role="add-note" placeholder="可选：你的想法" /></label>
                <div class="syfe-pdfcenter__actions">
                    <button class="b3-button" data-act="insert-link">插入到当前笔记</button>
                    <button class="b3-button b3-button--outline" data-act="copy-link">复制引用链接</button>
                    <button class="b3-button b3-button--outline" data-act="clipboard-dict">从剪贴板查词</button>
                    <span class="syfe-pdfcenter__addstatus" data-role="addstatus"></span>
                </div>
            </div>
            <div class="syfe-pdfcenter__footer">
                <input class="b3-text-field" data-role="report-path" value="/data/pdf-annotations-report.md" placeholder="报告输出路径" />
                <button class="b3-button b3-button--outline" data-act="copy-report">复制报告 Markdown</button>
                <button class="b3-button" data-act="export-report">导出报告文件</button>
            </div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const filterEl = q<HTMLInputElement>('[data-role="filter"]');
    const pdfFilterEl = q<HTMLElement>('[data-role="pdf-filter"]');
    if (pdfFilter) {
        pdfFilterEl.hidden = false;
        pdfFilterEl.innerHTML = `<span>已筛选当前 PDF：<code title="${esc(pdfFilter)}">${esc(basename(pdfFilter))}</code></span>
            <button class="b3-button b3-button--text" data-act="clear-pdf-filter">查看全部 PDF</button>`;
    }
    pdfFilterEl.addEventListener("click", (ev) => {
        if (!(ev.target as HTMLElement).closest('[data-act="clear-pdf-filter"]')) return;
        pdfFilter = "";
        pdfFilterEl.hidden = true;
        pdfFilterEl.innerHTML = "";
        void scan();
    });
    const addStatusEl = q<HTMLElement>('[data-role="addstatus"]');
    const citeFormatEl = q<HTMLSelectElement>('[data-role="cite-format"]');
    try {
        citeFormatEl.value = normalizePdfCitationFormat(localStorage.getItem("syfe-pdf-cite-format"));
    } catch {
        citeFormatEl.value = "link";
    }
    citeFormatEl.addEventListener("change", () => {
        const format = normalizePdfCitationFormat(citeFormatEl.value);
        try {
            localStorage.setItem("syfe-pdf-cite-format", format);
        } catch { /* ignore */ }
        settings = normalizePdfCenterSettings({...settings, selectionFormat: format});
        applySettingsUi();
        persistSettings();
    });
    const scopeBtns = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-scope]"));
    const settingsPanel = q<HTMLElement>('[data-role="settings-panel"]');
    const maxFilesInput = q<HTMLInputElement>('[data-setting="maxFiles"]');
    const maxAnnotationsInput = q<HTMLInputElement>('[data-setting="maxAnnotations"]');
    const includeEmbedsInput = q<HTMLInputElement>('[data-setting="includeEmbeds"]');
    const includePageHeadingsInput = q<HTMLInputElement>('[data-setting="includePageHeadings"]');
    const restoreSelectionInput = q<HTMLInputElement>('[data-setting="restoreSelection"]');
    const selectionFormatInput = q<HTMLSelectElement>('[data-setting="selectionFormat"]');
    const extractFolderInput = q<HTMLInputElement>('[data-setting="extractFolder"]');
    const addColorEl = q<HTMLSelectElement>('[data-role="add-color"]');
    const reportPathEl = q<HTMLInputElement>('[data-role="report-path"]');

    const persistSettings = () => {
        syncPdfCenterLocalMirror(settings);
        try {
            void plugin?.saveData?.(PDF_CENTER_SETTINGS_KEY, settings);
        } catch {
            // 保存失败不影响本次扫描
        }
    };
    const applySettingsUi = () => {
        maxFilesInput.value = String(settings.maxFiles);
        maxAnnotationsInput.value = String(settings.maxAnnotations);
        includeEmbedsInput.checked = settings.includeEmbeds;
        includePageHeadingsInput.checked = settings.includePageHeadings;
        restoreSelectionInput.checked = settings.restoreSelection;
        selectionFormatInput.value = settings.selectionFormat;
        extractFolderInput.value = settings.extractFolder;
        citeFormatEl.value = settings.selectionFormat;
        reportPathEl.value = settings.reportPath;
        addColorEl.value = settings.selectionColor;
    };
    const loadSettings = async () => {
        try {
            const raw = await plugin?.loadData?.(PDF_CENTER_SETTINGS_KEY);
            if (raw && typeof raw === "object") settings = normalizePdfCenterSettings(raw);
        } catch {
            settings = normalizePdfCenterSettings(null);
        }
        syncPdfCenterLocalMirror(settings);
        applySettingsUi();
    };
    q<HTMLButtonElement>('[data-act="toggle-settings"]').addEventListener("click", () => {
        settingsPanel.hidden = !settingsPanel.hidden;
    });
    maxFilesInput.addEventListener("change", () => {
        const next = normalizePdfCenterSettings({...settings, maxFiles: Number(maxFilesInput.value)});
        settings = next;
        applySettingsUi();
        persistSettings();
        void scan();
    });
    maxAnnotationsInput.addEventListener("change", () => {
        const next = normalizePdfCenterSettings({...settings, maxAnnotations: Number(maxAnnotationsInput.value)});
        settings = next;
        applySettingsUi();
        persistSettings();
        void scan();
    });
    includeEmbedsInput.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, includeEmbeds: includeEmbedsInput.checked});
        applySettingsUi();
        persistSettings();
        void scan();
    });
    includePageHeadingsInput.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, includePageHeadings: includePageHeadingsInput.checked});
        applySettingsUi();
        persistSettings();
    });
    restoreSelectionInput.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, restoreSelection: restoreSelectionInput.checked});
        applySettingsUi();
        persistSettings();
    });
    selectionFormatInput.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, selectionFormat: selectionFormatInput.value});
        applySettingsUi();
        persistSettings();
    });
    extractFolderInput.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, extractFolder: extractFolderInput.value});
        applySettingsUi();
        persistSettings();
    });
    addColorEl.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, selectionColor: addColorEl.value});
        persistSettings();
    });
    reportPathEl.addEventListener("change", () => {
        settings = normalizePdfCenterSettings({...settings, reportPath: reportPathEl.value});
        applySettingsUi();
        persistSettings();
    });

    const refreshScopeUi = () => {
        scopeBtns.forEach(btn => {
            btn.classList.toggle("syfe-pdfcenter__scope--active", btn.dataset.scope === scope);
            if (btn.dataset.scope === "current" || btn.dataset.scope === "folder") btn.disabled = !visiblePath;
        });
    };

    const groupMatchesPdfFilter = (group: PdfLinkGroup): boolean => {
        if (!pdfFilter) return true;
        const want = pdfFilter.toLowerCase();
        if (normalizePath(group.target).toLowerCase() === want) return true;
        return group.refs.some(ref => {
            try {
                const resolved = normalizePath(resolvePdfPath(ref.sourcePath || visiblePath || "", ref.target || group.target)).toLowerCase();
                return resolved === want;
            } catch {
                return false;
            }
        });
    };

    const itemMatches = (ref: PdfLinkRef, group: PdfLinkGroup): boolean => {
        const qv = query.trim().toLowerCase();
        if (!qv) return true;
        return [group.target, ref.text, ref.selection, ref.color, ref.sourcePath, `第 ${ref.page} 页`]
            .join("\n").toLowerCase().includes(qv);
    };

    const render = () => {
        refreshScopeUi();
        const label = scope === "current" ? "当前笔记" : scope === "folder" ? "当前文件夹" : "全库";
        statusEl.textContent = busy ? statusEl.textContent : `范围：${label} · 扫描 ${scannedFiles} 篇 · ${totalLinks} 条引用 / ${groups.length} 个 PDF${pdfFilter ? ` · 当前 PDF：${basename(pdfFilter)}` : ""}${truncated ? `（达到上限：${settings.maxFiles} 篇 / ${settings.maxAnnotations} 条）` : ""}`;
        listEl.innerHTML = "";
        if (!groups.length) {
            listEl.innerHTML = `<div class="syfe-pdfcenter__empty">${busy ? "正在扫描…" : "还没有 PDF 引用；可在下方填写 PDF 路径、页码和引用原文来生成链接，或使用 [[文件.pdf#page=3]] 语法。"}</div>`;
            return;
        }
        let shown = 0;
        for (const group of groups) {
            if (!groupMatchesPdfFilter(group)) continue;
            const refs = group.refs.filter(r => itemMatches(r, group));
            if (!refs.length) continue;
            shown += refs.length;
            const card = document.createElement("div");
            card.className = "syfe-pdfcenter__group";
            const head = document.createElement("div");
            head.className = "syfe-pdfcenter__grouphead";
            head.innerHTML = `<span class="syfe-pdfcenter__pdficon">PDF</span>
                <span class="syfe-pdfcenter__pdftarget" title="${esc(group.target)}">${esc(group.target)}</span>
                <span class="syfe-pdfcenter__count">${refs.length} 条</span>`;
            const openBtn = document.createElement("button");
            openBtn.className = "b3-button b3-button--text";
            openBtn.textContent = "打开 PDF";
            openBtn.addEventListener("click", async () => {
                const source = group.refs[0]?.sourcePath || visiblePath || "";
                const targetPath = resolvePdfPath(source, group.target);
                try {
                    if (typeof plugin.openFile === "function") await plugin.openFile(targetPath);
                    else showMessage(`PDF 路径：${targetPath}`, 4000, "info");
                } catch (e) {
                    showMessage(`打开 PDF 失败：${(e as Error)?.message || e}`, 4000, "error");
                }
            });
            head.appendChild(openBtn);
            card.appendChild(head);

            for (const ref of refs) {
                const row = document.createElement("button");
                row.className = "syfe-pdfcenter__item";
                const kindLabel = ref.kind === "highlight" ? "高亮" : ref.kind === "underline" ? "下划线" : ref.kind === "note" ? "批注" : "引用";
                row.innerHTML = `<span class="syfe-pdfcenter__page">P${ref.page}</span>
                    <span class="syfe-pdfcenter__main">
                        <span class="syfe-pdfcenter__text">${esc(ref.text || ref.selection || "(无文字)")}</span>
                        <span class="syfe-pdfcenter__meta">${esc(kindLabel)}${ref.color ? ` · ${esc(ref.color)}` : ""} · ${esc(basename(ref.sourcePath || ""))} L${ref.line}</span>
                    </span>`;
                row.title = `${ref.sourcePath}:${ref.line}`;
                row.addEventListener("click", () => {
                    if (!ref.sourcePath) return;
                    if (ref.sourcePath === visiblePath && typeof (plugin as any).revealLine === "function") {
                        revealLine(ref.sourcePath, ref.line);
                        return;
                    }
                    setPendingRef(ref.sourcePath, {path: ref.sourcePath, line: ref.line});
                    openMarkdownTab(plugin, ref.sourcePath);
                });
                card.appendChild(row);
            }
            listEl.appendChild(card);
        }
        if (!shown) {
            listEl.innerHTML = `<div class="syfe-pdfcenter__empty">${pdfFilter ? `没有引用当前 PDF「${esc(basename(pdfFilter))}」的批注` : "没有匹配当前筛选的引用"}</div>`;
        }
    };

    const revealLine = (sourcePath: string, line: number) => {
        try {
            // 复用当前可见页签跳行能力（动态导入避免循环依赖）
            import("../tabs/markdown-tab").then(mod => {
                if (!mod.revealVisibleMarkdownLine(plugin, line)) {
                    setPendingRef(sourcePath, {path: sourcePath, line});
                    openMarkdownTab(plugin, sourcePath);
                }
            });
        } catch {
            setPendingRef(sourcePath, {path: sourcePath, line});
            openMarkdownTab(plugin, sourcePath);
        }
    };

    const scan = async () => {
        if (busy) return;
        busy = true;
        groups = [];
        statusEl.textContent = "正在扫描 Markdown 中的 PDF 引用…";
        listEl.innerHTML = `<div class="syfe-pdfcenter__empty">正在扫描…</div>`;
        try {
            let result;
            if (scope === "current") {
                const latest = getVisibleMarkdownContent(plugin);
                const path = latest?.path && !/^[a-z]+:\/\//i.test(latest.path) ? latest.path : visiblePath;
                if (!path) {
                    busy = false;
                    showMessage("当前没有可见 Markdown 笔记", 3000, "info");
                    render();
                    return;
                }
                const refs = parsePdfLinksFromMarkdown(latest?.text || "", {sourcePath: path, includeEmbeds: settings.includeEmbeds}).slice(0, settings.maxAnnotations);
                result = {groups: groupPdfLinks(refs), totalLinks: refs.length, scannedFiles: 1, truncated: false};
            } else if (scope === "folder") {
                const folder = dirname(visiblePath);
                result = await scanPdfLinks({type: "folder", path: folder}, {
                    maxFiles: settings.maxFiles,
                    maxAnnotations: settings.maxAnnotations,
                    includeEmbeds: settings.includeEmbeds,
                    onProgress: (done, total) => {
                        if (busy) statusEl.textContent = `正在扫描当前文件夹 ${done}/${total}…`;
                    },
                });
                lastScopePath = folder;
            } else {
                result = await scanPdfLinks({type: "vault"}, {
                    maxFiles: settings.maxFiles,
                    maxAnnotations: settings.maxAnnotations,
                    includeEmbeds: settings.includeEmbeds,
                    onProgress: (done, total) => {
                        if (busy) statusEl.textContent = `正在扫描全库 ${done}/${total}…`;
                    },
                });
            }
            groups = result.groups;
            totalLinks = result.totalLinks;
            scannedFiles = result.scannedFiles;
            truncated = result.truncated;
            busy = false;
            render();
        } catch (e) {
            busy = false;
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            render();
        }
    };

    activePdfAnnotationDialogs.push({el: dialog.element, refresh: () => void scan()});

    scopeBtns.forEach(btn => btn.addEventListener("click", () => {
        scope = btn.dataset.scope as typeof scope;
        if (pdfFilter) {
            pdfFilter = "";
            pdfFilterEl.hidden = true;
            pdfFilterEl.innerHTML = "";
        }
        void scan();
    }));
    filterEl.addEventListener("input", () => {
        query = filterEl.value;
        render();
    });
    q<HTMLButtonElement>('[data-act="refresh"]').addEventListener("click", () => void scan());

    const buildLinkFromForm = (): string => {
        const target = q<HTMLInputElement>('[data-role="add-target"]').value.trim();
        const page = Number(q<HTMLInputElement>('[data-role="add-page"]').value) || 1;
        if (!target) throw new Error("先填写 PDF 路径");
        return buildPdfCitation(target, {
            page,
            selection: q<HTMLInputElement>('[data-role="add-selection"]').value,
            comment: q<HTMLInputElement>('[data-role="add-note"]').value,
            color: q<HTMLSelectElement>('[data-role="add-color"]').value,
            kind: q<HTMLInputElement>('[data-role="add-selection"]').value.trim() ? "highlight" : "link",
            format: normalizePdfCitationFormat(citeFormatEl.value),
        });
    };
    q<HTMLButtonElement>('[data-act="copy-link"]').addEventListener("click", async () => {
        try {
            const link = buildLinkFromForm();
            await copyText(link);
            addStatusEl.textContent = "已复制引用";
        } catch (e) {
            addStatusEl.textContent = (e as Error)?.message || String(e);
        }
    });
    q<HTMLButtonElement>('[data-act="insert-link"]').addEventListener("click", () => {
        try {
            const link = buildLinkFromForm();
            const format = normalizePdfCitationFormat(citeFormatEl.value);
            const block = format === "link" ? `${link}\n` : `\n${link}\n`;
            if (insertMarkdownIntoVisibleTab(plugin, block)) {
                addStatusEl.textContent = "已插入当前笔记";
                dialog.destroy();
            } else {
                void copyText(link).then(() => {
                    addStatusEl.textContent = "没有可见 Markdown 页签，已改为复制引用";
                });
            }
        } catch (e) {
            addStatusEl.textContent = (e as Error)?.message || String(e);
        }
    });
    q<HTMLButtonElement>('[data-act="clipboard-dict"]').addEventListener("click", async () => {
        try {
            const text = (await navigator.clipboard.readText()).trim();
            if (!text) {
                addStatusEl.textContent = "剪贴板为空";
                return;
            }
            const word = text.split(/\s+/)[0].replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, "").slice(0, 64);
            openDictDialog(word, text.slice(0, 300), plugin);
        } catch (e) {
            addStatusEl.textContent = `读取剪贴板失败：${(e as Error)?.message || e}`;
        }
    });
    q<HTMLButtonElement>('[data-act="copy-report"]').addEventListener("click", async () => {
        await copyText(buildPdfAnnotationReport(groups));
        addStatusEl.textContent = "已复制 Markdown 报告";
    });
    q<HTMLButtonElement>('[data-act="export-report"]').addEventListener("click", async () => {
        try {
            const out = normalizePath(reportPathEl.value.trim() || "/data/pdf-annotations-report.md");
            settings = normalizePdfCenterSettings({...settings, reportPath: out});
            reportPathEl.value = settings.reportPath;
            persistSettings();
            await writeFile(out, buildPdfAnnotationReport(groups));
            plugin.refreshFileTrees?.();
            addStatusEl.textContent = `报告已写入 ${out}`;
            showMessage(`PDF 报告已导出：${out}`, 3500, "info");
        } catch (e) {
            showMessage(`导出失败：${(e as Error)?.message || e}`, 4500, "error");
        }
    });

    // 预填当前笔记里的第一个 PDF 引用目标，减少手输
    if (visible?.text) {
        const first = parsePdfLinksFromMarkdown(visible.text, {sourcePath: visiblePath})[0];
        if (first) q<HTMLInputElement>('[data-role="add-target"]').value = first.target;
    }
    render();
    void (async () => {
        await loadSettings();
        render();
        void scan();
    })();
}