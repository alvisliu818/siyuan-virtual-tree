// 插件设置面板:VS Code 式「左分类树 + 右内容」自绘对话框。
//
// 为什么不用思源 Setting 类:它只支持把设置项一个一个排进滚动列表,做不了
// 树状导航。这里直接用 Dialog 自绘,思源的取消/保存按钮语义由本模块自己实现。
//
// 页面(DOM)生命周期:
// - 页面 build() 只在首次 open 前执行一次,DOM 缓存在 pageElCache;
// - Dialog 销毁时把整个面板 DOM 搬回缓存壳(display:none),下次 open 复用,
//   避免控件监听/异步填充(kernel 列表等)重复构建;
// - 搜索会把命中的行 DOM 移动到结果区(带来源标注),清空/切页时按记录放回原位。
import {Dialog} from "siyuan";
import {closeEditorFontPanel} from "./editor-settings-ui";

export interface DialogPage {
    id: string;
    label: string;
    /** 有 parent = 树的二级节点(缩进显示在父节点下) */
    parent?: string;
    /** 页面内容(轻装配:每次选中时调用,内部应返回缓存的 DOM) */
    build(): HTMLElement;
    /**
     * 可选:页面被选中显示时调用。适合刷新依赖动态数据的下拉框
     * (如笔记本重命名后，重新拉取最新名称)。
     */
    onShow?(): void | Promise<void>;
    /**
     * 可选:页面内的独立配置(如浏览器/OnlyOffice)随面板底部「保存」一起落盘。
     * 返回 false 表示校验失败,面板保持打开;抛错也保持打开。
     */
    save?(): boolean | void | Promise<boolean | void>;
}

export interface SettingsPanelOptions {
    title?: string;
    width?: string;
    height?: string;
    /** 每次打开面板后回调(回填控件值为当前配置) */
    onOpen?: () => void;
    /** 点「保存」时回调;完成后面板关闭 */
    onSave?: () => void | Promise<void>;
    /** 在页签打开（由插件提供，面板只负责触发） */
    onOpenTab?: () => void;
    /** 在思源新窗口打开（由插件提供，面板只负责触发） */
    onOpenWindow?: () => void;
}

export interface SettingsPanel {
    addPage(page: DialogPage): void;
    open(): void;
    /** 打开面板并直接切到指定页(供各模块的「设置」入口复用同一个弹窗) */
    openPage(id: string): void;
    /** 关闭当前面板（用于从本面板跳转到另一套设置界面） */
    close(): void;
    /** 把面板挂到页签/分离窗口容器（不创建 Dialog） */
    mountTo(host: HTMLElement): void;
    /** 从页签容器撤回缓存壳 */
    detach(): void;
    /** 记录承载页签，open() 时用于聚焦 */
    setTab(tab: any): void;
}

/** 0.6.1038：设置面板保存生命周期计划。保存启动仅在面板存活时生效；已开始的落盘在面板关闭/宿主脱离后继续完成剩余页面与主配置，但不再销毁新弹窗或回写已脱离界面；未知阶段一律拒绝。 */
export type SettingsPanelSavePhase = "start" | "after-page" | "validation-fail" | "saved" | "error" | "finally";
export interface SettingsPanelSavePlan {
    proceed: boolean;
    applyUi: boolean;
    destroyDialog: boolean;
    logError: boolean;
    resetSaving: boolean;
    resetButton: boolean;
}
export function settingsPanelSaveLifecyclePlan(alive: boolean, ownerDialogCurrent: boolean, phase: SettingsPanelSavePhase): SettingsPanelSavePlan {
    const off: SettingsPanelSavePlan = {proceed: false, applyUi: false, destroyDialog: false, logError: false, resetSaving: false, resetButton: false};
    const known: SettingsPanelSavePhase[] = ["start", "after-page", "validation-fail", "saved", "error", "finally"];
    if (!known.includes(phase)) return off;
    if (alive !== true) {
        if (phase === "after-page" || phase === "saved") return {...off, proceed: true};
        if (phase === "error") return {...off, proceed: true, logError: true};
        if (phase === "finally") return {...off, proceed: true, resetSaving: true};
        return off;
    }
    if (phase === "start") return {...off, proceed: true, applyUi: true};
    if (phase === "after-page") return {...off, proceed: true, applyUi: true};
    if (phase === "validation-fail") return {...off, applyUi: true};
    if (phase === "saved") return {...off, proceed: true, applyUi: true, destroyDialog: ownerDialogCurrent === true};
    if (phase === "error") return {...off, proceed: true, applyUi: true, logError: true};
    return {...off, proceed: true, applyUi: true, resetSaving: true, resetButton: true};
}

