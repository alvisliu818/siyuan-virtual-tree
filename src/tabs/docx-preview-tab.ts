import {showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {DOCX_PREVIEW_TAB_TYPE} from "../constants";
import {basename} from "../utils/path";
import {readBinaryFile} from "../api/file";
import {openTreeFileWithExternalApp} from "../utils/external-app";
import {wantsSplitOpen, pickTabOutsideActiveWnd} from "./split-open";
import {isAlwaysNewTab} from "../utils/open-tab-settings";

// Word 排版预览:docx-preview 只读渲染,按 Word 保存的分页/页眉页脚显示。
// 不进入 mammoth → Quill 的编辑路径,因此不会因为 HTML 往返丢掉版式。

export interface IPluginForDocxPreview {
    app: any;
    name: string;
    getOpenedTab(): { [key: string]: any[] };
    openOffice(path: string): void;
}

interface DocxPreviewTabInstance {
    element: HTMLElement;
    data: { path?: string };
    parent?: {updateTitle?: (t: string) => void; headElement?: HTMLElement; close?: () => void};
    _path?: string;
    _token?: number;
}

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function isDocxPath(path: string): boolean {
    return /\.docx$/i.test(path);
}

export function openDocxPreviewTab(
    plugin: IPluginForDocxPreview,
    path: string,
    opts?: {position?: "right" | "bottom"; forceNewTab?: boolean},
): void {
    if (isMobileFrontend()) {
        showMessage("Word 排版预览目前仅支持桌面端", 3000, "info");
        return;
    }
    if (!isDocxPath(path)) {
        showMessage("docx-preview 目前只支持 .docx 文件", 3000, "info");
        return;
    }
    const opened = plugin.getOpenedTab()[DOCX_PREVIEW_TAB_TYPE] || [];
    const matches = (isAlwaysNewTab() || opts?.forceNewTab) ? [] : opened.filter((c: any) => c?.data?.path === path);
    if (matches.length) {
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const tab = ((elsewhere || matches[0]) as any).parent;
            if (tab?.headElement) (tab.headElement as HTMLElement).click();
            return;
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + DOCX_PREVIEW_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path},
        },
        position: opts?.position,
        openNewTab: opts?.forceNewTab || isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
    } as any);
}

export function createDocxPreviewTabConfig(plugin: IPluginForDocxPreview) {
    return {
        type: DOCX_PREVIEW_TAB_TYPE,
        init(this: DocxPreviewTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定文件路径</div>`;
                return;
            }
            this._path = path;
            this._token = 0;
            this.element.classList.add("syfe-office-tab", "syfe-docx-preview-tab");
            this.element.dataset.syfePath = path;
            applyFileTabHeadIconWhenReady(this, path, "iconFile");

            const name = basename(path);
            this.element.innerHTML = `
                <div class="syfe-office__bar">
                    <span class="syfe-office__kind">Word 预览</span>
                    <span class="syfe-office__name" title="${escapeHTML(path)}">${escapeHTML(name)}</span>
                    <span class="syfe-office__actions">
                        <button class="b3-button b3-button--text" data-act="edit" title="用插件编辑器打开(启用 OnlyOffice 时走 OnlyOffice)">编辑</button>
                        <button class="b3-button b3-button--text" data-act="reload" title="重新读取文件并渲染">重载</button>
                        <button class="b3-button b3-button--text" data-act="external">外部应用打开</button>
                    </span>
                </div>
                <div class="syfe-office__body syfe-docx-preview__body">
                    <div class="syfe-docx-preview__loading">正在加载…</div>
                </div>`;

            const bodyEl = this.element.querySelector(".syfe-docx-preview__body") as HTMLElement;
            const styleHost = document.createElement("div");
            styleHost.className = "syfe-docx-preview__styles";
            styleHost.setAttribute("aria-hidden", "true");
            this.element.appendChild(styleHost);

            const load = async () => {
                this._token = (this._token || 0) + 1;
                const token = this._token;
                bodyEl.innerHTML = `<div class="syfe-docx-preview__loading">正在渲染 Word 版式…</div>`;
                try {
                    const buf = await readBinaryFile(path);
                    if (token !== this._token) return;
                    const docx = await import("docx-preview");
                    if (token !== this._token) return;
                    const stage = document.createElement("div");
                    stage.className = "syfe-docx-preview__stage";
                    bodyEl.innerHTML = "";
                    bodyEl.appendChild(stage);
                    // className 唯一,避免 docx 自带 CSS 和主应用/其他文档串样式。
                    // 关闭 altChunk 与批注/修订渲染,避免文档内嵌 HTML 被当成页面内容执行。
                    await docx.renderAsync(buf, stage, styleHost, {
                        className: "syfe-docx-page",
                        inWrapper: true,
                        breakPages: true,
                        ignoreWidth: false,
                        ignoreHeight: false,
                        ignoreFonts: false,
                        ignoreLastRenderedPageBreak: false,
                        useBase64URL: true,
                        renderHeaders: true,
                        renderFooters: true,
                        renderFootnotes: true,
                        renderEndnotes: true,
                        renderComments: false,
                        renderChanges: false,
                        renderAltChunks: false,
                    });
                } catch (e) {
                    if (token !== this._token) return;
                    bodyEl.innerHTML = `<div class="syfe-office__error">Word 预览失败: ${escapeHTML(String((e as any)?.message || e))}</div>`;
                }
            };

            const barEl = this.element.querySelector(".syfe-office__bar") as HTMLElement;
            barEl.addEventListener("click", (e: MouseEvent) => {
                const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
                if (!btn) return;
                const act = btn.dataset.act;
                if (act === "edit") plugin.openOffice(path);
                else if (act === "reload") void load();
                else if (act === "external") {
                    openTreeFileWithExternalApp(path).catch((err: any) => {
                        showMessage(`打开失败: ${err}`, 5000, "error");
                    });
                }
            });

            void load();
        },
        destroy(this: DocxPreviewTabInstance) {
            this._token = (this._token || 0) + 1;
        },
    };
}
