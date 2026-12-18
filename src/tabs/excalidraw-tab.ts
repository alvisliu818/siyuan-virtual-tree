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
import {builtinExcalidrawLibraryItems} from "../utils/excalidraw-builtin-library";
import {
    buildExcalidrawAiSettings,
    handleExcalidrawAiRequest,
    openExcalidrawAiUsageDialog,
    type ExcalidrawAiRequest,
    type ExcalidrawAiUsage,
} from "../utils/excalidraw-ai";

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
    const list: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.libraryItems)
            ? parsed.libraryItems
            : Array.isArray(parsed?.items)
                ? parsed.items
                : Array.isArray(parsed?.library)
                    ? parsed.library
                    : [];
    const out: any[] = [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item === null || typeof item !== "object") continue;
        // Excalidraw 官方 v1 .excalidrawlib：library: [ [元素, ...], ... ]
        if (Array.isArray(item)) {
            const elements = item.filter((el: any) => el && typeof el === "object");
            if (!elements.length) continue;
            out.push({
                id: String(elements[0]?.id || `v1-${i}`),
                status: "unpublished",
                created: Date.now(),
                elements,
            });
            continue;
        }
        // 单个裸元素对象也包成一组，避免 restoreLibraryItems 过滤掉
        if (!Array.isArray((item as any).elements) && typeof (item as any).type === "string") {
            out.push({
                id: String((item as any).id || `el-${i}`),
                status: "unpublished",
                created: Date.now(),
                elements: [item],
            });
            continue;
        }
        out.push(item);
    }
    return out;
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

const EX_SCRIPT_LIB_KEY = "syfe-excalidraw-scripts-v1";
const EX_SCRIPT_STORE_URLS = [
    "https://cdn.jsdelivr.net/gh/zsviczian/obsidian-excalidraw-plugin@master/ea-scripts/script-store.json",
    "https://fastly.jsdelivr.net/gh/zsviczian/obsidian-excalidraw-plugin@master/ea-scripts/script-store.json",
    "https://raw.githubusercontent.com/zsviczian/obsidian-excalidraw-plugin/master/ea-scripts/script-store.json",
];

const EX_SCRIPT_STORE_CACHE_KEY = "syfe-ex-script-store-v1";

