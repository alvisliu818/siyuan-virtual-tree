// OneDrive 同步冲突差异预览与逐块合并。
//
// 差异页只读：本机 / 云端两列逐行对比，不自动改文件、不自动选边。
// 用户可点「保留本机 / 保留云端」把选择回填同步计划；也可点「合并…」
// 逐块选择，保存时只写本机，真正推送仍由「执行计划」统一走三方引擎。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    OdSyncTask,
    readOdTaskLocalFile,
    readOdTaskRemoteFile,
    writeOdTaskLocalText,
} from "../api/onedrive-sync";
import type {SyncPlanChoice} from "../api/lan-sync";
import {basename} from "../utils/path";
import {
    buildMergeHunks,
    diffLines,
    mergeHunks,
    summarizeDiff,
    type MergeChoice,
    type MergeHunk,
} from "../utils/version-diff";
import {isMobileFrontend} from "../utils/platform";

const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_DIFF_ROWS = 8000;

function esc(s: string): string {
    return String(s).replace(/[&<>"']/g, ch => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    } as Record<string, string>)[ch]);
}

function decodeText(bytes: Uint8Array): string | null {
    if (bytes.length === 0) return "";
    // NUL 是二进制文件最常见的特征；UTF-8 解码失败也按二进制处理。
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0) return null;
    }
    try {
        return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    } catch {
        return null;
    }
}

function lineCount(text: string): number {
    return text.length ? text.split(/\r?\n/).length : 0;
}

function renderDiffRows(local: string, remote: string): {html: string; added: number; removed: number} {
    const ops = diffLines(local, remote);
    const stat = summarizeDiff(ops);
    let rows = 0;
    const html: string[] = [];
    for (const op of ops) {
        if (rows++ >= MAX_DIFF_ROWS) break;
        if (op.type === "same") {
            html.push(`<div class="syfe-odconf__row">
                <span class="syfe-odconf__ln">${op.oldLine}</span><span class="syfe-odconf__code">${esc(op.text)}</span>
                <span class="syfe-odconf__ln">${op.newLine}</span><span class="syfe-odconf__code">${esc(op.text)}</span>
            </div>`);
        } else if (op.type === "del") {
            html.push(`<div class="syfe-odconf__row syfe-odconf__row--del">
                <span class="syfe-odconf__ln">${op.oldLine}</span><span class="syfe-odconf__code">${esc(op.text)}</span>
                <span class="syfe-odconf__ln"></span><span class="syfe-odconf__code"></span>
            </div>`);
        } else {
            html.push(`<div class="syfe-odconf__row syfe-odconf__row--add">
                <span class="syfe-odconf__ln"></span><span class="syfe-odconf__code"></span>
                <span class="syfe-odconf__ln">${op.newLine}</span><span class="syfe-odconf__code">${esc(op.text)}</span>
            </div>`);
        }
    }
    return {html: html.join(""), added: stat.added, removed: stat.removed};
}

function renderMergeHunks(hunks: MergeHunk[], choices: MergeChoice[]): {html: string; changes: number} {
    let changeNo = 0;
    const html: string[] = [];
    for (let i = 0; i < hunks.length; i++) {
        const h = hunks[i];
        if (h.type === "same") {
            // 相同块作为上下文展示，不参与选择；过长时只保留首尾各 3 行。
            const lines = h.left;
            const shown = lines.length > 8 ? [...lines.slice(0, 3), "…", ...lines.slice(-3)] : lines;
            html.push(`<div class="syfe-odconf__same">${shown.map(line => `<span>${esc(line) || "&nbsp;"}</span>`).join("")}</div>`);
            continue;
        }
        changeNo++;
        const idx = i;
        const leftOn = choices[idx] !== "right";
        html.push(`<div class="syfe-odconf__hunk" data-hunk="${idx}">
            <div class="syfe-odconf__hunkbar">
                <span>差异块 ${changeNo}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-odconf__pick${leftOn ? " syfe-odconf__pick--on" : ""}" data-pick="left" data-hunk="${idx}">本机</button>
                <button class="b3-button b3-button--text syfe-odconf__pick${!leftOn ? " syfe-odconf__pick--on" : ""}" data-pick="right" data-hunk="${idx}">云端</button>
            </div>
            <div class="syfe-odconf__hunkgrid">
                <div class="syfe-odconf__hunkside syfe-odconf__hunkside--left">
                    <pre>${esc(h.left.join("\n")) || "&nbsp;"}</pre>
                </div>
                <div class="syfe-odconf__hunkside syfe-odconf__hunkside--right">
                    <pre>${esc(h.right.join("\n")) || "&nbsp;"}</pre>
                </div>
            </div>
        </div>`);
    }
    return {html: html.join(""), changes: changeNo};
}

