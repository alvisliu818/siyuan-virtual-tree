// 代码大纲对话框:列出正则提取的符号,点击跳到对应行。
import {Dialog} from "siyuan";
import {parseCodeOutline, type CodeSymbol} from "../utils/code-outline";
import {basename} from "../utils/path";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openCodeOutlineDialog(path: string, text: string, onJump: (line: number) => void): void {
    const symbols = parseCodeOutline(text, path);
    const dialog = new Dialog({
        title: `代码大纲 · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-outline">
            <input class="b3-text-field syfe-outline__filter" id="syfe-outline-filter" placeholder="筛选符号…" spellcheck="false">
            <div class="syfe-outline__list" id="syfe-outline-list"></div>
        </div>`,
        width: "560px",
        height: "620px",
    });
    const listEl = dialog.element.querySelector("#syfe-outline-list") as HTMLElement;
    const filterEl = dialog.element.querySelector("#syfe-outline-filter") as HTMLInputElement;

    const render = (items: CodeSymbol[]) => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">没有识别到符号（或当前语言暂不支持）</div>`;
            return;
        }
        for (const sym of items) {
            const row = document.createElement("button");
            row.className = "syfe-outline__item";
            row.title = `第 ${sym.line} 行`;
            row.innerHTML = `<span class="syfe-outline__kind">${escapeHTML(sym.kind)}</span>
                <span class="syfe-outline__name">${escapeHTML(sym.name)}</span>
                <span class="syfe-outline__line">${sym.line}</span>`;
            row.addEventListener("click", () => {
                dialog.destroy();
                onJump(sym.line);
            });
            listEl.appendChild(row);
        }
    };

    const applyFilter = () => {
        const q = filterEl.value.trim().toLowerCase();
        render(q ? symbols.filter(s => s.name.toLowerCase().includes(q) || s.kind.toLowerCase().includes(q)) : symbols);
    };
    filterEl.addEventListener("input", applyFilter);
    render(symbols);
    filterEl.focus();
}
