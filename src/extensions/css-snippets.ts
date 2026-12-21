// CSS 片段：从 Obsidian css-editor 模块迁移的外观能力。
// - 片段保存在插件数据目录 css-snippets.json；
// - 启用后注入 <style>，立即作用于思源界面；
// - 不依赖第三方编辑器，设置对话框里直接编辑源码。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {Compartment, EditorState} from "@codemirror/state";
import {
    EditorView,
    drawSelection,
    highlightActiveLine,
    highlightActiveLineGutter,
    keymap,
    lineNumbers,
} from "@codemirror/view";
import {defaultKeymap, history, historyKeymap, indentWithTab} from "@codemirror/commands";
import {
    autocompletion,
    closeBrackets,
    closeBracketsKeymap,
    completionKeymap,
} from "@codemirror/autocomplete";
import {
    createCssEditorTestApi,
    createCssVimExtension,
    cssCompletionSource,
    cssLanguage,
    cssSyntaxHighlighting,
    getLastCssEditorApi,
    setLastCssEditorApi,
    type CssVimState,
} from "../utils/css-editor";

export interface CssSnippet {
    id: string;
    name: string;
    code: string;
    enabled: boolean;
    updatedAt: number;
}

const STORAGE_KEY = "css-snippets.json";
const ACTIVE_KEY = "syfe-css-active-snippet-v1";
let snippets: CssSnippet[] = [];
let saver: ((data: string) => Promise<void>) | null = null;
let activeSnippetId: string | null = null;

function loadActiveSnippetId(): string | null {
    try {
        return localStorage.getItem(ACTIVE_KEY);
    } catch {
        return null;
    }
}

function setActiveSnippetId(id: string | null): void {
    activeSnippetId = id;
    try {
        if (id) localStorage.setItem(ACTIVE_KEY, id);
        else localStorage.removeItem(ACTIVE_KEY);
    } catch {
        // ignore storage failures
    }
}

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
    activeSnippetId = loadActiveSnippetId();
    if (!activeSnippetId || !snippets.some(s => s.id === activeSnippetId)) {
        setActiveSnippetId(snippets[0]?.id || null);
    }
    applyCssSnippets();
}

export function getActiveCssSnippet(): CssSnippet | null {
    if (!activeSnippetId) return null;
    const item = snippets.find(s => s.id === activeSnippetId);
    return item ? {...item} : null;
}

export async function toggleActiveCssSnippet(plugin: Plugin): Promise<{item: CssSnippet; enabled: boolean} | null> {
    const active = getActiveCssSnippet();
    if (!active) return null;
    const enabled = await toggleCssSnippet(plugin, active.id);
    if (enabled === null) return null;
    return {item: active, enabled};
}

