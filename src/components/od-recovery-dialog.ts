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

export function openOdRecoveryDialog(plugin: any): Dialog {
    let all: Row[] = [];
    let needle = "";
    let busy = false;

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
        status("正在读取可找回内容…");
        try {
            const [remote, versions] = await Promise.all([
                listOdDeletions(plugin),
                listOdVersions(plugin),
            ]);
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
            all = rows;
            render();
            status(all.length ? `共 ${all.length} 条记录` : "");
        } catch (e) {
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
                    all = all.filter(e => !(e.type === "remote" && e.id === id));
                    showMessage("已从云端恢复,下一次同步会把它带回本机", 5000, "info");
                    status("已从云端恢复,下一次同步会把它带回本机。");
                } else {
                    const task = parseOdSyncTasks(plugin.config?.odSyncTasks).find(t => t.id === row.entry.taskId)
                        || parseLanSyncTasks(plugin.config?.lanSyncTasks).find(t => t.id === row.entry.taskId);
                    if (!task) throw new Error(`找不到任务「${row.entry.taskName || row.entry.taskId}」,请先恢复任务配置`);
                    const copy = await restoreOdVersionCopy(plugin, task, row.entry);
                    await removeOdVersion(plugin, row.entry.id);
                    all = all.filter(e => !(e.type === "local" && e.id === id));
                    showMessage(`已恢复到本机副本:${copy}`, 7000, "info");
                    status(`已恢复到本机副本:${copy}`);
                }
                render();
            } catch (e) {
                const msg = String((e as Error)?.message || e);
                status(`恢复失败:${msg}`, true);
                showMessage(`恢复失败:${msg}`, 7000, "error");
                btn.removeAttribute("disabled");
                btn.textContent = row.type === "remote" ? "从云端恢复" : "恢复到本机";
            } finally {
                busy = false;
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
            await Promise.all([clearOdDeletions(plugin), clearOdVersions(plugin)]);
            all = [];
            render();
            status("已清空本设备记录");
        })();
    });

    void load();
    return attachDialogHost(plugin, dialog, "odRecovery", "同步回收站与版本");
}
