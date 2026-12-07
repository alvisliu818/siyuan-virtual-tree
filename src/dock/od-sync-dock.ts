// 侧边栏「OneDrive 同步」面板。
//
// 「OneDrive 云同步」对话框负责编辑任务(路径/方向/白黑名单/自动同步);
// 这个面板只做日常查看与轻操作:每个任务的状态/进度、上次同步时间、
// 立即同步、预览差异、全部同步,以及跳转任务管理/账号授权。
//
// 运行状态来自 api/onedrive-sync.ts 的 OdSyncRunState:同窗口用自定义事件刷新,
// 其他窗口通过 localStorage 的 storage 事件同步(自动同步可能跑在任意窗口)。
import {showMessage} from "siyuan";
import {OD_SYNC_DOCK_TYPE} from "../constants";
import {
    OdSyncTask,
    OD_SYNC_STATE_EVENT,
    OD_SYNC_STATE_KEY,
    OdSyncRunState,
    getOdSyncStates,
    getOdAutoLastTry,
    isOdTaskRunning,
    parseOdSyncTasks,
    reloadOdSyncStates,
    runOdSyncTask,
    previewOdSyncTask,
    saveOdSyncTasks,
} from "../api/onedrive-sync";
import {isOneDriveConfigured} from "../api/onedrive";
import {openOdSyncDialog} from "../components/od-sync-dialog";
import {openOneDriveDialog} from "../components/onedrive-dialog";
import {LanSyncReport} from "../api/lan-sync";

export interface IPluginForOdSync {
    app: any;
    name: string;
    config: any;
}

