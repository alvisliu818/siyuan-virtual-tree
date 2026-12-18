// PDF 学术引用对话框（合并 office-suite pdf-cite-modal / CitationService）：
// 支持 APA 7 / MLA 9 / Chicago 17 / BibTeX / Obsidian Markdown 引用块与页深链接，
// 可编辑元数据（标题 / 作者 / 年份 / 引用原文），实时预览、复制或插入当前 Markdown 笔记。
import {Dialog, showMessage} from "siyuan";
import {readPdfMetadata} from "../utils/pdf-metadata";
import {basename} from "../utils/path";
import {copyText} from "./file-tree";
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";
import {
    PDF_ACADEMIC_CITATION_STYLES,
    buildPdfAcademicCitation,
    buildPdfCitationOptions,
    buildPdfDeepLink,
    type PdfCitationMetadata,
    type PdfAcademicCitationStyle,
} from "../utils/pdf-studio";

export interface PdfCitationDialogOptions {
    plugin: any;
    /** PDF 实际路径，用于读取元数据 */
    pdfPath: string;
    /** 写入深链接的 PDF 目标（默认同 pdfPath） */
    pdfFileName?: string;
    page: number;
    quotedText?: string;
    annotationId?: string;
    title?: string;
    author?: string;
    year?: string | number;
}

