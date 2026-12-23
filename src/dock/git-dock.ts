// 侧边栏「Git」面板:对磁盘上的真实仓库做 status / diff / 暂存 / 提交 / 推送 / 拉取 / 分支 / 历史。
//
// 仅桌面端注册:全部能力来自 git CLI(api/git-local.ts),移动端没有 Node。
// 远程仓库(github:// 挂载、插件库绑定)的历史与 diff 走 REST,见 components/git-history-dialog.ts。
import {Dialog, showMessage, confirm} from "siyuan";
import {GIT_DOCK_TYPE} from "../constants";
import {getRoots, MountItem, MOUNT_TREE_CHANGED_EVENT} from "../mount-tree";
import {getWorkspacePath} from "../utils/system-path";
import {basename} from "../utils/path";
import {openGitDiffDialog} from "../components/git-diff-dialog";
import {openGitMergeHelpDialog} from "../components/git-merge-help-dialog";
import {openGitConflictDialog} from "../components/git-conflict-dialog";
import {openMarkdownTab} from "../tabs/markdown-tab";
import {openGitCommitDiffInVSCode} from "../utils/git-vscode";
import {GIT_OPEN_EVENT} from "../utils/git-panel";
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";
import {
    GitStatus, GitStatusEntry, GitLogEntry, GitBranch, GitSubmodule,
    isGitLocalAvailable, findRepoRoot, gitLocalStatus, gitLocalDiff,
    gitLocalStage, gitLocalUnstage, gitLocalCommit, gitLocalPushCurrent, gitLocalPull,
    gitLocalBranches, gitLocalCheckout, gitLocalLog, gitLocalShow, gitLocalMergeAbort,
    gitLocalDiscard, gitLocalFetch, gitLocalDeleteBranch, gitLocalAddIgnore, gitLocalInit,
    gitLocalReadGitignore, gitLocalWriteGitignore, gitLocalRemotes,
    gitLocalAddRemote, gitLocalSetRemoteUrl, gitLocalRemoveRemote, cloneGitRepo,
    gitLocalSubmodules, gitLocalUpdateSubmodules, gitLocalVaultPathspec,
} from "../api/git-local";

export interface IPluginForGit {
    app: any;
    name: string;
    config: any;
}

interface GitDockInstance {
    element: HTMLElement;
    _clickHandler?: (e: MouseEvent) => void;
    _changeHandler?: (e: Event) => void;
    _mountHandler?: () => void;
    _openHandler?: (ev: Event) => void;
    _candidates?: string[];
    _root?: string | null;
    _pendingPath?: string | null;
    _status?: GitStatus | null;
    _log?: GitLogEntry[];
    _branches?: GitBranch[];
    _submodules?: GitSubmodule[];
    _tab?: "changes" | "log";
    _busy?: boolean;
    _toolbar?: PanelToolbarHandle;
}

function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 候选仓库路径:挂载树里的文件夹挂载(含嵌套)+ 工作空间根。去重后供下拉选择
function collectCandidates(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (p?: string) => {
        if (!p) return;
        const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
        // 远程虚拟路径不是磁盘仓库,跳过
        if (!norm || /^(github|gitee|bdpan|sydoc):/i.test(norm)) return;
        const key = norm.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push(norm);
    };
    const walk = (items: MountItem[]) => {
        for (const it of items) {
            if (it.kind === "file" && it.isDir) push(it.path);
            if (it.children?.length) walk(it.children);
        }
    };
    try {
        walk(getRoots());
    } catch {
        // 挂载树还没初始化:只用工作空间根
    }
    push(getWorkspacePath());
    return out;
}

const STATUS_LABEL: Record<string, string> = {
    M: "修改", A: "新增", D: "删除", R: "改名", C: "复制", U: "冲突", "?": "未跟踪",
};

function entryBadge(e: GitStatusEntry): string {
    if (e.conflicted) return "冲突";
    if (e.untracked) return "未跟踪";
    return STATUS_LABEL[e.index !== " " ? e.index : e.worktree] || "改动";
}

function submoduleBadge(s: GitSubmodule): string {
    if (s.state === "uninitialized") return "未初始化";
    if (s.state === "conflict") return "冲突";
    if (s.state === "modified" || s.dirty) return "已修改";
    return "正常";
}

