// Excalidraw 页签：把官方 @excalidraw/excalidraw 放在独立 iframe 里运行，
// 文件读写/自动保存/导出通过 postMessage 交给思源侧。
//
// 这样做的原因：Excalidraw 的样式是全局的，直接挂在思源布局里会污染主题、
// 快捷键和 DOM；iframe 同时把 React/字体/语言包隔离在独立文档里。
import {Dialog, showMessage} from "siyuan";
import LZString from "lz-string";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {EXCALIDRAW_TAB_TYPE} from "../constants";
import {basename, dirname, joinPath} from "../utils/path";
import {readTextFile, writeBinaryFile, writeFile, mkdir} from "../api/file";
import {httpRequest} from "../api/http";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {wantsSplitOpen, pickTabOutsideActiveWnd} from "./split-open";
import {isAlwaysNewTab} from "../utils/open-tab-settings";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
import {openSiyuanDocById} from "../components/siyuan-new-doc";
import {resolveWikilink} from "../utils/wikilink";

export interface IPluginForExcalidrawTab {
    app: any;
    name: string;
    config?: any;
    loadData?(key: string): Promise<any>;
    saveData?(key: string, value: any): Promise<any>;
    getOpenedTab(): { [key: string]: any[] };
    openMarkdown?(path: string, mode?: string): void;
}

interface ExcalidrawTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
}

type Theme = "light" | "dark";

interface PendingRequest {
    resolve: (value: any) => void;
    reject: (reason?: any) => void;
    timer: number;
}

const EXCALIDRAW_LIBRARY_KEY = "excalidraw-library.json";

async function readExcalidrawLibrary(plugin: IPluginForExcalidrawTab): Promise<any[]> {
    try {
        const raw = await plugin.loadData?.(EXCALIDRAW_LIBRARY_KEY);
        const data = typeof raw === "string" ? JSON.parse(raw) : raw;
        return Array.isArray(data?.items) ? data.items : [];
    } catch {
        return [];
    }
}

/** 从 .excalidrawlib / .json 素材库文件文本中提取素材条目（兼容 v1 数组与 v2 libraryItems）。 */
export function extractExcalidrawLibraryItems(rawText: string): any[] {
    const parsed = JSON.parse(String(rawText || ""));
    const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.libraryItems)
            ? parsed.libraryItems
            : Array.isArray(parsed?.items)
                ? parsed.items
                : [];
    return list.filter((item: any) => item !== null && typeof item === "object");
}

function downloadTextFile(filename: string, content: string, mime = "application/json") {
    const blob = new Blob([content], {type: mime});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const EMPTY_DRAWING = {
    type: "excalidraw",
    version: 2,
    source: "siyuan-virtual-tree",
    elements: [],
    appState: {
        gridSize: 20,
        viewBackgroundColor: "#ffffff",
    },
    files: {},
};

function drawingJson(): string {
    return JSON.stringify(EMPTY_DRAWING, null, 2);
}

/** 新绘图内容：.excalidraw.md 使用 Obsidian Excalidraw 的 Markdown 包装。 */
function drawingContent(path: string): string {
    if (!/\.excalidraw\.md$/i.test(path)) return drawingJson();
    const compressed = LZString.compressToBase64(drawingJson());
    return `---
excalidraw-plugin: parsed
tags: [excalidraw]
---
==⚠  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. ⚠== You can decompress Drawing data with the command palette: 'Decompress current Excalidraw file'. For more info check in plugin settings under 'Saving'


# Excalidraw Data

## Text Elements

%%
## Drawing

\`\`\`compressed-json
${compressed}
\`\`\`
%%
`;
}

function currentTheme(): Theme {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark" || attr === "light") return attr;
    return document.body.classList.contains("theme-dark") ? "dark" : "light";
}

function langCode(): string {
    const lang = (window as any).siyuan?.config?.lang || navigator.language || "zh-CN";
    return String(lang).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function escapeHtml(value: string): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function promptText(title: string, defaultVal: string): Promise<string | null> {
    return new Promise(resolve => {
        const dialog = new Dialog({
            title,
            content: `<div class="b3-dialog__content">
                <input class="b3-text-field fn__block" id="syfe-excalidraw-new-name" value="${escapeHtml(defaultVal)}" />
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-excalidraw-new-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-excalidraw-new-ok">创建</button>
            </div>`,
        });
        const input = dialog.element.querySelector("#syfe-excalidraw-new-name") as HTMLInputElement;
        input.focus();
        input.select();
        let done = false;
        const finish = (value: string | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector("#syfe-excalidraw-new-ok")?.addEventListener("click", () => finish(input.value.trim() || null));
        dialog.element.querySelector("#syfe-excalidraw-new-cancel")?.addEventListener("click", () => finish(null));
        input.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Enter") {
                event.preventDefault();
                finish(input.value.trim() || null);
            } else if (event.key === "Escape") {
                event.preventDefault();
                finish(null);
            }
        });
    });
}

