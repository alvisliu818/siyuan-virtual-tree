// 局域网同步「详细日志」页签。
//
// 目标:不用再去翻 external/lan-detail.log —— 每个文件的计划、开始、逐块进度、
// 完成、跳过原因、冲突、服务端收到的对端请求,都在这里实时滚出来。
//
// 数据来源有两条:引擎跑在 daemon 里时向 daemon 的 /lan-sync/log 增量拉,
// 否则读本进程的环形缓冲(见 utils/lan-detail-log)。两条通道都支持 since 增量。
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {LAN_DETAIL_LOG_TAB_TYPE} from "../constants";
import {clearLanDetailLog, fetchLanDetailLog} from "../api/lan-sync-runtime";
import {detailAsText, detailEntries, subscribeDetailLog, type LanDetailEntry} from "../utils/lan-detail-log";
import {
    fmtLanDuration,
    lanPhaseLabel,
    lanTriggerLabel,
    listLanSyncRuns,
    type LanSyncRunRecord,
} from "../api/lan-diagnostics";
import {listOdSyncRuns, type OdSyncRunRecord} from "../api/od-diagnostics";
import {normalizeSkipDetails} from "../utils/lan-skip-reason";

export interface IPluginForLanLogTab {
    app: any;
    name: string;
    config?: any;
    getOpenedTab?: () => {[key: string]: any[]};
}

interface LanLogTabInstance {
    element: HTMLElement;
    data?: {taskId?: string};
    _timer?: number;
    _unsub?: () => void;
    _destroyed?: boolean;
    _entries?: LanDetailEntry[];
    _runs?: LanSyncRunRecord[];
    _seq?: number;
    _host?: string;
}

/** 0.6.1016：详细日志页签异步生命周期计划。页签销毁后加载历史/复制/清空/重启均不写回界面、不继续加载，并中断后续流程。 */
export function lanDetailLogLifecyclePlan(destroyed: boolean, phase: string): {proceed: boolean; mutateRuns: boolean; applyUi: boolean; followUp: boolean; breakLoop: boolean} {
    if (destroyed === true) return {proceed: false, mutateRuns: false, applyUi: false, followUp: false, breakLoop: true};
    if (phase === "load-runs") return {proceed: true, mutateRuns: true, applyUi: false, followUp: false, breakLoop: false};
    if (phase === "restart" || phase === "after-clear") return {proceed: true, mutateRuns: false, applyUi: true, followUp: true, breakLoop: false};
    if (phase === "copy-then" || phase === "tick-then") return {proceed: true, mutateRuns: false, applyUi: true, followUp: false, breakLoop: false};
    return {proceed: false, mutateRuns: false, applyUi: false, followUp: false, breakLoop: false};
}

