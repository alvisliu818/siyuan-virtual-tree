// 侧边栏「局域网同步」面板。
//
// 任务编辑仍在「局域网同步」对话框;这里做日常查看与轻操作:
// 状态/进度、上次成功时间、立即同步、暂停/取消/继续、计划同步、全部同步。
// 运行状态来自 api/lan-sync-runtime.ts:同窗口自定义事件刷新,其他窗口靠 storage 事件同步。
import {showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {LAN_SYNC_DOCK_TYPE} from "../constants";
import {
    LanSyncTask,
    LanSyncReport,
    SyncPlanChoice,
    SyncPlanKind,
    parseLanSyncTasks,
    saveLanSyncTasks,
} from "../api/lan-sync";
import {
    LAN_SYNC_STATE_EVENT,
    LAN_SYNC_STATE_KEY,
    LanSyncRunState,
    cancelLanSyncTask,
    getLanAutoLastTry,
    getLanSyncState,
    getLanSyncStates,
    getLanSyncLiveStatus,
    isLanTaskRunning,
    pauseLanSyncTask,
    previewLanSync,
    reloadLanSyncStates,
    runLanSync,
} from "../api/lan-sync-runtime";
import {openLanSyncDialog} from "../components/lan-sync-dialog";
import {deviceLocalRoot, rootScopeTitle} from "../utils/sync-root";
import {openLanSendDialog} from "../components/lan-sync-send-dialog";
import {openLanSyncRootsDialog} from "../components/lan-sync-roots-dialog";
import {openLanSyncHistoryDialog} from "../components/lan-sync-history-dialog";
import {openLanSyncEventsDialog} from "../components/lan-sync-events-dialog";
import {openLanSyncDiagnosticsDialog} from "../components/lan-sync-diagnostics-dialog";
import {openLanUnsyncedDialog} from "../components/lan-sync-unsynced-dialog";
import {openOdRecoveryDialog} from "../components/od-recovery-dialog";
import {openLanLinksDialog} from "../components/lan-links-dialog";
import {openLanDetailLogTab} from "../tabs/lan-detail-log-tab";
import {parseLanLinks, saveLanLinks} from "../utils/lan-links";

export interface IPluginForLanSync extends Plugin {
    app: any;
    name: string;
    config: any;
}

interface LanPlanState {
    report: LanSyncReport;
    choices: Record<string, SyncPlanChoice>;
    /** 计划中勾选要执行的路径;未勾选的路径执行时转为 skip */
    selected: Set<string>;
    message?: string;
}

interface LanSyncDockInstance {
    element: HTMLElement;
    _selected?: string;
    _busy?: boolean;
    _reports?: Record<string, string>;
    _plans?: Record<string, LanPlanState>;
    _clickHandler?: (e: MouseEvent) => void;
    _changeHandler?: (e: Event) => void;
    _stateHandler?: () => void;
    _storageHandler?: (e: StorageEvent) => void;
    _timer?: number;
    _renderTimer?: number;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function directionLabel(d: LanSyncTask["direction"]): string {
    return d === "push" ? "仅推送" : d === "pull" ? "仅拉取" : "双向";
}

function relativeTime(ts?: number): string {
    if (!ts) return "从未同步";
    const diff = Date.now() - ts;
    if (diff < 0) return "刚刚";
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return new Date(ts).toLocaleString();
}

function stateSummary(st?: LanSyncRunState, hasSynced = false): string {
    if (!st) return hasSynced ? "上次同步完成" : "尚未同步";
    if (st.phase === "running") return `同步中 · ${st.message || "准备中…"}`;
    if (st.phase === "paused") return "已暂停 · 可继续同步";
    if (st.phase === "cancelled") return "已取消 · 已完成部分保留";
    if (st.phase === "error") return `失败 · ${st.error || st.message || "未知错误"}`;
    const s = st.summary;
    const counts = s
        ? `推送 ${s.pushed} · 拉取 ${s.pulled}${s.deletedRemote ? ` · 对端删除 ${s.deletedRemote}` : ""}${s.deletedLocal ? ` · 本机删除 ${s.deletedLocal}` : ""}${s.conflicts ? ` · 冲突 ${s.conflicts}` : ""}${s.skipped ? ` · 跳过 ${s.skipped}` : ""}`
        : "";
    return `${st.preview ? "预览完成" : "同步完成"}${counts ? ` · ${counts}` : ""}`;
}

function liveStateText(info?: ReturnType<typeof getLanSyncLiveStatus>["watched"][number]): string {
    if (!info) return "未启动";
    if (info.remoteWsState === "connected") return "WebSocket 已连接";
    if (info.remoteWsState === "connecting") return "WebSocket 连接中…";
    if (info.remoteWsState === "error" || info.remoteWsState === "disconnected") return "WebSocket 断开 · 轮询兜底";
    if (info.remoteSupported === false) return "对端版本过旧 · 轮询兜底";
    return "轮询兜底";
}

function nextAutoText(t: LanSyncTask): string {
    const minutes = Number(t.autoMinutes) || 0;
    if (minutes <= 0) return "";
    const last = Math.max(Number(t.lastSyncTs) || 0, getLanAutoLastTry(t.id));
    if (!last) return `每 ${minutes} 分钟`;
    const left = last + minutes * 60_000 - Date.now();
    return left > 0 ? `约 ${Math.max(1, Math.ceil(left / 60_000))} 分钟后` : "即将自动同步";
}

const PLAN_KIND_LABEL: Record<SyncPlanKind, string> = {
    push: "上传对端",
    pull: "下载本地",
    deleteRemote: "删除对端",
    remoteDeleted: "对端已删",
    conflict: "冲突",
    skip: "跳过",
};

function planKindIcon(kind: SyncPlanKind): string {
    if (kind === "push") return "#iconUpload";
    if (kind === "pull") return "#iconDownload";
    if (kind === "deleteRemote" || kind === "remoteDeleted") return "#iconTrash";
    if (kind === "conflict") return "#iconInfo";
    return "#iconClose";
}

function formatSize(n?: number): string {
    if (!n || n < 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatReport(report: LanSyncReport, outcome?: "paused" | "cancelled"): string {
    const lines: string[] = [];
    const push = (label: string, list: string[]) => {
        if (!list.length) return;
        lines.push(`${label}(${list.length}):`);
        for (const it of list.slice(0, 40)) lines.push("  " + it);
        if (list.length > 40) lines.push(`  … 共 ${list.length} 条`);
    };
    push("推送对端", report.pushed);
    push("拉取本地", report.pulled);
    push("已提交对端删除", report.deletedRemote);
    push("对端已删除(本地保留)", report.remoteDeleted);
    push("已删除本机(对端已删)", report.deletedLocal);
    push("冲突已留副本", report.conflictCopies);
    if (report.autoMerged?.length) push("自动合并", report.autoMerged);
    push("冲突跳过", report.conflicts);
    push("其他跳过", report.skipped);
    if (!lines.length) lines.push("两侧已一致,无需同步");
    if (outcome === "paused") lines.unshift("已暂停:以下为暂停前完成的部分");
    else if (outcome === "cancelled" || report.cancelled) lines.unshift("已取消:以下为取消前完成的部分");
    return lines.join("\n");
}

export function createLanSyncDockConfig(plugin: IPluginForLanSync) {
    return {
        type: LAN_SYNC_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 280, height: 0},
            icon: "iconLink",
            title: "局域网同步",
            hotkey: "",
            show: false,
            // 与 mount-tree(1)/backlink(2)/recent(3)/tag(4)/git(5)/OneDrive(6) 错开
            index: 7,
        },
        data: {},
        init(this: LanSyncDockInstance) {
            const self = this;
            this.element.classList.add("syfe-odsync", "syfe-lansync-dock", "fn__flex-column");
            this.element.innerHTML = `
                <div class="block__icons syfe-odsync__toolbar">
                    <div class="block__logo">
                        <svg class="block__logoicon"><use xlink:href="#iconLink"></use></svg>
                        <span class="block__logotext">局域网同步</span>
                    </div>
                    <span class="fn__flex-1 fn__space"></span>
                    <span class="b3-button b3-button--text syfe-odsync__logbtn" data-action="detail-log" title="打开逐文件/逐块的详细日志页签">详细日志</span>
                    <span class="block__icon ariaLabel" data-action="links" aria-label="连接方式(切换/新增)" data-position="north">
                        <svg><use xlink:href="#iconLink"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="send" aria-label="发送文件/文件夹到设备" data-position="north">
                        <svg><use xlink:href="#iconUpload"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="roots" aria-label="共享根管理" data-position="north">
                        <svg><use xlink:href="#iconFolder"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="sync-all" aria-label="全部同步" data-position="north">
                        <svg><use xlink:href="#iconPlay"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="refresh" aria-label="刷新" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="events" aria-label="实时事件日志" data-position="north">
                        <svg><use xlink:href="#iconList"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="unsynced" aria-label="未同步中心" data-position="north">
                        <svg><use xlink:href="#iconFiles"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="diagnostics" aria-label="同步诊断" data-position="north">
                        <svg><use xlink:href="#iconInfo"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="recovery" aria-label="同步回收站与版本" data-position="north">
                        <svg><use xlink:href="#iconTrash"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="manage" aria-label="管理同步任务" data-position="north">
                        <svg><use xlink:href="#iconSettings"></use></svg>
                    </span>
                </div>
                <div class="syfe-odsync__summary"></div>
                <div class="syfe-odsync__scroll">
                    <div class="syfe-odsync__list"></div>
                </div>`;

            const summaryEl = this.element.querySelector(".syfe-odsync__summary") as HTMLElement;
            const scrollEl = this.element.querySelector(".syfe-odsync__scroll") as HTMLElement;
            const listEl = this.element.querySelector(".syfe-odsync__list") as HTMLElement;
            self._reports = {};
            self._plans = {};

            const tasksNow = (): LanSyncTask[] => parseLanSyncTasks(plugin.config?.lanSyncTasks);

            const renderPlan = (t: LanSyncTask, p: LanPlanState): string => {
                const order: SyncPlanKind[] = ["conflict", "remoteDeleted", "deleteRemote", "push", "pull", "skip"];
                const items = [...p.report.plan].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
                const count = (k: SyncPlanKind): number => p.report.plan.filter(i => i.kind === k).length;
                const running = isLanTaskRunning(t.id) || getLanSyncState(t.id)?.phase === "running";
                const paused = getLanSyncState(t.id)?.phase === "paused";
                const pushable = t.direction !== "pull";
                const pullable = t.direction !== "push";
                const conflicts = count("conflict");
                const shown = items.slice(0, 200);
                const selectable = p.report.plan.filter(i => i.kind !== "skip");
                const selectedCount = selectable.filter(i => p.selected?.has(i.path)).length;
                const allSelected = selectable.length > 0 && selectedCount === selectable.length;
                const skipped = p.report.plan.filter(i => i.kind === "skip" || p.choices[i.path] === "skip").length;
                const countParts: string[] = [];
                if (count("push")) countParts.push(`上传 ${count("push")}`);
                if (count("pull")) countParts.push(`下载 ${count("pull")}`);
                if (count("deleteRemote")) countParts.push(`删对端 ${count("deleteRemote")}`);
                if (count("remoteDeleted")) countParts.push(`对端已删 ${count("remoteDeleted")}`);
                if (conflicts) countParts.push(`冲突 ${conflicts}`);
                if (skipped) countParts.push(`跳过 ${skipped}`);
                const countsText = countParts.join(" · ") || (p.message && !items.length ? "扫描中…" : "无变更");
                const selectedText = selectable.length ? `已选 ${selectedCount}/${selectable.length}` : "";

                const choiceBtn = (path: string, choice: SyncPlanChoice, label: string): string => {
                    const on = p.choices[path] === choice;
                    return `<button class="b3-button b3-button--text syfe-odsync__choice${on ? " syfe-odsync__choice--on" : ""}" data-plan-choice="${esc(path)}" data-choice="${choice}">${label}</button>`;
                };

                const rows = shown.map(item => {
                    const choice = p.choices[item.path] || "";
                    const isSkip = choice === "skip" || item.kind === "skip";
                    const checkable = item.kind !== "skip";
                    const checked = checkable && !!p.selected?.has(item.path);
                    const size = item.size && item.remoteSize
                        ? `本 ${formatSize(item.size)} · 对 ${formatSize(item.remoteSize)}`
                        : (formatSize(item.size) || formatSize(item.remoteSize));
                    let actions = "";
                    if (item.kind === "conflict") {
                        actions = `${pushable ? choiceBtn(item.path, "keepLocal", "保留本机") : ""}${pullable ? choiceBtn(item.path, "keepRemote", "保留对端") : ""}${choiceBtn(item.path, "skip", "跳过")}`;
                    } else if (item.kind === "remoteDeleted") {
                        actions = `${pushable ? choiceBtn(item.path, "keepLocal", "重新上传") : ""}${choiceBtn(item.path, "deleteLocal", "删除本机")}${choiceBtn(item.path, "skip", "跳过")}`;
                    } else if (item.kind !== "skip") {
                        actions = `<button class="b3-button b3-button--text syfe-odsync__choice${isSkip ? " syfe-odsync__choice--on" : ""}" data-plan-toggle="${esc(item.path)}">${isSkip ? "恢复" : "跳过"}</button>`;
                    }
                    const hint = item.kind === "conflict" && !choice
                        ? (t.direction === "pull" ? "默认:对端优先,本机版本留冲突副本" : "默认:本机优先,对端版本留冲突副本")
                        : item.kind === "remoteDeleted" && !choice
                            ? "默认:保留本机文件"
                            : (item.reason || "");
                    return `<div class="syfe-odsync__planitem syfe-odsync__planitem--${item.kind}${isSkip ? " syfe-odsync__planitem--skip" : ""}">
                        ${checkable ? `<input class="syfe-odsync__plancheck" type="checkbox" data-plan-check="${esc(item.path)}"${checked ? " checked" : ""} />` : `<span class="syfe-odsync__plancheck syfe-odsync__plancheck--empty"></span>`}
                        <svg class="syfe-odsync__planicon"><use xlink:href="${planKindIcon(item.kind)}"></use></svg>
                        <div class="syfe-odsync__planbody">
                            <div class="syfe-odsync__planpath" title="${esc(item.path)}">${esc(item.path)}</div>
                            <div class="syfe-odsync__planmeta">
                                <span class="syfe-odsync__plankind">${PLAN_KIND_LABEL[item.kind]}</span>
                                ${size ? `<span>${esc(size)}</span>` : ""}
                                ${hint ? `<span class="syfe-odsync__planhint">${esc(hint)}</span>` : ""}
                            </div>
                        </div>
                        <div class="syfe-odsync__planactions">${actions}</div>
                    </div>`;
                }).join("");

                return `<div class="syfe-odsync__plan">
                    <div class="syfe-odsync__planhead">
                        <b>同步计划</b>
                        ${selectable.length ? `<label class="syfe-odsync__selectall" title="勾选/取消全部可执行项"><input type="checkbox" data-plan-all="1"${allSelected ? " checked" : ""} /> 全选</label>` : ""}
                        <span class="syfe-odsync__plancounts">${esc([selectedText, countsText].filter(Boolean).join(" · "))}</span>
                    </div>
                    <div class="syfe-odsync__plantools">
                        ${conflicts ? `<button class="b3-button b3-button--text" data-plan-batch="conflictLocal"${!pushable ? " disabled" : ""}>冲突保留本机</button>
                        <button class="b3-button b3-button--text" data-plan-batch="conflictRemote"${!pullable ? " disabled" : ""}>冲突保留对端</button>
                        <button class="b3-button b3-button--text" data-plan-batch="conflictSkip">冲突跳过</button>
                        <button class="b3-button b3-button--text" data-plan-batch="reset">重置</button>` : ""}
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text" data-plan-run="${esc(t.id)}"${running || !items.length || !selectedCount ? " disabled" : ""}>${running ? "执行中…" : paused ? "继续执行" : `执行勾选 (${selectedCount})`}</button>
                        ${running ? `<button class="b3-button b3-button--text" data-plan-pause="${esc(t.id)}">暂停</button>
                        <button class="b3-button b3-button--text" data-plan-cancel="${esc(t.id)}">取消</button>` : paused ? `<button class="b3-button b3-button--text" data-plan-cancel="${esc(t.id)}">取消</button>` : ""}
                        <button class="b3-button b3-button--text" data-plan-close="${esc(t.id)}"${running ? " disabled" : ""}>关闭</button>
                    </div>
                    ${p.message ? `<div class="syfe-odsync__planmsg">${esc(p.message)}</div>` : ""}
                    <div class="syfe-odsync__planlist">${items.length ? rows : `<div class="syfe-odsync__planempty">${p.message && !p.report.plan.length ? "正在生成计划…" : "两侧已一致,无需同步"}</div>`}${items.length > shown.length ? `<div class="syfe-odsync__planempty">仅显示前 ${shown.length} 项,其余 ${items.length - shown.length} 项默认全部勾选</div>` : ""}</div>
                </div>`;
            };

            const render = (): void => {
                const tasks = tasksNow();
                const states = getLanSyncStates();
                const auto = tasks.filter(t => Number(t.autoMinutes) > 0).length;
                const live = tasks.filter(t => t.liveSync).length;
                const running = tasks.filter(t => states[t.id]?.phase === "running" || isLanTaskRunning(t.id)).length;
                const latest = tasks.reduce((max, t) => Math.max(max, Number(t.lastSyncTs) || 0), 0);

                summaryEl.innerHTML = `<span>${tasks.length} 个任务</span>
                       ${auto ? `<span>· 自动 ${auto}</span>` : ""}
                       ${live ? `<span>· 实时 ${live}</span>` : ""}
                       ${running ? `<span class="syfe-odsync__running">· 同步中 ${running}</span>` : (latest ? `<span>· 最近 ${relativeTime(latest)}</span>` : "")}
                       ${(() => {
                           const store = parseLanLinks(plugin.config?.lanLinks);
                           if (store.links.length < 2) return "";
                           return `<select class="b3-select syfe-odsync__link" data-link-select="1" title="连接方式(切换后立即生效)">${store.links.map(l => `<option value="${esc(l.id)}"${l.id === store.activeId ? " selected" : ""}>${esc(l.name)}</option>`).join("")}</select>`;
                       })()}`;

                if (!tasks.length) {
                    listEl.innerHTML = `<div class="syfe-odsync__empty">
                        还没有局域网同步任务
                        <div><span class="syfe-odsync__link" data-action="new">新建同步任务…</span></div>
                    </div>`;
                    return;
                }

                const keepTop = scrollEl.scrollTop;
                const liveInfoById = new Map(getLanSyncLiveStatus().watched.map(w => [w.taskId, w]));
                listEl.innerHTML = tasks.map(t => {
                    const st = states[t.id];
                    const phase = st?.phase || "idle";
                    const autoText = nextAutoText(t);
                    const liveInfo = liveInfoById.get(t.id);
                    const badges: string[] = [];
                    if (autoText) badges.push(`<span class="syfe-odsync__badge" title="${esc(autoText)}">自动 ${Number(t.autoMinutes)}′</span>`);
                    if (t.liveSync) badges.push(`<span class="syfe-odsync__badge" title="${esc(liveStateText(liveInfo))}">实时</span>`);
                    badges.push(`<span class="syfe-odsync__badge">${esc(directionLabel(t.direction))}</span>`);
                    const on = self._selected === t.id;
                    const busy = phase === "running" || isLanTaskRunning(t.id);
                    const paused = phase === "paused";
                    const detail = on ? `
                        <div class="syfe-odsync__detail">
                            <div class="syfe-odsync__kv"><span>本端</span><b title="${esc(rootScopeTitle(t))}">${esc(deviceLocalRoot(t))}</b></div>
                            <div class="syfe-odsync__kv"><span>对端</span><b title="${esc(t.remoteUrl)}">${esc(t.remoteUrl)} · ${esc(t.remoteRootId)}</b></div>
                            <div class="syfe-odsync__kv"><span>方向</span><b>${esc(directionLabel(t.direction))}</b></div>
                            <div class="syfe-odsync__kv"><span>上次</span><b>${esc(relativeTime(t.lastSyncTs))}</b></div>
                            ${t.liveSync ? `<div class="syfe-odsync__kv"><span>实时通道</span><b title="${esc(liveInfo?.remoteWsError || liveInfo?.remoteError || "")}">${esc(liveStateText(liveInfo))}${liveInfo?.remoteWsLastEventAt ? ` · 最近通知 ${esc(relativeTime(liveInfo.remoteWsLastEventAt))}` : ""}</b></div>` : ""}
                            ${t.liveSync && (liveInfo?.lastEventAt || liveInfo?.remoteWsLastEventAt) ? `<div class="syfe-odsync__kv"><span>最近触发</span><b title="${esc(liveInfo?.lastEventPath || "")}">${esc(relativeTime(Math.max(liveInfo?.lastEventAt || 0, liveInfo?.remoteWsLastEventAt || 0)))}${liveInfo?.lastEventPath ? ` · ${esc(liveInfo.lastEventPath)}` : " · 对端通知"}</b></div>` : ""}
                            ${self._plans?.[t.id] ? renderPlan(t, self._plans[t.id]) : `
                            <div class="syfe-odsync__actions">
                                ${busy
                                    ? `<button class="b3-button b3-button--text" data-pause="${esc(t.id)}">暂停</button>
                                       <button class="b3-button b3-button--text" data-cancel="${esc(t.id)}">取消</button>`
                                    : `<button class="b3-button b3-button--text" data-sync="${esc(t.id)}">${paused ? "继续同步" : "开始同步"}</button>
                                       ${paused ? `<button class="b3-button b3-button--text" data-cancel="${esc(t.id)}">取消</button>` : ""}`}
                                <button class="b3-button b3-button--text" data-preview="${esc(t.id)}"${busy ? " disabled" : ""}>计划同步…</button>
                                <button class="b3-button b3-button--text" data-history="${esc(t.id)}">同步记录…</button>
                                <button class="b3-button b3-button--text" data-detail-log="${esc(t.id)}">详细日志…</button>
                                <button class="b3-button b3-button--text" data-edit="${esc(t.id)}">编辑任务…</button>
                            </div>
                            ${self._reports?.[t.id] ? `<pre class="syfe-odsync__report">${esc(self._reports[t.id])}</pre>` : ""}`}
                        </div>` : "";
                    return `
                    <div class="syfe-odsync__row${on ? " syfe-odsync__row--on" : ""}" data-id="${esc(t.id)}">
                        <div class="syfe-odsync__head">
                            <span class="syfe-odsync__dot syfe-odsync__dot--${busy ? "running" : phase}"></span>
                            <span class="syfe-odsync__name" title="${esc(t.name || t.id)}">${esc(t.name || t.id)}</span>
                            ${badges.join("")}
                            <span class="syfe-odsync__run" data-run="${esc(t.id)}" title="${busy ? "同步中" : paused ? "继续同步" : "开始同步"}">
                                <svg><use xlink:href="#iconPlay"></use></svg>
                            </span>
                        </div>
                        <div class="syfe-odsync__sub" title="${esc(t.remoteUrl)}">${esc(t.remoteUrl)} · ${esc(relativeTime(t.lastSyncTs))}</div>
                        <div class="syfe-odsync__state${phase === "error" ? " syfe-odsync__state--error" : ""}">${esc(stateSummary(st, Number(t.lastSyncTs) > 0))}</div>
                        ${detail}
                    </div>`;
                }).join("");
                scrollEl.scrollTop = keepTop;
            };

            const scheduleRender = (): void => {
                if (self._renderTimer) return;
                self._renderTimer = window.setTimeout(() => {
                    self._renderTimer = undefined;
                    render();
                }, 80);
            };

            const saveLastSync = async (id: string): Promise<void> => {
                const fresh = tasksNow();
                const hit = fresh.find(t => t.id === id);
                if (!hit) return;
                hit.lastSyncTs = Date.now();
                await saveLanSyncTasks(plugin, fresh);
            };

            const runOne = async (id: string, silent = false): Promise<void> => {
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const task = tasksNow().find(t => t.id === id);
                if (!task) return;
                if (isLanTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return;
                }
                self._busy = true;
                delete self._reports?.[id];
                delete self._plans?.[id];
                scheduleRender();
                try {
                    const report = await runLanSync(plugin, task, false, () => scheduleRender(), {trigger: "manual"});
                    const paused = getLanSyncState(id)?.phase === "paused";
                    const outcome = report.cancelled ? (paused ? "paused" as const : "cancelled" as const) : undefined;
                    self._reports = {...self._reports, [id]: formatReport(report, outcome)};
                    if (!report.cancelled) await saveLastSync(id);
                    if (!silent) {
                        if (report.cancelled) {
                            showMessage(paused
                                ? `同步已暂停:已完成推送 ${report.pushed.length} · 拉取 ${report.pulled.length}`
                                : `同步已取消:已完成推送 ${report.pushed.length} · 拉取 ${report.pulled.length}`,
                            5000, "info");
                        } else {
                            showMessage(`同步完成:推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${report.conflicts.length + report.conflictCopies.length ? ` · 冲突 ${report.conflicts.length + report.conflictCopies.length}` : ""}`, 5000, "info");
                        }
                    }
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    self._reports = {...self._reports, [id]: `失败: ${msg}`};
                    if (!silent) showMessage(`同步失败:${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                }
            };

            const previewOne = async (id: string): Promise<void> => {
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const task = tasksNow().find(t => t.id === id);
                if (!task) return;
                if (isLanTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return;
                }
                self._busy = true;
                delete self._reports?.[id];
                self._plans = {...self._plans, [id]: {report: {pushed: [], pulled: [], deletedRemote: [], remoteDeleted: [], deletedLocal: [], conflicts: [], conflictCopies: [], skipped: [], plan: []}, choices: {}, selected: new Set(), message: "正在扫描…"}};
                self._selected = id;
                scheduleRender();
                try {
                    const report = await previewLanSync(plugin, task, msg => {
                        const p = self._plans?.[id];
                        if (p) p.message = msg;
                        scheduleRender();
                    });
                    self._plans = {...self._plans, [id]: {report, choices: {}, selected: new Set(report.plan.filter(i => i.kind !== "skip").map(i => i.path))}};
                    showMessage(report.cancelled ? "计划生成已取消" : `计划已生成:共 ${report.plan.length} 项(未修改任何文件)`, 3000, "info");
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    delete self._plans?.[id];
                    self._reports = {...self._reports, [id]: `计划生成失败: ${msg}`};
                    showMessage(`计划生成失败:${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                }
            };

            const executePlan = async (id: string): Promise<void> => {
                const p = self._plans?.[id];
                const task = tasksNow().find(t => t.id === id);
                if (!p || !task) return;
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                if (isLanTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return;
                }
                self._busy = true;
                p.message = "开始执行…";
                const execChoices: Record<string, SyncPlanChoice> = {...p.choices};
                for (const it of p.report.plan) {
                    if (it.kind !== "skip" && !p.selected.has(it.path)) execChoices[it.path] = "skip";
                }
                scheduleRender();
                try {
                    const report = await runLanSync(plugin, task, false, msg => {
                        const cur = self._plans?.[id];
                        if (cur) cur.message = msg;
                        scheduleRender();
                    }, {choices: execChoices, trigger: "plan"});
                    const paused = getLanSyncState(id)?.phase === "paused";
                    if (report.cancelled) {
                        const cur = self._plans?.[id];
                        if (cur) cur.message = paused ? "已暂停,可继续执行" : "已取消,可重新执行";
                        self._reports = {...self._reports, [id]: formatReport(report, paused ? "paused" : "cancelled")};
                    } else {
                        self._reports = {...self._reports, [id]: formatReport(report)};
                        delete self._plans?.[id];
                        await saveLastSync(id);
                    }
                    const extra = report.deletedLocal.length ? ` · 删本机 ${report.deletedLocal.length}` : "";
                    showMessage(report.cancelled
                        ? `${paused ? "同步已暂停" : "同步已取消"}:已完成推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${extra}`
                        : `同步完成:推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${extra}${report.conflicts.length + report.conflictCopies.length ? ` · 冲突 ${report.conflicts.length + report.conflictCopies.length}` : ""}`,
                    5000, "info");
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    const cur = self._plans?.[id];
                    if (cur) cur.message = `执行失败: ${msg}`;
                    showMessage(`同步失败:${msg}`, 7000, "error");
                } finally {
                    self._busy = false;
                    scheduleRender();
                }
            };

            const runAll = async (): Promise<void> => {
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const ids = tasksNow().filter(t => !isLanTaskRunning(t.id)).map(t => t.id);
                if (!ids.length) {
                    showMessage("没有可同步的任务", 2500, "info");
                    return;
                }
                for (const id of ids) await runOne(id, true);
                showMessage("全部同步完成", 3000, "info");
            };

            const clickHandler = (e: MouseEvent): void => {
                const target = e.target as HTMLElement;
                const planRow = target.closest(".syfe-odsync__row") as HTMLElement | null;
                const planId = String(planRow?.dataset.id || self._selected || "");
                const plan = planId ? self._plans?.[planId] : undefined;
                const choiceEl = target.closest("[data-plan-choice]") as HTMLElement | null;
                if (choiceEl && plan) {
                    e.stopPropagation();
                    const path = String(choiceEl.dataset.planChoice || "");
                    const choice = String(choiceEl.dataset.choice || "") as SyncPlanChoice;
                    if (!path) return;
                    if (plan.choices[path] === choice) delete plan.choices[path];
                    else plan.choices[path] = choice;
                    if (choice === "skip") plan.selected.delete(path);
                    else plan.selected.add(path);
                    render();
                    return;
                }
                const toggleEl = target.closest("[data-plan-toggle]") as HTMLElement | null;
                if (toggleEl && plan) {
                    e.stopPropagation();
                    const path = String(toggleEl.dataset.planToggle || "");
                    if (!path) return;
                    if (plan.choices[path] === "skip") {
                        delete plan.choices[path];
                        plan.selected.add(path);
                    } else {
                        plan.choices[path] = "skip";
                        plan.selected.delete(path);
                    }
                    render();
                    return;
                }
                const batchEl = target.closest("[data-plan-batch]") as HTMLElement | null;
                if (batchEl && plan) {
                    e.stopPropagation();
                    const mode = batchEl.dataset.planBatch;
                    if (mode === "reset") {
                        plan.choices = {};
                        plan.selected = new Set(plan.report.plan.filter(i => i.kind !== "skip").map(i => i.path));
                    } else {
                        const choice = mode === "conflictSkip" ? "skip" : mode === "conflictRemote" ? "keepRemote" : "keepLocal";
                        for (const it of plan.report.plan) {
                            if (it.kind !== "conflict") continue;
                            plan.choices[it.path] = choice;
                            if (choice === "skip") plan.selected.delete(it.path);
                            else plan.selected.add(it.path);
                        }
                    }
                    render();
                    return;
                }
                const planRunEl = target.closest("[data-plan-run]") as HTMLElement | null;
                if (planRunEl) {
                    e.stopPropagation();
                    void executePlan(String(planRunEl.dataset.planRun || ""));
                    return;
                }
                const planPauseEl = target.closest("[data-plan-pause]") as HTMLElement | null;
                if (planPauseEl) {
                    e.stopPropagation();
                    const id = String(planPauseEl.dataset.planPause || "");
                    if (!pauseLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const planCancelEl = target.closest("[data-plan-cancel]") as HTMLElement | null;
                if (planCancelEl) {
                    e.stopPropagation();
                    const id = String(planCancelEl.dataset.planCancel || "");
                    if (!cancelLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const planCloseEl = target.closest("[data-plan-close]") as HTMLElement | null;
                if (planCloseEl) {
                    e.stopPropagation();
                    if (self._busy) return;
                    delete self._plans?.[String(planCloseEl.dataset.planClose || "")];
                    render();
                    return;
                }
                const runEl = target.closest("[data-run]") as HTMLElement | null;
                if (runEl) {
                    e.stopPropagation();
                    void runOne(String(runEl.dataset.run || ""));
                    return;
                }
                const pauseEl = target.closest("[data-pause]") as HTMLElement | null;
                if (pauseEl) {
                    e.stopPropagation();
                    const id = String(pauseEl.dataset.pause || "");
                    if (!pauseLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const cancelEl = target.closest("[data-cancel]") as HTMLElement | null;
                if (cancelEl) {
                    e.stopPropagation();
                    const id = String(cancelEl.dataset.cancel || "");
                    if (!cancelLanSyncTask(id)) showMessage("当前没有正在运行的同步任务", 2500, "info");
                    else scheduleRender();
                    return;
                }
                const syncEl = target.closest("[data-sync]") as HTMLElement | null;
                if (syncEl) {
                    void runOne(String(syncEl.dataset.sync || ""));
                    return;
                }
                const previewEl = target.closest("[data-preview]") as HTMLElement | null;
                if (previewEl) {
                    void previewOne(String(previewEl.dataset.preview || ""));
                    return;
                }
                const historyEl = target.closest("[data-history]") as HTMLElement | null;
                if (historyEl) {
                    const task = tasksNow().find(t => t.id === String(historyEl.dataset.history || ""));
                    if (task) openLanSyncHistoryDialog(plugin, task);
                    return;
                }
                const detailLogEl = target.closest("[data-detail-log]") as HTMLElement | null;
                if (detailLogEl) {
                    openLanDetailLogTab(plugin as any, String(detailLogEl.dataset.detailLog || ""));
                    return;
                }
                const editEl = target.closest("[data-edit]") as HTMLElement | null;
                if (editEl) {
                    openLanSyncDialog(plugin as any);
                    return;
                }
                const actionEl = target.closest("[data-action]") as HTMLElement | null;
                if (actionEl) {
                    const action = actionEl.dataset.action;
                    if (action === "sync-all") void runAll();
                    else if (action === "send") openLanSendDialog(plugin as any);
                    else if (action === "roots") openLanSyncRootsDialog(plugin as any);
                    else if (action === "refresh") render();
                    else if (action === "events") openLanSyncEventsDialog();
                    else if (action === "detail-log") openLanDetailLogTab(plugin as any);
                    else if (action === "unsynced") openLanUnsyncedDialog(plugin as any, id => {
                        self._selected = id;
                        if (!self._plans?.[id]) void previewOne(id);
                        else render();
                    });
                    else if (action === "diagnostics") openLanSyncDiagnosticsDialog(plugin as any);
                    else if (action === "recovery") openOdRecoveryDialog(plugin as any);
                    else if (action === "manage") openLanSyncDialog(plugin as any);
                    else if (action === "links") openLanLinksDialog(plugin as any);
                    else if (action === "new") openLanSyncDialog(plugin as any);
                    return;
                }
                const row = target.closest(".syfe-odsync__row") as HTMLElement | null;
                if (row && !target.closest(".syfe-odsync__detail")) {
                    const id = String(row.dataset.id || "");
                    self._selected = self._selected === id ? "" : id;
                    render();
                }
            };
            this._clickHandler = clickHandler;
            this.element.addEventListener("click", clickHandler);

            const changeHandler = (e: Event): void => {
                const input = e.target as HTMLInputElement;
                // 顶部「连接方式」下拉:切换即持久化并立即重连,不需要进设置页
                if (input && input.tagName === "SELECT" && input.dataset.linkSelect) {
                    const store = parseLanLinks(plugin.config?.lanLinks);
                    if (!store.links.some(l => l.id === input.value)) return;
                    store.activeId = input.value;
                    void saveLanLinks(plugin as any, store).then(() => {
                        showMessage(`已切换到「${store.links.find(l => l.id === store.activeId)?.name || ""}」`, 2500, "info");
                        void (plugin as any).applyLanLinkChange?.();
                        scheduleRender();
                    });
                    return;
                }
                if (!input || input.tagName !== "INPUT" || input.type !== "checkbox") return;
                const planRow = input.closest(".syfe-odsync__row") as HTMLElement | null;
                const planId = String(planRow?.dataset.id || self._selected || "");
                const plan = planId ? self._plans?.[planId] : undefined;
                if (!plan) return;
                if (input.dataset.planAll) {
                    plan.selected = input.checked
                        ? new Set(plan.report.plan.filter(i => i.kind !== "skip").map(i => i.path))
                        : new Set();
                    render();
                    return;
                }
                const path = String(input.dataset.planCheck || "");
                if (!path) return;
                if (input.checked) plan.selected.add(path);
                else plan.selected.delete(path);
                render();
            };
            this._changeHandler = changeHandler;
            this.element.addEventListener("change", changeHandler);

            const stateHandler = (): void => scheduleRender();
            this._stateHandler = stateHandler;
            window.addEventListener(LAN_SYNC_STATE_EVENT, stateHandler);

            const storageHandler = (e: StorageEvent): void => {
                if (!e.key || e.key === LAN_SYNC_STATE_KEY) {
                    reloadLanSyncStates();
                    scheduleRender();
                } else if (/lanSyncTasks|config/i.test(e.key)) {
                    scheduleRender();
                }
            };
            this._storageHandler = storageHandler;
            window.addEventListener("storage", storageHandler);

            this._timer = window.setInterval(() => {
                if (!self.element.offsetParent) return;
                scheduleRender();
            }, 5000);

            render();
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: LanSyncDockInstance) {
            if (this._clickHandler) this.element.removeEventListener("click", this._clickHandler);
            if (this._changeHandler) this.element.removeEventListener("change", this._changeHandler);
            if (this._stateHandler) window.removeEventListener(LAN_SYNC_STATE_EVENT, this._stateHandler);
            if (this._storageHandler) window.removeEventListener("storage", this._storageHandler);
            if (this._timer) clearInterval(this._timer);
            if (this._renderTimer) clearTimeout(this._renderTimer);
            this._clickHandler = undefined;
            this._stateHandler = undefined;
            this._storageHandler = undefined;
            this._timer = undefined;
            this._renderTimer = undefined;
            this._selected = undefined;
            this._reports = undefined;
            this._plans = undefined;
            this._busy = undefined;
        },
    };
}
