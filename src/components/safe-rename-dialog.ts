// 安全重命名对话框:重命名 Markdown 文件前先扫描引用,预览后一起更新。
// 与直接重命名分开:只有用户点「重命名并更新」才写盘,避免普通改名悄悄批量改文件。
import {Dialog, showMessage} from "siyuan";
import {basename, dirname, joinPath} from "../utils/path";
import {renameFile} from "../api/file";
import {collectLinkRewritesBatch, applyLinkRewrites, type RewriteSource} from "../utils/link-rewrite";
import {planAttachmentTravel, applyAttachmentTravelMoves, rollbackAttachmentTravelMoves, type AttachmentTravelMove} from "../utils/delete-cleanup";
import {isRenameDeletePathIgnored} from "../utils/config";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string));
}

export function openSafeRenameDialog(path: string, onDone?: (newPath: string) => void | Promise<void>): void {
    const oldName = basename(path);
    const oldExt = /\.(md|markdown)$/i.exec(oldName)?.[0] || ".md";
    const dialog = new Dialog({
        title: "重命名并更新引用",
        content: `<div class="b3-dialog__content syfe-saferename">
            <div class="syfe-saferename__row">
                <span class="syfe-saferename__label">新文件名</span>
                <input class="b3-text-field fn__block" id="syfe-saferename-name" value="${escapeHTML(oldName)}" />
            </div>
            <div class="syfe-saferename__hint">扫描其他 Markdown 中指向此文件的 wikilink、相对链接和 HTML 属性;只预览,不写盘。确认后会先重命名,再逐文件改写引用。</div>
            <div class="syfe-saferename__actions">
                <button class="b3-button b3-button--outline" id="syfe-saferename-scan">扫描引用</button>
                <button class="b3-button" id="syfe-saferename-apply" disabled>重命名并更新</button>
                <span class="syfe-saferename__status" id="syfe-saferename-status"></span>
            </div>
            <div class="syfe-saferename__list" id="syfe-saferename-list"></div>
        </div>`,
        width: "760px",
        height: "600px",
    });
    const input = dialog.element.querySelector("#syfe-saferename-name") as HTMLInputElement;
    const scanBtn = dialog.element.querySelector("#syfe-saferename-scan") as HTMLButtonElement;
    const applyBtn = dialog.element.querySelector("#syfe-saferename-apply") as HTMLButtonElement;
    const statusEl = dialog.element.querySelector("#syfe-saferename-status") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-saferename-list") as HTMLElement;

    let sources: RewriteSource[] = [];
    let newPath = "";

    const normalizeName = (raw: string): string => {
        let name = raw.trim();
        if (!name) return "";
        if (!/\.[a-z0-9]+$/i.test(name)) name += oldExt;
        return name;
    };

    const render = () => {
        listEl.innerHTML = "";
        if (!sources.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">没有找到指向此文件的链接;仍可直接重命名。</div>`;
            return;
        }
        const total = sources.reduce((sum, s) => sum + s.count, 0);
        for (const src of sources.slice(0, 80)) {
            const file = document.createElement("div");
            file.className = "syfe-saferename__file";
            const head = document.createElement("div");
            head.className = "syfe-saferename__filehead";
            head.textContent = `${src.path}  ·  ${src.count} 处`;
            file.appendChild(head);
            for (const hit of src.lines.slice(0, 4)) {
                const line = document.createElement("div");
                line.className = "syfe-saferename__line";
                line.innerHTML = `<span class="syfe-saferename__ln">${hit.line}</span><span class="syfe-saferename__before">${escapeHTML(hit.before)}</span><span class="syfe-saferename__arrow">→</span><span class="syfe-saferename__after">${escapeHTML(hit.after)}</span>`;
                file.appendChild(line);
            }
            if (src.lines.length > 4) {
                const more = document.createElement("div");
                more.className = "syfe-saferename__more";
                more.textContent = `还有 ${src.lines.length - 4} 处未展开`;
                file.appendChild(more);
            }
            listEl.appendChild(file);
        }
        if (sources.length > 80) {
            const more = document.createElement("div");
            more.className = "syfe-saferename__more";
            more.textContent = `还有 ${sources.length - 80} 个文件未展开`;
            listEl.appendChild(more);
        }
        statusEl.textContent = `将修改 ${sources.length} 个文件、${total} 处引用`;
    };

    const scan = async () => {
        const name = normalizeName(input.value);
        if (!name || name === oldName) {
            showMessage("请输入不同的新文件名", 2500, "info");
            return;
        }
        newPath = joinPath(dirname(path), name);
        if (isRenameDeletePathIgnored(path) || isRenameDeletePathIgnored(newPath)) {
            sources = [];
            listEl.innerHTML = `<div class="syfe-orphan__empty">该路径在「重命名/删除处理器」范围外：只重命名，不扫描也不改写引用。</div>`;
            statusEl.textContent = "范围外：仅重命名，不更新引用";
            applyBtn.disabled = false;
            return;
        }
        scanBtn.disabled = true;
        applyBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-orphan__empty">正在扫描挂载根下的 Markdown…</div>`;
        try {
            const travel = await planAttachmentTravel([{oldPath: path, newPath}]);
            sources = await collectLinkRewritesBatch([{oldPath: path, newPath}, ...travel.moves]);
            render();
            if (travel.moves.length) {
                statusEl.textContent = `${statusEl.textContent}；另有 ${travel.moves.length} 个独占附件随笔记移动`;
            }
            applyBtn.disabled = false;
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = "";
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            scanBtn.disabled = false;
        }
    };

    const apply = async () => {
        if (!newPath) {
            await scan();
            if (!newPath) return;
        }
        if (normalizeName(input.value) !== basename(newPath)) {
            showMessage("文件名已改动,请先重新扫描", 3000, "info");
            return;
        }
        applyBtn.disabled = true;
        scanBtn.disabled = true;
        statusEl.textContent = "正在重命名…";
        let movedAttachments: AttachmentTravelMove[] = [];
        let renamed = false;
        try {
            const ignored = isRenameDeletePathIgnored(path) || isRenameDeletePathIgnored(newPath);
            if (ignored) {
                await renameFile(path, newPath);
                renamed = true;
                showMessage("已重命名", 2500, "info");
            } else {
                const travel = await planAttachmentTravel([{oldPath: path, newPath}]);
                if (travel.moves.length) {
                    statusEl.textContent = `正在移动 ${travel.moves.length} 个随笔记附件…`;
                    const moved = await applyAttachmentTravelMoves(travel.moves);
                    movedAttachments = moved.moved;
                    if (moved.errors.length) console.warn("[siyuan-file-editor] 部分附件随笔记移动失败:", moved.errors);
                }
                // 附件先搬走，再按「笔记新路径 + 已成功搬走的附件路径」在移动前重扫一次引用,
                // 这样预览/改动同时覆盖笔记与附件的新位置。
                const freshSources = await collectLinkRewritesBatch([{oldPath: path, newPath}, ...movedAttachments]);
                sources = freshSources;
                statusEl.textContent = "正在重命名…";
                await renameFile(path, newPath);
                renamed = true;
                statusEl.textContent = "正在更新引用…";
                const result = await applyLinkRewrites(freshSources);
                if (result.errors.length) {
                    showMessage(`重命名完成,但有 ${result.errors.length} 个文件更新失败`, 6000, "error");
                    console.warn("[siyuan-file-editor] 安全重命名部分失败:", result.errors);
                } else {
                    const movedNote = movedAttachments.length ? `，${movedAttachments.length} 个附件随笔记移动` : "";
                    showMessage(`已重命名,更新 ${result.files} 个文件、${result.links} 处引用${movedNote}`, 3000, "info");
                }
            }
            dialog.destroy();
            try {
                await onDone?.(newPath);
            } catch {
                // 刷新失败不影响重命名结果
            }
        } catch (e) {
            if (!renamed && movedAttachments.length) await rollbackAttachmentTravelMoves(movedAttachments);
            statusEl.textContent = `重命名失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
            applyBtn.disabled = false;
            scanBtn.disabled = false;
        }
    };

    scanBtn.addEventListener("click", () => void scan());
    applyBtn.addEventListener("click", () => void apply());
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void scan();
    });
}
