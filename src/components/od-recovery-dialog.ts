// 「同步回收站与版本」对话框:统一列出
//   - 云端删除(凭 driveItem id 从 OneDrive 回收站恢复)
//   - 本机删除前留档 / 冲突丢弃的本机版本 / 上次同步前版本
// 两类记录都按设置页的「同步历史保留」策略清理;本机版本恢复总是写同目录副本,不覆盖当前文件。
import {Dialog, showMessage} from "siyuan";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {
    OdDeletionEntry,
    listOdDeletions,
    restoreOdDeletion,
    clearOdDeletions,
} from "../api/od-recovery";
import {
    OdVersionEntry,
    listOdVersions,
    restoreOdVersionCopy,
    removeOdVersion,
    clearOdVersions,
} from "../api/od-versions";
import {parseOdSyncTasks} from "../api/onedrive-sync";
import {parseLanSyncTasks} from "../api/lan-sync";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function timeText(ts: number): string {
    return new Date(ts).toLocaleString();
}

function versionLabel(kind: OdVersionEntry["kind"]): string {
    if (kind === "base") return "最近同步";
    if (kind === "previousBase") return "上次同步前";
    if (kind === "discardedLocal") return "冲突丢弃";
    return "本机删除前";
}

type Row =
    | {type: "remote"; id: string; path: string; task: string; ts: number; size?: number; entry: OdDeletionEntry}
    | {type: "local"; id: string; path: string; task: string; ts: number; size: number; label: string; entry: OdVersionEntry};

/** 0.6.1019：同步回收站与版本弹窗生命周期计划。弹窗销毁后读取/恢复/清空结果均不写回、不提示、不操作按钮，且不收尾新实例忙碌标志。 */
export function odRecoveryLifecyclePlan(destroyed: boolean, phase: string): {proceed: boolean; applyUi: boolean; mutateAll: boolean; toast: boolean; resetButton: boolean; resetBusy: boolean; breakLoop: boolean} {
    if (destroyed === true) return {proceed: false, applyUi: false, mutateAll: false, toast: false, resetButton: false, resetBusy: false, breakLoop: true};
    if (phase === "load-after") return {proceed: true, applyUi: true, mutateAll: true, toast: false, resetButton: false, resetBusy: false, breakLoop: false};
    if (phase === "restore-done") return {proceed: true, applyUi: true, mutateAll: true, toast: true, resetButton: false, resetBusy: false, breakLoop: false};
    if (phase === "restore-error") return {proceed: true, applyUi: true, mutateAll: false, toast: true, resetButton: true, resetBusy: false, breakLoop: false};
    if (phase === "clear-after") return {proceed: true, applyUi: true, mutateAll: true, toast: false, resetButton: false, resetBusy: false, breakLoop: false};
    if (phase === "finally") return {proceed: true, applyUi: false, mutateAll: false, toast: false, resetButton: false, resetBusy: true, breakLoop: false};
    return {proceed: false, applyUi: false, mutateAll: false, toast: false, resetButton: false, resetBusy: false, breakLoop: false};
}

