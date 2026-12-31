// 导入附件并生成元数据笔记(attachment-manager importModal 的思源版)。
// 支持单个或多个文件:逐个上传到当前附件保存目录,再复用 sidecar 生成同名 .md 笔记。
import {Dialog, showMessage} from "siyuan";
import {uploadAsset} from "../api/file";
import {formatFileSize} from "../constants";
import {isAttachmentFile, createAttachmentSidecar, getAttachmentSidecarSettings, suppressAttachmentSidecarAuto} from "../extensions/attachment-sidecar";

/** 0.6.1028：附件导入弹窗异步阶段。 */
export type AttachmentImportStage = "start" | "progress" | "finish" | "partial" | "complete" | "finally";

/** 0.6.1028：附件导入弹窗上传与生成侧车笔记的生命周期门控计划。 */
export interface AttachmentImportLifecyclePlan {
    proceed: boolean;
    updateUi: boolean;
    notify: boolean;
    openSidecar: boolean;
    closeDialog: boolean;
}

/** 0.6.1028：弹窗销毁或脱离文档后，导入进度、结果提示、侧车打开与自动关闭不再执行。 */
export function attachmentImportLifecyclePlan(alive: boolean, stage: AttachmentImportStage): AttachmentImportLifecyclePlan {
    const live = alive === true;
    const empty: AttachmentImportLifecyclePlan = {proceed: false, updateUi: false, notify: false, openSidecar: false, closeDialog: false};
    if (!live) return empty;
    switch (stage) {
    case "start":
        return {proceed: true, updateUi: true, notify: false, openSidecar: false, closeDialog: false};
    case "progress":
    case "finally":
        return {proceed: false, updateUi: true, notify: false, openSidecar: false, closeDialog: false};
    case "finish":
        return {proceed: false, updateUi: false, notify: false, openSidecar: true, closeDialog: false};
    case "partial":
        return {proceed: false, updateUi: true, notify: true, openSidecar: false, closeDialog: false};
    case "complete":
        return {proceed: false, updateUi: false, notify: true, openSidecar: false, closeDialog: true};
    default:
        return empty;
    }
}

