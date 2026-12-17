// Kanban 看板编辑对话框：把带 kanban-plugin frontmatter 的 Markdown 笔记按泳道/卡片展示，
// 支持新建/编辑/删除卡片、跨泳道拖拽、勾选完成、新增/重命名/删除泳道、归档已完成、写回文件。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {dirname, normalizePath} from "../utils/path";
import {getVisibleMarkdownContent, replaceVisibleMarkdown} from "../tabs/markdown-tab";
import {promptDialog} from "./file-tree";
import {
    archiveDoneKanbanCards,
    countKanbanCards,
    ensureKanbanBoard,
    insertKanbanCard,
    serializeKanbanBoard,
    type KanbanBoard,
    type KanbanCard,
    type KanbanCardItem,
    type KanbanLane,
    type KanbanListItem,
} from "../utils/kanban-board";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

const DEFAULT_LANES = ["待办", "进行中", "已完成"];
const COMPLETE_RE = /^\s*\*\*complete\*\*\s*$/i;

export async function openKanbanBoardDialog(plugin: any, initialPath?: string): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? normalizePath(visible.path) : "";
    let path = normalizePath(initialPath || visiblePath || "");
    if (!path) {
        showMessage("请先打开一个 Markdown 笔记，再以看板方式打开", 3200, "info");
        return;
    }

    let board: KanbanBoard = ensureKanbanBoard("");
    let dirty = false;
    let loadError = "";
    const cardKeys = new WeakMap<KanbanCard, string>();
    let keySeq = 0;
    const keyOf = (card: KanbanCard): string => {
        let key = cardKeys.get(card);
        if (!key) {
            key = `c${++keySeq}`;
            cardKeys.set(card, key);
        }
        return key;
    };

    const dialog = new Dialog({
        title: "Kanban 看板",
        width: "960px",
        height: "720px",
        content: `<div class="b3-dialog__content syfe-kanban">
            <div class="syfe-kanban__bar">
                <input class="b3-text-field syfe-kanban__path" data-role="path" value="${esc(path)}" placeholder="/data/看板.md" />
                <button class="b3-button b3-button--outline" data-kanban-act="load">读取</button>
                <button class="b3-button b3-button--outline" data-kanban-act="add-lane">+ 分组</button>
                <button class="b3-button b3-button--outline" data-kanban-act="archive">归档已完成</button>
                <button class="b3-button" data-kanban-act="save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-kanban-close">关闭</button>
            </div>
            <div class="syfe-kanban__status" data-role="status"></div>
            <div class="syfe-kanban__lanewrap" data-role="lanes"></div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const pathEl = q<HTMLInputElement>('[data-role="path"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const lanesEl = q<HTMLElement>('[data-role="lanes"]');

    const setStatus = (msg: string) => {
        statusEl.textContent = msg;
    };
    const stats = (): string => {
        const done = countKanbanCards(board, true);
        const total = countKanbanCards(board);
        const flag = board.hasKanbanFrontmatter ? "" : " · 保存时将写入 kanban-plugin: board";
        return `${board.lanes.length} 个分组 · ${total} 张卡片（已完成 ${done}）${dirty ? " · 未保存" : ""}${flag}`;
    };
    const markDirty = () => {
        dirty = true;
        setStatus(stats());
    };

    const load = async (nextPath?: string) => {
        const p = normalizePath(String(nextPath ?? pathEl.value).trim());
        if (!p) {
            showMessage("请填写看板文件路径", 2400, "info");
            return;
        }
        path = p;
        pathEl.value = p;
        loadError = "";
        const vis = getVisibleMarkdownContent(plugin);
        try {
            let text = "";
            if (vis && normalizePath(vis.path) === p) {
                text = vis.text || "";
            } else {
                try {
                    text = await readTextFile(p);
                } catch {
                    text = "";
                }
            }
            board = ensureKanbanBoard(text);
            if (!board.lanes.length) {
                board.lanes = DEFAULT_LANES.map(title => ({title, items: []}));
            }
            dirty = false;
            keySeq = 0;
            setStatus(text.trim() ? stats() : `文件为空或不存在，将新建看板：${p}`);
        } catch (e) {
            loadError = (e as Error)?.message || String(e);
            setStatus(`读取失败：${loadError}`);
            showMessage(`读取看板失败：${loadError}`, 4200, "error");
            return;
        }
        renderBoard();
    };

    const locateCard = (key: string): {laneIndex: number; itemIndex: number; item: KanbanCardItem} | null => {
        for (let li = 0; li < board.lanes.length; li++) {
            const items = board.lanes[li].items;
            for (let ii = 0; ii < items.length; ii++) {
                const item = items[ii];
                if (item.kind === "card" && keyOf(item.card) === key) return {laneIndex: li, itemIndex: ii, item};
            }
        }
        return null;
    };

    const findLane = (el: HTMLElement | null): HTMLElement | null => {
        return (el?.closest(".syfe-kanban__lane") as HTMLElement | null) || null;
    };

    const renderBoard = () => {
        if (!board.lanes.length) {
            lanesEl.innerHTML = `<div class="syfe-kanban__empty">还没有分组，点上方「+ 分组」添加一个泳道。</div>`;
            setStatus(stats());
            return;
        }
        lanesEl.innerHTML = board.lanes.map((lane, li) => {
            const cards = lane.items.filter(it => it.kind === "card") as KanbanCardItem[];
            const done = cards.filter(c => c.card.done).length;
            const itemsHtml = lane.items.map((item, ii) => {
                if (item.kind === "raw") {
                    const complete = COMPLETE_RE.test(item.text);
                    return `<div class="syfe-kanban__raw${complete ? " is-complete" : ""}" data-item-index="${ii}">${complete ? "已完成" : esc(item.text)}</div>`;
                }
                const card = item.card;
                const key = keyOf(card);
                const sub = card.sublines?.length
                    ? `<div class="syfe-kanban__sublines">${card.sublines.map(s => `<div>${esc(s.trim())}</div>`).join("")}</div>`
                    : "";
                return `<div class="syfe-kanban__card${card.done ? " is-done" : ""}" draggable="true" data-card-key="${esc(key)}" data-item-index="${ii}">
                    <input type="checkbox" class="syfe-kanban__check" data-kanban-act="toggle-card" ${card.done ? "checked" : ""} title="完成/取消完成" />
                    <div class="syfe-kanban__cardbody">
                        <div class="syfe-kanban__cardtext" data-kanban-act="edit-card" title="双击编辑卡片">${esc(card.text)}</div>
                        ${sub}
                    </div>
                    <button class="b3-button b3-button--text syfe-kanban__del" data-kanban-act="del-card" title="删除卡片">×</button>
                </div>`;
            }).join("");
            return `<div class="syfe-kanban__lane" data-lane-index="${li}">
                <div class="syfe-kanban__lanehead">
                    <input class="syfe-kanban__lanetitle" data-kanban-act="lane-title" value="${esc(lane.title)}" title="修改分组名" />
                    <span class="syfe-kanban__lanecount">${done}/${cards.length}</span>
                    <button class="b3-button b3-button--text syfe-kanban__del" data-kanban-act="del-lane" title="删除分组">×</button>
                </div>
                <div class="syfe-kanban__cards">${itemsHtml || `<div class="syfe-kanban__empty">暂无卡片</div>`}</div>
                <div class="syfe-kanban__add">
                    <input class="b3-text-field syfe-kanban__addinput" data-kanban-act="add-input" placeholder="添加卡片，回车确认" />
                    <button class="b3-button b3-button--text" data-kanban-act="add-card">+</button>
                </div>
            </div>`;
        }).join("");
        setStatus(stats());
    };

    const addCard = (laneIndex: number, laneEl: HTMLElement | null) => {
        const input = laneEl?.querySelector(".syfe-kanban__addinput") as HTMLInputElement | null;
        const text = input?.value.trim() || "";
        if (!text) return;
        if (!insertKanbanCard(board, laneIndex, text)) return;
        dirty = true;
        renderBoard();
        const nextInput = lanesEl.querySelector(`.syfe-kanban__lane[data-lane-index="${laneIndex}"] .syfe-kanban__addinput`) as HTMLInputElement | null;
        nextInput?.focus();
    };

    lanesEl.addEventListener("click", async (ev) => {
        const target = ev.target as HTMLElement;
        const actEl = target.closest("[data-kanban-act]") as HTMLElement | null;
        if (!actEl) return;
        const act = actEl.dataset.kanbanAct;
        const laneEl = findLane(actEl);
        const laneIndex = Number(laneEl?.dataset.laneIndex ?? -1);
        if (act === "add-card" && laneIndex >= 0) {
            ev.preventDefault();
            addCard(laneIndex, laneEl);
        } else if (act === "edit-card") {
            const key = (actEl.closest("[data-card-key]") as HTMLElement | null)?.dataset.cardKey || "";
            const loc = locateCard(key);
            if (!loc) return;
            const next = await promptDialog("编辑卡片", loc.item.card.text);
            if (next === null) return;
            const clean = next.trim();
            if (!clean) return;
            loc.item.card.text = clean;
            dirty = true;
            renderBoard();
        } else if (act === "del-card") {
            ev.stopPropagation();
            const key = (actEl.closest("[data-card-key]") as HTMLElement | null)?.dataset.cardKey || "";
            const loc = locateCard(key);
            if (!loc) return;
            if (!window.confirm(`删除卡片「${loc.item.card.text}」？`)) return;
            board.lanes[loc.laneIndex].items.splice(loc.itemIndex, 1);
            dirty = true;
            renderBoard();
        } else if (act === "del-lane" && laneIndex >= 0) {
            ev.stopPropagation();
            const lane = board.lanes[laneIndex];
            const count = countKanbanCards({...board, lanes: [lane]});
            if (count > 0 && !window.confirm(`分组「${lane.title}」里还有 ${count} 张卡片，确定删除该分组及卡片？`)) return;
            board.lanes.splice(laneIndex, 1);
            dirty = true;
            renderBoard();
        }
    });

    lanesEl.addEventListener("keydown", (ev) => {
        const target = ev.target as HTMLElement;
        if (target.classList.contains("syfe-kanban__addinput") && ev.key === "Enter") {
            ev.preventDefault();
            const laneEl = findLane(target);
            addCard(Number(laneEl?.dataset.laneIndex ?? -1), laneEl);
        }
    });

    lanesEl.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement;
        const act = target.dataset.kanbanAct;
        if (act === "toggle-card") {
            const cardEl = target.closest("[data-card-key]") as HTMLElement | null;
            const key = cardEl?.dataset.cardKey || "";
            const loc = locateCard(key);
            if (!loc) return;
            loc.item.card.done = target.checked;
            dirty = true;
            renderBoard();
        } else if (act === "lane-title") {
            const laneEl = findLane(target);
            const laneIndex = Number(laneEl?.dataset.laneIndex ?? -1);
            if (laneIndex < 0) return;
            const next = target.value.trim();
            if (!next) {
                target.value = board.lanes[laneIndex].title;
                return;
            }
            board.lanes[laneIndex].title = next;
            markDirty();
        }
    });

    // 拖拽：把卡片移动到另一泳道/指定卡片之前
    let dragKey = "";
    lanesEl.addEventListener("dragstart", (ev) => {
        const cardEl = (ev.target as HTMLElement).closest("[data-card-key]") as HTMLElement | null;
        if (!cardEl) return;
        dragKey = cardEl.dataset.cardKey || "";
        cardEl.classList.add("is-dragging");
        ev.dataTransfer?.setData("text/plain", dragKey);
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
    });
    lanesEl.addEventListener("dragend", () => {
        dragKey = "";
        lanesEl.querySelectorAll(".is-dragging,.is-drop-target,.is-drag-over").forEach(el => el.classList.remove("is-dragging", "is-drop-target", "is-drag-over"));
    });
    lanesEl.addEventListener("dragover", (ev) => {
        const laneEl = findLane(ev.target as HTMLElement);
        if (!laneEl) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        lanesEl.querySelectorAll(".is-drag-over").forEach(el => { if (el !== laneEl) el.classList.remove("is-drag-over"); });
        laneEl.classList.add("is-drag-over");
        const cardEl = (ev.target as HTMLElement).closest("[data-card-key]") as HTMLElement | null;
        lanesEl.querySelectorAll(".is-drop-target").forEach(el => { if (el !== cardEl) el.classList.remove("is-drop-target"); });
        cardEl?.classList.add("is-drop-target");
    });
    lanesEl.addEventListener("drop", (ev) => {
        const laneEl = findLane(ev.target as HTMLElement);
        if (!laneEl) return;
        ev.preventDefault();
        const key = dragKey || ev.dataTransfer?.getData("text/plain") || "";
        const src = locateCard(key);
        const targetLaneIndex = Number(laneEl.dataset.laneIndex ?? -1);
        if (!src || targetLaneIndex < 0) return;
        const targetCardEl = (ev.target as HTMLElement).closest("[data-card-key]") as HTMLElement | null;
        let targetItemIndex: number | undefined;
        if (targetCardEl) {
            const targetKey = targetCardEl.dataset.cardKey || "";
            const dst = locateCard(targetKey);
            if (dst && dst.laneIndex === targetLaneIndex) {
                if (dst.item === src.item) return;
                targetItemIndex = dst.itemIndex;
            }
        }
        board.lanes[src.laneIndex].items.splice(src.itemIndex, 1);
        if (targetItemIndex !== undefined && src.laneIndex === targetLaneIndex && src.itemIndex < targetItemIndex) {
            targetItemIndex -= 1;
        }
        const targetLane = board.lanes[targetLaneIndex];
        if (targetItemIndex === undefined) {
            for (let i = 0; i < targetLane.items.length; i++) {
                const it = targetLane.items[i];
                if (it.kind === "raw" && COMPLETE_RE.test(it.text)) {
                    targetItemIndex = i;
                    break;
                }
            }
            if (targetItemIndex === undefined) targetItemIndex = targetLane.items.length;
        }
        targetLane.items.splice(Math.max(0, Math.min(targetLane.items.length, targetItemIndex)), 0, src.item);
        dirty = true;
        renderBoard();
    });

    const save = async () => {
        const p = normalizePath(pathEl.value.trim() || path);
        if (!p) {
            showMessage("请填写看板文件路径", 2400, "info");
            return;
        }
        path = p;
        const text = serializeKanbanBoard(board);
        try {
            const dir = dirname(p);
            if (dir && dir !== "/" && p.startsWith("/data/")) {
                try { await mkdir(dir); } catch { /* 已存在 */ }
            }
            await writeFile(p, text);
            const vis = getVisibleMarkdownContent(plugin);
            let synced = false;
            if (vis && normalizePath(vis.path) === p) synced = replaceVisibleMarkdown(plugin, text);
            dirty = false;
            board.hasKanbanFrontmatter = true;
            setStatus(`已保存 · ${stats()}${vis && normalizePath(vis.path) === p && !synced ? "（当前页签未同步，可重开页签查看）" : ""}`);
            showMessage(synced ? "看板已保存并同步当前页签" : "看板已保存", 2600, "info");
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            setStatus(`保存失败：${msg}`);
            showMessage(`保存看板失败：${msg}`, 4200, "error");
        }
    };

    root.querySelector(".syfe-kanban__bar")?.addEventListener("click", async (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-kanban-act]") as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.kanbanAct;
        if (act === "save") {
            ev.preventDefault();
            await save();
        } else if (act === "load") {
            ev.preventDefault();
            await load();
        } else if (act === "add-lane") {
            ev.preventDefault();
            const name = await promptDialog("新增分组", "新分组");
            if (!name) return;
            const clean = name.trim();
            if (!clean) return;
            board.lanes.push({title: clean, items: []});
            dirty = true;
            renderBoard();
            const inputs = lanesEl.querySelectorAll<HTMLInputElement>(".syfe-kanban__lanetitle");
            inputs[inputs.length - 1]?.focus();
        } else if (act === "archive") {
            ev.preventDefault();
            const moved = archiveDoneKanbanCards(board);
            if (!moved) {
                showMessage("没有已完成卡片可归档", 2200, "info");
                return;
            }
            dirty = true;
            renderBoard();
            showMessage(`已归档 ${moved} 张已完成卡片`, 2400, "info");
        }
    });
    root.querySelector("#syfe-kanban-close")?.addEventListener("click", () => dialog.destroy());
    root.addEventListener("keydown", (ev: KeyboardEvent) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
            ev.preventDefault();
            ev.stopPropagation();
            void save();
        }
    });

    await load(path);
}