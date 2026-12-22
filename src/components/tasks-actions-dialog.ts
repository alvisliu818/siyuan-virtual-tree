// Obsidian Tasks 命令面板入口：Create or edit task / Quick search / Add all Query File Defaults properties。
import {Dialog, showMessage} from "siyuan";
import {writeFile} from "../api/file";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {addDays, todayKey} from "../planner/dates";
import {
    appendMdTask,
    loadMdTaskSettings,
    mdTaskRecurrenceFollowup,
    parseMdTaskLine,
    scanMdTasks,
    type MdTask,
    type MdTaskPriority,
    type MdTaskStatus,
} from "../planner/md-tasks";
import {refreshMdTasksNow} from "../planner/views/md-tasks";
import {invalidateTasksQueryScanCache} from "../utils/tasks-query";
import {
    applyMdTaskEdit,
    buildMdTaskLine,
    normalizeMdTaskPriorityValue,
    normalizeMdTaskStatusValue,
    normalizeMdTaskTags,
    type MdTaskEditFields,
} from "../utils/tasks-actions";
import {ensureAllTasksQueryFileDefaultProperties} from "../utils/tasks-query-defaults";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const STATUS_LABEL: Record<MdTaskStatus, string> = {
    todo: "待办",
    doing: "进行中",
    done: "已完成",
    cancelled: "已取消",
};

const PRIORITY_LABEL: Record<string, string> = {
    highest: "最高 🔺",
    high: "高 ⏫",
    medium: "中 🔼",
    low: "低 🔽",
    lowest: "最低 ⏬",
};

function prioritySelectOptions(selected: MdTaskPriority): string {
    const items: Array<[string, string]> = [
        ["", "无优先级"],
        ["highest", "最高 🔺"],
        ["high", "高 ⏫"],
        ["medium", "中 🔼"],
        ["low", "低 🔽"],
        ["lowest", "最低 ⏬"],
    ];
    return items.map(([value, label]) => `<option value="${value}"${(selected || "") === value ? " selected" : ""}>${label}</option>`).join("");
}

function statusSelectOptions(task: MdTask | null, customStatuses: Array<{symbol: string; name: string; type: MdTaskStatus}>): string {
    const options: Array<{value: string; label: string}> = [
        {value: "std:todo", label: "待办 [ ]"},
        {value: "std:doing", label: "进行中 [/]"},
        {value: "std:done", label: "完成 [x]"},
        {value: "std:cancelled", label: "已取消 [-]"},
    ];
    for (const def of customStatuses) {
        if (!def?.symbol) continue;
        options.push({value: `char:${def.symbol}`, label: `${def.name || def.type} [${def.symbol}]`});
    }
    let selected = "std:todo";
    if (task) {
        const custom = customStatuses.find(c => c.symbol === task.statusChar);
        selected = custom ? `char:${custom.symbol}` : `std:${task.status}`;
    }
    return options.map(o => `<option value="${esc(o.value)}"${o.value === selected ? " selected" : ""}>${esc(o.label)}</option>`).join("");
}

interface TaskEditFormValues {
    title: string;
    status: MdTaskStatus;
    statusChar?: string;
    priority: MdTaskPriority;
    due: string;
    scheduled: string;
    start: string;
    created: string;
    done: string;
    cancelled: string;
    recurrence: string;
    tags: string;
    taskId: string;
    dependsOn: string;
}

function readTaskEditForm(dialog: Dialog): TaskEditFormValues {
    const val = (name: string): string => {
        const el = dialog.element.querySelector(`[data-tasks-field="${name}"]`) as HTMLInputElement | HTMLSelectElement | null;
        return String(el?.value ?? "").trim();
    };
    const statusRaw = val("status");
    let status: MdTaskStatus = "todo";
    let statusChar: string | undefined;
    if (statusRaw.startsWith("char:")) {
        statusChar = statusRaw.slice(5);
    } else {
        status = normalizeMdTaskStatusValue(statusRaw.replace(/^std:/, ""));
    }
    return {
        title: val("title"),
        status,
        statusChar,
        priority: normalizeMdTaskPriorityValue(val("priority")),
        due: val("due"),
        scheduled: val("scheduled"),
        start: val("start"),
        created: val("created"),
        done: val("done"),
        cancelled: val("cancelled"),
        recurrence: val("recurrence"),
        tags: val("tags"),
        taskId: val("taskId"),
        dependsOn: val("dependsOn"),
    };
}

