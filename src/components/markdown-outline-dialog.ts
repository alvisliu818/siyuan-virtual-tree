// Markdown 标题大纲对话框：列出当前 CM6 文档标题，支持筛选、键盘导航和跳转。
import {Dialog} from "siyuan";
import type {EditorView} from "@codemirror/view";
import {parseMarkdownHeadings, type MarkdownHeading} from "../utils/markdown-outline";

function escapeHTML(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openMarkdownOutlineDialog(view: EditorView): void {
    const headings = parseMarkdownHeadings(view.state.doc.toString());
    const dialog = new Dialog({
        title: "文档大纲",
        width: "520px",
        height: "70vh",
        content: `<div class="syfe-md-outline">
            <input class="b3-text-field syfe-md-outline__input" type="text"
                placeholder="筛选标题…" autocomplete="off" spellcheck="false">
            <div class="syfe-md-outline__meta">${headings.length} 个标题</div>
            <div class="syfe-md-outline__list" role="listbox"></div>
        </div>`,
    });
    const input = dialog.element.querySelector<HTMLInputElement>(".syfe-md-outline__input")!;
    const meta = dialog.element.querySelector<HTMLElement>(".syfe-md-outline__meta")!;
    const list = dialog.element.querySelector<HTMLElement>(".syfe-md-outline__list")!;
    let filtered: MarkdownHeading[] = headings;
    let active = 0;

    const setActive = (next: number) => {
        if (!filtered.length) return;
        active = (next + filtered.length) % filtered.length;
        list.querySelectorAll<HTMLElement>(".syfe-md-outline__item").forEach((el, i) => {
            el.classList.toggle("is-active", i === active);
            if (i === active) el.scrollIntoView({block: "nearest"});
        });
    };

    const jump = (index: number) => {
        const heading = filtered[index];
        if (!heading) return;
        const lineNo = Math.min(Math.max(1, heading.line), view.state.doc.lines);
        const line = view.state.doc.line(lineNo);
        dialog.destroy();
        view.dispatch({
            selection: {anchor: line.from},
            scrollIntoView: true,
        });
        view.focus();
    };

    const render = () => {
        const query = input.value.trim().toLowerCase();
        filtered = query
            ? headings.filter((h) => h.text.toLowerCase().includes(query))
            : headings;
        active = 0;
        meta.textContent = query
            ? `${filtered.length} / ${headings.length} 个标题`
            : `${headings.length} 个标题`;
        if (!filtered.length) {
            list.innerHTML = `<div class="syfe-md-outline__empty">${headings.length ? "没有匹配的标题" : "当前文档没有标题"}</div>`;
            return;
        }
        list.innerHTML = filtered.map((h, i) => `<div class="syfe-md-outline__item${i === 0 ? " is-active" : ""}"
            data-index="${i}" role="option" style="padding-left:${8 + (h.level - 1) * 14}px">
            <span class="syfe-md-outline__level">H${h.level}</span>
            <span class="syfe-md-outline__text">${escapeHTML(h.text)}</span>
        </div>`).join("");
    };

    input.addEventListener("input", render);
    input.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive(active + 1);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive(active - 1);
        } else if (e.key === "Enter") {
            e.preventDefault();
            jump(active);
        } else if (e.key === "Escape") {
            e.preventDefault();
            dialog.destroy();
        }
    });
    list.addEventListener("mousemove", (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>(".syfe-md-outline__item");
        if (!item) return;
        const index = Number(item.dataset.index);
        if (Number.isFinite(index)) setActive(index);
    });
    list.addEventListener("click", (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>(".syfe-md-outline__item");
        if (!item) return;
        const index = Number(item.dataset.index);
        if (Number.isFinite(index)) jump(index);
    });

    render();
    input.focus();
    input.select();
}
