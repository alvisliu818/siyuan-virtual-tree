// 独立「未同步中心」：跨所有局域网任务汇总待处理文件。
//
// 同步面板里每个任务各有一份计划，任务多了要逐个展开看。这里把各任务的
// 预览结果聚到一张表，按方向筛选，并可勾选一批文件直接按默认策略执行。
import {confirm, Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    LanSyncTask,
    SyncPlanChoice,
    SyncPlanKind,
    parseLanSyncTasks,
    saveLanSyncTasks,
} from "../api/lan-sync";
import {isLanTaskRunning, previewLanSync, runLanSync} from "../api/lan-sync-runtime";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {
    isOdTaskRunning,
    parseOdSyncTasks,
    runOdSyncTask,
    saveOdSyncTasks,
} from "../api/onedrive-sync";
import {listOdSyncRuns} from "../api/od-diagnostics";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const KIND_LABEL: Record<SyncPlanKind, string> = {
    push: "待上传",
    pull: "待下载",
    deleteRemote: "待删对端",
    remoteDeleted: "对端已删",
    conflict: "冲突",
    skip: "跳过",
};

function formatSize(n?: number): string {
    if (!n || n < 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

interface UnsyncedItem {
    engine: "lan" | "od";
    taskId: string;
    taskName: string;
    path: string;
    kind: SyncPlanKind;
    size?: number;
    remoteSize?: number;
    reason?: string;
}

interface CacheEntry {
    at: number;
    items: UnsyncedItem[];
    errors: string[];
}

const cacheByPlugin = new WeakMap<object, CacheEntry>();

export function openLanUnsyncedDialog(
    plugin: Plugin & {config: any},
    onOpenTask?: (taskId: string, engine?: "lan" | "od") => void,
): Dialog {
    const lanTasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    const odTasks = parseOdSyncTasks(plugin.config?.odSyncTasks);
    const allTasks = (): Array<{engine: "lan" | "od"; id: string; name: string}> => [
        ...lanTasks.map(t => ({engine: "lan" as const, id: String(t.id), name: String(t.name || t.id)})),
        ...odTasks.map(t => ({engine: "od" as const, id: String(t.id), name: String(t.name || t.id)})),
    ];
    let items: UnsyncedItem[] = cacheByPlugin.get(plugin)?.items || [];
    let errors: string[] = cacheByPlugin.get(plugin)?.errors || [];
    let filter: "all" | "upload" | "download" | "conflict" | "delete" | "skip" = "all";
    let keyword = "";
    let busy = false;
    const selected = new Set<string>();
    const keyOf = (it: UnsyncedItem): string => `${it.engine}\u0000${it.taskId}\u0000${it.path}`;
    const taskLabel = (it: UnsyncedItem): string => `${it.engine === "od" ? "OneDrive" : "局域网"} · ${it.taskName}`;

    const dialog = new Dialog({
        title: "未同步中心",
        width: "860px",
        content: `
<div class="b3-dialog__content syfe-unsynced">
    <div class="syfe-unsynced__head">
        <select class="b3-select" id="syfe-unsynced-filter">
            <option value="all">全部</option>
            <option value="upload">待上传</option>
            <option value="download">待下载</option>
            <option value="conflict">冲突</option>
            <option value="delete">删除类</option>
            <option value="skip">跳过</option>
        </select>
        <select class="b3-select" id="syfe-unsynced-strategy" title="批量处理策略">
            <option value="keepBoth">保留两者（冲突留副本）</option>
            <option value="keepLocal">本机版本覆盖对端</option>
            <option value="keepRemote">对端版本覆盖本机</option>
            <option value="skip">跳过</option>
        </select>
        <input class="b3-text-field fn__flex-1" id="syfe-unsynced-search" placeholder="搜索路径或任务名" />
        <button class="b3-button b3-button--outline" id="syfe-unsynced-refresh">重新扫描</button>
    </div>
    <div class="syfe-unsynced__status" id="syfe-unsynced-status"></div>
    <div class="syfe-unsynced__tablewrap">
        <table class="syfe-unsynced__table">
            <thead><tr>
                <th class="syfe-unsynced__check"><input type="checkbox" id="syfe-unsynced-all" /></th>
                <th>任务</th><th>文件</th><th>状态</th><th>大小</th><th>说明</th><th></th>
            </tr></thead>
            <tbody id="syfe-unsynced-body"></tbody>
        </table>
    </div>
    <div class="syfe-unsynced__errors" id="syfe-unsynced-errors"></div>
</div>
<div class="b3-dialog__action">
    <span class="syfe-unsynced__selcount" id="syfe-unsynced-selcount"></span>
    <span class="fn__flex-1"></span>
    <button class="b3-button b3-button--cancel" id="syfe-unsynced-close">关闭</button>
    <button class="b3-button b3-button--outline" id="syfe-unsynced-apply">批量处理</button>
    <button class="b3-button b3-button--text" id="syfe-unsynced-run" disabled>同步选中</button>
</div>`,
    });

    const q = <T extends HTMLElement>(sel: string): T => dialog.element.querySelector(sel) as T;
    const filterEl = q<HTMLSelectElement>("#syfe-unsynced-filter");
    const searchEl = q<HTMLInputElement>("#syfe-unsynced-search");
    const statusEl = q<HTMLElement>("#syfe-unsynced-status");
    const bodyEl = q<HTMLElement>("#syfe-unsynced-body");
    const errorsEl = q<HTMLElement>("#syfe-unsynced-errors");
    const allEl = q<HTMLInputElement>("#syfe-unsynced-all");
    const selCountEl = q<HTMLElement>("#syfe-unsynced-selcount");
    const runBtn = q<HTMLButtonElement>("#syfe-unsynced-run");
    const strategyEl = q<HTMLSelectElement>("#syfe-unsynced-strategy");
    const applyBtn = q<HTMLButtonElement>("#syfe-unsynced-apply");
    type BatchStrategy = "keepLocal" | "keepRemote" | "keepBoth" | "skip";

    const matchFilter = (it: UnsyncedItem): boolean => {
        if (keyword && !`${it.taskName} ${it.path}`.toLowerCase().includes(keyword.toLowerCase())) return false;
        if (filter === "all") return true;
        if (filter === "upload") return it.kind === "push";
        if (filter === "download") return it.kind === "pull";
        if (filter === "conflict") return it.kind === "conflict";
        if (filter === "delete") return it.kind === "deleteRemote" || it.kind === "remoteDeleted";
        return it.kind === "skip";
    };

    const visibleItems = (): UnsyncedItem[] => items.filter(matchFilter);

    const render = (): void => {
        const list = visibleItems();
        const counts = {
            total: items.length,
            upload: items.filter(i => i.kind === "push").length,
            download: items.filter(i => i.kind === "pull").length,
            conflict: items.filter(i => i.kind === "conflict").length,
            delete: items.filter(i => i.kind === "deleteRemote" || i.kind === "remoteDeleted").length,
        };
        statusEl.innerHTML = busy
            ? `<span>正在扫描…</span>`
            : `<span>共 ${counts.total} 项</span><span>· 待上传 ${counts.upload}</span><span>· 待下载 ${counts.download}</span><span>· 冲突 ${counts.conflict}</span><span>· 删除 ${counts.delete}</span>${cacheByPlugin.get(plugin)?.at ? `<span>· 扫描于 ${new Date(cacheByPlugin.get(plugin)!.at).toLocaleTimeString()}</span>` : ""}`;
        bodyEl.innerHTML = list.length ? list.slice(0, 1000).map(it => {
            const key = keyOf(it);
            const size = it.size && it.remoteSize
                ? `本 ${formatSize(it.size)} / 对 ${formatSize(it.remoteSize)}`
                : (formatSize(it.size) || formatSize(it.remoteSize));
            const canSelect = it.kind !== "skip";
            return `<tr class="syfe-unsynced__row syfe-unsynced__row--${it.kind}">
                <td class="syfe-unsynced__check">${canSelect ? `<input type="checkbox" data-unsynced-check="${esc(key)}"${selected.has(key) ? " checked" : ""} />` : ""}</td>
                <td class="syfe-unsynced__task" title="${esc(taskLabel(it))}">${esc(taskLabel(it))}</td>
                <td class="syfe-unsynced__path" title="${esc(it.path)}">${esc(it.path)}</td>
                <td><span class="syfe-unsynced__kind syfe-unsynced__kind--${it.kind}">${esc(KIND_LABEL[it.kind])}</span></td>
                <td class="syfe-unsynced__size">${esc(size)}</td>
                <td class="syfe-unsynced__reason" title="${esc(it.reason || "")}">${esc(it.reason || "")}</td>
                <td><button class="b3-button b3-button--text" data-unsynced-open="${esc(it.taskId)}" data-engine="${it.engine}">处理</button></td>
            </tr>`;
        }).join("") : `<tr><td colspan="7"><div class="syfe-unsynced__empty">${busy ? "正在扫描…" : "没有符合条件的未同步文件"}</div></td></tr>`;
        if (list.length > 1000) {
            bodyEl.innerHTML += `<tr><td colspan="7"><div class="syfe-unsynced__empty">仅显示前 1000 项，共 ${list.length} 项</div></td></tr>`;
        }
        const visibleSelectable = list.filter(i => i.kind !== "skip");
        allEl.checked = visibleSelectable.length > 0 && visibleSelectable.every(i => selected.has(keyOf(i)));
        allEl.indeterminate = visibleSelectable.some(i => selected.has(keyOf(i))) && !allEl.checked;
        selCountEl.textContent = selected.size ? `已选 ${selected.size} 项` : "";
        runBtn.disabled = busy || selected.size === 0 || !allTasks().length;
        applyBtn.disabled = busy || visibleSelectable.length === 0 || !allTasks().length;
        applyBtn.textContent = busy ? "处理中…" : selected.size ? `批量处理选中 (${selected.size})` : `批量处理全部 (${visibleSelectable.length})`;
        const errList = errors.slice(0, 10);
        errorsEl.innerHTML = errList.length
            ? `<div class="syfe-unsynced__errhead">以下任务扫描失败:</div>${errList.map(e => `<div>${esc(e)}</div>`).join("")}${errors.length > 10 ? `<div>… 共 ${errors.length} 条</div>` : ""}`
            : "";
        if (busy) runBtn.textContent = "同步中…";
        else runBtn.textContent = selected.size ? `同步选中 (${selected.size})` : "同步选中";
    };

    const scan = async (): Promise<void> => {
        if (busy) return;
        const total = lanTasks.length + odTasks.length;
        if (!total) {
            showMessage("还没有同步任务", 2500, "info");
            return;
        }
        busy = true;
        items = [];
        errors = [];
        selected.clear();
        render();
        const collected: UnsyncedItem[] = [];
        let index = 0;
        for (const t of lanTasks) {
            index++;
            statusEl.innerHTML = `<span>正在扫描 ${index}/${total}: ${esc(t.name || t.id)}</span>`;
            if (isLanTaskRunning(t.id)) {
                errors.push(`${t.name || t.id}: 任务正在运行，已跳过`);
                continue;
            }
            try {
                const report = await previewLanSync(plugin, t, msg => {
                    statusEl.innerHTML = `<span>正在扫描 ${index}/${total}: ${esc(t.name || t.id)} · ${esc(msg)}</span>`;
                });
                for (const p of report.plan) {
                    collected.push({
                        engine: "lan",
                        taskId: t.id,
                        taskName: t.name || t.id,
                        path: p.path,
                        kind: p.kind,
                        size: p.size,
                        remoteSize: p.remoteSize,
                        reason: p.reason,
                    });
                }
            } catch (e) {
                errors.push(`${t.name || t.id}: ${(e as Error)?.message || e}`);
            }
        }
        // OneDrive 不在未同步中心里自动跑全量预览:260817 这种上万文件的目录
        // 预览一次要几分钟且容易把渲染进程卡死。直接读最近一次完整计划快照。
        for (const t of odTasks) {
            index++;
            statusEl.innerHTML = `<span>读取 OneDrive 计划 ${index}/${total}: ${esc(t.name || t.id)}</span>`;
            if (isOdTaskRunning(t.id)) {
                errors.push(`${t.name || t.id}: OneDrive 任务正在运行，已跳过`);
                continue;
            }
            try {
                const runs = await listOdSyncRuns(plugin as any, t.id);
                const run = runs.find(r => r.details?.plan?.length);
                if (!run) {
                    errors.push(`${t.name || t.id}: 还没有 OneDrive 计划快照，请先在任务里点「计划同步…」`);
                    continue;
                }
                for (const p of run.details.plan || []) {
                    collected.push({
                        engine: "od",
                        taskId: t.id,
                        taskName: t.name || t.id,
                        path: p.path,
                        kind: p.kind,
                        size: p.size,
                        remoteSize: p.remoteSize,
                        reason: p.reason,
                    });
                }
            } catch (e) {
                errors.push(`${t.name || t.id}: ${(e as Error)?.message || e}`);
            }
        }
        items = collected;
        const entry = {at: Date.now(), items, errors};
        cacheByPlugin.set(plugin, entry);
        busy = false;
        render();
        showMessage(`扫描完成:${items.length} 项待处理`, 3500, "info");
    };

    const openTask = (taskId: string, engine: "lan" | "od"): void => {
        if (!onOpenTask) return;
        onOpenTask(taskId, engine);
        dialog.destroy();
    };

    const runKeys = async (keys: string[], strategy?: BatchStrategy): Promise<void> => {
        if (busy || !keys.length) return;
        busy = true;
        render();
        const groups = new Map<string, {engine: "lan" | "od"; taskId: string; paths: Set<string>}>();
        for (const key of keys) {
            const [engine, taskId, path] = key.split("\u0000");
            if (!taskId || !path || (engine !== "lan" && engine !== "od")) continue;
            const groupKey = `${engine}:${taskId}`;
            if (!groups.has(groupKey)) groups.set(groupKey, {engine, taskId, paths: new Set()});
            groups.get(groupKey)!.paths.add(path);
        }
        const errorsDuringRun: string[] = [];
        let sentTotal = 0;
        let pulledTotal = 0;
        try {
            for (const group of groups.values()) {
                const {engine, taskId, paths} = group;
                if (strategy === "skip") continue;
                if (engine === "lan") {
                    const task = lanTasks.find(t => t.id === taskId);
                    if (!task) continue;
                    const planItems = items.filter(i => i.engine === "lan" && i.taskId === taskId);
                    const choices: Record<string, SyncPlanChoice> = {};
                    for (const it of planItems) {
                        if (!paths.has(it.path)) choices[it.path] = "skip";
                        else if (strategy) choices[it.path] = strategy;
                    }
                    statusEl.innerHTML = `<span>正在同步局域网: ${esc(task.name || task.id)}</span>`;
                    try {
                        const report = await runLanSync(plugin, task, false, msg => {
                            statusEl.innerHTML = `<span>正在同步局域网: ${esc(task.name || task.id)} · ${esc(msg)}</span>`;
                        }, {choices, trigger: "unsynced"});
                        sentTotal += report.pushed.length;
                        pulledTotal += report.pulled.length;
                        const fresh = lanTasks;
                        const hit = fresh.find(x => x.id === taskId);
                        if (hit && !report.cancelled) {
                            hit.lastSyncTs = Date.now();
                            await saveLanSyncTasks(plugin, fresh);
                        }
                    } catch (e) {
                        errorsDuringRun.push(`${task.name || task.id}: ${(e as Error)?.message || e}`);
                    }
                    continue;
                }
                const task = odTasks.find(t => t.id === taskId);
                if (!task) continue;
                statusEl.innerHTML = `<span>正在同步 OneDrive: ${esc(task.name || task.id)}</span>`;
                try {
                    const odChoices: Record<string, SyncPlanChoice> = {};
                    if (strategy) for (const p of paths) odChoices[p] = strategy;
                    const report = await runOdSyncTask(plugin as any, task, false, msg => {
                        statusEl.innerHTML = `<span>正在同步 OneDrive: ${esc(task.name || task.id)} · ${esc(msg)}</span>`;
                    }, {onlyPaths: Array.from(paths), ...(strategy ? {choices: odChoices} : {})});
                    sentTotal += report.pushed.length;
                    pulledTotal += report.pulled.length;
                    if (!report.cancelled) {
                        const fresh = parseOdSyncTasks(plugin.config?.odSyncTasks);
                        const hit = fresh.find(x => x.id === taskId);
                        if (hit) {
                            hit.lastSyncTs = Date.now();
                            await saveOdSyncTasks(plugin as any, fresh);
                        }
                    }
                } catch (e) {
                    errorsDuringRun.push(`${task.name || task.id}: ${(e as Error)?.message || e}`);
                }
            }
            if (errorsDuringRun.length) {
                errors = [...errors, ...errorsDuringRun];
                showMessage(`部分任务同步失败:${errorsDuringRun[0]}`, 6000, "error");
            } else if (strategy === "skip") {
                showMessage("已跳过所选文件，未改动任何内容", 3500, "info");
            } else {
                showMessage(`同步完成:推送 ${sentTotal} · 拉取 ${pulledTotal}`, 4500, "info");
            }
            selected.clear();
            await scan();
        } finally {
            busy = false;
            render();
        }
    };

    filterEl.addEventListener("change", () => {
        filter = filterEl.value as typeof filter;
        render();
    });
    searchEl.addEventListener("input", () => {
        keyword = searchEl.value.trim();
        render();
    });
    q<HTMLButtonElement>("#syfe-unsynced-refresh").addEventListener("click", () => void scan());
    q<HTMLButtonElement>("#syfe-unsynced-close").addEventListener("click", () => {
        if (busy) {
            showMessage("正在扫描或同步，完成后再关闭", 2500, "info");
            return;
        }
        dialog.destroy();
    });
    runBtn.addEventListener("click", () => void runKeys(Array.from(selected)));
    applyBtn.addEventListener("click", () => {
        const keys = selected.size
            ? Array.from(selected)
            : visibleItems().filter(i => i.kind !== "skip").map(keyOf);
        if (!keys.length || busy) return;
        const strategy = strategyEl.value as BatchStrategy;
        const label = strategyEl.selectedOptions[0]?.textContent || strategy;
        confirm("批量处理未同步文件", `将对 ${keys.length} 项应用策略「${label}」，继续？`, () => {
            void runKeys(keys, strategy);
        });
    });
    allEl.addEventListener("change", () => {
        const list = visibleItems().filter(i => i.kind !== "skip");
        for (const it of list) {
            const key = keyOf(it);
            if (allEl.checked) selected.add(key);
            else selected.delete(key);
        }
        render();
    });
    bodyEl.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement;
        if (!input || input.type !== "checkbox") return;
        const key = String(input.dataset.unsyncedCheck || "");
        if (!key) return;
        if (input.checked) selected.add(key);
        else selected.delete(key);
        render();
    });
    bodyEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-unsynced-open]") as HTMLElement | null;
        if (!btn) return;
        openTask(String(btn.dataset.unsyncedOpen || ""), btn.dataset.engine === "od" ? "od" : "lan");
    });

    render();
    // 首次打开自动扫一遍;缓存仍新鲜(5 分钟)则直接用缓存
    const cached = cacheByPlugin.get(plugin);
    if (!cached || Date.now() - cached.at > 5 * 60_000) void scan();
    return attachDialogHost(plugin, dialog, "lanUnsynced", "未同步中心");
}
