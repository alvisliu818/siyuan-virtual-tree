// 回收站对话框:查看插件回收站内容,恢复到原位置 / 彻底删除 / 清空。
//
// 只管「插件回收站」;「系统回收站」由操作系统管理,对话框里给出指引即可。
// 数据来自 utils/trash.ts 的 index.json(条目记录原始路径/镜像路径/删除时间),
// 文件已被手动从磁盘清理掉的条目不再展示。

import {Dialog, confirm, showMessage} from "siyuan";
import {
    listTrashItems,
    restoreFromTrash,
    purgeTrashItem,
    emptyPluginTrash,
    revealPluginTrash,
    getTrashMode,
    isNativeAvailable,
    loadTrashSettings,
    saveTrashSettings,
    isTrashItemExpired,
    purgeExpiredTrash,
    readTrashPreview,
    normalizeTrashRetentionDays,
} from "../utils/trash";

function fmtBytes(n: number): string {
    if (!n) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(t: number): string {
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

interface IPluginForTrash {
    refreshFileTrees(): void;
}

export function openTrashDialog(plugin: IPluginForTrash): void {
    const refreshTrees = () => {
        try {
            plugin?.refreshFileTrees();
        } catch {
            // 插件实例不可用时忽略(仅影响文件树即时刷新)
        }
    };

    let retentionDays = 30;
    let previewId = "";

    const renderBody = async (bodyEl: HTMLElement, listEl: HTMLElement, emptyEl: HTMLElement, statsEl: HTMLElement): Promise<void> => {
        const items = await listTrashItems();
        const expiredCount = items.filter(it => isTrashItemExpired(it, retentionDays)).length;
        const totalBytes = items.reduce((n, it) => n + (it.sizeBytes || 0), 0);
        statsEl.textContent = items.length > 0
            ? `共 ${items.length} 项 · ${fmtBytes(totalBytes)}${expiredCount ? ` · ${expiredCount} 项已过期` : ""}（按原路径镜像存放 · 保留 ${retentionDays} 天）`
            : `回收站为空（保留 ${retentionDays} 天）`;
        if (items.length === 0) {
            listEl.innerHTML = "";
            emptyEl.style.display = "";
            return;
        }
        emptyEl.style.display = "none";
        listEl.innerHTML = items.map(it => {
            const expired = isTrashItemExpired(it, retentionDays);
            return `
            <div class="syfe-trash-item${expired ? " is-expired" : ""}" data-id="${escapeHTML(it.id)}">
                <div class="syfe-trash-item__main">
                    <div class="syfe-trash-item__origin">${it.isDir ? "📁 " : ""}${escapeHTML(it.origin)}${expired ? ` <span class="syfe-trash-item__badge">已过期</span>` : ""}</div>
                    <div class="syfe-trash-item__time">删除于 ${fmtTime(it.time)} · ${it.isDir ? "文件夹" : "文件"} · ${it.fileCount || 1} 个文件 · ${fmtBytes(it.sizeBytes || 0)}</div>
                </div>
                <div class="syfe-trash-item__ops">
                    <button class="b3-button b3-button--text syfe-trash-preview" data-id="${escapeHTML(it.id)}">预览</button>
                    <button class="b3-button b3-button--text syfe-trash-restore" data-id="${escapeHTML(it.id)}">恢复</button>
                    <button class="b3-button b3-button--text syfe-trash-purge" data-id="${escapeHTML(it.id)}">彻底删除</button>
                </div>
            </div>`;
        }).join("");
    };

    const dlg = new Dialog({
        title: "回收站(插件)",
        content: `<div class="b3-dialog__content syfe-trash" style="display:flex;flex-direction:column;height:100%;gap:8px;padding:12px 16px;box-sizing:border-box;">
    <div class="syfe-trash__bar">
        <span class="syfe-trash__stats" id="syfe-trash-stats"></span>
        <span class="fn__flex-1"></span>
        <label class="syfe-trash__retention">保留 <input type="number" min="1" max="3650" step="1" class="b3-text-field" id="syfe-trash-retention" value="30" title="超过保留天数的条目会标记为已过期，可一键清理" /> 天</label>
        <button class="b3-button b3-button--outline" id="syfe-trash-purge-expired" title="彻底删除所有已过期条目">清理过期</button>
        <button class="b3-button b3-button--text" id="syfe-trash-reveal" title="在系统文件管理器中打开回收站目录">打开目录</button>
        <button class="b3-button b3-button--text" id="syfe-trash-empty">清空回收站</button>
        <button class="b3-button b3-button--cancel" id="syfe-trash-close">关闭</button>
    </div>
    <div class="syfe-trash__hint">「恢复」把文件移回原位置;原位置已有同名文件时恢复为「xxx (恢复 时间)」,不会覆盖任何现有文件。超过保留天数的条目会标红并可通过「清理过期」删除。</div>
    <div class="syfe-trash__list fn__flex-1" id="syfe-trash-list"></div>
    <div class="syfe-trash__preview" id="syfe-trash-preview" style="display:none;">
        <div class="syfe-trash__preview-head"><span id="syfe-trash-preview-title">预览</span><span class="fn__flex-1"></span><button class="b3-button b3-button--text" id="syfe-trash-preview-close">收起预览</button></div>
        <textarea class="b3-text-field fn__block syfe-trash__preview-text" id="syfe-trash-preview-text" readonly spellcheck="false"></textarea>
    </div>
    <div class="syfe-trash__empty" id="syfe-trash-empty-box" style="display:none;">回收站是空的。删除文件/文件夹后会按原路径镜像存放在这里,可随时恢复。</div>
</div>`,
        width: "820px",
        height: "72vh",
    });

    const bodyEl = dlg.element.querySelector(".syfe-trash") as HTMLElement;
    const listEl = dlg.element.querySelector("#syfe-trash-list") as HTMLElement;
    const emptyEl = dlg.element.querySelector("#syfe-trash-empty-box") as HTMLElement;
    const statsEl = dlg.element.querySelector("#syfe-trash-stats") as HTMLElement;
    const retentionEl = dlg.element.querySelector("#syfe-trash-retention") as HTMLInputElement;
    const previewEl = dlg.element.querySelector("#syfe-trash-preview") as HTMLElement;
    const previewTitleEl = dlg.element.querySelector("#syfe-trash-preview-title") as HTMLElement;
    const previewTextEl = dlg.element.querySelector("#syfe-trash-preview-text") as HTMLTextAreaElement;

    const rerender = () => void renderBody(bodyEl, listEl, emptyEl, statsEl);

    // 移动端无原生 fs:隐藏「打开目录」(系统资源管理器不可用)
    if (!isNativeAvailable()) {
        (dlg.element.querySelector("#syfe-trash-reveal") as HTMLElement).style.display = "none";
    }

    (dlg.element.querySelector("#syfe-trash-close") as HTMLElement).addEventListener("click", () => dlg.destroy());

    retentionEl.addEventListener("change", () => {
        retentionDays = normalizeTrashRetentionDays(retentionEl.value);
        retentionEl.value = String(retentionDays);
        void saveTrashSettings({retentionDays}).then(() => rerender());
    });

    (dlg.element.querySelector("#syfe-trash-purge-expired") as HTMLElement).addEventListener("click", () => {
        void (async () => {
            const items = await listTrashItems();
            const expiredCount = items.filter(it => isTrashItemExpired(it, retentionDays)).length;
            if (!expiredCount) {
                showMessage(`没有超过 ${retentionDays} 天的过期条目`, 2600, "info");
                return;
            }
            confirm("清理过期条目", `将彻底删除 ${expiredCount} 个超过 ${retentionDays} 天的回收站条目，此操作不可恢复。`, () => {
                void (async () => {
                    try {
                        const n = await purgeExpiredTrash(retentionDays);
                        showMessage(`已清理 ${n} 个过期条目`, 2800, "info");
                        if (previewId) {
                            previewEl.style.display = "none";
                            previewId = "";
                        }
                        await renderBody(bodyEl, listEl, emptyEl, statsEl);
                        refreshTrees();
                    } catch (e) {
                        showMessage(`清理失败: ${(e as Error)?.message || e}`, 4000, "error");
                    }
                })();
            }, () => {});
        })();
    });

    (dlg.element.querySelector("#syfe-trash-preview-close") as HTMLElement).addEventListener("click", () => {
        previewEl.style.display = "none";
        previewId = "";
    });

    (dlg.element.querySelector("#syfe-trash-reveal") as HTMLElement).addEventListener("click", () => {
        try {
            revealPluginTrash();
        } catch (e) {
            showMessage(`打开回收站目录失败: ${(e as Error)?.message || e}`, 4000, "error");
        }
    });

    (dlg.element.querySelector("#syfe-trash-empty") as HTMLElement).addEventListener("click", () => {
        confirm(
            "清空回收站",
            "确定清空插件回收站吗?其中所有内容将从磁盘永久删除,无法再恢复。",
            () => {
                void (async () => {
                    try {
                        await emptyPluginTrash();
                        rerender();
                        showMessage("回收站已清空", 2500, "info");
                    } catch (e) {
                        showMessage(`清空失败: ${(e as Error)?.message || e}`, 4000, "error");
                    }
                })();
            },
            () => {},
        );
    });

    listEl.addEventListener("click", (ev: MouseEvent) => {
        const target = ev.target as HTMLElement;
        const previewBtn = target.closest(".syfe-trash-preview") as HTMLElement | null;
        const restoreBtn = target.closest(".syfe-trash-restore") as HTMLElement | null;
        const purgeBtn = target.closest(".syfe-trash-purge") as HTMLElement | null;
        if (previewBtn) {
            const id = previewBtn.dataset.id || "";
            void (async () => {
                try {
                    const res = await readTrashPreview(id);
                    previewId = id;
                    previewTitleEl.textContent = `${res.files[0]?.path || "条目"}${res.files.length > 1 ? ` 等 ${res.files.length} 个文件` : ""} · ${fmtBytes(res.files.reduce((n, f) => n + f.size, 0))}${res.binary ? " · 二进制" : ""}${res.truncated ? " · 已截断" : ""}`;
                    previewTextEl.value = res.text;
                    previewEl.style.display = "";
                } catch (e) {
                    showMessage(`预览失败: ${(e as Error)?.message || e}`, 4000, "error");
                }
            })();
            return;
        }
        if (restoreBtn) {
            void (async () => {
                try {
                    const r = await restoreFromTrash(restoreBtn.dataset.id || "");
                    showMessage(`已恢复到 ${r.restoredAs}`, 4000, "info");
                    rerender();
                    refreshTrees();
                } catch (e) {
                    showMessage(`恢复失败: ${(e as Error)?.message || e}`, 4000, "error");
                }
            })();
            return;
        }
        if (purgeBtn) {
            confirm(
                "彻底删除",
                "确定从磁盘永久删除该条目吗?此操作不可恢复。",
                () => {
                    void (async () => {
                        try {
                            await purgeTrashItem(purgeBtn.dataset.id || "");
                            rerender();
                        } catch (e) {
                            showMessage(`删除失败: ${(e as Error)?.message || e}`, 4000, "error");
                        }
                    })();
                },
                () => {},
            );
        }
    });

    rerender();
    void (async () => {
        try {
            const settings = await loadTrashSettings();
            retentionDays = normalizeTrashRetentionDays(settings.retentionDays);
        } catch {
            retentionDays = 30;
        }
        retentionEl.value = String(retentionDays);
        await renderBody(bodyEl, listEl, emptyEl, statsEl);
    })();
    // 模式提示:当前用的是系统回收站时,对话框里没有内容属正常现象
    if (getTrashMode() === "system") {
        showMessage("当前删除方式为「系统回收站」,本对话框只管理插件回收站;恢复系统回收站内容请到系统回收站操作", 4500, "info");
    }
}
