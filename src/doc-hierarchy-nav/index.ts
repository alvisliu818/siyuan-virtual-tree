// 文档层级导航:参考 OpaqueGlass/syplugin-hierarchyNavigate 的核心交互,
// 在文档标题下方插入一块层级导航(面包屑 / 父文档 / 同级文档 / 上一篇下一篇 /
// 子文档 / 反向链接 / 正向链接 / 文档信息 / 上层文档),支持设置项自定义内容与顺序,
// 以及文档属性覆盖(custom-og-hn-content / custom-og-hn-ignore)与快捷键跳转。
import {openTab, showMessage} from "siyuan";
import {isMobileFrontend} from "../utils/platform";
import {
    clearHierarchyNavCache,
    docIdsFromPath,
    formatSiyuanTime,
    formatTimeFromDocId,
    getBacklinks,
    getDocInfo,
    getDocItem,
    getDocMeta,
    getForwardlinks,
    getNotebookName,
    listChildren,
    parentIdOf,
    parentPathOf,
    type HnDocItem,
} from "./api";

export type HnSectionKey =
    "breadcrumb" | "parent" | "parentSibling" | "sibling" | "previousAndNext"
    | "child" | "backlinks" | "forwardlinks" | "info";

export type HnNavKind = "parent" | "firstChild" | "prevSibling" | "nextSibling";

export const HN_DEFAULT_SECTIONS = "parent,child";
export const HN_SECTION_ORDER_HELP = "breadcrumb(面包屑),parent(父文档),parentSibling(上层文档),sibling(同级文档),previousAndNext(上一篇/下一篇),child(子文档),backlinks(反向链接),forwardlinks(正向链接),info(文档信息)";

export const HN_SECTION_OPTIONS: Array<{key: HnSectionKey; label: string; desc: string}> = [
    {key: "parent", label: "父文档", desc: "当前文档的父文档链接"},
    {key: "child", label: "子文档", desc: "当前文档的子文档列表"},
    {key: "sibling", label: "同级文档", desc: "同一父文档下的其他文档"},
    {key: "previousAndNext", label: "上一篇/下一篇", desc: "同级文档中的上一篇与下一篇"},
    {key: "parentSibling", label: "上层文档", desc: "父文档的同级文档"},
    {key: "backlinks", label: "反向链接", desc: "引用了当前文档的其他文档"},
    {key: "forwardlinks", label: "正向链接", desc: "当前文档引用的其他文档"},
    {key: "info", label: "文档信息", desc: "创建时间、更新时间、子文档数等"},
    {key: "breadcrumb", label: "面包屑", desc: "笔记本与文档路径(已启用文档面包屑时自动跳过)"},
];

const SECTION_LABELS: Record<Exclude<HnSectionKey, "breadcrumb">, string> = {
    parent: "父文档",
    parentSibling: "上层文档",
    sibling: "同级文档",
    previousAndNext: "相邻文档",
    child: "子文档",
    backlinks: "反向链接",
    forwardlinks: "正向链接",
    info: "文档信息",
};

const SECTION_ALIASES: Record<string, HnSectionKey> = {
    breadcrumb: "breadcrumb",
    crumb: "breadcrumb",
    "面包屑": "breadcrumb",
    info: "info",
    "信息": "info",
    "文档信息": "info",
    parent: "parent",
    "父文档": "parent",
    parentsibling: "parentSibling",
    "parent-sibling": "parentSibling",
    "上层文档": "parentSibling",
    sibling: "sibling",
    siblings: "sibling",
    "同级文档": "sibling",
    "同级": "sibling",
    previousandnext: "previousAndNext",
    "previous-and-next": "previousAndNext",
    prevnext: "previousAndNext",
    "prev-next": "previousAndNext",
    previous: "previousAndNext",
    "相邻文档": "previousAndNext",
    "上一篇": "previousAndNext",
    child: "child",
    children: "child",
    "子文档": "child",
    backlink: "backlinks",
    backlinks: "backlinks",
    "反向链接": "backlinks",
    "反链": "backlinks",
    forwardlink: "forwardlinks",
    forwardlinks: "forwardlinks",
    "正向链接": "forwardlinks",
    "正链": "forwardlinks",
};

interface PageState {
    docId: string;
    signature: string;
    container: HTMLElement | null;
    loading: boolean;
    token: number;
}

