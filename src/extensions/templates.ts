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
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";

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

function expandTemplate(raw: string): string {
    let text = raw;
    // Obsidian 核心模板变量
    text = text.replace(/\{\{\s*title\s*\}\}/gi, activeTabTitle());
    text = text.replace(/\{\{\s*date(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "YYYY-MM-DD")));
    text = text.replace(/\{\{\s*time(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "HH:mm")));
    // Templater 常用表达式；不执行任意 JS（<%* %>），原样保留，避免模板变成脚本执行入口
    text = text.replace(/<%\s*([\s\S]*?)\s*%>/g, (whole, exprRaw) => {
        const expr = String(exprRaw || "").trim();
        if (!expr || expr.startsWith("*")) return whole;
        let m = /^tp\.date\.(?:now|today)\(\s*["']([^"']+)["']\s*\)$/.exec(expr);
        if (m) return fmtDate(m[1]);
        if (/^tp\.date\.(?:now|today)\(\s*\)$/.test(expr)) return fmtDate("YYYY-MM-DD");
        if (/^tp\.file\.title(?:\s*\(\s*\))?$/.test(expr)) return activeTabTitle();
        if (/^tp\.file\.folder(?:\s*\(\s*\))?$/.test(expr)) return dirname(config.folder || "");
        if (/^tp\.file\.path(?:\s*\(\s*\))?$/.test(expr)) return config.folder;
        m = /^tp\.system\.prompt\(\s*["']([^"']*)["'](?:\s*,\s*["']([^"']*)["'])?\s*\)$/.exec(expr);
        if (m) {
            const answer = window.prompt(m[1] || "请输入", m[2] || "");
            return answer == null ? "" : answer;
        }
        return whole;
    });
    return text;
}

export async function openTemplatesDialog(plugin: Plugin): Promise<void> {
    let items: TemplateItem[] = [];
    let current: TemplateItem | null = null;
    const dialog = new Dialog({
        title: "模板（Templater）",
        content: `<div class="b3-dialog__content syfe-tpl">
            <div class="syfe-tpl__hint">模板是模板文件夹下的 Markdown 文件。支持 {{title}}、{{date}}、{{time}} 与 &lt;% tp.date.now("YYYY-MM-DD") %&gt;、&lt;% tp.file.title %&gt;、&lt;% tp.system.prompt("提示") %&gt;；&lt;%* %&gt; 脚本不执行，原样保留。</div>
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
        const text = expandTemplate(codeEl.value);
        if (insertMarkdownIntoVisibleTab(plugin as any, text)) {
            statusEl.textContent = "已插入当前笔记";
            dialog.destroy();
            return;
        }
        void navigator.clipboard?.writeText(text).then(
            () => {
                statusEl.textContent = "当前没有可编辑的 Markdown 页签，已复制到剪贴板";
                showMessage("当前没有可编辑的 Markdown 页签，模板已复制到剪贴板", 4000);
            },
            () => showMessage("当前没有可编辑的 Markdown 页签，且复制失败", 4000, "error"),
        );
    });
    (dialog.element.querySelector("#syfe-tpl-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    renderList();
    if (config.folder) void refresh();
}
