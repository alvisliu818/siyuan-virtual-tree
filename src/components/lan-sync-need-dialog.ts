// 待处理项与仅拉取清单窗口（参考 Syncthing /rest/db/need、/rest/db/remoteneed、
// /rest/db/localchanged 与 Web GUI 的 Needed / Out of Sync Items / Local Changed Files 弹窗）。
//
// 展示每轮预览/同步后保存到库外 local-state 的最新清单：
//  - 待处理项：本端按最终计划需要上传/下载/删除对端/对端已删除/冲突/跳过的路径；
//  - 对端还需：对端仍需从本端拉取或删除的路径（与摘要统计 remoteNeedFiles 同源）；
//  - 仅拉取本机变更：仅拉取保护下本机修改/新增/删除且未回传的路径。
// 文件级协议没有 progress/queued/rest 运行队列与块级字段，界面只展示真实保存的清单。
import {Dialog} from "siyuan";
import type {Plugin} from "siyuan";
import {parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {
    formatLanSyncNeedBytes,
    formatLanSyncNeedTime,
    getLanSyncNeedSnapshot,
    lanSyncLocalChangeLabel,
    lanSyncNeedActionLabel,
    lanSyncNeedTriggerLabel,
    summarizeLanSyncNeed,
    type LanSyncNeedAction,
    type LanSyncNeedSnapshot,
    type LanSyncLocalChangeKind,
} from "../api/lan-sync-need";
import {attachDialogHost} from "../tabs/dialog-host-tab";

interface LanNeedDialogPlugin extends Plugin {
    app: any;
    name: string;
    config: any;
}

type NeedTab = "need" | "remoteNeed" | "localChanged";

const MAX_RENDER_ROWS = 500;

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function actionClass(action: string): string {
    if (action === "upload" || action === "download") return "is-sync";
    if (action === "deleteRemote" || action === "remoteDeleted") return "is-delete";
    if (action === "conflict") return "is-conflict";
    if (action === "skip") return "is-skip";
    return "is-other";
}

function changeClass(change: string): string {
    if (change === "added") return "is-sync";
    if (change === "deleted") return "is-delete";
    return "is-conflict";
}

/** 0.6.956：待处理项弹窗存活且已挂载时允许渲染或错误写回。 */
export function lanNeedUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.956：待处理项加载仅允许存活弹窗的最新一次请求写回。 */
export function lanNeedLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 测试用：0.6.956 待处理项弹窗生命周期与加载写回门控（8 项）。 */
export function lanNeedDialogLifecycle0956ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks = [
        {name: "待处理项弹窗存活且挂载时允许渲染", pass: lanNeedUiApplies(true, true) === true},
        {name: "待处理项弹窗关闭后渲染跳过", pass: lanNeedUiApplies(false, true) === false},
        {name: "待处理项弹窗脱离文档后渲染跳过", pass: lanNeedUiApplies(true, false) === false},
        {name: "待处理项弹窗关闭且脱离时渲染跳过", pass: lanNeedUiApplies(false, false) === false},
        {name: "待处理项加载存活且最新序号时允许写回", pass: lanNeedLoadApplies(true, 3, 3) === true},
        {name: "待处理项加载关闭后结果不写回", pass: lanNeedLoadApplies(false, 3, 3) === false},
        {name: "待处理项加载旧序号晚到不覆盖最新结果", pass: lanNeedLoadApplies(true, 2, 3) === false},
        {name: "待处理项加载收尾仅在存活且最新时恢复渲染", pass: lanNeedUiApplies(true, true) === true && lanNeedLoadApplies(true, 3, 3) === true && lanNeedLoadApplies(false, 3, 3) === false && lanNeedLoadApplies(true, 2, 3) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanNeedDialog(plugin: LanNeedDialogPlugin, initialTaskId?: string): Dialog {
    let tasks: LanSyncTask[] = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    let currentTaskId = initialTaskId && tasks.some(t => t.id === initialTaskId) ? initialTaskId : (tasks[0]?.id || "");
    let snapshot: LanSyncNeedSnapshot | undefined;
    let activeTab: NeedTab = "need";
    let query = "";
    let loading = false;
    let loadSeq = 0;

    const content = `
        <div class="syfe-lanneed">
            <div class="syfe-lanneed__banner">
                <svg><use xlink:href="#iconInfo"></use></svg>
                <div>
                    <b>待处理项与仅拉取清单（参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged）</b>
                    <p>每轮「计划同步」或同步结束后保存各任务最新清单：待处理项列出本端按最终计划需要上传/下载/删除对端/对端已删除/冲突/跳过的路径，对端还需与摘要统计的 remoteNeedFiles 同源，仅拉取本机变更列出仅拉取保护下未回传的修改/新增/删除。本插件为文件级协议，不区分 的 progress/queued/rest 运行队列，也不含块级字段。</p>
                </div>
            </div>
            <div class="syfe-lanneed__bar">
                <select class="b3-select" id="syfe-lanneed-task" data-need-task title="选择要查看待处理清单的同步任务"></select>
                <span class="syfe-lanneed__meta" id="syfe-lanneed-meta" data-need-meta></span>
                <button class="b3-button b3-button--outline" id="syfe-lanneed-refresh" data-need-refresh title="重新读取最新待处理清单">
                    <svg><use xlink:href="#iconRefresh"></use></svg>刷新
                </button>
            </div>
            <div class="syfe-lanneed__tabs" role="tablist">
                <button class="syfe-lanneed__tab is-active" data-need-tab="need" role="tab">待处理项 <span class="syfe-lanneed__badge" data-need-count="need">0</span></button>
                <button class="syfe-lanneed__tab" data-need-tab="remoteNeed" role="tab">对端还需 <span class="syfe-lanneed__badge" data-need-count="remoteNeed">0</span></button>
                <button class="syfe-lanneed__tab" data-need-tab="localChanged" role="tab">仅拉取本机变更 <span class="syfe-lanneed__badge" data-need-count="localChanged">0</span></button>
                <span class="fn__flex-1"></span>
                <div class="syfe-lanneed__search">
                    <svg><use xlink:href="#iconSearch"></use></svg>
                    <input class="b3-text-field" id="syfe-lanneed-search" data-need-search placeholder="筛选路径 / 动作 / 原因" />
                </div>
            </div>
            <div class="syfe-lanneed__err fn__none" id="syfe-lanneed-err" data-need-error></div>
            <div class="syfe-lanneed__scroll">
                <div id="syfe-lanneed-body" data-need-body></div>
            </div>
            <div class="syfe-lanneed__foot">
                <span class="syfe-lanneed__foot-hint">数据来自库外 local-state 中每个任务最新一份清单（不含令牌）；每次最多展示筛选后的前 ${MAX_RENDER_ROWS} 条，完整清单见诊断支持包 need.json。</span>
            </div>
        </div>`;

    const dialog = new Dialog({
        title: "待处理项",
        width: "920px",
        height: "720px",
        content,
    });
    const root = dialog.element.querySelector(".syfe-lanneed") as HTMLElement;
    const taskSel = root.querySelector("#syfe-lanneed-task") as HTMLSelectElement;
    const metaEl = root.querySelector("#syfe-lanneed-meta") as HTMLElement;
    const refreshBtn = root.querySelector("#syfe-lanneed-refresh") as HTMLButtonElement;
    const errEl = root.querySelector("#syfe-lanneed-err") as HTMLElement;
    const bodyEl = root.querySelector("#syfe-lanneed-body") as HTMLElement;
    const searchInput = root.querySelector("#syfe-lanneed-search") as HTMLInputElement;
    const tabButtons = Array.from(root.querySelectorAll("[data-need-tab]")) as HTMLButtonElement[];
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadSeq++;
        originalDestroy();
    };

    const renderTaskOptions = (): void => {
        if (!lanNeedUiApplies(alive(), !!dialog.element?.isConnected)) return;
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

    const listForTab = (snap: LanSyncNeedSnapshot, tab: NeedTab): unknown[] => {
        if (tab === "remoteNeed") return snap.remoteNeed;
        if (tab === "localChanged") return snap.localChanged;
        return snap.need;
    };

    const render = (): void => {
        if (!lanNeedUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const task = tasks.find(t => t.id === currentTaskId);
        if (!task) {
            metaEl.textContent = "暂无同步任务";
            errEl.classList.add("fn__none");
            bodyEl.innerHTML = `<div class="syfe-lanneed__empty">暂无同步任务，请先在局域网同步面板创建任务</div>`;
            for (const btn of tabButtons) btn.disabled = true;
            refreshBtn.disabled = true;
            return;
        }
        refreshBtn.disabled = loading;
        for (const btn of tabButtons) {
            btn.disabled = false;
            btn.classList.toggle("is-active", btn.dataset.needTab === activeTab);
        }
        const snap = snapshot;
        const summary = snap ? summarizeLanSyncNeed(snap) : null;
        const counts: Record<NeedTab, number> = {
            need: summary?.needCount || 0,
            remoteNeed: summary?.remoteNeedCount || 0,
            localChanged: summary?.localChangedCount || 0,
        };
        for (const key of Object.keys(counts) as NeedTab[]) {
            const countEl = root.querySelector(`[data-need-count="${key}"]`) as HTMLElement | null;
            if (countEl) countEl.textContent = String(counts[key]);
        }
        errEl.classList.add("fn__none");
        errEl.textContent = "";
        if (!snap) {
            metaEl.textContent = loading ? "正在读取待处理清单…" : "尚无待处理清单";
            bodyEl.innerHTML = loading
                ? `<div class="syfe-lanneed__empty">正在读取待处理清单…</div>`
                : `<div class="syfe-lanneed__empty">该任务还没有待处理清单。请先在局域网同步面板点击「计划同步…」或「开始同步」，完成后这里会自动记录最新清单。</div>`;
            delete bodyEl.dataset.needSnapshot;
            return;
        }
        metaEl.textContent = `第 ${snap.revision} 次清单 · ${snap.preview ? "预览/计划" : "同步"} · ${lanSyncNeedTriggerLabel(snap.trigger, snap.preview)} · ${formatLanSyncNeedTime(snap.updatedAt)}${snap.stale ? " · 沿用上次清单" : ""}${snap.truncated ? " · 已截断" : ""}`;
        if (snap.error || !snap.hasData) {
            errEl.classList.remove("fn__none");
            errEl.textContent = snap.error
                ? `最近错误：${snap.error}${snap.stale ? "（以下为上一次成功扫描的清单）" : ""}`
                : "任务在扫描前结束或出错，尚无可用待处理清单。";
        }
        const rawList = listForTab(snap, activeTab);
        const q = query.trim().toLowerCase();
        const filtered = q
            ? rawList.filter((entry: any) => {
                if (activeTab === "localChanged") {
                    return String(entry.path || "").toLowerCase().includes(q)
                        || lanSyncLocalChangeLabel(entry.change).toLowerCase().includes(q);
                }
                return String(entry.path || "").toLowerCase().includes(q)
                    || lanSyncNeedActionLabel(entry.action).toLowerCase().includes(q)
                    || String(entry.reason || "").toLowerCase().includes(q)
                    || String(entry.choice || "").toLowerCase().includes(q);
            })
            : rawList;
        if (!snap.hasData) {
            bodyEl.innerHTML = `<div class="syfe-lanneed__empty">尚无待处理清单。请先运行「计划同步…」或同步。</div>`;
        } else if (!filtered.length) {
            const emptyLabel = activeTab === "need"
                ? "暂无待处理项（本端与对端已一致，或计划中没有需要处理的路径）。"
                : activeTab === "remoteNeed"
                    ? "对端没有还需从本端拉取或删除的路径。"
                    : "仅拉取模式下没有本端未回传的修改/新增/删除。";
            bodyEl.innerHTML = `<div class="syfe-lanneed__empty">${esc(q ? "当前筛选无匹配项。" : emptyLabel)}</div>`;
        } else {
            const rows = filtered.slice(0, MAX_RENDER_ROWS).map((entry: any) => {
                if (activeTab === "localChanged") {
                    const change = entry.change as LanSyncLocalChangeKind;
                    return `<div class="syfe-lanneed__row" data-need-row="localChanged" data-need-path="${esc(entry.path)}" data-need-change="${esc(change)}">
                        <span class="syfe-lanneed__pill ${changeClass(change)}">${esc(lanSyncLocalChangeLabel(change))}</span>
                        <span class="syfe-lanneed__path" title="${esc(entry.path)}">${esc(entry.path)}</span>
                        <span class="syfe-lanneed__size">${esc(formatLanSyncNeedBytes(entry.size))}</span>
                        <span class="syfe-lanneed__detail">仅拉取保护：本机${change === "modified" ? "修改" : change === "added" ? "新增" : "删除"}未回传</span>
                    </div>`;
                }
                const action = entry.action as LanSyncNeedAction;
                const extra = [entry.reason ? `原因：${entry.reason}` : "", entry.choice ? `选择：${entry.choice}` : ""].filter(Boolean).join(" · ");
                return `<div class="syfe-lanneed__row" data-need-row="${activeTab}" data-need-path="${esc(entry.path)}" data-need-action="${esc(action)}">
                    <span class="syfe-lanneed__pill ${actionClass(action)}">${esc(lanSyncNeedActionLabel(action))}</span>
                    <span class="syfe-lanneed__path" title="${esc(entry.path)}">${esc(entry.path)}</span>
                    <span class="syfe-lanneed__size">${esc(formatLanSyncNeedBytes(entry.size))}</span>
                    <span class="syfe-lanneed__detail" title="${esc(extra)}">${esc(extra || "—")}</span>
                </div>`;
            }).join("");
            const more = filtered.length > MAX_RENDER_ROWS
                ? `<div class="syfe-lanneed__more" data-need-more="1">共 ${filtered.length} 条，仅显示前 ${MAX_RENDER_ROWS} 条；可输入关键字缩小范围，完整列表见诊断支持包 need.json。</div>`
                : "";
            bodyEl.innerHTML = `<div class="syfe-lanneed__list">${rows}</div>${more}`;
        }
        bodyEl.dataset.needSnapshot = JSON.stringify({
            taskId: snap.taskId,
            revision: snap.revision,
            preview: snap.preview,
            stale: snap.stale,
            truncated: snap.truncated,
            hasData: snap.hasData,
            needCount: summary!.needCount,
            remoteNeedCount: summary!.remoteNeedCount,
            localChangedCount: summary!.localChangedCount,
            uploadCount: summary!.uploadCount,
            downloadCount: summary!.downloadCount,
            deleteRemoteCount: summary!.deleteRemoteCount,
            conflictCount: summary!.conflictCount,
            skipCount: summary!.skipCount,
            modifiedCount: summary!.modifiedCount,
            addedCount: summary!.addedCount,
            deletedCount: summary!.deletedCount,
        });
    };

    const load = async (): Promise<void> => {
        if (!lanNeedUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const seq = ++loadSeq;
        loading = true;
        render();
        try {
            tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
            if (!tasks.some(t => t.id === currentTaskId)) currentTaskId = tasks[0]?.id || "";
            const loaded = currentTaskId ? await getLanSyncNeedSnapshot(plugin as any, currentTaskId) : undefined;
            if (!lanNeedLoadApplies(alive(), seq, loadSeq)) return;
            snapshot = loaded;
        } catch (e) {
            if (!lanNeedLoadApplies(alive(), seq, loadSeq)) return;
            snapshot = undefined;
            if (!lanNeedUiApplies(alive(), !!dialog.element?.isConnected)) return;
            errEl.classList.remove("fn__none");
            errEl.textContent = `读取待处理清单失败：${(e as Error)?.message || e}`;
        } finally {
            if (lanNeedLoadApplies(alive(), seq, loadSeq)) {
                loading = false;
                renderTaskOptions();
                render();
            }
        }
    };

    taskSel.addEventListener("change", () => {
        currentTaskId = String(taskSel.value || "");
        snapshot = undefined;
        void load();
    });
    for (const btn of tabButtons) {
        btn.addEventListener("click", () => {
            const tab = String(btn.dataset.needTab || "need") as NeedTab;
            if (tab !== "need" && tab !== "remoteNeed" && tab !== "localChanged") return;
            activeTab = tab;
            render();
        });
    }
    searchInput.addEventListener("input", () => {
        query = String(searchInput.value || "");
        render();
    });
    refreshBtn.addEventListener("click", () => {
        void load();
    });
    dialog.element.addEventListener("close", () => {
        loadSeq++;
    });
    renderTaskOptions();
    render();
    void load();
    return attachDialogHost(plugin, dialog, "lanNeedItems", "待处理项");
}