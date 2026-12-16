// 库变更日志面板:时间线 + 立即打点 + 搜索/类型筛选 + 导出 JSON/Markdown。
import {Dialog, showMessage} from "siyuan";
import {
    changeCount,
    clearVaultLogRecords,
    formatVaultLogMarkdown,
    formatVaultLogTime,
    loadVaultLog,
    recordVaultLog,
    setVaultLogEnabled,
    summarizeVaultLog,
    type VaultLogData,
    type VaultLogRecord,
} from "../utils/vault-log";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function triggerLabel(t: VaultLogRecord["trigger"]): string {
    return t === "manual" ? "手动" : t === "startup" ? "启动自动" : "每日自动";
}

type LogKind = "all" | "added" | "modified" | "deleted" | "renamed";

function matchQuery(p: string, q: string): boolean {
    if (!q) return true;
    return p.replace(/\\/g, "/").toLowerCase().includes(q);
}

function pathList(paths: string[], kind: "added" | "modified" | "deleted", title: string): string {
    const cls = kind === "added" ? "is-add" : kind === "deleted" ? "is-del" : "is-mod";
    return `<div class="syfe-vlog__group">
        <div class="syfe-vlog__group-title ${cls}">${title} ${paths.length}</div>
        ${paths.map(p => `<button class="syfe-vlog__path ${cls}" data-path="${escapeHTML(p)}" title="${escapeHTML(p)}">${escapeHTML(p)}</button>`).join("")}
    </div>`;
}

function filterRecord(r: VaultLogRecord, q: string, kind: LogKind): {show: boolean; added: string[]; modified: string[]; deleted: string[]; renamed: VaultLogRecord["renamed"]} {
    const hasFilter = !!q || kind !== "all";
    const added = (kind === "all" || kind === "added") ? r.added.filter(p => matchQuery(p, q)) : [];
    const modified = (kind === "all" || kind === "modified") ? r.modified.filter(p => matchQuery(p, q)) : [];
    const deleted = (kind === "all" || kind === "deleted") ? r.deleted.filter(p => matchQuery(p, q)) : [];
    const renamed = (kind === "all" || kind === "renamed")
        ? r.renamed.filter(x => matchQuery(x.from, q) || matchQuery(x.to, q))
        : [];
    if (!hasFilter) return {show: true, added, modified, deleted, renamed};
    return {show: added.length + modified.length + deleted.length + renamed.length > 0, added, modified, deleted, renamed};
}

function renderRecords(records: VaultLogRecord[], q: string, kind: LogKind): string {
    if (!records.length) return `<div class="syfe-orphan__empty">还没有记录。点「立即记录」建立第一份全库快照。</div>`;
    let shown = 0;
    const html = records.map(r => {
        const f = filterRecord(r, q, kind);
        if (!f.show) return "";
        shown++;
        const n = f.added.length + f.modified.length + f.deleted.length + f.renamed.length;
        const body = [
            f.added.length ? pathList(f.added, "added", "新增") : "",
            f.modified.length ? pathList(f.modified, "modified", "修改") : "",
            f.deleted.length ? pathList(f.deleted, "deleted", "删除") : "",
            f.renamed.length ? `<div class="syfe-vlog__group">
                <div class="syfe-vlog__group-title is-mod">重命名 ${f.renamed.length}</div>
                ${f.renamed.map(x => `<button class="syfe-vlog__path is-mod" data-path="${escapeHTML(x.to)}" title="${escapeHTML(x.from)} → ${escapeHTML(x.to)}">${escapeHTML(x.from)} → ${escapeHTML(x.to)}</button>`).join("")}
            </div>` : "",
        ].filter(Boolean).join("");
        const hasFilter = !!q || kind !== "all";
        return `<details class="syfe-vlog__rec"${hasFilter ? " open" : ""}>
            <summary>
                <span class="syfe-vlog__time">${formatVaultLogTime(r.at)}</span>
                <span class="syfe-vlog__trigger">${triggerLabel(r.trigger)}</span>
                <span class="syfe-vlog__count">${hasFilter ? `${n} 项匹配` : (n ? `${n} 项变化` : "无变化")}</span>
                <span class="syfe-vlog__total">${r.total} 个文件</span>
            </summary>
            <div class="syfe-vlog__body">${body || `<div class="syfe-orphan__empty">${hasFilter ? "本次没有匹配的变化" : "本次没有文件变化"}</div>`}</div>
        </details>`;
    }).join("");
    if (shown === 0) return `<div class="syfe-orphan__empty">没有匹配筛选条件的记录</div>`;
    return html;
}

