// 自定义任务看板纯函数（Momentum worklife KanbanBoard / KanbanBoardModal 按功能并入）。
// 内置看板不落盘；自定义看板的列可以映射一个或多个任务状态，
// statuses 为空的列是「自由列」，任务通过 Task.kanbanColumnId 停放在其中，不再参与状态列的归属。
import {KanbanBoard, KanbanColumnDef, Task, TaskStatus} from "./types";

export const DEFAULT_KANBAN_BOARD_ID = "default";

export const KANBAN_DEFAULT_COLUMN_COLORS = [
    "rgba(110, 130, 160, 0.8)",
    "rgba(180, 145, 85, 0.85)",
    "rgba(85, 160, 130, 0.8)",
    "rgba(180, 90, 90, 0.85)",
    "rgba(102, 126, 234, 0.85)",
];

export function createDefaultKanbanColumns(): KanbanColumnDef[] {
    return [
        {id: "todo", title: "待开始", icon: "🟢", color: "rgba(110, 130, 160, 0.8)", statuses: ["todo"], autoStartTimer: true},
        {id: "doing", title: "进行中", icon: "🔥", color: "rgba(180, 145, 85, 0.85)", statuses: ["doing"], autoStartTimer: true},
        {id: "done", title: "已完成", icon: "✅", color: "rgba(85, 160, 130, 0.8)", statuses: ["done"], autoStartTimer: true},
    ];
}

export interface KanbanBoardView {
    id: string;
    name: string;
    icon: string;
    columns: KanbanColumnDef[];
    custom: boolean;
}

export function getDefaultKanbanBoardView(): KanbanBoardView {
    return {
        id: DEFAULT_KANBAN_BOARD_ID,
        name: "默认看板",
        icon: "🗂",
        columns: createDefaultKanbanColumns(),
        custom: false,
    };
}

export function kanbanBoardToView(board: KanbanBoard): KanbanBoardView {
    return {
        id: board.id,
        name: board.name || "自定义看板",
        icon: board.icon || "🗂",
        columns: board.columns.length ? board.columns : createDefaultKanbanColumns(),
        custom: true,
    };
}

export function kanbanColumnLabel(col: KanbanColumnDef): string {
    if (col.title) return col.title;
    if (col.statuses.length) {
        const map: Record<TaskStatus, string> = {todo: "待开始", doing: "进行中", done: "已完成"};
        return col.statuses.map(s => map[s] || s).join(" / ");
    }
    return "自由列";
}

export function kanbanColumnIsFree(col: KanbanColumnDef): boolean {
    return !col.statuses || col.statuses.length === 0;
}

/**
 * 任务是否落在该列：
 *  - 自由列：只看 task.kanbanColumnId；
 *  - 状态列：只认未停放到自由列的任务，且状态在列映射里。
 */
export function taskMatchesKanbanColumn(task: Task, col: KanbanColumnDef): boolean {
    if (kanbanColumnIsFree(col)) return task.kanbanColumnId === col.id;
    if (task.kanbanColumnId) return false;
    return (col.statuses || []).includes(task.status);
}

export interface KanbanDropPlan {
    /** null 表示自由列停放（状态保持不变） */
    status: TaskStatus | null;
    kanbanColumnId: string | null;
    autoStartTimer: boolean;
    changed: boolean;
}

export function resolveKanbanDrop(task: Task, col: KanbanColumnDef): KanbanDropPlan {
    if (kanbanColumnIsFree(col)) {
        return {
            status: null,
            kanbanColumnId: col.id,
            autoStartTimer: false,
            changed: task.kanbanColumnId !== col.id,
        };
    }
    const statuses = col.statuses || [];
    if (!statuses.length) {
        return {status: null, kanbanColumnId: null, autoStartTimer: false, changed: false};
    }
    const target = statuses.includes(task.status) ? task.status : statuses[0];
    return {
        status: target,
        kanbanColumnId: null,
        autoStartTimer: target === "doing" && col.autoStartTimer !== false,
        changed: target !== task.status || !!task.kanbanColumnId,
    };
}

/** 当前看板所有列都没归入的任务（被筛选后的行） */
export function unassignedKanbanTasks(rows: Task[], columns: KanbanColumnDef[]): Task[] {
    return rows.filter(t => !columns.some(c => taskMatchesKanbanColumn(t, c)));
}

export function kanbanBoardTaskCounts(rows: Task[], columns: KanbanColumnDef[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const c of columns) out[c.id] = rows.filter(t => taskMatchesKanbanColumn(t, c)).length;
    return out;
}

export function defaultColumnTitleFor(statuses: TaskStatus[]): string {
    if (!statuses.length) return "自由列";
    const names = statuses.map(s => s === "todo" ? "待开始" : s === "doing" ? "进行中" : "已完成");
    return names.join(" / ");
}