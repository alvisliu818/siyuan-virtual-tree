// 快速添加（Obsidian quickadd 的思源移植）。
// 四种捕获：追加/前置到每日笔记或指定笔记、按标题新建笔记、加入 planner 待办收集箱。
import {Dialog, showMessage, type Plugin} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename, dirname, joinPath, normalizePath} from "../utils/path";
import {parseStoredData} from "../utils/stored-data";
import {getVisibleMarkdownContent, openMarkdownTab} from "../tabs/markdown-tab";
import {sanitizeFilename} from "../utils/heading-tools";
import {addTask, isLoaded as plannerLoaded} from "../planner/store";
import {listTemplatesForQuickAdd, renderTemplateForQuickAdd} from "../extensions/templates";

const STORAGE_KEY = "quickadd.json";

export type QuickAddAction = "daily" | "note" | "new" | "template" | "task";

export interface QuickAddStep {
    id: string;
    action: QuickAddAction;
    content?: string;
    title?: string;
    folder?: string;
    path?: string;
    prepend?: boolean;
    templatePath?: string;
    due?: string;
    priority?: number;
}

export interface QuickAddMacro {
    id: string;
    name: string;
    steps: QuickAddStep[];
}

export interface QuickAddMultiOption {
    id: string;
    label: string;
    steps: QuickAddStep[];
}

export interface QuickAddMultiChoice {
    id: string;
    name: string;
    options: QuickAddMultiOption[];
}

interface QuickAddPrefs {
    mode?: string;
    dailyFolder?: string;
    targetPath?: string;
    newFolder?: string;
    appendMode?: "append" | "prepend";
    templateFolder?: string;
    templatePath?: string;
    macros?: QuickAddMacro[];
    multiChoices?: QuickAddMultiChoice[];
}

const QUICKADD_ACTIONS: {id: QuickAddAction; label: string}[] = [
    {id: "daily", label: "追加到每日笔记"},
    {id: "note", label: "追加/前置到指定笔记"},
    {id: "new", label: "新建笔记"},
    {id: "template", label: "按模板新建笔记"},
    {id: "task", label: "加入待办收集箱"},
];

function newId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeStep(raw: any): QuickAddStep | null {
    if (!raw || typeof raw !== "object") return null;
    const action = QUICKADD_ACTIONS.some(a => a.id === raw.action) ? raw.action as QuickAddAction : "daily";
    const step: QuickAddStep = {
        id: typeof raw.id === "string" && raw.id ? raw.id : newId("step"),
        action,
        content: typeof raw.content === "string" ? raw.content : "",
        title: typeof raw.title === "string" ? raw.title : "",
        folder: typeof raw.folder === "string" ? raw.folder : "",
        path: typeof raw.path === "string" ? raw.path : "",
        prepend: raw.prepend === true,
        templatePath: typeof raw.templatePath === "string" ? raw.templatePath : "",
        due: typeof raw.due === "string" ? raw.due : "",
        priority: Number(raw.priority) || 0,
    };
    return step;
}

function normalizeSteps(raw: any): QuickAddStep[] {
    return Array.isArray(raw) ? raw.map(normalizeStep).filter((x): x is QuickAddStep => !!x) : [];
}

function normalizeQuickAddPrefs(raw: any): QuickAddPrefs {
    const src = raw && typeof raw === "object" ? raw : {};
    const macros: QuickAddMacro[] = Array.isArray(src.macros)
        ? src.macros.filter((m: any) => m && typeof m === "object").map((m: any) => ({
            id: typeof m.id === "string" && m.id ? m.id : newId("macro"),
            name: String(m.name || "未命名宏"),
            steps: normalizeSteps(m.steps),
        }))
        : [];
    const multiChoices: QuickAddMultiChoice[] = Array.isArray(src.multiChoices)
        ? src.multiChoices.filter((m: any) => m && typeof m === "object").map((m: any) => ({
            id: typeof m.id === "string" && m.id ? m.id : newId("multi"),
            name: String(m.name || "未命名组合"),
            options: Array.isArray(m.options)
                ? m.options.filter((o: any) => o && typeof o === "object").map((o: any) => ({
                    id: typeof o.id === "string" && o.id ? o.id : newId("option"),
                    label: String(o.label || "选项"),
                    steps: normalizeSteps(o.steps),
                }))
                : [],
        }))
        : [];
    return {...src, macros, multiChoices};
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function todayKey(d = new Date()): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function timeKey(d = new Date()): string {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatDatePattern(d: Date, pattern: string): string {
    const p = (n: number, w = 2) => String(n).padStart(w, "0");
    const map: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        MM: p(d.getMonth() + 1),
        M: String(d.getMonth() + 1),
        DD: p(d.getDate()),
        D: String(d.getDate()),
        HH: p(d.getHours()),
        H: String(d.getHours()),
        mm: p(d.getMinutes()),
        ss: p(d.getSeconds()),
    };
    return String(pattern || "").replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|ss/g, token => map[token] ?? token);
}

export function expandQuickAddVars(text: string, title = ""): string {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    return String(text || "")
        .replace(/\{\{\s*date\s*:\s*([^}]+?)\s*\}\}/gi, (_m, fmt: string) => formatDatePattern(now, fmt))
        .replace(/\{\{\s*time\s*:\s*([^}]+?)\s*\}\}/gi, (_m, fmt: string) => formatDatePattern(now, fmt))
        .replace(/\{\{\s*date\s*\}\}/gi, todayKey(now))
        .replace(/\{\{\s*time\s*\}\}/gi, timeKey(now))
        .replace(/\{\{\s*datetime\s*\}\}/gi, `${todayKey(now)} ${timeKey(now)}`)
        .replace(/\{\{\s*yesterday\s*\}\}/gi, todayKey(yesterday))
        .replace(/\{\{\s*tomorrow\s*\}\}/gi, todayKey(tomorrow))
        .replace(/\{\{\s*title\s*\}\}/gi, title);
}

