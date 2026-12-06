// 失效双链：扫描 Markdown 里无法在文件名索引中解析的 [[wikilink]]。
// 这是 Obsidian vault-lint 里最常用的一项检查；只读扫描，不改文档。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {findBrokenWikilinks, type BrokenWikilink} from "../utils/backlink";
import {openFileTab} from "../tabs/editor-tab";
import {basename} from "../utils/path";

export function openBrokenLinksDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "失效双链",
        content: `<div class="b3-dialog__content syfe-broken">
            <div class="syfe-broken__hint">检查 Markdown 里的裸名 [[链接]] 是否能解析到真实文件；带路径的链接不在此检查（避免跨挂载根误报）。</div>
            <div class="syfe-broken__actions">
                <button class="b3-button b3-button--text" id="syfe-broken-scan">重新扫描</button>
                <span class="syfe-broken__status" id="syfe-broken-status"></span>
            </div>
            <div class="syfe-broken__list" id="syfe-broken-list"></div>
        </div>`,
        width: "760px",
        height: "560px",
    });
    const listEl = dialog.element.querySelector("#syfe-broken-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-broken-status") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-broken-scan") as HTMLButtonElement;

    const render = (items: BrokenWikilink[]) => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-broken__empty">没有失效的裸名双链</div>`;
            return;
        }
        for (const item of items) {
            const row = document.createElement("div");
            row.className = "syfe-broken__item";
            const main = document.createElement("div");
            main.className = "syfe-broken__main";
            const link = document.createElement("div");
            link.className = "syfe-broken__link";
            link.textContent = `[[${item.link}]]`;
            const meta = document.createElement("div");
            meta.className = "syfe-broken__meta";
            meta.textContent = `${basename(item.sourcePath)}:${item.lineNo}  ${item.line}`;
            main.append(link, meta);
            const open = document.createElement("button");
            open.className = "b3-button b3-button--text";
            open.textContent = "打开来源";
            open.addEventListener("click", () => {
                openFileTab(plugin as any, item.sourcePath);
                dialog.destroy();
            });
            row.append(main, open);
            listEl.appendChild(row);
        }
    };
    const scan = async () => {
        scanBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-broken__empty">正在扫描挂载根…</div>`;
        try {
            const items = await findBrokenWikilinks();
            statusEl.textContent = `共 ${items.length} 条失效双链`;
            render(items);
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = "";
            showMessage(statusEl.textContent, 4000, "error");
        } finally {
            scanBtn.disabled = false;
        }
    };
    scanBtn.addEventListener("click", () => void scan());
    void scan();
}
