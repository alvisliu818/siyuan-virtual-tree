// 虚拟目录树（Abstract Folder 思源完整版）：属性驱动、多父级、树/列/Groups、
// 排序、搜索、拖拽、右键菜单、关系写回与物理目录迁移。
import {Dialog, Menu, openTab, showMessage} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {getCurrentDocId} from "../doc-properties/index";
import {openSiyuanLink, pickLinkTarget} from "../doc-properties/link";
import {exportMdContent} from "../api/file";
import {openTextDiffDialog} from "../diff/diff-dialog";
import {unicode2Emoji} from "../utils/siyuan-icon";
import {
    convertPhysicalToVirtual,
    convertVirtualToPhysical,
    createVirtualChild,
    createVirtualRoot,
    deleteVirtualNode,
    makeNodeRoot,
    parentPropertyKey,
    readVirtualFolderSettings,
    removeNodeFromParent,
    renameVirtualNode,
    saveVirtualFolderSettings,
    scanSiYuanVirtualFolderGraph,
    setNodeParents,
    sortOrderFor,
    buildVirtualFolderDiagnostics,
    resetVirtualFolderSettings,
    virtualFolderPaletteColor,
    sortVirtualIds,
    type VirtualFolderGraph,
    type VirtualFolderGroup,
    type VirtualFolderNode,
    type VirtualFolderPatch,
    type VirtualFolderSettings,
    type VirtualSortKey,
    type VirtualSortOrder,
    type VirtualViewStyle,
} from "../utils/abstract-folder";

const MAX_TREE_RENDER = 1400;
const MAX_SEARCH = 400;
const MAX_COLUMN_ROWS = 600;
const UI_KEY = "abstract-folder-ui";
export const ABSTRACT_FOLDER_ICON_ID = "iconSyfeVirtualDirTree";
export const ABSTRACT_FOLDER_ICON_SVG = `<symbol id="${ABSTRACT_FOLDER_ICON_ID}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4L10.3 8h9.2A1.5 1.5 0 0 1 21 9.5v9A1.5 1.5 0 0 1 19.5 20h-15A1.5 1.5 0 0 1 3 18.5z"/>
  <path d="M7.2 12.8h4.8M7.2 17h4.8M7.2 12.8v4.2"/>
  <circle cx="14" cy="12.8" r="1.1"/>
  <circle cx="14" cy="17" r="1.1"/>
</symbol>`;
const SORT_OPTIONS: Array<{value: VirtualSortKey; label: string}> = [
    {value: "name", label: "名称"},
    {value: "updated", label: "更新时间"},
    {value: "created", label: "创建时间"},
    {value: "thermal", label: "热度 Thermal"},
    {value: "rot", label: "荒废度 Rot"},
    {value: "gravity", label: "引力 Gravity"},
];

function esc(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function highlightHtml(text: string, needle: string): string {
    const source = String(text ?? "");
    const query = String(needle ?? "").trim();
    if (!query) return esc(source);
    const lower = source.toLowerCase();
    const queryLower = query.toLowerCase();
    let out = "";
    let pos = 0;
    while (pos < source.length) {
        const hit = lower.indexOf(queryLower, pos);
        if (hit < 0) break;
        out += esc(source.slice(pos, hit));
        out += `<mark class="syfe-afolder__mark">${esc(source.slice(hit, hit + query.length))}</mark>`;
        pos = hit + query.length;
    }
    return out + esc(source.slice(pos));
}

function iconSvg(name: string): string {
    return `<svg class="syfe-afolder__svg" aria-hidden="true"><use xlink:href="#${esc(name)}"></use></svg>`;
}

function splitText(value: string, fallback: string[] = []): string[] {
    const out = String(value || "").split(/[,，;；\n]+/).map(v => v.trim()).filter(Boolean);
    return out.length ? out : fallback.slice();
}

function fmtTime(ms: number): string {
    if (!ms) return "";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function shortPath(path: string): string {
    return String(path || "").replace(/^\/data\/?/, "/") || "/";
}

function lastPathPart(path: string): string {
    const parts = String(path || "").replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] || "";
}

function nodeIcon(node: VirtualFolderNode, hasChildren: boolean): string {
    const raw = String(node.icon || "").trim();
    if (raw && !raw.startsWith("icon")) {
        // 思源图标属性是十六进制码点（如 1f604）或自定义表情文件名，按思源同样规则转换
        const html = unicode2Emoji(raw, "syfe-afolder__emoji");
        if (html) return html;
        // 已是字面 emoji/图片文件名的，直接显示
        if (!/^[0-9a-fA-F-]+$/.test(raw)) return `<span class="syfe-afolder__emoji">${esc(raw)}</span>`;
    }
    return iconSvg(raw.startsWith("icon") ? raw : (hasChildren ? "iconFolder" : "iconDoc"));
}

async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // fallback below
    }
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
    } catch {
        return false;
    }
}

function promptText(title: string, initial = "", placeholder = ""): Promise<string | null> {
    return new Promise(resolve => {
        let done = false;
        const dialog = new Dialog({
            title,
            width: "480px",
            content: `<div class="b3-dialog__content syfe-afolder-dialog">
                <input class="b3-text-field fn__block syfe-afolder-prompt__input" value="${esc(initial)}" placeholder="${esc(placeholder)}" />
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel syfe-afolder-prompt__cancel">取消</button>
                <button class="b3-button b3-button--text syfe-afolder-prompt__ok">确定</button>
            </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(null);
            },
        });
        const input = dialog.element.querySelector(".syfe-afolder-prompt__input") as HTMLInputElement;
        const finish = (value: string | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector(".syfe-afolder-prompt__cancel")?.addEventListener("click", () => finish(null));
        dialog.element.querySelector(".syfe-afolder-prompt__ok")?.addEventListener("click", () => {
            const value = input.value.trim();
            if (!value) {
                showMessage("不能为空", 2200, "error");
                input.focus();
                return;
            }
            finish(value);
        });
        input.addEventListener("keydown", event => {
            if (event.key === "Enter") {
                event.preventDefault();
                dialog.element.querySelector<HTMLButtonElement>(".syfe-afolder-prompt__ok")?.click();
            } else if (event.key === "Escape") {
                event.preventDefault();
                finish(null);
            }
        });
        window.setTimeout(() => {
            input.focus();
            input.select();
        }, 30);
    });
}

function confirmAction(title: string, message: string, okLabel = "继续"): Promise<boolean> {
    return new Promise(resolve => {
        let done = false;
        const dialog = new Dialog({
            title,
            width: "520px",
            content: `<div class="b3-dialog__content syfe-afolder-dialog">
                <div class="syfe-afolder-confirm__text">${esc(message)}</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel syfe-afolder-confirm__cancel">取消</button>
                <button class="b3-button b3-button--text syfe-afolder-confirm__ok">${esc(okLabel)}</button>
            </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(false);
            },
        });
        const finish = (value: boolean) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector(".syfe-afolder-confirm__cancel")?.addEventListener("click", () => finish(false));
        dialog.element.querySelector(".syfe-afolder-confirm__ok")?.addEventListener("click", () => finish(true));
    });
}

function panelInnerHtml(): string {
    return `<div class="syfe-afolder__hero">
                <div>
                    <div class="syfe-afolder__hero-title"><span class="syfe-afolder__hero-icon">${iconSvg(ABSTRACT_FOLDER_ICON_ID)}</span>虚拟目录树 <span class="syfe-afolder__hero-badge">Abstract Folder</span></div>
                    <div class="syfe-afolder__hero-sub">思源文档属性驱动 · 多父级 · 文件即文件夹 · 不移动真实文档</div>
                </div>
                <div class="syfe-afolder__hero-stats" id="syfe-afolder-stats">准备读取…</div>
            </div>
            <div class="syfe-afolder__bar">
                <div class="syfe-afolder__searchwrap" data-afbar-item="search">
                    ${iconSvg("iconSearch")}
                    <input class="b3-text-field syfe-afolder__search" id="syfe-afolder-search" placeholder="搜索标题、别名、路径、标签或属性值…">
                    <button class="syfe-afolder__clear" id="syfe-afolder-clear" title="清空搜索">×</button>
                </div>
                <select class="b3-select syfe-afolder__group" id="syfe-afolder-group" title="分组视图" data-afbar-item="group"></select>
                <div class="syfe-afolder__seg" role="group" aria-label="视图" data-afbar-item="view">
                    <button data-view="tree" class="syfe-afolder__segbtn is-active" title="树视图">${iconSvg("iconList")}树</button>
                    <button data-view="column" class="syfe-afolder__segbtn" title="列视图">${iconSvg("iconLayout")}列</button>
                </div>
                <select class="b3-select syfe-afolder__sort" id="syfe-afolder-sort" title="排序方式" data-afbar-item="sort">
                    ${SORT_OPTIONS.map(o => `<option value="${o.value}">${esc(o.label)}</option>`).join("")}
                </select>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-order" title="切换升降序" data-afbar-item="sort">↑</button>
                <label class="syfe-afolder__check" title="只显示有父子关系的文档" data-afbar-item="filter"><input type="checkbox" id="syfe-afolder-related"> 有关系</label>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-focus" title="聚焦当前文档">◎</button>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-expand" title="展开全部">${iconSvg("iconDown")}</button>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-collapse" title="折叠全部">${iconSvg("iconUp")}</button>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-newroot" title="新建根文档">${iconSvg("iconAdd")}</button>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-refresh" title="重新扫描属性">${iconSvg("iconRefresh")}</button>
                <button class="b3-button b3-button--outline syfe-afolder__iconbtn" id="syfe-afolder-more" title="更多操作">${iconSvg("iconMore")}</button>
            </div>
            <button class="syfe-afolder__barpeek" id="syfe-afolder-barpeek" title="展开工具栏">${iconSvg("iconMore")}<span>工具</span></button>
            <div class="syfe-afolder__body">
                <div class="syfe-afolder__main" id="syfe-afolder-main" role="tree" tabindex="0"></div>
                <aside class="syfe-afolder__detail" id="syfe-afolder-detail"></aside>
            </div>
            <div class="syfe-afolder__foot">
                <span id="syfe-afolder-foot-text">拖动文档到另一个文档 = 移动父级；按住 Ctrl/Cmd 拖动 = 增加一个父级；双击打开。</span>
            </div>`;
}

export interface AbstractFolderPanelHandle {
    reload: () => Promise<void>;
    destroy: () => void;
    openSettings: () => void;
    focusActiveFile: () => Promise<void>;
    focusSearch: () => void;
    clearActiveGroup: () => void;
    createGroupWithActiveFile: () => Promise<void>;
    createAbstractChild: () => Promise<void>;
    manageGroups: () => Promise<void>;
    convertFolderStructure: (kind: "to-virtual" | "to-physical") => Promise<void>;
}

let activeAbstractFolderPanel: AbstractFolderPanelHandle | null = null;

/** 命令入口：复用当前已挂载的虚拟目录树面板；若未打开则先打开浮层。 */
export function withAbstractFolderPanel(plugin: any, run: (panel: AbstractFolderPanelHandle) => void | Promise<void>): Promise<void> {
    return Promise.resolve().then(async () => {
        let panel: AbstractFolderPanelHandle | null | undefined = activeAbstractFolderPanel;
        if (!panel) {
            const dialog = openAbstractFolderDialog(plugin);
            panel = (dialog.element as any).__syfeAfPanel as AbstractFolderPanelHandle | undefined;
        }
        if (panel) await run(panel);
    });
}

/**
 * 把虚拟目录树面板挂到任意容器：Dialog 浮层、页签、独立窗口、侧边 dock 共用同一份实现。
 * root 已经带 syfe-afolder 类（Dialog 直接把内容写在 b3-dialog__content 上）时不再重复渲染。
 */
