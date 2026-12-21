// 表格导出弹窗（参考 Obsidian Advanced Tables 的 exportCSVModal）：
// 只读文本区展示导出文本、点击自动全选；可切换是否包含表头、CSV/TSV 分隔符，
// 支持复制到剪贴板与保存为本地文件。
import {Dialog, showMessage} from "siyuan";
import {
    TableExportFormat,
    tableExportExtension,
    tableExportMime,
    tableRowsToDelimited,
} from "../utils/table-export";

export interface TableExportDialogOptions {
    rows: string[][];
    format?: TableExportFormat;
    includeHeaders?: boolean;
    onClosed?: () => void;
}

async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // 回退到 textarea + execCommand
    }
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
    } catch {
        return false;
    }
}

function saveTextFile(text: string, filename: string, mime: string): void {
    try {
        const blob = new Blob([text], {type: mime});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
        showMessage(`保存文件失败：${(err as Error)?.message || err}`, 3200, "error");
    }
}

export function openTableExportDialog(opts: TableExportDialogOptions): Dialog {
    let format: TableExportFormat = opts.format === "tsv" ? "tsv" : "csv";
    let includeHeaders = opts.includeHeaders !== false;
    const dialog = new Dialog({
        title: "导出当前表格",
        content: `
            <div class="b3-dialog__content syfe-table-export">
                <div class="syfe-table-export__options">
                    <label class="syfe-table-export__opt">
                        <input type="checkbox" data-role="headers" ${includeHeaders ? "checked" : ""}>
                        <span>包含表头</span>
                    </label>
                    <label class="syfe-table-export__opt">
                        <span>分隔符</span>
                        <select class="b3-select" data-role="format">
                            <option value="csv" ${format === "csv" ? "selected" : ""}>逗号 CSV</option>
                            <option value="tsv" ${format === "tsv" ? "selected" : ""}>制表符 TSV</option>
                        </select>
                    </label>
                </div>
                <textarea class="b3-text-field fn__block syfe-table-export__text" data-role="text" rows="14" readonly spellcheck="false"></textarea>
                <div class="b3-form__hint" data-role="hint"></div>
            </div>
            <div class="b3-dialog__actions">
                <button class="b3-button b3-button--text" data-act="copy">复制</button>
                <button class="b3-button b3-button--outline" data-act="save">保存文件</button>
                <button class="b3-button b3-button--cancel" data-act="close">关闭</button>
            </div>`,
        width: "580px",
    });
    const root = dialog.element;
    const textarea = root.querySelector('[data-role="text"]') as HTMLTextAreaElement;
    const headersInput = root.querySelector('[data-role="headers"]') as HTMLInputElement;
    const formatSelect = root.querySelector('[data-role="format"]') as HTMLSelectElement;
    const hintEl = root.querySelector('[data-role="hint"]') as HTMLElement;
    const buildText = (): string => tableRowsToDelimited(opts.rows, format, includeHeaders);
    const refresh = (): void => {
        textarea.value = buildText();
        const ext = tableExportExtension(format);
        hintEl.textContent = `当前格式：${format === "tsv" ? "TSV（制表符）" : "CSV（逗号）"} · .${ext} · ${includeHeaders ? "含表头" : "不含表头"}；点击文本框会自动全选`;
    };
    refresh();
    headersInput.addEventListener("change", () => {
        includeHeaders = headersInput.checked;
        refresh();
    });
    formatSelect.addEventListener("change", () => {
        format = formatSelect.value === "tsv" ? "tsv" : "csv";
        refresh();
    });
    textarea.addEventListener("click", () => {
        textarea.focus();
        textarea.select();
    });
    root.querySelector('[data-act="copy"]')?.addEventListener("click", () => {
        void copyText(buildText()).then((ok) => {
            showMessage(ok ? `已复制表格为 ${format.toUpperCase()}` : "复制失败", 2200, ok ? "info" : "error");
        });
    });
    root.querySelector('[data-act="save"]')?.addEventListener("click", () => {
        const ext = tableExportExtension(format);
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        saveTextFile(buildText(), `table-${stamp}.${ext}`, tableExportMime(format));
    });
    root.querySelector('[data-act="close"]')?.addEventListener("click", () => dialog.destroy());
    if (opts.onClosed) {
        const origDestroy = dialog.destroy.bind(dialog);
        dialog.destroy = () => {
            try { opts.onClosed?.(); } catch { /* 忽略关闭回调异常 */ }
            origDestroy();
        };
    }
    return dialog;
}