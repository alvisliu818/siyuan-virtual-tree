// Git 命令面板动作（obsidian-git 命令补齐）
//
// 把「当前活动编辑器文件 / 自动备份仓库路径 / 工作空间根」解析成目标仓库，
// 供命令面板的打开面板、历史、Diff、拉取/获取/推送、暂存当前文件、GitHub 链接、
// 设置上游分支、仅提交/全部提交/指定消息提交、备份并关闭、变更文件清单等命令复用。

import {Dialog, showMessage} from "siyuan";
import {basename} from "../utils/path";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {getActiveGitFilePath} from "../editor/cm6-git-signs";
import {openExternalUrl} from "../utils/link-mount";
import {openGitPanel} from "../utils/git-panel";
import {openGitLocalHistoryDialog} from "../components/git-local-dialogs";
import {openGitDiffDialog} from "../components/git-diff-dialog";
import {expandGitBackupMessage, runGitAutoBackup} from "./git-auto";
import {
    findRepoRoot,
    gitLocalCommitAll,
    gitLocalCommitStaged,
    gitLocalDiff,
    gitLocalFetch,
    gitLocalGithubFileUrl,
    gitLocalPull,
    gitLocalPushCurrent,
    gitLocalSetUpstream,
    gitLocalStageFile,
    gitLocalStatus,
    gitLocalUnstageFile,
    gitLocalVaultPathspec,
} from "./git-local";

export interface GitCommandContext {
    root: string;
    filePath?: string;
    relPath?: string;
}

function escHtml(text: string): string {
    return String(text ?? "").replace(/[&<>"']/g, ch => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
    })[ch] || ch);
}

function errText(e: unknown): string {
    return (e as Error)?.message || String(e);
}

function resolveConfiguredBase(plugin: any): string {
    const raw = String(plugin?.config?.gitAutoBackupRoot || "").trim();
    let base = raw;
    if (base.startsWith("/data") || base.startsWith("/conf") || base === "/") base = toSystemPath(base);
    if (!base) base = getWorkspacePath();
    return base || "";
}

/** 解析命令要操作的仓库：优先当前聚焦的 CM6 文件所在仓库，其次自动备份仓库路径/工作空间 */
export async function gitCommandContext(plugin: any): Promise<GitCommandContext | null> {
    const activeFile = getActiveGitFilePath();
    if (activeFile) {
        const root = await findRepoRoot(activeFile);
        if (root) {
            const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
            const normFile = activeFile.replace(/\\/g, "/");
            const relPath = normFile.toLowerCase().startsWith(normRoot.toLowerCase() + "/")
                ? normFile.slice(normRoot.length + 1)
                : "";
            return {root, filePath: activeFile, relPath: relPath || undefined};
        }
    }
    const base = resolveConfiguredBase(plugin);
    if (!base) return null;
    const root = await findRepoRoot(base);
    return root ? {root} : null;
}

function requireContext(ctx: GitCommandContext | null, hint = "请先打开 Git 仓库内的 Markdown 文件，或在设置中填写自动备份仓库路径"): GitCommandContext | null {
    if (ctx) return ctx;
    showMessage(hint, 3500, "error");
    return null;
}

/** 当前打开文件（用于暂存当前文件 / GitHub 链接）；没有打开文件则提示 */
function requireActiveFile(): string | null {
    const filePath = getActiveGitFilePath();
    if (filePath) return filePath;
    showMessage("请先打开 Git 仓库内的 Markdown 文件", 3000, "error");
    return null;
}

export interface GitCommitMessageDialogOptions {
    title: string;
    confirmLabel: string;
    placeholder?: string;
    textareaId?: string;
    onConfirm: (message: string) => void | Promise<unknown>;
}

