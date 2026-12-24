// 思源文档属性面板:模块入口(侧边 dock + 文档标题下插入 + 全局当前文档同步)。
//
// 插入位置经实机确认:.protyle-title 在 .protyle-top 内、.protyle-wysiwyg 外
// (titleInsideWysiwyg=false),所以插在它后面既贴近 Obsidian 属性面板的位置,
// 又不会被 protyle 序列化进文档正文。
import {DOC_PROPERTIES_DOCK_TYPE} from "../constants";
import {DOC_PROPERTIES_CHANGED_EVENT} from "./store";
import {createDocPropertiesPanel, DocPropertiesPanelHandle} from "./panel";

let g_plugin: any = null;
let g_currentDocId = "";
let g_currentTargetId = "";   // 面板目标:焦点块 id 或当前文档 id
let g_registered = false;
let g_scanTimer: number | undefined;
let g_focusTimer: number | undefined;
let g_selectionTimer: number | undefined;
const g_initialTimers: number[] = [];
const inlinePanels = new Map<HTMLElement, {host: HTMLElement; panel: DocPropertiesPanelHandle; docId: string}>();
let dockPanel: DocPropertiesPanelHandle | null = null;
let inlineResizeObserver: ResizeObserver | null = null;

export function getCurrentDocId(): string {
    return g_currentDocId;
}

/** 面板当前目标:光标所在块优先,无焦点块时回退当前文档。 */
export function getCurrentTargetId(): string {
    return g_currentTargetId || g_currentDocId;
}

function activeDocIdFromDOM(): string {
    const wnd = document.querySelector(".layout__wnd--active") || document;
    const el = (wnd.querySelector(".protyle-title[data-node-id]")
        || document.querySelector(".protyle-title[data-node-id]")) as HTMLElement | null;
    return el?.getAttribute("data-node-id") || "";
}

/** 光标所在的思源块 id。scope 给定时只认该 protyle 内的焦点(文档内面板用)。 */
function focusedBlockId(scope?: HTMLElement): string | null {
    const node = window.getSelection()?.anchorNode;
    if (!node) return null;
    const el = (node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement) as HTMLElement | null;
    const wys = el?.closest?.(".protyle-wysiwyg") as HTMLElement | null;
    if (!wys || (scope && !scope.contains(wys))) return null;
    return el?.closest?.("[data-node-id]")?.getAttribute("data-node-id") || null;
}

/** 与文档层级导航(子文档)对齐:标题有主题缩进时,属性面板同步同样的左右边距与最大宽度。 */
function syncInlineMargins(host: HTMLElement, title: HTMLElement): void {
    try {
        const cs = getComputedStyle(title);
        if (host.style.marginLeft !== cs.marginLeft) host.style.marginLeft = cs.marginLeft;
        if (host.style.marginRight !== cs.marginRight) host.style.marginRight = cs.marginRight;
        const w = Math.floor(title.getBoundingClientRect().width);
        if (w > 0) {
            const px = `${w}px`;
            if (host.style.width !== px) host.style.width = px;
            if (host.style.maxWidth !== px) host.style.maxWidth = px;
        }
    } catch {
        // 测量失败时保持默认布局
    }
}

/** 目标变化才广播,避免光标在块内移动时反复重建面板。 */
function updateTarget(): void {
    // 焦点在面板自己的输入框里时不改变目标,否则刷新会打断正在输入的值
    if ((document.activeElement as HTMLElement | null)?.closest?.(".syfe-dp")) return;
    const next = focusedBlockId() || activeDocIdFromDOM() || g_currentDocId;
    if (!next || next === g_currentTargetId) return;
    g_currentTargetId = next;
    window.dispatchEvent(new CustomEvent(DOC_PROPERTIES_CHANGED_EVENT, {detail: {targetChanged: true}}));
}

export function setCurrentDocId(id: string): void {
    if (!id || id === g_currentDocId) return;
    g_currentDocId = id;
    g_currentTargetId = focusedBlockId() || id;
    window.dispatchEvent(new CustomEvent(DOC_PROPERTIES_CHANGED_EVENT, {detail: {docChanged: true}}));
}

function scheduleScan(): void {
    window.clearTimeout(g_scanTimer);
    g_scanTimer = window.setTimeout(scanInline, 120);
}

function forgetInlineHost(host: HTMLElement): void {
    const title = host.previousElementSibling;
    if (title) inlineResizeObserver?.unobserve(title);
    host.remove();
}

function clearInline(): void {
    for (const rec of inlinePanels.values()) {
        rec.panel.dispose();
        forgetInlineHost(rec.host);
    }
    inlinePanels.clear();
}

function scanInline(): void {
    if (!g_plugin) return;
    if (g_plugin.config?.docPropertiesShowInDoc !== true) {
        clearInline();
        return;
    }
    const seen = new Set<HTMLElement>();
    document.querySelectorAll<HTMLElement>(".protyle").forEach(protyleEl => {
        const title = protyleEl.querySelector<HTMLElement>(".protyle-title[data-node-id]");
        const docId = title?.getAttribute("data-node-id") || "";
        if (!title || !docId) return;
        seen.add(protyleEl);
        inlineResizeObserver?.observe(protyleEl);
        inlineResizeObserver?.observe(title);
        const old = inlinePanels.get(protyleEl);
        if (old && old.docId === docId && old.host.isConnected
            && old.host.previousElementSibling === title) {
            syncInlineMargins(old.host, title);
            return;
        }
        if (old) {
            old.panel.dispose();
            forgetInlineHost(old.host);
            inlinePanels.delete(protyleEl);
        }
        const host = document.createElement("div");
        host.className = "syfe-dp-inline";
        title.insertAdjacentElement("afterend", host);
        syncInlineMargins(host, title);
        const panel = createDocPropertiesPanel({
            plugin: g_plugin, host, variant: "inline",
            // 页面名下方固定展示「页面属性」(文档级);焦点块属性仍走侧边「文档属性」dock
            getDocId: () => docId,
            getLabel: () => "页面属性",
        });
        inlinePanels.set(protyleEl, {host, panel, docId});
    });
    for (const [protyleEl, rec] of inlinePanels) {
        if (seen.has(protyleEl)) continue;
        rec.panel.dispose();
        forgetInlineHost(rec.host);
        inlinePanels.delete(protyleEl);
    }
}