/** 测试用：0.6.1019 同步回收站与版本弹窗异步销毁后门控（8 项）。 */
export function odRecoveryLifecycle1019ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveLoad = odRecoveryLifecyclePlan(false, "load-after");
    const deadLoad = odRecoveryLifecyclePlan(true, "load-after");
    const aliveRestore = odRecoveryLifecyclePlan(false, "restore-done");
    const deadRestore = odRecoveryLifecyclePlan(true, "restore-done");
    const aliveError = odRecoveryLifecyclePlan(false, "restore-error");
    const deadError = odRecoveryLifecyclePlan(true, "restore-error");
    const aliveClear = odRecoveryLifecyclePlan(false, "clear-after");
    const aliveFinally = odRecoveryLifecyclePlan(false, "finally");
    const deadClear = odRecoveryLifecyclePlan(true, "clear-after");
    const deadFinally = odRecoveryLifecyclePlan(true, "finally");
    const unknown = odRecoveryLifecyclePlan(false, "unknown");
    const checks = [
        {name: "回收站弹窗存活读取完成允许写回列表与状态", pass: aliveLoad.proceed === true && aliveLoad.applyUi === true && aliveLoad.mutateAll === true},
        {name: "回收站弹窗销毁后读取完成不写回列表与状态", pass: deadLoad.proceed === false && deadLoad.applyUi === false && deadLoad.mutateAll === false && deadLoad.breakLoop === true},
        {name: "回收站弹窗存活恢复成功允许写回列表并提示", pass: aliveRestore.proceed === true && aliveRestore.applyUi === true && aliveRestore.mutateAll === true && aliveRestore.toast === true},
        {name: "回收站弹窗销毁后恢复成功不写回不提示", pass: deadRestore.proceed === false && deadRestore.applyUi === false && deadRestore.mutateAll === false && deadRestore.toast === false && deadRestore.breakLoop === true},
        {name: "回收站弹窗存活恢复失败允许提示并恢复按钮", pass: aliveError.applyUi === true && aliveError.toast === true && aliveError.resetButton === true},
        {name: "回收站弹窗销毁后恢复失败不提示不操作按钮", pass: deadError.applyUi === false && deadError.toast === false && deadError.resetButton === false && deadError.breakLoop === true},
        {name: "回收站弹窗存活清空完成允许清空列表并写回状态", pass: aliveClear.applyUi === true && aliveClear.mutateAll === true && aliveFinally.resetBusy === true},
        {name: "回收站弹窗销毁后清空收尾静默且未知阶段拒绝", pass: deadClear.applyUi === false && deadClear.mutateAll === false && deadFinally.resetBusy === false && deadFinally.breakLoop === true && unknown.proceed === false && unknown.applyUi === false && unknown.breakLoop === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openOdRecoveryDialog(plugin: any): Dialog {
    let all: Row[] = [];
    let needle = "";
    let busy = false;
    let closed = false;
    let loadSeq = 0;

    const dialog = new Dialog({
        title: "同步回收站与版本",
        width: "820px",
        height: "600px",
        content: `<div class="b3-dialog__content syfe-odrecovery">
            <div class="syfe-odrecovery__hero">
                <div>
                    <div class="syfe-odrecovery__title">最近可找回</div>
                    <div class="syfe-odrecovery__hint">OneDrive 与局域网同步共用本面板。云端删除会退回 OneDrive 原位置;本机版本会写到任务根目录的同目录副本。版本保留天数/总容量/单条上限在「设置 → OneDrive」里配置,不会覆盖当前文件。</div>
                </div>
                <div class="syfe-odrecovery__hero-actions">
                    <button class="b3-button b3-button--text" id="syfe-odrecovery-refresh">刷新</button>
                    <button class="b3-button b3-button--text" id="syfe-odrecovery-clear">清空记录</button>
                </div>
            </div>
            <div class="syfe-odrecovery__search">
                <input class="b3-text-field" id="syfe-odrecovery-search" placeholder="搜索文件、任务…" />
            </div>
            <div class="syfe-odrecovery__list" id="syfe-odrecovery-list"></div>
            <div class="syfe-odrecovery__status" id="syfe-odrecovery-status"></div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const listEl = q("#syfe-odrecovery-list");
    const statusEl = q("#syfe-odrecovery-status");
    const searchEl = q("#syfe-odrecovery-search") as HTMLInputElement;
    const lifecycle = (phase: string) => odRecoveryLifecyclePlan(closed || !dialog.element?.isConnected, phase);
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadSeq += 1;
        originalDestroy();
    };

    const status = (text: string, error = false): void => {
        statusEl.textContent = text;
        statusEl.classList.toggle("syfe-odrecovery__status--error", error);
    };

    const render = (): void => {
        const key = needle.trim().toLowerCase();
        const rows = all.filter(e => !key || e.path.toLowerCase().includes(key) || e.task.toLowerCase().includes(key));
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-odrecovery__empty">${key ? "没有匹配的记录" : "没有可找回的内容"}</div>`;
            return;
        }
        listEl.innerHTML = rows.slice(0, 500).map(e => {
            const days = Math.max(0, Math.ceil((e.ts + 30 * 24 * 60 * 60 * 1000 - Date.now()) / 86_400_000));
            const badge = e.type === "remote" ? "云端删除" : e.label;
            return `<div class="syfe-odrecovery__row">
                <svg class="syfe-odrecovery__icon"><use xlink:href="#iconTrashcan"></use></svg>
                <div class="syfe-odrecovery__main">
                    <div class="syfe-odrecovery__path" title="${esc(e.path)}">${esc(e.path)}</div>
                    <div class="syfe-odrecovery__meta">
                        <span class="syfe-odrecovery__badge">${esc(badge)}</span>
                        <span>${esc(e.task || "OneDrive")}</span>
                        <span>${e.type === "remote" ? "删除于" : "留档于"} ${esc(timeText(e.ts))}</span>
                        <span>剩余 ${days} 天</span>
                    </div>
                </div>
                <button class="b3-button b3-button--outline" data-restore="${esc(e.id)}" data-kind="${e.type}">${e.type === "remote" ? "从云端恢复" : "恢复到本机"}</button>
            </div>`;
        }).join("") + (rows.length > 500 ? `<div class="syfe-odrecovery__empty">仅显示前 500 条,共 ${rows.length} 条</div>` : "");
    };

    const load = async (): Promise<void> => {
        if (!lifecycle("load-after").proceed) return;
        const seq = ++loadSeq;
        status("正在读取可找回内容…");
        try {
            const [remote, versions] = await Promise.all([
                listOdDeletions(plugin),
                listOdVersions(plugin),
            ]);
            if (seq !== loadSeq) return;
            const after = lifecycle("load-after");
            if (!after.applyUi) return;
            const rows: Row[] = [];
            for (const e of remote) {
                rows.push({
                    type: "remote", id: e.remoteId, path: e.path,
                    task: e.taskName || e.taskId || "OneDrive", ts: e.deletedAt, entry: e,
                });
            }
            for (const e of versions) {
                rows.push({
                    type: "local", id: e.id, path: e.rel,
                    task: e.taskName || e.taskId, ts: e.ts, size: e.size,
                    label: versionLabel(e.kind), entry: e,
                });
            }
            rows.sort((a, b) => b.ts - a.ts);
            if (after.mutateAll) all = rows;
            render();
            status(all.length ? `共 ${all.length} 条记录` : "");
        } catch (e) {
            const after = lifecycle("load-after");
            if (!after.applyUi) return;
            status(`读取失败:${(e as Error)?.message || e}`, true);
        }
    };

    listEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-restore]") as HTMLElement | null;
        if (!btn || busy) return;
        const id = String(btn.dataset.restore || "");
        const kind = String(btn.dataset.kind || "");
        const row = all.find(e => e.id === id && e.type === kind);
        if (!row) return;
        busy = true;
        btn.setAttribute("disabled", "disabled");
        btn.textContent = "恢复中…";
        void (async () => {
            try {
                if (row.type === "remote") {
                    await restoreOdDeletion(plugin, row.entry);
                    const after = lifecycle("restore-done");
                    if (after.applyUi) {
                        if (after.mutateAll) all = all.filter(e => !(e.type === "remote" && e.id === id));
                        if (after.toast) showMessage("已从云端恢复,下一次同步会把它带回本机", 5000, "info");
                        status("已从云端恢复,下一次同步会把它带回本机。");
                        render();
                    }
                } else {
                    const task = parseOdSyncTasks(plugin.config?.odSyncTasks).find(t => t.id === row.entry.taskId)
                        || parseLanSyncTasks(plugin.config?.lanSyncTasks).find(t => t.id === row.entry.taskId);
                    if (!task) throw new Error(`找不到任务「${row.entry.taskName || row.entry.taskId}」,请先恢复任务配置`);
                    const copy = await restoreOdVersionCopy(plugin, task, row.entry);
                    await removeOdVersion(plugin, row.entry.id);
                    const after = lifecycle("restore-done");
                    if (after.applyUi) {
                        if (after.mutateAll) all = all.filter(e => !(e.type === "local" && e.id === id));
                        if (after.toast) showMessage(`已恢复到本机副本:${copy}`, 7000, "info");
                        status(`已恢复到本机副本:${copy}`);
                        render();
                    }
                }
            } catch (e) {
                const msg = String((e as Error)?.message || e);
                const after = lifecycle("restore-error");
                if (after.applyUi) status(`恢复失败:${msg}`, true);
                if (after.toast) showMessage(`恢复失败:${msg}`, 7000, "error");
                if (after.resetButton) {
                    btn.removeAttribute("disabled");
                    btn.textContent = row.type === "remote" ? "从云端恢复" : "恢复到本机";
                }
            } finally {
                if (lifecycle("finally").resetBusy) busy = false;
            }
        })();
    });

    searchEl.addEventListener("input", () => {
        needle = searchEl.value || "";
        render();
    });

    q("#syfe-odrecovery-refresh").addEventListener("click", () => void load());
    q("#syfe-odrecovery-clear").addEventListener("click", () => {
        if (!all.length) {
            showMessage("没有可清空的记录", 2500, "info");
            return;
        }
        if (!confirm("清空本设备的所有云端删除与本机版本记录?云端回收站里的文件不受影响,但清空后无法再从本面板恢复。")) return;
        void (async () => {
            if (!lifecycle("clear-after").proceed) return;
            await Promise.all([clearOdDeletions(plugin), clearOdVersions(plugin)]);
            const after = lifecycle("clear-after");
            if (!after.applyUi) return;
            if (after.mutateAll) all = [];
            render();
            status("已清空本设备记录");
        })();
    });

    void load();
    return attachDialogHost(plugin, dialog, "odRecovery", "同步回收站与版本");
}
