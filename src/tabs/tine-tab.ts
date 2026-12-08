// Tine 大纲编辑器页签。
//
// 参考仓库把 Tine 0.10 的整块大纲编辑器放进 iframe，页面仍读写本库 Markdown。
// 思源侧没有 .obsidian 宿主，因此这里换成本地 Markdown 根：页签打开时反推根目录，
// 由 Tine 自带的 WASM 图处理大纲、反链、查询与搜索，写回只落到真实 .md 文件。
// 思源文档（.sy）不在此打开，仍走结构化编辑器，避免破坏块存储。
import {showMessage} from "siyuan";
import {TINE_TAB_TYPE} from "../constants";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {openFileTab} from "./editor-tab";
import {isMarkdownFile} from "../constants";
import {TineBridge} from "../tine/bridge";
import {ensureTineServer} from "../tine/server";
import {resolveTineLocation, toModelPath, type TineLocation} from "../tine/paths";

export interface IPluginForTineTab {
    app: any;
    name: string;
    getOpenedTab?: () => {[key: string]: any[]};
}

interface TineTabInstance {
    element: HTMLElement;
    data?: {path?: string; rootAbs?: string; relPath?: string; displayName?: string};
    _bridge?: TineBridge;
    _frame?: HTMLIFrameElement;
    _destroyed?: boolean;
}

function randomToken(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
}

function existingTineTab(plugin: IPluginForTineTab, modelPath: string): any | null {
    const opened = plugin.getOpenedTab?.()?.[TINE_TAB_TYPE] || [];
    for (const tab of opened) {
        const el = tab?.element as HTMLElement | undefined;
        if (el?.dataset?.syfePath === modelPath) return tab;
    }
    return null;
}

function focusTab(tab: any): void {
    const head = tab?.parent?.headElement || tab?.headElement;
    if (head) (head as HTMLElement).click();
}

export async function openTineTab(plugin: IPluginForTineTab, filePath: string): Promise<void> {
    const location = resolveTineLocation(filePath);
    if (!location) {
        showMessage("Tine 大纲编辑器只打开本地 Markdown（.md/.markdown）；思源文档请用结构化编辑器", 4000, "info");
        return;
    }
    const existing = existingTineTab(plugin, location.modelPath);
    if (existing) {
        focusTab(existing);
        return;
    }
    await openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + TINE_TAB_TYPE,
            icon: "iconList",
            title: `${location.displayName} · Tine`,
            data: {
                path: location.modelPath,
                rootAbs: location.rootAbs,
                relPath: location.relPath,
                displayName: location.displayName,
            },
        },
    } as any);
}

/** 命令面板入口：先选一篇本地 Markdown，再用 Tine 打开。 */
export async function openTinePicker(plugin: IPluginForTineTab, rootPath: string): Promise<void> {
    const {openFilePicker} = await import("../components/file-picker");
    openFilePicker({
        rootPath,
        title: "用 Tine 大纲编辑器打开",
        allowDir: false,
        onPick: (path, isDir) => {
            if (isDir) {
                showMessage("请选择 Markdown 文件，而不是文件夹", 3000, "info");
                return;
            }
            if (!isMarkdownFile(path)) {
                showMessage("Tine 只打开 Markdown 文件", 3000, "info");
                return;
            }
            void openTineTab(plugin, path);
        },
    });
}

async function openTargetByRel(plugin: IPluginForTineTab, rootAbs: string, rel: string): Promise<boolean> {
    const modelPath = toModelPath(rootAbs, rel);
    if (isMarkdownFile(modelPath)) {
        await openTineTab(plugin, modelPath);
        return true;
    }
    try {
        openFileTab(plugin as any, modelPath);
        return true;
    } catch {
        return false;
    }
}

function locationFromData(data: TineTabInstance["data"]): TineLocation | null {
    if (!data?.path || !data.rootAbs || !data.relPath) return null;
    const displayName = data.displayName || data.relPath.split("/").pop()?.replace(/\.(md|markdown)$/i, "") || "Tine 大纲";
    return {
        rootAbs: data.rootAbs,
        relPath: data.relPath,
        modelPath: data.path,
        displayName,
    };
}

export function createTineTabConfig(plugin: IPluginForTineTab) {
    return {
        type: TINE_TAB_TYPE,
        async init(this: TineTabInstance) {
            this._destroyed = false;
            this.element.classList.add("syfe-tine-tab", "fn__flex-column");
            this.element.innerHTML = `<div class="syfe-tine-tab__loading">正在启动 Tine 大纲编辑器…</div>`;
            const location = locationFromData(this.data);
            if (!location) {
                this.element.innerHTML = `<div class="syfe-empty">未指定要打开的 Markdown 文件</div>`;
                return;
            }
            this.element.dataset.syfePath = location.modelPath;

            let origin: string;
            try {
                origin = await ensureTineServer();
            } catch (error) {
                this.element.innerHTML = `<div class="syfe-empty">${String((error as Error)?.message || error)}</div>`;
                return;
            }
            if (this._destroyed) return;

            const frame = document.createElement("iframe");
            frame.className = "syfe-tine-frame";
            frame.setAttribute("allow", "clipboard-read; clipboard-write");
            frame.setAttribute(
                "sandbox",
                "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads",
            );
            const session = randomToken();
            const token = randomToken();
            const src = new URL(`${origin}/index.html`);
            src.searchParams.set("session", session);
            src.searchParams.set("token", token);
            src.searchParams.set("path", location.relPath);
            src.searchParams.set("name", location.displayName);

            const bridge = new TineBridge({
                rootAbs: location.rootAbs,
                origin,
                session,
                token,
                frame,
                syncProperties: () => true,
                onError: (message) => console.error("[tine-outline] host:", message),
                onOpenPath: async (rel, newTab) => {
                    void newTab;
                    return openTargetByRel(plugin, location.rootAbs, rel);
                },
                onAfterWrite: (modelPath) => {
                    window.dispatchEvent(new CustomEvent("syfe:files-changed", {detail: {path: modelPath}}));
                    // 已打开的 Monaco/Markdown 页签按普通外部改动刷新；有未保存修改时不会覆盖。
                    void import("./editor-tab").then(mod => mod.syncExternalChange(modelPath)).catch(() => undefined);
                },
            });
            this._frame = frame;
            this._bridge = bridge;
            frame.src = src.toString();
            this.element.replaceChildren(frame);

            // Tine 前端进入页面会发 page.ready；超过 25 秒仍没 ready，说明运行包没启动。
            window.setTimeout(() => {
                if (this._destroyed || !this.element.isConnected) return;
                if (!bridge.pageReady) {
                    console.warn("[tine-outline] iframe did not become ready within 25s");
                }
            }, 25000);
        },
        destroy(this: TineTabInstance) {
            this._destroyed = true;
            this._bridge?.dispose();
            this._bridge = undefined;
            this._frame?.remove();
            this._frame = undefined;
        },
    };
}
