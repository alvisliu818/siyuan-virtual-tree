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

interface FolderTemplateRule {
    folder: string;
    template: string;
}

interface TemplateConfig {
    folder: string;
    scriptsFolder: string;
    folderTemplates: FolderTemplateRule[];
}

interface TemplateItem {
    path: string;
    name: string;
}

const STORAGE_KEY = "templates.json";
let config: TemplateConfig = {folder: "", scriptsFolder: "", folderTemplates: []};
const AsyncFunction = (new Function("return (async function(){}).constructor")()) as new (...args: string[]) => (...args: any[]) => Promise<any>;

function normalizeConfig(raw: any): TemplateConfig {
    const src = typeof raw === "string" && raw.trim() ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw || {});
    const rules: FolderTemplateRule[] = Array.isArray(src?.folderTemplates)
        ? src.folderTemplates
            .filter((r: any) => r && typeof r === "object")
            .map((r: any) => ({
                folder: String(r.folder || "").trim().replace(/[\\/]+$/, ""),
                template: String(r.template || "").trim(),
            }))
            .filter((r: FolderTemplateRule) => r.folder && r.template)
        : [];
    return {
        folder: String(src?.folder || "").trim().replace(/[\\/]+$/, ""),
        scriptsFolder: String(src?.scriptsFolder || "").trim().replace(/[\\/]+$/, ""),
        folderTemplates: rules,
    };
}

export async function initTemplates(plugin: Plugin): Promise<void> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        config = raw ? normalizeConfig(raw) : {folder: "", scriptsFolder: "", folderTemplates: []};
    } catch (e) {
        console.warn("[syfe-tpl] 读取模板设置失败:", e);
        config = {folder: "", scriptsFolder: "", folderTemplates: []};
    }
}

async function saveConfig(plugin: Plugin): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify(config));
}

/** 精确判断文件是否存在：内核 getFile 缺文件返回 202（readTextFile 不会抛错），不能靠它判断。 */
async function fileExists(path: string): Promise<boolean> {
    if (!path.startsWith("/")) {
        try {
            await readTextFile(path);
            return true;
        } catch {
            return false;
        }
    }
    try {
        const token = (window as any)?.siyuan?.config?.system?.conf?.api?.token;
        const resp = await fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json", ...(token ? {Authorization: `Token ${token}`} : {})},
            body: JSON.stringify({path}),
        });
        return resp.status === 200;
    } catch {
        return false;
    }
}