/** 通用「输入提交信息」弹窗，供指定消息提交 / 指定消息提交并同步命令复用 */
export function openGitCommitMessageDialog(opts: GitCommitMessageDialogOptions): void {
    const taId = opts.textareaId || "syfe-git-commit-msg";
    const dialog = new Dialog({
        title: opts.title,
        width: "480px",
        content: `<div class="b3-dialog__content">
            <textarea id="${taId}" class="b3-text-field fn__block" rows="4" placeholder="${escHtml(opts.placeholder || "输入提交信息")}"></textarea>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="${taId}-cancel">取消</button>
            <div class="fn__space"></div>
            <button class="b3-button b3-button--text" id="${taId}-ok">${escHtml(opts.confirmLabel)}</button>
        </div>`,
    });
    const ta = dialog.element.querySelector(`#${taId}`) as HTMLTextAreaElement | null;
    let busy = false;
    const submit = async (): Promise<void> => {
        if (busy) return;
        const msg = (ta?.value || "").trim();
        if (!msg) {
            showMessage("提交信息不能为空", 2500, "error");
            return;
        }
        busy = true;
        const okBtn = dialog.element.querySelector(`#${taId}-ok`) as HTMLButtonElement | null;
        if (okBtn) okBtn.disabled = true;
        try {
            dialog.destroy();
            await opts.onConfirm(msg);
        } finally {
            busy = false;
        }
    };
    dialog.element.querySelector(`#${taId}-cancel`)?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector(`#${taId}-ok`)?.addEventListener("click", () => void submit());
    ta?.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void submit();
        }
    });
    setTimeout(() => ta?.focus(), 30);
}

export async function gitActionOpenPanel(plugin: any): Promise<void> {
    try {
        const ctx = await gitCommandContext(plugin);
        const target = ctx?.filePath || ctx?.root || resolveConfiguredBase(plugin);
        openGitPanel(target);
    } catch (e) {
        showMessage(`打开 Git 面板失败：${errText(e)}`, 3500, "error");
    }
}

export async function gitActionOpenHistory(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        openGitLocalHistoryDialog(ctx.root, ctx.filePath);
    } catch (e) {
        showMessage(`打开 Git 历史失败：${errText(e)}`, 3500, "error");
    }
}

export async function gitActionOpenDiff(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        const pathArg = ctx.relPath;
        const staged = await gitLocalDiff(ctx.root, {staged: true, path: pathArg}).catch(() => "");
        const unstaged = await gitLocalDiff(ctx.root, {staged: false, path: pathArg}).catch(() => "");
        const parts: string[] = [];
        if (staged.trim()) parts.push(`## 已暂存\n${staged.trim()}`);
        if (unstaged.trim()) parts.push(`## 未暂存 / 未暂存区\n${unstaged.trim()}`);
        if (!parts.length && ctx.relPath) {
            const st = await gitLocalStatus(ctx.root).catch(() => null);
            const entry = st?.entries.find(e => e.path === ctx.relPath);
            if (entry?.untracked) {
                const synthetic = await gitLocalDiff(ctx.root, {untracked: true, path: ctx.relPath}).catch(() => "");
                if (synthetic.trim()) parts.push(`## 未跟踪文件\n${synthetic.trim()}`);
            }
        }
        if (!parts.length) {
            showMessage("没有可显示的改动", 2500, "info");
            return;
        }
        const title = ctx.relPath ? `Git Diff · ${basename(ctx.relPath)}` : `Git Diff · ${basename(ctx.root)}`;
        openGitDiffDialog(title, parts.join("\n\n"), ctx.root);
    } catch (e) {
        showMessage(`打开 Git Diff 失败：${errText(e)}`, 3500, "error");
    }
}

export async function gitActionPull(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        const pathspec = gitLocalVaultPathspec(ctx.root, plugin?.config?.gitLimitToVault === true);
        await gitLocalPull(ctx.root, {
            rebase: true,
            updateSubmodules: plugin?.config?.gitUpdateSubmodules === true,
            pathspec,
        });
        showMessage("Git 拉取完成", 2500, "info");
    } catch (e) {
        showMessage(`Git 拉取失败：${errText(e)}`, 4000, "error");
    }
}

export async function gitActionFetch(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        await gitLocalFetch(ctx.root);
        showMessage("已完成 git fetch --all --prune", 2500, "info");
    } catch (e) {
        showMessage(`Git 获取远端更新失败：${errText(e)}`, 4000, "error");
    }
}

export async function gitActionPush(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        const pathspec = gitLocalVaultPathspec(ctx.root, plugin?.config?.gitLimitToVault === true);
        await gitLocalPushCurrent(ctx.root, {
            pushSubmodules: plugin?.config?.gitUpdateSubmodules === true,
            pathspec,
        });
        showMessage("Git 推送完成", 2500, "info");
    } catch (e) {
        showMessage(`Git 推送失败：${errText(e)}`, 4000, "error");
    }
}

