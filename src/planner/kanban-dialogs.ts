// 自定义看板管理 / 编辑对话框（Momentum worklife KanbanBoardsListModal / KanbanBoardModal 按功能并入）。
// 列表视图负责新建、编辑、删除与设为默认；编辑视图支持列增删改、上下排序、
// 状态多选映射、自由列（不绑定状态，靠拖放停靠）与自动计时开关。
import {confirm, Dialog, showMessage} from "siyuan";
import {
    addKanbanBoard,
    deleteKanbanBoard,
    getKanbanBoards,
    getKanbanBoard,
    getSettings,
    updateKanbanBoard,
    updatePlannerSettings,
} from "./store";
import {IPlannerPlugin} from "./store";
import {KanbanColumnDef, TaskStatus} from "./types";
import {
    DEFAULT_KANBAN_BOARD_ID,
    KANBAN_DEFAULT_COLUMN_COLORS,
    createDefaultKanbanColumns,
    defaultColumnTitleFor,
} from "./kanban";
import {escapeHTML} from "./ui-common";

const STATUS_OPTIONS: {value: TaskStatus; label: string}[] = [
    {value: "todo", label: "待开始"},
    {value: "doing", label: "进行中"},
    {value: "done", label: "已完成"},
];

function newColumnId(): string {
    return "kcol" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function openKanbanBoardManagerDialog(plugin: IPlannerPlugin, onDone?: () => void): void {
    const dialog = new Dialog({
        title: "管理看板",
        width: "580px",
        content: `<div class="b3-dialog__content"><div class="syfe-pl__formbody">
            <div id="syfe-kb-list" class="syfe-kb__list"></div>
            <div class="syfe-pl__inline"><button class="b3-button b3-button--outline" id="syfe-kb-new">+ 新建看板</button></div>
        </div></div>
        <div class="b3-dialog__action"><button class="b3-button b3-button--cancel" id="syfe-kb-close">关闭</button></div>`,
    });
    const root = dialog.element;
    const listEl = root.querySelector("#syfe-kb-list") as HTMLElement;
    const renderList = () => {
        const defaultId = getSettings().defaultKanbanBoardId || DEFAULT_KANBAN_BOARD_ID;
        const boards = getKanbanBoards();
        const row = (id: string, icon: string, name: string, meta: string, builtIn: boolean) => {
            const isDefault = defaultId === id;
            return `<div class="syfe-kb__row" data-kbid="${escapeHTML(id)}">
                <span class="syfe-kb__icon">${escapeHTML(icon)}</span>
                <b class="syfe-kb__name">${escapeHTML(name)}</b>
                <span class="syfe-pl__small">${escapeHTML(meta)}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline syfe-pl__minibtn${isDefault ? " is-active" : ""}" data-kb-act="default">${isDefault ? "★ 默认" : "☆ 设为默认"}</button>
                ${builtIn
        ? `<span class="syfe-kb__builtin">内置</span>`
        : `<button class="b3-button b3-button--outline syfe-pl__minibtn" data-kb-act="edit">编辑</button>
                   <button class="b3-button b3-button--text syfe-pl__minibtn syfe-pl__danger" data-kb-act="del">删除</button>`}
            </div>`;
        };
        listEl.innerHTML = row(DEFAULT_KANBAN_BOARD_ID, "🗂", "默认看板", "3 列 · 状态看板", true)
            + boards.map(b => row(
                b.id,
                b.icon || "🗂",
                b.name,
                `${b.columns.length} 列${b.columns.some(c => c.statuses.length === 0) ? " · 含自由列" : ""}`,
                false,
            )).join("");
    };
    renderList();

    root.querySelector("#syfe-kb-close")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-kb-new")?.addEventListener("click", () => {
        openKanbanBoardDialog(plugin, null, () => {
            renderList();
            onDone?.();
        });
    });
    listEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-kb-act]") as HTMLElement | null;
        const rowEl = (ev.target as HTMLElement).closest("[data-kbid]") as HTMLElement | null;
        if (!btn || !rowEl) return;
        const id = rowEl.dataset.kbid || "";
        const act = btn.dataset.kbAct;
        if (act === "default") {
            updatePlannerSettings(plugin, {defaultKanbanBoardId: id});
            renderList();
            onDone?.();
        } else if (act === "edit") {
            const board = getKanbanBoard(id);
            if (!board) return;
            openKanbanBoardDialog(plugin, board.id, () => {
                renderList();
                onDone?.();
            });
        } else if (act === "del") {
            const board = getKanbanBoard(id);
            if (!board) return;
            confirm("删除看板", `确定删除看板“${board.name}”？停放在其自由列的任务会回到状态列。`, () => {
                deleteKanbanBoard(plugin, id);
                renderList();
                onDone?.();
            });
        }
    });
}