export function createGitDockConfig(plugin: IPluginForGit) {
    return {
        type: GIT_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 280, height: 0},
            icon: "iconGithub",
            title: "Git",
            hotkey: "",
            show: false,
            index: 5,
        },
        data: {},
        init(this: GitDockInstance) {
            this.element.classList.add("syfe-git-dock", "fn__flex-column");
            this.element.innerHTML = `
                ${renderPanelToolbar({
                    logo: {icon: "iconGithub", text: "Git"},
                    className: "syfe-git__toolbar",
                    buttons: `
                    <span class="block__icon ariaLabel" data-action="pick-path" aria-label="打开其他目录" data-position="north">
                        <svg><use xlink:href="#iconFolder"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="refresh" aria-label="刷新" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
                    </span>`,
                })}
                <div class="syfe-git__repo">
                    <select class="b3-select syfe-git__repo-select"></select>
                </div>
                <div class="syfe-git__branchbar">
                    <select class="b3-select syfe-git__branch-select" title="切换分支"></select>
                    <span class="syfe-git__aheadbehind"></span>
                    <span class="block__icon ariaLabel" data-action="new-branch" aria-label="新建分支" data-position="north">
                        <svg><use xlink:href="#iconAdd"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="fetch" aria-label="获取远端更新" data-position="north">
                        <svg><use xlink:href="#iconCloud"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="pull" aria-label="拉取" data-position="north">
                        <svg><use xlink:href="#iconDownload"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="push" aria-label="推送" data-position="north">
                        <svg><use xlink:href="#iconUpload"></use></svg>
                    </span>
                </div>
                <div class="syfe-git__tabs">
                    <span class="syfe-git__tab syfe-git__tab--on" data-tab="changes">改动</span>
                    <span class="syfe-git__tab" data-tab="log">历史</span>
                </div>
                <div class="fn__flex-1 syfe-git__scroll">
                    <div class="syfe-git__body"></div>
                </div>
                <div class="syfe-git__commitbar">
                    <textarea class="b3-text-field syfe-git__msg" rows="2" placeholder="提交信息(必填；修正时留空沿用原信息)"></textarea>
                    <div class="syfe-git__commit-actions">
                        <label class="syfe-git__amend" title="把暂存改动并入上一次提交；留空则沿用原提交信息"><input type="checkbox" class="syfe-git__amend-box" />修正上次</label>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--outline syfe-git__commit-sync" title="提交 → 变基拉取 → 推送">提交并同步</button>
                        <button class="b3-button b3-button--text syfe-git__commit">提交</button>
                    </div>
                </div>`;

            const self = this;
            const toolbarEl = this.element.querySelector(".syfe-git__toolbar") as HTMLElement;
            this._toolbar = mountPanelToolbar(toolbarEl);
            const cfg = () => ((plugin as any)?.config || {});
            const pathspecFor = (root: string): string => gitLocalVaultPathspec(root, cfg().gitLimitToVault === true);
            const updateSubsEnabled = (): boolean => cfg().gitUpdateSubmodules === true;
            const recurseCheckoutEnabled = (): boolean => updateSubsEnabled() && cfg().gitSubmoduleRecurseCheckout === true;
            const bodyEl = this.element.querySelector(".syfe-git__body") as HTMLElement;
            const repoSel = this.element.querySelector(".syfe-git__repo-select") as HTMLSelectElement;
            const branchSel = this.element.querySelector(".syfe-git__branch-select") as HTMLSelectElement;
            const abEl = this.element.querySelector(".syfe-git__aheadbehind") as HTMLElement;
            const msgEl = this.element.querySelector(".syfe-git__msg") as HTMLTextAreaElement;
            const commitBar = this.element.querySelector(".syfe-git__commitbar") as HTMLElement;
            const amendBox = this.element.querySelector(".syfe-git__amend-box") as HTMLInputElement;
            self._tab = "changes";
            self._log = [];
            self._branches = [];

            const setBusy = (v: boolean, note = "") => {
                self._busy = v;
                if (v) bodyEl.innerHTML = `<div class="syfe-git__hint">${esc(note || "读取中…")}</div>`;
            };

            const fail = (e: any) => {
                self._busy = false;
                const msg = String(e?.message || e);
                bodyEl.innerHTML = `<div class="syfe-git__hint syfe-git__hint--error">${esc(msg)}</div>`;
                showMessage(msg, 6000, "error");
            };

            const renderRepoOptions = () => {
                const list = collectCandidates();
                self._candidates = list;
                repoSel.innerHTML = list.map((p, i) =>
                    `<option value="${i}">${esc(basename(p) || p)}</option>`).join("")
                    + `<option value="-1">其他目录…</option>`;
                repoSel.title = self._root || "选择仓库";
            };

            const renderBranches = () => {
                const st = self._status;
                const cur = st?.detached ? `(detached ${st.head})` : (st?.branch || "");
                const locals = self._branches!.filter(b => !b.remote);
                // 空仓库还没有 commit,for-each-ref 里没有分支;仍把当前未出生分支显示出来
                if (cur && !st?.detached && !locals.some(b => b.name === cur)) {
                    locals.unshift({name: cur, current: true, remote: false, short: ""});
                }
                const remotes = self._branches!.filter(b => b.remote);
                branchSel.innerHTML =
                    (st?.detached ? `<option value="" selected>${esc(cur)}</option>` : "")
                    + locals.map(b => `<option value="${esc(b.name)}"${b.name === cur ? " selected" : ""}>${esc(b.name)}</option>`).join("")
                    + (remotes.length ? `<optgroup label="远端">${remotes.map(b => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join("")}</optgroup>` : "");
                branchSel.disabled = !self._root;
                const ahead = st?.ahead || 0;
                const behind = st?.behind || 0;
                abEl.textContent = (ahead || behind) ? `↑${ahead} ↓${behind}` : "";
                abEl.title = st?.upstream ? `上游:${st.upstream}` : "没有上游分支";
            };

            const groupRows = (title: string, items: GitStatusEntry[], kind: string): string => {
                if (items.length === 0) return "";
                return `<div class="syfe-git__group">${esc(title)}(${items.length})</div>`
                    + items.map(e => {
                        const idx = self._status!.entries.indexOf(e);
                        const canStage = kind !== "staged";
                        const canUnstage = kind === "staged";
                        return `
                        <div class="syfe-git__row" data-idx="${idx}" data-kind="${kind}" title="${esc(e.path)}">
                            <span class="syfe-git__badge syfe-git__badge--${kind}">${esc(entryBadge(e))}</span>
                            <span class="syfe-git__path">${esc(e.path)}${e.origPath ? `<span class="syfe-git__orig"> ← ${esc(e.origPath)}</span>` : ""}</span>
                            ${kind === "conflict" ? `<span class="syfe-git__mini" data-mini="merge3" title="三窗格合并">⇄</span>` : ""}
                            ${canUnstage ? `<span class="syfe-git__mini" data-mini="unstage" title="取消暂存">−</span>` : ""}
                            ${canStage ? `<span class="syfe-git__mini" data-mini="stage" title="暂存">+</span>` : ""}
                            ${kind === "untracked" ? `<span class="syfe-git__mini" data-mini="ignore" title="加入 .gitignore">⊘</span>` : ""}
                            ${kind !== "conflict" ? `<span class="syfe-git__mini syfe-git__mini--danger" data-mini="discard" title="${kind === "untracked" ? "删除未跟踪文件" : "丢弃暂存与工作区改动"}">↺</span>` : ""}
                        </div>`;
                    }).join("");
            };

            const renderSubmodules = () => {
                const subs = self._submodules || [];
                if (subs.length === 0) return "";
                const rows = subs.map((s, i) => {
                    const branch = s.initialized
                        ? (s.branch || "分离 HEAD")
                        : "未检出";
                    const track = s.initialized && s.upstream ? ` → ${s.upstream}` : "";
                    const aheadBehind = [
                        s.ahead > 0 ? `↑${s.ahead}` : "",
                        s.behind > 0 ? `↓${s.behind}` : "",
                    ].filter(Boolean).join(" ");
                    const cls = s.state === "uninitialized" ? "muted"
                        : s.state === "conflict" ? "conflict"
                        : (s.state === "modified" || s.dirty) ? "modified" : "clean";
                    return `<div class="syfe-git__submodule" data-submodule-idx="${i}" title="${esc(s.absPath)}">
                        <span class="syfe-git__badge syfe-git__badge--sub-${cls}">${esc(submoduleBadge(s))}</span>
                        <span class="syfe-git__submodule-main">
                            <span class="syfe-git__submodule-path">${esc(s.path)}</span>
                            <span class="syfe-git__submodule-meta">${esc(branch + track)}${aheadBehind ? ` · ${esc(aheadBehind)}` : ""}${s.dirty ? " · 工作区有改动" : ""}</span>
                        </span>
                        <span class="syfe-git__mini syfe-git__mini--always" data-submodule-update="${i}" title="更新此子模块（跟踪分支）">↻</span>
                    </div>`;
                }).join("");
                return `<div class="syfe-git__group syfe-git__group--submodule">子模块（${subs.length}）</div>
                    <div class="syfe-git__submodules">${rows}</div>
                    <div class="syfe-git__group-actions"><span class="syfe-git__link" data-action="submodule-update">更新全部子模块</span></div>`;
            };

            const renderChanges = () => {
                const st = self._status;
                if (!st) return;
                const conflicted = st.entries.filter(e => e.conflicted);
                const staged = st.entries.filter(e => e.staged && !e.conflicted);
                const unstaged = st.entries.filter(e => e.unstaged && !e.conflicted && !e.untracked);
                const untracked = st.entries.filter(e => e.untracked);
                const subHtml = self._tab === "changes" ? renderSubmodules() : "";
                if (st.entries.length === 0) {
                    bodyEl.innerHTML = `<div class="syfe-git__hint">工作区干净,没有改动</div>${subHtml}`;
                    return;
                }
                bodyEl.innerHTML =
                    groupRows("冲突", conflicted, "conflict")
                    + (conflicted.length ? `<div class="syfe-git__group-actions"><span class="syfe-git__link" data-action="merge-panel">三窗格合并</span><span class="syfe-git__link" data-action="merge-help">合并说明</span><span class="syfe-git__link" data-action="merge-abort">中止合并</span></div>` : "")
                    + groupRows("已暂存", staged, "staged")
                    + groupRows("未暂存", unstaged, "unstaged")
                    + groupRows("未跟踪", untracked, "untracked")
                    + `<div class="syfe-git__group-actions">
                         <span class="syfe-git__link" data-action="stage-all">全部暂存</span>
                         <span class="syfe-git__link" data-action="unstage-all">全部取消暂存</span>
                         ${st.entries.some(e => !e.conflicted) ? `<span class="syfe-git__link syfe-git__link--danger" data-action="discard-all">全部丢弃</span>` : ""}
                       </div>`
                    + subHtml;
            };

            const renderLog = () => {
                const list = self._log || [];
                if (list.length === 0) {
                    bodyEl.innerHTML = `<div class="syfe-git__hint">没有提交历史</div>`;
                    return;
                }
                bodyEl.innerHTML = list.map((c, i) => `
                    <div class="syfe-git__commit-row" data-log="${i}" title="${esc(c.sha)}">
                        <span class="syfe-git__sha">${esc(c.short)}</span>
                        <span class="syfe-git__subject">${esc(c.subject)}</span>
                        <span class="syfe-git__meta">${esc(c.author)} · ${esc(c.date.slice(0, 10))}</span>
                        <span class="syfe-git__vscode" data-vscode-log="${i}" title="在 VS Code 中并排对比此提交前后的文件">VS Code</span>
                    </div>`).join("");
            };

            const render = () => {
                const tabs = Array.from(this.element.querySelectorAll(".syfe-git__tab"));
                tabs.forEach(t => t.classList.toggle("syfe-git__tab--on", (t as HTMLElement).dataset.tab === self._tab));
                commitBar.style.display = self._tab === "changes" && !!self._root ? "" : "none";
                renderBranches();
                if (!self._root) {
                    bodyEl.innerHTML = self._pendingPath
                        ? `<div class="syfe-git__hint">所选目录不在 Git 仓库里。可在该目录初始化一个新仓库，或换一个目录 / 点右上角文件夹图标手动指定。
                            <div class="syfe-git__group-actions"><span class="syfe-git__link" data-action="init-repo">在此初始化 Git 仓库</span></div></div>`
                        : `<div class="syfe-git__hint">所选目录不在 Git 仓库里。换一个目录,或点右上角文件夹图标手动指定。</div>`;
                    return;
                }
                if (self._tab === "changes") renderChanges();
                else renderLog();
            };

            // 读状态 + 分支 + 历史(历史只在切到历史页时才拉,省一次 git 调用)
            const reload = async (withLog = false) => {
                if (!self._root) { render(); return; }
                setBusy(true, "读取仓库状态…");
                try {
                    const pathspec = pathspecFor(self._root);
                    const [st, br, subs] = await Promise.all([
                        gitLocalStatus(self._root, pathspec ? {pathspec} : {}),
                        gitLocalBranches(self._root).catch(() => [] as GitBranch[]),
                        gitLocalSubmodules(self._root, {scope: pathspec}).catch(() => [] as GitSubmodule[]),
                    ]);
                    self._status = st;
                    self._branches = br;
                    self._submodules = subs;
                    if (withLog || self._tab === "log") {
                        self._log = await gitLocalLog(self._root, {limit: 50}).catch(() => [] as GitLogEntry[]);
                    }
                    self._busy = false;
                    render();
                } catch (e) {
                    fail(e);
                }
            };

            const selectRepo = async (path: string) => {
                setBusy(true, "定位仓库…");
                const root = await findRepoRoot(path);
                self._root = root;
                self._pendingPath = root ? null : path;
                self._status = null;
                self._log = [];
                self._submodules = [];
                repoSel.title = root || path;
                if (!root) {
                    self._busy = false;
                    render();
                    return;
                }
                await reload(true);
            };

            // 提交信息框回车提交(Ctrl+Enter 换行);Shift+Enter 也换行
            msgEl.addEventListener("keydown", (ev: KeyboardEvent) => {
                if (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
                    ev.preventDefault();
                    void doCommit();
                }
            });

            const commitNow = async (withSync: boolean) => {
                if (!self._root || self._busy) return;
                const msg = msgEl.value.trim();
                const amend = amendBox.checked;
                if (!msg && !amend) { showMessage("请填写提交信息", 3000, "info"); return; }
                const st = self._status;
                const hasStaged = !!st && st.entries.some(e => e.staged);
                if (!hasStaged && (!amend || !msg)) {
                    showMessage("没有已暂存的改动。先点行末 + 暂存,或「全部暂存」", 4000, "info");
                    return;
                }
                setBusy(true, withSync ? "提交并同步中…" : "提交中…");
                try {
                    await gitLocalCommit(self._root, msg, {amend});
                    msgEl.value = "";
                    amendBox.checked = false;
                    if (withSync) {
                        // 提交完成后的拉取/推送失败不能把已提交说成没提交
                        try {
                            const pathspec = pathspecFor(self._root);
                            await gitLocalPull(self._root, {
                                rebase: true,
                                updateSubmodules: updateSubsEnabled(),
                                pathspec,
                            });
                            await gitLocalPushCurrent(self._root, {
                                pushSubmodules: updateSubsEnabled(),
                                pathspec,
                            });
                        } catch (syncErr) {
                            showMessage(`已提交，但同步未完成：${String((syncErr as Error)?.message || syncErr)}`, 6000, "error");
                            await reload(true).catch(() => {});
                            return;
                        }
                        showMessage("已提交并同步", 2500, "info");
                    } else {
                        showMessage(amend ? "已修正上次提交" : "已提交", 2000, "info");
                    }
                    await reload(true);
                } catch (e) { fail(e); }
            };

            const doCommit = () => commitNow(false);

            const doFetch = async () => {
                if (!self._root || self._busy) return;
                setBusy(true, "获取远端更新…");
                try {
                    await gitLocalFetch(self._root);
                    showMessage("已获取远端更新", 2500, "info");
                    await reload(true);
                } catch (e) { fail(e); }
            };

            const discardEntries = (entries: GitStatusEntry[], title: string, detail: string) => {
                if (!self._root || entries.length === 0) return;
                confirm(title, detail, () => {
                    void (async () => {
                        const root = self._root!;
                        const tracked = entries.filter(e => !e.untracked).map(e => e.path);
                        const untracked = entries.filter(e => e.untracked).map(e => e.path);
                        setBusy(true, "丢弃改动中…");
                        try {
                            if (tracked.length) await gitLocalDiscard(root, tracked, false);
                            if (untracked.length) await gitLocalDiscard(root, untracked, true);
                            showMessage("已丢弃改动", 2500, "info");
                            await reload(true);
                        } catch (e) { fail(e); }
                    })();
                }, () => {});
            };

            const editGitignore = () => {
                if (!self._root) return;
                const root = self._root;
                void (async () => {
                    let content = "";
                    try {
                        content = await gitLocalReadGitignore(root);
                    } catch (e) {
                        showMessage(String((e as Error)?.message || e), 5000, "error");
                        return;
                    }
                    const d = new Dialog({
                        title: "编辑 .gitignore",
                        content: `<div class="b3-dialog__content" style="padding:12px;">
                            <div class="b3-label__text" style="margin-bottom:8px;">每行一个忽略规则（相对仓库根目录），保存后立即生效。</div>
                            <textarea class="b3-text-field fn__block syfe-git__gi-input" rows="12" spellcheck="false" placeholder="node_modules/&#10;*.log" style="font-family:var(--b3-font-family-code, monospace);resize:vertical;"></textarea>
                            <div style="margin-top:12px;text-align:right;"><button class="b3-button syfe-git__gi-ok">保存</button></div>
                        </div>`,
                        width: "520px",
                    });
                    const ta = d.element.querySelector(".syfe-git__gi-input") as HTMLTextAreaElement;
                    ta.value = content;
                    ta.focus();
                    d.element.querySelector(".syfe-git__gi-ok")!.addEventListener("click", () => {
                        const body = ta.value;
                        d.destroy();
                        void (async () => {
                            setBusy(true, "保存 .gitignore…");
                            try {
                                await gitLocalWriteGitignore(root, body);
                                showMessage("已保存 .gitignore", 2500, "info");
                                await reload(true);
                            } catch (e) { fail(e); }
                        })();
                    });
                })();
            };

            const manageRemotes = () => {
                if (!self._root) return;
                const root = self._root;
                const d = new Dialog({
                    title: "远端管理",
                    content: `<div class="b3-dialog__content" style="padding:12px;">
                        <div class="b3-label__text" style="margin-bottom:8px;">已配置的远端（可修改地址或删除）</div>
                        <div class="syfe-git__rm-list"></div>
                        <div class="b3-label__text" style="margin:12px 0 8px;">添加远端</div>
                        <div class="syfe-git__rm-add">
                            <input class="b3-text-field syfe-git__rm-name" placeholder="名称，如 origin" />
                            <input class="b3-text-field fn__flex-1 syfe-git__rm-url" placeholder="https://... 或 git@..." />
                        </div>
                        <div style="margin-top:12px;text-align:right;"><button class="b3-button syfe-git__rm-add-btn">添加</button></div>
                    </div>`,
                    width: "560px",
                });
                const listEl = d.element.querySelector(".syfe-git__rm-list") as HTMLElement;
                const nameInput = d.element.querySelector(".syfe-git__rm-name") as HTMLInputElement;
                const urlInput = d.element.querySelector(".syfe-git__rm-url") as HTMLInputElement;
                const renderList = (list: {name: string; url: string}[]) => {
                    if (list.length === 0) {
                        listEl.innerHTML = `<div class="syfe-git__hint">还没有配置远端</div>`;
                        return;
                    }
                    listEl.innerHTML = list.map(r => `
                        <div class="syfe-git__rm-row" data-remote="${esc(r.name)}">
                            <span class="syfe-git__rm-label" title="${esc(r.name)}">${esc(r.name)}</span>
                            <input class="b3-text-field fn__flex-1 syfe-git__rm-url-input" value="${esc(r.url)}" spellcheck="false" />
                            <button class="b3-button b3-button--outline syfe-git__rm-save" title="保存地址">保存</button>
                            <button class="b3-button b3-button--outline syfe-git__rm-del" title="删除远端">删除</button>
                        </div>`).join("");
                };
                const refresh = async (): Promise<void> => {
                    try {
                        renderList(await gitLocalRemotes(root));
                    } catch (e) {
                        listEl.innerHTML = `<div class="syfe-git__hint syfe-git__hint--error">${esc(String((e as Error)?.message || e))}</div>`;
                    }
                };
                d.element.querySelector(".syfe-git__rm-add-btn")!.addEventListener("click", () => {
                    const name = nameInput.value.trim();
                    const url = urlInput.value.trim();
                    if (!name || !url) { showMessage("请填写远端名称和地址", 3000, "info"); return; }
                    void (async () => {
                        try {
                            await gitLocalAddRemote(root, name, url);
                            nameInput.value = "";
                            urlInput.value = "";
                            showMessage(`已添加远端 ${name}`, 2500, "info");
                            await refresh();
                            void reload();
                        } catch (e) {
                            showMessage(String((e as Error)?.message || e), 5000, "error");
                        }
                    })();
                });
                listEl.addEventListener("click", (ev: MouseEvent) => {
                    const target = ev.target as HTMLElement;
                    const btn = target.closest("button") as HTMLButtonElement | null;
                    const row = target.closest(".syfe-git__rm-row") as HTMLElement | null;
                    if (!btn || !row) return;
                    const name = row.dataset.remote || "";
                    if (!name) return;
                    if (btn.classList.contains("syfe-git__rm-save")) {
                        const input = row.querySelector(".syfe-git__rm-url-input") as HTMLInputElement | null;
                        const url = input?.value.trim() || "";
                        if (!url) { showMessage("远端地址不能为空", 3000, "info"); return; }
                        void (async () => {
                            try {
                                await gitLocalSetRemoteUrl(root, name, url);
                                showMessage(`已更新远端 ${name}`, 2500, "info");
                                await refresh();
                                void reload();
                            } catch (e) {
                                showMessage(String((e as Error)?.message || e), 5000, "error");
                            }
                        })();
                    } else if (btn.classList.contains("syfe-git__rm-del")) {
                        confirm("删除远端", `确定删除远端「${name}」吗？只会移除本地仓库里的远端配置，不影响远端服务器。`, () => {
                            void (async () => {
                                try {
                                    await gitLocalRemoveRemote(root, name);
                                    showMessage(`已删除远端 ${name}`, 2500, "info");
                                    await refresh();
                                    void reload();
                                } catch (e) {
                                    showMessage(String((e as Error)?.message || e), 5000, "error");
                                }
                            })();
                        }, () => {});
                    }
                });
                void refresh();
            };

            const cloneRepoDialog = () => {
                const d = new Dialog({
                    title: "克隆远端仓库",
                    content: `<div class="b3-dialog__content" style="padding:12px;">
                        <div class="b3-label__text" style="margin-bottom:8px;">仓库地址</div>
                        <input class="b3-text-field fn__block syfe-git__clone-url" placeholder="https://github.com/owner/repo.git" spellcheck="false" />
                        <div class="b3-label__text" style="margin:12px 0 8px;">目标目录（必须不存在，父目录自动创建）</div>
                        <input class="b3-text-field fn__block syfe-git__clone-dest" placeholder="E:/path/to/new-repo" spellcheck="false" />
                        <div class="syfe-git__hint" style="margin-top:8px;">支持 https / git / ssh / file 地址；浅克隆（--depth 1）。</div>
                        <div style="margin-top:12px;text-align:right;"><button class="b3-button syfe-git__clone-ok">克隆</button></div>
                    </div>`,
                    width: "520px",
                });
                const urlEl = d.element.querySelector(".syfe-git__clone-url") as HTMLInputElement;
                const destEl = d.element.querySelector(".syfe-git__clone-dest") as HTMLInputElement;
                urlEl.focus();
                const ok = () => {
                    const url = urlEl.value.trim();
                    const dest = destEl.value.trim();
                    if (!url || !dest) { showMessage("请填写仓库地址和目标目录", 3000, "info"); return; }
                    d.destroy();
                    void (async () => {
                        setBusy(true, "克隆远端仓库…");
                        try {
                            await cloneGitRepo(url, dest);
                            showMessage("克隆完成", 2500, "info");
                            await selectRepo(dest);
                        } catch (e) { fail(e); }
                    })();
                };
                d.element.querySelector(".syfe-git__clone-ok")!.addEventListener("click", ok);
                destEl.addEventListener("keydown", (ev: KeyboardEvent) => { if (ev.key === "Enter") ok(); });
            };

            const deleteBranch = () => {
                if (!self._root) return;
                const locals = (self._branches || []).filter(b => !b.remote && !b.current);
                if (locals.length === 0) { showMessage("没有可删除的其他本地分支", 3000, "info"); return; }
                const d = new Dialog({
                    title: "删除本地分支",
                    content: `<div class="b3-dialog__content" style="padding:12px;">
                        <div class="b3-label__text" style="margin-bottom:8px;">选择要删除的本地分支(当前分支不能删除)</div>
                        <select class="b3-select fn__block syfe-git__db-select">${locals.map(b => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join("")}</select>
                        <div style="margin-top:12px;text-align:right;"><button class="b3-button syfe-git__db-ok">删除</button></div>
                    </div>`,
                    width: "420px",
                });
                const sel = d.element.querySelector(".syfe-git__db-select") as HTMLSelectElement;
                d.element.querySelector(".syfe-git__db-ok")!.addEventListener("click", () => {
                    const name = sel.value;
                    if (!name) return;
                    d.destroy();
                    const run = (force: boolean) => {
                        void (async () => {
                            setBusy(true, `删除分支 ${name}…`);
                            try {
                                await gitLocalDeleteBranch(self._root!, name, force);
                                showMessage(`已删除分支 ${name}`, 2500, "info");
                                await reload(true);
                            } catch (e) {
                                const msg = String((e as Error)?.message || e);
                                if (!force && /not fully merged/i.test(msg)) {
                                    confirm("分支尚未合并", `分支「${name}」还有未合并的提交，强制删除会丢失这些提交。仍要删除吗?`, () => run(true), () => { void reload(true); });
                                } else {
                                    await reload(true).catch(() => {});
                                    fail(e);
                                }
                            }
                        })();
                    };
                    confirm("删除分支", `确定删除本地分支「${name}」吗?`, () => run(false), () => {});
                });
            };

            const doPush = async () => {
                if (!self._root || self._busy) return;
                setBusy(true, "推送中…");
                try {
                    const pathspec = pathspecFor(self._root);
                    await gitLocalPushCurrent(self._root, {
                        pushSubmodules: updateSubsEnabled(),
                        pathspec,
                    });
                    showMessage("推送完成", 2500, "info");
                    await reload();
                } catch (e) { fail(e); }
            };

            const doPull = async () => {
                if (!self._root || self._busy) return;
                setBusy(true, "拉取中…");
                try {
                    const pathspec = pathspecFor(self._root);
                    await gitLocalPull(self._root, {
                        updateSubmodules: updateSubsEnabled(),
                        pathspec,
                    });
                    showMessage("拉取完成", 2500, "info");
                    await reload(true);
                } catch (e) {
                    // 拉取失败往往已经改了仓库状态(最常见:合并冲突)。
                    // 必须把状态读回来,否则用户看不到冲突文件、无从下手
                    showMessage(String((e as Error)?.message || e), 6000, "error");
                    await reload(true).catch(() => fail(e));
                }
            };

            const doMergeAbort = () => {
                if (!self._root) return;
                confirm("中止合并", "确定中止本次合并吗?工作区会回到合并前的状态,合并带来的改动全部丢弃。", () => {
                    void (async () => {
                        setBusy(true, "中止合并…");
                        try {
                            await gitLocalMergeAbort(self._root!);
                            showMessage("已中止合并", 2500, "info");
                            await reload(true);
                        } catch (e) { fail(e); }
                    })();
                }, () => {});
            };

            const openPathPicker = () => {
                const d = new Dialog({
                    title: "打开 Git 仓库",
                    content: `<div class="b3-dialog__content" style="padding:12px;">
                        <div class="b3-label__text" style="margin-bottom:8px;">填写仓库内任意文件或文件夹的绝对路径</div>
                        <input class="b3-text-field fn__block syfe-git__path-input" placeholder="E:/path/to/repo" />
                        <div style="margin-top:12px;display:flex;align-items:center;justify-content:space-between;gap:8px;">
                            <span class="syfe-git__link syfe-git__pick-clone-link">克隆远端仓库…</span>
                            <button class="b3-button syfe-git__path-ok">打开</button>
                        </div>
                    </div>`,
                    width: "480px",
                });
                const input = d.element.querySelector(".syfe-git__path-input") as HTMLInputElement;
                input.focus();
                const ok = () => {
                    const v = input.value.trim();
                    if (!v) return;
                    d.destroy();
                    void selectRepo(v);
                };
                d.element.querySelector(".syfe-git__path-ok")!.addEventListener("click", ok);
                d.element.querySelector(".syfe-git__pick-clone-link")!.addEventListener("click", () => { d.destroy(); cloneRepoDialog(); });
                input.addEventListener("keydown", (ev: KeyboardEvent) => { if (ev.key === "Enter") ok(); });
            };

            const newBranch = () => {
                if (!self._root) return;
                const d = new Dialog({
                    title: "新建分支",
                    content: `<div class="b3-dialog__content" style="padding:12px;">
                        <div class="b3-label__text" style="margin-bottom:8px;">从当前 HEAD 新建并切换</div>
                        <input class="b3-text-field fn__block syfe-git__nb-input" placeholder="feature/xxx" />
                        <div style="margin-top:12px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                            <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
                                <span class="syfe-git__link syfe-git__delbranch-link">删除已有分支…</span>
                                <span class="syfe-git__link syfe-git__gitignore-link">编辑 .gitignore…</span>
                                <span class="syfe-git__link syfe-git__remotes-link">远端管理…</span>
                                <span class="syfe-git__link syfe-git__newclone-link">克隆仓库…</span>
                            </div>
                            <button class="b3-button syfe-git__nb-ok">创建</button>
                        </div>
                    </div>`,
                    width: "520px",
                });
                const input = d.element.querySelector(".syfe-git__nb-input") as HTMLInputElement;
                input.focus();
                const ok = () => {
                    const name = input.value.trim();
                    if (!name) return;
                    d.destroy();
                    void (async () => {
                        setBusy(true, "创建分支…");
                        try {
                            await gitLocalCheckout(self._root!, name, true);
                            showMessage(`已切换到 ${name}`, 2500, "info");
                            await reload();
                        } catch (e) { fail(e); }
                    })();
                };
                d.element.querySelector(".syfe-git__nb-ok")!.addEventListener("click", ok);
                d.element.querySelector(".syfe-git__delbranch-link")!.addEventListener("click", () => { d.destroy(); deleteBranch(); });
                d.element.querySelector(".syfe-git__gitignore-link")!.addEventListener("click", () => { d.destroy(); editGitignore(); });
                d.element.querySelector(".syfe-git__remotes-link")!.addEventListener("click", () => { d.destroy(); manageRemotes(); });
                d.element.querySelector(".syfe-git__newclone-link")!.addEventListener("click", () => { d.destroy(); cloneRepoDialog(); });
                input.addEventListener("keydown", (ev: KeyboardEvent) => { if (ev.key === "Enter") ok(); });
            };

            const updateSubmodules = async (onePath?: string) => {
                if (!self._root || self._busy) return;
                const root = self._root;
                setBusy(true, onePath ? `更新子模块 ${onePath}…` : "更新子模块…");
                try {
                    const pathspec = onePath || pathspecFor(root);
                    await gitLocalUpdateSubmodules(root, {
                        remote: true,
                        merge: true,
                        recursive: true,
                        pathspec,
                    });
                    showMessage(onePath ? `已更新子模块 ${onePath}` : "已更新全部子模块", 2500, "info");
                    await reload(true);
                } catch (e) { fail(e); }
            };

            const clickHandler = (e: MouseEvent) => {
                const target = e.target as HTMLElement;
                const subUpdate = target.closest("[data-submodule-update]") as HTMLElement | null;
                if (subUpdate && self._root && !self._busy) {
                    const sub = self._submodules?.[Number(subUpdate.dataset.submoduleUpdate)];
                    if (sub) void updateSubmodules(sub.path);
                    return;
                }
                const mini = target.closest("[data-mini]") as HTMLElement | null;
                if (mini && self._root && !self._busy) {
                    const row = mini.closest(".syfe-git__row") as HTMLElement | null;
                    const entry = self._status?.entries[Number(row?.dataset.idx)];
                    if (!entry) return;
                    const miniAction = mini.dataset.mini;
                    if (miniAction === "discard") {
                        discardEntries([entry], "丢弃改动", entry.untracked
                            ? `确定删除未跟踪文件「${entry.path}」吗？此操作不可恢复。`
                            : `确定丢弃「${entry.path}」的暂存区与工作区改动，还原到上次提交吗？此操作不可恢复。`);
                        return;
                    }
                    if (miniAction === "ignore") {
                        void (async () => {
                            setBusy(true, "写入 .gitignore…");
                            try {
                                const added = await gitLocalAddIgnore(self._root!, entry.path);
                                showMessage(added ? `已把 ${entry.path} 加入 .gitignore` : `${entry.path} 已在 .gitignore 中`, 2500, "info");
                                await reload();
                            } catch (err) { fail(err); }
                        })();
                        return;
                    }
                    if (miniAction === "merge3") {
                        if (!entry.conflicted) return;
                        const paths = (self._status?.entries || []).filter(x => x.conflicted).map(x => x.path);
                        openGitConflictDialog(plugin as any, {
                            root: self._root!,
                            paths: paths.length ? paths : [entry.path],
                            initialPath: entry.path,
                            onDone: () => { void reload(); },
                        });
                        return;
                    }
                    void (async () => {
                        setBusy(true, miniAction === "stage" ? "暂存中…" : "取消暂存…");
                        try {
                            if (miniAction === "stage") await gitLocalStage(self._root!, [entry.path]);
                            else await gitLocalUnstage(self._root!, [entry.path]);
                            await reload();
                        } catch (err) { fail(err); }
                    })();
                    return;
                }
                const vscodeEl = target.closest("[data-vscode-log]") as HTMLElement | null;
                if (vscodeEl && self._root) {
                    const c = self._log?.[Number(vscodeEl.dataset.vscodeLog)];
                    if (!c) return;
                    if (vscodeEl.dataset.busy === "1") return;
                    vscodeEl.dataset.busy = "1";
                    void openGitCommitDiffInVSCode(self._root, c.sha, c.short).finally(() => {
                        delete vscodeEl.dataset.busy;
                    });
                    return;
                }
                const commitRow = target.closest("[data-log]") as HTMLElement | null;
                if (commitRow && self._root) {
                    const c = self._log?.[Number(commitRow.dataset.log)];
                    if (!c) return;
                    void (async () => {
                        try {
                            const text = await gitLocalShow(self._root!, c.sha);
                            openGitDiffDialog(`${c.short} ${c.subject}`, text, `${c.author} · ${c.date}`);
                        } catch (err) { fail(err); }
                    })();
                    return;
                }
                const row = target.closest(".syfe-git__row") as HTMLElement | null;
                if (row && self._root) {
                    const entry = self._status?.entries[Number(row.dataset.idx)];
                    if (!entry) return;
                    if (entry.conflicted) {
                        const repoRoot = self._root.replace(/\\/g, "/").replace(/\/+$/, "");
                        openMarkdownTab(plugin as any, `${repoRoot}/${entry.path}`);
                        return;
                    }
                    void (async () => {
                        try {
                            const stagedOnly = entry.staged && !entry.unstaged;
                            const text = await gitLocalDiff(self._root!, {
                                staged: stagedOnly,
                                path: entry.path,
                                untracked: entry.untracked,
                            });
                            openGitDiffDialog(entry.path, text, stagedOnly ? "已暂存的改动" : entry.untracked ? "未跟踪文件" : "工作区改动");
                        } catch (err) { fail(err); }
                    })();
                    return;
                }
                const tab = target.closest("[data-tab]") as HTMLElement | null;
                if (tab) {
                    self._tab = tab.dataset.tab as "changes" | "log";
                    if (self._tab === "log" && self._root && (self._log || []).length === 0) void reload(true);
                    else render();
                    return;
                }
                const actionEl = target.closest("[data-action]") as HTMLElement | null;
                if (!actionEl) return;
                const action = actionEl.dataset.action;
                if (action === "refresh") { renderRepoOptions(); void reload(true); }
                else if (action === "pick-path") openPathPicker();
                else if (action === "push") void doPush();
                else if (action === "pull") void doPull();
                else if (action === "fetch") void doFetch();
                else if (action === "new-branch") newBranch();
                else if (action === "init-repo" && self._pendingPath && !self._busy) {
                    const target = self._pendingPath;
                    void (async () => {
                        setBusy(true, "初始化 Git 仓库…");
                        try {
                            await gitLocalInit(target);
                            showMessage("已初始化 Git 仓库", 2500, "info");
                            await selectRepo(target);
                        } catch (err) { fail(err); }
                    })();
                }
                else if (action === "discard-all" && self._root && self._status) {
                    const walkable = self._status.entries.filter(e => !e.conflicted);
                    const conflicts = self._status.entries.length - walkable.length;
                    if (walkable.length === 0) return;
                    const trackedCount = walkable.filter(e => !e.untracked).length;
                    const untrackedCount = walkable.length - trackedCount;
                    discardEntries(walkable, "丢弃全部改动",
                        `将丢弃 ${trackedCount} 个已跟踪文件的暂存与工作区改动${untrackedCount ? `，并删除 ${untrackedCount} 个未跟踪文件` : ""}。此操作不可恢复。`
                        + (conflicts ? ` 另有 ${conflicts} 个冲突文件不会处理，请先中止合并。` : ""));
                }
                else if (action === "merge-abort") doMergeAbort();
                else if (action === "merge-panel" && self._root && self._status) {
                    const conflicts = self._status.entries.filter(e => e.conflicted).map(e => e.path);
                    if (conflicts.length) {
                        openGitConflictDialog(plugin as any, {
                            root: self._root,
                            paths: conflicts,
                            onDone: () => { void reload(); },
                        });
                    }
                }
                else if (action === "merge-help" && self._root && self._status) {
                    const conflicts = self._status.entries.filter(e => e.conflicted).map(e => e.path);
                    const repoRoot = self._root.replace(/\\/g, "/").replace(/\/+$/, "");
                    openGitMergeHelpDialog({
                        conflicts,
                        onOpen: rel => openMarkdownTab(plugin as any, `${repoRoot}/${rel.replace(/^\/+/, "")}`),
                    });
                }
                else if (action === "submodule-update") void updateSubmodules();
                else if (action === "commit") void doCommit();
                else if (action === "stage-all" && self._root) {
                    const paths = self._status!.entries.filter(x => !x.staged || x.conflicted).map(x => x.path);
                    if (paths.length === 0) return;
                    void (async () => {
                        setBusy(true, "暂存中…");
                        try { await gitLocalStage(self._root!, paths); await reload(); } catch (err) { fail(err); }
                    })();
                } else if (action === "unstage-all" && self._root) {
                    const paths = self._status!.entries.filter(x => x.staged).map(x => x.path);
                    if (paths.length === 0) return;
                    void (async () => {
                        setBusy(true, "取消暂存…");
                        try { await gitLocalUnstage(self._root!, paths); await reload(); } catch (err) { fail(err); }
                    })();
                }
            };
            this._clickHandler = clickHandler;
            this.element.addEventListener("click", clickHandler);

            // 提交 / 提交并同步按钮没有 data-action(它们在 commitbar 里),单独挂
            const commitBtn = this.element.querySelector(".syfe-git__commit") as HTMLElement;
            commitBtn.addEventListener("click", () => void doCommit());
            const commitSyncBtn = this.element.querySelector(".syfe-git__commit-sync") as HTMLElement | null;
            if (commitSyncBtn) commitSyncBtn.addEventListener("click", () => void commitNow(true));

            const changeHandler = (e: Event) => {
                const el = e.target as HTMLElement;
                if (el === repoSel) {
                    const v = Number(repoSel.value);
                    if (v === -1) { openPathPicker(); return; }
                    const path = self._candidates?.[v];
                    if (path) void selectRepo(path);
                    return;
                }
                if (el === branchSel) {
                    const name = branchSel.value;
                    if (!name || !self._root) return;
                    const cur = self._status?.branch;
                    if (name === cur) return;
                    const dirty = (self._status?.entries.length || 0) > 0;
                    const go = () => {
                        void (async () => {
                            setBusy(true, "切换分支…");
                            try {
                                await gitLocalCheckout(self._root!, name, false, {recurseSubmodules: recurseCheckoutEnabled()});
                                showMessage(`已切换到 ${name}`, 2500, "info");
                                await reload(true);
                            } catch (err) { fail(err); }
                        })();
                    };
                    // 带着未提交改动切分支可能失败或把改动带过去,先说清楚
                    if (dirty) confirm("切换分支", `当前有 ${self._status!.entries.length} 处未提交改动,切换分支可能失败或把改动带到新分支。仍要切换到「${name}」吗?`, go, () => { renderBranches(); });
                    else go();
                }
            };
            this._changeHandler = changeHandler;
            repoSel.addEventListener("change", changeHandler);
            branchSel.addEventListener("change", changeHandler);

            const mountHandler = () => { renderRepoOptions(); };
            this._mountHandler = mountHandler;
            window.addEventListener(MOUNT_TREE_CHANGED_EVENT, mountHandler);

            // 右键菜单「打开 Git 面板」:定位到指定路径所属仓库
            const openHandler = (ev: Event) => {
                const path = String((ev as CustomEvent).detail?.path || "");
                if (path) void selectRepo(path);
            };
            this._openHandler = openHandler;
            window.addEventListener(GIT_OPEN_EVENT, openHandler);

            renderRepoOptions();
            void (async () => {
                if (!(await isGitLocalAvailable())) {
                    bodyEl.innerHTML = `<div class="syfe-git__hint syfe-git__hint--error">找不到 git 命令。请确认已安装 Git(Windows 安装 Git for Windows 即可，会自动从 PATH、注册表和常见安装目录查找)。</div>`;
                    return;
                }
                const first = self._candidates?.[0];
                if (first) await selectRepo(first);
                else render();
            })();
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: GitDockInstance) {
            if (this._toolbar) {
                this._toolbar.destroy();
                this._toolbar = undefined;
            }
            if (this._clickHandler) this.element.removeEventListener("click", this._clickHandler);
            if (this._mountHandler) window.removeEventListener(MOUNT_TREE_CHANGED_EVENT, this._mountHandler);
            if (this._openHandler) window.removeEventListener(GIT_OPEN_EVENT, this._openHandler);
            this._clickHandler = undefined;
            this._changeHandler = undefined;
            this._mountHandler = undefined;
            this._openHandler = undefined;
            this._candidates = undefined;
            this._root = undefined;
            this._pendingPath = undefined;
            this._status = undefined;
            this._log = undefined;
            this._branches = undefined;
            this._submodules = undefined;
        },
    };
}