function exScriptMirrorUrls(url: string): string[] {
    const out: string[] = [];
    let owner = "", repo = "", branch = "", rest = "";
    const rawMatch = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i.exec(url);
    const blobMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i.exec(url);
    if (rawMatch) {
        [, owner, repo, branch, rest] = rawMatch;
    } else if (blobMatch) {
        [, owner, repo, branch, rest] = blobMatch;
    }
    if (owner && repo && branch && rest) {
        out.push(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${rest}`);
        out.push(`https://fastly.jsdelivr.net/gh/${owner}/${repo}@${branch}/${rest}`);
        out.push(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${rest}`);
    }
    if (!out.includes(url)) out.push(url);
    return out;
}

async function fetchExText(urls: string[], timeoutMs = 12000): Promise<string> {
    let lastErr: unknown = null;
    for (const url of urls) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const resp = await httpRequest(url, {method: "GET", timeoutMs, signal: ctrl.signal});
            if (resp.status < 200 || resp.status >= 300) throw new Error(`请求失败 HTTP ${resp.status}`);
            return new TextDecoder().decode(resp.bytes);
        } catch (e) {
            lastErr = e;
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "请求失败"));
}

// —— Excalidraw 官方在线素材库目录（excalidraw/excalidraw-libraries，232+ 个社区素材库）——
const EX_LIBRARY_REPO = "excalidraw/excalidraw-libraries";
const EX_LIBRARY_REF = "master";
const EX_LIBRARY_CACHE_KEY = "syfe-ex-remote-library-catalog-v1";
const EX_LIBRARY_CATALOG_URLS = [
    `https://cdn.jsdelivr.net/gh/${EX_LIBRARY_REPO}@${EX_LIBRARY_REF}/libraries.json`,
    `https://fastly.jsdelivr.net/gh/${EX_LIBRARY_REPO}@${EX_LIBRARY_REF}/libraries.json`,
    `https://raw.githubusercontent.com/${EX_LIBRARY_REPO}/${EX_LIBRARY_REF}/libraries.json`,
];

interface ExRemoteLibraryEntry {
    name: string;
    description?: string;
    source: string;
    preview?: string;
    updated?: string;
    authors?: Array<{name?: string}>;
}

function exLibraryRepoUrls(relPath: string): string[] {
    const clean = String(relPath || "").trim().replace(/^\/+/, "");
    if (!clean) return [];
    if (/^https?:\/\//i.test(clean)) return [clean];
    // 官方目录里的 source / preview 都是相对 libraries/ 目录的路径
    const repoPath = clean.startsWith("libraries/") ? clean : `libraries/${clean}`;
    const enc = repoPath.split("/").map(encodeURIComponent).join("/");
    return [
        `https://cdn.jsdelivr.net/gh/${EX_LIBRARY_REPO}@${EX_LIBRARY_REF}/${enc}`,
        `https://fastly.jsdelivr.net/gh/${EX_LIBRARY_REPO}@${EX_LIBRARY_REF}/${enc}`,
        `https://raw.githubusercontent.com/${EX_LIBRARY_REPO}/${EX_LIBRARY_REF}/${enc}`,
    ];
}

function parseExLibraryCatalog(raw: string): ExRemoteLibraryEntry[] {
    const parsed = JSON.parse(String(raw || ""));
    if (!Array.isArray(parsed)) return [];
    return parsed
        .filter((x: any) => x && typeof x.name === "string" && typeof x.source === "string")
        .map((x: any) => ({
            name: x.name,
            description: typeof x.description === "string" ? x.description : "",
            source: x.source,
            preview: typeof x.preview === "string" ? x.preview : "",
            updated: typeof x.updated === "string" ? x.updated : "",
            authors: Array.isArray(x.authors) ? x.authors : [],
        }));
}

interface SavedExScript {name: string; code: string; source?: string; autostart?: boolean; startup?: boolean; group?: string}

const EX_ONLOAD_ALLOW_KEY = "syfe-ex-onload-scripts-allowed-v1";
let excalidrawStartupScriptsRan = false;

/** 读取绘图 Markdown 文件 frontmatter 中的 excalidraw-onload-script（上游文件级 onload 脚本）。 */
function extractOnloadScript(content: string): string {
    const raw = String(content || "");
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (!fm) return "";
    const lines = fm[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = /^excalidraw-onload-script:\s*(.*)$/.exec(lines[i]);
        if (!m) continue;
        const value = m[1].trim();
        if (value === "|" || value === ">" || value === "|-" || value === ">-") {
            const block: string[] = [];
            for (let j = i + 1; j < lines.length; j++) {
                if (/^\s+\S/.test(lines[j]) || !lines[j].trim()) block.push(lines[j].replace(/^\s{2}/, ""));
                else break;
            }
            return block.join("\n").trim();
        }
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            return value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"');
        }
        return value;
    }
    return "";
}

function loadSavedExScripts(): SavedExScript[] {
    try {
        const raw = JSON.parse(localStorage.getItem(EX_SCRIPT_LIB_KEY) || "[]");
        if (!Array.isArray(raw)) return [];
        return raw.filter((x: any) => x && typeof x.name === "string" && typeof x.code === "string")
            .map((x: any) => ({
                name: x.name,
                code: x.code,
                source: typeof x.source === "string" ? x.source : undefined,
                autostart: x.autostart === true,
                startup: x.startup === true,
                group: typeof x.group === "string" ? x.group : undefined,
            }));
    } catch {
        return [];
    }
}

function persistSavedExScripts(list: SavedExScript[]): void {
    try {
        localStorage.setItem(EX_SCRIPT_LIB_KEY, JSON.stringify(list));
    } catch {
        // localStorage 不可用时仅本次会话生效
    }
}

function stripHtmlText(html: unknown): string {
    return String(html || "")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim();
}

function extractExScriptCode(md: string): string {
    const trimmed = md.trim();
    // 上游 ea-scripts 的 .md 本身是可执行 JS：开头用 /* ... */ 包住说明文字
    if (trimmed.startsWith("/*") || trimmed.startsWith("//")) return trimmed;
    const fence = trimmed.match(/```(?:js|javascript|ts|typescript)?[ \t]*\r?\n([\s\S]*?)```/i);
    if (fence && fence[1].trim()) return fence[1].trim();
    return trimmed;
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
        <button class="b3-button b3-button--text" data-excalidraw-action="export-pdf" title="导出 PDF 到同目录（A4 自动横竖版）">PDF</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="library" title="打开 / 收起素材库面板">素材库</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="import-library" title="从 .excalidrawlib / .json 文件导入素材库（合并到现有素材）">导入库</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="url-library" title="从公开链接（.excalidrawlib / .json）导入在线素材库">链接导入</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="export-library" title="导出当前素材库为 .excalidrawlib 文件">导出库</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="builtin-library" title="打开内置素材模板目录（流程图 / 基础形状 / 标注 / 布局）">模板</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="remote-library" title="浏览 Excalidraw 官方在线素材库目录（232+ 个社区素材库）并一键导入">在线库</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="script" title="打开 Excalidraw 脚本控制台，批量操作画布元素">脚本</button>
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
            const pdfButton = this.element.querySelector('[data-excalidraw-action="export-pdf"]') as HTMLButtonElement;
            const libraryButton = this.element.querySelector('[data-excalidraw-action="library"]') as HTMLButtonElement;
            const importLibraryButton = this.element.querySelector('[data-excalidraw-action="import-library"]') as HTMLButtonElement;
            const urlLibraryButton = this.element.querySelector('[data-excalidraw-action="url-library"]') as HTMLButtonElement;
            const exportLibraryButton = this.element.querySelector('[data-excalidraw-action="export-library"]') as HTMLButtonElement;
            const builtinLibraryButton = this.element.querySelector('[data-excalidraw-action="builtin-library"]') as HTMLButtonElement;
            const remoteLibraryButton = this.element.querySelector('[data-excalidraw-action="remote-library"]') as HTMLButtonElement;
            const scriptButton = this.element.querySelector('[data-excalidraw-action="script"]') as HTMLButtonElement;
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
            const runScriptViaIframe = async (script: string): Promise<any> => {
                let aiSettings: any = null;
                try {
                    aiSettings = await buildExcalidrawAiSettings(plugin as any);
                } catch {
                    aiSettings = null;
                }
                return await pendingRequest({type: "run-script", script, aiSettings}, 180000);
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
            const exportDrawing = async (format: "png" | "svg" | "pdf", silent = false) => {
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
                        await writeBinaryFile(`${outBase}.${format}`, base64ToBytes(String(response.data || "")));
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
                if (mode === "svg" || mode === "both" || mode === "all") void exportDrawing("svg", true);
                if (mode === "png" || mode === "both" || mode === "all") void exportDrawing("png", true);
                if (mode === "pdf" || mode === "all") void exportDrawing("pdf", true);
            };

            // 打开绘图后的脚本自动化：启动脚本（每会话一次）→ 自动运行脚本（每次）→ 文件内 excalidraw-onload-script（需在脚本控制台显式允许）。
            let runningAutoScripts = false;
            const runScriptSafe = async (label: string, script: string) => {
                if (!script.trim()) return;
                try {
                    setStatus(`自动运行：${label}`);
                    await runScriptViaIframe(script);
                } catch (e) {
                    showMessage(`自动脚本「${label}」执行失败：${(e as Error)?.message || e}`, 4200, "error");
                } finally {
                    setStatus(dirty ? "未保存" : "");
                }
            };
            const runReadyAutomation = async () => {
                if (runningAutoScripts) return;
                runningAutoScripts = true;
                try {
                    await new Promise(resolve => window.setTimeout(resolve, 300));
                    if (!ready) return;
                    let saved = loadSavedExScripts();
                    if (!excalidrawStartupScriptsRan) {
                        excalidrawStartupScriptsRan = true;
                        for (const s of saved.filter(x => x.startup === true)) await runScriptSafe(`启动脚本 ${s.name}`, s.code);
                        saved = loadSavedExScripts();
                    }
                    for (const s of saved.filter(x => x.autostart === true)) await runScriptSafe(`自动运行 ${s.name}`, s.code);
                    if (localStorage.getItem(EX_ONLOAD_ALLOW_KEY) === "1") {
                        const onload = extractOnloadScript(latestContent);
                        if (onload) await runScriptSafe("onload-script", onload);
                    }
                } finally {
                    runningAutoScripts = false;
                }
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
                    void runReadyAutomation();
                    return;
                }
                if (msg.type === "ai-request") {
                    const requestId = String(msg.requestId || "");
                    void (async () => {
                        try {
                            const result = await handleExcalidrawAiRequest(
                                plugin as any,
                                String(msg.action || ""),
                                (msg.request || {}) as ExcalidrawAiRequest,
                            );
                            iframe.contentWindow?.postMessage({type: "ai-response", requestId, ok: true, result}, "*");
                        } catch (e) {
                            iframe.contentWindow?.postMessage({type: "ai-response", requestId, ok: false, error: String((e as Error)?.message || e)}, "*");
                        }
                    })();
                    return;
                }
                if (msg.type === "ai-usage-modal") {
                    try {
                        openExcalidrawAiUsageDialog((msg.usage || {
                            textModels: {},
                            imageModels: {},
                            totalInputTokens: 0,
                            totalOutputTokens: 0,
                            totalImageGenerations: 0,
                        }) as ExcalidrawAiUsage);
                    } catch (e) {
                        showMessage(`打开 AI 用量失败：${(e as Error)?.message || e}`, 3200, "error");
                    }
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
                    || msg.type === "library-imported" || msg.type === "library-imported-error"
                    || msg.type === "script-result" || msg.type === "script-error") {
                    const item = pending.get(String(msg.requestId || ""));
                    if (!item) return;
                    pending.delete(String(msg.requestId || ""));
                    window.clearTimeout(item.timer);
                    if (msg.type === "export-error" || msg.type === "library-imported-error" || msg.type === "script-error") {
                        item.reject(new Error(String(msg.message || (msg.type === "export-error" ? "导出失败" : msg.type === "script-error" ? "脚本执行失败" : "导入素材库失败"))));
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
            pdfButton.addEventListener("click", () => void exportDrawing("pdf"));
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
            builtinLibraryButton.addEventListener("click", () => {
                if (!ready) {
                    showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                const items = builtinExcalidrawLibraryItems();
                const toItem = (it: any) => ({
                    id: it.id,
                    status: it.status,
                    created: it.created,
                    name: it.name,
                    elements: it.elements,
                    files: it.files,
                });
                const categories = Array.from(new Set(items.map(it => it.category)));
                const dlg = new Dialog({
                    title: "内置素材模板",
                    width: "640px",
                    height: "580px",
                    content: `<div class="b3-dialog__content syfe-ex-builtin">
                        <div class="syfe-ex-builtin__head">
                            <span class="syfe-ex-builtin__hint">点击单个模板导入，或一次导入全部 ${items.length} 组模板到素材库。</span>
                            <button class="b3-button b3-button--outline" data-builtin-all>导入全部</button>
                        </div>
                        ${categories.map(cat => `<div class="syfe-ex-builtin__cat">${escapeHtml(cat)}</div>
                            <div class="syfe-ex-builtin__grid">${items.filter(it => it.category === cat).map(it => `
                                <button class="syfe-ex-builtin__item" data-builtin-id="${escapeHtml(it.id)}">
                                    <span class="syfe-ex-builtin__name">${escapeHtml(it.name)}</span>
                                    <span class="syfe-ex-builtin__meta">${it.elements.length} 个元素</span>
                                </button>`).join("")}</div>`).join("")}
                    </div>`,
                });
                const root = dlg.element;
                root.querySelectorAll<HTMLButtonElement>("[data-builtin-id]").forEach(btn => {
                    btn.addEventListener("click", () => {
                        const it = items.find(x => x.id === btn.dataset.builtinId);
                        if (!it) return;
                        btn.disabled = true;
                        void runLibraryImport([toItem(it)], "模板").then(() => {
                            showMessage(`已导入模板「${it.name}」`, 2200, "info");
                        }).catch(e => {
                            showMessage(`导入模板失败：${(e as Error)?.message || e}`, 5000, "error");
                        }).finally(() => {
                            btn.disabled = false;
                        });
                    });
                });
                root.querySelector("[data-builtin-all]")?.addEventListener("click", (ev) => {
                    const btn = ev.currentTarget as HTMLButtonElement;
                    btn.disabled = true;
                    void runLibraryImport(items.map(toItem), "内置模板").then(() => {
                        showMessage(`已导入全部 ${items.length} 组模板`, 2500, "info");
                        dlg.destroy();
                    }).catch(e => {
                        showMessage(`导入模板失败：${(e as Error)?.message || e}`, 5000, "error");
                        btn.disabled = false;
                    });
                });
            });
            remoteLibraryButton.addEventListener("click", () => {
                if (!ready) {
                    showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                const dlg = new Dialog({
                    title: "Excalidraw 在线素材库",
                    width: "820px",
                    height: "640px",
                    content: `<div class="b3-dialog__content syfe-ex-remote">
                        <div class="syfe-ex-remote__bar">
                            <input class="b3-text-field fn__flex-1" data-remote-search placeholder="搜索素材库名称 / 描述 / 作者">
                            <button class="b3-button b3-button--text" data-remote-refresh>刷新目录</button>
                        </div>
                        <div class="syfe-ex-remote__meta" data-remote-meta>正在加载官方素材库目录…</div>
                        <div class="syfe-ex-remote__list" data-remote-list></div>
                    </div>`,
                });
                const root = dlg.element;
                const searchEl = root.querySelector("[data-remote-search]") as HTMLInputElement;
                const metaEl = root.querySelector("[data-remote-meta]") as HTMLElement;
                const listEl = root.querySelector("[data-remote-list]") as HTMLElement;
                const refreshBtn = root.querySelector("[data-remote-refresh]") as HTMLButtonElement;
                let catalog: ExRemoteLibraryEntry[] = [];

                const loadCatalog = async (force: boolean) => {
                    if (!force) {
                        try {
                            const cached = JSON.parse(localStorage.getItem(EX_LIBRARY_CACHE_KEY) || "null");
                            if (cached && Array.isArray(cached.items) && cached.items.length && Date.now() - Number(cached.at || 0) < 24 * 3600 * 1000) {
                                catalog = cached.items;
                                return;
                            }
                        } catch {
                            // ignore broken cache
                        }
                    }
                    const text = await fetchExText(EX_LIBRARY_CATALOG_URLS, 20000);
                    catalog = parseExLibraryCatalog(text);
                    try {
                        localStorage.setItem(EX_LIBRARY_CACHE_KEY, JSON.stringify({at: Date.now(), items: catalog}));
                    } catch {
                        // ignore quota
                    }
                };

                const render = () => {
                    const q = searchEl.value.trim().toLowerCase();
                    const filtered = q
                        ? catalog.filter(it => `${it.name} ${it.description || ""} ${(it.authors || []).map(a => a.name || "").join(" ")}`.toLowerCase().includes(q))
                        : catalog;
                    metaEl.textContent = catalog.length
                        ? `官方素材库目录共 ${catalog.length} 个，当前匹配 ${filtered.length} 个；点击「导入」会合并到当前素材库。`
                        : "目录为空";
                    listEl.innerHTML = filtered.slice(0, 120).map(it => {
                        const authors = (it.authors || []).map(a => a.name || "").filter(Boolean).join(", ");
                        const previewUrl = it.preview ? exLibraryRepoUrls(it.preview)[0] : "";
                        return `<div class="syfe-ex-remote__item">
                            ${previewUrl ? `<img class="syfe-ex-remote__thumb" src="${escapeHtml(previewUrl)}" loading="lazy" alt="">` : `<span class="syfe-ex-remote__thumb syfe-ex-remote__thumb--blank">🧩</span>`}
                            <div class="syfe-ex-remote__info">
                                <div class="syfe-ex-remote__name">${escapeHtml(it.name)}</div>
                                ${it.description ? `<div class="syfe-ex-remote__desc">${escapeHtml(it.description.slice(0, 180))}</div>` : ""}
                                <div class="syfe-ex-remote__sub">${authors ? `作者：${escapeHtml(authors)}` : ""}${it.updated ? `${authors ? " · " : ""}更新：${escapeHtml(it.updated)}` : ""}</div>
                            </div>
                            <button class="b3-button b3-button--outline syfe-ex-remote__import" data-remote-source="${escapeHtml(it.source)}" data-remote-name="${escapeHtml(it.name)}">导入</button>
                        </div>`;
                    }).join("") || `<div class="syfe-ex-remote__empty">没有匹配的素材库</div>`;
                    if (filtered.length > 120) {
                        listEl.insertAdjacentHTML("beforeend", `<div class="syfe-ex-remote__empty">仅显示前 120 个，输入关键词缩小范围</div>`);
                    }
                };

                const loadAndRender = async (force: boolean) => {
                    metaEl.textContent = "正在加载官方素材库目录…";
                    listEl.innerHTML = "";
                    refreshBtn.disabled = true;
                    try {
                        await loadCatalog(force);
                        render();
                    } catch (e) {
                        let stale: any = null;
                        try {
                            stale = JSON.parse(localStorage.getItem(EX_LIBRARY_CACHE_KEY) || "null");
                        } catch {
                            stale = null;
                        }
                        if (stale && Array.isArray(stale.items) && stale.items.length) {
                            catalog = stale.items;
                            render();
                            metaEl.textContent = `网络加载失败，已使用上次缓存的素材库目录（${catalog.length} 个）：${(e as Error)?.message || e}`;
                        } else {
                            metaEl.textContent = `加载失败：${(e as Error)?.message || e}`;
                        }
                    } finally {
                        refreshBtn.disabled = false;
                    }
                };

                searchEl.addEventListener("input", () => render());
                refreshBtn.addEventListener("click", () => { void loadAndRender(true); });
                listEl.addEventListener("click", (ev) => {
                    const btn = (ev.target as HTMLElement)?.closest?.("[data-remote-source]") as HTMLButtonElement | null;
                    if (!btn || btn.disabled) return;
                    const source = btn.dataset.remoteSource || "";
                    const name = btn.dataset.remoteName || "在线素材库";
                    const urls = exLibraryRepoUrls(source);
                    if (!urls.length) return;
                    btn.disabled = true;
                    btn.textContent = "导入中…";
                    void (async () => {
                        try {
                            const text = await fetchExText(urls, 20000);
                            const items = extractExcalidrawLibraryItems(text);
                            await runLibraryImport(items, name);
                            btn.textContent = "已导入";
                            showMessage(`已导入在线素材库「${name}」`, 2500, "info");
                        } catch (e) {
                            btn.disabled = false;
                            btn.textContent = "重试";
                            showMessage(`导入在线素材库失败：${(e as Error)?.message || e}`, 5000, "error");
                        }
                    })();
                });
                void loadAndRender(false);
            });
            scriptButton.addEventListener("click", () => {
                if (!ready) {
                    showMessage("Excalidraw 还没有加载完成", 3000, "error");
                    return;
                }
                const samples: Array<{name: string; code: string}> = [
                    {
                        name: "统计当前画布",
                        code: `const els = ea.getElements();\nconst counts = {};\nfor (const el of els) counts[el.type] = (counts[el.type] || 0) + 1;\nconsole.log("元素总数", els.length);\nconsole.log("类型分布", counts);\nea.scrollToFit();`,
                    },
                    {
                        name: "添加标题卡片",
                        code: `const els = ea.getElements();\nconst x = els.length ? Math.max(...els.map(e => (e.x || 0) + (e.width || 0))) + 60 : 0;\nconst y = 0;\nea.addRect(x, y, 280, 130, {backgroundColor: "#e7f5ff", strokeColor: "#1971c2", rounded: true});\nea.addText("脚本生成的卡片", x + 20, y + 20, {fontSize: 22});\nea.addText("由 Excalidraw 脚本控制台创建", x + 20, y + 64, {fontSize: 14, strokeColor: "#495057"});\nea.scrollToFit();\nconsole.log("已添加 1 张卡片");`,
                    },
                    {
                        name: "批量修改矩形颜色",
                        code: `const n = ea.updateElements(el => el.type === "rectangle", {strokeColor: "#1971c2", strokeWidth: 3});\nconsole.log("已更新矩形", n, "个");`,
                    },
                    {
                        name: "给选中元素加编号",
                        code: `const selected = ea.getSelectedElements();\nif (!selected.length) {\n  console.log("请先在画布上选中元素");\n} else {\n  selected.forEach((el, i) => {\n    ea.addText(String(i + 1), (el.x || 0) + 6, (el.y || 0) - 24, {fontSize: 16, strokeColor: "#e03131"});\n  });\n  console.log("已编号", selected.length, "个元素");\n}`,
                    },
                    {
                        name: "批量生成卡片并分组",
                        code: `const els = ea.getElements();\nconst baseX = els.length ? Math.max(...els.map(e => (e.x || 0) + (e.width || 0))) + 60 : 0;\nconst ids = [];\nfor (let i = 0; i < 3; i++) {\n  const card = ea.addRect(baseX + i * 180, 0, 150, 90, {backgroundColor: "#f8f9fa", strokeColor: "#495057", rounded: true});\n  ea.addText("卡片 " + (i + 1), baseX + i * 180 + 18, 32, {fontSize: 18});\n  ids.push(card.id);\n}\nea.distributeElements(ids, "horizontal");\nconsole.log("已生成并均匀分布", ids.length, "张卡片");\nea.zoomToFit();`,
                    },
                    {
                        name: "上游脚本：工作台卡片并连线",
                        code: `ea.reset();\nconst a = ea.addRect(0, 0, 180, 80);\nea.addText(40, 28, "节点 A", {fontSize: 18});\nea.style.backgroundColor = "#fff4e6";\nea.style.strokeColor = "#e8590c";\nconst b = ea.addRect(260, 0, 180, 80);\nea.addText(300, 28, "节点 B", {fontSize: 18});\nea.connectObjects(a, "right", b, "left", {endArrowHead: "arrow"});\nawait ea.addElementsToView();\nconsole.log("已通过工作台生成节点与连线");`,
                    },
                    {
                        name: "上游脚本：复制选中元素并改色",
                        code: `const selected = ea.getViewSelectedElements();\nif (!selected.length) {\n  console.log("请先选中至少一个元素");\n} else {\n  ea.copyViewElementsToEAforEditing(selected);\n  for (const el of ea.getElements()) {\n    el.x += 40;\n    el.y += 40;\n    el.strokeColor = "#1971c2";\n  }\n  await ea.addElementsToView();\n  console.log("已复制", selected.length, "个元素");\n}`,
                    },
                    {
                        name: "复制元素并移动",
                        code: `const rects = ea.getElementsByType("rectangle");\nif (!rects.length) {\n  console.log("画布上没有矩形");\n} else {\n  const copies = ea.duplicateElements(rects.map(r => r.id), 40, 40);\n  ea.moveElements(copies, 0, 0);\n  const group = ea.groupElements(copies);\n  console.log("已复制", copies.length, "个元素，分组 ID：", group);\n}`,
                    },
                ];
                const dlg = new Dialog({
                    title: "Excalidraw 脚本控制台",
                    width: "820px",
                    content: `<div class="b3-dialog__content syfe-ex-script">
                        <div class="syfe-ex-script__hint">脚本在画布 iframe 内运行，可 <code>await</code>；通过 <code>ea</code> 读写画布与工作台：<code>reset()</code> / <code>setStyle()</code> / <code>addRect()</code> / <code>addText()</code> / <code>addArrow()</code> / <code>addStickyNote()</code> / <code>connectObjects()</code> / <code>connectObjectWithViewSelectedElement()</code> / <code>addLabelToLine()</code> / <code>copyViewElementsToEAforEditing()</code> / <code>addElementsToView()</code> / <code>updateElements()</code> / <code>alignElements()</code> / <code>distributeElements()</code> / <code>createSVG()</code> / <code>createPNG()</code> / <code>createPDF()</code> / <code>getPagePDFDimensions()</code> / <code>tex2dataURL()</code> / <code>importSVG()</code> / <code>addMermaid()</code> / <code>zoomToFit()</code> 等。也兼容旧版直接改画布写法；可用 <code>ea</code>、<code>console</code>、<code>Notice</code>、<code>app</code>（只读占位）。修改会自动标记为未保存并触发自动保存。</div>
                        <div class="syfe-ex-script__samples">
                            <span>示例</span>
                            <select class="b3-select" data-script-sample-select>
                                ${samples.map((s, i) => `<option value="${i}">${escapeHtml(s.name)}</option>`).join("")}
                            </select>
                            <button class="b3-button b3-button--text" data-script-sample>填入</button>
                        </div>
                        <div class="syfe-ex-script__lib">
                            <span>我的脚本</span>
                            <select class="b3-select" data-script-saved-select></select>
                            <button class="b3-button b3-button--text" data-script-saved-load>填入</button>
                            <button class="b3-button b3-button--text" data-script-saved-del>删除</button>
                            <button class="b3-button b3-button--text" data-script-autostart title="每次打开 Excalidraw 绘图时自动运行当前选中的脚本">⚡ 自动运行</button>
                            <button class="b3-button b3-button--text" data-script-startup title="插件启动后首次打开绘图时运行一次当前选中的脚本">🚀 启动脚本</button>
                            <label class="syfe-ex-script__onload"><input type="checkbox" data-script-onload-allow> 允许文件内 onload 脚本</label>
                            <input class="b3-text-field" data-script-save-name placeholder="脚本名称">
                            <button class="b3-button b3-button--text" data-script-save>保存当前</button>
                            <button class="b3-button b3-button--outline" data-script-online>在线脚本库</button>
                        </div>
                        <div class="syfe-ex-script__online" data-script-online-panel hidden>
                            <div class="syfe-ex-script__online-bar">
                                <input class="b3-text-field" data-script-online-search placeholder="搜索脚本名 / 说明 / 分类">
                                <select class="b3-select" data-script-online-cat><option value="">全部分类</option></select>
                                <button class="b3-button b3-button--text" data-script-online-refresh>刷新目录</button>
                            </div>
                            <div class="syfe-ex-script__online-list" data-script-online-list></div>
                        </div>
                        <textarea class="b3-text-field syfe-ex-script__input" data-script-input spellcheck="false"></textarea>
                        <div class="syfe-ex-script__actions">
                            <button class="b3-button b3-button--outline" data-script-run>运行</button>
                            <button class="b3-button b3-button--text" data-script-close>关闭</button>
                        </div>
                        <pre class="syfe-ex-script__output" data-script-output>就绪。</pre>
                    </div>`,
                });
                const root = dlg.element;
                const inputEl = root.querySelector("[data-script-input]") as HTMLTextAreaElement;
                const selectEl = root.querySelector("[data-script-sample-select]") as HTMLSelectElement;
                const savedSelect = root.querySelector("[data-script-saved-select]") as HTMLSelectElement;
                const saveNameEl = root.querySelector("[data-script-save-name]") as HTMLInputElement;
                const onlinePanel = root.querySelector("[data-script-online-panel]") as HTMLElement;
                const onlineSearch = root.querySelector("[data-script-online-search]") as HTMLInputElement;
                const onlineCat = root.querySelector("[data-script-online-cat]") as HTMLSelectElement;
                const onlineList = root.querySelector("[data-script-online-list]") as HTMLElement;
                const outputEl = root.querySelector("[data-script-output]") as HTMLElement;
                const runSciptBtn = root.querySelector("[data-script-run]") as HTMLButtonElement;
                inputEl.value = samples[0].code;

                let savedScripts = loadSavedExScripts();
                let onlineScripts: any[] = [];
                let onlineLoaded = false;
                const renderSaved = () => {
                    savedSelect.innerHTML = savedScripts.length
                        ? savedScripts.map((s, i) => `<option value="${i}">${escapeHtml(s.name)}${s.autostart ? " · ⚡自动" : ""}${s.startup ? " · 🚀启动" : ""}</option>`).join("")
                        : `<option value="">（暂无保存脚本）</option>`;
                };
                renderSaved();
                const onloadAllowEl = root.querySelector("[data-script-onload-allow]") as HTMLInputElement | null;
                if (onloadAllowEl) {
                    onloadAllowEl.checked = localStorage.getItem(EX_ONLOAD_ALLOW_KEY) === "1";
                    onloadAllowEl.addEventListener("change", () => {
                        try { localStorage.setItem(EX_ONLOAD_ALLOW_KEY, onloadAllowEl.checked ? "1" : "0"); } catch { /* ignore */ }
                        showMessage(onloadAllowEl.checked ? "已允许执行文件内 excalidraw-onload-script（仅对可信文件开启）" : "已禁用文件内 onload 脚本", 2500, "info");
                    });
                }
                selectEl.addEventListener("change", () => {
                    inputEl.value = samples[Number(selectEl.value) || 0]?.code || "";
                });
                root.querySelector("[data-script-sample]")?.addEventListener("click", () => {
                    inputEl.value = samples[Number(selectEl.value) || 0]?.code || "";
                    inputEl.focus();
                });
                root.querySelector("[data-script-saved-load]")?.addEventListener("click", () => {
                    const item = savedScripts[Number(savedSelect.value)];
                    if (!item) { showMessage("还没有保存脚本", 2000, "info"); return; }
                    inputEl.value = item.code;
                    inputEl.focus();
                });
                root.querySelector("[data-script-saved-del]")?.addEventListener("click", () => {
                    const idx = Number(savedSelect.value);
                    if (!savedScripts[idx]) return;
                    const name = savedScripts[idx].name;
                    savedScripts.splice(idx, 1);
                    persistSavedExScripts(savedScripts);
                    renderSaved();
                    showMessage(`已删除脚本「${name}」`, 2000, "info");
                });
                root.querySelector("[data-script-autostart]")?.addEventListener("click", () => {
                    const item = savedScripts[Number(savedSelect.value)];
                    if (!item) { showMessage("请先保存并选中一个脚本", 2200, "info"); return; }
                    item.autostart = !item.autostart;
                    persistSavedExScripts(savedScripts);
                    renderSaved();
                    savedSelect.value = String(savedScripts.indexOf(item));
                    showMessage(`「${item.name}」${item.autostart ? "已设为打开绘图时自动运行（⚡）" : "已取消自动运行"}`, 2400, "info");
                });
                root.querySelector("[data-script-startup]")?.addEventListener("click", () => {
                    const item = savedScripts[Number(savedSelect.value)];
                    if (!item) { showMessage("请先保存并选中一个脚本", 2200, "info"); return; }
                    item.startup = !item.startup;
                    persistSavedExScripts(savedScripts);
                    renderSaved();
                    savedSelect.value = String(savedScripts.indexOf(item));
                    showMessage(`「${item.name}」${item.startup ? "已设为启动脚本（插件启动后首次打开绘图运行）" : "已取消启动脚本"}`, 2400, "info");
                });
                root.querySelector("[data-script-save]")?.addEventListener("click", () => {
                    const code = inputEl.value.trim();
                    if (!code) { showMessage("编辑框为空，没有可保存的脚本", 2200, "info"); return; }
                    const name = saveNameEl.value.trim() || `我的脚本 ${savedScripts.length + 1}`;
                    const existing = savedScripts.findIndex(s => s.name === name);
                    const prev = existing >= 0 ? savedScripts[existing] : undefined;
                    const entry: SavedExScript = {name, code, source: "local", autostart: prev?.autostart === true, startup: prev?.startup === true, group: prev?.group};
                    if (existing >= 0) savedScripts[existing] = entry; else savedScripts.push(entry);
                    persistSavedExScripts(savedScripts);
                    renderSaved();
                    savedSelect.value = String(savedScripts.findIndex(s => s.name === name));
                    saveNameEl.value = "";
                    showMessage(`已保存脚本「${name}」`, 2000, "info");
                });

                const renderOnline = () => {
                    const q = onlineSearch.value.trim().toLowerCase();
                    const cat = onlineCat.value;
                    const list = onlineScripts.filter((it: any) => {
                        if (cat && !(Array.isArray(it.categories) && it.categories.includes(cat))) return false;
                        if (!q) return true;
                        return `${it.name || ""} ${it.author || ""} ${stripHtmlText(it.descriptionHtml)} ${(it.categories || []).join(" ")}`.toLowerCase().includes(q);
                    });
                    if (!list.length) {
                        onlineList.innerHTML = `<div class="syfe-ex-script__online-empty">${onlineScripts.length ? "没有匹配的脚本" : "在线脚本目录为空"}</div>`;
                        return;
                    }
                    onlineList.innerHTML = list.map((it: any) => {
                        const idx = onlineScripts.indexOf(it);
                        const cats = Array.isArray(it.categories) ? it.categories.join(" · ") : "";
                        const desc = stripHtmlText(it.descriptionHtml).slice(0, 140);
                        return `<div class="syfe-ex-script__online-item">
                            <div class="syfe-ex-script__online-meta">
                                <b>${escapeHtml(it.name || "未命名脚本")}</b>
                                <span>${escapeHtml(it.author || "")}${cats ? ` · ${escapeHtml(cats)}` : ""}</span>
                                ${desc ? `<p>${escapeHtml(desc)}</p>` : ""}
                            </div>
                            <button class="b3-button b3-button--outline" data-online-install="${idx}">安装并填入</button>
                        </div>`;
                    }).join("");
                };
                const loadOnlineStore = async (force = false) => {
                    if (onlineLoaded && !force) { renderOnline(); return; }
                    onlineList.innerHTML = `<div class="syfe-ex-script__online-empty">正在加载在线脚本目录…</div>`;
                    const applyData = (data: any) => {
                        onlineScripts = Array.isArray(data?.scripts) ? data.scripts.filter((x: any) => x && x.name && x.installUrl) : [];
                        const cats = Array.from(new Set(onlineScripts.flatMap((it: any) => Array.isArray(it.categories) ? it.categories : []))) as string[];
                        const prevCat = onlineCat.value;
                        onlineCat.innerHTML = `<option value="">全部分类</option>${cats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("")}`;
                        onlineCat.value = cats.includes(prevCat) ? prevCat : "";
                        onlineLoaded = true;
                        renderOnline();
                    };
                    try {
                        const text = await fetchExText(EX_SCRIPT_STORE_URLS, 12000);
                        const data = JSON.parse(text);
                        applyData(data);
                        try {
                            localStorage.setItem(EX_SCRIPT_STORE_CACHE_KEY, JSON.stringify({at: Date.now(), data}));
                        } catch {
                            // ignore quota
                        }
                    } catch (e) {
                        let stale: any = null;
                        try {
                            stale = JSON.parse(localStorage.getItem(EX_SCRIPT_STORE_CACHE_KEY) || "null");
                        } catch {
                            stale = null;
                        }
                        if (stale?.data && Array.isArray(stale.data.scripts) && stale.data.scripts.length) {
                            applyData(stale.data);
                            onlineList.insertAdjacentHTML("afterbegin", `<div class="syfe-ex-script__online-empty">当前网络不可用，已载入上次缓存的在线脚本目录（${new Date(Number(stale.at) || Date.now()).toLocaleDateString()}）。</div>`);
                        } else {
                            onlineList.innerHTML = `<div class="syfe-ex-script__online-empty is-error">加载失败：${escapeHtml((e as Error)?.message || String(e))}</div>`;
                        }
                    }
                };
                root.querySelector("[data-script-online]")?.addEventListener("click", () => {
                    onlinePanel.hidden = !onlinePanel.hidden;
                    if (!onlinePanel.hidden) void loadOnlineStore();
                });
                root.querySelector("[data-script-online-refresh]")?.addEventListener("click", () => { void loadOnlineStore(true); });
                onlineSearch.addEventListener("input", renderOnline);
                onlineCat.addEventListener("change", renderOnline);
                onlineList.addEventListener("click", (ev) => {
                    const btn = (ev.target as HTMLElement).closest("[data-online-install]") as HTMLButtonElement | null;
                    if (!btn) return;
                    const it = onlineScripts[Number(btn.dataset.onlineInstall)];
                    if (!it?.installUrl) return;
                    btn.disabled = true;
                    btn.textContent = "安装中…";
                    void (async () => {
                        try {
                            const md = await fetchExText(exScriptMirrorUrls(String(it.installUrl)), 15000);
                            const code = extractExScriptCode(md);
                            if (!code) throw new Error("脚本内容为空");
                            const name = String(it.name || "在线脚本").trim();
                            const existing = savedScripts.findIndex(s => s.name === name);
                            const entry: SavedExScript = {name, code, source: String(it.sourceUrl || it.installUrl)};
                            if (existing >= 0) savedScripts[existing] = entry; else savedScripts.push(entry);
                            persistSavedExScripts(savedScripts);
                            renderSaved();
                            savedSelect.value = String(savedScripts.findIndex(s => s.name === name));
                            inputEl.value = code;
                            outputEl.classList.remove("is-error");
                            outputEl.textContent = `已安装「${name}」到我的脚本并填入编辑框。\n提示：已兼容 ExcalidrawAutomate 常用 API（reset / style / addElementsToView / connectObjects / importSVG 等）；使用 Obsidian 专属 API（app.vault 读写库文件、第三方插件）的脚本需按提示改写。`;
                        } catch (e) {
                            outputEl.classList.add("is-error");
                            outputEl.textContent = `安装失败：${(e as Error)?.message || e}`;
                        } finally {
                            btn.disabled = false;
                            btn.textContent = "安装并填入";
                        }
                    })();
                });

                root.querySelector("[data-script-close]")?.addEventListener("click", () => dlg.destroy());
                runSciptBtn.addEventListener("click", () => {
                    runSciptBtn.disabled = true;
                    outputEl.textContent = "运行中…";
                    outputEl.classList.remove("is-error");
                    void (async () => {
                        try {
                            const response = await runScriptViaIframe(inputEl.value);
                            const logs = Array.isArray(response?.logs) ? response.logs : [];
                            const parts: string[] = [];
                            if (logs.length) parts.push(logs.join("\n"));
                            if (response?.result) parts.push(`返回值：${response.result}`);
                            parts.push(response?.changed ? "✓ 已应用到画布（自动保存已触发）" : "✓ 执行完成（未修改画布）");
                            outputEl.textContent = parts.join("\n");
                            showMessage(response?.changed ? "脚本已应用" : "脚本执行完成", 2200, "info");
                        } catch (e) {
                            outputEl.classList.add("is-error");
                            outputEl.textContent = `执行失败：${(e as Error)?.message || e}`;
                        } finally {
                            runSciptBtn.disabled = false;
                        }
                    })();
                });
                window.setTimeout(() => inputEl.focus(), 30);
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
                pdfButton.hidden = false;
                libraryButton.hidden = false;
                importLibraryButton.hidden = false;
                urlLibraryButton.hidden = false;
                exportLibraryButton.hidden = false;
                builtinLibraryButton.hidden = false;
                scriptButton.hidden = false;
                iframe.contentWindow?.postMessage({type: "set-view-mode", value: false}, "*");
                promotePreviewTab(this);
            });
            if (viewMode) {
                saveButton.hidden = true;
                pngButton.hidden = true;
                svgButton.hidden = true;
                pdfButton.hidden = true;
                libraryButton.hidden = true;
                importLibraryButton.hidden = true;
                urlLibraryButton.hidden = true;
                exportLibraryButton.hidden = true;
                builtinLibraryButton.hidden = true;
                scriptButton.hidden = true;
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
