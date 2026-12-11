// OneDrive「云端有、本地没有」选择性拉取面板。
// 只读扫描远端清单与本端目录，勾选后用三方引擎的单向 pull 下载；
// 下载仍走基线/断点续传/单文件上限，不另造一套下载逻辑。
import {Dialog, showMessage} from "siyuan";
import {formatFileSize} from "../constants";
import {isMobileFrontend} from "../utils/platform";
import {
    cancelOdSyncTask,
    listOdRemoteOnlyFiles,
    OdRemoteOnlyFile,
    OdSyncTask,
    runOdSyncTask,
} from "../api/onedrive-sync";

export interface OdRemoteOnlyDialogOptions {
    /** 成功拉取至少一个文件后回调（父对话框负责保存 lastSyncTs） */
    onDownloaded?: () => void | Promise<void>;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatDate(ms: number): string {
    if (!ms) return "";
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return "";
    return d.toLocaleDateString();
}

export function openOdRemoteOnlyDialog(plugin: any, task: OdSyncTask, options: OdRemoteOnlyDialogOptions = {}): void {
    const mobile = isMobileFrontend();
    let files: OdRemoteOnlyFile[] = [];
    const selected = new Set<string>();
    let loading = false;
    let syncing = false;
    let destroyed = false;
    let loaded = false;

    const dialog = new Dialog({
        title: "OneDrive 云端独有文件",
        width: mobile ? "94vw" : "760px",
        height: mobile ? "84vh" : "600px",
        content: `
            <div class="b3-dialog__content syfe-odmissing">
                <div class="syfe-odmissing__head">
                    <div>
                        <div class="syfe-odmissing__title">云端有、本地没有</div>
                        <div class="syfe-odmissing__sub" id="syfe-odmissing-sub">任务「${esc(task.name || task.id)}」 · ${esc(task.remotePath)}</div>
                    </div>
                    <div class="syfe-odmissing__stat" id="syfe-odmissing-stat"></div>
                </div>
                <div class="syfe-odmissing__toolbar">
                    <label class="syfe-lansync__check syfe-odmissing__all">
                        <input type="checkbox" id="syfe-odmissing-all" />
                        全选
                    </label>
                    <button class="b3-button b3-button--text" id="syfe-odmissing-invert">反选</button>
                    <button class="b3-button b3-button--text" id="syfe-odmissing-refresh">刷新</button>
                    <span class="syfe-odmissing__count" id="syfe-odmissing-count">正在扫描…</span>
                </div>
                <div class="syfe-odmissing__list" id="syfe-odmissing-list"></div>
                <div class="syfe-gitrepo__actions">
                    <button class="b3-button b3-button--outline" id="syfe-odmissing-sync" disabled>同步选中到本地</button>
                    <button class="b3-button b3-button--text" id="syfe-odmissing-stop" style="display:none">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-odmissing-close">关闭</button>
                </div>
                <div class="syfe-gitrepo__status" id="syfe-odmissing-status"></div>
            </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const listEl = q("#syfe-odmissing-list") as HTMLElement;
    const statEl = q("#syfe-odmissing-stat") as HTMLElement;
    const countEl = q("#syfe-odmissing-count") as HTMLElement;
    const statusEl = q("#syfe-odmissing-status") as HTMLElement;
    const allEl = q("#syfe-odmissing-all") as HTMLInputElement;
    const syncBtn = q("#syfe-odmissing-sync") as HTMLButtonElement;
    const stopBtn = q("#syfe-odmissing-stop") as HTMLButtonElement;
    const refreshBtn = q("#syfe-odmissing-refresh") as HTMLButtonElement;

    const setStatus = (text: string): void => {
        if (!destroyed) statusEl.textContent = text;
    };

    const updateToolbar = (): void => {
        const total = files.length;
        const chosen = selected.size;
        countEl.textContent = `已选 ${chosen} / 共 ${total}`;
        allEl.checked = total > 0 && chosen === total;
        allEl.indeterminate = chosen > 0 && chosen < total;
        allEl.disabled = loading || syncing || total === 0;
        (q("#syfe-odmissing-invert") as HTMLButtonElement).disabled = loading || syncing || total === 0;
        refreshBtn.disabled = loading || syncing;
        syncBtn.disabled = loading || syncing || chosen === 0;
        const boxes = listEl.querySelectorAll<HTMLInputElement>("input[data-rel]");
        boxes.forEach(box => {
            box.checked = selected.has(box.dataset.rel || "");
            box.disabled = syncing;
        });
    };

    const render = (): void => {
        if (loading && !loaded) {
            listEl.innerHTML = `<div class="syfe-odmissing__empty">正在比对云端与本端文件…</div>`;
            updateToolbar();
            return;
        }
        if (files.length === 0) {
            listEl.innerHTML = `<div class="syfe-odmissing__empty">${loaded ? "没有发现云端有、本地没有的文件。" : "尚未扫描。"}</div>`;
            updateToolbar();
            return;
        }
        listEl.innerHTML = files.map(file => {
            const date = formatDate(file.mtimeMs);
            const meta = [formatFileSize(file.size), date].filter(Boolean).join(" · ");
            return `<label class="syfe-odmissing__row" title="${esc(file.rel)}">
                <input type="checkbox" data-rel="${esc(file.rel)}" ${selected.has(file.rel) ? "checked" : ""} ${syncing ? "disabled" : ""} />
                <span class="syfe-odmissing__path">${esc(file.rel)}</span>
                <span class="syfe-odmissing__meta">${esc(meta)}</span>
            </label>`;
        }).join("");
        updateToolbar();
    };

    const refresh = async (): Promise<void> => {
        if (loading || syncing) return;
        loading = true;
        const previous = new Set(selected);
        selected.clear();
        statEl.textContent = "";
        setStatus("");
        render();
        try {
            const result = await listOdRemoteOnlyFiles(plugin, task, msg => setStatus(msg));
            files = result.files;
            for (const file of files) {
                if (previous.has(file.rel)) selected.add(file.rel);
            }
            loaded = true;
            statEl.textContent = `云端 ${result.remoteCount} 个 · 本端 ${result.localCount} 个 · 缺少 ${files.length} 个`;
            if (files.length === 0) {
                setStatus("两侧一致，或缺失文件都被任务规则排除了。");
            } else {
                setStatus("勾选后点「同步选中到本地」；只拉取选中项，不会删除或覆盖其他文件。");
            }
        } catch (e) {
            files = [];
            loaded = true;
            statEl.textContent = "";
            setStatus(`扫描失败：${(e as Error)?.message || e}`);
        } finally {
            loading = false;
            render();
        }
    };

    const syncSelected = async (): Promise<void> => {
        if (syncing || loading) return;
        const paths = Array.from(selected);
        if (paths.length === 0) {
            showMessage("请先勾选要拉取的文件", 2500, "info");
            return;
        }
        syncing = true;
        stopBtn.style.display = "";
        stopBtn.disabled = false;
        updateToolbar();
        setStatus(`准备拉取 ${paths.length} 个文件…`);
        try {
            const report = await runOdSyncTask(plugin, task, false, msg => setStatus(msg), {
                onlyPaths: paths,
                direction: "pull",
            });
            if (report.cancelled) {
                setStatus("已取消，已下载完成的文件保留。");
            } else {
                const pulled = new Set(report.pulled);
                files = files.filter(file => !pulled.has(file.rel));
                for (const rel of pulled) selected.delete(rel);
                const skipped = report.skipped.length;
                const failed = report.conflicts.length;
                let text = `已拉取 ${report.pulled.length} 个文件`;
                if (skipped) text += `，跳过 ${skipped} 个`;
                if (failed) text += `，冲突 ${failed} 个`;
                if (report.incomplete) text += "；部分大文件保留断点，将在下次同步续传";
                setStatus(text + "。");
                if (report.pulled.length > 0) await options.onDownloaded?.();
            }
        } catch (e) {
            setStatus(`拉取失败：${(e as Error)?.message || e}`);
        } finally {
            syncing = false;
            stopBtn.style.display = "none";
            render();
        }
    };

    listEl.addEventListener("change", (e: Event) => {
        const box = (e.target as HTMLElement).closest("input[data-rel]") as HTMLInputElement | null;
        if (!box) return;
        const rel = box.dataset.rel || "";
        if (!rel) return;
        if (box.checked) selected.add(rel); else selected.delete(rel);
        updateToolbar();
    });
    allEl.addEventListener("change", () => {
        if (allEl.checked) files.forEach(file => selected.add(file.rel));
        else selected.clear();
        updateToolbar();
    });
    q("#syfe-odmissing-invert").addEventListener("click", () => {
        for (const file of files) {
            if (selected.has(file.rel)) selected.delete(file.rel); else selected.add(file.rel);
        }
        updateToolbar();
    });
    refreshBtn.addEventListener("click", () => void refresh());
    syncBtn.addEventListener("click", () => void syncSelected());
    stopBtn.addEventListener("click", () => {
        if (!cancelOdSyncTask(task.id)) {
            setStatus("当前没有正在运行的拉取任务。");
            return;
        }
        stopBtn.disabled = true;
        setStatus("正在取消：当前文件完成后停止…");
    });
    q("#syfe-odmissing-close").addEventListener("click", () => dialog.destroy());

    const originalDestroy = dialog.destroy.bind(dialog);
    (dialog as any).destroy = (): void => {
        destroyed = true;
        originalDestroy();
    };

    render();
    void refresh();
}
