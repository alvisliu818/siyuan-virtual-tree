// 状态栏整理（ribbon-organizer 状态栏部分，按功能并入）
//
// 隐藏 / 恢复 + 左右两侧分别排序 + 每项显示模式（完整 / 紧凑 / 仅图标）
// + 每项文本改写规则（find {占位符} → replace，附带 emoji/图标与颜色）
// + 状态栏宽屏布局（default / max）+ 诊断快照。
// 按 data-statusbar-entry 持久化，不移动 spacer，不改思源自己的状态栏数据。
// 状态栏是全局 DOM，插件卸载/重载时移除隐藏类、改写文本与图标 span、恢复顺序与标题。
import type {Plugin} from "siyuan";
import {
    STATUS_BAR_MAX_CLASS,
    STATUS_BAR_MAX_LEFT_VAR,
    STATUS_SEEN_CAP,
    applyStatusBarRules,
    normalizeStatusBarLayout,
    normalizeStatusBarModes,
    normalizeStatusBarRules,
    normalizeStatusBarSeen,
    pushSeen,
    type StatusBarLayout,
    type StatusBarMode,
    type StatusBarRule,
} from "./status-bar-rules";

const STORAGE_KEY = "status-organizer.json";
const KEY_ATTR = "data-statusbar-entry";
let hidden = new Set<string>();
let orders: Record<StatusSide, string[]> = {left: [], right: []};
let baselineOrders: Record<StatusSide, string[]> = {left: [], right: []};
let modes: Record<string, "compact" | "icon"> = {};
let rules: Record<string, StatusBarRule[]> = {};
let seen: Record<string, string[]> = {};
let layout: StatusBarLayout = "default";
let observer: MutationObserver | null = null;
let applyTimer: number | undefined;
let seenSaveTimer: number | undefined;
let activePlugin: Plugin | null = null;
let disposed = false;
let resizing = false;

interface NodeMemo {
    original: string;
    written: string;
    iconEl?: HTMLElement;
}

const nodeMemos = new WeakMap<Text, NodeMemo>();
const hostColors = new WeakMap<HTMLElement, {prior: string; written: string}>();
const hostTitles = new WeakMap<HTMLElement, {prior: string | null; written: string}>();
const ruleObservers = new Map<string, {obs: MutationObserver; el: HTMLElement}>();

export type StatusSide = "left" | "right";
export type {StatusBarLayout, StatusBarMode, StatusBarRule};

export interface StatusItemInfo {
    key: string;
    label: string;
    hidden: boolean;
    side: StatusSide;
    sideLabel: string;
    canUp: boolean;
    canDown: boolean;
    /** 插件写入的原始文本（已折叠空白） */
    text: string;
    /** 当前状态栏实际显示的文本 */
    displayed: string;
    mode: StatusBarMode;
    rules: StatusBarRule[];
    seen: string[];
}

const KNOWN_LABELS: Record<string, string> = {
    barDock: "隐藏停靠栏",
    message: "消息",
    backgroundTask: "后台任务",
    counter: "字数统计",
    statusHelp: "帮助",
    syfeLanSync: "局域网同步",
    syfeRuntime: "运行情况",
};

const SIDE_LABEL: Record<StatusSide, string> = {left: "左侧", right: "右侧"};

function collapse(s: string): string {
    return String(s || "").replace(/\s+/g, " ").trim();
}

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function labelOf(el: HTMLElement): string {
    const key = (el.getAttribute(KEY_ATTR) || "").trim();
    if (KNOWN_LABELS[key]) return KNOWN_LABELS[key];
    const raw = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (raw) {
        const box = document.createElement("div");
        box.innerHTML = raw;
        const first = (box.textContent || "").split(/\r?\n/)[0].trim();
        if (first) return first;
    }
    const text = collapse(el.textContent || "");
    return (text && text !== key ? text : "未命名");
}

function statusRoot(): HTMLElement | null {
    return document.querySelector("#status") || document.querySelector(".status");
}

function spacerEl(): HTMLElement | null {
    return statusRoot()?.querySelector<HTMLElement>(`[${KEY_ATTR}="spacer"]`) || null;
}

function statusItems(): HTMLElement[] {
    const root = statusRoot();
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>(`[${KEY_ATTR}]`))
        .filter(el => (el.getAttribute(KEY_ATTR) || "").trim() !== "spacer");
}

