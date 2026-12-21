// Git 合并进行中说明弹窗（Obsidian Git merge-conflict help 按功能并入）。
import {Dialog} from "siyuan";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface GitMergeHelpOptions {
    conflicts: string[];
    onOpen?(path: string): void;
}

export function openGitMergeHelpDialog(opts: GitMergeHelpOptions): void {
    const conflicts = opts.conflicts || [];
    const conflictHtml = conflicts.length
        ? `<div class="syfe-git-merge__section-title">冲突文件（${conflicts.length}）</div>
           <div class="syfe-git-merge__files">${conflicts.map(p =>
               `<button type="button" class="syfe-git-merge__file" data-path="${esc(p)}" title="打开文件并解决冲突">${esc(p)}</button>`
           ).join("")}</div>`
        : `<div class="syfe-git-merge__ok">所有冲突都已暂存为已解决；合并尚未完成，提交这些改动即可结束合并。</div>`;

    const dialog = new Dialog({
        title: "合并进行中",
        width: "600px",
        content: `<div class="syfe-git-merge">
            <p class="syfe-git-merge__lead">Git 正在把当前仓库与另一个版本合并。合并提交完成前，推送与自动提交会暂停。</p>
            ${conflictHtml}
            <div class="syfe-git-merge__section-title">如何解决冲突</div>
            <ol class="syfe-git-merge__steps">
                <li>点击上面的冲突文件，在编辑器内用冲突块上方的「保留本地 / 保留传入 / 两者都保留 / 保留共同祖先」逐个处理，也可以直接手动编辑冲突内容。</li>
                <li>文件里的冲突块清零后，在 Git 面板点击该文件右侧的 <b>+</b> 标记为已解决（暂存）。</li>
                <li>所有冲突文件都移出「冲突」分组后，填写提交信息并提交，即可结束合并；之后可以继续推送与自动备份。</li>
            </ol>
            <div class="syfe-git-merge__hint">也可以在 Git 面板点「中止合并」放弃这次合并，回到合并前的状态。</div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--text" id="syfe-git-merge-ok" type="button">知道了</button>
        </div>`,
    });

    dialog.element.querySelector("#syfe-git-merge-ok")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelectorAll<HTMLButtonElement>(".syfe-git-merge__file").forEach(btn => {
        btn.addEventListener("click", () => {
            const path = btn.dataset.path || "";
            dialog.destroy();
            if (path) opts.onOpen?.(path);
        });
    });
}