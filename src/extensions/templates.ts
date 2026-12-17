// Templater：从 Obsidian templater 模块迁移的核心模板能力。
// - 模板是模板文件夹下的 .md 文件；
// - 支持 {{date}}/{{time}}/{{title}} 与常用 <% tp.date.now() %>、<% tp.file.title %>；
// - 选中模板后插到当前可见 Markdown 页签的光标处；没有可编辑页签时复制到剪贴板。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {walkFiles} from "../utils/wikilink";
import {joinPath, basename, dirname} from "../utils/path";
import {showOpenDialog} from "../utils/open-dialog";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";

interface TemplateConfig {
    folder: string;
}

interface TemplateItem {
    path: string;
    name: string;
}

const STORAGE_KEY = "templates.json";
let config: TemplateConfig = {folder: ""};

export async function initTemplates(plugin: Plugin): Promise<void> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            config.folder = String(parsed?.folder || "");
        }
    } catch (e) {
        console.warn("[syfe-tpl] 读取模板设置失败:", e);
        config = {folder: ""};
    }
}

async function saveConfig(plugin: Plugin): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify(config));
}

async function listTemplates(): Promise<TemplateItem[]> {
    if (!config.folder) return [];
    const out: {path: string; name: string; size: number; updated: string}[] = [];
    await walkFiles(config.folder, out, {exts: new Set([".md"]), maxFiles: 2000, maxDirs: 400});
    return out
        .map(f => ({path: f.path, name: f.name.replace(/\.md$/i, "")}))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

function pad(n: number): string {
    return n < 10 ? "0" + n : String(n);
}

function fmtDate(pattern: string, d = new Date()): string {
    const week = ["日", "一", "二", "三", "四", "五", "六"];
    const map: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        MM: pad(d.getMonth() + 1),
        M: String(d.getMonth() + 1),
        DD: pad(d.getDate()),
        D: String(d.getDate()),
        HH: pad(d.getHours()),
        H: String(d.getHours()),
        mm: pad(d.getMinutes()),
        m: String(d.getMinutes()),
        ss: pad(d.getSeconds()),
        s: String(d.getSeconds()),
        dddd: "星期" + week[d.getDay()],
        ddd: "周" + week[d.getDay()],
    };
    return pattern.replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|m|ss|s|dddd|ddd/g, k => map[k] ?? k);
}

function activeTabTitle(): string {
    const el = document.querySelector(".layout-tab-bar .item--focus .item__text") as HTMLElement | null
        || document.querySelector(".layout-tab-bar .item--focus") as HTMLElement | null;
    const text = (el?.textContent || "").replace(/^[●\s]+/, "").replace(/\.md$/i, "").trim();
    return text || "未命名";
}