/** 测试用：0.6.1028 附件导入弹窗上传期间销毁后门控（8 项）。 */
export function attachmentImportLifecycle1028ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const startAlive = attachmentImportLifecyclePlan(true, "start");
    const startClosed = attachmentImportLifecyclePlan(false, "start");
    const progressAlive = attachmentImportLifecyclePlan(true, "progress");
    const progressClosed = attachmentImportLifecyclePlan(false, "progress");
    const finishAlive = attachmentImportLifecyclePlan(true, "finish");
    const finishClosed = attachmentImportLifecyclePlan(false, "finish");
    const partialAlive = attachmentImportLifecyclePlan(true, "partial");
    const partialClosed = attachmentImportLifecyclePlan(false, "partial");
    const completeAlive = attachmentImportLifecyclePlan(true, "complete");
    const completeClosed = attachmentImportLifecyclePlan(false, "complete");
    const finallyAlive = attachmentImportLifecyclePlan(true, "finally");
    const finallyClosed = attachmentImportLifecyclePlan(false, "finally");
    const unknown = attachmentImportLifecyclePlan(true, "unknown" as any);
    const checks = [
        {name: "导入启动时弹窗存活允许执行并更新界面", pass: startAlive.proceed === true && startAlive.updateUi === true && startAlive.notify === false && startAlive.openSidecar === false && startAlive.closeDialog === false},
        {name: "导入启动时弹窗已销毁拒绝执行且不更新界面", pass: startClosed.proceed === false && startClosed.updateUi === false && startClosed.notify === false && startClosed.openSidecar === false && startClosed.closeDialog === false},
        {name: "上传进度仅弹窗存活时更新界面，已销毁静默", pass: progressAlive.proceed === false && progressAlive.updateUi === true && progressAlive.notify === false && progressAlive.openSidecar === false && progressAlive.closeDialog === false && progressClosed.updateUi === false && progressClosed.notify === false},
        {name: "上传收尾打开最后侧车笔记仅弹窗存活时执行，已销毁不打开", pass: finishAlive.openSidecar === true && finishAlive.updateUi === false && finishAlive.notify === false && finishAlive.closeDialog === false && finishClosed.openSidecar === false && finishClosed.updateUi === false},
        {name: "部分失败时仅弹窗存活写回失败状态并提示，已销毁静默", pass: partialAlive.updateUi === true && partialAlive.notify === true && partialAlive.openSidecar === false && partialAlive.closeDialog === false && partialClosed.updateUi === false && partialClosed.notify === false && partialClosed.closeDialog === false},
        {name: "全部成功时仅弹窗存活提示并关闭弹窗，已销毁不关闭不提示", pass: completeAlive.notify === true && completeAlive.closeDialog === true && completeAlive.updateUi === false && completeAlive.openSidecar === false && completeClosed.notify === false && completeClosed.closeDialog === false},
        {name: "导入收尾仅弹窗存活时恢复按钮，已销毁不触碰按钮", pass: finallyAlive.updateUi === true && finallyAlive.notify === false && finallyAlive.openSidecar === false && finallyAlive.closeDialog === false && finallyClosed.updateUi === false && finallyClosed.notify === false},
        {name: "未知阶段一律拒绝且不更新界面不提示不打开不关闭", pass: unknown.proceed === false && unknown.updateUi === false && unknown.notify === false && unknown.openSidecar === false && unknown.closeDialog === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

const ACCEPT = [
    "image/*", ".pdf", ".epub", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt",
    ".zip", ".gz", ".tar", ".rar", ".7z", ".mp3", ".wav", ".m4a", ".flac", ".ogg",
    ".mp4", ".webm", ".mov", ".avi", ".mkv", ".drawio", ".excalidraw", ".canvas",
].join(",");

function escapeAttr(value: string): string {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

function splitTags(value: string): string[] {
    return value.split(/[,，]+/).map(s => s.trim()).filter(Boolean);
}

function totalSize(files: File[]): number {
    return files.reduce((n, f) => n + (Number(f.size) || 0), 0);
}

export function openAttachmentImportDialog(plugin: any): void {
    let selected: File[] = [];
    let previewUrl = "";
    const settings = getAttachmentSidecarSettings();
    const initialNoteFolder = settings.importNoteFolder || settings.noteFolder;
    const dialog = new Dialog({
        title: "导入附件并生成元数据笔记",
        content: `<div class="b3-dialog__content syfe-import">
            <div class="syfe-import__drop" id="syfe-import-drop" tabindex="0">
                <input type="file" id="syfe-import-file" accept="${ACCEPT}" multiple hidden>
                <div class="syfe-import__hint">点击选择，或把文件拖到这里（可多选）</div>
                <div class="syfe-import__name" id="syfe-import-name">尚未选择文件</div>
                <div class="syfe-import__meta" id="syfe-import-meta">图片 / PDF / Office / 音视频 / 压缩包 / 图表</div>
                <img class="syfe-import__preview" id="syfe-import-preview" alt="" hidden>
            </div>
            <div class="syfe-import__grid">
                <label>原文件目录<input class="b3-text-field" id="syfe-import-folder" value="${escapeAttr(settings.importFolder)}" placeholder="留空使用附件保存位置"></label>
                <label>笔记位置
                    <select class="b3-select" id="syfe-import-note-location">
                        <option value="settings"${settings.importNoteLocation === "settings" ? " selected" : ""}>跟随全局设置</option>
                        <option value="alongside"${settings.importNoteLocation === "alongside" ? " selected" : ""}>原文件旁边</option>
                        <option value="folder"${settings.importNoteLocation === "folder" ? " selected" : ""}>专门文件夹</option>
                    </select>
                </label>
                <label>专门文件夹<input class="b3-text-field" id="syfe-import-note-folder" value="${escapeAttr(initialNoteFolder)}" placeholder="留空跟随全局专门文件夹"${settings.importNoteLocation === "folder" ? "" : " disabled"}></label>
                <label>标签<input class="b3-text-field" id="syfe-import-tags" value="${escapeAttr(settings.importTags.join(", "))}" placeholder="reading, quote"></label>
                <label>来源<input class="b3-text-field" id="syfe-import-source" placeholder="https://example.com"></label>
            </div>
            <label class="syfe-import__desc">描述<textarea class="b3-text-field" id="syfe-import-desc" rows="3" placeholder="可留空"></textarea></label>
            <label class="syfe-import__check"><input type="checkbox" id="syfe-import-exif"${settings.extractExif ? " checked" : ""}> 图片写入尺寸与 EXIF（有则写入；分组见附件管理设置）</label>
            <div class="syfe-orphan__status" id="syfe-import-status">原文件目录留空时沿用当前附件保存位置；导入时笔记位置可临时覆盖全局设置；每个文件生成一个侧车笔记，只打开最后一个，原文件不改动。</div>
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
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const lifecycle = (stage: AttachmentImportStage) => attachmentImportLifecyclePlan(alive(), stage);
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };
    const drop = q("#syfe-import-drop");
    const input = q("#syfe-import-file") as HTMLInputElement;
    const nameEl = q("#syfe-import-name");
    const metaEl = q("#syfe-import-meta");
    const preview = q("#syfe-import-preview") as HTMLImageElement;
    const statusEl = q("#syfe-import-status");
    const startBtn = q("#syfe-import-start") as HTMLButtonElement;

    const choose = (files: File[]) => {
        selected = files.filter(Boolean);
        if (previewUrl) {
            URL.revokeObjectURL(previewUrl);
            previewUrl = "";
        }
        preview.hidden = true;
        preview.removeAttribute("src");
        if (!selected.length) {
            nameEl.textContent = "尚未选择文件";
            metaEl.textContent = "图片 / PDF / Office / 音视频 / 压缩包 / 图表";
            startBtn.disabled = true;
            return;
        }
        const invalid = selected.filter(f => !isAttachmentFile(f.name));
        const eligible = selected.length - invalid.length;
        nameEl.textContent = selected.length === 1 ? selected[0].name : `已选择 ${selected.length} 个文件`;
        metaEl.textContent = `${formatFileSize(totalSize(selected))}`;
        if (invalid.length) {
            metaEl.textContent += ` · 将跳过 ${invalid.length} 个不支持的文件`;
        }
        startBtn.disabled = eligible === 0;
        if (selected.length === 1 && selected[0].type.startsWith("image/")) {
            previewUrl = URL.createObjectURL(selected[0]);
            preview.src = previewUrl;
            preview.hidden = false;
        }
        statusEl.textContent = `已选择 ${selected.length} 个文件，点击「导入并生成笔记」开始上传。`;
    };

    drop.addEventListener("click", () => input.click());
    input.addEventListener("click", (e) => e.stopPropagation());
    drop.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            input.click();
        }
    });
    input.addEventListener("change", () => choose(Array.from(input.files || [])));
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
        choose(Array.from((e as DragEvent).dataTransfer?.files || []));
    });
    q("#syfe-import-cancel").addEventListener("click", () => dialog.destroy());
    const noteLocationEl = q("#syfe-import-note-location") as HTMLSelectElement;
    const noteFolderEl = q("#syfe-import-note-folder") as HTMLInputElement;
    noteLocationEl.addEventListener("change", () => {
        noteFolderEl.disabled = noteLocationEl.value !== "folder";
    });

    startBtn.addEventListener("click", async () => {
        const startPlan = lifecycle("start");
        if (!startPlan.proceed || !selected.length) return;
        const files = selected.filter(f => isAttachmentFile(f.name));
        if (!files.length) return;
        const skipped = selected.length - files.length;
        if (startPlan.updateUi) startBtn.disabled = true;
        const tags = splitTags((q("#syfe-import-tags") as HTMLInputElement)?.value || "");
        const source = (q("#syfe-import-source") as HTMLInputElement)?.value || "";
        const description = (q("#syfe-import-desc") as HTMLTextAreaElement)?.value || "";
        const includeExif = (q("#syfe-import-exif") as HTMLInputElement)?.checked !== false;
        const importFolder = String((q("#syfe-import-folder") as HTMLInputElement)?.value || "")
            .trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        const noteLocation = noteLocationEl.value === "alongside" || noteLocationEl.value === "folder"
            ? noteLocationEl.value
            : "settings";
        const noteFolderInput = String(noteFolderEl?.value || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        const currentSettings = getAttachmentSidecarSettings();
        const resolvedLocation = noteLocation === "settings" ? currentSettings.noteLocation : noteLocation;
        const resolvedFolder = noteLocation === "folder"
            ? (noteFolderInput || currentSettings.noteFolder)
            : currentSettings.noteFolder;
        const resolvedMirror = resolvedLocation === "folder" ? currentSettings.mirrorSubfolders : false;
        const uploadDir = importFolder ? `/${importFolder}/` : undefined;
        let ok = 0;
        let lastSidecar = "";
        const failures: string[] = [];
        try {
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                if (lifecycle("progress").updateUi) statusEl.textContent = `正在上传 ${i + 1}/${files.length}：${file.name}`;
                try {
                    const rel = await uploadAsset(file.name, await file.arrayBuffer(), uploadDir);
                    const relPath = String(rel || "").replace(/^\/+/, "");
                    // /api/asset/upload 返回相对 data 的路径(assets/x.png);
                    // 文件 API 需要工作空间根路径,拼成 /data/assets/x.png。
                    const assetPath = relPath.startsWith("data/") ? `/${relPath}` : `/data/${relPath}`;
                    suppressAttachmentSidecarAuto(assetPath, 5000);
                    const sidecar = await createAttachmentSidecar(plugin, assetPath, {
                        tags,
                        source,
                        description,
                        includeExif,
                        openNote: false,
                        silent: true,
                        noteLocation: resolvedLocation,
                        noteFolder: resolvedFolder,
                        mirrorSubfolders: resolvedMirror,
                    });
                    if (!sidecar) throw new Error("元数据笔记创建失败");
                    ok++;
                    lastSidecar = sidecar;
                } catch (e) {
                    failures.push(`${file.name}: ${(e as Error)?.message || String(e)}`);
                }
            }
            if (lifecycle("finish").openSidecar && lastSidecar && plugin?.openMarkdown) plugin.openMarkdown(lastSidecar);
            if (failures.length) {
                const partialPlan = lifecycle("partial");
                if (partialPlan.updateUi) statusEl.textContent = `已导入 ${ok} 个，失败 ${failures.length} 个${skipped ? `，跳过 ${skipped} 个` : ""}：${failures.join("；")}`;
                if (partialPlan.notify) showMessage(statusEl.textContent, 7000, "error");
                return;
            }
            const completePlan = lifecycle("complete");
            if (completePlan.notify) showMessage(`已导入 ${ok} 个附件并生成元数据笔记${skipped ? `，跳过 ${skipped} 个不支持的文件` : ""}`, 3000, "info");
            if (completePlan.closeDialog) dialog.destroy();
        } catch (e) {
            const partialPlan = lifecycle("partial");
            if (partialPlan.updateUi) statusEl.textContent = `导入失败：${(e as Error)?.message || e}`;
            if (partialPlan.notify) showMessage(statusEl.textContent, 5000, "error");
        } finally {
            if (lifecycle("finally").updateUi) startBtn.disabled = false;
        }
    });
}