const onProtyleEvent = (e: any) => {
    const id = e?.detail?.protyle?.block?.rootID || activeDocIdFromDOM();
    if (id) setCurrentDocId(id);
    scheduleScan();
};

// 点击分屏/页签时补一次当前文档(switch-protyle 不一定覆盖所有切换路径)
const onFocusClick = () => {
    window.clearTimeout(g_focusTimer);
    g_focusTimer = window.setTimeout(() => {
        const id = activeDocIdFromDOM();
        if (id) setCurrentDocId(id);
        updateTarget();
        scheduleScan();
    }, 200);
};

// 光标在块之间移动时切换面板目标;同时补扫一次 —— 思源重渲染 protyle 会把
// 插在标题区的面板一起冲掉,已有且位置正确的面板不会重建,只补回丢失的。
const onSelectionChange = () => {
    window.clearTimeout(g_selectionTimer);
    g_selectionTimer = window.setTimeout(() => {
        updateTarget();
        scheduleScan();
    }, 120);
};

const onWindowResize = () => {
    scheduleScan();
};

export function initDocProperties(plugin: any): void {
    if (g_registered) return;
    g_registered = true;
    g_plugin = plugin;
    g_currentDocId = activeDocIdFromDOM();
    g_currentTargetId = g_currentDocId;
    plugin.eventBus.on("loaded-protyle-static", onProtyleEvent);
    plugin.eventBus.on("loaded-protyle-dynamic", onProtyleEvent);
    plugin.eventBus.on("switch-protyle", onProtyleEvent);
    document.addEventListener("click", onFocusClick, true);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("resize", onWindowResize);
    if (typeof ResizeObserver !== "undefined") {
        inlineResizeObserver = new ResizeObserver(() => scheduleScan());
    }
    // 布局恢复的文档晚于 onload:600ms / 2000ms 双补扫(同 code-render 的惯例)
    g_initialTimers.push(window.setTimeout(() => {
        setCurrentDocId(activeDocIdFromDOM());
        scanInline();
    }, 600));
    g_initialTimers.push(window.setTimeout(() => {
        setCurrentDocId(activeDocIdFromDOM());
        scanInline();
    }, 2000));
    scanInline();
}

/** 设置保存后调用:显隐重扫 + 通知所有面板按新 schema 重绘。 */
export function notifyDocPropertiesConfigChanged(plugin?: any): void {
    if (plugin) g_plugin = plugin;
    scanInline();
    window.dispatchEvent(new CustomEvent(DOC_PROPERTIES_CHANGED_EVENT, {detail: {configChanged: true}}));
}

export function destroyDocProperties(): void {
    if (!g_registered) return;
    g_registered = false;
    if (g_plugin?.eventBus?.off) {
        g_plugin.eventBus.off("loaded-protyle-static", onProtyleEvent);
        g_plugin.eventBus.off("loaded-protyle-dynamic", onProtyleEvent);
        g_plugin.eventBus.off("switch-protyle", onProtyleEvent);
    }
    document.removeEventListener("click", onFocusClick, true);
    document.removeEventListener("selectionchange", onSelectionChange);
    window.removeEventListener("resize", onWindowResize);
    inlineResizeObserver?.disconnect();
    inlineResizeObserver = null;
    clearInline();
    dockPanel = null;   // dock 实例自己会在 destroy 里 dispose
    for (const t of g_initialTimers) window.clearTimeout(t);
    g_initialTimers.length = 0;
    window.clearTimeout(g_scanTimer);
    window.clearTimeout(g_focusTimer);
    window.clearTimeout(g_selectionTimer);
    g_currentTargetId = "";
    g_plugin = null;
}

export function createDocPropertiesDockConfig(plugin: any) {
    return {
        type: DOC_PROPERTIES_DOCK_TYPE,
        config: {
            position: "RightBottom" as const,
            size: {width: 320, height: 0},
            icon: "iconInfo",
            title: "文档属性",
            hotkey: "",
            show: false,
            index: 3,
        },
        data: {},
        init(this: any) {
            this.element.classList.add("syfe-dp-dock", "fn__flex-column");
            this.element.innerHTML = "";
            const host = document.createElement("div");
            host.className = "syfe-dp-dock__body fn__flex-1";
            this.element.appendChild(host);
            dockPanel = createDocPropertiesPanel({
                plugin, host,
                getDocId: () => getCurrentTargetId(),
                getLabel: () => getCurrentTargetId() === g_currentDocId ? "文档属性" : "块属性",
            });
            this._dpPanel = dockPanel;
        },
        destroy(this: any) {
            this._dpPanel?.dispose();
            if (dockPanel === this._dpPanel) dockPanel = null;
            this._dpPanel = undefined;
        },
    };
}
