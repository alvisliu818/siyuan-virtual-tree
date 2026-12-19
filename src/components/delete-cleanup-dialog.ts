// 「删除后清理」对话框：删掉一篇笔记后，问一次要不要带走它独占的附件与空文件夹。
// 默认全选（这是用户开启该功能时期望的行为），但永远是一次显式确认；
// 所有删除走回收站，可恢复。
import {Dialog, showMessage} from "siyuan";
import {basename} from "../utils/path";
import {
    applyDeleteCleanup,
    formatBytes,
    planDeleteCleanup,
    type DeleteCleanupPlan,
} from "../utils/delete-cleanup";
import {notifyFilesChanged} from "./file-tree";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openDeleteCleanupDialog(notePath: string, plan: DeleteCleanupPlan, onDone?: () => void): void {
    const rescueItems = plan.sharedItems || [];
    const total = plan.attachments.length + plan.folders.length + rescueItems.length;
    if (!total) return;

    const header = [`已删除「${esc(basename(notePath))}」`];
    if (plan.attachments.length) header.push(`${plan.attachments.length} 个附件仅被它引用（${formatBytes(plan.totalBytes)}）`);
    if (plan.folders.length) header.push(`${plan.folders.length} 个文件夹因此变空`);
    if (plan.shared) header.push(`${plan.shared} 个附件还有其他笔记在用，不会被删除`);
    if (rescueItems.length) header.push(`${rescueItems.length} 个共享附件可转交给仍在引用它的笔记`);

    const dialog = new Dialog({
        title: "删除后清理",
        content: `<div class="b3-dialog__content syfe-cleanup">
            <div class="syfe-cleanup__hint">${header.join("；")}。勾选的要清理项会移入回收站，随时可以恢复。</div>
            <div class="syfe-cleanup__actions">
                <button class="b3-button b3-button--text" id="syfe-cleanup-toggle">全不选</button>
                <span class="syfe-cleanup__status" id="syfe-cleanup-status"></span>
            </div>
            <div class="syfe-cleanup__list" id="syfe-cleanup-list"></div>
            <div class="syfe-cleanup__footer">
                <button class="b3-button b3-button--cancel" id="syfe-cleanup-skip">忽略</button>
                <button class="b3-button" id="syfe-cleanup-apply">执行所选</button>
            </div>
        </div>`,
        width: "720px",
        height: "560px",
    });

    const listEl = dialog.element.querySelector("#syfe-cleanup-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-cleanup-status") as HTMLElement;
    const toggleBtn = dialog.element.querySelector("#syfe-cleanup-toggle") as HTMLButtonElement;
    const applyBtn = dialog.element.querySelector("#syfe-cleanup-apply") as HTMLButtonElement;
    const skipBtn = dialog.element.querySelector("#syfe-cleanup-skip") as HTMLButtonElement;

    const attachBoxes: Array<{path: string; box: HTMLInputElement}> = [];
    const folderBoxes: Array<{path: string; box: HTMLInputElement}> = [];
    const rescueSelects: Array<{path: string; select: HTMLSelectElement}> = [];

    const group = (title: string, count: number): HTMLElement => {
        const el = document.createElement("div");
        el.className = "syfe-cleanup__group";
        el.innerHTML = `<div class="syfe-cleanup__grouptitle">${esc(title)}<span class="syfe-cleanup__count">${count}</span></div>`;
        listEl.appendChild(el);
        return el;
    };

    const row = (parent: HTMLElement, main: string, sub: string, path: string, list: Array<{path: string; box: HTMLInputElement}>) => {
        const el = document.createElement("label");
        el.className = "syfe-cleanup__row";
        el.title = path;
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = true;
        box.className = "b3-switch";
        const name = document.createElement("span");
        name.className = "syfe-cleanup__name";
        name.textContent = main;
        const meta = document.createElement("span");
        meta.className = "syfe-cleanup__meta";
        meta.textContent = sub;
        el.append(box, name, meta);
        parent.appendChild(el);
        list.push({path, box});
    };

    if (plan.attachments.length) {
        const g = group("独占附件", plan.attachments.length);
        for (const item of plan.attachments) {
            row(g, basename(item.path), formatBytes(item.bytes), item.path, attachBoxes);
        }
    }
    if (plan.folders.length) {
        const g = group("变空的文件夹", plan.folders.length);
        for (const path of plan.folders) {
            row(g, basename(path) || path, path, path, folderBoxes);
        }
    }
    if (rescueItems.length) {
        const g = group("共享附件转交（只移动，不删除）", rescueItems.length);
        for (const item of rescueItems) {
            const el = document.createElement("div");
            el.className = "syfe-cleanup__row syfe-cleanup__row--rescue";
            el.title = item.path;
            const name = document.createElement("span");
            name.className = "syfe-cleanup__name";
            name.textContent = basename(item.path);
            const meta = document.createElement("span");
            meta.className = "syfe-cleanup__meta";
            meta.textContent = `仍被 ${item.candidates.length} 篇笔记引用`;
            const select = document.createElement("select");
            select.className = "b3-select syfe-cleanup__rescue-select";
            const keep = document.createElement("option");
            keep.value = "";
            keep.textContent = "保持原位";
            select.appendChild(keep);
            for (const candidate of item.candidates) {
                const opt = document.createElement("option");
                opt.value = candidate;
                opt.textContent = candidate.replace(/^\/data\//, "");
                if (item.defaultNote && candidate === item.defaultNote) opt.selected = true;
                select.appendChild(opt);
            }
            if (!item.defaultNote) select.value = "";
            el.append(name, meta, select);
            g.appendChild(el);
            rescueSelects.push({path: item.path, select});
        }
    }

    const syncStatus = () => {
        const pickedAttach = attachBoxes.filter(x => x.box.checked);
        const pickedFolders = folderBoxes.filter(x => x.box.checked);
        const pickedRescue = rescueSelects.filter(x => !!x.select.value);
        const pickedCount = pickedAttach.length + pickedFolders.length + pickedRescue.length;
        const bytes = plan.attachments.reduce((sum, item, idx) => sum + (attachBoxes[idx]?.box.checked ? item.bytes : 0), 0);
        const parts = [`已选 ${pickedCount} 项`];
        if (pickedAttach.length || pickedFolders.length) parts.push(`约 ${formatBytes(bytes)}`);
        if (pickedRescue.length) parts.push(`转交 ${pickedRescue.length} 个共享附件`);
        statusEl.textContent = pickedCount ? parts.join("，") : "未选择任何项";
        applyBtn.disabled = pickedCount === 0;
    };
    listEl.addEventListener("change", syncStatus);
    syncStatus();

    toggleBtn.addEventListener("click", () => {
        const boxes = [...attachBoxes, ...folderBoxes];
        const allChecked = boxes.length > 0 && boxes.every(x => x.box.checked);
        for (const x of boxes) x.box.checked = !allChecked;
        toggleBtn.textContent = allChecked ? "全选" : "全不选";
        syncStatus();
    });

    skipBtn.addEventListener("click", () => dialog.destroy());

    applyBtn.addEventListener("click", async () => {
        applyBtn.disabled = true;
        skipBtn.disabled = true;
        statusEl.textContent = "正在清理…";
        const picked = {
            attachments: new Set(attachBoxes.filter(x => x.box.checked).map(x => x.path)),
            folders: new Set(folderBoxes.filter(x => x.box.checked).map(x => x.path)),
            rescue: new Map(rescueSelects.filter(x => !!x.select.value).map(x => [x.path, x.select.value] as [string, string])),
        };
        try {
            const result = await applyDeleteCleanup(plan, picked);
            notifyFilesChanged();
            const parts: string[] = [];
            if (result.deleted) parts.push(`清理 ${result.deleted} 个附件（${formatBytes(result.bytes)}）`);
            if (result.folders) parts.push(`${result.folders} 个空文件夹`);
            if (result.rescued) parts.push(`转交 ${result.rescued} 个共享附件`);
            if (!parts.length) parts.push("未改动任何文件");
            if (result.errors.length) {
                showMessage(`${parts.join("、")}，但有 ${result.errors.length} 项失败：${result.errors[0]}`, 6000, "error");
            } else {
                showMessage(parts.join("、") + "，已移入回收站/更新引用", 3500, "info");
            }
            dialog.destroy();
            try {
                onDone?.();
            } catch {
                // 刷新失败不影响清理结果
            }
        } catch (e) {
            statusEl.textContent = `清理失败：${(e as Error)?.message || e}`;
            applyBtn.disabled = false;
            skipBtn.disabled = false;
        }
    });
}

/**
 * 删除流程的收尾钩子：算出可清理项，有内容才弹对话框。
 * 没有附件、目录也没变空时静默返回，不打扰「只是删了一篇笔记」的场景。
 */
export async function maybeOfferDeleteCleanup(notePath: string, referenced: string[]): Promise<void> {
    try {
        if (referenced.length) showMessage("正在检查可一起清理的附件…", 2000, "info");
        const plan = await planDeleteCleanup(notePath, referenced);
        if (!plan.attachments.length && !plan.folders.length && !(plan.sharedItems?.length)) {
            if (plan.shared) {
                showMessage(`${plan.shared} 个附件还有其他笔记在用，保持原样`, 3000, "info");
            }
            return;
        }
        openDeleteCleanupDialog(notePath, plan);
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 删除后清理失败:", e);
    }
}