export async function gitActionStageCurrentFile(): Promise<boolean> {
    const filePath = requireActiveFile();
    if (!filePath) return false;
    try {
        await gitLocalStageFile(filePath);
        showMessage("已暂存当前文件", 2500, "info");
        return true;
    } catch (e) {
        showMessage(`暂存当前文件失败：${errText(e)}`, 4000, "error");
        return false;
    }
}

export async function gitActionUnstageCurrentFile(): Promise<boolean> {
    const filePath = requireActiveFile();
    if (!filePath) return false;
    try {
        await gitLocalUnstageFile(filePath);
        showMessage("已取消暂存当前文件", 2500, "info");
        return true;
    } catch (e) {
        showMessage(`取消暂存当前文件失败：${errText(e)}`, 4000, "error");
        return false;
    }
}

export async function gitActionOpenGithub(mode: "file" | "history"): Promise<string | null> {
    const filePath = requireActiveFile();
    if (!filePath) return null;
    try {
        const info = await gitLocalGithubFileUrl(filePath, mode);
        if (!info) {
            showMessage("当前文件没有 GitHub 远端（需要在仓库里配置 github.com 地址的 remote）", 4000, "error");
            return null;
        }
        openExternalUrl(info.url);
        showMessage(`已在浏览器打开 GitHub ${mode === "history" ? "文件历史" : "文件"}`, 2500, "info");
        return info.url;
    } catch (e) {
        showMessage(`打开 GitHub 链接失败：${errText(e)}`, 4000, "error");
        return null;
    }
}

/** 设置当前分支的上游分支（输入 origin/main 等） */
export async function gitActionSetUpstream(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        const st = await gitLocalStatus(ctx.root);
        if (st.detached || !st.branch) {
            showMessage("当前处于分离 HEAD 或未出生分支，无法设置上游分支", 3500, "error");
            return;
        }
        const branch = st.branch;
        const def = st.upstream || `origin/${branch}`;
        const dialog = new Dialog({
            title: "Git: 设置上游分支",
            width: "480px",
            content: `<div class="b3-dialog__content">
                <div class="syfe-set__rowmuted" style="margin-bottom:8px;">当前分支：<b>${escHtml(branch)}</b></div>
                <input id="syfe-git-upstream-input" class="b3-text-field fn__block" type="text" placeholder="origin/${escHtml(branch)}" value="${escHtml(def)}" spellcheck="false" />
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-git-upstream-cancel">取消</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--text" id="syfe-git-upstream-ok">设置上游</button>
            </div>`,
        });
        const input = dialog.element.querySelector("#syfe-git-upstream-input") as HTMLInputElement | null;
        const submit = async (): Promise<void> => {
            const upstream = (input?.value || "").trim();
            if (!upstream) {
                showMessage("请输入上游分支，例如 origin/main", 2500, "error");
                return;
            }
            try {
                await gitLocalSetUpstream(ctx.root, branch, upstream);
                showMessage(`已将 ${branch} 的上游设置为 ${upstream}`, 3000, "info");
                dialog.destroy();
            } catch (e) {
                showMessage(`设置上游分支失败：${errText(e)}`, 4000, "error");
            }
        };
        dialog.element.querySelector("#syfe-git-upstream-cancel")?.addEventListener("click", () => dialog.destroy());
        dialog.element.querySelector("#syfe-git-upstream-ok")?.addEventListener("click", () => void submit());
        input?.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                void submit();
            }
        });
        setTimeout(() => {
            input?.focus();
            input?.select();
        }, 30);
    } catch (e) {
        showMessage(`打开设置上游分支失败：${errText(e)}`, 3500, "error");
    }
}

async function defaultCommitMessage(plugin: any, root: string, pathspec = ""): Promise<string> {
    try {
        const st = await gitLocalStatus(root, pathspec ? {pathspec} : {});
        return expandGitBackupMessage(plugin?.config?.gitAutoBackupMessage || "", {
            numFiles: st.entries.length,
            files: st.entries.map(e => e.path),
        });
    } catch {
        return expandGitBackupMessage(plugin?.config?.gitAutoBackupMessage || "");
    }
}

