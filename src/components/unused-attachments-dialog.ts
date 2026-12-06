// 未引用附件:扫描挂载根下没有被 Markdown 引用过的图片/PDF/Office/音视频。
// 行为对齐 Obsidian attachment-manager 的「未链接二进制」检查;只读扫描,不删除。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {findUnusedAttachments, type UnusedAttachment} from "../utils/backlink";
import {openFileTab} from "../tabs/editor-tab";

function formatSize(bytes: number): string {
    if (!bytes) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function openUnusedAttachmentsDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "未引用附件",
        content: `<div class="b3-dialog__content syfe-orphan">
            <div class="syfe-orphan__hint">扫描挂载根下的图片、PDF、Office、音视频等附件，列出没有被任何 Markdown 引用过的文件。按体积从大到小排序；只读扫描，不会删除。</div>
            <div class="syfe-orphan__actions">
                <button class="b3-button b3-button--text" id="syfe-unused-scan">重新扫描</button>
                <span class="syfe-orphan__status" id="syfe-unused-status"></span>
            </div>
            <div class="syfe-orphan__list" id="syfe-unused-list"></div>
        </div>`,
        width: "760px",
        height: "580px",
    });
    const listEl = dialog.element.querySelector("#syfe-unused-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-unused-status") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-unused-scan") as HTMLButtonElement;

    const render = (items: UnusedAttachment[]) => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">没有未引用附件（或挂载根为空）</div>`;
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
            const size = document.createElement("span");
            size.className = "syfe-orphan__badge";
            size.textContent = item.size > 0 ? formatSize(item.size) : "—";
            const open = document.createElement("button");
            open.className = "b3-button b3-button--text";
            open.textContent = "打开";
            open.addEventListener("click", () => {
                openFileTab(plugin as any, item.path);
                dialog.destroy();
            });
            row.append(name, path, size, open);
            listEl.appendChild(row);
        }
    };
    const scan = async () => {
        scanBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-orphan__empty">正在扫描挂载根…</div>`;
        try {
            const items = await findUnusedAttachments();
            const total = items.reduce((sum, it) => sum + it.size, 0);
            statusEl.textContent = `共 ${items.length} 个未引用附件，合计 ${formatSize(total)}`;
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
