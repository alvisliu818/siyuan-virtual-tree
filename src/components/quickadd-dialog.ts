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

interface QuickAddPrefs {
    mode?: string;
    dailyFolder?: string;
    targetPath?: string;
    newFolder?: string;
    appendMode?: "append" | "prepend";
    templateFolder?: string;
    templatePath?: string;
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
        return data && typeof data === "object" ? data as QuickAddPrefs : {};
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

export async function openQuickAddDialog(plugin: Plugin | any): Promise<void> {
    const prefs = await loadPrefs(plugin);
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    const initialMode = prefs.mode || (visiblePath ? "note" : "daily");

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
        contentWrap.hidden = mode === "task" || mode === "template";
        copyPreviewBtn.hidden = mode === "task" || mode === "template";
    };
    root.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach(btn => {
        btn.addEventListener("click", () => {
            mode = btn.dataset.mode || "daily";
            refreshMode();
        });
    });
    dailyFolderEl.addEventListener("input", refreshDailyFile);

    const appendContent = async (path: string, content: string, prepend: boolean, createHeader = ""): Promise<void> => {
        let existing = "";
        try {
            existing = await readTextFile(path);
        } catch {
            existing = "";
        }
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
    };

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

    refreshDailyFile();
    refreshMode();
    void refreshTemplates();
}