/** 提交已暂存改动（不自动暂存）；message 为空则用模板生成 */
export async function gitActionCommitStaged(plugin: any, message?: string): Promise<boolean> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return false;
        const pathspec = gitLocalVaultPathspec(ctx.root, plugin?.config?.gitLimitToVault === true);
        const msg = (message || "").trim() || await defaultCommitMessage(plugin, ctx.root, pathspec);
        const res = await gitLocalCommitStaged(ctx.root, msg, {pathspec});
        if (!res.committed) {
            showMessage("没有已暂存的改动可提交", 2500, "info");
            return false;
        }
        showMessage(`已提交已暂存改动：${res.output.split(/\r?\n/).find(Boolean) || msg}`, 3000, "info");
        return true;
    } catch (e) {
        showMessage(`提交已暂存改动失败：${errText(e)}`, 4000, "error");
        return false;
    }
}

/** 暂存全部改动并提交（不拉取/推送）；message 为空则用模板生成 */
export async function gitActionCommitAll(plugin: any, message?: string): Promise<boolean> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return false;
        const pathspec = gitLocalVaultPathspec(ctx.root, plugin?.config?.gitLimitToVault === true);
        const msg = (message || "").trim() || await defaultCommitMessage(plugin, ctx.root, pathspec);
        const res = await gitLocalCommitAll(ctx.root, msg, {pathspec});
        if (!res.committed) {
            showMessage("没有可提交的改动", 2500, "info");
            return false;
        }
        showMessage(`已提交全部改动：${res.output.split(/\r?\n/).find(Boolean) || msg}`, 3000, "info");
        return true;
    } catch (e) {
        showMessage(`提交全部改动失败：${errText(e)}`, 4000, "error");
        return false;
    }
}

/** 提交并同步后关闭窗口（仅备份成功时关闭） */
export async function gitActionBackupAndClose(plugin: any): Promise<void> {
    const res = await runGitAutoBackup(plugin, {respectPause: false});
    if (!res.ok) return;
    showMessage("备份完成，正在关闭窗口…", 1500, "info");
    window.setTimeout(() => {
        try { window.close(); } catch { /* ignore */ }
    }, 600);
}

/** 列出当前仓库变更文件（状态栏 + 路径），可一键打开 Git 面板 */
export async function gitActionListChangedFiles(plugin: any): Promise<void> {
    try {
        const ctx = requireContext(await gitCommandContext(plugin));
        if (!ctx) return;
        const pathspec = gitLocalVaultPathspec(ctx.root, plugin?.config?.gitLimitToVault === true);
        const st = await gitLocalStatus(ctx.root, pathspec ? {pathspec} : {});
        if (!st.entries.length) {
            showMessage("工作区干净，没有变更文件", 2500, "info");
            return;
        }
        const rows = st.entries.map(e => {
            const flags: string[] = [];
            if (e.staged) flags.push("已暂存");
            if (e.unstaged) flags.push("未暂存");
            if (e.untracked) flags.push("未跟踪");
            if (e.conflicted) flags.push("冲突");
            return `<div style="display:flex;gap:8px;padding:3px 0;border-bottom:1px solid var(--b3-border-color);">
                <span style="flex:0 0 74px;color:var(--b3-theme-on-surface-light);font-size:12px;">${escHtml(flags.join(" / ") || e.index + e.worktree)}</span>
                <span style="flex:1;word-break:break-all;">${escHtml(e.path)}${e.origPath ? ` ← ${escHtml(e.origPath)}` : ""}</span>
            </div>`;
        }).join("");
        const dialog = new Dialog({
            title: `Git 变更文件（${st.entries.length}）`,
            width: "560px",
            content: `<div class="b3-dialog__content">
                <div class="syfe-set__rowmuted" style="margin-bottom:6px;">仓库：${escHtml(ctx.root)}${st.branch ? ` · 分支 ${escHtml(st.branch)}` : ""}</div>
                <div style="max-height:50vh;overflow:auto;">${rows}</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-git-list-close">关闭</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--text" id="syfe-git-list-open">打开 Git 面板</button>
            </div>`,
        });
        dialog.element.querySelector("#syfe-git-list-close")?.addEventListener("click", () => dialog.destroy());
        dialog.element.querySelector("#syfe-git-list-open")?.addEventListener("click", () => {
            dialog.destroy();
            openGitPanel(ctx.filePath || ctx.root);
        });
    } catch (e) {
        showMessage(`读取变更文件失败：${errText(e)}`, 4000, "error");
    }
}