function downloadText(filename: string, text: string, mime: string): void {
    const blob = new Blob([text], {type: mime});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export async function openVaultLogDialog(plugin: any): Promise<void> {
    let data: VaultLogData = await loadVaultLog(plugin);
    let query = "";
    let kind: LogKind = "all";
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
            <div class="syfe-vlog__summary" id="syfe-vlog-summary"></div>
            <div class="syfe-vlog__toolbar">
                <input class="b3-text-field fn__flex-1" id="syfe-vlog-search" placeholder="搜索文件路径…" />
                <select class="b3-select syfe-vlog__kind" id="syfe-vlog-kind">
                    <option value="all">全部变化</option>
                    <option value="added">只看新增</option>
                    <option value="modified">只看修改</option>
                    <option value="deleted">只看删除</option>
                    <option value="renamed">只看重命名</option>
                </select>
                <button class="b3-button b3-button--outline" id="syfe-vlog-export-json">导出 JSON</button>
                <button class="b3-button b3-button--outline" id="syfe-vlog-export-md">导出 Markdown</button>
                <button class="b3-button b3-button--outline" id="syfe-vlog-copy-md">复制报告</button>
            </div>
            <div class="syfe-vlog__list" id="syfe-vlog-list"></div>
            <div class="syfe-vlog__foot">
                <span id="syfe-vlog-status" class="syfe-orphan__status"></span>
                <button class="b3-button b3-button--outline" id="syfe-vlog-clear">清空记录</button>
            </div>
        </div>`,
        width: "820px",
        height: "720px",
    });
    const statsEl = dialog.element.querySelector("#syfe-vlog-stats") as HTMLElement;
    const summaryEl = dialog.element.querySelector("#syfe-vlog-summary") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-vlog-list") as HTMLElement;
    const enabledEl = dialog.element.querySelector("#syfe-vlog-enabled") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-vlog-status") as HTMLElement;
    const searchEl = dialog.element.querySelector("#syfe-vlog-search") as HTMLInputElement;
    const kindEl = dialog.element.querySelector("#syfe-vlog-kind") as HTMLSelectElement;

    const paint = () => {
        const latest = data.latest;
        const last = data.records[0];
        const summary = summarizeVaultLog(data.records);
        statsEl.innerHTML = `<div><b>${latest ? Object.keys(latest.files).length : 0}</b> 个文件在快照中</div>
            <div class="syfe-orphan__status">${last ? `最近记录：${formatVaultLogTime(last.at)} · ${triggerLabel(last.trigger)}` : "尚未建立快照"}</div>`;
        summaryEl.innerHTML = `<span class="syfe-vlog__chip is-add">累计新增 ${summary.added}</span>
            <span class="syfe-vlog__chip is-mod">累计修改 ${summary.modified}</span>
            <span class="syfe-vlog__chip is-del">累计删除 ${summary.deleted}</span>
            <span class="syfe-vlog__chip is-mod">累计重命名 ${summary.renamed}</span>
            <span class="syfe-vlog__chip">共 ${summary.records} 条记录</span>`;
        enabledEl.checked = data.settings.enabled;
        listEl.innerHTML = renderRecords(data.records, query.trim().toLowerCase(), kind);
    };
    paint();

    enabledEl.addEventListener("change", async () => {
        await setVaultLogEnabled(plugin, enabledEl.checked);
        statusEl.textContent = enabledEl.checked ? "已开启自动记录（启动时距上次超过 20 小时记一次）" : "已关闭自动记录";
    });

    searchEl.addEventListener("input", () => {
        query = searchEl.value;
        paint();
    });
    kindEl.addEventListener("change", () => {
        kind = kindEl.value as LogKind;
        paint();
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

    const stampName = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    (dialog.element.querySelector("#syfe-vlog-export-json") as HTMLButtonElement).addEventListener("click", () => {
        const payload = JSON.stringify({exportedAt: Date.now(), ...data}, null, 2);
        downloadText(`syfe-vault-log-${stampName()}.json`, payload, "application/json;charset=utf-8");
        statusEl.textContent = `已导出 JSON（${data.records.length} 条记录）`;
    });
    (dialog.element.querySelector("#syfe-vlog-export-md") as HTMLButtonElement).addEventListener("click", () => {
        downloadText(`syfe-vault-log-${stampName()}.md`, formatVaultLogMarkdown(data), "text/markdown;charset=utf-8");
        statusEl.textContent = `已导出 Markdown（${data.records.length} 条记录）`;
    });
    (dialog.element.querySelector("#syfe-vlog-copy-md") as HTMLButtonElement).addEventListener("click", () => {
        const md = formatVaultLogMarkdown(data);
        void (async () => {
            try {
                await navigator.clipboard.writeText(md);
            } catch {
                const ta = document.createElement("textarea");
                ta.value = md;
                document.body.appendChild(ta);
                ta.select();
                try { document.execCommand("copy"); } catch { /* ignore */ }
                ta.remove();
            }
            statusEl.textContent = "已复制 Markdown 报告到剪贴板";
            showMessage("已复制库变更报告", 2500, "info");
        })();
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