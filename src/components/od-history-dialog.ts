// 任务级「云端历史版本」入口:先列任务远端文件,再对选中文件打开版本列表。
// 远端清单复用同步引擎的增量索引,不在 UI 层重新发明目录扫描。
import {Dialog} from "siyuan";
import {OdSyncTask, listOdTaskFiles, normOdRoot} from "../api/onedrive-sync";
import {openOdVersionDialog} from "./od-version-dialog";
import {joinPath} from "../utils/path";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtSize(n?: number): string {
    if (!n || n < 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function openOdTaskHistoryDialog(plugin: any, task: OdSyncTask): void {
    let files: {rel: string; size?: number}[] = [];
    let needle = "";

    const dialog = new Dialog({
        title: `云端历史版本 · ${task.name || task.id}`,
        width: "720px",
        height: "580px",
        content: `<div class="b3-dialog__content syfe-odhist">
            <div class="syfe-odhist__hint">选择一个云端文件,查看 OneDrive 保留的历史版本并恢复为副本。</div>
            <input class="b3-text-field" id="syfe-odhist-search" placeholder="搜索文件…" />
            <div class="syfe-odhist__list" id="syfe-odhist-list"></div>
            <div class="syfe-odhist__status" id="syfe-odhist-status"></div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const listEl = q("#syfe-odhist-list");
    const statusEl = q("#syfe-odhist-status");
    const searchEl = q("#syfe-odhist-search") as HTMLInputElement;

    const status = (text: string, error = false): void => {
        statusEl.textContent = text;
        statusEl.classList.toggle("syfe-odhist__status--error", error);
    };

    const render = (): void => {
        const key = needle.trim().toLowerCase();
        const rows = files.filter(f => !key || f.rel.toLowerCase().includes(key)).slice(0, 500);
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-odhist__empty">${key ? "没有匹配的文件" : "云端没有文件"}</div>`;
            return;
        }
        listEl.innerHTML = rows.map(f => `<button class="syfe-odhist__row" data-file="${esc(f.rel)}">
            <span class="syfe-odhist__name">${esc(f.rel)}</span>
            <span class="syfe-odhist__size">${esc(fmtSize(f.size))}</span>
        </button>`).join("");
    };

    const load = async (): Promise<void> => {
        status("正在读取云端文件…");
        try {
            const map = await listOdTaskFiles(plugin, task);
            files = Object.entries(map).map(([rel, meta]) => ({rel, size: meta.size})).sort((a, b) => a.rel.localeCompare(b.rel));
            render();
            status(`共 ${files.length} 个文件${files.length > 500 ? "(仅显示前 500 个)" : ""}`);
        } catch (e) {
            status(`读取失败:${(e as Error)?.message || e}`, true);
            listEl.innerHTML = `<div class="syfe-odhist__empty">读取失败</div>`;
        }
    };

    listEl.addEventListener("click", (ev) => {
        const row = (ev.target as HTMLElement).closest("[data-file]") as HTMLElement | null;
        if (!row) return;
        const rel = String(row.dataset.file || "");
        if (!rel) return;
        const root = normOdRoot(String(task.remotePath || ""));
        const path = joinPath(root, rel);
        openOdVersionDialog(plugin, path);
    });

    searchEl.addEventListener("input", () => {
        needle = searchEl.value || "";
        render();
    });

    void load();
}