function sideOf(el: HTMLElement): StatusSide {
    const spacer = spacerEl();
    if (!spacer) return "left";
    return (spacer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) ? "right" : "left";
}

function entriesOf(side: StatusSide): HTMLElement[] {
    return statusItems().filter(el => sideOf(el) === side);
}

function keysOf(side: StatusSide): string[] {
    const seenKeys = new Set<string>();
    const out: string[] = [];
    for (const el of entriesOf(side)) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        out.push(key);
    }
    return out;
}

function textNodesOf(el: HTMLElement): Text[] {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const out: Text[] = [];
    let node = walker.nextNode();
    while (node !== null) {
        const textNode = node as Text;
        const parent = textNode.parentElement;
        if (!parent?.closest?.(".syfe-status-rewrite-icon")) out.push(textNode);
        node = walker.nextNode();
    }
    return out;
}

function rawStatusText(el: HTMLElement): string {
    let raw = "";
    for (const node of textNodesOf(el)) {
        const memo = nodeMemos.get(node);
        raw += memo !== undefined && node.data === memo.written ? memo.original : node.data;
    }
    return collapse(raw);
}

function cloneRules(list: StatusBarRule[] | undefined): StatusBarRule[] {
    return (list || []).map(r => ({...r}));
}

export function listStatusItems(): StatusItemInfo[] {
    const out: StatusItemInfo[] = [];
    const seenKeys = new Set<string>();
    for (const el of statusItems()) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        const side = sideOf(el);
        const same = keysOf(side);
        const index = same.indexOf(key);
        const mode = modes[key] === "compact" || modes[key] === "icon" ? modes[key] : "full";
        out.push({
            key,
            label: labelOf(el),
            hidden: hidden.has(key),
            side,
            sideLabel: SIDE_LABEL[side],
            canUp: index > 0,
            canDown: index >= 0 && index < same.length - 1,
            text: rawStatusText(el),
            displayed: collapse(el.textContent || ""),
            mode,
            rules: cloneRules(rules[key]),
            seen: [...(seen[key] || [])],
        });
    }
    return out;
}

export function getStatusItemMode(key: string): StatusBarMode {
    return modes[key] === "compact" || modes[key] === "icon" ? modes[key] : "full";
}

export function getStatusItemRules(key: string): StatusBarRule[] {
    return cloneRules(rules[key]);
}

export function getStatusItemSeen(key: string): string[] {
    return [...(seen[key] || [])];
}

function applyOrders(map: Record<StatusSide, string[]> = orders): void {
    const root = statusRoot();
    const spacer = spacerEl();
    if (!root) return;
    for (const side of ["left", "right"] as StatusSide[]) {
        const current = keysOf(side);
        const desired: string[] = [];
        const used = new Set<string>();
        for (const key of map[side] || []) {
            if (!current.includes(key) || used.has(key)) continue;
            used.add(key);
            desired.push(key);
        }
        for (const key of current) {
            if (!used.has(key)) desired.push(key);
        }
        if (current.join("\u0000") === desired.join("\u0000")) continue;
        const byKey = new Map<string, HTMLElement>();
        for (const el of entriesOf(side)) {
            const key = (el.getAttribute(KEY_ATTR) || "").trim();
            if (key && !byKey.has(key)) byKey.set(key, el);
        }
        if (side === "left" && spacer) {
            for (const key of desired) {
                const el = byKey.get(key);
                if (el) root.insertBefore(el, spacer);
            }
        } else {
            for (const key of desired) {
                const el = byKey.get(key);
                if (el) root.appendChild(el);
            }
        }
    }
}

function learnSeen(key: string, raw: string): boolean {
    const collapsed = collapse(raw);
    if (!collapsed) return false;
    const current = seen[key] || [];
    const isNew = !current.includes(collapsed);
    if (!isNew && current[current.length - 1] === collapsed) return false;
    seen[key] = pushSeen(current, collapsed, STATUS_SEEN_CAP);
    return isNew || seen[key].join("\u0000") !== current.join("\u0000");
}

function renderIconContent(span: HTMLElement, icon: string): void {
    if (/^icon[A-Z][A-Za-z0-9]*$/.test(icon)) {
        span.innerHTML = `<svg><use xlink:href="#${escapeHTML(icon)}"></use></svg>`;
    } else {
        span.textContent = icon;
    }
    span.dataset.rewriteIcon = icon;
}

