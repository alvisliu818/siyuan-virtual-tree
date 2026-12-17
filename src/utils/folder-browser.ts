// 文件夹浏览器（对应 Hearth 3.4 #375）：独立浮窗 / 页签、列表或带预览的平铺、子文件夹折叠、
// 前进后退历史、右键文档/文件夹菜单、定时跟随重命名/移动/删除；数据仍来自当前思源库。
import {Dialog, Menu, showMessage} from "siyuan";
import {querySQL} from "../api/file";
import {getBlockKramdown} from "../api/block-io";
import {openSiyuanDoc} from "../components/entry-menu";
import {showDocMenu} from "../components/doc-menu";
import {adoptDialogToTab, registerDialogRestorer} from "../tabs/dialog-host-tab";
import {isExternalCallsDisabled} from "./privacy-settings";
import {revealInSystemExplorer} from "./external-app";

export const FOLDER_BROWSER_KEYS = {
    path: "syfe-extra-folder-path-v1",
    layout: "syfe-folder-browser-layout-v1",
    tileSize: "syfe-folder-browser-tile-size-v1",
    covers: "syfe-folder-browser-covers-v1",
    openMode: "syfe-folder-browser-open-mode-v1",
    folded: "syfe-folder-browser-folded-v1",
} as const;

export function getFolderBrowserOpenMode(): "dialog" | "tab" {
    try {
        return localStorage.getItem(FOLDER_BROWSER_KEYS.openMode) === "tab" ? "tab" : "dialog";
    } catch {
        return "dialog";
    }
}