async function fileExists(path: string): Promise<boolean> {
    try {
        await readTextFile(path);
        return true;
    } catch {
        return false;
    }
}

/** 依次创建 root 下的子目录；目录已存在时忽略。 */
async function ensureSubDirs(root: string, sub: string): Promise<void> {
    if (!sub) return;
    let cur = root;
    for (const seg of sub.split("/").map(s => s.trim()).filter(Boolean)) {
        cur = joinPath(cur, seg);
        try {
            await mkdir(cur);
        } catch {
            // 已存在或后端不支持显式建目录；留给 writeFile 报真实错误
        }
    }
}

/** 新建一个 .excalidraw.md（Obsidian 原生格式）文件并打开。默认落在文件树根目录；传入 dir 时落在该目录。 */
export async function createNewExcalidraw(plugin: IPluginForExcalidrawTab, dir?: string): Promise<void> {
    const root = String(plugin.config?.fileTreeRoot || "").trim();
    if (!root) {
        showMessage("请先在插件设置里配置文件树根目录，再新建 Excalidraw", 5000, "error");
        return;
    }
    const sub = String(plugin.config?.excalidrawNewFolder || "").replace(/^[\\/]+|[\\/]+$/g, "");
    const targetDir = (dir || (sub ? joinPath(root, sub) : root)).replace(/\\/g, "/");
    if (!dir && sub) await ensureSubDirs(root, sub);
    const typed = await promptText(`新建 Excalidraw 绘图${dir ? `（${basename(targetDir)}）` : ""}`, "新绘图.excalidraw.md");
    if (!typed) return;
    let name = typed;
    if (!/\.excalidraw(\.md|\.json)?$/i.test(name)) name += ".excalidraw.md";
    let fullPath = joinPath(targetDir, name);
    if (await fileExists(fullPath)) {
        const match = /\.excalidraw(\.md|\.json)?$/i.exec(name);
        const stem = match ? name.slice(0, match.index) : name;
        const suffix = match ? match[0] : ".excalidraw.md";
        for (let i = 2; i < 100; i++) {
            const candidate = joinPath(targetDir, `${stem}-${i}${suffix}`);
            if (!(await fileExists(candidate))) {
                fullPath = candidate;
                break;
            }
        }
    }
    try {
        await writeFile(fullPath, drawingContent(fullPath));
        try {
            window.dispatchEvent(new CustomEvent("syfe:files-changed"));
        } catch {
            // ignore
        }
        openExcalidrawTab(plugin, fullPath, {forceNewTab: true});
        showMessage("已创建 Excalidraw 绘图", 1800, "info");
    } catch (e) {
        showMessage(`创建失败: ${(e as Error)?.message || e}`, 5000, "error");
    }
}

export function openExcalidrawTab(plugin: IPluginForExcalidrawTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[EXCALIDRAW_TAB_TYPE] || [];
    const matches = (isAlwaysNewTab() || opts?.forceNewTab) ? [] : opened.filter((c: any) => c?.data?.path === path);
    if (matches.length) {
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const tab = ((elsewhere || matches[0]) as any).parent;
            if (tab?.headElement) (tab.headElement as HTMLElement).click();
            if (!opts?.preview) promotePreviewTab(tab);
            return;
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + EXCALIDRAW_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: opts?.forceNewTab || isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
    } as any);
}

function iframeUrl(plugin: IPluginForExcalidrawTab): string {
    const base = window.location.origin && window.location.origin !== "null"
        ? window.location.origin
        : "http://127.0.0.1:6806";
    return `${base}/plugins/${encodeURIComponent(plugin.name)}/excalidraw/index.html`;
}

