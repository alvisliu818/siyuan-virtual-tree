// 库变更日志面板:时间线 + 立即打点。
import {Dialog, showMessage} from "siyuan";
import {
    changeCount,
    clearVaultLogRecords,
    formatVaultLogTime,
    loadVaultLog,
    recordVaultLog,
    setVaultLogEnabled,
    type VaultLogData,
    type VaultLogRecord,
} from "../utils/vault-log";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function triggerLabel(t: VaultLogRecord["trigger"]): string {
    return t === "manual" ? "手动" : t === "startup" ? "启动自动" : "每日自动";
}

function pathList(paths: string[], kind: "added" | "modified" | "deleted", title: string): string {
    if (!paths.length) return "";
    const cls = kind === "added" ? "is-add" : kind === "deleted" ? "is-del" : "is-mod";
    return `<div class="syfe-vlog__group">
        <div class="syfe-vlog__group-title ${cls}">${title} ${paths.length}</div>
        ${paths.map(p => `<button class="syfe-vlog__path ${cls}" data-path="${escapeHTML(p)}" title="${escapeHTML(p)}">${escapeHTML(p)}</button>`).join("")}
    </div>`;
}

function renderRecords(records: VaultLogRecord[]): string {
    if (!records.length) return `<div class="syfe-orphan__empty">还没有记录。点「立即记录」建立第一份全库快照。</div>`;
    return records.map(r => {
        const n = changeCount(r);
        const body = [
            pathList(r.added, "added", "新增"),
            pathList(r.modified, "modified", "修改"),
            pathList(r.deleted, "deleted", "删除"),
            r.renamed.length ? `<div class="syfe-vlog__group">
                <div class="syfe-vlog__group-title is-mod">重命名 ${r.renamed.length}</div>
                ${r.renamed.map(x => `<button class="syfe-vlog__path is-mod" data-path="${escapeHTML(x.to)}" title="${escapeHTML(x.from)} → ${escapeHTML(x.to)}">${escapeHTML(x.from)} → ${escapeHTML(x.to)}</button>`).join("")}
            </div>` : "",
        ].filter(Boolean).join("");
        return `<details class="syfe-vlog__rec">
            <summary>
                <span class="syfe-vlog__time">${formatVaultLogTime(r.at)}</span>
                <span class="syfe-vlog__trigger">${triggerLabel(r.trigger)}</span>
                <span class="syfe-vlog__count">${n ? `${n} 项变化` : "无变化"}</span>
                <span class="syfe-vlog__total">${r.total} 个文件</span>
            </summary>
            <div class="syfe-vlog__body">${body || `<div class="syfe-orphan__empty">本次没有文件变化</div>`}</div>
        </details>`;
    }).join("");
}

export async function openVaultLogDialog(plugin: any): Promise<void> {
    let data: VaultLogData = await loadVaultLog(plugin);
    const dialog = new Dialog({
        title: "库变更日志",
        content: `<div class="b3-dialog__content syfe-vlog">
            <div class="syfe-vlog__head">
                <div class="syfe-vlog__stats" id="syfe-vlog-stats"></div>
                <div class="syfe-vlog__actions">
                    <label class="syfe-vlog__toggle"><input type="checkbox" id="syfe-vlog-enabled"> 自动记录</label>
                    <button class="b3-button b3-button--outline" id="syfe-vlog-now">立即记录</button>
                </div>
            </div>
            <div class="syfe-vlog__list" id="syfe-vlog-list"></div>
            <div class="syfe-vlog__foot">
                <span id="syfe-vlog-status" class="syfe-orphan__status"></span>
                <button class="b3-button b3-button--outline" id="syfe-vlog-clear">清空记录</button>
            </div>
        </div>`,
        width: "760px",
        height: "680px",
    });
    const statsEl = dialog.element.querySelector("#syfe-vlog-stats") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-vlog-list") as HTMLElement;
    const enabledEl = dialog.element.querySelector("#syfe-vlog-enabled") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-vlog-status") as HTMLElement;

    const paint = () => {
        const latest = data.latest;
        const last = data.records[0];
        statsEl.innerHTML = `<div><b>${latest ? Object.keys(latest.files).length : 0}</b> 个文件在快照中</div>
            <div class="syfe-orphan__status">${last ? `最近记录：${formatVaultLogTime(last.at)} · ${triggerLabel(last.trigger)}` : "尚未建立快照"}</div>`;
        enabledEl.checked = data.settings.enabled;
        listEl.innerHTML = renderRecords(data.records);
    };
    paint();

    enabledEl.addEventListener("change", async () => {
        await setVaultLogEnabled(plugin, enabledEl.checked);
        statusEl.textContent = enabledEl.checked ? "已开启自动记录（启动时距上次超过 20 小时记一次）" : "已关闭自动记录";
    });

    (dialog.element.querySelector("#syfe-vlog-now") as HTMLButtonElement).addEventListener("click", async (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement;
        btn.disabled = true;
        btn.textContent = "记录中…";
        statusEl.textContent = "正在扫描全库文件签名…";
        try {
            const res = await recordVaultLog(plugin, "manual");
            data = res.data;
            paint();
            statusEl.textContent = res.truncated
                ? "记录完成（达到扫描上限，部分文件未纳入）"
                : `记录完成，本次 ${changeCount(res.record)} 项变化`;
            showMessage(`库变更日志：${changeCount(res.record)} 项变化`, 3000, "info");
        } catch (e) {
            statusEl.textContent = `记录失败：${e instanceof Error ? e.message : String(e)}`;
        } finally {
            btn.disabled = false;
            btn.textContent = "立即记录";
        }
    });

    (dialog.element.querySelector("#syfe-vlog-clear") as HTMLButtonElement).addEventListener("click", async () => {
        if (!window.confirm("清空所有历史记录？最新快照会保留，用于下次对比。")) return;
        await clearVaultLogRecords(plugin);
        data = await loadVaultLog(plugin);
        paint();
        statusEl.textContent = "历史记录已清空";
    });

    listEl.addEventListener("click", (ev) => {
        const target = (ev.target as HTMLElement).closest(".syfe-vlog__path") as HTMLElement | null;
        if (!target) return;
        const path = target.dataset.path || "";
        if (!path) return;
        void plugin.openFile(path).catch((e: any) => {
            showMessage(`打开失败：${e?.message || e}`, 4000, "error");
        });
    });
}