function syncRuleIconSpan(
    node: Text,
    existing: HTMLElement | undefined,
    icon: string | null,
    solo: boolean,
    iconColor: string | null,
    textColor: string | null,
): HTMLElement | undefined {
    if (icon === null) {
        existing?.remove();
        return undefined;
    }
    const span = existing !== undefined && existing.isConnected ? existing : document.createElement("span");
    span.className = "syfe-status-rewrite-icon";
    if (span.nextSibling !== node) node.before(span);
    if (span.dataset.rewriteIcon !== icon) renderIconContent(span, icon);
    span.classList.toggle("syfe-status-rewrite-icon--solo", solo);
    span.style.color = iconColor || (textColor ? "inherit" : "");
    return span;
}

function syncHostColor(el: HTMLElement, color: string | null): void {
    const memo = hostColors.get(el);
    if (color !== null) {
        if (memo === undefined) {
            hostColors.set(el, {prior: el.style.color, written: color});
            el.style.color = color;
        } else if (memo.written !== color) {
            memo.written = color;
            el.style.color = color;
        }
        return;
    }
    if (memo !== undefined) {
        el.style.color = memo.prior;
        hostColors.delete(el);
    }
}

function syncHostTitle(el: HTMLElement, compact: boolean, rawFull: string): void {
    const memo = hostTitles.get(el);
    if (compact) {
        const title = collapse(rawFull);
        if (!title) {
            if (memo !== undefined) restoreTitle(el);
            return;
        }
        if (memo === undefined) {
            hostTitles.set(el, {prior: el.getAttribute("title"), written: title});
            el.setAttribute("title", title);
        } else if (memo.written !== title) {
            memo.written = title;
            el.setAttribute("title", title);
        }
        return;
    }
    if (memo !== undefined) restoreTitle(el);
}

function restoreTitle(el: HTMLElement): void {
    const memo = hostTitles.get(el);
    if (memo === undefined) return;
    if (memo.prior === null) el.removeAttribute("title");
    else el.setAttribute("title", memo.prior);
    hostTitles.delete(el);
}

function restoreStatusBarText(el: HTMLElement): void {
    el.querySelectorAll<HTMLElement>(".syfe-status-rewrite-icon").forEach(icon => icon.remove());
    for (const node of textNodesOf(el)) {
        const memo = nodeMemos.get(node);
        if (memo === undefined) continue;
        memo.iconEl?.remove();
        if (node.data === memo.written) node.data = memo.original;
        nodeMemos.delete(node);
    }
    syncHostColor(el, null);
}

function rewriteStatusBarItem(key: string, el: HTMLElement): void {
    const list = rules[key] || [];
    let rawFull = "";
    let hostColor: string | null = null;
    let learnedChanged = false;
    for (const node of textNodesOf(el)) {
        const memo = nodeMemos.get(node);
        if (memo !== undefined && node.data !== memo.written) {
            // 插件自己改写了文本：以插件新文本为准，旧图标 span 不能继续残留
            memo.iconEl?.remove();
            nodeMemos.delete(node);
        }
        const prior = memo !== undefined && node.data === memo.written ? memo : undefined;
        const raw = prior === undefined ? node.data : prior.original;
        rawFull += raw;
        if (learnSeen(key, raw)) learnedChanged = true;
        if (!list.length) {
            if (prior !== undefined) {
                prior.iconEl?.remove();
                nodeMemos.delete(node);
                if (node.data !== raw) node.data = raw;
            }
            continue;
        }
        const out = applyStatusBarRules(raw, list);
        if (out.text === raw && out.icon === null && out.iconColor === null && out.textColor === null) {
            if (prior !== undefined) {
                prior.iconEl?.remove();
                nodeMemos.delete(node);
                if (node.data !== raw) node.data = raw;
            }
            continue;
        }
        if (hostColor === null && out.textColor !== null) hostColor = out.textColor;
        const iconEl = syncRuleIconSpan(node, prior?.iconEl, out.icon, out.text === "", out.iconColor, out.textColor);
        if (iconEl === undefined) nodeMemos.set(node, {original: raw, written: out.text});
        else nodeMemos.set(node, {original: raw, written: out.text, iconEl});
        if (node.data !== out.text) node.data = out.text;
    }
    syncHostColor(el, hostColor);
    syncHostTitle(el, modes[key] === "compact", rawFull);
    if (learnedChanged) scheduleSaveSeen();
}

