// CM6 链接悬停编辑悬浮窗（hover-editor 按功能实现）。
//
// 鼠标停在 wikilink / 标准 Markdown 链接上约 450ms，弹出目标笔记的悬浮编辑窗：
//  - Markdown/纯文本目标：可直接在窗内编辑（防抖自动保存，Ctrl/Cmd+S 立即保存）；
//  - 支持「预览 / 编辑」切换、固定窗口、打开完整页签、关闭；
//  - 图片目标直接显示缩略预览；其他文件显示提示并可打开；
//  - 鼠标移入悬浮窗保持显示，离开后延迟收起（固定后不自动收起）。
import {readBinaryFile, readDir, readTextFile, writeFile} from "../api/file";
import {parseFileRef, stripFileRef} from "../utils/file-ref";
import {resolveWikilink} from "../utils/wikilink";
import {basename, dirname, extname, joinPath} from "../utils/path";

export interface HoverEditorOptions {
    container: HTMLElement;
    getPath: () => string | undefined;
    onOpen?: (rawUrl: string) => void;
    /** Hover Editor 高级设置（来自插件配置，缺省用参考默认值）。 */
    settings?: Partial<HoverEditorSettings>;
}

export interface HoverEditorSettings {
    triggerDelay: number;
    closeDelay: number;
    autoPin: "onMove" | "always";
    initialWidth: string;
    initialHeight: string;
    autoFocus: boolean;
    rollDown: boolean;
    triggerEmbeds: boolean;
    triggerHeadings: boolean;
    triggerBlocks: boolean;
    triggerFootnotes: boolean;
    imageZoom: boolean;
}

export const DEFAULT_HOVER_EDITOR_SETTINGS: HoverEditorSettings = {
    triggerDelay: 300,
    closeDelay: 600,
    autoPin: "onMove",
    initialWidth: "400px",
    initialHeight: "340px",
    autoFocus: true,
    rollDown: false,
    triggerEmbeds: false,
    triggerHeadings: true,
    triggerBlocks: true,
    triggerFootnotes: false,
    imageZoom: true,
};

function clampDelay(value: any, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(Math.max(0, Math.min(10000, n)));
}

function normalizeSizeString(value: any, fallback: string): string {
    const raw = String(value ?? "").trim();
    if (!raw) return fallback;
    if (/^\d+(?:\.\d+)?(?:px|vw|vh|%|rem|em)?$/i.test(raw)) {
        return /^\d+(?:\.\d+)?$/.test(raw) ? `${raw}px` : raw;
    }
    return fallback;
}

export function normalizeHoverEditorSettings(raw: any): HoverEditorSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
        triggerDelay: clampDelay(src.triggerDelay, DEFAULT_HOVER_EDITOR_SETTINGS.triggerDelay),
        closeDelay: clampDelay(src.closeDelay, DEFAULT_HOVER_EDITOR_SETTINGS.closeDelay),
        autoPin: src.autoPin === "always" ? "always" : "onMove",
        initialWidth: normalizeSizeString(src.initialWidth, DEFAULT_HOVER_EDITOR_SETTINGS.initialWidth),
        initialHeight: normalizeSizeString(src.initialHeight, DEFAULT_HOVER_EDITOR_SETTINGS.initialHeight),
        autoFocus: src.autoFocus === undefined ? DEFAULT_HOVER_EDITOR_SETTINGS.autoFocus : !!src.autoFocus,
        rollDown: src.rollDown === undefined ? DEFAULT_HOVER_EDITOR_SETTINGS.rollDown : !!src.rollDown,
        triggerEmbeds: !!src.triggerEmbeds,
        triggerHeadings: src.triggerHeadings === undefined ? DEFAULT_HOVER_EDITOR_SETTINGS.triggerHeadings : !!src.triggerHeadings,
        triggerBlocks: src.triggerBlocks === undefined ? DEFAULT_HOVER_EDITOR_SETTINGS.triggerBlocks : !!src.triggerBlocks,
        triggerFootnotes: !!src.triggerFootnotes,
        imageZoom: src.imageZoom === undefined ? DEFAULT_HOVER_EDITOR_SETTINGS.imageZoom : !!src.imageZoom,
    };
}

export function readHoverEditorSettings(plugin: any): HoverEditorSettings {
    const cfg = plugin?.config || plugin || {};
    return normalizeHoverEditorSettings({
        triggerDelay: cfg.hoverEditorTriggerDelay,
        closeDelay: cfg.hoverEditorCloseDelay,
        autoPin: cfg.hoverEditorAutoPin,
        initialWidth: cfg.hoverEditorInitialWidth,
        initialHeight: cfg.hoverEditorInitialHeight,
        autoFocus: cfg.hoverEditorAutoFocus,
        rollDown: cfg.hoverEditorRollDown,
        triggerEmbeds: cfg.hoverEditorTriggerEmbeds,
        triggerHeadings: cfg.hoverEditorTriggerHeadings,
        triggerBlocks: cfg.hoverEditorTriggerBlocks,
        triggerFootnotes: cfg.hoverEditorTriggerFootnotes,
        imageZoom: cfg.hoverEditorImageZoom,
    });
}

/** 解析 400px / 50vw / 60vh / rem 等 CSS 尺寸，用于初始宽高。 */
export function resolveHoverCssDimension(value: string, axis: "width" | "height", fallback: number): number {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const raw = String(value || "").trim().toLowerCase();
    const m = /^(\d+(?:\.\d+)?)(px|vw|vh|%|rem|em)?$/.exec(raw);
    if (!m) return fallback;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    const unit = m[2] || "px";
    const full = axis === "width" ? vw : vh;
    if (unit === "px") return n;
    if (unit === "vw") return vw * n / 100;
    if (unit === "vh") return vh * n / 100;
    if (unit === "%") return full * n / 100;
    const rootFont = parseFloat(getComputedStyle(document.documentElement).fontSize || "16") || 16;
    return unit === "rem" ? rootFont * n : rootFont * 0.875 * n;
}

