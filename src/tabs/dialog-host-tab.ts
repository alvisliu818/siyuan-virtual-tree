// 通用「浮层 → 页签 / 独立窗口」宿主。
//
// 插件里有大量 Dialog 形态的浮层（约 70 个）：它们打开后会盖住整个界面，
// 想一边看文档一边操作就得反复开关。这里给一个统一机制：
//
// - 页签：把已经打开的 Dialog 的根节点（.b3-dialog）整体搬进一个自定义页签，
//   事件的绑定都还在原 DOM 上，所以浮层内部逻辑完全不用改；
// - 窗口：需要浮层能被「重新构造」。做法是给浮层登记一个 factory（打开函数），
//   在分离窗口里由同 id 的 factory 重新创建一次，再搬进该窗口的页签。
//
// 之所以能直接搬 DOM：思源当前版本的 Dialog 在构造时就已挂到 body 上（不需要
// 显式 open()），所以拿到的 element 一定是活的节点。
import {openTab, openWindow} from "siyuan";
import {isDetachedSiYuanWindow} from "../utils/window-role";

export const DIALOG_HOST_TAB_TYPE = "dialogHost";

type DialogFactory = (plugin: any) => any;
type DialogRestorer = (plugin: any, restoreData: any) => any;

interface PendingDialog {
    dialog: any;
    title: string;
}

/** 同窗口内待挂载的浮层（页签 init 时消费，用后即删）。 */
const pending = new Map<string, PendingDialog>();
/** 可在新窗口重建的浮层工厂。 */
const factories = new Map<string, DialogFactory>();
/** 可跨重启自动恢复的页签浮层（自己保存状态并重建 Dialog）。 */
const restorers = new Map<string, DialogRestorer>();
let seq = 0;

export function registerDialogFactory(id: string, factory: DialogFactory): void {
    factories.set(id, factory);
}

export function registerDialogRestorer(id: string, restorer: DialogRestorer): void {
    restorers.set(id, restorer);
}

function dialogElement(dialog: any): HTMLElement | null {
    const el = dialog?.element;
    return el instanceof HTMLElement ? el : null;
}

function dropMask(dialog: any): void {
    try {
        (dialog?.maskElement as HTMLElement | undefined)?.remove?.();
    } catch {
        // ignore
    }
}

/** 把浮层根节点搬进 host，并去掉遮罩与内联定位。 */
export function mountDialogInto(host: HTMLElement, dialog: any): boolean {
    const el = dialogElement(dialog);
    if (!el) return false;
    el.classList.add("syfe-dh__dialog");
    // 思源这一版的 Dialog 结构是：
    // .b3-dialog(.b3-dialog--open) > .b3-dialog > .b3-dialog__scrim > .b3-dialog__container
    // 其中内层 .b3-dialog 与 scrim 都是 position: fixed 铺满视口，必须逐层改成随页签走。
    const patch = (node: HTMLElement | null, styles: Partial<CSSStyleDeclaration>) => {
        if (!node) return;
        Object.assign(node.style, styles);
    };
    patch(el, {
        position: "static",
        display: "flex",
        width: "100%",
        height: "100%",
        background: "transparent",
        zIndex: "auto",
        padding: "0",
        margin: "0",
    });
    const inner = el.querySelector(".b3-dialog") as HTMLElement | null;
    patch(inner, {
        position: "static",
        display: "flex",
        width: "100%",
        height: "100%",
        maxWidth: "none",
        maxHeight: "none",
        background: "transparent",
        zIndex: "auto",
        padding: "0",
        margin: "0",
    });
    const scrim = el.querySelector(".b3-dialog__scrim") as HTMLElement | null;
    patch(scrim, {
        position: "static",
        display: "flex",
        width: "100%",
        height: "100%",
        alignItems: "stretch",
        justifyContent: "stretch",
        background: "transparent",
    });
    const container = el.querySelector(".b3-dialog__container") as HTMLElement | null;
    patch(container, {
        width: "100%",
        maxWidth: "none",
        height: "100%",
        maxHeight: "none",
        margin: "0",
        borderRadius: "0",
        boxShadow: "none",
        left: "auto",
        top: "auto",
    });
    const body = el.querySelector(".b3-dialog__body") as HTMLElement | null;
    patch(body, {height: "100%", maxHeight: "none"});
    const content = el.querySelector(".b3-dialog__content") as HTMLElement | null;
    patch(content, {height: "100%", maxHeight: "none"});
    // 拖拽缩放把手只在浮层里有意义，页签里隐藏
    el.querySelectorAll(".resize__move, .resize__rd, .resize__ld, .resize__lt, .resize__rt, .resize__r, .resize__d, .resize__t, .resize__l, .resize__b, .resize__lb").forEach((node) => {
        (node as HTMLElement).style.display = "none";
    });
    dropMask(dialog);
    host.appendChild(el);
    return true;
}