export function mountAbstractFolderPanel(
    plugin: any,
    root: HTMLElement,
    opts: {variant?: "dialog" | "dock"} = {},
): AbstractFolderPanelHandle {
    let graph: VirtualFolderGraph | null = null;
    let settings: VirtualFolderSettings = readVirtualFolderSettings(plugin);
    let selected = "";
    let selectedParent = "";
    let query = "";
    let viewStyle: VirtualViewStyle = settings.viewStyle;
    let sortKey: VirtualSortKey = settings.sortKey;
    let sortOrder: VirtualSortOrder = settings.sortOrder;
    let activeGroupId = "";
    let collapsed = new Set<string>();
    let columnPath: string[] = [];
    let loading = false;
    let migrating = false;
    let statusText = "";
    let renderedCount = 0;
    let renderLimitHit = false;
    let uiSaveTimer = 0;

    // dock/页签里 root 是空的挂载点，需要先渲染面板；Dialog 则复用已经渲染好的内容
    let host = root;
    if (!host.classList.contains("syfe-afolder")) {
        host.innerHTML = `<div class="syfe-afolder${opts.variant === "dock" ? " syfe-afolder--dock" : ""}">${panelInnerHtml()}</div>`;
        host = host.firstElementChild as HTMLElement;
    }

    const q = (sel: string): HTMLElement => host.querySelector(sel) as HTMLElement;
    const qInput = (sel: string): HTMLInputElement => q(sel) as HTMLInputElement;
    const qSelect = (sel: string): HTMLSelectElement => q(sel) as HTMLSelectElement;
    const qButton = (sel: string): HTMLButtonElement => q(sel) as HTMLButtonElement;
    const searchEl = qInput("#syfe-afolder-search");
    const clearEl = qButton("#syfe-afolder-clear");
    const groupEl = qSelect("#syfe-afolder-group");
    const sortEl = qSelect("#syfe-afolder-sort");
    const orderEl = qButton("#syfe-afolder-order");
    const relatedEl = qInput("#syfe-afolder-related");
    const statsEl = q("#syfe-afolder-stats");
    const mainEl = q("#syfe-afolder-main");
    const detailEl = q("#syfe-afolder-detail");
    const footEl = q("#syfe-afolder-foot-text");
    const moreEl = qButton("#syfe-afolder-more");
    const refreshEl = qButton("#syfe-afolder-refresh");
    const expandEl = qButton("#syfe-afolder-expand");
    const collapseEl = qButton("#syfe-afolder-collapse");
    const focusEl = qButton("#syfe-afolder-focus");
    const newRootEl = qButton("#syfe-afolder-newroot");

    // ===== 工具栏默认隐藏：静止 3 秒后收成悬浮条，鼠标移上去再展开 =====
    // 只在有真实指针的设备上启用；手机/平板没有 hover，收起后反而点不出来。
    // 设置里关掉「工具栏自动隐藏」后，工具栏常显，不绑定任何收起逻辑。
    const barEl = q(".syfe-afolder__bar");
    const barPeekEl = qButton("#syfe-afolder-barpeek");
    let barTimer = 0;
    let barAuto = false;
    let barHoverTimer = 0;
    let barHoverInZone = false;
    let barPointerX = Number.NaN;
    let barPointerY = Number.NaN;
    const BAR_IDLE_MS = 3000;
    const rememberBarPointer = (event: PointerEvent): void => {
        barPointerX = event.clientX;
        barPointerY = event.clientY;
    };
    const barPointerInside = (): boolean => {
        if (!Number.isFinite(barPointerX) || !Number.isFinite(barPointerY)) return false;
        const rect = barEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        return barPointerX >= rect.left && barPointerX <= rect.right
            && barPointerY >= rect.top && barPointerY <= rect.bottom;
    };
    const setBarCollapsed = (value: boolean): void => {
        host.dataset.afbar = value ? "collapsed" : "open";
    };
    const scheduleBarCollapse = (): void => {
        if (!barAuto) return;
        if (barTimer) window.clearTimeout(barTimer);
        barTimer = window.setTimeout(() => {
            barTimer = 0;
            if (!barAuto) return;
            // 以指针实时位置为准，不依赖 sticky 的 pointerenter/pointerleave 状态：
            // 原生 select 弹层、窗口失焦或侧栏隐藏时 pointerleave 可能丢失，
            // 原实现会让 barHover 永久为 true 且不再重新计时，工具栏因此不再自动收起。
            if (barPointerInside()) {
                scheduleBarCollapse();
                return;
            }
            setBarCollapsed(true);
        }, BAR_IDLE_MS);
    };
    const expandBar = (): void => {
        if (host.dataset.afbar === "collapsed") setBarCollapsed(false);
        scheduleBarCollapse();
    };
    barPeekEl?.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        expandBar();
    });
    const onBarWindowBlur = (): void => {
        if (!barAuto) return;
        barPointerX = Number.NaN;
        barPointerY = Number.NaN;
        barHoverInZone = false;
        scheduleBarCollapse();
    };
    const bindBarAutoCollapse = (): void => {
        if (!barEl || settings.barAutoHide === false || window.matchMedia("(hover: none)").matches) {
            // 关闭自动隐藏（或无指针设备）：工具栏常显
            barAuto = false;
            setBarCollapsed(false);
            return;
        }
        barAuto = true;
        // 指针停在已展开的工具栏上时保持展开；离开再计时
        barEl.addEventListener("pointerenter", (event) => {
            rememberBarPointer(event);
            expandBar();
        });
        barEl.addEventListener("pointermove", rememberBarPointer);
        barEl.addEventListener("pointerleave", (event) => {
            rememberBarPointer(event);
            scheduleBarCollapse();
        });
        barEl.addEventListener("change", scheduleBarCollapse);
        window.addEventListener("blur", onBarWindowBlur);
        // 收起后右上角保留一个轻量的「工具」小按钮，点击或指针停在顶部工具栏区域 N 毫秒均可展开
        // （N 可在设置里改，默认 500ms；0 = 一进入就展开）
        const cancelHover = (): void => {
            barHoverInZone = false;
            if (barHoverTimer) {
                window.clearTimeout(barHoverTimer);
                barHoverTimer = 0;
            }
        };
        host.addEventListener("pointermove", (event) => {
            rememberBarPointer(event);
            if (host.dataset.afbar !== "collapsed") {
                cancelHover();
                return;
            }
            const top = barEl.getBoundingClientRect().top;
            const inZone = event.clientY >= top - 8 && event.clientY <= top + 36;
            if (!inZone) {
                cancelHover();
                return;
            }
            if (barHoverInZone) return;
            barHoverInZone = true;
            const delayRaw = Number(settings?.barHoverDelayMs);
            const delay = Number.isFinite(delayRaw) ? Math.max(0, delayRaw) : 500;
            if (delay <= 0) {
                expandBar();
                return;
            }
            barHoverTimer = window.setTimeout(() => {
                barHoverTimer = 0;
                if (host.dataset.afbar === "collapsed" && barHoverInZone) expandBar();
            }, delay);
        });
        host.addEventListener("pointerleave", () => {
            barPointerX = Number.NaN;
            barPointerY = Number.NaN;
            cancelHover();
            scheduleBarCollapse();
        });
        host.addEventListener("pointerdown", (event) => {
            rememberBarPointer(event);
            if (host.dataset.afbar !== "collapsed") {
                scheduleBarCollapse();
                return;
            }
            const top = barEl.getBoundingClientRect().top;
            if (event.clientY >= top - 8 && event.clientY <= top + 36) {
                cancelHover();
                expandBar();
                return;
            }
            scheduleBarCollapse();
        });
        for (const ev of ["focusin", "input"]) {
            host.addEventListener(ev, expandBar, true);
        }
        // 焦点移出工具栏后重新按静止时间计时，避免下拉/按钮失焦后没有后续事件推动收起。
        barEl.addEventListener("focusout", () => {
            scheduleBarCollapse();
        });
        // 默认就是隐藏的:进入面板先收起来,指针停到顶部那条位置才展开
        setBarCollapsed(true);
    };
    bindBarAutoCollapse();

    const nodeOf = (id: string): VirtualFolderNode | undefined => graph?.nodes.get(id);
    const titleOf = (id: string): string => nodeOf(id)?.title || id;
    const activeGroup = (): VirtualFolderGroup | undefined =>
        settings.groups.find(group => group.id === activeGroupId);

    const saveUi = () => {
        if (uiSaveTimer) window.clearTimeout(uiSaveTimer);
        uiSaveTimer = window.setTimeout(() => {
            const currentSettings = readVirtualFolderSettings(plugin);
            const data = {
                viewStyle, sortKey, sortOrder, activeGroupId,
                collapsed: currentSettings.rememberExpanded ? [...collapsed].slice(0, 2000) : [],
            };
            try {
                const result = plugin?.saveData?.(UI_KEY, data);
                if (result && typeof result.catch === "function") result.catch(() => undefined);
            } catch {
                // 记忆展开状态失败不影响使用
            }
        }, 350);
    };

    const restoreUi = async () => {
        try {
            const raw = await plugin?.loadData?.(UI_KEY);
            const data = typeof raw === "string" ? JSON.parse(raw) : raw;
            if (!data || typeof data !== "object") return;
            if (data.viewStyle === "tree" || data.viewStyle === "column") viewStyle = data.viewStyle;
            if (["name", "updated", "created", "thermal", "rot", "gravity"].includes(data.sortKey)) sortKey = data.sortKey;
            if (data.sortOrder === "asc" || data.sortOrder === "desc") sortOrder = data.sortOrder;
            if (typeof data.activeGroupId === "string") activeGroupId = data.activeGroupId;
            if (readVirtualFolderSettings(plugin).rememberExpanded && Array.isArray(data.collapsed)) {
                collapsed = new Set(data.collapsed.map((v: unknown) => String(v)));
            }
        } catch {
            // 忽略损坏的 UI 记忆
        }
    };

    const groupScope = (): Set<string> | null => {
        const group = activeGroup();
        const g = graph;
        if (!group || !g) return null;
        const roots = group.roots.filter(id => g.nodes.has(id));
        if (!roots.length) return new Set();
        const scope = new Set<string>();
        const queue = roots.slice();
        const guard = new Set<string>();
        while (queue.length) {
            const id = queue.shift() as string;
            if (!id || scope.has(id) || guard.has(id)) continue;
            guard.add(id);
            scope.add(id);
            for (const child of g.nodes.get(id)?.children || []) queue.push(child);
        }
        return scope;
    };

    const propertyDisplay = (node: VirtualFolderNode, key: string): string => {
        const k = key.trim();
        if (!k) return "";
        const raw = node.attrs[`custom-${k}`] ?? node.attrs[k] ?? "";
        const text = String(raw || "").trim();
        if (!text) return "";
        const wiki = text.match(/^\[\[([^\]|#]+)(?:\|([^\]]+))?/);
        if (wiki) return (wiki[2] || wiki[1]).trim();
        const md = text.match(/^\[([^\]]*)\]\([^)]*\)/);
        if (md) return (md[1] || "").trim();
        return text.split(/\r?\n/)[0].trim();
    };

    const baseName = (node: VirtualFolderNode): string => {
        const order = settings.displayNameOrder?.length ? settings.displayNameOrder : ["aliases", "title", "basename"];
        for (const token of order) {
            const key = token.trim().toLowerCase();
            if (!key) continue;
            if (key === "aliases" || key === "alias") {
                if (!settings.showAliases) continue;
                if (node.alias.length) return node.alias[0];
            } else if (key === "title") {
                if (node.title) return node.title;
            } else if (key === "basename" || key === "name") {
                const name = node.name.replace(/\.sy$/i, "");
                if (name) return name;
            } else {
                const value = propertyDisplay(node, token);
                if (value) return value;
            }
        }
        if (settings.showAliases && node.alias.length) return node.alias[0];
        return node.title || node.name;
    };

    const highestAncestor = (node: VirtualFolderNode): VirtualFolderNode | undefined => {
        if (!graph) return undefined;
        let current: VirtualFolderNode | undefined = node;
        const seen = new Set<string>();
        while (current) {
            if (seen.has(current.id)) break;
            seen.add(current.id);
            const currentId = current.id;
            const next: VirtualFolderNode | undefined = current.parents.map(id => graph?.nodes.get(id)).find(Boolean) as VirtualFolderNode | undefined;
            if (!next) return current;
            if (next.id === currentId) return current;
            current = next;
        }
        return current;
    };

    const displayName = (node: VirtualFolderNode, parentId = ""): string => {
        if (!graph) return baseName(node);
        const clip = (s: string) => {
            const n = settings.maxMenuNameLength || 0;
            return n > 0 && s.length > n ? s.slice(0, n) + "…" : s;
        };
        const base = clip(baseName(node));
        const rawBase = baseName(node);
        const siblings = parentId
            ? (graph.nodes.get(parentId)?.children || [])
            : (activeGroup()?.roots || graph.roots);
        const same = siblings.filter(id => {
            const sibling = graph?.nodes.get(id);
            return sibling ? baseName(sibling) === rawBase : false;
        });
        if (same.length <= 1) return base;
        const pathLabel = shortPath(node.hpath).replace(/^\/+/, "") || node.name;
        const strategy = settings.namingConflictStrategy;
        if (strategy === "none") return base;
        let contextName = "";
        if (strategy === "ancestor") contextName = baseName(highestAncestor(node) || node);
        else {
            const parent = parentId && parentId !== "__hidden__" ? nodeOf(parentId) : node.parents[0] ? nodeOf(node.parents[0]) : undefined;
            contextName = parent ? baseName(parent) : pathLabel;
        }
        contextName = contextName.trim();
        if (!contextName || contextName === base) contextName = pathLabel;
        const brackets = settings.namingConflictSeparator === "brackets";
        const nameFirst = settings.namingConflictOrder === "name-first";
        if (brackets) return clip(nameFirst ? `${base} [${contextName}]` : `[${contextName}] ${base}`);
        return clip(nameFirst ? `${base} - ${contextName}` : `${contextName} - ${base}`);
    };

    const subtreeHasRelation = (id: string): boolean => {
        if (!graph) return false;
        const queue = [id];
        const seen = new Set<string>();
        while (queue.length) {
            const current = queue.shift() as string;
            if (!current || seen.has(current)) continue;
            seen.add(current);
            const node = graph.nodes.get(current);
            if (!node) continue;
            if (node.parents.length || node.children.length) return true;
            for (const child of node.children) queue.push(child);
        }
        return false;
    };

    const visibleRoots = (): string[] => {
        if (!graph) return [];
        const group = activeGroup();
        let roots = group ? group.roots.filter(id => graph?.nodes.has(id)) : graph.roots.slice();
        roots = roots.filter(id => {
            const node = graph?.nodes.get(id);
            return !!node && !node.hidden;
        });
        if (settings.relatedOnly) roots = roots.filter(id => subtreeHasRelation(id));
        return sortVirtualIds(roots, graph, sortKey, sortOrder, settings.foldersFirst);
    };

    const searchHits = (): string[] => {
        if (!graph) return [];
        const needle = query.toLowerCase();
        const scope = groupScope();
        const out: string[] = [];
        for (const node of graph.nodes.values()) {
            if (scope && !scope.has(node.id)) continue;
            if (!settings.showHidden && node.hidden) continue;
            const hay = [
                node.title, node.rawTitle, node.name, node.hpath, node.path,
                ...node.alias, ...node.tags,
                ...Object.entries(node.attrs).map(([k, v]) => `${k} ${v}`),
            ].join("\n").toLowerCase();
            if (!hay.includes(needle)) continue;
            out.push(node.id);
            if (out.length >= MAX_SEARCH) break;
        }
        const addRelated = (direction: "children" | "parents") => {
            const seen = new Set(out);
            const queue = out.slice();
            while (queue.length && out.length < MAX_SEARCH) {
                const current = queue.shift() as string;
                const node = graph?.nodes.get(current);
                if (!node) continue;
                for (const nextId of node[direction]) {
                    if (seen.has(nextId) || out.length >= MAX_SEARCH) continue;
                    const next = graph?.nodes.get(nextId);
                    if (!next || (scope && !scope.has(nextId)) || (!settings.showHidden && next.hidden)) continue;
                    seen.add(nextId);
                    out.push(nextId);
                    queue.push(nextId);
                }
            }
        };
        if (settings.searchShowChildren) addRelated("children");
        if (settings.searchShowParents) addRelated("parents");
        return sortVirtualIds(out, graph, sortKey, sortOrder, settings.foldersFirst);
    };

    const rowHtml = (id: string, depth: number, parentId: string, ancestors: Set<string>, siblingIndex = 0): string => {
        if (!graph || renderedCount >= MAX_TREE_RENDER) {
            renderLimitHit = true;
            return "";
        }
        const node = graph.nodes.get(id);
        if (!node) return "";
        if (ancestors.has(id)) {
            return `<div class="syfe-afolder__cycle" style="padding-left:${depth * 15 + 22}px">↻ 循环引用：${esc(displayName(node, parentId))}</div>`;
        }
        renderedCount++;
        const hasChildren = node.children.length > 0;
        const isCollapsed = collapsed.has(id);
        const isActiveRow = id === selected && (parentId === selectedParent || (!selectedParent && !node.parents.length));
        const active = isActiveRow ? " is-active" : "";
        const hidden = node.hidden ? " is-hidden" : "";
        const multi = node.parents.length > 1
            ? `<span class="syfe-afolder__badge syfe-afolder__badge--multi" title="出现在 ${node.parents.length} 个父级下">${node.parents.length} 父级</span>` : "";
        const hiddenBadge = node.hidden ? `<span class="syfe-afolder__badge">隐藏</span>` : "";
        const caret = hasChildren
            ? `<button class="syfe-afolder__caret" data-toggle="${esc(id)}" title="${isCollapsed ? "展开" : "折叠"}">${isCollapsed ? "▸" : "▾"}</button>`
            : `<span class="syfe-afolder__caret is-empty"></span>`;
        const paletteIndex = settings.perItemColors ? siblingIndex : depth;
        const railColor = virtualFolderPaletteColor(settings.rainbowPalette, paletteIndex);
        let html = `<div class="syfe-afolder__node${active}${hidden}" role="treeitem" aria-selected="${isActiveRow ? "true" : "false"}"${hasChildren ? ` aria-expanded="${isCollapsed ? "false" : "true"}"` : ""} data-id="${esc(id)}" data-parent="${esc(parentId)}" data-depth="${depth}" draggable="true" style="padding-left:${depth * 15 + 4}px" title="${esc(node.title)}\n${esc(shortPath(node.hpath))}">
            <span class="syfe-afolder__rail" aria-hidden="true" style="background:${railColor}"></span>
            ${caret}
            ${settings.showIcons ? `<span class="syfe-afolder__icon">${nodeIcon(node, hasChildren)}</span>` : ""}
            <button class="syfe-afolder__name" data-select="${esc(id)}">${esc(displayName(node, parentId))}</button>
            ${multi}${hiddenBadge}
            ${hasChildren ? `<span class="syfe-afolder__count">${node.children.length}</span>` : ""}
        </div>`;
        if (hasChildren && !isCollapsed) {
            const next = new Set(ancestors);
            next.add(id);
            const children = sortVirtualIds(node.children, graph, sortKey, sortOrder, settings.foldersFirst);
            children.forEach((child, childIndex) => {
                html += rowHtml(child, depth + 1, id, next, childIndex);
            });
        }
        return html;
    };

    const rootDropHtml = (): string =>
        `<div class="syfe-afolder__rootdrop" id="syfe-afolder-rootdrop" title="拖动到这里，清空父级并设为根">
            ${iconSvg("iconUp")} 拖到这里设为根
        </div>`;

    const renderTree = () => {
        if (!graph) return;
        renderedCount = 0;
        renderLimitHit = false;
        positionColumnState();
        mainEl.classList.toggle("is-rainbow", settings.rainbowIndents);
        mainEl.dataset.rainbowPalette = settings.rainbowPalette;
        mainEl.classList.toggle("is-per-item-colors", settings.perItemColors);
        if (query) {
            const hits = searchHits();
            mainEl.innerHTML = hits.length
                ? `<div class="syfe-afolder__searchhead">搜索「${esc(query.trim())}」· 找到 ${hits.length} 篇文档${hits.length >= MAX_SEARCH ? "（仅显示前 400 条）" : ""}</div>` +
                    hits.map(id => {
                        const node = graph?.nodes.get(id);
                        if (!node) return "";
                        return `<div class="syfe-afolder__node syfe-afolder__node--search${id === selected ? " is-active" : ""}" role="treeitem" aria-selected="${id === selected ? "true" : "false"}" data-id="${esc(id)}" data-parent="" title="${esc(node.title)}\n${esc(shortPath(node.hpath))}">
                            ${settings.showIcons ? `<span class="syfe-afolder__icon">${nodeIcon(node, node.children.length > 0)}</span>` : ""}
                            <button class="syfe-afolder__name" data-select="${esc(id)}">${highlightHtml(displayName(node), query)}</button>
                            <span class="syfe-afolder__path" title="${esc(shortPath(node.hpath))}">${highlightHtml(shortPath(node.hpath), query)}</span>
                        </div>`;
                    }).join("")
                : `<div class="syfe-afolder__placeholder"><b>没有匹配「${esc(query.trim())}」的文档</b><br><span class="syfe-afolder__muted">试试文档标题、别名、路径、标签或属性；按 Esc 可清空搜索。</span></div>`;
            return;
        }
        const roots = visibleRoots();
        if (!roots.length) {
            mainEl.innerHTML = `${rootDropHtml()}<div class="syfe-afolder__placeholder">
                <b>还没有可显示的虚拟目录树</b><br>
                在文档属性里添加 <code>${esc(parentPropertyKey(settings))}</code>，值为 <code>[[父文档]]</code> 或思源链接；<br>
                也可以点「更多」→「从物理目录构建关系…」，按当前目录层级批量生成。
            </div>`;
            return;
        }
        let html = rootDropHtml();
        html += roots.map((id, index) => rowHtml(id, 0, "", new Set(), index)).join("");
        if (settings.showHidden && !activeGroup() && graph.hiddenRoots.length) {
            html += `<div class="syfe-afolder__sectionhead">隐藏节点</div>` +
                graph.hiddenRoots.map(id => rowHtml(id, 0, "__hidden__", new Set())).join("");
        }
        if (settings.showCycleWarning && graph.cycles.length) {
            const cycleRoots = [...new Set(graph.cycles.map(c => c[0]))]
                .filter(id => graph?.nodes.has(id) && !roots.includes(id));
            if (cycleRoots.length) {
                html += `<div class="syfe-afolder__sectionhead syfe-afolder__sectionhead--error">循环引用</div>` +
                    cycleRoots.map(id => rowHtml(id, 0, "", new Set())).join("");
            }
        }
        if (renderLimitHit) html += `<div class="syfe-afolder__more">树节点过多，仅显示前 ${MAX_TREE_RENDER} 个；可用搜索或分组缩小范围</div>`;
        mainEl.innerHTML = html;
    };

    const columnRowHtml = (id: string, columnIndex: number, parentId: string): string => {
        const node = graph?.nodes.get(id);
        if (!node) return "";
        const isActiveRow = id === selected && (parentId === selectedParent || (!selectedParent && !node.parents.length));
        const active = isActiveRow ? " is-active" : "";
        const hasChildren = node.children.length > 0;
        return `<div class="syfe-afolder__node syfe-afolder__node--column${active}" role="treeitem" aria-selected="${isActiveRow ? "true" : "false"}" data-id="${esc(id)}" data-parent="${esc(parentId)}" data-column="${columnIndex}" draggable="true" title="${esc(node.title)}\n${esc(shortPath(node.hpath))}">
            ${settings.showIcons ? `<span class="syfe-afolder__icon">${nodeIcon(node, hasChildren)}</span>` : ""}
            <button class="syfe-afolder__name" data-select="${esc(id)}">${esc(displayName(node, parentId))}</button>
            ${node.parents.length > 1 ? `<span class="syfe-afolder__badge syfe-afolder__badge--multi">${node.parents.length}</span>` : ""}
            ${hasChildren ? `<span class="syfe-afolder__count">${node.children.length}</span>` : ""}
            ${hasChildren ? `<span class="syfe-afolder__chev">›</span>` : ""}
        </div>`;
    };

    const positionColumnState = () => {
        if (!graph) {
            columnPath = [];
            return;
        }
        columnPath = columnPath.filter(id => graph?.nodes.has(id)).slice(0, 12);
    };

    const renderColumns = () => {
        if (!graph) return;
        positionColumnState();
        if (query) {
            renderTree();
            return;
        }
        const roots = visibleRoots();
        if (!roots.length) {
            mainEl.innerHTML = rootDropHtml() + `<div class="syfe-afolder__placeholder">还没有可显示的虚拟目录树</div>`;
            return;
        }
        const columns: Array<{label: string; parentId: string; ids: string[]}> = [
            {label: activeGroup()?.name || "根", parentId: "", ids: roots.slice(0, MAX_COLUMN_ROWS)},
        ];
        for (const id of columnPath) {
            const node = graph.nodes.get(id);
            if (!node || !node.children.length) break;
            columns.push({
                label: displayName(node),
                parentId: id,
                ids: sortVirtualIds(node.children, graph, sortKey, sortOrder, settings.foldersFirst).slice(0, MAX_COLUMN_ROWS),
            });
        }
        mainEl.innerHTML = `<div class="syfe-afolder__columns">` + columns.map((column, index) =>
            `<div class="syfe-afolder__column">
                <div class="syfe-afolder__column-head" title="${esc(column.label)}">${esc(column.label)}</div>
                <div class="syfe-afolder__column-body">
                    ${column.ids.length
                        ? column.ids.map(id => columnRowHtml(id, index, column.parentId)).join("")
                        : `<div class="syfe-afolder__muted" style="padding:12px">空</div>`}
                </div>
            </div>`,
        ).join("") + `</div>`;
    };

    const renderStats = () => {
        if (!graph) {
            statsEl.textContent = statusText || "准备读取…";
            return;
        }
        if (statusText) {
            statsEl.textContent = statusText;
            return;
        }
        const bits = [
            `${graph.nodes.size} 篇文档`,
            `${graph.edges.length} 条关系`,
            `${graph.roots.length} 个根`,
            `扫描 ${graph.scanned}`,
        ];
        if (graph.hiddenRoots.length) bits.push(`${graph.hiddenRoots.length} 个隐藏根`);
        if (graph.unresolved.length) bits.push(`${graph.unresolved.length} 条未解析`);
        if (graph.cycles.length) bits.push(`${graph.cycles.length} 处循环`);
        if (graph.truncated) bits.push("已达扫描上限");
        statsEl.innerHTML = bits.map(bit => `<span class="syfe-afolder__stat">${esc(bit)}</span>`).join("");
        statsEl.title = bits.join(" · ");
    };

    const detailAttrs = (node: VirtualFolderNode): string => {
        const rows = Object.entries(node.attrs)
            .filter(([key, value]) => (key.startsWith("custom-") || key === "memo") && String(value || "").trim())
            .slice(0, 20)
            .map(([key, value]) => `<div class="syfe-afolder__field"><span>${esc(key)}</span><b title="${esc(value)}">${esc(value)}</b></div>`)
            .join("");
        return rows || `<div class="syfe-afolder__muted">没有自定义属性</div>`;
    };

    const chip = (id: string, role: "parent" | "child", removable = false): string => {
        const node = nodeOf(id);
        if (!node) return "";
        return `<span class="syfe-afolder__chipwrap">
            <button class="syfe-afolder__chip" data-chip-id="${esc(id)}" data-chip-role="${role}" title="${esc(node.title)}">${esc(displayName(node))}</button>
            ${removable ? `<button class="syfe-afolder__chipx" data-remove-parent="${esc(id)}" title="从这个父级移除">×</button>` : ""}
        </span>`;
    };

    const detailHtml = (node: VirtualFolderNode): string => {
        const parents = node.parents.map(id => chip(id, "parent", true)).join("");
        const children = node.children.map(id => chip(id, "child")).join("");
        return `<div class="syfe-afolder__detailhead">
                <div class="syfe-afolder__detailicon">${nodeIcon(node, node.children.length > 0)}</div>
                <div class="syfe-afolder__detailtitles">
                    <div class="syfe-afolder__detailtitle">${esc(displayName(node))}</div>
                    ${node.alias.length ? `<div class="syfe-afolder__detailalias">别名：${esc(node.alias.join(" / "))}</div>` : ""}
                    <div class="syfe-afolder__detailpath" title="${esc(node.hpath)}">${esc(shortPath(node.hpath))} · ${esc(node.notebook || node.box)}</div>
                </div>
            </div>
            <div class="syfe-afolder__actions">
                <button class="b3-button b3-button--text" data-action="open">打开</button>
                <button class="b3-button b3-button--text" data-action="new-child">新建子文档</button>
                <button class="b3-button b3-button--text" data-action="add-parent">添加父级</button>
            </div>
            <div class="syfe-afolder__tags">
                ${node.tags.slice(0, 12).map(t => `<span class="syfe-afolder__tag">#${esc(t)}</span>`).join("")}
                ${node.hidden ? `<span class="syfe-afolder__tag syfe-afolder__tag--warn">隐藏</span>` : ""}
                ${node.parents.length > 1 ? `<span class="syfe-afolder__tag syfe-afolder__tag--multi">多父级 ${node.parents.length}</span>` : ""}
            </div>
            <div class="syfe-afolder__section">
                <h4>父级 <span>${node.parents.length}</span></h4>
                <div class="syfe-afolder__chips">${parents || `<span class="syfe-afolder__muted">没有父级（根节点）</span>`}</div>
            </div>
            <div class="syfe-afolder__section">
                <h4>子级 <span>${node.children.length}</span></h4>
                <div class="syfe-afolder__chips">${children || `<span class="syfe-afolder__muted">没有子级</span>`}</div>
            </div>
            <div class="syfe-afolder__section">
                <h4>属性</h4>
                ${detailAttrs(node)}
            </div>
            <div class="syfe-afolder__meta">
                <span>创建 ${fmtTime(node.createdMs) || "—"}</span>
                <span>更新 ${fmtTime(node.updatedMs) || "—"}</span>
            </div>
            <div class="syfe-afolder__detailactions">
                <button class="b3-button b3-button--outline" data-action="rename">重命名</button>
                <button class="b3-button b3-button--outline" data-action="make-root" ${node.parents.length ? "" : "disabled"}>设为根</button>
                <button class="b3-button b3-button--outline" data-action="compare">比较差异</button>
                <button class="b3-button b3-button--outline" data-action="copy-link">复制链接</button>
                <button class="b3-button b3-button--outline syfe-afolder__danger" data-action="delete">删除</button>
            </div>
            <div class="syfe-afolder__hint">关系字段：${esc(parentPropertyKey(settings))} / ${esc((settings.childProps || []).join(", "))}。拖动=移动，Ctrl/Cmd+拖动=增加父级。</div>`;
    };

    const renderDetail = () => {
        if (!graph) {
            detailEl.innerHTML = `<div class="syfe-afolder__placeholder">读取文档属性中…</div>`;
            return;
        }
        const node = selected ? nodeOf(selected) : undefined;
        if (!node) {
            const current = getCurrentDocId();
            detailEl.innerHTML = `<div class="syfe-afolder__placeholder">
                从左侧选择一篇文档${current ? "<br>当前文档不在虚拟目录树中" : ""}<br>
                <span class="syfe-afolder__muted">关系来自思源文档属性，不会移动真实文档。</span>
            </div>`;
            return;
        }
        detailEl.innerHTML = detailHtml(node);
        detailEl.querySelectorAll<HTMLElement>("[data-action]").forEach(el => {
            el.addEventListener("click", () => void handleDetailAction(el.dataset.action || "", node));
        });
        detailEl.querySelectorAll<HTMLElement>("[data-chip-id]").forEach(el => {
            el.addEventListener("click", () => {
                const id = el.dataset.chipId || "";
                if (!graph?.nodes.has(id)) return;
                selected = id;
                selectedParent = el.dataset.chipRole === "child" ? node.id : "";
                renderAll();
            });
        });
        detailEl.querySelectorAll<HTMLElement>("[data-remove-parent]").forEach(el => {
            el.addEventListener("click", event => {
                event.stopPropagation();
                const parentId = el.dataset.removeParent || "";
                if (!parentId) return;
                void (async () => {
                    try {
                        await removeNodeFromParent(node.id, parentId, graph as VirtualFolderGraph);
                        showMessage("已从该父级移除", 2200, "info");
                        await load();
                    } catch (error) {
                        showMessage(`移除失败：${(error as Error)?.message || error}`, 4200, "error");
                    }
                })();
            });
        });
    };

    const updateToolbar = () => {
        sortEl.value = sortKey;
        orderEl.textContent = sortOrder === "asc" ? "↑" : "↓";
        orderEl.title = sortOrder === "asc" ? "升序（点击切换为降序）" : "降序（点击切换为升序）";
        relatedEl.checked = settings.relatedOnly;
        const showMap: Record<string, boolean> = {
            search: settings.showSearchHeader,
            group: settings.showGroupButton,
            view: settings.showViewStyleToggle,
            sort: settings.showSortButton,
            filter: settings.showFilterButton,
        };
        host.querySelectorAll<HTMLElement>("[data-afbar-item]").forEach(el => {
            el.style.display = showMap[el.dataset.afbarItem || ""] === false ? "none" : "";
        });
        focusEl.style.display = settings.showFocusActiveFileButton ? "" : "none";
        expandEl.style.display = settings.showExpandAllButton ? "" : "none";
        collapseEl.style.display = settings.showCollapseAllButton ? "" : "none";
        newRootEl.style.display = settings.showCreateNoteButton ? "" : "none";
        host.querySelectorAll<HTMLElement>("[data-view]").forEach(el => {
            el.classList.toggle("is-active", el.dataset.view === viewStyle);
        });
        renderGroupSelect();
    };

    const renderGroupSelect = () => {
        groupEl.innerHTML = `<option value="">全部文档</option>` +
            settings.groups.map(group => `<option value="${esc(group.id)}">${esc(group.name)} (${group.roots.length})</option>`).join("") +
            `<option value="__manage__">管理分组…</option>`;
        groupEl.value = settings.groups.some(group => group.id === activeGroupId) ? activeGroupId : "";
        if (!settings.groups.some(group => group.id === activeGroupId)) activeGroupId = "";
    };

    const renderAll = () => {
        renderStats();
        if (viewStyle === "column") renderColumns();
        else renderTree();
        renderDetail();
        updateToolbar();
        footEl.textContent = `${parentPropertyKey(settings)} / ${(settings.childProps || []).join(", ")} · 拖动文档到另一个文档=移动；Ctrl/Cmd+拖动=增加父级；双击打开`;
    };

    const load = async () => {
        if (loading || migrating) return;
        loading = true;
        refreshEl.disabled = true;
        statusText = "正在读取思源文档属性…";
        renderStats();
        mainEl.innerHTML = `<div class="syfe-afolder__placeholder">读取 blocks.ial 属性中…</div>`;
        detailEl.innerHTML = `<div class="syfe-afolder__placeholder">读取中…</div>`;
        try {
            settings = readVirtualFolderSettings(plugin);
            graph = await scanSiYuanVirtualFolderGraph(plugin);
            try { (plugin as any).__syfeAfGraph = graph; } catch { /* 仅诊断缓存 */ }
            const group = activeGroup();
            if (group?.viewStyle) viewStyle = group.viewStyle;
            if (group?.sortKey) sortKey = group.sortKey;
            if (group?.sortOrder) sortOrder = group.sortOrder;
            const current = getCurrentDocId();
            if (!selected || !graph.nodes.has(selected)) {
                selected = current && graph.nodes.has(current) ? current : "";
            }
            if (!selected) selected = visibleRoots()[0] || "";
            if (!settings.showHidden && selected && nodeOf(selected)?.hidden) selected = "";
            selectedParent = selected ? nodeOf(selected)?.parents[0] || "" : "";
            expandAncestors(selected);
            if (selected && nodeOf(selected)) {
                for (const parent of nodeOf(selected)?.parents || []) collapsed.delete(parent);
                if (settings.autoExpandChildren) {
                    const selectedNode = nodeOf(selected);
                    collapsed.delete(selected);
                    for (const childId of selectedNode?.children || []) {
                        if ((nodeOf(childId)?.children.length || 0) > 0) collapsed.delete(childId);
                    }
                }
            }
            statusText = "";
            renderAll();
            requestAnimationFrame(() => revealSelected());
        } catch (error) {
            statusText = `扫描失败：${(error as Error)?.message || String(error)}`;
            renderStats();
            mainEl.innerHTML = `<div class="syfe-afolder__placeholder">无法读取虚拟目录树<br><span class="syfe-afolder__muted">${esc((error as Error)?.message || String(error))}</span></div>`;
        } finally {
            loading = false;
            refreshEl.disabled = false;
        }
    };

    const revealSelected = (force = false) => {
        if (!selected || (!force && !settings.autoScrollToActiveFile)) return;
        const rows = mainEl.querySelectorAll<HTMLElement>(`.syfe-afolder__node[data-id="${selected}"]`);
        const row = Array.from(rows).find(el => (el.dataset.parent || "") === selectedParent) || rows[0];
        if (!row) return;
        const rowRect = row.getBoundingClientRect();
        const mainRect = mainEl.getBoundingClientRect();
        if (rowRect.top < mainRect.top || rowRect.bottom > mainRect.bottom) {
            mainEl.scrollTop += Math.round(rowRect.top - mainRect.top - 40);
        }
    };

    const expandAncestors = (id: string) => {
        if (!graph || !id) return;
        let current = id;
        const seen = new Set<string>();
        while (current && !seen.has(current)) {
            seen.add(current);
            const node = graph.nodes.get(current);
            if (!node) break;
            for (const parent of node.parents) {
                collapsed.delete(parent);
                current = parent;
            }
            if (!node.parents.length) break;
        }
    };

    const selectNode = (id: string, parentId = "") => {
        const node = nodeOf(id);
        if (!node) return;
        selected = id;
        selectedParent = parentId || (query ? node.parents[0] || "" : "");
        renderAll();
    };

    const openDoc = (id: string) => {
        if (!id) return;
        openSiyuanLink(id, plugin?.app);
    };

    const compareNode = async (node: VirtualFolderNode): Promise<void> => {
        const target = await pickLinkTarget({kind: "doc", title: "选择要比较的文档", initial: node.title});
        if (!target) return;
        if (target.id === node.id) {
            showMessage("请选择另一篇文档", 2500, "info");
            return;
        }
        // 同一篇文档在交换左右/重新比较时只导出一次,避免反复打内核
        const cache = new Map<string, string>();
        const load = async (id: string): Promise<string> => {
            const hit = cache.get(id);
            if (hit !== undefined) return hit;
            const res = await exportMdContent(id);
            const text = String(res?.content ?? "");
            cache.set(id, text);
            return text;
        };
        openTextDiffDialog({
            title: `比较 · ${node.title} ↔ ${target.label}`,
            subtitle: "两侧均为思源文档导出的 Markdown（只读，不会修改文档）",
            left: {label: node.title, detail: node.hpath || node.id, load: () => load(node.id)},
            right: {label: target.label, detail: target.detail || target.id, load: () => load(target.id)},
        });
    };

    const handleDetailAction = async (action: string, node: VirtualFolderNode) => {
        if (!graph) return;
        if (action === "open") {
            openDoc(node.id);
        } else if (action === "compare") {
            await compareNode(node);
        } else if (action === "new-child") {
            const title = await promptText("新建子文档", "未命名文档", "文档标题");
            if (title === null) return;
            try {
                const result = await createVirtualChild(node.id, title, graph);
                await load();
                if (graph.nodes.has(result.id)) selectNode(result.id, nodeOf(result.id)?.parents[0] || "");
                else showMessage("已创建，但扫描索引尚未刷新，请点刷新", 3800, "info");
                openDoc(result.id);
            } catch (error) {
                showMessage(`创建失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        } else if (action === "add-parent") {
            const target = await pickLinkTarget({kind: "doc", title: "选择要添加的父文档", initial: node.title});
            if (!target) return;
            try {
                await setNodeParents(node.id, [target.id], graph, "add");
                showMessage("已增加父级", 2200, "info");
                await load();
            } catch (error) {
                showMessage(`操作失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        } else if (action === "rename") {
            const title = await promptText("重命名文档", node.title, "新的文档标题");
            if (title === null) return;
            try {
                await renameVirtualNode(node.id, title);
                await load();
            } catch (error) {
                showMessage(`重命名失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        } else if (action === "make-root") {
            try {
                await makeNodeRoot(node.id, graph);
                showMessage("已设为根节点", 2200, "info");
                await load();
            } catch (error) {
                showMessage(`操作失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        } else if (action === "copy-link") {
            const text = `[${node.title}](siyuan://blocks/${node.id})`;
            const ok = await copyText(text);
            showMessage(ok ? "已复制文档链接" : "复制失败", 2200, ok ? "info" : "error");
        } else if (action === "delete") {
            const ok = await confirmAction("删除文档", `确定删除「${node.title}」？文档会进入思源删除流程，无法从虚拟目录树撤销。`, "删除");
            if (!ok) return;
            try {
                await deleteVirtualNode(node.id, graph);
                selected = "";
                await load();
                showMessage("已删除", 2200, "info");
            } catch (error) {
                showMessage(`删除失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        }
    };

    const moveNode = async (sourceId: string, targetId: string, addParent: boolean) => {
        if (!graph || !sourceId || !targetId || sourceId === targetId) return;
        const targetNode = graph.nodes.get(targetId);
        if (!targetNode) return;
        let cursor = targetId;
        const seen = new Set<string>();
        while (cursor && !seen.has(cursor)) {
            seen.add(cursor);
            if (cursor === sourceId) {
                showMessage("不能把文档移动到自己的子树里", 3000, "error");
                return;
            }
            cursor = graph.nodes.get(cursor)?.parents[0] || "";
        }
        try {
            await setNodeParents(sourceId, [targetId], graph, addParent ? "add" : "replace");
            if (settings.expandTargetFolderOnDrop) {
                collapsed.delete(targetId);
                saveUi();
            }
            showMessage(addParent ? "已增加父级" : "已移动", 2200, "info");
            await load();
            selectNode(sourceId, targetId);
        } catch (error) {
            showMessage(`移动失败：${(error as Error)?.message || error}`, 5000, "error");
        }
    };

    const rootDrop = async (sourceId: string) => {
        if (!graph || !sourceId) return;
        try {
            await makeNodeRoot(sourceId, graph);
            showMessage("已设为根", 2200, "info");
            await load();
        } catch (error) {
            showMessage(`操作失败：${(error as Error)?.message || error}`, 5000, "error");
        }
    };

    const contextMenu = (event: MouseEvent, id: string, parentId: string) => {
        if (!graph) return;
        const node = nodeOf(id);
        if (!node) return;
        event.preventDefault();
        event.stopPropagation();
        selected = id;
        selectedParent = parentId;
        renderAll();
        const menu = new Menu();
        menu.addItem({icon: "iconOpen", label: "打开", click: () => openDoc(id)});
        menu.addItem({
            icon: "iconOpen",
            label: "在新页签打开",
            click: () => {
                try {
                    const result: any = openTab({app: plugin?.app, doc: {id}});
                    if (result && typeof result.catch === "function") result.catch(() => openDoc(id));
                } catch {
                    openDoc(id);
                }
            },
        });
        menu.addSeparator();
        menu.addItem({
            icon: "iconAdd",
            label: "新建子文档…",
            click: () => void handleDetailAction("new-child", node),
        });
        menu.addItem({
            icon: "iconEdit",
            label: "重命名…",
            click: () => void handleDetailAction("rename", node),
        });
        menu.addItem({
            icon: "iconLink",
            label: "设置父级…",
            click: () => {
                void (async () => {
                    const target = await pickLinkTarget({kind: "doc", title: "选择父文档", initial: node.title});
                    if (!target || !graph) return;
                    try {
                        await setNodeParents(id, [target.id], graph, "replace");
                        showMessage("父级已更新", 2200, "info");
                        await load();
                    } catch (error) {
                        showMessage(`操作失败：${(error as Error)?.message || error}`, 5000, "error");
                    }
                })();
            },
        });
        menu.addItem({
            icon: "iconAdd",
            label: "添加父级…",
            click: () => void handleDetailAction("add-parent", node),
        });
        if (parentId && parentId !== "__hidden__") {
            menu.addItem({
                icon: "iconClose",
                label: "从当前父级移除",
                click: () => {
                    void (async () => {
                        try {
                            await removeNodeFromParent(id, parentId, graph as VirtualFolderGraph);
                            showMessage("已从当前父级移除", 2200, "info");
                            await load();
                        } catch (error) {
                            showMessage(`操作失败：${(error as Error)?.message || error}`, 5000, "error");
                        }
                    })();
                },
            });
        }
        if (node.parents.length) {
            menu.addItem({
                icon: "iconUp",
                label: "设为根节点",
                click: () => void handleDetailAction("make-root", node),
            });
        }
        menu.addSeparator();
        menu.addItem({
            icon: "iconCopy",
            label: "复制文档链接",
            click: () => void handleDetailAction("copy-link", node),
        });
        menu.addItem({
            icon: "iconHistory",
            label: "比较差异…",
            click: () => void compareNode(node),
        });
        menu.addItem({
            icon: "iconTrashcan",
            label: "删除文档…",
            click: () => void handleDetailAction("delete", node),
        });
        menu.open({x: event.clientX, y: event.clientY});
    };

    const clearDropMarks = () => {
        mainEl.querySelectorAll(".is-drop, .is-drop-copy").forEach(el => el.classList.remove("is-drop", "is-drop-copy"));
    };

    const handleTreeEvent = (event: MouseEvent, columnMode: boolean) => {
        const target = event.target as HTMLElement;
        const remove = target.closest<HTMLElement>("[data-remove-parent]");
        if (remove) {
            event.stopPropagation();
            return;
        }
        const toggle = target.closest<HTMLElement>("[data-toggle]");
        if (toggle) {
            event.stopPropagation();
            const id = toggle.dataset.toggle || "";
            if (!id) return;
            if (collapsed.has(id)) collapsed.delete(id);
            else collapsed.add(id);
            saveUi();
            renderTree();
            return;
        }
        const name = target.closest<HTMLElement>("[data-select]");
        const row = target.closest<HTMLElement>("[data-id]");
        const id = name?.dataset.select || row?.dataset.id || "";
        if (!id) return;
        const parentId = row?.dataset.parent || "";
        if (columnMode) {
            const columnIndex = Number(row?.dataset.column || 0);
            selected = id;
            selectedParent = parentId;
            const node = nodeOf(id);
            columnPath = columnPath.slice(0, columnIndex);
            if (node?.children.length) columnPath.push(id);
            renderAll();
        } else {
            selectNode(id, parentId);
        }
    };

    const focusMainSelection = () => {
        try { mainEl.focus({preventScroll: true}); } catch { mainEl.focus(); }
        requestAnimationFrame(() => revealSelected(true));
    };

    const selectRowElement = (row: HTMLElement) => {
        const id = row.dataset.id || "";
        const parentId = row.dataset.parent || "";
        if (!id) return;
        if (viewStyle === "column" && row.classList.contains("syfe-afolder__node--column")) {
            const columnIndex = Number(row.dataset.column || 0);
            selected = id;
            selectedParent = parentId;
            const node = nodeOf(id);
            columnPath = columnPath.slice(0, columnIndex);
            if (node?.children.length) columnPath.push(id);
            renderAll();
        } else {
            selectNode(id, parentId);
        }
        focusMainSelection();
    };

    mainEl.addEventListener("click", event => handleTreeEvent(event as MouseEvent, viewStyle === "column"));
    mainEl.addEventListener("keydown", event => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
        const key = event.key;
        const list = Array.from(mainEl.querySelectorAll<HTMLElement>(".syfe-afolder__node[data-id]"));
        if (!list.length) return;
        const activeIndex = (): number => {
            const exact = list.findIndex(r => (r.dataset.id || "") === selected && (r.dataset.parent || "") === selectedParent);
            if (exact >= 0) return exact;
            return list.findIndex(r => (r.dataset.id || "") === selected);
        };
        const moveTo = (index: number) => {
            const row = list[Math.max(0, Math.min(list.length - 1, index))];
            if (!row) return;
            event.preventDefault();
            selectRowElement(row);
        };
        if (key === "ArrowDown") {
            const index = activeIndex();
            moveTo(index < 0 ? 0 : index + 1);
            return;
        }
        if (key === "ArrowUp") {
            const index = activeIndex();
            moveTo(index < 0 ? 0 : index - 1);
            return;
        }
        if (key === "Home") { moveTo(0); return; }
        if (key === "End") { moveTo(list.length - 1); return; }
        if (key === "Enter") {
            if (!selected) return;
            event.preventDefault();
            openDoc(selected);
            return;
        }
        if (key === " ") {
            if (!selected) return;
            const node = nodeOf(selected);
            if (!node?.children.length) return;
            event.preventDefault();
            if (collapsed.has(selected)) collapsed.delete(selected);
            else collapsed.add(selected);
            saveUi();
            renderAll();
            focusMainSelection();
            return;
        }
        if (query || viewStyle !== "tree") return;
        if (key === "ArrowRight") {
            if (!selected) return;
            const node = nodeOf(selected);
            if (!node?.children.length) return;
            event.preventDefault();
            if (collapsed.has(selected)) {
                collapsed.delete(selected);
                saveUi();
                renderAll();
                focusMainSelection();
            } else {
                const child = list.find(r => (r.dataset.id || "") === node.children[0] && (r.dataset.parent || "") === selected);
                if (child) selectRowElement(child);
            }
            return;
        }
        if (key === "ArrowLeft") {
            if (!selected) return;
            const node = nodeOf(selected);
            if (!node) return;
            event.preventDefault();
            if (node.children.length && !collapsed.has(selected)) {
                collapsed.add(selected);
                saveUi();
                renderAll();
                focusMainSelection();
                return;
            }
            const parentId = node.parents.find(pid => list.some(r => (r.dataset.id || "") === pid));
            if (!parentId) return;
            const parentRow = list.find(r => (r.dataset.id || "") === parentId);
            if (!parentRow) return;
            selectRowElement(parentRow);
        }
    });
    mainEl.addEventListener("dblclick", event => {
        const target = event.target as HTMLElement;
        if (target.closest("[data-toggle]") || target.closest("[data-remove-parent]")) return;
        const row = target.closest<HTMLElement>("[data-id]");
        if (row?.dataset.id) openDoc(row.dataset.id);
    });
    mainEl.addEventListener("contextmenu", event => {
        const target = event.target as HTMLElement;
        if (target.closest("[data-toggle]")) return;
        const row = target.closest<HTMLElement>("[data-id]");
        if (row?.dataset.id) contextMenu(event, row.dataset.id, row.dataset.parent || "");
    });
    mainEl.addEventListener("dragstart", event => {
        const target = event.target as HTMLElement;
        const row = target.closest<HTMLElement>("[data-id]");
        if (!row?.dataset.id) return;
        const payload = JSON.stringify({id: row.dataset.id});
        event.dataTransfer?.setData("application/x-syfe-afolder", payload);
        event.dataTransfer?.setData("text/plain", payload);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copyMove";
    });
    mainEl.addEventListener("dragover", event => {
        const target = event.target as HTMLElement;
        const row = target.closest<HTMLElement>("[data-id]");
        const drop = target.closest<HTMLElement>("#syfe-afolder-rootdrop");
        if (!row && !drop) return;
        event.preventDefault();
        clearDropMarks();
        if (drop) drop.classList.add("is-drop");
        else if (row) row.classList.add(event.ctrlKey || event.metaKey ? "is-drop-copy" : "is-drop");
        if (event.dataTransfer) event.dataTransfer.dropEffect = event.ctrlKey || event.metaKey ? "copy" : "move";
    });
    mainEl.addEventListener("dragleave", event => {
        const target = event.target as HTMLElement;
        if (!target.closest("[data-id]") && !target.closest("#syfe-afolder-rootdrop")) return;
        clearDropMarks();
    });
    mainEl.addEventListener("drop", event => {
        const target = event.target as HTMLElement;
        const row = target.closest<HTMLElement>("[data-id]");
        const drop = target.closest<HTMLElement>("#syfe-afolder-rootdrop");
        if (!row && !drop) return;
        event.preventDefault();
        clearDropMarks();
        let sourceId = "";
        try {
            const raw = event.dataTransfer?.getData("application/x-syfe-afolder")
                || event.dataTransfer?.getData("text/plain") || "";
            sourceId = String(JSON.parse(raw)?.id || "");
        } catch {
            sourceId = "";
        }
        if (!sourceId) return;
        if (drop) {
            void rootDrop(sourceId);
            return;
        }
        if (row?.dataset.id) void moveNode(sourceId, row.dataset.id, event.ctrlKey || event.metaKey);
    });
    mainEl.addEventListener("dragend", clearDropMarks);

    searchEl.addEventListener("input", () => {
        query = searchEl.value.trim();
        clearEl.style.display = query ? "inline-flex" : "none";
        renderAll();
    });
    searchEl.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            event.preventDefault();
            if (searchEl.value || query) {
                query = "";
                searchEl.value = "";
                clearEl.style.display = "none";
                renderAll();
            } else {
                searchEl.blur();
            }
            return;
        }
        if (event.key === "ArrowDown") {
            const first = mainEl.querySelector<HTMLElement>(".syfe-afolder__node[data-id]");
            if (!first) return;
            event.preventDefault();
            selectRowElement(first);
        }
    });
    clearEl.addEventListener("click", () => {
        query = "";
        searchEl.value = "";
        clearEl.style.display = "none";
        renderAll();
        searchEl.focus();
    });
    relatedEl.addEventListener("change", () => {
        settings.relatedOnly = relatedEl.checked;
        void saveVirtualFolderSettings(plugin, {relatedOnly: settings.relatedOnly}).catch(() => undefined);
        renderAll();
    });
    sortEl.addEventListener("change", () => {
        sortKey = sortEl.value as VirtualSortKey;
        sortOrder = sortOrderFor(sortKey);
        saveUi();
        renderAll();
    });
    orderEl.addEventListener("click", () => {
        sortOrder = sortOrder === "asc" ? "desc" : "asc";
        saveUi();
        renderAll();
    });
    host.querySelectorAll<HTMLElement>("[data-view]").forEach(el => {
        el.addEventListener("click", () => {
            viewStyle = el.dataset.view === "column" ? "column" : "tree";
            columnPath = [];
            saveUi();
            renderAll();
        });
    });
    groupEl.addEventListener("change", () => {
        if (groupEl.value === "__manage__") {
            groupEl.value = activeGroupId;
            void openGroupsDialog();
            return;
        }
        activeGroupId = groupEl.value;
        const group = activeGroup();
        if (group?.viewStyle) viewStyle = group.viewStyle;
        if (group?.sortKey) sortKey = group.sortKey;
        if (group?.sortOrder) sortOrder = group.sortOrder;
        columnPath = [];
        selected = "";
        saveUi();
        renderAll();
    });
    refreshEl.addEventListener("click", () => void load());
    focusEl.addEventListener("click", () => void focusActiveFile());
    newRootEl.addEventListener("click", () => void createRootDoc());
    expandEl.addEventListener("click", () => {
        collapsed.clear();
        saveUi();
        renderAll();
    });
    collapseEl.addEventListener("click", () => {
        if (!graph) return;
        const next = new Set<string>();
        for (const node of graph.nodes.values()) if (node.children.length) next.add(node.id);
        collapsed = next;
        saveUi();
        renderAll();
    });
    moreEl.addEventListener("click", event => {
        const rect = moreEl.getBoundingClientRect();
        const menu = new Menu();
        menu.addItem({icon: "iconSettings", label: "虚拟目录树设置…", click: () => void openSettingsDialog()});
        menu.addItem({
            icon: "iconCopy",
            label: "复制诊断信息",
            click: () => {
                void (async () => {
                    const payload = buildVirtualFolderDiagnostics(plugin, graph, settings);
                    const ok = await copyText(JSON.stringify(payload, null, 2));
                    showMessage(ok ? "已复制虚拟目录树诊断信息" : "复制失败", 2400, ok ? "info" : "error");
                })();
            },
        });
        menu.addItem({icon: "iconList", label: "管理分组…", click: () => void openGroupsDialog()});
        menu.addSeparator();
        menu.addItem({icon: "iconAdd", label: "新建根文档…", click: () => void createRootDoc()});
        if (settings.showConversionButton) {
            menu.addItem({
                icon: "iconFolder",
                label: "从物理目录构建关系…",
                click: () => void runMigration("to-virtual"),
            });
            menu.addItem({
                icon: "iconFolder",
                label: "按虚拟树整理物理目录…",
                click: () => void runMigration("to-physical"),
            });
        }
        menu.addSeparator();
        menu.addItem({icon: "iconRefresh", label: "重新扫描", click: () => void load()});
        menu.open({x: rect.left, y: rect.bottom + 4});
    });

    const createRootDoc = async () => {
        if (!graph) return;
        const title = await promptText("新建根文档", "未命名文档", "文档标题");
        if (title === null) return;
        try {
            const result = await createVirtualRoot(title, graph);
            await load();
            if (graph.nodes.has(result.id)) selectNode(result.id, nodeOf(result.id)?.parents[0] || "");
            openDoc(result.id);
        } catch (error) {
            showMessage(`创建失败：${(error as Error)?.message || error}`, 5000, "error");
        }
    };

    const runMigration = async (kind: "to-virtual" | "to-physical") => {
        if (!graph || migrating) return;
        const ok = await confirmAction(
            kind === "to-virtual" ? "从物理目录构建关系" : "按虚拟树整理物理目录",
            kind === "to-virtual"
                ? "将按当前思源文档的物理目录层级，为每个文档追加 parent 属性（已有的父级保留，不覆盖）。不会移动任何文档。继续？"
                : "将按当前虚拟树把“只有一个父级”的文档移动到对应父文档下（物理移动，思源会同步更新引用）。多父级、跨笔记本节点会跳过。此操作会改变真实目录结构，继续？",
            kind === "to-virtual" ? "开始构建" : "开始整理",
        );
        if (!ok) return;
        migrating = true;
        try {
            const onProgress = (p: {done: number; total: number; current: string}) => {
                statusText = `${kind === "to-virtual" ? "构建关系" : "整理目录"} ${p.done}/${p.total}：${p.current}`;
                renderStats();
            };
            const result = kind === "to-virtual"
                ? await convertPhysicalToVirtual(graph, {overwrite: false, onProgress})
                : await convertVirtualToPhysical(graph, {onProgress});
            const summary = `完成：更新 ${result.updated}，跳过 ${result.skipped}，失败 ${result.failed}`;
            showMessage(summary + (result.messages.length ? `；${result.messages[0]}` : ""), 6500, result.failed ? "error" : "info");
        } catch (error) {
            showMessage(`迁移失败：${(error as Error)?.message || error}`, 6000, "error");
        } finally {
            migrating = false;
            statusText = "";
            await load();
        }
    };

    const onFactoryReset = async () => {
        settings = readVirtualFolderSettings(plugin);
        viewStyle = settings.viewStyle;
        sortKey = settings.sortKey;
        sortOrder = settings.sortOrder;
        activeGroupId = "";
        collapsed.clear();
        relatedEl.checked = settings.relatedOnly;
        sortEl.value = sortKey;
        renderGroupSelect();
        await load();
    };

    const openSettingsDialog = () => {
        const dialogSettings = new Dialog({
            title: "虚拟目录树设置",
            width: "720px",
            height: "680px",
            content: `<div class="b3-dialog__content syfe-afolder-settings">
                <div class="syfe-afolder-settings__section">
                    <h4>关系属性</h4>
                    <label class="syfe-afolder-settings__row"><span>父级属性名</span>
                        <input class="b3-text-field" id="af-settings-parents" value="${esc(settings.parentProps.join(","))}" placeholder="parent,parents,up,父级">
                    </label>
                    <div class="syfe-afolder-settings__hint">多个属性名用逗号分隔。写入时会自动加 custom- 前缀（如 parent → custom-parent）。</div>
                    <label class="syfe-afolder-settings__row"><span>子级属性名</span>
                        <input class="b3-text-field" id="af-settings-children" value="${esc(settings.childProps.join(","))}" placeholder="children,child,子级">
                    </label>
                </div>
                <div class="syfe-afolder-settings__section">
                    <h4>显示</h4>
                    <label class="syfe-afolder-settings__row"><span>默认视图</span>
                        <select class="b3-select" id="af-settings-view">
                            <option value="tree">树视图</option>
                            <option value="column">列视图</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__row"><span>默认排序</span>
                        <select class="b3-select" id="af-settings-sort">
                            ${SORT_OPTIONS.map(o => `<option value="${o.value}">${esc(o.label)}</option>`).join("")}
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__row"><span>排序方向</span>
                        <select class="b3-select" id="af-settings-order">
                            <option value="asc">升序</option><option value="desc">降序</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-aliases"> 优先显示别名</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-related"> 默认只显示有关系的文档</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-folders"> 文件夹优先排序</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-rainbow"> 彩虹缩进</label>
                    <label class="syfe-afolder-settings__row"><span>彩虹缩进调色板</span>
                        <select class="b3-select" id="af-settings-palette">
                            <option value="classic">经典（默认）</option><option value="pastel">柔和</option><option value="neon">霓虹</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-peritem"> 同级条目轮换缩进颜色</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-autoreveal"> 切换文档时自动定位并展开当前文档</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-remember"> 记住展开/折叠状态</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-startup"> 启动时自动打开虚拟目录树面板</label>
                    <label class="syfe-afolder-settings__row"><span>侧栏打开位置（重载后生效）</span>
                        <select class="b3-select" id="af-settings-openside">
                            <option value="left">左侧栏</option><option value="right">右侧栏</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-icons"> 显示文档图标</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-hidden"> 显示隐藏节点</label>
                    <label class="syfe-afolder-settings__row"><span>重名处理</span>
                        <select class="b3-select" id="af-settings-conflict">
                            <option value="parent">追加父级名称</option><option value="path">追加路径末段</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-barautohide"> 工具栏默认隐藏（指针停到顶部再展开）</label>
                    <label class="syfe-afolder-settings__row"><span>工具栏悬浮展开延迟</span>
                        <input class="b3-text-field" type="number" min="0" max="5000" step="100" id="af-settings-hoverdelay" value="${esc(settings.barHoverDelayMs)}">
                    </label>
                    <div class="syfe-afolder-settings__hint">默认隐藏：进入面板时工具栏是收起的，旁侧保留「工具」小按钮，指针停在工具栏区域或点击小按钮即可展开（停留多少毫秒由上面的延迟决定，默认 500，0 表示立即展开）；展开后静止 3 秒自动收起。取消勾选则工具栏常显。</div>
                </div>
                <div class="syfe-afolder-settings__section">
                    <h4>行为、工具栏与命名</h4>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-autoexpandchildren"> 打开文档时自动展开其子级</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-autoscroll"> 定位当前文档时自动滚动到可见</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-expanddrop"> 拖放到目标文档后自动展开目标</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-cyclewarn"> 显示循环引用提示区</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-searchchildren"> 搜索时附带命中项的子级</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-searchparents"> 搜索时附带命中项的父级</label>
                    <label class="syfe-afolder-settings__row"><span>创建时间属性（逗号分隔）</span>
                        <input class="b3-text-field" id="af-settings-createdprops" value="${esc(settings.customCreatedDateProperties.join(","))}" placeholder="created, ctime">
                    </label>
                    <label class="syfe-afolder-settings__row"><span>更新时间属性（逗号分隔）</span>
                        <input class="b3-text-field" id="af-settings-modifiedprops" value="${esc(settings.customModifiedDateProperties.join(","))}" placeholder="modified, updated, mtime">
                    </label>
                    <label class="syfe-afolder-settings__row"><span>显示名优先级</span>
                        <input class="b3-text-field" id="af-settings-nameorder" value="${esc(settings.displayNameOrder.join(","))}" placeholder="aliases,title,basename 或某个属性名">
                    </label>
                    <label class="syfe-afolder-settings__row"><span>新建根文档默认路径</span>
                        <input class="b3-text-field" id="af-settings-newpath" value="${esc(settings.defaultNewNotePath)}" placeholder="例如 notes/new，留空为笔记本根">
                    </label>
                    <label class="syfe-afolder-settings__row"><span>菜单名称最大长度（0 不截断）</span>
                        <input class="b3-text-field" type="number" min="0" max="200" id="af-settings-maxmenu" value="${esc(settings.maxMenuNameLength)}">
                    </label>
                    <label class="syfe-afolder-settings__row"><span>重名时上下文</span>
                        <select class="b3-select" id="af-settings-conflictnav">
                            <option value="parent">直接父级</option><option value="ancestor">最高祖先</option><option value="none">不追加</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__row"><span>重名分隔形式</span>
                        <select class="b3-select" id="af-settings-conflictsep">
                            <option value="-">短横线（父级 - 名称）</option><option value="brackets">方括号（名称 [父级]）</option>
                        </select>
                    </label>
                    <label class="syfe-afolder-settings__row"><span>重名顺序</span>
                        <select class="b3-select" id="af-settings-conflictorder">
                            <option value="parent-first">上下文在前</option><option value="name-first">名称在前</option>
                        </select>
                    </label>
                    <div class="syfe-afolder-settings__hint">工具栏按钮显隐</div>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showsearch"> 显示搜索框</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showview"> 显示视图切换按钮</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showfocus"> 显示聚焦当前文档按钮</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showconv"> 显示转换命令入口</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showcollapse"> 显示折叠全部按钮</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showexpand"> 显示展开全部按钮</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showsort"> 显示排序控件</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showfilter"> 显示「有关系」过滤</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showgroup"> 显示分组下拉</label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-showcreatenote"> 显示新建根文档按钮</label>
                </div>
                <div class="syfe-afolder-settings__section">
                    <h4>范围与性能</h4>
                    <label class="syfe-afolder-settings__row"><span>排除路径</span>
                        <textarea class="b3-text-field" id="af-settings-excluded" rows="3" placeholder="每行一个路径前缀，例如 journals 或 inbox/草稿"></textarea>
                    </label>
                    <label class="syfe-afolder-settings__row"><span>扫描上限</span>
                        <input class="b3-text-field" type="number" min="100" max="50000" step="100" id="af-settings-maxdocs" value="${esc(settings.maxDocs)}">
                    </label>
                    <label class="syfe-afolder-settings__check"><input type="checkbox" id="af-settings-anonymize"> 诊断导出匿名化标题、路径与别名</label>
                </div>
                <div class="syfe-afolder-settings__section">
                    <h4>分组</h4>
                    <div class="syfe-afolder-settings__grouprow">
                        <span>当前 ${settings.groups.length} 个分组</span>
                        <button class="b3-button b3-button--outline" id="af-settings-groups">管理分组…</button>
                    </div>
                </div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--outline" id="af-settings-reset">恢复默认设置</button>
                <button class="b3-button b3-button--cancel" id="af-settings-cancel">取消</button>
                <button class="b3-button b3-button--text" id="af-settings-save">保存并重新扫描</button>
            </div>`,
        });
        const el = dialogSettings.element;
        const parentInput = el.querySelector("#af-settings-parents") as HTMLInputElement;
        const childInput = el.querySelector("#af-settings-children") as HTMLInputElement;
        const viewSelect = el.querySelector("#af-settings-view") as HTMLSelectElement;
        const sortSelect = el.querySelector("#af-settings-sort") as HTMLSelectElement;
        const orderSelect = el.querySelector("#af-settings-order") as HTMLSelectElement;
        const aliases = el.querySelector("#af-settings-aliases") as HTMLInputElement;
        const related = el.querySelector("#af-settings-related") as HTMLInputElement;
        const folders = el.querySelector("#af-settings-folders") as HTMLInputElement;
        const rainbow = el.querySelector("#af-settings-rainbow") as HTMLInputElement;
        const palette = el.querySelector("#af-settings-palette") as HTMLSelectElement;
        const perItem = el.querySelector("#af-settings-peritem") as HTMLInputElement;
        const autoReveal = el.querySelector("#af-settings-autoreveal") as HTMLInputElement;
        const remember = el.querySelector("#af-settings-remember") as HTMLInputElement;
        const startup = el.querySelector("#af-settings-startup") as HTMLInputElement;
        const openSide = el.querySelector("#af-settings-openside") as HTMLSelectElement;
        const anonymize = el.querySelector("#af-settings-anonymize") as HTMLInputElement;
        const icons = el.querySelector("#af-settings-icons") as HTMLInputElement;
        const hidden = el.querySelector("#af-settings-hidden") as HTMLInputElement;
        const conflict = el.querySelector("#af-settings-conflict") as HTMLSelectElement;
        const excluded = el.querySelector("#af-settings-excluded") as HTMLTextAreaElement;
        const maxDocs = el.querySelector("#af-settings-maxdocs") as HTMLInputElement;
        const hoverDelay = el.querySelector("#af-settings-hoverdelay") as HTMLInputElement;
        const barAutoHide = el.querySelector("#af-settings-barautohide") as HTMLInputElement;
        const autoExpandChildren = el.querySelector("#af-settings-autoexpandchildren") as HTMLInputElement;
        const autoScroll = el.querySelector("#af-settings-autoscroll") as HTMLInputElement;
        const expandDrop = el.querySelector("#af-settings-expanddrop") as HTMLInputElement;
        const cycleWarn = el.querySelector("#af-settings-cyclewarn") as HTMLInputElement;
        const searchChildren = el.querySelector("#af-settings-searchchildren") as HTMLInputElement;
        const searchParents = el.querySelector("#af-settings-searchparents") as HTMLInputElement;
        const createdProps = el.querySelector("#af-settings-createdprops") as HTMLInputElement;
        const modifiedProps = el.querySelector("#af-settings-modifiedprops") as HTMLInputElement;
        const nameOrder = el.querySelector("#af-settings-nameorder") as HTMLInputElement;
        const newPath = el.querySelector("#af-settings-newpath") as HTMLInputElement;
        const maxMenu = el.querySelector("#af-settings-maxmenu") as HTMLInputElement;
        const conflictNav = el.querySelector("#af-settings-conflictnav") as HTMLSelectElement;
        const conflictSep = el.querySelector("#af-settings-conflictsep") as HTMLSelectElement;
        const conflictOrder = el.querySelector("#af-settings-conflictorder") as HTMLSelectElement;
        const showSearch = el.querySelector("#af-settings-showsearch") as HTMLInputElement;
        const showView = el.querySelector("#af-settings-showview") as HTMLInputElement;
        const showFocus = el.querySelector("#af-settings-showfocus") as HTMLInputElement;
        const showConv = el.querySelector("#af-settings-showconv") as HTMLInputElement;
        const showCollapse = el.querySelector("#af-settings-showcollapse") as HTMLInputElement;
        const showExpand = el.querySelector("#af-settings-showexpand") as HTMLInputElement;
        const showSort = el.querySelector("#af-settings-showsort") as HTMLInputElement;
        const showFilter = el.querySelector("#af-settings-showfilter") as HTMLInputElement;
        const showGroup = el.querySelector("#af-settings-showgroup") as HTMLInputElement;
        const showCreateNote = el.querySelector("#af-settings-showcreatenote") as HTMLInputElement;
        autoExpandChildren.checked = settings.autoExpandChildren;
        autoScroll.checked = settings.autoScrollToActiveFile;
        expandDrop.checked = settings.expandTargetFolderOnDrop;
        cycleWarn.checked = settings.showCycleWarning;
        searchChildren.checked = settings.searchShowChildren;
        searchParents.checked = settings.searchShowParents;
        conflictNav.value = settings.namingConflictStrategy;
        conflictSep.value = settings.namingConflictSeparator;
        conflictOrder.value = settings.namingConflictOrder;
        showSearch.checked = settings.showSearchHeader;
        showView.checked = settings.showViewStyleToggle;
        showFocus.checked = settings.showFocusActiveFileButton;
        showConv.checked = settings.showConversionButton;
        showCollapse.checked = settings.showCollapseAllButton;
        showExpand.checked = settings.showExpandAllButton;
        showSort.checked = settings.showSortButton;
        showFilter.checked = settings.showFilterButton;
        showGroup.checked = settings.showGroupButton;
        showCreateNote.checked = settings.showCreateNoteButton;
        createdProps.value = settings.customCreatedDateProperties.join(",");
        modifiedProps.value = settings.customModifiedDateProperties.join(",");
        nameOrder.value = settings.displayNameOrder.join(",");
        newPath.value = settings.defaultNewNotePath;
        maxMenu.value = String(settings.maxMenuNameLength);
        viewSelect.value = settings.viewStyle;
        sortSelect.value = settings.sortKey;
        orderSelect.value = settings.sortOrder;
        aliases.checked = settings.showAliases;
        related.checked = settings.relatedOnly;
        folders.checked = settings.foldersFirst;
        rainbow.checked = settings.rainbowIndents;
        palette.value = settings.rainbowPalette;
        perItem.checked = settings.perItemColors;
        autoReveal.checked = settings.autoRevealActive;
        remember.checked = settings.rememberExpanded;
        startup.checked = settings.startupOpen;
        openSide.value = settings.openSide;
        anonymize.checked = settings.anonymizeDebugExport;
        icons.checked = settings.showIcons;
        hidden.checked = settings.showHidden;
        barAutoHide.checked = settings.barAutoHide;
        hoverDelay.disabled = !settings.barAutoHide;
        barAutoHide.addEventListener("change", () => {
            hoverDelay.disabled = !barAutoHide.checked;
        });
        conflict.value = settings.conflictStyle;
        excluded.value = settings.excludedPaths.join("\n");
        el.querySelector("#af-settings-cancel")?.addEventListener("click", () => dialogSettings.destroy());
        el.querySelector("#af-settings-reset")?.addEventListener("click", () => {
            void (async () => {
                const ok = await confirmAction(
                    "恢复默认设置",
                    "将所有虚拟目录树设置恢复为默认值（包含属性名、显示、排序、分组、排除路径等）。只影响插件设置，不会修改任何文档、正文或属性。",
                    "恢复默认",
                );
                if (!ok) return;
                try {
                    await resetVirtualFolderSettings(plugin);
                    try {
                        const res = plugin?.saveData?.(UI_KEY, {});
                        if (res && typeof res.catch === "function") res.catch(() => undefined);
                    } catch { /* 忽略 */ }
                    dialogSettings.destroy();
                    await onFactoryReset?.();
                    showMessage("已恢复虚拟目录树默认设置", 2600, "info");
                } catch (error) {
                    showMessage(`恢复默认失败：${(error as Error)?.message || error}`, 5000, "error");
                }
            })();
        });
        el.querySelector("#af-settings-groups")?.addEventListener("click", () => void openGroupsDialog());
        el.querySelector("#af-settings-save")?.addEventListener("click", () => {
            void (async () => {
                const patch: VirtualFolderPatch = {
                    parentProps: splitText(parentInput.value, ["parent", "parents", "up", "父级"]),
                    childProps: splitText(childInput.value, ["children", "child", "子级"]),
                    showAliases: aliases.checked,
                    relatedOnly: related.checked,
                    viewStyle: viewSelect.value === "column" ? "column" : "tree",
                    sortKey: sortSelect.value as VirtualSortKey,
                    sortOrder: orderSelect.value === "desc" ? "desc" : "asc",
                    foldersFirst: folders.checked,
                    rainbowIndents: rainbow.checked,
                    showIcons: icons.checked,
                    showHidden: hidden.checked,
                    conflictStyle: conflict.value === "path" ? "path" : "parent",
                    excludedPaths: splitText(excluded.value, []),
                    maxDocs: Math.max(100, Math.min(50000, Number(maxDocs.value) || 5000)),
                    barAutoHide: barAutoHide.checked,
                    barHoverDelayMs: Number.isFinite(Number(hoverDelay.value))
                        ? Math.max(0, Math.min(5000, Math.floor(Number(hoverDelay.value))))
                        : 500,
                    rainbowPalette: palette.value === "pastel" || palette.value === "neon" ? palette.value : "classic",
                    perItemColors: perItem.checked,
                    autoRevealActive: autoReveal.checked,
                    rememberExpanded: remember.checked,
                    startupOpen: startup.checked,
                    openSide: openSide.value === "right" ? "right" : "left",
                    anonymizeDebugExport: anonymize.checked,
                    autoExpandChildren: autoExpandChildren.checked,
                    autoScrollToActiveFile: autoScroll.checked,
                    expandTargetFolderOnDrop: expandDrop.checked,
                    showCycleWarning: cycleWarn.checked,
                    searchShowChildren: searchChildren.checked,
                    searchShowParents: searchParents.checked,
                    customCreatedDateProperties: splitText(createdProps.value, []),
                    customModifiedDateProperties: splitText(modifiedProps.value, []),
                    displayNameOrder: splitText(nameOrder.value, ["aliases", "title", "basename"]),
                    defaultNewNotePath: newPath.value.trim(),
                    maxMenuNameLength: Math.max(0, Math.min(200, Math.round(Number(maxMenu.value) || 0))),
                    namingConflictStrategy: conflictNav.value === "ancestor" || conflictNav.value === "none" ? conflictNav.value : "parent",
                    namingConflictSeparator: conflictSep.value === "brackets" ? "brackets" : "-",
                    namingConflictOrder: conflictOrder.value === "name-first" ? "name-first" : "parent-first",
                    showSearchHeader: showSearch.checked,
                    showViewStyleToggle: showView.checked,
                    showFocusActiveFileButton: showFocus.checked,
                    showConversionButton: showConv.checked,
                    showCollapseAllButton: showCollapse.checked,
                    showExpandAllButton: showExpand.checked,
                    showSortButton: showSort.checked,
                    showFilterButton: showFilter.checked,
                    showGroupButton: showGroup.checked,
                    showCreateNoteButton: showCreateNote.checked,
                };
                try {
                    settings = await saveVirtualFolderSettings(plugin, patch);
                    viewStyle = settings.viewStyle;
                    sortKey = settings.sortKey;
                    sortOrder = settings.sortOrder;
                    activeGroupId = "";
                    dialogSettings.destroy();
                    await load();
                    showMessage("设置已保存", 2200, "info");
                } catch (error) {
                    showMessage(`保存失败：${(error as Error)?.message || error}`, 5000, "error");
                }
            })();
        });
    };

    const chooseGroupRoots = (initial: string[]): Promise<string[] | null> => new Promise(resolve => {
        let done = false;
        const selectedRoots = new Set(initial.filter(Boolean));
        const dialogRoots = new Dialog({
            title: "选择分组根文档",
            width: "680px",
            height: "640px",
            content: `<div class="b3-dialog__content syfe-afolder-group-picker">
                <input class="b3-text-field fn__block" id="af-roots-search" placeholder="搜索文档标题、路径或别名…">
                <div class="syfe-afolder-group-picker__bar">
                    <span id="af-roots-count">已选 ${selectedRoots.size}</span>
                    <button class="b3-button b3-button--text" id="af-roots-all">全选当前结果</button>
                    <button class="b3-button b3-button--text" id="af-roots-none">清空</button>
                </div>
                <div class="syfe-afolder-group-picker__list" id="af-roots-list"></div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="af-roots-cancel">取消</button>
                <button class="b3-button b3-button--text" id="af-roots-ok">确定</button>
            </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(null);
            },
        });
        const el = dialogRoots.element;
        const search = el.querySelector("#af-roots-search") as HTMLInputElement;
        const list = el.querySelector("#af-roots-list") as HTMLElement;
        const count = el.querySelector("#af-roots-count") as HTMLElement;
        let visibleIds: string[] = [];
        const finish = (value: string[] | null) => {
            if (done) return;
            done = true;
            dialogRoots.destroy();
            resolve(value);
        };
        const render = () => {
            if (!graph) return;
            const needle = search.value.trim().toLowerCase();
            visibleIds = [...graph.nodes.values()]
                .filter(node => !needle || [node.title, node.hpath, ...node.alias].join("\n").toLowerCase().includes(needle))
                .sort((a, b) => a.title.localeCompare(b.title, "zh-CN"))
                .slice(0, 500)
                .map(node => node.id);
            list.innerHTML = visibleIds.length ? visibleIds.map(id => {
                const node = graph?.nodes.get(id);
                if (!node) return "";
                return `<label class="syfe-afolder-group-picker__row">
                    <input type="checkbox" data-root-id="${esc(id)}" ${selectedRoots.has(id) ? "checked" : ""}>
                    <span class="syfe-afolder-group-picker__title">${esc(displayName(node))}</span>
                    <span class="syfe-afolder-group-picker__path">${esc(shortPath(node.hpath))}</span>
                </label>`;
            }).join("") : `<div class="syfe-afolder__placeholder">没有匹配的文档</div>`;
            count.textContent = `已选 ${selectedRoots.size}`;
        };
        list.addEventListener("change", event => {
            const input = (event.target as HTMLElement).closest<HTMLInputElement>("[data-root-id]");
            if (!input) return;
            if (input.checked) selectedRoots.add(input.dataset.rootId || "");
            else selectedRoots.delete(input.dataset.rootId || "");
            count.textContent = `已选 ${selectedRoots.size}`;
        });
        search.addEventListener("input", render);
        el.querySelector("#af-roots-all")?.addEventListener("click", () => {
            for (const id of visibleIds) selectedRoots.add(id);
            render();
        });
        el.querySelector("#af-roots-none")?.addEventListener("click", () => {
            selectedRoots.clear();
            render();
        });
        el.querySelector("#af-roots-cancel")?.addEventListener("click", () => finish(null));
        el.querySelector("#af-roots-ok")?.addEventListener("click", () => finish([...selectedRoots]));
        render();
    });

    const openGroupsDialog = async () => {
        const dialogGroups = new Dialog({
            title: "虚拟目录树分组",
            width: "620px",
            height: "600px",
            content: `<div class="b3-dialog__content syfe-afolder-groups">
                <div class="syfe-afolder-groups__head">
                    <div>分组把多个根文档收进一个视图，根文档的子树共享排序和列视图。</div>
                    <button class="b3-button b3-button--outline" id="af-groups-new">新建分组</button>
                </div>
                <div class="syfe-afolder-groups__list" id="af-groups-list"></div>
            </div>`,
        });
        const el = dialogGroups.element;
        const list = el.querySelector("#af-groups-list") as HTMLElement;
        const render = () => {
            list.innerHTML = settings.groups.length ? settings.groups.map(group =>
                `<div class="syfe-afolder-groups__row" data-group-id="${esc(group.id)}">
                    <div class="syfe-afolder-groups__main">
                        <b>${esc(group.name)}</b>
                        <span>${group.roots.length} 个根${group.viewStyle ? ` · ${group.viewStyle === "column" ? "列视图" : "树视图"}` : ""}</span>
                    </div>
                    <button class="b3-button b3-button--text" data-edit-group="${esc(group.id)}">编辑</button>
                    <button class="b3-button b3-button--text syfe-afolder__danger" data-delete-group="${esc(group.id)}">删除</button>
                </div>`,
            ).join("") : `<div class="syfe-afolder__placeholder">还没有分组。新建一个分组，把多个根文档组织成一个视图。</div>`;
            list.querySelectorAll<HTMLElement>("[data-edit-group]").forEach(button => {
                button.addEventListener("click", () => {
                    const group = settings.groups.find(g => g.id === button.dataset.editGroup);
                    if (group) void editGroup(group);
                });
            });
            list.querySelectorAll<HTMLElement>("[data-delete-group]").forEach(button => {
                button.addEventListener("click", () => {
                    const group = settings.groups.find(g => g.id === button.dataset.deleteGroup);
                    if (group) void deleteGroup(group);
                });
            });
        };
        const editGroup = async (group: VirtualFolderGroup | null) => {
            const name = await promptText(group ? "编辑分组" : "新建分组", group?.name || "", "分组名称，例如：项目 / 阅读");
            if (name === null) return;
            const roots = await chooseGroupRoots(group?.roots || []);
            if (roots === null) return;
            const next = settings.groups.slice();
            const id = group?.id || `g${Date.now().toString(36)}`;
            const item: VirtualFolderGroup = {
                id,
                name,
                roots: [...new Set(roots)],
                sortKey: group?.sortKey,
                sortOrder: group?.sortOrder,
                viewStyle: group?.viewStyle,
            };
            const index = next.findIndex(g => g.id === id);
            if (index >= 0) next[index] = item;
            else next.push(item);
            try {
                settings = await saveVirtualFolderSettings(plugin, {groups: next});
                activeGroupId = id;
                render();
                renderGroupSelect();
                renderAll();
                showMessage("分组已保存", 2200, "info");
            } catch (error) {
                showMessage(`保存分组失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        };
        const deleteGroup = async (group: VirtualFolderGroup) => {
            const ok = await confirmAction("删除分组", `删除分组「${group.name}」？只删除视图，不会改动任何文档属性。`, "删除");
            if (!ok) return;
            const next = settings.groups.filter(g => g.id !== group.id);
            try {
                settings = await saveVirtualFolderSettings(plugin, {groups: next});
                if (activeGroupId === group.id) activeGroupId = "";
                render();
                renderGroupSelect();
                renderAll();
            } catch (error) {
                showMessage(`删除分组失败：${(error as Error)?.message || error}`, 5000, "error");
            }
        };
        el.querySelector("#af-groups-new")?.addEventListener("click", () => void editGroup(null));
        render();
    };

    const focusActiveFile = async (silent = false) => {
        const id = getCurrentDocId();
        if (!id || !graph?.nodes.has(id)) {
            if (!silent) showMessage("当前文档不在虚拟目录树中", 2400, "info");
            return;
        }
        selected = id;
        selectedParent = nodeOf(id)?.parents[0] || "";
        expandAncestors(id);
        if (settings.autoExpandChildren) {
            collapsed.delete(id);
            for (const childId of nodeOf(id)?.children || []) {
                if ((nodeOf(childId)?.children.length || 0) > 0) collapsed.delete(childId);
            }
        }
        if (settings.rememberExpanded) saveUi();
        renderAll();
        requestAnimationFrame(() => revealSelected());
    };

    const createAbstractChild = async () => {
        if (!graph) return;
        const activeId = getCurrentDocId();
        const parentId = activeId && graph.nodes.has(activeId) ? activeId : selected;
        if (!parentId || !graph.nodes.has(parentId)) {
            showMessage("请先打开或选择一篇虚拟目录树中的文档", 2600, "info");
            return;
        }
        const title = await promptText("新建子文档", "未命名文档", "文档标题");
        if (title === null) return;
        try {
            const result = await createVirtualChild(parentId, title, graph);
            await load();
            if (graph.nodes.has(result.id)) selectNode(result.id);
            else showMessage("已创建，但扫描索引尚未刷新，请点刷新", 3800, "info");
            openDoc(result.id);
        } catch (error) {
            showMessage(`创建失败：${(error as Error)?.message || error}`, 5000, "error");
        }
    };

    const createGroupWithActiveFile = async () => {
        if (!graph) return;
        const id = getCurrentDocId();
        if (!id || !graph.nodes.has(id)) {
            showMessage("当前文档不在虚拟目录树中，无法创建分组", 2600, "info");
            return;
        }
        const name = await promptText("用当前文档创建分组", titleOf(id), "分组名称");
        if (name === null) return;
        const group: VirtualFolderGroup = {
            id: `g${Date.now().toString(36)}`,
            name,
            roots: [id],
        };
        try {
            settings = await saveVirtualFolderSettings(plugin, {groups: [...settings.groups, group]});
            activeGroupId = group.id;
            saveUi();
            renderGroupSelect();
            renderAll();
            showMessage(`已创建分组「${name}」`, 2200, "info");
        } catch (error) {
            showMessage(`保存分组失败：${(error as Error)?.message || error}`, 5000, "error");
        }
    };

    const clearActiveGroup = () => {
        activeGroupId = "";
        saveUi();
        renderGroupSelect();
        renderAll();
    };

    const focusSearch = () => {
        if (host.dataset.afbar === "collapsed") setBarCollapsed(false);
        searchEl.focus();
        searchEl.select();
    };

    const onSwitchProtyle = () => {
        if (!settings.autoRevealActive) return;
        window.setTimeout(() => { void focusActiveFile(true); }, 80);
    };
    try {
        plugin?.eventBus?.on?.("switch-protyle", onSwitchProtyle);
    } catch { /* 非思源宿主或事件总线不可用时忽略 */ }

    // 初始化
    relatedEl.checked = settings.relatedOnly;
    sortEl.value = sortKey;
    clearEl.style.display = "none";
    renderGroupSelect();
    void (async () => {
        await restoreUi();
        settings = readVirtualFolderSettings(plugin);
        viewStyle = viewStyle === "column" || viewStyle === "tree" ? viewStyle : settings.viewStyle;
        await load();
    })();
    const handle: AbstractFolderPanelHandle = {
        reload: () => load(),
        openSettings: () => void openSettingsDialog(),
        focusActiveFile: () => focusActiveFile(false),
        focusSearch,
        clearActiveGroup,
        createGroupWithActiveFile,
        createAbstractChild,
        manageGroups: () => openGroupsDialog(),
        convertFolderStructure: (kind) => runMigration(kind),
        destroy: () => {
            if (uiSaveTimer) window.clearTimeout(uiSaveTimer);
            if (barTimer) window.clearTimeout(barTimer);
            if (barHoverTimer) window.clearTimeout(barHoverTimer);
            window.removeEventListener("blur", onBarWindowBlur);
            barAuto = false;
            if (activeAbstractFolderPanel === handle) activeAbstractFolderPanel = null;
            try {
                plugin?.eventBus?.off?.("switch-protyle", onSwitchProtyle);
            } catch { /* 忽略 */ }
        },
    };
    activeAbstractFolderPanel = handle;
    return handle;
}

/** 浮层 / 页签 / 分离窗口入口：内容和侧边 dock 共用同一份面板实现。 */
export function openAbstractFolderDialog(plugin: any): Dialog {
    const dialog = new Dialog({
        title: "虚拟目录树",
        width: "1120px",
        height: "760px",
        content: `<div class="b3-dialog__content syfe-afolder">${panelInnerHtml()}</div>`,
    });
    const panelRoot = dialog.element.querySelector(".syfe-afolder") as HTMLElement;
    const panel = mountAbstractFolderPanel(plugin, panelRoot, {variant: "dialog"});
    (dialog.element as any).__syfeAfPanel = panel;
    markDialogHost(dialog, "abstractFolder", "虚拟目录树");
    decorateDialogHost(plugin, dialog, {title: "虚拟目录树", factoryId: "abstractFolder"});
    const disposeDialog = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        panel.destroy();
        disposeDialog();
    };
    return dialog;
}

/** 直接打开「虚拟目录树」浮层并弹出其设置对话框。 */
export function openAbstractFolderSettingsDialog(plugin: any): Dialog {
    const dialog = openAbstractFolderDialog(plugin);
    const panel = (dialog.element as any).__syfeAfPanel as AbstractFolderPanelHandle | undefined;
    if (panel) panel.openSettings();
    return dialog;
}

export const ABSTRACT_FOLDER_DOCK_TYPE = "siyuan-file-editor-abstract-folder-dock";

/** 侧边功能栏（dock）配置：和「文档属性」「日志流」一样可拖到左右侧栏。 */
export function createAbstractFolderDockConfig(plugin: any) {
    const side = plugin?.config?.abstractFolderOpenSide === "right" ? "RightBottom" : "LeftBottom";
    return {
        type: ABSTRACT_FOLDER_DOCK_TYPE,
        config: {
            position: side as "LeftBottom" | "RightBottom",
            size: {width: 340, height: 0},
            icon: ABSTRACT_FOLDER_ICON_ID,
            title: "虚拟目录树",
            hotkey: "",
            show: false,
            index: 5,
        },
        data: {},
        init(this: any) {
            this.element.classList.add("syfe-afolder-dock", "fn__flex-column");
            this.element.innerHTML = "";
            const body = document.createElement("div");
            body.className = "syfe-afolder-dock__body fn__flex-1";
            this.element.appendChild(body);
            this._afPanel = mountAbstractFolderPanel(plugin, body, {variant: "dock"});
        },
        destroy(this: any) {
            this._afPanel?.destroy();
            this._afPanel = undefined;
        },
    };
}

/** 启动时打开虚拟目录树：优先展开已注册的侧栏 dock，找不到则退回浮层。 */
export function openAbstractFolderDock(plugin: any): void {
    try {
        const type = ABSTRACT_FOLDER_DOCK_TYPE;
        const name = String(plugin?.name || "");
        const selectors = [
            `.dock__item[data-type="${type}"]`,
            name ? `.dock__item[data-type="${name}${type}"]` : "",
        ].filter(Boolean);
        const item = document.querySelector(selectors.join(",")) as HTMLElement | null;
        if (item) {
            if (!item.classList.contains("dock__item--active")) item.click();
            return;
        }
    } catch { /* 忽略查找异常 */ }
    openAbstractFolderDialog(plugin);
}

/** 思源原生文档树右键菜单加一条「虚拟目录树…」入口。 */
export function registerAbstractFolderMenu(plugin: any): void {
    plugin.eventBus.on("open-menu-doctree", (event: any) => {
        const menu = event?.detail?.menu || event?.menu;
        if (!menu) return;
        try {
            menu.addItem({
                icon: ABSTRACT_FOLDER_ICON_ID,
                label: "虚拟目录树…",
                click: () => openAbstractFolderDialog(plugin),
            });
        } catch (e) {
            console.warn("[syfe-afolder] 追加右键菜单失败:", e);
        }
    });
}