export function openOdConflictDialog(
    plugin: Plugin,
    task: OdSyncTask,
    path: string,
    sizes: {local?: number; remote?: number},
    onChoice: (choice: SyncPlanChoice) => void,
): void {
    const mobile = isMobileFrontend();
    const dialog = new Dialog({
        title: `冲突差异 · ${basename(path)}`,
        width: mobile ? "98vw" : "1100px",
        height: mobile ? "88vh" : "720px",
        content: `<div class="b3-dialog__content syfe-odconf">
            <div class="syfe-odconf__head">
                <div class="syfe-odconf__path" title="${esc(path)}">${esc(path)}</div>
                <div class="syfe-odconf__status" id="syfe-odconf-status">正在读取本机与云端内容…</div>
            </div>
            <div class="syfe-odconf__columns">
                <div class="syfe-odconf__colhead"><span>本机</span><span>云端</span></div>
                <div class="syfe-odconf__diff" id="syfe-odconf-diff"></div>
            </div>
            <div class="syfe-odconf__foot">
                <span class="syfe-odconf__hint">选择后回到同步计划，再点「执行计划」才会推送；合并只写本机。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--cancel" id="syfe-odconf-close">关闭</button>
                <button class="b3-button b3-button--text" id="syfe-odconf-merge" disabled>合并…</button>
                <button class="b3-button b3-button--text" id="syfe-odconf-apply" style="display:none">保存合并结果</button>
                <button class="b3-button b3-button--text" id="syfe-odconf-local">保留本机</button>
                <button class="b3-button b3-button--outline" id="syfe-odconf-remote">保留云端</button>
            </div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const statusEl = q("#syfe-odconf-status");
    const diffEl = q("#syfe-odconf-diff");
    const mergeBtn = q("#syfe-odconf-merge") as HTMLButtonElement;
    const applyBtn = q("#syfe-odconf-apply") as HTMLButtonElement;
    let loading = false;
    let mode: "diff" | "merge" = "diff";
    let localText: string | null = null;
    let remoteText: string | null = null;
    let hunks: MergeHunk[] = [];
    let mergeChoices: MergeChoice[] = [];

    const choose = (choice: SyncPlanChoice): void => {
        onChoice(choice);
        dialog.destroy();
    };
    q("#syfe-odconf-close").addEventListener("click", () => dialog.destroy());
    q("#syfe-odconf-local").addEventListener("click", () => choose("keepLocal"));
    q("#syfe-odconf-remote").addEventListener("click", () => choose("keepRemote"));

    const renderDiff = (): void => {
        if (localText === null || remoteText === null) return;
        const {html, added, removed} = renderDiffRows(localText, remoteText);
        diffEl.innerHTML = html;
        const changed = added > 0 || removed > 0;
        statusEl.textContent = changed
            ? `本机 ${lineCount(localText)} 行 / 云端 ${lineCount(remoteText)} 行 · 仅本机 ${removed} 行 · 仅云端 ${added} 行`
            : "两侧文本内容一致，可能只是元数据差异。";
    };

    const renderMerge = (): void => {
        if (localText === null || remoteText === null) return;
        const out = renderMergeHunks(hunks, mergeChoices);
        diffEl.innerHTML = out.html;
        statusEl.textContent = out.changes
            ? `逐块选择保留哪一侧（默认本机），共 ${out.changes} 个差异块。`
            : "两侧文本没有可合并的差异块。";
        applyBtn.style.display = out.changes ? "" : "none";
    };

    q("#syfe-odconf-merge").addEventListener("click", () => {
        if (localText === null || remoteText === null) return;
        if (mode === "diff") {
            hunks = buildMergeHunks(localText, remoteText);
            mergeChoices = hunks.map(() => "left");
            mode = "merge";
            mergeBtn.textContent = "返回差异";
            renderMerge();
        } else {
            mode = "diff";
            mergeBtn.textContent = "合并…";
            applyBtn.style.display = "none";
            renderDiff();
        }
    });

    diffEl.addEventListener("click", (e) => {
        if (mode !== "merge") return;
        const target = e.target as HTMLElement;
        const pickEl = target.closest("[data-pick]") as HTMLElement | null;
        if (!pickEl) return;
        const idx = Number(pickEl.dataset.hunk);
        if (!Number.isFinite(idx)) return;
        mergeChoices[idx] = pickEl.dataset.pick === "right" ? "right" : "left";
        renderMerge();
    });

    applyBtn.addEventListener("click", () => {
        if (localText === null || remoteText === null || !hunks.length) return;
        applyBtn.disabled = true;
        statusEl.textContent = "正在写入本机合并结果…";
        void (async () => {
            try {
                const merged = mergeHunks(hunks, mergeChoices);
                await writeOdTaskLocalText(task, path, merged);
                showMessage("已写入本机合并结果，执行计划后推送", 5000, "info");
                choose("keepLocal");
            } catch (e) {
                applyBtn.disabled = false;
                statusEl.textContent = `写入失败：${(e as Error)?.message || e}`;
            }
        })();
    });

    const load = async (): Promise<void> => {
        if (loading) return;
        loading = true;
        try {
            const knownMax = Math.max(Number(sizes.local) || 0, Number(sizes.remote) || 0);
            if (knownMax > MAX_PREVIEW_BYTES) {
                statusEl.textContent = `文件超过 ${MAX_PREVIEW_BYTES / 1024 / 1024}MB，不做行级预览；可直接选择保留哪一侧。`;
                return;
            }
            const [localBytes, remoteBytes] = await Promise.all([
                readOdTaskLocalFile(task, path),
                readOdTaskRemoteFile(plugin, task, path),
            ]);
            if (localBytes.length > MAX_PREVIEW_BYTES || remoteBytes.length > MAX_PREVIEW_BYTES) {
                statusEl.textContent = `文件超过 ${MAX_PREVIEW_BYTES / 1024 / 1024}MB，不做行级预览；可直接选择保留哪一侧。`;
                return;
            }
            localText = decodeText(localBytes);
            remoteText = decodeText(remoteBytes);
            if (localText === null || remoteText === null) {
                statusEl.textContent = `二进制文件，无法做行级预览（本机 ${localBytes.length} B / 云端 ${remoteBytes.length} B）；可直接选择保留哪一侧。`;
                return;
            }
            mergeBtn.disabled = false;
            renderDiff();
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        } finally {
            loading = false;
        }
    };

    void load();
}
