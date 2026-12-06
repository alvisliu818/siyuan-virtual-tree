// 重复附件对话框(attachment-manager duplicate 检查)。
import {Dialog, showMessage} from "siyuan";
import {duplicateGroupTitle, scanDuplicateAttachments, type DuplicateScanResult} from "../utils/attachment-duplicates";

function formatSize(bytes: number): string {
    if (!bytes) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function openDuplicateAttachmentsDialog(plugin: any): void {
    const dialog = new Dialog({
        title: "重复附件",
        content: `<div class="b3-dialog__content syfe-orphan">
            <div class="syfe-orphan__hint">扫描 <code>/data/assets</code> 与当前「附件保存目录」，按 SHA-256 找出字节完全相同的附件；只读扫描，不会删除。最多 800 个文件、单文件 15MB，目录深度 2 层。</div>
            <div class="syfe-orphan__actions">
                <button class="b3-button b3-button--text" id="syfe-dup-scan">重新扫描</button>
                <span class="syfe-orphan__status" id="syfe-dup-status"></span>
            </div>
            <div class="syfe-orphan__list" id="syfe-dup-list"></div>
        </div>`,
        width: "760px",
        height: "580px",
    });
    const listEl = dialog.element.querySelector("#syfe-dup-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-dup-status") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-dup-scan") as HTMLButtonElement;

    const render = (result: DuplicateScanResult) => {
        listEl.innerHTML = "";
        const extra = [
            result.truncated ? "已达到 800 个文件上限，结果可能不完整" : "",
            result.skippedLarge ? `${result.skippedLarge} 个超过 15MB 的文件已跳过` : "",
        ].filter(Boolean).join("；");
        statusEl.textContent = `扫描 ${result.scanned} 个附件，发现 ${result.groups.length} 组重复${extra ? `（${extra}）` : ""}`;
        if (!result.groups.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">没有发现字节完全相同的附件</div>`;
            return;
        }
        for (const group of result.groups) {
            const card = document.createElement("div");
            card.className = "syfe-dup__group";
            const head = document.createElement("div");
            head.className = "syfe-dup__head";
            const title = document.createElement("span");
            title.className = "syfe-dup__title";
            title.textContent = duplicateGroupTitle(group);
            const badge = document.createElement("span");
            badge.className = "syfe-orphan__badge";
            badge.textContent = `${group.files.length} 个 · 每个 ${formatSize(group.size)} · 可省 ${formatSize((group.files.length - 1) * group.size)}`;
            const open = document.createElement("button");
            open.className = "b3-button b3-button--text";
            open.textContent = "打开第一个";
            open.addEventListener("click", () => {
                plugin?.openFile?.(group.files[0]);
                dialog.destroy();
            });
            head.append(title, badge, open);
            const paths = document.createElement("div");
            paths.className = "syfe-dup__paths";
            for (const path of group.files) {
                const line = document.createElement("div");
                line.className = "syfe-dup__path";
                line.textContent = path;
                line.title = path;
                paths.appendChild(line);
            }
            card.append(head, paths);
            listEl.appendChild(card);
        }
    };

    const scan = async () => {
        scanBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-orphan__empty">正在读取并计算 SHA-256…</div>`;
        try {
            render(await scanDuplicateAttachments());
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
