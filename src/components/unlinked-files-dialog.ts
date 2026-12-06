// 未链接文件：扫描挂载根下没有被任何 Markdown 链接/wikilink 引用到的文件。
// 行为对齐 Obsidian find-unlinked-files 的核心用途，结果可直接点开。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {findUnlinkedFiles, type UnlinkedFile} from "../utils/backlink";
import {openFileTab} from "../tabs/editor-tab";

export function openUnlinkedFilesDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "未链接文件",
        content: `<div class="b3-dialog__content syfe-orphan">
            <div class="syfe-orphan__hint">扫描挂载根下的 Markdown，列出没有被其他文件用 wikilink/相对链接引用过的文件。扫描上限 5000 个文件；可在设置里调整反向链接扫描范围。</div>
            <div class="syfe-orphan__actions">
                <button class="b3-button b3-button--text" id="syfe-orphan-scan">重新扫描</button>
                <span class="syfe-orphan__status" id="syfe-orphan-status"></span>
            </div>
            <div class="syfe-orphan__list" id="syfe-orphan-list"></div>
        </div>`,
        width: "720px",
        height: "560px",
    });
    const listEl = dialog.element.querySelector("#syfe-orphan-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-orphan-status") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-orphan-scan") as HTMLButtonElement;

    const render = (items: UnlinkedFile[]) => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">没有未链接文件（或挂载根为空）</div>`;
            return;
        }
        for (const item of items) {
            const row = document.createElement("div");
            row.className = "syfe-orphan__item";
            row.title = item.path;
            const name = document.createElement("span");
            name.className = "syfe-orphan__name";
            name.textContent = item.name;
            const path = document.createElement("span");
            path.className = "syfe-orphan__path";
            path.textContent = item.path;
            const open = document.createElement("button");
            open.className = "b3-button b3-button--text";
            open.textContent = "打开";
            open.addEventListener("click", () => {
                openFileTab(plugin as any, item.path);
                dialog.destroy();
            });
            row.append(name, path, open);
            listEl.appendChild(row);
        }
    };
    const scan = async () => {
        scanBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-orphan__empty">正在扫描挂载根…</div>`;
        try {
            const items = await findUnlinkedFiles();
            statusEl.textContent = `共 ${items.length} 个未链接文件`;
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
