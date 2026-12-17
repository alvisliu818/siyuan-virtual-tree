// 把本地 Git 某次提交前后的文件内容交给 VS Code 并排比较。
// 文件历史直接定位到单个文件;目录 / 仓库历史一次提交可能改多个文件,先弹窗挑一个。
import {Dialog, showMessage} from "siyuan";
import {basename} from "./path";
import {gitLocalCommitFiles, gitLocalFileAt} from "../api/git-local";
import {openContentDiffInVSCode} from "./vscode-diff";

function esc(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function openCommitFileDiff(root: string, sha: string, short: string, filePath: string): Promise<void> {
    const [oldContent, newContent] = await Promise.all([
        gitLocalFileAt(root, `${sha}^`, filePath),
        gitLocalFileAt(root, sha, filePath),
    ]);
    await openContentDiffInVSCode({
        fileName: basename(filePath) || filePath,
        leftContent: oldContent,
        rightContent: newContent,
        leftLabel: `${short}^`,
        rightLabel: short,
    });
}

/**
 * 打开某次提交的 VS Code 前后对比。
 * pathFilter 可限定文件或目录(如"只看该文件的提交"传入仓库相对文件路径)。
 */
export async function openGitCommitDiffInVSCode(
    root: string, sha: string, short: string, pathFilter?: string,
): Promise<void> {
    let files: string[];
    try {
        files = await gitLocalCommitFiles(root, sha, pathFilter || undefined);
    } catch (e: any) {
        showMessage(`读取提交文件列表失败: ${e?.message || e}`, 6000, "error");
        return;
    }
    if (files.length === 0) {
        showMessage(pathFilter ? "该提交在此路径下没有文件变更。" : "该提交没有文件变更。", 4000, "info");
        return;
    }
    const shown = files.slice(0, 300);
    if (shown.length === 1) {
        try {
            await openCommitFileDiff(root, sha, short, shown[0]);
        } catch (e: any) {
            showMessage(`用 VS Code 打开比较失败: ${e?.message || e}`, 7000, "error");
        }
        return;
    }

    let busy = false;
    const dialog = new Dialog({
        title: `用 VS Code 比较差异 · ${short}`,
        content: `<div class="b3-dialog__content syfe-vscode-pick">
            <div class="syfe-vscode-pick__hint">该提交改动 ${files.length} 个文件，选择一个与父提交并排对比${files.length > shown.length ? "（仅列出前 300 个）" : ""}：</div>
            <div class="syfe-vscode-pick__list">
                ${shown.map((f, i) => `<div class="syfe-vscode-pick__row" data-file-idx="${i}" title="${esc(f)}">
                    <span class="syfe-vscode-pick__path">${esc(f)}</span>
                    <button class="b3-button b3-button--outline syfe-vscode-pick__btn" type="button">VS Code 比较</button>
                </div>`).join("")}
            </div>
            <div class="syfe-vscode-pick__status"></div>
        </div>`,
        width: "680px",
        height: "70vh",
    });
    const statusEl = dialog.element.querySelector(".syfe-vscode-pick__status") as HTMLElement;
    dialog.element.addEventListener("click", (ev: MouseEvent) => {
        const row = (ev.target as HTMLElement).closest(".syfe-vscode-pick__row") as HTMLElement | null;
        if (!row) return;
        const file = shown[Number(row.dataset.fileIdx)];
        if (!file || busy) return;
        busy = true;
        statusEl.textContent = `正在打开 ${file}…`;
        void openCommitFileDiff(root, sha, short, file).then(() => {
            dialog.destroy();
        }).catch((e: any) => {
            busy = false;
            statusEl.textContent = "";
            showMessage(`用 VS Code 打开比较失败: ${e?.message || e}`, 7000, "error");
        });
    });
}