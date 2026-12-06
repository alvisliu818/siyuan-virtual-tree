// 全库代码符号搜索对话框。
import {Dialog, showMessage} from "siyuan";
import {basename} from "../utils/path";
import {filterCodeSymbols, scanCodeSymbols, type CodeSymbolRef} from "../utils/code-symbols";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export async function openCodeSymbolSearchDialog(plugin: any): Promise<void> {
    let items: CodeSymbolRef[] = [];
    let scanned = false;
    const dialog = new Dialog({
        title: "代码符号搜索",
        content: `<div class="b3-dialog__content syfe-symbols">
            <div class="syfe-symbols__bar">
                <input class="b3-text-field syfe-symbols__query" id="syfe-symbols-query" placeholder="输入函数/类/方法名…" spellcheck="false">
                <button class="b3-button b3-button--outline" id="syfe-symbols-rescan">重新扫描</button>
            </div>
            <div class="syfe-symbols__status syfe-orphan__status" id="syfe-symbols-status">准备扫描…</div>
            <div class="syfe-symbols__list" id="syfe-symbols-list"></div>
        </div>`,
        width: "780px",
        height: "680px",
    });
    const queryEl = dialog.element.querySelector("#syfe-symbols-query") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-symbols-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-symbols-status") as HTMLElement;
    const rescanEl = dialog.element.querySelector("#syfe-symbols-rescan") as HTMLButtonElement;

    const render = () => {
        const rows = filterCodeSymbols(items, queryEl.value, 300);
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">${scanned ? "没有匹配的符号" : "正在扫描源码文件…"}</div>`;
            return;
        }
        listEl.innerHTML = rows.map((r, idx) => `<button class="syfe-symbols__item" data-idx="${idx}">
            <span class="syfe-symbols__kind">${escapeHTML(r.kind)}</span>
            <span class="syfe-symbols__name">${escapeHTML(r.name)}</span>
            <span class="syfe-symbols__file">${escapeHTML(basename(r.path))}:${r.line}</span>
            <span class="syfe-symbols__path">${escapeHTML(r.path)}</span>
        </button>`).join("");
        // 用当前筛选结果映射,避免 query 变化后 idx 指向旧数组
        (listEl as any)._rows = rows;
    };

    const scan = async (force: boolean) => {
        rescanEl.disabled = true;
        statusEl.textContent = force ? "正在重新扫描全库源码…" : "正在扫描全库源码…";
        try {
            const res = await scanCodeSymbols(force);
            items = res.items;
            scanned = true;
            statusEl.textContent = `扫描 ${res.files} 个源码文件，${items.length} 个符号${res.truncated ? "（达到扫描上限，部分文件未纳入）" : ""}`;
            render();
        } catch (e) {
            statusEl.textContent = `扫描失败：${e instanceof Error ? e.message : String(e)}`;
        } finally {
            rescanEl.disabled = false;
        }
    };

    queryEl.addEventListener("input", render);
    rescanEl.addEventListener("click", () => void scan(true));
    listEl.addEventListener("click", (ev) => {
        const el = (ev.target as HTMLElement).closest(".syfe-symbols__item") as HTMLElement | null;
        if (!el) return;
        const rows = ((listEl as any)._rows || []) as CodeSymbolRef[];
        const item = rows[Number(el.dataset.idx)];
        if (!item) return;
        dialog.destroy();
        try {
            plugin.openFileAtLine(item.path, item.line);
        } catch (e) {
            showMessage(`打开失败：${e instanceof Error ? e.message : e}`, 4000, "error");
        }
    });

    render();
    void scan(false);
    queryEl.focus();
}
