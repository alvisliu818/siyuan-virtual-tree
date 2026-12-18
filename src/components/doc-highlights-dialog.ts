// 文档要点对话框(doc-assist 关键信息提炼)。
import {Dialog, showMessage} from "siyuan";
import {
    DOC_HIGHLIGHT_LABELS,
    type DocHighlight,
    type DocHighlightKind,
    extractDocHighlights,
} from "../utils/doc-highlights";
import {getVisibleMarkdownContent, revealVisibleMarkdownLine} from "../tabs/markdown-tab";
import {copyText} from "./file-tree";
import {basename} from "../utils/path";
import {runDocAssistInsertCallout} from "./doc-assist-actions";

const DEFAULT_KINDS: DocHighlightKind[] = [
    "heading", "bold", "highlight", "italic", "underline",
    "inlineCode", "codeBlock", "tag", "wikilink", "link", "blockRef",
];

function escapeHTML(s: string): string {
    return String(s || "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openDocHighlightsDialog(plugin: any): void {
    const info = getVisibleMarkdownContent(plugin);
    if (!info || !info.path) {
        showMessage("请先打开一个 Markdown 页签", 3000, "info");
        return;
    }
    if (!info.text.trim()) {
        showMessage("当前 Markdown 内容为空", 3000, "info");
        return;
    }
    const kinds = new Set<DocHighlightKind>(DEFAULT_KINDS);
    let items: DocHighlight[] = extractDocHighlights(info.text);

    const dialog = new Dialog({
        title: `文档要点 · ${basename(info.path)}`,
        content: `<div class="b3-dialog__content syfe-docpoints">
            <div class="syfe-docpoints__filters" id="syfe-docpoints-filters"></div>
            <div class="syfe-docpoints__actions">
                <button class="b3-button b3-button--text" id="syfe-docpoints-copy">复制要点</button>
                <button class="b3-button b3-button--text" id="syfe-docpoints-insert">插入摘要</button>
                <button class="b3-button b3-button--text" id="syfe-docpoints-refresh">重新扫描</button>
                <span class="syfe-orphan__status" id="syfe-docpoints-status"></span>
            </div>
            <div class="syfe-docpoints__list" id="syfe-docpoints-list"></div>
        </div>`,
        width: "760px",
        height: "640px",
    });
    const filtersEl = dialog.element.querySelector("#syfe-docpoints-filters") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-docpoints-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-docpoints-status") as HTMLElement;

    for (const kind of DEFAULT_KINDS) {
        const label = document.createElement("label");
        label.className = "syfe-docpoints__chk";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = true;
        input.dataset.kind = kind;
        input.addEventListener("change", () => {
            if (input.checked) kinds.add(kind);
            else kinds.delete(kind);
            render();
        });
        const span = document.createElement("span");
        span.textContent = DOC_HIGHLIGHT_LABELS[kind];
        label.append(input, span);
        filtersEl.appendChild(label);
    }

    const visible = () => items.filter(it => kinds.has(it.kind));

    const render = () => {
        const list = visible();
        statusEl.textContent = `共 ${items.length} 个要点，当前显示 ${list.length} 个`;
        listEl.innerHTML = "";
        if (!list.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">当前筛选下没有要点</div>`;
            return;
        }
        for (const item of list) {
            const row = document.createElement("button");
            row.className = "syfe-docpoints__item";
            row.title = `第 ${item.line} 行`;
            row.innerHTML = `<span class="syfe-docpoints__kind syfe-docpoints__kind--${item.kind}">${escapeHTML(DOC_HIGHLIGHT_LABELS[item.kind])}</span>
                <span class="syfe-docpoints__label">${escapeHTML(item.label)}</span>
                <span class="syfe-docpoints__line">${item.line}</span>`;
            row.addEventListener("click", () => {
                if (!revealVisibleMarkdownLine(plugin, item.line)) {
                    showMessage("当前页签不支持跳行，请切换到源码模式", 3000, "info");
                }
            });
            listEl.appendChild(row);
        }
    };

    (dialog.element.querySelector("#syfe-docpoints-refresh") as HTMLButtonElement).addEventListener("click", () => {
        const latest = getVisibleMarkdownContent(plugin);
        if (!latest) {
            statusEl.textContent = "当前没有可见 Markdown 页签";
            return;
        }
        items = extractDocHighlights(latest.text);
        render();
    });
    (dialog.element.querySelector("#syfe-docpoints-copy") as HTMLButtonElement).addEventListener("click", async () => {
        const list = visible();
        const md = list.map(it => `- [${DOC_HIGHLIGHT_LABELS[it.kind]}] ${it.label}（L${it.line}）`).join("\n");
        if (!md) {
            showMessage("没有可复制的要点", 2500, "info");
            return;
        }
        await copyText(md);
        showMessage(`已复制 ${list.length} 个要点`, 2000, "info");
    });
    (dialog.element.querySelector("#syfe-docpoints-insert") as HTMLButtonElement).addEventListener("click", async () => {
        const list = visible();
        if (!list.length) {
            showMessage("当前筛选下没有可插入的要点", 2500, "info");
            return;
        }
        const md = list.map(it => `- [${DOC_HIGHLIGHT_LABELS[it.kind]}] ${it.label}（第 ${it.line} 行）`).join("\n");
        const outcome = await runDocAssistInsertCallout(plugin, "文档要点", md);
        showMessage(outcome.message, 3000, outcome.ok ? "info" : "error");
    });
    render();
}
