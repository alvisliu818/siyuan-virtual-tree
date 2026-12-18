// 新标签页:接管思源顶部「+」后打开的启动台。
// 内容:顶部文件搜索框(索引文件名,↑↓ 选择、回车打开)+ 固定区 + 最近打开 + 收藏。
// 固定/收藏数据来自 src/start-page.ts;最近打开来自 src/recent-files.ts(含思源文档)。
import {showMessage, Dialog} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {getNativeRequire} from "../utils/native-require";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {START_TAB_TYPE} from "../constants";
import {EditorConfig} from "../types";
import {basename, dirname} from "../utils/path";
import {isDirectory} from "../utils/path-kind";
import {fileIconHTML, folderIconHTML} from "../utils/icons";
import {docTreeIconHTML, cachedDocIcon, ensureDocIcons, getNotebookIcon, isNotebookId} from "../utils/siyuan-icon";
import {enumerateAll} from "../components/search-panel";
import {openEntry, showEntryMenu, openSiyuanDoc} from "../components/entry-menu";
import {querySQL} from "../api/file";
import {virtualListDir, VIRTUAL_PREFIX} from "../utils/virtual-tree";
import {getRecentEntries, RECENTS_CHANGED_EVENT} from "../recent-files";
import {
    getPinned,
    getFavorites,
    removeFromGroup,
    StartGroup,
    StartPageItem,
    START_PAGE_CHANGED_EVENT,
} from "../start-page";
import {openFileTab} from "./editor-tab";
// 图标主题就绪/切换后要重绘,否则一直是首次渲染时的思源内置图标
import {ICON_THEME_CHANGED_EVENT} from "../extensions/icon-theme-loader";
import {isPlannerActive} from "../planner";
import {PLANNER_CHANGED_EVENT} from "../planner/store";
import {startPlannerSectionHTML, handleStartPlannerClick} from "./start-planner";
import {startDashboardSectionHTML, handleStartDashboardClick, bindStartDashboardDrag, bindStartDashboardInput, getActiveDashSearchVisible, getActiveDashSearchChrome, loadDashMobileSettings, DASH_PANELS_CHANGED_EVENT} from "./start-dashboard";
import {rankCommands, listPluginCommands, runPluginCommand, fuzzyScore} from "../utils/command-registry";
import {listAllTags, openOrCreateNativeTagPage} from "../utils/siyuan-tags";
import {scanPropertyNotesCached} from "../utils/property-browser";
import {loadStartSearchEngine} from "../utils/start-search-mode";
import {openSearchTipsDialog} from "../utils/search-tips";

// 新标签页所需的插件接口
export interface IPluginForStartTab {
    app: any;
    name: string;
    config: EditorConfig;
    getOpenedTab(): { [key: string]: any[] };
    getFileTreeRoot(): string;
    openFileSplit(path: string, position: "right" | "bottom"): void;
}

// Tab 实例上附加的字段
interface StartTabInstance {
    element: HTMLElement;
    parent?: { updateTitle?: (t: string) => void };
    _bodyEl?: HTMLElement;
    _suggestEl?: HTMLElement;
    _hintEl?: HTMLElement;
    _inputEl?: HTMLInputElement;
    _items?: PageItem[];          // 当前渲染的全部条目(按 data-idx 回查)
    _clickHandler?: (e: MouseEvent) => void;
    _contextHandler?: (e: MouseEvent) => void;
    _actionHandler?: (e: MouseEvent) => void;
    _keyHandler?: (e: KeyboardEvent) => void;
    _inputHandler?: () => void;
    _focusHandler?: () => void;
    _panelsHandler?: () => void;
    _changedHandler?: () => void;
    _plannerChangedHandler?: () => void;
    _iconsHandler?: () => void;
    _suggest?: SuggestItem[];     // 当前搜索建议
    _suggestIndex?: number;
    _entries?: Array<{path: string; name: string; isDir: boolean}>; // 文件名索引
    _indexing?: boolean;
    _activeChip?: string;
}

// 页面内统一条目(文件 / 思源文档)
interface PageItem {
    kind: "file" | "doc";
    path?: string;
    id?: string;
    title: string;
    sub: string;      // 次行:父目录 或 文档 hpath
    group: StartGroup | "recent";
}

// 搜索建议条目:文件名命中 / 思源块命中 / 标签 / 属性 / 命令 / 网页搜索入口 / 最近文件
interface SuggestItem {
    kind: "file" | "block" | "web" | "doc" | "tag" | "command";
    // file
    path?: string;
    name?: string;
    isDir?: boolean;
    hint?: string;
    // block:思源块搜索结果(打开落在其所在文档)
    blockId?: string;
    rootId?: string;
    content?: string;
    hpath?: string;
    // doc:最近打开的思源文档
    docId?: string;
    // tag:原生标签
    tag?: string;
    // command:插件命令（> 模式）
    langKey?: string;
    hotkey?: string;
    // web:网页搜索入口(URL 模板已代入关键词)
    webUrl?: string;
}

// 各区显示条数上限
const RECENT_LIMIT = 20;
const SUGGEST_LIMIT = 40;
const BLOCK_SUGGEST_LIMIT = 12;

// 网页搜索引擎（Hearth 搜索行的网页搜索入口）
const WEB_ENGINES: Array<{id: string; label: string; tpl: string}> = [
    {id: "duckduckgo", label: "DuckDuckGo", tpl: "https://duckduckgo.com/?q={q}"},
    {id: "duckduckgo-html", label: "DuckDuckGo (无 AI)", tpl: "https://html.duckduckgo.com/html/?q={q}"},
    {id: "brave", label: "Brave", tpl: "https://search.brave.com/search?q={q}"},
    {id: "kagi", label: "Kagi", tpl: "https://kagi.com/search?q={q}"},
    {id: "google", label: "Google", tpl: "https://www.google.com/search?q={q}"},
    {id: "mojeek", label: "Mojeek", tpl: "https://www.mojeek.com/search?q={q}"},
    {id: "ecosia", label: "Ecosia", tpl: "https://www.ecosia.org/search?q={q}"},
    {id: "qwant", label: "Qwant", tpl: "https://www.qwant.com/?q={q}"},
    {id: "bing", label: "Bing", tpl: "https://www.bing.com/search?q={q}"},
];
const SEARCH_ENGINE_LS = "syfe-start-web-engine-v1";
const CHIPS_HIDDEN_LS = "syfe-start-hidden-chips-v1";
const ACTIONBAR_LS = "syfe-start-actionbar-v1";

function loadWebEngine(): string {
    try { return localStorage.getItem(SEARCH_ENGINE_LS) || ""; } catch { return ""; }
}
function saveWebEngine(id: string): void {
    try { if (id) localStorage.setItem(SEARCH_ENGINE_LS, id); else localStorage.removeItem(SEARCH_ENGINE_LS); } catch { /* ignore */ }
}
function engineById(id: string) {
    return WEB_ENGINES.find(e => e.id === id) || WEB_ENGINES[0];
}
function loadHiddenChips(): string[] {
    try {
        const arr = JSON.parse(localStorage.getItem(CHIPS_HIDDEN_LS) || "[]");
        return Array.isArray(arr) ? arr.map(String) : [];
    } catch { return []; }
}
function saveHiddenChips(list: string[]): void {
    try { localStorage.setItem(CHIPS_HIDDEN_LS, JSON.stringify(list)); } catch { /* ignore */ }
}

interface StartActionBtn {label: string; act: string}
const DEFAULT_ACTIONBAR: StartActionBtn[] = [
    {label: "新建笔记", act: "action:new-doc"},
    {label: "新建绘图", act: "cmd:newExcalidraw"},
    {label: "录音", act: "cmd:openRecorder"},
    {label: "今日记录", act: "cmd:openDailyLog"},
];
function loadActionbarCfg(): StartActionBtn[] {
    try {
        const raw = JSON.parse(localStorage.getItem(ACTIONBAR_LS) || "null");
        if (Array.isArray(raw)) {
            const list = raw.filter((x: any) => x && typeof x.act === "string" && x.act)
                .map((x: any) => ({label: String(x.label || "").slice(0, 20) || "按钮", act: String(x.act)})).slice(0, 6);
            if (list.length) return list;
        }
    } catch { /* ignore */ }
    return DEFAULT_ACTIONBAR.map(x => ({...x}));
}
function saveActionbarCfg(list: StartActionBtn[]): void {
    try { localStorage.setItem(ACTIONBAR_LS, JSON.stringify(list)); } catch { /* ignore */ }
}
const CHIP_CATS: Array<{id: string; label: string; exts: string[]}> = [
    {id: "md", label: "笔记", exts: [".md", ".sy", ".ipynb"]},
    {id: "pdf", label: "PDF", exts: [".pdf"]},
    {id: "image", label: "图片", exts: [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]},
    {id: "video", label: "视频", exts: [".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"]},
    {id: "audio", label: "音频", exts: [".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac"]},
    {id: "canvas", label: "画布", exts: [".canvas", ".excalidraw"]},
    {id: "office", label: "Office", exts: [".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt"]},
    {id: "other", label: "其他", exts: []},
];
function chipCatOfName(name: string): string {
    const lower = name.toLowerCase();
    const dot = lower.lastIndexOf(".");
    const ext = dot >= 0 ? lower.slice(dot) : "";
    for (const cat of CHIP_CATS) {
        if (cat.exts.length && cat.exts.includes(ext)) return cat.id;
    }
    return "other";
}