/** 测试用：0.6.1038 设置面板保存期间关闭/重开/脱离与未知阶段生命周期（8 项）。 */
export function settingsPanelSaveLifecycle1038ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = settingsPanelSaveLifecyclePlan(true, true, "start");
    const startTab = settingsPanelSaveLifecyclePlan(true, false, "start");
    const startClosed = settingsPanelSaveLifecyclePlan(false, false, "start");
    const startDetachedOwner = settingsPanelSaveLifecyclePlan(false, true, "start");
    const afterClosed = settingsPanelSaveLifecyclePlan(false, false, "after-page");
    const afterTab = settingsPanelSaveLifecyclePlan(true, false, "after-page");
    const savedReopened = settingsPanelSaveLifecyclePlan(true, false, "saved");
    const savedClosed = settingsPanelSaveLifecyclePlan(false, false, "saved");
    const savedLiveOwner = settingsPanelSaveLifecyclePlan(true, true, "saved");
    const failLive = settingsPanelSaveLifecyclePlan(true, true, "validation-fail");
    const failClosed = settingsPanelSaveLifecyclePlan(false, false, "validation-fail");
    const errLive = settingsPanelSaveLifecyclePlan(true, true, "error");
    const errClosed = settingsPanelSaveLifecyclePlan(false, false, "error");
    const finLive = settingsPanelSaveLifecyclePlan(true, true, "finally");
    const finClosed = settingsPanelSaveLifecyclePlan(false, false, "finally");
    const unknownLive = settingsPanelSaveLifecyclePlan(true, true, "unknown" as SettingsPanelSavePhase);
    const unknownClosed = settingsPanelSaveLifecyclePlan(false, false, "unknown" as SettingsPanelSavePhase);
    const off = (p: any): boolean => p.proceed === false && p.applyUi === false && p.destroyDialog === false && p.logError === false && p.resetSaving === false && p.resetButton === false;
    const checks = [
        {name: "设置面板存活时点击保存允许启动并进入禁用态", pass: startLive.proceed === true && startLive.applyUi === true && startLive.destroyDialog === false && startTab.proceed === true && startTab.applyUi === true},
        {name: "设置面板已关闭或脱离时点击保存不启动且不写界面", pass: off(startClosed) && off(startDetachedOwner)},
        {name: "保存途中面板关闭重开后继续写盘且不销毁新弹窗", pass: afterClosed.proceed === true && afterClosed.applyUi === false && afterClosed.destroyDialog === false && savedReopened.proceed === true && savedReopened.applyUi === true && savedReopened.destroyDialog === false && savedClosed.proceed === true && savedClosed.applyUi === false && savedClosed.destroyDialog === false},
        {name: "保存途中宿主保持挂载时继续剩余页面并在脱离后静默", pass: afterTab.proceed === true && afterTab.applyUi === true && savedLiveOwner.destroyDialog === true && savedLiveOwner.applyUi === true},
        {name: "页面保存校验失败立即中止后续页面与主保存回调", pass: failLive.proceed === false && failLive.applyUi === true && failLive.destroyDialog === false && off(failClosed)},
        {name: "主保存完成后仅当前存活弹窗被销毁", pass: savedLiveOwner.proceed === true && savedLiveOwner.destroyDialog === true && savedReopened.destroyDialog === false && savedClosed.destroyDialog === false},
        {name: "保存异常无论面板是否存活都记录错误且仅存活时写界面", pass: errLive.proceed === true && errLive.applyUi === true && errLive.logError === true && errClosed.proceed === true && errClosed.applyUi === false && errClosed.logError === true},
        {name: "保存收尾始终复位内部标记且仅存活时复位按钮，未知阶段一律拒绝", pass: finLive.proceed === true && finLive.applyUi === true && finLive.resetSaving === true && finLive.resetButton === true && finClosed.proceed === true && finClosed.applyUi === false && finClosed.resetSaving === true && finClosed.resetButton === false && off(unknownLive) && off(unknownClosed)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 标准设置行:左侧标题+说明,右侧控件 */
export function settingsRow(title: string, description: string | undefined, control: HTMLElement): HTMLElement {
    const row = document.createElement("div");
    row.className = "syfe-set__row";
    row.dataset.tags = `${title} ${description || ""}`.toLowerCase();

    const text = document.createElement("div");
    text.className = "syfe-set__rowtext";
    const t = document.createElement("div");
    t.className = "syfe-set__rowtitle";
    t.textContent = title;
    text.appendChild(t);
    if (description) {
        const d = document.createElement("div");
        d.className = "syfe-set__rowdesc";
        d.textContent = description;
        text.appendChild(d);
    }
    row.appendChild(text);

    if (control) {
        const ctrl = document.createElement("div");
        ctrl.className = "syfe-set__rowctrl";
        ctrl.appendChild(control);
        row.appendChild(ctrl);
    }
    return row;
}

function h(tag: string, className?: string, text?: string): HTMLElement {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
}

interface MovedNode {
    el: HTMLElement;
    parent: Node;
    next: Node | null;
}

export function createSettingsPanel(options: SettingsPanelOptions): SettingsPanel {
    const pages: DialogPage[] = [];

    const cacheHost = h("div", "syfe-set__cache");
    cacheHost.style.display = "none";
    document.body.appendChild(cacheHost);

    let navEl: HTMLElement | undefined;
    let pageShell: HTMLElement | undefined;
    let resultEl: HTMLElement | undefined;
    let mainEl: HTMLElement | undefined;
    let detailBar: HTMLElement | undefined;
    let detailLabel: HTMLElement | undefined;
    let built = false;
    let currentId = "";
    const visitedPages = new Set<string>();
    /** 被用户折叠的父分类；面板关闭后仍保留，重新打开时恢复同一棵树状态 */
    const collapsedParents = new Set<string>();
    /** 父分类 id → 展开/折叠函数；打开指定子页时用来自动展开祖先 */
    const parentExpanders = new Map<string, (expanded: boolean) => void>();
    let dialog: Dialog | undefined;
    let hostEl: HTMLElement | undefined;
    let tabModel: any;
    const moved: MovedNode[] = [];
    let saving = false;
    let saveBtnEl: HTMLButtonElement | undefined;
    /** 面板当前确实挂在有效的 Dialog 或页签宿主内；关闭后 mainEl 会被搬进隐藏缓存壳。 */
    const panelAttached = (): boolean => {
        if (!mainEl) return false;
        if (hostEl) return hostEl.isConnected && hostEl.contains(mainEl);
        return !!dialog && dialog.element?.isConnected === true && dialog.element.contains(mainEl);
    };
    const syncSaveButton = (): void => {
        if (saveBtnEl) saveBtnEl.disabled = saving;
    };

    // 窄屏(手机)判定:与 CSS 的 640px 断点保持一致
    const narrow = (): boolean => window.matchMedia("(max-width: 640px)").matches;
    const setDetail = (on: boolean): void => {
        mainEl?.classList.toggle("syfe-set--detail", on && narrow());
    };

    /** 返回上一级：先清空搜索/退出搜索结果，再让窄屏钻取回到分类树。
     *  Escape 与鼠标返回键（button=3）共用，行为对标 Hearth 设置分类导航。 */
    const leaveUpper = (): boolean => {
        if (!mainEl) return false;
        if (searchInput && searchInput.value) {
            searchInput.value = "";
            restoreMoved();
            if (resultEl) { resultEl.style.display = "none"; resultEl.innerHTML = ""; }
            if (pageShell) pageShell.style.display = "";
            setDetail(false);
            if (currentId) select(currentId);
            return true;
        }
        if (mainEl.classList.contains("syfe-set--detail")) {
            restoreMoved();
            if (resultEl) { resultEl.style.display = "none"; resultEl.innerHTML = ""; }
            if (pageShell) pageShell.style.display = "";
            setDetail(false);
            return true;
        }
        return false;
    };

    const restoreMoved = (): void => {
        for (let i = moved.length - 1; i >= 0; i--) {
            const m = moved[i];
            m.parent.insertBefore(m.el, m.next);
        }
        moved.length = 0;
    };

    /** 打开某个子页时，把它所有折叠的祖先分类展开，避免当前页在树里“消失” */
    const revealPage = (id: string): void => {
        let parentId = pages.find(p => p.id === id)?.parent;
        const seen = new Set<string>();
        while (parentId && !seen.has(parentId)) {
            seen.add(parentId);
            parentExpanders.get(parentId)?.(true);
            parentId = pages.find(p => p.id === parentId)?.parent;
        }
    };

    const select = (id: string, keepSearch = false, enterDetail = false): void => {
        const page = pages.find(p => p.id === id);
        if (!page || !pageShell || !navEl) return;
        currentId = id;
        visitedPages.add(id);
        revealPage(id);
        if (!keepSearch) restoreMoved();
        if (resultEl) {
            resultEl.style.display = "none";
            resultEl.innerHTML = "";
        }
        pageShell.style.display = "";
        pageShell.innerHTML = "";
        pageShell.appendChild(page.build());
        pageShell.scrollTop = 0;
        if (page.onShow) {
            try {
                void Promise.resolve(page.onShow()).catch((e) => {
                    console.warn(`[siyuan-virtual-tree] 设置页 ${id} 刷新失败:`, e);
                });
            } catch (e) {
                console.warn(`[siyuan-virtual-tree] 设置页 ${id} 刷新失败:`, e);
            }
        }
        // 树高亮
        navEl.querySelectorAll(".syfe-set__navitem").forEach(n => n.classList.remove("syfe-set__navitem--active"));
        const active = navEl.querySelector(`.syfe-set__navitem[data-page="${CSS.escape(id)}"]`);
        if (active) active.classList.add("syfe-set__navitem--active");
        // 窄屏钻取:用户点分类才进入内容页;打开面板时先停在分类列表
        if (detailLabel) detailLabel.textContent = page.label;
        setDetail(enterDetail);
    };

    /** 搜索:把所有页里 data-tags 命中的块/行移到结果区(带来源页标注) */
    const runSearch = (raw: string): void => {
        const shell = pageShell;
        const results = resultEl;
        if (!shell || !results) return;
        restoreMoved();
        results.innerHTML = "";
        const q = raw.trim().toLowerCase();
        if (!q) {
            results.style.display = "none";
            shell.style.display = "";
            setDetail(false);
            select(currentId);
            return;
        }
        shell.style.display = "none";
        setDetail(true);   // 搜索时窄屏隐藏分类树,结果占满全宽
        let hits = 0;
        for (const page of pages) {
            const el = page.build();
            const parentLabel = page.parent ? (pages.find(p => p.id === page.parent)?.label || "") + " · " : "";
            const source = `${parentLabel}${page.label}`;
            el.querySelectorAll<HTMLElement>("[data-tags]").forEach(row => {
                const tags = row.dataset.tags || "";
                if (tags.indexOf(q) < 0) return;
                hits++;
                // 编辑器行精确到子分组(行挂在共享的组 DOM 里,closest 可取到组名)
                let src = source;
                if (row.classList.contains("syfe-es__row")) {
                    const g = row.closest(".syfe-es__group") as HTMLElement | null;
                    if (g?.dataset.group) src = `${source} · ${g.dataset.group}`;
                }
                const section = h("div", "syfe-set__hit");
                section.appendChild(h("div", "syfe-set__hitsrc", src));
                section.appendChild(row);
                results.appendChild(section);
                moved.push({el: row, parent: el, next: row.nextSibling});
            });
        }
        if (!hits) results.appendChild(h("div", "syfe-set__empty", "没有匹配的设置项"));
        results.style.display = "";
    };

    const buildTree = (): HTMLElement => {
        navEl = h("div", "syfe-set__nav");
        navEl.setAttribute("role", "tree");
        const tops = pages.filter(p => !p.parent);
        for (const page of tops) {
            const children = pages.filter(c => c.parent === page.id);
            const group = h("div", "syfe-set__navgroup");
            const item = treeItem(page, false, children.length > 0);
            group.appendChild(item);

            if (children.length > 0) {
                const childWrap = h("div", "syfe-set__navchildren");
                childWrap.dataset.parent = page.id;
                childWrap.setAttribute("role", "group");
                for (const child of children) {
                    childWrap.appendChild(treeItem(child, true, false));
                }
                group.appendChild(childWrap);

                const caret = item.querySelector(".syfe-set__caret") as HTMLButtonElement | null;
                const apply = (expanded: boolean): void => {
                    childWrap.hidden = !expanded;
                    item.classList.toggle("syfe-set__navitem--collapsed", !expanded);
                    item.setAttribute("aria-expanded", expanded ? "true" : "false");
                    caret?.classList.toggle("syfe-set__caret--expanded", expanded);
                    caret?.setAttribute("aria-expanded", expanded ? "true" : "false");
                    if (expanded) collapsedParents.delete(page.id);
                    else collapsedParents.add(page.id);
                };
                parentExpanders.set(page.id, apply);
                caret?.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    apply(childWrap.hidden);
                });
                apply(!collapsedParents.has(page.id));
            }
            navEl.appendChild(group);
        }
        return navEl;
    };

    const treeItem = (page: DialogPage, child: boolean, hasChildren: boolean): HTMLElement => {
        const item = h("div", `syfe-set__navitem${child ? " syfe-set__navitem--child" : ""}`);
        item.dataset.page = page.id;
        item.setAttribute("role", "treeitem");
        if (child) item.setAttribute("aria-level", "2");
        item.title = page.label;

        // 父节点前的折叠箭头；叶子也保留同宽占位，保证同级标签对齐
        if (!child) {
            const caret = document.createElement("button");
            caret.type = "button";
            caret.className = "syfe-set__caret";
            if (hasChildren) {
                caret.title = `折叠/展开「${page.label}」`;
                caret.setAttribute("aria-label", `折叠或展开「${page.label}」`);
            } else {
                caret.classList.add("syfe-set__caret--placeholder");
                caret.tabIndex = -1;
                caret.setAttribute("aria-hidden", "true");
            }
            item.appendChild(caret);
        }

        const label = h("span", "syfe-set__navlabel", page.label);
        item.appendChild(label);
        item.addEventListener("click", () => {
            if (searchInput) searchInput.value = "";
            select(page.id, false, true);
        });
        return item;
    };

    let searchInput: HTMLInputElement | undefined;

    const buildMain = (): HTMLElement => {
        mainEl = h("div", "syfe-set");

        // 顶部搜索栏(横跨全宽,VS Code 式):跨页面搜索设置项
        const topbar = h("div", "syfe-set__topbar");
        searchInput = document.createElement("input");
        searchInput.className = "b3-text-field syfe-set__search";
        searchInput.type = "text";
        searchInput.placeholder = "搜索设置(名称、说明或键名)…";
        searchInput.addEventListener("input", () => runSearch(searchInput?.value || ""));
        topbar.appendChild(searchInput);
        mainEl.appendChild(topbar);

        const mainRow = h("div", "syfe-set__mainrow");
        mainRow.appendChild(buildTree());

        const right = h("div", "syfe-set__right");
        // 窄屏钻取的返回条:桌面隐藏,手机进入内容页后显示「‹ 返回 + 页名」
        detailBar = h("div", "syfe-set__detailbar");
        const backBtn = h("button", "syfe-set__back", "‹ 返回");
        backBtn.addEventListener("click", () => {
            leaveUpper();
        });
        detailBar.appendChild(backBtn);
        detailLabel = h("span", "syfe-set__detaillabel");
        detailBar.appendChild(detailLabel);
        right.appendChild(detailBar);
        pageShell = h("div", "syfe-set__pages");
        right.appendChild(pageShell);
        resultEl = h("div", "syfe-set__results");
        resultEl.style.display = "none";
        right.appendChild(resultEl);
        mainRow.appendChild(right);
        mainEl.appendChild(mainRow);

        // 底部按钮区
        const footer = h("div", "syfe-set__footer");
        const spacer = h("div", "fn__flex-1");
        footer.appendChild(spacer);
        if (options.onOpenTab) {
            const tabBtn = document.createElement("button");
            tabBtn.className = "b3-button b3-button--outline";
            tabBtn.textContent = "在页签打开";
            tabBtn.addEventListener("click", () => options.onOpenTab?.());
            footer.appendChild(tabBtn);
        }
        if (options.onOpenWindow) {
            const winBtn = document.createElement("button");
            winBtn.className = "b3-button b3-button--outline";
            winBtn.textContent = "在窗口打开";
            winBtn.addEventListener("click", () => options.onOpenWindow?.());
            footer.appendChild(winBtn);
        }
        const cancelBtn = document.createElement("button");
        cancelBtn.className = "b3-button b3-button--cancel";
        cancelBtn.textContent = "取消";
        cancelBtn.addEventListener("click", () => dialog?.destroy());
        footer.appendChild(cancelBtn);
        const saveBtn = document.createElement("button");
        saveBtn.className = "b3-button b3-button--text";
        saveBtn.textContent = "保存";
        saveBtnEl = saveBtn;
        saveBtn.disabled = saving;
        saveBtn.addEventListener("click", async () => {
            const ownerDialog = dialog;
            const ownerCurrent = (): boolean => !hostEl && !!ownerDialog && dialog === ownerDialog && ownerDialog.element?.isConnected === true && !!mainEl && ownerDialog.element.contains(mainEl);
            const startPlan = settingsPanelSaveLifecyclePlan(panelAttached(), ownerCurrent(), "start");
            if (saving || !startPlan.proceed) return;
            saving = true;
            saveBtn.disabled = true;
            // 点击保存瞬间固定本轮要落盘的页面：保存途中关闭弹窗会清空 visitedPages，
            // 不能让已开始的保存漏掉后续页面，也不能把重开后新访问的页混进这一轮。
            const targets = pages.filter(p => p.save && visitedPages.has(p.id));
            try {
                // 页面自己带独立存储(如浏览器 settings.json、OnlyOffice json)时,
                // 先落盘这些页,再保存主配置;任一页校验失败则保持面板打开。
                for (const page of targets) {
                    const savePage = page.save;
                    if (!savePage) continue;
                    const ok = await savePage.call(page);
                    const afterPlan = settingsPanelSaveLifecyclePlan(panelAttached(), ownerCurrent(), "after-page");
                    if (!afterPlan.proceed) return;
                    if (ok === false) {
                        const stopPlan = settingsPanelSaveLifecyclePlan(panelAttached(), ownerCurrent(), "validation-fail");
                        if (!stopPlan.proceed) return;
                    }
                }
                await options.onSave?.();
                const savedPlan = settingsPanelSaveLifecyclePlan(panelAttached(), ownerCurrent(), "saved");
                if (savedPlan.destroyDialog && ownerDialog) ownerDialog.destroy();
            } catch (err) {
                const errPlan = settingsPanelSaveLifecyclePlan(panelAttached(), ownerCurrent(), "error");
                if (errPlan.logError) console.error("[siyuan-virtual-tree] 保存设置失败:", err);
            } finally {
                const finPlan = settingsPanelSaveLifecyclePlan(panelAttached(), ownerCurrent(), "finally");
                if (finPlan.resetSaving) saving = false;
                if (finPlan.resetButton && saveBtnEl) saveBtnEl.disabled = false;
            }
        });
        footer.appendChild(saveBtn);
        mainEl.appendChild(footer);
        // 焦点在面板内时：Escape 返回上一级（不关闭整个设置框）；鼠标返回键同理
        mainEl.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            if (leaveUpper()) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
        mainEl.addEventListener("mousedown", (e: MouseEvent) => {
            if (e.button !== 3) return;
            if (leaveUpper()) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
        return mainEl;
    };

    /** 建一个新 Dialog;销毁时只搬回仍挂在自己身上的 mainEl */
    const createDialog = (): Dialog => {
        let self: Dialog | undefined;
        self = new Dialog({
            title: options.title || "设置",
            content: `<div class="syfe-set__mount"></div>`,
            // 窄屏必须全屏:固定 900px 在手机上会超出视口造成横向溢出与裁切
            width: narrow() ? "100vw" : (options.width || "900px"),
            height: narrow() ? "100%" : (options.height || "660px"),
            destroyCallback: () => {
                closeEditorFontPanel();
                if (dialog === self) dialog = undefined;
                // 关闭即结束本轮编辑：下次打开重新记录访问过的页，
                // 避免取消后残留的表单值被另一次保存顺手写盘。
                visitedPages.clear();
                // 重复 open 留下的空壳销毁时,mainEl 已经搬到复用中的 Dialog;
                // 这里若无条件搬回缓存,会把正在显示的内容一起抽走
                if (mainEl && self?.element.contains(mainEl)) cacheHost.appendChild(mainEl);
            },
        });
        // 弹窗内没有任何输入框获得焦点时，Escape 同样要回到上一级（分类树）
        self.element.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            if (leaveUpper()) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
        self.element.addEventListener("mousedown", (e: MouseEvent) => {
            if (e.button !== 3) return;
            if (leaveUpper()) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
        return self;
    };

    const ensureReady = (): void => {
        if (!built) {
            built = true;
            // 首次:预装配全部页(控件/监听/异步填充只发生一次;页定义内部自缓存,
            // 预装配只触发构建、不挂树)
            pages.forEach(p => p.build());
        }
        const first = pages.find(p => !p.parent);
        if (first && !currentId) currentId = first.id;
        if (!mainEl) buildMain();
        if (mainEl && searchInput) searchInput.value = "";
    };

    const mountTo = (host: HTMLElement): void => {
        ensureReady();
        if (!mainEl) return;
        if (dialog) {
            const old = dialog;
            dialog = undefined;
            old.destroy();
        }
        hostEl = host;
        host.appendChild(mainEl);
        syncSaveButton();
        options.onOpen?.();
        select(currentId);
    };

    const detach = (): void => {
        closeEditorFontPanel();
        if (mainEl && hostEl && hostEl.contains(mainEl)) cacheHost.appendChild(mainEl);
        hostEl = undefined;
    };

    const open = (): void => {
        // 已经挂在页签里时，设置菜单只需要聚焦对应页签，不再叠一个 Dialog
        if (hostEl) {
            try {
                (tabModel?.headElement || tabModel?.tab?.headElement || tabModel?.parent?.headElement)?.click();
            } catch {
                // ignore
            }
            return;
        }
        ensureReady();
        if (!mainEl) return;

        // 同一面板只允许一个 Dialog。旧实现每次 open 都 new 一个,而 mainEl 是
        // 单例 DOM:第二次 open 会把它从旧 Dialog 搬走,留下一个空白「设置」框
        // 盖在界面上(移动端「更多」菜单重复触发时尤其明显)。
        // 按 mount 标记认领本面板的 Dialog 复用,多余空壳顺手销毁。
        const owned = (((window as any).siyuan?.dialogs || []) as Dialog[])
            .filter(d => d?.element?.querySelector?.(".syfe-set__mount"));
        for (const stale of owned.slice(1)) stale.destroy();
        const active = owned[0] || createDialog();
        const container = active.element.querySelector<HTMLElement>(".b3-dialog__container");
        if (container) {
            // 视口跨过 640px 断点后复用旧尺寸会错位,按当前宽度重设
            container.style.width = narrow() ? "100vw" : (options.width || "900px");
            container.style.height = narrow() ? "100%" : (options.height || "660px");
        }
        dialog = active;
        options.onOpen?.();
        const mount = active.element.querySelector(".syfe-set__mount");
        if (!mount) {
            // 内容还没挂上就别把空壳留给使用者
            active.destroy();
            dialog = undefined;
            return;
        }
        mount.appendChild(mainEl as Node);
        syncSaveButton();
        // 恢复搜索被移走的行后回到当前页
        select(currentId);
    };

    const openPage = (id: string): void => {
        ensureReady();
        if (pages.some(p => p.id === id)) currentId = id;
        open();
        // 面板已经挂在页签里时 open() 只负责聚焦页签,仍需主动切页;
        // 窄屏下打开指定页应直接进入内容页,避免停在分类树还要再点一次
        if (hostEl || narrow()) select(currentId, false, true);
    };

    return {
        addPage(page) {
            if (built) throw new Error("addPage 必须在首次 open 之前调用");
            pages.push(page);
        },
        open,
        openPage,
        close() {
            dialog?.destroy();
            dialog = undefined;
        },
        mountTo,
        detach,
        setTab(tab: any) {
            tabModel = tab;
        },
    };
}