async function listTemplates(): Promise<TemplateItem[]> {
    if (!config.folder) return [];
    const out: {path: string; name: string; size: number; updated: string}[] = [];
    await walkFiles(config.folder, out, {exts: new Set([".md"]), maxFiles: 2000, maxDirs: 400});
    return out
        .map(f => ({path: f.path, name: f.name.replace(/\.md$/i, "")}))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

/** 加载用户脚本文件夹里的 .js：支持 module.exports / exports，单函数或函数对象映射到 tp.user.<文件名>。 */
async function loadUserScripts(): Promise<Record<string, any>> {
    const out: Record<string, any> = {};
    if (!config.scriptsFolder) return out;
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    try {
        await walkFiles(config.scriptsFolder, files, {exts: new Set([".js"]), maxFiles: 500, maxDirs: 100});
    } catch {
        return out;
    }
    for (const file of files) {
        const key = file.name.replace(/\.js$/i, "");
        if (!key) continue;
        try {
            const code = await readTextFile(file.path);
            const moduleObj: {exports: any} = {exports: {}};
            const req = (s: string) => (window as any).require ? (window as any).require(s) : undefined;
            const runner = new AsyncFunction("require", "module", "exports", code);
            const ret = await runner(req, moduleObj, moduleObj.exports);
            let exported = moduleObj.exports;
            if (!exported || (typeof exported === "object" && Object.keys(exported).length === 0 && ret !== undefined)) exported = ret;
            if (exported && typeof exported === "object" && "default" in exported) exported = exported.default;
            if (typeof exported === "function") out[key] = exported;
            else if (exported && typeof exported === "object") {
                const obj: Record<string, any> = {};
                for (const [k, v] of Object.entries(exported)) {
                    if (typeof v === "function") obj[k] = v;
                }
                if (Object.keys(obj).length) out[key] = obj;
            }
        } catch (e) {
            console.warn(`[syfe-tpl] 加载用户脚本失败：${file.path}`, e);
        }
    }
    return out;
}

async function resolveFolderTemplate(path: string): Promise<TemplateItem | null> {
    const norm = String(path || "").replace(/\\/g, "/").replace(/\/+/g, "/");
    if (!norm) return null;
    let best: FolderTemplateRule | null = null;
    for (const rule of config.folderTemplates) {
        const folder = rule.folder.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
        if (!folder) continue;
        if (norm === folder || norm.startsWith(folder + "/")) {
            if (!best || folder.length > best.folder.length) best = rule;
        }
    }
    if (!best) return null;
    const templates = await listTemplates();
    const rawName = best.template.replace(/\\/g, "/");
    const cleanName = rawName.replace(/\.md$/i, "");
    return templates.find(t => t.path === rawName)
        || templates.find(t => t.name === cleanName)
        || templates.find(t => t.name.toLowerCase() === cleanName.toLowerCase())
        || templates.find(t => t.path.endsWith("/" + cleanName + ".md"))
        || null;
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

function buildTp(active: ActiveTemplateFile = {path: "", text: "", frontmatter: {}, tags: []}, userScripts: Record<string, any> = {}): any {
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
        if (!(await fileExists(targetPath))) throw new Error(`模板不存在：${name}`);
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
            exists: async (ref: unknown) => {
                const raw = String(ref ?? "").trim();
                if (!raw) return false;
                const target = raw.startsWith("/") ? raw : joinPath(activeFolder || config.folder || "/data", raw);
                try {
                    return await fileExists(target);
                } catch {
                    return false;
                }
            },
        },
        frontmatter: active.frontmatter,
        user: userScripts,
        web: {
            request: async (url: unknown, method?: unknown, body?: unknown, headers?: unknown): Promise<string> => {
                const ctrl = new AbortController();
                const timer = window.setTimeout(() => ctrl.abort(), 15000);
                try {
                    const init: RequestInit = {method: String(method || "GET").toUpperCase(), signal: ctrl.signal};
                    if (headers && typeof headers === "object") init.headers = headers as Record<string, string>;
                    if (body != null && init.method !== "GET" && init.method !== "HEAD") init.body = typeof body === "string" ? body : JSON.stringify(body);
                    const resp = await fetch(String(url || ""), init);
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    return await resp.text();
                } finally {
                    window.clearTimeout(timer);
                }
            },
            daily_quote: async (): Promise<string> => {
                const ctrl = new AbortController();
                const timer = window.setTimeout(() => ctrl.abort(), 10000);
                try {
                    const resp = await fetch("https://zenquotes.io/api/random", {signal: ctrl.signal});
                    const arr = await resp.json();
                    if (Array.isArray(arr) && arr[0]?.q) return `${arr[0].q} — ${arr[0].a || "Unknown"}`;
                    throw new Error("返回格式异常");
                } finally {
                    window.clearTimeout(timer);
                }
            },
            random_picture: (size = "1024x768"): string => {
                const dim = String(size || "1024x768").replace(/[^\dx]/gi, "") || "1024x768";
                return `https://picsum.photos/${dim}?random=${Date.now()}`;
            },
        },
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
// 否则 <%* await ... %> 会报 "await is only valid in async functions"（AsyncFunction 在文件顶部定义）。
const CURSOR_MARKER = "\uE000SYFE_CURSOR\uE000";

/** Templater 兼容：支持 {{变量}}、<% ... %> 表达式、<%= ... %> 输出与 <%* ... %> JS 语句（可 await、可写 tR）。 */
async function expandTemplate(raw: string, plugin?: any, activeOverride?: ActiveTemplateFile): Promise<string> {
    let text = raw;
    const active = activeOverride || getActiveTemplateFile(plugin);
    const title = active.path ? basename(active.path).replace(/\.md$/i, "") : activeTabTitle();
    // Obsidian 核心模板变量
    text = text.replace(/\{\{\s*title\s*\}\}/gi, title);
    text = text.replace(/\{\{\s*date(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "YYYY-MM-DD")));
    text = text.replace(/\{\{\s*time(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "HH:mm")));
    const userScripts = await loadUserScripts();
    const tp = buildTp(active, userScripts);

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
            <div class="syfe-tpl__hint">模板是模板文件夹下的 Markdown 文件。支持 {{title}}、{{date}}、{{time}} 与 &lt;% tp.date.now("YYYY-MM-DD") %&gt;、tp.date.weekday、tp.file.title/folder/path/tags/include/frontmatter/exists、tp.frontmatter、tp.file.cursor()、tp.user.*（用户脚本）、tp.web.request/daily_quote/random_picture、tp.system.prompt/suggester/clipboard；支持 &lt;%* %&gt; JS 语句块（可 await、tR 累积输出）与 &lt;%= %&gt; 表达式输出。文件夹模板可按路径前缀在新建笔记时自动套用。</div>
            <div class="syfe-tpl__folder">
                <span>模板文件夹</span>
                <input class="b3-text-field fn__flex-1" id="syfe-tpl-folder" placeholder="选择一个存放 .md 模板的文件夹" />
                <button class="b3-button b3-button--outline" id="syfe-tpl-pick">选择…</button>
                <button class="b3-button b3-button--text" id="syfe-tpl-refresh">刷新</button>
            </div>
            <div class="syfe-tpl__folder">
                <span>用户脚本</span>
                <input class="b3-text-field fn__flex-1" id="syfe-tpl-scripts-folder" placeholder="存放 .js 脚本的文件夹，脚本导出函数到 tp.user.文件名" />
                <button class="b3-button b3-button--outline" id="syfe-tpl-scripts-pick">选择…</button>
                <button class="b3-button b3-button--text" id="syfe-tpl-scripts-new">新建脚本</button>
            </div>
            <div class="syfe-tpl__rules-wrap">
                <div class="syfe-tpl__rules-head">
                    <span>文件夹模板（新建到匹配路径前缀时套用）</span>
                    <button class="b3-button b3-button--text" id="syfe-tpl-rule-add">+ 规则</button>
                </div>
                <div class="syfe-tpl__rules" id="syfe-tpl-rules"></div>
                <div class="syfe-tpl__create">
                    <span>新建笔记</span>
                    <input class="b3-text-field fn__flex-1" id="syfe-tpl-create-path" placeholder="目标路径，如 /data/notes/新笔记.md" />
                    <button class="b3-button b3-button--outline" id="syfe-tpl-create-btn">按规则新建</button>
                </div>
                <datalist id="syfe-tpl-template-names"></datalist>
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
        width: "900px",
        height: "760px",
    });
    const folderEl = dialog.element.querySelector("#syfe-tpl-folder") as HTMLInputElement;
    const scriptsFolderEl = dialog.element.querySelector("#syfe-tpl-scripts-folder") as HTMLInputElement;
    const rulesEl = dialog.element.querySelector("#syfe-tpl-rules") as HTMLElement;
    const namesEl = dialog.element.querySelector("#syfe-tpl-template-names") as HTMLDataListElement;
    const createPathEl = dialog.element.querySelector("#syfe-tpl-create-path") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-tpl-list") as HTMLElement;
    const codeEl = dialog.element.querySelector("#syfe-tpl-code") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-tpl-status") as HTMLElement;
    folderEl.value = config.folder;
    scriptsFolderEl.value = config.scriptsFolder;

    const renderNames = () => {
        namesEl.innerHTML = items.map(it => `<option value="${it.name.replace(/"/g, "&quot;")}"></option>`).join("");
    };
    const renderRules = () => {
        rulesEl.innerHTML = "";
        if (!config.folderTemplates.length) {
            rulesEl.innerHTML = `<div class="syfe-tpl__empty">暂无规则，点「+ 规则」添加：目标路径位于左侧文件夹时使用右侧模板。</div>`;
            return;
        }
        config.folderTemplates.forEach((rule, idx) => {
            const row = document.createElement("div");
            row.className = "syfe-tpl__rule";
            const folderInput = document.createElement("input");
            folderInput.className = "b3-text-field fn__flex-1";
            folderInput.placeholder = "/data/notes（含子文件夹）";
            folderInput.value = rule.folder;
            const tplInput = document.createElement("input");
            tplInput.className = "b3-text-field fn__flex-1";
            tplInput.placeholder = "模板名（来自模板文件夹）";
            tplInput.setAttribute("list", "syfe-tpl-template-names");
            tplInput.value = rule.template;
            const del = document.createElement("button");
            del.className = "b3-button b3-button--text";
            del.textContent = "删除";
            const persist = async () => {
                rule.folder = folderInput.value.trim().replace(/[\\/]+$/, "");
                rule.template = tplInput.value.trim();
                await saveConfig(plugin as any);
            };
            folderInput.addEventListener("change", () => void persist());
            tplInput.addEventListener("change", () => void persist());
            del.addEventListener("click", async () => {
                config.folderTemplates.splice(idx, 1);
                await saveConfig(plugin as any);
                renderRules();
            });
            row.appendChild(folderInput);
            row.appendChild(tplInput);
            row.appendChild(del);
            rulesEl.appendChild(row);
        });
    };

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
            renderNames();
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
    (dialog.element.querySelector("#syfe-tpl-scripts-pick") as HTMLButtonElement).addEventListener("click", async () => {
        const picked = await showOpenDialog({properties: ["openDirectory"]});
        if (!picked) return;
        scriptsFolderEl.value = picked;
        config.scriptsFolder = picked.trim().replace(/[\\/]+$/, "");
        await saveConfig(plugin as any);
        const scripts = await loadUserScripts();
        const count = Object.keys(scripts).length;
        statusEl.textContent = count ? `用户脚本文件夹已保存，已加载 ${count} 个脚本` : "用户脚本文件夹已保存（没有找到可加载的 .js 脚本）";
    });
    scriptsFolderEl.addEventListener("change", async () => {
        config.scriptsFolder = scriptsFolderEl.value.trim().replace(/[\\/]+$/, "");
        await saveConfig(plugin as any);
    });
    (dialog.element.querySelector("#syfe-tpl-scripts-new") as HTMLButtonElement).addEventListener("click", async () => {
        if (!config.scriptsFolder) {
            showMessage("先选择用户脚本文件夹", 3000, "error");
            return;
        }
        let path = joinPath(config.scriptsFolder, "user-script.js");
        let i = 2;
        while (await fileExists(path)) {
            path = joinPath(config.scriptsFolder, `user-script-${i++}.js`);
        }
        try {
            await writeFile(path, "// 在模板中通过 tp.user.<文件名>.<函数名>(...) 调用\nmodule.exports = {\n    hello: (name) => `你好，${name || \"世界\"}！`,\n};\n");
            statusEl.textContent = `已新建用户脚本：${basename(path)}`;
        } catch (e) {
            showMessage(`新建用户脚本失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-rule-add") as HTMLButtonElement).addEventListener("click", async () => {
        config.folderTemplates.push({folder: "", template: ""});
        renderRules();
        const inputs = rulesEl.querySelectorAll<HTMLInputElement>(".syfe-tpl__rule input");
        inputs[inputs.length - 2]?.focus();
    });
    (dialog.element.querySelector("#syfe-tpl-create-btn") as HTMLButtonElement).addEventListener("click", async () => {
        let path = createPathEl.value.trim().replace(/\\/g, "/");
        if (!path) {
            showMessage("请输入目标笔记路径", 3000, "error");
            return;
        }
        if (!path.startsWith("/")) path = "/" + path;
        if (!/\.md$/i.test(path)) path += ".md";
        const tpl = await resolveFolderTemplate(path);
        if (!tpl) {
            showMessage("没有匹配的文件夹模板规则（请先添加规则并填写模板名）", 4000, "error");
            return;
        }
        try {
            if (await fileExists(path)) {
                showMessage(`文件已存在：${path}`, 3000, "error");
                return;
            }
            const raw = await readTextFile(tpl.path);
            const targetActive: ActiveTemplateFile = {path, text: "", frontmatter: {}, tags: []};
            const text = (await expandTemplate(raw, plugin, targetActive)).split(CURSOR_MARKER).join("");
            await writeFile(path, text);
            statusEl.textContent = `已按模板「${tpl.name}」新建：${path}`;
            showMessage(`已新建：${path}`, 3000);
            createPathEl.value = "";
            try {
                (plugin as any).openFile?.(path);
            } catch {
                // 打开失败不影响已创建文件
            }
        } catch (e) {
            showMessage(`按规则新建失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    renderList();
    renderRules();
    if (config.folder) void refresh();
}

export interface QuickAddTemplateItem {
    path: string;
    name: string;
}

/** QuickAdd 模板模式：列出模板文件夹下的 Markdown 模板。 */
export async function listTemplatesForQuickAdd(): Promise<QuickAddTemplateItem[]> {
    return listTemplates();
}

/** QuickAdd 模板模式：按目标路径渲染模板（支持 Templater 语法与 tp.file.title）。 */
export async function renderTemplateForQuickAdd(templatePath: string, plugin: any, targetPath: string): Promise<string> {
    const raw = await readTextFile(templatePath);
    const active: ActiveTemplateFile = {path: targetPath, text: "", frontmatter: {}, tags: []};
    const out = await expandTemplate(raw, plugin, active);
    return out.split(CURSOR_MARKER).join("");
}