export function openKanbanBoardDialog(plugin: IPlannerPlugin, boardId: string | null, onDone?: (boardId?: string) => void): void {
    const existing = boardId ? getKanbanBoard(boardId) : undefined;
    const draft = {
        boardId: existing?.id || null,
        name: existing?.name || "",
        icon: existing?.icon || "🗂",
        columns: (existing?.columns?.length ? existing.columns : createDefaultKanbanColumns()).map(c => ({
            ...c,
            statuses: [...c.statuses],
        })) as KanbanColumnDef[],
    };

    const dialog = new Dialog({
        title: existing ? "编辑看板" : "新建看板",
        width: "680px",
        content: `<div class="b3-dialog__content"><div class="syfe-pl__formbody">
            <div class="syfe-kb__meta">
                <input class="b3-text-field syfe-kb__iconinput" id="syfe-kb-icon" maxlength="4" value="${escapeHTML(draft.icon)}" title="看板图标">
                <input class="b3-text-field fn__flex-1" id="syfe-kb-name" placeholder="看板名称，如：项目推进 / 内容日历" value="${escapeHTML(draft.name)}">
            </div>
            <div class="syfe-pl__formhint">列可以映射一个或多个任务状态；不选状态的列为「自由列」，任务拖进去后停放在该列且状态不变（拖回状态列即恢复归属）。</div>
            <div id="syfe-kb-cols" class="syfe-kb__cols"></div>
            <div class="syfe-pl__inline"><button class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-kb-addcol" type="button">+ 添加列</button></div>
        </div></div>
        <div class="b3-dialog__action">
            ${existing ? `<button class="b3-button b3-button--outline syfe-pl__danger" id="syfe-kb-delboard">删除看板</button>` : ""}
            <button class="b3-button b3-button--cancel" id="syfe-kb-cancel">取消</button>
            <button class="b3-button b3-button--text" id="syfe-kb-save">保存</button>
        </div>`,
    });
    const root = dialog.element;
    const colsEl = root.querySelector("#syfe-kb-cols") as HTMLElement;
    const nameInput = root.querySelector("#syfe-kb-name") as HTMLInputElement;
    const iconInput = root.querySelector("#syfe-kb-icon") as HTMLInputElement;

    const renderColumns = () => {
        colsEl.innerHTML = draft.columns.map((c, idx) => {
            const statuses = c.statuses || [];
            const isFree = statuses.length === 0;
            const activeColor = c.color || KANBAN_DEFAULT_COLUMN_COLORS[idx % KANBAN_DEFAULT_COLUMN_COLORS.length];
            return `<div class="syfe-kb__colrow" data-cid="${escapeHTML(c.id)}">
                <div class="syfe-kb__colhead">
                    <input class="b3-text-field syfe-kb__colicon" data-field="icon" maxlength="4" value="${escapeHTML(c.icon || "📋")}" title="列图标">
                    <input class="b3-text-field fn__flex-1" data-field="title" placeholder="${escapeHTML(defaultColumnTitleFor(statuses))}" value="${escapeHTML(c.title || "")}">
                    <button class="b3-button b3-button--outline syfe-pl__minibtn" data-col-act="up" title="上移"${idx === 0 ? " disabled" : ""}>↑</button>
                    <button class="b3-button b3-button--outline syfe-pl__minibtn" data-col-act="down" title="下移"${idx === draft.columns.length - 1 ? " disabled" : ""}>↓</button>
                    <button class="b3-button b3-button--outline syfe-pl__minibtn syfe-pl__danger" data-col-act="del" title="删除列"${draft.columns.length <= 1 ? " disabled" : ""}>✕</button>
                </div>
                <div class="syfe-kb__colbody">
                    <span class="syfe-pl__small">映射状态</span>
                    <button type="button" class="syfe-kb__chip${isFree ? " is-active" : ""}" data-col-chip="none">自由列</button>
                    ${STATUS_OPTIONS.map(st => `<button type="button" class="syfe-kb__chip${statuses.includes(st.value) ? " is-active" : ""}" data-col-chip="${st.value}">${st.label}</button>`).join("")}
                    <span class="syfe-kb__colors">${KANBAN_DEFAULT_COLUMN_COLORS.map(col => `<span class="syfe-kb__color${col === activeColor ? " is-active" : ""}" data-col-color="${escapeHTML(col)}" style="background:${escapeHTML(col)}" title="列颜色"></span>`).join("")}</span>
                </div>
                ${statuses.includes("doing") ? `<label class="syfe-kb__timer"><input type="checkbox" data-field="autoStartTimer"${c.autoStartTimer !== false ? " checked" : ""}> 拖入本列自动开始计时</label>` : ""}
                ${isFree ? `<div class="syfe-pl__formhint">自由列：拖入的任务停放在此列，保持原任务状态</div>` : ""}
            </div>`;
        }).join("");
    };
    const syncFromDom = () => {
        draft.name = nameInput.value;
        draft.icon = iconInput.value.trim() || "🗂";
        colsEl.querySelectorAll(".syfe-kb__colrow").forEach((rowEl) => {
            const cid = (rowEl as HTMLElement).dataset.cid;
            const col = draft.columns.find(c => c.id === cid);
            if (!col) return;
            const iconEl = rowEl.querySelector('[data-field="icon"]') as HTMLInputElement | null;
            const titleEl = rowEl.querySelector('[data-field="title"]') as HTMLInputElement | null;
            const timerEl = rowEl.querySelector('[data-field="autoStartTimer"]') as HTMLInputElement | null;
            if (iconEl) col.icon = iconEl.value.trim() || "📋";
            if (titleEl) col.title = titleEl.value;
            if (timerEl) col.autoStartTimer = timerEl.checked;
        });
    };

    renderColumns();

    colsEl.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const rowEl = target.closest("[data-cid]") as HTMLElement | null;
        if (!rowEl) return;
        const cid = rowEl.dataset.cid!;
        const idx = draft.columns.findIndex(c => c.id === cid);
        if (idx < 0) return;
        const col = draft.columns[idx];
        if (target.dataset.colColor) {
            syncFromDom();
            col.color = target.dataset.colColor;
            renderColumns();
            return;
        }
        const chip = target.dataset.colChip;
        if (chip !== undefined) {
            syncFromDom();
            if (chip === "none") {
                col.statuses = [];
            } else {
                const st = chip as TaskStatus;
                col.statuses = col.statuses.includes(st)
                    ? col.statuses.filter(s => s !== st)
                    : [...col.statuses, st];
            }
            renderColumns();
            return;
        }
        const act = target.dataset.colAct;
        if (!act) return;
        syncFromDom();
        if (act === "del") {
            if (draft.columns.length <= 1) return;
            draft.columns.splice(idx, 1);
        } else if (act === "up" && idx > 0) {
            [draft.columns[idx - 1], draft.columns[idx]] = [draft.columns[idx], draft.columns[idx - 1]];
        } else if (act === "down" && idx < draft.columns.length - 1) {
            [draft.columns[idx + 1], draft.columns[idx]] = [draft.columns[idx], draft.columns[idx + 1]];
        }
        renderColumns();
    });

    root.querySelector("#syfe-kb-addcol")?.addEventListener("click", () => {
        syncFromDom();
        draft.columns.push({
            id: newColumnId(),
            title: "",
            icon: "📋",
            color: KANBAN_DEFAULT_COLUMN_COLORS[draft.columns.length % KANBAN_DEFAULT_COLUMN_COLORS.length],
            statuses: [],
            autoStartTimer: true,
        });
        renderColumns();
    });
    root.querySelector("#syfe-kb-cancel")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-kb-delboard")?.addEventListener("click", () => {
        if (!draft.boardId) return;
        confirm("删除看板", `确定删除看板“${draft.name || existing?.name || ""}”？停放在其自由列的任务会回到状态列。`, () => {
            deleteKanbanBoard(plugin, draft.boardId!);
            dialog.destroy();
            showMessage("看板已删除", 1600, "info");
            onDone?.();
        });
    });
    root.querySelector("#syfe-kb-save")?.addEventListener("click", () => {
        syncFromDom();
        const name = draft.name.trim() || "自定义看板";
        const columns = draft.columns.map((c, idx) => ({
            id: c.id || newColumnId(),
            title: (c.title || "").trim() || defaultColumnTitleFor(c.statuses),
            icon: c.icon || "📋",
            color: c.color || KANBAN_DEFAULT_COLUMN_COLORS[idx % KANBAN_DEFAULT_COLUMN_COLORS.length],
            statuses: c.statuses,
            autoStartTimer: c.autoStartTimer !== false,
        }));
        if (!columns.length) {
            showMessage("看板至少需要一列", 1800, "error");
            return;
        }
        let savedId = draft.boardId;
        if (draft.boardId) {
            updateKanbanBoard(plugin, draft.boardId, {name, icon: draft.icon, columns});
            showMessage(`看板「${name}」已更新`, 1600, "info");
        } else {
            const created = addKanbanBoard(plugin, {name, icon: draft.icon, columns});
            savedId = created.id;
            showMessage(`看板「${name}」已创建`, 1600, "info");
        }
        dialog.destroy();
        onDone?.(savedId || undefined);
    });
    nameInput?.focus();
}