function syncRuleObservers(live: Array<{key: string; el: HTMLElement}>): void {
    const wanted = new Map<string, HTMLElement>();
    for (const item of live) {
        if ((rules[item.key] || []).length > 0 || modes[item.key] === "compact") {
            wanted.set(item.key, item.el);
        }
    }
    for (const [key, entry] of Array.from(ruleObservers)) {
        if (wanted.get(key) !== entry.el) {
            entry.obs.disconnect();
            restoreStatusBarText(entry.el);
            restoreTitle(entry.el);
            ruleObservers.delete(key);
        }
    }
    for (const [key, el] of wanted) {
        if (ruleObservers.has(key)) continue;
        const obs = new MutationObserver(() => {
            if (disposed) return;
            rewriteStatusBarItem(key, el);
        });
        obs.observe(el, {characterData: true, childList: true, subtree: true});
        ruleObservers.set(key, {obs, el});
        rewriteStatusBarItem(key, el);
    }
}

function applyStatusBarLayout(): void {
    if (disposed) return;
    const body = document.body;
    body.classList.toggle(STATUS_BAR_MAX_CLASS, layout === "max");
    if (layout === "max") {
        const center = document.querySelector<HTMLElement>(".layout__center, .protyle");
        const left = center ? Math.max(0, Math.round(center.getBoundingClientRect().left)) : 0;
        body.style.setProperty(STATUS_BAR_MAX_LEFT_VAR, `${left}px`);
    } else {
        body.style.removeProperty(STATUS_BAR_MAX_LEFT_VAR);
    }
}

/** 把持久化的隐藏状态、顺序、显示模式与改写规则应用到当前状态栏；重复调用安全。 */
export function applyStatusVisibility(): void {
    if (disposed) return;
    applyOrders();
    const live: Array<{key: string; el: HTMLElement}> = [];
    for (const el of statusItems()) {
        const key = (el.getAttribute(KEY_ATTR) || "").trim();
        if (!key) continue;
        live.push({key, el});
        el.classList.toggle("syfe-status-hidden", hidden.has(key));
        const mode = modes[key];
        el.classList.toggle("syfe-status-compact", mode === "compact");
        el.classList.toggle("syfe-status-icononly", mode === "icon");
        rewriteStatusBarItem(key, el);
    }
    syncRuleObservers(live);
    applyStatusBarLayout();
}

function scheduleApply(): void {
    if (disposed || applyTimer !== undefined) return;
    applyTimer = window.setTimeout(() => {
        applyTimer = undefined;
        applyStatusVisibility();
    }, 120);
}

function statePayload(): Record<string, any> {
    return {version: 3, hidden: [...hidden], orders, statusBarModes: modes, statusBarRules: rules, statusBarSeen: seen, statusBarLayout: layout};
}

function saveConfig(plugin: Plugin | null = activePlugin): void {
    if (!plugin) return;
    void plugin.saveData(STORAGE_KEY, statePayload());
}

function scheduleSaveSeen(): void {
    if (disposed || seenSaveTimer !== undefined) return;
    seenSaveTimer = window.setTimeout(() => {
        seenSaveTimer = undefined;
        saveConfig();
    }, 1500);
}

function updateHidden(plugin: Plugin): void {
    applyStatusVisibility();
    saveConfig(plugin);
}

export async function setStatusItemHidden(plugin: Plugin, key: string, value: boolean): Promise<void> {
    if (!key) return;
    if (value) hidden.add(key);
    else hidden.delete(key);
    updateHidden(plugin);
}

export async function showAllStatusItems(plugin: Plugin): Promise<void> {
    hidden.clear();
    updateHidden(plugin);
}

/** 在当前侧内上移/下移一个条目,并持久化顺序。 */
export async function moveStatusItem(plugin: Plugin, key: string, delta: -1 | 1): Promise<void> {
    if (!key) return;
    const el = statusItems().find(item => (item.getAttribute(KEY_ATTR) || "").trim() === key);
    if (!el) return;
    const side = sideOf(el);
    const current = keysOf(side);
    const index = current.indexOf(key);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= current.length) return;
    const next = [...current];
    [next[index], next[target]] = [next[target], next[index]];
    orders = {...orders, [side]: next};
    applyStatusVisibility();
    saveConfig(plugin);
}