function focusTab(tab: any): void {
    try {
        (tab?.headElement || tab?.tab?.headElement)?.click?.();
    } catch {
        // ignore
    }
}

function watchDetached(el: HTMLElement | null, tab: any): void {
    if (!el) return;
    const observer = new MutationObserver(() => {
        if (el.isConnected) return;
        observer.disconnect();
        closeSourceTab(tab);
    });
    observer.observe(document.body, {childList: true, subtree: true});
}

function showHint(host: HTMLElement, text: string): void {
    host.innerHTML = `<div class="syfe-dh__hint">${text}</div>`;
}

function closeSourceTab(tab: any): void {
    const model = tab?.tab || tab;
    try {
        (model?.parent || model)?.removeTab?.(model.id);
    } catch {
        // ignore
    }
}

/** 把浮层搬进（或新建）一个页签。 */
export async function adoptDialogToTab(
    plugin: any,
    dialog: any,
    title: string,
    restore?: {id: string; data?: any},
): Promise<any> {
    const key = `dh${Date.now().toString(36)}${seq++}`;
    pending.set(key, {dialog, title});
    try {
        const tab = await openTab({
            app: plugin.app,
            custom: {
                id: plugin.name + DIALOG_HOST_TAB_TYPE,
                icon: "iconLayoutRight",
                title: title || "浮层",
                data: {
                    hostKey: key,
                    title: title || "浮层",
                    ...(restore?.id ? {restoreId: restore.id, restoreData: restore.data ?? {}} : {}),
                },
            },
            keepCursor: true,
        } as any);
        focusTab(tab);
        return tab;
    } catch (e) {
        pending.delete(key);
        throw e;
    }
}

/** 让一个页签在重启后由 restorer 重建内容（不是所有浮层都支持）。 */
export function registerTabRestorer(id: string, restorer: DialogRestorer): void {
    restorers.set(id, restorer);
}

/** 在思源分离窗口里打开（需要事先 registerDialogFactory 登记同 id 的打开函数）。 */
export async function adoptDialogToWindow(plugin: any, dialog: any, factoryId: string, title: string): Promise<void> {
    if (!factories.has(factoryId)) {
        throw new Error(`浮层「${title}」没有登记窗口重建函数`);
    }
    const tab = await openTab({
        app: plugin.app,
        custom: {
            id: plugin.name + DIALOG_HOST_TAB_TYPE,
            icon: "iconLayoutRight",
            title: title || "浮层",
            data: {factoryId, detached: true},
        },
        keepCursor: true,
    } as any);
    // 源浮层先收掉，免得留在原窗口遮罩后
    try {
        dialog?.destroy?.();
    } catch {
        // ignore
    }
    try {
        openWindow({tab, width: 920, height: 720});
    } finally {
        closeSourceTab(tab);
    }
}

function appendWindowButton(actions: HTMLElement, plugin: any, dialog: any, factoryId: string, title: string): void {
    if (actions.querySelector("[data-syfe-host-action='window']")) return;
    const winBtn = document.createElement("button");
    winBtn.className = "b3-button b3-button--text syfe-dh__btn";
    winBtn.dataset.syfeHostAction = "window";
    winBtn.textContent = "窗口";
    winBtn.title = "在思源分离窗口里打开这个浮层";
    winBtn.addEventListener("click", () => {
        void adoptDialogToWindow(plugin, dialog, factoryId, title).catch((e) => {
            console.warn("[syfe-dh] 转窗口失败", e);
        });
    });
    actions.appendChild(winBtn);
}

