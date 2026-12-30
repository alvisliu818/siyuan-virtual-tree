// 文件夹状态详情窗口（参考 Syncthing GET /rest/db/status 与 Syncthing Android FolderStatus /
// RestApi.getFolderStatus）：展示每轮预览/同步后记录的最新状态快照，并可强制刷新文件夹健康检查。
//
// 文件级协议不产生目录/符号链接与块级版本序列，因此只展示本插件真实记录的字段，
// 并在窗口内明确说明数据来源与不适用字段。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {createLanSyncConflictMergeIo, discoverLanSyncConflictCopies, parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {
    formatLanFolderStatusBytes,
    formatLanFolderStatusTime,
    getLanFolderStatusSnapshot,
    lanFolderStatusLocalDiffers,
    lanFolderStatusStateLabel,
    lanFolderStatusTriggerLabel,
    type LanFolderStatusSnapshot,
} from "../api/lan-sync-folder-status";
import {getLanFolderHealth, lanFolderHealthLabel, refreshLanFolderHealth} from "../api/lan-sync-health";
import {
    advanceConflictResolutionProgress,
    conflictCopyStatusText,
    createConflictResolutionProgress,
    formatConflictResolutionProgress,
    isConflictMergeTextPath,
    type ConflictResolutionProgress,
} from "../utils/sync-conflict-merge";
import {deviceLocalRoot} from "../utils/sync-root";
import {openSyncConflictMergeDialog} from "./sync-conflict-merge-dialog";
import {attachDialogHost} from "../tabs/dialog-host-tab";