export function setFolderBrowserOpenMode(mode: string): void {
    try {
        localStorage.setItem(FOLDER_BROWSER_KEYS.openMode, mode === "tab" ? "tab" : "dialog");
    } catch {
        // ignore
    }
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

function readLS(key: string, fallback = ""): string {
    try {
        return localStorage.getItem(key) ?? fallback;
    } catch {
        return fallback;
    }
}

function writeLS(key: string, value: string): void {
    try {
        localStorage.setItem(key, value);
    } catch {
        // ignore
    }
}

type FbLayout = "list" | "tiles";
type FbTileSize = "small" | "medium" | "large";

function readLayout(): FbLayout {
    return readLS(FOLDER_BROWSER_KEYS.layout, "list") === "tiles" ? "tiles" : "list";
}

function readTileSize(): FbTileSize {
    const raw = readLS(FOLDER_BROWSER_KEYS.tileSize, "small");
    return raw === "medium" || raw === "large" ? raw : "small";
}

function readCovers(): boolean {
    return readLS(FOLDER_BROWSER_KEYS.covers, "1") !== "0";
}

interface FbDoc {
    id: string;
    title: string;
    box: string;
    segs: string[];
    path: string;
}

interface FbFolderRec {
    path: string;
    name: string;
    parent: string;
    count: number;
    docId: string;
    docTitle: string;
}

interface FbIndex {
    docs: FbDoc[];
    folderPaths: Set<string>;
    folders: Map<string, FbFolderRec>;
    filesByParent: Map<string, FbDoc[]>;
    pathToDoc: Map<string, FbDoc>;
}

function buildIndex(rows: any[]): FbIndex {
    const docs: FbDoc[] = [];
    for (const r of rows || []) {
        const id = String(r?.id || "");
        if (!id) continue;
        const segs = String(r?.hpath || "").split("/").filter(Boolean);
        if (!segs.length) continue;
        docs.push({
            id,
            title: String(r?.content || segs[segs.length - 1] || "未命名"),
            box: String(r?.box || ""),
            segs,
            path: segs.join("/"),
        });
    }
    const pathToDoc = new Map<string, FbDoc>();
    for (const d of docs) {
        if (!pathToDoc.has(d.path)) pathToDoc.set(d.path, d);
    }
    const folderPaths = new Set<string>();
    for (const d of docs) {
        for (let i = 1; i < d.segs.length; i++) folderPaths.add(d.segs.slice(0, i).join("/"));
    }
    const folders = new Map<string, FbFolderRec>();
    for (const fp of folderPaths) {
        const segs = fp.split("/");
        const parent = segs.slice(0, -1).join("/");
        const d = pathToDoc.get(fp);
        folders.set(fp, {path: fp, name: segs[segs.length - 1], parent, count: 0, docId: d?.id || "", docTitle: d?.title || ""});
    }
    for (const d of docs) {
        for (let i = 1; i < d.segs.length; i++) {
            const fp = d.segs.slice(0, i).join("/");
            const rec = folders.get(fp);
            if (rec) rec.count++;
        }
    }
    const filesByParent = new Map<string, FbDoc[]>();
    for (const d of docs) {
        if (folderPaths.has(d.path)) continue;
        const parent = d.segs.slice(0, -1).join("/");
        const list = filesByParent.get(parent) || [];
        list.push(d);
        filesByParent.set(parent, list);
    }
    return {docs, folderPaths, folders, filesByParent, pathToDoc};
}

function immediateSubfolders(idx: FbIndex, curPath: string): FbFolderRec[] {
    const out: FbFolderRec[] = [];
    for (const rec of idx.folders.values()) {
        if (rec.parent === curPath) out.push(rec);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

function filesIn(idx: FbIndex, path: string): FbDoc[] {
    const list = (idx.filesByParent.get(path) || []).slice();
    if (path) {
        const curDoc = idx.pathToDoc.get(path);
        if (curDoc) list.unshift(curDoc);
    }
    const seen = new Set<string>();
    return list.filter(d => seen.has(d.id) ? false : (seen.add(d.id), true));
}

function clampPath(idx: FbIndex, raw: string): string {
    const segs = raw.split("/").filter(Boolean);
    while (segs.length) {
        const p = segs.join("/");
        if (idx.folderPaths.has(p)) return p;
        segs.pop();
    }
    return "";
}

const previewCache = new Map<string, {text: string; cover: string}>();
const sessionFolds = (() => {
    try {
        const raw = JSON.parse(localStorage.getItem(FOLDER_BROWSER_KEYS.folded) || "[]");
        return new Set<string>(Array.isArray(raw) ? raw.map(String).filter(Boolean) : []);
    } catch {
        return new Set<string>();
    }
})();

function saveSessionFolds(): void {
    try {
        localStorage.setItem(FOLDER_BROWSER_KEYS.folded, JSON.stringify(Array.from(sessionFolds)));
    } catch {
        // ignore
    }
}

function stripPreview(md: string): {text: string; cover: string} {
    let raw = String(md || "").replace(/\r\n?/g, "\n");
    let cover = "";
    const imgMatch = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(raw);
    if (imgMatch) {
        let src = imgMatch[1].trim().replace(/^<|>$/g, "");
        if (/^https?:\/\//i.test(src)) {
            if (!isExternalCallsDisabled()) cover = src;
        } else if (/^assets\//.test(src)) {
            cover = "/" + src;
        } else if (src.startsWith("/assets/")) {
            cover = src;
        }
    }
    raw = raw
        .replace(/^---\n[\s\S]*?\n---\n/, "")
        .replace(/^\s*---\s*$/gm, "")
        .replace(/^(?:>\s*)?\{:[^}]*\}\s*$/gm, "")
        .replace(/```[\s\S]*?```/g, "")
        .replace(/\{\{[\s\S]*?\}\}/g, "")
        .replace(/\{:[^}]*\}/g, "")
        .replace(/`[^`]*`/g, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^\s{0,3}(#{1,6}|[-*+]>?|>)\s+/gm, "")
        .replace(/<[^>]+>/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    return {text: raw.slice(0, 320), cover};
}

async function loadPreview(id: string): Promise<{text: string; cover: string}> {
    const cached = previewCache.get(id);
    if (cached) return cached;
    let result: {text: string; cover: string} = {text: "", cover: ""};
    try {
        const md = await getBlockKramdown(id);
        result = stripPreview(md);
    } catch {
        result = {text: "", cover: ""};
    }
    previewCache.set(id, result);
    return result;
}

function renderListItems(files: FbDoc[]): string {
    if (!files.length) return "";
    return `<div class="syfe-fb-list">${files.map(d => `<div class="syfe-fb-item syfe-folder-file" data-fb-file="${escAttr(d.id)}" data-doc-id="${escAttr(d.id)}" data-folder-name="${escAttr(d.title)}" title="${escAttr(d.title)}">
        <span class="syfe-fb-itemicon">📄</span><span class="syfe-fb-itemtitle">${esc(d.title || "未命名")}</span>
    </div>`).join("")}</div>`;
}

function renderTileItems(files: FbDoc[], size: FbTileSize, covers: boolean): string {
    if (!files.length) return "";
    return `<div class="syfe-fb-tiles is-size-${size}${covers ? " has-covers" : ""}">${files.map(d => `<div class="syfe-fb-tile syfe-folder-file" data-fb-file="${escAttr(d.id)}" data-doc-id="${escAttr(d.id)}" data-folder-name="${escAttr(d.title)}" title="${escAttr(d.title)}">
        <div class="syfe-fb-tiletitle">${esc(d.title || "未命名")}</div>
        <div class="syfe-fb-tileexcerpt" data-fb-excerpt>加载预览…</div>
        ${covers ? `<div class="syfe-fb-tilecover" data-fb-cover></div>` : ""}
    </div>`).join("")}</div>`;
}

export interface FolderBrowserTabState {
    path?: string;
    history?: string[];
    historyIdx?: number;
    layout?: string;
    tileSize?: string;
    covers?: string;
}

const FOLDER_TAB_STATE_PREFIX = "syfe-folder-browser-tab-state-v1:";

function readFolderTabState(stateKey: string): FolderBrowserTabState | null {
    if (!stateKey) return null;
    try {
        const raw = localStorage.getItem(FOLDER_TAB_STATE_PREFIX + stateKey);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed as FolderBrowserTabState : null;
    } catch {
        return null;
    }
}

function writeFolderTabState(stateKey: string, state: FolderBrowserTabState): void {
    if (!stateKey) return;
    try {
        localStorage.setItem(FOLDER_TAB_STATE_PREFIX + stateKey, JSON.stringify(state));
    } catch {
        // 空间不足时放弃页签恢复状态，不影响当前浏览
    }
}

export function openFolderBrowser(
    plugin: any,
    startPath?: string,
    options?: {
        openIn?: "dialog" | "tab";
        skipAdopt?: boolean;
        restoreState?: FolderBrowserTabState & {stateKey?: string};
    },
): Dialog | null {
    const stateKey = String(options?.restoreState?.stateKey || `fb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    const saved = options?.restoreState || readFolderTabState(stateKey);
    if (saved?.layout === "tiles" || saved?.layout === "list") writeLS(FOLDER_BROWSER_KEYS.layout, saved.layout);
    if (saved?.tileSize === "small" || saved?.tileSize === "medium" || saved?.tileSize === "large") writeLS(FOLDER_BROWSER_KEYS.tileSize, saved.tileSize);
    if (saved?.covers === "1" || saved?.covers === "0") writeLS(FOLDER_BROWSER_KEYS.covers, saved.covers);
    const initialRaw = String(saved?.path ?? startPath ?? readLS(FOLDER_BROWSER_KEYS.path, ""));
    const dlg = new Dialog({
        title: "文件夹浏览器",
        width: "880px",
        height: "82vh",
        content: `<div class="syfe-fb"><div class="syfe-fb__scroll"><div class="syfe-start__dash-empty">扫描文件夹…</div></div></div>`,
    });
    const root = dlg.element.querySelector(".syfe-fb") as HTMLElement | null;
    if (!root) return dlg;

    let index: FbIndex | null = null;
    let signature = "";
    let currentPath = initialRaw.replace(/^\/+|\/+$/g, "");
    const savedHistory = Array.isArray(saved?.history) ? saved!.history.map(p => String(p || "").replace(/^\/+|\/+$/g, "")) : [];
    const savedIdx = Number(saved?.historyIdx);
    let history: string[] = savedHistory.length ? savedHistory : [currentPath];
    let historyIdx = Number.isInteger(savedIdx) && savedIdx >= 0 && savedIdx < history.length ? savedIdx : history.length - 1;
    if (!savedHistory.length && initialRaw) {
        currentPath = history[historyIdx] || currentPath;
    }
    let observer: IntersectionObserver | null = null;
    let timer = 0;
    let longPressTimer = 0;
    let longPressTarget: HTMLElement | null = null;
    let longPressX = 0;
    let longPressY = 0;

    const isTabHosted = () => !!dlg.element.closest(".syfe-dh");

    const persistTabState = () => {
        if (!isTabHosted()) return;
        writeFolderTabState(stateKey, {
            path: currentPath,
            history: history.slice(),
            historyIdx,
            layout: readLayout(),
            tileSize: readTileSize(),
            covers: readCovers() ? "1" : "0",
        });
    };

    const setPath = (path: string, push = true) => {
        currentPath = path.replace(/^\/+|\/+$/g, "");
        writeLS(FOLDER_BROWSER_KEYS.path, currentPath);
        if (push) {
            history = history.slice(0, historyIdx + 1);
            if (history[history.length - 1] !== currentPath) history.push(currentPath);
            historyIdx = history.length - 1;
        }
        persistTabState();
        render(true);
    };

    const openInSystemExplorer = async () => {
        let box = "";
        if (index) {
            const top = currentPath.split("/").filter(Boolean)[0] || "";
            if (top) {
                const doc = index.pathToDoc.get(top) || index.docs.find(d => d.segs[0] === top);
                box = doc?.box || "";
            }
            if (!box) box = index.docs[0]?.box || "";
        }
        try {
            await revealInSystemExplorer(box ? `/data/${box}` : "/data", true);
        } catch (e) {
            showMessage(`无法打开系统资源管理器：${(e as Error)?.message || e}`, 3000, "error");
        }
    };

    const scrollBox = () => root.querySelector(".syfe-fb__scroll") as HTMLElement | null;

    const updateFoldAllLabel = () => {
        const btn = root.querySelector('[data-fb-act="fold-all"]') as HTMLElement | null;
        if (!btn || !index) return;
        const subs = immediateSubfolders(index, currentPath);
        const allFolded = subs.length > 0 && subs.every(f => sessionFolds.has(f.path));
        btn.textContent = allFolded ? "展开全部" : "折叠全部";
        btn.toggleAttribute("disabled", subs.length === 0);
    };

    const observeTiles = () => {
        observer?.disconnect();
        observer = null;
        const tiles = Array.from(root.querySelectorAll<HTMLElement>(".syfe-fb-tile[data-doc-id]"));
        if (!tiles.length) return;
        if (typeof IntersectionObserver === "undefined") {
            tiles.forEach(t => void loadTilePreview(t, true));
            return;
        }
        observer = new IntersectionObserver(entries => {
            for (const ent of entries) {
                if (!ent.isIntersecting) continue;
                const tile = ent.target as HTMLElement;
                observer?.unobserve(tile);
                void loadTilePreview(tile, false);
            }
        }, {root: scrollBox(), rootMargin: "240px 0px"});
        tiles.forEach(t => observer!.observe(t));
    };

    const loadTilePreview = async (tile: HTMLElement, immediate: boolean) => {
        if (tile.dataset.previewLoaded === "1" || tile.dataset.previewLoading === "1") return;
        const id = tile.dataset.docId || "";
        if (!id) return;
        tile.dataset.previewLoading = "1";
        const preview = await loadPreview(id);
        tile.dataset.previewLoading = "";
        tile.dataset.previewLoaded = "1";
        if (!tile.isConnected) return;
        const ex = tile.querySelector("[data-fb-excerpt]") as HTMLElement | null;
        if (ex) ex.textContent = preview.text || "（空文档）";
        const coverBox = tile.querySelector("[data-fb-cover]") as HTMLElement | null;
        if (coverBox && preview.cover) {
            const img = document.createElement("img");
            img.loading = "lazy";
            img.alt = "";
            img.src = preview.cover;
            coverBox.appendChild(img);
        }
        if (immediate) tile.dataset.previewLoaded = "1";
    };

    const render = (resetScroll = false) => {
        if (!index) return;
        currentPath = clampPath(index, currentPath);
        const scroll = scrollBox();
        const keepScroll = resetScroll ? 0 : (scroll?.scrollTop || 0);
        const layout = readLayout();
        const tileSize = readTileSize();
        const covers = readCovers();
        const curSegs = currentPath ? currentPath.split("/") : [];
        const subs = immediateSubfolders(index, currentPath);
        const rootFiles = filesIn(index, currentPath);
        const crumbs: string[] = [`<button class="syfe-fb-crumb${currentPath ? "" : " is-current"}" data-fb-act="crumb" data-fb-path="">🏠 全部</button>`];
        curSegs.forEach((seg, i) => {
            const path = curSegs.slice(0, i + 1).join("/");
            const rec = index!.folders.get(path);
            crumbs.push(`<span class="syfe-fb-sep">/</span><button class="syfe-fb-crumb${i === curSegs.length - 1 ? " is-current" : ""}" data-fb-act="crumb" data-fb-path="${escAttr(path)}" data-fb-folder-doc-id="${escAttr(rec?.docId || "")}" data-folder-name="${escAttr(seg)}">${esc(seg)}</button>`);
        });
        const renderItems = (files: FbDoc[]) => layout === "tiles" ? renderTileItems(files, tileSize, covers) : renderListItems(files);
        const rootBlock = rootFiles.length ? `<section class="syfe-fb-panel syfe-fb-current">
            <div class="syfe-fb-panelhead"><span class="syfe-fb-headlabel">📄 ${currentPath ? "本文件夹文档" : "根目录文档"}</span><span class="syfe-fb-count">${rootFiles.length} 篇</span></div>
            ${renderItems(rootFiles)}
        </section>` : "";
        const panelBlocks = subs.map(f => {
            const folded = sessionFolds.has(f.path);
            const files = filesIn(index!, f.path);
            const nested = immediateSubfolders(index!, f.path);
            const body = files.length
                ? renderItems(files)
                : `<div class="syfe-fb-empty">${nested.length ? `含 ${nested.length} 个子文件夹：${nested.slice(0, 8).map(n => esc(n.name)).join("、")}${nested.length > 8 ? "…" : ""}` : "这个文件夹下暂无文档"}</div>`;
            return `<section class="syfe-fb-panel${folded ? " is-folded" : ""}" data-fb-panel="${escAttr(f.path)}">
                <div class="syfe-fb-panelhead syfe-folder-row" data-fb-folder-doc-id="${escAttr(f.docId)}" data-fb-folder-path="${escAttr(f.path)}" data-folder="${escAttr(f.path)}" data-folder-name="${escAttr(f.name)}">
                    <button type="button" class="syfe-fb-chevron" data-fb-act="fold" data-fb-path="${escAttr(f.path)}" title="${folded ? "展开" : "折叠"}">${folded ? "▸" : "▾"}</button>
                    <button type="button" class="syfe-fb-folderlink" data-fb-act="enter" data-fb-path="${escAttr(f.path)}" title="进入 ${escAttr(f.name)}">📁 ${esc(f.name)}</button>
                    <span class="syfe-fb-count">${f.count} 篇</span>
                    <span class="fn__flex-1"></span>
                    <button type="button" class="b3-button b3-button--text syfe-fb-enterbtn" data-fb-act="enter" data-fb-path="${escAttr(f.path)}">进入 →</button>
                </div>
                <div class="syfe-fb-panelbody">${body}</div>
            </section>`;
        }).join("");
        const toolRow = `<div class="syfe-fb-toolbar">
            <button type="button" class="b3-button b3-button--outline syfe-fb-iconbtn" data-fb-act="back" title="后退"${historyIdx <= 0 ? " disabled" : ""}>←</button>
            <button type="button" class="b3-button b3-button--outline syfe-fb-iconbtn" data-fb-act="forward" title="前进"${historyIdx >= history.length - 1 ? " disabled" : ""}>→</button>
            <button type="button" class="b3-button b3-button--outline syfe-fb-iconbtn" data-fb-act="up" title="上一级"${currentPath ? "" : " disabled"}>↑</button>
            <div class="syfe-fb-crumbs">${crumbs.join("")}</div>
            <span class="fn__flex-1"></span>
            <button type="button" class="b3-button b3-button--outline syfe-fb-tinybtn" data-fb-act="refresh" title="重新扫描">↻</button>
            <button type="button" class="b3-button b3-button--outline syfe-fb-tinybtn" data-fb-act="explorer" title="在系统文件资源管理器中打开当前笔记本目录">📂 资源管理器</button>
        </div>
        <div class="syfe-fb-toolbar">
            <label class="syfe-fb-field"><span>布局</span><select class="b3-select" data-fb-field="layout">
                <option value="list"${layout === "list" ? " selected" : ""}>列表</option>
                <option value="tiles"${layout === "tiles" ? " selected" : ""}>平铺（带预览）</option>
            </select></label>
            <label class="syfe-fb-field syfe-fb-tilesize" style="${layout === "tiles" ? "" : "display:none"}"><span>尺寸</span><select class="b3-select" data-fb-field="tileSize">
                <option value="small"${tileSize === "small" ? " selected" : ""}>小</option>
                <option value="medium"${tileSize === "medium" ? " selected" : ""}>中</option>
                <option value="large"${tileSize === "large" ? " selected" : ""}>大</option>
            </select></label>
            <label class="syfe-fb-check" style="${layout === "tiles" ? "" : "display:none"}"><input type="checkbox" data-fb-field="covers"${covers ? " checked" : ""}><span>图片预览</span></label>
            <span class="fn__flex-1"></span>
            <button type="button" class="b3-button b3-button--text syfe-fb-tinybtn" data-fb-act="fold-all">${subs.length && subs.every(f => sessionFolds.has(f.path)) ? "展开全部" : "折叠全部"}</button>
        </div>`;
        const bodyInner = `${rootBlock}${panelBlocks}${!rootBlock && !panelBlocks ? `<div class="syfe-fb-empty syfe-start__dash-empty">${currentPath ? "这个文件夹下没有文档" : "还没有文档"}</div>` : ""}`;
        root.innerHTML = `<div class="syfe-fb__scroll">${toolRow}<div class="syfe-fb__body">${bodyInner}</div></div>`;
        const nextScroll = scrollBox();
        if (nextScroll) nextScroll.scrollTop = keepScroll;
        observeTiles();
    };

    const reload = async (force = false) => {
        try {
            const rows = await querySQL("SELECT id, content, hpath, box FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 2000");
            const sig = JSON.stringify((rows || []).map((r: any) => [r?.id, r?.content, r?.hpath, r?.box]));
            if (!force && sig === signature && index) return;
            signature = sig;
            index = buildIndex(rows || []);
            currentPath = clampPath(index, currentPath);
            history = history.map(p => clampPath(index!, p));
            if (history[historyIdx] !== currentPath) {
                history = history.slice(0, historyIdx + 1);
                history.push(currentPath);
                historyIdx = history.length - 1;
            }
            previewCache.clear();
            render(true);
        } catch (e) {
            if (!index) {
                root.innerHTML = `<div class="syfe-fb__scroll"><div class="syfe-start__dash-empty">文件夹读取失败：${esc((e as Error)?.message || e)}</div></div>`;
            }
        }
    };

    const openDoc = (id: string) => {
        if (!id) return;
        void openSiyuanDoc(id, plugin?.app);
        if (!isTabHosted()) {
            try { dlg.destroy(); } catch { /* ignore */ }
        }
    };

    root.addEventListener("click", (e) => {
        const target = e.target as HTMLElement | null;
        const actEl = target?.closest?.("[data-fb-act]") as HTMLElement | null;
        if (actEl) {
            const act = actEl.dataset.fbAct || "";
            if (act === "back") {
                if (historyIdx > 0) { historyIdx--; currentPath = history[historyIdx]; writeLS(FOLDER_BROWSER_KEYS.path, currentPath); persistTabState(); render(true); }
                return;
            }
            if (act === "forward") {
                if (historyIdx < history.length - 1) { historyIdx++; currentPath = history[historyIdx]; writeLS(FOLDER_BROWSER_KEYS.path, currentPath); persistTabState(); render(true); }
                return;
            }
            if (act === "up") {
                const segs = currentPath.split("/").filter(Boolean);
                segs.pop();
                setPath(segs.join("/"));
                return;
            }
            if (act === "refresh") { void reload(true); return; }
            if (act === "explorer") { void openInSystemExplorer(); return; }
            if (act === "crumb" || act === "enter") {
                e.stopPropagation();
                setPath(actEl.dataset.fbPath || "");
                return;
            }
            if (act === "fold") {
                const p = actEl.dataset.fbPath || "";
                if (!p) return;
                if (sessionFolds.has(p)) sessionFolds.delete(p); else sessionFolds.add(p);
                saveSessionFolds();
                const panel = actEl.closest(".syfe-fb-panel") as HTMLElement | null;
                if (panel) panel.classList.toggle("is-folded", sessionFolds.has(p));
                actEl.textContent = sessionFolds.has(p) ? "▸" : "▾";
                updateFoldAllLabel();
                return;
            }
            if (act === "fold-all") {
                if (!index) return;
                const subs = immediateSubfolders(index, currentPath);
                const allFolded = subs.length > 0 && subs.every(f => sessionFolds.has(f.path));
                subs.forEach(f => { if (allFolded) sessionFolds.delete(f.path); else sessionFolds.add(f.path); });
                saveSessionFolds();
                render(false);
                return;
            }
        }
        const fileEl = target?.closest?.("[data-fb-file]") as HTMLElement | null;
        if (fileEl) openDoc(fileEl.dataset.fbFile || "");
    });

    root.addEventListener("change", (e) => {
        const field = e.target as HTMLInputElement | null;
        const key = field?.dataset?.fbField || "";
        if (key === "layout") {
            writeLS(FOLDER_BROWSER_KEYS.layout, field!.value === "tiles" ? "tiles" : "list");
            persistTabState();
            render(false);
        } else if (key === "tileSize") {
            writeLS(FOLDER_BROWSER_KEYS.tileSize, field!.value);
            persistTabState();
            render(false);
        } else if (key === "covers") {
            writeLS(FOLDER_BROWSER_KEYS.covers, field!.checked ? "1" : "0");
            persistTabState();
            render(false);
        }
    });

    root.addEventListener("error", (e) => {
        const img = e.target as HTMLElement | null;
        if (img && img.tagName === "IMG") img.parentElement?.remove();
    }, true);

    const openContextAt = (x: number, y: number, host: HTMLElement) => {
        const fileEl = host.closest?.("[data-fb-file]") as HTMLElement | null;
        if (fileEl) {
            const id = fileEl.dataset.fbFile || "";
            const name = fileEl.dataset.folderName || fileEl.textContent || "";
            if (!id) return;
            showDocMenu({x, y, plugin, docId: id, name, onAfter: () => { void reload(true); }});
            return;
        }
        const folderEl = host.closest?.("[data-fb-folder-doc-id], [data-fb-folder-path]") as HTMLElement | null;
        if (!folderEl) return;
        const docId = folderEl.dataset.fbFolderDocId || "";
        const folderPath = folderEl.dataset.fbFolderPath || folderEl.dataset.fbPath || "";
        const name = folderEl.dataset.folderName || folderEl.textContent || "";
        const enter = () => setPath(folderPath);
        if (docId) {
            showDocMenu({x, y, plugin, docId, name, extra: [{icon: "iconFolder", label: "进入文件夹", click: enter}], onAfter: () => { void reload(true); }});
        } else if (folderPath) {
            const menu = new Menu();
            menu.addItem({icon: "iconFolder", label: "进入文件夹", click: enter});
            menu.open({x, y});
        }
    };

    root.addEventListener("contextmenu", (e) => {
        const target = e.target as HTMLElement | null;
        const host = target?.closest?.("[data-fb-file], [data-fb-folder-doc-id], [data-fb-folder-path]") as HTMLElement | null;
        if (!host) return;
        e.preventDefault();
        e.stopPropagation();
        openContextAt(e.clientX, e.clientY, host);
    });

    root.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse") return;
        const target = e.target as HTMLElement | null;
        const host = target?.closest?.("[data-fb-file], [data-fb-folder-doc-id], [data-fb-folder-path]") as HTMLElement | null;
        if (!host) return;
        longPressTarget = host;
        longPressX = e.clientX;
        longPressY = e.clientY;
        if (longPressTimer) window.clearTimeout(longPressTimer);
        longPressTimer = window.setTimeout(() => {
            longPressTimer = 0;
            const t = longPressTarget;
            longPressTarget = null;
            if (t) openContextAt(longPressX, longPressY, t);
        }, 550);
    });
    const cancelLongPress = () => {
        if (longPressTimer) window.clearTimeout(longPressTimer);
        longPressTimer = 0;
        longPressTarget = null;
    };
    root.addEventListener("pointerup", cancelLongPress);
    root.addEventListener("pointercancel", cancelLongPress);
    root.addEventListener("pointermove", (e) => {
        if (!longPressTimer) return;
        if (Math.abs(e.clientX - longPressX) > 10 || Math.abs(e.clientY - longPressY) > 10) cancelLongPress();
    });

    if (!currentPath && initialRaw) writeLS(FOLDER_BROWSER_KEYS.path, "");
    writeLS(FOLDER_BROWSER_KEYS.path, currentPath);
    void reload(true);
    if (options?.openIn === "tab" && !options?.skipAdopt) {
        void adoptDialogToTab(plugin, dlg, `文件夹 · ${currentPath.split("/").filter(Boolean).pop() || "全部"}`, {
            id: "folder-browser",
            data: {stateKey},
        }).then(() => {
            persistTabState();
        }).catch((e) => {
            console.warn("[syfe-fb] 打开文件夹页签失败", e);
            showMessage("无法打开文件夹页签，已保留浮窗", 2500, "error");
        });
    }
    timer = window.setInterval(() => {
        if (!document.body.contains(dlg.element)) {
            window.clearInterval(timer);
            observer?.disconnect();
            return;
        }
        if (!root.offsetParent) return;
        void reload(false);
    }, 4000);
    window.addEventListener("beforeunload", () => {
        if (timer) window.clearInterval(timer);
        observer?.disconnect();
    }, {once: true});
    return dlg;
}

// 重启后由思源恢复 dialogHost 页签时，用保存的路径/历史/布局重建文件夹浏览器
registerDialogRestorer("folder-browser", (plugin: any, data: any) => {
    const stateKey = String(data?.stateKey || "");
    const saved = readFolderTabState(stateKey);
    return openFolderBrowser(plugin, saved?.path, {
        openIn: "tab",
        skipAdopt: true,
        restoreState: {...(saved || {}), stateKey},
    });
});