/** 命令「Tasks: Create or edit task」：当前行为任务时编辑，否则在当前行下方创建新任务。 */
export function openTasksCreateEditDialog(plugin: any): void {
    void (async () => {
        try {
            const settings = await loadMdTaskSettings(plugin);
            const info = getVisibleMarkdownContent(plugin);
            const cm = info?.tab?._cm6 || null;
            let lineNo = 0;
            let raw = "";
            if (cm) {
                lineNo = Number(cm.currentLine?.() || 0);
                raw = String(cm.getCaret?.()?.text || "");
            }
            const task = raw ? parseMdTaskLine(raw, info?.path || "", lineNo || 1, "", settings.customStatuses) : null;
            const editing = !!task;
            const t = task;
            const statusFields = settings.customStatuses || [];
            const content = `<div class="b3-dialog__content syfe-tasks-edit">
                <div class="syfe-tasks-edit__meta">${editing ? `编辑任务 · 第 ${lineNo} 行` : info?.path ? `在当前光标行下方创建任务 · ${esc(info.path)}` : "创建任务到任务收件箱"}</div>
                <div class="b3-form__label" style="display:block;margin-bottom:4px;">任务标题</div>
                <input class="b3-text-field fn__block" data-tasks-field="title" value="${esc(t?.title || "")}" placeholder="任务标题（支持 #标签）" />
                <div class="syfe-tasks-edit__grid">
                    <label><span>状态</span><select class="b3-select fn__block" data-tasks-field="status">${statusSelectOptions(t, statusFields)}</select></label>
                    <label><span>优先级</span><select class="b3-select fn__block" data-tasks-field="priority">${prioritySelectOptions(t?.priority ?? null)}</select></label>
                    <label><span>到期日 📅</span><input class="b3-text-field fn__block" type="date" data-tasks-field="due" value="${esc(t?.due || "")}" /></label>
                    <label><span>计划日 ⏳</span><input class="b3-text-field fn__block" type="date" data-tasks-field="scheduled" value="${esc(t?.scheduled || "")}" /></label>
                    <label><span>开始日 🛫</span><input class="b3-text-field fn__block" type="date" data-tasks-field="start" value="${esc(t?.start || "")}" /></label>
                    <label><span>创建日 ➕</span><input class="b3-text-field fn__block" type="date" data-tasks-field="created" value="${esc(t?.created || "")}" /></label>
                    <label><span>完成日 ✅</span><input class="b3-text-field fn__block" type="date" data-tasks-field="done" value="${esc(t?.done || "")}" /></label>
                    <label><span>取消日 ❌</span><input class="b3-text-field fn__block" type="date" data-tasks-field="cancelled" value="${esc(t?.cancelled || "")}" /></label>
                </div>
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">重复规则</div>
                <input class="b3-text-field fn__block" data-tasks-field="recurrence" value="${esc(t?.recurrence || "")}" placeholder="例如 every week / every month / when done" />
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">标签</div>
                <input class="b3-text-field fn__block" data-tasks-field="tags" value="${esc((t?.tags || []).join(" "))}" placeholder="空格或逗号分隔，如 work urgent" />
                <div class="syfe-tasks-edit__grid">
                    <label><span>任务 ID 🆔</span><input class="b3-text-field fn__block" data-tasks-field="taskId" value="${esc(t?.taskId || "")}" /></label>
                    <label><span>依赖 ⛔（逗号分隔）</span><input class="b3-text-field fn__block" data-tasks-field="dependsOn" value="${esc((t?.dependsOn || []).join(", "))}" /></label>
                </div>
                <div class="syfe-tasks-edit__hint">保存后写回 Tasks 兼容的 Markdown checkbox 行；完成重复任务会自动生成下一次待办。</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" type="button" data-tasks-act="cancel">取消</button>
                <button class="b3-button" type="button" data-tasks-act="save">${editing ? "保存" : "创建"}</button>
            </div>`;
            const dialog = new Dialog({title: editing ? "编辑任务" : "新建任务", width: "560px", content});
            const submit = async (): Promise<void> => {
                const form = readTaskEditForm(dialog);
                if (!form.title) {
                    showMessage("任务标题不能为空", 1800, "info");
                    return;
                }
                const today = todayKey();
                const customDef = form.statusChar ? settings.customStatuses.find(c => c.symbol === form.statusChar) : null;
                const effectiveStatus = customDef?.type || form.status;
                const fields: MdTaskEditFields = {
                    title: form.title,
                    status: effectiveStatus,
                    statusChar: form.statusChar,
                    priority: form.priority,
                    due: form.due,
                    scheduled: form.scheduled,
                    start: form.start,
                    created: form.created,
                    done: effectiveStatus === "done" ? (form.done || t?.done || today) : form.done,
                    cancelled: effectiveStatus === "cancelled" ? (form.cancelled || t?.cancelled || today) : form.cancelled,
                    recurrence: form.recurrence,
                    tags: normalizeMdTaskTags(form.tags),
                    taskId: form.taskId,
                    dependsOn: form.dependsOn.split(/[,，\s]+/u).map(x => x.trim()).filter(Boolean),
                };
                try {
                    if (editing && cm && t) {
                        const next = applyMdTaskEdit(raw, fields, settings.customStatuses, today);
                        const becameDone = t.status !== "done" && form.status === "done";
                        const spawned = becameDone ? mdTaskRecurrenceFollowup(raw, fields.done || today) : null;
                        const ok = cm.replaceLine(lineNo, spawned ? `${next}\n${spawned}` : next);
                        if (!ok) {
                            showMessage("当前编辑面为只读，无法修改任务行", 2600, "info");
                            return;
                        }
                    } else {
                        const lineText = buildMdTaskLine(fields, settings.customStatuses);
                        if (cm) {
                            const current = String(cm.getCaret?.()?.text ?? "");
                            const nextDoc = current.trim() ? `${current}\n${lineText}` : lineText;
                            const ok = cm.replaceLine(lineNo, nextDoc);
                            if (!ok) {
                                showMessage("当前编辑面为只读，无法创建任务行", 2600, "info");
                                return;
                            }
                        } else {
                            await appendMdTask(settings, lineText, {});
                        }
                    }
                    dialog.destroy();
                    invalidateTasksQueryScanCache();
                    refreshMdTasksNow();
                    showMessage(editing ? "任务已保存" : "任务已创建", 1800, "info");
                } catch (e) {
                    showMessage(`保存任务失败：${e instanceof Error ? e.message : e}`, 3600, "error");
                }
            };
            dialog.element.addEventListener("click", ev => {
                const act = (ev.target as HTMLElement).closest("[data-tasks-act]")?.getAttribute("data-tasks-act");
                if (act === "cancel") dialog.destroy();
                else if (act === "save") void submit();
            });
            dialog.element.addEventListener("keydown", ev => {
                const ke = ev as KeyboardEvent;
                if (ke.key === "Enter" && (ke.ctrlKey || ke.metaKey)) {
                    ke.preventDefault();
                    void submit();
                }
            });
            window.setTimeout(() => {
                try {
                    (dialog.element.querySelector('[data-tasks-field="title"]') as HTMLInputElement | null)?.focus();
                } catch {
                    // ignore
                }
            }, 30);
        } catch (e) {
            showMessage(`打开任务编辑对话框失败：${e instanceof Error ? e.message : e}`, 3600, "error");
        }
    })();
}

