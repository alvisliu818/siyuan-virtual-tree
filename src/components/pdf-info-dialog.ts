// PDF 信息对话框(attachment-manager PDF 元数据展示)。
import {Dialog, showMessage} from "siyuan";
import {readPdfMetadata, type PdfMetadata} from "../utils/pdf-metadata";
import {createAttachmentSidecar} from "../extensions/attachment-sidecar";
import {basename} from "../utils/path";
import {formatFileSize} from "../constants";
import {copyText} from "./file-tree";

export function openPdfInfoDialog(plugin: any, path: string): void {
    const dialog = new Dialog({
        title: `PDF 信息 · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-imginfo syfe-pdfinfo">
            <div class="syfe-imginfo__body">
                <div class="syfe-imginfo__table" id="syfe-pdfinfo-table"></div>
                <div class="syfe-imginfo__actions">
                    <button class="b3-button b3-button--text" id="syfe-pdfinfo-copy" disabled>复制信息</button>
                    <button class="b3-button b3-button--outline" id="syfe-pdfinfo-sidecar">生成/打开元数据笔记</button>
                </div>
                <div class="syfe-orphan__status" id="syfe-pdfinfo-status">正在读取 PDF…</div>
            </div>
        </div>`,
        width: "640px",
        height: "460px",
    });
    const tableEl = dialog.element.querySelector("#syfe-pdfinfo-table") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-pdfinfo-status") as HTMLElement;
    const copyBtn = dialog.element.querySelector("#syfe-pdfinfo-copy") as HTMLButtonElement;
    let meta: PdfMetadata | null = null;
    let copyLines: string[] = [];

    const render = (m: PdfMetadata) => {
        const rows: Array<[string, string]> = [
            ["文件", basename(path)],
            ["页数", m.pages ? String(m.pages) : "未知"],
            ["标题", m.title || "—"],
            ["作者", m.author || "—"],
            ["主题", m.subject || "—"],
            ["关键词", m.keywords?.length ? m.keywords.join("、") : "—"],
            ["生成器", m.producer || "—"],
            ["创建时间", m.creationDate || "—"],
            ["修改时间", m.modificationDate || "—"],
            ["体积", formatFileSize(m.bytes)],
        ];
        tableEl.innerHTML = "";
        copyLines = [`文件: ${path}`, `页数: ${m.pages}`, `体积: ${m.bytes} B`];
        for (const [label, value] of rows) {
            const line = document.createElement("div");
            line.className = "syfe-imginfo__row";
            const l = document.createElement("span");
            l.className = "syfe-imginfo__label";
            l.textContent = label;
            const v = document.createElement("span");
            v.className = "syfe-imginfo__value";
            v.textContent = value;
            line.append(l, v);
            tableEl.appendChild(line);
            copyLines.push(`${label}: ${value}`);
        }
        copyBtn.disabled = false;
        statusEl.textContent = m.pages
            ? "页数按 /Type /Page 对象统计；加密或对象流 PDF 可能读不到元数据。"
            : "未识别到页数；PDF 可能加密或使用对象流，仍可生成基础元数据笔记。";
    };

    void (async () => {
        try {
            meta = await readPdfMetadata(path);
            render(meta);
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    })();

    copyBtn.addEventListener("click", async () => {
        if (!copyLines.length) return;
        await copyText(copyLines.join("\n"));
        showMessage("PDF 信息已复制", 2000, "info");
    });
    (dialog.element.querySelector("#syfe-pdfinfo-sidecar") as HTMLButtonElement).addEventListener("click", async () => {
        if (!meta) return;
        await createAttachmentSidecar(plugin, path);
        dialog.destroy();
    });
}
