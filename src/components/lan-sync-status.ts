// 桌面状态栏:局域网同步状态。
// 显示当前是同步中 / 已同步(绿) / 失败(红) / 暂停或校验异常(橙) / 待同步,
// 点击打开侧边栏「局域网同步」面板。判定口径与 LAN 同步面板保持一致,
// 避免重启后本地残留「上次同步被中断」把已成功的任务标成失败。
import {countLanSyncReportFailures, parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {
    LAN_SYNC_STATE_EVENT,
    fetchLanDaemonRun,
    getLanAutoMinutes,
    getLanSyncStates,
    isLanTaskRunning,
} from "../api/lan-sync-runtime";
import {listLanSyncRuns, type LanSyncRunRecord} from "../api/lan-diagnostics";
import {formatLanFolderStatusBytes} from "../api/lan-sync-folder-status";
import {mountStatusPopover, type StatusPopTone, type StatusPopoverHandle} from "./status-popover";

type StatusTone = "running" | "error" | "warn" | "done" | "idle";

interface TaskView {
    task: LanSyncTask;
    tone: StatusTone;
    text: string;
    detail: string;
}

let item: HTMLButtonElement | null = null;
let dot: HTMLSpanElement | null = null;
let label: HTMLSpanElement | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let stateHandler: (() => void) | null = null;
let refreshing = false;
let pop: StatusPopoverHandle | null = null;
let refreshEpoch = 0;

/** 0.6.1018：状态栏局域网同步刷新生命周期计划。销毁或重建后旧刷新失效，不再处理结果、写回界面或复位新实例状态。 */
export function lanSyncStatusRefreshLifecyclePlan(destroyed: boolean, phase: string): {proceed: boolean; applyUi: boolean; clearRefreshing: boolean; breakLoop: boolean} {
    if (destroyed === true) return {proceed: false, applyUi: false, clearRefreshing: false, breakLoop: true};
    if (phase === "after-daemon" || phase === "after-history") return {proceed: true, applyUi: true, clearRefreshing: false, breakLoop: false};
    if (phase === "before-apply" || phase === "no-task") return {proceed: true, applyUi: true, clearRefreshing: false, breakLoop: false};
    if (phase === "finally") return {proceed: true, applyUi: false, clearRefreshing: true, breakLoop: false};
    return {proceed: false, applyUi: false, clearRefreshing: false, breakLoop: false};
}

/** 测试用：0.6.1018 状态栏局域网同步刷新销毁后门控（8 项）。 */
export function lanSyncStatusRefreshLifecycle1018ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveDaemon = lanSyncStatusRefreshLifecyclePlan(false, "after-daemon");
    const deadDaemon = lanSyncStatusRefreshLifecyclePlan(true, "after-daemon");
    const aliveApply = lanSyncStatusRefreshLifecyclePlan(false, "before-apply");
    const deadApply = lanSyncStatusRefreshLifecyclePlan(true, "before-apply");
    const aliveNoTask = lanSyncStatusRefreshLifecyclePlan(false, "no-task");
    const deadNoTask = lanSyncStatusRefreshLifecyclePlan(true, "no-task");
    const aliveFinally = lanSyncStatusRefreshLifecyclePlan(false, "finally");
    const deadFinally = lanSyncStatusRefreshLifecyclePlan(true, "finally");
    const unknown = lanSyncStatusRefreshLifecyclePlan(false, "unknown");
    const checks = [
        {name: "状态栏同步刷新存活时允许继续拉取历史", pass: aliveDaemon.proceed === true && aliveDaemon.breakLoop === false},
        {name: "状态栏同步刷新销毁后拉取返回立即中止", pass: deadDaemon.proceed === false && deadDaemon.applyUi === false && deadDaemon.breakLoop === true},
        {name: "状态栏同步刷新存活时允许应用界面与弹窗", pass: aliveApply.proceed === true && aliveApply.applyUi === true},
        {name: "状态栏同步刷新销毁后不应用界面不写回", pass: deadApply.proceed === false && deadApply.applyUi === false && deadApply.breakLoop === true},
        {name: "状态栏同步刷新存活时允许处理无任务隐藏状态", pass: aliveNoTask.proceed === true && aliveNoTask.applyUi === true},
        {name: "状态栏同步刷新销毁后无任务分支不隐藏不渲染", pass: deadNoTask.proceed === false && deadNoTask.applyUi === false && deadNoTask.breakLoop === true},
        {name: "状态栏同步刷新存活时才允许复位刷新中标志", pass: aliveFinally.clearRefreshing === true && deadFinally.clearRefreshing === false},
        {name: "状态栏同步刷新未知阶段一律拒绝且不中断循环", pass: unknown.proceed === false && unknown.applyUi === false && unknown.clearRefreshing === false && unknown.breakLoop === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

const POP_TONE: Record<StatusTone, StatusPopTone> = {
    running: "info",
    error: "error",
    warn: "warn",
    done: "ok",
    idle: "idle",
};

function openLanSyncPanel(plugin: any): void {
    try {
        plugin.openLanSyncPanel?.();
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 打开局域网同步面板失败:", e);
    }
}

/**
 * 状态栏悬浮面板的本机/对端统计差异提示（参考 Syncthing 文件夹本机状态与全局状态不一致提示）。
 * 仅当四项统计齐全且本机与对端文件数/字节数不同时返回文案；缺失或一致返回空串。
 */
export function formatLanSyncStatusLocalDiff(raw: unknown): string {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
    const s = raw as any;
    const vals = [s.localFiles, s.localBytes, s.remoteFiles, s.remoteBytes];
    if (!vals.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) return "";
    const lf = Math.floor(s.localFiles);
    const rf = Math.floor(s.remoteFiles);
    const lb = Math.floor(s.localBytes);
    const rb = Math.floor(s.remoteBytes);
    if (lf === rf && lb === rb) return "";
    return `本机 ${lf} 个/${formatLanFolderStatusBytes(lb)} · 对端 ${rf} 个/${formatLanFolderStatusBytes(rb)}（本机与对端不一致）`;
}

function renderPop(views: TaskView[], extraLines: string[], agg: {tone: StatusTone; text: string}): void {
    if (!pop) return;
    const body = pop.body;
    pop.setTitle("局域网同步");
    pop.setTone(POP_TONE[agg.tone]);
    pop.setDetailText("打开同步面板");
    pop.setDetailVisible(true);
    body.textContent = "";

    const summary = document.createElement("div");
    summary.className = "syfe-status-pop__summary";
    const main = document.createElement("span");
    main.textContent = agg.text;
    const sub = document.createElement("span");
    sub.className = "syfe-status-pop__summary-sub";
    sub.textContent = views.length ? `${views.length} 个任务` : "";
    summary.append(main, sub);
    body.appendChild(summary);

    if (!views.length) {
        const empty = document.createElement("div");
        empty.className = "syfe-status-pop__empty";
        empty.textContent = "还没有配置局域网同步任务";
        body.appendChild(empty);
    } else {
        const list = document.createElement("div");
        list.className = "syfe-status-pop__list";
        for (const v of views) {
            const row = document.createElement("div");
            row.className = "syfe-status-pop__item";
            row.dataset.tone = v.tone;
            const head = document.createElement("div");
            head.className = "syfe-status-pop__itemhead";
            const name = document.createElement("span");
            name.className = "syfe-status-pop__itemname";
            name.textContent = v.task.name || v.task.id;
            const badge = document.createElement("span");
            badge.className = "syfe-status-pop__badge";
            badge.dataset.tone = v.tone;
            badge.textContent = v.text;
            head.append(name, badge);
            row.appendChild(head);
            if (v.detail) {
                const detail = document.createElement("div");
                detail.className = "syfe-status-pop__itemdetail";
                detail.textContent = v.detail;
                row.appendChild(detail);
            }
            list.appendChild(row);
        }
        body.appendChild(list);
    }

    for (const line of extraLines) {
        if (!line) continue;
        const extra = document.createElement("div");
        extra.className = "syfe-status-pop__itemdetail";
        extra.textContent = line;
        body.appendChild(extra);
    }
}

function aggregate(views: TaskView[]): {tone: StatusTone; text: string} {
    if (!views.length) return {tone: "idle", text: "局域网待同步"};
    if (views.some(v => v.tone === "running")) return {tone: "running", text: "局域网同步中"};
    if (views.some(v => v.tone === "error")) return {tone: "error", text: "局域网同步失败"};
    const warns = views.filter(v => v.tone === "warn");
    if (warns.length) {
        const allPaused = warns.every(v => v.text === "已暂停");
        return {tone: "warn", text: allPaused ? "局域网已暂停" : "局域网同步异常"};
    }
    const doneCount = views.filter(v => v.tone === "done").length;
    if (doneCount === views.length) return {tone: "done", text: "局域网已同步"};
    if (doneCount > 0) return {tone: "idle", text: "局域网待同步"};
    return {tone: "idle", text: "局域网待同步"};
}

function applyView(views: TaskView[], extraLines: string[]): void {
    if (!item || !label) return;
    const agg = aggregate(views);
    label.textContent = agg.text;
    item.dataset.tone = agg.tone;
    if (dot) dot.dataset.tone = agg.tone;
    // 不使用浏览器原生 title（原生提示会自动消失且样式不可控），改用自绘悬浮弹窗。
    item.removeAttribute("title");
    item.setAttribute("aria-label", `局域网同步状态：${agg.text}`);
    renderPop(views, extraLines, agg);
}

async function refresh(plugin: any): Promise<void> {
    if (!item || refreshing) return;
    refreshing = true;
    const epoch = refreshEpoch;
    const stale = (): boolean => epoch !== refreshEpoch || !item;
    try {
        const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        if (!tasks.length) {
            if (!lanSyncStatusRefreshLifecyclePlan(stale(), "no-task").applyUi) return;
            item.hidden = true;
            pop?.hide();
            renderPop([], [], {tone: "idle", text: "局域网待同步"});
            return;
        }
        item.hidden = false;
        const states = getLanSyncStates();

        // 后台进程里的真实运行态优先(与面板一致)
        const daemon: Record<string, any> = {};
        await Promise.all(tasks.map(async t => {
            try {
                const dr = await fetchLanDaemonRun(plugin, t.id);
                if (dr && lanSyncStatusRefreshLifecyclePlan(stale(), "after-daemon").proceed) daemon[t.id] = dr;
            } catch {
                // 后台进程不可用时退回本地状态/历史
            }
        }));
        if (!lanSyncStatusRefreshLifecyclePlan(stale(), "after-daemon").proceed) return;

        // 最近一条同步历史:重启后本地状态残留错误时仍能回显成功结果
        const latest: Record<string, LanSyncRunRecord> = {};
        try {
            const runs = await listLanSyncRuns(plugin);
            for (const r of runs) {
                if (!latest[r.taskId] || latest[r.taskId].startedAt < r.startedAt) latest[r.taskId] = r;
            }
        } catch {
            // 读不到历史就只用运行态
        }
        if (!lanSyncStatusRefreshLifecyclePlan(stale(), "after-history").proceed) return;

        const views: TaskView[] = tasks.map(t => {
            const st = states[t.id];
            const phase = st?.phase || "idle";
            const dr = daemon[t.id];
            const drRunning = !!dr && dr.done !== true;
            const drReport = dr?.done && dr?.report ? dr.report : undefined;
            const histRun = latest[t.id];
            const localErrorText = st?.error || st?.message || "";
            const staleInterrupted = phase === "error" && /上次同步.*中断|后台进程已重启/.test(localErrorText);
            // 同样避免更早的失败历史盖住刚完成的预览/本地结果(预览不写历史)
            const localAt = Number(st?.finishedAt || st?.startedAt || 0);
            const localNewerThanHistory = !!st && localAt > 0 && localAt >= Number(histRun?.startedAt || 0);
            const useHistory = !drRunning && !dr?.error && !drReport && !!histRun
                && phase !== "paused" && (phase !== "error" || staleInterrupted)
                && !(localNewerThanHistory && !staleInterrupted);
            const statsForDiff = drReport
                ? drReport.stats
                : (useHistory && histRun ? histRun.details?.stats : st?.summary?.stats);
            // 完成态判定必须和面板/运行态同一来源：校验未通过、失败项、断点待续传都不能显示「已同步」。
            const histVerifyFailed = Number(histRun?.details?.verify?.failed?.length) || 0;
            const verifyFailed = drReport
                ? Number(drReport.verify?.failed?.length) || 0
                : useHistory && histRun
                    ? histVerifyFailed
                    : Math.max(0, Number(st?.summary?.verifyFailed) || 0);
            const failedItems = drReport
                ? countLanSyncReportFailures(drReport)
                : useHistory && histRun
                    ? countLanSyncReportFailures(histRun.details as any)
                    : Math.max(verifyFailed, Number(st?.summary?.failedItems) || 0);
            const incomplete = drReport
                ? drReport.incomplete === true
                : useHistory && histRun
                    ? histRun.details?.incomplete === true
                    : st?.summary?.incomplete === true;
            const partial = drReport
                ? drReport.partial === true
                : useHistory && histRun
                    ? histRun.details?.partial === true
                    : st?.summary?.partial === true;
            const failureDetail = failedItems > 0 ? `${failedItems} 项失败` : (incomplete ? "部分文件断点待续传" : (partial ? "时间片用完，自动续跑" : ""));

            let tone: StatusTone = "idle";
            let text = "待同步";
            let detail = "";

            if (drRunning || isLanTaskRunning(t.id) || phase === "running") {
                tone = "running";
                text = "同步中";
                detail = dr?.progress || "";
            } else if (dr?.error) {
                tone = "error";
                text = "同步失败";
                detail = String(dr.error);
            } else if (drReport) {
                if (drReport.cancelled) {
                    tone = "warn";
                    text = "已取消";
                } else if (partial) {
                    tone = "warn";
                    text = "待续跑";
                    detail = failureDetail;
                } else if (incomplete) {
                    tone = "warn";
                    text = "待续传";
                    detail = failureDetail;
                } else if (failedItems > 0) {
                    tone = "warn";
                    text = verifyFailed > 0 ? "校验异常" : "同步异常";
                    detail = failureDetail;
                } else {
                    tone = "done";
                    text = "已同步";
                }
            } else if (phase === "paused") {
                tone = "warn";
                text = "已暂停";
            } else if (phase === "error" && !staleInterrupted) {
                tone = "error";
                text = "同步失败";
                detail = localErrorText;
            } else if (useHistory && histRun) {
                if (histRun.phase === "error") {
                    tone = "error";
                    text = "同步失败";
                    detail = histRun.error || "";
                } else if (histRun.phase === "paused") {
                    tone = "warn";
                    text = "已暂停";
                } else if (histRun.phase === "cancelled") {
                    tone = "warn";
                    text = "已取消";
                } else if (partial) {
                    tone = "warn";
                    text = "待续跑";
                    detail = failureDetail;
                } else if (incomplete) {
                    tone = "warn";
                    text = "待续传";
                    detail = failureDetail;
                } else if (failedItems > 0) {
                    tone = "warn";
                    text = verifyFailed > 0 ? "校验异常" : "同步异常";
                    detail = failureDetail;
                } else {
                    tone = "done";
                    text = "已同步";
                }
            } else if (phase === "done") {
                if (st?.preview) {
                    // 预览只读扫描不算真正同步完成,别在状态栏显示「已同步」误导用户
                    tone = "idle";
                    text = "预览完成";
                    detail = "仅预览差异，尚未执行同步";
                } else if (partial) {
                    tone = "warn";
                    text = "待续跑";
                    detail = failureDetail;
                } else if (incomplete) {
                    tone = "warn";
                    text = "待续传";
                    detail = failureDetail;
                } else if (failedItems > 0) {
                    tone = "warn";
                    text = verifyFailed > 0 ? "校验异常" : "同步异常";
                    detail = failureDetail;
                } else {
                    tone = "done";
                    text = "已同步";
                }
            } else if (Number(t.lastSyncTs) > 0) {
                tone = "done";
                text = "已同步";
            } else if (phase === "cancelled") {
                tone = "warn";
                text = "已取消";
            }

            const minutes = getLanAutoMinutes(plugin, t);
            const autoDetail = minutes > 0 ? `自动每 ${minutes} 分钟` : (t.liveSync ? "自动轮询已关闭（实时同步接管）" : "自动同步已关闭");
            const localDiff = tone === "running" || tone === "error" ? "" : formatLanSyncStatusLocalDiff(statsForDiff);
            return {
                task: t,
                tone,
                text,
                detail: [detail, localDiff, autoDetail].filter(Boolean).join(" · "),
            };
        });

        if (!lanSyncStatusRefreshLifecyclePlan(stale(), "before-apply").applyUi) return;
        applyView(views, []);
    } finally {
        if (lanSyncStatusRefreshLifecyclePlan(stale(), "finally").clearRefreshing) refreshing = false;
    }
}

/** 在思源底部状态栏创建局域网同步状态条目(布局就绪后调用)。 */
export function initLanSyncStatus(plugin: any): void {
    disposeLanSyncStatus();
    const root = document.querySelector("#status") as HTMLElement | null
        || document.querySelector(".status") as HTMLElement | null;
    if (!root) return;

    item = document.createElement("button");
    item.type = "button";
    item.className = "syfe-lanstatus";
    item.dataset.statusbarEntry = "syfeLanSync";
    item.setAttribute("data-statusbar-entry", "syfeLanSync");
    item.setAttribute("aria-label", "局域网同步状态");
    item.removeAttribute("title");

    dot = document.createElement("span");
    dot.className = "syfe-lanstatus__dot syfe-status-dot";
    label = document.createElement("span");
    label.className = "syfe-lanstatus__label";
    label.textContent = "局域网待同步";
    item.append(dot, label);

    item.addEventListener("click", () => openLanSyncPanel(plugin));

    const help = root.querySelector<HTMLElement>('[data-statusbar-entry="statusHelp"], #statusHelp');
    if (help) root.insertBefore(item, help);
    else root.appendChild(item);

    pop = mountStatusPopover({
        anchor: item,
        title: "局域网同步",
        detailText: "打开同步面板",
        onDetail: () => openLanSyncPanel(plugin),
    });
    renderPop([], [], {tone: "idle", text: "局域网待同步"});

    stateHandler = () => void refresh(plugin);
    window.addEventListener(LAN_SYNC_STATE_EVENT, stateHandler);
    timer = setInterval(() => void refresh(plugin), 5000);
    void refresh(plugin);
}

/** 调试/测试：0.6.602 状态栏悬浮面板本机/对端统计差异提示。 */
export function lanSyncStatusLocalDiff0602ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    const expected = "本机 3 个/1.5 KB · 对端 2 个/1.0 KB（本机与对端不一致）";
    const diffStats = {localFiles: 3, localBytes: 1536, remoteFiles: 2, remoteBytes: 1024};
    try {
        const differs = formatLanSyncStatusLocalDiff(diffStats);
        record("format_local_remote_diff_text", differs === expected, differs);
    } catch (e: any) {
        record("format_local_remote_diff_text", false, String(e?.stack || e));
    }
    try {
        const same = formatLanSyncStatusLocalDiff({localFiles: 2, localBytes: 1024, remoteFiles: 2, remoteBytes: 1024});
        const missing = formatLanSyncStatusLocalDiff({localFiles: 2, localBytes: 1024});
        const invalid = formatLanSyncStatusLocalDiff({localFiles: -1, localBytes: 1024, remoteFiles: 2, remoteBytes: 1024});
        record("format_same_missing_or_invalid_is_empty", same === "" && missing === "" && invalid === "", JSON.stringify({same, missing, invalid}));
    } catch (e: any) {
        record("format_same_missing_or_invalid_is_empty", false, String(e?.stack || e));
    }
    let uiSkipped = true;
    if (item && pop) {
        uiSkipped = false;
        const prevHidden = item.hidden;
        try {
            const task = {
                id: "__syfe_0602_status_diff",
                name: "状态栏差异自检",
                localRoot: "mem://status-diff-0602",
                remoteRootId: "",
                remoteUrl: "",
                direction: "both",
                enabled: false,
            } as any as LanSyncTask;
            const localDiff = formatLanSyncStatusLocalDiff(diffStats);
            const detail = [localDiff, "自动同步已关闭"].filter(Boolean).join(" · ");
            item.hidden = false;
            applyView([{task, tone: "done", text: "已同步", detail}], []);
            item.dispatchEvent(new MouseEvent("mouseenter"));
            const bodyText = pop.body.textContent || "";
            record("status_popover_shows_local_remote_diff",
                pop.element.classList.contains("is-open") && bodyText.includes(localDiff)
                && bodyText.includes("本机 3 个/1.5 KB") && bodyText.includes("对端 2 个/1.0 KB"),
                bodyText);
        } catch (e: any) {
            record("status_popover_shows_local_remote_diff", false, String(e?.stack || e));
        } finally {
            pop.hide();
            item.hidden = prevHidden;
            applyView([], []);
            window.dispatchEvent(new Event(LAN_SYNC_STATE_EVENT));
        }
    }
    return {skipped: false, uiSkipped, checks, ok: checks.every(c => c.pass)};
}

export function disposeLanSyncStatus(): void {
    // 0.6.1018：递增刷新代次，令在途 refresh 在下一检查点直接失效；不触碰可能已被新实例占用的 DOM。
    refreshEpoch += 1;
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (stateHandler) {
        window.removeEventListener(LAN_SYNC_STATE_EVENT, stateHandler);
        stateHandler = null;
    }
    refreshing = false;
    pop?.destroy();
    pop = null;
    item?.remove();
    item = null;
    dot = null;
    label = null;
}