/** 快速搜索过滤：支持普通子串以及 path:/tag:/status:/priority:/due:/is: 过滤词。 */
export function filterMdTasksForQuickSearch(tasks: MdTask[], query: string, today = todayKey()): MdTask[] {
    const rawQuery = String(query || "").trim();
    const tokens = (rawQuery.match(/"[^"]*"|\S+/g) || []).map(t => t.replace(/^"|"$/g, "").toLowerCase()).filter(Boolean);
    const statusAlias = (raw: string): MdTaskStatus | "" => {
        const s = raw.trim().toLowerCase();
        if (s === "todo" || s === "待办" || s === "open") return "todo";
        if (s === "doing" || s === "进行中" || s === "in-progress") return "doing";
        if (s === "done" || s === "已完成" || s === "complete" || s === "completed") return "done";
        if (s === "cancelled" || s === "canceled" || s === "已取消") return "cancelled";
        return "";
    };
    const priorityAlias = (raw: string): MdTaskPriority | "any" => {
        const s = raw.trim().toLowerCase();
        if (s === "none" || s === "无") return null;
        if (["highest", "high", "medium", "low", "lowest"].includes(s)) return s as MdTaskPriority;
        if (s === "最高") return "highest";
        if (s === "高") return "high";
        if (s === "中" || s === "普通") return "medium";
        if (s === "低") return "low";
        if (s === "最低") return "lowest";
        return "any";
    };
    return tasks.filter(task => {
        const haystack = [
            task.title,
            task.path,
            task.heading,
            task.status,
            task.statusName,
            task.priority || "",
            ...task.tags.map(t => `#${t}`),
        ].join(" ").toLowerCase();
        for (const token of tokens) {
            const sep = token.indexOf(":");
            if (sep > 0) {
                const key = token.slice(0, sep);
                const val = token.slice(sep + 1);
                if (!val) continue;
                if (key === "path") {
                    if (!task.path.toLowerCase().includes(val)) return false;
                    continue;
                }
                if (key === "tag" || key === "tags") {
                    if (!task.tags.some(t => t.toLowerCase().replace(/^#/, "") === val.replace(/^#/, ""))) return false;
                    continue;
                }
                if (key === "status") {
                    const st = statusAlias(val);
                    if (!st) {
                        if (!task.statusName.toLowerCase().includes(val)) return false;
                    } else if (task.status !== st) return false;
                    continue;
                }
                if (key === "priority" || key === "prio") {
                    const pr = priorityAlias(val);
                    if (pr !== "any" && task.priority !== pr) return false;
                    continue;
                }
                if (key === "due") {
                    if (val === "none" || val === "无") {
                        if (task.due) return false;
                    } else if (val === "today" || val === "今天") {
                        if (task.due !== today) return false;
                    } else if (val === "tomorrow" || val === "明天") {
                        if (task.due !== addDays(today, 1)) return false;
                    } else if (val === "overdue" || val === "逾期") {
                        if (!task.due || task.due >= today) return false;
                    } else if (task.due !== val) {
                        return false;
                    }
                    continue;
                }
                if (key === "is") {
                    if ((val === "done" || val === "已完成") && task.status !== "done") return false;
                    if ((val === "open" || val === "未完成") && (task.status === "done" || task.status === "cancelled")) return false;
                    if ((val === "cancelled" || val === "canceled") && task.status !== "cancelled") return false;
                    continue;
                }
            }
            if (!haystack.includes(token)) return false;
        }
        return true;
    });
}

function taskSearchRowHtml(task: MdTask): string {
    const tags = task.tags.length ? task.tags.map(t => `<span class="syfe-tasks-search__tag">#${esc(t)}</span>`).join(" ") : "";
    const statusCls = task.status === "done" ? "is-done" : task.status === "cancelled" ? "is-cancelled" : task.status === "doing" ? "is-doing" : "";
    const priority = task.priority ? `<span class="syfe-tasks-search__prio">${PRIORITY_LABEL[task.priority] || task.priority}</span>` : "";
    return `<button type="button" class="syfe-tasks-search__row ${statusCls}" data-tasks-open="${esc(task.path)}" data-tasks-line="${task.line}">
        <span class="syfe-tasks-search__check">${task.status === "done" ? "☑" : task.status === "cancelled" ? "☒" : "☐"}</span>
        <span class="syfe-tasks-search__main">
            <span class="syfe-tasks-search__title">${esc(task.title)}</span>
            <span class="syfe-tasks-search__meta">${esc(task.path)}:${task.line} · ${esc(task.statusName || STATUS_LABEL[task.status])}${task.due ? ` · 📅 ${esc(task.due)}` : ""} ${tags} ${priority}</span>
        </span>
    </button>`;
}

/** 命令「Tasks: Quick search」：在弹窗中搜索全库 Markdown 任务并跳转到对应行。 */
export function openTasksQuickSearchDialog(plugin: any): void {
    void (async () => {
        try {
            const settings = await loadMdTaskSettings(plugin);
            const info = getVisibleMarkdownContent(plugin);
            const overrides: Record<string, string> = {};
            if (info?.path && typeof info.text === "string") overrides[info.path] = info.text;
            const scan = await scanMdTasks(settings, undefined, overrides);
            const today = todayKey();
            const dialog = new Dialog({
                title: "快速搜索任务",
                width: "720px",
                content: `<div class="b3-dialog__content syfe-tasks-search">
                    <input class="b3-text-field fn__block" data-tasks-search-input placeholder="搜索任务标题、路径、标签… 支持 path: tag: status: priority: due: is:" />
                    <div class="syfe-tasks-search__summary" data-tasks-search-summary>共 ${scan.tasks.length} 条任务</div>
                    <div class="syfe-tasks-search__list" data-tasks-search-list></div>
                </div>`,
            });
            const input = dialog.element.querySelector("[data-tasks-search-input]") as HTMLInputElement;
            const list = dialog.element.querySelector("[data-tasks-search-list]") as HTMLElement;
            const summary = dialog.element.querySelector("[data-tasks-search-summary]") as HTMLElement;
            const render = (): void => {
                const filtered = filterMdTasksForQuickSearch(scan.tasks, input.value, today);
                const visible = filtered.slice(0, 400);
                summary.textContent = filtered.length > visible.length
                    ? `匹配 ${filtered.length} 条 · 显示前 ${visible.length} 条（继续输入缩小范围）`
                    : `匹配 ${filtered.length} 条任务`;
                list.innerHTML = visible.length
                    ? visible.map(taskSearchRowHtml).join("")
                    : `<div class="syfe-tasks-search__empty">没有匹配的任务</div>`;
            };
            input.addEventListener("input", render);
            list.addEventListener("click", ev => {
                const row = (ev.target as HTMLElement).closest("[data-tasks-open]") as HTMLElement | null;
                if (!row) return;
                const path = row.dataset.tasksOpen || "";
                const line = Number(row.dataset.tasksLine || 1);
                if (!path) return;
                dialog.destroy();
                if (typeof plugin.openFileAtLine === "function") plugin.openFileAtLine(path, line);
                else if (typeof plugin.openMarkdown === "function") void plugin.openMarkdown(path, "live");
            });
            input.addEventListener("keydown", ev => {
                const ke = ev as KeyboardEvent;
                if (ke.key === "Enter") {
                    const first = list.querySelector("[data-tasks-open]") as HTMLElement | null;
                    if (first) first.click();
                } else if (ke.key === "Escape") {
                    dialog.destroy();
                }
            });
            render();
            window.setTimeout(() => {
                try {
                    input.focus();
                } catch {
                    // ignore
                }
            }, 30);
        } catch (e) {
            showMessage(`打开任务快速搜索失败：${e instanceof Error ? e.message : e}`, 3600, "error");
        }
    })();
}

/** 命令「Tasks: Add all Query File Defaults properties」：给当前 Markdown 文件补齐 TQ_* frontmatter 属性。 */
export async function addTasksQueryFileDefaultsToActive(plugin: any): Promise<{path: string; added: string[]} | null> {
    const info = getVisibleMarkdownContent(plugin);
    if (!info?.path) {
        showMessage("请先打开一个 Markdown 页签", 2600, "info");
        return null;
    }
    const result = ensureAllTasksQueryFileDefaultProperties(info.text);
    if (!result.added.length) {
        showMessage("所有支持的属性都已存在", 2200, "info");
        return {path: info.path, added: []};
    }
    let applied = false;
    try {
        applied = info.tab?._replaceMarkdown?.(result.text) === true;
    } catch {
        applied = false;
    }
    if (applied) {
        try {
            await info.tab?.save?.(true);
        } catch {
            // 即使立即保存失败，页签也已被标记为待保存
        }
    } else {
        await writeFile(info.path, result.text);
    }
    invalidateTasksQueryScanCache();
    showMessage(`已添加 ${result.added.length} 个 Query File Defaults 属性`, 2400, "info");
    return {path: info.path, added: result.added};
}