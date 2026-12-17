// 文档清洗对话框(doc-assist 写入型清洗)。
import {Dialog, showMessage} from "siyuan";
import {
    DOC_CLEAN_DESCRIPTIONS,
    DOC_CLEAN_LABELS,
    cleanMarkdown,
    defaultDocCleanOps,
    type DocCleanOp,
} from "../utils/doc-clean";
import {ensureVisibleMarkdownSource} from "../tabs/markdown-tab";
import {copyText} from "./file-tree";
import {basename} from "../utils/path";

const OPS: DocCleanOp[] = ["blankLines", "trailingSpace", "cjkSpace", "invisible", "aiCitations", "headingSpace", "headingBlank", "listMarker", "blockquoteSpace", "inlineSpaces", "emptyListItems", "finalNewline", "orderedList", "headingPunctuation", "ellipsis", "tabsToSpaces", "linkSpaces", "clipListPrefix", "aiResidue", "punctuationToggle", "bilingualSplit"];
const PREVIEW_LIMIT = 120000;

function previewText(s: string): string {
    if (s.length <= PREVIEW_LIMIT) return s;
    return s.slice(0, PREVIEW_LIMIT) + `\n\n…（预览截断，原文 ${s.length} 字符，应用时仍处理全文）`;
}

export function openDocCleanDialog(plugin: any): void {
    const info = ensureVisibleMarkdownSource(plugin);
    if (!info || !info.path) {
        showMessage("请先打开一个 Markdown 页签", 3000, "info");
        return;
    }
    const tab = info.tab;
    if (tab?._mode !== "source" || !tab?._editor) {
        showMessage("当前页签无法切换到源码模式，暂不能整篇清洗", 4000, "error");
        return;
    }
    const original = tab._editor.getModel()?.getValue() ?? info.text ?? "";
    const ops = defaultDocCleanOps();
    let cleaned = cleanMarkdown(original, ops);

    const dialog = new Dialog({
        title: `文档清洗 · ${basename(info.path)}`,
        content: `<div class="b3-dialog__content syfe-docclean">
            <div class="syfe-docclean__hint">只处理当前可见的源码页签；点击「应用」才会写回并保存。清洗在本地完成，不调用 AI。</div>
            <div class="syfe-docclean__ops" id="syfe-docclean-ops"></div>
            <div class="syfe-docclean__bar">
                <span class="syfe-orphan__status" id="syfe-docclean-status"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-docclean-copy">复制结果</button>
                <button class="b3-button b3-button--text" id="syfe-docclean-reset">重置选项</button>
                <button class="b3-button" id="syfe-docclean-apply">应用并保存</button>
            </div>
            <div class="syfe-docclean__preview">
                <div class="syfe-docclean__pane">
                    <div class="syfe-docclean__title">原文</div>
                    <pre class="syfe-docclean__text" id="syfe-docclean-before"></pre>
                </div>
                <div class="syfe-docclean__pane">
                    <div class="syfe-docclean__title">清洗后</div>
                    <pre class="syfe-docclean__text" id="syfe-docclean-after"></pre>
                </div>
            </div>
        </div>`,
        width: "960px",
        height: "660px",
    });
    const opsEl = dialog.element.querySelector("#syfe-docclean-ops") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-docclean-status") as HTMLElement;
    const beforeEl = dialog.element.querySelector("#syfe-docclean-before") as HTMLElement;
    const afterEl = dialog.element.querySelector("#syfe-docclean-after") as HTMLElement;
    const applyBtn = dialog.element.querySelector("#syfe-docclean-apply") as HTMLButtonElement;

    for (const op of OPS) {
        const label = document.createElement("label");
        label.className = "syfe-docclean__chk";
        label.title = DOC_CLEAN_DESCRIPTIONS[op];
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = ops.has(op);
        input.dataset.op = op;
        input.addEventListener("change", () => {
            if (input.checked) ops.add(op);
            else ops.delete(op);
            refresh();
        });
        const text = document.createElement("span");
        text.textContent = DOC_CLEAN_LABELS[op];
        label.append(input, text);
        opsEl.appendChild(label);
    }

    const refresh = () => {
        cleaned = cleanMarkdown(original, ops);
        beforeEl.textContent = previewText(original);
        afterEl.textContent = previewText(cleaned);
        const changed = cleaned !== original;
        applyBtn.disabled = !changed;
        const delta = original.length - cleaned.length;
        statusEl.textContent = changed
            ? `${original.split(/\r?\n/).length} → ${cleaned.split(/\r?\n/).length} 行，${original.length} → ${cleaned.length} 字符${delta > 0 ? `，减少 ${delta}` : ""}`
            : "没有可应用的改动";
    };

    (dialog.element.querySelector("#syfe-docclean-reset") as HTMLButtonElement).addEventListener("click", () => {
        ops.clear();
        for (const op of defaultDocCleanOps()) ops.add(op);
        opsEl.querySelectorAll<HTMLInputElement>("input").forEach(input => {
            input.checked = ops.has(input.dataset.op as DocCleanOp);
        });
        refresh();
    });
    (dialog.element.querySelector("#syfe-docclean-copy") as HTMLButtonElement).addEventListener("click", async () => {
        await copyText(cleaned);
        showMessage("已复制清洗结果", 2000, "info");
    });
    applyBtn.addEventListener("click", async () => {
        if (cleaned === original) return;
        applyBtn.disabled = true;
        try {
            const ok = await tab._applyDocumentText?.(cleaned);
            if (!ok) {
                showMessage("写回失败：页签可能已切换模式，请重新打开文档清洗", 4000, "error");
                applyBtn.disabled = false;
                return;
            }
            dialog.destroy();
            showMessage("文档已清洗并保存", 2500, "info");
        } catch (e) {
            showMessage(`写回失败：${(e as Error)?.message || e}`, 5000, "error");
            applyBtn.disabled = false;
        }
    });
    refresh();
}