/** 给浮层标题栏插入「页签 / 窗口」两个入口。 */
export function decorateDialogHost(
    plugin: any,
    dialog: any,
    options: {title: string; factoryId?: string},
): void {
    const header = dialog?.element?.querySelector?.(".b3-dialog__header") as HTMLElement | null;
    if (!header) return;
    header.classList.add("syfe-dh__header");
    let actions = header.querySelector(".syfe-dh__actions") as HTMLElement | null;
    if (!actions) {
        actions = document.createElement("div");
        actions.className = "syfe-dh__actions";

        const tabBtn = document.createElement("button");
        tabBtn.className = "b3-button b3-button--text syfe-dh__btn";
        tabBtn.dataset.syfeHostAction = "tab";
        tabBtn.textContent = "页签";
        tabBtn.title = "把这个浮层停靠成页签，方便和文档并排操作";
        tabBtn.addEventListener("click", () => {
            void adoptDialogToTab(plugin, dialog, options.title)
                .then(() => {
                    tabBtn.remove();
                })
                .catch((e) => {
                    console.warn("[syfe-dh] 转页签失败", e);
                });
        });
        actions.appendChild(tabBtn);

        const close = header.querySelector(".b3-dialog__close");
        header.insertBefore(actions, close || null);
    }

    // 自动装饰器可能先只补了「页签」；这里按 factoryId 幂等补「窗口」，
    // 避免调用顺序不同导致标题栏永久少一个入口。
    if (options.factoryId && factories.has(options.factoryId)) {
        appendWindowButton(actions, plugin, dialog, options.factoryId, options.title);
    }
}

/** 统一登记并装饰一个插件浮层：标题栏同时具备「页签 / 窗口」，并记住窗口重建元数据。 */
export function attachDialogHost<T>(plugin: any, dialog: T, factoryId: string, title: string): T {
    markDialogHost(dialog, factoryId, title);
    decorateDialogHost(plugin || (typeof window !== "undefined" ? (window as any)?.syfePlugin : null), dialog, {title, factoryId});
    return dialog;
}

/** 取当前最上层的浮层（后插入的优先）。 */
export function topDialog(): HTMLElement | null {
    const list = Array.from(document.querySelectorAll(".b3-dialog")) as HTMLElement[];
    for (let i = list.length - 1; i >= 0; i--) {
        const el = list[i];
        if (el.querySelector(".b3-dialog__container")) return el;
    }
    return null;
}

/** 思源这版浮层标题是 header 里的第一个文本节点，没有 .b3-dialog__title 元素。 */
function dialogTitleOf(el: Element): string {
    const header = el.querySelector(".b3-dialog__header");
    if (!header) return "浮层";
    const first = header.firstChild;
    const raw = first && first.nodeType === 3 ? String(first.textContent || "") : String(header.textContent || "");
    const clean = raw.replace(/\s+/g, " ").trim();
    return clean || "浮层";
}

/**
 * 命令入口：把当前最上层浮层转成页签。
 * 浮层对象拿不到时，用一个只带 element 的壳对象凑合（不需要 destroy）。
 */
export async function promoteTopDialogToTab(plugin: any): Promise<boolean> {
    const el = topDialog();
    if (!el) return false;
    const title = dialogTitleOf(el);
    const dialog = (el as any).__syfeDialog || {element: el};
    await adoptDialogToTab(plugin, dialog, title);
    return true;
}

/** 命令入口：顶层浮层若登记过 factory，就在分离窗口里重开。 */
export function promoteTopDialogToWindow(plugin: any): boolean {
    const el = topDialog();
    if (!el) return false;
    const dialog = (el as any).__syfeDialog;
    const meta = dialog?.__syfeHost as {factoryId?: string; title?: string} | undefined;
    if (!meta?.factoryId) return false;
    void adoptDialogToWindow(plugin, dialog, meta.factoryId, meta.title || "浮层");
    return true;
}

/** 记下浮层与 host 的对应关系，便于命令入口反查。 */
export function markDialogHost(dialog: any, factoryId: string, title: string): void {
    if (!dialog) return;
    (dialog as any).__syfeHost = {factoryId, title};
    const el = dialogElement(dialog);
    if (el) (el as any).__syfeDialog = dialog;
}

/**
 * 自动给「本插件创建的浮层」加标题栏入口。
 *
 * 本仓库的浮层内容统一带 `syfe-` 前缀的类名（69 个 dialog 全部满足），
 * 用它和思源原生浮层区分，避免动到系统自己的对话框。
 */
