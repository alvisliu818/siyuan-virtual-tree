// 更新说明对话框（参考 audio-recorder ui/ReleaseNotesModal.ts / releaseNotes.ts）。
import {Dialog, showMessage} from "siyuan";
import {
    currentPluginVersion,
    formatReleaseNotesPlainText,
    renderReleaseNotesHtml,
    type ReleaseNote,
} from "../utils/release-notes";
import {copyText} from "./file-tree";

export interface ReleaseNotesDialogOptions {
    /** 是否为升级后自动弹出的「本次更新」；false 表示查看最近更新。 */
    updateOnly?: boolean;
}

export function openReleaseNotesDialog(plugin: any, notes: ReleaseNote[], options: ReleaseNotesDialogOptions = {}): Dialog {
    const version = currentPluginVersion(plugin) || "未知";
    const safeNotes = Array.isArray(notes) ? notes : [];
    const count = safeNotes.length;
    const subtitle = options.updateOnly
        ? (count ? `自上次版本以来的 ${count} 个版本更新` : "当前没有新的更新说明")
        : `最近 ${count} 个版本的更新说明`;
    const sections = count
        ? safeNotes.map(note => `<section class="syfe-release-notes__version" data-version="${String(note.version).replace(/"/g, "&quot;")}">
                <div class="syfe-release-notes__verhead">
                    <h4>v${String(note.version).replace(/</g, "&lt;")}</h4>
                    ${note.title ? `<span class="syfe-release-notes__title">${String(note.title).replace(/</g, "&lt;").replace(/&/g, "&amp;")}</span>` : ""}
                </div>
                <div class="syfe-release-notes__body">${renderReleaseNotesHtml(note.body)}</div>
            </section>`).join("\n")
        : `<div class="syfe-release-notes__empty">暂无更新说明</div>`;
    const dialog = new Dialog({
        title: "更新说明",
        content: `<div class="b3-dialog__content syfe-release-notes">
            <div class="syfe-release-notes__meta">当前版本 <code>${String(version).replace(/</g, "&lt;")}</code> · ${subtitle}</div>
            <div class="syfe-release-notes__list" id="syfe-release-notes-list">${sections}</div>
            <div class="syfe-release-notes__actions">
                <button class="b3-button b3-button--outline" id="syfe-release-notes-copy" ${count ? "" : "disabled"}>复制说明</button>
                <button class="b3-button" id="syfe-release-notes-close">关闭</button>
            </div>
        </div>`,
        width: "680px",
        height: "620px",
    });
    const root = dialog.element as HTMLElement;
    root.querySelector("#syfe-release-notes-close")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-release-notes-copy")?.addEventListener("click", () => {
        if (!count) return;
        void copyText(formatReleaseNotesPlainText(safeNotes)).then(ok => {
            showMessage(ok ? "已复制更新说明" : "复制失败", 2000, ok ? "info" : "error");
        });
    });
    return dialog;
}