// kind=doc 条目里可能混着笔记本 id(固定时没区分)。判定的结果缓存在这里:
// string = 笔记本(值为它的自定义图标,""=未设置);null = 已判定为普通文档。
// 判定走 lsNotebooks(模块内有缓存,一次请求),所以首次渲染先按文档画,判完重绘。
const notebookKinds = new Map<string, string | null>();

// 文档是否含子文档:决定默认图标用 "folder"(有子文档)还是 "file"(无子文档)——
// 原生文档树(3.8.7 的 .b3-list-item__icon)就是这么区分的,虚拟文档树也按
// subFileCount 走同一套。新标签页的条目没有这个字段,这里按 id 现查一层子文档缓存。
const docHasKids = new Map<string, boolean>();
const pendingDocKids = new Set<string>();

// 批量补齐"是否有子文档",取到后回调一次重绘(与 notebookKinds 同一节奏)
function ensureDocHasKids(ids: string[], onChange: () => void): void {
    const todo = Array.from(new Set(ids.filter(id => id && !docHasKids.has(id) && !pendingDocKids.has(id))));
    if (todo.length === 0) return;
    todo.forEach(id => pendingDocKids.add(id));
    void (async () => {
        for (const id of todo) {
            try {
                const kids = await virtualListDir(VIRTUAL_PREFIX + id);
                docHasKids.set(id, Array.isArray(kids) && kids.length > 0);
            } catch {
                docHasKids.set(id, false);
            } finally {
                pendingDocKids.delete(id);
            }
        }
        onChange();
    })();
}

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ===== Quick switcher 搜索栏引擎（Hearth 3.5）=====
// 仅匹配文件：路径子序列模糊匹配 + frontmatter 的 aliases / alias。
// 别名从属性扫描缓存里提取，第一次查询触发一次扫描，之后 5 分钟内复用。
let startAliasCache: {at: number; byPath: Map<string, string[]>} | null = null;
const START_ALIAS_TTL = 5 * 60 * 1000;

function normalizeStartPath(p: string): string {
    return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

function splitAliasText(raw: string): string[] {
    return String(raw || "").split(/[,，;；、\n]+/).map(s => s.trim()).filter(Boolean);
}

async function getStartAliases(): Promise<Map<string, string[]>> {
    if (startAliasCache && Date.now() - startAliasCache.at < START_ALIAS_TTL) return startAliasCache.byPath;
    const byPath = new Map<string, string[]>();
    try {
        const scanned = await scanPropertyNotesCached();
        for (const note of scanned.notes || []) {
            const fields = (note.fields || {}) as Record<string, string>;
            const lists = (note.lists || {}) as Record<string, string[]>;
            const out = new Set<string>();
            for (const [key, value] of Object.entries(fields)) {
                const lk = key.toLowerCase();
                if (lk !== "aliases" && lk !== "alias") continue;
                for (const v of splitAliasText(String(value || ""))) out.add(v);
            }
            for (const [key, values] of Object.entries(lists)) {
                const lk = key.toLowerCase();
                if (lk !== "aliases" && lk !== "alias") continue;
                for (const v of values || []) for (const a of splitAliasText(String(v || ""))) out.add(a);
            }
            if (out.size) byPath.set(normalizeStartPath(note.path), Array.from(out));
        }
    } catch {
        /* 别名扫描失败不影响路径模糊匹配 */
    }
    startAliasCache = {at: Date.now(), byPath};
    return byPath;
}

// ===== 排序(分区顺序 + 分区内条目) =====
const SECTION_KEYS = ["pinned", "recent", "favorites", "planner"];

/** 顺序串解析:未知项忽略、重复项只留第一次、缺失项按默认顺序补末尾。 */
function sectionOrder(text?: string): string[] {
    const out: string[] = [];
    for (const k of String(text || "").split(/[,，\s]+/)) {
        const key = k.trim().toLowerCase();
        if (SECTION_KEYS.includes(key) && !out.includes(key)) out.push(key);
    }
    for (const k of SECTION_KEYS) {
        if (!out.includes(k)) out.push(k);
    }
    return out;
}

/** time = 数据层已按时间倒序(旧行为);name / type 只重排本次渲染的数组。 */
function sortItems(list: PageItem[], mode: EditorConfig["newTabItemSort"]): PageItem[] {
    if (mode === "name") {
        return list.slice().sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
    }
    if (mode === "type") {
        const ext = (it: PageItem) => it.kind === "doc"
            ? "" : (it.path?.split(".").pop() || "").toLowerCase();
        return list.slice().sort((a, b) =>
            ext(a).localeCompare(ext(b)) || a.title.localeCompare(b.title, "zh-CN"));
    }
    return list;
}

// === 顶部「+」接管 ===
// 思源布局顶部的「新建文档」按钮是 <span data-type="new" class="block__icon ...">,
// 点击后在 Wnd 的冒泡监听里调 newFile()。这里在**捕获阶段**拦截,改为打开新标签页。
// 注意:文件树 Dock 的「新建子文档」按钮也有 data-type="new",但 class 是 b3-list-item__action,
// 用 .block__icon 限定即可避免误伤。
// 分屏:每个分屏的标签栏都有自己的 + 按钮。思源自己的处理(setPanelFocus → 聚焦所点分屏)
// 在冒泡阶段,会被这里的 stopPropagation 拦掉,因此必须手动把**所点分屏**置为焦点分屏,
// 否则 openTab 永远把新页签开到之前聚焦的那个分屏(其余分屏的 + 看起来"没反应")。
let startTabSeq = 0; // 每个起始页实例的唯一 data;否则思源按 type+data 去重,永远只会有一个起始页

// 跨模块实例共享的劫持状态(挂 document 上):思源重新 eval 插件模块时(禁用再启用 /
// 集市更新 / 代码变更重载),模块级变量全部归零、旧监听无人认领,只有 document 上的
// 引用能跨实例存活。handler 换届时必须先摘掉上一份,否则点一次「+」会触发 N 份监听、
// 开出 N 个新标签页;bypass 走共享状态,旧实例起始页的「新建思源文档」才能穿透当前监听。
interface IHijackSharedState {
    handler?: (e: MouseEvent) => void;
    bypass?: boolean;
}
const HIJACK_STATE_KEY = "__syfeNewTabHijackState__";

// 生成起始页的实例标识。带时间戳:布局恢复会把旧实例的 data 带回来,
// 纯递增计数器重启后归零会与旧值撞车,又被思源去重合并。
function nextStartTabData(): {instance: string} {
    return {instance: `${Date.now().toString(36)}-${(++startTabSeq).toString(36)}`};
}

export function installNewTabHijack(plugin: IPluginForStartTab, isEnabled: () => boolean): () => void {
    const docAny = document as any;
    const state: IHijackSharedState = docAny[HIJACK_STATE_KEY] || (docAny[HIJACK_STATE_KEY] = {});
    // 换届:摘掉上一份模块实例留下的监听(它闭包里的插件实例已卸载,却仍在开新标签页)
    if (state.handler) {
        document.removeEventListener("click", state.handler, true);
    }
    const handler = (e: MouseEvent) => {
        if (state.bypass || !isEnabled()) return;
        const target = e.target as HTMLElement | null;
        const btn = target?.closest?.('.block__icon[data-type="new"]') as HTMLElement | null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const wndId = btn.closest('[data-type="wnd"]')?.getAttribute("data-id") || undefined;
        openStartTab(plugin, {wndId, newTab: true});
    };
    state.handler = handler;
    document.addEventListener("click", handler, true);
    return () => {
        document.removeEventListener("click", handler, true);
        if (state.handler === handler) {
            state.handler = undefined;
        }
    };
}

// 把焦点分屏切换到指定 wnd(复刻思源 setPanelFocus 的核心:layout__wnd--active 类切换)
function focusWnd(wndId: string): boolean {
    const wndEl = document.querySelector(`[data-type="wnd"][data-id="${wndId}"]`);
    if (!wndEl) return false;
    document.querySelectorAll(".layout__wnd--active").forEach(item => {
        item.classList.remove("layout__wnd--active");
    });
    wndEl.classList.add("layout__wnd--active");
    wndEl.querySelector(".layout-tab-bar .item--focus")?.setAttribute("data-activetime", Date.now().toString());
    return true;
}

// 触发思源原生「新建文档」(本次穿透拦截):新标签页内的入口仍要能建文档。
// scope 传起始页自身元素:优先用它所在分屏的 + 按钮,保证文档建在同一个分屏(思源原生
// 处理会先 setPanelFocus 该分屏);否则退回全局第一个 +。
export function triggerNativeNewDoc(scope?: HTMLElement | null): boolean {
    const docAny = document as any;
    const state: IHijackSharedState | undefined = docAny[HIJACK_STATE_KEY];
    const scopeWnd = scope?.closest?.('[data-type="wnd"]');
    const btn = (scopeWnd?.querySelector('.block__icon[data-type="new"]')
        || document.querySelector('.block__icon[data-type="new"]')) as HTMLElement | null;
    if (!btn) return false;
    if (state) {
        state.bypass = true;
    }
    try {
        btn.click();
    } finally {
        if (state) {
            state.bypass = false;
        }
    }
    return true;
}

// 页签标题：设置为空/全空白时回退到默认「新标签页」，避免出现无名页签
export function startTabTitleOf(plugin: IPluginForStartTab): string {
    const raw = plugin?.config?.startTabTitle;
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed || "新标签页";
}

function setTabTitle(tab: any, title: string): void {
    if (!tab) return;
    try {
        if (typeof tab.updateTitle === "function") {
            tab.updateTitle(title);
            return;
        }
        const el = tab.headElement?.querySelector?.(".item__text") as HTMLElement | null;
        if (el) el.textContent = title;
    } catch {
        // ignore
    }
}

/** 设置里改标题后即时更新所有已打开的起始页页签。 */
export function updateStartTabTitles(plugin: IPluginForStartTab): void {
    const title = startTabTitleOf(plugin);
    const opened = plugin.getOpenedTab()[START_TAB_TYPE] || [];
    for (const inst of opened) setTabTitle((inst as any)?.parent, title);
}

// 打开新标签页。
// - 分屏 + 接管(opts.wndId):先聚焦所点分屏再打开,新页签落在所点分屏;newTab=true 时每次
//   都新建一个起始页(data 唯一,绕过思源 openFile 按 type+data 的同类合并)
// - 其余调用(命令等):全局同类型只开一个,已存在则聚焦
export function openStartTab(plugin: IPluginForStartTab, opts?: {position?: "right" | "bottom"; wndId?: string; newTab?: boolean}): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, "/data", true);
        return;
    }
    const title = startTabTitleOf(plugin);
    const opened = plugin.getOpenedTab()[START_TAB_TYPE] || [];
    if (opts?.wndId) {
        focusWnd(opts.wndId);
        if (!opts.newTab) {
            const mine = opened.find((t: any) => (t.parent?.parent as any)?.id === opts.wndId);
            if (mine && (mine as any).parent?.headElement) {
                setTabTitle((mine as any).parent, title);
                ((mine as any).parent.headElement as HTMLElement).click();
                return;
            }
        }
    } else if (!opts?.position) {
        const existing = opened[0];
        if (existing) {
            const tab = (existing as any).parent;
            if (tab?.headElement) {
                setTabTitle(tab, title);
                (tab.headElement as HTMLElement).click();
                return;
            }
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + START_TAB_TYPE,
            icon: "iconAdd",
            title,
            data: nextStartTabData(),
        },
        position: opts?.position,
    } as any);
}

