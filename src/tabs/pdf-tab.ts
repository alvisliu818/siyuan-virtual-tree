import {showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {PDF_TAB_TYPE} from "../constants";
import {basename} from "../utils/path";
import {readBinaryFile} from "../api/file";
import {createBacklinkPanel, BacklinkPanel} from "../components/backlink-panel";
import {openTreeFileWithExternalApp} from "../utils/external-app";
import {wantsSplitOpen, pickTabOutsideActiveWnd} from "./split-open";
import {isAlwaysNewTab} from "../utils/open-tab-settings";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
import {openPdfInfoDialog} from "../components/pdf-info-dialog";
import {openPdfAnnotationDialog} from "../components/pdf-annotation-center-dialog";
import {openDictDialog} from "../components/dict-dialog";

export interface IPluginForPdfTab {
    app: any;
    name: string;
    getOpenedTab(): { [key: string]: any[] };
}

interface PdfTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
    _path?: string;
    _url?: string;
    _backlink?: BacklinkPanel;
}

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openPdfTab(plugin: IPluginForPdfTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[PDF_TAB_TYPE] || [];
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
            id: plugin.name + PDF_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: opts?.forceNewTab || isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
    } as any);
}

export function createPdfTabConfig(_plugin: IPluginForPdfTab) {
    return {
        type: PDF_TAB_TYPE,
        init(this: PdfTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定 PDF 路径</div>`;
                return;
            }
            this.element.classList.add("syfe-pdf-tab");
            this.element.dataset.syfePath = path;
            this._path = path;
            if (this.data?.preview) beginPreviewTab(this, path);

            const name = basename(path);
            this.element.innerHTML = `
                <div class="syfe-pdf">
                    <div class="syfe-pdf__bar">
                        <span class="syfe-pdf__kind">PDF</span>
                        <span class="syfe-pdf__name" title="${escapeHTML(path)}">${escapeHTML(name)}</span>
                        <span class="syfe-pdf__actions">
                            <button class="b3-button b3-button--text" data-act="annotations">标注与引用</button>
                            <button class="b3-button b3-button--text" data-act="clipboard-dict">剪贴板查词</button>
                            <button class="b3-button b3-button--text" data-act="info">信息</button>
                            <button class="b3-button b3-button--text" data-act="external">外部打开</button>
                            <button class="b3-button b3-button--text" data-act="reload">重载</button>
                        </span>
                    </div>
                    <div class="syfe-pdf__backlink"></div>
                    <div class="syfe-pdf__body"><div class="syfe-pdf__loading">正在加载 PDF…</div></div>
                </div>`;
            applyFileTabHeadIconWhenReady(this, path, "iconFile");

            this._backlink = createBacklinkPanel(_plugin as any, path);
            (this.element.querySelector(".syfe-pdf__backlink") as HTMLElement).appendChild(this._backlink.el);

            const bodyEl = this.element.querySelector(".syfe-pdf__body") as HTMLElement;
            const self = this;

            const load = async () => {
                bodyEl.innerHTML = `<div class="syfe-pdf__loading">正在加载 PDF…</div>`;
                if (self._url) {
                    URL.revokeObjectURL(self._url);
                    self._url = "";
                }
                try {
                    const data = await readBinaryFile(path);
                    const blob = new Blob([data], {type: "application/pdf"});
                    self._url = URL.createObjectURL(blob);
                    const frame = document.createElement("iframe");
                    frame.className = "syfe-pdf__frame";
                    frame.title = name;
                    frame.src = self._url;
                    bodyEl.innerHTML = "";
                    bodyEl.appendChild(frame);
                } catch (e) {
                    bodyEl.innerHTML = `<div class="syfe-pdf__error">加载失败：${escapeHTML(String(e))}</div>`;
                }
            };

            this.element.querySelector("[data-act='info']")?.addEventListener("click", () => {
                openPdfInfoDialog(_plugin as any, path);
            });
            this.element.querySelector("[data-act='annotations']")?.addEventListener("click", () => {
                openPdfAnnotationDialog(_plugin as any);
            });
            this.element.querySelector("[data-act='clipboard-dict']")?.addEventListener("click", async () => {
                try {
                    const text = (await navigator.clipboard.readText()).trim();
                    const word = text.split(/\s+/)[0]?.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, "") || "";
                    if (!word) {
                        showMessage("剪贴板里没有可查询的英文单词", 2500, "info");
                        return;
                    }
                    openDictDialog(word, text.slice(0, 300), _plugin as any);
                } catch (e) {
                    showMessage(`读取剪贴板失败：${e}`, 3000, "error");
                }
            });
            this.element.querySelector("[data-act='external']")?.addEventListener("click", () => {
                void openTreeFileWithExternalApp(path).catch(e => showMessage(`外部打开失败：${e}`, 4000, "error"));
            });
            this.element.querySelector("[data-act='reload']")?.addEventListener("click", () => void load());

            void load();
        },
        destroy(this: PdfTabInstance) {
            if (this._url) {
                URL.revokeObjectURL(this._url);
                this._url = "";
            }
            this._backlink?.dispose();
        },
    };
}
