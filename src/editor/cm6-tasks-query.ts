// CM6 tasks 围栏块：按功能并入 Obsidian Tasks 查询块（非上游完整查询引擎，覆盖常用过滤/排序/分组/表格/预设）。
import {StateField, type EditorState, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {Dialog, showMessage} from "siyuan";
import {addDays, todayKey} from "../planner/dates";
import {
    DEFAULT_MD_TASK_SETTINGS,
    mdTaskRecurrenceFollowup,
    toggleMdTaskComplete,
    updateMdTaskLineEx,
    type MdTask,
    type MdTaskSettings,
} from "../planner/md-tasks";
import {editMdTaskTitle, invalidateTasksQueryScanCache, postponeMdTaskLine, runTasksQuery, statusLabel, taskFieldValue, type TasksQueryGroup, type TasksQueryResult} from "../utils/tasks-query";
import {basename} from "../utils/path";

const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*tasks?\s*$/i;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;

interface TasksBlock {
    from: number;
    to: number;
    source: string;
}

function scanTasksBlocks(state: EditorState): TasksBlock[] {
    const out: TasksBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.exec(doc.line(n).text);
        if (!open) continue;
        const marker = open[1][0];
        const start = n;
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            const close = CLOSE_FENCE.exec(text);
            if (close && close[1][0] === marker) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;
        out.push({from: doc.line(start).from, to: doc.line(end).to, source: lines.join("\n")});
        n = end;
    }
    return out;
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

function normPathKey(p: string): string {
    const s = String(p || "").replace(/\\/g, "/");
    return s.startsWith("/") ? s : "/" + s.replace(/^\.?\/*/, "");
}

function shortDate(d: string | undefined, today: string): string {
    if (!d) return "";
    if (d === today) return "今天";
    if (d === addDays(today, 1)) return "明天";
    if (d === addDays(today, -1)) return "昨天";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    return m ? `${Number(m[2])}/${Number(m[3])}` : d;
}

function statusIcon(t: MdTask): string {
    if (t.status === "done") return "✓";
    if (t.status === "cancelled") return "×";
    if (t.status === "doing") return "◐";
    const ch = String(t.statusChar || "").trim();
    return ch && ch.toLowerCase() !== "x" ? ch : "";
}

function statusClass(t: MdTask): string {
    return `is-${t.status}`;
}

function taskBadges(t: MdTask, today: string, result: TasksQueryResult, byId: Map<string, MdTask>): string {
    const out: string[] = [];
    if (t.status !== "todo" || (t.statusChar && t.statusChar !== " ")) {
        out.push(`<span class="syfe-tq-badge syfe-tq-status ${statusClass(t)}">${esc(t.statusName || statusLabel(t.status))}</span>`);
    }
    if (t.due && !result.hiddenDates.includes("due")) {
        const overdue = t.status !== "done" && t.status !== "cancelled" && t.due < today;
        out.push(`<span class="syfe-tq-badge syfe-tq-due${overdue ? " is-overdue" : ""}" title="📅 ${escAttr(t.due)}">📅 ${esc(shortDate(t.due, today))}</span>`);
    }
    if (t.scheduled && !result.hiddenDates.includes("scheduled")) {
        out.push(`<span class="syfe-tq-badge" title="⏳ ${escAttr(t.scheduled)}">⏳ ${esc(shortDate(t.scheduled, today))}</span>`);
    }
    if (t.start && !result.hiddenDates.includes("start")) {
        out.push(`<span class="syfe-tq-badge" title="🛫 ${escAttr(t.start)}">🛫 ${esc(shortDate(t.start, today))}</span>`);
    }
    if (t.priority && !result.hidePriority) {
        const label = t.priority === "highest" ? "🔺" : t.priority === "high" ? "⏫" : t.priority === "medium" ? "🔼" : t.priority === "low" ? "🔽" : "⏬";
        out.push(`<span class="syfe-tq-badge syfe-tq-pri" title="优先级：${escAttr(t.priority)}">${label}</span>`);
    }
    if (!result.shortMode && !result.hideTags && t.tags.length) {
        out.push(t.tags.map(tag => `<span class="syfe-tq-badge syfe-tq-tag">#${esc(tag)}</span>`).join(""));
    }
    if (!result.shortMode && !result.hideId && t.taskId) {
        out.push(`<span class="syfe-tq-badge syfe-tq-id" title="任务 ID">🆔 ${esc(t.taskId)}</span>`);
    }
    if (!result.shortMode && !result.hideRecurrence && t.recurrence) {
        out.push(`<span class="syfe-tq-badge" title="重复：${escAttr(t.recurrence)}">↻</span>`);
    }
    if (!result.shortMode && !result.hideDependsOn && t.dependsOn.length) {
        const blocked = t.dependsOn.filter(id => {
            const dep = byId.get(id);
            return !!dep && dep.status !== "done" && dep.status !== "cancelled";
        });
        out.push(`<span class="syfe-tq-badge${blocked.length ? " is-blocked" : ""}" title="依赖：${escAttr(t.dependsOn.join(", "))}">${blocked.length ? "⛔" : "✓"} ${esc(t.dependsOn.join(","))}</span>`);
    }
    if (!result.hideBacklinks && !result.shortMode) {
        out.push(`<span class="syfe-tq-src">${esc(basename(t.path))}:${t.line}${t.heading ? ` › ${esc(t.heading)}` : ""}</span>`);
    }
    return out.join("");
}

function taskActionsHTML(result: TasksQueryResult): string {
    if (result.hideToolbar) return "";
    const edit = result.hideEditButton
        ? ""
        : `<button type="button" class="syfe-tq-action" data-tq-edit="1" title="编辑任务标题">✎</button>`;
    const postpone = result.hidePostponeButton
        ? ""
        : `<button type="button" class="syfe-tq-action" data-tq-postpone="1" title="推迟一天">⏭</button>`;
    return edit || postpone ? `<span class="syfe-tq-actions" data-tq-actions="1">${edit}${postpone}</span>` : "";
}

function taskRowHTML(t: MdTask, today: string, result: TasksQueryResult, byId: Map<string, MdTask>): string {
    const done = t.status === "done" || t.status === "cancelled";
    const overdue = !!t.due && !done && t.due < today;
    const desc = (t.description || []).filter(Boolean);
    return `<li class="syfe-tq-row syfe-tq-${esc(t.status)}${done ? " is-done" : ""}${overdue ? " is-overdue" : ""}" data-tq-path="${escAttr(t.path)}" data-tq-line="${t.line}">
        <button type="button" class="syfe-tq-check ${statusClass(t)}" data-tq-toggle="1" title="${t.status === "done" || t.status === "cancelled" ? "恢复为待办" : "标记完成"}">${esc(statusIcon(t))}</button>
        <div class="syfe-tq-main">
            <div class="syfe-tq-title${done ? " is-strike" : ""}" data-tq-open="${escAttr(t.path)}" data-tq-open-line="${t.line}">${esc(t.title)}</div>
            ${!result.shortMode && desc.length ? `<div class="syfe-tq-desc">${esc(desc.join(" "))}</div>` : ""}
            <div class="syfe-tq-meta">${taskBadges(t, today, result, byId)}</div>
        </div>
        ${taskActionsHTML(result)}
    </li>`;
}

function tableCellHTML(t: MdTask, column: string, today: string): string {
    const col = column.toLowerCase();
    if (col === "task" || col === "description") return esc(t.title);
    if (col === "due") return esc(t.due || "");
    if (col === "scheduled") return esc(t.scheduled || "");
    if (col === "start") return esc(t.start || "");
    if (col === "created") return esc(t.created || "");
    if (col === "done") return esc(t.done || "");
    if (col === "cancelled") return esc(t.cancelled || "");
    if (col === "priority") return esc(t.priority || "");
    if (col === "status" || col === "status.name") return esc(t.statusName || statusLabel(t.status));
    if (col === "status.symbol") return esc(t.statusChar || " ");
    if (col === "path") return esc(t.path);
    if (col === "folder") return esc(t.path.replace(/\/[^/]*$/, "") || "/");
    if (col === "filename") return esc(basename(t.path));
    if (col === "heading") return esc(t.heading || "");
    if (col === "tags") return esc(t.tags.map(x => `#${x}`).join(" "));
    if (col === "recurrence") return esc(t.recurrence || "");
    if (col === "id") return esc(t.taskId || "");
    if (col === "root") return esc(String(taskFieldValue(t, "root", today) || ""));
    if (col === "backlink") return esc(String(taskFieldValue(t, "backlink", today) || ""));
    if (col === "urgency") return esc(String(Math.round(Number(taskFieldValue(t, "urgency", today)) || 0)));
    return "";
}

function renderListView(tasks: MdTask[], today: string, result: TasksQueryResult, byId: Map<string, MdTask>): string {
    return `<ul class="syfe-tq-list">${tasks.map(t => taskRowHTML(t, today, result, byId)).join("")}</ul>`;
}

function renderTableView(tasks: MdTask[], today: string, result: TasksQueryResult): string {
    const cols = result.columns.length ? result.columns : ["task", "due", "priority", "status", "path"];
    const headers: Record<string, string> = {
        task: "任务", description: "任务", due: "到期", scheduled: "计划", start: "开始",
        created: "创建", done: "完成", cancelled: "取消", priority: "优先级", status: "状态",
        "status.name": "状态", "status.symbol": "符号", path: "路径", folder: "目录",
        filename: "文件", heading: "标题", tags: "标签", recurrence: "重复", id: "ID", urgency: "紧迫度",
        root: "根目录", backlink: "回链",
    };
    const showActions = !result.hideToolbar && (!result.hideEditButton || !result.hidePostponeButton);
    const head = cols.map(c => `<th>${esc(headers[c] || c)}</th>`).join("") + (showActions ? "<th>操作</th>" : "");
    const rows = tasks.map(t => `<tr class="syfe-tq-trow${t.status === "done" ? " is-done" : ""}" data-tq-path="${escAttr(t.path)}" data-tq-line="${t.line}">
        ${cols.map(c => `<td>${tableCellHTML(t, c, today)}</td>`).join("")}${showActions ? `<td>${taskActionsHTML(result)}</td>` : ""}
    </tr>`).join("");
    return `<div class="syfe-tq-tablewrap"><table class="syfe-tq-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderColumnsHTML(groups: TasksQueryGroup[], today: string, result: TasksQueryResult, byId: Map<string, MdTask>): string {
    const cols = groups.map(g => `<section class="syfe-tq-col" data-tq-group="${escAttr(g.label)}">
        <div class="syfe-tq-colhead"><span>${esc(g.label)}</span>${result.hideGroupCount ? "" : `<em>${g.tasks.length}</em>`}</div>
        ${renderListView(g.tasks, today, result, byId)}
    </section>`).join("");
    return `<div class="syfe-tq-cols">${cols}</div>`;
}

function renderBodyHTML(result: TasksQueryResult, today: string): string {
    const parts: string[] = [];
    if (result.errors.length) {
        parts.push(`<div class="syfe-tq-errors">${result.errors.map(e => `<div class="syfe-tq-error">⚠ ${esc(e)}</div>`).join("")}</div>`);
    }
    if (result.explain) {
        parts.push(`<details class="syfe-tq-explain"><summary>查询说明 · ${result.instructions.length} 条指令 · 匹配 ${result.total} 条 / 共扫描 ${result.scanned} 篇</summary>
            <pre>${esc([...result.instructions, `→ 匹配 ${result.total} 条，显示 ${result.tasks.length} 条`].join("\n"))}</pre>
        </details>`);
    }
    const byId = new Map<string, MdTask>();
    for (const t of result.tasks) if (t.taskId) byId.set(t.taskId, t);
    if (!result.tasks.length) {
        parts.push(`<div class="syfe-tq-empty">没有匹配的任务</div>`);
    } else if (result.layout === "columns" && result.groups && result.groups.length) {
        parts.push(renderColumnsHTML(result.groups, today, result, byId));
    } else if (result.layout === "table") {
        parts.push(renderTableView(result.tasks, today, result));
    } else if (result.groups && result.groups.length) {
        parts.push(result.groups.map(g => `<section class="syfe-tq-group">
            <div class="syfe-tq-grouphead"><span>${esc(g.label)}</span>${result.hideGroupCount ? "" : `<em>${g.tasks.length}</em>`}</div>
            ${renderListView(g.tasks, today, result, byId)}
        </section>`).join(""));
    } else {
        parts.push(renderListView(result.tasks, today, result, byId));
    }
    if (!result.hideTaskCount) {
        const shown = result.tasks.length;
        const count = result.total > shown ? `匹配 ${result.total} 条 · 显示 ${shown} 条` : `匹配 ${result.total} 条`;
        parts.push(`<div class="syfe-tq-foot">${esc(count)} · 扫描 ${result.scanned} 篇${result.truncated ? " · 已截断" : ""}${result.limit !== undefined ? ` · limit ${result.limit}` : ""}</div>`);
    }
    return parts.join("");
}

class TasksBlockWidget extends WidgetType {
    lastResult: TasksQueryResult | null = null;

    constructor(
        readonly source: string,
        readonly currentPath: string,
        readonly loadSettings?: () => Promise<MdTaskSettings>,
        readonly onOpen?: (path: string, line?: number) => void,
    ) {
        super();
    }

    eq(other: TasksBlockWidget): boolean {
        return other.source === this.source && other.currentPath === this.currentPath;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-tq-block";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", "Tasks 查询");

        const head = document.createElement("div");
        head.className = "syfe-tq-head";
        const badge = document.createElement("span");
        badge.className = "syfe-tq-badge-label";
        badge.textContent = "Tasks";
        const src = document.createElement("span");
        src.className = "syfe-tq-srcsum";
        src.textContent = this.source.replace(/\s+/g, " ").trim().slice(0, 100) || "（空查询）";
        src.title = this.source.slice(0, 500);
        head.appendChild(badge);
        head.appendChild(src);
        wrap.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-tq-body";
        body.textContent = "正在扫描任务…";
        wrap.appendChild(body);

        wrap.addEventListener("mousedown", e => {
            const target = e.target as HTMLElement;
            if (!target.closest("[data-tq-toggle],[data-tq-open],tr,a,button")) e.preventDefault();
            e.stopPropagation();
        });
        body.addEventListener("click", e => {
            const el = e.target as HTMLElement;
            const editBtn = el.closest("[data-tq-edit]") as HTMLElement | null;
            if (editBtn) {
                e.preventDefault();
                e.stopPropagation();
                const row = editBtn.closest("[data-tq-path]") as HTMLElement | null;
                if (!row) return;
                void this.editTask(row.dataset.tqPath || "", Number(row.dataset.tqLine || 0), view, body);
                return;
            }
            const postponeBtn = el.closest("[data-tq-postpone]") as HTMLElement | null;
            if (postponeBtn) {
                e.preventDefault();
                e.stopPropagation();
                const row = postponeBtn.closest("[data-tq-path]") as HTMLElement | null;
                if (!row) return;
                void this.postponeTask(row.dataset.tqPath || "", Number(row.dataset.tqLine || 0), view, body);
                return;
            }
            const toggle = el.closest("[data-tq-toggle]") as HTMLElement | null;
            if (toggle) {
                e.preventDefault();
                e.stopPropagation();
                const row = toggle.closest("[data-tq-path]") as HTMLElement | null;
                if (!row) return;
                void this.toggleTask(row.dataset.tqPath || "", Number(row.dataset.tqLine || 0), view, body);
                return;
            }
            const open = el.closest("[data-tq-open],tr[data-tq-path]") as HTMLElement | null;
            if (open) {
                e.preventDefault();
                e.stopPropagation();
                const p = open.dataset.tqOpen || open.dataset.tqPath || "";
                const ln = Number(open.dataset.tqOpenLine || open.dataset.tqLine || 0);
                if (p && this.onOpen) this.onOpen(p, ln > 0 ? ln : undefined);
            }
        });

        void this.renderBody(body, view);
        return wrap;
    }

    private async getSettings(): Promise<MdTaskSettings> {
        try {
            if (this.loadSettings) return await this.loadSettings();
        } catch {
            // 回退默认设置
        }
        return {...DEFAULT_MD_TASK_SETTINGS};
    }

    private async renderBody(body: HTMLElement, view: EditorView): Promise<void> {
        try {
            const settings = await this.getSettings();
            const res = await runTasksQuery(this.source, settings, {
                currentPath: this.currentPath,
                currentText: view.state.doc.toString(),
            });
            this.lastResult = res;
            body.innerHTML = renderBodyHTML(res, todayKey());
        } catch (e) {
            body.innerHTML = `<div class="syfe-tq-error">Tasks 查询执行失败：${esc((e as Error)?.message || e)}</div>`;
        }
    }

    private async toggleTask(path: string, line: number, view: EditorView, body: HTMLElement): Promise<void> {
        if (view.state.readOnly) {
            showMessage("阅读模式下请切回编辑模式再勾选任务", 2200, "info");
            return;
        }
        if (!path || line <= 0) return;
        const today = todayKey();
        const res = this.lastResult;
        const task = res?.tasks.find(t => normPathKey(t.path) === normPathKey(path) && t.line === line);
        if (!task) return;
        const complete = task.status !== "done";
        const sameFile = normPathKey(path) === normPathKey(this.currentPath);
        try {
            if (sameFile) {
                if (line > view.state.doc.lines) return;
                const docLine = view.state.doc.line(line);
                if (!/^(\s*)[-*+] \[[^\]]\]\s/.test(docLine.text)) return;
                const raw = docLine.text;
                const next = toggleMdTaskComplete(raw, complete, today);
                if (next === raw) return;
                const spawned = complete ? mdTaskRecurrenceFollowup(raw, today) : null;
                const insert = spawned ? `${next}\n${spawned}` : next;
                view.dispatch({changes: {from: docLine.from, to: docLine.to, insert}});
            } else {
                await updateMdTaskLineEx(path, line, raw => toggleMdTaskComplete(raw, complete, today), {
                    spawnRecurring: complete,
                    completedDate: today,
                });
            }
            invalidateTasksQueryScanCache();
            await this.renderBody(body, view);
        } catch (e) {
            showMessage(`更新任务失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    }

    private async editTask(path: string, line: number, view: EditorView, body: HTMLElement): Promise<void> {
        if (view.state.readOnly) {
            showMessage("阅读模式下请切回编辑模式再编辑任务", 2200, "info");
            return;
        }
        if (!path || line <= 0) return;
        const task = this.lastResult?.tasks.find(t => normPathKey(t.path) === normPathKey(path) && t.line === line);
        if (!task) return;
        const dialog = new Dialog({
            title: "编辑任务标题",
            width: "480px",
            content: `<div class="b3-dialog__content syfe-tq-edit">
                <input class="b3-text-field fn__block syfe-tq-edit__input" value="${escAttr(task.title)}" placeholder="任务标题">
                <div class="syfe-tq-edit__foot">
                    <button class="b3-button b3-button--cancel" type="button" data-act="cancel">取消</button>
                    <button class="b3-button b3-button--text" type="button" data-act="save">保存</button>
                </div>
            </div>`,
        });
        const input = dialog.element.querySelector(".syfe-tq-edit__input") as HTMLInputElement;
        const save = async () => {
            const next = input.value.replace(/\s+/g, " ").trim();
            if (!next) {
                showMessage("任务标题不能为空", 2200, "error");
                input.focus();
                return;
            }
            dialog.destroy();
            await this.commitTaskLine(path, line, view, body, raw => editMdTaskTitle(raw, next));
        };
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => dialog.destroy());
        dialog.element.querySelector('[data-act="save"]')?.addEventListener("click", () => void save());
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                e.preventDefault();
                void save();
            }
        });
        setTimeout(() => {
            try {
                input.focus();
                input.select();
            } catch {
                // ignore
            }
        }, 30);
    }

    private async postponeTask(path: string, line: number, view: EditorView, body: HTMLElement): Promise<void> {
        if (view.state.readOnly) {
            showMessage("阅读模式下请切回编辑模式再推迟任务", 2200, "info");
            return;
        }
        if (!path || line <= 0) return;
        const today = todayKey();
        try {
            await this.commitTaskLine(path, line, view, body, raw => postponeMdTaskLine(raw, today));
            showMessage("已推迟一天", 1500, "info");
        } catch (e) {
            showMessage(`推迟任务失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    }

    private async commitTaskLine(
        path: string,
        line: number,
        view: EditorView,
        body: HTMLElement,
        transform: (raw: string) => string,
    ): Promise<void> {
        const sameFile = normPathKey(path) === normPathKey(this.currentPath);
        try {
            if (sameFile) {
                if (line > view.state.doc.lines) return;
                const docLine = view.state.doc.line(line);
                if (!/^(\s*)[-*+] \[[^\]]\]\s/.test(docLine.text)) return;
                const next = transform(docLine.text);
                if (next === docLine.text) return;
                view.dispatch({changes: {from: docLine.from, to: docLine.to, insert: next}});
            } else {
                await updateMdTaskLineEx(path, line, raw => transform(raw));
            }
            invalidateTasksQueryScanCache();
            await this.renderBody(body, view);
        } catch (e) {
            showMessage(`更新任务失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

export interface Cm6TasksQueryOptions {
    currentPath: string;
    loadSettings?: () => Promise<MdTaskSettings>;
    onOpen?: (path: string, line?: number) => void;
}

function buildDecorations(state: EditorState, opts: Cm6TasksQueryOptions): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanTasksBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new TasksBlockWidget(block.source, opts.currentPath, opts.loadSettings, opts.onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

/** 在 CM6 编辑/阅读态接管 ```tasks 围栏块。 */
export function cm6TasksQueryBlocks(opts: Cm6TasksQueryOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: state => buildDecorations(state, opts),
        update(value, tr) {
            if (tr.docChanged) return buildDecorations(tr.state, opts);
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    return [field];
}