// 最近使用条目 → 页面条目
function recentToItems(): PageItem[] {
    return getRecentEntries().slice(0, RECENT_LIMIT).map(e => {
        if (e.kind === "doc") {
            return {kind: "doc" as const, id: e.id, title: e.title, sub: e.hpath || "思源文档", group: "recent" as const};
        }
        return {kind: "file" as const, path: e.path, title: basename(e.path), sub: dirname(e.path), group: "recent" as const};
    });
}

// 固定/收藏条目 → 页面条目
function groupToItems(items: StartPageItem[], group: StartGroup): PageItem[] {
    return items.map(it => {
        if (it.kind === "doc") {
            return {kind: "doc" as const, id: it.id, title: it.title, sub: it.hpath || "思源文档", group};
        }
        return {kind: "file" as const, path: it.path, title: it.title || basename(it.path || ""), sub: dirname(it.path || ""), group};
    });
}

// 条目图标 HTML:文档/笔记本用文档树同款,文件/文件夹用扩展名图标(目录判走 path-kind)
function itemIconHTML(item: PageItem): string {
    if (item.kind === "doc") {
        const id = item.id || "";
        // 笔记本(异步判定后缓存):与虚拟文档树一致用笔记本图标
        if (notebookKinds.get(id)) {
            return docTreeIconHTML(notebookKinds.get(id) || "", "notebook");
        }
        // 思源文档:用虚拟文档树同款的文档图标(用户自定义图标优先;缓存未热时先给内置样式,异步补绘)。
        // 默认图标按"有没有子文档"选 folder/file —— 原生文档树就是这么画的,
        // 一律按 file 画会导致有子文档的条目在树里是 #iconFileText、在这儿是 #iconFile。
        return docTreeIconHTML(cachedDocIcon(id) || "", docHasKids.get(id) ? "folder" : "file");
    }
    const path = item.path || "";
    // 固定的可能是文件夹(如 /data/templates):与虚拟文档树一致显示文件夹图标,
    // 否则会画成通用文件图标,和树里对不上
    if (isDirectory(path)) {
        return folderIconHTML(basename(path) || path, false);
    }
    return fileIconHTML(basename(path));
}