/** 设置单个条目的显示模式（full / compact / icon）。 */
export async function setStatusItemMode(plugin: Plugin, key: string, mode: StatusBarMode): Promise<void> {
    if (!key) return;
    if (mode === "compact" || mode === "icon") modes[key] = mode;
    else delete modes[key];
    applyStatusVisibility();
    saveConfig(plugin);
}

/** 设置单个条目的文本改写规则；空数组删除该条目规则并恢复原始文本。 */
export async function setStatusItemRules(plugin: Plugin, key: string, list: StatusBarRule[]): Promise<void> {
    if (!key) return;
    const normalized = normalizeStatusBarRules({[key]: list})[key] || [];
    if (normalized.length === 0) delete rules[key];
    else rules[key] = normalized;
    applyStatusVisibility();
    saveConfig(plugin);
}

export function getStatusBarLayout(): StatusBarLayout {
    return layout;
}

export async function setStatusBarLayout(plugin: Plugin, next: StatusBarLayout): Promise<void> {
    layout = normalizeStatusBarLayout(next);
    applyStatusBarLayout();
    saveConfig(plugin);
}

/** onLayoutReady 后调用:读配置、应用、观察后加载的插件状态栏条目。 */
export async function initStatusOrganizer(plugin: Plugin): Promise<void> {
    disposed = false;
    activePlugin = plugin;
    hidden = new Set<string>();
    orders = {left: [], right: []};
    modes = {};
    rules = {};
    seen = {};
    layout = "default";
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(src?.hidden)) {
            hidden = new Set(src.hidden.filter((x: any): x is string => typeof x === "string" && !!x.trim()));
        }
        for (const side of ["left", "right"] as StatusSide[]) {
            const list = src?.orders?.[side];
            if (Array.isArray(list)) {
                orders[side] = list.filter((x: any): x is string => typeof x === "string" && !!x.trim());
            }
        }
        modes = normalizeStatusBarModes(src?.statusBarModes ?? src?.modes);
        rules = normalizeStatusBarRules(src?.statusBarRules ?? src?.rules);
        seen = normalizeStatusBarSeen(src?.statusBarSeen ?? src?.seen);
        layout = normalizeStatusBarLayout(src?.statusBarLayout ?? src?.layout);
    } catch {
        // 读不到配置就当作没有自定义
    }
    baselineOrders = {left: keysOf("left"), right: keysOf("right")};
    applyStatusVisibility();
    if (observer) observer.disconnect();
    observer = new MutationObserver(records => {
        for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
                if (!(node instanceof HTMLElement)) continue;
                if (node.matches?.(`[${KEY_ATTR}]`) || node.querySelector?.(`[${KEY_ATTR}]`)) {
                    scheduleApply();
                    return;
                }
            }
        }
    });
    observer.observe(document.body, {childList: true, subtree: true});
    if (!resizing) {
        resizing = true;
        window.addEventListener("resize", onWindowResize);
    }
}

function onWindowResize(): void {
    if (disposed || layout !== "max") return;
    applyStatusBarLayout();
}

/** 插件卸载时恢复隐藏项、改写文本、图标 span、标题、颜色与进入时的顺序。 */
export function disposeStatusOrganizer(): void {
    disposed = true;
    if (applyTimer !== undefined) {
        window.clearTimeout(applyTimer);
        applyTimer = undefined;
    }
    if (seenSaveTimer !== undefined) {
        window.clearTimeout(seenSaveTimer);
        seenSaveTimer = undefined;
    }
    if (resizing) {
        resizing = false;
        window.removeEventListener("resize", onWindowResize);
    }
    observer?.disconnect();
    observer = null;
    for (const [, entry] of Array.from(ruleObservers)) {
        entry.obs.disconnect();
        restoreStatusBarText(entry.el);
        restoreTitle(entry.el);
    }
    ruleObservers.clear();
    for (const el of statusItems()) {
        restoreStatusBarText(el);
        restoreTitle(el);
        el.classList.remove("syfe-status-hidden", "syfe-status-compact", "syfe-status-icononly");
    }
    document.querySelectorAll<HTMLElement>(".syfe-status-rewrite-icon").forEach(el => el.remove());
    document.body.classList.remove(STATUS_BAR_MAX_CLASS);
    document.body.style.removeProperty(STATUS_BAR_MAX_LEFT_VAR);
    applyOrders(baselineOrders);
    activePlugin = null;
}