interface RenderOptions {
    plugin: any;
    docId: string;
    notebook: string;
    maxCount: number;
    maxNameLen: number;
    hideEmpty: boolean;
    showIcons: boolean;
    maxHeight: number;
    sections: HnSectionKey[];
}

let g_plugin: any = null;
let g_active = false;
let g_lastDocId = "";
let g_tokenSeq = 0;
let g_scanTimer: number | undefined;
let g_resizeTimer: number | undefined;
const g_initialTimers: number[] = [];
const pageStates = new Map<HTMLElement, PageState>();

function clampInt(v: unknown, def: number, min: number, max: number): number {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function configSignature(plugin: any): string {
    const c = plugin?.config || {};
    return JSON.stringify([
        c.docHierarchyNavEnabled,
        c.docHierarchyNavSections,
        c.docHierarchyNavMaxCount,
        c.docHierarchyNavNameLength,
        c.docHierarchyNavHideEmpty,
        c.docHierarchyNavShowIcons,
        c.docHierarchyNavMaxHeight,
    ]);
}

export function parseHierarchyNavSections(raw: unknown): HnSectionKey[] {
    let text = "";
    let hasRaw = false;
    if (Array.isArray(raw)) {
        hasRaw = true;
        text = raw.map(x => String(x)).join(",");
    } else if (typeof raw === "string") {
        hasRaw = true;
        const trimmed = raw.trim();
        if (trimmed.startsWith("[")) {
            try {
                const arr = JSON.parse(trimmed);
                if (Array.isArray(arr)) text = arr.map(x => String(x)).join(",");
            } catch {
                text = trimmed;
            }
        } else {
            text = trimmed;
        }
    }
    const source = hasRaw ? text : HN_DEFAULT_SECTIONS;
    const out: HnSectionKey[] = [];
    for (const piece of source.split(/[,\n，、;；\s]+/)) {
        const key = SECTION_ALIASES[piece.trim().toLowerCase().replace(/_/g, "")];
        if (key && !out.includes(key)) out.push(key);
    }
    return out;
}

function documentSections(plugin: any, ial: Record<string, any>): HnSectionKey[] {
    const docRaw = ial?.["custom-syfe-hn-content"] ?? ial?.["custom-og-hn-content"];
    if (docRaw != null && String(docRaw).trim() !== "") return parseHierarchyNavSections(docRaw);
    return parseHierarchyNavSections(plugin?.config?.docHierarchyNavSections);
}

function isIgnoredDoc(ial: Record<string, any>): boolean {
    const text = JSON.stringify(ial || {});
    return text.includes("og-hn-ignore") || text.includes("syfe-hn-ignore") || text.includes("og文档导航忽略");
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
}

function truncateName(name: string, maxLen: number): string {
    if (maxLen <= 0) return name;
    const chars = Array.from(name);
    if (chars.length <= maxLen) return name;
    return chars.slice(0, maxLen).join("") + "…";
}

function makeFallbackDocIcon(hasChildren: boolean): SVGSVGElement {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("xlink:href", hasChildren ? "#iconFolder" : "#iconFile");
    svg.appendChild(use);
    return svg;
}

function makeNotebookIcon(): SVGSVGElement {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("xlink:href", "#iconNotebook");
    svg.appendChild(use);
    return svg;
}

function decodeEmojiIcon(icon: string): string {
    const m = String(icon || "").match(/^(?:[0-9a-f]{4,6})(?:-[0-9a-f]{4,6})*$/i);
    if (!m) return "";
    try {
        const parts = icon.split("-").map(x => parseInt(x, 16));
        if (parts.some(n => !Number.isFinite(n) || n <= 0)) return "";
        return String.fromCodePoint(...parts);
    } catch {
        return "";
    }
}

function makeDocIcon(icon: string, hasChildren: boolean): HTMLElement {
    const wrap = el("span", "syfe-hn__icon");
    const raw = String(icon || "").trim();
    if (raw) {
        if (/^(https?:|data:|\/)/i.test(raw)) {
            const img = el("img");
            img.src = raw;
            img.alt = "";
            img.loading = "lazy";
            img.onerror = () => {
                wrap.textContent = "";
                wrap.appendChild(makeFallbackDocIcon(hasChildren));
            };
            wrap.appendChild(img);
            return wrap;
        }
        if (/\.(png|jpe?g|gif|webp|svg)$/i.test(raw) && !/\s/.test(raw)) {
            const img = el("img");
            img.src = `/emojis/${encodeURIComponent(raw)}`;
            img.alt = "";
            img.loading = "lazy";
            img.onerror = () => {
                wrap.textContent = "";
                wrap.appendChild(makeFallbackDocIcon(hasChildren));
            };
            wrap.appendChild(img);
            return wrap;
        }
        const emoji = decodeEmojiIcon(raw);
        if (emoji) {
            wrap.textContent = emoji;
            return wrap;
        }
        if (Array.from(raw).length <= 4) {
            wrap.textContent = raw;
            return wrap;
        }
    }
    wrap.appendChild(makeFallbackDocIcon(hasChildren));
    return wrap;
}

function makeDocLink(item: HnDocItem, currentId: string, opts: RenderOptions): HTMLElement {
    const isCurrent = item.id === currentId;
    const node = el("span", "syfe-hn__link" + (isCurrent ? " syfe-hn__link--current" : ""));
    node.dataset.docId = item.id;
    if (isCurrent) node.dataset.current = "1";
    else {
        node.setAttribute("role", "link");
        node.tabIndex = 0;
    }
    const fullName = item.name || "未命名";
    if (opts.showIcons) node.appendChild(makeDocIcon(String(item.icon || ""), (item.subFileCount || 0) > 0));
    const nameEl = el("span", "syfe-hn__name", truncateName(fullName, opts.maxNameLen));
    node.appendChild(nameEl);
    node.title = isCurrent
        ? `${fullName}（当前文档）`
        : `${fullName}\n点击打开 · Ctrl 后台新标签 · Shift 底部拆分 · Alt 右侧拆分`;
    return node;
}

const HN_COLLAPSED_KEY = "syfe-doc-hierarchy-nav-collapsed";
const collapsedSections = new Set<string>();
try {
    const raw = JSON.parse(window.localStorage.getItem(HN_COLLAPSED_KEY) || "[]");
    if (Array.isArray(raw)) raw.forEach(k => { if (typeof k === "string" && k) collapsedSections.add(k); });
} catch {
    // localStorage 不可用时仅保留当前会话内的折叠状态
}

function makeSection(key: HnSectionKey, label: string, count?: number): {sec: HTMLElement; content: HTMLElement} {
    const collapsed = collapsedSections.has(key);
    const sec = el("div", `syfe-hn__section syfe-docpanel syfe-hn__section--${key}${collapsed ? " is-collapsed" : ""}`);
    sec.dataset.section = key;
    if (label) {
        const head = el("button", "syfe-hn__head syfe-docpanel__head");
        head.type = "button";
        head.dataset.hnToggle = key;
        head.title = "点击折叠/展开；右键切换展开高度";
        head.setAttribute("aria-expanded", String(!collapsed));
        const text = el("span", "syfe-hn__label-text syfe-docpanel__title", label);
        head.appendChild(text);
        if (count != null && count > 0) head.appendChild(el("span", "syfe-hn__count syfe-docpanel__count", String(count)));
        sec.appendChild(head);
    }
    const content = el("div", "syfe-hn__content syfe-docpanel__body");
    sec.appendChild(content);
    return {sec, content};
}

function emptySection(sec: HTMLElement, content: HTMLElement, opts: RenderOptions): HTMLElement | null {
    if (opts.hideEmpty) return null;
    content.appendChild(el("span", "syfe-hn__empty", "无"));
    return sec;
}

function appendLimited(list: HnDocItem[], opts: RenderOptions, currentId: string, content: HTMLElement, limit: number): void {
    const shown = limit > 0 ? list.slice(0, limit) : list;
    for (const item of shown) {
        content.appendChild(makeDocLink(item, currentId, opts));
    }
}

function normalizeNotebook(metaBox: string, pageEl: HTMLElement): string {
    return metaBox || pageEl.dataset?.notebookId || "";
}

async function buildContainer(plugin: any, pageEl: HTMLElement, docId: string): Promise<HTMLElement | null> {
    const notebook = normalizeNotebook("", pageEl);
    const meta = await getDocMeta(docId, notebook);
    if (!meta.path) meta.path = `/${docId}.sy`;
    const box = normalizeNotebook(meta.box, pageEl);
    const info = await getDocInfo(docId);
    if (isIgnoredDoc(info.ial)) return null;

    const configured = documentSections(plugin, info.ial);
    if (!configured.length) return null;

    // 思源把笔记本根节点也当成一篇虚拟文档(id === 笔记本 box, path=/<box>.sy);
    // 它的子文档实际挂在笔记本根目录 / 下,不是 /<box>.sy 路径下。
    const isNotebookRoot = !!box && (docId === box || (docIdsFromPath(meta.path).length === 1 && docIdsFromPath(meta.path)[0] === box));
    const childListPath = isNotebookRoot ? "/" : meta.path;

    const cfg = plugin?.config || {};
    const maxCount = clampInt(cfg.docHierarchyNavMaxCount, 128, 0, 2000);
    const maxNameLen = clampInt(cfg.docHierarchyNavNameLength, 20, 0, 200);
    const hideEmpty = cfg.docHierarchyNavHideEmpty !== false;
    const showIcons = cfg.docHierarchyNavShowIcons !== false;
    const maxHeight = clampInt(cfg.docHierarchyNavMaxHeight, 10, 0, 100);
    const opts: RenderOptions = {
        plugin, docId, notebook: box, maxCount, maxNameLen, hideEmpty, showIcons, maxHeight, sections: configured,
    };

    // 文档面包屑模块(fake-doc-breadcrumb)启用时,它自己会在顶部显示路径;
// 不能只看 DOM 里是否已有容器(它可能比本模块晚注入),直接按配置判断避免重复两行路径。
    const hasFakeBreadcrumb = !!plugin?.config
        && plugin.config.fakeDocBreadcrumbEnabled !== false
        || !!pageEl.querySelector(".og-fake-doc-breadcrumb-container");
    const ids = isNotebookRoot ? [] : docIdsFromPath(meta.path);
    const parentId = parentIdOf(meta.path);
    const parentPath = parentPathOf(meta.path);
    const needSiblings = configured.includes("sibling") || configured.includes("previousAndNext");
    const needBreadcrumb = configured.includes("breadcrumb") && !hasFakeBreadcrumb;
    const needParentSibling = configured.includes("parentSibling") && ids.length >= 2;

    const refLimit = maxCount > 0 ? Math.max(maxCount, 50) : 500;
    const [
        parentItem,
        siblings,
        children,
        backlinks,
        forwardlinks,
        parentSiblings,
        crumbNames,
        notebookName,
    ] = await Promise.all([
        configured.includes("parent") && parentId ? getDocItem(parentId, box) : Promise.resolve(null),
        needSiblings ? listChildren(box, parentPath) : Promise.resolve([] as HnDocItem[]),
        configured.includes("child") ? listChildren(box, childListPath) : Promise.resolve([] as HnDocItem[]),
        configured.includes("backlinks") ? getBacklinks(docId, refLimit) : Promise.resolve([] as HnDocItem[]),
        configured.includes("forwardlinks") ? getForwardlinks(docId, refLimit) : Promise.resolve([] as HnDocItem[]),
        needParentSibling
            ? listChildren(box, parentPathOf("/" + ids.slice(0, -1).map(x => `${x}.sy`).join("/")))
            : Promise.resolve([] as HnDocItem[]),
        needBreadcrumb ? Promise.all(ids.map(id => getDocInfo(id).catch(() => null))) : Promise.resolve([]),
        getNotebookName(box).catch(() => ""),
    ]);

    const root = el("div", "syfe-hn");
    root.dataset.syfeHn = "1";
    root.dataset.docId = docId;
    root.style.setProperty("--syfe-hn-max-height", maxHeight > 0 ? `${maxHeight}em` : "none");

    for (const key of configured) {
        if (key === "breadcrumb") {
            if (hasFakeBreadcrumb) {
                // 已启用文档面包屑(fake-doc-breadcrumb)时不再重复显示同一行路径
                continue;
            }
            const items = ids.map((id, i) => {
                const inf = crumbNames[i];
                return {id, name: inf?.name || (i === ids.length - 1 ? info.name : "未命名")};
            });
            if (!items.length && !notebookName) {
                const sec = el("div", "syfe-hn__section syfe-hn__section--breadcrumb");
                const content = el("div", "syfe-hn__content");
                sec.appendChild(content);
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
                continue;
            }
            const {sec, content} = makeSection("breadcrumb", "");
            if (notebookName) {
                const nb = el("span", "syfe-hn__crumb syfe-hn__crumb--notebook");
                nb.appendChild(makeNotebookIcon());
                nb.appendChild(el("span", "syfe-hn__name", truncateName(notebookName, maxNameLen)));
                nb.title = `笔记本：${notebookName}`;
                content.appendChild(nb);
                content.appendChild(el("span", "syfe-hn__arrow", "›"));
            }
            items.forEach((item, i) => {
                const isLast = i === items.length - 1;
                const link = makeDocLink(item, docId, opts);
                if (!isLast) {
                    link.classList.add("syfe-hn__crumb");
                    content.appendChild(link);
                    content.appendChild(el("span", "syfe-hn__arrow", "›"));
                } else {
                    link.classList.add("syfe-hn__crumb");
                    content.appendChild(link);
                }
            });
            root.appendChild(sec);
            continue;
        }

        if (key === "info") {
            const {sec, content} = makeSection("info", SECTION_LABELS.info);
            const bits: string[] = [];
            const created = formatTimeFromDocId(docId);
            if (created) bits.push(`创建 ${created}`);
            const updated = formatSiyuanTime(info.ial?.updated);
            if (updated) bits.push(`更新 ${updated}`);
            bits.push(`子文档 ${info.subFileCount}`);
            if (notebookName) bits.push(`笔记本 ${notebookName}`);
            if (bits.length) {
                const line = el("span", "syfe-hn__meta", bits.join(" · "));
                line.title = meta.hpath || meta.path || "";
                content.appendChild(line);
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }

        if (key === "parent") {
            const {sec, content} = makeSection("parent", SECTION_LABELS.parent);
            if (parentId) {
                const item: HnDocItem = parentItem || {id: parentId, name: "父文档", icon: "", subFileCount: 0};
                content.appendChild(makeDocLink(item, docId, opts));
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }

        if (key === "parentSibling") {
            const {sec, content} = makeSection("parentSibling", SECTION_LABELS.parentSibling, parentSiblings.length);
            const others = parentSiblings.filter(d => d.id !== docId);
            if (others.length) {
                appendLimited(others, opts, docId, content, maxCount);
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }

        if (key === "sibling") {
            const {sec, content} = makeSection("sibling", SECTION_LABELS.sibling, siblings.length);
            const hasOther = siblings.some(d => d.id !== docId);
            if (siblings.length && hasOther) {
                appendLimited(siblings, opts, docId, content, maxCount);
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }

        if (key === "previousAndNext") {
            const {sec, content} = makeSection("previousAndNext", SECTION_LABELS.previousAndNext);
            const idx = siblings.findIndex(d => d.id === docId);
            const prev = idx > 0 ? siblings[idx - 1] : null;
            const next = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null;
            if (prev || next) {
                if (prev) {
                    const wrap = el("span", "syfe-hn__neighbor");
                    wrap.appendChild(el("span", "syfe-hn__neighbor-label", "← 上一篇："));
                    wrap.appendChild(makeDocLink(prev, docId, opts));
                    content.appendChild(wrap);
                }
                if (next) {
                    const wrap = el("span", "syfe-hn__neighbor");
                    wrap.appendChild(el("span", "syfe-hn__neighbor-label", "下一篇："));
                    wrap.appendChild(makeDocLink(next, docId, opts));
                    wrap.appendChild(el("span", "syfe-hn__neighbor-label", " →"));
                    content.appendChild(wrap);
                }
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }

        if (key === "child") {
            const {sec, content} = makeSection("child", SECTION_LABELS.child, children.length);
            if (children.length) {
                appendLimited(children, opts, docId, content, maxCount);
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }

        if (key === "backlinks" || key === "forwardlinks") {
            const list = key === "backlinks" ? backlinks : forwardlinks;
            const {sec, content} = makeSection(key, SECTION_LABELS[key], list.length);
            if (list.length) {
                appendLimited(list, opts, docId, content, maxCount);
                root.appendChild(sec);
            } else {
                const empty = emptySection(sec, content, opts);
                if (empty) root.appendChild(empty);
            }
            continue;
        }
    }

    if (!root.childElementCount) return null;
    return root;
}

function syncContainerMargins(container: HTMLElement, pageEl: HTMLElement): void {
    const title = pageEl.querySelector<HTMLElement>(".protyle-title[data-node-id]");
    if (!title) return;
    let cs: CSSStyleDeclaration;
    try {
        cs = getComputedStyle(title);
    } catch {
        return;
    }
    container.style.marginLeft = cs.marginLeft;
    container.style.marginRight = cs.marginRight;
    // 卡片按内容自适应宽度,但最大不超过标题宽度(否则多文档列表会横向溢出)
    try {
        const w = Math.floor(title.getBoundingClientRect().width);
        if (w > 0) container.style.maxWidth = `${w}px`;
    } catch {
        // ignore
    }
}

function placeContainer(pageEl: HTMLElement, container: HTMLElement): boolean {
    const title = pageEl.querySelector<HTMLElement>(".protyle-title[data-node-id]");
    if (!title) return false;
    const dp = title.nextElementSibling as HTMLElement | null;
    if (dp && dp.classList.contains("syfe-dp-inline")) {
        dp.insertAdjacentElement("afterend", container);
    } else {
        title.insertAdjacentElement("afterend", container);
    }
    return true;
}

function bindContainerEvents(container: HTMLElement): void {
    container.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        const toggle = target?.closest?.("[data-hn-toggle]") as HTMLElement | null;
        if (toggle) {
            ev.preventDefault();
            ev.stopPropagation();
            const sec = toggle.closest(".syfe-hn__section") as HTMLElement | null;
            const key = toggle.dataset.hnToggle || sec?.dataset.section || "";
            if (!sec || !key) return;
            const collapsed = !sec.classList.contains("is-collapsed");
            sec.classList.toggle("is-collapsed", collapsed);
            toggle.setAttribute("aria-expanded", String(!collapsed));
            if (collapsed) collapsedSections.add(key);
            else collapsedSections.delete(key);
            try {
                window.localStorage.setItem(HN_COLLAPSED_KEY, JSON.stringify([...collapsedSections]));
            } catch {
                // ignore
            }
            return;
        }
        const link = target?.closest?.(".syfe-hn__link[data-doc-id]") as HTMLElement | null;
        if (!link || link.dataset.current === "1") return;
        ev.preventDefault();
        ev.stopPropagation();
        const id = link.dataset.docId || "";
        if (id) openDocById(g_plugin, id, ev);
    });
    container.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const target = ev.target as HTMLElement | null;
        const link = target?.closest?.(".syfe-hn__link[data-doc-id]") as HTMLElement | null;
        if (!link || link.dataset.current === "1") return;
        ev.preventDefault();
        ev.stopPropagation();
        const id = link.dataset.docId || "";
        if (id) openDocById(g_plugin, id, ev);
    });
    container.addEventListener("contextmenu", (ev) => {
        const target = ev.target as HTMLElement | null;
        const sec = target?.closest?.(".syfe-hn__section") as HTMLElement | null;
        if (!sec) return;
        ev.preventDefault();
        ev.stopPropagation();
        sec.classList.toggle("syfe-hn__section--expanded");
    });
}

async function renderPage(pageEl: HTMLElement, docId: string, token: number): Promise<void> {
    const plugin = g_plugin;
    if (!plugin) return;
    try {
        const container = await buildContainer(plugin, pageEl, docId);
        if (!g_active || !g_plugin || !pageEl.isConnected) return;
        if (g_plugin.config?.docHierarchyNavEnabled === false) return;
        const cur = pageStates.get(pageEl);
        if (!cur || cur.token !== token || cur.docId !== docId) return;
        if (!container) {
            cur.container = null;
            return;
        }
        const title = pageEl.querySelector<HTMLElement>(".protyle-title[data-node-id]");
        if (!title || title.getAttribute("data-node-id") !== docId) return;
        bindContainerEvents(container);
        if (!placeContainer(pageEl, container)) return;
        syncContainerMargins(container, pageEl);
        cur.container = container;
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 文档层级导航渲染失败:", e);
    }
}

function removeAllContainers(): void {
    document.querySelectorAll<HTMLElement>(".syfe-hn").forEach(node => node.remove());
    for (const state of pageStates.values()) {
        state.container = null;
        state.token = ++g_tokenSeq;
        state.loading = false;
    }
    pageStates.clear();
}

export function scheduleHierarchyNavScan(delay = 80): void {
    if (!g_active) return;
    window.clearTimeout(g_scanTimer);
    g_scanTimer = window.setTimeout(() => void scanPages(), delay);
}

async function scanPages(): Promise<void> {
    if (!g_active || !g_plugin) return;
    if (g_plugin.config?.docHierarchyNavEnabled === false) {
        removeAllContainers();
        return;
    }
    const signature = configSignature(g_plugin);
    const seen = new Set<HTMLElement>();
    const pages = Array.from(document.querySelectorAll<HTMLElement>(".protyle"));
    for (const pageEl of pages) {
        const title = pageEl.querySelector<HTMLElement>(".protyle-title[data-node-id]");
        const docId = title?.getAttribute("data-node-id") || "";
        if (!title || !docId) continue;
        seen.add(pageEl);

        let state = pageStates.get(pageEl);
        if (state && state.docId === docId && state.signature === signature) {
            if (state.container && state.container.isConnected) {
                syncContainerMargins(state.container, pageEl);
                continue;
            }
            if (state.loading) continue;
        }
        if (state) {
            state.token = ++g_tokenSeq;
            state.container?.remove();
            state.container = null;
        }
        if (!state || state.docId !== docId || state.signature !== signature) {
            state = {docId, signature, container: null, loading: false, token: 0};
            pageStates.set(pageEl, state);
        }
        if (state.loading) continue;
        const token = ++g_tokenSeq;
        state.token = token;
        state.loading = true;
        const page = pageEl;
        const id = docId;
        void renderPage(page, id, token).finally(() => {
            const cur = pageStates.get(page);
            if (cur && cur.token === token) cur.loading = false;
        });
    }
    // 清理已移除的 protyle(切页/关闭分屏)
    for (const [pageEl, state] of Array.from(pageStates.entries())) {
        if (seen.has(pageEl)) continue;
        state.container?.remove();
        state.token = ++g_tokenSeq;
        pageStates.delete(pageEl);
    }
    // 兜底清理脱离 protyle 的残留容器
    document.querySelectorAll<HTMLElement>(".syfe-hn").forEach(node => {
        if (!node.closest(".protyle")) node.remove();
    });
}

function syncAllMargins(): void {
    pageStates.forEach((state, pageEl) => {
        if (state.container && state.container.isConnected && pageEl.isConnected) {
            syncContainerMargins(state.container, pageEl);
        }
    });
}

function fallbackOpenByProtocol(id: string): void {
    const a = document.createElement("a");
    a.href = `siyuan://blocks/${id}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
}

function openDocById(plugin: any, id: string, ev?: {ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean}): void {
    const key = String(id || "").trim();
    if (!key) return;
    if (isMobileFrontend()) {
        const openByURL = (window as any).openFileByURL;
        if (typeof openByURL === "function") {
            openByURL(`siyuan://blocks/${key}`);
            return;
        }
        fallbackOpenByProtocol(key);
        return;
    }
    const app = plugin?.app;
    if (app) {
        try {
            const opts: any = {app, doc: {id: key}};
            if (ev?.shiftKey) opts.position = "bottom";
            else if (ev?.altKey) opts.position = "right";
            if (ev?.ctrlKey || ev?.metaKey) opts.keepCursor = true;
            const result: any = openTab(opts);
            if (result && typeof result.catch === "function") {
                result.catch(() => fallbackOpenByProtocol(key));
            }
            return;
        } catch {
            // 退回协议
        }
    }
    fallbackOpenByProtocol(key);
}

function activeProtyleEl(): HTMLElement | null {
    if (g_lastDocId) {
        const pages = Array.from(document.querySelectorAll<HTMLElement>(".protyle"));
        const hit = pages.find(p => p.querySelector(".protyle-title[data-node-id]")?.getAttribute("data-node-id") === g_lastDocId);
        if (hit) return hit;
    }
    const wnd = document.querySelector(".layout__wnd--active");
    const inWnd = wnd?.querySelector<HTMLElement>(".protyle");
    if (inWnd) return inWnd;
    return document.querySelector<HTMLElement>(".protyle");
}

/** 快捷键/命令:按当前文档在文档树里的位置跳转。 */
export async function navigateDocHierarchy(plugin: any, kind: HnNavKind): Promise<void> {
    const pageEl = activeProtyleEl();
    const docId = pageEl?.querySelector(".protyle-title[data-node-id]")?.getAttribute("data-node-id") || "";
    if (!docId) {
        showMessage("没有找到当前文档", 2400, "info");
        return;
    }
    const meta = await getDocMeta(docId, pageEl?.dataset?.notebookId || "");
    if (!meta.path) meta.path = `/${docId}.sy`;
    const box = normalizeNotebook(meta.box, pageEl as HTMLElement);
    try {
        if (kind === "parent") {
            const pid = parentIdOf(meta.path);
            if (!pid) {
                showMessage("当前文档已是顶层文档", 2200, "info");
                return;
            }
            openDocById(plugin, pid);
            return;
        }
        if (kind === "firstChild") {
            const children = await listChildren(box, meta.path);
            if (!children.length) {
                showMessage("当前文档没有子文档", 2200, "info");
                return;
            }
            openDocById(plugin, children[0].id);
            return;
        }
        const siblings = await listChildren(box, parentPathOf(meta.path));
        const idx = siblings.findIndex(d => d.id === docId);
        if (idx < 0) {
            showMessage("没有找到当前文档的同级文档", 2200, "info");
            return;
        }
        const targetIdx = kind === "prevSibling" ? idx - 1 : idx + 1;
        if (targetIdx < 0 || targetIdx >= siblings.length) {
            showMessage(kind === "prevSibling" ? "已是第一篇文档" : "已是最后一篇文档", 2200, "info");
            return;
        }
        openDocById(plugin, siblings[targetIdx].id);
    } catch (e) {
        showMessage(`跳转失败：${(e as Error)?.message || e}`, 4000, "error");
    }
}

const onProtyleEvent = (e: any) => {
    const id = e?.detail?.protyle?.block?.rootID || e?.detail?.protyle?.block?.id || "";
    if (id) g_lastDocId = id;
    scheduleHierarchyNavScan(80);
};

const onClickCapture = (ev: MouseEvent) => {
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.(".syfe-hn")) return;
    g_lastDocId = "";
    scheduleHierarchyNavScan(220);
};