interface OdSyncDockInstance {
    element: HTMLElement;
    _selected?: string;
    _busy?: boolean;
    _reports?: Record<string, string>;
    _clickHandler?: (e: MouseEvent) => void;
    _stateHandler?: () => void;
    _storageHandler?: (e: StorageEvent) => void;
    _timer?: number;
    _renderTimer?: number;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function directionLabel(d: OdSyncTask["direction"]): string {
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

function stateSummary(st?: OdSyncRunState, hasSynced = false): string {
    if (!st) return hasSynced ? "上次同步完成(结果未记录)" : "尚未同步";
    if (st.phase === "running") return `同步中 · ${st.message || "准备中…"}`;
    if (st.phase === "error") return `失败 · ${st.error || st.message || "未知错误"}`;
    const s = st.summary;
    const counts = s
        ? `推送 ${s.pushed} · 拉取 ${s.pulled}${s.deletedRemote ? ` · 远端删除 ${s.deletedRemote}` : ""}${s.conflicts ? ` · 冲突 ${s.conflicts}` : ""}${s.skipped ? ` · 跳过 ${s.skipped}` : ""}`
        : "";
    return `${st.preview ? "预览完成" : "同步完成"}${counts ? ` · ${counts}` : ""}`;
}

function nextAutoText(t: OdSyncTask): string {
    const minutes = Number(t.autoMinutes) || 0;
    if (minutes <= 0) return "";
    const last = Math.max(Number(t.lastSyncTs) || 0, getOdAutoLastTry(t.id));
    if (!last) return `每 ${minutes} 分钟`;
    const left = last + minutes * 60_000 - Date.now();
    return left > 0 ? `约 ${Math.max(1, Math.ceil(left / 60_000))} 分钟后` : "即将自动同步";
}

function formatReport(report: LanSyncReport): string {
    const lines: string[] = [];
    const push = (label: string, list: string[]) => {
        if (!list.length) return;
        lines.push(`${label}(${list.length}):`);
        for (const it of list.slice(0, 40)) lines.push("  " + it);
        if (list.length > 40) lines.push(`  … 共 ${list.length} 条`);
    };
    push("推送云端", report.pushed);
    push("拉取本地", report.pulled);
    push("已提交云端删除", report.deletedRemote);
    push("云端已删除(本地保留)", report.remoteDeleted);
    push("冲突已留副本", report.conflictCopies);
    push("冲突跳过", report.conflicts);
    push("其他跳过", report.skipped);
    if (!lines.length) lines.push("两侧已一致,无需同步");
    return lines.join("\n");
}

export function createOdSyncDockConfig(plugin: IPluginForOdSync) {
    return {
        type: OD_SYNC_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 280, height: 0},
            icon: "iconCloud",
            title: "OneDrive 同步",
            hotkey: "",
            show: true,
            // 与 mount-tree(1)/backlink(2)/recent(3)/tag(4)/git(5) 错开
            index: 6,
        },
        data: {},
        init(this: OdSyncDockInstance) {
            const self = this;
            this.element.classList.add("syfe-odsync", "fn__flex-column");
            this.element.innerHTML = `
                <div class="block__icons syfe-odsync__toolbar">
                    <div class="block__logo">
                        <svg class="block__logoicon"><use xlink:href="#iconCloud"></use></svg>
                        <span class="block__logotext">OneDrive 同步</span>
                    </div>
                    <span class="fn__flex-1 fn__space"></span>
                    <span class="block__icon ariaLabel" data-action="sync-all" aria-label="全部同步" data-position="north">
                        <svg><use xlink:href="#iconPlay"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="refresh" aria-label="刷新" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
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

            const tasksNow = (): OdSyncTask[] => parseOdSyncTasks(plugin.config?.odSyncTasks);

            const render = (): void => {
                const tasks = tasksNow();
                const states = getOdSyncStates();
                const configured = isOneDriveConfigured();
                const auto = tasks.filter(t => Number(t.autoMinutes) > 0).length;
                const live = tasks.filter(t => t.liveSync).length;
                const running = tasks.filter(t => states[t.id]?.phase === "running" || isOdTaskRunning(t.id)).length;
                const latest = tasks.reduce((max, t) => Math.max(max, Number(t.lastSyncTs) || 0), 0);

                summaryEl.innerHTML = !configured
                    ? `<span class="syfe-odsync__warn">未授权 OneDrive 账号</span>
                       <span class="syfe-odsync__link" data-action="account">去授权</span>`
                    : `<span>${tasks.length} 个任务</span>
                       ${auto ? `<span>· 自动 ${auto}</span>` : ""}
                       ${live ? `<span>· 实时 ${live}</span>` : ""}
                       ${running ? `<span class="syfe-odsync__running">· 同步中 ${running}</span>` : (latest ? `<span>· 最近 ${relativeTime(latest)}</span>` : "")}`;

                if (!tasks.length) {
                    listEl.innerHTML = `<div class="syfe-odsync__empty">
                        ${configured ? "还没有同步任务" : "先在设置 → OneDrive 完成账号授权"}
                        <div><span class="syfe-odsync__link" data-action="new">新建同步任务…</span></div>
                    </div>`;
                    return;
                }

                const keepTop = scrollEl.scrollTop;
                listEl.innerHTML = tasks.map(t => {
                    const st = states[t.id];
                    const phase = st?.phase || "idle";
                    const autoText = nextAutoText(t);
                    const badges: string[] = [];
                    if (autoText) badges.push(`<span class="syfe-odsync__badge" title="${esc(autoText)}">自动 ${Number(t.autoMinutes)}′</span>`);
                    if (t.liveSync) badges.push(`<span class="syfe-odsync__badge">实时</span>`);
                    if (t.direction !== "both") badges.push(`<span class="syfe-odsync__badge">${esc(directionLabel(t.direction))}</span>`);
                    const on = self._selected === t.id;
                    const busy = phase === "running" || isOdTaskRunning(t.id);
                    const detail = on ? `
                        <div class="syfe-odsync__detail">
                            <div class="syfe-odsync__kv"><span>本端</span><b title="${esc(t.localRoot)}">${esc(t.localRoot)}</b></div>
                            <div class="syfe-odsync__kv"><span>远端</span><b title="${esc(t.remotePath)}">${esc(t.remotePath)}</b></div>
                            <div class="syfe-odsync__kv"><span>方向</span><b>${esc(directionLabel(t.direction))}</b></div>
                            <div class="syfe-odsync__kv"><span>上次</span><b>${esc(relativeTime(t.lastSyncTs))}</b></div>
                            <div class="syfe-odsync__actions">
                                <button class="b3-button b3-button--text" data-sync="${esc(t.id)}"${busy ? " disabled" : ""}>${busy ? "同步中…" : "立即同步"}</button>
                                <button class="b3-button b3-button--text" data-preview="${esc(t.id)}"${busy ? " disabled" : ""}>预览差异</button>
                                <button class="b3-button b3-button--text" data-edit="${esc(t.id)}">编辑任务…</button>
                            </div>
                            ${self._reports?.[t.id] ? `<pre class="syfe-odsync__report">${esc(self._reports[t.id])}</pre>` : ""}
                        </div>` : "";
                    return `
                    <div class="syfe-odsync__row${on ? " syfe-odsync__row--on" : ""}" data-id="${esc(t.id)}">
                        <div class="syfe-odsync__head">
                            <span class="syfe-odsync__dot syfe-odsync__dot--${busy ? "running" : phase}"></span>
                            <span class="syfe-odsync__name" title="${esc(t.name || t.id)}">${esc(t.name || t.id)}</span>
                            ${badges.join("")}
                            <span class="syfe-odsync__run" data-run="${esc(t.id)}" title="立即同步">
                                <svg><use xlink:href="#iconPlay"></use></svg>
                            </span>
                        </div>
                        <div class="syfe-odsync__sub" title="${esc(t.remotePath)}">${esc(t.remotePath)} · ${esc(relativeTime(t.lastSyncTs))}</div>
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
                // 重新读配置,避免覆盖对话框里未保存的编辑
                const fresh = tasksNow();
                const hit = fresh.find(t => t.id === id);
                if (!hit) return;
                hit.lastSyncTs = Date.now();
                await saveOdSyncTasks(plugin as any, fresh);
            };

            const runOne = async (id: string, silent = false): Promise<void> => {
                if (self._busy) {
                    showMessage("已有同步任务在进行,请稍候", 2500, "info");
                    return;
                }
                const task = tasksNow().find(t => t.id === id);
                if (!task) return;
                if (!isOneDriveConfigured()) {
                    showMessage("请先在设置 → OneDrive 完成账号授权", 4000, "error");
                    return;
                }
                if (isOdTaskRunning(id)) {
                    showMessage(`任务「${task.name || task.id}」正在同步`, 2500, "info");
                    return;
                }
                self._busy = true;
                delete self._reports?.[id];
                scheduleRender();
                try {
                    const report = await runOdSyncTask(plugin as any, task, false, msg => {
                        void msg;
                        scheduleRender();
                    });
                    self._reports = {...self._reports, [id]: formatReport(report)};
                    await saveLastSync(id);
                    if (!silent) {
                        const s = report;
                        showMessage(
                            `同步完成:推送 ${s.pushed.length} · 拉取 ${s.pulled.length}${s.conflicts.length + s.conflictCopies.length ? ` · 冲突 ${s.conflicts.length + s.conflictCopies.length}` : ""}`,
                            5000,
                            "info",
                        );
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
                if (!isOneDriveConfigured()) {
                    showMessage("请先在设置 → OneDrive 完成账号授权", 4000, "error");
                    return;
                }
                self._busy = true;
                delete self._reports?.[id];
                scheduleRender();
                try {
                    const report = await previewOdSyncTask(plugin as any, task, msg => {
                        void msg;
                        scheduleRender();
                    });
                    self._reports = {...self._reports, [id]: formatReport(report)};
                    showMessage("预览完成(未修改任何文件)", 3000, "info");
                } catch (e) {
                    const msg = String((e as Error)?.message || e);
                    self._reports = {...self._reports, [id]: `预览失败: ${msg}`};
                    showMessage(`预览失败:${msg}`, 7000, "error");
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
                const ids = tasksNow().filter(t => !isOdTaskRunning(t.id)).map(t => t.id);
                if (!ids.length) {
                    showMessage("没有可同步的任务", 2500, "info");
                    return;
                }
                for (const id of ids) {
                    // runOne 内部维护 _busy;全部同步要串行
                    await runOne(id, true);
                }
                showMessage("全部同步完成", 3000, "info");
            };

            const clickHandler = (e: MouseEvent): void => {
                const target = e.target as HTMLElement;
                const runEl = target.closest("[data-run]") as HTMLElement | null;
                if (runEl) {
                    e.stopPropagation();
                    void runOne(String(runEl.dataset.run || ""));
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
                const editEl = target.closest("[data-edit]") as HTMLElement | null;
                if (editEl) {
                    openOdSyncDialog(plugin as any);
                    return;
                }
                const actionEl = target.closest("[data-action]") as HTMLElement | null;
                if (actionEl) {
                    const action = actionEl.dataset.action;
                    if (action === "sync-all") void runAll();
                    else if (action === "refresh") render();
                    else if (action === "manage") openOdSyncDialog(plugin as any);
                    else if (action === "account") openOneDriveDialog();
                    else if (action === "new") openOdSyncDialog(plugin as any);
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

            const stateHandler = (): void => scheduleRender();
            this._stateHandler = stateHandler;
            window.addEventListener(OD_SYNC_STATE_EVENT, stateHandler);

            // 其他窗口(自动同步可能在别的窗口跑)写 localStorage 时,storage 事件会通知本窗口
            const storageHandler = (e: StorageEvent): void => {
                if (!e.key || e.key === OD_SYNC_STATE_KEY) {
                    reloadOdSyncStates();
                    scheduleRender();
                } else if (/odSyncTasks|config/i.test(e.key)) {
                    scheduleRender();
                }
            };
            this._storageHandler = storageHandler;
            window.addEventListener("storage", storageHandler);

            // 定时刷新:相对时间会变;别的窗口改了任务配置也能跟上
            this._timer = window.setInterval(() => {
                if (!self.element.offsetParent) return;
                scheduleRender();
            }, 5000);

            render();
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: OdSyncDockInstance) {
            if (this._clickHandler) this.element.removeEventListener("click", this._clickHandler);
            if (this._stateHandler) window.removeEventListener(OD_SYNC_STATE_EVENT, this._stateHandler);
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
        },
    };
}
