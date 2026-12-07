// 「同步回收站」对话框:列出本设备记录过的云端删除,按 driveItem id 从
// OneDrive 回收站恢复。OneDrive 没有列回收站 API,所以只能恢复本机删过的对象;
// 记录保留约 30 天,与官方回收站一致。
import {Dialog, showMessage} from "siyuan";
import {
    OdDeletionEntry,
    listOdDeletions,
    odRecoveryDaysLeft,
    restoreOdDeletion,
    clearOdDeletions,
} from "../api/od-recovery";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function timeText(ts: number): string {
    return new Date(ts).toLocaleString();
}

export function openOdRecoveryDialog(plugin: any): void {
    let all: OdDeletionEntry[] = [];
    let needle = "";
    let busy = false;

    const dialog = new Dialog({
        title: "同步回收站",
        width: "760px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-odrecovery">
            <div class="syfe-odrecovery__hero">
                <div>
                    <div class="syfe-odrecovery__title">最近可找回</div>
                    <div class="syfe-odrecovery__hint">本设备记录的云端删除,保留约 30 天。恢复会把文件退回云端原位置,下一次同步再带回本机。</div>
                </div>
                <div class="syfe-odrecovery__hero-actions">
                    <button class="b3-button b3-button--text" id="syfe-odrecovery-refresh">刷新</button>
                    <button class="b3-button b3-button--text" id="syfe-odrecovery-clear">清空记录</button>
                </div>
            </div>
            <div class="syfe-odrecovery__search">
                <input class="b3-text-field" id="syfe-odrecovery-search" placeholder="搜索文件…" />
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
        const rows = all.filter(e => !key || e.path.toLowerCase().includes(key) || e.taskName.toLowerCase().includes(key));
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-odrecovery__empty">${key ? "没有匹配的文件" : "没有可找回的内容"}</div>`;
            return;
        }
        listEl.innerHTML = rows.map(e => {
            const days = odRecoveryDaysLeft(e);
            return `<div class="syfe-odrecovery__row">
                <svg class="syfe-odrecovery__icon"><use xlink:href="#iconTrash"></use></svg>
                <div class="syfe-odrecovery__main">
                    <div class="syfe-odrecovery__path" title="${esc(e.path)}">${esc(e.path)}</div>
                    <div class="syfe-odrecovery__meta">
                        <span class="syfe-odrecovery__badge">${esc(e.taskName || e.taskId || "OneDrive")}</span>
                        <span>删除于 ${esc(timeText(e.deletedAt))}</span>
                        <span>剩余 ${days} 天</span>
                    </div>
                </div>
                <button class="b3-button b3-button--outline" data-restore="${esc(e.remoteId)}">从云端恢复</button>
            </div>`;
        }).join("");
    };

    const load = async (): Promise<void> => {
        status("正在读取可找回内容…");
        try {
            all = await listOdDeletions(plugin);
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
        const entry = all.find(e => e.remoteId === id);
        if (!entry) return;
        busy = true;
        btn.setAttribute("disabled", "disabled");
        btn.textContent = "恢复中…";
        status(`正在恢复:${entry.path}`);
        void (async () => {
            try {
                await restoreOdDeletion(plugin, entry);
                all = all.filter(e => e.remoteId !== id);
                render();
                status("已从云端恢复,下一次同步会把它带回本机。");
                showMessage("已从云端恢复,下一次同步会把它带回本机", 5000, "info");
            } catch (e) {
                const msg = String((e as Error)?.message || e);
                status(`恢复失败:${msg}`, true);
                showMessage(`恢复失败:${msg}`, 7000, "error");
                btn.removeAttribute("disabled");
                btn.textContent = "从云端恢复";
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
        if (!confirm("清空本设备的所有删除记录?云端回收站里的文件不受影响,但清空后无法再从本面板恢复。")) return;
        void (async () => {
            await clearOdDeletions(plugin);
            all = [];
            render();
            status("已清空本设备记录");
        })();
    });

    void load();
}