const onResize = () => {
    window.clearTimeout(g_resizeTimer);
    g_resizeTimer = window.setTimeout(syncAllMargins, 120);
};

const onFilesChanged = () => {
    clearHierarchyNavCache();
    scheduleHierarchyNavScan(180);
};

/** 总开关/配置保存:enabled=false 卸载监听并移除已插入导航。 */
export function applyDocHierarchyNav(plugin: any, enabled: boolean): void {
    if (plugin) g_plugin = plugin;
    if (!enabled) {
        stopHierarchyNav();
        return;
    }
    if (g_active) {
        scheduleHierarchyNavScan(0);
        return;
    }
    g_active = true;
    g_plugin = plugin;
    g_lastDocId = pageStates.size ? g_lastDocId : "";
    try {
        plugin?.eventBus?.on?.("loaded-protyle-static", onProtyleEvent);
        plugin?.eventBus?.on?.("loaded-protyle-dynamic", onProtyleEvent);
        plugin?.eventBus?.on?.("switch-protyle", onProtyleEvent);
    } catch {
        // eventBus 不可用时靠点击与初始补扫兜底
    }
    window.addEventListener("click", onClickCapture, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("syfe:files-changed", onFilesChanged);
    g_initialTimers.push(window.setTimeout(() => scheduleHierarchyNavScan(0), 600));
    g_initialTimers.push(window.setTimeout(() => scheduleHierarchyNavScan(0), 2000));
    scheduleHierarchyNavScan(30);
}

/** 设置保存后调用:清缓存并强制所有已打开文档重绘。 */
export function refreshDocHierarchyNav(plugin?: any): void {
    if (plugin) g_plugin = plugin;
    if (!g_active) return;
    clearHierarchyNavCache();
    for (const [pageEl, state] of Array.from(pageStates.entries())) {
        if (!pageEl.isConnected) {
            pageStates.delete(pageEl);
            continue;
        }
        state.container?.remove();
        state.container = null;
        state.docId = "";
        state.signature = "";
        state.loading = false;
        state.token = ++g_tokenSeq;
    }
    scheduleHierarchyNavScan(0);
}

function detachListeners(): void {
    if (g_plugin?.eventBus?.off) {
        try {
            g_plugin.eventBus.off("loaded-protyle-static", onProtyleEvent);
            g_plugin.eventBus.off("loaded-protyle-dynamic", onProtyleEvent);
            g_plugin.eventBus.off("switch-protyle", onProtyleEvent);
        } catch {
            // ignore
        }
    }
    window.removeEventListener("click", onClickCapture, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("syfe:files-changed", onFilesChanged);
    for (const t of g_initialTimers) window.clearTimeout(t);
    g_initialTimers.length = 0;
    window.clearTimeout(g_scanTimer);
    window.clearTimeout(g_resizeTimer);
    g_scanTimer = undefined;
    g_resizeTimer = undefined;
}

function stopHierarchyNav(): void {
    if (!g_active) return;
    g_active = false;
    detachListeners();
    removeAllContainers();
    clearHierarchyNavCache();
    g_lastDocId = "";
}

export function destroyDocHierarchyNav(): void {
    stopHierarchyNav();
    g_plugin = null;
}