function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** Excalidraw 元素上的链接：思源块、Obsidian wikilink、本地文件、网页。 */
async function openExcalidrawLink(plugin: IPluginForExcalidrawTab, rawLink: string, fromPath: string): Promise<void> {
    const link = String(rawLink || "").trim();
    if (!link) return;

    const doc = /^siyuan:\/\/blocks\/([0-9a-zA-Z-]+)/i.exec(link);
    if (doc) {
        openSiyuanDocById(doc[1], plugin.app);
        return;
    }
    if (/^https?:\/\//i.test(link)) {
        window.open(link, "_blank", "noopener,noreferrer");
        return;
    }
    if (/^file:\/\//i.test(link)) {
        let path = link.replace(/^file:\/\//i, "");
        try {
            path = decodeURIComponent(path);
        } catch {
            // 保留原值
        }
        // Windows 的 file:///E:/x 会剩下 /E:/x，去掉盘符前的斜杠
        path = path.replace(/^\/([A-Za-z]:[\\/])/, "$1");
        (plugin as any).openFile?.(path);
        return;
    }
    if (link.startsWith("#")) {
        showMessage("这是一个页内锚点，请在 Markdown 页签中打开", 3000, "info");
        return;
    }

    // [[Note|Alias]] / ![[drawing.excalidraw#^id]]
    const wiki = /^!?\[\[([^\]]+)\]\]$/.exec(link);
    if (wiki) {
        const target = wiki[1].split("|")[0].split("#")[0].trim();
        if (!target) return;
        const resolved = await resolveWikilink(target, dirname(fromPath));
        const path = resolved?.path || "";
        if (!path) {
            showMessage(`找不到链接目标：${target}`, 3500, "error");
            return;
        }
        (plugin as any).openFile?.(path);
        return;
    }

    // 裸路径（含 .excalidraw / .md 等）直接交给插件页签路由
    if (/^[A-Za-z]:[\\/]/.test(link) || /\.(excalidraw(\.md|\.json)?|md|markdown|canvas|pdf)$/i.test(link)) {
        (plugin as any).openFile?.(link);
        return;
    }
    showMessage(`暂不支持打开这个链接：${link}`, 4000, "info");
}

