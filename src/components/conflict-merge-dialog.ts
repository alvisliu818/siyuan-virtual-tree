// 冲突合并面板(time-machine 的 conflict merge 核心)
//
// 左侧当前正本、右侧冲突副本,按行拆成 same/change 块;每个 change 块可选
// 保留当前或采用副本。保存前先把正本备份到 /data/trash/time-machine/<时间>。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename, dirname, joinPath} from "../utils/path";
import {deleteToTrash} from "../utils/trash";
import {notifyFilesChanged} from "./file-tree";
import {buildMergeHunks, mergeHunks, type MergeChoice, type MergeHunk} from "../utils/version-diff";
import type {ConflictFile} from "../utils/conflicts";

function stamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
}

async function ensureDir(dir: string): Promise<void> {
    const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : `/${part}`;
        try {
            await mkdir(cur);
        } catch {
            // 已存在
        }
    }
}

export function openConflictMergeDialog(plugin: Plugin, conflict: ConflictFile): void {
    const originalPath = joinPath(dirname(conflict.path), conflict.originalPath);
    const dialog = new Dialog({
        title: `合并冲突：${conflict.name}`,
        content: `<div class="b3-dialog__content syfe-merge">
            <div class="syfe-orphan__hint" id="syfe-merge-head">正在读取…</div>
            <div class="syfe-merge__bar">
                <button class="b3-button b3-button--text" id="syfe-merge-all-left">全部保留当前</button>
                <button class="b3-button b3-button--text" id="syfe-merge-all-right">全部采用副本</button>
                <label class="syfe-merge__opt"><input type="checkbox" id="syfe-merge-archive"> 保存后把冲突副本移到回收站</label>
                <span class="syfe-orphan__status" id="syfe-merge-status"></span>
            </div>
            <div class="syfe-merge__list" id="syfe-merge-list"></div>
            <div class="syfe-merge__actions">
                <button class="b3-button b3-button--text" id="syfe-merge-cancel">取消</button>
                <button class="b3-button b3-button--outline" id="syfe-merge-save">保存到正本</button>
            </div>
        </div>`,
        width: "980px",
        height: "680px",
    });

    const headEl = dialog.element.querySelector("#syfe-merge-head") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-merge-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-merge-status") as HTMLElement;
    const archiveEl = dialog.element.querySelector("#syfe-merge-archive") as HTMLInputElement;
    const saveBtn = dialog.element.querySelector("#syfe-merge-save") as HTMLButtonElement;

    let hunks: MergeHunk[] = [];
    let choices: MergeChoice[] = [];
    let currentContent = "";
    let originalExists = true;

    const changeIndices = () => hunks.map((h, i) => h.type === "change" ? i : -1).filter(i => i >= 0);

    const chooseAll = (choice: MergeChoice) => {
        choices = hunks.map((_, i) => choice);
        renderList();
    };

    const renderList = () => {
        listEl.innerHTML = "";
        let changeNo = 0;
        hunks.forEach((h, idx) => {
            if (h.type === "same") {
                if (!h.left.length) return;
                const same = document.createElement("div");
                same.className = "syfe-merge__same";
                const lines = h.left.length > 8 ? [...h.left.slice(0, 3), "…", ...h.left.slice(-3)] : h.left;
                same.textContent = lines.join("\n");
                listEl.appendChild(same);
                return;
            }
            changeNo++;
            const card = document.createElement("div");
            card.className = "syfe-merge__change";
            const title = document.createElement("div");
            title.className = "syfe-merge__change-title";
            title.textContent = `差异块 ${changeNo}`;
            const cols = document.createElement("div");
            cols.className = "syfe-merge__cols";
            const left = document.createElement("label");
            left.className = "syfe-merge__col syfe-merge__col--left" + (choices[idx] === "left" ? " is-active" : "");
            const leftRadio = document.createElement("input");
            leftRadio.type = "radio";
            leftRadio.name = `hunk-${idx}`;
            leftRadio.checked = choices[idx] === "left";
            leftRadio.addEventListener("change", () => {
                choices[idx] = "left";
                renderList();
            });
            const leftPre = document.createElement("pre");
            leftPre.textContent = h.left.length ? h.left.join("\n") : "（当前无此行）";
            left.append(leftRadio, leftPre);
            const right = document.createElement("label");
            right.className = "syfe-merge__col syfe-merge__col--right" + (choices[idx] === "right" ? " is-active" : "");
            const rightRadio = document.createElement("input");
            rightRadio.type = "radio";
            rightRadio.name = `hunk-${idx}`;
            rightRadio.checked = choices[idx] === "right";
            rightRadio.addEventListener("change", () => {
                choices[idx] = "right";
                renderList();
            });
            const rightPre = document.createElement("pre");
            rightPre.textContent = h.right.length ? h.right.join("\n") : "（副本无此行）";
            right.append(rightRadio, rightPre);
            cols.append(left, right);
            card.append(title, cols);
            listEl.appendChild(card);
        });
        const changed = choices.filter((c, i) => hunks[i]?.type === "change" && c === "right").length;
        statusEl.textContent = `共 ${changeIndices().length} 个差异块，采用副本 ${changed} 个`;
    };

    const load = async () => {
        try {
            let original = "";
            try {
                original = await readTextFile(originalPath);
            } catch {
                originalExists = false;
            }
            const copy = await readTextFile(conflict.path);
            if (originalExists && original === copy) {
                showMessage("两边内容相同，不需要合并", 3000, "info");
                dialog.destroy();
                return;
            }
            currentContent = original;
            hunks = buildMergeHunks(original, copy);
            choices = hunks.map(() => "left");
            const changes = changeIndices().length;
            headEl.textContent = `正本：${originalPath}${originalExists ? "" : "（不存在，保存时会创建）"} · 副本：${conflict.name} · ${changes} 个差异块`;
            if (!changes) {
                headEl.textContent += "（没有可合并的文字差异，可能只是行尾/编码差异）";
            }
            renderList();
        } catch (e) {
            headEl.textContent = `读取失败：${(e as Error)?.message || e}`;
            saveBtn.disabled = true;
        }
    };

    dialog.element.querySelector("#syfe-merge-all-left")?.addEventListener("click", () => chooseAll("left"));
    dialog.element.querySelector("#syfe-merge-all-right")?.addEventListener("click", () => chooseAll("right"));
    dialog.element.querySelector("#syfe-merge-cancel")?.addEventListener("click", () => dialog.destroy());
    saveBtn.addEventListener("click", async () => {
        saveBtn.disabled = true;
        const merged = mergeHunks(hunks, choices);
        try {
            if (originalExists) {
                const backupDir = `/data/trash/time-machine/${stamp()}`;
                await ensureDir(backupDir);
                await writeFile(`${backupDir}/${basename(originalPath)}`, currentContent);
            }
            await ensureDir(dirname(originalPath));
            await writeFile(originalPath, merged);
            let archived = "";
            if (archiveEl.checked) {
                try {
                    const r = await deleteToTrash(conflict.path, true);
                    archived = r.note || "冲突副本已移到回收站";
                } catch (e) {
                    archived = `冲突副本归档失败：${(e as Error)?.message || e}`;
                }
            }
            notifyFilesChanged();
            showMessage(`已保存合并结果：${originalPath}${archived ? `；${archived}` : ""}`, 4500, "info");
            dialog.destroy();
        } catch (e) {
            saveBtn.disabled = false;
            showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });

    void load();
}
