import {confirm, showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {guardUnsavedClose} from "../utils/close-guard";
import {OFFICE_TAB_TYPE, getOfficeKind} from "../constants";
import {basename} from "../utils/path";
import {openTreeFileWithExternalApp} from "../utils/external-app";
import {OfficeEngine} from "../office/types";
import {shouldUseOnlyOffice} from "../office/onlyoffice/settings";
import {openOnlyOfficeSettingsDialog} from "../components/onlyoffice-dialog";
import {createBacklinkPanel, BacklinkPanel} from "../components/backlink-panel";
import {wantsSplitOpen, pickTabOutsideActiveWnd} from "./split-open";
import {isAlwaysNewTab} from "../utils/open-tab-settings";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
import {openDocxPreviewTab} from "./docx-preview-tab";

// Office 文档 Tab:统一承载表格 / 文档 / 演示文稿 / 旧版兜底四类引擎

export interface IPluginForOfficeTab {
    app: any;
    name: string;
    getOpenedTab(): { [key: string]: any[] };
}

interface OfficeTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean };
    parent?: {updateTitle?: (t: string) => void; headElement?: HTMLElement; close?: () => void};
    _path?: string;
    _engine?: OfficeEngine | null;
    _dirty?: boolean;
    _saving?: boolean;
    _closing?: boolean;
    _onKey?: (e: KeyboardEvent) => void;
    _reload?: () => void;
    _backlink?: BacklinkPanel;
}

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const KIND_LABEL: Record<string, string> = {
    spreadsheet: "表格",
    document: "文档",
    presentation: "演示文稿",
    legacy: "旧版文档",
};

// 打开 Office 文档 Tab(同文件去重,聚焦已有 Tab)
// opts.position 指定时,在指定方向以分栏方式打开
export function openOfficeTab(plugin: IPluginForOfficeTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[OFFICE_TAB_TYPE] || [];
    const matches = (isAlwaysNewTab() || opts?.forceNewTab) ? [] : opened.filter((c: any) => c?.data?.path === path);
    if (matches.length) {
        // 分栏请求时优先聚焦「活动分屏之外」的已有页签(文档与文件已同屏,不堆页签);
        // 全在活动分屏(聚焦会盖住文档)且要求分栏 → 落到 openTab 新开分栏
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const tab = ((elsewhere || matches[0]) as any).parent;
            if (tab?.headElement) {
                (tab.headElement as HTMLElement).click();
            }
            if (!opts?.preview) promotePreviewTab(tab);
            return;
        }
    }
    // 新开分栏:openNewTab 绕过思源 openFile 的复用分支(allModels.custom /
    // getUnInitTab 都无视 position),position 才能走到 wnd.split,见 tabs/split-open.ts
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + OFFICE_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: opts?.forceNewTab || isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
    } as any);
}

