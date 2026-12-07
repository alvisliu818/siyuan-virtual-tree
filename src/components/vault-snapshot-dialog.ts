// 全库快照面板：新建快照、快照列表、快照 vs 当前 的差异对比。
//
// 对比结果分三组：新增（当前有、快照没有）/ 删除（快照有、当前没有）/ 修改。
// 每个条目都给一个可行动作：定位、从回收站找回（删除项）、打开版本历史（修改项）。
// 找不到可恢复来源时如实提示，不做「看起来能回滚其实什么都没发生」的按钮。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {basename, normalizePath} from "../utils/path";
import {
    createSnapshot,
    deleteSnapshot,
    diffSnapshot,
    diffSnapshots,
    listSnapshots,
    type SnapshotDiff,
    type VaultSnapshot,
} from "../utils/vault-snapshot";
import {formatBytes} from "../utils/delete-cleanup";
import {revealInFileTree, notifyFilesChanged} from "./file-tree";
import {listTrashItems, restoreFromTrash} from "../utils/trash";
import {showVersionHistory} from "../version-control/version-ui";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const LIST_LIMIT = 400;

export function openVaultSnapshotDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "库快照",
        content: `<div class="b3-dialog__content syfe-snap"><div id="syfe-snap-body"></div></div>`,
        width: "860px",
        height: "640px",
    });
    const bodyEl = dialog.element.querySelector("#syfe-snap-body") as HTMLElement;

    const renderList = async () => {
        bodyEl.innerHTML = `<div class="syfe-snap__hint">加载中…</div>`;
        let items: VaultSnapshot[] = [];
        try {
            items = await listSnapshots(plugin);
        } catch (e) {
            bodyEl.innerHTML = `<div class="syfe-snap__empty">读取快照失败：${esc((e as Error)?.message || e)}</div>`;
            return;
        }
        bodyEl.innerHTML = `
            <div class="syfe-snap__hint">快照只记录文件清单（路径 / 大小 / 修改时间），不复制文件内容；内容级历史由「版本控制」负责。最多保留 12 份快照，超出淘汰最旧的。</div>
            <div class="syfe-snap__bar">
                <input class="b3-text-field syfe-snap__name" id="syfe-snap-name" placeholder="快照名称（留空用当前时间）" />
                <button class="b3-button" id="syfe-snap-create">新建快照</button>
                <span class="syfe-snap__status" id="syfe-snap-status">共 ${items.length} 份</span>
            </div>
            ${items.length >= 2 ? `<div class="syfe-snap__comparebar">
                <span>两份快照对比</span>
                <select class="b3-select" id="syfe-snap-a">${items.map((s, i) => `<option value="${esc(s.id)}" ${i === 1 ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
                <span>→</span>
                <select class="b3-select" id="syfe-snap-b">${items.map((s, i) => `<option value="${esc(s.id)}" ${i === 0 ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
                <button class="b3-button b3-button--outline" id="syfe-snap-compare">对比 A → B</button>
            </div>` : ""}
            <div class="syfe-snap__list" id="syfe-snap-list"></div>`;

        const nameInput = bodyEl.querySelector("#syfe-snap-name") as HTMLInputElement;
        const createBtn = bodyEl.querySelector("#syfe-snap-create") as HTMLButtonElement;
        const statusEl = bodyEl.querySelector("#syfe-snap-status") as HTMLElement;
        const listEl = bodyEl.querySelector("#syfe-snap-list") as HTMLElement;

        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-snap__empty">还没有快照。建一份快照后，改动过什么就能一眼对比出来。</div>`;
        }

        for (const snap of items) {
            const row = document.createElement("div");
            row.className = "syfe-snap__item";
            const when = new Date(snap.ts).toLocaleString("zh-CN", {hour12: false});
            row.innerHTML = `
                <div class="syfe-snap__meta">
                    <div class="syfe-snap__title">${esc(snap.name || when)}</div>
                    <div class="syfe-snap__sub">${esc(when)} · ${snap.fileCount} 个文件 · ${esc(formatBytes(snap.totalBytes))}${snap.truncated ? " · 已达扫描上限" : ""}${snap.note ? ` · ${esc(snap.note)}` : ""}</div>
                </div>`;
            const actions = document.createElement("div");
            actions.className = "syfe-snap__actions";

            const diffBtn = document.createElement("button");
            diffBtn.className = "b3-button b3-button--outline";
            diffBtn.textContent = "对比当前";
            diffBtn.addEventListener("click", () => void renderDiff(snap));

            const delBtn = document.createElement("button");
            delBtn.className = "b3-button b3-button--text";
            delBtn.textContent = "删除快照";
            delBtn.addEventListener("click", () => {
                confirm("删除快照", `确定删除快照「${snap.name}」吗？只删快照记录，不动任何文件。`, async () => {
                    try {
                        await deleteSnapshot(plugin, snap.id);
                        showMessage("快照已删除", 2000, "info");
                        void renderList();
                    } catch (e) {
                        showMessage(`删除失败：${(e as Error)?.message || e}`, 5000, "error");
                    }
                }, () => {});
            });

            actions.append(diffBtn, delBtn);
            row.appendChild(actions);
            listEl.appendChild(row);
        }

        createBtn.addEventListener("click", async () => {
            createBtn.disabled = true;
            statusEl.textContent = "正在扫描挂载根…";
            try {
                const snap = await createSnapshot(plugin, nameInput.value);
                showMessage(`已建快照：${snap.fileCount} 个文件，${formatBytes(snap.totalBytes)}`, 3500, "info");
                void renderList();
            } catch (e) {
                statusEl.textContent = `新建失败：${(e as Error)?.message || e}`;
                createBtn.disabled = false;
                showMessage(statusEl.textContent, 5000, "error");
            }
        });

        if (items.length >= 2) {
            const aSel = bodyEl.querySelector("#syfe-snap-a") as HTMLSelectElement | null;
            const bSel = bodyEl.querySelector("#syfe-snap-b") as HTMLSelectElement | null;
            bodyEl.querySelector("#syfe-snap-compare")?.addEventListener("click", () => {
                const a = items.find(s => s.id === aSel?.value) || items[1];
                const b = items.find(s => s.id === bSel?.value) || items[0];
                void renderPairDiff(a, b);
            });
        }
    };

    const renderDiff = async (snap: VaultSnapshot) => {
        bodyEl.innerHTML = `<div class="syfe-snap__hint">正在对比「${esc(snap.name)}」与当前挂载根…</div>`;
        let diff: SnapshotDiff;
        try {
            diff = await diffSnapshot(snap);
        } catch (e) {
            bodyEl.innerHTML = `<div class="syfe-snap__empty">对比失败：${esc((e as Error)?.message || e)}</div>`;
            return;
        }
        const total = diff.added.length + diff.removed.length + diff.modified.length;
        bodyEl.innerHTML = `
            <div class="syfe-snap__bar">
                <button class="b3-button b3-button--text" id="syfe-snap-back">← 返回快照列表</button>
                <span class="syfe-snap__status">与「${esc(snap.name)}」对比：新增 ${diff.added.length} · 删除 ${diff.removed.length} · 修改 ${diff.modified.length}（当前 ${diff.scanned} 个文件）</span>
            </div>
            <div class="syfe-snap__diff" id="syfe-snap-diff"></div>`;
        (bodyEl.querySelector("#syfe-snap-back") as HTMLButtonElement).addEventListener("click", () => void renderList());
        const diffEl = bodyEl.querySelector("#syfe-snap-diff") as HTMLElement;
        if (!total) {
            diffEl.innerHTML = `<div class="syfe-snap__empty">自这份快照以来没有变化。</div>`;
            return;
        }

        const trashByOrigin = new Map<string, string>();
        try {
            for (const item of await listTrashItems()) trashByOrigin.set(normalizePath(item.origin), item.id);
        } catch {
            // 回收站不可用时，「找回」按钮会提示没有可恢复来源
        }
        // 快照文件清单建成 Map：逐行线性查 4 万条会拖慢修改列表的渲染
        const beforeMap = new Map<string, VaultSnapshot["files"][number]>();
        for (const f of snap.files || []) beforeMap.set(f[0], f);

        const group = (title: string, paths: string[], kind: "added" | "removed" | "modified") => {
            if (!paths.length) return;
            const g = document.createElement("div");
            g.className = "syfe-snap__group";
            g.innerHTML = `<div class="syfe-snap__grouptitle">${esc(title)}<span class="syfe-snap__count">${paths.length}</span></div>`;
            for (const path of paths.slice(0, LIST_LIMIT)) {
                const row = document.createElement("div");
                row.className = "syfe-snap__row";
                row.title = path;
                const name = document.createElement("span");
                name.className = "syfe-snap__rowname";
                name.textContent = basename(path);
                const meta = document.createElement("span");
                meta.className = "syfe-snap__rowmeta";
                const before = beforeMap.get(path);
                meta.textContent = kind === "modified" && before
                    ? `快照时 ${formatBytes(before[1])} → 现在`
                    : path;
                row.append(name, meta);

                const locate = document.createElement("button");
                locate.className = "b3-button b3-button--text";
                locate.textContent = "定位";
                locate.addEventListener("click", () => {
                    void revealInFileTree(kind === "removed" ? path : path);
                    dialog.destroy();
                });
                row.appendChild(locate);

                if (kind === "removed") {
                    const restore = document.createElement("button");
                    restore.className = "b3-button b3-button--text";
                    restore.textContent = "从回收站找回";
                    restore.addEventListener("click", async () => {
                        const id = trashByOrigin.get(path);
                        if (!id) {
                            showMessage("回收站里没有这个文件的记录，无法自动找回", 4000, "info");
                            return;
                        }
                        restore.disabled = true;
                        try {
                            const r = await restoreFromTrash(id);
                            notifyFilesChanged();
                            showMessage(`已恢复：${r.origin}`, 3000, "info");
                            void renderDiff(snap);
                        } catch (e) {
                            restore.disabled = false;
                            showMessage(`恢复失败：${(e as Error)?.message || e}`, 5000, "error");
                        }
                    });
                    row.appendChild(restore);
                } else if (kind === "modified" && /\.(md|markdown)$/i.test(path)) {
                    const history = document.createElement("button");
                    history.className = "b3-button b3-button--text";
                    history.textContent = "版本历史";
                    history.addEventListener("click", () => {
                        dialog.destroy();
                        showVersionHistory(plugin, path);
                    });
                    row.appendChild(history);
                }

                g.appendChild(row);
            }
            if (paths.length > LIST_LIMIT) {
                const more = document.createElement("div");
                more.className = "syfe-snap__empty";
                more.textContent = `还有 ${paths.length - LIST_LIMIT} 项未展开`;
                g.appendChild(more);
            }
            diffEl.appendChild(g);
        };

        group("新增", diff.added, "added");
        group("删除", diff.removed, "removed");
        group("修改", diff.modified, "modified");
    };

    const renderPairDiff = (a: VaultSnapshot, b: VaultSnapshot) => {
        const diff = diffSnapshots(a, b);
        const total = diff.added.length + diff.removed.length + diff.modified.length;
        const beforeMap = new Map<string, VaultSnapshot["files"][number]>();
        for (const f of a.files || []) beforeMap.set(f[0], f);
        const afterMap = new Map<string, VaultSnapshot["files"][number]>();
        for (const f of b.files || []) afterMap.set(f[0], f);
        bodyEl.innerHTML = `
            <div class="syfe-snap__bar">
                <button class="b3-button b3-button--text" id="syfe-snap-back">← 返回快照列表</button>
                <span class="syfe-snap__status">「${esc(a.name)}」→「${esc(b.name)}」：新增 ${diff.added.length} · 删除 ${diff.removed.length} · 修改 ${diff.modified.length}（B 共 ${diff.scanned} 个文件）</span>
            </div>
            <div class="syfe-snap__diff" id="syfe-snap-diff"></div>`;
        (bodyEl.querySelector("#syfe-snap-back") as HTMLButtonElement).addEventListener("click", () => void renderList());
        const diffEl = bodyEl.querySelector("#syfe-snap-diff") as HTMLElement;
        if (!total) {
            diffEl.innerHTML = `<div class="syfe-snap__empty">两份快照之间没有文件变化。</div>`;
            return;
        }
        const group = (title: string, paths: string[], kind: "added" | "removed" | "modified") => {
            if (!paths.length) return;
            const g = document.createElement("div");
            g.className = "syfe-snap__group";
            g.innerHTML = `<div class="syfe-snap__grouptitle">${esc(title)}<span class="syfe-snap__count">${paths.length}</span></div>`;
            for (const path of paths.slice(0, LIST_LIMIT)) {
                const row = document.createElement("div");
                row.className = "syfe-snap__row";
                row.title = path;
                const name = document.createElement("span");
                name.className = "syfe-snap__rowname";
                name.textContent = basename(path);
                const meta = document.createElement("span");
                meta.className = "syfe-snap__rowmeta";
                const before = beforeMap.get(path);
                const after = afterMap.get(path);
                meta.textContent = kind === "modified" && before && after
                    ? `${formatBytes(before[1])} → ${formatBytes(after[1])}`
                    : path;
                const locate = document.createElement("button");
                locate.className = "b3-button b3-button--text";
                locate.textContent = "定位";
                locate.addEventListener("click", () => {
                    void revealInFileTree(path);
                    dialog.destroy();
                });
                row.append(name, meta, locate);
                if (kind === "modified" && /\.(md|markdown)$/i.test(path)) {
                    const history = document.createElement("button");
                    history.className = "b3-button b3-button--text";
                    history.textContent = "版本历史";
                    history.addEventListener("click", () => {
                        dialog.destroy();
                        showVersionHistory(plugin, path);
                    });
                    row.appendChild(history);
                }
                g.appendChild(row);
            }
            if (paths.length > LIST_LIMIT) {
                const more = document.createElement("div");
                more.className = "syfe-snap__empty";
                more.textContent = `还有 ${paths.length - LIST_LIMIT} 项未展开`;
                g.appendChild(more);
            }
            diffEl.appendChild(g);
        };
        group("新增（A→B）", diff.added, "added");
        group("删除（A→B）", diff.removed, "removed");
        group("修改", diff.modified, "modified");
    };

    void renderList();
}