export function createExcalidrawTabConfig(plugin: IPluginForExcalidrawTab) {
    return {
        type: EXCALIDRAW_TAB_TYPE,
        init(this: ExcalidrawTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定 Excalidraw 路径</div>`;
                return;
            }
            this.element.classList.add("syfe-excalidraw-tab");
            this.element.dataset.syfePath = path;
            if (this.data?.preview) beginPreviewTab(this, path);
            applyFileTabHeadIconWhenReady(this, path, "iconFile");

            this.element.innerHTML = `<div class="syfe-excalidraw">
    <div class="syfe-excalidraw__bar">
        <span class="syfe-excalidraw__name" title="${escapeHtml(path)}">${escapeHtml(basename(path))}</span>
        <span class="syfe-excalidraw__sep"></span>
        <button class="b3-button b3-button--text" data-excalidraw-action="save" title="保存 (Ctrl+S)">保存</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="export-png" title="导出 PNG 到同目录">PNG</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="export-svg" title="导出 SVG 到同目录">SVG</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="library" title="打开 / 收起素材库面板">素材库</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="import-library" title="从 .excalidrawlib / .json 文件导入素材库（合并到现有素材）">导入库</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="url-library" title="从公开链接（.excalidrawlib / .json）导入在线素材库">链接导入</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="export-library" title="导出当前素材库为 .excalidrawlib 文件">导出库</button>
        <input type="file" data-excalidraw-import-input accept=".excalidrawlib,.json,application/json" hidden>
        <button class="b3-button b3-button--text" data-excalidraw-action="source" title="在 Markdown 源码模式查看这个 .excalidraw.md" hidden>源码</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="edit" title="进入编辑模式" hidden>编辑</button>
        <span class="syfe-excalidraw__dirty" data-excalidraw-dirty></span>
        <span class="syfe-excalidraw__badge">Excalidraw</span>
    </div>
    <div class="syfe-excalidraw__stage">
        <iframe class="syfe-excalidraw__frame" data-excalidraw-frame
            title="Excalidraw"
            allow="clipboard-read; clipboard-write; fullscreen"
            sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"></iframe>
        <div class="syfe-excalidraw__loading" data-excalidraw-loading>
            <span class="syfe-excalidraw__spinner"></span>
            <span>正在加载 Excalidraw…</span>
        </div>
        <div class="syfe-excalidraw__error" data-excalidraw-error hidden></div>
    </div>
</div>`;

            const iframe = this.element.querySelector("[data-excalidraw-frame]") as HTMLIFrameElement;
            const loading = this.element.querySelector("[data-excalidraw-loading]") as HTMLElement;
            const errorEl = this.element.querySelector("[data-excalidraw-error]") as HTMLElement;
            const dirtyLabel = this.element.querySelector("[data-excalidraw-dirty]") as HTMLElement;
            const editButton = this.element.querySelector('[data-excalidraw-action="edit"]') as HTMLButtonElement;
            const saveButton = this.element.querySelector('[data-excalidraw-action="save"]') as HTMLButtonElement;
            const pngButton = this.element.querySelector('[data-excalidraw-action="export-png"]') as HTMLButtonElement;
            const svgButton = this.element.querySelector('[data-excalidraw-action="export-svg"]') as HTMLButtonElement;
            const libraryButton = this.element.querySelector('[data-excalidraw-action="library"]') as HTMLButtonElement;
            const importLibraryButton = this.element.querySelector('[data-excalidraw-action="import-library"]') as HTMLButtonElement;
            const urlLibraryButton = this.element.querySelector('[data-excalidraw-action="url-library"]') as HTMLButtonElement;
            const exportLibraryButton = this.element.querySelector('[data-excalidraw-action="export-library"]') as HTMLButtonElement;
            const importLibraryInput = this.element.querySelector("[data-excalidraw-import-input]") as HTMLInputElement;
            const sourceButton = this.element.querySelector('[data-excalidraw-action="source"]') as HTMLButtonElement;
            const setStatus = (text: string, isError = false) => {
                dirtyLabel.textContent = text;
                dirtyLabel.classList.toggle("is-error", isError);
            };
            const showError = (message: string) => {
                loading.hidden = true;
                errorEl.hidden = false;
                errorEl.textContent = message;
            };
            let viewMode = this.data?.preview === true;
            let latestContent = "";
            let dirty = false;
            let version = 0;
            let ready = false;
            let autoSaveTimer: number | undefined;
            let librarySaveTimer: number | undefined;
            let readyTimer: number | undefined;
            let cachedLibrary: any[] | null = null;
            let requestSeq = 0;
            const pending = new Map<string, PendingRequest>();
            let maybeAutoExport: (() => void) | null = null;
            const pendingRequest = (payload: any, timeout = 15000): Promise<any> => {
                const requestId = `ex-${++requestSeq}`;
                return new Promise((resolve, reject) => {
                    const timer = window.setTimeout(() => {
                        pending.delete(requestId);
                        reject(new Error("Excalidraw 响应超时"));
                    }, timeout);
                    pending.set(requestId, {resolve, reject, timer});
                    iframe.contentWindow?.postMessage({...payload, requestId}, "*");
                });
            };
            const setDirty = (value: boolean) => {
                dirty = value;
                setStatus(value ? "未保存" : "");
                if (this.parent?.updateTitle) {
                    this.parent.updateTitle(`${basename(path)}${value ? " ●" : ""}`);
                }
            };
            const writeScene = async (content: string, explicit = false): Promise<void> => {
                if (!content) return;
                const current = ++version;
                if (explicit) setStatus("保存中…");
                try {
                    await writeFile(path, content);
                    if (current === version) {
                        latestContent = content;
                        setDirty(false);
                        if (explicit) {
                            showMessage("Excalidraw 已保存", 1200, "info");
                            maybeAutoExport?.();
                        }
                    }
                } catch (e) {
                    setStatus(`保存失败: ${(e as Error)?.message || e}`, true);
                    if (explicit) showMessage(`保存失败: ${(e as Error)?.message || e}`, 5000, "error");
                }
            };
            const scheduleAutoSave = () => {
                if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
                autoSaveTimer = window.setTimeout(() => {
                    autoSaveTimer = undefined;
                    if (dirty && latestContent) void writeScene(latestContent);
                }, 900);
            };
            const sendTheme = () => {
                iframe.contentWindow?.postMessage({type: "theme", theme: currentTheme()}, "*");
            };
            const requestScene = async (): Promise<string> => {
                if (!ready) return latestContent;
                try {
                    const response = await pendingRequest({type: "save-request"});
                    return String(response?.content || latestContent || "");
                } catch {
                    return latestContent;
                }
            };
            const saveExplicit = async () => {
                if (viewMode) return;
                setStatus("保存中…");
                const content = await requestScene();
                await writeScene(content, true);
            };
            const exportDrawing = async (format: "png" | "svg", silent = false) => {
                if (!ready) {
                    if (!silent) showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                try {
                    if (!silent) setStatus(`导出 ${format.toUpperCase()}…`);
                    const response = await pendingRequest({type: "export-request", format}, 30000);
                    const outBase = path.replace(/\.excalidraw(\.md|\.json)?$/i, "");
                    if (format === "svg") {
                        await writeFile(`${outBase}.svg`, String(response.data || ""));
                    } else {
                        await writeBinaryFile(`${outBase}.png`, base64ToBytes(String(response.data || "")));
                    }
                    setStatus("");
                    if (!silent) showMessage(`已导出 ${basename(outBase)}.${format}`, 2200, "info");
                    try {
                        window.dispatchEvent(new CustomEvent("syfe:files-changed"));
                    } catch {
                        // ignore
                    }
                } catch (e) {
                    setStatus(`导出失败: ${(e as Error)?.message || e}`, true);
                    if (!silent) showMessage(`导出失败: ${(e as Error)?.message || e}`, 5000, "error");
                }
            };
            maybeAutoExport = () => {
                if (viewMode) return;
                const mode = String(plugin.config?.excalidrawAutoExport || "none");
                if (mode === "svg" || mode === "both") void exportDrawing("svg", true);
                if (mode === "png" || mode === "both") void exportDrawing("png", true);
            };

            const onMessage = (event: MessageEvent) => {
                if (event.source !== iframe.contentWindow) return;
                const msg = event.data;
                if (!msg || typeof msg !== "object") return;
                if (msg.type === "init") {
                    void (async () => {
                        try {
                            const content = await readTextFile(path);
                            latestContent = content;
                            if (!cachedLibrary) cachedLibrary = await readExcalidrawLibrary(plugin);
                            iframe.contentWindow?.postMessage({
                                type: "load",
                                content,
                                path,
                                theme: currentTheme(),
                                langCode: langCode(),
                                viewMode,
                                libraryItems: cachedLibrary,
                            }, "*");
                        } catch (e) {
                            showError(`读取失败: ${(e as Error)?.message || e}`);
                        }
                    })();
                    return;
                }
                if (msg.type === "ready") {
                    ready = true;
                    loading.hidden = true;
                    errorEl.hidden = true;
                    editButton.hidden = !viewMode;
                    if (readyTimer) window.clearTimeout(readyTimer);
                    return;
                }
                if (msg.type === "change") {
                    if (viewMode) return;
                    version++;
                    latestContent = String(msg.content || "");
                    setDirty(true);
                    scheduleAutoSave();
                    return;
                }
                if (msg.type === "scene" || msg.type === "export-data" || msg.type === "export-error"
                    || msg.type === "library-imported" || msg.type === "library-imported-error") {
                    const item = pending.get(String(msg.requestId || ""));
                    if (!item) return;
                    pending.delete(String(msg.requestId || ""));
                    window.clearTimeout(item.timer);
                    if (msg.type === "export-error" || msg.type === "library-imported-error") {
                        item.reject(new Error(String(msg.message || (msg.type === "export-error" ? "导出失败" : "导入素材库失败"))));
                    } else {
                        item.resolve(msg);
                    }
                    return;
                }
                if (msg.type === "library-change") {
                    const items = Array.isArray(msg.items) ? msg.items : [];
                    cachedLibrary = items;
                    if (librarySaveTimer) window.clearTimeout(librarySaveTimer);
                    librarySaveTimer = window.setTimeout(() => {
                        librarySaveTimer = undefined;
                        void plugin.saveData?.(EXCALIDRAW_LIBRARY_KEY, {version: 1, items}).catch(() => undefined);
                    }, 600);
                    return;
                }
                if (msg.type === "error") {
                    setStatus(String(msg.message || "Excalidraw 出错"), true);
                    return;
                }
                if (msg.type === "open-link") {
                    void openExcalidrawLink(plugin, String(msg.link || ""), path).catch((e) => {
                        showMessage(`打开链接失败：${(e as Error)?.message || e}`, 4000, "error");
                    });
                }
            };
            window.addEventListener("message", onMessage);

            const themeObserver = new MutationObserver(sendTheme);
            themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "class"]});

            const onKeyDown = (event: KeyboardEvent) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                    event.preventDefault();
                    event.stopPropagation();
                    void saveExplicit();
                }
            };
            this.element.addEventListener("keydown", onKeyDown, true);

            iframe.addEventListener("load", () => {
                // 首次冷启动要拉 Excalidraw 主包与字体，慢机器上 12s 容易误报超时
                readyTimer = window.setTimeout(() => {
                    if (!ready) showError("Excalidraw iframe 加载超时。请确认插件目录下存在 excalidraw/index.html（重新构建部署）");
                }, 30000);
            });
            iframe.addEventListener("error", () => showError("Excalidraw iframe 加载失败"));
            iframe.src = iframeUrl(plugin);

            saveButton.addEventListener("click", () => void saveExplicit());
            pngButton.addEventListener("click", () => void exportDrawing("png"));
            svgButton.addEventListener("click", () => void exportDrawing("svg"));
            libraryButton.addEventListener("click", () => {
                if (!ready) {
                    showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                iframe.contentWindow?.postMessage({type: "toggle-library"}, "*");
            });
            importLibraryButton.addEventListener("click", () => {
                if (!ready) {
                    showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                importLibraryInput.value = "";
                importLibraryInput.click();
            });
            const runLibraryImport = async (items: any[], sourceLabel = "文件") => {
                if (!items.length) throw new Error(`${sourceLabel}里没有可导入的素材`);
                setStatus("导入素材库…");
                try {
                    const response = await pendingRequest({type: "import-library", items}, 15000);
                    setStatus("");
                    showMessage(`已导入 ${Number(response?.count) || items.length} 组素材`, 2500, "info");
                } catch (e) {
                    setStatus("导入素材库失败", true);
                    throw e;
                }
            };
            importLibraryInput.addEventListener("change", () => {
                const file = importLibraryInput.files?.[0];
                if (!file) return;
                void (async () => {
                    try {
                        const text = await file.text();
                        const items = extractExcalidrawLibraryItems(text);
                        await runLibraryImport(items, "文件");
                    } catch (e) {
                        setStatus("导入素材库失败", true);
                        showMessage(`导入素材库失败：${(e as Error)?.message || e}`, 5000, "error");
                    } finally {
                        importLibraryInput.value = "";
                    }
                })();
            });
            urlLibraryButton.addEventListener("click", () => {
                if (!ready) {
                    showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                const dlg = new Dialog({
                    title: "从网址导入素材库",
                    width: "520px",
                    content: `<div class="b3-dialog__content syfe-ex-url-dialog">
                        <div class="syfe-ex-url-hint">粘贴公开的 <code>.excalidrawlib</code> / <code>.json</code> 素材库直链（如官方素材库、GitHub Raw）；导入后会合并到当前素材库。</div>
                        <input class="b3-text-field fn__block" data-url-input placeholder="https://example.com/library.excalidrawlib">
                        <div class="syfe-ex-url-error" data-url-error></div>
                        <div class="syfe-ex-url-actions">
                            <button class="b3-button b3-button--cancel" data-url-cancel>取消</button>
                            <button class="b3-button b3-button--outline" data-url-ok>导入</button>
                        </div>
                    </div>`,
                });
                const root = dlg.element;
                const input = root.querySelector("[data-url-input]") as HTMLInputElement;
                const errEl = root.querySelector("[data-url-error]") as HTMLElement;
                const okBtn = root.querySelector("[data-url-ok]") as HTMLButtonElement;
                const cancelBtn = root.querySelector("[data-url-cancel]") as HTMLButtonElement;
                window.setTimeout(() => input.focus(), 30);
                cancelBtn.addEventListener("click", () => dlg.destroy());
                okBtn.addEventListener("click", () => {
                    const raw = input.value.trim();
                    if (!/^https?:\/\//i.test(raw)) {
                        errEl.textContent = "请输入 http:// 或 https:// 开头的完整链接";
                        return;
                    }
                    okBtn.disabled = true;
                    errEl.textContent = "";
                    okBtn.textContent = "导入中…";
                    void (async () => {
                        try {
                            const resp = await httpRequest(raw, {method: "GET", timeoutMs: 20000});
                            if (resp.status < 200 || resp.status >= 300) throw new Error(`请求失败 HTTP ${resp.status}`);
                            const text = new TextDecoder().decode(resp.bytes);
                            const items = extractExcalidrawLibraryItems(text);
                            await runLibraryImport(items, "链接内容");
                            dlg.destroy();
                        } catch (e) {
                            errEl.textContent = `导入失败：${(e as Error)?.message || e}`;
                        } finally {
                            okBtn.disabled = false;
                            okBtn.textContent = "导入";
                        }
                    })();
                });
            });
            exportLibraryButton.addEventListener("click", () => {
                void (async () => {
                    try {
                        const items = cachedLibrary || await readExcalidrawLibrary(plugin);
                        if (!items.length) {
                            showMessage("素材库还是空的，先从画布选中元素添加到素材库或导入文件", 3000, "info");
                            return;
                        }
                        const payload = {
                            type: "excalidrawlib",
                            version: 2,
                            source: "siyuan-virtual-tree",
                            libraryItems: items,
                        };
                        const stamp = new Date().toISOString().slice(0, 10);
                        downloadTextFile(`excalidraw-library-${stamp}.excalidrawlib`, JSON.stringify(payload, null, 2));
                        showMessage(`已导出 ${items.length} 组素材`, 2200, "info");
                    } catch (e) {
                        showMessage(`导出素材库失败：${(e as Error)?.message || e}`, 5000, "error");
                    }
                })();
            });
            sourceButton.hidden = !/\.excalidraw\.md$/i.test(path) || typeof plugin.openMarkdown !== "function";
            sourceButton.addEventListener("click", () => {
                void (async () => {
                    // 先把画布最新状态落盘，再打开源码，避免源码页看到旧 compressed-json
                    try {
                        await saveExplicit();
                    } catch (e) {
                        showMessage(`保存失败，未打开源码：${(e as Error)?.message || e}`, 5000, "error");
                        return;
                    }
                    try {
                        plugin.openMarkdown?.(path, "source");
                    } catch (e) {
                        showMessage(`打开源码失败：${(e as Error)?.message || e}`, 5000, "error");
                    }
                })();
            });
            editButton.addEventListener("click", () => {
                viewMode = false;
                editButton.hidden = true;
                saveButton.hidden = false;
                pngButton.hidden = false;
                svgButton.hidden = false;
                libraryButton.hidden = false;
                importLibraryButton.hidden = false;
                urlLibraryButton.hidden = false;
                exportLibraryButton.hidden = false;
                iframe.contentWindow?.postMessage({type: "set-view-mode", value: false}, "*");
                promotePreviewTab(this);
            });
            if (viewMode) {
                saveButton.hidden = true;
                pngButton.hidden = true;
                svgButton.hidden = true;
                libraryButton.hidden = true;
                importLibraryButton.hidden = true;
                urlLibraryButton.hidden = true;
                exportLibraryButton.hidden = true;
            }

            (this as any)._syfeExcalidrawCleanup = () => {
                window.removeEventListener("message", onMessage);
                this.element.removeEventListener("keydown", onKeyDown, true);
                themeObserver.disconnect();
                if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
                if (librarySaveTimer && cachedLibrary) {
                    window.clearTimeout(librarySaveTimer);
                    librarySaveTimer = undefined;
                    void plugin.saveData?.(EXCALIDRAW_LIBRARY_KEY, {version: 1, items: cachedLibrary}).catch(() => undefined);
                }
                if (readyTimer) window.clearTimeout(readyTimer);
                for (const item of pending.values()) {
                    window.clearTimeout(item.timer);
                    item.reject(new Error("页签已关闭"));
                }
                pending.clear();
                if (dirty && latestContent && !viewMode) void writeFile(path, latestContent).catch(() => undefined);
            };
        },
        destroy(this: ExcalidrawTabInstance) {
            (this as any)._syfeExcalidrawCleanup?.();
        },
    };
}