export async function deleteActiveCssSnippet(plugin: Plugin): Promise<CssSnippet | null> {
    const active = getActiveCssSnippet();
    if (!active) return null;
    const ok = await deleteCssSnippet(plugin, active.id);
    if (!ok) return null;
    const next = getCssSnippets()[0] || null;
    setActiveSnippetId(next ? next.id : null);
    return active;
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
    const next = list.filter(s => s.id !== id);
    await saveCssSnippets(plugin, next);
    if (activeSnippetId === id) {
        const replacement = getCssSnippets()[0] || null;
        setActiveSnippetId(replacement ? replacement.id : null);
    }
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
    if (current) setActiveSnippetId(current.id);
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
                    <label class="syfe-cssdlg__row">
                        <span>Vim 模式</span>
                        <input id="syfe-css-vim" type="checkbox" class="b3-switch" />
                        <span class="syfe-cssdlg__mode" id="syfe-css-mode">普通编辑</span>
                        <span class="syfe-cssdlg__kbd-hint">Ctrl+Space 补全 · i 插入 · Esc 普通 · :w 保存</span>
                    </label>
                    <div id="syfe-css-editor" class="syfe-cssdlg__editor"></div>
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
    const vimEl = dialog.element.querySelector("#syfe-css-vim") as HTMLInputElement;
    const modeEl = dialog.element.querySelector("#syfe-css-mode") as HTMLElement;
    const editorHost = dialog.element.querySelector("#syfe-css-editor") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-css-status") as HTMLElement;

    const VIM_PREF_KEY = "syfe-css-editor-vim-v1";
    const readVimPref = (): boolean => {
        try {
            return localStorage.getItem(VIM_PREF_KEY) === "1";
        } catch {
            return false;
        }
    };
    let currentCode = current?.code || "";
    let vimEnabled = readVimPref();
    const vimState: CssVimState = {enabled: vimEnabled, mode: "normal"};
    const editableCompartment = new Compartment();
    const vimCompartment = new Compartment();
    let saveHandler: (() => void) | null = null;
    const updateModeLabel = () => {
        if (!modeEl) return;
        modeEl.textContent = !vimEnabled ? "普通编辑" : vimState.mode === "insert" ? "-- INSERT --" : "-- NORMAL --";
    };
    const vimExtension = () => vimEnabled
        ? createCssVimExtension({
            state: vimState,
            onModeChange: updateModeLabel,
            onSave: () => saveHandler?.(),
            onClose: () => dialog.destroy(),
        })
        : [];
    const editorTheme = EditorView.theme({
        "&": {
            height: "100%",
            fontSize: "13px",
            backgroundColor: "var(--b3-theme-background)",
            color: "var(--b3-theme-on-background)",
        },
        ".cm-scroller": {
            overflow: "auto",
            fontFamily: "var(--b3-font-family-code)",
            lineHeight: "1.55",
        },
        ".cm-gutters": {
            backgroundColor: "var(--b3-theme-surface)",
            color: "var(--b3-theme-on-surface)",
            borderRight: "1px solid var(--b3-border-color)",
        },
        ".cm-content": {padding: "6px 0"},
        "&.cm-focused": {outline: "none"},
        ".cm-activeLine": {backgroundColor: "var(--b3-list-hover)"},
        ".cm-activeLineGutter": {backgroundColor: "var(--b3-list-hover)"},
    });
    const persistCurrent = () => {
        if (!current) return;
        const item = list.find(s => s.id === current!.id);
        if (!item) return;
        item.name = nameEl.value.trim() || "未命名片段";
        item.enabled = enabledEl.checked;
        item.code = currentCode;
        if (!item.updatedAt) item.updatedAt = Date.now();
    };
    const editor = new EditorView({
        state: EditorState.create({
            doc: current?.code || "",
            extensions: [
                lineNumbers(),
                highlightActiveLineGutter(),
                highlightActiveLine(),
                drawSelection(),
                history(),
                closeBrackets(),
                editorTheme,
                cssLanguage,
                cssSyntaxHighlighting,
                autocompletion({override: [cssCompletionSource], activateOnTyping: true}),
                keymap.of([
                    ...closeBracketsKeymap,
                    ...defaultKeymap,
                    ...historyKeymap,
                    ...completionKeymap,
                    indentWithTab,
                ]),
                EditorView.updateListener.of((update) => {
                    if (!update.docChanged) return;
                    currentCode = update.state.doc.toString();
                    persistCurrent();
                }),
                editableCompartment.of(EditorView.editable.of(!!current)),
                vimCompartment.of(vimExtension()),
            ],
        }),
        parent: editorHost,
    });
    vimEl.checked = vimEnabled;
    updateModeLabel();

    const applyVimEnabled = (enabled: boolean) => {
        vimEnabled = enabled;
        vimState.enabled = enabled;
        vimState.mode = "normal";
        vimEl.checked = enabled;
        try {
            localStorage.setItem(VIM_PREF_KEY, enabled ? "1" : "0");
        } catch {
            // ignore
        }
        editor.dispatch({effects: vimCompartment.reconfigure(vimExtension())});
        updateModeLabel();
    };
    vimEl.addEventListener("change", () => applyVimEnabled(vimEl.checked));

    const testApi = createCssEditorTestApi({
        view: editor,
        getVimEnabled: () => vimEnabled,
        setVimEnabled: (enabled: boolean) => applyVimEnabled(enabled),
        getVimMode: () => vimEnabled ? vimState.mode : "insert",
    });
    setLastCssEditorApi(testApi);
    const originalDestroy = dialog.destroy.bind(dialog);
    (dialog as any).destroy = () => {
        try {
            if (getLastCssEditorApi() === testApi) setLastCssEditorApi(null);
        } catch {
            // ignore
        }
        try {
            editor.destroy();
        } catch {
            // ignore
        }
        originalDestroy();
    };

    const loadCurrent = () => {
        const disabled = !current;
        nameEl.disabled = disabled;
        enabledEl.disabled = disabled;
        vimEl.disabled = disabled;
        const nextCode = current ? current.code : "";
        currentCode = nextCode;
        if (editor.state.doc.toString() !== nextCode) {
            editor.dispatch({changes: {from: 0, to: editor.state.doc.length, insert: nextCode}});
        }
        editor.dispatch({effects: editableCompartment.reconfigure(EditorView.editable.of(!disabled))});
        if (!current) {
            nameEl.value = "";
            enabledEl.checked = false;
            return;
        }
        nameEl.value = current.name;
        enabledEl.checked = current.enabled;
    };
    const renderList = () => {
        listEl.innerHTML = "";
        if (!list.length) {
            listEl.innerHTML = `<div class="syfe-cssdlg__empty">还没有片段</div>`;
            current = null;
            setActiveSnippetId(null);
            loadCurrent();
            return;
        }
        if (!current || !list.some(s => s.id === current!.id)) current = list[0];
        setActiveSnippetId(current.id);
        for (const s of list) {
            const row = document.createElement("div");
            row.className = "syfe-cssdlg__item" + (current && current.id === s.id ? " syfe-cssdlg__item--active" : "");
            row.dataset.id = s.id;
            row.innerHTML = `<span class="syfe-cssdlg__dot ${s.enabled ? "is-on" : ""}"></span><span class="syfe-cssdlg__name">${esc(s.name)}</span>`;
            row.addEventListener("click", () => {
                persistCurrent();
                current = s;
                setActiveSnippetId(current.id);
                renderList();
                loadCurrent();
            });
            listEl.appendChild(row);
        }
        loadCurrent();
    };
    nameEl.addEventListener("input", persistCurrent);
    enabledEl.addEventListener("change", persistCurrent);
    dialog.element.querySelector("#syfe-css-new")?.addEventListener("click", () => {
        persistCurrent();
        const item: CssSnippet = {id: newId(), name: "未命名片段", code: "", enabled: true, updatedAt: Date.now()};
        list.push(item);
        current = item;
        setActiveSnippetId(item.id);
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
    const doSave = async () => {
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
    };
    saveHandler = () => { void doSave(); };
    dialog.element.querySelector("#syfe-css-save")?.addEventListener("click", () => { void doSave(); });
    dialog.element.querySelector("#syfe-css-cancel")?.addEventListener("click", () => dialog.destroy());
    renderList();
}


// ===== 快速切换器（css-editor 的 quick switcher 移植）=====
// ↑↓ 选择、Enter 编辑、Shift+Enter 新建、Tab 启用/停用、Ctrl/Cmd+Delete 删除、Esc 关闭。
export function openCssSnippetSwitcher(plugin: Plugin): void {
    let list = getCssSnippets();
    let query = "";
    let active = 0;
    const currentIndex = list.findIndex(s => s.id === activeSnippetId);
    if (currentIndex >= 0) active = currentIndex;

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
        setActiveSnippetId(id);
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
            setActiveSnippetId(item.id);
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
            setActiveSnippetId(item.id);
            void deleteCssSnippet(plugin, item.id).then(() => {
                list = getCssSnippets();
                render();
            });
        }
    });

    render();
    window.setTimeout(() => searchEl.focus(), 30);
}
