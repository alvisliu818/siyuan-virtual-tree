// 导入附件并生成元数据笔记(attachment-manager importModal 的思源版)。
// 单个文件上传到当前附件保存目录,再复用 sidecar 生成同名 .md 笔记。
import {Dialog, showMessage} from "siyuan";
import {uploadAsset} from "../api/file";
import {formatFileSize} from "../constants";
import {isAttachmentFile, createAttachmentSidecar} from "../extensions/attachment-sidecar";

const ACCEPT = [
    "image/*", ".pdf", ".epub", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt",
    ".zip", ".gz", ".tar", ".rar", ".7z", ".mp3", ".wav", ".m4a", ".flac", ".ogg",
    ".mp4", ".webm", ".mov", ".avi", ".mkv", ".drawio", ".excalidraw", ".canvas",
].join(",");

function splitTags(value: string): string[] {
    return value.split(/[,，]+/).map(s => s.trim()).filter(Boolean);
}

export function openAttachmentImportDialog(plugin: any): void {
    let selected: File | null = null;
    let previewUrl = "";
    const dialog = new Dialog({
        title: "导入附件并生成元数据笔记",
        content: `<div class="b3-dialog__content syfe-import">
            <div class="syfe-import__drop" id="syfe-import-drop" tabindex="0">
                <input type="file" id="syfe-import-file" accept="${ACCEPT}" hidden>
                <div class="syfe-import__hint">点击选择，或把文件拖到这里</div>
                <div class="syfe-import__name" id="syfe-import-name">尚未选择文件</div>
                <div class="syfe-import__meta" id="syfe-import-meta">图片 / PDF / Office / 音视频 / 压缩包 / 图表</div>
                <img class="syfe-import__preview" id="syfe-import-preview" alt="" hidden>
            </div>
            <div class="syfe-import__grid">
                <label>标签<input class="b3-text-field" id="syfe-import-tags" placeholder="reading, quote"></label>
                <label>来源<input class="b3-text-field" id="syfe-import-source" placeholder="https://example.com"></label>
            </div>
            <label class="syfe-import__desc">描述<textarea class="b3-text-field" id="syfe-import-desc" rows="3" placeholder="可留空"></textarea></label>
            <label class="syfe-import__check"><input type="checkbox" id="syfe-import-exif" checked> 图片写入尺寸与 EXIF（有则写入）</label>
            <div class="syfe-orphan__status" id="syfe-import-status">上传到当前附件保存目录；生成后打开侧车笔记，原文件不改动。</div>
            <div class="syfe-import__actions">
                <button class="b3-button b3-button--cancel" id="syfe-import-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-import-start" disabled>导入并生成笔记</button>
            </div>
        </div>`,
        width: "620px",
        height: "560px",
        destroyCallback: () => {
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            previewUrl = "";
        },
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const drop = q("#syfe-import-drop");
    const input = q("#syfe-import-file") as HTMLInputElement;
    const nameEl = q("#syfe-import-name");
    const metaEl = q("#syfe-import-meta");
    const preview = q("#syfe-import-preview") as HTMLImageElement;
    const statusEl = q("#syfe-import-status");
    const startBtn = q("#syfe-import-start") as HTMLButtonElement;

    const choose = (file: File | null) => {
        selected = file;
        if (previewUrl) {
            URL.revokeObjectURL(previewUrl);
            previewUrl = "";
        }
        preview.hidden = true;
        preview.removeAttribute("src");
        if (!file) {
            nameEl.textContent = "尚未选择文件";
            metaEl.textContent = "图片 / PDF / Office / 音视频 / 压缩包 / 图表";
            startBtn.disabled = true;
            return;
        }
        nameEl.textContent = file.name;
        metaEl.textContent = `${formatFileSize(file.size)} · ${file.type || "未知类型"}`;
        startBtn.disabled = false;
        if (file.type.startsWith("image/")) {
            previewUrl = URL.createObjectURL(file);
            preview.src = previewUrl;
            preview.hidden = false;
        }
        if (!isAttachmentFile(file.name)) {
            metaEl.textContent += " · 该扩展名不能生成元数据笔记";
            startBtn.disabled = true;
        }
        statusEl.textContent = "文件已选择，点击「导入并生成笔记」开始上传。";
    };

    drop.addEventListener("click", () => input.click());
    input.addEventListener("click", (e) => e.stopPropagation());
    drop.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            input.click();
        }
    });
    input.addEventListener("change", () => choose(input.files?.[0] || null));
    for (const ev of ["dragenter", "dragover"]) {
        drop.addEventListener(ev, (e) => {
            e.preventDefault();
            drop.classList.add("is-drag");
        });
    }
    for (const ev of ["dragleave", "drop"]) {
        drop.addEventListener(ev, (e) => {
            e.preventDefault();
            drop.classList.remove("is-drag");
        });
    }
    drop.addEventListener("drop", (e) => {
        const file = (e as DragEvent).dataTransfer?.files?.[0] || null;
        choose(file);
    });
    q("#syfe-import-cancel").addEventListener("click", () => dialog.destroy());

    startBtn.addEventListener("click", async () => {
        if (!selected) return;
        const file = selected;
        startBtn.disabled = true;
        statusEl.textContent = "正在上传…";
        try {
            const rel = await uploadAsset(file.name, await file.arrayBuffer());
            const relPath = String(rel || "").replace(/^\/+/, "");
            // /api/asset/upload 返回的是相对 data 的路径(assets/x.png);
            // 文件 API 需要工作空间根路径,拼成 /data/assets/x.png。
            const assetPath = relPath.startsWith("data/") ? `/${relPath}` : `/data/${relPath}`;
            statusEl.textContent = `已上传到 ${assetPath}，正在生成元数据笔记…`;
            const tags = splitTags((q("#syfe-import-tags") as HTMLInputElement)?.value || "");
            const source = (q("#syfe-import-source") as HTMLInputElement)?.value || "";
            const description = (q("#syfe-import-desc") as HTMLTextAreaElement)?.value || "";
            const includeExif = (q("#syfe-import-exif") as HTMLInputElement)?.checked !== false;
            const sidecar = await createAttachmentSidecar(plugin, assetPath, {tags, source, description, includeExif});
            if (!sidecar) throw new Error("元数据笔记创建失败");
            showMessage("导入完成", 2500, "info");
            dialog.destroy();
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            statusEl.textContent = `导入失败：${msg}`;
            showMessage(statusEl.textContent, 5000, "error");
            startBtn.disabled = false;
        }
    });
}