/** 测试用：0.6.1016 详细日志页签异步销毁后门控（8 项）。 */
export function lanDetailLogLifecycle1016ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveLoad = lanDetailLogLifecyclePlan(false, "load-runs");
    const deadLoad = lanDetailLogLifecyclePlan(true, "load-runs");
    const aliveRestart = lanDetailLogLifecyclePlan(false, "restart");
    const deadClear = lanDetailLogLifecyclePlan(true, "after-clear");
    const aliveCopy = lanDetailLogLifecyclePlan(false, "copy-then");
    const deadCopy = lanDetailLogLifecyclePlan(true, "copy-then");
    const aliveTick = lanDetailLogLifecyclePlan(false, "tick-then");
    const unknown = lanDetailLogLifecyclePlan(false, "unknown");
    const checks = [
        {name: "详细日志页签存活加载历史后允许写回运行记录", pass: aliveLoad.proceed === true && aliveLoad.mutateRuns === true},
        {name: "详细日志页签销毁后加载历史返回不写回", pass: deadLoad.proceed === false && deadLoad.mutateRuns === false && deadLoad.applyUi === false && deadLoad.followUp === false},
        {name: "详细日志页签存活重启允许写回界面并继续加载", pass: aliveRestart.proceed === true && aliveRestart.applyUi === true && aliveRestart.followUp === true},
        {name: "详细日志页签销毁后清空完成不重启不写回", pass: deadClear.proceed === false && deadClear.applyUi === false && deadClear.followUp === false && deadClear.breakLoop === true},
        {name: "详细日志页签存活复制完成允许更新按钮文案", pass: aliveCopy.proceed === true && aliveCopy.applyUi === true},
        {name: "详细日志页签销毁后复制完成不更新界面", pass: deadCopy.proceed === false && deadCopy.applyUi === false && deadCopy.breakLoop === true},
        {name: "详细日志页签存活节拍历史变化允许重绘", pass: aliveTick.proceed === true && aliveTick.applyUi === true && aliveTick.followUp === false},
        {name: "详细日志页签未知阶段一律拒绝且不中断循环", pass: unknown.proceed === false && unknown.mutateRuns === false && unknown.applyUi === false && unknown.followUp === false && unknown.breakLoop === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1068：详细日志页签切换任务/级别触发的异步重载计划。重启时立即作废在途全量/增量日志加载与历史记录请求并清空加载占用；旧响应返回不得写历史、写界面或更新 OneDrive 增量游标；旧加载的 finally 只有仍持有加载所有权时才清占用，不能清掉新加载的占用或允许旧响应继续进入界面。 */
export type LanDetailLogReloadPhase = "restart-begin" | "restart-after-runs" | "runs-return" | "page-return" | "page-finally";
export interface LanDetailLogReloadPlan {
    proceed: boolean;
    invalidate: boolean;
    resetState: boolean;
    applyUi: boolean;
    followUp: boolean;
    mutateRuns: boolean;
    applyOdSince: boolean;
    clearLoading: boolean;
}
export function lanDetailLogReloadPlan(alive: boolean, current: boolean, phase: LanDetailLogReloadPhase): LanDetailLogReloadPlan {
    const off: LanDetailLogReloadPlan = {proceed: false, invalidate: false, resetState: false, applyUi: false, followUp: false, mutateRuns: false, applyOdSince: false, clearLoading: false};
    const known: LanDetailLogReloadPhase[] = ["restart-begin", "restart-after-runs", "runs-return", "page-return", "page-finally"];
    if (!known.includes(phase)) return off;
    if (phase === "page-finally") return current === true ? {proceed: true, invalidate: false, resetState: false, applyUi: false, followUp: false, mutateRuns: false, applyOdSince: false, clearLoading: true} : off;
    if (alive !== true) return off;
    if (phase === "restart-begin") return {proceed: true, invalidate: true, resetState: true, applyUi: true, followUp: true, mutateRuns: false, applyOdSince: false, clearLoading: false};
    if (current !== true) return off;
    if (phase === "restart-after-runs") return {proceed: true, invalidate: false, resetState: false, applyUi: false, followUp: true, mutateRuns: false, applyOdSince: false, clearLoading: false};
    if (phase === "runs-return") return {proceed: true, invalidate: false, resetState: false, applyUi: false, followUp: false, mutateRuns: true, applyOdSince: false, clearLoading: false};
    return {proceed: true, invalidate: false, resetState: false, applyUi: true, followUp: false, mutateRuns: false, applyOdSince: true, clearLoading: false};
}

/** 测试用：0.6.1068 详细日志页签异步重载请求代次与在途加载所有权门控（8 项）。 */
export function lanDetailLogReloadLifecycle1068ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const begin = lanDetailLogReloadPlan(true, false, "restart-begin");
    const beginDead = lanDetailLogReloadPlan(false, true, "restart-begin");
    const afterRuns = lanDetailLogReloadPlan(true, true, "restart-after-runs");
    const afterRunsStale = lanDetailLogReloadPlan(true, false, "restart-after-runs");
    const runs = lanDetailLogReloadPlan(true, true, "runs-return");
    const runsStale = lanDetailLogReloadPlan(true, false, "runs-return");
    const page = lanDetailLogReloadPlan(true, true, "page-return");
    const pageStale = lanDetailLogReloadPlan(true, false, "page-return");
    const pageDead = lanDetailLogReloadPlan(false, true, "page-return");
    const finOwner = lanDetailLogReloadPlan(true, true, "page-finally");
    const finOld = lanDetailLogReloadPlan(true, false, "page-finally");
    const finOwnerDead = lanDetailLogReloadPlan(false, true, "page-finally");
    const unknown = lanDetailLogReloadPlan(true, true, "unknown" as LanDetailLogReloadPhase);
    const off = (p: LanDetailLogReloadPlan): boolean => !p.proceed && !p.invalidate && !p.resetState && !p.applyUi && !p.followUp && !p.mutateRuns && !p.applyOdSince && !p.clearLoading;
    const checks = [
        {name: "存活页签重载开始允许作废在途请求、重置状态并继续重新加载", pass: begin.proceed === true && begin.invalidate === true && begin.resetState === true && begin.applyUi === true && begin.followUp === true && begin.mutateRuns === false},
        {name: "已销毁页签重载开始一律拒绝且不重置界面", pass: off(beginDead)},
        {name: "重载中的历史加载完成后仅当前重载代次允许继续全量加载", pass: afterRuns.proceed === true && afterRuns.followUp === true && off(afterRunsStale)},
        {name: "历史记录请求返回仅当前请求代次允许写回运行记录，旧请求静默", pass: runs.proceed === true && runs.mutateRuns === true && off(runsStale)},
        {name: "日志页请求返回仅当前请求代次允许写界面与 OneDrive 增量游标", pass: page.proceed === true && page.applyUi === true && page.applyOdSince === true && off(pageStale)},
        {name: "页签销毁后日志页请求返回不得写界面或增量游标", pass: off(pageDead)},
        {name: "加载 finally 仅持有当前加载所有权时清占用，旧加载不得清新加载占用（销毁后仍可按所有权清理）", pass: finOwner.proceed === true && finOwner.clearLoading === true && finOwnerDead.clearLoading === true && off(finOld)},
        {name: "未知重载阶段一律拒绝且不作废、不重置、不写界面或游标、不清理占用", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

const MAX_ROWS = 4000;
// 单次渲染上限:4000 行 × 6 个单元格 ≈ 2.4 万节点,同步时每秒重建一次
// 会把 GPU/渲染进程拖死(实测 GPU 进程 90%+、渲染进程随后消失白屏)。
// 缓冲区仍保留 4000 条用于搜索/复制,页面只渲染最近这些行。
const MAX_RENDER_ROWS = 1200;

const LEVEL_LABEL: Record<string, string> = {
    info: "过程",
    warn: "跳过",
    error: "错误",
    block: "分块",
    net: "对端",
};

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function timeOf(at: number): string {
    const d = new Date(at);
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

// daemon 和渲染进程各有一份环形缓冲,同一轮同步的日志可能两边都有。
// seq 是各进程独立自增的,不能拿来去重;用「时间+任务+事件+路径+正文」。
function entryKey(e: LanDetailEntry): string {
    return `${e.taskId}\u0000${e.at}\u0000${e.event}\u0000${e.rel || ""}\u0000${e.message}`;
}

function dedupeEntries(list: LanDetailEntry[]): LanDetailEntry[] {
    const seen = new Set<string>();
    const out: LanDetailEntry[] = [];
    for (const e of list) {
        const key = entryKey(e);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e);
    }
    return out.sort((a, b) => a.at - b.at);
}

interface TaskOption {
    id: string;
    name: string;
    engine: "lan" | "od";
}

function parseTaskList(raw: any): any[] {
    try {
        const list = typeof raw === "string" ? JSON.parse(raw || "[]") : (raw || []);
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

function taskOptions(plugin: IPluginForLanLogTab): TaskOption[] {
    const lan = parseTaskList(plugin?.config?.lanSyncTasks).map((t: any) => ({
        id: String(t.id || ""),
        name: String(t.name || t.id || ""),
        engine: "lan" as const,
    }));
    const od = parseTaskList(plugin?.config?.odSyncTasks).map((t: any) => ({
        id: String(t.id || ""),
        name: String(t.name || t.id || ""),
        engine: "od" as const,
    }));
    return [...lan.filter(t => t.id), ...od.filter(t => t.id)];
}

// 详细日志按「同步历史」分组;OneDrive 运行记录字段与 LAN 略有差异,转成同一形状。
function odRunAsLan(r: OdSyncRunRecord): LanSyncRunRecord {
    return {
        id: r.id,
        taskId: r.taskId,
        taskName: r.taskName,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        durationMs: r.durationMs,
        trigger: "manual",
        phase: r.phase,
        message: r.message,
        error: r.error,
        direction: r.direction,
        localRoot: r.localRoot,
        remoteUrl: r.remotePath,
        remoteRootId: "",
        details: {
            pushed: r.details.pushed,
            pulled: r.details.pulled,
            deletedRemote: r.details.deletedRemote,
            deletedLocal: r.details.deletedLocal,
            remoteDeleted: r.details.remoteDeleted,
            ignoredRemoteDeletes: [],
            conflicts: r.details.conflicts,
            conflictCopies: r.details.conflictCopies,
            autoMerged: [],
            skipped: r.details.skipped,
            skippedDetail: [],
            planItems: r.details.planItems,
        },
    };
}

export function openLanDetailLogTab(plugin: IPluginForLanLogTab, taskId = ""): void {
    const opened = plugin.getOpenedTab?.()?.[LAN_DETAIL_LOG_TAB_TYPE] || [];
    const existing = opened[0] as any;
    if (existing) {
        const tab = existing.parent;
        if (tab?.headElement) (tab.headElement as HTMLElement).click();
        if (taskId) existing.data = {...(existing.data || {}), taskId};
        return;
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + LAN_DETAIL_LOG_TAB_TYPE,
            icon: "iconList",
            title: "同步详细日志",
            data: {taskId},
        },
    } as any);
}

// 布局恢复时插件模型还没注册,思源会把「同步详细日志」页签渲染成
// 「此页签的插件暂不可用或无法确定归属」并保留 data-initdata。
// 插件 onload/onLayoutReady 之后调用这里自动重建,用户不必手动点「重试」。
// 只处理仍带 data-initdata 的页签 —— 已经正常初始化的页签思源会移除该属性。
export function repairOrphanLanLogTabs(plugin: IPluginForLanLogTab): number {
    const want = plugin.name + LAN_DETAIL_LOG_TAB_TYPE;
    let fixed = 0;
    try {
        const heads = Array.from(document.querySelectorAll<HTMLElement>(".layout-tab-bar .item[data-initdata]"));
        for (const head of heads) {
            let init: any;
            try {
                init = JSON.parse(head.getAttribute("data-initdata") || "{}");
            } catch {
                continue;
            }
            if (init?.instance !== "Custom" || init?.customModelType !== want) continue;
            const taskId = String(init?.customModelData?.taskId || "");
            const bar = head.parentElement;
            const others = bar
                ? Array.from(bar.querySelectorAll<HTMLElement>(".item[data-id]")).filter((it) => it !== head)
                : [];
            if (others.length > 0) {
                // 先切到相邻页签再切回来:思源 switchTab 见到 data-initdata 会用已注册的工厂重建
                others[0].dispatchEvent(new MouseEvent("click", {bubbles: true}));
                window.setTimeout(() => head.dispatchEvent(new MouseEvent("click", {bubbles: true})), 60);
            } else {
                // 这一栏只有它一个页签:关掉再开一个新的
                head.querySelector<HTMLElement>(".item__close")?.click();
                window.setTimeout(() => openLanDetailLogTab(plugin, taskId), 120);
            }
            fixed++;
        }
    } catch (e) {
        console.warn("[syfe-lanlog] 修复孤立日志页签失败:", e);
    }
    return fixed;
}

export function createLanDetailLogTabConfig(plugin: IPluginForLanLogTab) {
    return {
        type: LAN_DETAIL_LOG_TAB_TYPE,
        init(this: LanLogTabInstance) {
            this._entries = [];
            this._seq = 0;
            this.element.classList.add("syfe-lanlog", "fn__flex-column");
            const tasks = taskOptions(plugin);
            const currentTask = String(this.data?.taskId || "");
            const showEngine = new Set(tasks.map(t => t.engine)).size > 1;
            const odIds = new Set(tasks.filter(t => t.engine === "od").map(t => t.id));
            let odSinceAt = 0;

            // OneDrive 的日志只写在本渲染进程的环形缓冲里;daemon 的 /lan-sync/log
            // 看不到它。选中 OneDrive 任务时直接读本地,「全部任务」时把本地
            // OneDrive 条目并进 daemon 结果,否则页签永远空白。
            const fetchPage = async (query: {taskId?: string; since?: number; limit?: number; levels?: any[]}): Promise<{entries: LanDetailEntry[]; lastSeq: number; host: string; odSinceAt?: number}> => {
                const taskId = String(query.taskId || "");
                const limit = Number(query.limit) || 3000;
                if (taskId && odIds.has(taskId)) {
                    // 选中 OneDrive 任务:daemon 的日志文件回填 + 本进程这一轮的新日志都要
                    const local = detailEntries({...query, since: 0} as any);
                    let remote: {entries: LanDetailEntry[]; lastSeq: number; host: string} = {entries: [], lastSeq: 0, host: "local"};
                    try {
                        remote = await fetchLanDetailLog(plugin as any, {...query, since: 0} as any);
                    } catch { /* daemon 不可用就只用本进程 */ }
                    return {
                        entries: dedupeEntries([...(remote.entries || []), ...local.entries]).slice(-limit),
                        lastSeq: local.lastSeq,
                        host: remote.host === "daemon" ? "mixed" : "local",
                    };
                }
                const page = await fetchLanDetailLog(plugin as any, query as any);
                if (!odIds.size) return page;
                const local = detailEntries({...query, taskId: undefined, since: 0} as any);
                const fresh = local.entries.filter(e => odIds.has(e.taskId) && e.at > odSinceAt);
                if (!fresh.length) return page;
                return {...page, entries: dedupeEntries([...(page.entries || []), ...fresh]).slice(-limit), odSinceAt: Math.max(odSinceAt, ...fresh.map(e => e.at))};
            };

            this.element.innerHTML = `
<div class="syfe-lanlog__head">
    <div class="syfe-lanlog__row">
        <span class="syfe-lanlog__title">同步详细日志</span>
        <select class="b3-select syfe-lanlog__task">
            <option value="">全部任务</option>
            ${tasks.map(t => `<option value="${esc(t.id)}"${t.id === currentTask ? " selected" : ""}>${esc(showEngine ? `${t.engine === "od" ? "OneDrive" : "局域网"} · ${t.name}` : t.name)}</option>`).join("")}
        </select>
        <input class="b3-text-field syfe-lanlog__search" placeholder="过滤路径/关键词…" />
        <span class="syfe-lanlog__host"></span>
        <span class="fn__flex-1"></span>
        <button class="b3-button b3-button--outline" data-action="pause">暂停滚动</button>
        <button class="b3-button b3-button--outline" data-action="copy">复制全部</button>
        <button class="b3-button b3-button--outline" data-action="clear">清空</button>
    </div>
    <div class="syfe-lanlog__row syfe-lanlog__levels">
        <span class="syfe-lanlog__chip" data-level="">全部</span>
        <span class="syfe-lanlog__chip is-on" data-level="info">过程</span>
        <span class="syfe-lanlog__chip" data-level="block">分块</span>
        <span class="syfe-lanlog__chip" data-level="warn">跳过/冲突</span>
        <span class="syfe-lanlog__chip" data-level="error">错误</span>
        <span class="syfe-lanlog__chip" data-level="net">对端请求</span>
        <span class="syfe-lanlog__stat"></span>
    </div>
</div>
<div class="syfe-lanlog__list"></div>`;

            const listEl = this.element.querySelector(".syfe-lanlog__list") as HTMLElement;
            const taskSel = this.element.querySelector(".syfe-lanlog__task") as HTMLSelectElement;
            const searchEl = this.element.querySelector(".syfe-lanlog__search") as HTMLInputElement;
            const hostEl = this.element.querySelector(".syfe-lanlog__host") as HTMLElement;
            const statEl = this.element.querySelector(".syfe-lanlog__stat") as HTMLElement;
            const pauseBtn = this.element.querySelector('[data-action="pause"]') as HTMLButtonElement;
            const chips = Array.from(this.element.querySelectorAll(".syfe-lanlog__chip")) as HTMLElement[];

            let paused = false;
            // 默认只看文件级过程(plan/push:start/push:done/skip/conflict):
            // 分块日志一轮同步就上万条,默认全量会把「每个文件」淹掉,想看逐块再点「分块」。
            let level = "info";
            let keyword = "";
            let loadSeq = 0;
            let loadingSeq = 0;
            let runsReqSeq = 0;
            let restartEpoch = 0;
            let tickCount = 0;
            let lastRenderSig = "";
            // 折叠的同步轮次(默认全展开;点分组标题可折叠)
            const collapsed = new Set<string>();

            const dayTimeOf = (at: number): string => {
                const d = new Date(at);
                const p = (n: number): string => String(n).padStart(2, "0");
                return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
            };

            // 一轮同步的分组标题:时间、任务、触发方式、结果、推送/拉取/跳过/冲突、耗时
            const groupHeader = (run: LanSyncRunRecord): string => {
                const d = run.details;
                const bits = [`推送 ${d.pushed.length}`, `拉取 ${d.pulled.length}`];
                const skipped = normalizeSkipDetails(d).length;
                if (skipped) bits.push(`跳过 ${skipped}`);
                if (d.conflictCopies.length) bits.push(`冲突 ${d.conflictCopies.length}`);
                if (run.phase === "error" && run.error) bits.push(`错误：${run.error.slice(0, 80)}`);
                const phaseCls = run.phase === "error" ? "is-error" : run.phase === "cancelled" || run.phase === "paused" ? "is-warn" : "is-ok";
                return `<div class="syfe-lanlog__grouphead" title="点击折叠/展开这一轮">
    <span class="syfe-lanlog__caret">▾</span>
    <span class="syfe-lanlog__gtime">${esc(dayTimeOf(run.startedAt))}</span>
    <span class="syfe-lanlog__gtask">${esc(run.taskName || run.taskId)}</span>
    <span class="syfe-lanlog__gtrigger">${esc(lanTriggerLabel(run.trigger))}</span>
    <span class="syfe-lanlog__gphase ${phaseCls}">${esc(lanPhaseLabel(run))}</span>
    <span class="syfe-lanlog__gstat">${esc(bits.join(" · "))} · ${esc(fmtLanDuration(run.durationMs))}</span>
</div>`;
            };

            const render = (force = false): void => {
                const all = this._entries || [];
                const kw = keyword.trim().toLowerCase();
                const shown = all.filter(e => {
                    if (level && e.level !== level) return false;
                    if (!kw) return true;
                    return `${e.rel || ""} ${e.message} ${e.event}`.toLowerCase().includes(kw);
                });
                // 按「同步历史」分组:每条日志归到它发生时间所在的那一轮同步。
                // 同一任务按开始时间倒序匹配,第一条命中的就是最近一轮;找不到归属的放最后。
                const runs = (this._runs || [])
                    .filter(r => !taskSel.value || r.taskId === taskSel.value)
                    .sort((a, b) => b.startedAt - a.startedAt);
                const visible = shown.slice(-MAX_RENDER_ROWS);
                const buckets = new Map<string, {run?: LanSyncRunRecord; entries: LanDetailEntry[]}>();
                for (const e of visible) {
                    const hit = runs.find(r => r.taskId === e.taskId && r.startedAt - 2000 <= e.at);
                    const key = hit ? `${hit.taskId}:${hit.startedAt}` : "unassigned";
                    const bucket = buckets.get(key) || {run: hit, entries: []};
                    bucket.entries.push(e);
                    buckets.set(key, bucket);
                }
                const ordered = Array.from(buckets.values())
                    .sort((a, b) => (b.run?.startedAt || 0) - (a.run?.startedAt || 0));
                // 倒序显示:最新一轮在最上面,组内也是最新的在最上面。
                // 用户没上翻时一直跟随顶部,上翻看旧记录时保持原位、不被新日志强行拉回。
                const prevTop = listEl.scrollTop;
                const stickTop = prevTop <= 8;
                const hiddenRows = Math.max(0, shown.length - visible.length);
                statEl.textContent = `${shown.length} 条 · ${ordered.length} 轮同步${hiddenRows ? `(只渲染最近 ${MAX_RENDER_ROWS} 条,可搜索全部)` : ""}`;
                // 内容没变就不重建 DOM:同步过程中每秒一次全量 innerHTML 是最伤的。
                const sig = [
                    shown.length,
                    visible[0]?.seq || 0,
                    visible[visible.length - 1]?.seq || 0,
                    ordered.length,
                    ordered.map(g => `${g.run?.taskId || ""}:${g.run?.startedAt || 0}:${g.entries.length}`).join(","),
                    paused ? 1 : 0,
                    level,
                    kw,
                ].join("|");
                if (!force && sig === lastRenderSig) return;
                lastRenderSig = sig;
                if (!shown.length) {
                    listEl.innerHTML = `<div class="syfe-lanlog__empty">还没有日志。跑一轮同步,这里会按每轮同步分组、逐文件、逐块出现记录。</div>`;
                    return;
                }
                const html = ordered.map(group => {
                    const key = group.run ? `${group.run.taskId}:${group.run.startedAt}` : "unassigned";
                    const head = group.run
                        ? groupHeader(group.run)
                        : `<div class="syfe-lanlog__grouphead" title="点击折叠/展开">
    <span class="syfe-lanlog__caret">▾</span>
    <span class="syfe-lanlog__gtask">未归属到同步记录</span>
    <span class="syfe-lanlog__gstat">${group.entries.length} 条（同步记录里没有对应轮次，可能是历史日志）</span>
</div>`;
                    const body = group.entries.slice().reverse().map(e => {
                        const data = e.data ? Object.entries(e.data).map(([k, v]) => `${k}=${v}`).join(" ") : "";
                        // 跳过/错误行把「路径」和「原因」各占一行完整显示。
                        const reasonPrefix = e.level === "warn" ? "原因：" : e.level === "error" ? "错误：" : "";
                        return `<div class="syfe-lanlog__item syfe-lanlog__item--${e.level}" data-seq="${e.seq}">
    <span class="syfe-lanlog__time">${timeOf(e.at)}</span>
    <span class="syfe-lanlog__badge is-${e.level}">${LEVEL_LABEL[e.level] || e.level}</span>
    <span class="syfe-lanlog__event">${esc(e.event)}</span>
    <span class="syfe-lanlog__path" title="${esc(e.rel || "")}">${esc(e.rel || "")}</span>
    <span class="syfe-lanlog__msg" title="${esc(e.message)}">${reasonPrefix}${esc(e.message)}</span>
    <span class="syfe-lanlog__data" title="${esc(data)}">${esc(data)}</span>
</div>`;
                    }).join("");
                    return `<section class="syfe-lanlog__group${collapsed.has(key) ? " is-collapsed" : ""}" data-group="${esc(key)}">
    ${head}
    <div class="syfe-lanlog__groupbody">${body}</div>
</section>`;
                }).join("");
                listEl.innerHTML = html;
                if (!paused) listEl.scrollTop = stickTop ? 0 : prevTop;
            };

            // 分组依据来自同步历史(每次同步的开始时间/结果/统计),随日志一起刷新
            const loadRuns = async (): Promise<void> => {
                if (!lanDetailLogReloadPlan(this._destroyed !== true, true, "restart-begin").proceed) return;
                const myRuns = ++runsReqSeq;
                try {
                    const taskId = taskSel.value || undefined;
                    const [lanRuns, odRuns] = await Promise.all([
                        listLanSyncRuns(plugin as any, taskId),
                        listOdSyncRuns(plugin as any, taskId),
                    ]);
                    if (!lanDetailLogReloadPlan(this._destroyed !== true, myRuns === runsReqSeq, "runs-return").mutateRuns) return;
                    this._runs = [...lanRuns, ...odRuns.map(odRunAsLan)]
                        .sort((a, b) => b.startedAt - a.startedAt);
                } catch {
                    if (lanDetailLogReloadPlan(this._destroyed !== true, myRuns === runsReqSeq, "runs-return").mutateRuns) this._runs = this._runs || [];
                }
            };

            const isDestroyedNow = (): boolean => this._destroyed === true;
            // 首屏全量(最近 limit 条),之后按 seq 增量追加
            const load = async (initial: boolean, force = false): Promise<void> => {
                if (isDestroyedNow()) return;
                if (!force && loadingSeq !== 0 && loadingSeq === loadSeq) return;
                const my = ++loadSeq;
                loadingSeq = my;
                try {
                    const page = await fetchPage({
                        taskId: taskSel.value || undefined,
                        since: initial ? 0 : (this._seq || 0),
                        limit: initial ? MAX_ROWS : 3000,
                        levels: level ? [level] : undefined,
                    });
                    const plan = lanDetailLogReloadPlan(!isDestroyedNow(), my === loadSeq, "page-return");
                    if (!plan.proceed) return;
                    if (plan.applyOdSince && typeof page.odSinceAt === "number" && page.odSinceAt > 0) odSinceAt = Math.max(odSinceAt, page.odSinceAt);
                    hostEl.textContent = page.host === "daemon" ? "来源:后台进程" : page.host === "mixed" ? "来源:后台进程 + 当前进程" : "来源:当前进程";
                    if (initial) {
                        this._entries = dedupeEntries(page.entries || []);
                        this._seq = page.lastSeq || 0;
                    } else if (page.entries?.length) {
                        const seen = new Set((this._entries || []).map(entryKey));
                        const fresh = page.entries.filter(e => !seen.has(entryKey(e)));
                        // 没有新行就什么都不做:之前这里会无条件 render(),每秒重建整页 DOM。
                        if (!fresh.length) return;
                        this._entries = [...(this._entries || []), ...fresh].slice(-MAX_ROWS * 2);
                        this._seq = page.lastSeq || this._seq;
                        // 暂停滚动时不要重建页面,否则用户正在看的行会被抽走。
                        if (paused) {
                            statEl.textContent = `${this._entries.length} 条 · 已暂停滚动`;
                            return;
                        }
                    }
                    render();
                } catch {
                    // 读失败就别刷屏,下一秒继续
                } finally {
                    if (lanDetailLogReloadPlan(!isDestroyedNow(), loadingSeq === my, "page-finally").clearLoading) loadingSeq = 0;
                }
            };

            const tick = (): void => {
                if (this._destroyed) return;
                void load(false);
                // 每 5 秒对一次同步历史:新一轮跑完后把它插到正确的分组,而不是落到「未归属」。
                if (++tickCount % 5 === 0) {
                    const before = (this._runs || []).map(r => `${r.taskId}:${r.startedAt}:${r.phase}`).join("|");
                    void loadRuns().then(() => {
                        const after = lanDetailLogLifecyclePlan(this._destroyed === true, "tick-then");
                        if (!after.applyUi) return;
                        const afterRuns = (this._runs || []).map(r => `${r.taskId}:${r.startedAt}:${r.phase}`).join("|");
                        if (afterRuns !== before) render();
                    });
                }
            };

            const restart = (): void => {
                const plan = lanDetailLogReloadPlan(this._destroyed !== true, true, "restart-begin");
                if (!plan.proceed) return;
                const epoch = ++restartEpoch;
                if (plan.invalidate) {
                    loadSeq++;
                    runsReqSeq++;
                    loadingSeq = 0;
                }
                if (plan.resetState) {
                    this._entries = [];
                    this._seq = 0;
                    odSinceAt = 0;
                    lastRenderSig = "";
                }
                if (plan.applyUi) listEl.innerHTML = `<div class="syfe-lanlog__empty">加载中…</div>`;
                void loadRuns().then(() => {
                    const after = lanDetailLogReloadPlan(this._destroyed !== true, epoch === restartEpoch, "restart-after-runs");
                    if (!after.followUp) return;
                    void load(true, true);
                });
            };

            taskSel.addEventListener("change", restart);
            // 点分组标题折叠/展开这一轮
            listEl.addEventListener("click", (ev) => {
                const head = (ev.target as HTMLElement)?.closest(".syfe-lanlog__grouphead") as HTMLElement | null;
                const group = head?.parentElement as HTMLElement | null;
                if (!group) return;
                const key = String(group.dataset.group || "");
                if (collapsed.has(key)) collapsed.delete(key);
                else collapsed.add(key);
                group.classList.toggle("is-collapsed", collapsed.has(key));
            });
            searchEl.addEventListener("input", () => {
                keyword = searchEl.value;
                render();
            });
            chips.forEach(chip => chip.addEventListener("click", () => {
                chips.forEach(c => c.classList.remove("is-on"));
                chip.classList.add("is-on");
                level = chip.dataset.level || "";
                // 级别变了要重新按级别拉历史(环形缓冲里已经有的也能本地过滤,但重新拉更完整)
                restart();
            }));
            pauseBtn.addEventListener("click", () => {
                paused = !paused;
                pauseBtn.textContent = paused ? "继续滚动" : "暂停滚动";
                pauseBtn.classList.toggle("b3-button--text", paused);
                if (!paused) listEl.scrollTop = 0;
            });
            this.element.querySelector('[data-action="copy"]')?.addEventListener("click", () => {
                const text = detailAsText((this._entries || []).slice(-MAX_ROWS));
                void navigator.clipboard.writeText(text)
                    .then(() => {
                        const after = lanDetailLogLifecyclePlan(this._destroyed === true, "copy-then");
                        if (after.applyUi) pauseBtn.textContent = paused ? "继续滚动" : "暂停滚动";
                    })
                    .catch(() => undefined);
            });
            this.element.querySelector('[data-action="clear"]')?.addEventListener("click", async () => {
                if (!lanDetailLogLifecyclePlan(this._destroyed === true, "after-clear").proceed) return;
                await clearLanDetailLog(plugin as any);
                const after = lanDetailLogLifecyclePlan(this._destroyed === true, "after-clear");
                if (!after.followUp) return;
                restart();
            });

            this._timer = window.setInterval(tick, 1000);
            // 本进程直接记录时(引擎没进 daemon),订阅内存变化可以更快刷新
            this._unsub = subscribeDetailLog(() => {
                if (this._destroyed) return;
            });
            restart();
        },
        destroy(this: LanLogTabInstance) {
            this._destroyed = true;
            if (this._timer) window.clearInterval(this._timer);
            this._timer = undefined;
            this._unsub?.();
            this._unsub = undefined;
        },
    };
}