function esc(value: unknown): string {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function fallbackTitle(pdfPath: string): string {
    return basename(String(pdfPath || "").replace(/\\/g, "/")).replace(/\.pdf$/i, "");
}

function currentYear(): string {
    return String(new Date().getFullYear());
}

export async function openPdfCitationDialog(options: PdfCitationDialogOptions): Promise<void> {
    let metaFromPdf: {title?: string; author?: string; year?: string} = {};
    try {
        const meta = await readPdfMetadata(options.pdfPath);
        if (meta.title) metaFromPdf.title = meta.title;
        if (meta.author) metaFromPdf.author = meta.author;
        if (meta.creationDate) {
            const match = /(\d{4})/.exec(meta.creationDate);
            if (match) metaFromPdf.year = match[1];
        }
    } catch {
        // 无元数据时按文件名 / 当前年份回退
    }
    if (!metaFromPdf.title) metaFromPdf.title = options.title || fallbackTitle(options.pdfPath);
    if (!metaFromPdf.author) metaFromPdf.author = options.author || "";
    if (!metaFromPdf.year) metaFromPdf.year = options.year !== undefined ? String(options.year) : currentYear();

    const dialog = new Dialog({
        title: "PDF 学术引用",
        width: "760px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-pdfcite">
            <div class="syfe-pdfcite__hint">编辑元数据与引用原文，实时生成 APA 7 / MLA 9 / Chicago 17 / BibTeX / Markdown 引用与页深链接。</div>
            <div class="syfe-pdfcite__meta">
                <label class="syfe-pdfcite__field"><span>标题</span><input class="b3-text-field" data-role="title" /></label>
                <label class="syfe-pdfcite__field"><span>作者</span><input class="b3-text-field" data-role="author" placeholder="例如 Zhang San" /></label>
                <label class="syfe-pdfcite__field syfe-pdfcite__field--short"><span>年份</span><input class="b3-text-field" data-role="year" /></label>
            </div>
            <label class="syfe-pdfcite__field syfe-pdfcite__field--block"><span>引用原文（可选）</span><textarea class="b3-text-field" data-role="quote" rows="2" placeholder="粘贴或输入要引用的原文"></textarea></label>
            <div class="syfe-pdfcite__deeplink">
                <span class="syfe-pdfcite__label">页深链接</span>
                <code data-role="deeplink"></code>
                <button class="b3-button b3-button--outline" data-act="copy-deeplink">复制深链</button>
                <button class="b3-button b3-button--outline" data-act="insert-deeplink">插入深链</button>
            </div>
            <div class="syfe-pdfcite__list" data-role="list"></div>
            <div class="syfe-pdfcite__status" data-role="status">第 ${Math.max(1, Math.floor(options.page || 1))} 页</div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const titleInput = q<HTMLInputElement>('[data-role="title"]');
    const authorInput = q<HTMLInputElement>('[data-role="author"]');
    const yearInput = q<HTMLInputElement>('[data-role="year"]');
    const quoteInput = q<HTMLTextAreaElement>('[data-role="quote"]');
    const deepLinkEl = q<HTMLElement>('[data-role="deeplink"]');
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    titleInput.value = metaFromPdf.title || "";
    authorInput.value = metaFromPdf.author || "";
    yearInput.value = metaFromPdf.year || "";
    quoteInput.value = String(options.quotedText || "").trim();

    const pdfFileName = options.pdfFileName || options.pdfPath;
    const setStatus = (text: string) => {
        statusEl.textContent = text;
    };
    const buildMetadata = (): PdfCitationMetadata => ({
        title: titleInput.value.trim() || undefined,
        author: authorInput.value.trim() || undefined,
        year: yearInput.value.trim() || undefined,
        pdfFileName,
        pageNumber: Math.max(1, Math.floor(Number(options.page) || 1)),
        quotedText: quoteInput.value.trim() || undefined,
        annotationId: options.annotationId || undefined,
    });
    let currentTexts: Record<PdfAcademicCitationStyle, string> = {
        apa: "", mla: "", chicago: "", bibtex: "", markdown: "",
    };

    const render = () => {
        const metadata = buildMetadata();
        deepLinkEl.textContent = buildPdfDeepLink(metadata);
        const entries = buildPdfCitationOptions(metadata);
        currentTexts = entries.reduce((acc, item) => {
            acc[item.style] = item.text;
            return acc;
        }, {} as Record<PdfAcademicCitationStyle, string>);
        listEl.innerHTML = entries.map(item => `
            <div class="syfe-pdfcite__item" data-style="${item.style}">
                <div class="syfe-pdfcite__item-head">
                    <strong>${esc(item.label)}</strong>
                    <span>${esc(item.description)}</span>
                </div>
                <pre data-role="preview" data-style="${item.style}">${esc(item.text)}</pre>
                <div class="syfe-pdfcite__item-actions">
                    <button class="b3-button b3-button--text" data-copy-style="${item.style}">复制</button>
                    <button class="b3-button b3-button--text" data-insert-style="${item.style}">插入当前笔记</button>
                </div>
            </div>`).join("");
    };

    const copyAndNotify = async (text: string, okLabel: string) => {
        const ok = await copyText(text);
        setStatus(ok ? okLabel : "复制失败");
        showMessage(ok ? okLabel : "复制失败", ok ? 1800 : 2200, ok ? "info" : "error");
    };
    const insertOrCopy = (text: string, inline = false) => {
        const payload = inline ? ` ${text} ` : `\n\n${text}\n\n`;
        const inserted = insertMarkdownIntoVisibleTab(options.plugin, payload);
        if (inserted) {
            setStatus("已插入当前 Markdown 笔记");
            showMessage("已插入 PDF 引用", 1800, "info");
        } else {
            void copyAndNotify(text, "没有可编辑的 Markdown 页签，已复制引用");
        }
    };

    root.addEventListener("input", (event: Event) => {
        const target = event.target as HTMLElement | null;
        if (target && ["title", "author", "year", "quote"].includes(target.dataset?.role || "")) render();
    });
    root.addEventListener("click", (event: MouseEvent) => {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        const copyBtn = target.closest("[data-copy-style]") as HTMLElement | null;
        if (copyBtn) {
            const style = copyBtn.dataset.copyStyle as PdfAcademicCitationStyle;
            const text = currentTexts[style];
            if (text) void copyAndNotify(text, `已复制 ${style.toUpperCase()} 引用`);
            return;
        }
        const insertBtn = target.closest("[data-insert-style]") as HTMLElement | null;
        if (insertBtn) {
            const style = insertBtn.dataset.insertStyle as PdfAcademicCitationStyle;
            const text = currentTexts[style];
            if (text) insertOrCopy(text, false);
            return;
        }
        const actBtn = target.closest("[data-act]") as HTMLElement | null;
        const act = actBtn?.dataset.act;
        if (act === "copy-deeplink") {
            void copyAndNotify(buildPdfDeepLink(buildMetadata()), "已复制页深链接");
        } else if (act === "insert-deeplink") {
            insertOrCopy(buildPdfDeepLink(buildMetadata()), true);
        }
    });

    render();
    const styleCount = PDF_ACADEMIC_CITATION_STYLES.length;
    setStatus(`第 ${Math.max(1, Math.floor(options.page || 1))} 页 · ${styleCount} 种引用格式`);
    // 供 CDP / 自动化探针读取初始化完成状态
    root.setAttribute("data-pdf-cite-ready", "1");
}