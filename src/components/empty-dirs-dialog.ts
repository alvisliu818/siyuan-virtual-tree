// 空文件夹清理:扫描挂载根下没有文件的目录,可定位或移到回收站。
// 只读扫描;删除走统一 deleteToTrash,和文件树删除同一套回收站/网盘规则。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {findEmptyDirs, emptyDirName, type EmptyDir} from "../utils/maintenance";
import {deleteToTrash} from "../utils/trash";
import {revealInFileTree, notifyFilesChanged} from "../components/file-tree";

export function openEmptyDirsDialog(_plugin: Plugin): void {
    const dialog = new Dialog({
        title: "空文件夹",
        content: `<div class="b3-dialog__content syfe-orphan">
            <div class="syfe-orphan__hint">扫描挂载根下没有任何文件、且所有子目录也为空的文件夹。父目录为空时只列父目录；删除统一进入回收站(网盘/Git 按各自规则)，不会直接永久删除。</div>
            <div class="syfe-orphan__actions">
                <button class="b3-button b3-button--text" id="syfe-empty-scan">重新扫描</button>
                <span class="syfe-orphan__status" id="syfe-empty-status"></span>
            </div>
            <div class="syfe-orphan__list" id="syfe-empty-list"></div>
        </div>`,
        width: "760px",
        height: "560px",
    });
    const listEl = dialog.element.querySelector("#syfe-empty-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-empty-status") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-empty-scan") as HTMLButtonElement;

    const render = (items: EmptyDir[]) => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">没有空文件夹（或挂载根为空）</div>`;
            return;
        }
        for (const item of items) {
            const row = document.createElement("div");
            row.className = "syfe-orphan__item";
            row.title = item.path;
            const name = document.createElement("span");
            name.className = "syfe-orphan__name";
            name.textContent = emptyDirName(item.path);
            const path = document.createElement("span");
            path.className = "syfe-orphan__path";
            path.textContent = item.path;
            const locate = document.createElement("button");
            locate.className = "b3-button b3-button--text";
            locate.textContent = "定位";
            locate.addEventListener("click", () => {
                void revealInFileTree(item.path);
                dialog.destroy();
            });
            const del = document.createElement("button");
            del.className = "b3-button b3-button--text";
            del.textContent = "移到回收站";
            del.addEventListener("click", async () => {
                const ok = await new Promise<boolean>(resolve => {
                    confirm("移到回收站", `确定把空文件夹「${emptyDirName(item.path)}」移到回收站吗？`, () => resolve(true), () => resolve(false));
                });
                if (!ok) return;
                del.disabled = true;
                try {
                    const r = await deleteToTrash(item.path, true);
                    row.remove();
                    notifyFilesChanged();
                    statusEl.textContent = `共 ${listEl.querySelectorAll(".syfe-orphan__item").length} 个空文件夹`;
                    showMessage(r.note || "已移到回收站", 2500, "info");
                    if (!listEl.querySelector(".syfe-orphan__item")) {
                        listEl.innerHTML = `<div class="syfe-orphan__empty">没有空文件夹（或挂载根为空）</div>`;
                    }
                } catch (e) {
                    del.disabled = false;
                    showMessage(`删除失败：${(e as Error)?.message || e}`, 5000, "error");
                }
            });
            row.append(name, path, locate, del);
            listEl.appendChild(row);
        }
    };

    const scan = async () => {
        scanBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-orphan__empty">正在扫描挂载根…</div>`;
        try {
            const result = await findEmptyDirs();
            statusEl.textContent = result.truncated
                ? `共 ${result.items.length} 个空文件夹（已达扫描上限，结果可能不完整）`
                : `共 ${result.items.length} 个空文件夹`;
            render(result.items);
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = "";
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            scanBtn.disabled = false;
        }
    };
    scanBtn.addEventListener("click", () => void scan());
    void scan();
}