// 构建新标签页 addTab 配置
export function createStartTabConfig(plugin: IPluginForStartTab) {
    return {
        type: START_TAB_TYPE,
        init(this: StartTabInstance) {
            this.element.classList.add("syfe-start-tab");
            try {
                setTabTitle((this as any).parent, startTabTitleOf(plugin));
            } catch {
                // ignore
            }
            const syncVisualViewport = () => {
                if (window.visualViewport) {
                    this.element.style.setProperty("--syfe-vvh", `${Math.round(window.visualViewport.height)}px`);
                }
            };
            syncVisualViewport();
            if (window.visualViewport) {
                window.visualViewport.addEventListener("resize", syncVisualViewport);
                (this as any)._vvHandler = syncVisualViewport;
            }
            this.element.innerHTML = `
                <div class="syfe-start">
                    <div class="syfe-start__top">
                        <div class="syfe-start__search">
                            <svg class="syfe-start__search-icon"><use xlink:href="#iconSearch"></use></svg>
                            <input type="text" class="b3-text-field syfe-start__input"
                                   placeholder="搜索文件 / #标签 / 属性:值 / >命令（↑↓ 回车）" />
                        </div>
                        <button class="b3-button b3-button--outline syfe-start__btn" data-action="new-doc">
                            <svg><use xlink:href="#iconAdd"></use></svg>新建思源文档
                        </button>
                        <select class="b3-select syfe-start__web-engine" title="网页搜索引擎"></select>
                        <span class="syfe-start__web-wrap">
                            <button class="b3-button b3-button--text syfe-start__btn" data-action="web-search" title="用所选引擎搜索当前关键词">网页搜索</button>
                            <button class="b3-button b3-button--text syfe-start__btn syfe-start__web-arrow" data-action="web-search-menu" title="为本次搜索临时指定网页搜索引擎（不修改默认）">▾</button>
                        </span>
                        <button class="b3-button b3-button--text syfe-start__btn syfe-start__custom-btn" data-action="dash-custom-search" title="本面板自定义搜索按钮" style="display:none;"></button>
                        <button class="b3-button b3-button--text syfe-start__btn syfe-start__tips-btn" data-action="search-tips" title="搜索语法、过滤方式与即时答案提示">搜索提示</button>
                        <button class="b3-button b3-button--text syfe-start__btn" data-action="refresh" title="刷新列表与文件索引">刷新</button>
                    </div>
                    <div class="syfe-start__actionbar"></div>
                    <div class="syfe-start__chips"></div>
                    <div class="syfe-start__suggest" style="display:none;"></div>
                    <div class="syfe-start__hint"></div>
                    <div class="syfe-start__body"></div>
                </div>`;

            const bodyEl = this.element.querySelector(".syfe-start__body") as HTMLElement;
            bindStartDashboardDrag(bodyEl);
            bindStartDashboardInput(bodyEl, plugin);
            const suggestEl = this.element.querySelector(".syfe-start__suggest") as HTMLElement;
            const hintEl = this.element.querySelector(".syfe-start__hint") as HTMLElement;
            const inputEl = this.element.querySelector(".syfe-start__input") as HTMLInputElement;
            const actionbarEl = this.element.querySelector(".syfe-start__actionbar") as HTMLElement;
            const chipsEl = this.element.querySelector(".syfe-start__chips") as HTMLElement;
            const engineSel = this.element.querySelector(".syfe-start__web-engine") as HTMLSelectElement;
            engineSel.innerHTML = `<option value="">默认（设置模板 / Bing）</option>` + WEB_ENGINES.map(e => `<option value="${e.id}">${e.label}</option>`).join("");
            engineSel.value = loadWebEngine();
            this._bodyEl = bodyEl;
            this._suggestEl = suggestEl;
            this._hintEl = hintEl;
            this._inputEl = inputEl;
            const self = this;

            // ---- 渲染三个分区 ----
            const render = () => {
                const cfg = plugin.config || ({} as EditorConfig);
                const sections: string[] = [];
                let items: PageItem[] = [];

                const pushSection = (
                    group: StartGroup | "recent",
                    title: string,
                    icon: string,
                    list: PageItem[],
                    layout: "grid" | "list",
                    removable: boolean,
                ) => {
                    const startIdx = items.length;
                    items = items.concat(list);
                    const rows = list.length === 0
                        ? `<div class="syfe-start__empty">${group === "recent" ? "暂无最近打开的文件" : (group === "pinned" ? "还没有固定内容,可在文件树右键「固定到新标签页」" : "还没有收藏,可在文件树右键「收藏」")}</div>`
                        : list.map((it, i) => {
                            const idx = startIdx + i;
                            if (layout === "grid") {
                                return `
                                <div class="syfe-start__card" data-idx="${idx}" title="${escapeHTML(it.sub)}">
                                    <span class="syfe-start__card-icon">${itemIconHTML(it)}</span>
                                    <span class="syfe-start__card-name">${escapeHTML(it.title)}</span>
                                    ${removable ? `<span class="syfe-start__card-remove" data-remove="${idx}" title="移除">×</span>` : ""}
                                </div>`;
                            }
                            return `
                                <div class="syfe-start__row" data-idx="${idx}" title="${escapeHTML(it.sub)}">
                                    <span class="syfe-start__row-icon">${itemIconHTML(it)}</span>
                                    <span class="syfe-start__row-text">
                                        <span class="syfe-start__row-name">${escapeHTML(it.title)}</span>
                                        <span class="syfe-start__row-sub">${escapeHTML(it.sub)}</span>
                                    </span>
                                    ${removable ? `<span class="syfe-start__row-remove" data-remove="${idx}" title="移除">×</span>` : ""}
                                </div>`;
                        }).join("");
                    sections.push(`
                        <section class="syfe-start__section" data-section="${group}">
                            <div class="syfe-start__section-head">
                                <svg><use xlink:href="#${icon}"></use></svg>
                                <span>${escapeHTML(title)}</span>
                                <span class="syfe-start__count">${list.length}</span>
                            </div>
                            <div class="syfe-start__${layout}">${rows}</div>
                        </section>`);
                };

                const sortMode = cfg.newTabItemSort || "time";
                const sectionsByKey: Record<string, () => void> = {
                    pinned: () => pushSection("pinned", "固定", "iconPin", sortItems(groupToItems(getPinned(), "pinned"), sortMode), "grid", true),
                    recent: () => pushSection("recent", "最近打开", "iconHistory", sortItems(recentToItems(), sortMode), "list", false),
                    favorites: () => pushSection("favorites", "收藏", "iconStar", sortItems(groupToItems(getFavorites(), "favorites"), sortMode), "list", true),
                    // 习惯与目标速览:模块停用时不显示,数据/打卡变化由 PLANNER_CHANGED_EVENT 重绘
                    planner: () => sections.push(startPlannerSectionHTML(cfg.newTabPlannerOrder)),
                };
                const enabled: Record<string, boolean> = {
                    pinned: cfg.newTabShowPinned !== false,
                    recent: cfg.newTabShowRecent !== false,
                    favorites: cfg.newTabShowFavorites !== false,
                    planner: cfg.newTabShowPlanner !== false && isPlannerActive(),
                };
                for (const key of sectionOrder(cfg.newTabSectionOrder)) {
                    if (enabled[key]) sectionsByKey[key]?.();
                }

                self._items = items;
                // 今日概览（Hearth 仪表盘核心子集）：固定置顶，不参与分区顺序
                const dashHtml = cfg.newTabShowDashboard === false ? "" : startDashboardSectionHTML(plugin);
                if (sections.length === 0 && !dashHtml) {
                    bodyEl.innerHTML = `<div class="syfe-start__empty">所有分区都已隐藏,可在插件设置里重新开启</div>`;
                } else {
                    bodyEl.innerHTML = dashHtml + sections.join("");
                }
                // 文档自定义图标异步补绘(ensureDocIcons 命中缓存时不会重复回调,无循环风险)
                const docIds = items.filter(i => i.kind === "doc").map(i => (i as any).id as string);
                if (docIds.length) ensureDocIcons(docIds, render);
                // 子文档判定补绘:有子文档的文档改用 folder 默认图标(与原生文档树一致)
                ensureDocHasKids(docIds, render);
                // 笔记本判定补绘:混进固定/最近的笔记本 id 换成树同款的笔记本图标
                const unknownIds = docIds.filter(id => id && !notebookKinds.has(id));
                if (unknownIds.length) {
                    void (async () => {
                        let changed = false;
                        for (const id of unknownIds) {
                            try {
                                if (await isNotebookId(id)) {
                                    notebookKinds.set(id, await getNotebookIcon(id));
                                    changed = true;
                                } else {
                                    notebookKinds.set(id, null);
                                }
                            } catch {
                                notebookKinds.set(id, null);
                            }
                        }
                        if (changed) render();
                    })();
                }
            };
            render();

            // ---- 交互:点击条目 ----
            const clickHandler = (e: MouseEvent) => {
                // 习惯与目标速览:打卡 / 跳转优先(这些元素没有 data-idx)
                if (handleStartPlannerClick(e, plugin)) return;
                // 今日概览:点「最近修改」一行直接打开文档
                if (handleStartDashboardClick(e, plugin)) return;
                const removeEl = (e.target as HTMLElement).closest("[data-remove]") as HTMLElement | null;
                if (removeEl) {
                    const idx = Number(removeEl.dataset.remove);
                    const item = (self._items || [])[idx];
                    if (!item || item.group === "recent") return;
                    // 页面条目 → 存储条目(移除只按 kind+path/id 匹配)
                    const stored: StartPageItem = item.kind === "doc"
                        ? {kind: "doc", id: item.id, title: item.title, hpath: item.sub, ts: Date.now()}
                        : {kind: "file", path: item.path, title: item.title, ts: Date.now()};
                    void removeFromGroup(plugin as any, item.group as StartGroup, stored);
                    return;
                }
                const el = (e.target as HTMLElement).closest("[data-idx]") as HTMLElement | null;
                if (!el) return;
                const item = (self._items || [])[Number(el.dataset.idx)];
                if (!item) return;
                openEntry(plugin as any, item);
            };
            this._clickHandler = clickHandler;
            bodyEl.addEventListener("click", clickHandler);

            // ---- 交互:右键条目 ----
            const contextHandler = (e: MouseEvent) => {
                const el = (e.target as HTMLElement).closest("[data-idx]") as HTMLElement | null;
                if (!el) return;
                const item = (self._items || [])[Number(el.dataset.idx)];
                if (!item) return;
                e.preventDefault();
                e.stopPropagation();
                showEntryMenu({
                    x: e.clientX,
                    y: e.clientY,
                    target: item,
                    plugin: plugin as any,
                    removable: item.group === "recent",
                });
            };
            this._contextHandler = contextHandler;
            bodyEl.addEventListener("contextmenu", contextHandler);

            // ---- 交互:顶部按钮 ----
            const actionHandler = (e: MouseEvent) => {
                const el = (e.target as HTMLElement).closest("[data-action]") as HTMLElement | null;
                if (!el) return;
                const action = el.dataset.action;
                if (action === "new-doc") {
                    // 走思源原生新建文档(穿透 + 按钮的拦截),不复制内核逻辑;
                    // 优先点起始页所在分屏的 +,文档才会建在同一个分屏
                    if (!triggerNativeNewDoc(self.element)) {
                        showMessage("未找到思源新建文档按钮", 3000, "error");
                    }
                } else if (action === "web-search") {
                    const kw = inputEl.value.trim();
                    if (!kw) {
                        inputEl.focus();
                        showMessage("先输入关键词，再点网页搜索", 1800);
                        return;
                    }
                    openWebSearch(webSearchUrl(kw));
                } else if (action === "web-search-menu") {
                    const kw = inputEl.value.trim();
                    if (!kw) {
                        inputEl.focus();
                        showMessage("先输入关键词，再选择临时搜索引擎", 1800);
                        return;
                    }
                    toggleWebMenu(kw);
                } else if (action === "dash-custom-search") {
                    const chrome = getActiveDashSearchChrome();
                    const kw = inputEl.value.trim();
                    if (!chrome.btnUrl) {
                        showMessage("请先在 面板外观 → 搜索区外观 设置按钮链接模板", 2200);
                        return;
                    }
                    const url = chrome.btnUrl.includes("{q}")
                        ? chrome.btnUrl.split("{q}").join(encodeURIComponent(kw))
                        : `${chrome.btnUrl}${encodeURIComponent(kw)}`;
                    openWebSearch(url);
                } else if (action === "search-tips") {
                    openSearchTipsDialog();
                } else if (action === "refresh") {
                    render();
                    void buildIndex();
                }
            };
            this._actionHandler = actionHandler;
            (this.element.querySelector(".syfe-start__top") as HTMLElement).addEventListener("click", actionHandler);

            // ---- 文件索引(供搜索框过滤) ----
            async function buildIndex(): Promise<void> {
                if (self._indexing) return;
                self._indexing = true;
                hintEl.textContent = "正在建立文件索引...";
                try {
                    const root = plugin.getFileTreeRoot() || "/data";
                    // maxFileSize=0:只收集名称,不做内容索引
                    const {entries} = await enumerateAll(root, 0);
                    self._entries = entries;
                    hintEl.textContent = `已索引 ${entries.length} 个条目(${root})`;
                    renderChips();
                } catch (e) {
                    hintEl.textContent = `文件索引失败: ${e}`;
                } finally {
                    self._indexing = false;
                }
            }
            void buildIndex();

            // ---- 搜索操作栏（Hearth Action bar：每个按钮可换成任意插件命令） ----
            const runStartAction = async (act: string) => {
                if (act === "action:new-doc") {
                    if (!triggerNativeNewDoc(self.element)) showMessage("未找到思源新建文档按钮", 3000, "error");
                    return;
                }
                if (act === "action:refresh") {
                    render();
                    void buildIndex();
                    return;
                }
                if (act.startsWith("cmd:")) {
                    const ok = await runPluginCommand(plugin, act.slice(4));
                    if (!ok) showMessage("未找到命令或执行失败", 2500, "error");
                }
            };
            const openActionbarDialog = () => {
                const cur = loadActionbarCfg();
                const cmds = listPluginCommands(plugin);
                const cmdOpts = [
                    {act: "action:new-doc", label: "新建思源文档（内置）"},
                    {act: "action:refresh", label: "刷新列表与索引（内置）"},
                    ...cmds.map(c => ({act: `cmd:${c.langKey}`, label: c.name})),
                ];
                const slots = 6;
                const rows = Array.from({length: slots}, (_, i) => {
                    const item = cur[i];
                    const selAct = item?.act || "";
                    const opts = `<option value="">（空，不显示）</option>` + cmdOpts.map(o => `<option value="${escapeHTML(o.act)}"${o.act === selAct ? " selected" : ""}>${escapeHTML(o.label)}</option>`).join("");
                    return `<div class="syfe-dash-ab-row" data-ab-row><input class="b3-text-field" data-ab-label maxlength="16" placeholder="按钮文字" value="${escapeHTML(item?.label || "")}"><select class="b3-select" data-ab-act>${opts}</select></div>`;
                }).join("");
                const dlg = new Dialog({
                    title: "配置搜索操作栏",
                    width: "540px",
                    content: `<div class="b3-dialog__content syfe-clock-settings syfe-dash-actionbar-dialog">
                        <div class="syfe-clock-setting-hint">搜索框下方最多 6 个快捷按钮，每个可绑定任意插件命令；按钮文字留空时使用命令名。</div>
                        ${rows}
                        <div class="syfe-clock-setting-actions">
                            <button class="b3-button b3-button--outline" id="syfe-ab-reset">恢复默认</button>
                            <button class="b3-button b3-button--text" id="syfe-ab-save">保存</button>
                            <button class="b3-button b3-button--cancel" id="syfe-ab-cancel">取消</button>
                        </div>
                    </div>`,
                });
                const root = dlg.element;
                root.querySelector("#syfe-ab-cancel")?.addEventListener("click", () => dlg.destroy());
                root.querySelector("#syfe-ab-reset")?.addEventListener("click", () => {
                    saveActionbarCfg(DEFAULT_ACTIONBAR.map(x => ({...x})));
                    dlg.destroy();
                    renderActionbar();
                });
                root.querySelector("#syfe-ab-save")?.addEventListener("click", () => {
                    const next: StartActionBtn[] = [];
                    root.querySelectorAll<HTMLElement>("[data-ab-row]").forEach(row => {
                        const act = (row.querySelector("[data-ab-act]") as HTMLSelectElement | null)?.value || "";
                        if (!act) return;
                        const labelInput = (row.querySelector("[data-ab-label]") as HTMLInputElement | null)?.value.trim() || "";
                        const optLabel = Array.from((row.querySelector("[data-ab-act]") as HTMLSelectElement).options).find(o => o.value === act)?.textContent || "按钮";
                        next.push({label: (labelInput || optLabel).slice(0, 20), act});
                    });
                    saveActionbarCfg(next);
                    dlg.destroy();
                    renderActionbar();
                    showMessage("已保存操作栏", 1500);
                });
            };
            function renderActionbar() {
                const list = loadActionbarCfg();
                actionbarEl.innerHTML = list.map((b, i) => `<button type="button" class="syfe-start__action-btn" data-action="ab-run" data-ab-idx="${i}" title="${escapeHTML(b.act)}">${escapeHTML(b.label)}</button>`).join("")
                    + `<button type="button" class="syfe-start__action-btn is-gear" data-action="ab-config" title="配置操作栏按钮">⚙</button>`;
            }
            renderActionbar();
            actionbarEl.addEventListener("click", (e: MouseEvent) => {
                const el = (e.target as HTMLElement).closest("[data-action]") as HTMLElement | null;
                if (!el) return;
                if (el.dataset.action === "ab-config") {
                    openActionbarDialog();
                    return;
                }
                if (el.dataset.action === "ab-run") {
                    const idx = Number(el.dataset.abIdx);
                    const item = loadActionbarCfg()[idx];
                    if (item) void runStartAction(item.act);
                }
            });

            // ---- 自动检测文件类型筛选芯片（Hearth Auto-detected filters） ----
            function renderChips() {
                const entries = (self._entries || []).filter(e => !e.isDir);
                if (!entries.length) {
                    chipsEl.innerHTML = "";
                    return;
                }
                const counts = new Map<string, number>();
                for (const e of entries) {
                    const cat = chipCatOfName(e.name);
                    counts.set(cat, (counts.get(cat) || 0) + 1);
                }
                const hidden = loadHiddenChips();
                const visible = CHIP_CATS.filter(c => (counts.get(c.id) || 0) > 0 && !hidden.includes(c.id));
                chipsEl.innerHTML = visible.map(c => `<button type="button" class="syfe-start__chip${self._activeChip === c.id ? " is-active" : ""}" data-chip="${c.id}" title="点击筛选；右键隐藏此芯片">${escapeHTML(c.label)}<span class="syfe-start__chip-count">${counts.get(c.id)}</span></button>`).join("")
                    + (hidden.length ? `<button type="button" class="syfe-start__chip syfe-start__chip--reset" data-chip-reset title="恢复已隐藏的筛选芯片">恢复筛选（${hidden.length}）</button>` : "");
            }
            function showChipListing() {
                const cat = self._activeChip;
                if (!cat) {
                    hideSuggest();
                    return;
                }
                const entries = (self._entries || []).filter(e => !e.isDir && chipCatOfName(e.name) === cat).slice(0, SUGGEST_LIMIT);
                const label = CHIP_CATS.find(c => c.id === cat)?.label || cat;
                if (!entries.length) {
                    suggestEl.innerHTML = `<div class="syfe-start__suggest-empty">「${escapeHTML(label)}」类型下没有文件</div>`;
                    suggestEl.style.display = "";
                    self._suggest = [];
                    self._suggestIndex = -1;
                    return;
                }
                const out: SuggestItem[] = entries.map(e => ({kind: "file" as const, path: e.path, name: e.name, isDir: false, hint: `类型筛选 · ${label}`}));
                self._suggest = out;
                self._suggestIndex = 0;
                renderSuggest(out, "");
            }
            renderChips();
            chipsEl.addEventListener("click", (e: MouseEvent) => {
                const t = e.target as HTMLElement;
                if (t.closest("[data-chip-reset]")) {
                    saveHiddenChips([]);
                    renderChips();
                    return;
                }
                const chip = t.closest("[data-chip]") as HTMLElement | null;
                if (!chip) return;
                const id = chip.dataset.chip || "";
                self._activeChip = self._activeChip === id ? "" : id;
                renderChips();
                if (inputEl.value.trim()) void runSearch();
                else if (self._activeChip) showChipListing();
                else hideSuggest();
            });
            chipsEl.addEventListener("contextmenu", (e: MouseEvent) => {
                const chip = (e.target as HTMLElement).closest("[data-chip]") as HTMLElement | null;
                if (!chip) return;
                e.preventDefault();
                const id = chip.dataset.chip || "";
                if (!id) return;
                const hidden = loadHiddenChips();
                if (!hidden.includes(id)) hidden.push(id);
                saveHiddenChips(hidden);
                if (self._activeChip === id) self._activeChip = "";
                renderChips();
                showMessage("已隐藏筛选芯片，可点「恢复筛选」找回", 2000);
            });

            // ---- 搜索建议 ----
            const hideSuggest = () => {
                suggestEl.style.display = "none";
                suggestEl.innerHTML = "";
                self._suggest = [];
                self._suggestIndex = -1;
            };

            const renderSuggest = (list: SuggestItem[], keyword: string) => {
                if (list.length === 0) {
                    suggestEl.innerHTML = `<div class="syfe-start__suggest-empty">没有匹配「${escapeHTML(keyword)}」的文件</div>`;
                    suggestEl.style.display = "";
                    self._suggest = [];
                    self._suggestIndex = -1;
                    return;
                }
                suggestEl.innerHTML = list.map((it, i) => {
                    const active = i === (self._suggestIndex ?? -1) ? " syfe-start__suggest-item--active" : "";
                    if (it.kind === "block") {
                        return `
                    <div class="syfe-start__suggest-item${active}" data-i="${i}">
                        ${docTreeIconHTML("", "file")}
                        <span class="syfe-start__suggest-name syfe-start__suggest-block">${escapeHTML((it.content || "").slice(0, 80))}</span>
                        <span class="syfe-start__suggest-path">${escapeHTML(it.hpath || "思源块")}</span>
                    </div>`;
                    }
                    if (it.kind === "tag") {
                        return `
                    <div class="syfe-start__suggest-item${active}" data-i="${i}">
                        <span class="syfe-start__suggest-tag">#</span>
                        <span class="syfe-start__suggest-name">${escapeHTML(it.name || "")}</span>
                        <span class="syfe-start__suggest-path">${escapeHTML(it.hpath || "标签 · 回车打开标签页")}</span>
                    </div>`;
                    }
                    if (it.kind === "command") {
                        return `
                    <div class="syfe-start__suggest-item${active}" data-i="${i}">
                        <span class="syfe-start__suggest-kind">命令</span>
                        <span class="syfe-start__suggest-name">${escapeHTML(it.name || "")}</span>
                        <span class="syfe-start__suggest-path">${escapeHTML(it.hpath || it.langKey || "")}</span>
                    </div>`;
                    }
                    if (it.kind === "doc") {
                        return `
                    <div class="syfe-start__suggest-item${active}" data-i="${i}">
                        ${docTreeIconHTML("", "file")}
                        <span class="syfe-start__suggest-name">${escapeHTML(it.name || "")}</span>
                        <span class="syfe-start__suggest-path">${escapeHTML(it.hpath || "思源文档")}</span>
                    </div>`;
                    }
                    if (it.kind === "web") {
                        return `
                    <div class="syfe-start__suggest-item${active}" data-i="${i}">
                        <svg><use xlink:href="#iconGlobe"></use></svg>
                        <span class="syfe-start__suggest-name">${escapeHTML(it.name || "网页搜索")}</span>
                        <span class="syfe-start__suggest-path">${escapeHTML(it.hpath || "")}</span>
                    </div>`;
                    }
                    return `
                    <div class="syfe-start__suggest-item${active}" data-i="${i}">
                        ${it.isDir ? folderIconHTML(it.name || "", false) : fileIconHTML(it.name || "")}
                        <span class="syfe-start__suggest-name">${escapeHTML(it.name || "")}</span>
                        <span class="syfe-start__suggest-path">${escapeHTML(it.hint || dirname(it.path || ""))}</span>
                    </div>`;
                }).join("");
                suggestEl.style.display = "";
            };

            // 回车 / 点击统一执行建议项
            const activateSuggest = async (target: SuggestItem) => {
                if (target.kind === "web") {
                    openWebSearch(target.webUrl!);
                } else if (target.kind === "block") {
                    void openSiyuanDoc(target.rootId || target.blockId!, plugin.app);
                } else if (target.kind === "doc") {
                    if (target.docId) void openSiyuanDoc(target.docId, plugin.app);
                } else if (target.kind === "tag") {
                    if (target.tag) {
                        try { await openOrCreateNativeTagPage(target.tag); } catch (e) { showMessage(`打开标签失败：${(e as Error)?.message || e}`, 2500, "error"); }
                    }
                } else if (target.kind === "command") {
                    if (target.langKey) {
                        const ok = await runPluginCommand(plugin, target.langKey);
                        if (!ok) showMessage("未找到命令或执行失败", 2500, "error");
                    }
                } else if (target.path && !target.isDir) {
                    openFileTab(plugin as any, target.path);
                }
            };

            // 思源块搜索:content LIKE 查询(SQL LIKE 通配符做基础转义,防通配全表)
            const escapeLike = (s: string): string =>
                s.replace(/[\\%_]/g, ch => "\\" + ch);
            async function searchBlocks(keyword: string): Promise<SuggestItem[]> {
                try {
                    const kw = escapeLike(keyword).replace(/'/g, "''");
                    const rs = await querySQL(
                        `SELECT id, root_id, content, hpath FROM blocks WHERE content LIKE '%${kw}%' ESCAPE '\\' ` +
                        `ORDER BY root_id DESC LIMIT ${BLOCK_SUGGEST_LIMIT}`);
                    const rows = Array.isArray(rs) ? rs : [];
                    return rows.map(r => ({
                        kind: "block" as const,
                        blockId: String(r.id || ""),
                        rootId: String(r.root_id || r.id || ""),
                        content: String(r.content || "").trim(),
                        hpath: String(r.hpath || "思源块"),
                    })).filter(it => it.blockId);
                } catch {
                    return [];
                }
            }

            // 网页搜索 URL:优先使用搜索行所选引擎，其次配置模板（默认 Bing）；经思源浏览器插件打开,未装/未就绪时回落系统浏览器
            function webSearchUrl(keyword: string, engineOverride?: string): string {
                const chosen = engineOverride !== undefined ? engineOverride : loadWebEngine();
                const tpl = chosen
                    ? engineById(chosen).tpl
                    : ((plugin.config?.startSearchWebUrl || "https://www.bing.com/search?q={q}").trim() || "https://www.bing.com/search?q={q}");
                return tpl.includes("{q}")
                    ? tpl.replace(/\{q\}/g, encodeURIComponent(keyword))
                    : tpl + encodeURIComponent(keyword);
            }
            function webSearchLabel(): string {
                const chosen = loadWebEngine();
                if (chosen) return engineById(chosen).label;
                return (plugin.config?.startSearchWebUrl || "").trim() || "默认 Bing";
            }
            // 网页搜索按钮旁的小箭头：为本次查询临时指定搜索引擎，不写入默认设置
            function toggleWebMenu(keyword: string): void {
                const existing = self.element.querySelector(".syfe-start__web-menu");
                if (existing) { existing.remove(); return; }
                const arrow = self.element.querySelector(".syfe-start__web-arrow") as HTMLElement | null;
                const wrap = arrow?.closest(".syfe-start__web-wrap") as HTMLElement | null;
                if (!wrap) return;
                const menu = document.createElement("div");
                menu.className = "syfe-start__web-menu";
                const items = [
                    {id: "", label: "默认模板（设置 / Bing）"},
                    ...WEB_ENGINES.map(e => ({id: e.id, label: e.label})),
                ];
                menu.innerHTML = items.map(it => `<button type="button" data-web-engine="${escapeHTML(it.id)}">${escapeHTML(it.label)}</button>`).join("");
                wrap.appendChild(menu);
                menu.addEventListener("click", (ev) => {
                    const btn = (ev.target as HTMLElement).closest("[data-web-engine]") as HTMLElement | null;
                    if (!btn) return;
                    const engineId = btn.dataset.webEngine || "";
                    menu.remove();
                    openWebSearch(webSearchUrl(keyword, engineId));
                });
                window.setTimeout(() => {
                    const onDown = (ev: MouseEvent) => {
                        if (!menu.isConnected) {
                            document.removeEventListener("mousedown", onDown);
                            return;
                        }
                        if (menu.contains(ev.target as Node)) return;
                        menu.remove();
                        document.removeEventListener("mousedown", onDown);
                    };
                    document.addEventListener("mousedown", onDown);
                }, 0);
            }
            function openWebSearch(url: string): void {
                const bp = (window as any).browserPlugin;
                if (bp && typeof bp.openUrl === "function") {
                    try {
                        bp.openUrl(url, {force: true});
                        return;
                    } catch { /* 落兜底 */ }
                }
                // 兜底:electron shell 打系统浏览器;再不行 window.open
                try {
                    const req = getNativeRequire();
                    const shell = req?.("electron")?.shell;
                    if (shell?.openExternal) {
                        void shell.openExternal(url);
                        return;
                    }
                } catch { /* 忽略 */ }
                window.open(url, "_blank");
            }

            const runSearch = async () => {
                const raw = inputEl.value.trim();
                if (!raw) {
                    hideSuggest();
                    return;
                }
                // `>` 命令模式：搜索并执行本插件注册的命令
                if (raw.startsWith(">")) {
                    const q = raw.slice(1).trim();
                    const cmds = rankCommands(listPluginCommands(plugin), q).slice(0, 20);
                    const cmdOut: SuggestItem[] = cmds.map(c => ({kind: "command" as const, langKey: c.langKey, name: c.name, hpath: c.hotkey || c.langKey}));
                    self._suggest = cmdOut;
                    self._suggestIndex = cmdOut.length ? 0 : -1;
                    if (!cmdOut.length) {
                        suggestEl.innerHTML = `<div class="syfe-start__suggest-empty">没有匹配「${escapeHTML(raw)}」的命令</div>`;
                        suggestEl.style.display = "";
                    } else {
                        renderSuggest(cmdOut, raw);
                    }
                    return;
                }
                // `#` 标签模式：匹配原生标签，回车打开标签页
                if (raw.startsWith("#")) {
                    const q = raw.slice(1).trim().toLowerCase();
                    let tags: string[] = [];
                    try { tags = await listAllTags(); } catch { tags = []; }
                    if (inputEl.value.trim() !== raw) return;
                    const matched = tags.filter(t => !q || t.toLowerCase().includes(q)).slice(0, 20);
                    const tagOut: SuggestItem[] = matched.map(t => ({kind: "tag" as const, tag: t, name: `#${t}`, hpath: "标签 · 回车打开标签页"}));
                    self._suggest = tagOut;
                    self._suggestIndex = tagOut.length ? 0 : -1;
                    if (!tagOut.length) {
                        suggestEl.innerHTML = `<div class="syfe-start__suggest-empty">没有匹配「${escapeHTML(raw)}」的标签</div>`;
                        suggestEl.style.display = "";
                    } else {
                        renderSuggest(tagOut, raw);
                    }
                    return;
                }
                // `key:value` 属性模式：匹配 frontmatter / 属性笔记
                const propMatch = /^([A-Za-z0-9_\u4e00-\u9fa5-]+):(.*)$/.exec(raw);
                if (propMatch && !(propMatch[1].length === 1 && /[A-Za-z]/.test(propMatch[1])) && !/^[\\/]/.test(propMatch[2].trim())) {
                    const key = propMatch[1];
                    const val = propMatch[2].trim().toLowerCase();
                    hintEl.textContent = "正在扫描属性…";
                    try {
                        const scanned = await scanPropertyNotesCached();
                        if (inputEl.value.trim() !== raw) return;
                        const matched = scanned.notes.filter(n => {
                            const fields = n.fields as Record<string, any>;
                            if (!fields || !(key in fields)) return false;
                            const fv = String(Array.isArray(fields[key]) ? fields[key].join(",") : (fields[key] ?? "")).toLowerCase();
                            return !val || fv.includes(val);
                        }).slice(0, 20);
                        const propOut: SuggestItem[] = matched.map(n => ({
                            kind: "file" as const,
                            path: n.path,
                            name: basename(n.path),
                            isDir: false,
                            hint: `${key}: ${String((n.fields as any)[key] ?? "").slice(0, 60)}`,
                        }));
                        self._suggest = propOut;
                        self._suggestIndex = propOut.length ? 0 : -1;
                        hintEl.textContent = `属性匹配 ${propOut.length} 条`;
                        if (!propOut.length) {
                            suggestEl.innerHTML = `<div class="syfe-start__suggest-empty">没有匹配「${escapeHTML(raw)}」的属性笔记</div>`;
                            suggestEl.style.display = "";
                        } else {
                            renderSuggest(propOut, raw);
                        }
                    } catch (e) {
                        hintEl.textContent = `属性扫描失败: ${e}`;
                    }
                    return;
                }
                // Quick switcher 搜索栏引擎（Hearth 3.5）：仅文件、路径子序列模糊 + frontmatter 别名
                if (loadStartSearchEngine() === "switcher") {
                    const chip = self._activeChip || "";
                    hintEl.textContent = "Quick switcher 搜索中…";
                    const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
                    const aliases = await getStartAliases();
                    if (inputEl.value.trim() !== raw) return;
                    const scored: Array<{entry: {path: string; name: string; isDir: boolean}; score: number; alias: string}> = [];
                    for (const entry of (self._entries || [])) {
                        if (entry.isDir) continue;
                        if (chip && chipCatOfName(entry.name) !== chip) continue;
                        const normPath = normalizeStartPath(entry.path).replace(/^data\//, "");
                        const entryAliases = aliases.get(normalizeStartPath(entry.path)) || [];
                        const aliasForEntry = entryAliases.find(a => tokens.some(t => fuzzyScore(a, t) >= 0)) || "";
                        let total = 0;
                        let ok = true;
                        for (const token of tokens) {
                            const byName = fuzzyScore(entry.name, token);
                            const byPath = fuzzyScore(normPath, token);
                            let byAlias = -1;
                            for (const a of entryAliases) {
                                const s = fuzzyScore(a, token);
                                if (s >= 0 && (byAlias < 0 || s < byAlias)) byAlias = s;
                            }
                            const best = Math.min(
                                byName >= 0 ? byName : 999,
                                // 仅文件夹/路径命中降权，名字命中优先；别名可胜过名字
                                byPath >= 0 ? byPath + 1 : 999,
                                byAlias >= 0 ? byAlias : 999,
                            );
                            if (best >= 999) { ok = false; break; }
                            total += best;
                        }
                        if (!ok) continue;
                        total += Math.min(4, entry.name.length * 0.05);
                        scored.push({entry, score: total, alias: aliasForEntry});
                    }
                    // 只按得分排序，不做字母 tie-break（与核心 switcher 一致）
                    scored.sort((a, b) => a.score - b.score);
                    const switcherOut: SuggestItem[] = scored.slice(0, SUGGEST_LIMIT - 1).map(x => {
                        const dir = dirname(x.entry.path);
                        return {
                            kind: "file" as const,
                            path: x.entry.path,
                            name: x.entry.name,
                            isDir: false,
                            hint: x.alias ? `别名：${x.alias} · ${dir}` : `${dir} · Quick switcher`,
                        };
                    });
                    switcherOut.push({
                        kind: "web",
                        webUrl: webSearchUrl(raw),
                        name: `在网页中搜索「${raw}」`,
                        hpath: webSearchLabel(),
                    });
                    hintEl.textContent = `Quick switcher · ${switcherOut.length - 1} 条文件匹配（路径 / 别名）`;
                    self._suggest = switcherOut;
                    self._suggestIndex = switcherOut.length ? 0 : -1;
                    renderSuggest(switcherOut, raw);
                    return;
                }
                const keyword = raw;
                const kwLower = keyword.toLowerCase();
                const seen = new Set<string>();
                const out: SuggestItem[] = [];
                const chip = self._activeChip || "";
                // 先匹配本地三组(固定/收藏/最近),外部路径也能搜到
                const local = (self._items || []).filter(it => it.kind === "file" && it.path);
                for (const it of local) {
                    if (out.length >= SUGGEST_LIMIT) break;
                    const bn = basename(it.path!);
                    const name = bn.toLowerCase();
                    if (!name.includes(kwLower) || seen.has(it.path!)) continue;
                    if (chip && chipCatOfName(bn) !== chip) continue;
                    seen.add(it.path!);
                    out.push({kind: "file", path: it.path!, name: bn, isDir: false});
                }
                // 再补全盘索引结果
                for (const e of self._entries || []) {
                    if (out.length >= SUGGEST_LIMIT) break;
                    if (seen.has(e.path) || !e.name.toLowerCase().includes(kwLower)) continue;
                    if (chip && (e.isDir || chipCatOfName(e.name) !== chip)) continue;
                    seen.add(e.path);
                    out.push({kind: "file", path: e.path, name: e.name, isDir: e.isDir});
                }
                // 末尾固定一个网页搜索入口(本地无命中时也能一键出去)
                out.push({
                    kind: "web",
                    webUrl: webSearchUrl(keyword),
                    name: `在网页中搜索「${keyword}」`,
                    hpath: webSearchLabel(),
                });
                const fileCount = out.length;
                self._suggest = out;
                self._suggestIndex = out.length > 0 ? 0 : -1;
                renderSuggest(out, keyword);
                // 思源块搜索(设置开关控制):异步查询,回来后插到网页入口之前重绘
                if (plugin.config?.startSearchBlocks !== false && (!chip || chip === "md")) {
                    const blocks = await searchBlocks(keyword);
                    if (blocks.length > 0 && inputEl.value.trim() === keyword && self._suggest?.length) {
                        const webEntry = self._suggest[self._suggest.length - 1];
                        self._suggest = [...self._suggest.slice(0, fileCount - 1), ...blocks, webEntry];
                        renderSuggest(self._suggest, keyword);
                    }
                }
            };

            let searchTimer: any = null;
            const inputHandler = () => {
                if (self._activeChip && !inputEl.value.trim()) {
                    // 清空关键词后仍保留筛选芯片时，显示当前类型列表
                    if (searchTimer) clearTimeout(searchTimer);
                    showChipListing();
                    return;
                }
                if (searchTimer) clearTimeout(searchTimer);
                searchTimer = setTimeout(runSearch, 150);
            };
            this._inputHandler = inputHandler;
            inputEl.addEventListener("input", inputHandler);
            // 空搜索框获得焦点时显示最近文件（Hearth Recent files）
            const focusHandler = () => {
                if (inputEl.value.trim() || self._activeChip) return;
                const recents: SuggestItem[] = recentToItems().slice(0, 10).map(it => it.kind === "doc"
                    ? {kind: "doc" as const, docId: it.id, name: it.title, hpath: it.sub || "思源文档"}
                    : {kind: "file" as const, path: it.path, name: it.title, hint: it.sub || dirname(it.path || "")});
                if (!recents.length) return;
                self._suggest = recents;
                self._suggestIndex = 0;
                renderSuggest(recents, "");
            };
            this._focusHandler = focusHandler;
            inputEl.addEventListener("focus", focusHandler);
            engineSel.addEventListener("change", () => {
                saveWebEngine(engineSel.value);
                if (inputEl.value.trim() && !inputEl.value.trim().startsWith(">") && !inputEl.value.trim().startsWith("#")) void runSearch();
            });

            const keyHandler = (e: KeyboardEvent) => {
                // 只在焦点位于本页搜索框时处理建议导航
                if (document.activeElement !== inputEl) return;
                const list = self._suggest || [];
                if (e.key === "Escape") {
                    hideSuggest();
                    return;
                }
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    if (list.length === 0) return;
                    e.preventDefault();
                    const cur = self._suggestIndex ?? -1;
                    const next = e.key === "ArrowDown"
                        ? Math.min(cur + 1, list.length - 1)
                        : Math.max(cur - 1, 0);
                    self._suggestIndex = next;
                    renderSuggest(list, inputEl.value.trim());
                    return;
                }
                if (e.key === "Enter") {
                    const cur = self._suggestIndex ?? -1;
                    const target = list[cur] || list[0];
                    if (!target) return;
                    e.preventDefault();
                    hideSuggest();
                    inputEl.value = "";
                    void activateSuggest(target);
                }
            };
            this._keyHandler = keyHandler;
            inputEl.addEventListener("keydown", keyHandler);

            // 建议列表点击打开
            suggestEl.addEventListener("click", (e: MouseEvent) => {
                const el = (e.target as HTMLElement).closest("[data-i]") as HTMLElement | null;
                if (!el) return;
                const target = (self._suggest || [])[Number(el.dataset.i)];
                if (!target) return;
                hideSuggest();
                inputEl.value = "";
                void activateSuggest(target);
            });

            // ---- 数据变化自动重绘 ----
            const changedHandler = () => render();
            this._changedHandler = changedHandler;
            window.addEventListener(START_PAGE_CHANGED_EVENT, changedHandler);
            window.addEventListener(RECENTS_CHANGED_EVENT, changedHandler);
            const plannerChangedHandler = () => render();
            this._plannerChangedHandler = plannerChangedHandler;
            window.addEventListener(PLANNER_CHANGED_EVENT, plannerChangedHandler);
            // 图标主题是随扩展异步加载的,就绪后重绘一次,条目图标才是虚拟文档树同款
            const iconsHandler = () => render();
            this._iconsHandler = iconsHandler;
            window.addEventListener(ICON_THEME_CHANGED_EVENT, iconsHandler);
            // 仪表盘面板切换 / 外观保存后同步本面板的搜索区可见性（Hearth Search visibility）
            const syncSearchVisibility = () => {
                const show = getActiveDashSearchVisible();
                const chrome = getActiveDashSearchChrome();
                const topEl = self.element.querySelector(".syfe-start__top") as HTMLElement | null;
                topEl?.classList.toggle("syfe-start__top--hidden", !show);
                chipsEl.classList.toggle("syfe-start__chips--hidden", !show || !chrome.chips);
                actionbarEl.classList.toggle("syfe-start__actionbar--hidden", !show);
                inputEl.placeholder = chrome.placeholder || "搜索文件 / #标签 / 属性:值 / >命令（↑↓ 回车）";
                const customBtn = self.element.querySelector(".syfe-start__custom-btn") as HTMLElement | null;
                if (customBtn) {
                    customBtn.textContent = chrome.btnLabel;
                    customBtn.style.display = show && chrome.btnLabel ? "" : "none";
                    customBtn.title = chrome.btnUrl ? "用本面板自定义链接搜索当前关键词" : "请先在 面板外观 → 搜索区外观 填写按钮链接模板";
                }
                if (!show) hideSuggest();
                const mobileCfg = loadDashMobileSettings();
                self.element.classList.toggle("syfe-mobile-full-search", mobileCfg.fullSearch !== false);
                self.element.classList.toggle("syfe-mobile-search-only", mobileCfg.searchOnly === true);
            };
            const panelsHandler = () => syncSearchVisibility();
            this._panelsHandler = panelsHandler;
            window.addEventListener(DASH_PANELS_CHANGED_EVENT, panelsHandler);
            syncSearchVisibility();
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: StartTabInstance) {
            if ((this as any)._vvHandler && window.visualViewport) {
                window.visualViewport.removeEventListener("resize", (this as any)._vvHandler);
            }
            if (this._bodyEl && this._clickHandler) {
                this._bodyEl.removeEventListener("click", this._clickHandler);
            }
            if (this._bodyEl && this._contextHandler) {
                this._bodyEl.removeEventListener("contextmenu", this._contextHandler);
            }
            if (this._inputEl && this._keyHandler) {
                this._inputEl.removeEventListener("keydown", this._keyHandler);
            }
            if (this._inputEl && this._inputHandler) {
                this._inputEl.removeEventListener("input", this._inputHandler);
            }
            if (this._inputEl && this._focusHandler) {
                this._inputEl.removeEventListener("focus", this._focusHandler);
            }
            if (this._panelsHandler) {
                window.removeEventListener(DASH_PANELS_CHANGED_EVENT, this._panelsHandler);
            }
            if (this._changedHandler) {
                window.removeEventListener(START_PAGE_CHANGED_EVENT, this._changedHandler);
                window.removeEventListener(RECENTS_CHANGED_EVENT, this._changedHandler);
            }
            if (this._plannerChangedHandler) {
                window.removeEventListener(PLANNER_CHANGED_EVENT, this._plannerChangedHandler);
            }
            if (this._iconsHandler) {
                window.removeEventListener(ICON_THEME_CHANGED_EVENT, this._iconsHandler);
            }
            this._plannerChangedHandler = undefined;
            this._bodyEl = undefined;
            this._suggestEl = undefined;
            this._inputEl = undefined;
            this._items = undefined;
            this._suggest = undefined;
            this._entries = undefined;
        },
    };
}
