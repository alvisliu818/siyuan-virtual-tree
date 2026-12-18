// CSS 片段：从 Obsidian css-editor 模块迁移的外观能力。
// - 片段保存在插件数据目录 css-snippets.json；
// - 启用后注入 <style>，立即作用于思源界面；
// - 不依赖第三方编辑器，设置对话框里直接编辑源码。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";

export interface CssSnippet {
    id: string;
    name: string;
    code: string;
    enabled: boolean;
    updatedAt: number;
}

const STORAGE_KEY = "css-snippets.json";
let snippets: CssSnippet[] = [];
let saver: ((data: string) => Promise<void>) | null = null;

function newId(): string {
    return `css-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function styleId(id: string): string {
    return `syfe-css-snippet-${id}`;
}

export function getCssSnippets(): CssSnippet[] {
    return snippets.map(s => ({...s}));
}

export async function initCssSnippets(plugin: Plugin): Promise<void> {
    saver = (data: string) => plugin.saveData(STORAGE_KEY, data);
    snippets = [];
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed?.snippets)) {
                snippets = parsed.snippets.filter((s: any) => s && typeof s.id === "string").map((s: any) => ({
                    id: s.id,
                    name: String(s.name || "未命名片段"),
                    code: String(s.code || ""),
                    enabled: s.enabled !== false,
                    updatedAt: Number(s.updatedAt) || Date.now(),
                }));
            }
        }
    } catch (e) {
        console.warn("[syfe-css] 读取 CSS 片段失败:", e);
        snippets = [];
    }
    applyCssSnippets();
}

export async function saveCssSnippets(plugin: Plugin, next: CssSnippet[]): Promise<void> {
    snippets = next.map(s => ({...s, updatedAt: Date.now()}));
    if (saver) await saver(JSON.stringify({snippets}));
    applyCssSnippets();
}

/** 新建一个空片段并落盘，返回片段本体（供快速切换器 Shift+Enter 使用）。 */
export async function createCssSnippet(plugin: Plugin, name = "未命名片段"): Promise<CssSnippet> {
    const item: CssSnippet = {id: newId(), name, code: "", enabled: true, updatedAt: Date.now()};
    await saveCssSnippets(plugin, [...getCssSnippets(), item]);
    return item;
}

export async function toggleCssSnippet(plugin: Plugin, id: string): Promise<boolean | null> {
    const list = getCssSnippets();
    const item = list.find(s => s.id === id);
    if (!item) return null;
    item.enabled = !item.enabled;
    await saveCssSnippets(plugin, list);
    return item.enabled;
}

export async function deleteCssSnippet(plugin: Plugin, id: string): Promise<boolean> {
    const list = getCssSnippets();
    if (!list.some(s => s.id === id)) return false;
    await saveCssSnippets(plugin, list.filter(s => s.id !== id));
    return true;
}

/** 重新注入所有启用片段；删除旧节点，避免切换开关后残留。 */
export function applyCssSnippets(): void {
    document.querySelectorAll("style[data-syfe-css-snippet]").forEach(el => el.remove());
    for (const snippet of snippets) {
        if (!snippet.enabled || !snippet.code.trim()) continue;
        const el = document.createElement("style");
        el.id = styleId(snippet.id);
        el.dataset.syfeCssSnippet = snippet.id;
        el.textContent = snippet.code;
        document.head.appendChild(el);
    }
}

function esc(s: string): string {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openCssSnippetsDialog(plugin: Plugin, focusId?: string): void {
    let list = getCssSnippets();
    let current: CssSnippet | null = (focusId && list.find(s => s.id === focusId)) || list[0] || null;
    const dialog = new Dialog({
        title: "CSS 片段",
        content: `<div class="b3-dialog__content syfe-cssdlg">
            <div class="syfe-cssdlg__hint">片段会立即注入思源界面；仅影响外观，不改文档内容。新建/修改后点「保存并应用」生效。</div>
            <div class="syfe-cssdlg__body">
                <div class="syfe-cssdlg__side">
                    <div class="syfe-cssdlg__side-actions">
                        <button class="b3-button b3-button--outline" id="syfe-css-new">新建</button>
                        <button class="b3-button b3-button--text" id="syfe-css-del">删除</button>
                    </div>
                    <div class="syfe-cssdlg__list" id="syfe-css-list"></div>
                </div>
                <div class="syfe-cssdlg__edit">
                    <label class="syfe-cssdlg__row"><span>名称</span><input id="syfe-css-name" class="b3-text-field fn__flex-1" /></label>
                    <label class="syfe-cssdlg__row"><span>启用</span><input id="syfe-css-enabled" type="checkbox" class="b3-switch" /></label>
                    <textarea id="syfe-css-code" class="b3-text-field fn__flex-1" spellcheck="false" placeholder="/* 例如：.protyle-wysiwyg { line-height: 1.8; } */"></textarea>
                </div>
            </div>
            <div class="syfe-cssdlg__actions">
                <button class="b3-button b3-button--text" id="syfe-css-save">保存并应用</button>
                <button class="b3-button b3-button--outline" id="syfe-css-cancel">取消</button>
                <span class="syfe-cssdlg__status" id="syfe-css-status"></span>
            </div>
        </div>`,
        width: "820px",
        height: "600px",
    });
    const listEl = dialog.element.querySelector("#syfe-css-list") as HTMLElement;
    const nameEl = dialog.element.querySelector("#syfe-css-name") as HTMLInputElement;
    const enabledEl = dialog.element.querySelector("#syfe-css-enabled") as HTMLInputElement;
    const codeEl = dialog.element.querySelector("#syfe-css-code") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-css-status") as HTMLElement;

    const persistCurrent = () => {
        if (!current) return;
        const item = list.find(s => s.id === current!.id);
        if (!item) return;
        item.name = nameEl.value.trim() || "未命名片段";
        item.enabled = enabledEl.checked;
        item.code = codeEl.value;
        if (!item.updatedAt) item.updatedAt = Date.now();
    };
    const loadCurrent = () => {
        const disabled = !current;
        nameEl.disabled = disabled;
        enabledEl.disabled = disabled;
        codeEl.disabled = disabled;
        if (!current) {
            nameEl.value = "";
            enabledEl.checked = false;
            codeEl.value = "";
            return;
        }
        nameEl.value = current.name;
        enabledEl.checked = current.enabled;
        codeEl.value = current.code;
    };
    const renderList = () => {
        listEl.innerHTML = "";
        if (!list.length) {
            listEl.innerHTML = `<div class="syfe-cssdlg__empty">还没有片段</div>`;
            current = null;
            loadCurrent();
            return;
        }
        if (!current || !list.some(s => s.id === current!.id)) current = list[0];
        for (const s of list) {
            const row = document.createElement("div");
            row.className = "syfe-cssdlg__item" + (current && current.id === s.id ? " syfe-cssdlg__item--active" : "");
            row.dataset.id = s.id;
            row.innerHTML = `<span class="syfe-cssdlg__dot ${s.enabled ? "is-on" : ""}"></span><span class="syfe-cssdlg__name">${esc(s.name)}</span>`;
            row.addEventListener("click", () => {
                persistCurrent();
                current = s;
                renderList();
                loadCurrent();
            });
            listEl.appendChild(row);
        }
        loadCurrent();
    };
    nameEl.addEventListener("input", persistCurrent);
    enabledEl.addEventListener("change", persistCurrent);
    codeEl.addEventListener("input", persistCurrent);
    dialog.element.querySelector("#syfe-css-new")?.addEventListener("click", () => {
        persistCurrent();
        const item: CssSnippet = {id: newId(), name: "未命名片段", code: "", enabled: true, updatedAt: Date.now()};
        list.push(item);
        current = item;
        renderList();
        nameEl.focus();
        nameEl.select();
    });
    dialog.element.querySelector("#syfe-css-del")?.addEventListener("click", () => {
        if (!current) return;
        if (!window.confirm(`删除 CSS 片段「${current.name}」？`)) return;
        list = list.filter(s => s.id !== current!.id);
        current = list[0] || null;
        renderList();
    });
    dialog.element.querySelector("#syfe-css-save")?.addEventListener("click", async () => {
        persistCurrent();
        statusEl.textContent = "保存中…";
        try {
            await saveCssSnippets(plugin, list);
            statusEl.textContent = "已应用";
            showMessage("CSS 片段已应用", 1800, "info");
            dialog.destroy();
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    });
    dialog.element.querySelector("#syfe-css-cancel")?.addEventListener("click", () => dialog.destroy());
    renderList();
}


// ===== 快速切换器（css-editor 的 quick switcher 移植）=====
// ↑↓ 选择、Enter 编辑、Shift+Enter 新建、Tab 启用/停用、Ctrl/Cmd+Delete 删除、Esc 关闭。
export function openCssSnippetSwitcher(plugin: Plugin): void {
    let list = getCssSnippets();
    let query = "";
    let active = 0;

    const dialog = new Dialog({
        title: "CSS 片段快速切换",
        content: `<div class="b3-dialog__content syfe-csssw">
            <input class="b3-text-field syfe-csssw__search" id="syfe-csssw-search" placeholder="搜索片段名称或内容…" />
            <div class="syfe-csssw__list" id="syfe-csssw-list"></div>
            <div class="syfe-csssw__hint">↑↓ 选择 · Enter 编辑 · Shift+Enter 新建 · Tab 启用/停用 · Ctrl+Delete 删除 · Esc 关闭</div>
        </div>`,
        width: "640px",
        height: "520px",
    });
    const searchEl = dialog.element.querySelector("#syfe-csssw-search") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-csssw-list") as HTMLElement;

    const filtered = () => {
        const q = query.trim().toLowerCase();
        if (!q) return list;
        return list.filter(s => s.name.toLowerCase().includes(q) || s.code.toLowerCase().includes(q));
    };

    const openEditor = (id: string) => {
        dialog.destroy();
        openCssSnippetsDialog(plugin, id);
    };

    const render = () => {
        const items = filtered();
        active = Math.max(0, Math.min(items.length - 1, active));
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-csssw__empty">${list.length ? "没有匹配的片段" : "还没有片段，按 Shift+Enter 新建"}</div>`;
            return;
        }
        items.forEach((s, i) => {
            const row = document.createElement("div");
            row.className = "syfe-csssw__row" + (i === active ? " is-active" : "");
            row.dataset.id = s.id;
            row.innerHTML = `<span class="syfe-csssw__dot ${s.enabled ? "is-on" : ""}"></span>
                <span class="syfe-csssw__name">${esc(s.name)}</span>
                <span class="syfe-csssw__meta">${s.code.trim() ? `${s.code.split(/\r?\n/).length} 行` : "空"}</span>`;
            row.addEventListener("mouseenter", () => {
                active = i;
                render();
            });
            row.addEventListener("click", () => openEditor(s.id));
            listEl.appendChild(row);
        });
    };

    searchEl.addEventListener("input", () => {
        query = searchEl.value;
        active = 0;
        render();
    });

    dialog.element.addEventListener("keydown", (e: KeyboardEvent) => {
        const items = filtered();
        if (e.key === "ArrowDown") {
            e.preventDefault();
            active = Math.min(items.length - 1, active + 1);
            render();
            return;
        }
        if (e.key === "ArrowUp") {
            e.preventDefault();
            active = Math.max(0, active - 1);
            render();
            return;
        }
        if (e.key === "Enter" && e.shiftKey) {
            e.preventDefault();
            void createCssSnippet(plugin).then(item => openEditor(item.id));
            return;
        }
        if (e.key === "Enter") {
            e.preventDefault();
            const item = items[active];
            if (item) openEditor(item.id);
            return;
        }
        if (e.key === "Tab") {
            e.preventDefault();
            const item = items[active];
            if (!item) return;
            void toggleCssSnippet(plugin, item.id).then(() => {
                list = getCssSnippets();
                render();
            });
            return;
        }
        if (e.key === "Delete" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            const item = items[active];
            if (!item) return;
            if (!window.confirm(`删除 CSS 片段「${item.name}」？`)) return;
            void deleteCssSnippet(plugin, item.id).then(() => {
                list = getCssSnippets();
                render();
            });
        }
    });

    render();
    window.setTimeout(() => searchEl.focus(), 30);
}