interface LanFolderStatusDialogPlugin extends Plugin {
    app: any;
    name: string;
    config: any;
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function directionLabel(direction: string): string {
    if (direction === "push") return "仅推送（本机 → 对端）";
    if (direction === "pull") return "仅拉取（对端 → 本机）";
    return "双向";
}

function card(key: string, title: string, icon: string, body: string): string {
    return `<section class="syfe-lanfolderstatus__card" data-folder-status-card="${esc(key)}">
        <div class="syfe-lanfolderstatus__card-head">
            <svg><use xlink:href="${icon}"></use></svg>
            <b>${esc(title)}</b>
        </div>
        <div class="syfe-lanfolderstatus__card-body">${body}</div>
    </section>`;
}

function kv(label: string, value: string, title?: string): string {
    return `<div class="syfe-lanfolderstatus__kv"><span>${esc(label)}</span><b${title ? ` title="${esc(title)}"` : ""}>${esc(value)}</b></div>`;
}

/** 0.6.958：文件夹状态弹窗存活且已挂载时允许渲染、提示与回调写回。 */
export function lanFolderStatusUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.958：文件夹状态刷新仅允许存活弹窗的最新一次请求写回。 */
export function lanFolderStatusLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 测试用：0.6.958 文件夹状态弹窗生命周期与刷新/冲突处理门控（8 项）。 */
export function lanFolderStatusDialogLifecycle0958ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks = [
        {name: "文件夹状态弹窗存活且挂载时允许渲染", pass: lanFolderStatusUiApplies(true, true) === true},
        {name: "文件夹状态弹窗关闭或脱离后渲染跳过", pass: lanFolderStatusUiApplies(false, true) === false && lanFolderStatusUiApplies(true, false) === false},
        {name: "文件夹状态刷新存活且最新序号时允许写回", pass: lanFolderStatusLoadApplies(true, 2, 2) === true},
        {name: "文件夹状态刷新关闭或旧序号晚到时不写回", pass: lanFolderStatusLoadApplies(false, 2, 2) === false && lanFolderStatusLoadApplies(true, 1, 2) === false},
        {name: "扫描冲突副本存活且挂载时允许提示与渲染", pass: lanFolderStatusUiApplies(true, true) === true},
        {name: "扫描冲突副本关闭或脱离后跳过提示与渲染", pass: lanFolderStatusUiApplies(false, true) === false && lanFolderStatusUiApplies(true, false) === false},
        {name: "冲突合并进度回调仅在存活且挂载时渲染", pass: lanFolderStatusUiApplies(true, true) === true && lanFolderStatusUiApplies(false, true) === false},
        {name: "冲突全部处理完成关闭后不写回不提示", pass: lanFolderStatusUiApplies(false, true) === false && lanFolderStatusUiApplies(true, false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanFolderStatusDialog(plugin: LanFolderStatusDialogPlugin, initialTaskId?: string): Dialog {
    let tasks: LanSyncTask[] = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    let currentTaskId = initialTaskId && tasks.some(t => t.id === initialTaskId) ? initialTaskId : (tasks[0]?.id || "");
    let checking = false;
    let scanningConflicts = false;
    let closed = false;
    let loadSeq = 0;
    const conflictProgressByTask: Record<string, ConflictResolutionProgress> = {};

    const content = `
        <div class="syfe-lanfolderstatus">
            <div class="syfe-lanfolderstatus__banner">
                <svg><use xlink:href="#iconInfo"></use></svg>
                <div>
                    <b>文件夹状态（参考 /rest/db/status）</b>
                    <p>每轮「计划同步」或同步结束后记录最新状态：状态、状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度、忽略规则数、无效文件名、冲突副本数、仅拉取未回传、失败项与文件夹健康/监听异常。出错且无本轮统计时沿用上一次扫描统计。本插件为文件级同步，不记录目录/符号链接与块级版本序列（参考 /rest/db/status 与 安卓端 FolderStatus / RestApi.getFolderStatus）。</p>
                </div>
            </div>
            <div class="syfe-lanfolderstatus__bar">
                <select class="b3-select" id="syfe-lanfolderstatus-task" data-folder-status-task title="选择要查看状态的同步任务"></select>
                <span class="syfe-lanfolderstatus__meta" id="syfe-lanfolderstatus-meta" data-folder-status-meta></span>
            </div>
            <div class="syfe-lanfolderstatus__err fn__none" id="syfe-lanfolderstatus-err" data-folder-status-error></div>
            <div class="syfe-lanfolderstatus__scroll">
                <div class="syfe-lanfolderstatus__grid" id="syfe-lanfolderstatus-body" data-folder-status-body></div>
            </div>
            <div class="syfe-lanfolderstatus__foot">
                <span class="syfe-lanfolderstatus__foot-hint">数据来自本机 localStorage 中最近一次预览/同步快照，不含令牌；“刷新”会重新检查文件夹健康并读取最新快照。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lanfolderstatus-conflicts" data-folder-status-conflicts title="扫描本机同步目录中的历史冲突副本，并在冲突合并窗口逐块处理文本副本">
                    <svg><use xlink:href="#iconFiles"></use></svg>处理冲突副本…
                </button>
                <button class="b3-button b3-button--outline" id="syfe-lanfolderstatus-refresh" data-folder-status-refresh>
                    <svg><use xlink:href="#iconRefresh"></use></svg>刷新
                </button>
            </div>
        </div>`;

    const dialog = new Dialog({
        title: "文件夹状态",
        width: "840px",
        height: "700px",
        content,
    });
    const root = dialog.element.querySelector(".syfe-lanfolderstatus") as HTMLElement;
    const taskSel = root.querySelector("#syfe-lanfolderstatus-task") as HTMLSelectElement;
    const metaEl = root.querySelector("#syfe-lanfolderstatus-meta") as HTMLElement;
    const errEl = root.querySelector("#syfe-lanfolderstatus-err") as HTMLElement;
    const bodyEl = root.querySelector("#syfe-lanfolderstatus-body") as HTMLElement;
    const refreshBtn = root.querySelector("#syfe-lanfolderstatus-refresh") as HTMLButtonElement;
    const conflictsBtn = root.querySelector("#syfe-lanfolderstatus-conflicts") as HTMLButtonElement;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadSeq++;
        originalDestroy();
    };

    const taskOf = (id: string): LanSyncTask | undefined => tasks.find(t => t.id === id);

    const renderTaskOptions = (): void => {
        if (!lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) return;
        tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        if (!tasks.length) {
            currentTaskId = "";
            taskSel.disabled = true;
            taskSel.innerHTML = `<option value="">（暂无同步任务）</option>`;
            return;
        }
        if (!tasks.some(t => t.id === currentTaskId)) currentTaskId = tasks[0].id;
        taskSel.disabled = false;
        taskSel.innerHTML = tasks.map(t => `<option value="${esc(t.id)}"${t.id === currentTaskId ? " selected" : ""}>${esc(t.name || t.id)}</option>`).join("");
    };

    const liveView = (task: LanSyncTask, snap: LanFolderStatusSnapshot): LanFolderStatusSnapshot => {
        const view: LanFolderStatusSnapshot = {...snap};
        if (task.paused === true) {
            view.state = "paused";
            view.paused = true;
        }
        try {
            const health = getLanFolderHealth(task.id);
            if (health) {
                view.healthState = health.state;
                view.healthOk = health.ok === true && health.state === "ok";
                view.watchError = view.healthOk ? "" : (String(health.error || "") || lanFolderHealthLabel(health.state));
            }
        } catch { /* 健康状态读取失败沿用快照 */ }
        return view;
    };

    const render = (): void => {
        if (!lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const task = taskOf(currentTaskId);
        if (!task) {
            metaEl.textContent = "暂无同步任务，请先在局域网同步面板创建任务";
            errEl.classList.add("fn__none");
            bodyEl.innerHTML = `<div class="syfe-lanfolderstatus__empty">暂无同步任务</div>`;
            refreshBtn.disabled = true;
            conflictsBtn.disabled = true;
            return;
        }
        refreshBtn.disabled = checking;
        conflictsBtn.disabled = scanningConflicts;
        conflictsBtn.title = scanningConflicts
            ? "正在扫描本机同步目录中的历史冲突副本…"
            : "扫描本机同步目录中的历史冲突副本，并在冲突合并窗口逐块处理文本副本";
        const snap = getLanFolderStatusSnapshot(task.id);
        if (!snap) {
            metaEl.textContent = "尚无状态快照";
            errEl.classList.toggle("fn__none", !task.paused);
            errEl.textContent = task.paused ? "任务当前已暂停。" : "";
            bodyEl.innerHTML = `<div class="syfe-lanfolderstatus__empty">该任务还没有文件夹状态快照。请先在局域网同步面板点击「计划同步…」或「开始同步」，完成后这里会自动记录最新状态。</div>`;
            return;
        }
        const v = liveView(task, snap);
        metaEl.textContent = `第 ${v.revision} 次快照 · ${lanFolderStatusStateLabel(v.state)} · ${lanFolderStatusTriggerLabel(v.trigger, v.preview)} · ${formatLanFolderStatusTime(v.recordedAt)}`;
        const hasErr = !!(v.error || (v.phase === "error" && v.message));
        errEl.classList.toggle("fn__none", !hasErr);
        errEl.textContent = hasErr ? `最近错误：${v.error || v.message}` : "";
        const statusLines = [
            `<div class="syfe-lanfolderstatus__bigstate" data-folder-status-state="${esc(v.state)}">${esc(lanFolderStatusStateLabel(v.state))}</div>`,
            kv("触发", lanFolderStatusTriggerLabel(v.trigger, v.preview)),
            kv("记录时间", formatLanFolderStatusTime(v.recordedAt)),
            kv("状态变化", formatLanFolderStatusTime(v.stateChanged)),
            kv("快照序号", `第 ${v.revision} 次`),
            v.message ? kv("结果消息", v.message) : "",
            v.error ? kv("最近错误", v.error) : "",
        ].join("");
        const progressLines = [
            kv("完成度", `${v.completion}%`),
            `<div class="syfe-lanfolderstatus__progress"><i style="width:${Math.max(0, Math.min(100, v.completion))}%"></i></div>`,
            kv("需处理", `${v.needTotalItems} 项 / ${formatLanFolderStatusBytes(v.needBytes)}`),
            kv("其中文件", `${v.needFiles} 个`),
            kv("其中删除", `${v.needDeletes} 项`),
            kv("已同步", `${v.inSyncFiles} 个 / ${formatLanFolderStatusBytes(v.inSyncBytes)}`),
        ].join("");
        const conflictProgress = conflictProgressByTask[task.id] || null;
        const localDiffers = lanFolderStatusLocalDiffers(v);
        const localLines = [
            kv("文件数", `${v.localFiles} 个`),
            kv("总大小", formatLanFolderStatusBytes(v.localBytes)),
            kv("冲突副本", conflictCopyStatusText(v.conflictCopies || 0, conflictProgress), conflictProgress ? formatConflictResolutionProgress(conflictProgress) : undefined),
            kv("与全局对比", localDiffers ? `不一致（全局 ${v.globalFiles} 个 / ${formatLanFolderStatusBytes(v.globalBytes)}）` : "一致"),
            kv("目录", directionLabel(v.direction)),
            kv("本端路径", v.localRoot || "—", v.localRoot),
        ].join("");
        const remoteLines = [
            kv("文件数", `${v.remoteFiles} 个`),
            kv("总大小", formatLanFolderStatusBytes(v.remoteBytes)),
            kv("对端地址", v.remoteUrl || "—", v.remoteUrl),
        ].join("");
        const globalLines = [
            kv("全局文件", `${v.globalFiles} 个`),
            kv("全局总大小", formatLanFolderStatusBytes(v.globalBytes)),
            kv("全局条目", `${v.globalTotalItems} 项`),
            kv("忽略规则", `${v.ignoreRuleCount} 条${v.ignorePatterns ? "（已启用）" : ""}`),
        ].join("");
        const receiveLines = [
            kv("仅拉取未回传", `${v.receiveOnlyChangedFiles} 个 / ${formatLanFolderStatusBytes(v.receiveOnlyChangedBytes)}`),
            kv("其中本机删除", `${v.receiveOnlyChangedDeletes} 项`),
            kv("仅拉取条目合计", `${v.receiveOnlyTotalItems} 项`),
        ].join("");
        const invalidLines = [
            kv("无效文件名", `${v.invalidFiles} 个`),
            kv("无效文件大小", formatLanFolderStatusBytes(v.invalidBytes)),
        ].join("");
        const failureLines = [
            kv("失败项（pullErrors）", `${v.pullErrors} 个`),
            kv("错误计数（errors）", `${v.errors} 个`),
            kv("文件夹健康", v.healthState ? `${v.healthOk ? "正常" : "异常"}（${v.healthState}）` : "未检查"),
            kv("监听/健康异常", v.watchError || "无"),
        ].join("");
        const cards = [
            card("state", "运行状态", "#iconInfo", statusLines),
            card("progress", "同步进度", "#iconTable", progressLines),
            card("local", "本机文件", "#iconFiles", localLines),
            card("global", "全局与忽略", "#iconFilter", globalLines),
            card("receive", "仅拉取保护", "#iconEyeoff", receiveLines),
            card("invalid", "无效文件名", "#iconBug", invalidLines),
            card("failure", "失败与健康", "#iconBug", failureLines),
            card("remote", "对端清单", "#iconCloud", remoteLines),
        ];
        if (v.remoteCompletion !== undefined || v.remoteNeedFiles !== undefined || v.remoteNeedBytes !== undefined) {
            const remoteCompLines = [
                kv("对端完成度", `${v.remoteCompletion ?? 0}%`),
                `<div class="syfe-lanfolderstatus__progress"><i style="width:${Math.max(0, Math.min(100, v.remoteCompletion ?? 0))}%"></i></div>`,
                kv("对端还需", `${v.remoteNeedFiles || 0} 个 / ${formatLanFolderStatusBytes(v.remoteNeedBytes || 0)}`),
            ].join("");
            cards.splice(3, 0, card("remote-completion", "对端完成度", "#iconCloud", remoteCompLines));
        }
        if (!v.hasStats) {
            cards.unshift(`<div class="syfe-lanfolderstatus__nostats" data-folder-status-nostats="1">尚无扫描统计（任务在扫描前结束或出错），以下仅显示运行状态。</div>`);
        }
        if (localDiffers) {
            cards.unshift(`<div class="syfe-lanfolderstatus__nostats" data-folder-status-local-differs="1">本机文件夹状态与全局状态不同：本机 ${v.localFiles} 个 / ${formatLanFolderStatusBytes(v.localBytes)}，全局 ${v.globalFiles} 个 / ${formatLanFolderStatusBytes(v.globalBytes)}。可执行「开始同步」或查看待处理项；参考安卓端本地文件夹状态差异提示。</div>`);
        }
        bodyEl.innerHTML = cards.join("");
        bodyEl.dataset.folderStatusSnapshot = JSON.stringify({
            state: v.state,
            hasStats: v.hasStats,
            localFiles: v.localFiles,
            globalFiles: v.globalFiles,
            localDiffersFromGlobal: localDiffers,
            needFiles: v.needFiles,
            needDeletes: v.needDeletes,
            needTotalItems: v.needTotalItems,
            completion: v.completion,
            ignoreRuleCount: v.ignoreRuleCount,
            pullErrors: v.pullErrors,
            watchError: v.watchError,
            conflictCopies: v.conflictCopies || 0,
            conflictCopiesLive: conflictProgress ? conflictProgress.remainingPairs : (v.conflictCopies || 0),
            conflictCopiesScanTotal: conflictProgress ? conflictProgress.totalPairs : null,
            conflictResolvedThisSession: conflictProgress ? conflictProgress.resolvedPairs : 0,
            conflictResolutionProgress: conflictProgress,
        });
    };

    const refresh = async (forceHealth = true): Promise<void> => {
        if (checking || !lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const seq = ++loadSeq;
        checking = true;
        render();
        try {
            if (forceHealth) {
                tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
                try { await refreshLanFolderHealth(plugin as any, {force: true, tasks}); } catch { /* 健康检查失败不影响状态读取 */ }
                if (!lanFolderStatusLoadApplies(alive(), seq, loadSeq)) return;
            }
            // 重新读取配置，确保任务重命名/暂停后显示最新
            tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
            if (!tasks.some(t => t.id === currentTaskId)) currentTaskId = tasks[0]?.id || "";
        } catch (e) {
            if (lanFolderStatusLoadApplies(alive(), seq, loadSeq)) {
                errEl.classList.remove("fn__none");
                errEl.textContent = `刷新失败：${(e as Error)?.message || e}`;
            }
        } finally {
            if (lanFolderStatusLoadApplies(alive(), seq, loadSeq)) {
                checking = false;
                renderTaskOptions();
                render();
            }
        }
    };

    taskSel.addEventListener("change", () => {
        currentTaskId = String(taskSel.value || "");
        render();
    });
    refreshBtn.addEventListener("click", () => {
        void refresh(true);
    });
    conflictsBtn.addEventListener("click", async () => {
        if (scanningConflicts || !lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const task = taskOf(currentTaskId);
        if (!task) {
            showMessage("请先选择同步任务", 2500, "info");
            return;
        }
        const taskId = task.id;
        scanningConflicts = true;
        render();
        try {
            const found = await discoverLanSyncConflictCopies(task);
            if (!lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) return;
            if (found.error) {
                showMessage(`扫描冲突副本失败：${found.error}`, 3500, "error");
                return;
            }
            if (!found.pairs.length) {
                conflictProgressByTask[taskId] = createConflictResolutionProgress([]);
                render();
                showMessage(`任务「${task.name || task.id}」的本机同步目录中未发现历史冲突副本`, 3000, "info");
                return;
            }
            const ioRes = createLanSyncConflictMergeIo(task);
            if (!ioRes.io) {
                showMessage(ioRes.error || "未找到本端同步目录，无法处理冲突副本", 3500, "error");
                return;
            }
            const textCount = found.pairs.filter(p => p.kind === "file" && isConflictMergeTextPath(p.originalRel) && isConflictMergeTextPath(p.copyRel)).length;
            const dirCount = found.pairs.filter(p => p.kind === "directory").length;
            const otherCount = found.pairs.length - textCount - dirCount;
            const summary = `已扫描 ${found.scannedFiles} 个文件，发现 ${found.pairs.length} 个历史冲突副本：可逐块合并文本 ${textCount} 个` +
                (otherCount > 0 ? `、非文本文件 ${otherCount} 个（可用副本覆盖或保留原文件并删除副本）` : "") +
                (dirCount > 0 ? `、目录副本 ${dirCount} 个（需手动处理副本目录）` : "");
            showMessage(summary, 4500, "info");
            conflictProgressByTask[taskId] = createConflictResolutionProgress(found.pairs);
            render();
            openSyncConflictMergeDialog({
                localRoot: deviceLocalRoot(task),
                entries: found.entries,
                directoryEntries: found.pairs.filter(p => p.kind === "directory").map(p => `${p.originalRel} → ${p.copyRel}`),
                io: ioRes.io,
                onResolved: (entry, _originalPath, _copyPath, action) => {
                    const cur = conflictProgressByTask[taskId];
                    if (cur) {
                        conflictProgressByTask[taskId] = advanceConflictResolutionProgress(cur, action || "merged");
                        if (lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) render();
                    }
                    console.log("[siyuan-file-editor] 已合并历史冲突副本:", taskId, entry);
                },
                onAllResolved: () => {
                    if (!lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) return;
                    render();
                    const cur = conflictProgressByTask[taskId];
                    const dirNote = cur && cur.remainingDirectories > 0 ? `，仍有 ${cur.remainingDirectories} 个目录副本需手动处理` : "";
                    showMessage(`任务「${task.name || task.id}」可自动处理的历史冲突副本已全部处理完成${dirNote}`, 4500, "info");
                },
            });
        } catch (e: any) {
            if (lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) showMessage(`扫描冲突副本失败：${String(e?.message || e)}`, 3500, "error");
        } finally {
            scanningConflicts = false;
            if (lanFolderStatusUiApplies(alive(), !!dialog.element?.isConnected)) render();
        }
    });
    dialog.element.addEventListener("close", () => {
        closed = true;
        loadSeq++;
    });

    renderTaskOptions();
    render();
    void refresh(true);
    return attachDialogHost(plugin, dialog, "lanFolderStatus", "文件夹状态");
}