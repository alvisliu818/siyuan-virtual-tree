// PDF Studio 类对话框：提取 PDF 文本 / 导出原生批注为 Markdown，支持复制或保存为思源笔记。
import {Dialog, showMessage} from "siyuan";
import {createDocWithMd, lsNotebooks} from "../api/file";
import {basename} from "../utils/path";
import {extractPdfNativeAnnotations, extractPdfText} from "../utils/pdf-extract";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function normalizeExtractFolder(raw: unknown, fallback = "PDF 文本"): string {
    if (typeof raw !== "string") return fallback;
    const segments = raw.trim().replace(/\\/g, "/").split("/")
        .map(part => part.trim())
        .filter(part => part && part !== "." && part !== "..");
    return segments.join("/") || fallback;
}

export function openPdfExtractDialog(plugin: any, path: string, mode: "text" | "native-annotations", currentPage = 1): void {
    const title = mode === "text" ? "PDF 提取文本" : "PDF 原生批注";
    const dlg = new Dialog({
        title: `${title} · ${basename(path)}`,
        width: "720px",
        content: `<div class="b3-dialog__content syfe-pdf-extract">
            <div class="syfe-pl-ask__status" id="syfe-pdf-extract-status">准备提取…</div>
            ${mode === "text" ? `<div class="syfe-pdf-extract__range">
                <span>页码范围</span>
                <input class="b3-text-field" id="syfe-pdf-extract-from" type="number" min="1" placeholder="起始页" value="1">
                <span>至</span>
                <input class="b3-text-field" id="syfe-pdf-extract-to" type="number" min="1" placeholder="最后一页">
                <span class="syfe-pdf-extract__hint">留空结束页则提取到末页；当前页 ${currentPage}</span>
                <label class="syfe-pdf-extract__check"><input type="checkbox" id="syfe-pdf-extract-page-headings" checked /> 按页分节（## 第 N 页）</label>
            </div>` : ""}
            <textarea class="b3-text-field syfe-pdf-extract__out" id="syfe-pdf-extract-out" rows="14" placeholder="提取结果会显示在这里，可直接编辑后再保存或复制"></textarea>
            <div class="syfe-pdf-extract__range">
                <span>保存目录</span>
                <input class="b3-text-field" id="syfe-pdf-extract-folder" placeholder="PDF 文本" value="PDF 文本" />
                <span class="syfe-pdf-extract__hint">保存在所选笔记本内的该目录，默认读取 PDF 中心设置</span>
            </div>
            <div class="syfe-pl-ask__bar">
                <button class="b3-button b3-button--outline" id="syfe-pdf-extract-run">重新提取</button>
                <button class="b3-button b3-button--outline" id="syfe-pdf-extract-copy">复制Markdown</button>
                <select class="b3-select" id="syfe-pdf-extract-notebook" title="保存到笔记本"></select>
                <button class="b3-button b3-button--outline" id="syfe-pdf-extract-save">保存为笔记</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const q = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
    const statusEl = q("#syfe-pdf-extract-status")!;
    const outEl = q<HTMLTextAreaElement>("#syfe-pdf-extract-out")!;
    const runBtn = q<HTMLButtonElement>("#syfe-pdf-extract-run")!;
    const saveBtn = q<HTMLButtonElement>("#syfe-pdf-extract-save")!;
    const notebookEl = q<HTMLSelectElement>("#syfe-pdf-extract-notebook")!;
    const pageHeadingsEl = q<HTMLInputElement>("#syfe-pdf-extract-page-headings");
    const folderEl = q<HTMLInputElement>("#syfe-pdf-extract-folder");
    let ran = false;
    let folderTouched = false;
    folderEl?.addEventListener("input", () => { folderTouched = true; });
    folderEl?.addEventListener("change", () => {
        const folder = normalizeExtractFolder(folderEl.value);
        folderEl.value = folder;
        void (async () => {
            try {
                const raw = await plugin?.loadData?.("pdf-center-settings.json");
                const cur = raw && typeof raw === "object" ? raw : {};
                await plugin?.saveData?.("pdf-center-settings.json", {...cur, extractFolder: folder});
            } catch { /* ignore */ }
        })();
    });
    void (async () => {
        try {
            const raw = await plugin?.loadData?.("pdf-center-settings.json");
            if (raw && typeof raw === "object" && !folderTouched && folderEl) {
                folderEl.value = normalizeExtractFolder(raw.extractFolder);
            }
        } catch { /* ignore */ }
    })();
    const PAGE_HEADINGS_KEY = "syfe-pdf-include-page-headings";
    try {
        if (pageHeadingsEl) pageHeadingsEl.checked = localStorage.getItem(PAGE_HEADINGS_KEY) !== "0";
    } catch { /* ignore */ }
    pageHeadingsEl?.addEventListener("change", () => {
        try { localStorage.setItem(PAGE_HEADINGS_KEY, pageHeadingsEl.checked ? "1" : "0"); } catch { /* ignore */ }
        void (async () => {
            try {
                const raw = await plugin?.loadData?.("pdf-center-settings.json");
                const cur = raw && typeof raw === "object" ? raw : {};
                await plugin?.saveData?.("pdf-center-settings.json", {...cur, includePageHeadings: pageHeadingsEl.checked});
            } catch { /* ignore */ }
        })();
        if (ran) void run();
    });
    let lastTitle = `${basename(path).replace(/\.[^.]+$/, "")} · ${mode === "text" ? "文本提取" : "原生批注"}`;

    void (async () => {
        try {
            const notebooks = await lsNotebooks();
            notebookEl.innerHTML = (notebooks || []).map((n: any) => `<option value="${esc(n.id)}">${esc(n.name)}</option>`).join("");
            if (!notebooks?.length) notebookEl.innerHTML = `<option value="">（没有笔记本）</option>`;
        } catch {
            notebookEl.innerHTML = `<option value="">（读取笔记本失败）</option>`;
        }
    })();

    const run = async () => {
        if (runBtn.disabled) return;
        runBtn.disabled = true;
        saveBtn.disabled = true;
        outEl.value = "";
        statusEl.textContent = mode === "text" ? "正在逐页提取文本…" : "正在读取 PDF 内嵌批注…";
        try {
            if (mode === "text") {
                const fromRaw = parseInt(q<HTMLInputElement>("#syfe-pdf-extract-from")?.value || "1", 10);
                const toRaw = parseInt(q<HTMLInputElement>("#syfe-pdf-extract-to")?.value || "", 10);
                const opts: any = {
                    fromPage: Number.isFinite(fromRaw) && fromRaw > 0 ? fromRaw : 1,
                    includePageHeadings: pageHeadingsEl ? pageHeadingsEl.checked : true,
                    onProgress: (done: number, total: number) => { statusEl.textContent = `正在提取文本 ${done}/${total} 页…`; },
                };
                if (Number.isFinite(toRaw) && toRaw > 0) opts.toPage = toRaw;
                const res = await extractPdfText(path, opts);
                outEl.value = res.markdown;
                lastTitle = `${basename(path).replace(/\.[^.]+$/, "")} · 文本提取`;
                statusEl.textContent = `提取完成：选区 ${res.pages.length} 页，共 ${res.pageCount} 页，${res.markdown.length} 字符`;
            } else {
                const res = await extractPdfNativeAnnotations(path, (done, total) => { statusEl.textContent = `正在读取批注 ${done}/${total} 页…`; });
                outEl.value = `# ${basename(path)} 原生批注\n\n> 来源：${basename(path)}（共 ${res.pageCount} 页，${res.annotations.length} 条批注）\n\n${res.markdown}`;
                lastTitle = `${basename(path).replace(/\.[^.]+$/, "")} · 原生批注`;
                statusEl.textContent = `读取完成：共 ${res.pageCount} 页，发现 ${res.annotations.length} 条内嵌批注`;
            }
            ran = true;
            saveBtn.disabled = outEl.value.trim().length === 0;
        } catch (e) {
            statusEl.textContent = `提取失败：${(e as Error)?.message || e}`;
            saveBtn.disabled = true;
        } finally {
            runBtn.disabled = false;
        }
    };

    runBtn.addEventListener("click", () => { void run(); });
    outEl.addEventListener("input", () => { saveBtn.disabled = !outEl.value.trim(); });
    q("#syfe-pdf-extract-copy")!.addEventListener("click", async () => {
        const text = outEl.value.trim();
        if (!text) {
            showMessage("还没有可复制的内容", 2500, "info");
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            showMessage("已复制 Markdown", 2500, "info");
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });
    saveBtn.addEventListener("click", async () => {
        const markdown = outEl.value.trim();
        if (!markdown) return;
        const notebook = notebookEl.value;
        if (!notebook) {
            showMessage("请先选择要保存到的笔记本", 3000, "error");
            return;
        }
        saveBtn.disabled = true;
        try {
            const folder = normalizeExtractFolder(folderEl?.value);
            const docPath = `/${folder}/${lastTitle}-${Date.now().toString(36)}`;
            const header = mode === "text"
                ? `# ${lastTitle}\n\n> 来源 PDF：${path}\n\n`
                : "";
            const docId = await createDocWithMd(notebook, docPath, header + markdown);
            statusEl.textContent = `已保存为思源笔记（目录：/${folder}，文档 ID：${docId}）`;
            showMessage("已保存为思源笔记", 3000, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            saveBtn.disabled = false;
        }
    });

    void run();
}