// 创建 Office Tab 的 addTab 配置(捕获 plugin 闭包)
export function createOfficeTabConfig(_plugin: IPluginForOfficeTab) {
    return {
        type: OFFICE_TAB_TYPE,
        init(this: OfficeTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定文件路径</div>`;
                return;
            }
            this._path = path;
            this._dirty = false;
            this._saving = false;
            this._closing = false;
            this.element.classList.add("syfe-office-tab");
            if (this.data?.preview) beginPreviewTab(this, path);
            // 定位用:虚拟文档树面板的「定位」按钮靠该属性识别当前打开的文件
            this.element.dataset.syfePath = path;

            const kind = getOfficeKind(path) || "document";
            const name = basename(path);
            this.element.innerHTML = `
                <div class="syfe-office__bar">
                    <span class="syfe-office__kind">${KIND_LABEL[kind] || "文档"}</span>
                    <span class="syfe-office__name" title="${escapeHTML(path)}">${escapeHTML(name)}</span>
                    <span class="syfe-office__dirty" style="display:none;">●</span>
                    <span class="syfe-office__actions">
                        <span class="syfe-office__extra"></span>
                        ${kind === "document" && path.toLowerCase().endsWith(".docx") ? `<button class="b3-button b3-button--text" data-act="docx-preview" title="用 docx-preview 只读打开，保留 Word 分页/页眉页脚">排版预览</button>` : ""}
                        <button class="b3-button b3-button--text" data-act="oo-settings">OnlyOffice</button>
                        <button class="b3-button b3-button--text" data-act="save">保存</button>
                        <button class="b3-button b3-button--text" data-act="reload">重载</button>
                        <button class="b3-button b3-button--text" data-act="external">外部应用打开</button>
                    </span>
                </div>
                <div class="syfe-office__backlink"></div>
                <div class="syfe-office__body"><div class="syfe-office__loading">正在加载…</div></div>`;

            // 反向链接面板(默认收起,展开时懒扫描)
            this._backlink = createBacklinkPanel(_plugin as any, path);
            (this.element.querySelector(".syfe-office__backlink") as HTMLElement).appendChild(this._backlink.el);

            const barEl = this.element.querySelector(".syfe-office__bar") as HTMLElement;
            const bodyEl = this.element.querySelector(".syfe-office__body") as HTMLElement;
            const dirtyEl = this.element.querySelector(".syfe-office__dirty") as HTMLElement;
            const extraEl = this.element.querySelector(".syfe-office__extra") as HTMLElement;
            const saveBtn = this.element.querySelector("[data-act='save']") as HTMLElement | null;
            const ooSettingsBtn = this.element.querySelector("[data-act='oo-settings']") as HTMLElement | null;
            const docxPreviewBtn = this.element.querySelector("[data-act='docx-preview']") as HTMLElement | null;
            const self = this;
            if (docxPreviewBtn) {
                docxPreviewBtn.addEventListener("click", () => {
                    openDocxPreviewTab(_plugin as any, path);
                });
            }
            if (ooSettingsBtn) {
                ooSettingsBtn.addEventListener("click", () => {
                    // 与主设置面板共用同一个弹窗；找不到宿主才回退旧对话框
                    const host = (window as any).syfePlugin;
                    if (host?.openSettingsPage) host.openSettingsPage("officeSettings");
                    else openOnlyOfficeSettingsDialog(_plugin as any);
                });
            }
            // 页签头图标 → 虚拟文件树同款(重试版)
            applyFileTabHeadIconWhenReady(self, path, "iconFile");

            const setDirty = (d: boolean) => {
                self._dirty = d;
                dirtyEl.style.display = d ? "" : "none";
                try {
                    self.parent?.updateTitle?.((d ? "● " : "") + name);
                } catch {
                    // 忽略标题更新失败
                }
            };

            // 加载(或重新加载)对应类型的引擎
            const loadEngine = async () => {
                bodyEl.innerHTML = `<div class="syfe-office__loading">正在加载…</div>`;
                try {
                    let engine: OfficeEngine;
                    if (shouldUseOnlyOffice(path)) {
                        const m = await import("../office/onlyoffice/engine");
                        engine = await m.createOnlyOfficeEngine(path, setDirty);
                    } else switch (kind) {
                        case "spreadsheet": {
                            const m = await import("../office/spreadsheet");
                            engine = await m.createSpreadsheetEngine(path, setDirty);
                            break;
                        }
                        case "document": {
                            const m = await import("../office/document");
                            engine = await m.createDocumentEngine(path, setDirty);
                            break;
                        }
                        case "presentation": {
                            const m = await import("../office/presentation");
                            engine = await m.createPresentationEngine(path, setDirty);
                            break;
                        }
                        default: {
                            const m = await import("../office/legacy");
                            engine = await m.createLegacyEngine(path, setDirty);
                            break;
                        }
                    }
                    if (self._engine) {
                        try {
                            self._engine.dispose();
                        } catch {
                            // 忽略
                        }
                    }
                    self._engine = engine;
                    bodyEl.innerHTML = "";
                    bodyEl.appendChild(engine.root);

                    // 引擎自定义按钮(如演示文稿的缩放)
                    extraEl.innerHTML = "";
                    (engine.toolbarActions || []).forEach(a => {
                        const b = document.createElement("button");
                        b.className = "b3-button b3-button--text";
                        b.textContent = a.label;
                        b.addEventListener("click", () => a.onClick());
                        extraEl.appendChild(b);
                    });
                    // 不可就地编辑时隐藏保存按钮
                    if (saveBtn) saveBtn.style.display = engine.editable ? "" : "none";

                    // 等布局稳定后再让引擎按容器尺寸自适应
                    requestAnimationFrame(() => {
                        try {
                            engine.resize?.();
                        } catch {
                            // 忽略
                        }
                    });
                } catch (e) {
                    bodyEl.innerHTML = `<div class="syfe-office__error">加载失败: ${escapeHTML(String(e))}</div>`;
                }
            };

            const save = async () => {
                const engine = self._engine;
                if (!engine || !engine.editable || self._saving) return;
                self._saving = true;
                try {
                    await engine.save();
                    setDirty(false);
                    showMessage("已保存", 2000, "info");
                } catch (e) {
                    showMessage(`保存失败: ${e}`, 5000, "error");
                } finally {
                    self._saving = false;
                }
            };

            const reload = () => {
                if (self._dirty) {
                    confirm(
                        "未保存的修改",
                        "重载会丢弃当前修改,确定重载吗?",
                        () => {
                            setDirty(false);
                            loadEngine();
                        },
                        () => {},
                    );
                    return;
                }
                loadEngine();
            };

            barEl.addEventListener("click", (e: MouseEvent) => {
                const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
                if (!btn) return;
                const act = btn.dataset.act;
                if (act === "save") save();
                else if (act === "reload") reload();
                else if (act === "external") {
                    openTreeFileWithExternalApp(path).catch((err: any) => {
                        showMessage(`打开失败: ${err}`, 5000, "error");
                    });
                }
            });

            // Ctrl/Cmd + S 保存
            this._onKey = (e: KeyboardEvent) => {
                if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
                    e.preventDefault();
                    e.stopPropagation();
                    save();
                }
            };
            this.element.addEventListener("keydown", this._onKey);
            this._reload = reload;

            loadEngine();
        },
        resize(this: OfficeTabInstance) {
            try {
                this._engine?.resize?.();
            } catch {
                // 忽略
            }
        },
        beforeDestroy(this: OfficeTabInstance): boolean | void {
            if (!this._dirty || this._closing) return;
            const self = this;
            const doClose = () => {
                self._closing = true;
                try {
                    self.parent?.close?.();
                } catch {
                    // 已关闭
                }
            };
            const saveThenClose = () => {
                const engine = self._engine;
                if (!engine) {
                    doClose();
                    return;
                }
                engine.save().then(doClose).catch(() => showMessage("保存失败", 3000, "error"));
            };
            // 行为由设置项「关闭未保存标签页时」决定:ask 弹确认 / discard 直接放弃 / save 直接保存
            guardUnsavedClose(basename(this._path || ""), saveThenClose, doClose);
            return false;
        },
        destroy(this: OfficeTabInstance) {
            if (this._onKey) {
                this.element.removeEventListener("keydown", this._onKey);
                this._onKey = undefined;
            }
            this._backlink?.dispose();
            this._backlink = undefined;
            try {
                this._engine?.dispose();
            } catch {
                // 忽略
            }
            this._engine = null;
        },
    };
}
