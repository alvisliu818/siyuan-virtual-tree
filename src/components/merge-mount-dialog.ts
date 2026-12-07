// 「合并挂载」对话框:从已挂载的文件夹里选 2 个以上,在虚拟文档树上合成一个节点。
// 只做选择与命名;真正的挂载项写入与目录合并分别在 mount-tree / api/file 里。
import {Dialog, showMessage} from "siyuan";
import {getRoots, MountItem} from "../mount-tree";
import {isMergePath} from "../utils/merge-mount";

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface Candidate {
    path: string;
    name: string;
}

// 展开整棵挂载树,收集可参与合并的文件夹(远程盘/Git 的目录挂载同样是候选)
function collectCandidates(): Candidate[] {
    const out: Candidate[] = [];
    const seen = new Set<string>();
    const walk = (list: MountItem[]) => {
        for (const it of list) {
            if (it.kind === "file" && it.isDir && it.path && !isMergePath(it.path) && !seen.has(it.path)) {
                seen.add(it.path);
                out.push({path: it.path, name: it.name || it.path});
            }
            walk(it.children || []);
        }
    };
    walk(getRoots());
    return out;
}

export function openMergeMountDialog(
    where: string,
    onConfirm: (name: string, sources: string[]) => void,
): void {
    const candidates = collectCandidates();
    if (candidates.length < 2) {
        showMessage("至少先挂载两个文件夹,才能合并挂载", 4000, "info");
        return;
    }
    const defaultName = candidates.slice(0, 2).map(c => c.name).join(" + ");
    const dlg = new Dialog({
        title: where ? `合并挂载到${where}` : "合并挂载到虚拟文档树",
        content: `<div class="b3-dialog__content syfe-merge">
            <div class="syfe-merge__hint">把两个以上文件夹在虚拟文档树上合成一个文件夹显示;物理目录保持独立,不会移动或复制任何文件。同名文件以列表靠前的源为准。</div>
            <label class="b3-form__label">名称</label>
            <input id="syfe-merge-name" class="b3-text-field fn__block" value="${escapeHTML(defaultName)}" placeholder="合并后的显示名" />
            <label class="b3-form__label">源文件夹(至少选 2 个)</label>
            <div class="syfe-merge__list">
                ${candidates.map((c, i) => `<label class="syfe-merge__row" title="${escapeHTML(c.path)}">
                    <input type="checkbox" data-path="${escapeHTML(c.path)}" ${i < 2 ? "checked" : ""} />
                    <span class="syfe-merge__name">${escapeHTML(c.name)}</span>
                    <span class="syfe-merge__path">${escapeHTML(c.path)}</span>
                </label>`).join("")}
            </div>
        </div>`,
        width: "560px",
    });
    const listEl = dlg.element.querySelector(".syfe-merge__list") as HTMLElement;
    const nameEl = dlg.element.querySelector("#syfe-merge-name") as HTMLInputElement;
    // 勾选变化时自动刷新默认名(用户没手动改过才跟)
    let nameTouched = false;
    nameEl.addEventListener("input", () => { nameTouched = true; });
    const syncDefaultName = () => {
        if (nameTouched) return;
        const picked = Array.from(listEl.querySelectorAll<HTMLInputElement>("input[type=checkbox]:checked"));
        nameEl.value = picked
            .map(el => candidates.find(c => c.path === el.dataset.path)?.name || "")
            .filter(Boolean)
            .join(" + ");
    };
    listEl.addEventListener("change", syncDefaultName);

    const bar = document.createElement("div");
    bar.className = "b3-dialog__content";
    bar.innerHTML = `<div class="b3-dialog__actions" style="padding-top:4px;">
        <button class="b3-button b3-button--cancel" id="syfe-merge-cancel">取消</button>
        <button class="b3-button b3-button--text" id="syfe-merge-ok">合并挂载</button>
    </div>`;
    dlg.element.querySelector(".b3-dialog__content")!.insertAdjacentElement("afterend", bar);
    bar.querySelector("#syfe-merge-cancel")!.addEventListener("click", () => dlg.destroy());
    bar.querySelector("#syfe-merge-ok")!.addEventListener("click", () => {
        const picked = Array.from(listEl.querySelectorAll<HTMLInputElement>("input[type=checkbox]:checked"))
            .map(el => String(el.dataset.path || ""))
            .filter(Boolean);
        if (picked.length < 2) {
            showMessage("请至少选择两个源文件夹", 3000, "error");
            return;
        }
        onConfirm(nameEl.value.trim(), picked);
        dlg.destroy();
    });
}