function parseYamlScalar(raw: string): any {
    let v = String(raw || "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v === "true") return true;
    if (v === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    return v;
}

function parseFrontmatter(text: string): Record<string, any> {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
    if (!m) return {};
    const out: Record<string, any> = {};
    let currentKey = "";
    for (const rawLine of m[1].split(/\r?\n/)) {
        const line = rawLine.replace(/\s+$/, "");
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const listItem = /^\s+-\s+(.*)$/.exec(line);
        if (listItem && currentKey) {
            if (!Array.isArray(out[currentKey])) out[currentKey] = [];
            out[currentKey].push(parseYamlScalar(listItem[1]));
            continue;
        }
        const kv = /^([A-Za-z0-9_\-\u4e00-\u9fa5]+)\s*:\s*(.*)$/.exec(line);
        if (!kv) continue;
        currentKey = kv[1];
        const value = kv[2].trim();
        if (!value) out[currentKey] = [];
        else if (/^\[.*\]$/.test(value)) out[currentKey] = value.slice(1, -1).split(",").map(v => parseYamlScalar(v.trim())).filter(v => v !== "");
        else out[currentKey] = parseYamlScalar(value);
    }
    return out;
}

function extractTagsFromText(text: string, fm: Record<string, any>): string[] {
    const tags = new Set<string>();
    const fmTags = fm?.tags ?? fm?.tag;
    if (Array.isArray(fmTags)) fmTags.forEach(t => { const s = String(t || "").replace(/^#/, "").trim(); if (s) tags.add(s); });
    else if (typeof fmTags === "string") fmTags.split(/[,\s]+/).forEach(t => { const s = t.replace(/^#/, "").trim(); if (s) tags.add(s); });
    const body = String(text || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const re = /(^|[\s(（\[【])#([A-Za-z0-9_\-\u4e00-\u9fa5/]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) {
        if (/^\d+$/.test(m[2])) continue;
        tags.add(m[2]);
    }
    return Array.from(tags);
}

interface ActiveTemplateFile {
    path: string;
    text: string;
    frontmatter: Record<string, any>;
    tags: string[];
}

function getActiveTemplateFile(plugin: any): ActiveTemplateFile {
    let path = "";
    let text = "";
    try {
        const active = plugin ? getVisibleMarkdownContent(plugin) : null;
        if (active) {
            path = active.path || "";
            text = active.text || "";
        }
    } catch { /* ignore */ }
    const frontmatter = parseFrontmatter(text);
    return {path, text, frontmatter, tags: extractTagsFromText(text, frontmatter)};
}

export function openSuggesterModal(textItems: unknown[], items: unknown[], throwOnCancel = false, placeholder = "请选择"): Promise<any> {
    return new Promise((resolve, reject) => {
        const texts = Array.isArray(textItems) ? textItems : [textItems];
        const values = Array.isArray(items) ? items : [items];
        let settled = false;
        const dlg = new Dialog({
            title: String(placeholder || "请选择"),
            width: "420px",
            content: `<div class="b3-dialog__content syfe-tpl-suggester">
                <input class="b3-text-field syfe-tpl-suggester__filter" id="syfe-tpl-sug-filter" placeholder="输入关键词筛选…" autocomplete="off">
                <div class="syfe-tpl-suggester__list" id="syfe-tpl-sug-list"></div>
            </div>`,
        });
        const listEl = dlg.element.querySelector("#syfe-tpl-sug-list") as HTMLElement;
        const filterEl = dlg.element.querySelector("#syfe-tpl-sug-filter") as HTMLInputElement;
        const done = (ok: boolean, value?: any) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            if (ok) resolve(value);
            else if (throwOnCancel) reject(new Error("用户取消了选择"));
            else resolve(undefined);
        };
        const render = (kw: string) => {
            const q = kw.trim().toLowerCase();
            const rows = texts.map((t, i) => ({t: String(t ?? ""), i})).filter(r => !q || r.t.toLowerCase().includes(q));
            listEl.innerHTML = rows.length
                ? rows.map(r => `<button type="button" class="syfe-tpl-suggester__item" data-idx="${r.i}">${r.t.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</button>`).join("")
                : `<div class="syfe-tpl-suggester__empty">没有匹配项</div>`;
            listEl.querySelectorAll<HTMLElement>("[data-idx]").forEach(btn => {
                btn.addEventListener("click", () => done(true, values[Number(btn.dataset.idx)]));
            });
        };
        render("");
        filterEl.addEventListener("input", () => render(filterEl.value));
        filterEl.addEventListener("keydown", (ev: KeyboardEvent) => {
            if (ev.key === "Enter") {
                ev.preventDefault();
                const first = listEl.querySelector<HTMLElement>("[data-idx]");
                if (first) first.click();
            } else if (ev.key === "Escape") {
                ev.preventDefault();
                done(false);
            }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) {
                    settled = true;
                    if (throwOnCancel) reject(new Error("用户取消了选择"));
                    else resolve(undefined);
                }
                origDestroy();
            };
        }
        window.setTimeout(() => filterEl.focus(), 30);
    });
}

function buildTp(active: ActiveTemplateFile = {path: "", text: "", frontmatter: {}, tags: []}): any {
    const now = new Date();
    const parseRefDate = (ref?: unknown): Date => {
        if (ref instanceof Date) return new Date(ref.getTime());
        if (typeof ref === "string" && ref.trim()) {
            const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ref.trim());
            if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), now.getHours(), now.getMinutes(), now.getSeconds());
        }
        return new Date(now.getTime());
    };
    const shiftDate = (fmt: unknown, offset: unknown = 0, ref?: unknown): string => {
        let days = 0;
        if (typeof offset === "number") days = offset;
        else if (typeof offset === "string") {
            if (/^-?\d+$/.test(offset.trim())) days = Number(offset);
            else if (offset === "day") days = 1;
            else if (offset === "week") days = 7;
            else if (offset === "month") days = 30;
            else if (offset === "year") days = 365;
        }
        const base = parseRefDate(ref);
        const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, base.getHours(), base.getMinutes(), base.getSeconds());
        return fmtDate(String(fmt || "YYYY-MM-DD"), d);
    };
    const callable = (fn: (...args: any[]) => string) => {
        const f: any = (...args: any[]) => fn(...args);
        f.toString = () => fn();
        f.valueOf = () => fn();
        f[Symbol.toPrimitive] = () => fn();
        return f;
    };
    const templateFile = async (ref: unknown): Promise<string> => {
        let name = String(ref ?? "").trim();
        const wiki = /^\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(name);
        if (wiki) name = wiki[1].trim();
        name = name.replace(/^["']|["']$/g, "");
        if (!name) throw new Error("tp.file.include 需要模板文件名或路径");
        let targetPath = "";
        if (/[\\/]/.test(name)) {
            targetPath = name.startsWith("/") ? name : joinPath(config.folder || "", name);
        } else {
            const cleanName = name.replace(/\.md$/i, "");
            const all = await listTemplates();
            const found = all.find(t => t.name === cleanName) || all.find(t => t.name.toLowerCase() === cleanName.toLowerCase());
            if (found) targetPath = found.path;
            else if (config.folder) targetPath = joinPath(config.folder, `${cleanName}.md`);
        }
        if (!targetPath) throw new Error(`模板不存在：${name}（请先在模板设置中选择模板文件夹）`);
        try {
            return await readTextFile(targetPath);
        } catch (e) {
            throw new Error(`读取模板失败：${name}（${(e as Error)?.message || e}）`);
        }
    };
    const activeFolder = dirname(active.path || config.folder || "");
    return {
        date: {
            now: (fmt?: unknown, offset?: unknown) => shiftDate(fmt, offset),
            today: (fmt?: unknown, offset?: unknown) => shiftDate(fmt, offset),
            tomorrow: (fmt?: unknown) => shiftDate(fmt, 1),
            yesterday: (fmt?: unknown) => shiftDate(fmt, -1),
            weekday: (fmt?: unknown, weekday?: unknown, ref?: unknown) => {
                const base = parseRefDate(ref);
                let target: number;
                if (typeof weekday === "number") target = weekday;
                else if (typeof weekday === "string" && /^-?\d+$/.test(weekday.trim())) target = Number(weekday);
                else if (typeof weekday === "string" && weekday.trim()) return shiftDate(fmt, weekday, ref);
                else target = base.getDay();
                if (target < 0 || target > 6) return shiftDate(fmt, target, ref);
                const diff = target - base.getDay();
                const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + diff, base.getHours(), base.getMinutes(), base.getSeconds());
                return fmtDate(String(fmt || "YYYY-MM-DD"), d);
            },
        },
        file: {
            title: callable(() => active.path ? basename(active.path).replace(/\.md$/i, "") : activeTabTitle()),
            folder: callable((relative?: unknown) => {
                const folder = activeFolder;
                if (relative === true) return folder.replace(/^\/+/, "");
                return folder;
            }),
            path: callable(() => active.path || config.folder),
            tags: callable(() => active.tags.join(", ")),
            include: templateFile,
            frontmatter: active.frontmatter,
            cursor: () => CURSOR_MARKER,
            cursor_append: () => CURSOR_MARKER,
        },
        frontmatter: active.frontmatter,
        system: {
            prompt: (question: unknown, fallback?: unknown) => {
                const answer = window.prompt(String(question || "请输入"), fallback == null ? "" : String(fallback));
                return answer == null ? "" : answer;
            },
            suggester: (textItems: unknown[], items: unknown[], throwOnCancel?: boolean, placeholder?: string) => openSuggesterModal(textItems, items, !!throwOnCancel, String(placeholder || "请选择")),
            clipboard: () => navigator.clipboard?.readText?.().catch(() => "") ?? "",
        },
    };
}
function templateError(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    showMessage(`模板脚本错误：${message}`, 4000, "error");
    return `[模板脚本错误: ${message}]`;
}

// 注意：TS target=es6 会把 async 函数字面量降级成普通函数，必须用字符串取原生 AsyncFunction，
// 否则 <%* await ... %> 会报 "await is only valid in async functions"。
const AsyncFunction = (new Function("return (async function(){}).constructor")()) as new (...args: string[]) => (...args: any[]) => Promise<any>;
const CURSOR_MARKER = "\uE000SYFE_CURSOR\uE000";

/** Templater 兼容：支持 {{变量}}、<% ... %> 表达式、<%= ... %> 输出与 <%* ... %> JS 语句（可 await、可写 tR）。 */
async function expandTemplate(raw: string, plugin?: any): Promise<string> {
    let text = raw;
    // Obsidian 核心模板变量
    text = text.replace(/\{\{\s*title\s*\}\}/gi, activeTabTitle());
    text = text.replace(/\{\{\s*date(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "YYYY-MM-DD")));
    text = text.replace(/\{\{\s*time(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "HH:mm")));
    const tp = buildTp(getActiveTemplateFile(plugin));

    // <%* 语句块 %>：执行 JS 并拼接 tR 输出
    const stmtRe = /<%[*]([\s\S]*?)%>/g;
    const stmts: Array<{whole: string; code: string}> = [];
    text = text.replace(stmtRe, (whole, code) => {
        stmts.push({whole, code: String(code || "")});
        return whole;
    });
    for (const stmt of stmts) {
        let replacement = "";
        try {
            const fn = new AsyncFunction("tp", `var tR = "";\n${stmt.code}\nreturn tR;`);
            const out = await fn(tp);
            replacement = out == null ? "" : String(out);
        } catch (e) {
            replacement = templateError(e);
        }
        text = text.replace(stmt.whole, replacement);
    }

    // <%= 表达式 %> 与 <% 表达式 %>
    const exprRe = /<%=?\s*([\s\S]*?)\s*%>/g;
    const exprs: Array<{whole: string; expr: string}> = [];
    text = text.replace(exprRe, (whole, expr) => {
        exprs.push({whole, expr: String(expr || "").trim()});
        return whole;
    });
    for (const item of exprs) {
        let replacement = item.whole;
        try {
            if (item.expr) {
                const fn = new AsyncFunction("tp", `return (${item.expr});`);
                const out = await fn(tp);
                replacement = out == null ? "" : String(out);
            } else {
                replacement = "";
            }
        } catch (e) {
            replacement = templateError(e);
        }
        text = text.replace(item.whole, replacement);
    }
    // 多个 tp.file.cursor()/cursor_append() 只保留第一个光标位，其余标记移除
    const parts = text.split(CURSOR_MARKER);
    if (parts.length > 2) text = parts[0] + CURSOR_MARKER + parts.slice(1).join("");
    return text;
}

export async function openTemplatesDialog(plugin: Plugin): Promise<void> {
    let items: TemplateItem[] = [];
    let current: TemplateItem | null = null;
    const dialog = new Dialog({
        title: "模板（Templater）",
        content: `<div class="b3-dialog__content syfe-tpl">
            <div class="syfe-tpl__hint">模板是模板文件夹下的 Markdown 文件。支持 {{title}}、{{date}}、{{time}} 与 &lt;% tp.date.now("YYYY-MM-DD") %&gt;、tp.date.weekday、tp.file.title/folder/path/tags/include/frontmatter、tp.frontmatter、tp.file.cursor()、tp.system.prompt/suggester/clipboard；支持 &lt;%* %&gt; JS 语句块（可 await、tR 累积输出）与 &lt;%= %&gt; 表达式输出。</div>
            <div class="syfe-tpl__folder">
                <span>模板文件夹</span>
                <input class="b3-text-field fn__flex-1" id="syfe-tpl-folder" placeholder="选择一个存放 .md 模板的文件夹" />
                <button class="b3-button b3-button--outline" id="syfe-tpl-pick">选择…</button>
                <button class="b3-button b3-button--text" id="syfe-tpl-refresh">刷新</button>
            </div>
            <div class="syfe-tpl__body">
                <div class="syfe-tpl__side">
                    <div class="syfe-tpl__side-actions">
                        <button class="b3-button b3-button--outline" id="syfe-tpl-new">新建模板</button>
                    </div>
                    <div class="syfe-tpl__list" id="syfe-tpl-list"></div>
                </div>
                <div class="syfe-tpl__edit">
                    <textarea class="b3-text-field fn__flex-1" id="syfe-tpl-code" spellcheck="false" placeholder="选择左侧模板后在这里编辑…"></textarea>
                </div>
            </div>
            <div class="syfe-tpl__actions">
                <button class="b3-button b3-button--text" id="syfe-tpl-insert">插入到当前笔记</button>
                <button class="b3-button b3-button--outline" id="syfe-tpl-save">保存模板</button>
                <button class="b3-button b3-button--outline" id="syfe-tpl-close">关闭</button>
                <span class="syfe-tpl__status" id="syfe-tpl-status"></span>
            </div>
        </div>`,
        width: "860px",
        height: "620px",
    });
    const folderEl = dialog.element.querySelector("#syfe-tpl-folder") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-tpl-list") as HTMLElement;
    const codeEl = dialog.element.querySelector("#syfe-tpl-code") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-tpl-status") as HTMLElement;
    folderEl.value = config.folder;

    const renderList = () => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-tpl__empty">${config.folder ? "模板文件夹里没有 .md 文件" : "先选择模板文件夹"}</div>`;
            return;
        }
        for (const item of items) {
            const row = document.createElement("div");
            row.className = "syfe-tpl__item" + (current?.path === item.path ? " is-active" : "");
            row.textContent = item.name;
            row.title = item.path;
            row.addEventListener("click", () => void select(item));
            listEl.appendChild(row);
        }
    };
    const select = async (item: TemplateItem) => {
        current = item;
        renderList();
        try {
            codeEl.value = await readTextFile(item.path);
            statusEl.textContent = item.path;
        } catch (e) {
            codeEl.value = "";
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    };
    const refresh = async () => {
        statusEl.textContent = "扫描模板…";
        try {
            items = await listTemplates();
            if (current) current = items.find(i => i.path === current!.path) || null;
            if (!current && items.length) await select(items[0]);
            if (!items.length) {
                current = null;
                codeEl.value = "";
            }
            renderList();
            statusEl.textContent = items.length ? `共 ${items.length} 个模板` : "没有模板";
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
        }
    };
    const persistFolder = async () => {
        config.folder = folderEl.value.trim().replace(/[\\/]+$/, "");
        await saveConfig(plugin as any);
        await refresh();
    };

    (dialog.element.querySelector("#syfe-tpl-pick") as HTMLButtonElement).addEventListener("click", async () => {
        const picked = await showOpenDialog({properties: ["openDirectory"]});
        if (!picked) return;
        folderEl.value = picked;
        await persistFolder();
    });
    (dialog.element.querySelector("#syfe-tpl-refresh") as HTMLButtonElement).addEventListener("click", () => void persistFolder());
    (dialog.element.querySelector("#syfe-tpl-new") as HTMLButtonElement).addEventListener("click", async () => {
        if (!config.folder) {
            showMessage("先选择模板文件夹", 3000, "error");
            return;
        }
        let name = "新模板";
        let path = joinPath(config.folder, `${name}.md`);
        let i = 2;
        while (items.some(it => it.path === path)) {
            name = `新模板 ${i++}`;
            path = joinPath(config.folder, `${name}.md`);
        }
        try {
            await writeFile(path, "# {{title}}\n\n创建于 {{date}} {{time}}\n\n");
            await refresh();
            const created = items.find(it => it.path === path);
            if (created) await select(created);
        } catch (e) {
            showMessage(`新建模板失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-save") as HTMLButtonElement).addEventListener("click", async () => {
        if (!current) {
            showMessage("先选择一个模板", 3000, "error");
            return;
        }
        try {
            await writeFile(current.path, codeEl.value);
            statusEl.textContent = `已保存：${basename(current.path)}`;
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-insert") as HTMLButtonElement).addEventListener("click", () => {
        if (!current) {
            showMessage("先选择一个模板", 3000, "error");
            return;
        }
        void (async () => {
            const text = await expandTemplate(codeEl.value, plugin);
            if (insertMarkdownIntoVisibleTab(plugin as any, text)) {
                statusEl.textContent = "已插入当前笔记";
                dialog.destroy();
                return;
            }
            const cleanText = text.split(CURSOR_MARKER).join("");
            void navigator.clipboard?.writeText(cleanText).then(
                () => {
                    statusEl.textContent = "当前没有可编辑的 Markdown 页签，已复制到剪贴板";
                    showMessage("当前没有可编辑的 Markdown 页签，模板已复制到剪贴板", 4000);
                },
                () => showMessage("当前没有可编辑的 Markdown 页签，且复制失败", 4000, "error"),
            );
        })();
    });
    (dialog.element.querySelector("#syfe-tpl-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    renderList();
    if (config.folder) void refresh();
}