export interface HoverEditorOpenOptions {
    /** 解析相对链接/锚点所使用的来源笔记路径；不传则用当前挂载宿主页签路径。 */
    fromPath?: string;
    /** 打开后固定悬浮窗（不随鼠标移出自动关闭）。 */
    pin?: boolean;
    /** 打开空白悬浮笔记编辑窗（Ctrl+S 另存为 .md）。 */
    blank?: boolean;
    /** 保留其他已打开的悬浮窗，而不是关闭未固定窗口。 */
    keepExisting?: boolean;
    anchor?: HTMLElement | null;
}

interface HoverCard {
    el: HTMLElement;
    pinned: boolean;
    rawUrl: string;
    minimize: () => void;
    restore: () => void;
    snap: (position: HoverSnapPosition) => void;
    toggleBounce: () => boolean;
    dock: () => void;
    close: () => void;
}

export type HoverSnapPosition = "left" | "right" | "top" | "bottom" | "top-left" | "top-right" | "bottom-left" | "bottom-right";

function esc(value: string): string {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface HoverGeometry {
    left?: number;
    top?: number;
    width?: number;
    height?: number;
}

const HOVER_GEOMETRY_KEY = "syfe-hoveredit-geometry-v1";

function loadHoverGeometry(): HoverGeometry | null {
    try {
        const raw = JSON.parse(localStorage.getItem(HOVER_GEOMETRY_KEY) || "null");
        if (!raw || typeof raw !== "object") return null;
        const out: HoverGeometry = {};
        for (const key of ["left", "top", "width", "height"] as const) {
            const n = Number((raw as any)[key]);
            if (Number.isFinite(n)) out[key] = n;
        }
        return out;
    } catch {
        return null;
    }
}

function saveHoverGeometry(el: HTMLElement): void {
    try {
        const rect = el.getBoundingClientRect();
        const data: HoverGeometry = {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
        };
        localStorage.setItem(HOVER_GEOMETRY_KEY, JSON.stringify(data));
    } catch { /* ignore */ }
}

function clampValue(value: number, min: number, max: number): number {
    return Math.min(Math.max(min, value), Math.max(min, max));
}

function normalizeAnchorText(value: string): string {
    return String(value || "")
        .replace(/^#+/, "")
        .replace(/[*_`~#]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

function findAnchorLine(content: string, anchor: string): number {
    const lines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
    const clean = String(anchor || "").trim();
    if (!clean) return -1;
    if (clean.startsWith("^")) {
        const blockId = clean.slice(1).trim();
        return lines.findIndex(line => new RegExp(`\\^${blockId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`).test(line));
    }
    const target = normalizeAnchorText(clean);
    let partial = -1;
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
        if (!m) continue;
        const heading = normalizeAnchorText(m[2]);
        if (heading === target) return i;
        if (partial < 0 && (heading.includes(target) || target.includes(heading))) partial = i;
    }
    return partial;
}

function inlineMd(text: string): string {
    let s = esc(text);
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, label) => `<span class="syfe-hoveredit__wikilink">${esc(label || target)}</span>`);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/==([^=]+)==/g, "<mark>$1</mark>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    return s;
}

/** 轻量 Markdown 预览（标题/列表/引用/代码块/粗斜体/双链/链接/分割线） */
export function renderHoverMarkdown(md: string): string {
    const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    let list: "ul" | "ol" | null = null;
    let inCode = false;
    let codeLines: string[] = [];
    const closeList = () => {
        if (list) { out.push(`</${list}>`); list = null; }
    };
    for (const line of lines) {
        if (/^\s*(```|~~~)/.test(line)) {
            closeList();
            if (inCode) {
                out.push(`<pre class="syfe-hoveredit__code"><code>${esc(codeLines.join("\n"))}</code></pre>`);
                codeLines = [];
                inCode = false;
            } else {
                inCode = true;
            }
            continue;
        }
        if (inCode) { codeLines.push(line); continue; }
        if (!line.trim()) { closeList(); continue; }
        const h = /^(#{1,6})\s+(.*)$/.exec(line);
        if (h) {
            closeList();
            const level = Math.min(6, h[1].length);
            out.push(`<h${level}>${inlineMd(h[2].trim())}</h${level}>`);
            continue;
        }
        if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) { closeList(); out.push("<hr>"); continue; }
        const quote = /^\s*>\s?(.*)$/.exec(line);
        if (quote) { closeList(); out.push(`<blockquote>${inlineMd(quote[1])}</blockquote>`); continue; }
        const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
        if (ul) {
            if (list !== "ul") { closeList(); out.push("<ul>"); list = "ul"; }
            out.push(`<li>${inlineMd(ul[1])}</li>`);
            continue;
        }
        const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        if (ol) {
            if (list !== "ol") { closeList(); out.push("<ol>"); list = "ol"; }
            out.push(`<li>${inlineMd(ol[1])}</li>`);
            continue;
        }
        closeList();
        out.push(`<p>${inlineMd(line)}</p>`);
    }
    if (inCode) out.push(`<pre class="syfe-hoveredit__code"><code>${esc(codeLines.join("\n"))}</code></pre>`);
    closeList();
    return out.join("");
}

let globalCard: HoverCard | null = null;
let activeCard: HoverCard | null = null;
const openHoverCards = new Set<HoverCard>();
interface HoverHostHandle {
    open: (rawUrl: string, options?: HoverEditorOpenOptions) => Promise<boolean>;
    isAvailable: () => boolean;
}
let activeHoverHost: HoverHostHandle | null = null;
const hoverHosts = new Set<HoverHostHandle>();

/** 命令面板执行时选一个仍然可见的宿主：活动页签转悬浮窗关闭后原宿主已卸载，需要回退到其他可见页签的宿主。 */
function resolveHoverHost(): HoverHostHandle | null {
    if (activeHoverHost?.isAvailable()) return activeHoverHost;
    let fallback: HoverHostHandle | null = null;
    for (const host of hoverHosts) {
        if (host.isAvailable()) fallback = host;
    }
    if (fallback) activeHoverHost = fallback;
    return fallback;
}

export type HoverEditorCommandAction =
    | "open-current" | "open-current-file-in-new-popover" | "open-new-popover" | "open-link-in-new-popover" | "convert-active-pane-to-popover"
    | "minimize" | "restore" | "bounce" | "dock"
    | "snap-left" | "snap-right" | "snap-top" | "snap-bottom"
    | "snap-top-left" | "snap-top-right" | "snap-bottom-left" | "snap-bottom-right";

/** 命令面板入口：向当前悬浮编辑窗派发最小化/还原/吸附/抖动/停靠，以及新建/链接/活动页签转悬浮窗。 */
export async function runHoverEditorCommand(action: string, currentPath?: string, options?: {rawUrl?: string; fromPath?: string}): Promise<boolean> {
    const act = String(action || "").trim();
    if (act === "open-current-file-in-new-popover") {
        const host = resolveHoverHost();
        if (!host || !currentPath) return false;
        return await host.open(currentPath, {
            fromPath: currentPath,
            pin: true,
            keepExisting: true,
        });
    }
    if (act === "open-current" || act === "convert-active-pane-to-popover") {
        const host = resolveHoverHost();
        if (!host || !currentPath) return false;
        return await host.open(currentPath, {
            fromPath: currentPath,
            pin: act === "convert-active-pane-to-popover",
            keepExisting: act === "convert-active-pane-to-popover",
        });
    }
    if (act === "open-new-popover") {
        const host = resolveHoverHost();
        if (!host) return false;
        return await host.open("", {
            blank: true,
            pin: true,
            keepExisting: true,
            fromPath: currentPath || options?.fromPath,
        });
    }
    if (act === "open-link-in-new-popover") {
        const rawUrl = String(options?.rawUrl || "").trim();
        const host = resolveHoverHost();
        if (!host || !rawUrl) return false;
        return await host.open(rawUrl, {
            fromPath: options?.fromPath || currentPath,
            pin: true,
            keepExisting: true,
        });
    }
    const card = (activeCard && openHoverCards.has(activeCard)) ? activeCard : (globalCard || Array.from(openHoverCards).pop() || null);
    if (!card) return false;
    if (act === "minimize") { card.minimize(); return true; }
    if (act === "restore") { card.restore(); return true; }
    if (act === "bounce") { card.toggleBounce(); return true; }
    if (act === "dock") { card.dock(); return true; }
    if (act.startsWith("snap-")) {
        const pos = act.slice(5);
        const allowed: HoverSnapPosition[] = ["left", "right", "top", "bottom", "top-left", "top-right", "bottom-left", "bottom-right"];
        if (allowed.includes(pos as HoverSnapPosition)) {
            card.snap(pos as HoverSnapPosition);
            return true;
        }
    }
    return false;
}

export function attachHoverEditor(opts: HoverEditorOptions): () => void {
    const settings = normalizeHoverEditorSettings(opts.settings);
    let showTimer: number | undefined;
    let hideTimer: number | undefined;
    let hoverLink: HTMLElement | null = null;
    let disposed = false;

    const cancelShow = () => {
        if (showTimer) { window.clearTimeout(showTimer); showTimer = undefined; }
    };
    const cancelHide = () => {
        if (hideTimer) { window.clearTimeout(hideTimer); hideTimer = undefined; }
    };
    const hostCards = new Set<HoverCard>();
    const closeUnpinnedCards = () => {
        for (const c of Array.from(openHoverCards)) {
            if (!c.pinned) {
                try { c.close(); } catch { /* ignore */ }
            }
        }
    };
    const closeHostCards = () => {
        for (const c of Array.from(hostCards)) {
            // 已固定的悬浮窗（如由“活动页签转悬浮窗”创建）在宿主页签关闭后仍然保留
            if (c.pinned) continue;
            try { c.close(); } catch { /* ignore */ }
        }
        hostCards.clear();
    };

    const anchorRectOf = (anchor: HTMLElement | null): DOMRect => {
        if (anchor && typeof anchor.getBoundingClientRect === "function") return anchor.getBoundingClientRect();
        const andwidth = 280;
        return {
            left: Math.max(8, (window.innerWidth - andwidth) / 2),
            right: Math.max(8, (window.innerWidth - andwidth) / 2) + andwidth,
            top: Math.min(180, window.innerHeight / 4),
            bottom: Math.min(180, window.innerHeight / 4) + 24,
            width: andwidth,
            height: 24,
            x: Math.max(8, (window.innerWidth - andwidth) / 2),
            y: Math.min(180, window.innerHeight / 4),
            toJSON: () => ({}),
        } as DOMRect;
    };

    const openCard = async (rawUrl: string, anchor: HTMLElement | null, openOpts: HoverEditorOpenOptions = {}): Promise<boolean> => {
        if (disposed) return false;
        const fromPath = openOpts.fromPath || opts.getPath() || "";
        const blank = !!openOpts.blank;
        if (!blank && (!fromPath || !String(rawUrl || "").trim())) return false;
        cancelHide();
        if (!openOpts.keepExisting) closeUnpinnedCards();

        const cardEl = document.createElement("div");
        cardEl.className = `syfe-hoveredit${blank ? " syfe-hoveredit--blank" : ""}`;
        cardEl.innerHTML = `<div class="syfe-hoveredit__head">
            <span class="syfe-hoveredit__dot"></span>
            <span class="syfe-hoveredit__title" data-role="title">链接预览</span>
            <span class="syfe-hoveredit__status" data-role="status"></span>
            <button class="syfe-hoveredit__btn" data-act="mode" hidden>预览</button>
            <button class="syfe-hoveredit__btn" data-act="minimize" title="最小化 / 还原">–</button>
            <button class="syfe-hoveredit__btn" data-act="pin" title="固定悬浮窗">固定</button>
            <button class="syfe-hoveredit__btn" data-act="open" title="在完整页签中打开">打开</button>
            <button class="syfe-hoveredit__btn syfe-hoveredit__btn--close" data-act="close" title="关闭 (Esc)">×</button>
        </div>
        <div class="syfe-hoveredit__body" data-role="body"><div class="syfe-hoveredit__loading">正在加载…</div></div>
        <div class="syfe-hoveredit__resize" data-role="resize" title="拖动调整大小"></div>`;
        document.body.appendChild(cardEl);

        const existingCards = openHoverCards.size;
        const savedGeom = loadHoverGeometry();
        let hasCustomGeometry = false;
        const initWidth = clampValue(resolveHoverCssDimension(settings.initialWidth, "width", 400), 320, Math.max(320, window.innerWidth - 16));
        const initHeight = clampValue(resolveHoverCssDimension(settings.initialHeight, "height", 340), 220, Math.max(220, window.innerHeight - 16));
        if (savedGeom && (savedGeom.width || savedGeom.height || savedGeom.left !== undefined || savedGeom.top !== undefined)) {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const width = clampValue(Number.isFinite(savedGeom.width) ? savedGeom.width! : initWidth, 320, vw - 16);
            cardEl.style.width = `${Math.round(width)}px`;
            if (Number.isFinite(savedGeom.height)) {
                cardEl.style.height = `${Math.round(clampValue(savedGeom.height!, 220, vh - 16))}px`;
            } else {
                cardEl.style.height = `${Math.round(Math.min(initHeight, vh - 16))}px`;
            }
            cardEl.classList.add("has-custom-size");
            const rect0 = cardEl.getBoundingClientRect();
            const h0 = rect0.height || Math.min(420, vh - 24);
            const anchorRect = anchorRectOf(anchor);
            const cascade = openOpts.keepExisting ? existingCards * 26 : 0;
            const left0 = (Number.isFinite(savedGeom.left) ? savedGeom.left! : Math.max(8, anchorRect.left)) + cascade;
            const top0 = (Number.isFinite(savedGeom.top) ? savedGeom.top! : anchorRect.bottom + 8) + cascade;
            cardEl.style.left = `${Math.round(clampValue(left0, 8, vw - width - 8))}px`;
            cardEl.style.top = `${Math.round(clampValue(top0, 8, vh - h0 - 8))}px`;
            hasCustomGeometry = true;
        } else {
            cardEl.style.width = `${Math.round(initWidth)}px`;
            cardEl.style.height = `${Math.round(initHeight)}px`;
            cardEl.classList.add("has-default-size");
        }

        let pinned = !!openOpts.pin || settings.autoPin === "always";
        let closed = false;
        let objectUrl: string | null = null;
        let targetPath = "";
        let isMd = false;
        let previewMode = false;
        let textarea: HTMLTextAreaElement | null = null;
        let previewEl: HTMLElement | null = null;
        let saveTimer: number | undefined;
        let saving = false;
        let lastValue = "";
        let anchorText = "";
        let pointerCleanup: (() => void) | null = null;
        let imageZoomCleanup: (() => void) | null = null;
        let minimized = false;
        let bounced = false;
        let preMinHeight = "";
        let preMinTop = "";

        const q = <T extends HTMLElement>(sel: string) => cardEl.querySelector(sel) as T;
        const titleEl = q<HTMLElement>('[data-role="title"]');
        const statusEl = q<HTMLElement>('[data-role="status"]');
        const bodyEl = q<HTMLElement>('[data-role="body"]');
        const modeBtn = q<HTMLButtonElement>('[data-act="mode"]');
        const pinBtn = q<HTMLButtonElement>('[data-act="pin"]');
        const minimizeBtn = q<HTMLButtonElement>('[data-act="minimize"]');

        const setStatus = (text: string, error = false) => {
            statusEl.textContent = text;
            statusEl.classList.toggle("is-error", error);
        };

        const setPinned = (value: boolean, announce = false) => {
            pinned = value;
            cardEl.classList.toggle("is-pinned", pinned);
            pinBtn.textContent = pinned ? "已固定" : "固定";
            cardEl.dataset.pinned = pinned ? "1" : "0";
            if (pinned) cancelHide();
            if (announce) setStatus(pinned ? "已固定悬浮窗" : "已取消固定");
        };
        setPinned(pinned);

        const applyAutoFocus = () => {
            if (!settings.autoFocus || closed) return;
            try {
                cardEl.tabIndex = -1;
                cardEl.focus({preventScroll: true});
                cardEl.classList.add("is-autofocused");
            } catch { /* ignore */ }
        };

        const restore = () => {
            if (closed || !minimized) return;
            minimized = false;
            cardEl.classList.remove("is-minimized", "is-rolled-down");
            if (preMinHeight) cardEl.style.height = preMinHeight;
            else cardEl.style.height = "";
            preMinHeight = "";
            if (preMinTop) cardEl.style.top = preMinTop;
            preMinTop = "";
            minimizeBtn.textContent = "–";
            minimizeBtn.title = "最小化";
            position();
            setStatus("已还原悬浮窗");
        };

        const minimize = () => {
            if (closed || minimized) return;
            minimized = true;
            preMinHeight = cardEl.style.height;
            preMinTop = cardEl.style.top;
            const rectBefore = cardEl.getBoundingClientRect();
            cardEl.classList.add("is-minimized");
            cardEl.style.height = "";
            if (settings.rollDown) {
                const headHeight = (q<HTMLElement>(".syfe-hoveredit__head")?.getBoundingClientRect().height || 34);
                cardEl.classList.add("is-rolled-down");
                cardEl.style.top = `${Math.round(Math.max(8, Math.min(window.innerHeight - headHeight - 8, rectBefore.bottom - headHeight)))}px`;
            }
            minimizeBtn.textContent = "↺";
            minimizeBtn.title = "还原";
            setStatus(settings.rollDown ? "已最小化（向下收起）" : "已最小化");
        };

        const snap = (which: HoverSnapPosition) => {
            if (closed) return;
            if (minimized) restore();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const margin = 8;
            const colW = clampValue(Math.round((vw - margin * 3) / 2.8), 340, 560);
            const rowH = clampValue(Math.round((vh - margin * 3) * 0.62), 280, 720);
            const halfW = Math.max(320, Math.round(vw - margin * 2));
            const halfH = Math.max(220, Math.round((vh - margin * 2) * 0.42));
            let left = margin;
            let top = margin;
            let width = colW;
            let height = rowH;
            const corner = which.includes("-");
            const horizontal = which === "left" || which === "right";
            const vertical = which === "top" || which === "bottom";
            if (horizontal) {
                width = colW;
                height = Math.max(220, vh - margin * 2);
                left = which === "left" ? margin : vw - width - margin;
                top = margin;
            } else if (vertical) {
                width = halfW;
                height = halfH;
                left = margin;
                top = which === "top" ? margin : vh - height - margin;
            } else if (corner) {
                width = colW;
                height = rowH;
                left = which.endsWith("left") ? margin : vw - width - margin;
                top = which.startsWith("top") ? margin : vh - height - margin;
            }
            cardEl.classList.add("has-custom-size", "is-snapped");
            cardEl.style.width = `${Math.round(width)}px`;
            cardEl.style.height = `${Math.round(height)}px`;
            cardEl.style.left = `${Math.round(left)}px`;
            cardEl.style.top = `${Math.round(top)}px`;
            hasCustomGeometry = true;
            saveHoverGeometry(cardEl);
            const labels: Record<HoverSnapPosition, string> = {
                left: "左侧", right: "右侧", top: "顶部", bottom: "底部",
                "top-left": "左上角", "top-right": "右上角", "bottom-left": "左下角", "bottom-right": "右下角",
            };
            setStatus(`已吸附到${labels[which]}`);
        };

        const toggleBounce = (): boolean => {
            if (closed) return false;
            bounced = !bounced;
            cardEl.classList.toggle("is-bouncing", bounced);
            setStatus(bounced ? "已开启抖动提示" : "已关闭抖动提示");
            return bounced;
        };

        const card: HoverCard = {
            el: cardEl,
            rawUrl,
            get pinned() { return pinned; },
            set pinned(v: boolean) { setPinned(!!v); },
            minimize,
            restore,
            snap,
            toggleBounce,
            dock: () => {
                if (closed) return;
                opts.onOpen?.(rawUrl);
                card.close();
            },
            close: () => {
                if (closed) return;
                closed = true;
                if (hasCustomGeometry && !minimized) saveHoverGeometry(cardEl);
                pointerCleanup?.();
                pointerCleanup = null;
                imageZoomCleanup?.();
                imageZoomCleanup = null;
                if (saveTimer) window.clearTimeout(saveTimer);
                if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ } }
                cardEl.remove();
                document.removeEventListener("mousedown", onDocDown, true);
                openHoverCards.delete(card);
                hostCards.delete(card);
                if (globalCard === card) globalCard = Array.from(openHoverCards).pop() || null;
                if (activeCard === card) activeCard = globalCard;
            },
        };
        globalCard = card;
        activeCard = card;
        openHoverCards.add(card);
        hostCards.add(card);

        const position = () => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            if (hasCustomGeometry) {
                const rect = cardEl.getBoundingClientRect();
                const w = Math.min(rect.width || initWidth, vw - 16);
                const h = Math.min(rect.height || cardEl.offsetHeight || initHeight, vh - 16);
                cardEl.style.width = `${Math.round(Math.max(320, w))}px`;
                if (cardEl.style.height) cardEl.style.height = `${Math.round(Math.max(220, h))}px`;
                cardEl.style.left = `${Math.round(clampValue(rect.left, 8, vw - Math.max(320, w) - 8))}px`;
                cardEl.style.top = `${Math.round(clampValue(rect.top, 8, vh - Math.max(220, h) - 8))}px`;
                return;
            }
            const rect = anchorRectOf(anchor);
            const w = clampValue(resolveHoverCssDimension(settings.initialWidth, "width", 400), 320, Math.max(320, vw - 16));
            cardEl.style.width = `${Math.round(w)}px`;
            if (!cardEl.style.height) {
                const defaultH = clampValue(resolveHoverCssDimension(settings.initialHeight, "height", 340), 220, Math.max(220, vh - 16));
                cardEl.style.height = `${Math.round(defaultH)}px`;
            }
            const h = Math.min(cardEl.offsetHeight || 340, vh - 24);
            const left = Math.min(Math.max(8, rect.left), vw - w - 8);
            let top = rect.bottom + 8;
            if (top + h > vh - 8) top = Math.max(8, rect.top - h - 8);
            cardEl.style.left = `${Math.round(left)}px`;
            cardEl.style.top = `${Math.round(top)}px`;
        };

        const startPointer = (ev: PointerEvent, mode: "move" | "resize") => {
            if (closed || ev.button !== 0) return;
            if (mode === "move" && (ev.target as Element | null)?.closest?.("button,input,select,textarea,a")) return;
            ev.preventDefault();
            const startX = ev.clientX;
            const startY = ev.clientY;
            let moved = false;
            const rect = cardEl.getBoundingClientRect();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            cardEl.classList.add(mode === "move" ? "is-dragging" : "is-resizing");
            const onMove = (e: PointerEvent) => {
                if (closed) return;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                if (Math.abs(dx) > 1 || Math.abs(dy) > 1) moved = true;
                if (mode === "move") {
                    const left = clampValue(rect.left + dx, 8, vw - rect.width - 8);
                    const top = clampValue(rect.top + dy, 8, vh - rect.height - 8);
                    cardEl.style.left = `${Math.round(left)}px`;
                    cardEl.style.top = `${Math.round(top)}px`;
                } else {
                    const width = clampValue(rect.width + dx, 320, vw - rect.left - 8);
                    const height = clampValue(rect.height + dy, 220, vh - rect.top - 8);
                    cardEl.style.width = `${Math.round(width)}px`;
                    cardEl.style.height = `${Math.round(height)}px`;
                    cardEl.classList.add("has-custom-size");
                }
                hasCustomGeometry = true;
            };
            const onUp = () => {
                cardEl.classList.remove("is-dragging", "is-resizing");
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                pointerCleanup = null;
                if (!closed && hasCustomGeometry) saveHoverGeometry(cardEl);
                if (!closed && moved && settings.autoPin === "onMove" && !pinned) setPinned(true, true);
            };
            pointerCleanup?.();
            pointerCleanup = () => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                cardEl.classList.remove("is-dragging", "is-resizing");
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
        };
        const headEl = q<HTMLElement>(".syfe-hoveredit__head");
        const resizeEl = q<HTMLElement>('[data-role="resize"]');
        headEl.addEventListener("pointerdown", (ev) => startPointer(ev, "move"));
        resizeEl.addEventListener("pointerdown", (ev) => startPointer(ev, "resize"));
        titleEl.addEventListener("dblclick", () => {
            try { localStorage.removeItem(HOVER_GEOMETRY_KEY); } catch { /* ignore */ }
            hasCustomGeometry = false;
            cardEl.style.width = "";
            cardEl.style.height = "";
            cardEl.style.left = "";
            cardEl.style.top = "";
            cardEl.classList.remove("has-custom-size");
            position();
            setStatus("已重置悬浮窗位置");
        });

        const hasEditingFocus = () => {
            const ae = document.activeElement as HTMLElement | null;
            if (!ae || ae === cardEl || !cardEl.contains(ae)) return false;
            const tag = ae.tagName;
            return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!ae.isContentEditable
                || !!ae.closest?.("[contenteditable='true'], .cm-editor");
        };
        const scheduleHide = () => {
            cancelHide();
            if (pinned || closed) return;
            hideTimer = window.setTimeout(() => {
                if (closed || pinned) return;
                if (cardEl.matches(":hover") || hasEditingFocus()) return;
                card.close();
            }, settings.closeDelay);
        };

        const onDocDown = (ev: MouseEvent) => {
            const t = ev.target as Node | null;
            if (!t) return;
            if (cardEl.contains(t) || anchor?.contains(t)) return;
            if (!pinned) card.close();
        };
        document.addEventListener("mousedown", onDocDown, true);

        cardEl.addEventListener("pointerdown", () => { activeCard = card; }, true);
        cardEl.addEventListener("focusin", () => { activeCard = card; }, true);
        cardEl.addEventListener("mouseenter", cancelHide);
        cardEl.addEventListener("mouseleave", scheduleHide);
        cardEl.addEventListener("focusin", cancelHide);
        cardEl.addEventListener("focusout", scheduleHide);

        q<HTMLButtonElement>('[data-act="close"]').addEventListener("click", () => card.close());
        minimizeBtn.addEventListener("click", () => {
            if (minimized) restore();
            else minimize();
        });
        pinBtn.addEventListener("click", () => {
            setPinned(!pinned, true);
        });
        q<HTMLButtonElement>('[data-act="open"]').addEventListener("click", () => {
            opts.onOpen?.(rawUrl);
            card.close();
        });

        cardEl.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                card.close();
            } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
                ev.preventDefault();
                ev.stopPropagation();
                void flushSave();
            }
        });

        // 使用阶段按卡片设置绑定图片按下放大/松开还原（图片链接与内联图片都支持）。
        if (settings.imageZoom) {
            const beginImageZoom = (ev: Event) => {
                const img = (ev.target as Element | null)?.closest?.("img") as HTMLImageElement | null;
                if (!img || !bodyEl.contains(img)) return;
                cardEl.classList.add("is-image-zoomed");
            };
            const endImageZoom = () => cardEl.classList.remove("is-image-zoomed");
            cardEl.addEventListener("pointerdown", beginImageZoom);
            window.addEventListener("pointerup", endImageZoom);
            imageZoomCleanup = () => {
                window.removeEventListener("pointerup", endImageZoom);
                cardEl.removeEventListener("pointerdown", beginImageZoom);
                cardEl.classList.remove("is-image-zoomed");
            };
        }
        applyAutoFocus();

        const saveContent = async (value: string, explicit: boolean) => {
            if (!isMd || saving) return;
            saving = true;
            if (explicit) setStatus("保存中…");
            try {
                if (!targetPath) {
                    const now = new Date();
                    const pad = (n: number, w = 2) => String(n).padStart(w, "0");
                    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
                    const baseDir = fromPath ? dirname(fromPath) : "";
                    const fileName = `悬浮笔记-${stamp}.md`;
                    const candidate = baseDir && baseDir !== "." && baseDir !== "/" ? joinPath(baseDir, fileName) : fileName;
                    await writeFile(candidate, value);
                    targetPath = candidate;
                    titleEl.textContent = basename(candidate);
                    titleEl.title = candidate;
                    cardEl.dataset.targetPath = candidate;
                    cardEl.classList.remove("syfe-hoveredit--blank");
                } else {
                    await writeFile(targetPath, value);
                }
                lastValue = value;
                const now = new Date();
                const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
                setStatus(explicit ? `已保存 ${hhmm}` : `自动保存 ${hhmm}`);
            } catch (e) {
                setStatus(`保存失败: ${(e as Error)?.message || e}`, true);
            } finally {
                saving = false;
            }
        };

        const flushSave = async (): Promise<void> => {
            if (saveTimer) { window.clearTimeout(saveTimer); saveTimer = undefined; }
            if (textarea && (textarea.value !== lastValue || (!targetPath && !closed))) {
                await saveContent(textarea.value, true);
            }
        };

        const scrollToAnchor = () => {
            const anchorNeedle = normalizeAnchorText(anchorText);
            if (!anchorNeedle || closed) return;
            if (previewEl && !previewEl.hidden) {
                const headings = Array.from(previewEl.querySelectorAll("h1,h2,h3,h4,h5,h6")) as HTMLElement[];
                const target = headings.find(el => normalizeAnchorText(el.textContent || "") === anchorNeedle)
                    || headings.find(el => normalizeAnchorText(el.textContent || "").includes(anchorNeedle));
                if (target) {
                    target.scrollIntoView({block: "start"});
                    setStatus(`已定位 #${anchorText}`);
                }
                return;
            }
            if (!textarea) return;
            const line = findAnchorLine(textarea.value, anchorText);
            if (line < 0) {
                setStatus(`未找到标题 #${anchorText}`, true);
                return;
            }
            const lines = textarea.value.replace(/\r\n?/g, "\n").split("\n");
            let start = 0;
            for (let i = 0; i < line; i++) start += (lines[i]?.length || 0) + 1;
            const lineText = lines[line] || "";
            try { textarea.focus({preventScroll: true}); } catch { textarea.focus(); }
            textarea.setSelectionRange(start, start + lineText.length);
            const lineHeight = parseFloat(getComputedStyle(textarea).lineHeight || "20") || 20;
            textarea.scrollTop = Math.max(0, line * lineHeight - lineHeight * 2);
        };

        const setMode = (preview: boolean) => {
            previewMode = preview;
            modeBtn.textContent = previewMode ? "编辑" : "预览";
            if (!textarea || !previewEl) return;
            if (previewMode) {
                previewEl.innerHTML = renderHoverMarkdown(textarea.value);
                previewEl.hidden = false;
                textarea.hidden = true;
                if (anchorText) window.setTimeout(scrollToAnchor, 0);
            } else {
                previewEl.hidden = true;
                textarea.hidden = false;
                textarea.focus();
                if (anchorText) window.setTimeout(scrollToAnchor, 0);
            }
        };

        const setupMarkdownEditor = (content: string, editable: boolean) => {
            bodyEl.innerHTML = `<textarea class="syfe-hoveredit__textarea" spellcheck="false"></textarea><div class="syfe-hoveredit__preview" hidden></div>`;
            textarea = bodyEl.querySelector("textarea") as HTMLTextAreaElement;
            previewEl = bodyEl.querySelector(".syfe-hoveredit__preview") as HTMLElement;
            textarea.value = content;
            lastValue = content;
            if (!editable) {
                textarea.readOnly = true;
                textarea.classList.add("is-readonly");
                modeBtn.hidden = false;
                setMode(false);
                if (anchorText) window.setTimeout(scrollToAnchor, 0);
                return;
            }
            modeBtn.hidden = false;
            modeBtn.addEventListener("click", () => setMode(!previewMode));
            textarea.addEventListener("input", () => {
                if (textarea!.value !== lastValue) {
                    if (!targetPath) {
                        setStatus("未保存的悬浮笔记 · Ctrl+S 保存");
                        return;
                    }
                    setStatus("编辑中…");
                }
                if (saveTimer) window.clearTimeout(saveTimer);
                saveTimer = window.setTimeout(() => {
                    saveTimer = undefined;
                    if (textarea && textarea.value !== lastValue) void saveContent(textarea.value, false);
                }, 800);
            });
            textarea.addEventListener("blur", () => {
                if (textarea && textarea.value !== lastValue) void flushSave();
            });
        };

        const resolveTarget = async (): Promise<{path?: string; external?: string}> => {
            if (/^https?:\/\//i.test(rawUrl)) return {external: rawUrl};
            if (/^(mailto:|tel:|siyuan:|javascript:|data:|blob:)/i.test(rawUrl)) return {external: rawUrl};
            const ref = parseFileRef(rawUrl);
            if (ref?.anchor) anchorText = String(ref.anchor).replace(/^#+/g, "").trim();
            let core = (ref ? stripFileRef(rawUrl) : rawUrl).trim();
            if (!core) return {};
            try { const dec = decodeURIComponent(core); if (dec) core = dec; } catch { /* ignore */ }
            const hashIndex = core.indexOf("#");
            if (hashIndex >= 0) {
                if (!anchorText) anchorText = core.slice(hashIndex + 1).replace(/^#+/g, "").trim();
                core = core.slice(0, hashIndex).trim();
            }
            if (!core) return anchorText ? {path: fromPath} : {};
            // 带路径分隔符/绝对路径：直接拼接解析，避免为了校验存在性去列目录而拖慢悬停打开
            if (core.includes("/") || core.includes("\\") || /^[A-Za-z]:/.test(core)) {
                const rawJoined = core.startsWith("/") || /^[A-Za-z]:[\\/]/.test(core)
                    ? core
                    : joinPath(dirname(fromPath), core);
                const norm = rawJoined.replace(/\\/g, "/");
                const drive = /^([A-Za-z]:)\//.exec(norm);
                const prefix = drive ? `${drive[1]}/` : (norm.startsWith("/") ? "/" : "");
                const segs: string[] = [];
                for (const seg of norm.slice(prefix.length).split("/")) {
                    if (!seg || seg === ".") continue;
                    if (seg === "..") { segs.pop(); continue; }
                    segs.push(seg);
                }
                let candidate = `${prefix}${segs.join("/")}`;
                if (!extname(candidate)) candidate += ".md";
                return {path: candidate};
            }
            const resolved = await resolveWikilink(core, dirname(fromPath));
            if (resolved?.path) return {path: resolved.path};
            // 短链索引不可用（例如挂载根尚未初始化/测试库直接打开文件）时，回退到来源笔记同目录的相对文件
            if (fromPath) {
                let candidate = joinPath(dirname(fromPath), core);
                if (!extname(candidate)) candidate += ".md";
                try {
                    const entries = await readDir(dirname(candidate));
                    const name = basename(candidate);
                    if (Array.isArray(entries) && entries.some(e => !e.isDir && e.name === name)) {
                        return {path: candidate};
                    }
                } catch { /* ignore */ }
            }
            return {};
        };

        // 先摆到链接附近，加载完再按真实高度修正位置；已保存过位置则保留自定义几何
        if (!hasCustomGeometry) {
            const ar = anchorRectOf(anchor);
            cardEl.style.left = `${Math.min(Math.max(8, ar.left), Math.max(8, window.innerWidth - Math.round(initWidth) - 12))}px`;
            cardEl.style.top = `${ar.bottom + 8}px`;
        }

        if (blank) {
            isMd = true;
            titleEl.textContent = "新悬浮笔记";
            cardEl.dataset.blank = "1";
            setStatus("未保存的悬浮笔记 · Ctrl+S 保存");
            setupMarkdownEditor("", true);
            position();
            return true;
        }

        try {
            const target = await resolveTarget();
            if (closed) return false;
            if (target.external) {
                titleEl.textContent = target.external.length > 60 ? `${target.external.slice(0, 60)}…` : target.external;
                setStatus("外部链接");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__external">${esc(target.external)}<div class="syfe-hoveredit__hint">点击右上角「打开」在浏览器/系统中打开</div></div>`;
                position();
                return true;
            }
            if (!target.path) {
                titleEl.textContent = rawUrl;
                setStatus("无法解析");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__external">未找到链接目标：${esc(rawUrl)}</div>`;
                position();
                return true;
            }
            targetPath = target.path;
            const name = basename(targetPath);
            titleEl.textContent = anchorText ? `${name} #${anchorText}` : name;
            titleEl.title = anchorText ? `${targetPath}#${anchorText}` : targetPath;
            cardEl.dataset.targetPath = targetPath;
            if (anchorText) cardEl.dataset.anchor = anchorText;
            const ext = extname(targetPath).toLowerCase();
            const mdLike = ext === ".md" || ext === ".markdown" || ext === ".mdown" || ext === ".mkd";
            isMd = mdLike;

            if (mdLike) {
                const text = await readTextFile(targetPath);
                if (closed) return false;
                setStatus("悬停编辑 · 自动保存");
                setupMarkdownEditor(text, true);
                if (anchorText) window.setTimeout(scrollToAnchor, 0);
            } else if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"].includes(ext)) {
                const buf = await readBinaryFile(targetPath);
                if (closed) return false;
                const blob = new Blob([buf], {type: ext === ".svg" ? "image/svg+xml" : `image/${ext.slice(1)}`});
                objectUrl = URL.createObjectURL(blob);
                setStatus("图片预览 · 点击放大/还原");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__image" title="点击放大/还原"><img src="${objectUrl}" alt="${esc(name)}"></div>`;
                const imgWrap = bodyEl.querySelector(".syfe-hoveredit__image") as HTMLElement | null;
                imgWrap?.addEventListener("click", () => {
                    if (settings.imageZoom) imgWrap.classList.toggle("is-zoomed");
                });
            } else if ([".txt", ".json", ".js", ".ts", ".css", ".html", ".xml", ".yml", ".yaml", ".csv", ".log", ".canvas"].includes(ext)) {
                let text = "";
                try { text = await readTextFile(targetPath); } catch { /* ignore */ }
                if (closed) return false;
                if (text.length > 0 && text.length < 300000 && ext !== ".canvas") {
                    setStatus("文本预览（只读）");
                    setupMarkdownEditor(text, false);
                    if (anchorText) window.setTimeout(scrollToAnchor, 0);
                } else if (text.length > 0) {
                    setStatus("预览");
                    bodyEl.innerHTML = `<pre class="syfe-hoveredit__raw">${esc(text.slice(0, 6000))}</pre>`;
                } else {
                    setStatus("无法预览");
                    bodyEl.innerHTML = `<div class="syfe-hoveredit__external">该文件无法在悬浮窗中预览，请点击「打开」。</div>`;
                }
            } else {
                setStatus("文件");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__external">${esc(targetPath)}<div class="syfe-hoveredit__hint">点击右上角「打开」查看</div></div>`;
            }
            position();
            return true;
        } catch (e) {
            if (closed) return false;
            setStatus("加载失败", true);
            bodyEl.innerHTML = `<div class="syfe-hoveredit__external">${esc((e as Error)?.message || String(e))}</div>`;
            position();
            return true;
        }
    };

    const rawFromElement = (el: HTMLElement): string => (
        el.getAttribute("data-md-link")
        || el.getAttribute("data-hover-src")
        || el.getAttribute("href")
        || el.getAttribute("data-footnote")
        || el.getAttribute("data-href")
        || ""
    );

    const hoverTriggerAllowed = (el: HTMLElement, raw: string): boolean => {
        const footnote = el.closest("[data-footnote], .footnote-ref") as HTMLElement | null;
        if (footnote) return settings.triggerFootnotes;
        const isBlock = /(?:#\^|\^[A-Za-z0-9_-]+\s*$)/.test(raw) || /siyuan:\/\/blocks\//i.test(raw);
        if (isBlock) return settings.triggerBlocks;
        const hashIdx = raw.indexOf("#");
        if (hashIdx >= 0 && hashIdx < raw.length - 1) return settings.triggerHeadings;
        return true;
    };

    const findLink = (target: EventTarget | null): HTMLElement | null => {
        const el = target as Element | null;
        if (!el || !opts.container.contains(el)) return null;
        const link = el.closest?.("a[data-md-link], a.cm-link-widget, a.cm-wikilink-widget") as HTMLElement | null;
        if (link && opts.container.contains(link)) {
            const raw = rawFromElement(link);
            if (raw && (raw !== "#" || link.hasAttribute("data-md-link"))) {
                return hoverTriggerAllowed(link, raw) ? link : null;
            }
        }
        if (settings.triggerEmbeds) {
            const embed = el.closest?.("[data-hover-src], .syfe-cm-img[data-hover-src], [data-md-embed-src]") as HTMLElement | null;
            if (embed && opts.container.contains(embed) && rawFromElement(embed)) return embed;
        }
        if (settings.triggerFootnotes) {
            const fn = el.closest?.("[data-footnote], .footnote-ref") as HTMLElement | null;
            if (fn && opts.container.contains(fn) && rawFromElement(fn)) return fn;
        }
        return null;
    };

    const onMouseOver = (ev: MouseEvent) => {
        const link = findLink(ev.target);
        if (!link) {
            if (globalCard && !globalCard.el.matches(":hover")) cancelShow();
            return;
        }
        const raw = rawFromElement(link);
        if (!raw || (raw === "#" && !link.hasAttribute("data-md-link"))) return;
        if (link === hoverLink) return;
        hoverLink = link;
        cancelShow();
        cancelHide();
        showTimer = window.setTimeout(() => {
            showTimer = undefined;
            if (hoverLink !== link) return;
            if (globalCard && globalCard.el.contains(document.activeElement) && document.activeElement !== globalCard.el) return; // 正在悬浮窗里编辑时不打断
            void openCard(raw, link);
        }, settings.triggerDelay);
    };

    const onMouseOut = (ev: MouseEvent) => {
        const link = findLink(ev.target);
        if (!link) return;
        const to = ev.relatedTarget as Element | null;
        if (to?.closest?.(".syfe-hoveredit")) return; // 鼠标移进悬浮窗
        if (link === hoverLink) hoverLink = null;
        cancelShow();
        if (globalCard && !globalCard.pinned) {
            cancelHide();
            hideTimer = window.setTimeout(() => {
                if (!globalCard || globalCard.pinned) return;
                if (globalCard.el.matches(":hover") || globalCard.el.contains(document.activeElement) && document.activeElement !== globalCard.el) return;
                globalCard.close();
            }, settings.closeDelay);
        }
    };

    const host = {
        open: (url: string, openOptions?: HoverEditorOpenOptions) =>
            openCard(url, openOptions?.anchor ?? null, openOptions),
        isAvailable: () => {
            if (disposed) return false;
            const el = opts.container;
            return !!el && el.isConnected && el.offsetParent !== null;
        },
    };
    hoverHosts.add(host);
    activeHoverHost = host;
    activeCard = globalCard || activeCard;

    opts.container.addEventListener("mouseover", onMouseOver);
    opts.container.addEventListener("mouseout", onMouseOut);

    return () => {
        disposed = true;
        cancelShow();
        cancelHide();
        opts.container.removeEventListener("mouseover", onMouseOver);
        opts.container.removeEventListener("mouseout", onMouseOut);
        hoverHosts.delete(host);
        if (activeHoverHost === host) {
            activeHoverHost = null;
            resolveHoverHost();
        }
        closeHostCards();
    };
}