async function loadPrefs(plugin: Plugin | any): Promise<QuickAddPrefs> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const data = parseStoredData(raw);
        return normalizeQuickAddPrefs(data && typeof data === "object" ? data : {});
    } catch {
        return {};
    }
}

async function savePrefs(plugin: Plugin | any, prefs: QuickAddPrefs): Promise<void> {
    try {
        await plugin.saveData(STORAGE_KEY, JSON.stringify(prefs));
    } catch {
        // 偏好保存失败不阻断本次添加
    }
}

async function ensureFolder(path: string): Promise<void> {
    try {
        await mkdir(path);
    } catch {
        // 已存在时内核可能返回错误，交给后续 writeFile 判断
    }
}

async function appendContent(path: string, content: string, prepend: boolean, createHeader = ""): Promise<void> {
    let existing = "";
    try {
        existing = await readTextFile(path);
    } catch {
        existing = "";
    }
    // 思源 /api/file/getFile 对不存在的文件返回 HTTP 200 + {"code":404,...} 文本
    if (/^\s*\{\s*"code"\s*:\s*404\b/.test(existing)) existing = "";
    const block = content.trim();
    if (!block) return;
    let next = "";
    if (!existing.trim()) {
        next = `${createHeader}${block}\n`;
    } else if (prepend) {
        const m = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(existing);
        if (m) next = `${m[0]}\n${block}\n\n${existing.slice(m[0].length).replace(/^\n+/, "")}`;
        else next = `${block}\n\n${existing}`;
    } else {
        next = `${existing.replace(/\s+$/, "")}\n\n${block}\n`;
    }
    const dir = dirname(path);
    if (dir && /^\/data\//.test(path)) await ensureFolder(dir);
    await writeFile(path, next);
}

export interface QuickAddRunResult {
    summary: string;
    createdPath?: string;
}

/** 执行一个快速添加动作（常规模式与宏步骤共用）。 */
export async function runQuickAddStep(plugin: Plugin | any, step: QuickAddStep, prefs: QuickAddPrefs): Promise<QuickAddRunResult> {
    const today = todayKey();
    const action = step.action;
    const rawTitle = String(step.title || "").trim();
    const expandedTitle = rawTitle ? expandQuickAddVars(rawTitle, rawTitle) : "";
    const stepContent = expandQuickAddVars(String(step.content || ""), expandedTitle || today);
    if (action === "task") {
        const taskTitle = (expandedTitle || String(step.content || "").trim());
        if (!taskTitle) throw new Error("缺少任务标题");
        if (!plannerLoaded()) throw new Error("planner 尚未加载，请先打开一次计划面板或重启插件");
        let due = String(step.due || "").trim();
        if (/^today$/i.test(due)) due = today;
        else if (/^tomorrow$/i.test(due)) {
            const d = new Date();
            d.setDate(d.getDate() + 1);
            due = todayKey(d);
        } else if (due) {
            due = expandQuickAddVars(due, taskTitle);
        }
        const priority = Number(step.priority) || 0;
        addTask(plugin, {title: taskTitle, due: due || undefined, priority: priority as any, tags: ["quickadd"]});
        return {summary: `已加入待办：${taskTitle}`};
    }
    if (action === "template") {
        const templatePath = String(step.templatePath || prefs.templatePath || "").trim();
        if (!templatePath) throw new Error("没有选择模板（先在「模板」设置里配置模板文件夹）");
        if (!expandedTitle) throw new Error("缺少笔记标题");
        const folder = normalizePath(String(step.folder || prefs.templateFolder || prefs.newFolder || "inbox").trim() || "inbox");
        if (/^\/data\//.test(folder)) await ensureFolder(folder);
        const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
        let text = "";
        try {
            text = await renderTemplateForQuickAdd(templatePath, plugin, path);
        } catch (e) {
            throw new Error(`模板读取/渲染失败：${(e as Error)?.message || e}`);
        }
        if (!text.trim()) text = `# ${expandedTitle}\n`;
        if (!text.endsWith("\n")) text += "\n";
        await writeFile(path, text);
        plugin.refreshFileTrees?.();
        return {summary: `已按模板新建：${path}`, createdPath: path};
    }
    if (action === "new") {
        if (!expandedTitle) throw new Error("缺少笔记标题");
        const folder = normalizePath(String(step.folder || prefs.newFolder || "inbox").trim() || "inbox");
        if (/^\/data\//.test(folder)) await ensureFolder(folder);
        const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
        const body = stepContent.trim() ? `${stepContent.trim()}\n` : `# ${expandedTitle}\n`;
        await writeFile(path, body);
        plugin.refreshFileTrees?.();
        return {summary: `已新建笔记：${path}`, createdPath: path};
    }
    if (action === "daily") {
        const folder = normalizePath(String(step.folder || prefs.dailyFolder || "daily").trim() || "daily");
        if (!stepContent.trim()) throw new Error("正文为空");
        const path = joinPath(folder, `${today}.md`);
        await appendContent(path, stepContent, false, `# ${today}\n\n`);
        return {summary: `已追加到今日笔记：${path}`, createdPath: path};
    }
    if (action === "note") {
        const path = normalizePath(String(step.path || prefs.targetPath || "").trim());
        if (!path) throw new Error("缺少目标笔记路径");
        if (!stepContent.trim()) throw new Error("正文为空");
        const prepend = step.prepend ?? prefs.appendMode === "prepend";
        await appendContent(path, stepContent, prepend);
        return {summary: `已${prepend ? "前置" : "追加"}到：${path}`};
    }
    throw new Error(`未知动作：${String(action)}`);
}

export interface QuickAddRunAllResult {
    ok: boolean;
    summaries: string[];
    createdPath?: string;
    error?: string;
}

async function runQuickAddSteps(
    plugin: Plugin | any,
    steps: QuickAddStep[],
    prefs: QuickAddPrefs,
    onProgress?: (message: string) => void,
): Promise<QuickAddRunAllResult> {
    const summaries: string[] = [];
    let createdPath = "";
    for (let i = 0; i < steps.length; i++) {
        const label = QUICKADD_ACTIONS.find(a => a.id === steps[i].action)?.label || steps[i].action;
        onProgress?.(`正在执行 ${i + 1}/${steps.length}：${label}…`);
        try {
            const res = await runQuickAddStep(plugin, steps[i], prefs);
            summaries.push(res.summary);
            if (res.createdPath) createdPath = res.createdPath;
        } catch (e) {
            return {
                ok: false,
                summaries,
                createdPath: createdPath || undefined,
                error: `第 ${i + 1} 步（${label}）失败：${(e as Error)?.message || e}`,
            };
        }
    }
    return {ok: true, summaries, createdPath: createdPath || undefined};
}

export async function openQuickAddDialog(plugin: Plugin | any, opts?: {mode?: QuickAddAction; title?: string}): Promise<void> {
    const prefs = await loadPrefs(plugin);
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    const initialMode = opts?.mode || prefs.mode || (visiblePath ? "note" : "daily");

    const dialog = new Dialog({
        title: "快速添加",
        width: "720px",
        height: "600px",
        content: `<div class="b3-dialog__content syfe-quickadd">
            <div class="syfe-quickadd__modes">
                <button class="b3-button b3-button--outline" data-mode="daily">每日笔记</button>
                <button class="b3-button b3-button--outline" data-mode="note">指定笔记</button>
                <button class="b3-button b3-button--outline" data-mode="new">新建笔记</button>
                <button class="b3-button b3-button--outline" data-mode="template">模板新建</button>
                <button class="b3-button b3-button--outline" data-mode="task">加入待办</button>
                <button class="b3-button b3-button--outline" data-mode="macro">宏 / 组合选择</button>
            </div>

            <div class="syfe-quickadd__panel" data-panel="daily">
                <label class="syfe-quickadd__row"><span>每日笔记目录</span>
                    <input class="b3-text-field fn__flex-1" data-role="daily-folder" value="${esc(prefs.dailyFolder || "daily")}" placeholder="daily" />
                </label>
                <div class="syfe-quickadd__hint">今天的笔记：<code data-role="daily-file"></code>；不存在时自动创建。</div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="note" hidden>
                <label class="syfe-quickadd__row"><span>目标笔记</span>
                    <input class="b3-text-field fn__flex-1" data-role="note-path" value="${esc(visiblePath || prefs.targetPath || "")}" placeholder="Markdown 文件路径" />
                </label>
                <label class="syfe-quickadd__row"><span>写入位置</span>
                    <select class="b3-select" data-role="append-mode">
                        <option value="append" ${prefs.appendMode !== "prepend" ? "selected" : ""}>追加到文末</option>
                        <option value="prepend" ${prefs.appendMode === "prepend" ? "selected" : ""}>插入到正文开头</option>
                    </select>
                </label>
            </div>

            <div class="syfe-quickadd__panel" data-panel="new" hidden>
                <label class="syfe-quickadd__row"><span>保存目录</span>
                    <input class="b3-text-field fn__flex-1" data-role="new-folder" value="${esc(prefs.newFolder || dirname(visiblePath) || "inbox")}" placeholder="inbox" />
                </label>
                <label class="syfe-quickadd__row"><span>笔记标题</span>
                    <input class="b3-text-field fn__flex-1" data-role="new-title" placeholder="例如：会议记录 2026-12-17" />
                </label>
            </div>

            <div class="syfe-quickadd__panel" data-panel="template" hidden>
                <label class="syfe-quickadd__row"><span>模板</span>
                    <select class="b3-select syfe-quickadd__tplselect" data-role="tpl-select"><option value="">加载中…</option></select>
                </label>
                <label class="syfe-quickadd__row"><span>保存目录</span>
                    <input class="b3-text-field fn__flex-1" data-role="tpl-folder" value="${esc(prefs.templateFolder || prefs.newFolder || dirname(visiblePath) || "inbox")}" placeholder="inbox" />
                </label>
                <label class="syfe-quickadd__row"><span>笔记标题</span>
                    <input class="b3-text-field fn__flex-1" data-role="tpl-title" placeholder="例如：周报 2026-12-17" />
                </label>
                <div class="syfe-quickadd__hint">读取设置「模板」里配置的模板文件夹，按目标路径渲染 Templater 变量/用户脚本（<code>tp.file.title</code>、<code>tp.date.now()</code> 等）。</div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="task" hidden>
                <label class="syfe-quickadd__row"><span>任务标题</span>
                    <input class="b3-text-field fn__flex-1" data-role="task-title" placeholder="要做什么？" />
                </label>
                <div class="syfe-quickadd__grid">
                    <label class="syfe-quickadd__field"><span>截止日期</span><input type="date" class="b3-text-field" data-role="task-due"></label>
                    <label class="syfe-quickadd__field"><span>优先级</span><select class="b3-select" data-role="task-priority">
                        <option value="0">普通</option>
                        <option value="1">低</option>
                        <option value="2">中</option>
                        <option value="3">高</option>
                    </select></label>
                </div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="macro" hidden>
                <div class="syfe-quickadd__macrobar">
                    <label class="syfe-quickadd__row"><span>已保存</span>
                        <select class="b3-select syfe-quickadd__macroselect" data-role="macro-select"></select>
                    </label>
                    <button class="b3-button b3-button--outline" data-act="macro-new">新建宏</button>
                    <button class="b3-button b3-button--outline" data-act="multi-new">新建组合选择</button>
                    <button class="b3-button b3-button--outline" data-act="macro-delete">删除</button>
                    <button class="b3-button" data-act="macro-run">运行</button>
                </div>
                <div class="syfe-quickadd__hint">宏 = 按顺序执行多个快速添加动作；组合选择 = 提供一组选项，运行时挑选其中一个动作组执行。所有步骤均会展开 <code>{{date}}</code> 等变量。</div>
                <div class="syfe-quickadd__macro-status" data-role="macro-status"></div>
                <div class="syfe-quickadd__macro-editor" data-role="macro-editor"></div>
            </div>

            <div class="syfe-quickadd__content-wrap" data-role="content-wrap">
                <div class="syfe-quickadd__label">内容（支持 {{date}} / {{time}} / {{datetime}} / {{yesterday}} / {{tomorrow}} / {{date:YYYY-MM-DD}} / {{title}}）</div>
                <textarea class="b3-text-field syfe-quickadd__textarea" data-role="content" placeholder="输入要添加的内容…"></textarea>
            </div>
            <div class="syfe-quickadd__actions">
                <button class="b3-button" data-act="submit">添加</button>
                <button class="b3-button b3-button--text" data-act="copy-preview">复制展开后内容</button>
                <span class="syfe-quickadd__status" data-role="status"></span>
            </div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    let mode = initialMode;
    const dailyFolderEl = q<HTMLInputElement>('[data-role="daily-folder"]');
    const dailyFileEl = q<HTMLElement>('[data-role="daily-file"]');
    const notePathEl = q<HTMLInputElement>('[data-role="note-path"]');
    const newFolderEl = q<HTMLInputElement>('[data-role="new-folder"]');
    const newTitleEl = q<HTMLInputElement>('[data-role="new-title"]');
    const taskTitleEl = q<HTMLInputElement>('[data-role="task-title"]');
    const tplSelectEl = q<HTMLSelectElement>('[data-role="tpl-select"]');
    const tplFolderEl = q<HTMLInputElement>('[data-role="tpl-folder"]');
    const tplTitleEl = q<HTMLInputElement>('[data-role="tpl-title"]');
    const contentWrap = q<HTMLElement>('[data-role="content-wrap"]');
    const contentEl = q<HTMLTextAreaElement>('[data-role="content"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const copyPreviewBtn = q<HTMLButtonElement>('[data-act="copy-preview"]');

    let templateItems: {path: string; name: string}[] = [];
    const refreshTemplates = async () => {
        try {
            templateItems = await listTemplatesForQuickAdd();
        } catch {
            templateItems = [];
        }
        if (!templateItems.length) {
            tplSelectEl.innerHTML = `<option value="">（请先在「模板」设置里配置模板文件夹）</option>`;
            return;
        }
        tplSelectEl.innerHTML = templateItems.map(t => `<option value="${esc(t.path)}">${esc(t.name)}</option>`).join("");
        if (prefs.templatePath && templateItems.some(t => t.path === prefs.templatePath)) {
            tplSelectEl.value = prefs.templatePath;
        }
    };

    const refreshDailyFile = () => {
        const folder = normalizePath(dailyFolderEl.value.trim() || "daily");
        dailyFileEl.textContent = joinPath(folder, `${todayKey()}.md`);
    };
    const refreshMode = () => {
        root.querySelectorAll<HTMLElement>("[data-mode]").forEach(btn => {
            btn.classList.toggle("syfe-quickadd__mode--active", btn.dataset.mode === mode);
        });
        root.querySelectorAll<HTMLElement>("[data-panel]").forEach(panel => {
            panel.hidden = panel.dataset.panel !== mode;
        });
        contentWrap.hidden = mode === "task" || mode === "template" || mode === "macro";
        copyPreviewBtn.hidden = mode === "task" || mode === "template" || mode === "macro";
    };
    root.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach(btn => {
        btn.addEventListener("click", () => {
            mode = btn.dataset.mode || "daily";
            if (mode === "macro") {
                renderMacroSelect();
                renderMacroEditor();
            }
            refreshMode();
        });
    });
    dailyFolderEl.addEventListener("input", refreshDailyFile);

    q<HTMLButtonElement>('[data-act="submit"]').addEventListener("click", async () => {
        statusEl.textContent = "处理中…";
        try {
            const today = todayKey();
            if (mode === "template") {
                const templatePath = tplSelectEl.value.trim();
                const titleValue = tplTitleEl.value.trim();
                if (!templatePath) {
                    showMessage("先在「模板」设置里配置模板文件夹并添加模板", 3600, "info");
                    statusEl.textContent = "";
                    return;
                }
                if (!titleValue) {
                    showMessage("先填写笔记标题", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                const folder = normalizePath(tplFolderEl.value.trim() || "inbox");
                if (/^\/data\//.test(folder)) await ensureFolder(folder);
                const expandedTitle = expandQuickAddVars(titleValue, titleValue);
                const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
                let text = "";
                try {
                    text = await renderTemplateForQuickAdd(templatePath, plugin, path);
                } catch (e) {
                    // 模板缺失时内核可能返回空内容（HTTP 202），给出明确提示
                    throw new Error(`模板读取/渲染失败：${(e as Error)?.message || e}`);
                }
                if (!text.trim()) text = `# ${expandedTitle}\n`;
                if (!text.endsWith("\n")) text += "\n";
                await writeFile(path, text);
                await savePrefs(plugin, {
                    ...prefs,
                    mode,
                    templateFolder: tplFolderEl.value.trim() || "inbox",
                    templatePath,
                });
                plugin.refreshFileTrees?.();
                openMarkdownTab(plugin, path);
                dialog.destroy();
                showMessage(`已按模板新建笔记：${path}`, 3500, "info");
                return;
            }
            if (mode === "task") {
                const title = taskTitleEl.value.trim();
                if (!title) {
                    showMessage("先填写任务标题", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                if (!plannerLoaded()) {
                    showMessage("planner 尚未加载，请先打开一次计划面板或重启插件", 4000, "error");
                    statusEl.textContent = "planner 未加载";
                    return;
                }
                const due = q<HTMLInputElement>('[data-role="task-due"]').value || undefined;
                const priority = Number(q<HTMLSelectElement>('[data-role="task-priority"]').value) || 0;
                addTask(plugin, {title, due, priority: priority as any, tags: ["quickadd"]});
                await savePrefs(plugin, {...prefs, mode});
                dialog.destroy();
                showMessage(`已加入待办收集箱：${title}`, 3000, "info");
                return;
            }
            const title = mode === "new" ? newTitleEl.value.trim() : mode === "daily" ? today : "";
            const content = expandQuickAddVars(contentEl.value, title || basename(notePathEl.value.trim()) || "笔记");
            if (!content.trim()) {
                showMessage("先输入要添加的内容", 3000, "info");
                statusEl.textContent = "";
                return;
            }
            if (mode === "daily") {
                const folder = normalizePath(dailyFolderEl.value.trim() || "daily");
                const path = joinPath(folder, `${today}.md`);
                await appendContent(path, content, false, `# ${today}\n\n`);
                await savePrefs(plugin, {...prefs, mode, dailyFolder: dailyFolderEl.value.trim() || "daily"});
                dialog.destroy();
                showMessage(`已追加到今日笔记：${path}`, 3500, "info");
                return;
            }
            if (mode === "note") {
                const path = normalizePath(notePathEl.value.trim());
                if (!path) {
                    showMessage("先填写目标笔记路径", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                const prepend = q<HTMLSelectElement>('[data-role="append-mode"]').value === "prepend";
                await appendContent(path, content, prepend);
                await savePrefs(plugin, {...prefs, mode, targetPath: notePathEl.value.trim(), appendMode: prepend ? "prepend" : "append"});
                dialog.destroy();
                showMessage(`已${prepend ? "前置" : "追加"}到：${path}`, 3500, "info");
                return;
            }
            // 新建笔记
            const titleValue = newTitleEl.value.trim();
            if (!titleValue) {
                showMessage("先填写笔记标题", 3000, "info");
                statusEl.textContent = "";
                return;
            }
            const folder = normalizePath(newFolderEl.value.trim() || "inbox");
            if (/^\/data\//.test(folder)) await ensureFolder(folder);
            const fileName = `${sanitizeFilename(expandQuickAddVars(titleValue, titleValue))}.md`;
            const path = joinPath(folder, fileName);
            await writeFile(path, `${content.trim()}\n`);
            await savePrefs(plugin, {...prefs, mode, newFolder: newFolderEl.value.trim() || "inbox"});
            plugin.refreshFileTrees?.();
            openMarkdownTab(plugin, path);
            dialog.destroy();
            showMessage(`已新建笔记：${path}`, 3500, "info");
        } catch (e) {
            statusEl.textContent = `添加失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        }
    });
    q<HTMLButtonElement>('[data-act="copy-preview"]').addEventListener("click", async () => {
        const title = mode === "new" ? newTitleEl.value.trim() : mode === "daily" ? todayKey() : "";
        const text = expandQuickAddVars(contentEl.value, title);
        if (!text.trim()) {
            showMessage("没有可复制的内容", 2500, "info");
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            statusEl.textContent = "已复制展开后的内容";
        } catch {
            statusEl.textContent = "复制失败，请手动选择复制";
        }
    });

    // ===== 宏 / 组合选择 =====
    const macroSelectEl = q<HTMLSelectElement>('[data-role="macro-select"]');
    const macroEditorEl = q<HTMLElement>('[data-role="macro-editor"]');
    const macroStatusEl = q<HTMLElement>('[data-role="macro-status"]');
    let selectedMacroKey = "";
    let macroSaveTimer = 0;
    const scheduleMacroSave = () => {
        window.clearTimeout(macroSaveTimer);
        macroSaveTimer = window.setTimeout(() => { void savePrefs(plugin, {...prefs, mode}); }, 350);
    };
    const actionOptionsHTML = (current: QuickAddAction): string =>
        QUICKADD_ACTIONS.map(a => `<option value="${a.id}" ${a.id === current ? "selected" : ""}>${esc(a.label)}</option>`).join("");
    const templateOptionsHTML = (current: string): string => {
        if (!templateItems.length) return `<option value="">（请先在「模板」设置里配置模板文件夹）</option>`;
        return templateItems.map(t => `<option value="${esc(t.path)}" ${t.path === current ? "selected" : ""}>${esc(t.name)}</option>`).join("");
    };
    const renderStepFields = (body: HTMLElement, step: QuickAddStep) => {
        if (step.action === "daily") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>追加内容（支持 {{date}} / {{time}} / {{title}}）</span>
                <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>
                <label class="syfe-quickadd__fieldblock"><span>每日笔记目录（留空用快速添加面板里的每日目录）</span>
                <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="daily" /></label>`;
        } else if (step.action === "note") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>目标笔记路径</span>
                <input class="b3-text-field" data-field="path" value="${esc(step.path || "")}" placeholder="/data/笔记.md" /></label>
                <div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>写入位置</span>
                        <select class="b3-select" data-field="prepend">
                            <option value="false" ${step.prepend ? "" : "selected"}>追加到文末</option>
                            <option value="true" ${step.prepend ? "selected" : ""}>插入到正文开头</option>
                        </select></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>内容（支持 {{date}} 等变量）</span>
                <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "new") {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>保存目录</span>
                        <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="inbox" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>笔记标题</span>
                        <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="新笔记" /></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>正文（留空则写入标题）</span>
                    <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "template") {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>模板</span>
                        <select class="b3-select" data-field="templatePath">${templateOptionsHTML(step.templatePath || "")}</select></label>
                    <label class="syfe-quickadd__fieldblock"><span>保存目录</span>
                        <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="inbox" /></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>笔记标题</span>
                    <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="模板笔记标题" /></label>`;
        } else {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>任务标题</span>
                        <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="要做什么？" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>截止日期（YYYY-MM-DD / today / tomorrow）</span>
                        <input class="b3-text-field" data-field="due" value="${esc(step.due || "")}" placeholder="可留空" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>优先级</span>
                        <select class="b3-select" data-field="priority">
                            <option value="0" ${!step.priority ? "selected" : ""}>普通</option>
                            <option value="1" ${step.priority === 1 ? "selected" : ""}>低</option>
                            <option value="2" ${step.priority === 2 ? "selected" : ""}>中</option>
                            <option value="3" ${step.priority === 3 ? "selected" : ""}>高</option>
                        </select></label>
                </div>`;
        }
        body.querySelectorAll<HTMLElement>("[data-field]").forEach(el => {
            const field = el.dataset.field as keyof QuickAddStep;
            const evt = el.tagName === "SELECT" ? "change" : "input";
            el.addEventListener(evt, () => {
                const input = el as HTMLInputElement;
                let value: any = input.value;
                if (field === "priority") value = Number(value) || 0;
                if (field === "prepend") value = value === "true";
                (step as any)[field] = value;
                scheduleMacroSave();
            });
        });
    };
    const renderSteps = (container: HTMLElement, steps: QuickAddStep[], refresh: () => void) => {
        for (let idx = 0; idx < steps.length; idx++) {
            const step = steps[idx];
            const card = document.createElement("div");
            card.className = "syfe-quickadd__step";
            card.innerHTML = `<div class="syfe-quickadd__step-head">
                <span class="syfe-quickadd__stepno">步骤 ${idx + 1}</span>
                <select class="b3-select syfe-quickadd__stepaction">${actionOptionsHTML(step.action)}</select>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" data-step-act="up" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
                <button class="b3-button b3-button--text" data-step-act="down" ${idx === steps.length - 1 ? "disabled" : ""} title="下移">↓</button>
                <button class="b3-button b3-button--text" data-step-act="remove" title="删除步骤">删除</button>
            </div>
            <div class="syfe-quickadd__step-body"></div>`;
            const actionSel = card.querySelector(".syfe-quickadd__stepaction") as HTMLSelectElement;
            actionSel.addEventListener("change", () => {
                step.action = actionSel.value as QuickAddAction;
                scheduleMacroSave();
                refresh();
            });
            card.querySelector('[data-step-act="up"]')?.addEventListener("click", () => {
                if (idx <= 0) return;
                [steps[idx - 1], steps[idx]] = [steps[idx], steps[idx - 1]];
                scheduleMacroSave();
                refresh();
            });
            card.querySelector('[data-step-act="down"]')?.addEventListener("click", () => {
                if (idx >= steps.length - 1) return;
                [steps[idx + 1], steps[idx]] = [steps[idx], steps[idx + 1]];
                scheduleMacroSave();
                refresh();
            });
            card.querySelector('[data-step-act="remove"]')?.addEventListener("click", () => {
                steps.splice(idx, 1);
                scheduleMacroSave();
                refresh();
            });
            renderStepFields(card.querySelector(".syfe-quickadd__step-body") as HTMLElement, step);
            container.appendChild(card);
        }
        const addBtn = document.createElement("button");
        addBtn.className = "b3-button b3-button--outline syfe-quickadd__stepadd";
        addBtn.textContent = "＋ 添加步骤";
        addBtn.addEventListener("click", () => {
            steps.push({id: newId("step"), action: "daily", content: ""});
            scheduleMacroSave();
            refresh();
        });
        container.appendChild(addBtn);
    };
    const renderMacroSelect = () => {
        const macros = prefs.macros || [];
        const multis = prefs.multiChoices || [];
        const parts: string[] = [`<option value="">（选择宏或组合）</option>`];
        if (macros.length) {
            parts.push(`<optgroup label="宏">${macros.map(m => `<option value="macro:${esc(m.id)}">${esc(m.name)}</option>`).join("")}</optgroup>`);
        }
        if (multis.length) {
            parts.push(`<optgroup label="组合选择">${multis.map(m => `<option value="multi:${esc(m.id)}">${esc(m.name)}</option>`).join("")}</optgroup>`);
        }
        macroSelectEl.innerHTML = parts.join("");
        const valid = selectedMacroKey && (macros.some(m => `macro:${m.id}` === selectedMacroKey) || multis.some(m => `multi:${m.id}` === selectedMacroKey));
        if (!valid) {
            selectedMacroKey = macros.length ? `macro:${macros[0].id}` : multis.length ? `multi:${multis[0].id}` : "";
        }
        macroSelectEl.value = selectedMacroKey;
    };
    const runStepList = async (steps: QuickAddStep[], label: string) => {
        if (!steps.length) {
            macroStatusEl.textContent = `${label}：没有可执行的步骤`;
            return;
        }
        macroStatusEl.textContent = `${label} · 准备执行…`;
        const res = await runQuickAddSteps(plugin, steps, prefs, msg => {
            macroStatusEl.textContent = `${label} · ${msg}`;
        });
        await savePrefs(plugin, {...prefs, mode});
        if (!res.ok) {
            macroStatusEl.textContent = `${label} · ${res.error || "执行失败"}`;
            showMessage(res.error || "宏执行失败", 5000, "error");
            return;
        }
        if (res.createdPath) openMarkdownTab(plugin, res.createdPath);
        macroStatusEl.textContent = `${label} · ${res.summaries.join("；")}`;
        showMessage(`${label} 执行完成（${res.summaries.length} 步）`, 3200, "info");
    };
    const renderMacroEditor = () => {
        macroEditorEl.innerHTML = "";
        if (!selectedMacroKey) {
            macroEditorEl.innerHTML = `<div class="syfe-quickadd__empty">还没有宏或组合选择。点上方「新建宏」或「新建组合选择」开始配置。</div>`;
            return;
        }
        const sep = selectedMacroKey.indexOf(":");
        const kind = selectedMacroKey.slice(0, sep);
        const id = selectedMacroKey.slice(sep + 1);
        if (kind === "macro") {
            const macro = (prefs.macros || []).find(m => m.id === id);
            if (!macro) { selectedMacroKey = ""; renderMacroSelect(); renderMacroEditor(); return; }
            macroEditorEl.innerHTML = `<label class="syfe-quickadd__row"><span>宏名称</span>
                    <input class="b3-text-field fn__flex-1" data-role="macro-name" value="${esc(macro.name)}" /></label>
                <div class="syfe-quickadd__steps" data-role="macro-steps"></div>`;
            const nameEl = macroEditorEl.querySelector('[data-role="macro-name"]') as HTMLInputElement;
            nameEl.addEventListener("input", () => { macro.name = nameEl.value; scheduleMacroSave(); });
            nameEl.addEventListener("change", () => {
                macro.name = nameEl.value.trim() || "未命名宏";
                nameEl.value = macro.name;
                scheduleMacroSave();
                renderMacroSelect();
            });
            renderSteps(macroEditorEl.querySelector('[data-role="macro-steps"]') as HTMLElement, macro.steps, renderMacroEditor);
            return;
        }
        const multi = (prefs.multiChoices || []).find(m => m.id === id);
        if (!multi) { selectedMacroKey = ""; renderMacroSelect(); renderMacroEditor(); return; }
        macroEditorEl.innerHTML = `<label class="syfe-quickadd__row"><span>组合名称</span>
                <input class="b3-text-field fn__flex-1" data-role="multi-name" value="${esc(multi.name)}" /></label>
            <div class="syfe-quickadd__hint">组合选择：运行时挑选下方某个选项，只执行该选项里的步骤。</div>
            <div data-role="multi-options"></div>
            <button class="b3-button b3-button--outline syfe-quickadd__stepadd" data-act="multi-option-add">＋ 添加选项</button>`;
        const multiNameEl = macroEditorEl.querySelector('[data-role="multi-name"]') as HTMLInputElement;
        multiNameEl.addEventListener("input", () => { multi.name = multiNameEl.value; scheduleMacroSave(); });
        multiNameEl.addEventListener("change", () => {
            multi.name = multiNameEl.value.trim() || "未命名组合";
            multiNameEl.value = multi.name;
            scheduleMacroSave();
            renderMacroSelect();
        });
        const optionsEl = macroEditorEl.querySelector('[data-role="multi-options"]') as HTMLElement;
        multi.options.forEach((opt, oi) => {
            const card = document.createElement("div");
            card.className = "syfe-quickadd__option";
            card.innerHTML = `<div class="syfe-quickadd__option-head">
                <span class="syfe-quickadd__stepno">选项 ${oi + 1}</span>
                <input class="b3-text-field fn__flex-1" data-role="option-label" value="${esc(opt.label)}" placeholder="选项名称" />
                <button class="b3-button" data-option-act="run">▶ 运行</button>
                <button class="b3-button b3-button--text" data-option-act="up" ${oi === 0 ? "disabled" : ""}>↑</button>
                <button class="b3-button b3-button--text" data-option-act="down" ${oi === multi.options.length - 1 ? "disabled" : ""}>↓</button>
                <button class="b3-button b3-button--text" data-option-act="remove">删除</button>
            </div>
            <div class="syfe-quickadd__steps" data-role="option-steps"></div>`;
            const labelEl = card.querySelector('[data-role="option-label"]') as HTMLInputElement;
            labelEl.addEventListener("input", () => { opt.label = labelEl.value; scheduleMacroSave(); });
            labelEl.addEventListener("change", () => {
                opt.label = labelEl.value.trim() || "选项";
                labelEl.value = opt.label;
                scheduleMacroSave();
            });
            card.querySelector('[data-option-act="run"]')?.addEventListener("click", () => {
                opt.label = labelEl.value.trim() || opt.label;
                void runStepList(opt.steps, `组合「${multi.name}」/ ${opt.label}`);
            });
            card.querySelector('[data-option-act="up"]')?.addEventListener("click", () => {
                if (oi <= 0) return;
                [multi.options[oi - 1], multi.options[oi]] = [multi.options[oi], multi.options[oi - 1]];
                scheduleMacroSave();
                renderMacroEditor();
            });
            card.querySelector('[data-option-act="down"]')?.addEventListener("click", () => {
                if (oi >= multi.options.length - 1) return;
                [multi.options[oi + 1], multi.options[oi]] = [multi.options[oi], multi.options[oi + 1]];
                scheduleMacroSave();
                renderMacroEditor();
            });
            card.querySelector('[data-option-act="remove"]')?.addEventListener("click", () => {
                multi.options.splice(oi, 1);
                scheduleMacroSave();
                renderMacroEditor();
            });
            renderSteps(card.querySelector('[data-role="option-steps"]') as HTMLElement, opt.steps, renderMacroEditor);
            optionsEl.appendChild(card);
        });
        macroEditorEl.querySelector('[data-act="multi-option-add"]')?.addEventListener("click", () => {
            multi.options.push({
                id: newId("option"),
                label: `选项 ${multi.options.length + 1}`,
                steps: [{id: newId("step"), action: "daily", content: ""}],
            });
            scheduleMacroSave();
            renderMacroEditor();
        });
    };
    macroSelectEl.addEventListener("change", () => {
        selectedMacroKey = macroSelectEl.value;
        macroStatusEl.textContent = "";
        renderMacroEditor();
    });
    root.querySelector('[data-act="macro-new"]')?.addEventListener("click", () => {
        if (!prefs.macros) prefs.macros = [];
        const macro: QuickAddMacro = {
            id: newId("macro"),
            name: `宏 ${prefs.macros.length + 1}`,
            steps: [{id: newId("step"), action: "daily", content: ""}],
        };
        prefs.macros.push(macro);
        selectedMacroKey = `macro:${macro.id}`;
        scheduleMacroSave();
        renderMacroSelect();
        renderMacroEditor();
    });
    root.querySelector('[data-act="multi-new"]')?.addEventListener("click", () => {
        if (!prefs.multiChoices) prefs.multiChoices = [];
        const multi: QuickAddMultiChoice = {
            id: newId("multi"),
            name: `组合选择 ${prefs.multiChoices.length + 1}`,
            options: [{
                id: newId("option"),
                label: "选项 1",
                steps: [{id: newId("step"), action: "daily", content: ""}],
            }],
        };
        prefs.multiChoices.push(multi);
        selectedMacroKey = `multi:${multi.id}`;
        scheduleMacroSave();
        renderMacroSelect();
        renderMacroEditor();
    });
    root.querySelector('[data-act="macro-delete"]')?.addEventListener("click", () => {
        if (!selectedMacroKey) return;
        const [kind, id] = selectedMacroKey.split(":");
        if (kind === "macro") prefs.macros = (prefs.macros || []).filter(m => m.id !== id);
        else prefs.multiChoices = (prefs.multiChoices || []).filter(m => m.id !== id);
        selectedMacroKey = "";
        macroStatusEl.textContent = "已删除";
        scheduleMacroSave();
        renderMacroSelect();
        renderMacroEditor();
    });
    root.querySelector('[data-act="macro-run"]')?.addEventListener("click", () => {
        if (!selectedMacroKey) {
            showMessage("先选择或新建一个宏", 2600, "info");
            return;
        }
        const [kind, id] = selectedMacroKey.split(":");
        if (kind === "macro") {
            const macro = (prefs.macros || []).find(m => m.id === id);
            if (macro) void runStepList(macro.steps, `宏「${macro.name}」`);
            return;
        }
        const multi = (prefs.multiChoices || []).find(m => m.id === id);
        if (!multi) return;
        if (multi.options.length === 1) {
            const opt = multi.options[0];
            void runStepList(opt.steps, `组合「${multi.name}」/ ${opt.label}`);
        } else {
            macroStatusEl.textContent = "组合选择包含多个选项，请点下方某个选项的「▶ 运行」";
            showMessage("请在下方选项里点「运行」选择要执行的动作", 3000, "info");
        }
    });

    if (opts?.title) {
        newTitleEl.value = opts.title;
        tplTitleEl.value = opts.title;
    }
    refreshDailyFile();
    renderMacroSelect();
    renderMacroEditor();
    refreshMode();
    void refreshTemplates().then(() => {
        if (mode === "macro") renderMacroEditor();
    });
}