export function installDialogHostDecorator(plugin: any): void {
    if (typeof MutationObserver === "undefined" || !document?.body) return;
    const scan = (root: Element) => {
        const list: Element[] = root.matches?.(".b3-dialog") ? [root] : [];
        root.querySelectorAll?.(".b3-dialog").forEach((el) => list.push(el));
        for (const el of list) {
            const node = el as HTMLElement;
            if (node.classList.contains("syfe-dh__dialog")) continue;
            if (node.querySelector(".syfe-dh__actions")) continue;
            if (!node.querySelector('[class*="syfe-"]')) continue;
            const title = dialogTitleOf(node);
            const dialog = (node as any).__syfeDialog;
            const factoryId = (dialog?.__syfeHost?.factoryId || "") as string;
            decorateDialogHost(plugin, dialog || {element: node}, {title, factoryId: factoryId || undefined});
        }
    };
    const observer = new MutationObserver((records) => {
        for (const record of records) {
            record.addedNodes.forEach((node) => {
                if (node.nodeType !== 1) return;
                scan(node as Element);
            });
        }
    });
    observer.observe(document.body, {childList: true});
    scan(document.body);
}

export function createDialogHostTabConfig() {
    return {
        type: DIALOG_HOST_TAB_TYPE,
        init(this: any) {
            this.element.classList.add("syfe-dh", "fn__flex-column");
            const host = document.createElement("div");
            host.className = "syfe-dh__host";
            this.element.appendChild(host);
            const data = this.data || {};
            const plugin = (window as any).syfePlugin;
            const detached = isDetachedSiYuanWindow();

            // 同窗口页签：直接把已存在的浮层搬进来
            if (data.hostKey) {
                const key = String(data.hostKey);
                const entry = pending.get(key);
                pending.delete(key);
                if (entry && mountDialogInto(host, entry.dialog)) {
                    watchDetached(host.firstElementChild as HTMLElement, this);
                    return;
                }
                // 重启恢复：持久化了状态的浮层（如文件夹页签）按 restoreId 重建
                const restoreId = String(data.restoreId || "");
                const restorer = restoreId ? restorers.get(restoreId) : undefined;
                if (restorer) {
                    const mountRestored = (created: any) => {
                        const createdEl = dialogElement(created);
                        if (!createdEl || !mountDialogInto(host, created || {element: createdEl})) {
                            showHint(host, "这个页签的内容恢复失败，请重新打开。");
                            return;
                        }
                        watchDetached(createdEl, this);
                    };
                    try {
                        const created = restorer(plugin, data.restoreData || {});
                        if (created && typeof created.then === "function") {
                            void created.then(mountRestored).catch((e: unknown) => {
                                showHint(host, `恢复失败：${e instanceof Error ? e.message : String(e)}`);
                            });
                        } else {
                            mountRestored(created);
                        }
                        return;
                    } catch (e) {
                        showHint(host, `恢复失败：${e instanceof Error ? e.message : String(e)}`);
                        return;
                    }
                }
                showHint(host, "这个浮层只在原窗口内有效，页签内容已失效，请重新打开。");
                return;
            }

            // 分离窗口：用 factory 重建
            if (data.factoryId) {
                if (!detached) {
                    // 主窗口里恢复出来的源页签，交给 index.ts 的 dropDetachedTabs 收掉
                    showHint(host, "正在新窗口打开…");
                    return;
                }
                const factory = factories.get(String(data.factoryId));
                if (!factory) {
                    showHint(host, "新窗口里没有登记这个浮层的重建函数。");
                    return;
                }
                const before = new Set(Array.from(document.querySelectorAll(".b3-dialog")));
                let created: any = null;
                try {
                    created = factory(plugin);
                } catch (e) {
                    showHint(host, `重建失败：${e instanceof Error ? e.message : String(e)}`);
                    return;
                }
                const createdEl = dialogElement(created)
                    || (Array.from(document.querySelectorAll(".b3-dialog")) as HTMLElement[]).find((el) => !before.has(el))
                    || null;
                const dialog = created || {element: createdEl};
                if (!createdEl || !mountDialogInto(host, dialog)) {
                    showHint(host, "重建后的浮层没找到，请重新打开。");
                    return;
                }
                watchDetached(createdEl, this);
                return;
            }

            showHint(host, "缺少浮层参数。");
        },
    };
}
